import { normalizeGateFilePath } from './gate-paths'
import { hashGateSnapshotDetails, isAttestableSnapshotFingerprint } from './gate-fingerprint'

/**
 * Pure validation-failure parsing helpers extracted from `base2.ts`.
 *
 * These deterministically parse raw hook-failure strings (produced by
 * `collectHookFailures` in base2.ts) into structured
 * `{file, line, column, message, source}` records so the gate can spawn
 * a targeted editor repair instead of surfacing raw stderr for the model
 * to guess at.
 *
 * NOTE: equivalent inline copies of these helpers exist inside
 * `createBase2`'s `handleSteps` generator because that function is
 * serialized via `handleSteps.toString()` and reconstructed with
 * `new Function(...)`. Reconstructed functions lose their module
 * closure, so they cannot reference imports from this file. Keep the
 * two implementations in sync — `agents/__tests__/gate-repair-parity.test.ts`
 * enforces this.
 */

export type ParsedValidationFailure = {
  file: string
  line?: number
  column?: number
  message: string
  /** Hook name extracted from the `- {name} failed (exit N):` prefix, or 'unknown'. */
  source: string
  /** Stable content-derived identity for structured findings; legacy rows keep VF-N. */
  id?: string
  code?: string | null
  range?: ValidationDiagnosticRange
  sourceVersion?: string
  validationRoot?: string
  validationRootIdentity?: ValidationDiagnosticRootIdentity
  diagnosticSource?: string
  pathProvenance?: ValidationDiagnosticPathProvenance
  configuredCommand?: string
}

export type ValidationDiagnosticRootIdentity = {
  dev: string
  ino: string
}

export type ValidationDiagnosticPathProvenance = {
  version: 1
  basis: 'absolute-project' | 'host-cargo-json'
  sourceRoot: string
  rootIdentity: ValidationDiagnosticRootIdentity
}

export type ValidationDiagnosticPosition = {
  line: number
  column: number
}

export type ValidationDiagnosticRange = {
  start: ValidationDiagnosticPosition
  end: ValidationDiagnosticPosition
}

/**
 * The failed-hook projection retained by inspectHookEvidence. `diagnostics`
 * is deliberately unknown: the producer schema is not an authority boundary,
 * and direct/legacy tool-result callers can supply malformed values.
 */
export type StructuredValidationHookFailure = {
  hookName: string
  command: string
  hasStructuredDiagnostics: boolean
  diagnostics?: unknown
  validationRoot?: unknown
  validationRootIdentity?: unknown
  configuredCommand?: unknown
  failureText: string
}

export type StructuredValidationFailure = ParsedValidationFailure & {
  id: string
  code: string | null
  range: ValidationDiagnosticRange
  sourceVersion: string
  diagnosticSource: string
  pathProvenance: ValidationDiagnosticPathProvenance
  configuredCommand?: string
}

export type ResolvedValidationDiagnosticSource = {
  file: string
  sourceVersion: string
  validationRoot?: string
  pathProvenance: ValidationDiagnosticPathProvenance
}

function validDiagnosticPosition(value: unknown): value is ValidationDiagnosticPosition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const position = value as Record<string, unknown>
  return [position.line, position.column].every(
    (part) => typeof part === 'number' && Number.isSafeInteger(part) && part > 0,
  )
}

function validDiagnosticRange(value: unknown): value is ValidationDiagnosticRange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const range = value as Record<string, unknown>
  if (!validDiagnosticPosition(range.start) || !validDiagnosticPosition(range.end)) return false
  return range.end.line > range.start.line ||
    (range.end.line === range.start.line && range.end.column >= range.start.column)
}

function boundedDiagnosticText(value: unknown, maximum = 2_000): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
}

function validDiagnosticRootIdentity(value: unknown): value is ValidationDiagnosticRootIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const identity = value as Record<string, unknown>
  return typeof identity.dev === 'string' && /^\d{1,32}$/.test(identity.dev) &&
    typeof identity.ino === 'string' && /^\d{1,32}$/.test(identity.ino)
}

function validDiagnosticPathProvenance(value: unknown): value is ValidationDiagnosticPathProvenance {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const provenance = value as Record<string, unknown>
  const identity = provenance.rootIdentity
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false
  const rootIdentity = identity as Record<string, unknown>
  return provenance.version === 1 &&
    (provenance.basis === 'absolute-project' || provenance.basis === 'host-cargo-json') &&
    typeof provenance.sourceRoot === 'string' && provenance.sourceRoot.length <= 1_024 &&
    !/[\\:\u0000-\u001f\u007f]/.test(provenance.sourceRoot) &&
    provenance.sourceRoot.split('/').every(part => part !== '.' && part !== '..') &&
    typeof rootIdentity.dev === 'string' && /^\d{1,32}$/.test(rootIdentity.dev) &&
    typeof rootIdentity.ino === 'string' && /^\d{1,32}$/.test(rootIdentity.ino)
}

