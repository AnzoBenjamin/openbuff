//! Kernel canaries for the deny-network filter. Never install seccomp on the
//! harness thread: prctl (without TSYNC) confines it to a disposable worker.
#![cfg(target_arch = "x86_64")]

use std::fs::{self, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

fn install_filter() {
    let bytes = super::filter_bytes(true);
    assert_eq!(bytes.len() % 8, 0);
    let mut filters: Vec<_> = bytes
        .chunks_exact(8)
        .map(|b| libc::sock_filter {
            code: u16::from_le_bytes([b[0], b[1]]),
            jt: b[2],
            jf: b[3],
            k: u32::from_le_bytes(b[4..8].try_into().unwrap()),
        })
        .collect();
    let program = libc::sock_fprog {
        len: filters.len().try_into().unwrap(),
        filter: filters.as_mut_ptr(),
    };
    assert_eq!(
        unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) },
        0,
        "NO_NEW_PRIVS: {}",
        io::Error::last_os_error()
    );
    assert_eq!(
        unsafe { libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) },
        0,
        "seccomp: {}",
        io::Error::last_os_error()
    );
}

fn filtered(work: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        install_filter();
        work();
    })
    .join()
    .unwrap();
}

fn pair(kind: i32) -> (OwnedFd, OwnedFd) {
    let mut fds = [-1; 2];
    assert_eq!(
        unsafe { libc::socketpair(libc::AF_UNIX, kind, 0, fds.as_mut_ptr()) },
        0,
        "socketpair type {kind:#x}: {}",
        io::Error::last_os_error()
    );
    // Successful socketpair returns two newly owned descriptors.
    unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) }
}

fn eperm(result: libc::c_long, operation: &str) {
    let error = io::Error::last_os_error();
    assert_eq!(result, -1, "{operation} unexpectedly succeeded");
    assert_eq!(
        error.raw_os_error(),
        Some(libc::EPERM),
        "{operation}: {error}"
    );
}

fn transfer(from: RawFd, to: RawFd, message: &[u8]) {
    assert_eq!(
        unsafe {
            libc::send(
                from,
                message.as_ptr().cast(),
                message.len(),
                libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT,
            )
        },
        message.len() as isize,
        "send: {}",
        io::Error::last_os_error()
    );
    receive(to, message);
}

fn receive(fd: RawFd, message: &[u8]) {
    let mut buffer = [0u8; 128];
    let count = unsafe {
        libc::recv(
            fd,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            libc::MSG_DONTWAIT,
        )
    };
    assert_eq!(
        count,
        message.len() as isize,
        "recv: {}",
        io::Error::last_os_error()
    );
    assert_eq!(&buffer[..count as usize], message);
}

