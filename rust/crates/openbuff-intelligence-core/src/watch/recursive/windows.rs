//! ReadDirectoryChangesW delivers FILE_NOTIFY_INFORMATION records with byte
//! offsets and counted (not terminated) UTF-16 names.
use super::{Action, Batch};

#[cfg(windows)]
pub(super) use native::subscribe;

fn decode(mut bytes: &[u8], batch: &mut Batch) {
    let mut old_name = None;
    loop {
        let Some(header) = bytes.get(..12) else {
            return batch.loss("windows-invalid-notification");
        };
        let field = |n: usize| u32::from_le_bytes(header[n..n + 4].try_into().unwrap());
        let next = field(0) as usize;
        let action = field(4);
        let len = field(8) as usize;
        if len == 0
            || len % 2 != 0
            || len > bytes.len() - 12
            || (next != 0 && (next % 4 != 0 || next < 12 + len || next >= bytes.len()))
        {
            return batch.loss("windows-invalid-notification");
        }
        let units = bytes[12..12 + len]
            .chunks_exact(2)
            .map(|b| u16::from_le_bytes([b[0], b[1]]));
        let Ok(name) = char::decode_utf16(units).collect::<Result<String, _>>() else {
            return batch.loss("windows-invalid-utf16");
        };
        let path = name.replace('\\', "/");
        // Pair only adjacent OLD_NAME / NEW_NAME records in this completion.
        // Crossing a buffer or scope boundary becomes delete plus add.
        if action != 5 {
            if let Some(from) = old_name.take() {
                batch.push(from, Action::Removed);
            }
        }
        match action {
            1 => batch.push(path, Action::Rescan),
            2 => batch.push(path, Action::Removed),
            3 => batch.push(path, Action::Changed),
            4 => old_name = Some(path),
            5 => batch.push(
                path,
                old_name.take().map_or(Action::Rescan, Action::Renamed),
            ),
            _ => return batch.loss("windows-invalid-action"),
        }
        if next == 0 {
            if let Some(from) = old_name {
                batch.push(from, Action::Removed);
            }
            break;
        }
        bytes = &bytes[next..];
    }
}

#[cfg(windows)]
mod native {
    use super::{decode, Batch};
    use crate::watch::recursive::Producer;
    use std::cell::UnsafeCell;
    use std::ffi::c_void;
    use std::fs::{File, OpenOptions};
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use std::path::Path;
    use std::ptr::{addr_of_mut, null, null_mut};
    use std::sync::mpsc::{channel, Receiver, Sender};
    use std::thread::{self, JoinHandle};

    const ERROR_IO_PENDING: i32 = 997;
    const ERROR_NOTIFY_ENUM_DIR: i32 = 1022;
    const CAPACITY: usize = 64 * 1024;

    #[repr(C)]
    struct Overlapped {
        internal: usize,
        internal_high: usize,
        offsets: [u32; 2],
        event: RawHandle,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(root: *const u16) -> u32;
        fn GetFinalPathNameByHandleW(file: RawHandle, name: *mut u16, len: u32, flags: u32) -> u32;
        fn CreateEventW(
            attributes: *const c_void,
            manual: i32,
            initial: i32,
            name: *const u16,
        ) -> RawHandle;
        fn ResetEvent(event: RawHandle) -> i32;
        fn WaitForSingleObject(event: RawHandle, timeout: u32) -> u32;
        fn ReadDirectoryChangesW(
            directory: RawHandle,
            buffer: *mut c_void,
            length: u32,
            subtree: i32,
            filter: u32,
            returned: *mut u32,
            request: *mut Overlapped,
            callback: Option<unsafe extern "system" fn(u32, u32, *mut Overlapped)>,
        ) -> i32;
        fn GetOverlappedResult(
            file: RawHandle,
            request: *const Overlapped,
            bytes: *mut u32,
            wait: i32,
        ) -> i32;
        fn CancelIoEx(file: RawHandle, request: *const Overlapped) -> i32;
    }

    // The worker never moves or inspects this storage while the kernel owns
    // the request. DWORD alignment is required for FILE_NOTIFY_INFORMATION.
    struct Storage {
        request: Overlapped,
        buffer: [u32; CAPACITY / 4],
    }

