import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type CargoCompilerBasis = Readonly<{
  packageId: string
  manifestRelativePath: string
  targets: readonly Readonly<{
    name: string
    /** Canonical project-relative path in inputRoot, not in the writable target directory. */
    srcPath: string
    kind: readonly string[]
    crateTypes: readonly string[]
    test: boolean
  }>[]
  /** The selected, resolved feature closure, including `default` when enabled. */
  features: readonly string[]
  inputRoot: string
  targetDirectory: string
  toolchainVersion: string
}>

type DecodeInput = Readonly<{
  planId: string
  projectRoot: string
  scope: string
  inputManifestHash: string
  stdout: string
  stderr: string
  exitCode: number | null
  basis: CargoCompilerBasis
}>
type JsonObject = Record<string, unknown>

const MAX_BYTES = 1024 * 1024
const MAX_LINE_BYTES = 256 * 1024
const MAX_LINES = 1024
const MAX_ITEMS = 256
const MAX_DEPTH = 32
const UNKNOWN_FILE = '<unknown>'

function requireCondition(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason)
}

function object(value: unknown, required: readonly string[], optional: readonly string[] = []): JsonObject {
  requireCondition(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected a native Cargo object.')
  const result = value as JsonObject
  requireCondition(required.every((key) => Object.hasOwn(result, key)) &&
    Object.keys(result).every((key) => required.includes(key) || optional.includes(key)), 'Missing or unsupported native Cargo fields.')
  return result
}

function array(value: unknown): unknown[] {
  requireCondition(Array.isArray(value) && value.length <= MAX_ITEMS, 'Cargo item budget exceeded or invalid array.')
  return value
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !/[\x00-\x1f\x7f]/.test(value)
}

function strings(value: unknown): string[] {
  const items = array(value)
  requireCondition(items.every(text) && new Set(items).size === items.length, 'Invalid or duplicate Cargo strings.')
  return items as string[]
}

function same(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function relativePath(value: unknown): value is string {
  return text(value) && !path.posix.isAbsolute(value) && !/[\\:<>]/.test(value) &&
    value.split('/').every((part) => part !== '' && part !== '.' && part !== '..')
}

function absolutePath(value: unknown): value is string {
  return text(value) && path.posix.isAbsolute(value) && !/[\\:<>]/.test(value) && path.posix.normalize(value) === value &&
    (value === '/' || !value.endsWith('/'))
}

function inside(root: string, value: string): boolean {
  return value.startsWith(root === '/' ? '/' : `${root}/`) && value !== root
}

/** Reject depth and duplicate keys before parsing; never truncate an otherwise passing prefix. */
function parseLine(line: string): JsonObject {
  const stack: (Set<string> | null)[] = []
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      const start = i++
      for (; i < line.length; i++) {
        if (line[i] === '\\') i++
        else if (line[i] === '"') break
      }
      let next = i + 1
      while (/\s/.test(line[next] ?? '') && next < line.length) next++
      if (line[next] === ':') {
        const keys = stack[stack.length - 1]
        const key: unknown = JSON.parse(line.slice(start, i + 1))
        requireCondition(keys instanceof Set && typeof key === 'string' && !keys.has(key), 'Duplicate or invalid Cargo JSON key.')
        keys.add(key)
        requireCondition(keys.size <= MAX_ITEMS, 'Cargo JSON field budget exceeded.')
      }
    } else if (ch === '{' || ch === '[') {
      stack.push(ch === '{' ? new Set() : null)
      requireCondition(stack.length <= MAX_DEPTH, 'Cargo JSON depth budget exceeded.')
    } else if (ch === '}' || ch === ']') stack.pop()
  }
  const parsed: unknown = JSON.parse(line)
  const pending: unknown[] = [parsed]
  let nodes = 0
  while (pending.length) {
    const value = pending.pop()
    requireCondition(++nodes <= 32768, 'Cargo JSON node budget exceeded.')
    if (Array.isArray(value)) pending.push(...array(value))
    else if (value !== null && typeof value === 'object') pending.push(...Object.values(value))
    else if (typeof value === 'number') requireCondition(Number.isFinite(value), 'Invalid Cargo JSON number.')
  }
  requireCondition(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), 'Expected a Cargo JSON record.')
  return parsed as JsonObject
}