struct TempDir(PathBuf);
impl TempDir {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        for _ in 0..100 {
            let path = std::env::temp_dir().join(format!(
                "ob-seq-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::DirBuilder::new().mode(0o700).create(&path) {
                Ok(()) => return Self(path),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create owned socket directory: {e}"),
            }
        }
        panic!("could not allocate owned socket directory");
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Address {
    raw: libc::sockaddr_un,
    len: libc::socklen_t,
}
impl Address {
    fn new(name: &[u8], abstract_name: bool) -> Self {
        let mut raw: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        raw.sun_family = libc::AF_UNIX as libc::sa_family_t;
        assert!(!name.contains(&0));
        assert!(
            name.len() + 1 < raw.sun_path.len(),
            "Unix socket name too long"
        );
        let start = usize::from(abstract_name);
        for (slot, byte) in raw.sun_path[start..].iter_mut().zip(name) {
            *slot = *byte as libc::c_char;
        }
        let len = std::mem::offset_of!(libc::sockaddr_un, sun_path) + name.len() + 1;
        Self {
            raw,
            len: len.try_into().unwrap(),
        }
    }
    fn ptr(&self) -> *const libc::sockaddr {
        (&self.raw as *const libc::sockaddr_un).cast()
    }
    fn connect(&self, fd: RawFd) -> i32 {
        unsafe { libc::connect(fd, self.ptr(), self.len) }
    }
    fn listener(&self) -> OwnedFd {
        let fd = unsafe {
            libc::socket(
                libc::AF_UNIX,
                libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
                0,
            )
        };
        assert!(fd >= 0, "listener socket: {}", io::Error::last_os_error());
        let fd = unsafe { OwnedFd::from_raw_fd(fd) };
        assert_eq!(
            unsafe { libc::bind(fd.as_raw_fd(), self.ptr(), self.len) },
            0,
            "bind owned listener: {}",
            io::Error::last_os_error()
        );
        assert_eq!(unsafe { libc::listen(fd.as_raw_fd(), 8) }, 0);
        fd
    }
}

fn disconnect_fails(fd: RawFd) {
    let mut address: libc::sockaddr = unsafe { std::mem::zeroed() };
    address.sa_family = libc::AF_UNSPEC as libc::sa_family_t;
    assert_eq!(
        unsafe {
            libc::connect(
                fd,
                &address,
                std::mem::size_of_val(&address) as libc::socklen_t,
            )
        },
        -1,
        "anonymous seqpacket must not disconnect via AF_UNSPEC"
    );
}

// Linux may ignore an explicit destination on an already connected pair. That
// is safe only if it still reaches the anonymous peer, never the named listener.
fn addressed_sends(fd: RawFd, peer: Option<RawFd>, target: &Address) {
    let message = b"addressed canary";
    let result = unsafe {
        libc::sendto(
            fd,
            message.as_ptr().cast(),
            message.len(),
            libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT,
            target.ptr(),
            target.len,
        )
    };
    assert!(result == -1 || result == message.len() as isize);
    if result >= 0 {
        if let Some(peer) = peer {
            receive(peer, message);
        }
    }
    let mut iov = libc::iovec {
        iov_base: message.as_ptr() as *mut libc::c_void,
        iov_len: message.len(),
    };
    let mut header: libc::msghdr = unsafe { std::mem::zeroed() };
    header.msg_name = target.ptr() as *mut libc::c_void;
    header.msg_namelen = target.len;
    header.msg_iov = &mut iov;
    header.msg_iovlen = 1;
    let result = unsafe { libc::sendmsg(fd, &header, libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT) };
    assert!(result == -1 || result == message.len() as isize);
    if result >= 0 {
        if let Some(peer) = peer {
            receive(peer, message);
        }
    }
}

#[test]
fn anonymous_pairs_preserve_flags_and_ipc() {
    filtered(|| {
        for kind in [libc::SOCK_STREAM, libc::SOCK_SEQPACKET] {
            for flags in [
                0,
                libc::SOCK_CLOEXEC,
                libc::SOCK_NONBLOCK,
                libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            ] {
                let (left, right) = pair(kind | flags);
                for fd in [left.as_raw_fd(), right.as_raw_fd()] {
                    let descriptor_flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
                    let status_flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
                    assert!(descriptor_flags >= 0 && status_flags >= 0);
                    assert_eq!(
                        descriptor_flags & libc::FD_CLOEXEC != 0,
                        flags & libc::SOCK_CLOEXEC != 0
                    );
                    assert_eq!(
                        status_flags & libc::O_NONBLOCK != 0,
                        flags & libc::SOCK_NONBLOCK != 0
                    );
                }
                transfer(left.as_raw_fd(), right.as_raw_fd(), b"left to right");
                transfer(right.as_raw_fd(), left.as_raw_fd(), b"right to left");
                if kind == libc::SOCK_SEQPACKET {
                    for message in [b"one".as_slice(), b"second record".as_slice()] {
                        assert_eq!(
                            unsafe {
                                libc::send(
                                    left.as_raw_fd(),
                                    message.as_ptr().cast(),
                                    message.len(),
                                    libc::MSG_NOSIGNAL | libc::MSG_DONTWAIT,
                                )
                            },
                            message.len() as isize
                        );
                    }
                    receive(right.as_raw_fd(), b"one");
                    receive(right.as_raw_fd(), b"second record");
                }
            }
        }
    });
}

#[test]
fn seqpacket_pairs_cannot_retarget_owned_named_listeners() {
    use std::os::unix::ffi::OsStrExt;
    let directory = TempDir::new();
    let pathname = Address::new(directory.0.join("socket").as_os_str().as_bytes(), false);
    let abstract_name = Address::new(directory.0.as_os_str().as_bytes(), true);
    // These are created by the unfiltered harness thread, before the worker.
    let listeners = [pathname.listener(), abstract_name.listener()];
    filtered(move || {
        for target in [pathname, abstract_name] {
            let (left, right) =
                pair(libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK);
            assert_eq!(target.connect(left.as_raw_fd()), -1, "must not reconnect");
            disconnect_fails(left.as_raw_fd());
            transfer(left.as_raw_fd(), right.as_raw_fd(), b"still anonymous");
            addressed_sends(left.as_raw_fd(), Some(right.as_raw_fd()), &target);
            transfer(right.as_raw_fd(), left.as_raw_fd(), b"peer still intact");

            // Closing the peer must not turn the surviving endpoint into a
            // fresh named connector.
            drop(right);
            assert_eq!(target.connect(left.as_raw_fd()), -1, "peer-close reconnect");
            disconnect_fails(left.as_raw_fd());
            addressed_sends(left.as_raw_fd(), None, &target);

            for shutdown_peer in [false, true] {
                let (left, right) =
                    pair(libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK);
                let fd = if shutdown_peer {
                    right.as_raw_fd()
                } else {
                    left.as_raw_fd()
                };
                assert_eq!(unsafe { libc::shutdown(fd, libc::SHUT_RDWR) }, 0);
                assert_eq!(target.connect(left.as_raw_fd()), -1, "shutdown reconnect");
                disconnect_fails(left.as_raw_fd());
                addressed_sends(left.as_raw_fd(), None, &target);
            }
        }
    });
    for listener in listeners {
        let accepted = unsafe {
            libc::accept4(
                listener.as_raw_fd(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            )
        };
        let error = io::Error::last_os_error();
        if accepted >= 0 {
            drop(unsafe { OwnedFd::from_raw_fd(accepted) });
        }
        assert_eq!(
            accepted, -1,
            "named listener received an anonymous-pair connection"
        );
        assert_eq!(error.raw_os_error(), Some(libc::EAGAIN), "{error}");
    }
}

#[test]
fn network_namespace_and_uring_creation_remain_denied() {
    let namespace = File::open("/proc/self/ns/net").unwrap();
    filtered(move || {
        for domain in [
            libc::AF_UNIX,
            libc::AF_NETLINK,
            libc::AF_VSOCK,
            libc::AF_PACKET,
        ] {
            for kind in [
                libc::SOCK_STREAM,
                libc::SOCK_SEQPACKET,
                libc::SOCK_DGRAM,
                libc::SOCK_RAW,
            ] {
                let result = unsafe { libc::socket(domain, kind | libc::SOCK_CLOEXEC, 0) };
                let error = io::Error::last_os_error();
                if result >= 0 {
                    drop(unsafe { OwnedFd::from_raw_fd(result) });
                }
                assert_eq!(result, -1, "ordinary socket domain {domain}, type {kind}");
                assert_eq!(error.raw_os_error(), Some(libc::EPERM), "{error}");
            }
        }
        for domain in [
            libc::AF_UNIX,
            libc::AF_INET,
            libc::AF_INET6,
            libc::AF_NETLINK,
            libc::AF_VSOCK,
            libc::AF_PACKET,
            libc::AF_UNSPEC,
            -1,
        ] {
            for kind in [
                0,
                libc::SOCK_STREAM,
                libc::SOCK_SEQPACKET,
                libc::SOCK_DGRAM,
                libc::SOCK_RAW,
                libc::SOCK_RDM,
                -1,
            ] {
                if domain == libc::AF_UNIX
                    && [libc::SOCK_STREAM, libc::SOCK_SEQPACKET].contains(&kind)
                {
                    continue;
                }
                for flags in [
                    0,
                    libc::SOCK_CLOEXEC,
                    libc::SOCK_NONBLOCK,
                    libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
                ] {
                    let mut fds = [-1; 2];
                    let result =
                        unsafe { libc::socketpair(domain, kind | flags, 0, fds.as_mut_ptr()) };
                    let error = io::Error::last_os_error();
                    if result == 0 {
                        for fd in fds {
                            drop(unsafe { OwnedFd::from_raw_fd(fd) });
                        }
                    }
                    assert_eq!(result, -1, "socketpair domain {domain}, type {kind:#x}");
                    assert_eq!(error.raw_os_error(), Some(libc::EPERM), "{error}");
                }
            }
        }
        for flag in [
            libc::CLONE_NEWNS,
            libc::CLONE_NEWCGROUP,
            libc::CLONE_NEWUTS,
            libc::CLONE_NEWIPC,
            libc::CLONE_NEWUSER,
            libc::CLONE_NEWPID,
            libc::CLONE_NEWNET,
        ] {
            eperm(
                unsafe { libc::syscall(libc::SYS_unshare, flag) },
                "unshare namespace",
            );
            let result = unsafe {
                libc::syscall(
                    libc::SYS_clone,
                    flag | libc::SIGCHLD,
                    0usize,
                    0usize,
                    0usize,
                    0usize,
                )
            };
            // If a regression permits clone, immediately exit only that child.
            if result == 0 {
                unsafe { libc::_exit(99) }
            }
            let error = io::Error::last_os_error();
            if result > 0 {
                unsafe {
                    libc::waitpid(result as libc::pid_t, std::ptr::null_mut(), 0);
                }
            }
            assert_eq!(result, -1, "namespace clone {flag:#x}");
            assert_eq!(error.raw_os_error(), Some(libc::EPERM), "{error}");
        }
        for flag in [0, libc::CLONE_NEWNET] {
            eperm(
                unsafe { libc::syscall(libc::SYS_setns, namespace.as_raw_fd(), flag) },
                "setns owned net namespace",
            );
        }
        let result = unsafe { libc::syscall(libc::SYS_clone3, 0usize, 0usize) };
        assert_eq!(result, -1);
        assert_eq!(
            io::Error::last_os_error().raw_os_error(),
            Some(libc::ENOSYS)
        );
        let mut params = [0u64; 32];
        eperm(
            unsafe { libc::syscall(libc::SYS_io_uring_setup, 1u32, params.as_mut_ptr()) },
            "io_uring_setup",
        );
    });
}

fn wait_bounded(mut child: Child) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                assert!(status.success(), "child status: {status}");
                return;
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(10)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("child did not finish successfully within 10s: {result:?}");
            }
        }
    }
}

