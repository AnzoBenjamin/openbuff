use super::{import_candidates, DependencyGraph};
use crate::dependency_graph::GraphEdge;
use std::collections::{BTreeMap, BTreeSet};

/// Keep the probes up to and including the winning target. Earlier missing
/// candidates can shadow it later. An unresolved import watches every probe.
#[derive(Default)]
pub(super) struct ImportIndex {
    files: BTreeMap<String, Vec<String>>,
    probed_by: BTreeMap<String, BTreeSet<String>>,
}

impl ImportIndex {
    pub(super) fn contains(&self, path: &str) -> bool {
        self.files.contains_key(path)
    }

    pub(super) fn paths(&self) -> impl Iterator<Item = &String> {
        self.files.keys()
    }

    pub(super) fn len(&self) -> usize {
        self.files.len()
    }

    fn affected(&self, paths: impl Iterator<Item = impl AsRef<str>>) -> BTreeSet<String> {
        let mut affected = BTreeSet::new();
        for path in paths {
            let path = path.as_ref();
            affected.insert(path.to_owned());
            if let Some(importers) = self.probed_by.get(path) {
                affected.extend(importers.iter().cloned());
            }
        }
        affected
    }

    /// Any edge that can change starts in an edited file or an importer
    /// that probed an added or removed path. Every path to those roots up
    /// to its first changed edge already exists in the published graph.
    /// Taking their old reverse closure therefore also covers new callers.
    pub(super) fn invalidated(&self, graph: &DependencyGraph, changed: &[String]) -> Vec<String> {
        let roots = self.affected(changed.iter());
        graph.invalidated_closure(&roots.into_iter().collect::<Vec<_>>())
    }

    pub(super) fn update(
        &mut self,
        graph: &mut DependencyGraph,
        imports: BTreeMap<String, Vec<String>>,
        deleted: &BTreeSet<String>,
    ) {
        let mut affected = self.affected(
            deleted
                .iter()
                .chain(imports.keys().filter(|p| !self.files.contains_key(*p))),
        );
        affected.extend(imports.keys().cloned());
        // Retire old probes before changing the set of resolvable files.
        for path in &affected {
            if let Some(specs) = self.files.get(path) {
                for candidates in import_candidates(path, specs) {
                    for candidate in candidates {
                        if let Some(importers) = self.probed_by.get_mut(&candidate) {
                            importers.remove(path);
                            if importers.is_empty() {
                                self.probed_by.remove(&candidate);
                            }
                        }
                        if self.files.contains_key(&candidate) {
                            break;
                        }
                    }
                }
            }
        }
        for path in deleted {
            self.files.remove(path);
            graph.remove_file(path);
        }
        self.files.extend(imports);
        for path in affected {
            let Some(specs) = self.files.get(&path) else {
                continue;
            };
            let targets = import_candidates(&path, specs)
                .into_iter()
                .filter_map(|group| {
                    group.into_iter().find(|candidate| {
                        self.probed_by
                            .entry(candidate.clone())
                            .or_default()
                            .insert(path.clone());
                        self.files.contains_key(candidate)
                    })
                });
            graph.set_file_imports(&path, targets);
        }
    }

    /// Resolve only changed importers against the admitted view. The published
    /// graph remains intact for other clients and for pre-commit invalidation.
    pub(super) fn view<'a>(
        &self,
        graph: &'a DependencyGraph,
        changes: BTreeMap<&str, Option<&[String]>>,
    ) -> GraphView<'a> {
        let mut replaced = self.affected(changes.keys());
        // A draft or pending dependency invalidates a compiler's conclusions
        // about its callers. Re-resolve those callers structurally in this view.
        if !changes.is_empty() {
            let changed: Vec<_> = changes.keys().map(|path| path.to_string()).collect();
            for caller in graph.invalidated_closure(&changed) {
                if graph
                    .edges_for_file(&caller)
                    .iter()
                    .any(|e| e.layer == crate::dependency_graph::EdgeLayer::Scip)
                {
                    replaced.insert(caller);
                }
            }
        }
        let mut delta = DependencyGraph::new();
        for path in &replaced {
            let specs = changes
                .get(path.as_str())
                .copied()
                .unwrap_or_else(|| self.files.get(path).map(Vec::as_slice));
            let Some(specs) = specs else { continue };
            let targets = import_candidates(path, specs)
                .into_iter()
                .filter_map(|group| {
                    group
                        .into_iter()
                        .find(|candidate| match changes.get(candidate.as_str()) {
                            Some(updated) => updated.is_some(),
                            None => self.files.contains_key(candidate),
                        })
                });
            delta.set_file_imports(path, targets);
        }
        GraphView {
            graph,
            delta,
            replaced,
        }
    }
}

pub(super) struct GraphView<'a> {
    graph: &'a DependencyGraph,
    delta: DependencyGraph,
    replaced: BTreeSet<String>,
}

impl GraphView<'_> {
    fn source(&self, path: &str) -> &DependencyGraph {
        if self.replaced.contains(path) {
            &self.delta
        } else {
            self.graph
        }
    }

    pub(super) fn outgoing(&self, path: &str) -> Vec<String> {
        self.source(path).outgoing(path)
    }

    pub(super) fn incoming(&self, path: &str) -> Vec<String> {
        let mut incoming = self.graph.incoming(path);
        if !self.replaced.is_empty() {
            incoming.retain(|p| !self.replaced.contains(p));
            incoming.extend(self.delta.incoming(path));
            incoming.sort();
        }
        incoming
    }

    pub(super) fn edges_for_file(&self, path: &str) -> Vec<GraphEdge> {
        self.source(path).edges_for_file(path)
    }

    pub(super) fn has_unknown_closure(&self, path: &str) -> bool {
        self.graph.has_unknown_closure(path) || self.replaced.contains(path)
    }

    pub(super) fn shortest_path(
        &self,
        from: &str,
        to: &str,
        eligible: impl Fn(&str) -> bool,
    ) -> Option<Vec<String>> {
        DependencyGraph::shortest_path_with(from, to, |path, reverse| {
            let mut neighbors = self.outgoing(path);
            if reverse {
                neighbors.extend(self.incoming(path));
            }
            neighbors.retain(|p| eligible(p));
            neighbors
        })
    }
}
