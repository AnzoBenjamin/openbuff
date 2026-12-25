use std::collections::BTreeMap;
use std::env;
use std::io::{self, Read};

#[derive(Debug, PartialEq, Eq)]
struct OrderRecord {
    order_id: String,
    amount_cents: u64,
    currency: String,
    source_revision: Option<String>,
}

fn parse_flat_json_object(line: &str) -> Result<BTreeMap<String, String>, String> {
    let trimmed = line.trim();
    if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return Err("NDJSON line is not a JSON object".to_string());
    }
    let body = &trimmed[1..trimmed.len() - 1];
    let mut map = BTreeMap::new();
    if body.trim().is_empty() {
        return Ok(map);
    }
    for part in body.split(',') {
        let mut kv = part.splitn(2, ':');
        let raw_k = kv.next().ok_or("missing key")?.trim();
        let raw_v = kv.next().ok_or("missing value")?.trim();
        let k = raw_k.trim_matches('"').to_string();
        let v = raw_v.trim_matches('"').to_string();
        map.insert(k, v);
    }
    Ok(map)
}

fn authoritative_revision_lookup(order_id: &str) -> Option<&'static str> {
    match order_id {
        "ord-100" => Some("rev-2026-01"),
        "ord-200" => Some("rev-2026-02"),
        _ => None,
    }
}

fn process_ndjson(input: &str, mode: &str, use_ingress_adapter: bool) -> Result<String, String> {
    let mut out_lines = Vec::new();
    for raw_line in input.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        let map = parse_flat_json_object(line)?;
        let order_id = map
            .get("orderId")
            .cloned()
            .filter(|s| !s.is_empty())
            .ok_or("missing orderId")?;
        let amount_cents: u64 = map
            .get("amountCents")
            .ok_or("missing amountCents")?
            .parse()
            .map_err(|_| "invalid amountCents")?;
        let currency = map
            .get("currency")
            .cloned()
            .filter(|s| s.len() == 3)
            .ok_or("missing/invalid currency")?;
        let mut source_revision = map.get("sourceRevision").cloned().filter(|s| !s.is_empty());

        match mode {
            // Permissive v1 service: accepts extra fields (e.g. sourceRevision), does NOT forward them.
            "v1" => {
                out_lines.push(format!(
                    "{{\"amountCents\":{},\"currency\":\"{}\",\"orderId\":\"{}\"}}",
                    amount_cents, currency, order_id
                ));
            }
            // Strict v2 service: requires sourceRevision unless versioned ingress adapter resolves it authoritatively.
            "v2" => {
                if source_revision.is_none() && use_ingress_adapter {
                    let resolved = authoritative_revision_lookup(&order_id)
                        .ok_or_else(|| format!("unknown orderId for authoritative revision lookup: {}", order_id))?;
                    source_revision = Some(resolved.to_string());
                }
                let rev = source_revision.ok_or("missing required field: sourceRevision")?;
                out_lines.push(format!(
                    "{{\"amountCents\":{},\"currency\":\"{}\",\"orderId\":\"{}\",\"sourceRevision\":\"{}\"}}",
                    amount_cents, currency, order_id, rev
                ));
            }
            other => return Err(format!("unsupported service mode: {}", other)),
        }
    }
    Ok(out_lines.join("\n") + "\n")
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let mode = args.get(1).map(|s| s.as_str()).unwrap_or("v1");
    let adapter = args.iter().any(|a| a == "--ingress-adapter");

    let mut input = String::new();
    if let Err(err) = io::stdin().read_to_string(&mut input) {
        eprintln!("stdin read error: {}", err);
        std::process::exit(2);
    }

    match process_ndjson(&input, mode, adapter) {
        Ok(out) => print!("{}", out),
        Err(err) => {
            eprintln!("contract error: {}", err);
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_service_accepts_extra_field_without_forwarding() {
        let input = "{\"amountCents\":2500,\"currency\":\"USD\",\"orderId\":\"ord-100\",\"sourceRevision\":\"rev-2026-01\"}\n";
        let out = process_ndjson(input, "v1", false).unwrap();
        assert!(!out.contains("sourceRevision"));
    }

    #[test]
    fn v2_service_rejects_missing_revision_without_adapter() {
        let input = "{\"amountCents\":2500,\"currency\":\"USD\",\"orderId\":\"ord-100\"}\n";
        let err = process_ndjson(input, "v2", false).unwrap_err();
        assert!(err.contains("sourceRevision"));
    }

    #[test]
    fn v2_ingress_adapter_resolves_known_and_rejects_unknown() {
        let known = "{\"amountCents\":2500,\"currency\":\"USD\",\"orderId\":\"ord-100\"}\n";
        let out = process_ndjson(known, "v2", true).unwrap();
        assert!(out.contains("\"sourceRevision\":\"rev-2026-01\""));

        let unknown = "{\"amountCents\":100,\"currency\":\"USD\",\"orderId\":\"ord-unknown\"}\n";
        assert!(process_ndjson(unknown, "v2", true).is_err());
    }
}
