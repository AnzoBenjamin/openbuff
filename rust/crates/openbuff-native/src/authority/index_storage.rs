//! Repository-bound publication for the SDK index storage port.
use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS index_records(
  scope TEXT NOT NULL, table_name TEXT NOT NULL, key TEXT NOT NULL,
  version TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,table_name,key)
);
CREATE TABLE IF NOT EXISTS index_counters(
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), writes INTEGER NOT NULL, transactions INTEGER NOT NULL
);
INSERT OR IGNORE INTO index_counters VALUES(1,0,0);
";

fn scope<'a>(request: &'a Value, record: &Record) -> R<&'a str> {
    let scope = request
        .get("scope")
        .ok_or_else(|| Refusal::new("invalid-index-request", "scope is required"))?;
    let repository = text_field(scope, "repositoryId")?;
    let worktree = text_field(scope, "worktreeId")?;
    if repository != record.repository_id
        || (worktree != record.namespace && worktree != "@objects")
    {
        return Err(Refusal::new(
            "invalid-index-scope",
            "index scope does not belong to this authority",
        ));
    }
    Ok(worktree)
}

fn table(request: &Value) -> R<&str> {
    let table = text_field(request, "table")?;
    if table.len() > 128
        || !table
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(Refusal::new("invalid-index-key", "invalid table name"));
    }
    Ok(table)
}

fn key(key: &str) -> R<&str> {
    if key.is_empty() || key.len() > 8192 || key.contains('\0') {
        return Err(Refusal::new("invalid-index-key", "invalid key"));
    }
    Ok(key)
}

fn text_value(value: &str) -> Value {
    serde_json::from_str(value).unwrap_or(Value::Null)
}

impl Authority {
    pub(super) fn index_get(&self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let (scope, table, key) = (
            scope(request, &record)?,
            table(request)?,
            key(text_field(request, "key")?)?,
        );
        let value: Option<Value> = self.conn.query_row(
            "SELECT version,value FROM index_records WHERE scope=?1 AND table_name=?2 AND key=?3",
            params![scope,table,key], |r| Ok(json!({"key":key,"version":r.get::<_,String>(0)?,"value":text_value(&r.get::<_,String>(1)?)})),
        ).optional()?;
        Ok(json!({"record":value}))
    }

