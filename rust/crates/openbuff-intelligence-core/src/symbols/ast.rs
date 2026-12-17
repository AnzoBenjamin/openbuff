//! Translate code-map captures into source-ordered declarations and references.
use super::{
    grammar::Grammar, incremental::FileSlot, ExtractedSymbol, ParseStatus, ParsedFileFacts,
};
use std::collections::{BTreeSet, HashSet};
use tree_sitter::{Node, QueryCursor, StreamingIterator};

fn text<'a>(node: Node<'_>, source: &'a str) -> &'a str {
    source.get(node.byte_range()).unwrap_or_default()
}

fn field<'a>(node: Node<'_>, key: &str, source: &'a str) -> Option<&'a str> {
    node.child_by_field_name(key)
        .map(|child| text(child, source))
}

fn import_call<'a>(node: Node<'_>, source: &'a str) -> Option<&'a str> {
    if node.child_by_field_name("receiver").is_some() {
        return None;
    }
    let function = field(node, "function", source).or_else(|| field(node, "method", source))?;
    if !matches!(function, "require" | "require_relative" | "import") {
        return None;
    }
    let args = node.child_by_field_name("arguments")?;
    let mut cursor = args.walk();
    let first = args
        .named_children(&mut cursor)
        .find(|child| !child.is_extra())?;
    (first.kind() == "string").then(|| text(first, source))
}

fn import_specifier(raw: &str, language: &str) -> Option<String> {
    let mut value = raw.trim();
    if language == "rust" {
        if let Some((base, _)) = value.split_once('{') {
            value = base.trim_end().trim_end_matches(':');
        }
        if let Some((base, _)) = value.split_once(" as ") {
            value = base;
        }
    }
    for (open, close) in [('"', '"'), ('\'', '\''), ('`', '`'), ('<', '>')] {
        if let Some(inner) = value.strip_prefix(open).and_then(|s| s.strip_suffix(close)) {
            value = inner;
            break;
        }
    }
    if value.is_empty() || value.len() > 512 {
        return None;
    }
    Some(if language == "rust" {
        value.split_whitespace().collect()
    } else {
        value.into()
    })
}

fn comments(raw: &str, facts: &mut ParsedFileFacts) {
    let body = raw
        .strip_prefix("/*")
        .map(|s| s.trim_end_matches("*/"))
        .or_else(|| raw.strip_prefix("///"))
        .or_else(|| raw.strip_prefix("//"))
        .or_else(|| raw.strip_prefix('#'))
        .unwrap_or(raw);
    facts.comments.extend(
        body.lines()
            .map(|line| line.trim().trim_start_matches('*').trim())
            .filter(|line| !line.is_empty())
            .map(str::to_owned),
    );
}

/// @identifier denotes the name, not the full extent. C declarators and
/// qualified Ruby/C++ names have additional nodes between those two pieces.
fn declaration<'tree>(name: Node<'tree>, source: &str) -> Option<(Node<'tree>, &'static str)> {
    let mut parent = name.parent()?;
    if matches!(parent.kind(), "scope_resolution" | "qualified_identifier") {
        parent = parent.parent()?;
    }
    let kind = match parent.kind() {
        "class"
        | "singleton_class"
        | "class_definition"
        | "class_name_statement"
        | "class_specifier"
        | "abstract_class_declaration" => "class",
        "class_declaration" => match field(parent, "declaration_kind", source) {
            Some("struct") => "struct",
            Some("enum") => "enum",
            _ => {
                let mut cursor = parent.walk();
                let interface = parent
                    .children(&mut cursor)
                    .any(|child| child.kind() == "interface");
                if interface {
                    "interface"
                } else {
                    "class"
                }
            }
        },
        "interface_declaration" | "protocol_declaration" => "interface",
        "enum_item" | "enum_definition" | "enum_declaration" | "enum_specifier" => "enum",
        "struct_item" | "struct_specifier" | "record_declaration" | "struct_declaration" => {
            "struct"
        }
        "union_specifier" | "union_item" => "union",
        "trait_item" | "trait_declaration" => "trait",
        "mod_item"
        | "module"
        | "internal_module"
        | "object_declaration"
        | "namespace_definition" => "module",
        "const_item" | "const_spec" | "const_statement" => "constant",
        "static_item" | "variable_statement" | "variable_declarator" | "var_spec" => "variable",
        "type_alias_declaration"
        | "type_alias"
        | "type_definition"
        | "type_item"
        | "type_spec"
        | "alias" => "type",
        "signal_statement" => "event",
        "macro_definition" => "macro",
        "method_definition"
        | "method_declaration"
        | "method_signature"
        | "method_elem"
        | "abstract_method_signature"
        | "constructor_declaration"
        | "method"
        | "singleton_method" => "method",
        "function_item"
        | "function_signature_item"
        | "function_declaration"
        | "generator_function_declaration"
        | "function_signature"
        | "function_definition" => "function",
        "function_declarator" => {
            while let Some(outer) = parent.parent() {
                match outer.kind() {
                    "function_definition" | "declaration" | "field_declaration" => {
                        parent = outer;
                        break;
                    }
                    "pointer_declarator" | "reference_declarator" => parent = outer,
                    _ => break,
                }
            }
            "function"
        }
        _ => return None,
    };
    Some((parent, kind))
}

