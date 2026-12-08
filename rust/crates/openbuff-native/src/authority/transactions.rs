//! Durable workspace file groups. Recovery requires both content and the
//! physical file/directory identities captured before the first publication.
use super::*;
use serde::{Deserialize, Serialize};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS file_transactions(
  id TEXT PRIMARY KEY, ticket TEXT NOT NULL, epoch INTEGER NOT NULL,
  fingerprint TEXT NOT NULL, phase TEXT NOT NULL, stages TEXT NOT NULL,
  attempted INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS file_transaction_paths(
  id TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(id, scope)
);
CREATE INDEX IF NOT EXISTS file_transaction_path_scope ON file_transaction_paths(scope);
";

#[cfg(target_os = "macos")]
#[path = "transactions_macos.rs"]
mod macos;
#[cfg(target_os = "macos")]
#[path = "transactions_macos_commit.rs"]
mod macos_commit;
#[cfg(all(test, target_os = "macos"))]
#[path = "transactions_macos_tests.rs"]
mod macos_tests;
#[cfg(not(windows))]
#[path = "transaction_fs.rs"]
mod txfs;

#[cfg(windows)]
#[path = "transactions_windows.rs"]
mod windows;

#[cfg(not(windows))]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct FileIdentity {
    pub(super) dev: u64,
    pub(super) ino: u64,
    pub(super) mode: u32,
    pub(super) hash: String,
    #[cfg(target_os = "macos")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mac_metadata: Option<macos::MetadataIdentity>,
}

#[cfg(not(windows))]
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct DirectoryIdentity {
    pub(super) dev: u64,
    pub(super) ino: u64,
}

#[cfg(not(windows))]
#[derive(Debug, Deserialize, Serialize)]
struct Stage {
    scope: String,
    parent: DirectoryIdentity,
    tag: String,
    before: Option<FileIdentity>,
    after: Option<FileIdentity>,
    #[cfg(target_os = "macos")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mac_ancestors: Option<Vec<DirectoryIdentity>>,
}

#[cfg(not(windows))]
struct Prepared {
    stage: Stage,
    content: Option<Vec<u8>>,
    mode: u32,
    generation: i64,
    #[cfg(target_os = "macos")]
    metadata_source: Option<(String, FileIdentity)>,
}

#[cfg(target_os = "linux")]
pub(super) fn anchored(directory: &File) -> PathBuf {
    use std::os::fd::AsRawFd;
    PathBuf::from(format!("/proc/self/fd/{}", directory.as_raw_fd()))
}

#[cfg(target_os = "macos")]
pub(super) use txfs::{anchored, rename_no_replace};

#[cfg(all(not(target_os = "linux"), not(target_os = "macos"), not(windows)))]
pub(super) fn anchored(directory: &File) -> PathBuf {
    use std::os::fd::AsRawFd;
    PathBuf::from(format!("/dev/fd/{}", directory.as_raw_fd()))
}

#[cfg(not(windows))]
pub(super) fn directory_identity(directory: &File) -> R<DirectoryIdentity> {
    let metadata = directory.metadata()?;
    if !metadata.is_dir() {
        return Err(Refusal::new(
            "parent-changed",
            "target parent is unavailable",
        ));
    }
    Ok(DirectoryIdentity {
        dev: metadata.dev(),
        ino: metadata.ino(),
    })
}

#[cfg(target_os = "macos")]
pub(super) use macos::file_identity;

