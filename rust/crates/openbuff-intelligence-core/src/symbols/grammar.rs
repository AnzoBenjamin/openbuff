use super::{queries, ParseStatus};
use std::{cell::RefCell, sync::OnceLock};
use tree_sitter::{Language, Parser, Query, Tree};
use tree_sitter_language::LanguageFn;

pub(super) struct Grammar {
    language: LanguageFn,
    source: &'static str,
    pub digest: &'static str,
    query: OnceLock<Result<Query, tree_sitter::QueryError>>,
}

thread_local! {
    // One reusable parser per indexing thread. Queries are immutable and shared
    // across workers, and only compiled when their language is first parsed.
    static PARSER: RefCell<Parser> = RefCell::new(Parser::new());
}

impl Grammar {
    pub fn parse(
        &self,
        source: &str,
        previous: Option<&Tree>,
    ) -> Result<(Tree, &Query), ParseStatus> {
        let language = Language::new(self.language);
        PARSER.with_borrow_mut(|parser| {
            parser
                .set_language(&language)
                .map_err(|_| ParseStatus::GrammarUnavailable)?;
            let query = self
                .query
                .get_or_init(|| Query::new(&language, self.source))
                .as_ref()
                .map_err(|_| ParseStatus::QueryUnavailable)?;
            let mut progress = |_: &tree_sitter::ParseState| {
                if crate::control::checkpoint().is_err() {
                    std::ops::ControlFlow::Break(())
                } else {
                    std::ops::ControlFlow::Continue(())
                }
            };
            let tree = parser.parse_with_options(
                &mut |offset, _| source.as_bytes().get(offset..).unwrap_or_default(),
                previous,
                Some(tree_sitter::ParseOptions::new().progress_callback(&mut progress)),
            );
            if tree.is_none() {
                parser.reset();
            }
            let tree = tree.ok_or(ParseStatus::ParseFailed)?;
            Ok((tree, query))
        })
    }
}

pub(super) fn lookup(id: &str) -> Option<&'static Grammar> {
    macro_rules! grammar {
        ($func:path, $query:ident, $id:literal) => {{
            static GRAMMAR: Grammar = Grammar {
                language: $func,
                source: queries::$query,
                digest: env!(concat!("GRAMMAR_", $id)),
                query: OnceLock::new(),
            };
            &GRAMMAR
        }};
    }
    Some(match id {
        "typescript" => grammar!(
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
            TYPESCRIPT,
            "typescript"
        ),
        "tsx" => grammar!(tree_sitter_typescript::LANGUAGE_TSX, TYPESCRIPT, "tsx"),
        "javascript" => grammar!(tree_sitter_javascript::LANGUAGE, JAVASCRIPT, "javascript"),
        "python" => grammar!(tree_sitter_python::LANGUAGE, PYTHON, "python"),
        "go" => grammar!(tree_sitter_go::LANGUAGE, GO, "go"),
        "rust" => grammar!(tree_sitter_rust::LANGUAGE, RUST, "rust"),
        "java" => grammar!(tree_sitter_java::LANGUAGE, JAVA, "java"),
        "c" => grammar!(tree_sitter_c::LANGUAGE, C, "c"),
        "cpp" => grammar!(tree_sitter_cpp::LANGUAGE, CPP, "cpp"),
        "csharp" => grammar!(tree_sitter_c_sharp::LANGUAGE, CSHARP, "csharp"),
        "ruby" => grammar!(tree_sitter_ruby::LANGUAGE, RUBY, "ruby"),
        "php" => grammar!(tree_sitter_php::LANGUAGE_PHP, PHP, "php"),
        "swift" => grammar!(tree_sitter_swift::LANGUAGE, SWIFT, "swift"),
        "kotlin" => grammar!(tree_sitter_kotlin_ng::LANGUAGE, KOTLIN, "kotlin"),
        "gdscript" => grammar!(tree_sitter_gdscript::LANGUAGE, GDSCRIPT, "gdscript"),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::symbols::SUPPORTED_CODE_LANGUAGES;

    #[test]
    fn every_pinned_query_compiles_and_is_reused() {
        for id in SUPPORTED_CODE_LANGUAGES.iter().copied().chain(["tsx"]) {
            let grammar = lookup(id).unwrap();
            let first = grammar
                .parse("", None)
                .unwrap_or_else(|e| panic!("{id}: {e:?}, {:?}", grammar.query.get()));
            let second = grammar.parse("", None).unwrap();
            assert!(std::ptr::eq(first.1, second.1));
        }
    }
}
