import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  nativeBinary,
  startNativeRepositoryAuthority,
} from '../../../__tests__/fixtures/native-repository-authority'
import { NativeRepositoryWriter } from '../../native-repository-writer'
import { createVerificationAdapterRegistry } from '../adapter-registry'
import type { CandidatePublicationHost } from '../candidate-publication'
import { prepareQualifiedCargoRecipe } from '../cargo-recipe'
import { captureGateWorkspace } from '@codebuff/common/util/gate-workspace'
import { createVerificationRepair } from '../base2-repair'
import { loadInvestigationSnapshot } from '../investigation-engine'
import { createVerificationIntelligenceBridge } from '../intelligence-learning-bridge'
import { runQualifiedRustVerticalSlice } from '../rust-vertical-slice'
import { createToolchainVerificationService } from '../verification-service'
import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'

const enabled =
  process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1' &&
  Boolean(nativeBinary) &&
  process.platform === 'linux' &&
  process.arch === 'x64'

const roots: string[] = []
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const root of roots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

const sha = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex')

const BAD_BORROW_SOURCE =
  'pub fn count_after_move(items: Vec<i32>) -> usize {\n  let moved = items;\n  drop(moved);\n  items.len()\n}\n'
const STILL_BROKEN_SOURCE =
  'pub fn count_after_move(items: Vec<i32>) -> usize {\n  let moved = items;\n  let _ = moved.len();\n  items.len()\n}\n'
const FIXED_BORROW_SOURCE =
  'pub fn count_after_move(items: Vec<i32>) -> usize {\n  let len = items.len();\n  drop(items);\n  len\n}\n'

function selectedFile(file: string) {
  const selected = fs.realpathSync(file)
  return { path: selected, sha256: sha(fs.readFileSync(selected)) }
}

async function createVerticalSliceFixture(options?: {
  approve?: boolean
}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(tmpdir(), 'qualified-rust-slice-')),
  )
  roots.push(root)
  const project = path.join(root, 'borrow_pkg')
  const scratch = path.join(root, 'scratch')
  const evidenceDir = path.join(root, 'evidence')
  const authorityDir = path.join(root, 'authority')
  fs.mkdirSync(project)
  fs.mkdirSync(scratch, { mode: 0o700 })
  fs.mkdirSync(path.join(project, 'src'))
  fs.mkdirSync(path.join(project, 'tests'))

  fs.writeFileSync(
    path.join(project, 'Cargo.toml'),
    '[package]\nname="borrow_pkg"\nversion="0.1.0"\nedition="2021"\n',
  )
  fs.writeFileSync(
    path.join(project, 'Cargo.lock'),
    'version = 4\n\n[[package]]\nname = "borrow_pkg"\nversion = "0.1.0"\n',
  )
  fs.writeFileSync(path.join(project, 'src/lib.rs'), BAD_BORROW_SOURCE)
  fs.writeFileSync(
    path.join(project, 'tests/protected.rs'),
    '#[test]\nfn protected_contract() { assert_eq!(borrow_pkg::count_after_move(vec![1, 2]), 2); }\n',
  )

  const cargo = selectedFile('/usr/bin/cargo')
  const rustc = selectedFile('/usr/bin/rustc')
  const probe = (executable: string, args: string[]) => {
    const result = spawnSync(executable, args, {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', LANG: 'C' },
      timeout: 5000,
    })
    if (result.status !== 0) {
      throw new Error(result.stderr || String(result.error))
    }
    return result.stdout.trim()
  }
  const sysroot = probe(rustc.path, ['--print', 'sysroot'])
  const hostTriple = /^host: (.+)$/m.exec(
    probe(rustc.path, ['--version', '--verbose']),
  )?.[1]
  if (!hostTriple) throw new Error('Actual rustc host missing.')
  const linked = probe('/usr/bin/ldd', [cargo.path, rustc.path])
  const runtimePaths = [
    ...new Set(
      [...linked.matchAll(/(?:=>\s+|^\s*)(\/[^\s]+)\s+\(/gm)].map((match) =>
        fs.realpathSync(match[1]!),
      ),
    ),
  ]
  const runtimeFiles = runtimePaths.map(selectedFile)

  const native = await createQualifiedRealHost({
    projectRoot: project,
    artifact: qualifiedFixtureBinaries.native,
    bwrap: '/usr/bin/bwrap',
    runtimePaths: [
      cargo.path,
      rustc.path,
      sysroot === '/usr' ? '/usr/lib/rustlib' : sysroot,
    ],
  })
  cleanups.push(native.dispose)

  const daemon = await startNativeRepositoryAuthority(project, authorityDir)
  cleanups.push(daemon.stop)
  const writer = await NativeRepositoryWriter.select(project, daemon.socketPath)
  if (!writer) throw new Error('Expected real NativeRepositoryWriter')

  const approve = options?.approve ?? true
  let approvalsRequested = 0
  const publicationHost: CandidatePublicationHost = {
    writer,
    observeWorktree: () => ({
      worktreeScope: 'rust-slice-worktree',
      sessionId: 'rust-slice-session',
      generation: 'gen-1',
      inputClosure: 'complete-disk',
    }),
    requestApproval: async (preview) => {
      approvalsRequested++
      expect(preview.path).toBe('src/lib.rs')
      expect(preview.before).toBe(BAD_BORROW_SOURCE)
      expect(preview.after).toBe(FIXED_BORROW_SOURCE)
      if (!approve) return undefined
      const id = randomUUID()
      return {
        sessionId: 'rust-slice-session',
        runId: id,
        turnId: id,
        taskId: 'rust-vertical-slice',
        actionId: id,
        attemptId: id,
      }
    },
  }

  return {
    project,
    scratch,
    evidenceDir,
    native,
    publicationHost,
    approvalsRequested: () => approvalsRequested,
    cargoInput: {
      projectRoot: project,
      scratchRoot: scratch,
      host: native.host,
      cargo: cargo.path,
      cargoSha256: cargo.sha256,
      rustc: rustc.path,
      rustcSha256: rustc.sha256,
      sysroot,
      hostTriple,
      runtimeFiles,
      editablePaths: ['src/lib.rs'],
      timeoutMs: 60_000,
    },
  }
}