#[cfg(all(not(windows), not(target_os = "macos")))]
pub(super) fn file_identity(path: &Path) -> R<Option<FileIdentity>> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || metadata.len() > MAX_CONTENT_BYTES as u64 {
        return Err(Refusal::new(
            "invalid-transaction-file",
            "expected a bounded regular file",
        ));
    }
    let mut reader = OpenOptions::new();
    reader.read(true);
    #[cfg(target_os = "linux")]
    reader.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = reader.open(path)?;
    let before = file.metadata()?;
    if !before.is_file() || (before.dev(), before.ino()) != (metadata.dev(), metadata.ino()) {
        return Err(Refusal::new(
            "basis-conflict",
            "file identity changed before reading",
        ));
    }
    let mut bytes = Vec::new();
    (&file)
        .take(MAX_CONTENT_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    if bytes.len() > MAX_CONTENT_BYTES
        || bytes.len() as u64 != after.len()
        || (
            before.mtime(),
            before.mtime_nsec(),
            before.ctime(),
            before.ctime_nsec(),
            before.mode(),
        ) != (
            after.mtime(),
            after.mtime_nsec(),
            after.ctime(),
            after.ctime_nsec(),
            after.mode(),
        )
    {
        return Err(Refusal::new(
            "basis-conflict",
            "file changed during the basis read",
        ));
    }
    Ok(Some(FileIdentity {
        dev: before.dev(),
        ino: before.ino(),
        mode: before.mode() & 0o777,
        hash: sha256_label(&bytes),
    }))
}

#[cfg(not(windows))]
fn remove_if_owned(path: &Path, expected: Option<&FileIdentity>) -> R<()> {
    if let Some(expected) = expected {
        if file_identity(path)?.as_ref() == Some(expected) {
            txfs::remove_file(path)?;
        }
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) fn rename_no_replace(from: &Path, to: &Path) -> R<()> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let from = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| Refusal::new("bad-scope", "invalid source name"))?;
    let to = CString::new(to.as_os_str().as_bytes())
        .map_err(|_| Refusal::new("bad-scope", "invalid destination name"))?;
    // Both names are relative to already opened parent descriptors under
    // /proc/self/fd. RENAME_NOREPLACE makes concurrent creates observable.
    // Call the kernel directly so the same operation works with glibc and musl.
    let status = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if status != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(all(not(target_os = "linux"), not(target_os = "macos"), not(windows)))]
pub(super) fn rename_no_replace(_from: &Path, _to: &Path) -> R<()> {
    Err(Refusal::new(
        "unsupported-platform",
        "native file groups require Linux directory fencing",
    ))
}

#[cfg(not(windows))]
impl Authority {
    pub(super) fn transaction_parent(&self, scope: &str, create: bool) -> R<(File, PathBuf)> {
        let target = self.resolve(scope)?;
        #[cfg(target_os = "macos")]
        let directory = macos::parent(self, scope, create)?.0;
        #[cfg(not(target_os = "macos"))]
        let directory = {
            let mut directory = self._root_gate.try_clone()?;
            let relative = Path::new(scope);
            for part in relative.parent().unwrap_or(Path::new("")).components() {
                let next = anchored(&directory).join(part.as_os_str());
                if create {
                    match txfs::create_dir(&next) {
                        Ok(()) => directory.sync_all()?,
                        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                        Err(error) => return Err(error.into()),
                    }
                }
                directory = txfs::open_directory(&next)?;
            }
            directory
        };
        directory_identity(&directory)?;
        let name = target
            .file_name()
            .ok_or_else(|| Refusal::new("bad-scope", "missing file name"))?;
        let file = anchored(&directory).join(name);
        Ok((directory, file))
    }

    fn stage_parent(&self, stage: &Stage) -> R<(File, PathBuf)> {
        let (directory, target) = self.transaction_parent(&stage.scope, false)?;
        if directory_identity(&directory)? != stage.parent {
            return Err(Refusal::new(
                "parent-changed",
                "the transaction parent was replaced",
            ));
        }
        #[cfg(target_os = "macos")]
        {
            macos::require_stage(stage)?;
            let (named, ancestors) = macos::parent(self, &stage.scope, false)?;
            if stage.mac_ancestors.as_ref() != Some(&ancestors)
                || directory_identity(&named)? != directory_identity(&directory)?
            {
                return Err(Refusal::new(
                    "parent-changed",
                    "transaction ancestry was replaced",
                ));
            }
        }
        Ok((directory, target))
    }

    #[cfg(target_os = "macos")]
    fn revalidate_held_stage(&self, stage: &Stage, directory: &File) -> R<()> {
        let (named, target) = self.stage_parent(stage)?;
        if directory_identity(&named)? != directory_identity(directory)? {
            return Err(Refusal::new(
                "parent-changed",
                "held parent no longer names the transaction parent",
            ));
        }
        if file_identity(&target)? != stage.before {
            return Err(Refusal::new(
                "basis-conflict",
                "basis changed before publication",
            ));
        }
        Ok(())
    }

