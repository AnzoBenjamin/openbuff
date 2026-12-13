import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  MemoryEventDraftSchema,
  MemorySessionIdSchema,
  ObservationIdSchema,
  ProjectIdSchema,
  QueryIdSchema,
  type MemoryEventDraft,
  type MemoryEventId,
} from '../../../../../common/src/types/memory-v2'
import { evaluateLockIncidentReuse } from '../../../../../common/src/types/memory-six-layer'
import { getExactContentHash } from '../../../../../common/src/util/content-hash'
import {
  MemoryV2Coordinator,
  MemoryV2OperatorService,
  RepositoryIntelligenceService,
  createVirtualRepositoryIntelligenceSource,
} from '@openbuff/sdk'

import {
  BunSQLiteMemoryRepository,
  openBunSQLiteMemoryRepository,
} from '../bun-sqlite-memory-repository'
import { handleMemoryCommand } from '../../../commands/memory-command'

const tempDirs: string[] = []
const openRepos: BunSQLiteMemoryRepository[] = []

function makeTempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-l1-l3-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (openRepos.length > 0) {
    const repo = openRepos.pop()!
    await repo.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function makeFsAdapter(): import('@codebuff/common/types/filesystem').CodebuffFileSystem {
  const readFile = fs.promises.readFile.bind(fs.promises)
  return {
    readFile: readFile as never,
    stat: fs.promises.stat.bind(fs.promises) as never,
    lstat: fs.promises.lstat.bind(fs.promises) as never,
    realpath: fs.promises.realpath.bind(fs.promises) as never,
    readdir: fs.promises.readdir.bind(fs.promises) as never,
    writeFile: fs.promises.writeFile.bind(fs.promises) as never,
    mkdir: fs.promises.mkdir.bind(fs.promises) as never,
    rm: fs.promises.rm.bind(fs.promises) as never,
    rename: fs.promises.rename.bind(fs.promises) as never,
  } as unknown as import('@codebuff/common/types/filesystem').CodebuffFileSystem
}

describe('L1–L3 Six-Layer Memory v8, Learning, Banded Context & CLI Commands', () => {
  test('schema v8 round-trip across all six layers, lifecycle transitions, and visibility revisions', async () => {
    const root = makeTempProject()
    const opened = await openBunSQLiteMemoryRepository({ repositoryRoot: root })
    expect(opened.status).toBe('ok')
    if (opened.status !== 'ok') return
    openRepos.push(opened.repository)

    const projectId = ProjectIdSchema.parse('project:six-layer-roundtrip')
    const nowIso = '2026-04-12T10:00:00.000Z'

    for (const layer of [
      'working',
      'episodic',
      'semantic',
      'procedural',
      'metacognitive',
    ] as const) {
      const rec = await opened.repository.upsertSixLayerRecord({
        schemaVersion: 1,
        recordId: `rec:${layer}`,
        projectId,
        layer,
        owner: layer === 'semantic' ? 'host-receipt' : 'model-proposal',
        lifecycle: layer === 'semantic' ? 'supported' : 'candidate',
        verificationState: layer === 'semantic' ? 'verified' : 'unverified',
        privacyClass: 'project-bound',
        summary: `Canonical ${layer} layer record`,
        detail: `Detailed ${layer} body`,
        scopePaths: ['src/index.ts'],
        dependencyFingerprints: ['sha256:1111111111111111'],
        evidenceIds: layer === 'semantic' ? ['ev:host-1'] : [],
        applicableRoles: [],
        applicablePhases: [],
        conflictIds: [],
        pinned: false,
        confidence: 0.85,
        createdAt: nowIso,
      })
      expect(rec.layer).toBe(layer)
      expect(rec.visibilityRevision).toBeGreaterThan(0)
    }

    await opened.repository.upsertSixLayerRecord({
      schemaVersion: 1,
      recordId: 'rec:user',
      projectId,
      layer: 'user',
      owner: 'user',
      lifecycle: 'supported',
      verificationState: 'verified',
      privacyClass: 'project-bound',
      summary: 'Prefer bun test --isolate',
      detail: 'Explicit operator preference',
      scopePaths: [],
      dependencyFingerprints: [],
      evidenceIds: [],
      applicableRoles: [],
      applicablePhases: [],
      conflictIds: [],
      pinned: true,
      confidence: 1,
      createdAt: nowIso,
    })

    const summaryBefore = await opened.repository.getSixLayerStatusSummary({
      projectId,
    })
    expect(summaryBefore.schemaVersion).toBe(8)
    expect(summaryBefore.activeLayerCounts.working).toBe(1)
    expect(summaryBefore.activeLayerCounts.episodic).toBe(1)
    expect(summaryBefore.activeLayerCounts.semantic).toBe(1)
    expect(summaryBefore.activeLayerCounts.procedural).toBe(1)
    expect(summaryBefore.activeLayerCounts.user).toBe(1)
    expect(summaryBefore.activeLayerCounts.metacognitive).toBe(1)

    const transitioned = await opened.repository.transitionSixLayerLifecycle({
      projectId,
      recordId: 'rec:semantic',
      toLifecycle: 'forgotten',
      reason: 'operator forget',
      occurredAt: '2026-04-12T10:05:00.000Z',
    })
    expect(transitioned?.lifecycle).toBe('forgotten')
    expect(transitioned!.visibilityRevision).toBeGreaterThan(
      summaryBefore.visibilityRevision,
    )

    const activeOnly = await opened.repository.querySixLayerRecords({
      projectId,
      layers: ['semantic'],
      includeRetracted: false,
    })
    expect(activeOnly.records).toHaveLength(0)

    const withRetracted = await opened.repository.querySixLayerRecords({
      projectId,
      layers: ['semantic'],
      includeRetracted: true,
    })
    expect(withRetracted.records).toHaveLength(1)
    expect(withRetracted.records[0]!.lifecycle).toBe('forgotten')
  })

  test('retains pinned verified decision across >10,000 events and >8 MiB unrelated traffic without recall loss', async () => {
    const root = makeTempProject()
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    const fileContent = 'export const LOCK_ORDER = "receipt-before-unlock"\n'
    fs.writeFileSync(path.join(root, 'src/lock.ts'), fileContent, 'utf8')
    const fileDigest = getExactContentHash(fileContent)

    const opened = await openBunSQLiteMemoryRepository({ repositoryRoot: root })
    expect(opened.status).toBe('ok')
    if (opened.status !== 'ok') return
    openRepos.push(opened.repository)

    const projectId = ProjectIdSchema.parse('project:durability-10k')
    const sessionId = MemorySessionIdSchema.parse('session-durability')
    const pinnedObsId = 'obs-pinned-lock-order'

    const initialDrafts: MemoryEventDraft[] = [
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'task.created',
        eventId: 'evt-init-task',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:00.000Z',
        payload: {
          payloadSchemaVersion: 1,
          taskId: 'task-pinned',
          title: 'Lock ordering invariant',
          objective: 'Persist lock order decision',
          initialStatus: 'created',
        },
      }),
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'observation.recorded',
        eventId: 'evt-init-obs',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:01.000Z',
        payload: {
          payloadSchemaVersion: 1,
          observation: {
            observationId: pinnedObsId,
            taskId: 'task-pinned',
            kind: 'decision',
            summary:
              'Always datasync lock recovery receipt before releasing maintenance lock',
            detail: 'Verified lock ordering invariant in src/lock.ts',
            confidence: 0.98,
            observedAt: '2026-01-01T00:00:01.000Z',
            evidence: [
              {
                artifact: {
                  artifactId: 'art-lock-ts',
                  location: 'src/lock.ts',
                  classification: {
                    kind: 'source',
                    generated: false,
                    sensitivity: 'internal',
                    labels: [],
                  },
                },
                selector: { kind: 'file', path: 'src/lock.ts' },
                provenance: {
                  origin: 'tool',
                  recordedBy: 'l1-test',
                  sourceEventIds: [],
                  metadata: {},
                },
                capturedAt: '2026-01-01T00:00:01.000Z',
                contentDigest: fileDigest,
              },
            ],
            tags: ['lock-order', 'durability'],
          },
        },
      }),
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'evidence.verified',
        eventId: 'evt-init-ver',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:01.500Z',
        payload: {
          payloadSchemaVersion: 1,
          observationId: pinnedObsId,
          selector: { kind: 'file', path: 'src/lock.ts' },
          verifier: 'l1-test',
          verifiedAt: '2026-01-01T00:00:01.500Z',
          observedDigest: fileDigest,
        },
      }),
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'claim.pinned',
        eventId: 'evt-init-pin',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:02.000Z',
        payload: {
          payloadSchemaVersion: 1,
          observationId: pinnedObsId,
          reason: 'Critical invariant',
          pinnedBy: 'operator',
          pinnedAt: '2026-01-01T00:00:02.000Z',
        },
      }),
    ]
    const initAppend = await opened.repository.append({
      schemaVersion: 2,
      projectId,
      expectedTail: { kind: 'empty' },
      events: initialDrafts,
    })
    expect(initAppend.outcome).toBe('appended')
    if (initAppend.outcome !== 'appended') return

    // Append 10,100 unrelated episodic events totaling >8.5 MiB
    const fillerBlob = 'unrelated-episodic-telemetry-payload-'.repeat(24)
    let tailEventId: MemoryEventId = initAppend.lastEventId
    const batchSize = 100
    for (let batch = 0; batch < 101; batch++) {
      const events: MemoryEventDraft[] = []
      for (let i = 0; i < batchSize; i++) {
        const idx = batch * batchSize + i
        events.push(
          MemoryEventDraftSchema.parse({
            schemaVersion: 2,
            eventSchemaVersion: 1,
            eventType: 'task.created',
            eventId: `evt-noise-${idx}`,
            projectId,
            sessionId,
            occurredAt: '2026-02-01T00:00:00.000Z',
            payload: {
              payloadSchemaVersion: 1,
              taskId: `task-noise-${idx}`,
              title: `Unrelated background noise task ${idx}`,
              objective: `${fillerBlob}:${idx}`,
              initialStatus: 'created',
            },
          }),
        )
      }
      const res = await opened.repository.append({
        schemaVersion: 2,
        projectId,
        expectedTail: { kind: 'event', eventId: tailEventId },
        events,
      })
      expect(res.outcome).toBe('appended')
      if (res.outcome === 'appended') tailEventId = res.lastEventId
    }

    const stats = await opened.repository.getStoreStats({ projectId })
    expect(stats.eventCount).toBeGreaterThan(10_000)
    expect(stats.bytes).toBeGreaterThan(8 * 1024 * 1024)

    const queryRes = await opened.repository.queryActive({
      schemaVersion: 2,
      queryId: QueryIdSchema.parse('query-after-10k-8mib'),
      projectId,
      sessionId,
      query: 'datasync lock recovery receipt maintenance lock src/lock.ts',
      selectors: [{ kind: 'file', path: 'src/lock.ts' }],
      dependencyDigests: {
        'file:src/lock.ts': fileDigest,
      },
      artifactKinds: [],
      maxResultsPerCategory: 10,
    })
    expect(queryRes.outcome).toBe('result')
    if (queryRes.outcome !== 'result') return
    expect(
      queryRes.result.verifiedKnowledge.some(
        (item) => item.observation.observationId === pinnedObsId,
      ),
    ).toBe(true)

    const summary = await opened.repository.getSixLayerStatusSummary({
      projectId,
    })
    expect(summary.recallFailures).toBe(0)
  }, 45_000)

  test('post-turn extraction outbox processes candidates, quarantines poison jobs, and never blocks finishTurn', async () => {
    const root = makeTempProject()
    const opened = await openBunSQLiteMemoryRepository({ repositoryRoot: root })
    expect(opened.status).toBe('ok')
    if (opened.status !== 'ok') return
    openRepos.push(opened.repository)

    const projectId = ProjectIdSchema.parse('project:outbox-quarantine')

    const validJob = await opened.repository.enqueueExtractionOutbox({
      projectId,
      taskId: 'task-ep-1',
      terminalEventId: 'evt-term-1',
      candidate: {
        rationale: 'unknown',
        failedAlternatives: ['naive polling'],
        rootCauseEvidence: ['src/watch.ts: missing overflow transition'],
        resolvingChange: 'Transition watcher to rescan_pending on overflow',
        invalidationConditions: ['path-modified:src/watch.ts'],
        hostAttestedReceiptIds: [],
        changedPaths: ['src/watch.ts'],
      },
    })
    expect(validJob.status).toBe('pending')

    const poisonJob = await opened.repository.enqueueExtractionOutbox({
      projectId,
      taskId: 'task-poison',
      terminalEventId: 'evt-term-poison',
      extractorVersion: 'unsupported:poison-v99',
      candidate: {
        rationale: 'unknown',
        failedAlternatives: [],
        rootCauseEvidence: [],
        invalidationConditions: [],
        hostAttestedReceiptIds: [],
        changedPaths: [],
      },
    })
    expect(poisonJob.status).toBe('pending')

    for (let attempt = 0; attempt < 3; attempt++) {
      await opened.repository.processExtractionOutbox({
        projectId,
        maxJobs: 10,
      })
    }

    const jobs = await opened.repository.listExtractionOutbox({ projectId })
    const updatedValid = jobs.find((j) => j.jobId === validJob.jobId)!
    const updatedPoison = jobs.find((j) => j.jobId === poisonJob.jobId)!
    expect(updatedValid.status).toBe('completed')
    expect(updatedPoison.status).toBe('quarantined')
    expect(updatedPoison.attempts).toBe(3)

    const before = await opened.repository.querySixLayerRecords({projectId, layers:['episodic']})
    expect(before.records).toHaveLength(1)
    expect((await opened.repository.rebuildProjections()).status).toBe('ok')
    const rebuilt = await opened.repository.querySixLayerRecords({projectId, layers:['episodic']})
    expect(rebuilt.records).toHaveLength(1)
    expect(rebuilt.records[0]?.recordId).toBe(before.records[0]?.recordId)
    expect(rebuilt.records[0]?.expiresAt).toBe(before.records[0]?.expiresAt)

    // Coordinator finishTurn completes cleanly even if outbox throws
    const throwingRepo = new Proxy(opened.repository, {
      get(target, prop, receiver) {
        if (prop === 'enqueueExtractionOutbox') {
          return async () => {
            throw new Error('Outbox storage fault')
          }
        }
        return Reflect.get(target, prop, receiver)
      },
    })
    const coordinator = new MemoryV2Coordinator({
      projectId,
      authority: 'sqlite-v2-opt-in',
      capture: 'safe',
      repository: throwingRepo,
    })
    const agentState = {
      agentId: 'main',
      runId: 'run-1',
      messageHistory: [],
      output: undefined,
    } as unknown as import('@codebuff/common/types/session-state').AgentState
    await coordinator.prepareTurn({
      agentState,
      trustedUserInputId: 'turn-outbox-fault',
      query: 'Fix watcher overflow',
    })
    await coordinator.finishTurn({
      agentState,
      output: { type: 'lastMessage', value: [] },
    })
    expect(agentState.memoryV2?.turn.status).toBe('completed')
  })

  test('Session A -> Session B chronological lock-incident reuse and abstention on live owner or protocol drift', () => {
    const sessionARecord = {
      observationId: 'obs:lock-incident-a',
      recordedProtocolVersion: 'lock-v2',
      verifiedRecoveryReceipt: true,
      revoked: false,
    }

    const reused = evaluateLockIncidentReuse({
      sessionARecord,
      sessionBContext: {
        actorId: 'child-worker-b',
        parentActorId: 'root-b',
        queryText: 'publish hung waiting on stale index lock',
        symptom: 'blocked-publish-lock',
        lockOwnerState: 'dead',
        currentLockProtocolVersion: 'lock-v2',
      },
    })
    expect(reused.decision).toBe('recommend-ownership-checked-recovery')
    expect(reused.requiresOwnershipCheck).toBe(true)

    const liveOwnerAbstain = evaluateLockIncidentReuse({
      sessionARecord,
      sessionBContext: {
        actorId: 'child-worker-b',
        parentActorId: 'root-b',
        queryText: 'publish waiting on active indexer lock',
        symptom: 'blocked-publish-lock',
        lockOwnerState: 'live',
        currentLockProtocolVersion: 'lock-v2',
      },
    })
    expect(liveOwnerAbstain.decision).toBe('abstain')
    expect(liveOwnerAbstain.reason).toBe('live-lock-owner-active')

    const protocolDriftAbstain = evaluateLockIncidentReuse({
      sessionARecord,
      sessionBContext: {
        actorId: 'child-worker-b',
        queryText: 'publish hung on lock',
        symptom: 'blocked-publish-lock',
        lockOwnerState: 'dead',
        currentLockProtocolVersion: 'lock-v3',
      },
    })
    expect(protocolDriftAbstain.decision).toBe('abstain')
    expect(protocolDriftAbstain.reason).toBe('lock-protocol-version-drift')
  })

  test('banded non-duplicated context assembly, packet:overflow, preferences privacy, and CLI /memory commands', async () => {
    const root = makeTempProject()
    const userGlobalPath = path.join(root, '.user-global-prefs.json')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    const routeCode = 'export function routeFeature() { return true }\n'
    fs.writeFileSync(path.join(root, 'src/router.ts'), routeCode, 'utf8')
    const routeDigest = getExactContentHash(routeCode)

    const opened = await openBunSQLiteMemoryRepository({
      repositoryRoot: root,
      userGlobalPreferencesPath: userGlobalPath,
    })
    expect(opened.status).toBe('ok')
    if (opened.status !== 'ok') return
    openRepos.push(opened.repository)

    const projectId = ProjectIdSchema.parse(
      `repo-${createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 32)}`,
    )
    const sessionId = MemorySessionIdSchema.parse('session-bands')
    const operator = new MemoryV2OperatorService(opened.repository, {
      cwd: root,
      projectId,
      getStateDir: () => path.join(root, '.openbuff'),
    })

    await opened.repository.append({
      schemaVersion: 2,
      projectId,
      expectedTail: { kind: 'empty' },
      events: [
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'task.created',
          eventId: 'evt-band-task',
          projectId,
          sessionId,
          occurredAt: '2026-04-12T01:00:00.000Z',
          payload: {
            payloadSchemaVersion: 1,
            taskId: 'task-band',
            title: 'Feature routing',
            objective: 'Route features cleanly',
            initialStatus: 'created',
          },
        }),
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'observation.recorded',
          eventId: 'evt-band-obs-active',
          projectId,
          sessionId,
          occurredAt: '2026-04-12T01:00:01.000Z',
          payload: {
            payloadSchemaVersion: 1,
            observation: {
              observationId: 'obs-band-active',
              provenance: {origin:'derived', recordedBy:'model', sourceEventIds:[], metadata:{}},
              taskId: 'task-band',
              kind: 'fact',
              summary:
                'Feature routing joins request state with repository knowledge',
              detail: 'Verified feature routing contract',
              confidence: 0.95,
              observedAt: '2026-04-12T01:00:01.000Z',
              evidence: [
                {
                  artifact: {
                    artifactId: 'art-router',
                    location: 'src/router.ts',
                    classification: {
                      kind: 'source',
                      generated: false,
                      sensitivity: 'internal',
                      labels: [],
                    },
                  },
                  selector: { kind: 'file', path: 'src/router.ts' },
                  provenance: {
                    origin: 'tool',
                    recordedBy: 'l3-test',
                    sourceEventIds: [],
                    metadata: {},
                  },
                  capturedAt: '2026-04-12T01:00:01.000Z',
                  contentDigest: routeDigest,
                },
              ],
              tags: ['router'],
            },
          },
        }),
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'evidence.verified',
          eventId: 'evt-band-ver-active',
          projectId,
          sessionId,
          occurredAt: '2026-04-12T01:00:01.500Z',
          payload: {
            payloadSchemaVersion: 1,
            observationId: 'obs-band-active',
            selector: { kind: 'file', path: 'src/router.ts' },
            verifier: 'l3-test',
            verifiedAt: '2026-04-12T01:00:01.500Z',
            observedDigest: routeDigest,
          },
        }),
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'observation.recorded',
          eventId: 'evt-band-obs-retracted',
          projectId,
          sessionId,
          occurredAt: '2026-04-12T01:00:02.000Z',
          payload: {
            payloadSchemaVersion: 1,
            observation: {
              observationId: 'obs-band-retracted',
              taskId: 'task-band',
              kind: 'fact',
              summary: 'Deprecated legacy router fallback path',
              detail: 'Deprecated path',
              confidence: 0.7,
              observedAt: '2026-04-12T01:00:02.000Z',
              evidence: [],
              tags: ['router'],
            },
          },
        }),
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'claim.forgotten',
          eventId: 'evt-band-forget',
          projectId,
          sessionId,
          occurredAt: '2026-04-12T01:00:03.000Z',
          payload: {
            payloadSchemaVersion: 1,
            observationIds: ['obs-band-retracted'],
            reason: 'user-request',
            requestedBy: 'operator',
            evidenceDisposition: 'remove-references',
          },
        }),
        MemoryEventDraftSchema.parse({
          schemaVersion: 2, eventSchemaVersion: 1,
          eventType:'evidence.verified', eventId:'evt-late-verification', projectId, sessionId,
          occurredAt:'2026-04-12T01:00:04.000Z',
          payload:{payloadSchemaVersion:1,observationId:'obs-band-retracted',
            selector:{kind:'file',path:'src/router.ts'}, verifier:'late',
            verifiedAt:'2026-04-12T01:00:04.000Z',observedDigest:routeDigest},
        }),
      ],
    })

    const claims = await opened.repository.querySixLayerRecords({projectId,layers:['semantic'],includeRetracted:true})
    expect(claims.records.find(record => record.recordId === 'obs-band-retracted')).toMatchObject({lifecycle:'forgotten',verificationState:'forgotten'})
    expect(claims.records.find(record => record.recordId === 'obs-band-active')?.owner).toBe('model-proposal')

    await opened.repository.upsertSixLayerRecord({
      schemaVersion: 1,
      recordId: 'rec:working-focus',
      projectId,
      layer: 'working',
      owner: 'model-proposal',
      lifecycle: 'candidate',
      verificationState: 'unverified',
      privacyClass: 'worktree-local',
      summary: 'Inspecting src/router.ts feature routing handlers',
      detail: 'Current turn working state',
      scopePaths: ['src/router.ts'],
      dependencyFingerprints: [],
      evidenceIds: [],
      applicableRoles: [],
      applicablePhases: [],
      conflictIds: [],
      pinned: false,
      confidence: 0.8,
      createdAt: '2026-04-12T01:01:00.000Z',
    })

    const cliDeps: import('../../../commands/memory-command').MemoryCommandDeps =
      {
        getRootDir: () => root,
        loadPersistedTaskMemory: async () => undefined,
        inspectPersistedTaskMemoryV1: async () => ({ status: 'absent' }),
        reconcileTaskMemoryEvidence: async () =>
          ({ evidence: [], staleCount: 0 }) as never,
        pruneStaleTaskMemoryEvidence: async () => ({ status: 'no-record' }),
        auditTaskMemoryV1Migration: async () => ({ outcome: 'no-record' }),
        getWorkspaceMoves: async () => [],
        getMemoryV2: async () => ({
          status: 'available',
          requestedAuthority: 'sqlite-v2-opt-in',
          effectiveAuthority: 'sqlite-v2-opt-in',
          projectId,
          repository: opened.repository,
          operator,
          release: async () => {},
        }),
      }

    // 1. /memory preferences set (--global and project) + privacy check
    const setGlobalOut = await handleMemoryCommand(
      'preferences set package-manager bun --global --apply',
      cliDeps,
    )
    expect(setGlobalOut).toContain('Outcome: applied.')
    const rawGlobalDisk = fs.readFileSync(userGlobalPath, 'utf8')
    expect(rawGlobalDisk).not.toContain(projectId)
    expect(rawGlobalDisk).not.toContain('router.ts')

    const setProjOut = await handleMemoryCommand(
      'preferences set test-runner bun-isolate --apply',
      cliDeps,
    )
    expect(setProjOut).toContain('Outcome: applied.')

    // 2. Banded context preparation & zero claim duplication in sourceBriefing
    const service = new RepositoryIntelligenceService({
      cwd: root,
      fs: makeFsAdapter(),
      memory: {
        projectId,
        authority: 'sqlite-v2-opt-in',
        capture: 'safe',
        repository: opened.repository,
      },
      source: createVirtualRepositoryIntelligenceSource({
        'src/router.ts': routeCode,
      }),
    })
    const packet = await service.prepare({
      actor: {
        runId: 'run-band',
        rootRunId: 'run-band',
        agentId: 'base2',
      } as never,
      agentType: 'base2',
      userInputId: 'turn-band-1',
      query: 'Feature routing src/router.ts',
    })
    expect(packet.bands?.user.length).toBe(2)
    expect(packet.bands?.working).toEqual([])
    const child = await service.prepare({
      actor: { runId: 'child', rootRunId: 'run-band', agentId:'child' } as never,
      agentType: 'child', userInputId:'turn-band-1', query:'Unrelated work'
    })
    expect(child.bands?.working).toEqual([])
    expect(packet.bands?.claim.length).toBe(1)
    expect(packet.briefing).toContain(
      'Verified: Feature routing joins request state with repository knowledge',
    )
    expect(packet.sourceBriefing).not.toContain(
      'Verified: Feature routing joins request state with repository knowledge',
    )
    expect(packet.sourceBriefing).toContain(
      'User preference (user-global): package-manager = bun',
    )

    // Overflow telemetry check when candidate snippets exceed MAX_BRIEFING
    const hugeFiles: Record<string, string> = {}
    for (let i = 0; i < 20; i++) {
      hugeFiles[`pkg-${i}/package.json`] = JSON.stringify({
        scripts: {
          build: `echo ${'long-build-command-segment-'.repeat(40)}`,
          test: `echo ${'long-test-command-segment-'.repeat(40)}`,
        },
      })
    }
    const overflowService = new RepositoryIntelligenceService({
      cwd: root,
      fs: makeFsAdapter(),
      source: createVirtualRepositoryIntelligenceSource(hugeFiles),
    })
    const overflowPacket = await overflowService.prepare({
      actor: {
        runId: 'run-overflow',
        rootRunId: 'run-overflow',
        agentId: 'base2',
      } as never,
      agentType: 'base2',
      userInputId: 'turn-overflow',
      query: 'long build command segment package.json',
    })
    expect(overflowPacket.reasons).toContain('packet:overflow')
    expect(overflowPacket.overflowCount).toBeGreaterThan(0)

    // 3. Strategy policy outcome + /memory strategies + revert
    await opened.repository.recordStrategyOutcome({
      projectId,
      strategyId: 'retrieve-graph-neighbors',
      strategyVersion: 'v1',
      taskClass: 'bugfix',
      matchedTasks: 36,
      distinctRepos: 6,
      verifiedSuccesses: 30,
      verifiedFailures: 6,
      ciLower95: 0.12,
    })
    const listStratOut = await handleMemoryCommand('strategies', cliDeps)
    expect(listStratOut).toContain('retrieve-graph-neighbors@v1 [bugfix]')
    const revertStratOut = await handleMemoryCommand(
      'strategies revert retrieve-graph-neighbors v1 bugfix --fixed --apply',
      cliDeps,
    )
    expect(revertStratOut).toContain('Outcome: applied.')
    expect(revertStratOut).toContain('fixed-default')

    // 4. /memory status six-layer counts & disk breakdown, /memory history, /memory verify, /memory backup & restore
    const statusOut = await handleMemoryCommand('status', cliDeps)
    expect(statusOut).toContain('Six-layer active counts:')
    expect(statusOut).toContain('Disk breakdown: logical live')
    expect(statusOut).toContain(
      'Retention semantics: logical forget hides active recall immediately',
    )

    const historyOut = await handleMemoryCommand('history router', cliDeps)
    expect(historyOut).toContain('[historical-retracted]')
    expect(historyOut).toContain('Deprecated legacy router fallback path')

    const verifyPreviewOut = await handleMemoryCommand(
      'verify obs-band-active src/router.ts',
      cliDeps,
    )
    expect(verifyPreviewOut).toContain(
      'Selector validated; live file verification is pending apply.',
    )
    const verifyApplyOut = await handleMemoryCommand(
      'verify obs-band-active src/router.ts --apply',
      cliDeps,
    )
    expect(verifyApplyOut).toContain('Live file verification completed.')

    const backupOut = await handleMemoryCommand('backup --apply', cliDeps)
    expect(backupOut).toContain('Outcome: applied.')
    const backupMatch = backupOut.match(/Backup file: ([^\s]+\.sqlite)/)
    expect(backupMatch).not.toBeNull()
    const backupRelPath = backupMatch![1]!

    const restorePreview = await handleMemoryCommand(
      `restore ${backupRelPath}`,
      cliDeps,
    )
    expect(restorePreview).toContain('Outcome: preview.')
    expect(restorePreview).toContain('integrity: ok.')
    const bad = new Database(path.join(root, 'bad.sqlite'))
    bad.exec('CREATE TABLE memory_events(sequence INTEGER); PRAGMA user_version=8')
    bad.close()
    expect(await handleMemoryCommand('restore bad.sqlite --apply', cliDeps)).toContain('verification failed')
    const backupPath = path.join(root, backupRelPath)
    const foreign = path.join(root,'foreign.sqlite')
    fs.copyFileSync(backupPath, foreign)
    const db = new Database(foreign)
    db.exec("UPDATE memory_projection_metadata SET value='other-project' WHERE key='project_id'")
    db.close()
    expect(await handleMemoryCommand('restore foreign.sqlite --apply',cliDeps)).toContain('Restore failed')
    await handleMemoryCommand('preferences set test-runner changed --apply',cliDeps)
    const current = () => opened.repository.listPreferences({projectId, includeGlobal:false, includeRevoked:false})
    expect((await current())[0]?.value).toBe('changed')
    const competing = new Database(opened.repository.databasePath)
    competing.exec('BEGIN; SELECT * FROM memory_events')
    try {
      expect(await handleMemoryCommand(`restore ${backupRelPath} --apply`, cliDeps)).toContain('Restore failed')
      expect((await current())[0]?.value).toBe('changed')
    } finally { competing.close() }
    const applied = await handleMemoryCommand(`restore ${backupRelPath} --apply`, cliDeps)
    expect(applied).toContain('Outcome: applied.')
    expect((await current())[0]?.value).toBe('bun-isolate')
    const safety = applied.match(/Pre-restore safety backup: (.+\.sqlite)/)?.[1]
    expect(safety).toBeDefined()
    expect(await handleMemoryCommand(`restore ${safety} --apply`, cliDeps)).toContain('Outcome: applied.')
    expect((await current())[0]?.value).toBe('changed')

    // Reopen restored DB via fresh BunSQLiteMemoryRepository.open() to verify FTS5 + schema integrity
    await opened.repository.close()
    const reopened = await openBunSQLiteMemoryRepository({
      repositoryRoot: root,
      userGlobalPreferencesPath: userGlobalPath,
    })
    expect(reopened.status).toBe('ok')
    if (reopened.status === 'ok') {
      openRepos.push(reopened.repository)
      const activeQuery = await reopened.repository.queryActive({
        schemaVersion: 2,
        queryId: 'q-reopen-fts' as never,
        projectId,
        sessionId,
        query: 'Feature routing',
        selectors: [],
        artifactKinds: [],
        maxResultsPerCategory: 10,
      })
      expect(activeQuery.outcome).toBe('result')
    }
  })

  test('forgotten records resist late verify and rebuilds, verify timestamps do not poison compaction, and working memory stays task-isolated', async () => {
    const root = makeTempProject()
    const opened = await openBunSQLiteMemoryRepository({ repositoryRoot: root })
    expect(opened.status).toBe('ok')
    if (opened.status !== 'ok') return
    openRepos.push(opened.repository)
    const repo = opened.repository
    const projectId = ProjectIdSchema.parse('project:isolation-and-forgetting')
    const sessionId = MemorySessionIdSchema.parse('session-iso')
    const digest = 'sha256:' + 'b'.repeat(64)

    // 1. Seed old task + observation + 9 stale/other-task working records
    const events = [
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'task.created',
        eventId: 'evt-iso-task-active',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:00.000Z',
        payload: {
          payloadSchemaVersion: 1,
          taskId: 'task-active',
          title: 'Current active task objective',
          objective: 'Only this working memory belongs to task-active',
          initialStatus: 'created',
        },
      }),
      MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'observation.recorded',
        eventId: 'evt-iso-obs-1',
        projectId,
        sessionId,
        occurredAt: '2026-01-01T00:00:01.000Z',
        payload: {
          payloadSchemaVersion: 1,
          observation: {
            observationId: 'obs-iso-forget',
            provenance: {
              origin: 'tool',
              recordedBy: 'test',
              sourceEventIds: [],
              metadata: {},
            },
            taskId: 'task-active',
            kind: 'fact',
            summary: 'Sensitive deprecated endpoint path',
            detail: 'Must never resurface after forget',
            confidence: 0.9,
            observedAt: '2026-01-01T00:00:01.000Z',
            evidence: [
              {
                artifact: {
                  artifactId: 'art-iso',
                  location: 'src/api.ts',
                  classification: {
                    kind: 'source',
                    generated: false,
                    sensitivity: 'internal',
                    labels: [],
                  },
                },
                selector: { kind: 'file', path: 'src/api.ts' },
                provenance: {
                  origin: 'tool',
                  recordedBy: 'test',
                  sourceEventIds: [],
                  metadata: {},
                },
                capturedAt: '2026-01-01T00:00:01.000Z',
                contentDigest: digest,
              },
            ],
            tags: [],
          },
        },
      }),
    ]
    for (let i = 0; i < 9; i++) {
      events.push(
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'task.created',
          eventId: `evt-other-task-${i}`,
          projectId,
          sessionId,
          occurredAt: `2026-02-01T00:00:0${i}.000Z`,
          payload: {
            payloadSchemaVersion: 1,
            taskId: `task-other-${i}`,
            title: `Unrelated task ${i}`,
            objective: 'Should never leak into task-active',
            initialStatus: 'created',
          },
        }),
      )
    }
    await repo.append({
      schemaVersion: 2,
      projectId,
      events,
    })

    // Working-memory query scoped by subject returns task-active even when 9 newer tasks exist
    const scopedWorking = await repo.querySixLayerRecords({
      projectId,
      layers: ['working'],
      subject: 'task-active',
      excludeStale: true,
      limit: 8,
    })
    expect(scopedWorking.records.map((r) => r.subject)).toEqual(['task-active'])

    // Verify obs-iso-forget stamps current wall-clock (not year 2156)
    const firstVerify = await repo.verify({
      schemaVersion: 2,
      projectId,
      sessionId,
      action: {
        kind: 'verify',
        observationId: ObservationIdSchema.parse('obs-iso-forget'),
        selector: { kind: 'file', path: 'src/api.ts' },
        observedDigest: digest,
      },
    })
    expect(firstVerify.outcome).toBe('recorded')
    if (firstVerify.outcome === 'recorded') {
      const year = new Date(firstVerify.event.occurredAt).getUTCFullYear()
      expect(year).toBeLessThanOrEqual(new Date().getUTCFullYear() + 1)
    }

    // Forget obs-iso-forget, then attempt a late verify with a new digest -> rejected & stays forgotten!
    await repo.append({
      schemaVersion: 2,
      projectId,
      events: [
        MemoryEventDraftSchema.parse({
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventType: 'claim.forgotten',
          eventId: 'evt-iso-forget-1',
          projectId,
          sessionId,
          occurredAt: new Date().toISOString(),
          payload: {
            payloadSchemaVersion: 1,
            observationIds: ['obs-iso-forget'],
            reason: 'user-request',
            requestedBy: 'operator',
            evidenceDisposition: 'remove-references',
          },
        }),
      ],
    })

    const lateVerify = await repo.verify({
      schemaVersion: 2,
      projectId,
      sessionId,
      action: {
        kind: 'verify',
        observationId: ObservationIdSchema.parse('obs-iso-forget'),
        selector: { kind: 'file', path: 'src/api.ts' },
        observedDigest: 'sha256:' + 'c'.repeat(64),
      },
    })
    expect(lateVerify.outcome).toBe('rejected')

    // Forget an extracted episode directly and verify rebuildProjections preserves forgotten state + preferences + strategies
    const job = await repo.enqueueExtractionOutbox({
      projectId,
      taskId: 'task-active',
      terminalEventId: 'evt-iso-task-active',
      candidate: {
        rationale: 'Keep forgotten tombstones across rebuild',
        failedAlternatives: [],
        rootCauseEvidence: ['src/api.ts'],
        invalidationConditions: [],
        hostAttestedReceiptIds: ['rcpt-1'],
        changedPaths: ['src/api.ts'],
      },
    })
    await repo.processExtractionOutbox({ projectId })
    await repo.transitionSixLayerLifecycle({
      projectId,
      recordId: `episode:${job.jobId}`,
      toLifecycle: 'forgotten',
      reason: 'operator-forget-episode',
    })
    await repo.upsertPreference({
      schemaVersion: 1,
      preferenceId: 'pref-keep-rebuild',
      scope: 'project',
      projectId,
      key: 'lint-command',
      value: 'bun run lint',
      author: 'operator',
      sourceEvidenceIds: [],
      repoPaths: [],
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
    })
    const rebuildRes = await repo.rebuildProjections()
    expect(rebuildRes.status).toBe('ok')

    const activeAfterRebuild = await repo.querySixLayerRecords({
      projectId,
      includeRetracted: false,
    })
    const activeIds = activeAfterRebuild.records.map((r) => r.recordId)
    expect(activeIds).not.toContain('obs-iso-forget')
    expect(activeIds).not.toContain(`episode:${job.jobId}`)
    expect(activeIds).toContain('pref:pref-keep-rebuild')
  })
})