fn explicit_owner<'a>(decl: Node<'_>, name: Node<'_>, source: &'a str) -> Option<&'a str> {
    if let Some(receiver) = decl.child_by_field_name("receiver") {
        let param = receiver.named_child(0)?;
        return field(param, "type", source).map(|s| s.trim_start_matches('*'));
    }
    if name.parent()?.kind() == "qualified_identifier" {
        return field(name.parent()?, "scope", source);
    }
    if decl.kind() == "function_item" {
        let owner = decl.parent()?.parent()?;
        if owner.kind() == "impl_item" {
            return field(owner, "type", source);
        }
    }
    None
}

fn extent(mut decl: Node<'_>) -> Node<'_> {
    while let Some(outer) = decl.parent() {
        match outer.kind() {
            "variable_declaration" | "lexical_declaration" if outer.named_child_count() == 1 => {
                decl = outer
            }
            "export_statement"
            | "ambient_declaration"
            | "decorated_definition"
            | "template_declaration" => decl = outer,
            _ => break,
        }
    }
    decl
}

// TypeScript 0.23 parses a line break immediately after `export` as a
// separate identifier statement. Require a complete, unterminated statement
// immediately before a top-level declaration, skipping only comments.
fn split_export(decl: Node<'_>, source: &str) -> Option<u32> {
    if decl.parent()?.kind() != "program" || decl.kind() == "export_statement" {
        return None;
    }
    let mut previous = decl.prev_named_sibling()?;
    while previous.kind() == "comment" {
        previous = previous.prev_named_sibling()?;
    }
    (previous.kind() == "expression_statement" && text(previous, source) == "export")
        .then(|| previous.start_position().row as u32 + 1)
}

fn signature(decl: Node<'_>, source: &str) -> String {
    let end = decl
        .child_by_field_name("body")
        .or_else(|| decl.child_by_field_name("value"))
        .map_or(decl.end_byte(), |node| node.start_byte());
    let header = source.get(decl.start_byte()..end).unwrap_or_default();
    header
        .chars()
        .take(256)
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

struct Owner<'a> {
    end: usize,
    name: &'a str,
    kind: &'static str,
}

fn add_symbol<'a>(
    node: Node<'_>,
    source: &'a str,
    owners: &mut Vec<Owner<'a>>,
    facts: &mut ParsedFileFacts,
) -> bool {
    let Some((decl, mut kind)) = declaration(node, source) else {
        return false;
    };
    // The shared Go query tags every type_identifier, including return and
    // variable types. Only the name field of a type spec or alias defines one.
    if facts.language == "go"
        && node.kind() == "type_identifier"
        && !(matches!(decl.kind(), "type_spec" | "type_alias")
            && decl.child_by_field_name("name") == Some(node))
    {
        return false;
    }
    let name = text(node, source);
    if name.is_empty() || name.len() > 512 {
        return false;
    }
    while owners
        .last()
        .is_some_and(|owner| owner.end <= node.start_byte())
    {
        owners.pop();
    }
    let explicit = explicit_owner(decl, node, source);
    if kind == "function"
        && (explicit.is_some()
            || owners.last().is_some_and(|owner| {
                matches!(
                    owner.kind,
                    "class" | "struct" | "trait" | "interface" | "enum"
                )
            }))
    {
        kind = "method";
    }
    let owner = owners
        .iter()
        .map(|owner| owner.name)
        .chain(explicit)
        .take(32)
        .collect::<Vec<_>>()
        .join("::");
    let full = extent(decl);
    let export_line = if facts.language == "typescript" {
        split_export(full, source)
    } else {
        None
    };
    let start = export_line.unwrap_or_else(|| full.start_position().row as u32 + 1);
    let end = full.end_position();
    let end_line = (end.row as u32 + u32::from(end.column > 0)).max(start);
    let exported = match facts.language.as_str() {
        "go" => name.starts_with(char::is_uppercase),
        "python" => !name.starts_with('_'),
        "javascript" | "typescript" => {
            export_line.is_some()
                || full.kind() == "export_statement"
                || decl
                    .parent()
                    .and_then(|p| p.parent())
                    .is_some_and(|p| p.kind() == "export_statement")
        }
        _ => text(decl, source).starts_with("public ") || text(decl, source).starts_with("pub "),
    };
    facts.symbols.push(ExtractedSymbol {
        name: name.to_owned(),
        kind: kind.into(),
        qualified_owner: owner,
        signature: signature(decl, source),
        start_line: start,
        end_line,
        exported,
    });
    if let Some(name) = explicit {
        owners.push(Owner {
            end: decl.end_byte(),
            name,
            kind: "type",
        });
    }
    owners.push(Owner {
        end: decl.end_byte(),
        name,
        kind,
    });
    true
}

