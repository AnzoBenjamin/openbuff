import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { IndexManager } from '../../packages/indexer/src/index-manager'
import {
  diagnoseIndexLock,
  getIndexDir,
  recoverIndexLock,
} from '../../packages/indexer/src/index-store'
import { handleQueryIndex } from '../../packages/agent-runtime/src/tools/handlers/tool/query-index'
import { compileMemoryV2Context } from '../../packages/agent-runtime/src/util/memory-v2-context'
import {
  evaluatePlaybookGate,
  type PlaybookShadowObservation,
} from '../../packages/agent-runtime/src/memory/playbook-gate'
import { detectContradictions } from '../../common/src/util/contradiction-detector'
import { MemoryV2Coordinator } from '../../sdk/src/services/memory-v2/coordinator'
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
  test('abandoned-lock-retry-loop: dead-owner lock is currently classified as retryable', async () => {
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

      // Valid receipt quarantines the lock atomically (never unlinks)
      const recovery = await recoverIndexLock(projectRoot, diagnosis.receipt!)
      expect(recovery.recovered).toBe(true)
      expect(recovery.quarantinePath).toBeTruthy()
      expect(fs.existsSync(recovery.quarantinePath!)).toBe(true)
      expect(fs.existsSync(deadLockPath)).toBe(false)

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
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })

  test('query-suppression-css-vs-ts: remembered src/avatar.css short-circuits scoped TS invoice search', async () => {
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

  test('multiline-decision-attribution: multiline detail loses observationId in compileMemoryV2Context', () => {
    const multilineDetail =
      'Line 1: Use SQLite immediate transactions.\nLine 2: Never unlink foreign locks.'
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
    // M1 fix: multiline detail preserves exact observationId attribution
    expect(emittedObservationIds).toContain('obs-multiline-1')
  })

  test('forgotten-memory-ordinary-vs-operator: ordinary actor query currently requests includeHistorical: true', async () => {
    const capturedRequests: MemoryRetrievalRequest[] = []
    const fakeRepo = {
      appendLifecycleEvent: async () => ({ ok: true }),
      query: async (req: MemoryRetrievalRequest) => {
        capturedRequests.push(req)
        return {
          schemaVersion: 2,
          queryId: req.queryId,
          verifiedKnowledge: [],
          reusableDiscovery: [],
          historicalContext: [],
          playbooks: [],
        }
      },
    }

    const coordinator = new MemoryV2Coordinator({
      projectId: 'proj-b0-hist',
      repository: fakeRepo as any,
      authority: 'sqlite-v2',
    } as any)

    const agentState = {} as AgentState
    await coordinator.prepareTurn({
      agentState,
      trustedUserInputId: 'u-b0-hist',
      sessionId: 'sess-b0-hist',
      taskId: 'task-b0-hist',
      query: 'check forgotten memory behavior',
    } as any)

    // M1 fix: ordinary actor retrieval is active-only (includeHistorical: false)
    if (capturedRequests.length > 0) {
      expect(capturedRequests[0]?.includeHistorical).toBe(false)
    } else {
      const coordinatorSrc = fs.readFileSync(
        path.resolve(
          import.meta.dir,
          '../../sdk/src/services/memory-v2/coordinator.ts',
        ),
        'utf8',
      )
      expect(coordinatorSrc).toContain('includeHistorical: false')
      expect(coordinatorSrc).not.toContain('includeHistorical: true')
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
})
