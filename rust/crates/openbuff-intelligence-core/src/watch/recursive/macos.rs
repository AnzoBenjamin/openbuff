//! File-granularity FSEvents on a private serial dispatch queue. No run loop
//! or thread affinity is required of the client polling the watcher.
use super::{Action, Batch};
use crate::watch::normalize_under_root;
use std::path::Path;

#[cfg(target_os = "macos")]
pub(super) use native::subscribe;

const MUST_SCAN: u32 = 0x01;
const DROPPED: u32 = 0x02 | 0x04;
const IDS_WRAPPED: u32 = 0x08;
const HISTORY_DONE: u32 = 0x10;
const ROOT_CHANGED: u32 = 0x20;
const MOUNT_CHANGED: u32 = 0x40 | 0x80;
const CREATED_REMOVED_RENAMED: u32 = 0x100 | 0x200 | 0x800;

fn record(batch: &mut Batch, root: &Path, path: &Path, flags: u32) -> Result<(), &'static str> {
    if flags & ROOT_CHANGED != 0 {
        return Err("fsevents-root-changed");
    }
    if flags & MOUNT_CHANGED != 0 {
        return Err("fsevents-mount-changed");
    }
    if flags & (DROPPED | IDS_WRAPPED) != 0 {
        batch.loss("fsevents-history-lost");
        return Ok(());
    }
    if flags & HISTORY_DONE != 0 || batch.gap.is_some() {
        return Ok(());
    }
    let Some(relative) = normalize_under_root(root, path) else {
        batch.loss("fsevents-invalid-path");
        return Ok(());
    };
    if flags & MUST_SCAN != 0 {
        if relative.is_empty() {
            batch.loss("fsevents-must-scan");
        } else {
            batch.push(relative, Action::Gap("fsevents-must-scan"));
        }
    } else if !relative.is_empty() {
        // A rename has no pairing token, and a coalesced removal can be
        // followed by recreation. Resolve both sides against current state.
        let action = if flags & CREATED_REMOVED_RENAMED != 0 {
            Action::Rescan
        } else {
            Action::Changed
        };
        batch.push(relative, action);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
mod native {
    use super::{record, Batch, Path};
    use crate::watch::recursive::Producer;
    use std::ffi::{c_char, c_void, CStr, CString, OsStr};
    use std::mem::{self, MaybeUninit};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::PathBuf;
    use std::ptr::{addr_of, null, null_mut};
    use std::sync::{Arc, Mutex};

    type Ref = *mut c_void;
    type Callback = unsafe extern "C" fn(Ref, Ref, usize, Ref, *const u32, *const u64);
    #[repr(C)]
    struct Context {
        version: isize,
        info: Ref,
        retain: unsafe extern "C" fn(*const c_void) -> *const c_void,
        release: unsafe extern "C" fn(*const c_void),
        copy_description: Option<unsafe extern "C" fn(*const c_void) -> Ref>,
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFTypeArrayCallBacks: [usize; 5];
        fn CFStringCreateWithFileSystemRepresentation(allocator: Ref, s: *const c_char) -> Ref;
        fn CFArrayCreate(
            allocator: Ref,
            values: *const Ref,
            count: isize,
            callbacks: *const c_void,
        ) -> Ref;
        fn CFRelease(value: Ref);
    }
    #[link(name = "CoreServices", kind = "framework")]
    extern "C" {
        fn FSEventStreamCreate(
            allocator: Ref,
            callback: Callback,
            context: *mut Context,
            paths: Ref,
            since: u64,
            latency: f64,
            flags: u32,
        ) -> Ref;
        fn FSEventStreamSetDispatchQueue(stream: Ref, queue: Ref);
        fn FSEventStreamStart(stream: Ref) -> u8;
        fn FSEventStreamFlushSync(stream: Ref);
        fn FSEventStreamStop(stream: Ref);
        fn FSEventStreamInvalidate(stream: Ref);
        fn FSEventStreamRelease(stream: Ref);
    }
    #[link(name = "System")]
    extern "C" {
        fn dispatch_queue_create(label: *const c_char, attr: *const c_void) -> Ref;
        fn dispatch_release(object: Ref);
    }

    struct Shared {
        root: PathBuf,
        pending: Mutex<Result<Batch, &'static str>>,
    }

    // The stream owns a strong reference for the lifetime of its context,
    // including asynchronous invalidation. The watcher holds a separate Arc.
    unsafe extern "C" fn retain(info: *const c_void) -> *const c_void {
        unsafe { Arc::increment_strong_count(info.cast::<Shared>()) };
        info
    }
    unsafe extern "C" fn release(info: *const c_void) {
        unsafe { Arc::decrement_strong_count(info.cast::<Shared>()) };
    }

    unsafe extern "C" fn receive(
        _: Ref,
        info: Ref,
        count: usize,
        paths: Ref,
        flags: *const u32,
        _: *const u64,
    ) {
        // Without UseCFTypes the API supplies count C strings and count flags,
        // valid only for this callback. Copy only the bounded relative paths.
        let shared = unsafe { &*info.cast::<Shared>() };
        let Ok(mut pending) = shared.pending.lock() else {
            return;
        };
        let Ok(batch) = &mut *pending else { return };
        if paths.is_null() || flags.is_null() {
            batch.loss("fsevents-invalid-batch");
            return;
        }
        for i in 0..count {
            let raw = unsafe { *paths.cast::<*const c_char>().add(i) };
            if raw.is_null() {
                batch.loss("fsevents-invalid-path");
                continue;
            }
            let path = Path::new(OsStr::from_bytes(unsafe { CStr::from_ptr(raw) }.to_bytes()));
            if let Err(reason) = record(batch, &shared.root, path, unsafe { *flags.add(i) }) {
                *pending = Err(reason);
                break;
            }
        }
    }

    struct Stream {
        queue: Ref,
        stream: Ref,
        shared: Arc<Shared>,
        identity: (u64, u64),
    }

    // Dispatch and FSEvents handles may move across threads. Only the watcher
    // controls them, through &mut self. The callback accesses only Shared.
    unsafe impl Send for Stream {}

    impl Producer for Stream {
        fn adapter(&self) -> &'static str {
            "macos-fsevents"
        }

        fn drain(&mut self) -> Result<Batch, &'static str> {
            if root_identity(&self.shared.root)? != self.identity {
                return Err("fsevents-root-changed");
            }
            // Flush before taking the lock: the synchronous barrier may wait
            // for receive() to finish on the private dispatch queue.
            unsafe { FSEventStreamFlushSync(self.stream) };
            let mut pending = self
                .shared
                .pending
                .lock()
                .map_err(|_| "fsevents-callback-failed")?;
            mem::replace(&mut *pending, Ok(Batch::default()))
        }
    }

    impl Drop for Stream {
        fn drop(&mut self) {
            unsafe {
                FSEventStreamStop(self.stream);
                FSEventStreamInvalidate(self.stream);
                FSEventStreamRelease(self.stream);
                dispatch_release(self.queue);
            }
        }
    }

    fn root_identity(root: &Path) -> Result<(u64, u64), &'static str> {
        let meta = root
            .symlink_metadata()
            .map_err(|_| "fsevents-root-unavailable")?;
        if !meta.is_dir() {
            return Err("fsevents-root-changed");
        }
        Ok((meta.dev(), meta.ino()))
    }

    pub(crate) fn subscribe(root: &Path) -> Result<Box<dyn Producer>, &'static str> {
        const NO_DEFER: u32 = 0x02;
        const WATCH_ROOT: u32 = 0x04;
        const FILE_EVENTS: u32 = 0x10;
        let identity = root_identity(root)?;
        let path =
            CString::new(root.as_os_str().as_bytes()).map_err(|_| "fsevents-invalid-root")?;
        let mut stat = MaybeUninit::<libc::statfs>::uninit();
        if unsafe { libc::statfs(path.as_ptr(), stat.as_mut_ptr()) } != 0
            || unsafe { stat.assume_init() }.f_flags & libc::MNT_LOCAL as u32 == 0
        {
            return Err("fsevents-unsupported-filesystem");
        }
        let shared = Arc::new(Shared {
            root: root.to_owned(),
            pending: Mutex::new(Ok(Batch::default())),
        });
        let mut context = Context {
            version: 0,
            info: Arc::as_ptr(&shared).cast_mut().cast(),
            retain,
            release,
            copy_description: None,
        };
        // The array retains the string, and the stream copies the paths and
        // context. Balance every Create even on a partially failed startup.
        unsafe {
            let string = CFStringCreateWithFileSystemRepresentation(null_mut(), path.as_ptr());
            if string.is_null() {
                return Err("fsevents-invalid-root");
            }
            let paths = CFArrayCreate(
                null_mut(),
                &string,
                1,
                addr_of!(kCFTypeArrayCallBacks).cast(),
            );
            CFRelease(string);
            if paths.is_null() {
                return Err("fsevents-paths-failed");
            }
            let stream = FSEventStreamCreate(
                null_mut(),
                receive,
                &mut context,
                paths,
                u64::MAX,
                0.01,
                NO_DEFER | WATCH_ROOT | FILE_EVENTS,
            );
            CFRelease(paths);
            if stream.is_null() {
                return Err("fsevents-create-failed");
            }
            let queue = dispatch_queue_create(c"org.openbuff.watch".as_ptr(), null());
            if queue.is_null() {
                FSEventStreamRelease(stream);
                return Err("fsevents-queue-failed");
            }
            FSEventStreamSetDispatchQueue(stream, queue);
            if FSEventStreamStart(stream) == 0 {
                FSEventStreamInvalidate(stream);
                FSEventStreamRelease(stream);
                dispatch_release(queue);
                return Err("fsevents-start-failed");
            }
            Ok(Box::new(Stream {
                queue,
                stream,
                shared,
                identity,
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn coalesced_changes_require_current_state_and_coverage_loss_is_explicit() {
        let root = Path::new("/repo");
        let mut batch = Batch::default();
        record(&mut batch, root, Path::new("/repo/音.ts"), 0x300).unwrap();
        record(&mut batch, root, Path::new("/repo/src"), MUST_SCAN).unwrap();
        assert_eq!(
            batch.entries,
            vec![
                ("音.ts".into(), Action::Rescan),
                ("src".into(), Action::Gap("fsevents-must-scan")),
            ]
        );
        record(&mut batch, root, root, MUST_SCAN | DROPPED).unwrap();
        assert!(batch.entries.is_empty());
        assert_eq!(batch.gap, Some("fsevents-history-lost"));
        assert!(record(&mut batch, root, root, ROOT_CHANGED).is_err());
        assert!(record(&mut batch, root, root, MOUNT_CHANGED).is_err());
    }

    #[test]
    fn wrong_root_is_never_a_relative_change() {
        let mut batch = Batch::default();
        record(
            &mut batch,
            Path::new("/repo"),
            Path::new("/repo-other/a"),
            0x1000,
        )
        .unwrap();
        assert_eq!(batch.gap, Some("fsevents-invalid-path"));
    }
}
