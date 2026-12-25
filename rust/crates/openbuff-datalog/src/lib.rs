//! TV-29 authored stratified Datalog rules and Rust indexed incremental derivation engine.
//!
//! This crate owns:
//! 1. The versioned Soufflé-compatible `.dl` ruleset (`rules/impact_v1.dl`), embedded
//!    at compile time and content-addressed with SHA-256.
//! 2. A stratified rule parser that verifies predicate declarations, Horn clauses,
//!    and acyclic negation strata directly from the authored `.dl` source.
//! 3. An indexed incremental Rust evaluator supporting add/retract deltas, bounded
//!    derivation proofs, cycle deduplication, complete-domain gating for stratified
//!    negation, an independent from-scratch batch fixpoint oracle for differential
//!    parity, and a verification planner decision helper.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

pub const DATALOG_RULE_VERSION: u32 = 1;
pub const IMPACT_V1_RULES_SOURCE: &str = include_str!("../rules/impact_v1.dl");

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BasePredicate {
    Depends,
    Tests,
    ProducesContract,
    ConsumesContract,
    ForbiddenEdge,
    KnownEntity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseFact {
    pub fact_id: String,
    pub predicate: BasePredicate,
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivationStep {
    pub fact_id: String,
    pub predicate: BasePredicate,
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub span: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DerivationProof {
    pub rule_version: u32,
    pub rule_name: String,
    pub steps: Vec<DerivationStep>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QueryStatus {
    Complete,
    UnknownStaleGeneration,
    UnknownIncompleteDomain,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleProgramSummary {
    pub rule_version: u32,
    pub source_sha256: String,
    pub declarations: Vec<String>,
    pub clause_count: usize,
    pub strata: BTreeMap<String, usize>,
}

/// Parse and stratify the authored `.dl` program, rejecting negative cycles.
pub fn parse_and_stratify_rules(source: &str) -> Result<RuleProgramSummary, String> {
    let mut declarations = BTreeSet::new();
    let mut clauses: Vec<(String, Vec<(String, bool)>)> = Vec::new();

    for raw in source.lines() {
        let line = raw.split("//").next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix(".decl ") {
            let name = rest
                .split('(')
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("invalid .decl line: {line}"))?;
            declarations.insert(name.to_string());
            continue;
        }
        if let Some((head, body)) = line.split_once(":-") {
            let head_pred = head
                .trim()
                .split('(')
                .next()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| format!("invalid clause head: {line}"))?;
            if !declarations.contains(head_pred) {
                return Err(format!("undeclared head predicate: {head_pred}"));
            }
            let body = body.trim().trim_end_matches('.');
            let mut literals = Vec::new();
            let mut depth = 0usize;
            let mut start = 0usize;
            for (idx, ch) in body.char_indices() {
                match ch {
                    '(' => depth += 1,
                    ')' => depth = depth.saturating_sub(1),
                    ',' if depth == 0 => {
                        literals.push(body[start..idx].trim());
                        start = idx + 1;
                    }
                    _ => {}
                }
            }
            let tail = body[start..].trim();
            if !tail.is_empty() {
                literals.push(tail);
            }
            let mut parsed_body = Vec::new();
            for lit in literals {
                let (negated, atom) = match lit.strip_prefix('!') {
                    Some(rest) => (true, rest.trim()),
                    None => (false, lit),
                };
                let pred = atom
                    .split('(')
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| format!("invalid body literal: {lit}"))?;
                if !declarations.contains(pred) {
                    return Err(format!("undeclared body predicate: {pred}"));
                }
                parsed_body.push((pred.to_string(), negated));
            }
            clauses.push((head_pred.to_string(), parsed_body));
        } else {
            return Err(format!("unrecognized Datalog statement: {line}"));
        }
    }

    // Standard stratification fixpoint:
    // - Positive edge `head :- pred`: stratum(head) >= stratum(pred)
    // - Negative edge `head :- !pred`: stratum(head) >= stratum(pred) + 1
    let mut strata: BTreeMap<String, usize> = declarations
        .iter()
        .map(|name| (name.clone(), 0usize))
        .collect();
    let max_stratum = declarations.len();
    for _ in 0..=max_stratum {
        let mut changed = false;
        for (head, body) in &clauses {
            let mut needed = *strata.get(head).unwrap_or(&0);
            for (pred, negated) in body {
                let pred_stratum = *strata.get(pred).unwrap_or(&0);
                let bound = if *negated {
                    pred_stratum + 1
                } else {
                    pred_stratum
                };
                if bound > needed {
                    needed = bound;
                }
            }
            if needed > max_stratum {
                return Err(format!(
                    "unstratifiable negative cycle involving predicate `{head}`"
                ));
            }
            if needed > *strata.get(head).unwrap_or(&0) {
                strata.insert(head.clone(), needed);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    let mut hasher = Sha256::new();
    hasher.update(source.as_bytes());
    let source_sha256 = format!("{:x}", hasher.finalize());

    Ok(RuleProgramSummary {
        rule_version: DATALOG_RULE_VERSION,
        source_sha256,
        declarations: declarations.into_iter().collect(),
        clause_count: clauses.len(),
        strata,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterializedSnapshot {
    pub depends_tc: BTreeSet<(String, String)>,
    pub affected_test: BTreeSet<(String, String)>,
    pub contract_consumer: BTreeSet<(String, String)>,
    pub architecture_violation: BTreeSet<(String, String)>,
    pub untested_entity: Option<BTreeSet<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannerImpactDecision {
    pub rule_version: u32,
    pub rules_sha256: String,
    pub generation: u64,
    pub status: QueryStatus,
    pub changed_entities: Vec<String>,
    pub selected_tests: Vec<String>,
    pub affected_contract_consumers: Vec<String>,
    pub blocking_architecture_violations: Vec<(String, String)>,
    pub derivations: BTreeMap<String, Vec<DerivationProof>>,
    pub backend: &'static str,
}

/// Indexed incremental Rust Datalog engine for `rules/impact_v1.dl`.
pub struct IncrementalDatalogEngine {
    rules: RuleProgramSummary,
    generation: u64,
    domain_complete: bool,
    max_derivations: usize,
    facts_by_id: BTreeMap<String, BaseFact>,
    // Indexed EDB adjacency tables
    forward_depends: BTreeMap<String, Vec<BaseFact>>,
    reverse_depends: BTreeMap<String, Vec<BaseFact>>,
    tests_by_target: BTreeMap<String, Vec<BaseFact>>,
    produces_by_entity: BTreeMap<String, Vec<BaseFact>>,
    consumers_by_contract: BTreeMap<String, Vec<BaseFact>>,
    forbidden_edges: BTreeSet<(String, String)>,
    known_entities: BTreeSet<String>,
    // Materialized IDB relations maintained across deltas
    depends_tc: BTreeSet<(String, String)>,
    affected_test: BTreeSet<(String, String)>,
    contract_consumer: BTreeSet<(String, String)>,
    architecture_violation: BTreeSet<(String, String)>,
    covered_by_test: BTreeSet<String>,
}

impl IncrementalDatalogEngine {
    pub fn new(initial_generation: u64, domain_complete: bool) -> Result<Self, String> {
        let rules = parse_and_stratify_rules(IMPACT_V1_RULES_SOURCE)?;
        Ok(Self {
            rules,
            generation: initial_generation,
            domain_complete,
            max_derivations: 4,
            facts_by_id: BTreeMap::new(),
            forward_depends: BTreeMap::new(),
            reverse_depends: BTreeMap::new(),
            tests_by_target: BTreeMap::new(),
            produces_by_entity: BTreeMap::new(),
            consumers_by_contract: BTreeMap::new(),
            forbidden_edges: BTreeSet::new(),
            known_entities: BTreeSet::new(),
            depends_tc: BTreeSet::new(),
            affected_test: BTreeSet::new(),
            contract_consumer: BTreeSet::new(),
            architecture_violation: BTreeSet::new(),
            covered_by_test: BTreeSet::new(),
        })
    }

    pub fn rules_summary(&self) -> &RuleProgramSummary {
        &self.rules
    }

    pub fn generation(&self) -> u64 {
        self.generation
    }

    pub fn set_domain_complete(&mut self, complete: bool, next_generation: Option<u64>) {
        self.domain_complete = complete;
        if let Some(g) = next_generation {
            self.generation = g;
        }
    }

    /// Incrementally insert a base fact and update only affected strata.
    pub fn add_fact(&mut self, fact: BaseFact, next_generation: Option<u64>) {
        if let Some(prev) = self.facts_by_id.insert(fact.fact_id.clone(), fact.clone()) {
            if prev == fact {
                if let Some(g) = next_generation {
                    self.generation = g;
                }
                return;
            }
            // Replacing an existing fact_id requires retracting its prior contribution.
            self.rebuild_all_from_edb();
            if let Some(g) = next_generation {
                self.generation = g;
            }
            return;
        }
        if let Some(g) = next_generation {
            self.generation = g;
        }
        match fact.predicate {
            BasePredicate::Depends => {
                self.forward_depends
                    .entry(fact.from.clone())
                    .or_default()
                    .push(fact.clone());
                self.reverse_depends
                    .entry(fact.to.clone())
                    .or_default()
                    .push(fact.clone());
                self.apply_incremental_depends_add(&fact.from, &fact.to);
            }
            BasePredicate::Tests => {
                self.tests_by_target
                    .entry(fact.to.clone())
                    .or_default()
                    .push(fact.clone());
                self.apply_incremental_test_add(&fact.from, &fact.to);
            }
            BasePredicate::ProducesContract => {
                self.produces_by_entity
                    .entry(fact.from.clone())
                    .or_default()
                    .push(fact.clone());
                self.recompute_contracts();
            }
            BasePredicate::ConsumesContract => {
                self.consumers_by_contract
                    .entry(fact.to.clone())
                    .or_default()
                    .push(fact.clone());
                self.recompute_contracts();
            }
            BasePredicate::ForbiddenEdge => {
                self.forbidden_edges.insert((fact.from.clone(), fact.to.clone()));
                if self.depends_tc.contains(&(fact.from.clone(), fact.to.clone())) {
                    self.architecture_violation.insert((fact.from, fact.to));
                }
            }
            BasePredicate::KnownEntity => {
                self.known_entities.insert(fact.from);
            }
        }
    }

    /// Retract a base fact by `fact_id`, recomputing affected materialized strata.
    pub fn retract_fact(&mut self, fact_id: &str, next_generation: Option<u64>) -> bool {
        let Some(_) = self.facts_by_id.remove(fact_id) else {
            return false;
        };
        if let Some(g) = next_generation {
            self.generation = g;
        }
        self.rebuild_all_from_edb();
        true
    }

    fn apply_incremental_depends_add(&mut self, from: &str, to: &str) {
        // Semi-naive delta for transitive closure when edge (from -> to) is added:
        // Sources that can reach `from` (plus `from` itself) can now reach `to`
        // and everything reachable from `to`.
        let mut upstream = vec![from.to_string()];
        for (u, v) in &self.depends_tc {
            if v == from {
                upstream.push(u.clone());
            }
        }
        let mut downstream = vec![to.to_string()];
        for (u, v) in &self.depends_tc {
            if u == to {
                downstream.push(v.clone());
            }
        }
        let mut newly_added_pairs = Vec::new();
        for u in &upstream {
            for v in &downstream {
                let pair = (u.clone(), v.clone());
                if self.depends_tc.insert(pair.clone()) {
                    newly_added_pairs.push(pair);
                }
            }
        }
        for (y, x) in &newly_added_pairs {
            if let Some(tests) = self.tests_by_target.get(y) {
                for t in tests {
                    self.affected_test.insert((t.from.clone(), x.clone()));
                    self.covered_by_test.insert(x.clone());
                }
            }
            if self.forbidden_edges.contains(&(y.clone(), x.clone())) {
                self.architecture_violation.insert((y.clone(), x.clone()));
            }
        }
        if !newly_added_pairs.is_empty() {
            self.recompute_contracts();
        }
    }

    fn apply_incremental_test_add(&mut self, test_id: &str, target: &str) {
        self.affected_test
            .insert((test_id.to_string(), target.to_string()));
        self.covered_by_test.insert(target.to_string());
        for (u, v) in &self.depends_tc {
            if u == target {
                self.affected_test
                    .insert((test_id.to_string(), v.clone()));
                self.covered_by_test.insert(v.clone());
            }
        }
    }

    fn recompute_contracts(&mut self) {
        self.contract_consumer.clear();
        let mut direct = Vec::new();
        for (producer, prod_facts) in &self.produces_by_entity {
            for pf in prod_facts {
                if let Some(consumers) = self.consumers_by_contract.get(&pf.to) {
                    for cf in consumers {
                        if self
                            .contract_consumer
                            .insert((cf.from.clone(), producer.clone()))
                        {
                            direct.push((cf.from.clone(), producer.clone()));
                        }
                    }
                }
            }
        }
        for (consumer, producer) in direct {
            for (d, c) in &self.depends_tc {
                if c == &consumer {
                    self.contract_consumer.insert((d.clone(), producer.clone()));
                }
            }
        }
    }

    fn rebuild_all_from_edb(&mut self) {
        self.forward_depends.clear();
        self.reverse_depends.clear();
        self.tests_by_target.clear();
        self.produces_by_entity.clear();
        self.consumers_by_contract.clear();
        self.forbidden_edges.clear();
        self.known_entities.clear();
        self.depends_tc.clear();
        self.affected_test.clear();
        self.contract_consumer.clear();
        self.architecture_violation.clear();
        self.covered_by_test.clear();

        let snapshot: Vec<BaseFact> = self.facts_by_id.values().cloned().collect();
        for fact in snapshot {
            match fact.predicate {
                BasePredicate::Depends => {
                    self.forward_depends
                        .entry(fact.from.clone())
                        .or_default()
                        .push(fact.clone());
                    self.reverse_depends
                        .entry(fact.to.clone())
                        .or_default()
                        .push(fact.clone());
                }
                BasePredicate::Tests => {
                    self.tests_by_target
                        .entry(fact.to.clone())
                        .or_default()
                        .push(fact.clone());
                }
                BasePredicate::ProducesContract => {
                    self.produces_by_entity
                        .entry(fact.from.clone())
                        .or_default()
                        .push(fact.clone());
                }
                BasePredicate::ConsumesContract => {
                    self.consumers_by_contract
                        .entry(fact.to.clone())
                        .or_default()
                        .push(fact.clone());
                }
                BasePredicate::ForbiddenEdge => {
                    self.forbidden_edges.insert((fact.from, fact.to));
                }
                BasePredicate::KnownEntity => {
                    self.known_entities.insert(fact.from);
                }
            }
        }

        // Semi-naive fixpoint for depends_tc
        let mut frontier: Vec<(String, String)> = Vec::new();
        for (from, edges) in &self.forward_depends {
            for edge in edges {
                if self.depends_tc.insert((from.clone(), edge.to.clone())) {
                    frontier.push((from.clone(), edge.to.clone()));
                }
            }
        }
        while !frontier.is_empty() {
            let mut next = Vec::new();
            for (x, y) in frontier {
                if let Some(outgoing) = self.forward_depends.get(&y) {
                    for edge in outgoing {
                        let pair = (x.clone(), edge.to.clone());
                        if self.depends_tc.insert(pair.clone()) {
                            next.push(pair);
                        }
                    }
                }
            }
            frontier = next;
        }

        for (target, tests) in &self.tests_by_target {
            for t in tests {
                self.affected_test.insert((t.from.clone(), target.clone()));
                self.covered_by_test.insert(target.clone());
            }
        }
        for (y, x) in &self.depends_tc {
            if let Some(tests) = self.tests_by_target.get(y) {
                for t in tests {
                    self.affected_test.insert((t.from.clone(), x.clone()));
                    self.covered_by_test.insert(x.clone());
                }
            }
            if self.forbidden_edges.contains(&(y.clone(), x.clone())) {
                self.architecture_violation.insert((y.clone(), x.clone()));
            }
        }
        self.recompute_contracts();
    }

    pub fn snapshot(&self) -> MaterializedSnapshot {
        let untested_entity = if self.domain_complete {
            Some(
                self.known_entities
                    .iter()
                    .filter(|e| !self.covered_by_test.contains(*e))
                    .cloned()
                    .collect(),
            )
        } else {
            None
        };
        MaterializedSnapshot {
            depends_tc: self.depends_tc.clone(),
            affected_test: self.affected_test.clone(),
            contract_consumer: self.contract_consumer.clone(),
            architecture_violation: self.architecture_violation.clone(),
            untested_entity,
        }
    }

    /// Independent naive batch fixpoint evaluator from raw base facts for differential parity.
    pub fn evaluate_batch_oracle(&self) -> MaterializedSnapshot {
        let facts: Vec<&BaseFact> = self.facts_by_id.values().collect();
        let mut depends_tc: BTreeSet<(String, String)> = BTreeSet::new();
        let mut changed = true;
        while changed {
            changed = false;
            for f in &facts {
                if f.predicate == BasePredicate::Depends
                    && depends_tc.insert((f.from.clone(), f.to.clone()))
                {
                    changed = true;
                }
            }
            let current: Vec<(String, String)> = depends_tc.iter().cloned().collect();
            for (x, y) in &current {
                for (y2, z) in &current {
                    if y == y2 && depends_tc.insert((x.clone(), z.clone())) {
                        changed = true;
                    }
                }
            }
        }

        let mut affected_test: BTreeSet<(String, String)> = BTreeSet::new();
        for f in &facts {
            if f.predicate == BasePredicate::Tests {
                affected_test.insert((f.from.clone(), f.to.clone()));
                for (y, x) in &depends_tc {
                    if y == &f.to {
                        affected_test.insert((f.from.clone(), x.clone()));
                    }
                }
            }
        }

        let mut contract_consumer: BTreeSet<(String, String)> = BTreeSet::new();
        for pf in &facts {
            if pf.predicate == BasePredicate::ProducesContract {
                for cf in &facts {
                    if cf.predicate == BasePredicate::ConsumesContract && cf.to == pf.to {
                        contract_consumer.insert((cf.from.clone(), pf.from.clone()));
                    }
                }
            }
        }
        let direct_cc: Vec<(String, String)> = contract_consumer.iter().cloned().collect();
        for (c, x) in direct_cc {
            for (d, c2) in &depends_tc {
                if c2 == &c {
                    contract_consumer.insert((d.clone(), x.clone()));
                }
            }
        }

        let mut architecture_violation: BTreeSet<(String, String)> = BTreeSet::new();
        for f in &facts {
            if f.predicate == BasePredicate::ForbiddenEdge
                && depends_tc.contains(&(f.from.clone(), f.to.clone()))
            {
                architecture_violation.insert((f.from.clone(), f.to.clone()));
            }
        }

        let covered: BTreeSet<String> = affected_test.iter().map(|(_, x)| x.clone()).collect();
        let untested_entity = if self.domain_complete {
            Some(
                facts
                    .iter()
                    .filter(|f| f.predicate == BasePredicate::KnownEntity)
                    .map(|f| f.from.clone())
                    .filter(|e| !covered.contains(e))
                    .collect(),
            )
        } else {
            None
        };

        MaterializedSnapshot {
            depends_tc,
            affected_test,
            contract_consumer,
            architecture_violation,
            untested_entity,
        }
    }

    fn shortest_depends_proof(&self, from: &str, to: &str) -> Option<Vec<DerivationStep>> {
        let mut queue: VecDeque<(String, Vec<DerivationStep>)> = VecDeque::new();
        let mut visited: BTreeSet<String> = BTreeSet::new();
        visited.insert(from.to_string());
        queue.push_back((from.to_string(), Vec::new()));
        while let Some((node, path)) = queue.pop_front() {
            if let Some(edges) = self.forward_depends.get(&node) {
                for edge in edges {
                    let mut next_path = path.clone();
                    next_path.push(DerivationStep {
                        fact_id: edge.fact_id.clone(),
                        predicate: edge.predicate.clone(),
                        from: edge.from.clone(),
                        to: edge.to.clone(),
                        span: edge.span.clone(),
                    });
                    if edge.to == to {
                        return Some(next_path);
                    }
                    if visited.insert(edge.to.clone()) {
                        queue.push_back((edge.to.clone(), next_path));
                    }
                }
            }
        }
        None
    }

    /// Real planner decision driven by Rust Datalog derivations:
    /// given changed entities, compute the exact affected test targets, downstream
    /// contract consumers (plus their tests), and blocking architecture violations.
    pub fn plan_impacted_checks(
        &self,
        changed_entities: &[String],
        expected_generation: u64,
    ) -> PlannerImpactDecision {
        if expected_generation != self.generation {
            return PlannerImpactDecision {
                rule_version: DATALOG_RULE_VERSION,
                rules_sha256: self.rules.source_sha256.clone(),
                generation: self.generation,
                status: QueryStatus::UnknownStaleGeneration,
                changed_entities: changed_entities.to_vec(),
                selected_tests: Vec::new(),
                affected_contract_consumers: Vec::new(),
                blocking_architecture_violations: Vec::new(),
                derivations: BTreeMap::new(),
                backend: "rust-incremental-datalog",
            };
        }

        let mut selected_tests = BTreeSet::new();
        let mut affected_consumers = BTreeSet::new();
        let mut violations = BTreeSet::new();
        let mut derivations: BTreeMap<String, Vec<DerivationProof>> = BTreeMap::new();

        for entity in changed_entities {
            for (test_id, target) in &self.affected_test {
                if target == entity {
                    selected_tests.insert(test_id.clone());
                    let entry = derivations.entry(test_id.clone()).or_default();
                    if entry.len() < self.max_derivations {
                        if let Some(direct_test) = self
                            .tests_by_target
                            .get(entity)
                            .and_then(|list| list.iter().find(|f| &f.from == test_id))
                        {
                            entry.push(DerivationProof {
                                rule_version: DATALOG_RULE_VERSION,
                                rule_name: "affected_test_direct".into(),
                                steps: vec![DerivationStep {
                                    fact_id: direct_test.fact_id.clone(),
                                    predicate: direct_test.predicate.clone(),
                                    from: direct_test.from.clone(),
                                    to: direct_test.to.clone(),
                                    span: direct_test.span.clone(),
                                }],
                            });
                        } else if let Some((mid, test_fact)) = self
                            .tests_by_target
                            .iter()
                            .filter_map(|(m, list)| {
                                list.iter()
                                    .find(|f| &f.from == test_id)
                                    .filter(|_| self.depends_tc.contains(&(m.clone(), entity.clone())))
                                    .map(|f| (m, f))
                            })
                            .next()
                        {
                            if let Some(mut steps) = self.shortest_depends_proof(mid, entity) {
                                steps.push(DerivationStep {
                                    fact_id: test_fact.fact_id.clone(),
                                    predicate: test_fact.predicate.clone(),
                                    from: test_fact.from.clone(),
                                    to: test_fact.to.clone(),
                                    span: test_fact.span.clone(),
                                });
                                entry.push(DerivationProof {
                                    rule_version: DATALOG_RULE_VERSION,
                                    rule_name: "affected_test_transitive".into(),
                                    steps,
                                });
                            }
                        }
                    }
                }
            }

            for (consumer, producer) in &self.contract_consumer {
                if producer == entity {
                    affected_consumers.insert(consumer.clone());
                    // Any test covering a downstream contract consumer is also selected by the planner.
                    for (test_id, target) in &self.affected_test {
                        if target == consumer {
                            selected_tests.insert(test_id.clone());
                        }
                    }
                }
            }

            for (from, to) in &self.architecture_violation {
                if from == entity || to == entity {
                    violations.insert((from.clone(), to.clone()));
                }
            }
        }

        PlannerImpactDecision {
            rule_version: DATALOG_RULE_VERSION,
            rules_sha256: self.rules.source_sha256.clone(),
            generation: self.generation,
            status: QueryStatus::Complete,
            changed_entities: changed_entities.to_vec(),
            selected_tests: selected_tests.into_iter().collect(),
            affected_contract_consumers: affected_consumers.into_iter().collect(),
            blocking_architecture_violations: violations.into_iter().collect(),
            derivations,
            backend: "rust-incremental-datalog",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(id: &str, predicate: BasePredicate, from: &str, to: &str) -> BaseFact {
        BaseFact {
            fact_id: id.into(),
            predicate,
            from: from.into(),
            to: to.into(),
            span: None,
        }
    }

    #[test]
    fn authored_dl_rules_parse_and_stratify_cleanly() {
        let summary = parse_and_stratify_rules(IMPACT_V1_RULES_SOURCE).unwrap();
        assert_eq!(summary.rule_version, 1);
        assert_eq!(summary.source_sha256.len(), 64);
        assert_eq!(summary.clause_count, 9);
        assert_eq!(summary.strata.get("depends"), Some(&0));
        assert_eq!(summary.strata.get("depends_tc"), Some(&0));
        assert_eq!(summary.strata.get("covered_by_test"), Some(&0));
        assert_eq!(summary.strata.get("untested_entity"), Some(&1));

        // Negative cycle must be rejected.
        let bad = ".decl a(x: symbol)\n.decl b(x: symbol)\na(X) :- !b(X).\nb(X) :- a(X).\n";
        assert!(parse_and_stratify_rules(bad).is_err());
    }

    #[test]
    fn incremental_add_retract_and_cycle_deltas_match_batch_oracle() {
        let mut engine = IncrementalDatalogEngine::new(1, true).unwrap();
        // Build a graph with a cycle (a -> b -> c -> a), contracts, tests, and forbidden edge.
        let facts = vec![
            fact("f1", BasePredicate::Depends, "app", "service"),
            fact("f2", BasePredicate::Depends, "service", "core"),
            fact("f3", BasePredicate::Depends, "core", "service"), // cycle
            fact("f4", BasePredicate::Tests, "test_app", "app"),
            fact("f5", BasePredicate::ProducesContract, "core", "schema_v1"),
            fact("f6", BasePredicate::ConsumesContract, "sdk_client", "schema_v1"),
            fact("f7", BasePredicate::Depends, "cli_cmd", "sdk_client"),
            fact("f8", BasePredicate::Tests, "test_cli_contract", "cli_cmd"),
            fact("f9", BasePredicate::ForbiddenEdge, "app", "core"),
            fact("f10", BasePredicate::KnownEntity, "core", ""),
            fact("f11", BasePredicate::KnownEntity, "orphan_mod", ""),
        ];
        for (i, f) in facts.into_iter().enumerate() {
            engine.add_fact(f, Some((i + 2) as u64));
            assert_eq!(engine.snapshot(), engine.evaluate_batch_oracle());
        }

        let snap = engine.snapshot();
        assert!(snap.depends_tc.contains(&("app".into(), "core".into())));
        assert!(snap.architecture_violation.contains(&("app".into(), "core".into())));
        assert!(snap.contract_consumer.contains(&("sdk_client".into(), "core".into())));
        assert!(snap.contract_consumer.contains(&("cli_cmd".into(), "core".into())));
        assert_eq!(
            snap.untested_entity,
            Some(BTreeSet::from(["orphan_mod".to_string()]))
        );

        // Retracting f1 (app -> service) removes the transitive forbidden edge & test_app coverage of core.
        assert!(engine.retract_fact("f1", Some(20)));
        assert_eq!(engine.snapshot(), engine.evaluate_batch_oracle());
        assert!(!engine.snapshot().architecture_violation.contains(&("app".into(), "core".into())));

        // Incomplete domain disables stratified negation honestly.
        engine.set_domain_complete(false, Some(21));
        assert_eq!(engine.snapshot().untested_entity, None);
        assert_eq!(engine.snapshot(), engine.evaluate_batch_oracle());
    }

    #[test]
    fn planner_decision_changes_when_datalog_derives_contract_consumers_and_violations() {
        let mut engine = IncrementalDatalogEngine::new(1, true).unwrap();
        engine.add_fact(fact("e1", BasePredicate::Depends, "api", "core"), Some(2));
        engine.add_fact(fact("t1", BasePredicate::Tests, "test_api", "api"), Some(3));
        engine.add_fact(
            fact("p1", BasePredicate::ProducesContract, "core", "wire_v1"),
            Some(4),
        );
        engine.add_fact(
            fact("c1", BasePredicate::ConsumesContract, "downstream", "wire_v1"),
            Some(5),
        );
        engine.add_fact(
            fact("t2", BasePredicate::Tests, "test_downstream_contract", "downstream"),
            Some(6),
        );

        // Changing `core` causes the planner to select BOTH `test_api` (transitive depends)
        // AND `test_downstream_contract` (contract consumer derivation).
        let decision = engine.plan_impacted_checks(&["core".into()], 6);
        assert_eq!(decision.status, QueryStatus::Complete);
        assert_eq!(decision.backend, "rust-incremental-datalog");
        assert_eq!(
            decision.selected_tests,
            vec!["test_api".to_string(), "test_downstream_contract".to_string()]
        );
        assert_eq!(
            decision.affected_contract_consumers,
            vec!["downstream".to_string()]
        );
        assert!(decision.derivations.contains_key("test_api"));

        // Stale generation refuses to return stale planner advice.
        let stale = engine.plan_impacted_checks(&["core".into()], 5);
        assert_eq!(stale.status, QueryStatus::UnknownStaleGeneration);
        assert!(stale.selected_tests.is_empty());

        // Retracting the contract consumer edge changes the planner decision immediately.
        assert!(engine.retract_fact("c1", Some(7)));
        let updated = engine.plan_impacted_checks(&["core".into()], 7);
        assert_eq!(updated.selected_tests, vec!["test_api".to_string()]);
        assert!(updated.affected_contract_consumers.is_empty());
    }

    #[test]
    fn scale_incremental_deltas_match_batch_oracle_within_budget() {
        use std::time::Instant;

        let started = Instant::now();
        let mut engine = IncrementalDatalogEngine::new(1, true).unwrap();
        let mut gen_num = 1u64;
        // Build a 120-module layered DAG (4 layers x 30 modules) with cross-layer deps,
        // 30 contract producers/consumers, and 60 tests (~300 base facts).
        for layer in 0..3 {
            for idx in 0..30 {
                let from = format!("m_L{}_{}", layer + 1, idx);
                let to_a = format!("m_L{}_{}", layer, idx);
                let to_b = format!("m_L{}_{}", layer, (idx + 1) % 30);
                gen_num += 1;
                engine.add_fact(
                    fact(&format!("d_{layer}_{idx}_a"), BasePredicate::Depends, &from, &to_a),
                    Some(gen_num),
                );
                gen_num += 1;
                engine.add_fact(
                    fact(&format!("d_{layer}_{idx}_b"), BasePredicate::Depends, &from, &to_b),
                    Some(gen_num),
                );
            }
        }
        for idx in 0..30 {
            gen_num += 1;
            engine.add_fact(
                fact(
                    &format!("t_top_{idx}"),
                    BasePredicate::Tests,
                    &format!("test_top_{idx}"),
                    &format!("m_L3_{idx}"),
                ),
                Some(gen_num),
            );
            gen_num += 1;
            engine.add_fact(
                fact(
                    &format!("prod_{idx}"),
                    BasePredicate::ProducesContract,
                    &format!("m_L0_{idx}"),
                    &format!("contract_{idx}"),
                ),
                Some(gen_num),
            );
            gen_num += 1;
            engine.add_fact(
                fact(
                    &format!("cons_{idx}"),
                    BasePredicate::ConsumesContract,
                    &format!("consumer_{idx}"),
                    &format!("contract_{idx}"),
                ),
                Some(gen_num),
            );
            gen_num += 1;
            engine.add_fact(
                fact(
                    &format!("t_cons_{idx}"),
                    BasePredicate::Tests,
                    &format!("test_consumer_{idx}"),
                    &format!("consumer_{idx}"),
                ),
                Some(gen_num),
            );
        }

        // Incremental snapshot must match batch oracle identically at scale.
        assert_eq!(engine.snapshot(), engine.evaluate_batch_oracle());

        // Planner query on a leaf module must derive both transitive DAG tests and contract consumer tests.
        let decision = engine.plan_impacted_checks(&["m_L0_0".into()], gen_num);
        assert_eq!(decision.status, QueryStatus::Complete);
        assert!(decision.selected_tests.contains(&"test_top_0".to_string()));
        assert!(decision.selected_tests.contains(&"test_consumer_0".to_string()));
        assert_eq!(decision.affected_contract_consumers, vec!["consumer_0".to_string()]);

        // Apply 10 incremental retractions and verify parity after the batch.
        for idx in 0..10 {
            gen_num += 1;
            assert!(engine.retract_fact(&format!("cons_{idx}"), Some(gen_num)));
        }
        assert_eq!(engine.snapshot(), engine.evaluate_batch_oracle());
        let after_retract = engine.plan_impacted_checks(&["m_L0_0".into()], gen_num);
        assert!(after_retract.affected_contract_consumers.is_empty());

        // Bounded latency check (generous 5s ceiling for debug CI builds).
        assert!(
            started.elapsed().as_secs() < 5,
            "scale incremental datalog exceeded 5s budget: {:?}",
            started.elapsed()
        );
    }
}