/**
 * Accept only an explicitly project-relative path derived from an absolute
 * diagnostic. A configured hook's launch directory is not a source-path base.
 * The observer both rejects unsafe/symlink escapes and binds the finding to
 * the currently admitted source bytes.
 */
export function resolveValidationDiagnosticSource(params: {
  file: unknown
  validationRoot?: unknown
  validationRootIdentity?: unknown
  pathProvenance?: unknown
  observeSourceVersion: (file: string) => string
}): ResolvedValidationDiagnosticSource | undefined {
  const { file, validationRoot, validationRootIdentity, pathProvenance, observeSourceVersion } = params
  if ((validationRoot !== undefined || validationRootIdentity !== undefined) &&
    !validDiagnosticRootIdentity(validationRootIdentity)) return undefined
  if (!boundedDiagnosticText(file, 1_024) || !validDiagnosticPathProvenance(pathProvenance)) return undefined
  let root: string | undefined
  if (validationRoot !== undefined) {
    if (!boundedDiagnosticText(validationRoot, 1_024) ||
      /[\\:\u0000-\u001f\u007f]/.test(validationRoot) ||
      validationRoot.split('/').some((part) => !part || part === '.' || part === '..')) return undefined
    root = validationRoot
  }
  const provenance = pathProvenance
  if (provenance.sourceRoot !== '') return undefined
  const normalized = normalizeGateFilePath(file)
  if (!normalized || normalized.length > 1_024 ||
    /[\u0000-\u001f:\\]/.test(normalized) ||
    normalized.split('/').some((part) => !part || part === '.' || part === '..')) return undefined
  if (file !== normalized) return undefined
  let sourceVersion: string
  try {
    sourceVersion = observeSourceVersion(normalized)
  } catch {
    return undefined
  }
  if (!/^sha256:[a-f0-9]{64}:\d+$/.test(sourceVersion)) return undefined
  return { file: normalized, sourceVersion, validationRoot: root, pathProvenance: provenance }
}

function structuredFindingId(finding: Omit<StructuredValidationFailure, 'id'>): string | undefined {
  const identity = JSON.stringify([
    'validation-finding-v2',
    finding.source,
    finding.configuredCommand ?? '',
    finding.validationRoot ?? '',
    finding.validationRootIdentity ?? null,
    finding.pathProvenance,
    finding.file,
    finding.range,
    finding.code,
    finding.message,
    finding.diagnosticSource,
  ])
  const digest = hashGateSnapshotDetails(identity)
  return isAttestableSnapshotFingerprint(digest) ? `VF-${digest.slice(3, 19)}` : undefined
}

/**
 * Convert only confirmed, error-severity structured records. Text parsing is
 * reserved for hooks with NO diagnostics property; malformed structured
 * payloads never fall back to clipped stdout/stderr.
 */
