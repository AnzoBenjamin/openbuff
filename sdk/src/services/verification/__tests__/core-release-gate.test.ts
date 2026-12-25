import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION } from '@codebuff/common/types/toolchain-verification'

import {
  buildPilotReceipt,
  createProfileKillSwitch,
  evaluateCoreReleaseGate,
  verifyPilotReceiptIntegrity,
} from '../core-release-gate'
import { createVerificationIntelligenceBridge } from '../intelligence-learning-bridge'
import { createSqliteVerificationEvidenceStore } from '../sqlite-evidence-store'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makePassingResult(adapterId: string, resultId: string) {
  return Object.freeze({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId,
    planId: `plan-${adapterId}`,
    adapterId,
    adapterVersion: '1.0.0',
    toolchainVersion: '1.0.0',
    projectRoot: '/repo',
    scope: adapterId,
    inputManifestHash: 'a'.repeat(64),
    outcome: 'pass' as const,
    freshness: 'fresh' as const,
    claimKind: 'check' as const,
    parserComplete: true,
    payload: Object.freeze({
      kind: 'executed-cases' as const,
      requiredCases: 1,
      executedCases: 1,
      passedCases: 1,
      failedCases: 0,
      skippedCases: 0,
    }),
    evidenceRefs: Object.freeze([]),
  })
}

describe('TV-20b core release gate & reversible profile kill switch', () => {
  test('requires all 4 integrity-checked pilot receipts on target host plus learning round trip and parity', () => {
    const host = 'linux-x64'
    const r1 = buildPilotReceipt({
      profileId: 'rust-borrow-pilot',
      pilotId: 'TV-06',
      host,
      result: makePassingResult('rust-borrow-pilot', 'res-tv06'),
    })
    const r2 = buildPilotReceipt({
      profileId: 'ts-public-api-pilot',
      pilotId: 'TV-07',
      host,
      result: makePassingResult('ts-public-api-pilot', 'res-tv07'),
    })
    const r3 = buildPilotReceipt({
      profileId: 'hdl-vcd-pilot',
      pilotId: 'TV-08',
      host,
      result: makePassingResult('hdl-vcd-pilot', 'res-tv08'),
    })
    const r4 = buildPilotReceipt({
      profileId: 'polyglot-contract-pilot',
      pilotId: 'TV-08B',
      host,
      result: makePassingResult('polyglot-contract-pilot', 'res-tv08b'),
    })

    // Complete & valid -> ready
    const ready = evaluateCoreReleaseGate({
      host,
      receipts: [r1, r2, r3, r4],
      learningRoundTripVerified: true,
      parityVerified: true,
    })
    expect(ready.ready).toBe(true)
    expect(ready.satisfiedProfiles).toHaveLength(4)
    expect(ready.reasons).toHaveLength(0)

    // Missing one receipt -> blocked
    const missingOne = evaluateCoreReleaseGate({
      host,
      receipts: [r1, r2, r3],
      learningRoundTripVerified: true,
      parityVerified: true,
    })
    expect(missingOne.ready).toBe(false)
    expect(missingOne.missingOrFailedProfiles).toEqual(['polyglot-contract-pilot'])

    // Tampered receipt digest -> blocked
    const tampered = { ...r4, outcome: 'pass' as const, resultId: 'forged-id' }
    expect(verifyPilotReceiptIntegrity(tampered)).toBe(false)
    const tamperedEval = evaluateCoreReleaseGate({
      host,
      receipts: [r1, r2, r3, tampered],
      learningRoundTripVerified: true,
      parityVerified: true,
    })
    expect(tamperedEval.ready).toBe(false)
    expect(tamperedEval.reasons.some((r) => r.includes('Tampered'))).toBe(true)

    // Wrong host -> blocked
    const wrongHost = evaluateCoreReleaseGate({
      host: 'darwin-arm64',
      receipts: [r1, r2, r3, r4],
      learningRoundTripVerified: true,
      parityVerified: true,
    })
    expect(wrongHost.ready).toBe(false)
  })

  test('disabling one profile mid-run aborts active run safely, preserves retained evidence as historical data, and leaves unrelated profiles active', () => {
    const dir = makeTempDir('tv20b-kill-')
    const store = createSqliteVerificationEvidenceStore({ storageDir: dir })
    const bridge = createVerificationIntelligenceBridge({
      storageDir: path.join(dir, 'learning'),
    })
    const scope = { worktreeScope: '/repo', sessionId: 'sess-kill' }

    try {
      // Save historical evidence before disabling profile
      const res = makePassingResult('rust-borrow-pilot', 'hist-rust-1')
      expect(store.save({ scope, result: res }).ok).toBe(true)

      const killSwitch = createProfileKillSwitch()
      const rustSignal = killSwitch.createProfileAbortSignal('rust-borrow-pilot')
      const tsSignal = killSwitch.createProfileAbortSignal('ts-public-api-pilot')

      expect(rustSignal.aborted).toBe(false)
      expect(tsSignal.aborted).toBe(false)

      // Disable only rust-borrow-pilot mid-run
      killSwitch.disableProfile('rust-borrow-pilot', 'operator-rollback')

      expect(killSwitch.isProfileDisabled('rust-borrow-pilot')).toBe(true)
      expect(rustSignal.aborted).toBe(true)
      // Unrelated profile stays completely unaffected
      expect(killSwitch.isProfileDisabled('ts-public-api-pilot')).toBe(false)
      expect(tsSignal.aborted).toBe(false)

      // Retained evidence remains readable as historical data
      const historical = store.readAuthorized({ scope, resultId: 'hist-rust-1' })
      expect(historical.ok).toBe(true)
      if (historical.ok) {
        expect(historical.record.result.resultId).toBe('hist-rust-1')
      }

      // Re-enabling restores availability cleanly
      killSwitch.enableProfile('rust-borrow-pilot')
      expect(killSwitch.isProfileDisabled('rust-borrow-pilot')).toBe(false)
      expect(killSwitch.createProfileAbortSignal('rust-borrow-pilot').aborted).toBe(false)
    } finally {
      bridge.close()
      store.close()
    }
  })
})
