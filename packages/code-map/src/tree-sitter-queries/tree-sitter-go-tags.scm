(
  (comment)*
  .
  (function_declaration
    name: (identifier) @identifier)
)

(
  (comment)*
  .
  (method_declaration
    name: (field_identifier) @identifier)
)

(type_spec
  name: (type_identifier) @identifier)

(type_identifier) @identifier

(call_expression
  function: [
    (identifier) @call.identifier
    (parenthesized_expression (identifier) @call.identifier)
    (selector_expression field: (field_identifier) @call.identifier)
    (parenthesized_expression (selector_expression field: (field_identifier) @call.identifier))
  ])

; P3-T5 AST import-capture tier: both single imports and block entries use
; import_spec in the shipped Go grammar. A literal is not a direct child of
; import_declaration; such a pattern prevents this entire query from loading.
(import_spec
  path: [(interpreted_string_literal) (raw_string_literal)] @import.specifier)
