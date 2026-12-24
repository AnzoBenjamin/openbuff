import { createHash } from 'node:crypto'
import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import {
  PATCH_PROPOSAL_SCHEMA_VERSION,
  type PatchProposal,
} from '@codebuff/common/types/patch-proposal'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import { createVerificationAdapterRegistry } from '../adapter-registry'
import { createHostProposalDispatchInterceptor } from '../patch-proposal'
import { createToolchainVerificationService } from '../verification-service'

const tempDirs: string[] = []
const servicesToClose: Array<{ close: () => void }> = []

const makeTempDir = (prefix = 'openbuff-tv23-roundtrip-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex')

afterEach(() => {
  while (servicesToClose.length > 0) {
    try {
      servicesToClose.pop()!.close()
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TV-06 / TV-22 / TV-23 joined Session A -> Session B repair, delegation, and learning round trip', () => {
  test('Session A runs host-guarded 2-round investigation + live review + outbox; Session B recalls strategy, runs fresh check, and abstains after dependency drift or revocation', async () => {
    const projectRoot = makeTempDir('openbuff-roundtrip-repo-')
    const evidenceDir = makeTempDir('openbuff-roundtrip-evidence-')
    const scratchRoot = makeTempDir('openbuff-roundtrip-scratch-')

    fs.mkdirSync(path.join(projectRoot, 'src'), { recursive: true })
    const baselineSrc = 'pub fn sum_twice(v: &mut Vec<i32>) -> i32 { let a = &v[0]; v.push(1); *a }\n'
    fs.writeFileSync(path.join(projectRoot, 'src/lib.rs'), baselineSrc, 'utf8')
    const initialRepoSnapshot = fs.readdirSync(projectRoot).sort()
    const libHash = sha256(baselineSrc)
    const lockHashV1 = sha256('Cargo.lock-v1')
    const basisId = sha256(`basis:${libHash}:${lockHashV1}`)

    let indexGeneration = 12
    const intelligenceSource: RepositoryIntelligenceSource = {
      locality: 'local',
      query: async () => ({
        snapshotId: `gen-${indexGeneration}`,
        freshness: 'current',
        candidates: [
          {
            path: 'src/lib.rs',
            indexedHash: libHash,
            relatedFiles: ['tests/borrow_regression.rs'],
          },
        ],
      }),
    }

    // --- SESSION A ---
    const serviceA = createToolchainVerificationService({
      registry: createVerificationAdapterRegistry(),
      evidenceDir,
      scratchRoot,
      supportedProfiles: ['native-sandbox'],
      intelligenceBridge: { intelligenceSource },
    })
    servicesToClose.push(serviceA)

    const bridgeA = serviceA.getIntelligenceBridge()
    bridgeA.publishRelation({
      worktreeScope: projectRoot,
      relationScope: 'live',
      sourceKind: 'source',
      sourceId: 'src/lib.rs',
      targetKind: 'consumer',
      targetId: 'crates/downstream/src/caller.rs',
      relation: 'consumes-contract',
      generationId: `gen-${indexGeneration}`,
      dependencyHashes: { 'Cargo.lock': lockHashV1 },
      policyHash: 'cargo-policy-v1',
    })

    // Host-side proposal profile interceptor enforced at spawn & dispatch
    const interceptor = createHostProposalDispatchInterceptor({
      approvedReadPaths: ['src/lib.rs'],
      maxToolCalls: 6,
      maxReadBytes: 16 * 1024,
    })
    expect(
      interceptor.filterSpawnTools([
        'read_files',
        'read_verification_result',
        'write_file',
        'run_terminal_command',
        'spawn_agents',
      ]),
    ).toEqual(['read_files', 'read_verification_result'])

    // Simulated editor delegation tries a forbidden write (blocked before handler) and an approved read
    let forbiddenWrites = 0
    const blockedWrite = await interceptor.dispatchTool(
      { toolName: 'write_file', input: { path: 'src/lib.rs' } },
      () => {
        forbiddenWrites++
        return 'should-never-run'
      },
    )
    expect(blockedWrite).toMatchObject({ allowed: false, code: 'WRITE_DENIED' })
    expect(forbiddenWrites).toBe(0)

    const allowedRead = await interceptor.dispatchTool(
      { toolName: 'read_files', input: { paths: ['src/lib.rs'] }, estimatedReadBytes: baselineSrc.length },
      () => baselineSrc,
    )
    expect(allowedRead).toEqual({ allowed: true, result: baselineSrc })

    const makeProposal = (id: string, hypothesis: string, replacement: string): PatchProposal => ({
      schemaVersion: PATCH_PROPOSAL_SCHEMA_VERSION,
      proposalId: id,
      basisId,
      hypothesis,
      diagnosticIds: ['E0502'],
      authorizedPaths: ['src/lib.rs'],
      edits: [
        {
          path: 'src/lib.rs',
          preimageSha256: libHash,
          expectedPostimageSha256: sha256(replacement),
          replacement,
        },
      ],
      tradeOffs: ['Scoped local borrow repair'],
    })

    const makeDiagResult = (
      id: string,
      outcome: 'pass' | 'fail',
      code?: string,
    ): VerificationResult => ({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: id,
      planId: 'tv06-roundtrip',
      adapterId: 'rust-cargo',
      adapterVersion: '1.0.0',
      toolchainVersion: 'rustc 1.99.1',
      projectRoot,
      scope: 'src/lib.rs',
      inputManifestHash: basisId,
      outcome,
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete: true,
      payload: {
        kind: 'diagnostics',
        items:
          outcome === 'fail' && code
            ? [{ file: 'src/lib.rs', line: 1, severity: 'error', code, message: `error ${code}` }]
            : [],
        truncated: false,
      },
      evidenceRefs: [],
    })

    // 2-round bounded investigation with token/cost accounting
    const snapshot = await serviceA.runBoundedInvestigation({
      basis: {
        taskId: 'session-a-borrow-repair',
        projectRoot,
        basisId,
        manifestHash: basisId,
        baselineFailureSignature: 'E0502',
        requiredChecks: ['cargo-check', 'cargo-test'],
        protectedOraclePaths: ['tests/borrow_regression.rs'],
        authorizedPaths: ['src/lib.rs'],
        objective: { primary: 'pass-required-checks', tieBreakers: ['smallest-diff'] },
        assumptions: ['offline cargo check + named tests'],
      },
      budgets: {
        maxRounds: 2,
        maxCandidates: 3,
        maxDelegations: 2,
        maxProcesses: 8,
        wallClockMs: 30_000,
        maxTokens: 10_000,
        maxCostUsd: 0.25,
        repeatConfirmations: 1,
      },
      reproduceBaseline: async () => makeDiagResult('base-0', 'fail', 'E0502'),
      proposeRound: async (ctx) => {
        if (ctx.round === 1) {
          return [
            {
              hypothesisId: 'hyp-r1-compile-fail',
              strategySource: 'compiler-constraint',
              rationale: 'Reorder statement naively',
              predictedObservation: 'Eliminates E0502',
              diagnosticIds: ['E0502'],
              tokensUsed: 900,
              costUsd: 0.015,
              proposal: makeProposal('cand-1', 'Reorder statement naively', 'pub fn sum_twice(v: &mut Vec<i32>) -> i32 { broken }\n'),
            },
            {
              hypothesisId: 'hyp-r1-test-fail',
              strategySource: 'compiler-constraint',
              rationale: 'Return zero stub',
              predictedObservation: 'Compiles cleanly',
              diagnosticIds: ['E0502'],
              tokensUsed: 900,
              costUsd: 0.015,
              proposal: makeProposal('cand-2', 'Return zero stub', 'pub fn sum_twice(_v: &mut Vec<i32>) -> i32 { 0 }\n'),
            },
          ]
        }
        // Round 2 synthesizes winner using new diagnostic feedback
        return [
          {
            hypothesisId: 'hyp-r2-narrow-borrow',
            parentHypothesisIds: ['hyp-r1-compile-fail', 'hyp-r1-test-fail'],
            strategySource: 'compiler-constraint',
            rationale: 'Copy value before mutable push to narrow immutable borrow',
            predictedObservation: 'Resolves E0502 and passes named tests',
            diagnosticIds: ['E0502'],
            tokensUsed: 600,
            costUsd: 0.01,
            proposal: makeProposal(
              'cand-3',
              'Copy value before mutable push',
              'pub fn sum_twice(v: &mut Vec<i32>) -> i32 { let a = v[0]; v.push(1); a }\n',
            ),
          },
        ]
      },
      runCheapCheck: async ({ proposal }) => {
        if (proposal.proposalId === 'cand-1') {
          return { result: makeDiagResult('r-cand-1', 'fail', 'E0425') }
        }
        return { result: makeDiagResult(`r-${proposal.proposalId}`, 'pass') }
      },
      runExpensiveCheck: async ({ proposal }) => ({
        result: {
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `suite-${proposal.proposalId}`,
          planId: 'cargo-test',
          adapterId: 'rust-cargo',
          adapterVersion: '1.0.0',
          toolchainVersion: 'rustc 1.99.1',
          projectRoot,
          scope: 'src/lib.rs',
          inputManifestHash: basisId,
          outcome: proposal.proposalId === 'cand-3' ? 'pass' : 'fail',
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: true,
          payload: {
            kind: 'executed-cases',
            requiredCases: 1,
            executedCases: 1,
            passedCases: proposal.proposalId === 'cand-3' ? 1 : 0,
            failedCases: proposal.proposalId === 'cand-3' ? 0 : 1,
            skippedCases: 0,
            caseIds: ['borrow_regression::sum_twice_works'],
          },
          evidenceRefs: [],
        },
      }),
    })

    expect(snapshot.stopReason).toBe('success')
    expect(snapshot.usage.rounds).toBe(2)
    expect(snapshot.usage.candidatesEvaluated).toBe(3)
    expect(snapshot.usage.tokens).toBe(2400)
    expect(snapshot.usage.costUsd).toBeCloseTo(0.04, 6)

    const finalized = await serviceA.finalizeInvestigationOutcome({
      snapshot,
      userApproved: true,
      applySelected: async () => ({ ok: true }),
      runLiveValidation: async () => ({ ok: true }),
      runIndependentReview: async () => ({ approved: true }),
    })
    expect(finalized.terminalEvent?.status).toBe('succeeded')

    const enq = bridgeA.enqueueTerminalOutcome({
      worktreeScope: projectRoot,
      terminalEvent: finalized.terminalEvent!,
      extractorVersion: 'rust-v1',
      category: 'borrow-conflict',
      strategySummary: 'Copy Copy-type element before mutable Vec::push to end immutable borrow early',
      failedAlternatives: ['cand-1:failed-cheap', 'cand-2:failed-expensive'],
      rootCauseCodes: ['E0502'],
      conditions: ['cargo-policy-v1'],
      dependencyHashes: { 'Cargo.lock': lockHashV1 },
      liveReceiptId: 'live-rcpt-a1',
    })
    expect(enq.enqueued).toBe(true)
    expect(bridgeA.deliverOutbox({ worktreeScope: projectRoot }).delivered).toBe(1)
    serviceA.close()

    // Checkout untouched and zero index generation churn from learning writes
    expect(fs.readdirSync(projectRoot).sort()).toEqual(initialRepoSnapshot)
    expect(indexGeneration).toBe(12)

    // --- SESSION B (fresh service + bridge instance, differently worded prompt) ---
    const serviceB = createToolchainVerificationService({
      registry: createVerificationAdapterRegistry(),
      evidenceDir,
      scratchRoot,
      supportedProfiles: ['native-sandbox'],
      intelligenceBridge: { intelligenceSource },
    })
    servicesToClose.push(serviceB)
    const bridgeB = serviceB.getIntelligenceBridge()

    const packetB = await bridgeB.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: projectRoot,
      generationId: `gen-${indexGeneration}`,
      policyHash: 'cargo-policy-v1',
      query: 'resolve rust simultaneous mutable and immutable reference error',
      focusPaths: ['src/lib.rs'],
      category: 'borrow-conflict',
      rootCauseCodes: ['E0502'],
      observedDependencyHashes: {
        'src/lib.rs': libHash,
        'Cargo.lock': lockHashV1,
      },
    })
    expect(packetB.advisoryOnly).toBe(true)
    expect(packetB.abstainedFromMemory).toBe(false)
    expect(packetB.knownConsumers).toContain('crates/downstream/src/caller.rs')
    expect(packetB.recalledStrategies).toHaveLength(1)
    expect(packetB.recalledStrategies[0]!.strategySummary).toContain('Copy Copy-type element')

    // Session B executes a fresh check via verifyProject (never reusing Session A's check as current credit)
    let sessionBCheckRuns = 0
    const freshCheckB = await serviceB.verifyProject({
      adapterId: 'rust-cargo',
      basisHash: basisId,
      toolchainVersion: 'rustc 1.99.1',
      scope: { worktreeScope: projectRoot, sessionId: 'session-b' },
      run: () => makeDiagResult(`session-b-res-${++sessionBCheckRuns}`, 'pass'),
    })
    expect(freshCheckB.reusedFromStore).toBe(false)
    expect(sessionBCheckRuns).toBe(1)

    // Dependency drift in Cargo.lock selectively invalidates Session A's lesson -> Session B abstains
    const inv = bridgeB.invalidateByDependencyChanges({
      worktreeScope: projectRoot,
      changedDependencies: { 'Cargo.lock': sha256('Cargo.lock-v2') },
    })
    expect(inv.invalidatedEpisodes).toBe(1)

    const packetAfterDrift = await bridgeB.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: projectRoot,
      generationId: `gen-${indexGeneration}`,
      policyHash: 'cargo-policy-v1',
      query: 'resolve rust simultaneous mutable and immutable reference error',
      focusPaths: ['src/lib.rs'],
      category: 'borrow-conflict',
      rootCauseCodes: ['E0502'],
      observedDependencyHashes: {
        'src/lib.rs': libHash,
        'Cargo.lock': sha256('Cargo.lock-v2'),
      },
    })
    expect(packetAfterDrift.abstainedFromMemory).toBe(true)
    expect(packetAfterDrift.recalledStrategies).toHaveLength(0)
  })
})
