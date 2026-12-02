import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { commitTaskMemory } from '@codebuff/agent-runtime/util/task-memory'
import { recordDecisionParams } from '@codebuff/common/tools/params/tool/record-decision'
import {
  MemoryEventIdSchema,
  MemoryObservationSchema,
  ProjectIdSchema,
} from '@codebuff/common/types/memory-v2'
import {
  getInitialAgentState,
  type AgentState,
} from '@codebuff/common/types/session-state'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

import { BunSQLiteMemoryRepository } from '../../../cli/src/services/memory-v2/bun-sqlite-memory-repository'
import { OpenbuffClient } from '../client'
import { MemoryV2Coordinator } from '../services/memory-v2/coordinator'
import type {
  MemoryRepositoryV2,
  MemoryV2ClientConfig,
} from '../services/memory-v2/types'

const projectId = ProjectIdSchema.parse('project:p47-offline')
const claim = 'Use SQLite because decisions must survive process restarts.'
const seed = {
  id: 'decision:seed',
  kind: 'decision' as const,
  summary: `[decision] ${claim}`,
}
const logger = { debug() {}, info() {}, warn() {}, error() {} }

// No STEP (provider inference); each programmatic tool goes through the real SDK runtime.
const recorder: AgentDefinition = {
  id: 'decision-recorder',
  displayName: 'Recorder',
  toolNames: ['record_decision', 'set_output'],
  outputMode: 'structured_output',
  messageHistoryMode: 'full',
  includeMessageHistory: true,
  inputSchema: {
    params: { type: 'object', properties: { mode: { type: 'string' } } },
  },
  handleSteps: function* ({ agentState, params }) {
    const state = agentState as unknown as AgentState
    const prior = state.taskMemory?.evidence.find(
      (item) => item.id === 'decision:seed',
    )
    const result = yield {
      toolName: 'record_decision',
      input: {
        kind: 'decision',
        text:
          params?.mode === 'ordinary'
            ? 'Keep the write-ahead log because recovery needs a known event order.'
            : 'Use SQLite because decisions must survive process restarts.',
        evidenceSelectors: ['src/storage.ts'],
        ...(params?.mode === 'supersede' && prior
          ? { supersedes: [prior.id] }
          : {}),
      },
    }
    const memory = state.taskMemory
    yield {
      toolName: 'set_output',
      input: {
        decisions: memory?.decisions ?? [],
        evidence:
          memory?.evidence.map((item) => ({
            id: item.id,
            stale: item.stale ?? false,
          })) ?? [],
        decisionResult: result.toolResult,
      },
    }
  },
}
const guardedRecorder: AgentDefinition = {
  id: 'guarded-decision-recorder',
  displayName: 'Guarded Decision Recorder',
  toolNames: ['read_files', 'record_decision', 'set_output'],
  programmaticConfig: { requireObservedDecisionCitations: true },
  outputMode: 'structured_output',
  handleSteps: function* () {
    const input = { kind: 'fact' as const, text: 'Storage uses SQLite.', evidenceSelectors: ['src/storage.ts'] }
    const denied = yield { toolName: 'record_decision', input }
    const read = yield { toolName: 'read_files', input: { paths: ['src/storage.ts'] } }
    const accepted = yield { toolName: 'record_decision', input }
    yield { toolName: 'set_output', input: { denied: denied.toolResult, read: read.toolResult, accepted: accepted.toolResult } }
  },
}

const parent: AgentDefinition = {
  id: 'decision-parent',
  displayName: 'Parent',
  toolNames: ['spawn_agents', 'set_output'],
  spawnableAgents: [recorder.id],
  outputMode: 'structured_output',
  handleSteps: function* ({ agentState }) {
    const result = yield {
      toolName: 'spawn_agents',
      input: {
        agents: [
          { agent_type: 'decision-recorder', params: { mode: 'ordinary' } },
          { agent_type: 'decision-recorder', params: { mode: 'duplicate' } },
          { agent_type: 'decision-recorder', params: { mode: 'supersede' } },
        ],
      },
    }
    const memory = (agentState as unknown as AgentState).taskMemory
    yield {
      toolName: 'set_output',
      input: {
        children: result.toolResult,
        decisions: memory?.decisions ?? [],
        seedStale:
          memory?.evidence.find((item) => item.id === 'decision:seed')?.stale ??
          false,
      },
    }
  },
}
const noop: AgentDefinition = {
  id: 'decision-seed',
  displayName: 'Seed',
  toolNames: [],
  handleSteps: function* () {
    yield { type: 'STEP_TEXT', text: 'Seed complete.' }
  },
}

