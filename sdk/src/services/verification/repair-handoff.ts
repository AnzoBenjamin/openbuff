import { createHash } from 'node:crypto'

import type { VerificationDiagnostic } from '@codebuff/common/types/toolchain-verification'

export type HookFailureInput = Readonly<{
  hookId: string
  status: 'failed' | 'refused' | 'stale' | 'unavailable'
  snapshotId: string
  expectedSnapshotId: string
  structuredDiagnostics?: readonly VerificationDiagnostic[]
  rawLog?: string
}>

export type RepairFinding = Readonly<{
  findingId: string
  hookId: string
  file: string
  line: number
  column?: number
  code?: string
  message: string
  source: 'structured' | 'legacy-text'
}>

export type RepairHandoffResult =
  | Readonly<{
      ok: true
      findings: readonly RepairFinding[]
      usedLegacyFallback: boolean
    }>
  | Readonly<{
      ok: false
      code: 'BLOCKED_NON_SOURCE_FAILURE' | 'STALE_SNAPSHOT'
      reason: string
    }>

const LEGACY_LINE_PATTERN = /^([^\s:][^:]*):(\d+)(?::(\d+))?:\s*(?:error|warning)?(?:\s*\[([^\]]+)\])?\s*:?\s*(.+)$/

function makeFindingId(hookId: string, file: string, line: number, code: string | undefined, message: string): string {
  return createHash('sha256')
    .update(`${hookId}\0${file}\0${line}\0${code ?? ''}\0${message}`)
    .digest('hex')
    .slice(0, 16)
}

/**
 * TV-05 First PR — Structured repair handoff.
 * Prefers structured diagnostics (file, range, code, hookId) from a confirmed failing hook on the
 * current snapshot, falls back to legacy text parsing only when structured diagnostics are absent,
 * and treats refused/stale/unavailable hook outcomes as blockers rather than editable source findings.
 */
export function buildStructuredRepairHandoff(input: HookFailureInput): RepairHandoffResult {
  if (input.snapshotId !== input.expectedSnapshotId || input.status === 'stale') {
    return {
      ok: false,
      code: 'STALE_SNAPSHOT',
      reason: `Hook "${input.hookId}" result is stale for the current snapshot; cannot hand off for edits.`,
    }
  }
  if (input.status === 'refused' || input.status === 'unavailable') {
    return {
      ok: false,
      code: 'BLOCKED_NON_SOURCE_FAILURE',
      reason: `Hook "${input.hookId}" reported "${input.status}"; this is a blocker, not a source finding.`,
    }
  }

  if (input.structuredDiagnostics && input.structuredDiagnostics.length > 0) {
    const findings = input.structuredDiagnostics.map((d) =>
      Object.freeze({
        findingId: makeFindingId(input.hookId, d.file, d.line, d.code, d.message),
        hookId: input.hookId,
        file: d.file,
        line: d.line,
        ...(d.column !== undefined ? { column: d.column } : {}),
        ...(d.code ? { code: d.code } : {}),
        message: d.message,
        source: 'structured' as const,
      }),
    )
    return { ok: true, findings: Object.freeze(findings), usedLegacyFallback: false }
  }

  // Legacy text parser compatibility fallback when structured diagnostics are absent.
  const legacyFindings: RepairFinding[] = []
  const lines = (input.rawLog ?? '').slice(0, 2000).split(/\r?\n/)
  for (const rawLine of lines) {
    const match = LEGACY_LINE_PATTERN.exec(rawLine.trim())
    if (!match) continue
    const [, file, lineStr, colStr, code, message] = match
    const line = Number(lineStr)
    const column = colStr ? Number(colStr) : undefined
    legacyFindings.push(
      Object.freeze({
        findingId: makeFindingId(input.hookId, file!, line, code, message!),
        hookId: input.hookId,
        file: file!,
        line,
        ...(column !== undefined ? { column } : {}),
        ...(code ? { code } : {}),
        message: message!,
        source: 'legacy-text' as const,
      }),
    )
  }

  return { ok: true, findings: Object.freeze(legacyFindings), usedLegacyFallback: true }
}
