import { createHash, randomUUID } from 'node:crypto'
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
import { nativeBinary, startNativeRepositoryAuthority } from '../../../__tests__/fixtures/native-repository-authority'
import { NativeRepositoryWriter } from '../../native-repository-writer'
import { buildStructuredRepairHandoff } from '../repair-handoff'
import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'
import {
  createToolchainVerificationService,
  projectVerificationToWorkspaceSummary,
} from '../verification-service'
import { consumeVerificationAdvisory } from '../verification-advisory'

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

  test.skipIf(process.env.OPENBUFF_TEST_QUALIFIED_NATIVE !== '1')('ranks qualified compiler results and requires a fresh host approval to publish', async () => {
    const repo = realpathSync(makeTempDir('openbuff-candidate-compiler-'))
    const executable = realpathSync(process.execPath)
    const version = `bun ${Bun.version}`
    const target = 'entry.ts'
    const config = '{"compilerOptions":{"target":"ESNext"}}\n'
    writeFileSync(path.join(repo, 'tsconfig.json'), config)
    writeFileSync(path.join(repo, target), 'export const current = 1\n')
    const registry = createVerificationAdapterRegistry()
    registry.register({
      id: 'bun-compiler-fixture', version: '1', tier: 'tier-1', effectClass: 'isolated-local',
      supportedOperations: ['rank-candidates'], ownsTarget: (file) => file === target,
      checkPrerequisites: () => ({ available: true, missing: [], toolchainVersion: version }),
      // The adapter alone cannot pass a genuine nonzero compiler exit.
      decodeOutput: ({ planId, projectRoot, scope, inputManifestHash }) => ({
        schemaVersion: 1, resultId: 'fixture-projection', planId, projectRoot, scope, inputManifestHash,
        adapterId: 'bun-compiler-fixture', adapterVersion: '1', toolchainVersion: version, outcome: 'pass',
        freshness: 'fresh', claimKind: 'check', parserComplete: true, evidenceRefs: [],
        payload: { kind: 'diagnostics', items: [], truncated: false },
      }),
    })
    const native = await createQualifiedRealHost({
      projectRoot: repo, artifact: qualifiedFixtureBinaries.native, bwrap: '/usr/bin/bwrap', runtimePaths: [executable],
    })
    hostCleanups.push(native.dispose)
    const publicationDaemon = nativeBinary && process.platform === 'linux'
      ? await startNativeRepositoryAuthority(repo, makeTempDir('openbuff-candidate-writer-'))
      : undefined
    if (publicationDaemon) hostCleanups.push(publicationDaemon.stop)
    const writer = publicationDaemon && await NativeRepositoryWriter.select(repo, publicationDaemon.socketPath)
    if (publicationDaemon && !writer) throw new Error('Expected the native publication writer')
    let approvalCalls = 0
    let currentManifestHash = ''
    const service = createToolchainVerificationService({
      registry,
      evidenceDir: makeTempDir('openbuff-candidate-evidence-'),
      scratchRoot: makeTempDir('openbuff-candidate-scratch-'),
      supportedProfiles: ['native-sandbox'],
      qualifiedHost: native.host,
      resolveAdvisoryScope: () => currentManifestHash ? ({ worktreeScope: 'fixture', sessionId: 'compiler-test', projectRoot: repo,
        currentManifestHash, currentToolchainVersion: version }) : undefined,
      ...(writer && { candidatePublication: {
        writer,
        observeWorktree: () => ({ worktreeScope: 'fixture', sessionId: 'compiler-test', generation: 'fixture-v1', inputClosure: 'complete-disk' as const }),
        requestApproval: async (preview) => {
          approvalCalls++
          expect(preview).toMatchObject({ candidateId: 'good', path: target, after: 'export const answer = 42\n' })
          const id = randomUUID()
          return { sessionId: 'compiler-test', runId: id, turnId: id, taskId: 'fixture', actionId: id, attemptId: id }
        },
      }}),
      candidateCompilerRecipe: {
        projectRoot: repo, adapterId: 'bun-compiler-fixture', adapterVersion: '1', toolchainVersion: version,
        target, check: 'compile', executable, executableSha256: createHash('sha256').update(readFileSync(executable)).digest('hex'),
        args: ['--no-env-file', 'build', target, '--target=bun', '--tsconfig-override', 'tsconfig.json'],
        inputs: [target, 'tsconfig.json'], protectedInputs: { 'tsconfig.json': createHash('sha256').update(config).digest('hex') },
      },
    })
    const result = await service.verifyCandidates({
      plan: {
        schemaVersion: 1, planId: 'compiler-fixture', operation: 'rank-candidates',
        adapterId: 'bun-compiler-fixture', adapterVersion: '1', projectRoot: repo,
        targets: [target], selectedChecks: ['compile'], effectClass: 'isolated-local',
        budgets: { wallClockMs: 20_000, maxOutputBytes: 8192 },
      },
      worktreeScope: 'fixture', sessionId: 'compiler-test', requiredProfile: 'native-sandbox', declaredInputs: [target, 'tsconfig.json'],
      candidates: [
        { candidateId: 'bad', patches: [{ relativePath: target, content: 'export const invalid = ;\n' }] },
        { candidateId: 'good', patches: [{ relativePath: target, content: 'export const answer = 42\n' }] },
      ],
    })
    expect(result).toMatchObject({ ok: true, ranking: { winner: { candidateId: 'good' }, rejected: [{ candidateId: 'bad' }] } })
    if (!result.ok || !result.ranking.winner) throw new Error('Expected a qualified scratch compiler claim')
    currentManifestHash = 'b'.repeat(64)
    expect(service.captureRunAdvisory(result.ranking.winner.resultId)).toBeUndefined()
    currentManifestHash = result.manifestHash
    expect(result.claimDecisions[result.ranking.winner.resultId]).toMatchObject({ eligibility: 'admissible', propertyVerdict: 'pass' })
    const advisoryRef = service.captureRunAdvisory(result.ranking.winner.resultId)
    expect(advisoryRef).toBeDefined()
    expect(consumeVerificationAdvisory({ reference: advisoryRef, projectRoot: repo, sessionId: 'compiler-test' }))
      .toEqual({ source: 'recorded', outcome: 'pass', parserComplete: true })
    expect(result.applyWinner({ candidateId: 'good', manifestHash: result.manifestHash, evidenceId: result.ranking.winner.resultId })).toMatchObject({ ok: false })
    expect(readFileSync(path.join(repo, target), 'utf8')).toBe('export const current = 1\n')
    expect(approvalCalls).toBe(0)
    if (!writer) {
      expect(result.publication).toBeUndefined()
      return
    }
    if (!result.publication) throw new Error('Expected a host-only publication action for the winning candidate')
    const approval = await result.publication.requestApproval()
    if (approval.status !== 'approved') throw new Error(JSON.stringify(approval))
    const published = await result.publication.apply(approval.reference)
    expect(published).toMatchObject({ status: 'published', requiresLiveValidation: true })
    expect(readFileSync(path.join(repo, target), 'utf8')).toBe('export const answer = 42\n')
    expect(await result.publication.apply(approval.reference)).toMatchObject({ status: 'refused' })
    expect(approvalCalls).toBe(1)
  }, 30_000)

  test('refuses candidate credit without a native host and a registered compiler recipe', async () => {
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

    expect(run).toMatchObject({
      ok: false,
      reason: expect.stringContaining(native ? 'host-reviewed compiler recipe' : 'registered native host'),
    })
    expect(readFileSync(path.join(repo, 'val.txt'), 'utf8')).toBe('41\n')
    expect(service.readVerificationResult({ resultId: 'missing', worktreeScope: 'wt-e2e', sessionId: 'sess-e2e' })).toMatchObject({ ok: false })
    expect(projectVerificationToWorkspaceSummary(simpleAdapter.decodeOutput({
      planId: 'summary', projectRoot: repo, scope: 'val.txt', inputManifestHash: createHash('sha256').update('fixture').digest('hex'),
      stdout: '', stderr: '', exitCode: 1,
    }))).toMatchObject({ outcome: 'fail', needsAttention: true })
  })
})
