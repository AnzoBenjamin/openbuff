import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  MemoryAppendRequestSchema,
  MemoryEventDraftSchema,
  MemoryExportRequestSchema,
  MemoryRetrievalRequestSchema,
  MemoryVerifyRequestSchema,
  ProjectIdSchema,
  type MemoryObservation,
} from '@codebuff/common/types/memory-v2'
import type { MemoryLifecycleState } from '@codebuff/common/types/memory-six-layer'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { queryActorMemory } from '../../../../../sdk/src/services/memory-v2/actor-retrieval'
import { RepositoryIntelligenceService } from '../../../../../sdk/src/services/repository-intelligence'
import { createNodeFileSystem } from '../../../../../sdk/src/tools/node-filesystem'
import { BunSQLiteMemoryRepository } from '../bun-sqlite-memory-repository'

const roots: string[] = []
const repos: BunSQLiteMemoryRepository[] = []
const projectId = ProjectIdSchema.parse('project:memory-regression')
const now = new Date().toISOString()
const provenance = {
  origin: 'repository' as const,
  recordedBy: 'fixture',
  sourceEventIds: [],
  metadata: {},
}

function directory() {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-memory-regression-'))
  roots.push(root)
  return root
}
async function open(root = directory(), globalPath?: string) {
  const result = await BunSQLiteMemoryRepository.open({
    repositoryRoot: root,
    userGlobalPreferencesPath: globalPath,
  })
  if (result.status !== 'ok') throw new Error(result.error.message)
  repos.push(result.repository)
  return { root, repo: result.repository }
}
afterEach(async () => {
  for (const repo of repos.splice(0)) await repo.close()
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true })
})
function observation(id: string, paths = ['feature.ts']): MemoryObservation {
  return {
    observationId: `observation:${id}` as MemoryObservation['observationId'],
    taskId: 'task:prior' as MemoryObservation['taskId'],
    kind: 'fact',
    summary: `Durable routing claim ${id}`,
    detail: 'Routing depends on all supporting source evidence.',
    confidence: 0.9,
    tags: [],
    observedAt: now,
    provenance,
    selectors: paths.map((path) => ({ kind: 'file', path })),
    evidence: paths.map((path) => ({
      selector: { kind: 'file', path },
      capturedAt: now,
      provenance,
      contentDigest: getExactContentHash(
        `export const route = ${JSON.stringify(path)}\n`,
      ),
      artifact: {
        artifactId: path,
        location: path,
        classification: {
          kind: 'source',
          generated: false,
          sensitivity: 'internal',
          labels: [],
        },
      },
    })),
  }
}
async function record(repo: BunSQLiteMemoryRepository, obs: MemoryObservation) {
  expect(
    (
      await repo.append(
        MemoryAppendRequestSchema.parse({
          schemaVersion: 2,
          projectId,
          events: [
            MemoryEventDraftSchema.parse({
              schemaVersion: 2,
              eventSchemaVersion: 1,
              eventType: 'observation.recorded',
              eventId: `event:${obs.observationId}`,
              projectId,
              sessionId: 'session:prior',
              occurredAt: now,
              payload: { payloadSchemaVersion: 1, observation: obs },
            }),
          ],
        }),
      )
    ).outcome,
  ).toBe('appended')
}
async function verify(
  repo: BunSQLiteMemoryRepository,
  obs: MemoryObservation,
  index = 0,
) {
  const evidence = obs.evidence[index]!
  expect(
    (
      await repo.verify(
        MemoryVerifyRequestSchema.parse({
          schemaVersion: 2,
          projectId,
          sessionId: 'session:verify',
          action: {
            kind: 'verify',
            observationId: obs.observationId,
            selector: evidence.selector,
            observedDigest: evidence.contentDigest,
          },
        }),
      )
    ).outcome,
  ).toBe('recorded')
}
const query = () =>
  MemoryRetrievalRequestSchema.parse({
    schemaVersion: 2,
    queryId: 'query:routing',
    projectId,
    sessionId: 'session:actor',
    query: 'Durable routing',
    selectors: [],
    artifactKinds: [],
    includeHistorical: false,
    maxResultsPerCategory: 100,
  })

