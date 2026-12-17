//! Shared SQLite key-value, CAS, and pagination engine used by both
//! `openbuff-intelligence` (unbound native service) and `openbuff-native`
//! (`native-active` repository authority).

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const MAX_KV_BATCH: usize = 100_000;
pub const KV_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS records(
  repository TEXT NOT NULL,
  worktree TEXT NOT NULL,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  version TEXT NOT NULL,
  value TEXT NOT NULL CHECK(json_valid(value)),
  PRIMARY KEY(repository, worktree, kind, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS metadata(
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO metadata VALUES('sequence', 0), ('transactions', 0), ('writes', 0);
";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KvScope {
    pub repository_id: String,
    pub worktree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct KvKey {
    pub scope: KvScope,
    pub table: String,
    pub key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KvPut {
    pub scope: KvScope,
    pub table: String,
    pub key: String,
    pub value: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KvCheck {
    pub scope: KvScope,
    pub table: String,
    pub key: String,
    pub expected_version: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KvBatch {
    #[serde(default)]
    pub checks: Vec<KvCheck>,
    #[serde(default)]
    pub puts: Vec<KvPut>,
    #[serde(default)]
    pub deletes: Vec<KvKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KvQuery {
    pub scope: KvScope,
    pub table: String,
    pub prefix: Option<String>,
    pub after: Option<String>,
    pub keys: Option<Vec<String>>,
    pub limit: Option<usize>,
}

pub fn ensure_kv_schema(db: &Connection) -> Result<(), String> {
    db.execute_batch(KV_SCHEMA).map_err(|e| e.to_string())
}

pub fn valid_scope(scope: &KvScope) -> Result<(), String> {
    if scope.repository_id.is_empty()
        || scope.worktree_id.is_empty()
        || scope.repository_id.len() > 256
        || scope.worktree_id.len() > 256
    {
        return Err("Invalid repository scope".into());
    }
    Ok(())
}

pub fn valid_key(scope: &KvScope, table: &str, key: &str) -> Result<(), String> {
    valid_scope(scope)?;
    if table.is_empty()
        || table.len() > 128
        || !table
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
        || key.is_empty()
        || key.len() > 8192
    {
        return Err("Invalid storage key".into());
    }
    Ok(())
}

pub fn kv_get(db: &Connection, key: &KvKey) -> Result<Value, String> {
    valid_key(&key.scope, &key.table, &key.key)?;
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT version, value FROM records WHERE repository=?1 AND worktree=?2 AND kind=?3 AND key=?4",
            params![key.scope.repository_id, key.scope.worktree_id, key.table, key.key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match row {
        None => Ok(Value::Null),
        Some((version, body)) => Ok(json!({
            "key": key.key,
            "version": version,
            "value": serde_json::from_str::<Value>(&body).map_err(|e| e.to_string())?,
        })),
    }
}

pub fn kv_batch(
    db: &mut Connection,
    input: KvBatch,
    version_prefix: &str,
) -> Result<Value, String> {
    if input.checks.len() + input.puts.len() + input.deletes.len() > MAX_KV_BATCH {
        return Err("Batch budget exceeded".into());
    }
    for c in &input.checks {
        valid_key(&c.scope, &c.table, &c.key)?;
    }
    for p in &input.puts {
        valid_key(&p.scope, &p.table, &p.key)?;
    }
    for d in &input.deletes {
        valid_key(&d.scope, &d.table, &d.key)?;
    }
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    for check in &input.checks {
        let actual: Option<String> = tx
            .query_row(
                "SELECT version FROM records WHERE repository=?1 AND worktree=?2 AND kind=?3 AND key=?4",
                params![check.scope.repository_id, check.scope.worktree_id, check.table, check.key],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if actual != check.expected_version {
            return Ok(json!({"committed": false, "writes": 0, "versions": []}));
        }
    }
    let mut sequence: i64 = tx
        .query_row("SELECT value FROM metadata WHERE key='sequence'", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    let mut versions = Vec::new();
    let mut writes = 0usize;
    for put in input.puts {
        sequence = sequence.checked_add(1).ok_or("Sequence exhausted")?;
        let version = format!("{}-{}", version_prefix, sequence);
        let serialized = serde_json::to_string(&put.value).map_err(|e| e.to_string())?;
        tx.execute(
            "INSERT INTO records VALUES(?1,?2,?3,?4,?5,?6)
             ON CONFLICT(repository,worktree,kind,key) DO UPDATE SET version=excluded.version,value=excluded.value",
            params![
                put.scope.repository_id,
                put.scope.worktree_id,
                put.table,
                put.key,
                version,
                serialized
            ],
        )
        .map_err(|e| e.to_string())?;
        versions.push(json!({
            "scope": {"repositoryId": put.scope.repository_id, "worktreeId": put.scope.worktree_id},
            "table": put.table,
            "key": put.key,
            "version": version,
        }));
        writes += 1;
    }
    for key in input.deletes {
        writes += tx
            .execute(
                "DELETE FROM records WHERE repository=?1 AND worktree=?2 AND kind=?3 AND key=?4",
                params![key.scope.repository_id, key.scope.worktree_id, key.table, key.key],
            )
            .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "UPDATE metadata SET value=?1 WHERE key='sequence'",
        [sequence],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE metadata SET value=value+1 WHERE key='transactions'",
        [],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE metadata SET value=value+?1 WHERE key='writes'",
        [writes as i64],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(json!({"committed": true, "writes": writes, "versions": versions}))
}

pub fn kv_query(db: &Connection, request: KvQuery) -> Result<Value, String> {
    valid_scope(&request.scope)?;
    valid_key(&request.scope, &request.table, "query")?;
    let limit = request.limit.unwrap_or(512).clamp(1, 4096);
    if request.keys.as_ref().is_some_and(|k| k.len() > 4096) {
        return Err("Key filter budget exceeded".into());
    }
    let mut records = Vec::new();
    let prefix = request.prefix.unwrap_or_default();
    let after = request.after.unwrap_or_default();
    if let Some(mut keys) = request.keys {
        keys.sort();
        keys.dedup();
        for key in keys
            .into_iter()
            .filter(|key| key > &after && key.starts_with(&prefix))
        {
            let result = kv_get(
                db,
                &KvKey {
                    scope: request.scope.clone(),
                    table: request.table.clone(),
                    key,
                },
            )?;
            if !result.is_null() {
                records.push(result);
                if records.len() > limit {
                    break;
                }
            }
        }
    } else {
        let mut upper_prefix = prefix.clone();
        let upper = loop {
            let Some(last) = upper_prefix.pop() else {
                break None;
            };
            if last != '\u{10ffff}' {
                let next = if last == '\u{d7ff}' {
                    '\u{e000}'
                } else {
                    char::from_u32(last as u32 + 1).ok_or("Invalid key prefix")?
                };
                upper_prefix.push(next);
                break Some(upper_prefix);
            }
        };
        let mut statement = db
            .prepare(
                "SELECT key, version, value FROM records
                 WHERE repository=?1 AND worktree=?2 AND kind=?3
                   AND key>?4 AND key>=?5 AND (?6 IS NULL OR key<?6)
                 ORDER BY key LIMIT ?7",
            )
            .map_err(|e| e.to_string())?;
        let rows = statement
            .query_map(
                params![
                    request.scope.repository_id,
                    request.scope.worktree_id,
                    request.table,
                    after,
                    prefix,
                    upper,
                    (limit + 1) as i64
                ],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (key, version, body) = row.map_err(|e| e.to_string())?;
            records.push(json!({
                "key": key,
                "version": version,
                "value": serde_json::from_str::<Value>(&body).map_err(|e| e.to_string())?,
            }));
        }
    }
    let cursor = if records.len() > limit {
        records.truncate(limit);
        records.last().and_then(|r| r.get("key")).cloned()
    } else {
        None
    };
    Ok(match cursor {
        Some(cursor) => json!({"records": records, "cursor": cursor}),
        None => json!({"records": records}),
    })
}

pub fn kv_stats(
    db: &Connection,
    scope: Option<KvScope>,
    backend_name: &str,
) -> Result<Value, String> {
    let (records, bytes): (i64, i64) = if let Some(scope) = scope {
        valid_scope(&scope)?;
        db.query_row(
            "SELECT count(*), coalesce(sum(length(CAST(value AS BLOB))), 0)
             FROM records WHERE repository=?1 AND worktree=?2",
            params![scope.repository_id, scope.worktree_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?
    } else {
        db.query_row(
            "SELECT count(*), coalesce(sum(length(CAST(value AS BLOB))), 0) FROM records",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?
    };
    let transactions: i64 = db
        .query_row(
            "SELECT value FROM metadata WHERE key='transactions'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let writes: i64 = db
        .query_row("SELECT value FROM metadata WHERE key='writes'", [], |r| {
            r.get(0)
        })
        .map_err(|e| e.to_string())?;
    Ok(json!({
        "backend": backend_name,
        "records": records,
        "bytes": bytes,
        "transactions": transactions,
        "writes": writes,
    }))
}
