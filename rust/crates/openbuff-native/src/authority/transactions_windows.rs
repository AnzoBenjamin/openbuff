//! Windows file groups are durable, recoverable sequences, not atomic multi-file
//! commits. Every live-name effect follows a persisted attempted prefix. Recovery
//! needs a held parent and exact physical/security/content identity; matching bytes
//! alone never grant authority to remove or replace a file.
#![cfg(windows)]

use super::super::windows_fs as native;
use super::*;
use std::ffi::c_void;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr::null_mut;

type Identity = native::Identity;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Image {
    identity: Identity,
    hash: String,
    attributes: u32,
    // Canonical logical security is part of the exact rollback ownership proof.
    security: String,
}

#[derive(Debug, Deserialize, Serialize)]
struct WindowsStage {
    scope: String,
    parent: Identity,
    tag: String,
    // A private staging directory contains both images. The original is moved,
    // never copied, so restart rollback retains its actual file ID and ACL.
    staging: Option<Identity>,
    before: Option<Image>,
    after: Option<Image>,
}

#[cfg(test)]
#[path = "transactions_windows_tests.rs"]
mod tests;

struct WindowsPrepared {
    stage: WindowsStage,
    content: Option<Vec<u8>>,
    mode: Option<u32>,
    generation: i64,
    security: Option<PreservedSecurity>,
    security_from: Option<String>,
}