for (const lifecycle of [
  'corrected',
  'superseded',
  'expired',
  'retired',
  'forgotten',
] as const) {
  test(`public ${lifecycle} retracts canonical actor recall idempotently across reopen and rebuild`, async () => {
    const { root, repo } = await open()
    const obs = observation(lifecycle)
    writeFileSync(
      join(root, 'feature.ts'),
      'export const route = "feature.ts"\n',
    )
    await record(repo, obs)
    await verify(repo, obs)
    const service = (repository: BunSQLiteMemoryRepository) =>
      new RepositoryIntelligenceService({
        cwd: root,
        fs: createNodeFileSystem(),
        memory: {
          repository,
          projectId,
          authority: 'sqlite-v2-opt-in',
          capture: 'off',
        },
      })
    const request = {
      actor: { runId: 'root', rootRunId: 'root', agentId: 'main' },
      agentType: 'reader',
      userInputId: 'input',
      query: 'Durable routing',
    }
    expect(
      (await service(repo).prepare(request)).knowledge?.result
        .verifiedKnowledge,
    ).toHaveLength(1)
    const transition = {
      projectId,
      recordId: obs.observationId,
      toLifecycle: lifecycle,
      reason: 'Operator revoked this claim',
    }
    expect(await repo.transitionSixLayerLifecycle(transition)).toMatchObject({
      lifecycle,
    })
    const raw = new Database(repo.databasePath)
    try {
      expect(
        raw
          .query(
            'SELECT lifecycle FROM memory_knowledge WHERE observation_id = ?1',
          )
          .get(obs.observationId),
      ).toEqual({ lifecycle: 'forgotten' })
      const count = raw.query('SELECT count(*) AS n FROM memory_events').get()
      await repo.transitionSixLayerLifecycle(transition)
      expect(
        raw.query('SELECT count(*) AS n FROM memory_events').get(),
      ).toEqual(count)
    } finally {
      raw.close()
    }
    const check = async (repository: BunSQLiteMemoryRepository) => {
      const result = await repository.queryActive(query())
      expect(result.outcome).toBe('result')
      if (result.outcome !== 'result') throw new Error(result.error.message)
      expect(result.result.verifiedKnowledge).toEqual([])
      expect(result.result.reusableDiscovery).toEqual([])
      expect(
        (await service(repository).prepare(request)).knowledge?.result
          .verifiedKnowledge,
      ).toEqual([])
      expect(
        (
          await repository.querySixLayerRecords({
            projectId,
            includeRetracted: true,
          })
        ).records[0]?.lifecycle,
      ).toBe(lifecycle)
    }
    await check(repo)
    await repo.close()
    const { repo: reopened } = await open(root)
    expect((await reopened.rebuildProjections()).status).toBe('ok')
    await check(reopened)
    const exported = await reopened.export(
      MemoryExportRequestSchema.parse({
        schemaVersion: 2,
        projectId,
        limit: 100,
      }),
    )
    expect(JSON.stringify(exported)).toContain('sixLayerTransition')
  })
}

test('public evidence transitions update canonical verification and replay exact lifecycle intent', async () => {
  const { root, repo } = await open()
  const obs = observation('evidence', ['feature.ts', 'second.ts'])
  await record(repo, obs)
  for (const lifecycle of [
    'supported',
    'stale',
    'candidate',
    'disputed',
  ] as const) {
    expect(
      await repo.transitionSixLayerLifecycle({
        projectId,
        recordId: obs.observationId,
        toLifecycle: lifecycle,
        reason: 'Host checked lifecycle',
      }),
    ).toMatchObject({ lifecycle })
    const outcome = await repo.queryActive(query())
    expect(outcome.outcome).toBe('result')
    if (outcome.outcome !== 'result') throw new Error(outcome.error.message)
    expect(outcome.result.verifiedKnowledge.length).toBe(
      lifecycle === 'supported' ? 1 : 0,
    )
    expect(outcome.result.rereadRequired.length).toBe(
      lifecycle === 'supported' ? 0 : 2,
    )
    expect((await repo.rebuildProjections()).status).toBe('ok')
    expect(
      (await repo.querySixLayerRecords({ projectId })).records[0]?.lifecycle,
    ).toBe(lifecycle)
  }
  await repo.close()
  const { repo: reopened } = await open(root)
  expect(
    (await reopened.querySixLayerRecords({ projectId })).records[0]?.lifecycle,
  ).toBe('disputed')
})