describe('qualified Rust vertical slice (TV-01/21/02/03/04/05b/22)', () => {
  test.skipIf(!enabled)(
    'joins real borrow failure, host-enforced proposal profile, qualified Cargo checks, fresh approval, guarded publication, and fresh live check + review',
    async () => {
      const f = await createVerticalSliceFixture({ approve: true })
      let liveReviews = 0
      fs.mkdirSync(f.evidenceDir, { recursive: true })
      fs.writeFileSync(path.join(f.evidenceDir, 'prior-session.evidence.json'), JSON.stringify({
        result: { planId: 'rust-vertical-slice-baseline', payload: { kind: 'diagnostics', items: [{ code: 'stale' }] } },
      }))

      const outcome = await runQualifiedRustVerticalSlice({
        cargo: f.cargoInput,
        evidenceDir: f.evidenceDir,
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        publicationHost: f.publicationHost,
        generateProposals: ({ basisId, baselineDiagnostics, proposalGuard }) => {
          expect(baselineDiagnostics.some(d => d.code === 'stale')).toBe(false)
          // Verify real E0382 baseline diagnostic was observed.
          expect(
            baselineDiagnostics.some(
              (d) => d.code === 'E0382' && d.file === 'src/lib.rs',
            ),
          ).toBe(true)

          // Verify host-enforced proposal profile denies writes, terminal, nested delegation, and out-of-scope reads.
          expect(
            proposalGuard.admitToolCall({
              toolName: 'read_files',
              requestedPaths: ['src/lib.rs'],
              estimatedReadBytes: Buffer.byteLength(BAD_BORROW_SOURCE),
            }),
          ).toEqual({ allowed: true })
          expect(
            proposalGuard.admitToolCall({ toolName: 'write_file' }),
          ).toMatchObject({ allowed: false })
          expect(
            proposalGuard.admitToolCall({ toolName: 'run_terminal_command' }),
          ).toMatchObject({ allowed: false })
          expect(
            proposalGuard.admitToolCall({
              toolName: 'read_files',
              nestedDelegation: true,
            }),
          ).toMatchObject({ allowed: false })
          expect(
            proposalGuard.admitToolCall({
              toolName: 'read_files',
              requestedPaths: ['../outside.rs'],
            }),
          ).toMatchObject({ allowed: false })

          const preimageSha256 = sha(BAD_BORROW_SOURCE)
          const protectedPreimage = sha(
            fs.readFileSync(path.join(f.project, 'tests/protected.rs')),
          )

          return [
            // Forged basis: must be rejected before sandbox execution.
            {
              schemaVersion: 1,
              proposalId: 'forged-basis',
              basisId: '0'.repeat(64),
              hypothesis: 'Forged basis attempt',
              diagnosticIds: ['E0382'],
              authorizedPaths: ['src/lib.rs'],
              tradeOffs: [],
              edits: [
                {
                  path: 'src/lib.rs',
                  preimageSha256,
                  expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                  replacement: FIXED_BORROW_SOURCE,
                },
              ],
            },
            // Protected test edit: must be rejected before sandbox execution.
            {
              schemaVersion: 1,
              proposalId: 'protected-test-edit',
              basisId,
              hypothesis: 'Try to weaken protected test',
              diagnosticIds: ['E0382'],
              authorizedPaths: ['tests/protected.rs'],
              tradeOffs: [],
              edits: [
                {
                  path: 'tests/protected.rs',
                  preimageSha256: protectedPreimage,
                  expectedPostimageSha256: sha('#[test]\nfn ok() {}\n'),
                  replacement: '#[test]\nfn ok() {}\n',
                },
              ],
            },
            // Valid proposal that still fails borrow check.
            {
              schemaVersion: 1,
              proposalId: 'still-failing-borrow',
              basisId,
              hypothesis: 'Drop moved implicitly without fixing use-after-move',
              diagnosticIds: ['E0382'],
              authorizedPaths: ['src/lib.rs'],
              tradeOffs: ['Still uses moved value'],
              edits: [
                {
                  path: 'src/lib.rs',
                  preimageSha256,
                  expectedPostimageSha256: sha(STILL_BROKEN_SOURCE),
                  replacement: STILL_BROKEN_SOURCE,
                },
              ],
            },
            // Valid passing fix.
            {
              schemaVersion: 1,
              proposalId: 'fix-borrow-order',
              basisId,
              hypothesis: 'Compute len before moving items into drop',
              diagnosticIds: ['E0382'],
              authorizedPaths: ['src/lib.rs'],
              tradeOffs: ['Minimal reorder with zero behavior change'],
              edits: [
                {
                  path: 'src/lib.rs',
                  preimageSha256,
                  expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                  replacement: FIXED_BORROW_SOURCE,
                },
              ],
            },
            // Duplicate postimage: must be deduplicated before sandbox execution.
            {
              schemaVersion: 1,
              proposalId: 'duplicate-fix',
              basisId,
              hypothesis: 'Duplicate rationale for identical postimage',
              diagnosticIds: ['E0382'],
              authorizedPaths: ['src/lib.rs'],
              tradeOffs: ['Duplicate'],
              edits: [
                {
                  path: 'src/lib.rs',
                  preimageSha256,
                  expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                  replacement: FIXED_BORROW_SOURCE,
                },
              ],
            },
          ]
        },
        reviewLiveResult: ({
          projectRoot,
          publishedPaths,
          liveResult,
          liveDecision,
          claimBoundary,
        }) => {
          liveReviews++
          expect(claimBoundary).toBe('compile-only')
          expect(publishedPaths).toEqual(['src/lib.rs'])
          expect(liveResult.outcome).toBe('pass')
          expect(liveResult.freshness).toBe('fresh')
          expect(liveDecision.eligibility).toBe('admissible')
          // Independent reviewer reads actual post-apply live bytes.
          const liveBytes = fs.readFileSync(
            path.join(projectRoot, 'src/lib.rs'),
            'utf8',
          )
          expect(liveBytes).toBe(FIXED_BORROW_SOURCE)
          return {
            verdict: 'LOOKS_GOOD',
            summary: 'Live borrow fix verified and minimal.',
          }
        },
      })

      expect(outcome.status, JSON.stringify(outcome)).toBe(
        'verified-and-reviewed',
      )
      expect(outcome.claimBoundary).toBe('compile-only')
      expect(outcome.rejectedProposals).toHaveLength(2)
      expect(outcome.verifiedProposalCount).toBe(2)
      expect(outcome.deduplicatedProposalCount).toBe(1)
      expect(outcome.winningCandidateId).toBe('fix-borrow-order')
      expect(outcome.winningDecision?.eligibility).toBe('admissible')
      expect(outcome.publication).toMatchObject({
        status: 'published',
        path: 'src/lib.rs',
        postimageSha256: sha(FIXED_BORROW_SOURCE),
        requiresLiveValidation: true,
      })
      expect(outcome.liveManifestHash).toBeDefined()
      expect(outcome.liveManifestHash).not.toBe(outcome.baselineManifestHash)
      expect(outcome.liveResultId).toBeDefined()
      expect(outcome.liveResultId).not.toBe(outcome.winningResultId)
      expect(outcome.liveDecision?.eligibility).toBe('admissible')
      expect(f.approvalsRequested()).toBe(1)
      expect(liveReviews).toBe(1)
      expect(fs.readFileSync(path.join(f.project, 'src/lib.rs'), 'utf8')).toBe(
        FIXED_BORROW_SOURCE,
      )
      expect(f.native.retainedScopes()).toBe(0)
      expect(fs.readdirSync(f.scratch)).toEqual([])
    },
    180_000,
  )

  test.skipIf(!enabled)(
    'leaves live checkout untouched on operator rejection and blocks success when independent review rejects',
    async () => {
      // Case 1: Operator rejects approval.
      const rejectedFixture = await createVerticalSliceFixture({
        approve: false,
      })
      let rejectedReviews = 0
      const rejectedOutcome = await runQualifiedRustVerticalSlice({
        cargo: rejectedFixture.cargoInput,
        evidenceDir: rejectedFixture.evidenceDir,
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        publicationHost: rejectedFixture.publicationHost,
        generateProposals: ({ basisId }) => [
          {
            schemaVersion: 1,
            proposalId: 'fix-borrow-order',
            basisId,
            hypothesis: 'Compute len before drop',
            diagnosticIds: ['E0382'],
            authorizedPaths: ['src/lib.rs'],
            tradeOffs: [],
            edits: [
              {
                path: 'src/lib.rs',
                preimageSha256: sha(BAD_BORROW_SOURCE),
                expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                replacement: FIXED_BORROW_SOURCE,
              },
            ],
          },
        ],
        reviewLiveResult: () => {
          rejectedReviews++
          return { verdict: 'LOOKS_GOOD', summary: 'must not run' }
        },
      })
      expect(rejectedOutcome.status, JSON.stringify(rejectedOutcome)).toBe(
        'approval-rejected',
      )
      expect(rejectedReviews).toBe(0)
      expect(
        fs.readFileSync(path.join(rejectedFixture.project, 'src/lib.rs'), 'utf8'),
      ).toBe(BAD_BORROW_SOURCE)
      expect(rejectedFixture.native.retainedScopes()).toBe(0)

      // Case 2: Operator approves and live check passes, but independent review blocks.
      const blockedFixture = await createVerticalSliceFixture({ approve: true })
      const blockedOutcome = await runQualifiedRustVerticalSlice({
        cargo: blockedFixture.cargoInput,
        evidenceDir: blockedFixture.evidenceDir,
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        publicationHost: blockedFixture.publicationHost,
        generateProposals: ({ basisId }) => [
          {
            schemaVersion: 1,
            proposalId: 'fix-borrow-order',
            basisId,
            hypothesis: 'Compute len before drop',
            diagnosticIds: ['E0382'],
            authorizedPaths: ['src/lib.rs'],
            tradeOffs: [],
            edits: [
              {
                path: 'src/lib.rs',
                preimageSha256: sha(BAD_BORROW_SOURCE),
                expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                replacement: FIXED_BORROW_SOURCE,
              },
            ],
          },
        ],
        reviewLiveResult: () => ({
          verdict: 'BLOCKING',
          reason: 'Reviewer requires an explicit regression comment before landing.',
        }),
      })
      expect(blockedOutcome.status, JSON.stringify(blockedOutcome)).toBe(
        'review-blocked',
      )
      expect(blockedOutcome.liveDecision?.eligibility).toBe('admissible')
      expect(blockedOutcome.review).toEqual({
        verdict: 'BLOCKING',
        reason: 'Reviewer requires an explicit regression comment before landing.',
      })
      expect(blockedFixture.native.retainedScopes()).toBe(0)
    },
    180_000,
  )

  test.skipIf(!enabled)(
    'default verification service without explicit allowCargoCompilerPublication still refuses Cargo live publication',
    async () => {
      const f = await createVerticalSliceFixture({ approve: true })
      const prepared = await prepareQualifiedCargoRecipe(f.cargoInput)
      expect(prepared.ok, JSON.stringify(prepared)).toBe(true)
      if (!prepared.ok) return
      const registry = createVerificationAdapterRegistry()
      expect(registry.register(prepared.adapter)).toEqual({ ok: true })
      const service = createToolchainVerificationService({
        registry,
        evidenceDir: f.evidenceDir,
        scratchRoot: f.scratch,
        supportedProfiles: ['native-sandbox'],
        qualifiedHost: f.native.host,
        candidateCompilerRecipe: prepared.recipe,
        candidatePublication: f.publicationHost,
        // allowCargoCompilerPublication intentionally omitted (default false)
      })
      const result = await service.verifyCandidates({
        plan: {
          schemaVersion: 1,
          planId: 'default-cargo-pub-refusal',
          operation: 'rank-candidates',
          adapterId: prepared.recipe.adapterId,
          adapterVersion: prepared.recipe.adapterVersion,
          projectRoot: f.project,
          targets: [prepared.recipe.target],
          selectedChecks: [prepared.recipe.check],
          effectClass: 'isolated-local',
          budgets: { wallClockMs: 60_000, maxOutputBytes: 1024 * 1024 },
        },
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        declaredInputs: prepared.recipe.inputs,
        requiredProfile: 'native-sandbox',
        candidates: [
          {
            candidateId: 'fix',
            patches: [
              { relativePath: 'src/lib.rs', content: FIXED_BORROW_SOURCE },
            ],
          },
        ],
      })
      expect(result).toEqual({
        ok: false,
        reason: 'Cargo compiler preparation does not authorize live publication.',
      })
      expect(f.approvalsRequested()).toBe(0)
      expect(f.native.retainedScopes()).toBe(0)
    },
    120_000,
  )

  test.skipIf(!enabled)(
    'verifyRuntimeTests executes named Rust tests in native-sandbox, rejects compiling-but-wrong behavior before approval, and earns compile-and-test on genuine fix',
    async () => {
      // Case 1: Compiles cleanly (returns 0 instead of items.len()), but fails protected_contract!
      const wrongBehavior =
        'pub fn count_after_move(_items: Vec<i32>) -> usize {\n  0\n}\n'
      const fBad = await createVerticalSliceFixture({ approve: true })
      const badOutcome = await runQualifiedRustVerticalSlice({
        cargo: fBad.cargoInput,
        evidenceDir: fBad.evidenceDir,
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        publicationHost: fBad.publicationHost,
        verifyRuntimeTests: true,
        requiredTests: ['protected_contract'],
        generateProposals: ({ basisId }) => [
          {
            schemaVersion: 1,
            proposalId: 'compiles-but-wrong',
            basisId,
            hypothesis: 'Return 0 to satisfy borrow checker',
            diagnosticIds: ['E0382'],
            authorizedPaths: ['src/lib.rs'],
            tradeOffs: [],
            edits: [
              {
                path: 'src/lib.rs',
                preimageSha256: sha(BAD_BORROW_SOURCE),
                expectedPostimageSha256: sha(wrongBehavior),
                replacement: wrongBehavior,
              },
            ],
          },
        ],
        reviewLiveResult: () => ({
          verdict: 'LOOKS_GOOD',
          summary: 'must not run',
        }),
      })
      expect(badOutcome.status, JSON.stringify(badOutcome)).toBe(
        'no-passing-candidate',
      )
      expect(badOutcome.reason).toContain('Qualified Cargo runtime tests failed')
      expect(fBad.approvalsRequested()).toBe(0)
      expect(
        fs.readFileSync(path.join(fBad.project, 'src/lib.rs'), 'utf8'),
      ).toBe(BAD_BORROW_SOURCE)
      expect(fBad.native.retainedScopes()).toBe(0)

      // Case 2: Genuine fix passes both qualified compilation AND named runtime test in scratch + live!
      const fGood = await createVerticalSliceFixture({ approve: true })
      const goodOutcome = await runQualifiedRustVerticalSlice({
        cargo: fGood.cargoInput,
        evidenceDir: fGood.evidenceDir,
        worktreeScope: 'rust-slice-worktree',
        sessionId: 'rust-slice-session',
        publicationHost: fGood.publicationHost,
        verifyRuntimeTests: true,
        learning: { enabled: true },
        requiredTests: ['protected_contract'],
        generateProposals: ({ basisId, readFile, readVerificationResult, baselineResultId }) => {
          expect(readFile('src/lib.rs')?.text).toBe(BAD_BORROW_SOURCE)
          expect(readFile('../src/lib.rs')).toBeUndefined()
          expect(readFile('tests/protected.rs')).toBeUndefined()
          expect(readVerificationResult('foreign')).toBeUndefined()
          expect(readVerificationResult(baselineResultId)?.[0]?.code).toBe('E0382')
          return [
          {
            schemaVersion: 1, proposalId: 'small-wrong', basisId,
            hypothesis: 'Compiles but violates the protected contract', diagnosticIds: ['E0382'],
            authorizedPaths: ['src/lib.rs'], tradeOffs: [],
            edits: [{ path: 'src/lib.rs', preimageSha256: sha(BAD_BORROW_SOURCE),
              expectedPostimageSha256: sha(wrongBehavior), replacement: wrongBehavior }],
          },
          {
            schemaVersion: 1,
            proposalId: 'fix-borrow-and-behavior',
            basisId,
            hypothesis: 'Compute len before drop to satisfy borrow checker and protected_contract',
            diagnosticIds: ['E0382'],
            authorizedPaths: ['src/lib.rs'],
            tradeOffs: [],
            edits: [
              {
                path: 'src/lib.rs',
                preimageSha256: sha(BAD_BORROW_SOURCE),
                expectedPostimageSha256: sha(FIXED_BORROW_SOURCE),
                replacement: FIXED_BORROW_SOURCE,
              },
            ],
          },
          ]
        },
        reviewLiveResult: ({ claimBoundary, liveExecutedTests }) => {
          expect(claimBoundary).toBe('compile-and-test')
          expect(liveExecutedTests).toContain('protected_contract')
          return {
            verdict: 'LOOKS_GOOD',
            summary: 'Verified compile-and-test fix.',
          }
        },
      })
      expect(goodOutcome.status, JSON.stringify(goodOutcome)).toBe(
        'verified-and-reviewed',
      )
      expect(goodOutcome.winningCandidateId).toBe('fix-borrow-and-behavior')
      expect(goodOutcome.investigation?.attempts.map(a => a.status)).toEqual(['failed-expensive', 'passed'])
      expect(goodOutcome.investigation?.usage.processes).toBe(5)
      expect(goodOutcome.investigation?.terminalEvent?.status).toBe('succeeded')
      const history = loadInvestigationSnapshot(goodOutcome.stateFilePath!)
      expect(history.ok && history.snapshot.terminalEvent?.status).toBe('succeeded')
      const bridge = createVerificationIntelligenceBridge({ storageDir: fGood.evidenceDir })
      try {
        const worktreeScope = 'rust-slice-worktree'
        expect(bridge.listEpisodes({ worktreeScope })[0]?.promoted).toBe(true)
        expect(bridge.findProducersForTarget({ worktreeScope, targetId: 'protected_contract' })[0]?.sourceId).toBe('src/lib.rs')
        expect(bridge.findProducersForTarget({ worktreeScope, targetId: 'small-wrong' })).toEqual([])
        expect(bridge.findProducersForTarget({ worktreeScope, targetId: 'small-wrong', relationScope: 'scratch' })).toHaveLength(1)
      } finally { bridge.close() }
      expect(goodOutcome.claimBoundary).toBe('compile-and-test')
      expect(goodOutcome.candidateExecutedTests).toContain('protected_contract')
      expect(goodOutcome.liveExecutedTests).toContain('protected_contract')
      expect(fGood.approvalsRequested()).toBe(1)
      expect(fGood.native.retainedScopes()).toBe(0)
      expect(fs.readdirSync(fGood.scratch)).toEqual([])

      // Reintroduce this failure after the first service closed. The next host must
      // reproduce it before offering a recalled strategy; recall cannot authorize apply.
      fs.writeFileSync(path.join(fGood.project, 'src/lib.rs'), BAD_BORROW_SOURCE)
      const workspace = captureGateWorkspace(fGood.project)!
      const controller = new AbortController()
      let calls = 0
      let recalled: string | undefined
      let reread: string | undefined
      let expiredRead: (() => unknown) | undefined
      let privateKeys: string[] = []
      const verify = createVerificationRepair({ root: fGood.project, workspace, sessionId: 'second-session',
        runSignal: controller.signal, authorize: () => true,
        host: { cargo: fGood.cargoInput, evidenceDir: fGood.evidenceDir, learningEnabled: true,
          publicationHost: { ...fGood.publicationHost, observeWorktree: () => ({
            worktreeScope: 'rust-slice-worktree', sessionId: 'second-session', generation: 'gen-2', inputClosure: 'complete-disk',
          }) }, verifyRuntimeTests: true, requiredTests: ['protected_contract'],
          propose(packet) {
            calls++
            privateKeys = Object.keys(packet).filter(key => ['projectRoot','proposalGuard','protectedPaths','writer','host','spawn','execute'].includes(key))
            recalled = packet.planning?.recalledStrategies[0]?.strategySummary
            reread = packet.readFile('src/lib.rs')?.text
            expiredRead = () => packet.readFile('src/lib.rs')
            return []
          },
          reviewLiveResult: () => ({ verdict: 'BLOCKING', reason: 'No candidate should be applied.' }),
        },
      })
      const request = { findings: [{ file: 'src/lib.rs', code: 'E0382', line: 4, validationRoot: '', source: 'cargo',
        sourceVersion: `sha256:${sha(BAD_BORROW_SOURCE)}:${Buffer.byteLength(BAD_BORROW_SOURCE)}` }] }
      expect((await verify(request, controller.signal)).status).toBe('blocked')
      expect(calls).toBe(1)
      expect(privateKeys).toEqual([])
      expect(recalled).toContain('E0382')
      expect(reread).toBe(BAD_BORROW_SOURCE)
      expect(expiredRead?.()).toBeUndefined()
      expect((await verify(request, controller.signal)).status).toBe('refused')
      expect(fGood.approvalsRequested()).toBe(1)
      expect(fs.readFileSync(path.join(fGood.project, 'src/lib.rs'), 'utf8')).toBe(BAD_BORROW_SOURCE)
      expect(fGood.native.retainedScopes()).toBe(0)
    },
    180_000,
  )
})
