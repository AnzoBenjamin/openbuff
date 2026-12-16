import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IndexManager } from '../../packages/indexer/src/index-manager'
import { closeIndexStorage, loadIndexMutationJournal } from '../../packages/indexer/src/durable-index-store'
import { classifyIndexWatchPath } from '../../cli/src/utils/index-workspace-watcher'
import { validateBundles } from './gate'
import { computeBundleChecksum, makeRunMetadata, writePrivateBundleFile } from './schemas'
import {
  diagnoseIndexLock,
  getIndexDir,
  getIndexPublicationToken,
  isIndexStale,
  LOCK_RECEIPT_TTL_MS,
  MAX_INDEX_AGE_MS,
  recoverIndexLock,
} from '../../packages/indexer/src/index-store'
import { collectWatchableDirectoriesWithGaps } from '../../cli/src/utils/index-dir-watch'
import { handleQueryIndex } from '../../packages/agent-runtime/src/tools/handlers/tool/query-index'
import { compileMemoryV2Context } from '../../packages/agent-runtime/src/util/memory-v2-context'
import {
  evaluatePlaybookGate,
  type PlaybookShadowObservation,
} from '../../packages/agent-runtime/src/memory/playbook-gate'
import { detectContradictions } from '../../common/src/util/contradiction-detector'
import { MemoryV2Coordinator } from '../../sdk/src/services/memory-v2/coordinator'
import { MemoryV2OperatorService } from '../../sdk/src/services/memory-v2/operator-service'
import { BunSQLiteMemoryRepository } from '../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import {
  computePlaybookLifecycleRevision,
  evaluatePlaybookLifecycle,
} from '../../cli/src/services/memory-v2/playbook-lifecycle'
import { handleMemoryCommandBlocks } from '../../cli/src/commands/memory-command'
import {
  MemoryAppendRequestSchema,
  MemoryEventDraftSchema,
  ProjectIdSchema,
} from '@codebuff/common/types/memory-v2'
import type { AgentState } from '@codebuff/common/types/session-state'
import type {
  MemoryRetrievalRequest,
  MemoryRetrievalResult,
} from '@codebuff/common/types/memory-v2'

function makeTempProject(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'src', 'invoice.ts'),
    'export function calculateInvoiceTotal(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0)\n}\n',
    'utf8',
  )
  return dir
}

