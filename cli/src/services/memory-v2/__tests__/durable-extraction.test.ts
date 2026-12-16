import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getInitialAgentState } from '@codebuff/common/types/session-state'
import {
  MemoryEventDraftSchema,
  MemorySessionIdSchema,
  ObservationIdSchema,
  ProjectIdSchema,
} from '@codebuff/common/types/memory-v2'
import {
  buildActorMemoryPacket,
  deriveDeterministicCandidateFromEpisode,
  updateStrategyAttribution,
} from '@codebuff/common/types/memory-six-layer'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { MemoryV2Coordinator } from '../../../../../sdk/src/services/memory-v2/coordinator'
import { BunSQLiteMemoryRepository } from '../bun-sqlite-memory-repository'

const projectId = ProjectIdSchema.parse('project:durable-learning')
const sessionId = MemorySessionIdSchema.parse('session:fixture')
const observationId = ObservationIdSchema.parse('observation:fixture')
const selector = { kind: 'file', path: 'account.ts' } as const
const output = { type: 'structuredOutput', value: {} } as const
const digest = getExactContentHash('export const charge = 32')
let root: string
let repo: BunSQLiteMemoryRepository

async function open() {
  const opened = await BunSQLiteMemoryRepository.open({ repositoryRoot: root })
  if (opened.status !== 'ok') throw new Error(opened.error.message)
  return opened.repository
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'openbuff-learning-'))
  repo = await open()
})
afterEach(async () => {
  await repo.close()
  rmSync(root, { recursive: true, force: true })
})

function coordinator(repository = repo) {
  return new MemoryV2Coordinator({
    repository,
    projectId,
    authority: 'sqlite-v2-opt-in',
    capture: 'safe',
  })
}

async function start(
  agentState = getInitialAgentState(),
  host = coordinator(),
  id = 'first',
) {
  await host.prepareTurn({
    agentState,
    trustedUserInputId: id,
    query: 'Fix invoice totals',
  })
  expect(agentState.memoryV2?.turn.status).toBe('active')
  return { agentState, host }
}

async function events() {
  const page = await repo.export({ schemaVersion: 2, projectId, limit: 500 })
  if (page.outcome !== 'page') throw new Error(page.error.message)
  return page.events
}

async function episodes() {
  const page = await repo.querySixLayerRecords({
    projectId,
    layers: ['episodic'],
  })
  return page.records.filter(
    (record) => record.predicate === 'task-outcome-episode',
  )
}

async function mutation(
  host: MemoryV2Coordinator,
  path = selector.path as string,
  hash = digest,
) {
  const action = {
    actionId: 'action:1',
    index: 0,
    action: 'create',
    path,
    beforeHash: null,
    afterHash: hash,
  }
  const receipt = {
    version: 1,
    operationId: 'op:1',
    authorityTier: 'portable_path',
    receiptId: 'receipt:1',
  }
  await host.recordToolObservation({
    toolName: 'write_file',
    callId: 'call:1',
    userInputId: 'first',
    native: true,
    input: { path, paths: ['unrelated.ts'] },
    output: [
      {
        type: 'json',
        value: {
          ...receipt,
          kind: 'file_mutation_result',
          outcome: 'applied',
          actions: [{ ...action, outcome: 'applied' }],
          errors: [],
          freshCapabilities: [],
          authorityReceipt: {
            ...receipt,
            kind: 'commit_receipt',
            callId: 'call:1',
            status: 'committed',
            actions: [{ ...action, status: 'committed' }],
            finalHashes: { [path]: hash },
          },
        },
      },
    ],
  })
}

test('SQLite rolls back terminal events if intent insertion fails and replays the parked decision exactly once', async () => {
  const { agentState, host } = await start()
  await mutation(host)
  const fault = new Database(repo.databasePath)
  try {
    fault.exec(`CREATE TRIGGER interrupt_job BEFORE INSERT ON memory_extraction_outbox
                BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`)
    await host.finishTurn({ agentState, output })
    expect(agentState.memoryV2?.turn.status).toBe('finishing')
    expect(
      (await events()).some((event) => event.eventType === 'session.ended'),
    ).toBe(false)
    expect(await repo.listExtractionOutbox({ projectId })).toHaveLength(0)
    fault.exec('DROP TRIGGER interrupt_job')
  } finally {
    fault.close()
  }
  const parked = structuredClone(agentState)
  await repo.close()
  repo = await open()
  await start(structuredClone(parked), coordinator(), 'next')
  await start(structuredClone(parked), coordinator(), 'again')
  const transitions = (await events()).filter(
    (event) =>
      event.eventType === 'task.transitioned' &&
      event.payload.toStatus === 'completed',
  )
  expect(transitions).toHaveLength(1)
  const jobs = await repo.listExtractionOutbox({ projectId })
  expect(jobs).toHaveLength(1)
  expect(jobs[0]).toMatchObject({
    status: 'completed',
    terminalEventId: transitions[0]!.eventId,
    attempts: 1,
  })
  expect((await episodes())[0]?.scopePaths).toEqual([selector.path])
})