export function collectStructuredValidationFailures(
  hookFailures: readonly StructuredValidationHookFailure[],
  resolveSource: (file: unknown, validationRoot?: unknown, pathProvenance?: unknown, validationRootIdentity?: unknown) => ResolvedValidationDiagnosticSource | undefined,
): {
  findings: StructuredValidationFailure[]
  legacyFailures: string[]
  blockers: string[]
} {
  const findings: StructuredValidationFailure[] = []
  const legacyFailures: string[] = []
  const blockers: string[] = []
  for (const hook of hookFailures) {
    if (!hook.hasStructuredDiagnostics) {
      legacyFailures.push(hook.failureText)
      continue
    }
    if (!Array.isArray(hook.diagnostics) || hook.diagnostics.length > 200 ||
      !boundedDiagnosticText(hook.hookName, 256) || !boundedDiagnosticText(hook.command, 4_000) ||
      ((hook.validationRoot !== undefined || hook.validationRootIdentity !== undefined) && !validDiagnosticRootIdentity(hook.validationRootIdentity)) ||
      (hook.configuredCommand !== undefined && (typeof hook.configuredCommand !== 'string' || !/^[a-f0-9]{64}$/.test(hook.configuredCommand)))) {
      blockers.push(`Validation hook "${hook.hookName.slice(0, 256)}" supplied malformed structured diagnostics.`)
      continue
    }
    type Candidate = Omit<StructuredValidationFailure, 'id'> & { locationKey: string }
    const candidates = new Map<string, Candidate>()
    const conflictingKeys = new Set<string>()
    let malformed = 0
    let unusable = 0
    for (const value of hook.diagnostics) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        malformed++
        continue
      }
      const diagnostic = value as Record<string, unknown>
      const severity = diagnostic.severity
      if (!['error', 'warning', 'info', 'hint'].includes(String(severity)) ||
        typeof diagnostic.command !== 'string' || diagnostic.command !== hook.command ||
        !boundedDiagnosticText(diagnostic.message) || !boundedDiagnosticText(diagnostic.source, 256) ||
        !(diagnostic.code === null || boundedDiagnosticText(diagnostic.code, 256)) ||
        !(diagnostic.range === null || validDiagnosticRange(diagnostic.range))) {
        malformed++
        continue
      }
      if (severity !== 'error') continue
      if (diagnostic.range === null) {
        malformed++
        continue
      }
      const resolved = resolveSource(diagnostic.file, hook.validationRoot, diagnostic.pathProvenance, hook.validationRootIdentity)
      if (!resolved) {
        unusable++
        continue
      }
      const candidate: Candidate = {
        file: resolved.file,
        line: diagnostic.range.start.line,
        column: diagnostic.range.start.column,
        message: diagnostic.message,
        source: hook.hookName,
        code: diagnostic.code as string | null,
        range: diagnostic.range,
        sourceVersion: resolved.sourceVersion,
        diagnosticSource: diagnostic.source,
        pathProvenance: resolved.pathProvenance,
        ...(hook.configuredCommand ? { configuredCommand: hook.configuredCommand } : {}),
        ...(validDiagnosticRootIdentity(hook.validationRootIdentity) ? { validationRootIdentity: { dev: hook.validationRootIdentity.dev, ino: hook.validationRootIdentity.ino } } : {}),
        ...(resolved.validationRoot ? { validationRoot: resolved.validationRoot } : {}),
        locationKey: JSON.stringify([
          hook.hookName, hook.configuredCommand ?? hook.command, resolved.validationRoot ?? '', resolved.file, diagnostic.range,
          diagnostic.code, diagnostic.source,
        ]),
      }
      if (conflictingKeys.has(candidate.locationKey)) continue
      const previous = candidates.get(candidate.locationKey)
      if (!previous) {
        candidates.set(candidate.locationKey, candidate)
        continue
      }
      const previousIdentity = JSON.stringify({ ...previous, locationKey: undefined })
      const candidateIdentity = JSON.stringify({ ...candidate, locationKey: undefined })
      if (previousIdentity !== candidateIdentity) {
        conflictingKeys.add(candidate.locationKey)
        candidates.delete(candidate.locationKey)
        unusable++
      }
    }
    if (malformed > 0) {
      blockers.push(`Validation hook "${hook.hookName}" supplied ${malformed} malformed structured diagnostic record(s).`)
    }
    if (unusable > 0 || conflictingKeys.size > 0) {
      blockers.push(`Validation hook "${hook.hookName}" supplied unusable or conflicting diagnostic locations.`)
    }
    for (const candidate of candidates.values()) {
      if (conflictingKeys.has(candidate.locationKey)) continue
      const { locationKey: _locationKey, ...finding } = candidate
      const id = structuredFindingId(finding)
      if (!id) {
        blockers.push(`Validation hook "${hook.hookName}" could not establish stable diagnostic identities.`)
        continue
      }
      if (!findings.some((existing) => existing.id === id)) findings.push({ ...finding, id })
    }
  }
  return { findings, legacyFailures, blockers: Array.from(new Set(blockers)).slice(0, 20) }
}

/**
 * Parses raw hook-failure strings into structured file:line:column records.
 *
 * Each input string is expected to be in one of two forms:
 *   1. `- {hookName} failed (exit {code}):\n{stdout+stderr}` (from collectHookFailures)
 *   2. A raw errorMessage string (no prefix)
 *
 * Within each failure's body, diagnostic locations are extracted in order:
 *   - tsc:        `src/foo.ts(12,34): error TS2322: ...`
 *   - eslint/gcc: `/path/file.js:10:5: message`
 *   - generic:    `path:10: message` (no column)
 *
 * The first format that yields any matches wins per failure string (a single
 * hook's output is typically homogeneous). Failures with no parseable
 * file:line get an entry with `file: ''` so the caller can detect
 * unparseable output and fall back to raw stderr surfacing.
 *
 * Deduplicates by `file:line:column` within a single call.
 */