    pub(super) fn index_query(&self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let (scope, table) = (scope(request, &record)?, table(request)?);
        let limit = request
            .get("limit")
            .and_then(Value::as_u64)
            .unwrap_or(256)
            .clamp(1, 1024) as usize;
        let after = request.get("after").and_then(Value::as_str);
        let prefix = request.get("prefix").and_then(Value::as_str).unwrap_or("");
        if after.is_some_and(|v| v.len() > 8192) || prefix.len() > 8192 {
            return Err(Refusal::new(
                "invalid-index-key",
                "invalid prefix or cursor",
            ));
        }
        let mut records = Vec::new();
        let mut bytes = 0;
        let mut more = false;
        let mut push = |key: String, version: String, raw: String| {
            if records.len() >= limit || bytes + raw.len() > 4 * 1024 * 1024 {
                more = true;
                return false;
            }
            bytes += raw.len() + key.len() + version.len();
            records.push(json!({"key":key,"version":version,"value":text_value(&raw)}));
            true
        };
        if let Some(keys) = request.get("keys").and_then(Value::as_array) {
            if keys.len() > 4096 {
                return Err(Refusal::new(
                    "invalid-index-request",
                    "key filter budget exceeded",
                ));
            }
            let mut sorted = std::collections::BTreeSet::<&str>::new();
            for value in keys {
                let item = key(value
                    .as_str()
                    .ok_or_else(|| Refusal::new("invalid-index-key", "invalid key filter"))?)?;
                if after.is_none_or(|after| item > after) && item.starts_with(prefix) {
                    sorted.insert(item);
                }
            }
            let mut query = self.conn.prepare("SELECT version,value FROM index_records WHERE scope=?1 AND table_name=?2 AND key=?3")?;
            for item in sorted {
                let value: Option<(String, String)> = query
                    .query_row(params![scope, table, item], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()?;
                if let Some((version, raw)) = value {
                    if !push(item.to_owned(), version, raw) {
                        break;
                    }
                }
            }
        } else {
            let mut query = self.conn.prepare(
                "SELECT key,version,value FROM index_records WHERE scope=?1 AND table_name=?2 AND key>?3
                 AND substr(key,1,length(?4))=?4 ORDER BY key LIMIT ?5"
            )?;
            let mut rows = query.query(params![
                scope,
                table,
                after.unwrap_or(""),
                prefix,
                (limit + 1) as i64
            ])?;
            while let Some(row) = rows.next()? {
                if !push(row.get(0)?, row.get(1)?, row.get(2)?) {
                    break;
                }
            }
        }
        let cursor = more
            .then(|| records.last().and_then(|r| r["key"].as_str()).unwrap_or(""))
            .map(str::to_owned);
        let mut response = json!({"records":records});
        if let Some(cursor) = cursor {
            response["cursor"] = json!(cursor);
        }
        Ok(response)
    }

    pub(super) fn index_batch(&mut self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let arr = |name| -> R<&[Value]> {
            match request.get(name) {
                None => Ok(&[]),
                Some(Value::Array(rows)) if rows.len() <= 1024 => Ok(rows),
                _ => Err(Refusal::new(
                    "invalid-index-request",
                    "invalid batch payload",
                )),
            }
        };
        let (checks, puts, deletes) = (arr("checks")?, arr("puts")?, arr("deletes")?);
        let locate = |row: &Value| -> R<(String, String, String)> {
            Ok((
                scope(row, &record)?.to_owned(),
                table(row)?.to_owned(),
                key(text_field(row, "key")?)?.to_owned(),
            ))
        };
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for check in checks {
            let (scope, table, key) = locate(check)?;
            let stored: Option<String> = tx
                .query_row(
                    "SELECT version FROM index_records WHERE scope=?1 AND table_name=?2 AND key=?3",
                    params![scope, table, key],
                    |r| r.get(0),
                )
                .optional()?;
            let expected = match check.get("expectedVersion") {
                Some(Value::Null) => None,
                Some(Value::String(value)) => Some(value.as_str()),
                _ => {
                    return Err(Refusal::new(
                        "invalid-index-request",
                        "invalid compare-and-swap version",
                    ))
                }
            };
            if stored.as_deref() != expected {
                return Ok(json!({"committed":false,"writes":0,"versions":[]}));
            }
        }
        let mut writes = 0;
        let mut versions = Vec::new();
        for put in puts {
            let (scope, table, key) = locate(put)?;
            let raw = put
                .get("value")
                .ok_or_else(|| Refusal::new("invalid-index-request", "missing value"))?
                .to_string();
            if raw.len() > 2_000_000 {
                return Err(Refusal::new(
                    "invalid-index-request",
                    "value exceeds index storage limit",
                ));
            }
            let version = random_hex(16)?;
            writes += tx.execute("INSERT INTO index_records VALUES(?1,?2,?3,?4,?5)
                ON CONFLICT(scope,table_name,key) DO UPDATE SET version=excluded.version,value=excluded.value",
                params![scope,table,key,version,raw])?;
            versions.push(json!({"scope":put["scope"],"table":table,"key":key,"version":version}));
        }
        for remove in deletes {
            let (scope, table, key) = locate(remove)?;
            writes += tx.execute(
                "DELETE FROM index_records WHERE scope=?1 AND table_name=?2 AND key=?3",
                params![scope, table, key],
            )?;
        }
        if writes > 0 {
            tx.execute("UPDATE index_counters SET writes=writes+?1,transactions=transactions+1 WHERE singleton=1", [writes as i64])?;
        }
        tx.commit()?;
        Ok(json!({"committed":true,"writes":writes,"versions":versions}))
    }

    pub(super) fn index_stats(&self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let scope = request
            .get("scope")
            .map(|_| scope(request, &record))
            .transpose()?;
        let (records,bytes):(i64,i64) = self.conn.query_row(
            "SELECT COUNT(*),COALESCE(SUM(length(CAST(value AS BLOB))),0) FROM index_records WHERE ?1 IS NULL OR scope=?1",
            [scope],|r| Ok((r.get(0)?,r.get(1)?)))?;
        let (transactions, writes): (i64, i64) = self.conn.query_row(
            "SELECT transactions,writes FROM index_counters WHERE singleton=1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(
            json!({"backend":"repository-authority","records":records,"bytes":bytes,"transactions":transactions,"writes":writes}),
        )
    }

    /// Hosts `openbuff-intelligence-core` in-process for `native-active` epochs,
    /// enforcing root, namespace, epoch, ticket, and N1 admission checks on every effect.
    pub(super) fn intelligence_v2(&mut self, request: &Value) -> R<Value> {
        let method = text_field(request, "method")?;
        let is_mutating = matches!(
            method,
            "apply_mutations"
                | "reconcile"
                | "recover"
                | "shutdown"
                | "submit_vectors"
                | "submit_precise"
                | "open_generation"
                | "cancel"
                | "release"
        );
        if method == "release"
            && request
                .get("params")
                .and_then(|p| p.get("pinHandle"))
                .is_none()
        {
            return Err(Refusal::new(
                "admission-refused",
                "authority owns the shared intelligence handle; release requires a pinHandle",
            ));
        }
        let current = self.record()?;
        let admission_state = match current.phase.as_str() {
            PHASE_NATIVE_ACTIVE => openbuff_intelligence_core::AdmissionState::BoundNativeActive,
            PHASE_TS_QUIESCING => openbuff_intelligence_core::AdmissionState::BoundTsQuiescing,
            _ => openbuff_intelligence_core::AdmissionState::BoundTsActive,
        };
        let action_kind = if is_mutating {
            openbuff_intelligence_core::ActionKind::WriteMutation
        } else {
            openbuff_intelligence_core::ActionKind::ReadSnapshot
        };
        let decision = openbuff_intelligence_core::admit_host_action(admission_state, action_kind);
        if !decision.allowed {
            return Err(Refusal::new("admission-refused", decision.reason));
        }

        // Enforce native-active epoch + scope + ticket checks
        let record = self.require_native(request)?;
        let worktree = scope(request, &record)?.to_owned();
        if is_mutating {
            let ticket = text_field(request, "ticket")?;
            self.require_ticket(ticket)?;
        }

        if self.intelligence.is_none() {
            let intel_dir = self.state_dir.join("intelligence");
            let engine = openbuff_intelligence_core::query::IntelligenceEngine::open(&intel_dir)
                .map_err(|m| Refusal::new("intelligence-open-failed", m))?;
            self.intelligence = Some(engine);
        }
        let canon_root = self.root.to_string_lossy().to_string();
        let engine = self.intelligence.as_mut().expect("initialized above");
        let scope_key = (record.repository_id.clone(), worktree.clone());
        let mut handle_id = self.intelligence_handles.get(&scope_key).cloned();
        if handle_id.is_none() {
            let issued = engine.issue_scoped_handle(
                "repository-authority",
                &canon_root,
                &record.repository_id,
                &worktree,
                3_600_000,
            );
            handle_id = Some(issued.handle_id.clone());
            self.intelligence_handles.insert(scope_key.clone(), issued.handle_id);
        }
        let build_params = |hid: &str| {
            let mut p = request
                .get("params")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if let Some(obj) = p.as_object_mut() {
                obj.insert("handle".into(), json!(hid));
                obj.insert("expectedEpoch".into(), json!(record.epoch));
            }
            p
        };
        let mut active_hid = handle_id.expect("issued above");
        let mut result = match engine.dispatch_v2(method, build_params(&active_hid)) {
            Ok(v) => v,
            Err(e)
                if e == "Unknown or expired scoped handle"
                    || e == "Scoped handle expired due to idle timeout"
                    || e.starts_with("Unknown or expired scoped handle")
                    || e.starts_with("Scoped handle expired") =>
            {
                let issued = engine.issue_scoped_handle(
                    "repository-authority",
                    &canon_root,
                    &record.repository_id,
                    &worktree,
                    3_600_000,
                );
                active_hid = issued.handle_id.clone();
                self.intelligence_handles
                    .insert(scope_key.clone(), issued.handle_id);
                engine
                    .dispatch_v2(method, build_params(&active_hid))
                    .map_err(|m| Refusal::new("intelligence-error", m))?
            }
            Err(m) => return Err(Refusal::new("intelligence-error", m)),
        };
        if method == "shutdown"
            || (method == "release"
                && request
                    .get("params")
                    .and_then(|p| p.get("pinHandle"))
                    .is_none())
        {
            self.intelligence_handles.remove(&scope_key);
        }
        if let Some(obj) = result.as_object_mut() {
            obj.insert("epoch".into(), json!(record.epoch));
            obj.insert("owner".into(), json!("openbuff-native"));
        }
        Ok(result)
    }
}