test('a failed worker completion rolls back its episode and retries without changing the turn', async () => {
  const { agentState, host } = await start()
  await mutation(host)
  const fault = new Database(repo.databasePath)
  try {
    fault.exec(`CREATE TRIGGER interrupt_completion BEFORE UPDATE ON memory_extraction_outbox
                WHEN NEW.status = 'completed'
                BEGIN SELECT RAISE(ABORT, 'simulated interruption'); END`)
    await host.finishTurn({ agentState, output })
    expect(agentState.memoryV2?.turn.status).toBe('completed')
    expect((await repo.listExtractionOutbox({ projectId }))[0]?.status).toBe(
      'failed',
    )
    expect(await episodes()).toEqual([])
    fault.exec('DROP TRIGGER interrupt_completion')
  } finally {
    fault.close()
  }
  expect((await repo.processExtractionOutbox({ projectId })).completed).toBe(1)
  expect(await episodes()).toHaveLength(1)
  expect((await repo.processExtractionOutbox({ projectId })).processed).toBe(0)
})

test('durable intent survives an interrupted worker and is processed on reopen without another turn', async () => {
  const paused = new Proxy(repo, {
    get(target, key) {
      if (
        key === 'enqueueExtractionOutbox' ||
        key === 'processExtractionOutbox'
      ) {
        return async () => {
          throw new Error('worker unavailable')
        }
      }
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const { agentState, host } = await start(
    getInitialAgentState(),
    coordinator(paused),
  )
  await mutation(host)
  await host.finishTurn({ agentState, output })
  expect(agentState.memoryV2?.turn.status).toBe('completed')
  const jobs = await repo.listExtractionOutbox({ projectId })
  expect(jobs).toHaveLength(1)
  expect(jobs[0]?.status).toBe('pending')
  await repo.close()
  repo = await open()
  expect((await repo.listExtractionOutbox({ projectId }))[0]).toMatchObject({
    status: 'completed',
    attempts: 1,
  })
  expect(await episodes()).toHaveLength(1)
  expect((await repo.processExtractionOutbox({ projectId })).processed).toBe(0)
})

test('only a confirmed mutation contributes paired path, postimage and canonical event ID, even after rebuild', async () => {
  const { agentState, host } = await start()
  await mutation(host)
  const source = (await events()).find(
    (event) => event.eventType === 'observation.recorded',
  )!
  expect(source).toBeDefined()
  Object.assign(agentState, {
    taskMemory: {
      decisions: ['unverified choice'],
      editsMade: ['unverified resolution'],
      validationResults: ['unverified green test'],
      blockers: [],
      evidence: [
        {
          id: 'fake-receipt',
          path: 'elsewhere.ts',
          summary: 'unverified',
          freshnessHash: digest,
        },
      ],
    },
  })
  await host.finishTurn({ agentState, output })
  const [job] = await repo.listExtractionOutbox({ projectId })
  expect(job?.candidate.hostAttestedReceiptIds).toEqual(['receipt:1'])
  expect(job?.candidate.changedPaths).toEqual([selector.path])
  expect(JSON.stringify(job)).not.toContain('unverified')
  const [episode] = await episodes()
  expect(episode).toMatchObject({
    owner: 'host-receipt',
    lifecycle: 'supported',
    verificationState: 'verified',
    scopePaths: [selector.path],
    dependencyFingerprints: [digest],
    evidenceIds: [source.eventId],
  })
  expect(episode!.summary).toContain(selector.path)
  expect(episode!.detail).not.toContain('unverified resolution')
  expect(await repo.listStrategyPolicies({ projectId })).toEqual([])
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).verifiedOutcomes,
  ).toBe(0)
  expect((await repo.rebuildProjections()).status).toBe('ok')
  expect((await episodes())[0]).toMatchObject({
    recordId: episode!.recordId,
    scopePaths: [selector.path],
    evidenceIds: [source.eventId],
    dependencyFingerprints: [digest],
    expiresAt: episode!.expiresAt,
  })
  const packet = buildActorMemoryPacket({
    actorId: 'actor',
    visibilityRevision: 1,
    records: [episode!],
    currentFingerprints: new Set(),
  })
  expect(packet.activeRecords).toEqual([])
})

for (const reason of ['forget', 'invalidate'] as const) {
  test(`a source ${reason} removes the episode from active recall across rebuild`, async () => {
    const { host, agentState } = await start()
    await mutation(host)
    await host.finishTurn({ agentState, output })
    const active = async () =>
      (
        await repo.querySixLayerRecords({
          projectId,
          layers: ['episodic'],
          excludeStale: true,
        })
      ).records
    const [episode] = await episodes()
    expect(episode).toBeDefined()
    expect((await active()).map((record) => record.recordId)).toContain(
      episode!.recordId,
    )
    const source = (await events()).find(
      (event) => event.eventType === 'observation.recorded',
    )!
    if (source.eventType !== 'observation.recorded')
      throw new Error('missing mutation source')
    const id = source.payload.observation.observationId
    if (reason === 'forget') {
      const forgotten = MemoryEventDraftSchema.parse({
        schemaVersion: 2,
        eventSchemaVersion: 1,
        eventType: 'claim.forgotten',
        eventId: 'forget',
        projectId,
        sessionId,
        occurredAt: new Date().toISOString(),
        payload: {
          payloadSchemaVersion: 1,
          observationIds: [id],
          reason: 'user-request',
          requestedBy: 'operator',
          evidenceDisposition: 'remove-references',
        },
      })
      expect(
        (
          await repo.append({
            schemaVersion: 2,
            projectId,
            events: [forgotten],
          })
        ).outcome,
      ).toBe('appended')
    } else {
      const reply = await repo.verify({
        schemaVersion: 2,
        projectId,
        sessionId,
        action: {
          kind: 'invalidate',
          observationId: id,
          selector,
          reason: 'changed',
          detail: 'changed source',
        },
      })
      expect(reply.outcome).toBe('recorded')
    }
    expect(await active()).toEqual([])
    expect((await repo.rebuildProjections()).status).toBe('ok')
    expect(await active()).toEqual([])
  })
}

test('an input digest and a metadata-only result cannot invent chunk evidence', async () => {
  const { host, agentState } = await start()
  const hit = { path: selector.path, startLine: 1, endLine: 2, chunkId: 'c' }
  await host.recordToolObservation({
    native: true,
    userInputId: 'first',
    callId: 'query',
    toolName: 'query_index',
    input: { chunks: [{ ...hit, hash: digest }] },
    output: [{ type: 'json', value: { chunks: [hit] } }],
  })
  await host.finishTurn({ agentState, output })
  const source = (await events()).find(
    (event) => event.eventType === 'observation.recorded',
  )!
  if (source.eventType !== 'observation.recorded')
    throw new Error('missing discovery')
  expect(
    source.payload.observation.evidence.every(
      (item) => item.contentDigest === undefined,
    ),
  ).toBe(true)
  expect(
    (await events()).some((event) => event.eventType === 'evidence.verified'),
  ).toBe(false)
  expect(await episodes()).toEqual([])
})

test('a fresh task-memory hash and a model-reported fix cannot earn learning credit on failure', async () => {
  const { agentState, host } = await start()
  Object.assign(agentState, {
    taskMemory: {
      decisions: ['claimed rationale'],
      editsMade: ['claimed fix'],
      validationResults: ['claimed green'],
      blockers: [],
      evidence: [
        {
          id: 'fake-receipt',
          path: selector.path,
          summary: 'claimed root cause',
          freshnessHash: digest,
        },
      ],
    },
  })
  await host.finishTurn({
    agentState,
    output: { type: 'error', message: 'failed' },
  })
  const [job] = await repo.listExtractionOutbox({ projectId })
  expect(job?.candidate).toEqual(deriveDeterministicCandidateFromEpisode({}))
  expect(await repo.listStrategyPolicies({ projectId })).toEqual([])
  expect(
    (await episodes()).filter(
      (record) => record.verificationState === 'verified',
    ),
  ).toEqual([])
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).opportunities,
  ).toBe(0)
})

