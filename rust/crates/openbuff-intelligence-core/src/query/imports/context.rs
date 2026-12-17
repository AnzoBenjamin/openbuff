use super::{basename, basis, extension, parent};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::query) enum DeclarationLanguage {
    Jvm,
    CSharp,
    Php,
}

pub(in crate::query) fn declaration_language(path: &str) -> Option<DeclarationLanguage> {
    match extension(path) {
        "java" | "kt" | "kts" => Some(DeclarationLanguage::Jvm),
        "cs" => Some(DeclarationLanguage::CSharp),
        "php" => Some(DeclarationLanguage::Php),
        _ => None,
    }
}

/// Dependencies that cannot be expressed as a finite list of filename probes.
/// Empty memberships are retained by the importer so new targets repair edges.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(in crate::query) enum Context {
    GoPackage(String),
    SwiftDirectory(String),
    Declaration(DeclarationLanguage, String, String),
    DeclarationLanguage(DeclarationLanguage),
}

/// Incremental declaration and package-membership lookup. Resolution never
/// scans unrelated source files to find members of a namespace or directory.
#[derive(Default, Clone)]
pub(in crate::query) struct Providers {
    members: BTreeMap<Context, BTreeSet<String>>,
}

impl Providers {
    pub(in crate::query) fn keys(path: &str, specs: Option<&[String]>) -> BTreeSet<Context> {
        let mut keys = BTreeSet::new();
        match extension(path) {
            "go" if !basename(path).starts_with(['.', '_']) && !path.ends_with("_test.go") => {
                keys.insert(Context::GoPackage(parent(path).to_owned()));
            }
            "swift" => {
                let mut dir = parent(path);
                loop {
                    keys.insert(Context::SwiftDirectory(dir.to_owned()));
                    if dir.is_empty() {
                        break;
                    }
                    dir = parent(dir);
                }
            }
            _ => {}
        }
        if let (Some(language), Some(specs)) = (declaration_language(path), specs) {
            let metadata = basis(specs);
            if let Some(namespace) = metadata.namespace {
                keys.insert(Context::Declaration(
                    language,
                    namespace.clone(),
                    String::new(),
                ));
                for symbol in metadata.declarations {
                    keys.insert(Context::Declaration(language, namespace.clone(), symbol));
                }
            }
        }
        keys
    }

    pub(in crate::query) fn replace(
        &mut self,
        path: &str,
        old: Option<&[String]>,
        new: Option<&[String]>,
    ) {
        if old.is_some() {
            for key in Self::keys(path, old) {
                if let Some(members) = self.members.get_mut(&key) {
                    members.remove(path);
                    if members.is_empty() {
                        self.members.remove(&key);
                    }
                }
            }
        }
        if new.is_some() {
            for key in Self::keys(path, new) {
                self.members.entry(key).or_default().insert(path.to_owned());
            }
        }
    }

    pub(super) fn get(&self, key: &Context) -> Vec<String> {
        self.members
            .get(key)
            .map(|members| members.iter().cloned().collect())
            .unwrap_or_default()
    }
}