function prepareBasis(basis: CargoCompilerBasis) {
  object(basis, ['packageId', 'manifestRelativePath', 'targets', 'features', 'inputRoot', 'targetDirectory', 'toolchainVersion'])
  requireCondition(text(basis.packageId) && text(basis.toolchainVersion), 'Invalid Cargo compiler identity.')
  requireCondition(absolutePath(basis.inputRoot) && absolutePath(basis.targetDirectory) &&
    basis.inputRoot !== basis.targetDirectory && !inside(basis.inputRoot, basis.targetDirectory) &&
    !inside(basis.targetDirectory, basis.inputRoot), 'Cargo input and scratch target roots must be canonical and separate.')
  requireCondition(relativePath(basis.manifestRelativePath) && path.posix.basename(basis.manifestRelativePath) === 'Cargo.toml', 'Invalid Cargo manifest relative path.')
  const features = [...strings(basis.features)].sort()
  const targets = new Map<string, CargoCompilerBasis['targets'][number]>()
  const expected = new Set<string>()
  let libraries = 0
  for (const value of array(basis.targets)) {
    const target = object(value, ['name', 'srcPath', 'kind', 'crateTypes', 'test'])
    requireCondition(text(target.name) && relativePath(target.srcPath) && typeof target.test === 'boolean', 'Invalid expected Cargo target.')
    const kind = strings(target.kind)
    const crateTypes = strings(target.crateTypes)
    const library = same(kind, ['lib']) && same(crateTypes, ['lib'])
    requireCondition(library || (same(kind, ['test']) && same(crateTypes, ['bin'])), 'Only library and integration-test compilation is supported.')
    if (library) libraries++
    const key = JSON.stringify([target.name, target.srcPath, kind, crateTypes])
    requireCondition(!targets.has(key), 'Duplicate expected Cargo target.')
    targets.set(key, value as CargoCompilerBasis['targets'][number])
    if (library) expected.add(`${key}:false`)
    if (target.test) expected.add(`${key}:true`)
  }
  requireCondition(libraries === 1 && expected.size > 0 && expected.size <= MAX_ITEMS, 'Cargo coverage requires exactly one library and a bounded target set.')
  return { features, targets, expected, manifest: path.posix.join(basis.inputRoot, basis.manifestRelativePath) }
}

type PreparedBasis = ReturnType<typeof prepareBasis>

function targetKey(value: unknown, basis: CargoCompilerBasis, prepared: PreparedBasis): string {
  const target = object(value, ['name', 'src_path', 'kind', 'crate_types', 'edition', 'doc', 'doctest', 'test'])
  requireCondition(text(target.name) && absolutePath(target.src_path) && inside(basis.inputRoot, target.src_path) &&
    ['2015', '2018', '2021', '2024'].includes(String(target.edition)) && typeof target.edition === 'string' &&
    typeof target.doc === 'boolean' && typeof target.doctest === 'boolean' && typeof target.test === 'boolean', 'Invalid native Cargo target fields.')
  const key = JSON.stringify([target.name, path.posix.relative(basis.inputRoot, target.src_path), strings(target.kind), strings(target.crate_types)])
  const expected = prepared.targets.get(key)
  requireCondition(expected && target.test === expected.test, 'Foreign Cargo target or target flags.')
  return key
}

function identity(record: JsonObject, basis: CargoCompilerBasis, prepared: PreparedBasis): string {
  requireCondition(record.package_id === basis.packageId && record.manifest_path === prepared.manifest, 'Foreign Cargo package or manifest.')
  return targetKey(record.target, basis, prepared)
}

function artifactKey(record: JsonObject, basis: CargoCompilerBasis, prepared: PreparedBasis): string {
  object(record, ['reason', 'package_id', 'manifest_path', 'target', 'profile', 'features', 'filenames', 'executable', 'fresh'])
  const key = identity(record, basis, prepared)
  const profile = object(record.profile, ['opt_level', 'debuginfo', 'debug_assertions', 'overflow_checks', 'test'])
  requireCondition(typeof profile.opt_level === 'string' && ['0', '1', '2', '3', 's', 'z'].includes(profile.opt_level) &&
    (profile.debuginfo === null || [0, 1, 2, 'none', 'line-directives-only', 'line-tables-only', 'limited', 'full'].includes(profile.debuginfo as string | number)) &&
    typeof profile.debug_assertions === 'boolean' && typeof profile.overflow_checks === 'boolean' && typeof profile.test === 'boolean' &&
    typeof record.fresh === 'boolean', 'Invalid Cargo artifact profile or freshness.')
  requireCondition(same(strings(record.features), prepared.features), 'Cargo artifact resolved features differ from the selected closure.')
  for (const filename of [...strings(record.filenames), ...(record.executable === null ? [] : [record.executable])]) {
    requireCondition(absolutePath(filename) && inside(basis.targetDirectory, filename), 'Cargo artifact path is outside the scratch target directory.')
  }
  const coverageKey = `${key}:${profile.test}`
  requireCondition(prepared.expected.has(coverageKey), 'Unexpected Cargo target test profile.')
  return coverageKey
}

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function nullableString(value: unknown): boolean {
  return value === null || typeof value === 'string'
}

