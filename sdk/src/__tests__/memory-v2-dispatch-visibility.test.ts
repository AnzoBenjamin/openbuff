import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import {
  MemoryAppendRequestSchema,
  MemoryVerifyRequestSchema,
  ProjectIdSchema,
} from '@codebuff/common/types/memory-v2'
import { getExactContentHash } from '@codebuff/common/util/content-hash'
import { BunSQLiteMemoryRepository } from '../../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import { OpenbuffClient } from '../client'
import {
  silentLogger,
  startFakeLlmServer,
  type FakeLlmServer,
} from './fixtures/fake-llm-server'

const projectId = ProjectIdSchema.parse('project:visibility')
const prompt = 'Inspect routing sample source evidence.'
const agent: AgentDefinition = {
  id: 'visibility-probe',
  displayName: 'Visibility probe',
  toolNames: ['set_output'],
  outputMode: 'structured_output',
  handleSteps: function* ({ params }) {
    if (params?.generate) yield { type: 'GENERATE_N', n: 2 }
    else yield 'STEP'
    if (params?.second) yield 'STEP'
    yield { toolName: 'set_output', input: { ok: true } }
  },
}

const parent: AgentDefinition = {
  id: 'visibility-parent',
  displayName: 'Visibility parent',
  toolNames: ['spawn_agents', 'set_output'],
  spawnableAgents: [agent.id],
  outputMode: 'structured_output',
  handleSteps: function* ({ params }) {
    const child = yield {
      toolName: 'spawn_agents',
      input: {
        agents: [
          {
            agent_type: 'visibility-probe',
            prompt: 'Inspect routing sample source evidence for the child.',
            params: { second: params?.second },
          },
        ],
      },
    }
    yield { toolName: 'set_output', input: { child: child.toolResult } }
  },
}

let root: string
let repository: BunSQLiteMemoryRepository
let server: FakeLlmServer
let afterFirstRequest: (() => Promise<void>) | undefined
let afterSecondRequest: (() => Promise<void>) | undefined
const originalFetch = globalThis.fetch

async function append(eventId: string, eventType: string, payload: object) {
  const result = await repository.append(
    MemoryAppendRequestSchema.parse({
      schemaVersion: 2,
      projectId,
      events: [
        {
          schemaVersion: 2,
          eventSchemaVersion: 1,
          eventId,
          eventType,
          projectId,
          sessionId: 'session:prior',
          occurredAt: new Date().toISOString(),
          payload: { payloadSchemaVersion: 1, ...payload },
        },
      ],
    }),
  )
  expect(result.outcome).toBe('appended')
}

async function seed(id: string) {
  const selector = { kind: 'file', path: `${id}.ts` }
  const body = `export const ${id} = 2\n`
  const digest = getExactContentHash(body)
  writeFileSync(join(root, selector.path), body)
  const provenance = {
    origin: 'repository',
    recordedBy: 'fixture',
    sourceEventIds: [],
    metadata: {},
  }
  const at = new Date().toISOString()
  const observationId = `observation:${id}`
  await append(`event:${id}`, 'observation.recorded', {
    observation: {
      observationId,
      taskId: 'task:prior',
      kind: 'discovery',
      summary: `Routing sample ${id} marker-${id}-quartz`,
      detail: `Routing source ${id} is 2`,
      confidence: 0.9,
      selectors: [selector],
      tags: ['routing'],
      observedAt: at,
      provenance,
      evidence: [
        {
          selector,
          provenance,
          capturedAt: at,
          contentDigest: digest,
          excerpt: body,
          artifact: {
            artifactId: `artifact:${id}`,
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
  })
  const verified = await repository.verify(
    MemoryVerifyRequestSchema.parse({
      schemaVersion: 2,
      projectId,
      sessionId: 'session:verification',
      action: {
        kind: 'verify',
        observationId,
        selector,
        observedDigest: digest,
      },
    }),
  )
  expect(verified.outcome).toBe('recorded')
}

const forgetAlpha = () =>
  append('event:forget-a', 'claim.forgotten', {
    observationIds: ['observation:alpha'],
    reason: 'user-request',
    requestedBy: 'operator',
    evidenceDisposition: 'remove-references',
  })

const forgetBeta = () =>
  append('event:forget-b', 'claim.forgotten', {
    observationIds: ['observation:beta'],
    reason: 'user-request',
    requestedBy: 'operator',
    evidenceDisposition: 'remove-references',
  })

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'openbuff-visibility-'))
  const opened = await BunSQLiteMemoryRepository.open({
    repositoryRoot: root,
    userGlobalPreferencesPath: join(root, 'owned-profile', 'preferences.json'),
  })
  if (opened.status !== 'ok') throw new Error(opened.error.kind)
  repository = opened.repository
  await seed('alpha')
  await seed('beta')
  server = startFakeLlmServer({
    openAiReply: () => ({ text: 'Review complete.' }),
  })
  writeFileSync(
    join(root, 'provider.json'),
    JSON.stringify({
      defaultModel: 'fixture/model',
      indexing: { enabled: false },
      providers: {
        fixture: {
          type: 'openai-compatible',
          baseURL: `${server.baseURL}/v1`,
          models: ['model'],
        },
      },
    }),
  )
  afterFirstRequest = forgetAlpha
  afterSecondRequest = undefined
  globalThis.fetch = Object.assign(
    async (...args: Parameters<typeof fetch>) => {
      const [input] = args
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.origin !== server.baseURL)
        throw new Error('Only loopback fixture permitted')
      const response = await originalFetch(...args)
      // Commit before the SDK sees the first reply, including failed attempts.
      if (server.requests.length === 1) await afterFirstRequest?.()
      if (server.requests.length === 2) await afterSecondRequest?.()
      // The shared fixture serves SSE. Supply a chat-completions JSON success
      // body for GENERATE_N after the loopback server captures the real request.
      if (response.ok && !server.requests.at(-1)?.body.stream) {
        await response.body?.cancel()
        return Response.json({
          id: 'fixture',
          model: 'model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: '["ok","ok"]' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
        })
      }
      return response
    },
    { preconnect: originalFetch.preconnect },
  )
})