impl Authority {
    pub(in crate::authority) fn require_available_transaction_path(&self, scope: &str) -> R<()> {
        self.require_available_legacy_path(scope)?;
        let found: Option<String> = self
            .conn
            .query_row(
                "SELECT p.id FROM file_transaction_paths p JOIN file_transactions t ON p.id=t.id
             WHERE p.scope=?1 AND t.phase IN ('preparing','writing') LIMIT 1",
                [scope],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(id) = found {
            return Err(Refusal::new(
                "transaction-recovery-required",
                "this path has interrupted transaction effects",
            )
            .with(json!({"transactionId": id, "scope": scope})));
        }
        Ok(())
    }

    pub(in crate::authority) fn commit_transaction(&mut self, request: &Value) -> R<Value> {
        self.commit_transaction_inner(request, None)
    }

    pub(in crate::authority) fn commit_transaction_guarded(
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
        // Identical transport retries may renew lease generations. Keep the same
        // fingerprint convention as Linux, including its exact field selection.
        let normalized: Vec<Value> = rows
            .iter()
            .map(|row| {
                let mut bound = json!({
                    "scope": row.get("scope"), "basis": row.get("basis"),
                    "contentHex": row.get("contentHex"), "mode": row.get("mode"),
                    "requireParent": row.get("requireParent"),
                    "securityFrom": row.get("securityFrom"),
                });
                if let Some(identity) = row.get("expectedIdentity") {
                    bound["expectedIdentity"] = identity.clone();
                }
                bound
            })
            .collect();
        let fingerprint_input = if guard.is_some() {
            json!({"op": "commit-transaction-with-publication-check", "changes": normalized})
        } else {
            json!(normalized)
        };
        let fingerprint =
            sha256_label(&serde_json::to_vec(&fingerprint_input).expect("serializable transaction"));
        let existing: Option<(String, i64, String, String, String)> = self
            .conn
            .query_row(
                "SELECT ticket,epoch,fingerprint,phase,outcome FROM file_transactions WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
            .optional()?;
        if let Some((owner, epoch, prior, phase, outcome)) = existing {
            if owner != ticket || epoch != record.epoch || prior != fingerprint {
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

        // A move borrows security only from an exact leased deletion in this
        // group. Validate the relationship before opening/creating parents.
        for row in rows {
            if let Some(source) = row.get("securityFrom").filter(|value| !value.is_null()) {
                let source = source.as_str().ok_or_else(|| {
                    Refusal::new(
                        "bad-transaction",
                        "securityFrom must name a same-group deletion",
                    )
                })?;
                let destination = text_field(row, "scope")?;
                let valid_source = rows.iter().any(|candidate| {
                    candidate.get("scope").and_then(Value::as_str) == Some(source)
                        && candidate.get("basis").and_then(Value::as_str).is_some()
                        && candidate.get("contentHex") == Some(&Value::Null)
                        && candidate.get("securityFrom").is_none_or(Value::is_null)
                });
                if source == destination
                    || !valid_source
                    || row.get("basis") != Some(&Value::Null)
                    || row.get("contentHex").and_then(Value::as_str).is_none()
                {
                    return Err(Refusal::new("bad-transaction",
                        "securityFrom requires a destination create and an exact leased same-group source deletion"));
                }
            }
        }
        // All images, including creates, need full restart ownership proof.
        // Refuse before parent/staging creation rather than record partial proof.
        super::super::windows_security::enable_security_privilege().map_err(security_refusal)?;
        let mut seen = std::collections::BTreeSet::new();
        let mut items = Vec::with_capacity(rows.len());
        let mut left = MAX_CONTENT_BYTES;
        for row in rows {
            let scope = text_field(row, "scope")?;
            self.resolve(scope)?;
            if scope.len() > 1024 || !seen.insert(scope.to_owned()) {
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
            let create_parent =
                basis.is_none() && row.get("requireParent").and_then(Value::as_bool) != Some(true);
            let parent = HeldParent::open(&self.root, scope, create_parent)?;
            let original = parent.open_image()?;
            let security = original
                .as_ref()
                .map(|(snapshot, _)| preserved_security(snapshot))
                .transpose()?;
            let before = original.map(|(_, image)| image);
            let expected = expected_mutation_identity(row)?;
            if before.as_ref().map(|image| image.hash.as_str()) != basis
                || expected.is_some_and(|id| {
                    before.as_ref().map(|image| (
                        image.identity.volume, u128::from_le_bytes(image.identity.file_id),
                    )) != Some(id)
                })
            {
                return Err(Refusal::new("basis-conflict", "file differs from transaction basis")
                    .with(json!({"scope": scope, "observed": before.as_ref().map(|image| &image.hash)})));
            }
            let mode = match row.get("mode") {
                None | Some(Value::Null) => None,
                Some(value) => Some(value.as_u64().filter(|mode| *mode <= 0o777).ok_or_else(
                    || Refusal::new("bad-transaction", "mode must be permission bits"),
                )? as u32),
            };
            items.push(WindowsPrepared {
                stage: WindowsStage {
                    scope: scope.to_owned(),
                    parent: parent.directory.identity()?,
                    tag: format!(".openbuff-txn-{}", random_hex(16)?),
                    staging: None,
                    before,
                    after: None,
                },
                content,
                mode,
                generation,
                security,
                security_from: row
                    .get("securityFrom")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            });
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
        for index in 0..items.len() {
            if let Some(source) = items[index].security_from.as_deref() {
                let source = items
                    .iter()
                    .find(|item| item.stage.scope == source)
                    .filter(|item| item.content.is_none() && item.stage.before.is_some())
                    .and_then(|item| item.security.clone())
                    .ok_or_else(|| {
                        Refusal::new(
                            "bad-transaction",
                            "securityFrom source is not an exact leased deletion",
                        )
                    })?;
                items[index].security = Some(source);
            }
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO file_transactions(id,ticket,epoch,fingerprint,phase,stages) VALUES(?1,?2,?3,?4,'preparing','[]')",
            params![id,ticket,record.epoch,fingerprint])?;
        for item in &items {
            tx.execute(
                "INSERT INTO file_transaction_paths(id,scope) VALUES(?1,?2)",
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
        let generations: Vec<_> = items.iter().map(|item| item.generation).collect();
        let mut stages: Vec<_> = items
            .iter()
            .map(|item| WindowsStage {
                scope: item.stage.scope.clone(),
                parent: item.stage.parent.clone(),
                tag: item.stage.tag.clone(),
                staging: None,
                before: item.stage.before.clone(),
                after: None,
            })
            .collect();
        // Record every generated staging name before creating an object there.
        self.store_windows_stages(id, &stages)?;
        for (index, item) in items.into_iter().enumerate() {
            let preparation = self.prepare_windows_stage(id, &mut stages, index, item);
            if let Err(error) = preparation {
                // No target effect has been attempted during preparation.
                let outcome = json!({"transactionId":id,"status":"aborted","restored":[],"reason":error.code});
                self.complete_file_transaction(id, "aborted", outcome)?;
                self.clean_windows_stages(&stages);
                return Err(error);
            }
        }
        if let Some(check) = guard {
            if let Err(error) = check() {
                let completion = self.complete_file_transaction(id, "aborted", json!({
                    "transactionId": id, "status": "aborted", "restored": [], "reason": error.code,
                }));
                self.clean_windows_stages(&stages);
                completion?;
                return Err(error);
            }
        }
        self.conn.execute(
            "UPDATE file_transactions SET phase='writing' WHERE id=?1",
            [id],
        )?;
        for (index, stage) in stages.iter().enumerate() {
            let publication = (|| {
                self.require_native(request)?;
                self.require_ticket(ticket)?;
                self.check_lease(ticket, &stage.scope, generations[index])?;
                let parent = self.windows_stage_parent(stage)?;
                let staging = parent.staging(stage)?;
                let original = parent.open_image()?;
                if original.as_ref().map(|(_, image)| image) != stage.before.as_ref() {
                    return Err(Refusal::new(
                        "basis-conflict",
                        "file changed before transaction publication",
                    ));
                }
                let postimage = open_image(&staging, "after")?;
                if postimage.as_ref().map(|(_, image)| image) != stage.after.as_ref() {
                    return Err(Refusal::new(
                        "basis-conflict",
                        "the prepared postimage was replaced",
                    ));
                }
                self.conn.execute(
                    "UPDATE file_transactions SET attempted=?1 WHERE id=?2",
                    params![(index + 1) as i64, id],
                )?;
                if let Some((file, _)) = original {
                    // No-clobber rename preserves the exact original identity.
                    rename(file, &staging, "before")?;
                    flush(&staging)?;
                    flush(&parent.directory)?;
                }
                if let Some((file, _)) = postimage {
                    // A foreign create in the replacement gap wins its name.
                    rename(file, &parent.directory, &parent.name)?;
                    flush(&staging)?;
                    flush(&parent.directory)?;
                }
                Ok(())
            })();
            if let Err(error) = publication {
                let mut outcome = self.recover_file_transaction(id)?;
                outcome["reason"] = json!(error.code);
                outcome["scope"] = json!(stage.scope);
                // Diagnostics are part of the receipt returned to this caller.
                // Persist them too so a terminal retry returns the same receipt.
                self.conn.execute(
                    "UPDATE file_transactions SET outcome=?1 WHERE id=?2",
                    params![outcome.to_string(), id],
                )?;
                return Ok(outcome);
            }
        }
        for stage in &stages {
            if !self
                .windows_stage_parent(stage)
                .and_then(|parent| parent.image())
                .is_ok_and(|image| image == stage.after)
            {
                return self.recover_file_transaction(id);
            }
        }
        let mut outcome = json!({"transactionId":id,"status":"committed","restored":[]});
        if rows.iter().any(|row| row.get("expectedIdentity").is_some()) {
            outcome["postImages"] = json!(stages.iter().filter_map(|stage| {
                stage.after.as_ref().map(|file| json!({ "scope": stage.scope, "identity": {
                    "dev": file.identity.volume.to_string(),
                    "ino": u128::from_le_bytes(file.identity.file_id).to_string(),
                }}))
            }).collect::<Vec<_>>());
        }
        self.complete_file_transaction(id, "committed", outcome.clone())?;
        self.clean_windows_stages(&stages);
        Ok(outcome)
    }

    fn windows_stage_parent(&self, stage: &WindowsStage) -> R<HeldParent> {
        // Recheck root admission as well as the parent chain on every boundary.
        self.resolve(&stage.scope)?;
        let parent = HeldParent::open(&self.root, &stage.scope, false)?;
        if parent.directory.identity()? != stage.parent {
            return Err(Refusal::new(
                "parent-changed",
                "the transaction parent was replaced",
            ));
        }
        Ok(parent)
    }

    fn store_windows_stages(&self, id: &str, stages: &[WindowsStage]) -> R<()> {
        self.conn.execute(
            "UPDATE file_transactions SET stages=?1 WHERE id=?2",
            params![
                serde_json::to_string(stages).expect("serializable stages"),
                id
            ],
        )?;
        Ok(())
    }

    fn prepare_windows_stage(
        &self,
        id: &str,
        stages: &mut [WindowsStage],
        index: usize,
        item: WindowsPrepared,
    ) -> R<()> {
        let parent = self.windows_stage_parent(&stages[index])?;
        let original = parent.open_image()?;
        if original.as_ref().map(|(_, image)| image) != stages[index].before.as_ref() {
            return Err(Refusal::new(
                "basis-conflict",
                "file changed while preparing the transaction",
            ));
        }
        let directory = create_private_directory(&parent.directory, &stages[index].tag)?;
        stages[index].staging = Some(directory.identity()?);
        self.store_windows_stages(id, stages)?;
        if let Some(bytes) = item.content {
            let file = create_postimage(
                &directory,
                "after",
                &bytes,
                item.security.as_ref(),
                item.mode,
            )?;
            stages[index].after = Some(image(&file)?);
            flush(&directory)?;
            flush(&parent.directory)?;
            self.store_windows_stages(id, stages)?;
        }
        Ok(())
    }

    fn complete_file_transaction(&mut self, id: &str, phase: &str, outcome: Value) -> R<()> {
        let now = self.now();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE file_transactions SET phase=?1,outcome=?2 WHERE id=?3",
            params![phase, outcome.to_string(), id],
        )?;
        tx.execute(
            "INSERT INTO journal(epoch,ticket,kind,scope,detail,at_ms)
                    SELECT epoch,ticket,?1,id,?2,?3 FROM file_transactions WHERE id=?4",
            params![format!("transaction-{phase}"), outcome.to_string(), now, id],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn restore_windows_stage(&self, stage: &WindowsStage) -> R<bool> {
        let parent = self.windows_stage_parent(stage)?;
        let original = parent.open_image()?;
        if original.as_ref().map(|(_, image)| image) == stage.before.as_ref() {
            return Ok(false);
        }
        let staging = parent.staging(stage)?;
        let backup = open_image(&staging, "before")?;
        if backup.as_ref().map(|(_, image)| image) != stage.before.as_ref() {
            return Err(Refusal::new(
                "backup-unavailable",
                "original file identity, bytes or security descriptor are unavailable",
            ));
        }
        match (original, &stage.after) {
            (Some((file, observed)), Some(after)) if observed == *after => {
                remove(file)?;
                flush(&parent.directory)?;
            }
            (None, _) if backup.is_some() => {
                // A replacement can die after saving the original and before
                // publishing its postimage. The exact backup proves this gap.
            }
            _ => {
                return Err(Refusal::new(
                    "foreign-postimage",
                    "file is neither the original nor the owned postimage",
                ))
            }
        }
        if let Some((file, _)) = backup {
            rename(file, &parent.directory, &parent.name)?;
            flush(&staging)?;
        }
        flush(&parent.directory)?;
        Ok(true)
    }

    fn clean_windows_stages(&self, stages: &[WindowsStage]) {
        for stage in stages {
            let Ok(parent) = self.windows_stage_parent(stage) else {
                continue;
            };
            let Ok(staging) = parent.staging(stage) else {
                continue;
            };
            for (name, expected) in [
                ("after", stage.after.as_ref()),
                ("before", stage.before.as_ref()),
            ] {
                if let (Ok(Some((file, observed))), Some(expected)) =
                    (open_image(&staging, name), expected)
                {
                    if &observed == expected {
                        let _ = remove(file);
                    }
                }
            }
            // Remove only this exact private directory, and only if empty.
            let _ = remove_staging_directory(staging, &parent.directory, stage);
            let _ = flush(&parent.directory);
        }
    }

    fn recover_file_transaction(&mut self, id: &str) -> R<Value> {
        let (raw, attempted): (String, u32) = self.conn.query_row(
            "SELECT stages,attempted FROM file_transactions WHERE id=?1",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let stages: Vec<WindowsStage> = serde_json::from_str(&raw)
            .map_err(|_| Refusal::new("store-error", "unreadable Windows transaction stages"))?;
        if stages.len() > 128 || attempted as usize > stages.len() {
            return Err(Refusal::new(
                "store-error",
                "invalid Windows transaction prefix",
            ));
        }
        let mut unresolved = Vec::new();
        let mut restored = Vec::new();
        for stage in stages.iter().take(attempted as usize).rev() {
            match self.restore_windows_stage(stage) {
                Ok(true) => restored.push(stage.scope.clone()),
                Ok(false) => {}
                Err(error) => unresolved.push(json!({"scope":stage.scope,"reason":error.code})),
            }
        }
        if !unresolved.is_empty() {
            let outcome = json!({"transactionId":id,"status":"recovery-required","restored":restored,"unresolved":unresolved});
            self.conn.execute(
                "UPDATE file_transactions SET outcome=?1 WHERE id=?2",
                params![outcome.to_string(), id],
            )?;
            return Ok(outcome);
        }
        let status = if attempted == 0 {
            "aborted"
        } else {
            "rolled-back"
        };
        let outcome = json!({"transactionId":id,"status":status,"restored":restored});
        self.complete_file_transaction(id, status, outcome.clone())?;
        self.clean_windows_stages(&stages);
        Ok(outcome)
    }

    pub(in crate::authority) fn recover_file_transactions(&mut self) -> R<Vec<Value>> {
        let pending = {
            let mut query = self.conn.prepare("SELECT id FROM file_transactions WHERE phase IN ('preparing','writing') ORDER BY rowid")?;
            let rows = query
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        pending
            .iter()
            .map(|id| self.recover_file_transaction(id))
            .collect()
    }

    pub(in crate::authority) fn retry_file_transaction_recovery(
        &mut self,
        request: &Value,
    ) -> R<Value> {
        self.require_native(request)?;
        Ok(
            json!({"transactions":self.recover_file_transactions()?,"legacy":self.recover_legacy_transactions()?}),
        )
    }
}

// Native helpers retain all ancestor handles through every namespace effect.
// The OS module rejects reparse points, alternate spellings, remote volumes,
// multi-link files, and simultaneous writers/deleters.
struct HeldParent {
    directory: native::Parent,
    name: String,
}
impl HeldParent {
    fn open(root: &Path, scope: &str, create: bool) -> R<Self> {
        Ok(Self {
            directory: native::open_parent(root, scope, create)?,
            name: scope
                .rsplit('/')
                .next()
                .ok_or_else(|| Refusal::new("bad-scope", "missing file name"))?
                .to_owned(),
        })
    }
    fn open_image(&self) -> R<Option<(native::Snapshot, Image)>> {
        open_image(&self.directory, &self.name)
    }
    fn image(&self) -> R<Option<Image>> {
        Ok(self.open_image()?.map(|(_, image)| image))
    }
    fn staging(&self, stage: &WindowsStage) -> R<native::Parent> {
        if !stage.tag.starts_with(".openbuff-txn-") || stage.tag.len() != 46 {
            return Err(Refusal::new(
                "store-error",
                "invalid staging directory name",
            ));
        }
        let staging = native::open_parent(
            self.directory.path(),
            &format!("{}/after", stage.tag),
            false,
        )?;
        if Some(staging.identity()?) != stage.staging {
            return Err(Refusal::new(
                "parent-changed",
                "the private staging directory was replaced",
            ));
        }
        super::super::windows_security::verify_private_handle(staging.file())?;
        Ok(staging)
    }
}

fn security_refusal(error: std::io::Error) -> Refusal {
    if super::super::windows_security::is_security_unavailable(&error) {
        Refusal::new("security-unavailable", error.to_string())
    } else {
        error.into()
    }
}

fn image(snapshot: &native::Snapshot) -> R<Image> {
    snapshot
        .require_mutation_security()
        .map_err(security_refusal)?;
    let descriptor = descriptor(&snapshot.file)?;
    snapshot.revalidate()?;
    if descriptor.canonical != self::descriptor(&snapshot.file)?.canonical {
        return Err(Refusal::new(
            "basis-conflict",
            "file security descriptor changed during observation",
        ));
    }
    Ok(Image {
        identity: snapshot.identity.clone(),
        hash: snapshot.hash.clone(),
        attributes: snapshot.attributes,
        security: hex_encode(&descriptor.canonical),
    })
}
fn open_image(parent: &native::Parent, name: &str) -> R<Option<(native::Snapshot, Image)>> {
    parent
        .open(name)
        .map_err(security_refusal)?
        .map(|snapshot| image(&snapshot).map(|image| (snapshot, image)))
        .transpose()
}
fn rename(mut file: native::Snapshot, parent: &native::Parent, name: &str) -> R<()> {
    file.rename_no_replace(parent, name)?;
    Ok(())
}
fn remove(file: native::Snapshot) -> R<()> {
    file.require_mutation_security().map_err(security_refusal)?;
    file.revalidate().map_err(security_refusal)?;
    // Ignore READONLY only on the exact already-owned handle. Changing live
    // attributes by pathname would grant a race permission to foreign state.
    let flags: u32 = 1 | 0x10; // DELETE | IGNORE_READONLY_ATTRIBUTE
    if unsafe {
        SetFileInformationByHandle(
            file.file.as_raw_handle(),
            21,
            (&flags as *const u32).cast(),
            4,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
fn flush(parent: &native::Parent) -> R<()> {
    match parent.sync() {
        Ok(()) => Ok(()),
        // Windows does not offer unprivileged directory fsync. Persisted FULL
        // SQLite intent plus flushed image bytes and identity-based restart
        // reconciliation are the guarantee; no power-loss namespace-atomicity
        // or directory-fsync guarantee is asserted here.
        Err(error) if matches!(error.raw_os_error(), Some(1 | 5 | 6 | 50)) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[repr(C)]
struct BasicInfo {
    creation: i64,
    access: i64,
    write: i64,
    change: i64,
    attributes: u32,
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn CreateDirectoryW(
        path: *const u16,
        security: *const super::super::windows_security::SecurityAttributes,
    ) -> i32;
    fn CreateFileW(
        path: *const u16,
        access: u32,
        share: u32,
        security: *const super::super::windows_security::SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: *mut c_void,
    ) -> *mut c_void;
    fn SetFileInformationByHandle(
        file: *mut c_void,
        class: u32,
        info: *const c_void,
        size: u32,
    ) -> i32;
}
#[link(name = "advapi32")]
unsafe extern "system" {
    fn SetKernelObjectSecurity(
        file: *mut c_void,
        information: u32,
        descriptor: *const c_void,
    ) -> i32;
    fn SetSecurityInfo(
        handle: *mut c_void,
        object_type: u32,
        information: u32,
        owner: *mut c_void,
        group: *mut c_void,
        dacl: *mut c_void,
        sacl: *mut c_void,
    ) -> u32;
    fn GetSecurityDescriptorDacl(
        descriptor: *const c_void,
        present: *mut i32,
        acl: *mut *mut c_void,
        defaulted: *mut i32,
    ) -> i32;
    fn GetSecurityDescriptorControl(
        descriptor: *const c_void,
        control: *mut u16,
        revision: *mut u32,
    ) -> i32;
}

// Keep security descriptor storage pointer-aligned for the native API.
#[derive(Clone)]
struct Descriptor {
    storage: Vec<usize>,
    canonical: Vec<u8>,
}
impl Descriptor {
    fn control(&self) -> R<u16> {
        let mut control = 0;
        let mut revision = 0;
        if unsafe {
            GetSecurityDescriptorControl(self.storage.as_ptr().cast(), &mut control, &mut revision)
        } == 0
        {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(control)
    }

    fn diagnostics(&self) -> R<Value> {
        let control = self.control()?;
        // The storage is initialized, aligned and already validated as a bounded
        // self-relative descriptor. Hash canonical projections, never emit SIDs,
        // ACEs or raw policies. Keep full controls and the whole semantic hash too.
        let bytes = unsafe {
            std::slice::from_raw_parts(
                self.storage.as_ptr().cast::<u8>(),
                self.storage.len() * std::mem::size_of::<usize>(),
            )
        };
        let mut components = serde_json::Map::new();
        let mut acl_content_hashes = serde_json::Map::new();
        for (name, offset, mask) in [
            ("owner", 4, 0x0001),
            ("group", 8, 0x0002),
            ("dacl", 16, 0x154c),
            ("sacl", 12, 0x2a30),
        ] {
            let mut projected = bytes.to_vec();
            projected[2..4].copy_from_slice(&(0x8000 | (control & mask)).to_le_bytes());
            for other in [4, 8, 12, 16] {
                if other != offset {
                    projected[other..other + 4].fill(0);
                }
            }
            let semantic =
                super::super::windows_security::canonical_security_descriptor(&projected)
                    .map_err(security_refusal)?;
            components.insert(name.to_owned(), json!(sha256_label(&semantic)));
            if offset == 16 || offset == 12 {
                // Diagnostic only: separate ACL presence/content/order/ACE flags
                // from descriptor-level controls. Equality still uses the full key.
                let present = if offset == 16 { 0x0004 } else { 0x0010 };
                projected[2..4].copy_from_slice(&(0x8000 | (control & present)).to_le_bytes());
                let content =
                    super::super::windows_security::canonical_security_descriptor(&projected)
                        .map_err(security_refusal)?;
                acl_content_hashes.insert(name.to_owned(), json!(sha256_label(&content)));
            }
        }
        Ok(json!({
            "control": format!("{control:#06x}"),
            "semanticHash": sha256_label(&self.canonical),
            "components": components,
            "aclContentHashes": acl_content_hashes,
        }))
    }
}

fn restore_security_information(control: u16) -> u32 {
    // ACL selection is separate from SE_*_PRESENT. Selecting an absent ACL
    // can install a present NULL ACL. Leave it untouched instead; the exact
    // post-set comparison below must still prove absence and every control bit.
    let mut information = 1 | 2; // OWNER | GROUP
    if control & 0x0004 != 0 {
        information |= 4 | if control & 0x1000 != 0 {
            0x80000000 // PROTECTED_DACL
        } else {
            0x20000000 // UNPROTECTED_DACL
        };
    }
    if control & 0x0010 != 0 {
        information |= 8 | if control & 0x2000 != 0 {
            0x40000000 // PROTECTED_SACL
        } else {
            0x10000000 // UNPROTECTED_SACL
        };
    }
    information
}

fn descriptor(file: &File) -> R<Descriptor> {
    let bytes = super::super::windows_security::full_security_descriptor_bytes(file)
        .map_err(security_refusal)?;
    if bytes.is_empty() || bytes.len() > 65536 {
        return Err(Refusal::new(
            "security-unavailable",
            "file security descriptor is unavailable or exceeds its bound",
        ));
    }
    let mut descriptor = Descriptor {
        storage: vec![0; bytes.len().div_ceil(std::mem::size_of::<usize>())],
        canonical: super::super::windows_security::canonical_security_descriptor(&bytes)
            .map_err(security_refusal)?,
    };
    unsafe {
        std::ptr::copy_nonoverlapping(
            bytes.as_ptr(),
            descriptor.storage.as_mut_ptr().cast(),
            bytes.len(),
        );
    }
    Ok(descriptor)
}
#[derive(Clone)]
struct PreservedSecurity {
    descriptor: Descriptor,
    attributes: u32,
}
fn preserved_security(snapshot: &native::Snapshot) -> R<PreservedSecurity> {
    snapshot
        .require_mutation_security()
        .map_err(security_refusal)?;
    let descriptor = descriptor(&snapshot.file)?;
    snapshot.revalidate().map_err(security_refusal)?;
    Ok(PreservedSecurity {
        descriptor,
        attributes: snapshot.attributes,
    })
}

fn create_private_directory(parent: &native::Parent, name: &str) -> R<native::Parent> {
    native::validate_name(std::ffi::OsStr::new(name))?;
    let path = native::wide(&parent.path().join(name))?;
    let security = super::super::windows_security::PrivateSecurity::new(true)?;
    let attributes = security.attributes();
    // CREATE_NEW directory semantics: an existing name is always a conflict.
    if unsafe { CreateDirectoryW(path.as_ptr(), &attributes) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let staging = native::open_parent(parent.path(), &format!("{name}/after"), false)?;
    super::super::windows_security::verify_private_handle(staging.file())?;
    flush(parent)?;
    Ok(staging)
}
fn create_postimage(
    parent: &native::Parent,
    name: &str,
    bytes: &[u8],
    original: Option<&PreservedSecurity>,
    mode: Option<u32>,
) -> R<native::Snapshot> {
    native::validate_name(std::ffi::OsStr::new(name))?;
    super::super::windows_security::enable_security_privilege().map_err(security_refusal)?;
    let path = native::wide(&parent.path().join(name))?;
    let security = super::super::windows_security::PrivateSecurity::new(false)?;
    let attributes = security.attributes();
    let raw = unsafe {
        CreateFileW(
            path.as_ptr(),
            0xc00f0180 | super::super::windows_security::ACCESS_SYSTEM_SECURITY,
            1,
            &attributes,
            1,
            0x80200000,
            null_mut(),
        )
    }; // CREATE_NEW, OPEN_REPARSE_POINT, WRITE_THROUGH
    if raw as isize == -1 {
        return Err(std::io::Error::last_os_error().into());
    }
    let mut file = unsafe { File::from_raw_handle(raw) };
    native::check_handle(&file, false)?;
    file.write_all(bytes)?;
    if let Some(original) = original {
        let descriptor = &original.descriptor;
        let control = descriptor.control()?;
        let information = restore_security_information(control);
        // Restore present ACLs (including NULL/empty ACLs) with their source
        // protection state. Any lost inheritance, label or audit semantics must
        // fail the unchanged canonical comparison before publication.
        if unsafe {
            SetKernelObjectSecurity(
                file.as_raw_handle(),
                information,
                descriptor.storage.as_ptr().cast(),
            )
        } == 0
        {
            return Err(Refusal::new(
                "security-unavailable",
                format!(
                    "cannot restore complete source security before publication: {}",
                    std::io::Error::last_os_error(),
                ),
            ));
        }
        let auto_dacl_information = if control & 0x1404 == 0x0404 {
            // SetKernelObjectSecurity uses the legacy inheritance model and can
            // clear SE_DACL_AUTO_INHERITED. SetSecurityInfo supports automatic
            // inheritance and keeps allow/deny ordering (Microsoft's "Automatic
            // Propagation of Inheritable ACEs" and SetSecurityInfo contracts).
            // Reapply only this present, unprotected, auto-inherited DACL. The
            // staging parent can contribute different ACEs; exact readback below
            // must reject any changed grant, order, presence or control bit.
            let mut present = 0;
            let mut defaulted = 0;
            let mut dacl = null_mut();
            if unsafe {
                GetSecurityDescriptorDacl(
                    descriptor.storage.as_ptr().cast(),
                    &mut present,
                    &mut dacl,
                    &mut defaulted,
                )
            } == 0
            {
                return Err(std::io::Error::last_os_error().into());
            }
            let auto_information = 4 | 0x20000000; // DACL | UNPROTECTED_DACL
            let status = unsafe {
                SetSecurityInfo(
                    file.as_raw_handle(),
                    1, // SE_FILE_OBJECT; this is a new regular file, with no children.
                    auto_information,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null_mut(),
                )
            };
            if status != 0 {
                return Err(Refusal::new(
                    "security-unavailable",
                    format!(
                        "cannot restore source DACL automatic inheritance before publication: {}",
                        std::io::Error::from_raw_os_error(status as i32),
                    ),
                ));
            }
            Some(auto_information)
        } else {
            None
        };
        let actual = self::descriptor(&file)?;
        if actual.canonical != descriptor.canonical {
            return Err(Refusal::new(
                "security-conflict",
                "could not preserve the original owner/group/DACL/SACL and protection flags exactly",
            )
            .with(json!({
                "securityInformation": format!("{information:#010x}"),
                "autoDaclSecurityInformation": auto_dacl_information.map(|mask| format!("{mask:#010x}")),
                "expected": descriptor.diagnostics()?,
                "actual": actual.diagnostics()?,
            })));
        }
    }
    let mut attributes = original.map_or(0x20, |original| original.attributes);
    if let Some(mode) = mode {
        if mode & 0o222 == 0 {
            attributes |= 1;
        } else {
            attributes &= !1;
        }
    }
    let info = BasicInfo {
        creation: 0,
        access: 0,
        write: 0,
        change: 0,
        attributes: if attributes == 0 { 0x80 } else { attributes },
    };
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            0,
            (&info as *const BasicInfo).cast(),
            std::mem::size_of::<BasicInfo>() as u32,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    file.sync_all()?;
    let id = native::identity(&file)?;
    let descriptor = descriptor(&file)?;
    drop(file);
    let snapshot = parent
        .open(name)?
        .ok_or_else(|| Refusal::new("basis-conflict", "prepared image disappeared"))?;
    if snapshot.identity != id
        || snapshot.bytes != bytes
        || self::descriptor(&snapshot.file)?.canonical != descriptor.canonical
    {
        return Err(Refusal::new(
            "basis-conflict",
            "prepared image was replaced",
        ));
    }
    Ok(snapshot)
}
fn remove_staging_directory(
    staging: native::Parent,
    parent: &native::Parent,
    stage: &WindowsStage,
) -> R<()> {
    drop(staging); // Release our no-delete ancestor pin before deleting the dir.
    let directory = native::open_checked(&parent.path().join(&stage.tag), 0x10080, 3)?;
    native::check_handle(&directory, true)?;
    if Some(native::identity(&directory)?) != stage.staging {
        return Err(Refusal::new(
            "parent-changed",
            "private staging directory was replaced",
        ));
    }
    let disposition: u8 = 1;
    if unsafe {
        SetFileInformationByHandle(
            directory.as_raw_handle(),
            4,
            (&disposition as *const u8).cast(),
            1,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