async function fixture<T>(
  run: (
    root: string,
    client: (memoryV2?: MemoryV2ClientConfig) => OpenbuffClient,
  ) => Promise<T>,
) {
  const root = mkdtempSync(join(tmpdir(), 'decision-core-'))
  try {
    const config = join(root, 'config.json')
    mkdirSync(join(root, 'src'))
    writeFileSync(
      join(root, 'src/storage.ts'),
      'export const storage = "sqlite"',
    )
    writeFileSync(
      config,
      JSON.stringify({
        defaultModel: 'fixture/model',
        indexing: { enabled: false },
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'http://127.0.0.1:1/v1',
            models: ['model'],
          },
        },
      }),
    )
    return await run(
      root,
      (memoryV2) =>
        new OpenbuffClient({
          cwd: root,
          projectFiles: {},
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          repositoryIntelligence: false,
          agentDefinitions: [recorder, guardedRecorder, parent, noop],
          memoryV2,
          harnessStateDir: join(root, 'harness'),
          runTimeoutMs: 8_000,
          logger,
          hostConfiguration: {
            environment: {
              PATH: process.env.PATH,
              OPENBUFF_PROCESS_SUPERVISION: '0',
              OPENBUFF_TELEMETRY: '0',
              DO_NOT_TRACK: '1',
            },
            platform: process.platform,
            invocationCwd: root,
            projectRoot: root,
            home: { kind: 'none' },
            globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: config, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        }),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function ownDecisionOutputs(value: unknown): Record<string, unknown>[] {
  if (typeof value === 'string') {
    try {
      return ownDecisionOutputs(JSON.parse(value))
    } catch {
      return []
    }
  }
  if (!value || typeof value !== 'object') return []
  if ('decisionResult' in value) return [value as Record<string, unknown>]
  // Spawn output repeats a child's structured value in the canonical receipt.
  // Count one projection per report, not every representation in the tree.
  if ('agentType' in value && 'value' in value)
    return ownDecisionOutputs(value.value)
  return Object.values(value).flatMap(ownDecisionOutputs)
}

function decisionResult(value: unknown) {
  const parsed = recordDecisionParams.outputSchema.parse(value)[0].value
  if ('errorMessage' in parsed) throw new Error(parsed.errorMessage)
  return parsed
}

async function sqlite(root: string) {
  const opened = await BunSQLiteMemoryRepository.open({ repositoryRoot: root })
  if (opened.status !== 'ok') throw new Error(opened.error.message)
  return opened.repository
}

describe('offline real SDK record_decision', () => {
  test('the observed-citation guard denies invented citations and accepts actual tool reads', () =>
    fixture(async (_root, client) => {
      const result = await client().run({ agent: guardedRecorder.id, prompt: 'Record the observed fact.' })
      expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe('completed')
      expect(result.output).toMatchObject({
        type: 'structuredOutput',
        value: {
          denied: [{ type: 'json', value: { errorMessage: expect.stringContaining('read every cited path') } }],
          accepted: [{ type: 'json', value: { session: { status: 'recorded', evidenceStatus: 'unverified_citations' } } }],
        },
      })
    }))
  test('one in-process spawn batch isolates ordinary, duplicate and superseding siblings from a seeded parent', () =>
    fixture(async (_root, client) => {
      const first = await client().run({
        agent: noop.id,
        prompt: 'Seed memory.',
      })
      first.sessionState!.mainAgentState.taskMemory = commitTaskMemory({
        draft: {
          schemaVersion: 1,
          goal: '',
          requirements: [],
          decisions: [`[decision] ${claim}`],
          filesInspected: [],
          editsMade: [],
          validationResults: [],
          reviewReceipts: [],
          blockers: [],
          nextActions: [],
          historicalSummary: '',
          evidence: [seed],
        },
        expectedRevision: -1,
      })
      const result = await client().run({
        agent: parent.id,
        prompt: 'Spawn the batch.',
        previousRun: first,
      })
      expect(
        result.runOutcome?.termination,
        JSON.stringify(result.output),
      ).toBe('completed')
      expect(result.output).toMatchObject({
        type: 'structuredOutput',
        value: { decisions: [`[decision] ${claim}`], seedStale: false },
      })
      const children = ownDecisionOutputs(result.output)
      expect(children).toHaveLength(3)
      const outputs = children.map((child) => ({
        child,
        result: decisionResult(child.decisionResult),
      }))
      for (const item of outputs)
        expect(item.result.durability.status).toBe('unavailable')
      const ordinary = outputs.find(
        (item) => item.result.session.status === 'recorded',
      )!
      const duplicate = outputs.find(
        (item) =>
          item.result.session.status === 'duplicate' && !item.result.supersedes,
      )!
      const supersede = outputs.find(
        (item) =>
          item.result.session.status === 'duplicate' && item.result.supersedes,
      )!
      expect(ordinary.child.decisions).toHaveLength(2)
      expect(ordinary.child.evidence).toContainEqual({
        id: seed.id,
        stale: false,
      })
      expect(duplicate.child.decisions).toEqual([`[decision] ${claim}`])
      expect(duplicate.child.evidence).toContainEqual({
        id: seed.id,
        stale: false,
      })
      expect(supersede.child.decisions).toEqual([`[decision] ${claim}`])
      expect(supersede.child.evidence).toContainEqual({
        id: seed.id,
        stale: true,
      })
    }))

  test.each([
    'off',
    'unavailable',
    'refused',
    'wrong_ack',
    'lost_ack',
    'committed',
  ] as const)(
    'reports session truth separately and checks SQLite after reopening: %s',
    (mode) =>
      fixture(async (root, client) => {
        const repository = await sqlite(root)
        const append = repository.append.bind(repository)
        let attempted = 0
        const port: MemoryRepositoryV2 = {
          append: async (request) => {
            if (
              request.events.some(
                (event) => event.eventType === 'observation.recorded',
              )
            ) {
              attempted++
              if (mode === 'refused' || mode === 'lost_ack') {
                if (mode === 'lost_ack') {
                  const committed = await append(request)
                  if (committed.outcome !== 'appended') return committed
                }
                return {
                  outcome: 'failed',
                  error: {
                    code: 'unavailable',
                    message: 'Fixture did not acknowledge the observation',
                    retryable: false,
                  },
                }
              }
              if (mode === 'wrong_ack') {
                const previous = await repository.listEvents({ limit: 1000 })
                if (previous.status === 'error')
                  throw new Error(previous.error.message)
                const last = previous.events.at(-1)!
                const id = MemoryEventIdSchema.parse(last.eventId)
                return {
                  outcome: 'appended',
                  entries: [
                    { eventId: id, sequence: last.sequence, duplicate: true },
                  ],
                  lastEventId: id,
                }
              }
            }
            return append(request)
          },
          query: (request) => repository.query(request),
          export: (request) => repository.export(request),
          verify: (request) => repository.verify(request),
          health: (request) => repository.health(request),
          rebuild: (request) => repository.rebuild(request),
        }
        try {
          const memoryV2: MemoryV2ClientConfig = {
            projectId,
            authority: 'sqlite-v2-opt-in',
            capture: mode === 'off' ? 'off' : 'safe',
            repository: mode === 'unavailable' ? undefined : port,
          }
          const run = await client(memoryV2).run({
            agent: recorder.id,
            prompt: 'Record the decision.',
          })
          expect(run.runOutcome?.termination, JSON.stringify(run.output)).toBe(
            'completed',
          )
          const values = ownDecisionOutputs(run.output)
          expect(values).toHaveLength(1)
          const result = decisionResult(values[0].decisionResult)
          expect(result.session.status).toBe('recorded')
          if (mode === 'committed') {
            expect(result.durability.status).toBe('committed')
            if (result.durability.status === 'committed') expect(result.durability.eventId).toBeString()
          } else {
            expect(result.durability.status).not.toBe('committed')
          }

          const coordinator = new MemoryV2Coordinator(memoryV2)
          await coordinator.prepareTurn({
            agentState: getInitialAgentState(),
            trustedUserInputId: 'input:independent',
            query: 'Record the decision.',
          })
          const receipt = await coordinator.recordToolObservation({
            toolName: 'record_decision',
            native: true,
            completed: true,
            callId: 'call:independent',
            userInputId: 'input:independent',
            input: {
              kind: 'decision',
              text: claim,
              evidenceSelectors: ['src/storage.ts'],
            },
            output: recordDecisionParams.outputSchema.parse(
              values[0].decisionResult,
            ),
          })
          if (mode === 'committed')
            expect(receipt).toMatchObject({
              status: 'committed',
              disposition: 'recorded',
            })
          else if (mode === 'off')
            expect(receipt).toMatchObject({ status: 'disabled' })
          else if (mode === 'unavailable')
            expect(receipt).toMatchObject({ status: 'unavailable' })
          else
            expect(receipt).toEqual({
              status: 'unconfirmed',
              reason: 'append_unconfirmed',
            })
          expect(attempted).toBe(
            mode === 'off' || mode === 'unavailable' ? 0 : 2,
          )
          await repository.close()
          const reopened = await sqlite(root)
          try {
            const events = await reopened.listEvents({ limit: 1000 })
            if (events.status === 'error') throw new Error(events.error.message)
            const decisions = events.events.flatMap((event) => {
              if (event.eventType !== 'observation.recorded') return []
              const observation = MemoryObservationSchema.parse(
                (event.payload as { observation: unknown }).observation,
              )
              return [{ eventId: event.eventId, observation }]
            })
            expect(decisions).toHaveLength(
              mode === 'committed' || mode === 'lost_ack' ? 2 : 0,
            )
            if (mode === 'committed') {
              expect(
                decisions.every((event) => event.observation.summary === claim),
              ).toBe(true)
              expect(
                decisions.some(
                  (event) =>
                    receipt?.status === 'committed' &&
                    event.eventId === receipt.eventId &&
                    event.observation.observationId === receipt.observationId,
                ),
              ).toBe(true)
              if (result.durability.status === 'committed') {
                const { eventId, observationId } = result.durability
                expect(
                  decisions.some(
                    (event) =>
                      event.eventId === eventId &&
                      event.observation.observationId === observationId,
                  ),
                ).toBe(true)
              }
            }
          } finally {
            await reopened.close()
          }
        } finally {
          await repository.close()
        }
      }),
  )
})
