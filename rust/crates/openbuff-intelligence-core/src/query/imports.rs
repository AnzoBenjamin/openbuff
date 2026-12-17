//! Conservative, language-specific import resolution over published file facts.
//! Metadata lives in parsed_json, so graph hydration never reads a newer disk view.
mod basis;
mod context;
pub(super) use basis::file_imports;
use basis::{basis, META};
pub(super) use context::{declaration_language, Context, Providers};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
type Files = BTreeMap<String, Vec<String>>;
fn extension(path: &str) -> &str {
    path.rsplit_once('.').map_or("", |(_, e)| e)
}
fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}
fn parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(p, _)| p)
}
fn within(root: &str, path: &str) -> bool {
    root.is_empty() || path == root || path.starts_with(&format!("{root}/"))
}
fn quoted(s: &str) -> Option<&str> {
    let q = s.chars().next()?;
    if !matches!(q, '\'' | '"') {
        return None;
    }
    s[1..].split(q).next()
}
fn join(base: &str, tail: &str) -> Option<String> {
    if tail.starts_with('/') || tail.contains(['\0', '\\']) {
        return None;
    }
    let mut parts: Vec<_> = base.split('/').filter(|p| !p.is_empty()).collect();
    for part in tail.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}
fn identifier(s: &str) -> bool {
    let mut chars = s.chars();
    chars.next().is_some_and(|c| c == '_' || c.is_alphabetic())
        && chars.all(|c| c == '_' || c.is_alphanumeric())
}

#[derive(Default, Clone)]
pub(super) struct Resolution {
    pub targets: BTreeSet<String>,
    pub probes: BTreeSet<String>,
    pub contexts: BTreeSet<Context>,
    pub unknown: bool,
}
impl Resolution {
    fn ordered(&mut self, candidates: Vec<String>, files: &Files) -> bool {
        self.probes.extend(candidates.iter().cloned());
        if let Some(target) = candidates.into_iter().find(|p| files.contains_key(p)) {
            self.targets.insert(target);
            true
        } else {
            false
        }
    }
    fn unique(&mut self, candidates: Vec<String>, files: &Files) -> bool {
        self.probes.extend(candidates.iter().cloned());
        let matches: BTreeSet<_> = candidates
            .into_iter()
            .filter(|p| files.contains_key(p))
            .collect();
        if matches.len() == 1 {
            self.targets.extend(matches);
            true
        } else {
            false
        }
    }
}

fn nearest(from: &str, name: &str, files: &Files, out: &mut Resolution) -> Option<String> {
    let mut dir = parent(from);
    loop {
        let path = join(dir, name)?;
        out.probes.insert(path.clone());
        if files.contains_key(&path) {
            return Some(path);
        }
        if dir.is_empty() {
            return None;
        }
        dir = parent(dir);
    }
}
fn manifest(path: &str, files: &Files) -> Option<String> {
    basis(files.get(path)?).manifest
}

fn ts_candidates(base: String) -> Vec<String> {
    let mut result = Vec::new();
    for (suffix, replacements) in [
        (".js", &[".ts", ".tsx", ".d.ts"][..]),
        (".jsx", &[".tsx", ".ts"][..]),
        (".mjs", &[".mts", ".d.mts"][..]),
        (".cjs", &[".cts", ".d.cts"][..]),
    ] {
        if let Some(stem) = base.strip_suffix(suffix) {
            result.extend(replacements.iter().map(|ext| format!("{stem}{ext}")));
        }
    }
    result.push(base.clone());
    for ext in [
        ".ts", ".tsx", ".d.ts", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json",
    ] {
        result.push(format!("{base}{ext}"));
    }
    for ext in [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts"] {
        result.push(format!("{base}/index{ext}"));
    }
    result
}