describe('B0 disposable defect reproductions', () => {
  test('abandoned-lock-retry-loop: a dead owner requires verified recovery without retry', async () => {
    const projectRoot = makeTempProject('openbuff-b0-lock-')
    try {
      const indexDir = getIndexDir(projectRoot)
      fs.mkdirSync(indexDir, { recursive: true })
      // Use a synthetic dead PID (99999999 is not a live process on Linux)
      const deadLockPath = path.join(indexDir, '.openbuff-index.lock')
      fs.writeFileSync(
        deadLockPath,
        `99999999:synthetic-dead-owner-token\n${Date.now() - 60_000}\n`,
        'utf8',
      )

      const manager = IndexManager.getInstance(projectRoot, {
        enabled: true,
      })
      manager.ensureBuilt()
      await manager.waitUntilReady()

      const status = manager.getStatus()
      // I1 fix: IndexCacheLockRecoveryError is classified as non-retryable recovery-required
      expect(status.lastBuildError).toBeDefined()
      expect(status.lastBuildError?.message).toMatch(/lock|recovery/i)
      expect(status.lastBuildError?.code).toBe('recovery-required')
      expect(status.lastBuildError?.retryable).toBe(false)

      // Read-only diagnosis returns a receipt for dead owner
      const diagnosis = await diagnoseIndexLock(projectRoot)
      expect(diagnosis.exists).toBe(true)
      expect(diagnosis.ownerStatus).toBe('dead')
      expect(diagnosis.recoverable).toBe(true)
      expect(diagnosis.receipt).toBeTruthy()

      // Wrong receipt is refused
      const badRecovery = await recoverIndexLock(projectRoot, 'wrong-receipt')
      expect(badRecovery.recovered).toBe(false)

      // Valid receipt quarantines the lock atomically (never unlinks) and writes durable recovery record
      const recovery = await recoverIndexLock(projectRoot, diagnosis.receipt!)
      expect(recovery.recovered).toBe(true)
      expect(recovery.quarantinePath).toBeTruthy()
      expect(fs.existsSync(recovery.quarantinePath!)).toBe(true)
      expect(recovery.recoveryRecordPath).toBeTruthy()
      expect(fs.existsSync(recovery.recoveryRecordPath!)).toBe(true)
      expect(fs.existsSync(deadLockPath)).toBe(false)

      // Post-recovery rebuild must succeed without ownership-mismatch and serve indexed files!
      manager.retryBuild()
      expect(await manager.waitUntilReconciled()).toBe(true)
      const recoveredStatus = manager.getStatus()
      expect(recoveredStatus.state).toBe('ready')
      expect(recoveredStatus.lastBuildError).toBeUndefined()
      expect(recoveredStatus.totalIndexed).toBeGreaterThan(0)
      expect(
        manager.query('calculateInvoiceTotal').results[0]?.path,
      ).toBe('src/invoice.ts')

      // Expired receipt is refused deterministically
      fs.writeFileSync(
        deadLockPath,
        `99999999:expired-receipt-token\n${Date.now() - 60_000}\n`,
        'utf8',
      )
      const expiredDiag = await diagnoseIndexLock(projectRoot, {
        cacheDir: '.codebuff-index',
        nowMs: Date.now() - LOCK_RECEIPT_TTL_MS - 1_000,
      })
      expect(expiredDiag.recoverable).toBe(true)
      const expiredApply = await recoverIndexLock(
        projectRoot,
        expiredDiag.receipt!,
      )
      expect(expiredApply.recovered).toBe(false)
      expect(expiredApply.reason).toMatch(/expired/i)

      // Concurrent maintenance lock refuses second recovery apply
      const freshDiag = await diagnoseIndexLock(projectRoot)
      const maintLockPath = path.join(indexDir, '.openbuff-index-maintenance.lock')
      fs.writeFileSync(maintLockPath, `${process.pid}\n`, 'utf8')
      const busyApply = await recoverIndexLock(projectRoot, freshDiag.receipt!)
      expect(busyApply.recovered).toBe(false)
      expect(busyApply.reason).toMatch(/Another maintenance or recovery/i)
      fs.rmSync(maintLockPath, { force: true })

      // Clean up dead lock before live owner check
      const cleanupApply = await recoverIndexLock(projectRoot, freshDiag.receipt!)
      expect(cleanupApply.recovered).toBe(true)

      // Live owner lock is refused
      fs.writeFileSync(
        deadLockPath,
        `${process.pid}:live-owner-token\n${Date.now()}\n`,
        'utf8',
      )
      const liveDiagnosis = await diagnoseIndexLock(projectRoot)
      expect(liveDiagnosis.ownerStatus).toBe('live')
      expect(liveDiagnosis.recoverable).toBe(false)
      const liveRecovery = await recoverIndexLock(
        projectRoot,
        liveDiagnosis.receipt!,
      )
      expect(liveRecovery.recovered).toBe(false)
    } finally {
      await closeIndexStorage(projectRoot)
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  test('query-suppression-css-vs-ts: remembered CSS does not suppress a scoped TypeScript query', async () => {
    let hostIndexCalls = 0
    const agentState = {
      workspaceState: {
        revision: 1,
        snapshotId: 'snap-1',
      },
      memoryV2Context: {
        schemaVersion: 2,
        userInputId: 'u-1',
        queryId: 'q-1',
        taskId: 'task-1',
        result: {
          schemaVersion: 2,
          queryId: 'q-1',
          projectId: 'proj-1',
          generatedAt: new Date().toISOString(),
          matchedTasks: [],
          verifiedKnowledge: [
            {
              observation: {
                observationId: 'obs-css-1',
                taskId: 'task-1',
                kind: 'discovery',
                summary: 'Avatar styling in src/avatar.css',
                detail: '.avatar { border-radius: 50%; }',
                confidence: 0.9,
                tags: [],
                observedAt: new Date().toISOString(),
                evidence: [],
              },
              score: 1.0,
              verifiedEvidence: [
                {
                  artifact: {
                    artifactId: 'artifact-css-1',
                    location: 'src/avatar.css',
                    classification: {
                      kind: 'source',
                      generated: false,
                      sensitivity: 'internal',
                      labels: [],
                    },
                  },
                  selector: { kind: 'file', path: 'src/avatar.css' },
                  provenance: {
                    origin: 'tool',
                    recordedBy: 'test',
                    sourceEventIds: [],
                    metadata: {},
                  },
                  capturedAt: new Date().toISOString(),
                  contentDigest: 'sha256:0123456789abcdef',
                  excerpt: '.avatar { border-radius: 50%; }',
                },
              ],
              verifiedAt: new Date().toISOString(),
              reasons: [
                {
                  code: 'semantic-match',
                  contribution: 0.8,
                  detail: 'Matched',
                },
              ],
            },
          ],
          reusableDiscovery: [],
          rereadRequired: [],
          historicalContext: [],
          degradation: {
            state: 'none',
          },
          rankingReasons: [],
        },
      },
    } as unknown as AgentState

    const result = await handleQueryIndex({
      previousToolCallFinished: Promise.resolve(),
      toolCall: {
        toolCallId: 'tc-1',
        toolName: 'query_index',
        input: {
          query: 'invoice',
          pathPrefixes: ['src'],
          fileTypes: ['ts'],
        },
      } as any,
      agentState,
      requestClientToolCall: async () => {
        hostIndexCalls += 1
        return [
          {
            type: 'json',
            value: {
              results: [
                {
                  path: 'src/invoice.ts',
                  score: 1.0,
                },
              ],
            },
          },
        ]
      },
    } as any)

    // M1 fix: query_index always forwards the full requested search to the host
    expect(hostIndexCalls).toBe(1)
    expect(JSON.stringify(result.output)).toContain('src/invoice.ts')
    expect(JSON.stringify(result.output)).not.toContain('src/avatar.css')
  })

  test('multiline-decision-attribution: emitted multiline detail retains the exact observation ID', () => {
    const multilineDetail =
      'Line 1: Use SQLite immediate transactions.\n---\n\n[section]\nLine 2: Never unlink foreign locks.'
    const turnContext = {
      schemaVersion: 2,
      userInputId: 'u-ml-1',
      queryId: 'q-ml-1',
      taskId: 'task-ml-1',
      result: {
        schemaVersion: 2,
        queryId: 'q-ml-1',
        projectId: 'proj-ml-1',
        generatedAt: new Date().toISOString(),
        matchedTasks: [],
        verifiedKnowledge: [
          {
            observation: {
              observationId: 'obs-multiline-1',
              taskId: 'task-ml-1',
              kind: 'decision',
              summary: 'Locking policy',
              detail: multilineDetail,
              confidence: 0.95,
              tags: [],
              observedAt: new Date().toISOString(),
              evidence: [],
            },
            score: 1.0,
            verifiedEvidence: [
              {
                artifact: {
                  artifactId: 'artifact-lock-1',
                  location: 'packages/indexer/src/index-store.ts',
                  classification: {
                    kind: 'source',
                    generated: false,
                    sensitivity: 'internal',
                    labels: [],
                  },
                },
                selector: {
                  kind: 'file',
                  path: 'packages/indexer/src/index-store.ts',
                },
                provenance: {
                  origin: 'tool',
                  recordedBy: 'test',
                  sourceEventIds: [],
                  metadata: {},
                },
                capturedAt: new Date().toISOString(),
                contentDigest: 'sha256:fedcba9876543210',
                excerpt: 'withLocalCacheLock',
              },
            ],
            verifiedAt: new Date().toISOString(),
            reasons: [
              {
                code: 'semantic-match',
                contribution: 0.9,
                detail: 'Matched',
              },
            ],
          },
        ],
        reusableDiscovery: [],
        rereadRequired: [],
        historicalContext: [],
        degradation: {
          state: 'none',
        },
        rankingReasons: [],
      },
    } as unknown as Parameters<typeof compileMemoryV2Context>[0]

    const emittedObservationIds: string[] = []
    const compiled = compileMemoryV2Context(turnContext, {
      maxChars: 8_000,
      emittedObservationIds,
    })

    // The text itself is present in compiled output,
    expect(compiled).toContain('obs-multiline-1')
    expect(compiled).toContain('Line 1: Use SQLite immediate transactions.')
    expect(compiled).toContain('Line 2: Never unlink foreign locks.')
    // M1 fix: multiline detail with internal record/section delimiters preserves exact observationId attribution
    expect(emittedObservationIds).toContain('obs-multiline-1')

    // Clipped record negative test: truncated entry must NEVER emit observationId
    const clippedIds: string[] = []
    compileMemoryV2Context(turnContext, {
      maxChars: 140,
      emittedObservationIds: clippedIds,
    })
    expect(clippedIds).toEqual([])
  })

  test('forgotten-memory-ordinary-vs-operator: ordinary actor query requests includeHistorical: false', async () => {
    const tmpDir = makeTempProject('openbuff-b0-hist-')
    const opened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: tmpDir,
    })
    if (opened.status !== 'ok') throw new Error(opened.error.message)
    const repo = opened.repository
    try {
      const capturedRequests: MemoryRetrievalRequest[] = []
      const realQuery = repo.query.bind(repo)
      const spiedRepo = new Proxy(repo, {
        get(target, prop, receiver) {
          if (prop === 'query') {
            return async (req: MemoryRetrievalRequest) => {
              capturedRequests.push(req)
              return realQuery(req)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      })

      const projectId = ProjectIdSchema.parse('project:b0-hist')
      const coordinator = new MemoryV2Coordinator({
        projectId,
        repository: spiedRepo as any,
        authority: 'sqlite-v2-opt-in',
        capture: 'safe',
      })

      const agentState = {} as AgentState
      await coordinator.prepareTurn({
        agentState,
        trustedUserInputId: 'u-b0-hist',
        query: 'check forgotten memory behavior',
      })

      // M1 fix: ordinary actor retrieval genuinely invokes repository.query with includeHistorical: false
      expect(capturedRequests).toHaveLength(1)
      expect(capturedRequests[0]?.includeHistorical).toBe(false)
    } finally {
      await repo.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('shadow-playbook-observation: inject-only playbook emits shadow observation with zero blocking verdict', () => {
    const shadowObservations: PlaybookShadowObservation[] = []
    const evidenceLog = { entries: [] } as any
    const injectOnlyPlaybook = {
      playbookId: 'pb-shadow-1',
      projectId: 'proj-1',
      title: 'Run tests before git push',
      guidance: 'Run bun test before pushing.',
      enforcement: 'inject-only' as const,
      status: 'active' as const,
      scope: { repos: [], agentTypes: [] },
      trigger: {
        tool: 'spawn_agents',
        spawnAgentType: 'git-committer',
        requireEvidence: [
          {
            kind: 'validationSucceeded' as const,
            validationKinds: ['ci-local'],
            withinMs: 600_000,
          },
        ],
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as any

    const verdicts = evaluatePlaybookGate({
      toolName: 'spawn_agents',
      input: { agents: [{ agent_type: 'git-committer', prompt: 'commit' }] },
      playbooks: [injectOnlyPlaybook],
      evidenceLog,
      nowMs: Date.now(),
      env: { OPENBUFF_PLAYBOOK_GATE: 'block' },
      onShadowObservation: (obs) => shadowObservations.push(obs),
    })

    // Zero enforcement change: no blocking or warning verdict emitted
    expect(verdicts).toEqual([])
    // Shadow observation captures eligible opportunity truthfully
    expect(shadowObservations).toHaveLength(1)
    expect(shadowObservations[0]?.applicable).toBe(true)
    expect(shadowObservations[0]?.wouldWarn).toBe(true)
    expect(shadowObservations[0]?.missing.length).toBeGreaterThan(0)
  })

  test('contradiction-detection: detects partial chunk overlap and path-only decision proposals', () => {
    const groups = detectContradictions({
      observations: [
        {
          observationId: 'obs-partial-1',
          kind: 'decision',
          stableChunkIds: ['chunk-a', 'chunk-b'],
          forgotten: false,
          superseded: false,
          corrected: false,
        },
        {
          observationId: 'obs-partial-2',
          kind: 'decision',
          stableChunkIds: ['chunk-b', 'chunk-c'],
          forgotten: false,
          superseded: false,
          corrected: false,
        },
        {
          observationId: 'obs-path-1',
          kind: 'constraint',
          stableChunkIds: [],
          paths: ['src/auth.ts'],
          forgotten: false,
          superseded: false,
          corrected: false,
        },
        {
          observationId: 'obs-path-2',
          kind: 'decision',
          stableChunkIds: [],
          paths: ['./src/auth.ts'],
          forgotten: false,
          superseded: false,
          corrected: false,
        },
      ],
    })

    const hasPartialGroup = groups.some(
      (g) =>
        g.observationIds.includes('obs-partial-1') &&
        g.observationIds.includes('obs-partial-2'),
    )
    const hasPathGroup = groups.some(
      (g) =>
        g.observationIds.includes('obs-path-1') &&
        g.observationIds.includes('obs-path-2'),
    )
    expect(hasPartialGroup).toBe(true)
    expect(hasPathGroup).toBe(true)
  })

  test('watcher-noise-and-coverage: operational writes leave the index and mutation journal unchanged', async () => {
    const root = makeTempProject('openbuff-b0-noise-')
    const manager = IndexManager.getInstance(root, { enabled: true })
    const log = 'debug/cli.jsonl'
    try {
      fs.mkdirSync(path.join(root, 'debug'))
      fs.writeFileSync(path.join(root, log), 'fixture\n')
      for (let i = 0; i < 6; i++) fs.mkdirSync(path.join(root, 'src', `sub-${i}`))
      const coverage = collectWatchableDirectoriesWithGaps(root, { maxWatchers: 2 })
      expect(coverage.complete).toBe(false)
      expect(coverage.uncoveredRoots.some(dir => dir === 'src' || dir.startsWith('src/'))).toBe(true)
      expect(await manager.waitUntilReconciled()).toBe(true)
      const snapshot = manager.getSnapshot()!
      expect(Object.keys(snapshot.files)).toEqual(['src/invoice.ts'])
      const publication = getIndexPublicationToken(snapshot)
      expect(publication).toBeTruthy()
      const journal = await loadIndexMutationJournal(root)
      const epoch = manager.indexMutationEpoch
      expect(classifyIndexWatchPath({ projectRoot: root, fileName: log })).toEqual({ kind: 'ignore' })
      for (let i = 0; i < 10_000; i++) {
        fs.appendFileSync(path.join(root, log), 'fixture\n')
        manager.markPathsChanged({ changedPaths: [log], complete: true })
      }
      expect(await manager.waitUntilReconciled()).toBe(true)
      expect(manager.indexMutationEpoch).toBe(epoch)
      expect(getIndexPublicationToken(manager.getSnapshot()!)).toBe(publication)
      expect(await loadIndexMutationJournal(root)).toEqual(journal)
    } finally {
      await closeIndexStorage(root)
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)

  test('synthetic-timing-rejection: a rechecksummed benchmark cannot certify a synthetic clock', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-b0-clock-'))
    try {
      const meta = { ...makeRunMetadata('bench', 'b0-synthetic-clock'), status: 'passed', clockSource: 'synthetic' }
      const payload = { corpora: [] }
      const file = writePrivateBundleFile(dir, 'bench.json', {
        ...meta, payload, checksum: computeBundleChecksum(payload, meta.commit, meta.kind, meta),
      })
      const result = validateBundles([file], { requiredKinds: ['bench'] })
      expect(result.passed).toBe(false)
      expect(result.errors).not.toContain(`Checksum mismatch in ${file}`)
      expect(result.errors.join('\n')).toContain('uses synthetic timing')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('idle-staleness-and-status: complete watch suppresses 24h idle staleness, caps surface gaps, and pending mutations mask immediately', async () => {
    const projectRoot = makeTempProject('openbuff-i2-watch-')
    try {
      fs.writeFileSync(
        path.join(projectRoot, 'src', 'obsolete.ts'),
        'export const obsoleteSymbol = 42\n',
        'utf8',
      )
      for (let i = 0; i < 6; i++) {
        fs.mkdirSync(path.join(projectRoot, 'src', `sub-${i}`), {
          recursive: true,
        })
      }

      // Directory watch budget cap records explicit uncovered subtrees
      const capped = collectWatchableDirectoriesWithGaps(projectRoot, {
        maxWatchers: 4,
      })
      expect(capped.complete).toBe(false)
      expect(capped.uncoveredRoots.length).toBeGreaterThan(0)

      fs.writeFileSync(
        path.join(projectRoot, 'src', 'ledger.ts'),
        'export function postLedgerEntry(): string { return "posted" }\n',
        'utf8',
      )
      const manager = IndexManager.getInstance(projectRoot, { enabled: true })
      manager.ensureBuilt()
      await manager.waitUntilReady()

      const snap = manager.getSnapshot()!
      expect(snap).toBeTruthy()
      const agedIndex = {
        ...snap,
        builtAt: Date.now() - 24 * 60 * 60 * 1000, // 24 hours old
        freshness: 'verified' as const,
      }

      // Without complete watch coverage, 24h old index is stale
      expect(isIndexStale(agedIndex, MAX_INDEX_AGE_MS, undefined)).toBe(true)
      expect(
        isIndexStale(agedIndex, MAX_INDEX_AGE_MS, {
          active: true,
          complete: false,
          watchedDirectories: 4,
          uncoveredRoots: capped.uncoveredRoots,
        }),
      ).toBe(true)

      // With complete active watch coverage and zero pending mutations, 24h idle snapshot stays fresh!
      expect(
        isIndexStale(agedIndex, MAX_INDEX_AGE_MS, {
          active: true,
          complete: true,
          watchedDirectories: 10,
          uncoveredRoots: [],
        }),
      ).toBe(false)

      // Before deletion, obsoleteSymbol is returned with an indexedHash
      const before = manager.query('obsoleteSymbol')
      expect(before.results.some((r) => r.path === 'src/obsolete.ts')).toBe(
        true,
      )
      const invoiceBefore = manager.query('calculateInvoiceTotal')
      expect(invoiceBefore.results[0]?.indexedHash).toBeTruthy()

      // Immediately after markPathsChanged (before rebuild finishes), changed and deleted paths are masked from stale results while unaffected files stay served (PLAN.md I2)!
      const originalInvoiceHash = invoiceBefore.results[0]?.indexedHash
      fs.writeFileSync(
        path.join(projectRoot, 'src', 'invoice.ts'),
        'export function calculateInvoiceTotal(items: number[]): number {\n  return items.reduce((a, b) => a + b, 10)\n}\n',
        'utf8',
      )
      fs.rmSync(path.join(projectRoot, 'src', 'obsolete.ts'))
      manager.markPathsChanged({
        changedPaths: ['src/invoice.ts'],
        deletedPaths: ['src/obsolete.ts'],
        complete: true,
      })
      const afterDelete = manager.query('obsoleteSymbol')
      expect(
        afterDelete.results.some((r) => r.path === 'src/obsolete.ts'),
      ).toBe(false)
      const beforeRebuildChange = manager.query('calculateInvoiceTotal')
      expect(
        beforeRebuildChange.results.some((r) => r.path === 'src/invoice.ts'),
      ).toBe(false)
      const unaffectedLedger = manager.query('postLedgerEntry')
      expect(unaffectedLedger.results[0]?.path).toBe('src/ledger.ts')

      // Once reconciled, the edited file reappears with its fresh hash while the deleted file stays absent!
      expect(await manager.waitUntilReconciled()).toBe(true)
      const afterReconcile = manager.query('calculateInvoiceTotal')
      expect(afterReconcile.results[0]?.path).toBe('src/invoice.ts')
      expect(afterReconcile.results[0]?.indexedHash).toBeTruthy()
      expect(afterReconcile.results[0]?.indexedHash).not.toBe(
        originalInvoiceHash,
      )
      expect(
        manager.query('obsoleteSymbol').results.some((r) => r.path === 'src/obsolete.ts'),
      ).toBe(false)
    } finally {
      await closeIndexStorage(projectRoot)
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  test('M2 shadow-graduation-and-sqlite-contradictions: inject-only rules graduate naturally from deduplicated shadow receipts while enforcement counters stay zero, and SQLite flags path/range contradictions without equal/disjoint false positives', async () => {
    const tmpDir = makeTempProject('openbuff-m2-shadow-')
    const opened = await BunSQLiteMemoryRepository.open({
      repositoryRoot: tmpDir,
    })
    if (opened.status !== 'ok') throw new Error(opened.error.message)
    const repo = opened.repository
    const projectId = ProjectIdSchema.parse('project:m2-shadow')
    const now = Date.now()
    try {
      const shadowRule = await repo.upsertPlaybookByTriggerSignature({
        workspaceId: projectId,
        title: 'Run checks before git push',
        instruction: 'Ensure ci-local validation receipt exists before pushing.',
        trigger: {
          tool: 'run_terminal_command',
          terminalAction: 'git-push',
          requireEvidence: [
            {
              kind: 'validationSucceeded',
              validationKinds: ['ci-local'],
              withinMs: 600_000,
            },
          ],
        },
        scope: { repos: ['m2-repo'], agentTypes: ['basher'] },
        status: 'active',
        enforcement: 'inject-only',
        provenance: {
          origin: 'repository',
          recordedBy: 'm2-test',
          sourceEventIds: [],
          metadata: {},
        },
      })

      // 7 distinct eligible shadow opportunities + 1 duplicate retry -> stays at 7 (below 8 threshold)
      for (let i = 0; i < 7; i++) {
        await repo.recordPlaybookShadowObservation({
          playbookId: shadowRule.playbookId,
          triggerSignature: shadowRule.triggerSignature,
          playbookUpdatedAt: shadowRule.updatedAt,
          actorAgentType: 'basher',
          actionKey: `run_terminal_command:push-${i}`,
          applicable: true,
          prerequisitesSatisfied: i < 5,
          wouldWarn: i >= 5,
          missingCount: i >= 5 ? 1 : 0,
          outcome: 'eligible',
          observedAt: now - 10_000 + i * 100,
        })
      }
      // Duplicate callback of push-0 must be idempotent
      await repo.recordPlaybookShadowObservation({
        playbookId: shadowRule.playbookId,
        triggerSignature: shadowRule.triggerSignature,
        playbookUpdatedAt: shadowRule.updatedAt,
        actorAgentType: 'basher',
        actionKey: 'run_terminal_command:push-0',
        applicable: true,
        prerequisitesSatisfied: true,
        wouldWarn: false,
        missingCount: 0,
        outcome: 'eligible',
        observedAt: now - 5_000,
      })

      let summaries = await repo.getPlaybookShadowSummaries(projectId)
      expect(summaries.get(shadowRule.playbookId)?.eligibleFires).toBe(7)
      expect(
        evaluatePlaybookLifecycle(await repo.listAllPlaybooks(projectId), {
          nowMs: now,
          shadowSummaries: summaries,
        }),
      ).toEqual([])

      // 8th distinct opportunity crosses graduation threshold; enforcement counters stay zero!
      await repo.recordPlaybookShadowObservation({
        playbookId: shadowRule.playbookId,
        triggerSignature: shadowRule.triggerSignature,
        playbookUpdatedAt: shadowRule.updatedAt,
        actorAgentType: 'basher',
        actionKey: 'run_terminal_command:push-7',
        applicable: true,
        prerequisitesSatisfied: true,
        wouldWarn: false,
        missingCount: 0,
        outcome: 'eligible',
        observedAt: now - 1_000,
      })
      summaries = await repo.getPlaybookShadowSummaries(projectId)
      const rowsAt8 = await repo.listAllPlaybooks(projectId)
      expect(rowsAt8[0]?.counters.fired).toBe(0)
      const actionsAt8 = evaluatePlaybookLifecycle(rowsAt8, {
        nowMs: now,
        shadowSummaries: summaries,
      })
      expect(actionsAt8).toHaveLength(1)
      expect(actionsAt8[0]?.kind).toBe('promote')
      expect(actionsAt8[0]?.flipEnforcement).toBe('warn')
      expect(actionsAt8[0]?.shadowStats).toEqual({
        eligibleFires: 8,
        prerequisitesSatisfiedCount: 6,
        wouldWarnCount: 2,
        falsePositives: 0,
      })

      // CLI stale review revision is refused, current review revision promotes cleanly
      const unused = async (): Promise<never> => {
        throw new Error('unused')
      }
      const memDeps = {
        getRootDir: () => tmpDir,
        loadPersistedTaskMemory: unused,
        reconcileTaskMemoryEvidence: unused,
        pruneStaleTaskMemoryEvidence: unused,
        auditTaskMemoryV1Migration: unused,
        getWorkspaceMoves: unused,
        getMemoryV2: async () => ({
          status: 'available' as const,
          requestedAuthority: 'sqlite-v2-opt-in' as const,
          effectiveAuthority: 'sqlite-v2-opt-in' as const,
          projectId,
          repository: repo,
          operator: new MemoryV2OperatorService(repo),
          release: async () => undefined,
        }),
      }
      const staleRes = await handleMemoryCommandBlocks(
        'playbooks --apply --review-revision deadbeef00000000',
        memDeps as any,
      )
      expect((staleRes as any).tone).toBe('error')

      const validRev = computePlaybookLifecycleRevision(rowsAt8, summaries)
      const appliedRes = await handleMemoryCommandBlocks(
        `playbooks --apply --review-revision ${validRev}`,
        memDeps as any,
      )
      expect(appliedRes.state).toBe('report')
      const promoted = (await repo.listAllPlaybooks(projectId))[0]!
      expect(promoted.enforcement).toBe('warn')

      // Operator history requires trustedOperator: true
      const operator = new MemoryV2OperatorService(repo)
      const untrustedHist = await operator.history({
        projectId,
        query: 'auth',
        trustedOperator: false,
      })
      expect(untrustedHist.outcome).toBe('rejected')

      // SQLite contradiction detection: path-only conflict vs equal corroboration vs disjoint ranges
      const mkObs = (
        id: string,
        summary: string,
        detail: string,
        selector: any,
        pathLoc: string,
      ) => ({
        observationId: id,
        taskId: 'task:m2',
        kind: 'decision' as const,
        summary,
        detail,
        confidence: 0.9,
        tags: [],
        observedAt: '2026-01-01T00:00:00.000Z',
        evidence: [
          {
            artifact: {
              artifactId: `art:${id}`,
              location: pathLoc,
              classification: {
                kind: 'source' as const,
                generated: false,
                sensitivity: 'internal' as const,
                labels: [],
              },
            },
            selector,
            provenance: {
              origin: 'tool' as const,
              recordedBy: 'm2-test',
              sourceEventIds: [],
              metadata: {},
            },
            capturedAt: '2026-01-01T00:00:00.000Z',
            contentDigest: 'sha256:' + 'a'.repeat(64),
            excerpt: 'code',
          },
        ],
      })
      const obsList = [
        mkObs(
          'obs:conflict-1',
          'Auth token storage',
          'Store JWT in HttpOnly cookie',
          { kind: 'file', path: 'src/auth.ts' },
          'src/auth.ts',
        ),
        mkObs(
          'obs:conflict-2',
          'Auth token storage',
          'Store JWT in localStorage only',
          { kind: 'file', path: 'src/auth.ts' },
          'src/auth.ts',
        ),
        mkObs(
          'obs:equal-1',
          'Auth equal rule',
          'Always verify issuer claim',
          { kind: 'file', path: 'src/equal.ts' },
          'src/equal.ts',
        ),
        mkObs(
          'obs:equal-2',
          'Auth equal rule',
          'Always verify issuer claim',
          { kind: 'file', path: 'src/equal.ts' },
          'src/equal.ts',
        ),
        mkObs(
          'obs:disjoint-1',
          'Auth header range',
          'Use Bearer header',
          { kind: 'line-range', path: 'src/ranged.ts', startLine: 1, endLine: 10 },
          'src/ranged.ts',
        ),
        mkObs(
          'obs:disjoint-2',
          'Auth footer range',
          'Use Basic header',
          { kind: 'line-range', path: 'src/ranged.ts', startLine: 50, endLine: 60 },
          'src/ranged.ts',
        ),
      ]
      const appendRes = await repo.append(
        MemoryAppendRequestSchema.parse({
          schemaVersion: 2,
          projectId,
          events: [
            ...obsList.map((o, idx) =>
              MemoryEventDraftSchema.parse({
                schemaVersion: 2,
                eventSchemaVersion: 1,
                eventId: `event:rec:${o.observationId}`,
                projectId,
                sessionId: 'session:m2',
                occurredAt: `2026-01-01T00:00:0${idx}.000Z`,
                eventType: 'observation.recorded',
                payload: { payloadSchemaVersion: 1, observation: o },
              }),
            ),
            ...obsList.map((o, idx) =>
              MemoryEventDraftSchema.parse({
                schemaVersion: 2,
                eventSchemaVersion: 1,
                eventId: `event:ver:${o.observationId}`,
                projectId,
                sessionId: 'session:m2',
                occurredAt: `2026-01-01T00:01:0${idx}.000Z`,
                eventType: 'evidence.verified',
                payload: {
                  payloadSchemaVersion: 1,
                  observationId: o.observationId,
                  selector: o.evidence[0]!.selector,
                  verifier: 'm2-test',
                  verifiedAt: `2026-01-01T00:01:0${idx}.000Z`,
                  observedDigest: o.evidence[0]!.contentDigest,
                },
              }),
            ),
          ],
        }),
      )
      expect(appendRes.outcome).toBe('appended')

      const qRes = await repo.queryActive({
        schemaVersion: 2,
        queryId: 'query:m2-contradictions' as any,
        projectId,
        sessionId: 'session:m2' as any,
        query: 'Auth token equal range',
        selectors: [],
        artifactKinds: [],
        maxResultsPerCategory: 20,
      })
      expect(qRes.outcome).toBe('result')
      if (qRes.outcome === 'result') {
        const suspectedIds = qRes.result.rereadRequired
          .filter((r) => r.reason === 'contradiction-suspected')
          .map((r) => String(r.observationId))
          .sort()
        expect(suspectedIds).toEqual(['obs:conflict-1', 'obs:conflict-2'])
      }
    } finally {
      await repo.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
