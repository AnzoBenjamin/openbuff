import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  validateVerificationResult,
  type VerificationDiagnostic,
  type VerificationFreshness,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type StoredEvidenceRecord = Readonly<{
  schemaVersion: typeof TOOLCHAIN_VERIFICATION_SCHEMA_VERSION
  worktreeScope: string
  sessionId: string
  imported: boolean
  result: VerificationResult
  storedAt: string
}>

export type BaselineComparison = Readonly<{
  comparable: boolean
  reason?: string
  preExistingErrors: readonly VerificationDiagnostic[]
  newRegressions: readonly VerificationDiagnostic[]
  fixedErrors: readonly VerificationDiagnostic[]
}>

export type CandidateEvaluation = Readonly<{
  candidateId: string
  result: VerificationResult
  changedBytes: number
  /** Number of consecutive passing confirmations (for flake repeat-confirmation). */
  passConfirmations?: number
}>

export type RankedCandidatesResult = Readonly<{
  winner?: Readonly<{ candidateId: string; resultId: string; changedBytes: number }>
  ranked: readonly Readonly<{ candidateId: string; resultId: string; changedBytes: number }>[]
  rejected: readonly Readonly<{ candidateId: string; reason: string }>[]
}>

const diagKey = (d: VerificationDiagnostic) => `${d.file}:${d.line}:${d.code ?? ''}:${d.message}`

/**
 * TV-04 Private, worktree-scoped evidence store.
 * A result ID alone never grants access across worktrees or sessions, and imported artifacts
 * remain observations that can never mint native-run credit.
 */
