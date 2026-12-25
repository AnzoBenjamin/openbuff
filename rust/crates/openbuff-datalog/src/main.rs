use openbuff_datalog::{
    BaseFact, IncrementalDatalogEngine, MaterializedSnapshot, PlannerImpactDecision,
};
use serde::{Deserialize, Serialize};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CliRequest {
    #[serde(default = "default_gen")]
    initial_generation: u64,
    #[serde(default = "default_true")]
    domain_complete: bool,
    #[serde(default)]
    add_facts: Vec<BaseFact>,
    #[serde(default)]
    retract_fact_ids: Vec<String>,
    #[serde(default)]
    changed_entities: Vec<String>,
    expected_generation: u64,
}

fn default_gen() -> u64 {
    1
}
fn default_true() -> bool {
    true
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CliResponse {
    decision: PlannerImpactDecision,
    snapshot: MaterializedSnapshot,
    oracle_parity: bool,
}

fn main() {
    let mut input = String::new();
    if let Err(err) = io::stdin().read_to_string(&mut input) {
        eprintln!("failed to read stdin: {err}");
        std::process::exit(2);
    }
    let req: CliRequest = match serde_json::from_str(&input) {
        Ok(r) => r,
        Err(err) => {
            eprintln!("invalid JSON request: {err}");
            std::process::exit(2);
        }
    };
    let mut engine = match IncrementalDatalogEngine::new(req.initial_generation, req.domain_complete)
    {
        Ok(e) => e,
        Err(err) => {
            eprintln!("failed to initialize datalog rules: {err}");
            std::process::exit(1);
        }
    };
    let mut gen = req.initial_generation;
    for fact in req.add_facts {
        gen += 1;
        engine.add_fact(fact, Some(gen));
    }
    for fact_id in req.retract_fact_ids {
        gen += 1;
        engine.retract_fact(&fact_id, Some(gen));
    }
    let snapshot = engine.snapshot();
    let oracle_parity = snapshot == engine.evaluate_batch_oracle();
    let decision = engine.plan_impacted_checks(&req.changed_entities, req.expected_generation);
    let resp = CliResponse {
        decision,
        snapshot,
        oracle_parity,
    };
    println!(
        "{}",
        serde_json::to_string(&resp).expect("serialize datalog response")
    );
}
