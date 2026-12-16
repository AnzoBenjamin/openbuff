//! Path-neutral candidates for non-code formats. The caller admits commands
//! only for package manifests and GitHub workflow paths.
use super::{ExtractedCommand, ExtractedSymbol, ParseStatus, ParsedFileFacts};

pub(super) fn extract(content: &str, facts: &mut ParsedFileFacts) -> ParseStatus {
    match facts.language.as_str() {
        "json" => {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(content) {
                if let Some(scripts) = value.get("scripts").and_then(|s| s.as_object()) {
                    for (name, value) in scripts {
                        if let Some(command) = value.as_str() {
                            facts.commands.push(ExtractedCommand {
                                name: name.clone(),
                                command: command.into(),
                                source_kind: "package-script".into(),
                                line: 1,
                            });
                        }
                    }
                }
            }
            return ParseStatus::Builtin;
        }
        "markdown" | "toml" | "yaml" => {}
        _ => return ParseStatus::Unsupported,
    }
    for (index, line) in content.lines().enumerate() {
        let line_no = index as u32 + 1;
        let trimmed = line.trim();
        if trimmed.starts_with('#') {
            let name = trimmed.trim_start_matches('#').trim();
            if name.is_empty() {
                continue;
            }
            if facts.language == "markdown" {
                facts.headings.push(name.into());
                facts.symbols.push(ExtractedSymbol {
                    name: name.into(),
                    kind: "heading".into(),
                    qualified_owner: String::new(),
                    signature: trimmed.into(),
                    start_line: line_no,
                    end_line: line_no,
                    exported: true,
                });
            } else {
                facts.comments.push(name.into());
            }
        } else if facts.language == "yaml" {
            if let Some(rest) = trimmed
                .strip_prefix("run:")
                .or_else(|| trimmed.strip_prefix("- run:"))
            {
                let command = rest.trim();
                if !matches!(command, "" | "|" | ">") {
                    facts.commands.push(ExtractedCommand {
                        name: format!("workflow:L{line_no}"),
                        command: command.to_owned(),
                        source_kind: "ci-workflow".into(),
                        line: line_no,
                    });
                }
            }
        }
    }
    ParseStatus::Builtin
}