pub(super) fn extract(
    grammar: &Grammar,
    source: &str,
    facts: &mut ParsedFileFacts,
    mut slot: Option<FileSlot<'_>>,
) -> ParseStatus {
    // The service also accepts PHP snippets without the opening tag. Keep the
    // line numbers intact and use the normal mixed HTML/PHP parser for files.
    let snippet;
    let source = if facts.language == "php" && !source.contains("<?") {
        snippet = format!("<?php {source}");
        &snippet
    } else {
        source
    };
    let previous = slot.as_mut().and_then(|slot| slot.take_edited(source));
    let (tree, query) = match grammar.parse(source, previous.as_ref()) {
        Ok(pair) => pair,
        Err(status) => return status,
    };
    drop(previous);
    let root = tree.root_node();
    let mut cursor = QueryCursor::new();
    cursor.set_match_limit(4096);
    let mut imports = BTreeSet::new();
    let mut references = BTreeSet::new();
    let mut owners = Vec::new();
    let mut declarations = HashSet::new();
    let mut progress = |_: &tree_sitter::QueryCursorState| {
        if crate::control::checkpoint().is_err() {
            std::ops::ControlFlow::Break(())
        } else {
            std::ops::ControlFlow::Continue(())
        }
    };
    let mut captures = cursor.captures_with_options(
        query,
        root,
        source.as_bytes(),
        tree_sitter::QueryCursorOptions::new().progress_callback(&mut progress),
    );
    while let Some((matched, index)) = captures.next() {
        if crate::control::checkpoint().is_err() {
            return ParseStatus::ParseFailed;
        }
        let capture = matched.captures[*index];
        let node = capture.node;
        let tag = query.capture_names()[capture.index as usize];
        match tag {
            "identifier" => {
                if !declarations.contains(&node.start_byte())
                    && add_symbol(node, source, &mut owners, facts)
                {
                    declarations.insert(node.start_byte());
                }
            }
            "call.identifier" | "reference" => {
                let name = text(node, source);
                if !name.is_empty()
                    && !(facts.language == "typescript"
                        && name == "export"
                        && node.kind() == "identifier")
                    && name.len() <= 512
                    && !declarations.contains(&node.start_byte())
                {
                    references.insert(name);
                }
            }
            "import.specifier" | "import.call" => {
                let raw = if tag == "import.call" {
                    import_call(node, source)
                } else {
                    Some(text(node, source))
                };
                if let Some(specifier) = raw.and_then(|s| import_specifier(s, &facts.language)) {
                    imports.insert(specifier);
                }
            }
            "comment" => comments(text(node, source), facts),
            _ => {}
        }
    }
    facts.imports = imports.into_iter().collect();
    facts.references = references.into_iter().map(str::to_owned).collect();
    let status = if cursor.did_exceed_match_limit() {
        ParseStatus::QueryLimit
    } else if root.has_error() {
        ParseStatus::Recovered
    } else {
        ParseStatus::Parsed
    };
    if let Some(slot) = slot {
        slot.store(source, tree);
    }
    status
}