test('unverified legacy proposals with receipt-shaped IDs cannot become supported on processing or rebuild', async () => {
  const candidate = deriveDeterministicCandidateFromEpisode({
    resolvingChange: 'unsupported proposal',
    changedPaths: [selector.path],
    hostAttestedReceiptIds: ['arbitrary'],
  })
  await repo.enqueueExtractionOutbox({
    projectId,
    taskId: 't',
    terminalEventId: 'terminal',
    candidate,
  })
  await repo.processExtractionOutbox({ projectId })
  expect((await repo.rebuildProjections()).status).toBe('ok')
  const records = await episodes()
  expect(records[0]).toMatchObject({
    owner: 'model-proposal',
    verificationState: 'unverified',
    lifecycle: 'candidate',
  })
  expect(
    buildActorMemoryPacket({
      actorId: 'actor',
      visibilityRevision: 1,
      records,
      currentFingerprints: new Set(),
    }).activeRecords,
  ).toEqual([])
})

test('unknown strategy outcomes preserve every counter', () => {
  const prior = {
    strategyId: 'a',
    verifiedSuccesses: 1,
    verifiedFailures: 2,
    medianTokenDelta: 10,
    revertedEdits: 1,
  }
  expect(
    updateStrategyAttribution(prior, {
      verifiedPass: undefined,
      revertedEdit: true,
      tokenDelta: 9,
    }),
  ).toEqual(prior)
})

