import { describe, expect, test } from 'bun:test'

import type { VerificationResult } from '@codebuff/common/types/toolchain-verification'
import { compareTwoRevisionResults, runTwoRevisionComparison, type RevisionIdentity } from '../two-revision-runner'

const identity = (id: string): RevisionIdentity => ({
  revisionId: id, manifestHash: id === 'base' ? 'a'.repeat(64) : 'b'.repeat(64),
  configurationDigest: 'config', environmentDigest: 'environment', platformId: 'linux-x64',
})
const result = (id: string): VerificationResult => ({
  schemaVersion: 1, resultId: id, planId: `plan-${id}`, adapterId: 'compiler', adapterVersion: '1',
  toolchainVersion: '1', projectRoot: '/repo', scope: 'core', inputManifestHash: identity(id).manifestHash,
  outcome: 'pass', freshness: 'fresh', claimKind: 'check', parserComplete: true,
  payload: { kind: 'diagnostics', items: [], truncated: false }, evidenceRefs: [],
})
const pair = () => ({ baseline: result('base'), candidate: result('candidate'), baselineIdentity: identity('base'), candidateIdentity: identity('candidate') })

describe('two-revision exact comparison basis', () => {
  test('requires both revision identities and all comparison settings', () => {
    expect(compareTwoRevisionResults(pair()).comparable).toBe(true)
    expect(compareTwoRevisionResults({ baseline: result('base'), candidate: result('candidate') }).comparable).toBe(false)
    for (const key of ['configurationDigest', 'environmentDigest', 'platformId'] as const) {
      for (const role of ['baselineIdentity', 'candidateIdentity'] as const) {
        const input = pair()
        input[role] = { ...input[role], [key]: undefined }
        expect(compareTwoRevisionResults(input).comparable).toBe(false)
      }
      const input = pair()
      input.candidateIdentity = { ...input.candidateIdentity, [key]: 'different' }
      expect(compareTwoRevisionResults(input).comparable).toBe(false)
    }
  })

  test('binds each result to its declared manifest and checkout', () => {
    for (const role of ['baseline', 'candidate'] as const) {
      const input = pair()
      input[role] = { ...input[role], inputManifestHash: 'c'.repeat(64) }
      expect(compareTwoRevisionResults(input).comparable).toBe(false)
    }
    const input = pair()
    input.candidate = { ...input.candidate, projectRoot: '/different-repo' }
    expect(compareTwoRevisionResults(input).comparable).toBe(false)
  })

  test('stale, unknown and uncompleted outcomes cannot establish a comparable repair', () => {
    for (const freshness of ['stale', 'unknown'] as const) {
      const input = pair()
      input.candidate = { ...input.candidate, freshness }
      expect(compareTwoRevisionResults(input).comparable).toBe(false)
    }
    for (const outcome of ['skip', 'unavailable', 'refused', 'cancelled', 'timeout', 'inconclusive'] as const) {
      const input = pair()
      input.candidate = { ...input.candidate, outcome }
      expect(compareTwoRevisionResults(input).comparable).toBe(false)
    }
  })

  test('the runner checks declared adapter/version/scope rather than comparing two equally wrong results', async () => {
    for (const overrides of [{ adapterId: 'wrong' }, { adapterVersion: 'wrong' }, { scope: 'wrong' }]) {
      const run = await runTwoRevisionComparison({
        adapterId: 'compiler', adapterVersion: '1', scope: 'core', baseline: identity('base'), candidate: identity('candidate'),
        executeRevision: async role => ({ ...result(role === 'baseline' ? 'base' : 'candidate'), ...overrides }),
      })
      expect(run.comparable).toBe(false)
    }
  })

  test('captures requested identities and recipe before asynchronous execution', async () => {
    const requestedBaseline = { ...identity('base') }
    const request = {
      adapterId: 'compiler', adapterVersion: '1', scope: 'core', baseline: requestedBaseline, candidate: { ...identity('candidate') },
      executeRevision: async (role: 'baseline' | 'candidate') => {
        if (role === 'baseline') {
          await Promise.resolve()
          requestedBaseline.manifestHash = 'unrequested'
          request.adapterId = 'unrequested'
          return { ...result('base'), inputManifestHash: 'unrequested' }
        }
        return result('candidate')
      },
    }
    const run = await runTwoRevisionComparison(request)
    expect(run.comparable).toBe(false)
  })

  test('candidate execution cannot rewrite independently returned baseline evidence', async () => {
    const returnedBaseline: VerificationResult = {
      ...result('base'), outcome: 'fail',
      payload: { kind: 'diagnostics', items: [{ file: 'lib.rs', line: 1, severity: 'error', message: 'original failure' }], truncated: false },
    }
    const run = await runTwoRevisionComparison({
      adapterId: 'compiler', adapterVersion: '1', scope: 'core', baseline: identity('base'), candidate: identity('candidate'),
      executeRevision: async role => {
        if (role === 'baseline') return returnedBaseline
        Object.assign(returnedBaseline, { outcome: 'pass' })
        if (returnedBaseline.payload.kind === 'diagnostics') (returnedBaseline.payload.items as unknown[]).length = 0
        return result('candidate')
      },
    })
    expect(run.comparable).toBe(true)
    expect(run.baseline.outcome).toBe('fail')
    expect(run.comparison.fixedErrors).toHaveLength(1)
  })

  test('malformed DTOs produce incomparable summaries instead of throwing', () => {
    for (const malformed of [null, {}, { ...result('candidate'), payload: null }]) {
      expect(compareTwoRevisionResults({ ...pair(), candidate: malformed as unknown as VerificationResult }).comparable).toBe(false)
      expect(compareTwoRevisionResults({ ...pair(), baseline: malformed as unknown as VerificationResult }).comparable).toBe(false)
    }
  })

  test('invalid request or invalid baseline cannot launch candidate execution', async () => {
    let calls = 0
    const executeRevision = async () => { calls++; return result('base') }
    await expect(runTwoRevisionComparison({
      adapterId: 'compiler', adapterVersion: '1', scope: 'core',
      baseline: { ...identity('base'), configurationDigest: undefined }, candidate: identity('candidate'), executeRevision,
    })).rejects.toThrow(/complete declared/)
    expect(calls).toBe(0)
    await expect(runTwoRevisionComparison({
      adapterId: 'compiler', adapterVersion: '1', scope: 'core', baseline: identity('base'), candidate: identity('candidate'),
      executeRevision: async () => { calls++; return null as unknown as VerificationResult },
    })).rejects.toThrow(/Baseline result invalid/)
    expect(calls).toBe(1)
  })

  test('cancellation during the candidate prevents a completed comparison', async () => {
    const controller = new AbortController()
    await expect(runTwoRevisionComparison({
      adapterId: 'compiler', adapterVersion: '1', scope: 'core', baseline: identity('base'), candidate: identity('candidate'), signal: controller.signal,
      executeRevision: async role => {
        if (role === 'candidate') controller.abort()
        return result(role === 'baseline' ? 'base' : 'candidate')
      },
    })).rejects.toThrow(/cancelled/)
  })
})