    fn store_transaction_stages(&self, id: &str, stages: &[Stage]) -> R<()> {
        self.conn.execute(
            "UPDATE file_transactions SET stages = ?1 WHERE id = ?2",
            params![
                serde_json::to_string(stages).expect("serializable stage"),
                id
            ],
        )?;
        Ok(())
    }

    pub(super) fn require_available_transaction_path(&self, scope: &str) -> R<()> {
        self.require_available_legacy_path(scope)?;
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT p.id FROM file_transaction_paths p JOIN file_transactions t ON p.id = t.id
             WHERE p.scope = ?1 AND t.phase IN ('preparing', 'writing') LIMIT 1",
                [scope],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(found) = found {
            return Err(Refusal::new(
                "transaction-recovery-required",
                "this path has interrupted transaction effects",
            )
            .with(json!({"transactionId": found, "scope": scope})));
        }
        Ok(())
    }

    pub(super) fn commit_transaction(&mut self, request: &Value) -> R<Value> {
        self.commit_transaction_inner(request, None)
    }

    pub(super) fn commit_transaction_guarded(
        &mut self,
        request: &Value,
        callback: &mut dyn FnMut() -> R<()>,
    ) -> R<Value> {
        validate_publication_check(request)?;
        self.commit_transaction_inner(request, Some(callback))
    }