function observationDraft() {
  const now = new Date().toISOString()
  const provenance = {
    origin: 'repository',
    recordedBy: 'fixture',
    sourceEventIds: [],
    metadata: {},
  }
  const event = MemoryEventDraftSchema.parse({
    schemaVersion: 2,
    eventSchemaVersion: 1,
    eventType: 'observation.recorded',
    eventId: 'event:1',
    projectId,
    sessionId,
    occurredAt: now,
    payload: {
      payloadSchemaVersion: 1,
      observation: {
        taskId: 't',
        observationId,
        kind: 'fact',
        summary: 'Invoice totals',
        detail: 'Fixture',
        confidence: 1,
        observedAt: now,
        tags: [],
        provenance,
        selectors: [selector],
        evidence: [
          {
            selector,
            contentDigest: digest,
            provenance,
            capturedAt: now,
            artifact: {
              artifactId: 'art',
              location: selector.path,
              classification: {
                kind: 'source',
                generated: false,
                sensitivity: 'internal',
                labels: [],
              },
            },
          },
        ],
      },
    },
  })
  return event
}

test('reports complete, deduplicated emitted records independently of reuse and citations', async () => {
  const event = observationDraft()
  const usage = MemoryEventDraftSchema.parse({
    ...event,
    eventType: 'observation.reused',
    eventId: 'citation',
    payload: {
      payloadSchemaVersion: 1,
      turnId: 'old',
      used: [{ observationId, mechanism: 'cited' }],
      ignored: [],
    },
  })
  expect(
    (await repo.append({ schemaVersion: 2, projectId, events: [event, usage] }))
      .outcome,
  ).toBe('appended')
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).deliveredRecords,
  ).toBe(0)
  expect(
    (
      await repo.verify({
        schemaVersion: 2,
        projectId,
        sessionId,
        action: {
          kind: 'verify',
          observationId,
          selector,
          observedDigest: digest,
        },
      })
    ).outcome,
  ).toBe('recorded')
  const { host, agentState } = await start()
  const context = agentState.memoryV2Context!
  expect(
    [
      ...context.result.verifiedKnowledge,
      ...context.result.reusableDiscovery,
    ].map((item) => item.observation.observationId),
  ).toContain(observationId)
  agentState.memoryV2EmittedQueryIds = [context.queryId]
  agentState.memoryV2EmittedObservationIds = [
    observationId,
    observationId,
    'unrelated',
  ]
  await host.finishTurn({ agentState, output })
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).deliveredRecords,
  ).toBe(1)
  expect((await repo.rebuildProjections()).status).toBe('ok')
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).deliveredRecords,
  ).toBe(1)
})

test('more than 128 independent verifications retain the latest digest without counting task outcomes', async () => {
  const event = observationDraft()
  expect(
    (await repo.append({ schemaVersion: 2, projectId, events: [event] }))
      .outcome,
  ).toBe('appended')
  for (let i = 0; i < 140; i++) {
    const reply = await repo.verify({
      schemaVersion: 2,
      projectId,
      sessionId,
      action: {
        kind: 'verify',
        observationId,
        selector,
        observedDigest: getExactContentHash(String(i)),
      },
    })
    expect(reply.outcome).toBe('recorded')
  }
  expect((await repo.rebuildProjections()).status).toBe('ok')
  const [record] = (
    await repo.querySixLayerRecords({ projectId, layers: ['semantic'] })
  ).records
  expect(record?.dependencyFingerprints.length).toBeLessThanOrEqual(128)
  expect(record?.dependencyFingerprints.at(-1)).toBe(getExactContentHash('139'))
  expect(
    (await events()).filter((event) => event.eventType === 'evidence.verified'),
  ).toHaveLength(140)
  expect(
    (await repo.getSixLayerStatusSummary({ projectId })).verifiedOutcomes,
  ).toBe(0)
})