afterEach(async () => {
  globalThis.fetch = originalFetch
  server.stop()
  await repository.close()
  rmSync(root, { recursive: true, force: true })
})

async function run(
  second: boolean,
  options: {
    intelligence?: boolean
    generate?: boolean
    supervised?: boolean
  } = {},
) {
  const { intelligence = true, generate = false, supervised = false } = options
  const launches: string[] = []
  const client = new OpenbuffClient({
    cwd: root,
    logger: silentLogger,
    projectFiles: {},
    knowledgeFiles: {},
    userKnowledgeFiles: {},
    harnessStateDir: join(root, 'harness'),
    agentDefinitions: [agent, parent],
    recordExecution(event) {
      if (event.phase === 'spawn-observed') launches.push(event.facts.branchId)
    },
    memoryV2: {
      repository,
      projectId,
      authority: 'sqlite-v2-opt-in',
      capture: 'safe',
    },
    repositoryIntelligence: intelligence ? undefined : false,
    hostConfiguration: {
      environment: {
        PATH: '/usr/bin:/bin',
        OPENBUFF_PROCESS_SUPERVISION: supervised ? '1' : '0',
        OPENBUFF_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
      },
      platform: process.platform,
      invocationCwd: root,
      projectRoot: root,
      home: { kind: 'none' },
      globals: { kind: 'disabled' },
      selection: {
        kind: 'explicit',
        path: join(root, 'provider.json'),
        required: true,
      },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
  })
  const result = await client.run({
    agent: supervised ? parent.id : agent.id,
    prompt,
    params: { second, generate },
    runTimeoutMs: 15_000,
  })
  expect(result.output.type, JSON.stringify(result.output)).toBe(
    'structuredOutput',
  )
  if (supervised) expect(launches).toContain('supervised.source.initial')
  return result.sessionState!.mainAgentState
}

function markers(index: number) {
  // Check the entire wire body, including episodic references to the same observation.
  const messages = server.requests[index]!.body.messages as {
    content: unknown
  }[]
  const present = [
    ...new Set(JSON.stringify(messages).match(/marker-\w+-quartz/g)),
  ].sort()
  const knowledge = messages.filter((m) =>
    JSON.stringify(m.content).includes('Memory V2 retrieval context'),
  )
  if (present.length) {
    expect(knowledge).toHaveLength(1)
    expect(
      [
        ...new Set(JSON.stringify(knowledge).match(/marker-\w+-quartz/g)),
      ].sort(),
    ).toEqual(present)
  }
  return present
}

const both = ['marker-alpha-quartz', 'marker-beta-quartz']
const surviving = ['marker-beta-quartz']

test('forget refreshes the same actor before the second dispatch and remains effective on a fresh turn', async () => {
  const state = await run(true)
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual(surviving)
  expect(JSON.stringify(state.repositoryContext)).not.toContain(
    'marker-alpha-quartz',
  )
  await run(false)
  expect(server.requests).toHaveLength(3)
  expect(markers(2)).toEqual(surviving)
})

test('overflow repair rebuilds context after a forget committed during the rejected attempt', async () => {
  server.script.push({
    kind: 'status',
    status: 400,
    body: {
      error: {
        code: 'context_length_exceeded',
        message: 'Maximum context length is 4096 tokens',
      },
    },
  })
  await run(false)
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual(surviving)
})

test('a provider retry after HTTP 503 checks the current visibility', async () => {
  server.script.push({ kind: 'status', status: 503 })
  await run(false)
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual(surviving)
}, 15_000)

test('GENERATE_N invalidates converted messages on a non-streaming HTTP 503 retry', async () => {
  server.script.push({ kind: 'status', status: 503 })
  await run(false, { generate: true })
  expect(server.requests).toHaveLength(2)
  expect(server.requests[0]!.body.stream).not.toBe(true)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual(surviving)
}, 15_000)

test('a failed visibility read during an HTTP 503 retry drops all recalled records', async () => {
  server.script.push({ kind: 'status', status: 503 })
  afterFirstRequest = async () => {
    repository.querySixLayerRecords = async () => {
      throw new Error('visibility unavailable')
    }
  }
  await run(false)
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual([])
}, 15_000)

test('a second forget during refresh prevents dispatch of the intermediate packet', async () => {
  let changedDuringRefresh = false
  const query = repository.queryActive.bind(repository)
  afterFirstRequest = async () => {
    await forgetAlpha()
    repository.queryActive = async (...args) => {
      const result = await query(...args)
      if (!changedDuringRefresh) {
        await forgetBeta()
        changedDuringRefresh = true
      }
      return result
    }
  }
  await run(true)
  expect(changedDuringRefresh).toBe(true)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual([])
})

test('unchanged visibility reuses the original query across steps', async () => {
  const active = spyOn(repository, 'queryActive')
  let initialQueries = 0
  afterFirstRequest = async () => {
    initialQueries = active.mock.calls.length
  }
  try {
    await run(true)
    expect(markers(0)).toEqual(both)
    expect(markers(1)).toEqual(both)
    expect(initialQueries).toBeGreaterThan(0)
    expect(active).toHaveBeenCalledTimes(initialQueries)
  } finally {
    active.mockRestore()
  }
})

test('a supervised HTTP 503 retry refreshes the original child scope on the host', async () => {
  const active = spyOn(repository, 'queryActive')
  server.script.push({ kind: 'status', status: 503 })
  try {
    await run(false, { supervised: true })
    expect(server.requests).toHaveLength(2)
    expect(markers(0)).toEqual(both)
    expect(markers(1)).toEqual(surviving)
    const childQueries = active.mock.calls
      .map(([request]) => request)
      .filter((request) => request.query.includes('for the child'))
    expect(childQueries).toHaveLength(2)
    expect(childQueries[1]!.queryId).toBe(childQueries[0]!.queryId)
  } finally {
    active.mockRestore()
  }
}, 20_000)

test('another forget after a supervised retry invalidates the refreshed packet before the next child step', async () => {
  server.script.push({ kind: 'status', status: 503 })
  afterSecondRequest = forgetBeta
  await run(true, { supervised: true })
  expect(server.requests).toHaveLength(3)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual(surviving)
  expect(markers(2)).toEqual([])
}, 20_000)

test('a custom repository without revision reads retains its prepared context across steps', async () => {
  Object.defineProperty(repository, 'querySixLayerRecords', {
    value: undefined,
  })
  const active = spyOn(repository, 'queryActive')
  let initialQueries = 0
  afterFirstRequest = async () => {
    initialQueries = active.mock.calls.length
  }
  try {
    const state = await run(true)
    expect(state.repositoryContext?.visibilityRevision).toBeUndefined()
    expect(markers(0)).toEqual(both)
    expect(markers(1)).toEqual(both)
    expect(initialQueries).toBeGreaterThan(0)
    expect(active).toHaveBeenCalledTimes(initialQueries)
  } finally {
    active.mockRestore()
  }
})

for (const intelligence of [true, false]) {
  for (const retry of [false, true]) {
    test(`public lifecycle forget removes actor recall with intelligence=${intelligence}, retry=${retry}`, async () => {
      afterFirstRequest = async () => {
        await repository.transitionSixLayerLifecycle({
          projectId,
          recordId: 'observation:alpha',
          toLifecycle: 'forgotten',
          reason: 'Operator revoked source claim',
        })
      }
      if (retry) server.script.push({ kind: 'status', status: 503 })
      await run(!retry, { intelligence })
      expect(server.requests).toHaveLength(2)
      expect(markers(0)).toEqual(both)
      expect(markers(1)).not.toContain('marker-alpha-quartz')
      await run(false, { intelligence })
      expect(markers(2)).not.toContain('marker-alpha-quartz')
    }, 15_000)
  }
}

test('mixed evidence reaches real actor dispatch without hiding unrelated verified recall', async () => {
  const selector = { kind: 'file' as const, path: 'support.ts' }
  const body = 'export const support = true\n'
  const digest = getExactContentHash(body)
  writeFileSync(join(root, selector.path), body)
  const provenance = {
    origin: 'repository',
    recordedBy: 'fixture',
    sourceEventIds: [],
    metadata: {},
  }
  await append('event:alpha-support', 'evidence.attached', {
    observationId: 'observation:alpha',
    evidence: [
      {
        selector,
        provenance,
        capturedAt: new Date().toISOString(),
        contentDigest: digest,
        artifact: {
          artifactId: 'artifact:support',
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
  })
  afterFirstRequest = undefined
  const check = async (reason: string) => {
    const index = server.requests.length
    const state = await run(false)
    expect(markers(index)).toEqual(both)
    expect(
      state.memoryV2Context?.result.verifiedKnowledge.map((r) =>
        String(r.observation.observationId),
      ),
    ).toEqual(['observation:beta'])
    expect(state.memoryV2Context?.result.rereadRequired).toMatchObject([
      { observationId: 'observation:alpha', selector, reason },
    ])
    expect(JSON.stringify(server.requests[index]!.body.messages)).toContain(
      reason,
    )
  }
  await check('never-verified')
  expect(
    (
      await repository.verify(
        MemoryVerifyRequestSchema.parse({
          schemaVersion: 2,
          projectId,
          sessionId: 'session:verify-support',
          action: {
            kind: 'verify',
            observationId: 'observation:alpha',
            selector,
            observedDigest: digest,
          },
        }),
      )
    ).outcome,
  ).toBe('recorded')
  writeFileSync(join(root, selector.path), 'export const support = false\n')
  await check('changed')
})

async function globalPreference() {
  const at = new Date().toISOString()
  await repository.upsertPreference({
    schemaVersion: 1,
    preferenceId: 'pref:dispatch-global',
    scope: 'user-global',
    author: 'operator',
    key: 'response-style',
    value: 'PRIVATE_GLOBAL_DISPATCH_CANARY',
    repoPaths: [],
    sourceEvidenceIds: [],
    createdAt: at,
    updatedAt: at,
  })
  afterFirstRequest = async () => {
    await repository.revokePreference({
      preferenceId: 'pref:dispatch-global',
      scope: 'user-global',
      revokedBy: 'operator',
    })
  }
}
function hasGlobalPreference(index: number) {
  return JSON.stringify(server.requests[index]!.body.messages).includes(
    'PRIVATE_GLOBAL_DISPATCH_CANARY',
  )
}

test('global preference revocation refreshes the next actor step and fresh turn', async () => {
  await globalPreference()
  await run(true)
  expect(hasGlobalPreference(0)).toBe(true)
  expect(hasGlobalPreference(1)).toBe(false)
  await run(false)
  expect(hasGlobalPreference(2)).toBe(false)
})

for (const mode of ['retry', 'overflow', 'generate', 'supervised'] as const) {
  test(`global preference revocation refreshes actual ${mode} dispatch`, async () => {
    await globalPreference()
    server.script.push(
      mode === 'overflow'
        ? {
            kind: 'status',
            status: 400,
            body: {
              error: {
                code: 'context_length_exceeded',
                message: 'Maximum context length is 4096 tokens',
              },
            },
          }
        : { kind: 'status', status: 503 },
    )
    await run(false, {
      generate: mode === 'generate',
      supervised: mode === 'supervised',
    })
    expect(server.requests).toHaveLength(2)
    expect(hasGlobalPreference(0)).toBe(true)
    expect(hasGlobalPreference(1)).toBe(false)
  }, 20_000)
}

test('uncertain global preferences withhold all prior recall on a provider retry', async () => {
  await globalPreference()
  afterFirstRequest = async () => {
    writeFileSync(join(root, 'owned-profile', 'preferences.json'), '{invalid')
  }
  server.script.push({ kind: 'status', status: 503 })
  await run(false)
  expect(hasGlobalPreference(0)).toBe(true)
  expect(hasGlobalPreference(1)).toBe(false)
  expect(markers(1)).toEqual([])
}, 15_000)

test('disabled intelligence still checks visibility of the coordinator fallback', async () => {
  await run(true, { intelligence: false })
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).not.toContain('marker-alpha-quartz')
})

test('a failed visibility check withholds both the previous packet and coordinator knowledge', async () => {
  afterFirstRequest = async () => {
    repository.querySixLayerRecords = async () => {
      throw new Error('visibility unavailable')
    }
  }
  await run(true)
  expect(server.requests).toHaveLength(2)
  expect(markers(0)).toEqual(both)
  expect(markers(1)).toEqual([])
})