test('standalone records and lifecycle changes survive generated projection rebuilds', async () => {
  const { root, repo } = await open()
  const lifecycles: MemoryLifecycleState[] = [
    'candidate',
    'supported',
    'stale',
    'disputed',
    'corrected',
    'superseded',
    'expired',
    'retired',
    'forgotten',
  ]
  for (const lifecycle of lifecycles) {
    await repo.upsertSixLayerRecord({
      schemaVersion: 1,
      projectId,
      recordId: `standalone:${lifecycle}`,
      layer: 'semantic',
      owner: 'user',
      summary: 'Standalone routing',
      detail: 'Durable operator record',
      verificationState: 'unverified',
      lifecycle: 'candidate',
      scopePaths: [],
      dependencyFingerprints: [],
      evidenceIds: [],
      applicableRoles: [],
      applicablePhases: [],
      conflictIds: [],
      pinned: false,
      privacyClass: 'project-bound',
      createdAt: now,
    })
    await repo.transitionSixLayerLifecycle({
      projectId,
      recordId: `standalone:${lifecycle}`,
      toLifecycle: lifecycle,
      reason: 'Operator change',
    })
  }
  const states = async (repository: BunSQLiteMemoryRepository) =>
    (
      await repository.querySixLayerRecords({
        projectId,
        includeRetracted: true,
      })
    ).records
      .map((r) => [r.recordId, r.lifecycle])
      .sort()
  const expected = await states(repo)
  expect(expected).toHaveLength(lifecycles.length)
  expect((await repo.rebuildProjections()).status).toBe('ok')
  expect(await states(repo)).toEqual(expected)
  await repo.close()
  expect(await states((await open(root)).repo)).toEqual(expected)
})

test('reopen repairs a legacy projection-only forget and preserves legacy standalone rows', async () => {
  const { root, repo } = await open()
  const obs = observation('legacy-forget')
  await record(repo, obs)
  await verify(repo, obs)
  await repo.upsertSixLayerRecord({
    schemaVersion: 1,
    projectId,
    recordId: 'legacy:standalone',
    layer: 'semantic',
    owner: 'user',
    summary: 'Standalone routing',
    detail: 'Legacy durable operator record',
    verificationState: 'unverified',
    lifecycle: 'candidate',
    scopePaths: [],
    dependencyFingerprints: [],
    evidenceIds: [],
    applicableRoles: [],
    applicablePhases: [],
    conflictIds: [],
    pinned: false,
    privacyClass: 'project-bound',
    createdAt: now,
  })
  await repo.close()
  const legacy = new Database(repo.databasePath)
  try {
    legacy.exec('DROP TABLE memory_six_layer_durable_records')
    legacy
      .query(
        `UPDATE memory_six_layer_projections SET lifecycle = 'forgotten', verification_state = 'forgotten',
      record_json = json_set(record_json, '$.lifecycle', 'forgotten', '$.verificationState', 'forgotten') WHERE record_id = ?1`,
      )
      .run(obs.observationId)
    expect(
      legacy
        .query(
          'SELECT lifecycle FROM memory_knowledge WHERE observation_id = ?1',
        )
        .get(obs.observationId),
    ).toEqual({ lifecycle: 'active' })
  } finally {
    legacy.close()
  }
  const { repo: reopened } = await open(root)
  const repairedRows = new Database(reopened.databasePath)
  try {
    expect(
      repairedRows
        .query(
          'SELECT lifecycle FROM memory_six_layer_projections WHERE record_id = ?1',
        )
        .get(obs.observationId),
    ).toEqual({ lifecycle: 'forgotten' })
    expect(
      repairedRows
        .query(
          'SELECT lifecycle FROM memory_knowledge WHERE observation_id = ?1',
        )
        .get(obs.observationId),
    ).toEqual({ lifecycle: 'forgotten' })
  } finally {
    repairedRows.close()
  }
  const active = await reopened.queryActive(query())
  expect(active.outcome).toBe('result')
  if (active.outcome !== 'result') throw new Error(active.error.message)
  expect(active.result.verifiedKnowledge).toEqual([])
  expect(active.result.reusableDiscovery).toEqual([])
  expect((await reopened.rebuildProjections()).status).toBe('ok')
  expect(
    (
      await reopened.querySixLayerRecords({ projectId, includeRetracted: true })
    ).records
      .map((r) => r.recordId)
      .sort(),
  ).toEqual(['legacy:standalone', obs.observationId].sort())
  const canonical = await reopened.export(
    MemoryExportRequestSchema.parse({
      schemaVersion: 2,
      projectId,
      limit: 100,
    }),
  )
  expect(JSON.stringify(canonical)).toContain(
    'Repair projection-only lifecycle retraction',
  )
})

