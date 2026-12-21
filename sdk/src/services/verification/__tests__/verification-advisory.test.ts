import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION, type VerificationResult } from '@codebuff/common/types/toolchain-verification'

import { captureAuthorizedVerificationAdvisory, consumeVerificationAdvisory } from '../verification-advisory'
import type { StoredEvidenceRecord } from '../evidence-and-ranking'

function record(projectRoot: string): StoredEvidenceRecord {
  const result: VerificationResult = {
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION, resultId: 'opaque-result', planId: 'plan',
    adapterId: 'rust-cargo', adapterVersion: '1', toolchainVersion: 'rustc fixture', projectRoot,
    scope: 'src/lib.rs', inputManifestHash: 'a'.repeat(64), outcome: 'pass', freshness: 'fresh',
    claimKind: 'observation', parserComplete: true,
    payload: { kind: 'diagnostics', items: [], truncated: false }, evidenceRefs: [],
  }
  return { schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION, worktreeScope: 'host-captured', sessionId: 'session-a', imported: true, result, storedAt: 'fixture' }
}

test('advisory handles are opaque, session-bound, root-identity-bound, and single-use', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'ob-advisory-'))
  const root = path.join(base, 'repo')
  const wrong = path.join(base, 'other')
  mkdirSync(root)
  mkdirSync(wrong)
  try {
    const reference = captureAuthorizedVerificationAdvisory(record(root))!
    expect(JSON.stringify(reference)).toBe('{}')
    expect(consumeVerificationAdvisory({ reference, projectRoot: root, sessionId: 'wrong-session' })).toBeUndefined()
    expect(consumeVerificationAdvisory({ reference, projectRoot: wrong, sessionId: 'session-a' })).toBeUndefined()
    expect(consumeVerificationAdvisory({ reference, projectRoot: root, sessionId: 'session-a' })).toEqual({ source: 'imported', outcome: 'pass', parserComplete: true })
    expect(consumeVerificationAdvisory({ reference, projectRoot: root, sessionId: 'session-a' })).toBeUndefined()
  } finally { rmSync(base, { recursive: true, force: true }) }
})

test('a replaced worktree root cannot consume an advisory captured for the old directory identity', () => {
  const base = mkdtempSync(path.join(tmpdir(), 'ob-advisory-replaced-'))
  const root = path.join(base, 'repo')
  mkdirSync(root)
  try {
    const reference = captureAuthorizedVerificationAdvisory(record(root))!
    renameSync(root, path.join(base, 'old-repo'))
    mkdirSync(root)
    expect(consumeVerificationAdvisory({ reference, projectRoot: root, sessionId: 'session-a' })).toBeUndefined()
  } finally { rmSync(base, { recursive: true, force: true }) }
})
