//! Run-owned event publication for native-managed SDK runs.
use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS run_events(
  sequence INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL, ticket TEXT NOT NULL, event TEXT NOT NULL, at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run_sequence ON run_events(run_id,sequence);
";

impl Authority {
    pub(super) fn publish_run_event(&self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        self.require_ticket(ticket)?;
        let run = text_field(request, "runId")?;
        let id = text_field(request, "eventId")?;
        let event = request
            .get("event")
            .filter(|value| value.is_object())
            .ok_or_else(|| {
                Refusal::new("invalid-run-event", "an observed run event is required")
            })?;
        let kind = text_field(event, "eventType")?;
        let raw = event.to_string();
        if run.len() > 512
            || id.len() != 36
            || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            || !matches!(
                kind,
                "llm_request"
                    | "llm_response"
                    | "provider_route"
                    | "llm_replay_boundary"
                    | "tool_call"
                    | "tool_result"
                    | "programmatic_observation"
                    | "read_plan_basis"
                    | "spawn"
                    | "step_boundary"
                    | "error"
            )
            || event.get("stepNumber").and_then(Value::as_u64).is_none()
            || raw.len() > MAX_CONTENT_BYTES
        {
            return Err(Refusal::new(
                "invalid-run-event",
                "run event has invalid identity, kind, or size",
            ));
        }
        self.conn.execute(
            "INSERT INTO run_events(event_id,run_id,ticket,event,at_ms) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(event_id) DO NOTHING",
            params![id, run, ticket, raw, self.now()],
        )?;
        let (sequence, found, owner, value): (i64, String, String, String) = self.conn.query_row(
            "SELECT sequence,run_id,ticket,event FROM run_events WHERE event_id=?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?;
        if found != run || owner != ticket || value != raw {
            return Err(Refusal::new(
                "run-event-identity-conflict",
                "event id is bound to a different journal entry",
            ));
        }
        Ok(json!({"sequence":sequence}))
    }

    pub(super) fn read_run_events(&self, request: &Value) -> R<Value> {
        self.require_native(request)?;
        let run = text_field(request, "runId")?;
        let after = request.get("after").and_then(Value::as_i64).unwrap_or(0);
        let limit = request
            .get("limit")
            .and_then(Value::as_i64)
            .unwrap_or(100)
            .clamp(1, 512);
        let mut query = self.conn.prepare(
            "SELECT sequence,event,at_ms FROM run_events WHERE run_id=?1 AND sequence>?2 ORDER BY sequence LIMIT ?3"
        )?;
        let mut rows = query.query(params![run, after, limit])?;
        let mut size = 0;
        let mut events = Vec::new();
        while let Some(row) = rows.next()? {
            let raw = row.get::<_, String>(1)?;
            size += raw.len();
            if size > MAX_CONTENT_BYTES && !events.is_empty() {
                break;
            }
            events.push(
                json!({"sequence":row.get::<_,i64>(0)?,"createdAt":row.get::<_,i64>(2)?,
                "event":serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null)}),
            );
        }
        Ok(json!({"events":events}))
    }
}