export function createVerificationEvidenceStore(storageDir: string) {
  const filePath = (resultId: string) => {
    const safe = resultId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(storageDir, `${safe}.evidence.json`)
  }

  const save = (input: {
    worktreeScope: string
    sessionId: string
    result: VerificationResult
    imported?: boolean
    now?: string
  }): { ok: true; record: StoredEvidenceRecord } | { ok: false; reason: string } => {
    const valid = validateVerificationResult(input.result)
    if (!valid.ok) {
      return { ok: false, reason: valid.reason }
    }
    const normalizedResult: VerificationResult = input.imported
      ? Object.freeze({ ...input.result, claimKind: 'observation' })
      : input.result

    const record: StoredEvidenceRecord = Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      worktreeScope: input.worktreeScope,
      sessionId: input.sessionId,
      imported: Boolean(input.imported),
      result: normalizedResult,
      storedAt: input.now ?? new Date().toISOString(),
    })

    mkdirSync(storageDir, { recursive: true, mode: 0o700 })
    const target = filePath(input.result.resultId)
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`
    writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, target)
    return { ok: true, record }
  }

  const readAuthorized = (input: {
    resultId: string
    worktreeScope: string
    sessionId: string
    currentManifestHash?: string
    currentToolchainVersion?: string
  }):
    | { ok: true; record: StoredEvidenceRecord; effectiveFreshness: VerificationFreshness }
    | { ok: false; code: 'NOT_FOUND' | 'UNAUTHORIZED_SCOPE' | 'CORRUPT_RECORD'; reason: string } => {
    let raw: string
    try {
      raw = readFileSync(filePath(input.resultId), 'utf8')
    } catch {
      return { ok: false, code: 'NOT_FOUND', reason: `Evidence record "${input.resultId}" not found.` }
    }

    let parsed: Partial<StoredEvidenceRecord>
    try {
      parsed = JSON.parse(raw) as Partial<StoredEvidenceRecord>
    } catch {
      return { ok: false, code: 'CORRUPT_RECORD', reason: 'Evidence record JSON is unreadable.' }
    }

    if (
      parsed.schemaVersion !== TOOLCHAIN_VERIFICATION_SCHEMA_VERSION ||
      !parsed.result ||
      !validateVerificationResult(parsed.result).ok
    ) {
      return { ok: false, code: 'CORRUPT_RECORD', reason: 'Evidence record failed schema validation.' }
    }

    if (parsed.worktreeScope !== input.worktreeScope || parsed.sessionId !== input.sessionId) {
      return {
        ok: false,
        code: 'UNAUTHORIZED_SCOPE',
        reason: 'Evidence result ID alone does not grant cross-worktree or cross-session access.',
      }
    }

    const staleByManifest =
      input.currentManifestHash !== undefined &&
      parsed.result.inputManifestHash !== input.currentManifestHash
    const staleByToolchain =
      input.currentToolchainVersion !== undefined &&
      parsed.result.toolchainVersion !== input.currentToolchainVersion

    const effectiveFreshness: VerificationFreshness =
      staleByManifest || staleByToolchain ? 'stale' : parsed.result.freshness

    return {
      ok: true,
      record: Object.freeze(parsed as StoredEvidenceRecord),
      effectiveFreshness,
    }
  }

  return { save, readAuthorized }
}

/**
 * Compare candidate diagnostics against a same-scope baseline so pre-existing errors remain
 * visible while newly introduced regressions are distinguished cleanly.
 */
export function compareAgainstBaseline(
  baseline: VerificationResult,
  candidate: VerificationResult,
): BaselineComparison {
  if (
    baseline.adapterId !== candidate.adapterId ||
    baseline.scope !== candidate.scope ||
    baseline.toolchainVersion !== candidate.toolchainVersion
  ) {
    return {
      comparable: false,
      reason: 'Baseline and candidate differ in adapter, scope, or toolchain version.',
      preExistingErrors: [],
      newRegressions: [],
      fixedErrors: [],
    }
  }
  if (baseline.payload.kind !== 'diagnostics' || candidate.payload.kind !== 'diagnostics') {
    return {
      comparable: false,
      reason: 'Diagnostic baseline comparison requires diagnostics payloads on both sides.',
      preExistingErrors: [],
      newRegressions: [],
      fixedErrors: [],
    }
  }

  const baseErrors = baseline.payload.items.filter((d) => d.severity === 'error')
  const candErrors = candidate.payload.items.filter((d) => d.severity === 'error')
  const baseKeys = new Set(baseErrors.map(diagKey))
  const candKeys = new Set(candErrors.map(diagKey))

  return Object.freeze({
    comparable: true,
    preExistingErrors: Object.freeze(candErrors.filter((d) => baseKeys.has(diagKey(d)))),
    newRegressions: Object.freeze(candErrors.filter((d) => !baseKeys.has(diagKey(d)))),
    fixedErrors: Object.freeze(baseErrors.filter((d) => !candKeys.has(diagKey(d)))),
  })
}

/**
 * Filter ineligible candidates (invalid result, non-passing outcome, incomplete parse, stale,
 * or insufficient flake repeat-confirmations) and rank survivors by reviewable change size.
 */
export function rankVerificationCandidates(
  candidates: readonly CandidateEvaluation[],
  options: { expectedManifestHash: string; requiredConfirmations?: number },
): RankedCandidatesResult {
  const requiredConfirmations = Math.max(1, options.requiredConfirmations ?? 1)
  const eligible: { candidateId: string; resultId: string; changedBytes: number }[] = []
  const rejected: { candidateId: string; reason: string }[] = []

  for (const entry of candidates) {
    const valid = validateVerificationResult(entry.result)
    if (!valid.ok) {
      rejected.push({ candidateId: entry.candidateId, reason: valid.reason })
      continue
    }
    if (entry.result.inputManifestHash !== options.expectedManifestHash) {
      rejected.push({ candidateId: entry.candidateId, reason: 'Candidate input manifest hash is stale.' })
      continue
    }
    if (entry.result.freshness !== 'fresh') {
      rejected.push({ candidateId: entry.candidateId, reason: `Candidate freshness is "${entry.result.freshness}".` })
      continue
    }
    if (entry.result.outcome !== 'pass') {
      rejected.push({ candidateId: entry.candidateId, reason: `Verification outcome was "${entry.result.outcome}".` })
      continue
    }
    const confirmations = entry.passConfirmations ?? 1
    if (confirmations < requiredConfirmations) {
      rejected.push({
        candidateId: entry.candidateId,
        reason: `Flake repeat-confirmation incomplete (${confirmations}/${requiredConfirmations}).`,
      })
      continue
    }
    eligible.push({
      candidateId: entry.candidateId,
      resultId: entry.result.resultId,
      changedBytes: entry.changedBytes,
    })
  }

  eligible.sort((a, b) => a.changedBytes - b.changedBytes || a.candidateId.localeCompare(b.candidateId))
  const ranked = Object.freeze(eligible.map((e) => Object.freeze(e)))

  return Object.freeze({
    ...(ranked[0] ? { winner: ranked[0] } : {}),
    ranked,
    rejected: Object.freeze(rejected.map((r) => Object.freeze(r))),
  })
}
