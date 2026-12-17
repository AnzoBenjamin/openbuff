//! Linux watches bind to directory identities, not reusable path names. Keep
//! both map directions synchronized when an inode moves or a path is replaced.
use super::{NativeWorkspaceWatcher, WatchEventKind};
use std::ffi::CString;
use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};
use std::path::Path;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct DirectoryIdentity {
    device: u64,
    inode: u64,
}

impl DirectoryIdentity {
    fn read(path: &Path) -> Option<Self> {
        let metadata = std::fs::symlink_metadata(path).ok()?;
        (metadata.is_dir() && !metadata.is_symlink()).then_some(Self {
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
}

impl NativeWorkspaceWatcher {
    pub(super) fn inotify_identity_matches(&self, wd: i32, rel: &str) -> bool {
        self.wd_to_rel_dir.get(&wd).is_some_and(|path| path == rel)
            && self.rel_dir_to_wd.get(rel) == Some(&wd)
            && self.wd_identities.get(&wd).is_some_and(|&identity| {
                DirectoryIdentity::read(&self.canonical_root.join(rel)) == Some(identity)
            })
    }

    pub(super) fn forget_inotify_watch(&mut self, wd: i32) {
        if let Some(rel) = self.wd_to_rel_dir.remove(&wd) {
            if self.rel_dir_to_wd.get(&rel) == Some(&wd) {
                self.rel_dir_to_wd.remove(&rel);
            }
        }
        self.wd_identities.remove(&wd);
    }

    fn retire_inotify_watch(&mut self, wd: i32) {
        self.forget_inotify_watch(wd);
        // Its queued IN_IGNORED has no mapping and cannot revoke a replacement.
        // A root recovery pass replaces the fd and drops the old backlog too.
        unsafe { libc::inotify_rm_watch(self.inotify_fd, wd) };
    }

    pub(super) fn retire_inotify_subtree(&mut self, rel: &str) {
        let descriptors: Vec<_> = self
            .rel_dir_to_wd
            .iter()
            .filter(|(path, _)| {
                rel.is_empty()
                    || path.as_str() == rel
                    || path
                        .strip_prefix(rel)
                        .is_some_and(|rest| rest.starts_with('/'))
            })
            .map(|(_, &wd)| wd)
            .collect();
        for wd in descriptors {
            self.retire_inotify_watch(wd);
        }
    }

    pub(super) fn add_inotify_watch(
        &mut self,
        abs_dir: &Path,
        rel_dir: &str,
    ) -> Result<bool, WatchEventKind> {
        let gap = |reason: &str| WatchEventKind::Gap {
            reason: reason.into(),
        };
        let identity =
            DirectoryIdentity::read(abs_dir).ok_or_else(|| gap("inotify-directory-unavailable"))?;
        if let Some(&wd) = self.rel_dir_to_wd.get(rel_dir) {
            if self.inotify_identity_matches(wd, rel_dir) {
                return Ok(true);
            }
            self.retire_inotify_watch(wd);
        }
        // inotify_add_watch returns the existing descriptor for a moved inode.
        // Allow that remapping even when the watch budget is full.
        if self.wd_to_rel_dir.len() >= self.max_watchers
            && !self.wd_identities.values().any(|id| *id == identity)
        {
            return Err(gap("max-watchers-exceeded"));
        }
        let c_path = CString::new(abs_dir.as_os_str().as_bytes())
            .map_err(|_| gap("invalid-directory-path"))?;
        let mask = libc::IN_CREATE
            | libc::IN_DELETE
            | libc::IN_DELETE_SELF
            | libc::IN_MODIFY
            | libc::IN_CLOSE_WRITE
            | libc::IN_ATTRIB
            | libc::IN_MOVED_FROM
            | libc::IN_MOVED_TO
            | libc::IN_MOVE_SELF
            | libc::IN_ONLYDIR
            | libc::IN_DONT_FOLLOW;
        let wd = unsafe { libc::inotify_add_watch(self.inotify_fd, c_path.as_ptr(), mask) };
        if wd < 0 {
            return Err(gap(&format!(
                "inotify-add-watch-failed:{}",
                std::io::Error::last_os_error().raw_os_error().unwrap_or(-1)
            )));
        }
        // A pathname can change while the kernel installs the watch. Never
        // certify it if the directory we inspected no longer occupies the path.
        if DirectoryIdentity::read(abs_dir) != Some(identity) {
            self.retire_inotify_watch(wd);
            return Err(gap("inotify-directory-changed-during-subscription"));
        }
        self.forget_inotify_watch(wd);
        self.wd_to_rel_dir.insert(wd, rel_dir.to_owned());
        self.rel_dir_to_wd.insert(rel_dir.to_owned(), wd);
        self.wd_identities.insert(wd, identity);
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watch::IgnoreMatcher;

    #[test]
    fn descriptor_remapping_removes_the_old_path_and_checks_recreated_identity() {
        let root =
            std::env::temp_dir().join(format!("openbuff-inotify-identity-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("old/deep")).unwrap();
        let (mut watcher, _) =
            NativeWorkspaceWatcher::start(&root, IgnoreMatcher::default(), 8).unwrap();
        let old_wd = watcher.rel_dir_to_wd["old/deep"];
        std::fs::rename(root.join("old"), root.join("new")).unwrap();
        watcher
            .add_inotify_watch(&root.join("new/deep"), "new/deep")
            .unwrap();
        assert_eq!(watcher.rel_dir_to_wd["new/deep"], old_wd);
        assert!(!watcher.rel_dir_to_wd.contains_key("old/deep"));
        std::fs::create_dir_all(root.join("old/deep")).unwrap();
        watcher.add_inotify_watch(&root.join("old"), "old").unwrap();
        watcher
            .add_inotify_watch(&root.join("old/deep"), "old/deep")
            .unwrap();
        assert_ne!(watcher.rel_dir_to_wd["old/deep"], old_wd);
        for (&wd, rel) in &watcher.wd_to_rel_dir {
            assert!(watcher.inotify_identity_matches(wd, rel), "{wd} {rel}");
        }
        assert_eq!(watcher.wd_to_rel_dir.len(), watcher.rel_dir_to_wd.len());
        watcher.forget_inotify_watch(old_wd);
        assert!(watcher.rel_dir_to_wd.contains_key("old/deep"));
        assert!(!watcher.rel_dir_to_wd.contains_key("new/deep"));
        drop(watcher);
        std::fs::remove_dir_all(root).unwrap();
    }
}
