import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  createVerificationAdapterRegistry,
  type VerificationAdapter,
} from '../adapter-registry'
import { buildStructuredRepairHandoff } from '../repair-handoff'
import {
  createToolchainVerificationService,
  projectVerificationToWorkspaceSummary,
} from '../verification-service'

const tempDirs: string[] = []
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('TV-05 structured repair handoff and unified verification service', () => {
  test('prefers structured hook diagnostics over clipped logs, preserves legacy fallback, and blocks stale/refused hooks', () => {
    const structured = buildStructuredRepairHandoff({
      hookId: 'typecheck', status: 'failed', snapshotId: 'snap-1', expectedSnapshotId: 'snap-1',
      structuredDiagnostics: [{ file: 'src/app.ts', line: 42, column: 7, code: 'TS2322', severity: 'error', message: 'Type mismatch' }],
      rawLog: 'clipped output without file path...',
    })
    expect(structured.ok).toBe(true)
    if (structured.ok) {
      expect(structured.usedLegacyFallback).toBe(false)
      expect(structured.findings[0]).toMatchObject({ hookId: 'typecheck', file: 'src/app.ts', line: 42, code: 'TS2322', source: 'structured' })
    }

    const legacy = buildStructuredRepairHandoff({
      hookId: 'lint', status: 'failed', snapshotId: 'snap-1', expectedSnapshotId: 'snap-1',
      rawLog: 'src/util.ts:15:3: error [no-unused]: Unused variable',
    })
    expect(legacy.ok).toBe(true)
    if (legacy.ok) {
      expect(legacy.usedLegacyFallback).toBe(true)
      expect(legacy.findings[0]).toMatchObject({ file: 'src/util.ts', line: 15, code: 'no-unused', source: 'legacy-text' })
    }

    expect(buildStructuredRepairHandoff({
      hookId: 'typecheck', status: 'refused', snapshotId: 'snap-1', expectedSnapshotId: 'snap-1',
    })).toMatchObject({ ok: false, code: 'BLOCKED_NON_SOURCE_FAILURE' })
    expect(buildStructuredRepairHandoff({
      hookId: 'typecheck', status: 'failed', snapshotId: 'snap-old', expectedSnapshotId: 'snap-new',
    })).toMatchObject({ ok: false, code: 'STALE_SNAPSHOT' })
  })

  test('refuses the legacy candidate executor without running, ranking, storing, or applying candidates', async () => {
    const repo = makeTempDir('openbuff-tv05-repo-')
    const valuePath = path.join(repo, 'val.txt')
    writeFileSync(valuePath, '41\n')
    const adapter: VerificationAdapter = {
      id: 'js-check', version: '1.0.0', tier: 'tier-1', supportedOperations: ['rank-candidates'],
      effectClass: 'isolated-local', ownsTarget: (relativePath) => relativePath.endsWith('.txt'),
      checkPrerequisites: () => ({ available: true, missing: [] }),
      decodeOutput: () => { throw new Error('Legacy candidate executor must not decode output.') },
    }
    const registry = createVerificationAdapterRegistry()
    expect(registry.register(adapter).ok).toBe(true)
    const service = createToolchainVerificationService({
      registry,
      evidenceDir: makeTempDir('openbuff-tv05-ev-'),
      scratchRoot: makeTempDir('openbuff-tv05-scratch-'),
      supportedProfiles: ['native-sandbox'],
    })
    const run = await service.verifyCandidates({
      plan: {
        schemaVersion: 1, planId: 'plan-e2e', operation: 'rank-candidates', adapterId: 'js-check', adapterVersion: '1.0.0',
        projectRoot: repo, targets: ['val.txt'], selectedChecks: ['check'], effectClass: 'isolated-local',
        budgets: { wallClockMs: 5_000, maxOutputBytes: 4096 },
      },
      worktreeScope: 'wt-e2e', sessionId: 'sess-e2e', declaredInputs: ['val.txt'], executable: process.execPath,
      args: ['-e', 'throw new Error("must not run")'], requiredProfile: 'native-sandbox',
      candidates: [{ candidateId: 'cand-good', patches: [{ relativePath: 'val.txt', content: '42\n' }] }],
    })
    expect(run).toMatchObject({
      ok: false,
      reason: 'Candidate verification is unavailable until the TV-02 ownership-gated compiler executor is integrated.',
    })
    expect(readFileSync(valuePath, 'utf8')).toBe('41\n')
    expect(projectVerificationToWorkspaceSummary).toBeDefined()
  })
})