    struct Reader<'a> {
        directory: File,
        event: OwnedHandle,
        storage: &'a UnsafeCell<Storage>,
        pending: bool,
        root: Vec<u16>,
        current: Vec<u16>,
    }

    impl Reader<'_> {
        fn arm(&mut self) -> Result<(), &'static str> {
            // Name changes (files and directories), attributes, size, write
            // time and creation. Reading the tree must not generate events.
            const FILTER: u32 = 1 | 2 | 4 | 8 | 16 | 64;
            let event = self.event.as_raw_handle();
            let storage = self.storage.get();
            unsafe {
                if ResetEvent(event) == 0 {
                    return Err("windows-event-reset-failed");
                }
                (*storage).request = Overlapped {
                    internal: 0,
                    internal_high: 0,
                    offsets: [0; 2],
                    event,
                };
                let ok = ReadDirectoryChangesW(
                    self.directory.as_raw_handle(),
                    addr_of_mut!((*storage).buffer).cast(),
                    CAPACITY as u32,
                    1,
                    FILTER,
                    null_mut(),
                    addr_of_mut!((*storage).request),
                    None,
                );
                if ok == 0 && io::Error::last_os_error().raw_os_error() != Some(ERROR_IO_PENDING) {
                    return Err("windows-subscribe-failed");
                }
            }
            self.pending = true;
            Ok(())
        }

        fn drain(&mut self) -> Result<Batch, &'static str> {
            // ReadDirectoryChangesW reports children only. Check that the
            // open directory still names the admitted canonical root.
            let file = self.directory.as_raw_handle();
            let len = unsafe {
                GetFinalPathNameByHandleW(
                    file,
                    self.current.as_mut_ptr(),
                    self.current.len() as u32,
                    0,
                )
            } as usize;
            if len != self.root.len() || self.current[..len] != self.root[..] {
                return Err("windows-watch-root-changed");
            }
            let mut batch = Batch::default();
            for _ in 0..32 {
                match unsafe { WaitForSingleObject(self.event.as_raw_handle(), 0) } {
                    258 => return Ok(batch), // WAIT_TIMEOUT
                    0 => {}
                    _ => return Err("windows-watch-wait-failed"),
                }
                let storage = self.storage.get();
                let mut bytes = 0;
                let ok = unsafe {
                    GetOverlappedResult(file, addr_of_mut!((*storage).request), &mut bytes, 1)
                };
                self.pending = false;
                if ok == 0
                    && io::Error::last_os_error().raw_os_error() != Some(ERROR_NOTIFY_ENUM_DIR)
                {
                    return Err("windows-watch-disconnected");
                }
                if ok == 0 || bytes == 0 || bytes as usize > CAPACITY {
                    batch.loss("windows-notification-overflow");
                } else {
                    // Completion returned ownership to us until the next arm.
                    let data = unsafe {
                        std::slice::from_raw_parts(
                            addr_of_mut!((*storage).buffer).cast::<u8>(),
                            bytes as usize,
                        )
                    };
                    decode(data, &mut batch);
                }
                // Windows buffers changes on this handle between reads.
                self.arm()?;
                if batch.gap.is_some() {
                    return Ok(batch);
                }
            }
            batch.loss("windows-drain-budget-exceeded");
            Ok(batch)
        }
    }

    impl Drop for Reader<'_> {
        fn drop(&mut self) {
            if self.pending {
                // Cancellation races completion. In both cases wait for the
                // final result before freeing the event, buffer or OVERLAPPED.
                unsafe {
                    let file = self.directory.as_raw_handle();
                    let request = addr_of_mut!((*self.storage.get()).request);
                    CancelIoEx(file, request);
                    GetOverlappedResult(file, request, &mut 0, 1);
                }
            }
        }
    }

    // Keep one issuing thread alive across short-lived service connections.
    // It blocks on the command channel, with a read armed even during startup.
    struct Subscription {
        requests: Option<Sender<()>>,
        replies: Receiver<Result<Batch, &'static str>>,
        worker: Option<JoinHandle<()>>,
    }

    impl Producer for Subscription {
        fn adapter(&self) -> &'static str {
            "windows-readdirectorychangesw"
        }

        fn drain(&mut self) -> Result<Batch, &'static str> {
            self.requests
                .as_ref()
                .unwrap()
                .send(())
                .map_err(|_| "windows-worker-stopped")?;
            self.replies.recv().map_err(|_| "windows-worker-stopped")?
        }
    }

    impl Drop for Subscription {
        fn drop(&mut self) {
            self.requests.take();
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
        }
    }

    pub(crate) fn subscribe(root: &Path) -> Result<Box<dyn Producer>, &'static str> {
        const FILE_LIST_DIRECTORY: u32 = 1;
        const BACKUP_SEMANTICS: u32 = 0x0200_0000;
        const OVERLAPPED: u32 = 0x4000_0000;
        const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        let wide: Vec<_> = root.as_os_str().encode_wide().collect();
        // canonicalize() supplies a verbatim drive path. UNC and mapped
        // network drives cannot guarantee observation of remote edits.
        if wide.len() < 7
            || wide[..4] != [92, 92, 63, 92]
            || wide[5..7] != [58, 92]
            || !matches!(
                unsafe { GetDriveTypeW([wide[4], 58, 92, 0].as_ptr()) },
                2 | 3 | 6
            )
        {
            return Err("windows-unsupported-filesystem");
        }
        let directory = OpenOptions::new()
            .access_mode(FILE_LIST_DIRECTORY)
            .share_mode(1 | 2 | 4)
            .custom_flags(BACKUP_SEMANTICS | OVERLAPPED | OPEN_REPARSE_POINT)
            .open(root)
            .map_err(|_| "windows-watch-open-failed")?;
        let event = unsafe { CreateEventW(null(), 1, 0, null()) };
        if event.is_null() {
            return Err("windows-event-create-failed");
        }
        let event = unsafe { OwnedHandle::from_raw_handle(event) };
        let (requests, commands) = channel();
        let (results, replies) = channel();
        let worker = thread::Builder::new()
            .name("openbuff-watch".into())
            .spawn(move || {
                let storage = UnsafeCell::new(Storage {
                    request: Overlapped {
                        internal: 0,
                        internal_high: 0,
                        offsets: [0; 2],
                        event: null_mut(),
                    },
                    buffer: [0; CAPACITY / 4],
                });
                let mut reader = Reader {
                    directory,
                    event,
                    storage: &storage,
                    pending: false,
                    current: vec![0; wide.len() + 1],
                    root: wide,
                };
                let mut reply = reader.arm().map(|_| Batch::default());
                loop {
                    let failed = reply.is_err();
                    if results.send(reply).is_err() || failed || commands.recv().is_err() {
                        break;
                    }
                    reply = reader.drain();
                }
            })
            .map_err(|_| "windows-worker-start-failed")?;
        let subscription = Subscription {
            requests: Some(requests),
            replies,
            worker: Some(worker),
        };
        // Handshake only after the first overlapped request is armed.
        subscription
            .replies
            .recv()
            .map_err(|_| "windows-worker-stopped")??;
        Ok(Box::new(subscription))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(action: u32, name: &str, last: bool) -> Vec<u8> {
        let name: Vec<_> = name.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let size = (12 + name.len()).next_multiple_of(4);
        let mut bytes = vec![0; size];
        if !last {
            bytes[..4].copy_from_slice(&(size as u32).to_le_bytes());
        }
        bytes[4..8].copy_from_slice(&action.to_le_bytes());
        bytes[8..12].copy_from_slice(&(name.len() as u32).to_le_bytes());
        bytes[12..12 + name.len()].copy_from_slice(&name);
        bytes
    }

    #[test]
    fn adjacent_and_split_rename_records_are_distinct() {
        let mut batch = Batch::default();
        let records = [record(4, "src\\音.ts", false), record(5, "src\\𐐀.ts", true)].concat();
        decode(&records, &mut batch);
        decode(&record(4, "old", true), &mut batch);
        decode(&record(5, "new", true), &mut batch);
        assert_eq!(
            batch.entries,
            vec![
                ("src/𐐀.ts".into(), Action::Renamed("src/音.ts".into())),
                ("old".into(), Action::Removed),
                ("new".into(), Action::Rescan),
            ]
        );
    }

    #[test]
    fn malformed_notifications_collapse_to_a_gap() {
        let mut bad_offset = record(3, "abc", true);
        bad_offset[0] = 4;
        let mut bad_utf16 = record(1, "a", true);
        bad_utf16[13] = 0xd8;
        let mut odd_length = record(2, "a", true);
        odd_length[8] = 1;
        for invalid in [
            vec![],
            vec![0; 10],
            bad_offset,
            bad_utf16,
            odd_length,
            record(6, "a", true),
        ] {
            let mut batch = Batch::default();
            decode(&invalid, &mut batch);
            assert!(batch.gap.is_some());
            assert!(batch.entries.is_empty());
        }
    }
}