export function parseValidationFailures(
  failures: string[],
): ParsedValidationFailure[] {
  const out: ParsedValidationFailure[] = []
  const seen = new Set<string>()
  for (const raw of failures) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    let source = 'unknown'
    let body = raw
    const prefixMatch = raw.match(/^-\s+(\S+)\s+failed\s+\(exit\s+\d+\):\s*\n?/)
    if (prefixMatch) {
      source = prefixMatch[1]
      body = raw.slice(prefixMatch[0].length)
    }
    const parsed: ParsedValidationFailure[] = []
    // tsc: "file.ts(line,col): error TSxxxx: message"
    const tscRe = /^([^(]+)\((\d+),(\d+)\):\s*(error|warning)\s+(.+)$/gm
    let m: RegExpExecArray | null
    while ((m = tscRe.exec(body)) !== null) {
      parsed.push({
        file: m[1].trim(),
        line: parseInt(m[2], 10),
        column: parseInt(m[3], 10),
        message: `${m[4]}: ${m[5]}`.trim(),
        source,
      })
    }
    if (parsed.length === 0) {
      // eslint / gcc / rust: "file:line:col: message"
      const unixRe = /^(\S+?):(\d+):(\d+):\s*(.+)$/gm
      while ((m = unixRe.exec(body)) !== null) {
        parsed.push({
          file: m[1].trim(),
          line: parseInt(m[2], 10),
          column: parseInt(m[3], 10),
          message: m[4].trim(),
          source,
        })
      }
    }
    if (parsed.length === 0) {
      // generic: "file:line: message" (no column)
      const genericRe = /^(\S+?):(\d+):\s+(.+)$/gm
      while ((m = genericRe.exec(body)) !== null) {
        parsed.push({
          file: m[1].trim(),
          line: parseInt(m[2], 10),
          message: m[3].trim(),
          source,
        })
      }
    }
    if (parsed.length > 0) {
      for (const p of parsed) {
        const key = `${p.file}:${p.line ?? 0}:${p.column ?? 0}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push(p)
      }
    } else {
      const key = `::${source}:${body.slice(0, 80)}`
      if (!seen.has(key)) {
        seen.add(key)
        out.push({
          file: '',
          message: body.trim().slice(0, 500),
          source,
        })
      }
    }
  }
  return out
}

/**
 * Builds a self-contained repair prompt for the editor agent. The editor
 * does not inherit conversation history, so this prompt must include
 * everything needed to make a targeted fix: the failing file:line locations,
 * the error messages, and the pending files context.
 *
 * Grouped by file for easy scanning. Unparseable failures are included as
 * raw text at the end so the editor has maximum context.
 */
export function buildRepairEditorPrompt(
  parsed: ParsedValidationFailure[],
  pendingFiles: string[],
): string {
  const fileFailures = parsed.filter((p) => p.file.length > 0)
  const lines: string[] = [
    'Validation hooks failed after your edits. A deterministic failure parser extracted the specific failing locations below.',
    '',
    'For each failure, read the exact file and line, make the minimal targeted fix, then finish. Do not refactor or make unrelated changes. The gate will re-run validation automatically after your edits.',
    '',
  ]
  if (fileFailures.length > 0) {
    lines.push('Failing locations (file:line:column — message):')
    const byFile = new Map<string, ParsedValidationFailure[]>()
    for (const f of fileFailures) {
      const list = byFile.get(f.file) ?? []
      list.push(f)
      byFile.set(f.file, list)
    }
    for (const [file, fails] of byFile) {
      lines.push(`  ${file}:`)
      for (const f of fails) {
        const loc =
          f.line != null
            ? `${f.line}${f.column != null ? `:${f.column}` : ''}`
            : '?'
        lines.push(`    ${loc} — [${f.source}] ${f.message}`)
      }
    }
  } else {
    lines.push(
      'No specific file:line locations could be parsed from the failure output. Read the raw failures below and the pending files, then fix.',
    )
  }
  const unparsed = parsed.filter((p) => p.file.length === 0)
  if (unparsed.length > 0) {
    lines.push('')
    lines.push('Raw unparsed failures:')
    for (const u of unparsed) {
      lines.push(`  [${u.source}] ${u.message}`)
    }
  }
  if (pendingFiles.length > 0) {
    lines.push('')
    lines.push(`Pending changed files: ${pendingFiles.join(', ')}`)
  }
  return lines.join('\n')
}
