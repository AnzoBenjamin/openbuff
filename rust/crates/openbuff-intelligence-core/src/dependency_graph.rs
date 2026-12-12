use std::collections::{BTreeMap, BTreeSet, VecDeque};

/// R1: Incremental dependency graph with bounded reverse-edge invalidation
/// so editing a file invalidates only its affected transitive dependents.
#[derive(Debug, Default)]
pub struct DependencyGraph {
    imports: BTreeMap<String, BTreeSet<String>>,
    imported_by: BTreeMap<String, BTreeSet<String>>,
}

impl DependencyGraph {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_file_imports(&mut self, file: &str, targets: impl IntoIterator<Item = String>) {
        if let Some(old_targets) = self.imports.remove(file) {
            for old in old_targets {
                if let Some(rev) = self.imported_by.get_mut(&old) {
                    rev.remove(file);
                }
            }
        }
        let new_targets: BTreeSet<String> = targets.into_iter().collect();
        for target in &new_targets {
            self.imported_by
                .entry(target.clone())
                .or_default()
                .insert(file.to_string());
        }
        self.imports.insert(file.to_string(), new_targets);
    }

    pub fn remove_file(&mut self, file: &str) {
        self.set_file_imports(file, std::iter::empty());
        self.imports.remove(file);
    }

    /// Returns the deterministic set of files invalidated when `changed_files`
    /// are edited (including the changed files themselves and their transitive
    /// reverse dependents, cycle-safe).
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
    }
}
