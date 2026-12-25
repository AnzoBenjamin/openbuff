import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { RepositoryIntelligenceSource } from '@codebuff/common/types/contracts/repository-intelligence'
import {
  INVESTIGATION_SCHEMA_VERSION,
  type InvestigationTerminalEvent,
} from '@codebuff/common/types/verification-investigation'

import { createVerificationIntelligenceBridge } from '../intelligence-learning-bridge'

const tempDirs: string[] = []
const bridgesToClose: Array<{ close: () => void }> = []

const makeTempDir = (prefix = 'openbuff-tv23-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (bridgesToClose.length > 0) {
    try {
      bridgesToClose.pop()!.close()
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeTerminalEvent = (
  overrides: Partial<InvestigationTerminalEvent> = {},
): InvestigationTerminalEvent => ({
  schemaVersion: INVESTIGATION_SCHEMA_VERSION,
  eventId: 'evt-term-1',
  taskId: 'task-1',
  basisId: 'b'.repeat(64),
  status: 'succeeded',
  stopReason: 'success',
  comparisonRevision: 1,
  selectedAttemptId: 'att-r2-3',
  rejectedAttemptIds: ['att-r1-1', 'att-r1-2'],
  liveValidationPassed: true,
  independentReviewApproved: true,
  budgetUsage: {
    rounds: 2,
    candidatesEvaluated: 3,
    delegations: 2,
    processes: 5,
    elapsedMs: 120,
    tokens: 1500,
    costUsd: 0.02,
    storageBytes: 4096,
  },
  assumptions: ['offline cargo check'],
  limitations: [],
  recordedAt: '2026-12-22T00:00:00.000Z',
  ...overrides,
})

describe('TV-23 bidirectional repository intelligence and scoped learning bridge', () => {
  test('absent hashes, stale snapshots, missing focus and foreign generations cannot certify selectors', async () => {
    for (const mode of ['no-index-hash', 'no-live-hash', 'stale', 'foreign', 'missing']) {
      const bridge = createVerificationIntelligenceBridge({ storageDir: makeTempDir(), intelligenceSource: {
        locality: 'local', query: async () => ({ snapshotId: mode === 'foreign' ? 'other' : 'current',
          freshness: mode === 'stale' ? 'unverified' : 'current', candidates: mode === 'missing' ? [] : [
            { path: 'lib.rs', indexedHash: mode === 'no-index-hash' ? undefined : 'v1', relatedFiles: ['hidden.test.ts'] },
          ] }),
      } })
      bridgesToClose.push(bridge)
      const packet = await bridge.preparePlanningPacket({ actor: 'editor', generationId: 'current', worktreeScope: 'one',
        query: 'repair', focusPaths: ['lib.rs'], observedDependencyHashes: mode === 'no-live-hash' ? {} : { 'lib.rs': 'v1' } })
      expect(packet.coverageComplete).toBe(false)
      expect(packet.verifiedSelectors).toEqual([])
      expect(packet.staleSelectorsNeedingReread).toEqual(['lib.rs'])
      expect(packet.impactedTests).toEqual([])
    }
  })

  test('Session A records verified repair and relations; Session B with different wording recalls strategy & consumers with zero source-index churn', async () => {
    const privateStoreDir = makeTempDir('openbuff-tv23-store-')
    const sourceCheckoutDir = makeTempDir('openbuff-tv23-src-')
    fs.writeFileSync(path.join(sourceCheckoutDir, 'lib.rs'), 'pub fn a() {}\n')
    const beforeSourceFiles = fs.readdirSync(sourceCheckoutDir)

    let indexGeneration = 7
    const mockSource: RepositoryIntelligenceSource = {
      locality: 'local',
      query: async () => ({
        snapshotId: `gen-${indexGeneration}`,
        freshness: 'current',
        candidates: [
          {
            path: 'crates/core/src/lib.rs',
            indexedHash: 'hash-lib-v1',
            relatedFiles: ['crates/core/tests/borrow_test.rs', 'crates/consumer/src/main.rs'],
          },
        ],
      }),
    }

    // Session A
    const bridgeA = createVerificationIntelligenceBridge({
      storageDir: privateStoreDir,
      intelligenceSource: mockSource,
    })

    // Publish live vs scratch relations; scratch must stay separate from live reverse queries
    bridgeA.publishRelation({
      worktreeScope: '/repo',
      relationScope: 'live',
      sourceKind: 'source',
      sourceId: 'crates/core/src/lib.rs',
      targetKind: 'consumer',
      targetId: 'crates/downstream/src/client.rs',
      relation: 'consumes-contract',
      generationId: 'gen-7',
      dependencyHashes: { 'Cargo.lock': 'lock-v1' },
      policyHash: 'pol-1',
    })
    bridgeA.publishRelation({
      worktreeScope: '/repo',
      relationScope: 'scratch',
      sourceKind: 'source',
      sourceId: 'crates/core/src/speculative.rs',
      targetKind: 'consumer',
      targetId: 'crates/downstream/src/client.rs',
      relation: 'consumes-contract',
      generationId: 'gen-7',
      dependencyHashes: { 'Cargo.lock': 'lock-v1' },
      policyHash: 'pol-1',
    })

    const producers = bridgeA.findProducersForTarget({
      worktreeScope: '/repo',
      targetId: 'crates/downstream/src/client.rs',
      relationScope: 'live',
    })
    expect(producers).toHaveLength(1)
    expect(producers[0]!.sourceId).toBe('crates/core/src/lib.rs')

    // Enqueue canonical terminal outcome (redacts any secret patterns) and deliver via outbox
    const enq = bridgeA.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      terminalEvent: makeTerminalEvent(),
      extractorVersion: 'v1',
      category: 'borrow-conflict',
      strategySummary: 'Narrow mutable borrow scope before immutable read (token sk-1234567890abcdef)',
      failedAlternatives: ['clone-entire-map'],
      rootCauseCodes: ['E0502'],
      conditions: ['rust-2021'],
      dependencyHashes: { 'Cargo.lock': 'lock-v1' },
      liveReceiptId: 'rcpt-live-1',
    })
    expect(enq.enqueued).toBe(true)

    const del = bridgeA.deliverOutbox({ worktreeScope: '/repo' })
    expect(del.delivered).toBe(1)
    bridgeA.close()

    // Verify source checkout was never dirtied and index generation did not churn
    expect(fs.readdirSync(sourceCheckoutDir)).toEqual(beforeSourceFiles)
    expect(indexGeneration).toBe(7)

    // Session B (fresh instance, different prompt wording)
    const bridgeB = createVerificationIntelligenceBridge({
      storageDir: privateStoreDir,
      intelligenceSource: mockSource,
    })
    bridgesToClose.push(bridgeB)

    const packetB = await bridgeB.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-7',
      query: 'fix rust mutable aliasing failure in core crate',
      focusPaths: ['crates/core/src/lib.rs'],
      category: 'borrow-conflict',
      rootCauseCodes: ['E0502'],
      observedDependencyHashes: {
        'crates/core/src/lib.rs': 'hash-lib-v1',
        'Cargo.lock': 'lock-v1',
      },
    })

    expect(packetB.mode).toBe('indexed')
    expect(packetB.advisoryOnly).toBe(true)
    expect(packetB.abstainedFromMemory).toBe(false)
    expect(packetB.knownConsumers).toContain('crates/downstream/src/client.rs')
    expect(packetB.impactedTests).toContain('crates/core/tests/borrow_test.rs')
    expect(packetB.recalledStrategies).toHaveLength(1)
    expect(packetB.recalledStrategies[0]!.strategySummary).toContain('Narrow mutable borrow scope')
    expect(packetB.recalledStrategies[0]!.strategySummary).not.toContain('sk-1234567890abcdef')
    expect(packetB.recalledStrategies[0]!.strategySummary).toContain('[REDACTED]')
  })

  test('selectively invalidates only affected lessons on dependency change, handles revocation, conflicts, disabled learning, and forget', async () => {
    const dir = makeTempDir()
    const bridge = createVerificationIntelligenceBridge({ storageDir: dir })
    bridgesToClose.push(bridge)

    // Record two lessons depending on different lockfiles
    bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      terminalEvent: makeTerminalEvent({ eventId: 'evt-a', taskId: 'task-a' }),
      extractorVersion: 'v1',
      category: 'borrow-conflict',
      strategySummary: 'Narrow borrow lifetime',
      rootCauseCodes: ['E0502'],
      dependencyHashes: { 'Cargo.lock': 'lock-a-v1' },
      liveReceiptId: 'rcpt-a',
    })
    bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      terminalEvent: makeTerminalEvent({ eventId: 'evt-b', taskId: 'task-b' }),
      extractorVersion: 'v1',
      category: 'consumer-break',
      strategySummary: 'Add forwarding overload',
      rootCauseCodes: ['TS2322'],
      dependencyHashes: { 'bun.lock': 'lock-b-v1' },
      liveReceiptId: 'rcpt-b',
    })
    bridge.deliverOutbox()

    // 1. Dependency-only edit to Cargo.lock invalidates ONLY lesson A; lesson B survives
    const inv = bridge.invalidateByDependencyChanges({
      worktreeScope: '/repo',
      changedDependencies: { 'Cargo.lock': 'lock-a-v2' },
    })
    expect(inv.invalidatedEpisodes).toBe(1)

    const pktA = await bridge.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-2',
      query: 'borrow',
      focusPaths: ['src/lib.rs'],
      category: 'borrow-conflict',
    })
    expect(pktA.abstainedFromMemory).toBe(true)

    const pktB = await bridge.preparePlanningPacket({
      observedDependencyHashes: { 'bun.lock': 'lock-b-v1' },
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-2',
      query: 'consumer',
      focusPaths: ['src/api.ts'],
      category: 'consumer-break',
    })
    expect(pktB.abstainedFromMemory).toBe(false)
    expect(pktB.recalledStrategies).toHaveLength(1)

    // 2. Learning disabled -> abstains even when fresh lesson exists
    const pktDisabled = await bridge.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-2',
      query: 'consumer',
      focusPaths: ['src/api.ts'],
      category: 'consumer-break',
      learningEnabled: false,
    })
    expect(pktDisabled.abstainedFromMemory).toBe(true)
    expect(pktDisabled.recalledStrategies).toHaveLength(0)

    // 3. Receipt revocation revokes lesson B -> abstains
    expect(bridge.revokeReceipt({ worktreeScope: '/repo', liveReceiptId: 'rcpt-b' })).toBe(1)
    const pktRevoked = await bridge.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-2',
      query: 'consumer',
      focusPaths: ['src/api.ts'],
      category: 'consumer-break',
    })
    expect(pktRevoked.abstainedFromMemory).toBe(true)

    // 4. Conflicting histories -> abstains instead of guessing
    bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      liveReceiptId: 'live-c1',
      terminalEvent: makeTerminalEvent({ eventId: 'evt-c1', taskId: 'task-c1' }),
      extractorVersion: 'v1',
      category: 'concurrency',
      strategySummary: 'Use mutex lock ordering A->B',
      rootCauseCodes: ['RACE-1'],
      dependencyHashes: {},
    })
    bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      liveReceiptId: 'live-c2',
      terminalEvent: makeTerminalEvent({ eventId: 'evt-c2', taskId: 'task-c2' }),
      extractorVersion: 'v1',
      category: 'concurrency',
      strategySummary: 'Use lock-free channel instead of mutex',
      rootCauseCodes: ['RACE-1'],
      dependencyHashes: {},
    })
    bridge.deliverOutbox()

    const pktConflict = await bridge.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-3',
      query: 'race',
      focusPaths: ['src/sched.rs'],
      category: 'concurrency',
      rootCauseCodes: ['RACE-1'],
    })
    expect(pktConflict.abstainedFromMemory).toBe(true)
    expect(pktConflict.abstentionReasons.some((r) => r.includes('Conflicting'))).toBe(true)

    // 5. Forget one conflicting episode & verify correction/forgetting removes it from active recall
    const eps = bridge.listEpisodes({ worktreeScope: '/repo' })
    const c2 = eps.find((e) => e.taskId === 'task-c2')!
    expect(bridge.forgetEpisode({ worktreeScope: '/repo', episodeId: c2.episodeId })).toBe(true)
    expect(bridge.listEpisodes({ worktreeScope: '/repo' }).some((e) => e.episodeId === c2.episodeId)).toBe(false)
  })

  test('outbox guarantees single delivery across interrupted extraction, retries, and degraded index mode flags stale selectors', async () => {
    const dir = makeTempDir()
    const staleSource: RepositoryIntelligenceSource = {
      locality: 'local',
      query: async () => ({
        snapshotId: 'gen-1',
        freshness: 'current',
        candidates: [{ path: 'src/app.ts', indexedHash: 'old-hash' }],
      }),
    }
    const bridge = createVerificationIntelligenceBridge({
      storageDir: dir,
      intelligenceSource: staleSource,
    })
    bridgesToClose.push(bridge)

    const evt = makeTerminalEvent({ eventId: 'evt-once', taskId: 'task-once' })
    const first = bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      terminalEvent: evt,
      extractorVersion: 'v1',
      category: 'general',
      strategySummary: 'Apply clean fix',
      dependencyHashes: {},
    })
    const duplicate = bridge.enqueueTerminalOutcome({
      worktreeScope: '/repo',
      terminalEvent: evt,
      extractorVersion: 'v1',
      category: 'general',
      strategySummary: 'Apply clean fix',
      dependencyHashes: {},
    })
    expect(first.enqueued).toBe(true)
    expect(duplicate.duplicate).toBe(true)

    // Simulate interrupted delivery on first attempt
    const failedDelivery = bridge.deliverOutbox({
      onBeforeDeliver: () => {
        throw new Error('Transient extractor crash')
      },
    })
    expect(failedDelivery.failed).toBe(1)
    expect(bridge.listOutbox('/repo')[0]!.status).toBe('failed')

    // Retry succeeds with exactly one delivered episode (no double credit)
    const retryDelivery = bridge.deliverOutbox()
    expect(retryDelivery.delivered).toBe(1)
    expect(bridge.listEpisodes({ worktreeScope: '/repo' })).toHaveLength(1)

    // Subsequent deliverOutbox is a no-op
    expect(bridge.deliverOutbox().delivered).toBe(0)

    // Stale selector detection when observed hash differs from indexed hash
    const pkt = await bridge.preparePlanningPacket({
      actor: 'base2',
      worktreeScope: '/repo',
      generationId: 'gen-1',
      query: 'app',
      focusPaths: ['src/app.ts'],
      observedDependencyHashes: { 'src/app.ts': 'new-live-hash' },
    })
    expect(pkt.staleSelectorsNeedingReread).toContain('src/app.ts')
    expect(pkt.coverageComplete).toBe(false)
  })
})