    fn commit_transaction_inner(
        &mut self,
        request: &Value,
        guard: Option<&mut dyn FnMut() -> R<()>>,
    ) -> R<Value> {
        if !cfg!(any(target_os = "linux", target_os = "macos")) {
            return Err(Refusal::new(
                "unsupported-platform",
                "native file groups require Linux directory fencing",
            ));
        }
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let id = text_field(request, "transactionId")?;
        if id.len() > 128 {
            return Err(Refusal::new(
                "bad-transaction",
                "transaction identity exceeds its bound",
            ));
        }
        let rows = request
            .get("changes")
            .and_then(Value::as_array)
            .filter(|rows| !rows.is_empty() && rows.len() <= 128)
            .ok_or_else(|| {
                Refusal::new("bad-transaction", "expected 1 to 128 transaction paths")
            })?;
        // Lease generations are transport fences, so they may differ during a retry.
        let normalized: Vec<Value> = rows
            .iter()
            .map(|row| {
                let mut bound = json!({
                    "scope": row.get("scope"), "basis": row.get("basis"),
                    "contentHex": row.get("contentHex"), "mode": row.get("mode"),
                    "requireParent": row.get("requireParent"),
                });
                if let Some(identity) = row.get("expectedIdentity") {
                    bound["expectedIdentity"] = identity.clone();
                }
                #[cfg(target_os = "macos")]
                if let Some(source) = row.get("securityFrom") {
                    bound["securityFrom"] = source.clone();
                }
                bound
            })
            .collect();
        // Keep historical fingerprints intact for ordinary commits. Checkpoint
        // transactions occupy a separate identity domain, including on retries.
        let fingerprint_input = if guard.is_some() {
            json!({"op": "commit-transaction-with-publication-check", "changes": normalized})
        } else {
            json!(normalized)
        };
        let fingerprint = sha256_label(
            &serde_json::to_vec(&fingerprint_input).expect("serializable transaction"),
        );
        let existing: Option<(String, i64, String, String, String)> = self.conn.query_row(
            "SELECT ticket, epoch, fingerprint, phase, outcome FROM file_transactions WHERE id = ?1",
            [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        ).optional()?;
        if let Some((owner, epoch, basis, phase, outcome)) = existing {
            if owner != ticket || epoch != record.epoch || basis != fingerprint {
                return Err(Refusal::new(
                    "transaction-identity-conflict",
                    "transaction identity already refers to a different request",
                ));
            }
            if phase == "preparing" || phase == "writing" {
                return self.recover_file_transaction(id);
            }
            return serde_json::from_str(&outcome)
                .map_err(|_| Refusal::new("store-error", "unreadable transaction outcome"));
        }

        #[cfg(target_os = "macos")]
        macos::validate_security_sources(rows)?;
        let mut seen = std::collections::BTreeSet::new();
        let mut data = Vec::with_capacity(rows.len());
        let mut left = MAX_CONTENT_BYTES;
        for row in rows {
            #[cfg(not(target_os = "macos"))]
            if row.get("securityFrom").is_some() {
                return Err(Refusal::new(
                    "unsupported-security-operation",
                    "securityFrom is a Windows file-group capability",
                ));
            }
            let scope = text_field(row, "scope")?;
            if scope.len() > 1024 || !seen.insert(scope) {
                return Err(Refusal::new(
                    "bad-transaction",
                    "duplicate or oversized path",
                ));
            }
            self.require_available_transaction_path(scope)?;
            let generation = int_field(row, "generation")?;
            self.check_lease(ticket, scope, generation)?;
            let basis = match row.get("basis") {
                Some(Value::Null) => None,
                Some(Value::String(hash)) => Some(hash.as_str()),
                _ => return Err(Refusal::new("bad-transaction", "missing exact file basis")),
            };
            let content = match row.get("contentHex") {
                Some(Value::Null) if basis.is_some() => None,
                Some(Value::String(hex)) if hex.len() <= left * 2 => {
                    let bytes = hex_decode(hex)
                        .ok_or_else(|| Refusal::new("bad-transaction", "invalid file content"))?;
                    left -= bytes.len();
                    Some(bytes)
                }
                _ => {
                    return Err(Refusal::new(
                        "bad-transaction",
                        "invalid or oversized file content",
                    ))
                }
            };
            let observed = file_identity(&self.resolve(scope)?)?.map(|file| file.hash);
            if observed.as_deref() != basis {
                return Err(
                    Refusal::new("basis-conflict", "file differs from transaction basis")
                        .with(json!({"scope": scope, "observed": observed})),
                );
            }
            let expected = expected_mutation_identity(row)?;
            data.push((scope, generation, basis, content, row, expected));
        }
        for scope in &seen {
            if scope
                .match_indices('/')
                .any(|(index, _)| seen.contains(&scope[..index]))
            {
                return Err(Refusal::new(
                    "bad-transaction",
                    "one path is a parent of another",
                ));
            }
        }

        let mut items = Vec::with_capacity(data.len());
        for (scope, generation, basis, content, row, expected) in data {
            let create_parent =
                basis.is_none() && row.get("requireParent").and_then(Value::as_bool) != Some(true);
            let (directory, target) = self.transaction_parent(scope, create_parent)?;
            let before = file_identity(&target)?;
            if before.as_ref().map(|e| e.hash.as_str()) != basis
                || expected.is_some_and(|id| {
                    before.as_ref().map(|file| (file.dev, u128::from(file.ino))) != Some(id)
                })
            {
                return Err(Refusal::new(
                    "basis-conflict",
                    "file changed after transaction preflight",
                )
                .with(json!({"scope": scope})));
            }
            let mode = row
                .get("mode")
                .and_then(Value::as_u64)
                .map(|v| v as u32 & 0o777)
                .unwrap_or_else(|| before.as_ref().map_or(0o644, |file| file.mode));
            items.push(Prepared {
                stage: Stage {
                    scope: scope.to_owned(),
                    parent: directory_identity(&directory)?,
                    tag: format!(".openbuff-txn-{}", random_hex(16)?),
                    before,
                    after: None,
                    #[cfg(target_os = "macos")]
                    mac_ancestors: {
                        let (named, ancestors) = macos::parent(self, scope, false)?;
                        if directory_identity(&named)? != directory_identity(&directory)? {
                            return Err(Refusal::new(
                                "parent-changed",
                                "transaction parent changed during capture",
                            ));
                        }
                        Some(ancestors)
                    },
                },
                content,
                mode,
                generation,
                #[cfg(target_os = "macos")]
                metadata_source: None,
            });
        }
        #[cfg(target_os = "macos")]
        macos::link_security_sources(rows, &mut items)?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO file_transactions(id, ticket, epoch, fingerprint, phase, stages) VALUES (?1,?2,?3,?4,'preparing','[]')",
            params![id, ticket, record.epoch, fingerprint])?;
        for item in &items {
            tx.execute(
                "INSERT INTO file_transaction_paths(id, scope) VALUES (?1,?2)",
                params![id, item.stage.scope],
            )?;
        }
        tx.commit()?;
        self.journal(
            record.epoch,
            Some(ticket),
            "transaction-intent",
            Some(id),
            None,
            None,
            None,
            Some(&fingerprint),
            None,
        )?;

        let deferred_backup = guard.is_some() || cfg!(target_os = "macos");
        let mut stages = Vec::with_capacity(items.len());
        let generations: Vec<i64> = items.iter().map(|item| item.generation).collect();
        for item in items {
            let stage = self.prepare_file_transaction_stage(item, deferred_backup);
            match stage {
                Ok(stage) => stages.push(stage),
                Err(error) => {
                    self.complete_file_transaction(id, "aborted", json!({"transactionId": id, "status": "aborted", "restored": [], "reason": error.code}))?;
                    self.clean_transaction_stages(&stages);
                    return Err(error);
                }
            }
            self.store_transaction_stages(id, &stages)?;
        }

        // All postimages and their journal records are durable. No live-name
        // effect or attempted prefix exists until the client authorizes.
        if let Some(check) = guard {
            if let Err(error) = check() {
                let completion = self.complete_file_transaction(id, "aborted", json!({
                    "transactionId": id, "status": "aborted", "restored": [], "reason": error.code,
                }));
                self.clean_transaction_stages(&stages);
                completion?;
                return Err(error);
            }
        }
        self.conn.execute(
            "UPDATE file_transactions SET phase = 'writing' WHERE id = ?1",
            [id],
        )?;
        for (index, stage) in stages.iter().enumerate() {
            let publication = (|| {
                self.check_lease(ticket, &stage.scope, generations[index])?;
                let (directory, target) = self.stage_parent(stage)?;
                if file_identity(&target)? != stage.before {
                    return Err(Refusal::new(
                        "basis-conflict",
                        "file changed before transaction publication",
                    ));
                }
                let staged = anchored(&directory).join(&stage.tag);
                if deferred_backup && stage.before.is_some() && stage.after.is_some() {
                    // Linking the original changes its nlink/ctime. Defer that
                    // until the client has checked the exact observed generation.
                    let backup = staged.with_extension("before");
                    txfs::hard_link(&target, &backup)?;
                    if file_identity(&backup)? != stage.before {
                        return Err(Refusal::new(
                            "basis-conflict",
                            "backup differs from the captured basis",
                        ));
                    }
                    directory.sync_all()?;
                }
                // Persist the attempted prefix before touching the live target.
                self.conn.execute(
                    "UPDATE file_transactions SET attempted = ?1 WHERE id = ?2",
                    params![(index + 1) as i64, id],
                )?;
                if let Some(expected) = &stage.after {
                    if file_identity(&staged)?.as_ref() != Some(expected) {
                        return Err(Refusal::new(
                            "basis-conflict",
                            "the prepared postimage was replaced",
                        ));
                    }
                }
                #[cfg(target_os = "macos")]
                self.revalidate_held_stage(stage, &directory)?;
                match (&stage.before, &stage.after) {
                    (None, Some(_)) => rename_no_replace(&staged, &target)?,
                    (Some(_), Some(_)) => txfs::rename(&staged, &target)?,
                    (Some(_), None) => rename_no_replace(&target, &staged)?,
                    (None, None) => unreachable!("empty stage was refused"),
                }
                directory.sync_all()?;
                Ok(())
            })();
            if let Err(error) = publication {
                let mut recovered = self.recover_file_transaction(id)?;
                recovered["reason"] = json!(error.code);
                recovered["scope"] = json!(stage.scope);
                return Ok(recovered);
            }
        }

        // Confirm the physical post-images before recording a completed group.
        for stage in &stages {
            let verified = self
                .stage_parent(stage)
                .and_then(|(_dir, target)| file_identity(&target))
                .is_ok_and(|observed| observed == stage.after);
            if !verified {
                return self.recover_file_transaction(id);
            }
        }
        let mut outcome = json!({"transactionId": id, "status": "committed", "restored": []});
        if rows.iter().any(|row| row.get("expectedIdentity").is_some()) {
            outcome["postImages"] = json!(stages
                .iter()
                .filter_map(|stage| {
                    stage.after.as_ref().map(|file| {
                        json!({ "scope": stage.scope, "identity": {
                            "dev": file.dev.to_string(), "ino": file.ino.to_string(),
                        }})
                    })
                })
                .collect::<Vec<_>>());
        }
        self.complete_file_transaction(id, "committed", outcome.clone())?;
        self.clean_transaction_stages(&stages);
        Ok(outcome)
    }

