import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION } from '@codebuff/common/types/toolchain-verification'

import {
  createVerificationAdapterRegistry,
  type VerificationAdapter,
} from '../adapter-registry'
import { buildStructuredRepairHandoff } from '../repair-handoff'
import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'
import {
  createToolchainVerificationService,
  projectVerificationToWorkspaceSummary,
} from '../verification-service'

const tempDirs: string[] = []
const hostCleanups: (() => Promise<void>)[] = []
const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dispose of hostCleanups.splice(0)) await dispose()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TV-05 structured repair handoff and unified verification service', () => {
  test('prefers structured hook diagnostics over clipped logs, preserves legacy fallback, and blocks stale/refused hooks', () => {
    const structured = buildStructuredRepairHandoff({
      hookId: 'typecheck',
      status: 'failed',
      snapshotId: 'snap-1',
      expectedSnapshotId: 'snap-1',
      structuredDiagnostics: [
        {
          file: 'src/app.ts',
          line: 42,
          column: 7,
          code: 'TS2322',
          severity: 'error',
          message: 'Type mismatch',
        },
      ],
      rawLog: 'clipped output without file path...',
    })
    expect(structured.ok).toBe(true)
    if (structured.ok) {
      expect(structured.usedLegacyFallback).toBe(false)
      expect(structured.findings[0]).toMatchObject({
        hookId: 'typecheck',
        file: 'src/app.ts',
        line: 42,
        code: 'TS2322',
        source: 'structured',
      })
    }

    const legacy = buildStructuredRepairHandoff({
      hookId: 'lint',
      status: 'failed',
      snapshotId: 'snap-1',
      expectedSnapshotId: 'snap-1',
      rawLog: 'src/util.ts:15:3: error [no-unused]: Unused variable',
    })
    expect(legacy.ok).toBe(true)
    if (legacy.ok) {
      expect(legacy.usedLegacyFallback).toBe(true)
      expect(legacy.findings[0]).toMatchObject({
        file: 'src/util.ts',
        line: 15,
        code: 'no-unused',
        source: 'legacy-text',
      })
    }

    expect(
      buildStructuredRepairHandoff({
        hookId: 'typecheck',
        status: 'refused',
        snapshotId: 'snap-1',
        expectedSnapshotId: 'snap-1',
      }),
    ).toMatchObject({ ok: false, code: 'BLOCKED_NON_SOURCE_FAILURE' })

    expect(
      buildStructuredRepairHandoff({
        hookId: 'typecheck',
        status: 'failed',
        snapshotId: 'snap-old',
        expectedSnapshotId: 'snap-new',
      }),
    ).toMatchObject({ ok: false, code: 'STALE_SNAPSHOT' })
  })

  test('runs end-to-end TV-01..TV-05 candidate verification, ranking, authorized read, projection, and guarded apply', async () => {
    const repo = makeTempDir('openbuff-tv05-repo-')
    writeFileSync(
      path.join(repo, 'check.js'),
      'const fs = require("node:fs"); process.exit(fs.readFileSync("val.txt","utf8").trim() === "42" ? 0 : 1);\n',
    )
    writeFileSync(path.join(repo, 'val.txt'), '41\n')

    const registry = createVerificationAdapterRegistry()
    const simpleAdapter: VerificationAdapter = {
      id: 'js-check',
      version: '1.0.0',
      tier: 'tier-1',
      supportedOperations: ['rank-candidates'],
      effectClass: 'isolated-local',
      ownsTarget: (rel) => rel.endsWith('.txt') || rel.endsWith('.js'),
      checkPrerequisites: () => ({
        available: true,
        toolchainVersion: 'bun 1.4.4',
        missing: [],
      }),
      decodeOutput: ({
        planId,
        projectRoot,
        scope,
        inputManifestHash,
        exitCode,
      }) => ({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `res-${exitCode}-${Math.random().toString(16).slice(2, 8)}`,
        planId,
        adapterId: 'js-check',
        adapterVersion: '1.0.0',
        toolchainVersion: 'bun 1.4.4',
        projectRoot,
        scope,
        inputManifestHash,
        outcome: exitCode === 0 ? 'pass' : 'fail',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: {
          kind: 'diagnostics',
          truncated: false,
          items:
            exitCode === 0
              ? []
              : [
                  {
                    file: 'val.txt',
                    line: 1,
                    severity: 'error',
                    message: 'Expected 42',
                  },
                ],
        },
        evidenceRefs: [],
      }),
    }
    registry.register(simpleAdapter)

    const native =
      process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
        ? await createQualifiedRealHost({
            artifact: qualifiedFixtureBinaries.native,
            bwrap: '/usr/bin/bwrap',
            projectRoot: repo,
            runtimePaths: [realpathSync(process.execPath)],
          })
        : undefined
    if (native) hostCleanups.push(native.dispose)

    const service = createToolchainVerificationService({
      registry,
      evidenceDir: makeTempDir('openbuff-tv05-ev-'),
      scratchRoot: makeTempDir('openbuff-tv05-scratch-'),
      supportedProfiles: ['native-sandbox'],
      ...(native ? { qualifiedHost: native.host } : {}),
    })

    const run = await service.verifyCandidates({
      plan: {
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        planId: 'plan-e2e',
        operation: 'rank-candidates',
        adapterId: 'js-check',
        adapterVersion: '1.0.0',
        projectRoot: repo,
        targets: ['val.txt'],
        selectedChecks: ['check'],
        effectClass: 'isolated-local',
        budgets: { wallClockMs: 5_000, maxOutputBytes: 4096 },
      },
      worktreeScope: 'wt-e2e',
      sessionId: 'sess-e2e',
      declaredInputs: ['check.js', 'val.txt'],
      protectedPaths: ['check.js'],
      executable: process.execPath,
      args: ['check.js'],
      requiredProfile: 'native-sandbox',
      candidates: [
        {
          candidateId: 'cand-bad',
          patches: [{ relativePath: 'val.txt', content: '99\n' }],
        },
        {
          candidateId: 'cand-good',
          patches: [{ relativePath: 'val.txt', content: '42\n' }],
        },
      ],
    })

    if (!native) {
      expect(run.ok).toBe(false)
      if (!run.ok) expect(run.reason).toContain('registered native host')
      expect(readFileSync(path.join(repo, 'val.txt'), 'utf8')).toBe('41\n')
      return
    }

    expect(run).toMatchObject({ ok: true })
    if (!run.ok) return
    expect(run.ranking.winner?.candidateId).toBe('cand-good')
    expect(run.ranking.rejected).toHaveLength(1)
    expect(run.ranking.rejected[0]?.candidateId).toBe('cand-bad')

    // Checkout is still untouched until explicit guarded apply.
    expect(readFileSync(path.join(repo, 'val.txt'), 'utf8').trim()).toBe('41')

    // Authorized read & workspace projection.
    const readRes = service.readVerificationResult({
      resultId: run.ranking.winner!.resultId,
      worktreeScope: 'wt-e2e',
      sessionId: 'sess-e2e',
      currentManifestHash: run.manifestHash,
    })
    expect(readRes.ok).toBe(true)
    if (readRes.ok) {
      const projection = projectVerificationToWorkspaceSummary(
        readRes.record.result,
      )
      expect(projection.outcome).toBe('pass')
      expect(projection.needsAttention).toBe(false)
    }

    // Apply verified winner with operator approval.
    const applied = run.applyWinner({
      candidateId: 'cand-good',
      manifestHash: run.manifestHash,
      evidenceId: run.ranking.winner!.resultId,
    })
    expect(applied).toEqual({ ok: true, appliedFiles: ['val.txt'] })
    expect(readFileSync(path.join(repo, 'val.txt'), 'utf8').trim()).toBe('42')
  })
})