const FD_PROBE_ENV: &str = "OPENBUFF_SECCOMP_CLOEXEC_CANARY";
const FD_PROBE_ACK: &str = "OPENBUFF_SECCOMP_CLOEXEC_ACK";

// Invoked as an exact Rust-test subprocess after exec, not from a fork callback.
// The callback below only returns Ok(()); /proc traversal happens after exec.
#[test]
fn cloexec_child_probe() {
    let Ok(targets) = std::env::var(FD_PROBE_ENV) else {
        return;
    };
    let acknowledgment = std::env::var_os(FD_PROBE_ACK).expect("fd probe acknowledgment path");
    let targets: Vec<_> = targets.split('|').collect();
    assert_eq!(targets.len(), 2);
    for entry in fs::read_dir("/proc/self/fd").unwrap() {
        let path = entry.unwrap().path();
        // The read_dir descriptor may disappear during traversal.
        if let Ok(target) = fs::read_link(path) {
            assert!(
                !targets
                    .iter()
                    .any(|expected| target.as_os_str() == *expected),
                "CLOEXEC socket leaked through exec: {}",
                target.display()
            );
        }
    }
    fs::write(acknowledgment, b"fd-probe-ok").expect("write fd probe acknowledgment");
}

#[test]
fn real_rust_exec_paths_preserve_error_channel_and_cloexec() {
    let executable = std::env::current_exe().unwrap();
    let directory = TempDir::new();
    let nonexistent = directory.0.join("genuinely-nonexistent-executable");
    assert!(!nonexistent.exists());
    filtered(move || {
        let (left, right) = pair(libc::SOCK_SEQPACKET | libc::SOCK_CLOEXEC);
        let targets = [left.as_raw_fd(), right.as_raw_fd()]
            .map(|fd| {
                fs::read_link(format!("/proc/self/fd/{fd}"))
                    .unwrap()
                    .into_os_string()
                    .into_string()
                    .unwrap()
            })
            .join("|");
        for with_pre_exec in [false, true] {
            let mut command = Command::new("/usr/bin/true");
            command.env_remove(FD_PROBE_ENV).env_remove(FD_PROBE_ACK);
            if with_pre_exec {
                unsafe {
                    command.pre_exec(|| Ok(()));
                }
            }
            wait_bounded(command.spawn().expect("real /usr/bin/true spawn"));

            let acknowledgment = directory.0.join(if with_pre_exec {
                "probe-pre-exec.ok"
            } else {
                "probe-ordinary.ok"
            });
            let mut probe = Command::new(&executable);
            probe
                .args([
                    "--exact",
                    "exec::linux_sandbox::security_tests::cloexec_child_probe",
                    "--nocapture",
                ])
                .env(FD_PROBE_ENV, &targets)
                .env(FD_PROBE_ACK, &acknowledgment);
            if with_pre_exec {
                unsafe {
                    probe.pre_exec(|| Ok(()));
                }
            }
            wait_bounded(probe.spawn().expect("post-exec fd checker"));
            assert_eq!(fs::read(&acknowledgment).unwrap(), b"fd-probe-ok");
            fs::remove_file(acknowledgment).unwrap();
        }
        let mut missing = Command::new(nonexistent);
        missing.env_remove(FD_PROBE_ENV).env_remove(FD_PROBE_ACK);
        unsafe {
            missing.pre_exec(|| Ok(()));
        }
        let error = match missing.spawn() {
            Err(error) => error,
            Ok(mut child) => {
                let _ = child.kill();
                let _ = child.wait();
                panic!("nonexistent exec incorrectly reported spawn success");
            }
        };
        assert_eq!(
            error.raw_os_error(),
            Some(libc::ENOENT),
            "must preserve Rust's genuine exec-error report, not EPERM: {error}"
        );
        // Keep both CLOEXEC descriptors alive until every child has exited.
        transfer(
            left.as_raw_fd(),
            right.as_raw_fd(),
            b"parent descriptors survived",
        );
    });
}