    fn prepare_file_transaction_stage(&self, mut item: Prepared, defer_backup: bool) -> R<Stage> {
        let (directory, target) = self.stage_parent(&item.stage)?;
        if file_identity(&target)? != item.stage.before {
            return Err(Refusal::new(
                "basis-conflict",
                "file changed while preparing the transaction",
            ));
        }
        if let Some(bytes) = item.content {
            let staged = anchored(&directory).join(&item.stage.tag);
            let backup = staged.with_extension("before");
            // Retain the original inode to distinguish our effects from equal
            // bytes written by a different process.
            if item.stage.before.is_some() && !defer_backup {
                txfs::hard_link(&target, &backup)?;
                if file_identity(&backup)? != item.stage.before {
                    return Err(Refusal::new(
                        "basis-conflict",
                        "backup differs from the captured basis",
                    ));
                }
            }
            let mut file = txfs::create(&staged)?;
            #[cfg(target_os = "macos")]
            let mut cleanup = macos::Cleanup::new(&staged, &file)?;
            file.write_all(&bytes)?;
            #[cfg(target_os = "macos")]
            {
                let source = item
                    .metadata_source
                    .as_ref()
                    .map(|(scope, identity)| {
                        self.transaction_parent(scope, false)
                            .map(|(directory, path)| (directory, path, identity))
                    })
                    .transpose()?;
                let basis = source
                    .as_ref()
                    .map(|(_, path, identity)| (path, *identity))
                    .or_else(|| {
                        item.stage
                            .before
                            .as_ref()
                            .map(|identity| (&target, identity))
                    });
                if let Some((path, identity)) = basis {
                    let source = txfs::read(path)?;
                    macos::preserve(&source, &file, identity, item.mode)?;
                } else {
                    file.set_permissions(fs::Permissions::from_mode(item.mode))?;
                }
            }
            #[cfg(not(target_os = "macos"))]
            file.set_permissions(fs::Permissions::from_mode(item.mode))?;
            file.sync_all()?;
            item.stage.after = file_identity(&staged)?;
            #[cfg(target_os = "macos")]
            if item.stage.after.as_ref().map(|id| id.hash.as_str())
                != Some(sha256_label(&bytes).as_str())
            {
                return Err(Refusal::new(
                    "basis-conflict",
                    "prepared content differs from the requested postimage",
                ));
            }
            if item.stage.after.is_none() {
                return Err(Refusal::new(
                    "basis-conflict",
                    "staged bytes are unavailable",
                ));
            }
            directory.sync_all()?;
            #[cfg(target_os = "macos")]
            cleanup.keep();
        }
        Ok(item.stage)
    }