test('partly verified and changed evidence preserve reread obligations and unrelated actor recall', async () => {
  const { repo } = await open()
  const pair = observation('pair', ['feature.ts', 'second.ts'])
  const unrelated = observation('unrelated', ['other.ts'])
  await record(repo, pair)
  await record(repo, unrelated)
  await verify(repo, pair)
  await verify(repo, unrelated)
  const inspect = async (
    expectedReason: string,
    digests?: Record<string, string | null>,
  ) => {
    const result = await repo.queryActive({
      ...query(),
      ...(digests ? { dependencyDigests: digests } : {}),
    })
    expect(result.outcome).toBe('result')
    if (result.outcome !== 'result') throw new Error(result.error.message)
    expect(
      result.result.verifiedKnowledge.map((r) => r.observation.observationId),
    ).toEqual([unrelated.observationId])
    expect(result.result.rereadRequired).toMatchObject([
      {
        observationId: pair.observationId,
        selector: pair.selectors![1],
        reason: expectedReason,
      },
    ])
    expect(
      result.result.reusableDiscovery.some(
        (r) => r.observation.observationId === pair.observationId,
      ),
    ).toBe(true)
  }
  await inspect('never-verified')
  await verify(repo, pair, 1)
  const digests = Object.fromEntries(
    [...pair.evidence, ...unrelated.evidence].map((e) => [
      e.selector.kind === 'file' ? e.selector.path : '',
      e.contentDigest!,
    ]),
  )
  digests['second.ts'] = getExactContentHash('changed')
  await inspect('changed', digests)
  const actor = await queryActorMemory(repo, query(), async (selector) =>
    selector.kind === 'file' ? digests[selector.path]! : null,
  )
  expect(actor.outcome).toBe('result')
  if (actor.outcome !== 'result') throw new Error(actor.error.message)
  expect(
    actor.result.verifiedKnowledge.map((r) => r.observation.observationId),
  ).toEqual([unrelated.observationId])
  expect(actor.result.rereadRequired).toMatchObject([
    { observationId: pair.observationId, reason: 'changed' },
  ])
})

test('private global revisions compose across two projects, restarts, corruption and concurrent writers', async () => {
  const privateRoot = directory()
  const file = join(privateRoot, 'preferences.json')
  const first = await open(undefined, file),
    second = await open(undefined, file)
  const revision = async (repo: BunSQLiteMemoryRepository) =>
    (await repo.querySixLayerRecords({ projectId })).visibilityRevision
  const initial = await Promise.all([
    revision(first.repo),
    revision(second.repo),
  ])
  const pref = {
    schemaVersion: 1 as const,
    preferenceId: 'pref:global',
    scope: 'user-global' as const,
    author: 'operator' as const,
    key: 'style',
    value: 'PRIVATE_GLOBAL_CANARY',
    repoPaths: [],
    sourceEvidenceIds: [],
    createdAt: now,
    updatedAt: now,
  }
  await first.repo.upsertPreference(pref)
  const inserted = await Promise.all([
    revision(first.repo),
    revision(second.repo),
  ])
  expect(inserted.every((r, i) => r > initial[i]!)).toBe(true)
  await second.repo.revokePreference({
    preferenceId: pref.preferenceId,
    scope: 'user-global',
    revokedBy: 'operator',
  })
  const revoked = await Promise.all([
    revision(first.repo),
    revision(second.repo),
  ])
  expect(revoked.every((r, i) => r > inserted[i]!)).toBe(true)
  await first.repo.close()
  const reopened = (await open(first.root, file)).repo
  expect(await revision(reopened)).toBe(revoked[0]!)
  expect(await reopened.listPreferences({ includeGlobal: true })).toEqual([])
  expect(
    readFileSync(first.repo.databasePath).includes(Buffer.from(pref.value)),
  ).toBe(false)
  writeFileSync(file, '{broken')
  await expect(revision(reopened)).rejects.toThrow()
  await expect(
    reopened.listPreferences({ includeGlobal: true }),
  ).rejects.toThrow()
  writeFileSync(file, '[]')
  expect(await revision(reopened)).toBeGreaterThan(revoked[0]!)
  const modulePath = join(
    import.meta.dir,
    '..',
    'six-layer-projection-store.ts',
  )
  const workers = Array.from({ length: 4 }, (_, worker) =>
    Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        '-e',
        `
    const { UserGlobalPreferenceStore } = await import(${JSON.stringify(modulePath)});
    const store = new UserGlobalPreferenceStore(${JSON.stringify(file)});
    for (let i = 0; i < 8; i++) store.upsert({ ...${JSON.stringify(pref)}, preferenceId: 'pref:${worker}:' + i, key: 'key:${worker}:' + i });
  `,
      ],
      { stdout: 'pipe', stderr: 'pipe' },
    ),
  )
  for (const worker of workers) {
    const [code, error] = await Promise.all([
      worker.exited,
      new Response(worker.stderr).text(),
    ])
    expect(code, error).toBe(0)
  }
  const all = await reopened.listPreferences({ includeGlobal: true })
  expect(all).toHaveLength(32)
  expect(JSON.parse(readFileSync(file, 'utf8')).revision).toBe(32)
})
