use super::*;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS lane_validations(
  id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, owner TEXT NOT NULL, lane TEXT NOT NULL,
  receipt TEXT NOT NULL, base TEXT NOT NULL, contract TEXT NOT NULL,
  checkout TEXT NOT NULL, checkout_identity TEXT NOT NULL, outcome TEXT NOT NULL
);
";

fn read_small(path: &Path) -> R<String> {
    let stat = fs::symlink_metadata(path)?;
    if !stat.is_file() || stat.len() > 4096 {
        return Err(Refusal::new(
            "lane-basis-changed",
            "lane Git metadata is unavailable",
        ));
    }
    let mut text = String::new();
    File::open(path)?.take(4097).read_to_string(&mut text)?;
    if text.len() > 4096 {
        return Err(Refusal::new(
            "lane-basis-changed",
            "lane Git metadata exceeds its bound",
        ));
    }
    Ok(text)
}

fn checkout_uses_base(root: &Path, checkout: &Path, expected_base: &str) -> R<bool> {
    let marker = checkout.join(".git");
    let text = read_small(&marker)?;
    let Some(git_dir) = text.trim_end().strip_prefix("gitdir: ").map(PathBuf::from) else {
        return Ok(false);
    };
    let pool = root.join(".git/worktrees");
    if git_dir.parent() != Some(pool.as_path()) || fs::canonicalize(&git_dir)? != git_dir {
        return Ok(false);
    }
    Ok(
        Path::new(read_small(&git_dir.join("gitdir"))?.trim_end()) == marker
            && read_small(&git_dir.join("HEAD"))?.trim_end() == expected_base,
    )
}

fn digest(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Authority {
    pub(super) fn record_lane_validation(&mut self, request: &Value) -> R<Value> {
        let record = self.require_native(request)?;
        let ticket = text_field(request, "ticket")?;
        let owner: String = self
            .conn
            .query_row(
                "SELECT session_id FROM tickets WHERE ticket=?1",
                [ticket],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| Refusal::new("unknown-ticket", "validation ticket is unknown"))?;
        let lane = text_field(request, "laneId")?;
        let receipt = text_field(request, "receiptId")?;
        let base = text_field(request, "baseCommit")?;
        let contract = text_field(request, "contractDigest")?;
        let checkout = PathBuf::from(text_field(request, "checkout")?);
        let given_identity = text_field(request, "checkoutIdentity")?;
        let scope = format!(".openbuff/lane-validations/{lane}");
        if lane.len() != 36
            || !lane.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')
            || !digest(receipt, 64, 64)
            || !digest(base, 40, 64)
            || !digest(contract, 64, 64)
            || !checkout.is_absolute()
            || checkout.starts_with(&self.root)
            || fs::canonicalize(&checkout)? != checkout
            || root_identity(&checkout)? != given_identity
            || !checkout_uses_base(&self.root, &checkout, base)?
        {
            return Err(Refusal::new(
                "invalid-lane-validation",
                "lane receipt or physical checkout is invalid",
            ));
        }
        self.check_lease(ticket, &scope, int_field(request, "generation")?)?;
        let outcome = request
            .get("outcome")
            .filter(|result| result.is_object())
            .ok_or_else(|| {
                Refusal::new("invalid-lane-validation", "validation outcome is required")
            })?;
        if outcome.to_string().len() > 2048
            || text_field(outcome, "stdoutDigest").is_err()
            || text_field(outcome, "stderrDigest").is_err()
        {
            return Err(Refusal::new(
                "invalid-lane-validation",
                "validation outcome is malformed",
            ));
        }
        let id = sha256_label(&serde_json::to_vec(&json!({
            "epoch":record.epoch,"owner":owner,"lane":lane,"receipt":receipt,"base":base,"contract":contract,
            "checkout":checkout,"checkoutIdentity":given_identity,"outcome":outcome
        })).expect("serializable validation"));
        self.conn.execute(
            "INSERT INTO lane_validations(id,epoch,owner,lane,receipt,base,contract,checkout,checkout_identity,outcome)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10) ON CONFLICT(id) DO NOTHING",
            params![id,record.epoch,owner,lane,receipt,base,contract,checkout.to_string_lossy(),given_identity,outcome.to_string()],
        )?;
        self.journal(
            record.epoch,
            Some(ticket),
            "lane-validation",
            Some(lane),
            Some(receipt),
            Some(&id),
            None,
            Some(contract),
            None,
        )?;
        Ok(json!({"validationId":id}))
    }

    pub(super) fn validate_landing_lanes(
        &self,
        request: &Value,
        record: &Record,
        ticket: &str,
        base: &str,
    ) -> R<()> {
        let selections = request
            .get("validations")
            .and_then(Value::as_array)
            .filter(|values| (2..=8).contains(&values.len()))
            .ok_or_else(|| {
                Refusal::new(
                    "lane-validation-required",
                    "each selected lane needs exact successful validation",
                )
            })?;
        let owner: String = self.conn.query_row(
            "SELECT session_id FROM tickets WHERE ticket=?1",
            [ticket],
            |row| row.get(0),
        )?;
        let mut lanes = std::collections::BTreeSet::new();
        let mut selected_contract: Option<String> = None;
        for selection in selections {
            let id = text_field(selection, "validationId")?;
            let lane = text_field(selection, "laneId")?;
            let receipt = text_field(selection, "receiptId")?;
            let result: Option<(String, String, String, String)> = self
                .conn
                .query_row(
                    "SELECT contract,checkout,checkout_identity,outcome FROM lane_validations
                 WHERE id=?1 AND epoch=?2 AND owner=?3 AND lane=?4 AND receipt=?5 AND base=?6",
                    params![id, record.epoch, owner, lane, receipt, base],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()?;
            let (contract, checkout, identity, outcome) = result.ok_or_else(|| {
                Refusal::new(
                    "lane-validation-required",
                    "one lane has no matching validation receipt",
                )
            })?;
            let outcome: Value = serde_json::from_str(&outcome).unwrap_or(Value::Null);
            let checkout = PathBuf::from(checkout);
            if !lanes.insert(lane)
                || selected_contract
                    .as_ref()
                    .is_some_and(|value| value != &contract)
                || outcome["passed"] != true
                || outcome["exitCode"] != 0
                || outcome["cleanupConfirmed"] != true
                || fs::canonicalize(&checkout)? != checkout
                || root_identity(&checkout)? != identity
                || !checkout_uses_base(&self.root, &checkout, base)?
            {
                return Err(Refusal::new(
                    "lane-validation-required",
                    "selected lanes must pass the same contract on the same physical checkouts",
                ));
            }
            selected_contract = Some(contract);
        }
        Ok(())
    }
}
