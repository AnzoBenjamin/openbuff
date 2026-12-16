//! Native query capture extensions. The Kotlin NG grammar uses `identifier`
//! instead of the `simple_identifier` and `type_identifier` of the WASM build.

macro_rules! tags {
    ($name:literal, $extra:literal) => {
        concat!(
            include_str!(concat!(
                "../../../../../packages/code-map/src/tree-sitter-queries/tree-sitter-",
                $name,
                "-tags.scm"
            )),
            "\n",
            $extra
        )
    };
}

pub const TYPESCRIPT: &str = tags!(
    "typescript",
    r#"
    (variable_declarator name: (identifier) @identifier)
    (generator_function_declaration name: (identifier) @identifier)
    (function_signature name: (identifier) @identifier)
    (abstract_class_declaration name: (type_identifier) @identifier)
    (method_signature name: (property_identifier) @identifier)
    (abstract_method_signature name: (property_identifier) @identifier)
    (method_definition name: (private_property_identifier) @identifier)
    (type_alias_declaration name: (type_identifier) @identifier)
    (enum_declaration name: (identifier) @identifier)
    (internal_module name: (identifier) @identifier)
    (import_require_clause source: (string) @import.specifier)
    [(identifier) (type_identifier) (property_identifier) (shorthand_property_identifier)] @reference
    (comment) @comment
"#
);

pub const JAVASCRIPT: &str = tags!(
    "javascript",
    r#"
    (variable_declarator name: (identifier) @identifier)
    (generator_function_declaration name: (identifier) @identifier)
    (method_definition name: (private_property_identifier) @identifier)
    [(identifier) (property_identifier) (shorthand_property_identifier)] @reference
    (comment) @comment
"#
);

pub const PYTHON: &str = tags!(
    "python",
    r#"
    (identifier) @reference
    (comment) @comment
"#
);

pub const GO: &str = tags!(
    "go",
    r#"
    (const_spec name: (identifier) @identifier)
    (var_spec name: (identifier) @identifier)
    (method_elem name: (field_identifier) @identifier)
    [(identifier) (field_identifier) (type_identifier)] @reference
    (comment) @comment
"#
);

pub const RUST: &str = tags!(
    "rust",
    r#"
    (function_signature_item name: (identifier) @identifier)
    [(identifier) (type_identifier) (field_identifier)] @reference
    [(line_comment) (block_comment)] @comment
"#
);

pub const JAVA: &str = tags!(
    "java",
    r#"
    (record_declaration name: (identifier) @identifier)
    (enum_declaration name: (identifier) @identifier)
    (constructor_declaration name: (identifier) @identifier)
    (import_declaration [(identifier) (scoped_identifier)] @import.specifier)
    [(identifier) (type_identifier)] @reference
    [(line_comment) (block_comment)] @comment
"#
);

pub const C: &str = tags!(
    "c",
    r#"
    (preproc_include path: [(string_literal) (system_lib_string)] @import.specifier)
    [(identifier) (type_identifier) (field_identifier)] @reference
    (comment) @comment
"#
);

pub const CPP: &str = tags!(
    "cpp",
    r#"
    (namespace_definition name: (namespace_identifier) @identifier)
    (preproc_include path: [(string_literal) (system_lib_string)] @import.specifier)
    [(identifier) (type_identifier) (field_identifier)] @reference
    (comment) @comment
"#
);

pub const CSHARP: &str = tags!(
    "c_sharp",
    r#"
    (enum_declaration name: (identifier) @identifier)
    (struct_declaration name: (identifier) @identifier)
    (record_declaration name: (identifier) @identifier)
    (constructor_declaration name: (identifier) @identifier)
    (using_directive (_) @import.specifier .)
    (identifier) @reference
    (comment) @comment
"#
);

pub const RUBY: &str = tags!(
    "ruby",
    r#"
    (call method: (identifier) arguments: (argument_list (string))) @import.call
    (comment) @comment
"#
);

pub const PHP: &str = tags!(
    "php",
    r#"
    (trait_declaration name: (name) @identifier)
    (namespace_use_clause . [(qualified_name) (name)] @import.specifier)
    (name) @reference
    (comment) @comment
"#
);

pub const SWIFT: &str = tags!(
    "swift",
    r#"
    (import_declaration (identifier) @import.specifier)
    [(simple_identifier) (type_identifier)] @reference
    [(comment) (multiline_comment)] @comment
"#
);

pub const KOTLIN: &str = r#"
    (function_declaration name: (identifier) @identifier)
    (class_declaration name: (identifier) @identifier)
    (object_declaration name: (identifier) @identifier)
    (import (qualified_identifier) @import.specifier)
    (identifier) @reference
    [(line_comment) (block_comment)] @comment
"#;

pub const GDSCRIPT: &str = tags!(
    "gdscript",
    r#"
    (extends_statement [(type) (string)] @import.specifier)
    (identifier) @reference
    (comment) @comment
"#
);