fn typescript(from: &str, spec: &str, files: &Files, out: &mut Resolution) -> bool {
    if spec.starts_with('.') {
        return join(parent(from), spec)
            .is_some_and(|base| out.ordered(ts_candidates(base), files));
    }
    // A config without executable evaluation supplies exact aliases/baseUrl.
    let config = nearest(from, "tsconfig.json", files, out)
        .or_else(|| nearest(from, "jsconfig.json", files, out));
    if let Some(config) = config {
        if let Some(raw) = manifest(&config, files) {
            if let Ok(json) = serde_json::from_str::<Value>(&raw) {
                let opts = &json["compilerOptions"];
                let base = join(parent(&config), opts["baseUrl"].as_str().unwrap_or("."));
                if let Some(base) = base {
                    if let Some(aliases) = opts["paths"].as_object() {
                        for (pattern, targets) in aliases {
                            let middle = if let Some((prefix, suffix)) = pattern.split_once('*') {
                                spec.strip_prefix(prefix)
                                    .and_then(|s| s.strip_suffix(suffix))
                            } else {
                                (pattern == spec).then_some("")
                            };
                            if let Some(middle) = middle {
                                for target in targets
                                    .as_array()
                                    .into_iter()
                                    .flatten()
                                    .filter_map(Value::as_str)
                                {
                                    if let Some(candidate) =
                                        join(&base, &target.replace('*', middle))
                                    {
                                        if out.ordered(ts_candidates(candidate), files) {
                                            return true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if opts["baseUrl"].is_string()
                        && out.ordered(ts_candidates(join(&base, spec).unwrap_or_default()), files)
                    {
                        return true;
                    }
                }
            }
        }
    }
    false
}

fn rust(from: &str, spec: &str, files: &Files, out: &mut Resolution) -> bool {
    let cargo = nearest(from, "Cargo.toml", files, out);
    if let Some(cargo) = cargo.as_ref() {
        let Some(raw) = manifest(cargo, files) else {
            return false;
        };
        if !raw.lines().any(|l| l.trim().starts_with("[package]"))
            || raw.lines().any(|l| {
                ["[lib]", "[[bin]]", "autolib", "autobins"]
                    .iter()
                    .any(|prefix| l.trim().starts_with(prefix))
            })
        {
            return false;
        }
    }
    let src = cargo
        .as_ref()
        .and_then(|p| join(parent(p), "src"))
        .unwrap_or_else(|| "src".into());
    if !within(&src, from)
        || within(&format!("{src}/bin"), from)
        || basis(files.get(from).unwrap()).unsupported
    {
        return false;
    }
    let root_candidates = [format!("{src}/lib.rs"), format!("{src}/main.rs")];
    out.probes.extend(root_candidates.iter().cloned());
    let roots: Vec<_> = root_candidates
        .into_iter()
        .filter(|p| files.contains_key(p))
        .collect();
    if !roots.iter().any(|p| p == from) && roots.len() != 1 {
        return false;
    }
    let mut parts: Vec<_> = spec.split("::").collect();
    let scoped = matches!(parts.first(), Some(&"crate" | &"self" | &"super"));
    let glob = parts.last() == Some(&"*");
    if glob {
        parts.pop();
    }
    if parts.is_empty() || !parts.iter().all(|p| identifier(p)) || (!scoped && parts.len() != 1) {
        return false;
    }
    let mut base = parent(from).to_owned();
    if !roots.iter().any(|p| p == from) && basename(from) != "mod.rs" {
        base = join(&base, basename(from).trim_end_matches(".rs")).unwrap();
    }
    if parts.first() == Some(&"crate") {
        base = src.clone();
        parts.remove(0);
    } else if parts.first() == Some(&"self") {
        parts.remove(0);
    } else {
        while parts.first() == Some(&"super") {
            if base == src {
                return false;
            }
            base = parent(&base).to_owned();
            parts.remove(0);
        }
    }
    if parts.is_empty() {
        return false;
    }
    for count in [
        parts.len(),
        if scoped && !glob && parts.len() > 1 {
            parts.len() - 1
        } else {
            parts.len()
        },
    ] {
        let Some(target) = join(&base, &parts[..count].join("/")) else {
            return false;
        };
        let candidates = vec![format!("{target}.rs"), format!("{target}/mod.rs")];
        let matching: Vec<_> = candidates
            .iter()
            .filter(|p| files.contains_key(*p))
            .collect();
        out.probes.extend(candidates.iter().cloned());
        if !matching.is_empty() {
            return matching.len() == 1
                && nearest(matching[0], "Cargo.toml", files, out) == cargo
                && out.unique(candidates, files);
        }
    }
    false
}

fn python(from: &str, spec: &str, files: &Files, out: &mut Resolution) -> bool {
    let depth = spec.bytes().take_while(|b| *b == b'.').count();
    let parts: Vec<_> = spec[depth..].split('.').filter(|s| !s.is_empty()).collect();
    if parts.iter().any(|s| !identifier(s)) {
        return false;
    }
    let mut dir = parent(from);
    if depth > 0 {
        for _ in 1..depth {
            if dir.is_empty() {
                return false;
            }
            dir = parent(dir);
        }
        if dir.is_empty() {
            return false;
        }
    } else {
        // A matching candidate is itself evidence of the top-level package.
        // Record missing candidates too, so creating a package repairs imports.
        if parts.is_empty() {
            return false;
        }
        dir = "";
    }
    let Some(base) = join(dir, &parts.join("/")) else {
        return false;
    };
    let mut candidates = vec![
        format!("{base}/__init__.py"),
        format!("{base}/__init__.pyi"),
    ];
    if !parts.is_empty() && (depth > 0 || parts.len() > 1) {
        candidates.extend([format!("{base}.py"), format!("{base}.pyi")]);
    }
    out.unique(candidates, files)
}

fn go(from: &str, spec: &str, files: &Files, providers: &Providers, out: &mut Resolution) -> bool {
    let Some(go_mod) = nearest(from, "go.mod", files, out) else {
        return false;
    };
    let Some(raw) = manifest(&go_mod, files) else {
        return false;
    };
    let modules: Vec<_> = raw
        .lines()
        .filter_map(|l| l.trim().strip_prefix("module ").map(str::trim))
        .collect();
    if modules.len() != 1 {
        return false;
    }
    let module = modules[0]
        .split_whitespace()
        .next()
        .unwrap_or("")
        .trim_matches('"');
    let Some(tail) = spec
        .strip_prefix(module)
        .filter(|tail| tail.is_empty() || tail.starts_with('/'))
    else {
        return false;
    };
    if spec
        .split('/')
        .any(|p| p.is_empty() || matches!(p, "." | ".."))
    {
        return false;
    }
    let Some(dir) = join(parent(&go_mod), tail.trim_start_matches('/')) else {
        return false;
    };
    if dir == parent(from) {
        return false;
    }
    let context = Context::GoPackage(dir);
    let candidates = providers.get(&context);
    out.contexts.insert(context);
    if candidates.is_empty() {
        return false;
    }
    let mut names = BTreeSet::new();
    for candidate in &candidates {
        if nearest(candidate, "go.mod", files, out).as_ref() != Some(&go_mod) {
            return false;
        }
        let Some(name) = basis(&files[candidate]).namespace else {
            return false;
        };
        if name == "main" {
            return false;
        }
        names.insert(name);
    }
    if names.len() != 1 {
        return false;
    }
    out.targets.extend(candidates);
    true
}

fn declared(
    from: &str,
    spec: &str,
    files: &Files,
    providers: &Providers,
    out: &mut Resolution,
) -> bool {
    let php = extension(from) == "php";
    let normalized = spec.trim_start_matches('\\').replace('\\', ".");
    let mut parts: Vec<_> = normalized.split('.').collect();
    let Some(symbol) = parts.pop() else {
        return false;
    };
    let namespace = parts.join(if php { "\\" } else { "." });
    if namespace.is_empty() || !parts.iter().all(|p| identifier(p)) {
        return false;
    }
    let wildcard = symbol == "*" || extension(from) == "cs";
    let full_namespace = if extension(from) == "cs" {
        spec
    } else {
        &namespace
    };
    let language = declaration_language(from).unwrap();
    let context = Context::Declaration(
        language,
        full_namespace.to_owned(),
        if wildcard {
            String::new()
        } else {
            symbol.to_owned()
        },
    );
    let candidates = providers.get(&context);
    out.contexts.insert(context);
    // Pre-commit invalidation has paths but no new declaration facts yet.
    out.contexts.insert(Context::DeclarationLanguage(language));
    if wildcard {
        if candidates.is_empty() {
            return false;
        }
        out.targets.extend(candidates);
        true
    } else {
        out.unique(candidates, files)
    }
}

fn swift(
    from: &str,
    spec: &str,
    files: &Files,
    providers: &Providers,
    out: &mut Resolution,
) -> bool {
    if !identifier(spec) {
        return false;
    }
    let Some(package) = nearest(from, "Package.swift", files, out) else {
        return false;
    };
    let Some(raw) = manifest(&package, files) else {
        return false;
    };
    // Only conventional, explicitly declared package targets; custom paths and
    // generated/binary targets require the compiler producer's evidence.
    let target = raw.lines().any(|line| {
        let line = line.trim();
        line.starts_with(".target(")
            && !line.contains("path:")
            && line
                .split_once("name:")
                .and_then(|(_, rest)| quoted(rest.trim()))
                == Some(spec)
    });
    if !target {
        return false;
    }
    let dir = join(parent(&package), &format!("Sources/{spec}")).unwrap();
    let context = Context::SwiftDirectory(dir);
    let targets = providers.get(&context);
    out.contexts.insert(context);
    if targets.is_empty() {
        return false;
    }
    out.targets.extend(targets);
    true
}

/// Resolve imports and retain exact probes and contextual membership dependencies,
/// including missing and ambiguous targets, for incremental repair.
pub(super) fn import_candidates(
    from: &str,
    specs: &[String],
    files: &Files,
    providers: &Providers,
) -> Resolution {
    let mut out = Resolution::default();
    for spec in specs.iter().filter(|s| !s.starts_with(META)) {
        let resolved = match extension(from) {
            "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => {
                typescript(from, spec, files, &mut out)
            }
            "rs" => rust(from, spec, files, &mut out),
            "py" | "pyi" => python(from, spec, files, &mut out),
            "go" => go(from, spec, files, providers, &mut out),
            "java" | "kt" | "kts" | "cs" => declared(from, spec, files, providers, &mut out),
            "php" if spec.contains('\\') || spec.contains('.') && !spec.ends_with(".php") => {
                declared(from, spec, files, providers, &mut out)
            }
            "c" | "cc" | "cpp" | "cxx" | "h" | "hh" | "hpp" | "hxx" | "php" => {
                join(parent(from), spec).is_some_and(|p| out.ordered(vec![p], files))
            }
            "rb" => {
                spec.starts_with('.')
                    && join(parent(from), spec)
                        .is_some_and(|p| out.unique(vec![p.clone(), format!("{p}.rb")], files))
            }
            "gd" => join("", spec.trim_start_matches("res://"))
                .is_some_and(|p| out.unique(vec![p.clone(), format!("{p}.gd")], files)),
            "swift" => swift(from, spec, files, providers, &mut out),
            _ => false,
        };
        out.unknown |= !resolved;
    }
    out.targets.remove(from);
    out
}
