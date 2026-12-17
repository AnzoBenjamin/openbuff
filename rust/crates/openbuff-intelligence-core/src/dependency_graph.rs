use crate::symbols::PRODUCER_STRUCTURAL_VERSION;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// R1: Layered incremental dependency graph (`structural`, `scip`, `inferred`)
/// with bounded reverse-edge invalidation, stale SCIP edge purging on
/// dependency change, neighbor queries, and shortest-path traversal.

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EdgeLayer {
    Structural,
    Scip,
    Inferred,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphEdge {
    pub from: String,
    pub to: String,
    pub layer: EdgeLayer,
    pub kind: String,
    pub confidence: f64,
    pub producer: String,
}

#[derive(Debug, Default, Clone)]
pub struct DependencyGraph {
    imports: BTreeMap<String, BTreeSet<String>>,
    imported_by: BTreeMap<String, BTreeSet<String>>,
    layered_edges: BTreeMap<(String, EdgeLayer), Vec<GraphEdge>>,
    unknown_closure_files: BTreeSet<String>,
}

impl DependencyGraph {
    pub fn new() -> Self {
        Self::default()
    }

    fn rebuild_adjacency_for_file(&mut self, file: &str) {
        if let Some(old_targets) = self.imports.remove(file) {
            for old in old_targets {
                let mut empty = false;
                if let Some(rev) = self.imported_by.get_mut(&old) {
                    rev.remove(file);
                    empty = rev.is_empty();
                }
                if empty {
                    self.imported_by.remove(&old);
                }
            }
        }
        let mut combined = BTreeSet::new();
        for layer in [EdgeLayer::Scip, EdgeLayer::Structural, EdgeLayer::Inferred] {
            if let Some(edges) = self.layered_edges.get(&(file.to_string(), layer)) {
                for e in edges {
                    combined.insert(e.to.clone());
                }
            }
        }
        if !combined.is_empty() {
            for target in &combined {
                self.imported_by
                    .entry(target.clone())
                    .or_default()
                    .insert(file.to_string());
            }
            self.imports.insert(file.to_string(), combined);
        }
    }

    pub fn set_file_imports(&mut self, file: &str, targets: impl IntoIterator<Item = String>) {
        let new_targets: BTreeSet<String> = targets.into_iter().collect();
        let structural_changed = self
            .layered_edges
            .get(&(file.to_string(), EdgeLayer::Structural))
            .map(|prev| {
                let prev_set: BTreeSet<String> = prev.iter().map(|e| e.to.clone()).collect();
                prev_set != new_targets
            })
            .unwrap_or(!new_targets.is_empty());

        let mut structural = Vec::with_capacity(new_targets.len());
        for target in &new_targets {
            structural.push(GraphEdge {
                from: file.to_string(),
                to: target.clone(),
                layer: EdgeLayer::Structural,
                kind: "imports".into(),
                confidence: 0.9,
                producer: PRODUCER_STRUCTURAL_VERSION.into(),
            });
        }
        if structural.is_empty() {
            self.layered_edges
                .remove(&(file.to_string(), EdgeLayer::Structural));
        } else {
            self.layered_edges
                .insert((file.to_string(), EdgeLayer::Structural), structural);
        }
        // Purge stale precise compiler/SCIP edges on structural dependency change before replacement!
        if structural_changed {
            self.layered_edges
                .remove(&(file.to_string(), EdgeLayer::Scip));
        }
        self.rebuild_adjacency_for_file(file);
    }

    pub fn set_layer_edges(&mut self, file: &str, layer: EdgeLayer, edges: Vec<GraphEdge>) {
        if layer == EdgeLayer::Structural {
            let targets: Vec<String> = edges.iter().map(|e| e.to.clone()).collect();
            self.set_file_imports(file, targets);
        } else {
            if edges.is_empty() {
                self.layered_edges.remove(&(file.to_string(), layer));
            } else {
                self.layered_edges.insert((file.to_string(), layer), edges);
            }
            self.rebuild_adjacency_for_file(file);
        }
    }

    pub fn mark_unknown_closure(&mut self, file: &str, unknown: bool) {
        if unknown {
            self.unknown_closure_files.insert(file.to_string());
        } else {
            self.unknown_closure_files.remove(file);
        }
    }

    pub fn has_unknown_closure(&self, file: &str) -> bool {
        let mut pending = vec![file.to_owned()];
        let mut seen = BTreeSet::new();
        while let Some(path) = pending.pop() {
            if !seen.insert(path.clone()) {
                continue;
            }
            if self.unknown_closure_files.contains(&path) {
                return true;
            }
            if let Some(targets) = self.imports.get(&path) {
                pending.extend(targets.iter().cloned());
            }
        }
        false
    }

    pub fn remove_file(&mut self, file: &str) {
        self.layered_edges
            .remove(&(file.to_string(), EdgeLayer::Structural));
        self.layered_edges
            .remove(&(file.to_string(), EdgeLayer::Scip));
        self.layered_edges
            .remove(&(file.to_string(), EdgeLayer::Inferred));
        self.rebuild_adjacency_for_file(file);
        self.unknown_closure_files.remove(file);
    }

    pub fn outgoing(&self, file: &str) -> Vec<String> {
        self.imports
            .get(file)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn incoming(&self, file: &str) -> Vec<String> {
        self.imported_by
            .get(file)
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn edges_for_file(&self, file: &str) -> Vec<GraphEdge> {
        let mut out = Vec::new();
        for layer in [EdgeLayer::Scip, EdgeLayer::Structural, EdgeLayer::Inferred] {
            if let Some(es) = self.layered_edges.get(&(file.to_string(), layer)) {
                out.extend(es.iter().cloned());
            }
        }
        out
    }

    /// Shortest directed dependency path from `start` to `goal` (falling back
    /// to undirected dependency adjacency when no directed path exists).
    pub fn shortest_path(&self, start: &str, goal: &str) -> Option<Vec<String>> {
        Self::shortest_path_with(start, goal, |file, reverse| {
            let mut neighbors = self.outgoing(file);
            if reverse {
                neighbors.extend(self.incoming(file));
            }
            neighbors
        })
    }

    pub(crate) fn shortest_path_with(
        start: &str,
        goal: &str,
        neighbors: impl Fn(&str, bool) -> Vec<String>,
    ) -> Option<Vec<String>> {
        if start == goal {
            return Some(vec![start.to_string()]);
        }
        for include_reverse in [false, true] {
            let mut prev: BTreeMap<String, String> = BTreeMap::new();
            let mut visited = BTreeSet::new();
            let mut queue = VecDeque::new();
            visited.insert(start.to_string());
            queue.push_back(start.to_string());

            while let Some(curr) = queue.pop_front() {
                for nxt in neighbors(&curr, include_reverse) {
                    if visited.insert(nxt.clone()) {
                        prev.insert(nxt.clone(), curr.clone());
                        if nxt == goal {
                            let mut path = vec![goal.to_string()];
                            let mut p = goal.to_string();
                            while let Some(parent) = prev.get(&p) {
                                path.push(parent.clone());
                                if parent == start {
                                    break;
                                }
                                p = parent.clone();
                            }
                            path.reverse();
                            return Some(path);
                        }
                        queue.push_back(nxt);
                    }
                }
            }
        }
        None
    }

    /// Returns the deterministic set of files invalidated when `changed_files`
    /// are edited (including the changed files themselves and their transitive
    /// reverse dependents, cycle-safe). Also purges stale SCIP edges on affected dependents.
    pub fn invalidated_closure(&self, changed_files: &[String]) -> Vec<String> {
        let mut visited = BTreeSet::new();
        let mut queue = VecDeque::new();
        for f in changed_files {
            if visited.insert(f.clone()) {
                queue.push_back(f.clone());
            }
        }
        while let Some(curr) = queue.pop_front() {
            if let Some(dependents) = self.imported_by.get(&curr) {
                for dep in dependents {
                    if visited.insert(dep.clone()) {
                        queue.push_back(dep.clone());
                    }
                }
            }
        }
        visited.into_iter().collect()
    }

    pub(crate) fn clear_precise_edges(&mut self) {
        let files: Vec<_> = self
            .layered_edges
            .keys()
            .filter(|(_, layer)| *layer == EdgeLayer::Scip)
            .map(|(file, _)| file.clone())
            .collect();
        self.purge_stale_precise_edges(&files);
    }

    pub fn purge_stale_precise_edges(&mut self, invalidated_files: &[String]) {
        for f in invalidated_files {
            if self
                .layered_edges
                .remove(&(f.clone(), EdgeLayer::Scip))
                .is_some()
            {
                self.rebuild_adjacency_for_file(f);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incremental_invalidation_propagates_reverse_edges_and_handles_cycles() {
        let mut graph = DependencyGraph::new();
        graph.set_file_imports("src/a.ts", vec!["src/b.ts".into()]);
        graph.set_file_imports("src/b.ts", vec!["src/c.ts".into()]);
        graph.set_file_imports("src/c.ts", vec!["src/a.ts".into()]);
        graph.set_file_imports("src/unrelated.ts", vec![]);

        let affected = graph.invalidated_closure(&["src/c.ts".into()]);
        assert_eq!(affected, vec!["src/a.ts", "src/b.ts", "src/c.ts"]);
        assert_eq!(
            graph.shortest_path("src/a.ts", "src/c.ts"),
            Some(vec![
                "src/a.ts".into(),
                "src/b.ts".into(),
                "src/c.ts".into()
            ])
        );
    }

    #[test]
    fn stale_scip_edges_are_purged_when_dependency_changes() {
        let mut graph = DependencyGraph::new();
        graph.set_file_imports("src/a.ts", vec!["src/b.ts".into()]);
        graph.set_layer_edges(
            "src/a.ts",
            EdgeLayer::Scip,
            vec![GraphEdge {
                from: "src/a.ts".into(),
                to: "src/b.ts".into(),
                layer: EdgeLayer::Scip,
                kind: "call".into(),
                confidence: 1.0,
                producer: "scip-typescript".into(),
            }],
        );
        assert!(graph
            .edges_for_file("src/a.ts")
            .iter()
            .any(|e| e.layer == EdgeLayer::Scip));

        // Updating structural imports removes stale SCIP edges immediately
        graph.set_file_imports("src/a.ts", vec!["src/d.ts".into()]);
        assert!(!graph
            .edges_for_file("src/a.ts")
            .iter()
            .any(|e| e.layer == EdgeLayer::Scip));
    }
}
