use super::{
    imports::{declaration_language, import_candidates, Context, Providers},
    DependencyGraph,
};
use crate::dependency_graph::GraphEdge;
use std::collections::{BTreeMap, BTreeSet};

/// Missing probes and contextual importers are tracked for incremental repair.
#[derive(Default, Clone)]
pub(super) struct ImportIndex {
    files: BTreeMap<String, Vec<String>>,
    probed_by: BTreeMap<String, BTreeSet<String>>,
    context_by: BTreeMap<Context, BTreeSet<String>>,
    resolutions: BTreeMap<String, (BTreeSet<String>, BTreeSet<Context>)>,
    providers: Providers,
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
            self.extend_context_affected(
                &mut affected,
                path,
                self.files.get(path).map(Vec::as_slice),
            );
        }
        affected
    }

    fn extend_context_affected(
        &self,
        affected: &mut BTreeSet<String>,
        path: &str,
        specs: Option<&[String]>,
    ) {
        for key in Providers::keys(path, specs) {
            if let Some(importers) = self.context_by.get(&key) {
                affected.extend(importers.iter().cloned());
            }
        }
    }

    fn retire(&mut self, path: &str) {
        if let Some((probes, contexts)) = self.resolutions.remove(path) {
            for probe in probes {
                if let Some(importers) = self.probed_by.get_mut(&probe) {
                    importers.remove(path);
                    if importers.is_empty() {
                        self.probed_by.remove(&probe);
                    }
                }
            }
            for context in contexts {
                if let Some(importers) = self.context_by.get_mut(&context) {
                    importers.remove(path);
                    if importers.is_empty() {
                        self.context_by.remove(&context);
                    }
                }
            }
        }
    }

    /// Any edge that can change starts in an edited file or an importer
    /// that probed an added or removed path. Every path to those roots up
    /// to its first changed edge already exists in the published graph.
    /// Taking their old reverse closure therefore also covers new callers.
    pub(super) fn invalidated(&self, graph: &DependencyGraph, changed: &[String]) -> Vec<String> {
        let mut roots = self.affected(changed.iter());
        // New declaration namespaces are unavailable until parsing completes.
        // Conservatively revoke compiler evidence for that language only.
        for path in changed {
            if let Some(language) = declaration_language(path) {
                if let Some(importers) =
                    self.context_by.get(&Context::DeclarationLanguage(language))
                {
                    roots.extend(importers.iter().cloned());
                }
            }
        }
        graph.invalidated_closure(&roots.into_iter().collect::<Vec<_>>())
    }

    pub(super) fn update(
        &mut self,
        graph: &mut DependencyGraph,
        imports: BTreeMap<String, Vec<String>>,
        deleted: &BTreeSet<String>,
    ) {
        let mut affected = self.affected(deleted.iter().chain(imports.keys()));
        affected.extend(imports.keys().cloned());
        for (path, specs) in &imports {
            self.extend_context_affected(&mut affected, path, Some(specs));
        }
        // Retire just these importers' dependencies, rather than scanning every
        // probe in the repository on each edit.
        for path in &affected {
            self.retire(path);
        }
        for path in deleted {
            self.providers
                .replace(path, self.files.get(path).map(Vec::as_slice), None);
            self.files.remove(path);
            graph.remove_file(path);
        }
        for (path, specs) in imports {
            self.providers.replace(
                &path,
                self.files.get(&path).map(Vec::as_slice),
                Some(&specs),
            );
            self.files.insert(path, specs);
        }
        for path in affected {
            let Some(specs) = self.files.get(&path) else {
                continue;
            };
            let resolution = import_candidates(&path, specs, &self.files, &self.providers);
            for candidate in &resolution.probes {
                self.probed_by
                    .entry(candidate.clone())
                    .or_default()
                    .insert(path.clone());
            }
            for context in &resolution.contexts {
                self.context_by
                    .entry(context.clone())
                    .or_default()
                    .insert(path.clone());
            }
            graph.set_file_imports(&path, resolution.targets.iter().cloned());
            graph.mark_unknown_closure(&path, resolution.unknown);
            if !resolution.probes.is_empty() || !resolution.contexts.is_empty() {
                self.resolutions
                    .insert(path, (resolution.probes, resolution.contexts));
            }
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
        for (path, specs) in &changes {
            self.extend_context_affected(&mut replaced, path, *specs);
        }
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
        let mut admitted;
        let mut admitted_providers;
        let (files, providers) = if changes.is_empty() {
            (&self.files, &self.providers)
        } else {
            admitted = self.files.clone();
            admitted_providers = self.providers.clone();
            for (path, specs) in &changes {
                admitted_providers.replace(path, self.files.get(*path).map(Vec::as_slice), *specs);
                if let Some(specs) = specs {
                    admitted.insert((*path).to_owned(), specs.to_vec());
                } else {
                    admitted.remove(*path);
                }
            }
            (&admitted, &admitted_providers)
        };
        let mut delta = DependencyGraph::new();
        for path in &replaced {
            let specs = changes
                .get(path.as_str())
                .copied()
                .unwrap_or_else(|| self.files.get(path).map(Vec::as_slice));
            let Some(specs) = specs else { continue };
            let resolution = import_candidates(path, specs, files, providers);
            delta.set_file_imports(path, resolution.targets);
            delta.mark_unknown_closure(path, resolution.unknown);
        }
        GraphView {
            graph,
            delta,
            replaced,
        }
    }
}

#[cfg(test)]
#[path = "imports/incremental_tests.rs"]
mod tests;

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