function validateSpan(value: unknown): JsonObject {
  const span = object(value, ['file_name', 'byte_start', 'byte_end', 'line_start', 'line_end', 'column_start', 'column_end',
    'is_primary', 'text', 'label', 'suggested_replacement', 'suggestion_applicability', 'expansion'])
  requireCondition(typeof span.file_name === 'string' && integer(span.byte_start) && integer(span.byte_end) && span.byte_end >= span.byte_start &&
    integer(span.line_start, 1) && integer(span.line_end, 1) && span.line_end >= span.line_start &&
    integer(span.column_start, 1) && integer(span.column_end, 1) && typeof span.is_primary === 'boolean' &&
    nullableString(span.label) && nullableString(span.suggested_replacement) &&
    (span.suggestion_applicability === null || (typeof span.suggestion_applicability === 'string' &&
      ['MachineApplicable', 'MaybeIncorrect', 'HasPlaceholders', 'Unspecified'].includes(span.suggestion_applicability))), 'Invalid rustc diagnostic span.')
  for (const value of array(span.text)) {
    const line = object(value, ['text', 'highlight_start', 'highlight_end'])
    requireCondition(typeof line.text === 'string' && integer(line.highlight_start, 1) && integer(line.highlight_end, 1) && line.highlight_end >= line.highlight_start, 'Invalid rustc source highlight.')
  }
  if (span.expansion !== null) {
    const expansion = object(span.expansion, ['span', 'macro_decl_name', 'def_site_span'])
    requireCondition(typeof expansion.macro_decl_name === 'string', 'Invalid rustc macro expansion.')
    validateSpan(expansion.span)
    if (expansion.def_site_span !== null) validateSpan(expansion.def_site_span)
  }
  return span
}

function validateMessage(value: unknown): { message: JsonObject; hasError: boolean } {
  const message = object(value, ['message', 'code', 'level', 'spans', 'children', 'rendered'], ['$message_type'])
  requireCondition(typeof message.message === 'string' && nullableString(message.rendered) &&
    typeof message.level === 'string' && ['error', 'warning', 'note', 'help', 'failure-note', 'ice'].includes(message.level) &&
    (message.$message_type === undefined || message.$message_type === 'diagnostic'), 'Invalid rustc diagnostic message.')
  if (message.code !== null) {
    const code = object(message.code, ['code', 'explanation'])
    requireCondition(text(code.code) && nullableString(code.explanation), 'Invalid rustc diagnostic code.')
  }
  for (const span of array(message.spans)) validateSpan(span)
  let hasError = message.level === 'error' || message.level === 'ice'
  for (const child of array(message.children)) hasError = validateMessage(child).hasError || hasError
  return { message, hasError }
}

function diagnostic(record: JsonObject, basis: CargoCompilerBasis, prepared: PreparedBasis) {
  object(record, ['reason', 'package_id', 'manifest_path', 'target', 'message'])
  identity(record, basis, prepared)
  const { message, hasError } = validateMessage(record.message)
  const primary = (message.spans as JsonObject[]).find((span) => span.is_primary === true)
  const file = primary?.file_name
  let relative: string | undefined
  if (relativePath(file)) relative = file
  else if (absolutePath(file) && inside(basis.inputRoot, file)) relative = path.posix.relative(basis.inputRoot, file)
  const item: VerificationDiagnostic = Object.freeze({
    file: relative ?? UNKNOWN_FILE,
    line: relative ? primary!.line_start as number : 1,
    ...(relative ? { column: primary!.column_start as number } : {}),
    ...(message.code !== null ? { code: (message.code as JsonObject).code as string } : {}),
    severity: hasError ? 'error' : message.level === 'warning' ? 'warning' : 'info',
    message: message.message as string,
  })
  return { item, hasError }
}

