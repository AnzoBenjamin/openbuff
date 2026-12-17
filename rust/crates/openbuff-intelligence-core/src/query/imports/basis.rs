use super::{basename, extension, quoted};
use serde::{Deserialize, Serialize};

pub(super) const META: &str = "\0openbuff:import-basis:";
#[derive(Default, Serialize, Deserialize)]
pub(super) struct Basis {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub declarations: Vec<String>,
    #[serde(default)]
    pub unsupported: bool,
}

/// Preserve strings for manifest parsing; mask them for declaration extraction.
/// Comments never constitute package, namespace or target evidence.
pub(super) fn without_comments(text: &str, mask_strings: bool) -> String {
    let bytes = text.as_bytes();
    let mut out = bytes.to_vec();
    let mut i = 0;
    while i < bytes.len() {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'/' {
            while i < bytes.len() && bytes[i] != b'\n' {
                out[i] = b' ';
                i += 1;
            }
        } else if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            out[i] = b' ';
            out[i + 1] = b' ';
            i += 2;
            while i < bytes.len() {
                if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    out[i] = b' ';
                    out[i + 1] = b' ';
                    i += 2;
                    break;
                }
                if bytes[i] != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
            }
        } else if matches!(bytes[i], b'\'' | b'"' | b'`') {
            let quote = bytes[i];
            if mask_strings {
                out[i] = b' ';
            }
            i += 1;
            while i < bytes.len() {
                let byte = bytes[i];
                if mask_strings && byte != b'\n' {
                    out[i] = b' ';
                }
                i += 1;
                if byte == b'\\' && i < bytes.len() {
                    if mask_strings && bytes[i] != b'\n' {
                        out[i] = b' ';
                    }
                    i += 1;
                } else if byte == quote {
                    break;
                }
            }
        } else {
            i += 1;
        }
    }
    String::from_utf8(out).expect("masking preserves UTF-8 outside masked strings/comments")
}

/// Keep graph-only evidence separate from public parser import specifiers.
pub(in crate::query) fn file_imports(path: &str, text: &str, imports: &[String]) -> Vec<String> {
    let mut result = imports.to_vec();
    let mut basis = Basis::default();
    let ext = extension(path);
    let source = without_comments(text, false);
    let declarations = without_comments(text, true);
    if matches!(
        basename(path),
        "Cargo.toml"
            | "go.mod"
            | "tsconfig.json"
            | "jsconfig.json"
            | "package.json"
            | "Package.swift"
    ) {
        basis.manifest = Some(source.clone());
    }
    for line in declarations.lines().map(str::trim) {
        for keyword in ["package ", "namespace "] {
            if let Some(rest) = line.strip_prefix(keyword) {
                let name = rest
                    .split(|c: char| c.is_whitespace() || matches!(c, ';' | '{'))
                    .next()
                    .unwrap_or("");
                if !name.is_empty() {
                    basis.namespace = Some(name.to_owned());
                }
            }
        }
        if ext == "rs" && (line.starts_with("#[path") || line.contains("include!(")) {
            basis.unsupported = true;
        }
        if matches!(ext, "cs" | "java" | "kt" | "kts" | "php") {
            let words: Vec<_> = line
                .split(|c: char| !c.is_alphanumeric() && c != '_')
                .filter(|s| !s.is_empty())
                .collect();
            for pair in words.windows(2) {
                if matches!(
                    pair[0],
                    "class" | "interface" | "struct" | "enum" | "record" | "trait" | "object"
                ) {
                    basis.declarations.push(pair[1].to_owned());
                }
            }
        }
    }
    // File imports whose method distinction is lost by older grammar captures.
    for line in source.lines().map(str::trim) {
        if ext == "rb" {
            if let Some(rest) = line.strip_prefix("require_relative ") {
                if let Some(value) = quoted(rest.trim_start_matches('(')) {
                    result.retain(|s| s != value);
                    result.push(format!("./{value}"));
                }
            }
        }
        if ext == "php" {
            for word in ["require", "require_once", "include", "include_once"] {
                if let Some(rest) = line
                    .strip_prefix(word)
                    .filter(|r| r.starts_with([' ', '\t', '(']))
                {
                    if let Some(value) = quoted(rest.trim().trim_start_matches('(').trim()) {
                        result.push(value.to_owned());
                    }
                }
            }
        }
    }
    result.sort();
    result.dedup();
    result.push(format!("{META}{}", serde_json::to_string(&basis).unwrap()));
    result
}

pub(super) fn basis(specs: &[String]) -> Basis {
    specs
        .iter()
        .find_map(|s| s.strip_prefix(META))
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default()
}
