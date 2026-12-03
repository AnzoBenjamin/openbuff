//! Durable custody of child lifetimes and cancellation requests. The runtime
//! retains control of the real process/agent. An expired heartbeat never
//! proves that the child or its effects have stopped.
use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS repository_children(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner TEXT NOT NULL, secret_hash TEXT NOT NULL,
  run_id TEXT NOT NULL, parent_id TEXT NOT NULL, original_epoch INTEGER NOT NULL,
  generation INTEGER NOT NULL, expires_ms INTEGER NOT NULL, phase TEXT NOT NULL,
  cancel_requested INTEGER NOT NULL DEFAULT 0, outcome TEXT
);
CREATE TABLE IF NOT EXISTS child_monitors(
  id TEXT PRIMARY KEY, secret_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS staged_legacy_children(
  id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, child_run_id TEXT,
  kind TEXT NOT NULL, snapshot_digest TEXT NOT NULL, outcome TEXT
);
";

#[derive(Debug)]
struct Child {
    secret_hash: String,
    generation: i64,
    expires_ms: i64,
    phase: String,
    cancel_requested: bool,
}

impl Authority {
    fn child(&self, id: &str) -> R<Child> {
        self.conn.query_row(
            "SELECT secret_hash,generation,expires_ms,phase,cancel_requested FROM repository_children WHERE id=?1",
            [id], |r| Ok(Child{secret_hash:r.get(0)?,generation:r.get(1)?,expires_ms:r.get(2)?,phase:r.get(3)?,cancel_requested:r.get(4)?}),
        ).optional()?.ok_or_else(|| Refusal::new("unknown-child", "child has no recorded custody"))
    }

    fn child_epoch(&self, request: &Value) -> R<Record> {
        let record = self.record()?;
        if int_field(request, "epoch")? != record.epoch {
            return Err(Refusal::new(
                "stale-epoch",
                "child request refers to an earlier repository epoch",
            ));
        }
        Ok(record)
    }

    fn prove_child(&self, request: &Value) -> R<(Record, String, Child)> {
        let record = self.child_epoch(request)?;
        let id = text_field(request, "childId")?.to_owned();
        let child = self.child(&id)?;
        let secret = text_field(request, "ownerSecret")?;
        if sha256_label(secret.as_bytes()) != child.secret_hash
            || int_field(request, "generation")? != child.generation
        {
            return Err(Refusal::new(
                "child-owner-fenced",
                "child ownership proof or generation is stale",
            ));
        }
        Ok((record, id, child))
    }

    fn child_expiry(&self, request: &Value) -> R<i64> {
        Ok(self.now() + int_field(request, "ttlMs")?.clamp(1_000, 3_600_000))
    }

    pub(super) fn child_register(&mut self, request: &Value) -> R<Value> {
        let record = self.child_epoch(request)?;
        if record.phase == PHASE_TS_QUIESCING {
            return Err(Refusal::new(
                "not-ts-active",
                "child launch is paused during quiescence",
            ));
        }
        let id = text_field(request, "childId")?;
        let kind = text_field(request, "kind")?;
        let owner = text_field(request, "owner")?;
        let secret = text_field(request, "ownerSecret")?;
        let run_id = text_field(request, "runId")?;
        let parent_id = text_field(request, "parentId")?;
        if !matches!(kind, "detached" | "supervised" | "lane")
            || [id, owner, run_id, parent_id]
                .iter()
                .any(|value| value.len() > 512 || value.contains('\0'))
            || secret.len() != 64
            || !secret
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Refusal::new(
                "invalid-child",
                "invalid child identity or custody proof",
            ));
        }
        let expires = self.child_expiry(request)?;
        let now = self.now();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active: i64 = tx.query_row(
            "SELECT COUNT(*) FROM repository_children WHERE phase!='settled'",
            [],
            |r| r.get(0),
        )?;
        if active >= 256 {
            return Err(Refusal::new(
                "child-capacity",
                "unresolved child custody fills the repository limit",
            ));
        }
        let changed = tx.execute(
            "INSERT INTO repository_children(id,kind,owner,secret_hash,run_id,parent_id,original_epoch,generation,expires_ms,phase)
             VALUES(?1,?2,?3,?4,?5,?6,?7,1,?8,'live') ON CONFLICT(id) DO NOTHING",
            params![id,kind,owner,sha256_label(secret.as_bytes()),run_id,parent_id,record.epoch,expires],
        )?;
        if changed != 1 {
            return Err(Refusal::new(
                "child-identity-conflict",
                "child identity is already registered",
            ));
        }
        if let Some(monitor) = request.get("monitorSecret").and_then(Value::as_str) {
            if monitor.len() != 64
                || !monitor
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            {
                return Err(Refusal::new(
                    "invalid-child",
                    "invalid process monitor secret",
                ));
            }
            tx.execute(
                "INSERT INTO child_monitors(id,secret_hash) VALUES(?1,?2)",
                params![id, sha256_label(monitor.as_bytes())],
            )?;
        }
        tx.execute("INSERT INTO journal(epoch,kind,scope,detail,at_ms) VALUES(?1,'child-admitted',?2,?3,?4)",
            params![record.epoch,id,kind,now])?;
        tx.commit()?;
        Ok(json!({"childId":id,"epoch":record.epoch,"generation":1,"expiresMs":expires}))
    }

    fn prove_child_monitor(&self, request: &Value) -> R<(Record, String, Child)> {
        let record = self.child_epoch(request)?;
        let id = text_field(request, "childId")?.to_owned();
        let secret = text_field(request, "monitorSecret")?;
        let expected: Option<String> = self
            .conn
            .query_row(
                "SELECT secret_hash FROM child_monitors WHERE id=?1",
                [&id],
                |row| row.get(0),
            )
            .optional()?;
        if expected.as_deref() != Some(sha256_label(secret.as_bytes()).as_str()) {
            return Err(Refusal::new(
                "child-monitor-fenced",
                "process monitor identity is unavailable",
            ));
        }
        let child = self.child(&id)?;
        Ok((record, id, child))
    }

    pub(super) fn child_monitor(&mut self, request: &Value) -> R<Value> {
        let (_, id, child) = self.prove_child_monitor(request)?;
        if child.phase != "live" {
            return Err(Refusal::new(
                "child-monitor-unconfirmed",
                "child no longer has a live process monitor",
            ));
        }
        let expires = self.child_expiry(request)?;
        self.conn.execute(
            "UPDATE repository_children SET expires_ms=?1 WHERE id=?2",
            params![expires, id],
        )?;
        Ok(
            json!({"generation":child.generation,"expiresMs":expires,"cancelRequested":child.cancel_requested}),
        )
    }

    pub(super) fn child_renew(&mut self, request: &Value) -> R<Value> {
        let (record, id, child) = self.prove_child(request)?;
        if child.phase != "live" || child.expires_ms <= self.now() {
            return Err(Refusal::new(
                "child-renewal-unconfirmed",
                "expired or uncertain custody needs owner reattachment",
            ));
        }
        let expires = self.child_expiry(request)?;
        self.conn.execute(
            "UPDATE repository_children SET expires_ms=?1 WHERE id=?2",
            params![expires, id],
        )?;
        Ok(
            json!({"epoch":record.epoch,"generation":child.generation,"expiresMs":expires,"cancelRequested":child.cancel_requested}),
        )
    }

    pub(super) fn child_adopt(&mut self, request: &Value) -> R<Value> {
        let (record, id, child) = self.prove_child(request)?;
        if child.phase != "live" {
            return Err(Refusal::new(
                "child-adoption-unconfirmed",
                "only a recorded live child can reattach custody",
            ));
        }
        let owner = text_field(request, "owner")?;
        let next_secret = text_field(request, "newOwnerSecret")?;
        if owner.len() > 512
            || owner.contains('\0')
            || next_secret.len() != 64
            || !next_secret
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return Err(Refusal::new(
                "invalid-child",
                "invalid replacement owner or proof",
            ));
        }
        let expires = self.child_expiry(request)?;
        let next = child.generation + 1;
        self.conn.execute("UPDATE repository_children SET owner=?1,secret_hash=?2,generation=?3,expires_ms=?4 WHERE id=?5",
            params![owner,sha256_label(next_secret.as_bytes()),next,expires,id])?;
        self.journal(
            record.epoch,
            None,
            "child-adopted",
            Some(&id),
            None,
            None,
            None,
            Some(&next.to_string()),
            None,
        )?;
        Ok(
            json!({"childId":id,"epoch":record.epoch,"generation":next,"expiresMs":expires,"cancelRequested":child.cancel_requested}),
        )
    }

    pub(super) fn child_cancel(&mut self, request: &Value) -> R<Value> {
        let (record, id, child) = self.prove_child(request)?;
        if child.phase == "settled" {
            return Ok(json!({"requested":false,"phase":child.phase}));
        }
        self.conn.execute(
            "UPDATE repository_children SET cancel_requested=1 WHERE id=?1",
            [&id],
        )?;
        self.journal(
            record.epoch,
            None,
            "child-cancel-requested",
            Some(&id),
            None,
            None,
            None,
            None,
            None,
        )?;
        Ok(json!({"requested":true,"phase":child.phase}))
    }

    pub(super) fn child_settle(&mut self, request: &Value) -> R<Value> {
        let (record, id, child) = if request.get("monitorSecret").is_some() {
            self.prove_child_monitor(request)?
        } else {
            self.prove_child(request)?
        };
        if child.phase == "settled" {
            return Ok(json!({"phase":"settled","generation":child.generation}));
        }
        let outcome = request
            .get("outcome")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                Refusal::new(
                    "invalid-child",
                    "child settlement requires an observed outcome",
                )
            })?;
        let raw = Value::Object(outcome.clone()).to_string();
        if raw.len() > 32 * 1024 {
            return Err(Refusal::new(
                "invalid-child",
                "child outcome exceeds its bound",
            ));
        }
        let phase = if request.get("cleanupConfirmed").and_then(Value::as_bool) == Some(true) {
            "settled"
        } else {
            "unknown"
        };
        let now = self.now();
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE repository_children SET phase=?1,outcome=?2 WHERE id=?3",
            params![phase, raw, id],
        )?;
        tx.execute(
            "INSERT INTO journal(epoch,kind,scope,detail,at_ms) VALUES(?1,?2,?3,?4,?5)",
            params![record.epoch, format!("child-{phase}"), id, raw, now],
        )?;
        tx.commit()?;
        Ok(json!({"phase":phase,"generation":child.generation}))
    }

    pub(super) fn child_inventory(&self) -> R<Value> {
        let bound = self.now();
        let total: i64 =
            self.conn
                .query_row("SELECT COUNT(*) FROM repository_children", [], |r| r.get(0))?;
        let unresolved: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM repository_children WHERE phase!='settled'",
            [],
            |r| r.get(0),
        )?;
        let mut query = self.conn.prepare("SELECT id,kind,owner,run_id,parent_id,original_epoch,generation,expires_ms,phase,cancel_requested,outcome
            FROM repository_children ORDER BY rowid DESC LIMIT 256")?;
        let children = query.query_map([], |r| {
            let expires = r.get::<_,i64>(7)?;
            let phase = r.get::<_,String>(8)?;
            let outcome: Option<String> = r.get(10)?;
            Ok(json!({
                "childId":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"owner":r.get::<_,String>(2)?,
                "runId":r.get::<_,String>(3)?,"parentId":r.get::<_,String>(4)?,"originalEpoch":r.get::<_,i64>(5)?,
                "generation":r.get::<_,i64>(6)?,"expiresMs":expires,"phase":phase,"expired":expires<=bound && phase!="settled",
                "cancelRequested":r.get::<_,bool>(9)?,"outcome":outcome.and_then(|raw|serde_json::from_str::<Value>(&raw).ok()),
            }))
        })?.collect::<Result<Vec<_>,_>>()?;
        Ok(json!({"total":total,"unresolved":unresolved,"children":children}))
    }

    pub(super) fn stage_legacy_children(&mut self, request: &Value) -> R<Value> {
        let record = self.child_epoch(request)?;
        if record.phase != PHASE_TS_QUIESCING
            || text_field(request, "migrationId")? != self.migration_id()?
            || !self.enrollment_list()?.is_empty()
        {
            return Err(Refusal::new(
                "migration-fence",
                "child import needs drained quiescence",
            ));
        }
        let children = request
            .get("children")
            .and_then(Value::as_array)
            .filter(|rows| rows.len() <= 1024)
            .ok_or_else(|| {
                Refusal::new(
                    "invalid-child-inventory",
                    "the child inventory is missing or exceeds its bound",
                )
            })?;
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute("DELETE FROM staged_legacy_children", [])?;
        for row in children {
            let id = text_field(row, "childId")?;
            let parent = text_field(row, "parentId")?;
            let kind = text_field(row, "kind")?;
            let run = row.get("runId").and_then(Value::as_str);
            let outcome = row
                .get("outcome")
                .and_then(Value::as_object)
                .map(|v| Value::Object(v.clone()).to_string());
            if !matches!(kind, "detached" | "supervised")
                || [id, parent].iter().any(|v| v.len() > 512)
                || run.is_some_and(|v| v.len() > 512)
                || outcome.as_ref().is_some_and(|v| v.len() > 32768)
            {
                return Err(Refusal::new(
                    "invalid-child-inventory",
                    "legacy child has invalid identity or outcome evidence",
                ));
            }
            let digest = sha256_label(row.to_string().as_bytes());
            tx.execute("INSERT INTO staged_legacy_children(id,parent_id,child_run_id,kind,snapshot_digest,outcome)
                VALUES(?1,?2,?3,?4,?5,?6)",params![id,parent,run,kind,digest,outcome])?;
        }
        let (to_import, unknown): (i64,i64) = tx.query_row(
            "SELECT COUNT(*), COUNT(CASE WHEN s.outcome IS NULL THEN 1 END) FROM staged_legacy_children s
             WHERE NOT EXISTS (SELECT 1 FROM repository_children c WHERE c.id=s.id AND c.kind=s.kind AND c.parent_id=s.parent_id AND c.phase='settled')",
            [],|r| Ok((r.get(0)?,r.get(1)?)))?;
        tx.commit()?;
        Ok(json!({"toImport":to_import,"unknown":unknown}))
    }

    pub(super) fn adopt_legacy_children(
        tx: &rusqlite::Transaction<'_>,
        epoch: i64,
        now: i64,
    ) -> R<()> {
        tx.execute(
            "INSERT INTO repository_children(id,kind,owner,secret_hash,run_id,parent_id,original_epoch,generation,expires_ms,phase,outcome)
             SELECT id,kind,'legacy-journal','',COALESCE(child_run_id,id),parent_id,?1,1,?2,'settled',outcome
             FROM staged_legacy_children WHERE outcome IS NOT NULL
             AND NOT EXISTS (SELECT 1 FROM repository_children c WHERE c.id=staged_legacy_children.id)",
            params![epoch,now],
        )?;
        tx.execute(
            "INSERT INTO journal(epoch,kind,scope,detail,at_ms)
             SELECT ?1,'legacy-child-imported',id,snapshot_digest,?2 FROM staged_legacy_children",
            params![epoch + 1, now],
        )?;
        Ok(())
    }

    pub(super) fn require_known_children_for_cutover(&self, count: i64) -> R<()> {
        let (total, unresolved): (i64, i64) = self.conn.query_row(
            "SELECT COUNT(*),COUNT(CASE WHEN phase!='settled' THEN 1 END) FROM repository_children",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if unresolved > 0 {
            return Err(Refusal::new(
                "children-block-cutover",
                "live or unconfirmed child cleanup prevents cutover",
            )
            .with(json!({"unresolved":unresolved})));
        }
        let conflict: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM staged_legacy_children s JOIN repository_children c ON c.id=s.id
             WHERE c.parent_id!=s.parent_id OR c.kind!=s.kind",
            [],
            |r| r.get(0),
        )?;
        let (staged, unknown): (i64,i64) = self.conn.query_row(
            "SELECT COUNT(*),COUNT(CASE WHEN outcome IS NULL THEN 1 END) FROM staged_legacy_children s
             WHERE NOT EXISTS (SELECT 1 FROM repository_children c WHERE c.id=s.id)",
            [], |r| Ok((r.get(0)?,r.get(1)?)),
        )?;
        if conflict > 0 || unknown > 0 {
            return Err(Refusal::new(
                "children-block-cutover",
                "legacy child custody or cleanup is unknown",
            )
            .with(json!({"conflicts":conflict,"unresolved":unknown})));
        }
        if count != total + staged {
            return Err(Refusal::new(
                "populated-namespace",
                "child inventory differs from the daemon's settled records",
            )
            .with(json!({"expected":total+staged,"reported":count})));
        }
        Ok(())
    }
}
