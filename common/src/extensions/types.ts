/**
 * Shared registry types for skills and MCP servers.
 *
 * Step 1 of the extensions work: describes what was discovered, where it came
 * from, and what it overrode. Nothing here changes load behavior.
 */

export type ExtensionKind = 'skill' | 'mcp'

/**
 * Ordered lowest → highest precedence. Matches the current loaders:
 * skills: ~/.claude, ~/.agents (global) → {cwd}/.claude, {cwd}/.agents (project)
 * mcp: ~/.agents (global) → ../.agents (parent) → .agents (project)
 * 'client' and 'agent' are reserved for peer/template-supplied MCP servers.
 */
export const EXTENSION_SCOPES = [
  'global',
  'parent',
  'project',
  'client',
  'agent',
] as const
export type ExtensionScope = (typeof EXTENSION_SCOPES)[number]

export type DiagnosticSeverity = 'error' | 'warning' | 'info'

export type DiagnosticCode =
  | 'read_failed'
  | 'invalid_frontmatter'
  | 'invalid_schema'
  | 'name_mismatch'
  | 'invalid_name'
  | 'invalid_json'
  | 'shadowed'
  | 'grant_needed'

export type ExtensionDiagnostic = {
  code: DiagnosticCode
  severity: DiagnosticSeverity
  message: string
  sourcePath: string
  /** Entry id when the problem belongs to a named extension. */
  id?: string
}

export type ExtensionStatus = 'loaded' | 'invalid' | 'shadowed'

export type ExtensionCandidate<TValue> = {
  kind: ExtensionKind
  id: string
  scope: ExtensionScope
  sourcePath: string
  /** Position in the loader's search order; later wins. */
  order: number
  value: TValue
}

export type ExtensionEntry<TValue> = ExtensionCandidate<TValue> & {
  /** Always true in step 1; driven by extensions.json in step 2. */
  enabled: boolean
  status: ExtensionStatus
  /** Lower-precedence candidates with the same id, highest first. */
  shadows: ExtensionCandidate<TValue>[]
  diagnostics: ExtensionDiagnostic[]
}

export type ExtensionRegistrySnapshot<TValue> = {
  kind: ExtensionKind
  entries: ExtensionEntry<TValue>[]
  /** Problems not tied to a surviving entry (unreadable file, bad JSON, …). */
  diagnostics: ExtensionDiagnostic[]
}