/**
 * Decode only the native stdout of the host-fixed `cargo check --lib --tests` recipe.
 * This pure candidate decoder establishes neither qualified execution, source provenance,
 * freshness, test execution nor canonical authority. The host must separately admit output
 * completeness, wait status, cancellation, cleanup and frozen execution/input identities.
 * stderr (including Cargo progress and any forged JSON) is never parsed as compiler output.
 */
export function decodeCargoCompilerOutput(input: DecodeInput): VerificationResult {
  const diagnostics: VerificationDiagnostic[] = []
  const seen = new Set<string>()
  let prepared: PreparedBasis | undefined
  let terminal: boolean | undefined
  let hasError = false
  let invalid: string | undefined
  let parserComplete = false
  const knownExit = integer(input.exitCode)
  try {
    prepared = prepareBasis(input.basis)
    requireCondition(typeof input.stdout === 'string' && typeof input.stderr === 'string' &&
      Buffer.byteLength(input.stdout, 'utf8') <= MAX_BYTES && Buffer.byteLength(input.stderr, 'utf8') <= MAX_BYTES, 'Cargo output byte budget exceeded.')
    const lines = input.stdout.split('\n')
    requireCondition(lines.length <= MAX_LINES, 'Cargo stdout line budget exceeded.')
    let records = 0
    for (const line of lines) {
      requireCondition(Buffer.byteLength(line, 'utf8') <= MAX_LINE_BYTES, 'Cargo JSON line byte budget exceeded.')
      if (/^[ \t\r]*$/.test(line)) continue
      requireCondition(terminal === undefined, 'Cargo build-finished must be the last nonempty stdout line.')
      requireCondition(++records <= MAX_ITEMS, 'Cargo stdout record budget exceeded.')
      const record = parseLine(line)
      if (record.reason === 'compiler-artifact') {
        const key = artifactKey(record, input.basis, prepared)
        requireCondition(!seen.has(key), 'Duplicate Cargo target/test-profile artifact.')
        seen.add(key)
      } else if (record.reason === 'compiler-message') {
        const decoded = diagnostic(record, input.basis, prepared)
        diagnostics.push(decoded.item)
        hasError = decoded.hasError || hasError
      } else if (record.reason === 'build-finished') {
        object(record, ['reason', 'success'])
        requireCondition(typeof record.success === 'boolean', 'Invalid Cargo build-finished success flag.')
        terminal = record.success
      } else throw new Error('Unsupported Cargo stdout reason; only compiler records are admitted.')
    }
    requireCondition(knownExit, 'Cargo process exit status is unknown.')
    requireCondition(terminal !== undefined, 'Missing terminal Cargo build-finished record.')
    requireCondition(terminal === (input.exitCode === 0 && !hasError), 'Cargo build-finished conflicts with exit status or compiler errors.')
    requireCondition(!terminal || seen.size === prepared.expected.size, 'Cargo compiler target/test-profile coverage is incomplete.')
    parserComplete = true
  } catch (error) {
    invalid = error instanceof Error ? error.message : 'Malformed Cargo compiler output.'
  }
  // A tool's exit failure alone (including child launch denial) is not a
  // source counterexample. Only attributable compiler error records establish it.
  const outcome = hasError ? 'fail' : parserComplete && terminal === true ? 'pass' : 'inconclusive'
  return Object.freeze({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: `${input.planId}:cargo-compiler-output`, planId: input.planId,
    adapterId: 'rust-cargo-compiler', adapterVersion: '1',
    toolchainVersion: text(input.basis?.toolchainVersion) ? input.basis.toolchainVersion : 'unknown', projectRoot: input.projectRoot,
    scope: input.scope, inputManifestHash: input.inputManifestHash,
    outcome, freshness: 'unknown', claimKind: outcome === 'pass' && parserComplete ? 'check' : 'observation', parserComplete,
    payload: Object.freeze({ kind: 'diagnostics', items: Object.freeze(diagnostics), truncated: false }),
    evidenceRefs: Object.freeze([]),
    coverage: Object.freeze({
      requiredClaims: prepared?.expected.size ?? 0, satisfiedClaims: seen.size,
      blockedReasons: Object.freeze(invalid ? [invalid] : []),
      incompleteBranches: Object.freeze(prepared ? [...prepared.expected].filter((key) => !seen.has(key)) : []),
    }),
    notice: `Cargo compiler-only candidate; does not establish test execution, freshness or canonical authority.${invalid ? ` ${invalid}` : ''}${!hasError && terminal === false ? ' Tool failure has no attributable source counterexample.' : ''}`,
  })
}
