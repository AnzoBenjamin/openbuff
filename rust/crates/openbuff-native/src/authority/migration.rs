//! Quiescent import of the SDK's durable transaction intents. The SDK exports
//! only broker-attested postimages; the daemon rechecks every physical proof at
//! the write boundary and retains unowned or retryable entries.
#[cfg(all(unix, not(target_os = "macos")))]
use super::transactions::{anchored, directory_identity, file_identity, rename_no_replace};
use super::*;
use serde::{Deserialize, Serialize};

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS authority_migration(
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  migration_id TEXT NOT NULL, manifest_digest TEXT, source_digest TEXT,
  transactions INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS legacy_transactions(
  id TEXT PRIMARY KEY, snapshot TEXT NOT NULL,
  terminal INTEGER NOT NULL DEFAULT 0, outcome TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS legacy_transaction_paths(
  id TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(id,scope)
);
CREATE INDEX IF NOT EXISTS legacy_transaction_path_scope ON legacy_transaction_paths(scope);
";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyParent {
    canonical_path: PathBuf,
    dev: String,
    ino: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyProof {
    receipt_id: String,
    action_id: String,
    dev: Option<String>,
    ino: Option<String>,
    ctime_ns: Option<String>,
    mode: Option<u32>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyEntry {
    path: String,
    before_hash: Option<String>,
    before_bytes: Option<String>,
    before_mode: Option<u32>,
    after_known: bool,
    after_hash: Option<String>,
    after_mode: Option<u32>,
    parent: Option<LegacyParent>,
    action_id: Option<String>,
    proof: Option<LegacyProof>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct LegacyTransaction {
    transaction_id: String,
    operation_id: String,
    started_at: String,
    may_already_be_committed: bool,
    entries: Vec<LegacyEntry>,
}

impl Authority {
    pub(super) fn migration_id(&self) -> R<String> {
        if let Some(id) = self
            .conn
            .query_row(
                "SELECT migration_id FROM authority_migration WHERE singleton = 1",
                [],
                |r| r.get(0),
            )
            .optional()?
        {
            return Ok(id);
        }
        let id = random_hex(24)?;
        self.conn.execute(
            "INSERT INTO authority_migration(singleton,migration_id) VALUES (1,?1)",
            [&id],
        )?;
        Ok(id)
    }

    pub(super) fn stage_legacy_transactions(&mut self, request: &Value) -> R<Value> {
        let record = self.record()?;
        if record.phase != PHASE_TS_QUIESCING
            || int_field(request, "epoch")? != record.epoch
            || text_field(request, "migrationId")? != self.migration_id()?
        {
            return Err(Refusal::new(
                "migration-fence",
                "the selected quiescence changed",
            ));
        }
        if !self.enrollment_list()?.is_empty() {
            return Err(Refusal::new(
                "holders-block-cutover",
                "all TS operation holders must settle before staging",
            ));
        }
        let source_digest = text_field(request, "sourceDigest")?;
        if !valid_hash(source_digest) {
            return Err(Refusal::new(
                "invalid-migration",
                "expected an exact source digest",
            ));
        }
        let raw = request
            .get("transactions")
            .ok_or_else(|| Refusal::new("invalid-migration", "legacy inventory is required"))?;
        let transactions: Vec<LegacyTransaction> =
            serde_json::from_value(raw.clone()).map_err(|_| {
                Refusal::new("invalid-migration", "invalid legacy transaction inventory")
            })?;
        if transactions.len() > 100 {
            return Err(Refusal::new(
                "invalid-migration",
                "legacy transaction count exceeds its bound",
            ));
        }
        if !cfg!(target_os = "linux") && !transactions.is_empty() {
            return Err(Refusal::new(
                "unsupported-platform",
                "legacy transaction recovery requires Linux directory fencing",
            ));
        }
        let mut ids = std::collections::BTreeSet::new();
        for transaction in &transactions {
            if transaction.transaction_id.is_empty()
                || transaction.transaction_id.len() > 128
                || transaction.operation_id.is_empty()
                || !ids.insert(&transaction.transaction_id)
                || transaction.entries.is_empty()
                || transaction.entries.len() > 128
            {
                return Err(Refusal::new(
                    "invalid-migration",
                    "invalid or duplicate transaction identity",
                ));
            }
            let mut paths = std::collections::BTreeSet::new();
            for entry in &transaction.entries {
                // A physically replaced parent is imported as evidence, never treated as a path grant.
                if entry.path.len() > 1024
                    || entry.path.contains(['\\', '\0'])
                    || entry.path.split('/').any(|p| {
                        p.is_empty() || p == "." || p == ".." || p.starts_with(".openbuff-txn-")
                    })
                    || entry.path == STORE_BINDING
                    || entry.path.split('/').next() == Some(".git")
                    || !paths.insert(&entry.path)
                    || entry
                        .before_hash
                        .as_deref()
                        .is_some_and(|hash| !valid_hash(hash))
                    || entry
                        .after_hash
                        .as_deref()
                        .is_some_and(|hash| !valid_hash(hash))
                    || entry.before_bytes.as_deref().is_some_and(|text| {
                        Some(sha256_label(text.as_bytes())) != entry.before_hash
                    })
                    || entry.proof.as_ref().is_some_and(|proof| {
                        !entry.after_known
                            || entry.parent.is_none()
                            || entry.action_id.as_deref() != Some(proof.action_id.as_str())
                            || proof.receipt_id.is_empty()
                            || entry.after_hash.is_some()
                                && (proof.dev.is_none()
                                    || proof.ino.is_none()
                                    || proof.ctime_ns.is_none()
                                    || proof.mode.is_none())
                    })
                {
                    return Err(Refusal::new(
                        "invalid-migration",
                        "legacy entry failed path, hash or ownership validation",
                    ));
                }
            }
        }
        let digest = sha256_label(
            &serde_json::to_vec(&json!({"sourceDigest": source_digest, "transactions": raw}))
                .expect("serializable inventory"),
        );
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM legacy_transaction_paths", [])?;
        tx.execute("DELETE FROM legacy_transactions", [])?;
        for entry in &transactions {
            tx.execute(
                "INSERT INTO legacy_transactions(id,snapshot) VALUES (?1,?2)",
                params![
                    entry.transaction_id,
                    serde_json::to_string(entry).expect("serializable legacy intent")
                ],
            )?;
            for path in &entry.entries {
                tx.execute(
                    "INSERT INTO legacy_transaction_paths(id,scope) VALUES (?1,?2)",
                    params![entry.transaction_id, path.path],
                )?;
            }
        }
        tx.execute("UPDATE authority_migration SET manifest_digest=?1,source_digest=?2,transactions=?3 WHERE singleton=1",
            params![digest, source_digest, transactions.len() as i64])?;
        tx.commit()?;
        self.journal(
            record.epoch,
            None,
            "legacy-transactions-staged",
            None,
            Some(source_digest),
            Some(&digest),
            None,
            None,
            None,
        )?;
        Ok(json!({"manifestDigest": digest, "transactions": transactions.len()}))
    }

    pub(super) fn legacy_manifest_matches(
        &self,
        expected_count: i64,
        digest: Option<&str>,
    ) -> R<bool> {
        let staged: Option<(i64, Option<String>)> = self
            .conn
            .query_row(
                "SELECT transactions,manifest_digest FROM authority_migration WHERE singleton=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        if expected_count == 0 && digest.is_none() {
            return Ok(staged.is_none_or(|(count, _)| count == 0));
        }
        Ok(staged.is_some_and(|(count, actual)| {
            count == expected_count && actual.is_some() && actual.as_deref() == digest
        }))
    }

    pub(super) fn legacy_status(&self) -> R<Value> {
        let record = self.record()?;
        let source: Option<String> = self
            .conn
            .query_row(
                "SELECT source_digest FROM authority_migration WHERE singleton=1",
                [],
                |r| r.get(0),
            )
            .optional()?
            .flatten();
        let mut query = self
            .conn
            .prepare("SELECT id,terminal,outcome FROM legacy_transactions ORDER BY rowid")?;
        let rows = query.query_map([], |r| {
            let id: String = r.get(0)?;
            let terminal: bool = r.get(1)?;
            let outcome: String = r.get(2)?;
            Ok(json!({"transactionId": id, "terminal": terminal, "outcome": serde_json::from_str::<Value>(&outcome).unwrap_or(Value::Null)}))
        })?.collect::<Result<Vec<_>,_>>()?;
        Ok(json!({"epoch": record.epoch, "sourceDigest": source, "transactions": rows}))
    }

    pub(super) fn require_available_legacy_path(&self, scope: &str) -> R<()> {
        let pending: Option<String> = self.conn.query_row(
            "SELECT p.id FROM legacy_transaction_paths p JOIN legacy_transactions t ON p.id=t.id
             WHERE p.scope=?1 AND t.terminal=0 LIMIT 1", [scope], |r| r.get(0),
        ).optional()?;
        if let Some(id) = pending {
            return Err(Refusal::new(
                "transaction-recovery-required",
                "legacy evidence blocks writes to this path",
            )
            .with(json!({"transactionId": id, "scope": scope})));
        }
        Ok(())
    }

    #[cfg(target_os = "macos")]
    pub(super) fn recover_legacy_transactions(&mut self) -> R<Vec<Value>> {
        if self.record()?.phase != PHASE_NATIVE_ACTIVE {
            return Ok(Vec::new());
        }
        // Old databases can contain populated legacy evidence even though new
        // imports are refused here. Do not interpret paths, replay mutations,
        // update terminal state, or consume path fences from those records.
        let mut query = self
            .conn
            .prepare("SELECT id FROM legacy_transactions WHERE terminal=0 ORDER BY rowid")?;
        let ids = query
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ids
            .into_iter()
            .map(|id| {
                json!({"transactionId":id,"status":"recovery-required",
            "restored":[],"unresolved":[{"reason":"unsupported-platform"}]})
            })
            .collect())
    }

    #[cfg(not(target_os = "macos"))]
    pub(super) fn recover_legacy_transactions(&mut self) -> R<Vec<Value>> {
        let record = self.record()?;
        if record.phase != PHASE_NATIVE_ACTIVE {
            return Ok(Vec::new());
        }
        let pending = {
            let mut query = self.conn.prepare(
                "SELECT snapshot FROM legacy_transactions WHERE terminal=0 ORDER BY rowid",
            )?;
            let rows = query
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            rows
        };
        let mut results = Vec::new();
        for row in pending {
            let transaction: LegacyTransaction = serde_json::from_str(&row)
                .map_err(|_| Refusal::new("store-error", "unreadable legacy transaction"))?;
            let outcome = self.recover_legacy_transaction(&transaction)?;
            let terminal = outcome["status"] != "recovery-required";
            let now = self.now();
            let tx = self
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "UPDATE legacy_transactions SET terminal=?1,outcome=?2 WHERE id=?3",
                params![terminal, outcome.to_string(), transaction.transaction_id],
            )?;
            tx.execute(
                "INSERT INTO journal(epoch,kind,scope,detail,at_ms) VALUES(?1,?2,?3,?4,?5)",
                params![
                    record.epoch,
                    if terminal {
                        "legacy-transaction-resolved"
                    } else {
                        "legacy-transaction-pending"
                    },
                    transaction.transaction_id,
                    outcome.to_string(),
                    now
                ],
            )?;
            tx.commit()?;
            results.push(outcome);
        }
        Ok(results)
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn legacy_entry_parent(&self, entry: &LegacyEntry) -> R<(File, PathBuf)> {
        let parent = entry
            .parent
            .as_ref()
            .ok_or_else(|| Refusal::new("missing-parent-proof", "legacy parent is unknown"))?;
        let (directory, target) = self.transaction_parent(&entry.path, false)?;
        let identity = directory_identity(&directory)?;
        if parent.dev != identity.dev.to_string()
            || parent.ino != identity.ino.to_string()
            || self.root.join(&entry.path).parent() != Some(parent.canonical_path.as_path())
        {
            return Err(Refusal::new(
                "parent-changed",
                "legacy path's physical parent changed",
            ));
        }
        Ok((directory, target))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn legacy_state(&self, entry: &LegacyEntry) -> R<(bool, bool)> {
        if !entry.after_known {
            return Err(Refusal::new(
                "legacy-missing-after-state",
                "legacy entry lacks its expected postimage",
            ));
        }
        let (_dir, target) = self.legacy_entry_parent(entry)?;
        let observed = file_identity(&target)?;
        let hash = observed.as_ref().map(|file| file.hash.as_str());
        let mode = observed.as_ref().map(|file| file.mode);
        let before = hash == entry.before_hash.as_deref()
            && entry
                .before_mode
                .is_none_or(|expected| mode == Some(expected));
        let mut after = hash == entry.after_hash.as_deref()
            && entry
                .after_mode
                .is_none_or(|expected| mode == Some(expected));
        after &= match (&entry.proof, &observed) {
            (Some(proof), Some(observed)) => {
                let metadata = fs::symlink_metadata(&target)?;
                let ctime = i128::from(metadata.ctime()) * 1_000_000_000
                    + i128::from(metadata.ctime_nsec());
                proof.dev.as_deref() == Some(observed.dev.to_string().as_str())
                    && proof.ino.as_deref() == Some(observed.ino.to_string().as_str())
                    && proof.mode == Some(observed.mode)
                    && proof.ctime_ns.as_deref() == Some(ctime.to_string().as_str())
            }
            (Some(_), None) => true,
            (None, _) => false,
        };
        Ok((before, after))
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    fn restore_legacy_entry(&self, entry: &LegacyEntry) -> R<()> {
        let (before, our_after) = self.legacy_state(entry)?;
        if before {
            return Ok(());
        }
        if !our_after {
            return Err(Refusal::new(
                "foreign-postimage",
                "legacy postimage does not have the admitted broker proof",
            ));
        }
        let (directory, target) = self.legacy_entry_parent(entry)?;
        if entry.before_hash.is_none() {
            fs::remove_file(&target)?;
        } else {
            let text = entry.before_bytes.as_deref().ok_or_else(|| {
                Refusal::new("preimage-unavailable", "original bytes were not recorded")
            })?;
            let temporary = anchored(&directory).join(format!(".openbuff-txn-{}", random_hex(16)?));
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temporary)?;
            let result = (|| {
                file.write_all(text.as_bytes())?;
                file.set_permissions(fs::Permissions::from_mode(
                    entry.before_mode.unwrap_or(0o644) & 0o777,
                ))?;
                file.sync_all()?;
                // Reconfirm physical ownership after preparing the preimage.
                if !self.legacy_state(entry)?.1 {
                    return Err(Refusal::new(
                        "foreign-postimage",
                        "legacy postimage changed before restoration",
                    ));
                }
                if entry.after_hash.is_none() {
                    rename_no_replace(&temporary, &target)?;
                } else {
                    fs::rename(&temporary, &target)?;
                }
                Ok(())
            })();
            if result.is_err() {
                let _ = fs::remove_file(&temporary);
            }
            result?;
        }
        directory.sync_all()?;
        Ok(())
    }

    #[cfg(windows)]
    fn legacy_state(&self, _entry: &LegacyEntry) -> R<(bool, bool)> {
        Err(Refusal::new(
            "unsupported-platform",
            "legacy POSIX ownership proofs cannot authorize Windows recovery",
        ))
    }

    #[cfg(windows)]
    fn restore_legacy_entry(&self, _entry: &LegacyEntry) -> R<()> {
        Err(Refusal::new(
            "unsupported-platform",
            "legacy POSIX ownership proofs cannot authorize Windows restoration",
        ))
    }

    #[cfg(not(target_os = "macos"))]
    fn recover_legacy_transaction(&self, transaction: &LegacyTransaction) -> R<Value> {
        let states: Vec<_> = transaction
            .entries
            .iter()
            .map(|entry| self.legacy_state(entry))
            .collect();
        if transaction.may_already_be_committed
            && states.iter().all(|state| matches!(state, Ok((_, true))))
        {
            return Ok(
                json!({"transactionId": transaction.transaction_id, "status": "recovered-committed", "restored":[]}),
            );
        }
        let mut unresolved = Vec::new();
        let mut restored = Vec::new();
        let mut blocked_actions = std::collections::BTreeSet::new();
        for (entry, state) in transaction.entries.iter().zip(&states) {
            if !matches!(state, Ok((true, _)) | Ok((_, true))) {
                if let Some(id) = &entry.action_id {
                    blocked_actions.insert(id);
                }
            }
        }
        for (entry, state) in transaction.entries.iter().zip(states).rev() {
            match state {
                Ok((true, _)) => {}
                Ok((false, true))
                    if !entry
                        .action_id
                        .as_ref()
                        .is_some_and(|id| blocked_actions.contains(id)) =>
                {
                    match self.restore_legacy_entry(entry) {
                        Ok(()) => restored.push(entry.path.clone()),
                        Err(error) => {
                            if let Some(id) = &entry.action_id {
                                blocked_actions.insert(id);
                            }
                            unresolved.push(json!({"scope": entry.path, "reason": error.code}));
                        }
                    }
                }
                other => unresolved.push(json!({"scope": entry.path, "reason": match other {
                    Err(error) => error.code,
                    _ => "foreign-or-unowned",
                }})),
            }
        }
        Ok(json!({"transactionId": transaction.transaction_id,
            "status": if unresolved.is_empty() {"rolled-back"} else {"recovery-required"},
            "restored":restored,"unresolved":unresolved}))
    }
}

fn valid_hash(hash: &str) -> bool {
    hash.strip_prefix("sha256:").is_some_and(|value| {
        value.len() == 64
            && value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}
