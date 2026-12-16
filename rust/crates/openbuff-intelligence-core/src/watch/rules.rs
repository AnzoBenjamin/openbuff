//! Compile ignore files in their own directory scopes, in the same order as
//! the SDK walker. Only the workspace's own files are consulted.
use super::{normalize_under_root, IgnoreMatcher};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const FILES: [&str; 3] = [".gitignore", ".openbuffignore", ".codebuffignore"];

pub(crate) fn control(path: &str) -> bool {
    FILES.contains(&path.rsplit('/').next().unwrap_or(path))
}

#[derive(Debug, Default)]
pub(super) struct Rules {
    scopes: BTreeMap<String, Gitignore>,
    pub controls: Vec<PathBuf>,
}

fn compile(lines: impl Iterator<Item = impl AsRef<str>>) -> Result<Gitignore, ignore::Error> {
    let mut builder = GitignoreBuilder::new("");
    builder.case_insensitive(true)?;
    for line in lines {
        builder.add_line(None, line.as_ref().trim())?;
    }
    builder.build()
}

impl Rules {
    pub(super) fn excluded(&self, path: &str, is_dir: bool) -> bool {
        let mut base = "";
        loop {
            let relative = path[base.len()..].trim_start_matches('/');
            if let Some(scope) = self.scopes.get(base) {
                // An ignored directory cannot be re-included via a rule for a
                // child alone. Direct lookups must match a top-down traversal.
                if relative
                    .match_indices('/')
                    .any(|(i, _)| scope.matched(&relative[..i], true).is_ignore())
                    || scope.matched(relative, is_dir).is_ignore()
                {
                    return true;
                }
            }
            let Some((_, rest)) = relative.split_once('/') else {
                return false;
            };
            base = &path[..path.len() - rest.len() - 1];
        }
    }
}

impl IgnoreMatcher {
    pub fn from_workspace_root(root: &Path) -> Self {
        Self::workspace(root, &[])
    }

    pub(crate) fn workspace(root: &Path, excludes: &[String]) -> Self {
        let mut matcher = Self::default();
        let mut rules = Rules::default();
        let mut fingerprint = Sha256::new();
        fingerprint.update(matcher.policy_hash.as_bytes());
        fingerprint.update(serde_json::to_vec(excludes).unwrap());
        let mut pending = vec![(String::new(), root.to_owned())];
        while let Some((base, dir)) = pending.pop() {
            if !std::fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir() && !m.is_symlink()) {
                continue;
            }
            let mut patterns = Vec::new();
            for name in FILES {
                let path = dir.join(name);
                // Track absent control files too, so the next query notices
                // their creation before trusting a cached policy snapshot.
                rules.controls.push(path.clone());
                let meta = match std::fs::symlink_metadata(&path) {
                    Ok(meta) if meta.is_file() => meta,
                    Ok(_) => continue,
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(_) => {
                        patterns.push("*".to_owned());
                        break;
                    }
                };
                let Ok(text) = (if meta.len() <= 1024 * 1024 {
                    std::fs::read_to_string(&path).ok()
                } else {
                    None
                })
                .ok_or(()) else {
                    patterns.push("*".to_owned());
                    break;
                };
                patterns.extend(
                    text.lines()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !s.starts_with('#'))
                        .map(str::to_owned),
                );
            }
            if base.is_empty() {
                patterns.extend_from_slice(excludes);
            }
            if !patterns.is_empty() {
                fingerprint.update(serde_json::to_vec(&(&base, &patterns)).unwrap());
                let compiled = compile(patterns.iter())
                    .unwrap_or_else(|_| compile(["*"].into_iter()).unwrap());
                rules.scopes.insert(base, compiled);
            }
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            let mut children = Vec::new();
            for entry in entries.flatten() {
                if !entry.file_type().is_ok_and(|t| t.is_dir()) {
                    continue;
                }
                let child = entry.path();
                let Some(relative) = normalize_under_root(root, &child) else {
                    continue;
                };
                if !matcher.is_excluded(&relative) && !rules.excluded(&relative, true) {
                    children.push((relative, child));
                }
            }
            children.sort_unstable();
            pending.extend(children);
        }
        matcher.policy_hash = format!("sha256:{:x}", fingerprint.finalize());
        matcher.rules = Arc::new(rules);
        matcher
    }

    pub(crate) fn controls(&self) -> &[PathBuf] {
        &self.rules.controls
    }
    pub(crate) fn excluded_entry(&self, path: &str, is_dir: bool) -> bool {
        self.is_excluded(path) || (is_dir && self.rules.excluded(path, true))
    }
}