    fn complete_file_transaction(&mut self, id: &str, phase: &str, outcome: Value) -> R<()> {
        let now = self.now();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE file_transactions SET phase = ?1, outcome = ?2 WHERE id = ?3",
            params![phase, outcome.to_string(), id],
        )?;
        tx.execute(
            "INSERT INTO journal(epoch,ticket,kind,scope,detail,at_ms)
             SELECT epoch,ticket,?1,id,?2,?3 FROM file_transactions WHERE id = ?4",
            params![format!("transaction-{phase}"), outcome.to_string(), now, id],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn clean_transaction_stages(&self, stages: &[Stage]) {
        for stage in stages {
            let Ok((directory, _)) = self.stage_parent(stage) else {
                continue;
            };
            let staged = anchored(&directory).join(&stage.tag);
            let expected = stage.after.as_ref().or(stage.before.as_ref());
            let _ = remove_if_owned(&staged, expected);
            let _ = remove_if_owned(&staged.with_extension("before"), stage.before.as_ref());
            let _ = directory.sync_all();
        }
    }

    fn restore_file_transaction_stage(&self, stage: &Stage) -> R<bool> {
        let (directory, target) = self.stage_parent(stage)?;
        let observed = file_identity(&target)?;
        if observed == stage.before {
            return Ok(false);
        }
        let staged = anchored(&directory).join(&stage.tag);
        if observed != stage.after {
            return Err(Refusal::new(
                "foreign-postimage",
                "file is neither the original nor the owned postimage",
            ));
        }
        #[cfg(target_os = "macos")]
        {
            let (named, path) = self.stage_parent(stage)?;
            if directory_identity(&named)? != directory_identity(&directory)?
                || file_identity(&path)? != observed
            {
                return Err(Refusal::new(
                    "foreign-postimage",
                    "postimage or parent changed before recovery",
                ));
            }
        }
        match (&stage.before, &stage.after) {
            (None, Some(_)) => txfs::remove_file(&target)?,
            (Some(before), Some(_)) => {
                let backup = staged.with_extension("before");
                if file_identity(&backup)?.as_ref() != Some(before) {
                    return Err(Refusal::new(
                        "backup-unavailable",
                        "original inode or bytes are unavailable",
                    ));
                }
                txfs::rename(&backup, &target)?;
            }
            (Some(before), None) => {
                if file_identity(&staged)?.as_ref() != Some(before) {
                    return Err(Refusal::new(
                        "unowned-absence",
                        "deletion tombstone does not prove ownership",
                    ));
                }
                rename_no_replace(&staged, &target)?;
            }
            _ => unreachable!("empty stage was refused"),
        }
        directory.sync_all()?;
        Ok(true)
    }

    fn recover_file_transaction(&mut self, id: &str) -> R<Value> {
        let (raw, attempted): (String, u32) = self.conn.query_row(
            "SELECT stages,attempted FROM file_transactions WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )?;
        let stages: Vec<Stage> = serde_json::from_str(&raw)
            .map_err(|_| Refusal::new("store-error", "unreadable transaction stages"))?;
        #[cfg(target_os = "macos")]
        for stage in &stages {
            // Validate the whole record before rollback or cleanup, including
            // attempted=0: missing metadata must never consume legacy staging.
            if let Err(error) = macos::require_stage(stage) {
                return Ok(
                    json!({"transactionId":id,"status":"recovery-required","restored":[],
                    "unresolved":[{"scope":stage.scope,"reason":error.code}]}),
                );
            }
        }
        let mut unresolved = Vec::new();
        let mut restored = Vec::new();
        for stage in stages.iter().take(attempted as usize).rev() {
            match self.restore_file_transaction_stage(stage) {
                Ok(true) => restored.push(stage.scope.clone()),
                Ok(false) => {}
                Err(error) => unresolved.push(json!({"scope": stage.scope, "reason": error.code})),
            }
        }
        if !unresolved.is_empty() {
            let outcome = json!({"transactionId": id, "status": "recovery-required", "restored": restored, "unresolved": unresolved});
            self.conn.execute(
                "UPDATE file_transactions SET outcome = ?1 WHERE id = ?2",
                params![outcome.to_string(), id],
            )?;
            return Ok(outcome);
        }
        let status = if attempted == 0 {
            "aborted"
        } else {
            "rolled-back"
        };
        let outcome = json!({"transactionId": id, "status": status, "restored": restored});
        self.complete_file_transaction(id, status, outcome.clone())?;
        self.clean_transaction_stages(&stages);
        Ok(outcome)
    }

    pub(super) fn recover_file_transactions(&mut self) -> R<Vec<Value>> {
        let pending = {
            let mut query = self.conn.prepare("SELECT id FROM file_transactions WHERE phase IN ('preparing','writing') ORDER BY rowid")?;
            let rows = query
                .query_map([], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        pending
            .iter()
            .map(|id| self.recover_file_transaction(id))
            .collect()
    }

    pub(super) fn retry_file_transaction_recovery(&mut self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        Ok(
            json!({"transactions": self.recover_file_transactions()?, "legacy": self.recover_legacy_transactions()?}),
        )
    }
}
