/**
 * P2-T8 adoption slice: flag-gated process-supervisor routing tests.
 *
 *  - Flag OFF (unset dep): executeSubagent calls loopAgentSteps in-process
 *    and returns NO supervisedReceipt — the byte-identical default path.
 *  - Flag ON with an INJECTED spawnSupervised seam: the seam is called with
 *    a serialized-shape request, loopAgentSteps is never touched, ok receipts
 *    ride `supervisedReceipt` into the settle chain verbatim, and crashed /
 *    missing_output / schema_invalid / child-declared-failure settle into the
 *    same structured crash-envelope output the in-process path produces (the
 *    settle chain folds them into failed receipts; no dangling spawns or
 *    leases — asserted on the inline handler settle chain).
 *
 * Pattern follows spawn-settle-fault-injection.test.ts: spyOn(loopAgentSteps)
 * for the flag-off parity probe; the seam is injected directly through the
 * context params (no module mock needed — extractSubagentContextParams
 * forwards it).
 *
 *  - Supervised evidence transport: a receipt carrying `sessionEvidence`
 *    (the child's bounded ledger snapshot) folds its entries into the
 *    parent's ledger at the acceptance point, so parent-level rules see
 *    work performed in the subprocess.
 */
import { TEST_USER_ID } from '@codebuff/common/old-constants'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { MemoryPlaybookSchema } from '@codebuff/common/types/memory-playbook'
import { promptSuccess, success } from '@codebuff/common/util/error'

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname } from 'node:path'
import { z } from 'zod/v4'

import * as runAgentStep from '../run-agent-step'
import {
  executeSubagent,
  extractSubagentContextParams,
} from '../tools/handlers/tool/spawn-agent-utils'
import { handleSpawnAgents } from '../tools/handlers/tool/spawn-agents'
import { buildWholeFileReadResultV1 } from './read-files-edit-state-fixtures'
import { createToolCallChunk, mockFileContext } from './test-utils'

import type { SettledSubagentResult } from '@codebuff/common/types/contracts/agent-runtime'
import type { SupervisedSpawnRequest } from '@codebuff/common/types/contracts/agent-runtime'
import type { AgentReceipt } from '@codebuff/common/types/agent-handoff'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { MemoryPlaybook } from '@codebuff/common/types/memory-playbook'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { RequestFilesFn } from '@codebuff/common/types/contracts/client'
import type {
  SessionEvidenceEntry,
  SessionEvidenceLog,
} from '../memory/session-evidence-log'

// Fixture envelope semantics mirror supervision/__fixtures__/settle-child.ts:
// the required fields of agentReceiptSchema, nothing else.
const OK_RECEIPT: AgentReceipt = {
  schemaVersion: 1,
  receiptId: 'sup-fixture-receipt',
  taskId: 'sup-fixture-task',
  role: 'specialist',
  agentId: 'sup-fixture-agent',
  status: 'completed',
  outcome: 'ok',
  changedFiles: [],
  requirementsAddressed: [],
  acceptanceCriteriaAddressed: [],
  findingsAddressed: [],
  evidence: [],
  assumptions: [],
  unresolved: [],
  requestedValidation: [],
  artifacts: [],
  errors: [],
}

const FAILED_RECEIPT: AgentReceipt = {
  ...OK_RECEIPT,
  receiptId: 'sup-fixture-failed-receipt',
  status: 'failed',
  outcome: 'crashed',
  errors: [
    {
      code: 'unsupported-deps',
      message:
        'Supervised spawn of "thinker" cannot run: the required parent-callback deps are not serializable and the parent→child RPC bridge has not landed (P2-T8 follow-up).',
      retryable: false,
    },
  ],
}

function settledOk(receipt: AgentReceipt): SettledSubagentResult {
  return {
    outcome: 'ok',
    receipt,
    exitCode: 0,
    durationMs: 5,
    stdoutBytes: 256,
    killed: false,
    stderrTail: '',
  }
}

function settledCrash(
  stderrTail = 'child stderr tail line',
): SettledSubagentResult {
  return {
    outcome: 'crashed',
    crashReason: 'nonzero_exit',
    exitCode: 1,
    durationMs: 5,
    stdoutBytes: 0,
    killed: false,
    stderrTail,
  }
}

/**
 * A schema_invalid transport settle carrying BOTH the supervisor's
 * structured schemaError and a stderr tail — the real-world shape a
 * truncated/mid-flush stdout envelope settles as (see child-entry.ts's
 * awaited defaultWrite flush fix).
 */
function settledSchemaInvalid(): SettledSubagentResult {
  return {
    outcome: 'schema_invalid',
    schemaError: 'agentReceiptSchema: errors[0].role: Invalid enum value',
    exitCode: 0,
    durationMs: 5,
    stdoutBytes: 64,
    killed: false,
    stderrTail:
      'child-entry: re-coerced degraded schema members on 45 transported template(s)',
  }
}

function makeTemplate(
  id: string,
  spawnableAgents: string[] = [],
): AgentTemplate {
  return {
    id,
    displayName: `Mock ${id}`,
    outputMode: 'last_message' as const,
    inputSchema: {
      prompt: z.string(),
    },
    spawnerPrompt: '',
    model: '',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: [],
    spawnableAgents,
    systemPrompt: '',
    instructionsPrompt: '',
    stepPrompt: '',
  }
}

/**
 * Schema-valid playbook fixture (shape copied from
 * memory/__tests__/playbook-gate.test.ts's makePlaybook/seededCommitterPlaybook
 * helpers) — the rules a parent threads into a supervised child slice.
 */
const makePlaybook = (playbookId = 'pb-1'): MemoryPlaybook =>
  MemoryPlaybookSchema.parse({
    schemaVersion: 1,
    playbookId,
    workspaceId: 'ws-1',
    title: 'Run local CI before spawning the git committer',
    instruction: 'Run `npm run check:ci-local` and fix failures.',
    trigger: {
      tool: 'spawn_agents',
      spawnAgentType: 'git-committer',
      requireEvidence: [
        {
          kind: 'toolSucceeded',
          tool: 'run_terminal_command',
          commandPattern: '*check:ci-local*',
          withinMs: 30 * 60 * 1_000,
        },
      ],
    },
    scope: { repos: [] },
    status: 'active',
    enforcement: 'block',
    counters: {
      fired: 0,
      blocked: 0,
      compliedAfterBlock: 0,
      falsePositives: 0,
      bypassed: 0,
    },
    provenance: {
      origin: 'derived',
      recordedBy: 'test',
      sourceEventIds: [],
      metadata: {},
    },
    triggerSignature: `sig-${playbookId}`,
    createdAt: 1,
    updatedAt: 2,
  })

const parentState = {
  agentId: 'sup-parent-1',
  agentType: 'parent',
  runId: 'sup-parent-run',
  ancestorRunIds: [],
  childRunIds: [],
  messageHistory: [],
} as unknown as AgentState

const childState = {
  agentId: 'sup-child-1',
  agentType: 'thinker',
  messageHistory: [],
  ancestorRunIds: [],
} as unknown as AgentState

function buildExecuteParams(overrides: Record<string, unknown> = {}) {
  return {
    ...TEST_AGENT_RUNTIME_IMPL,
    agentState: childState,
    agentTemplate: makeTemplate('thinker'),
    parentAgentState: parentState,
    ancestorRunIds: [],
    prompt: 'Probe',
    spawnParams: undefined,
    userInputId: 'test-input',
    fingerprintId: 'test-fingerprint',
    clientSessionId: 'test-session',
    userId: TEST_USER_ID,
    parentSystemPrompt: '',
    parentTools: {},
    onResponseChunk: () => {},
    signal: new AbortController().signal,
    fileContext: mockFileContext,
    ...overrides,
  } as never
}

/**
 * The session evidence ledger is an additive AgentState field (see the
 * intersection casts inside spawn-agent-utils.ts), so the parent ledger is
 * read through the same additive cast here (mirrors
 * spawn-agents-message-history.test.ts).
 */
function parentSessionEvidenceEntries(
  state: AgentState,
): SessionEvidenceEntry[] {
  return (
    (state as AgentState & { sessionEvidenceLog?: SessionEvidenceLog })
      .sessionEvidenceLog?.entries ?? []
  )
}

describe('processSupervision flag routing (P2-T8)', () => {
  let loopSpy: ReturnType<typeof spyOn>

  afterEach(() => {
    loopSpy.mockRestore()
  })

  it('flag off (unset dep): loopAgentSteps runs in-process, no supervisedReceipt', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: options.agentState,
        output: { type: 'lastMessage', value: [] },
      }),
    )
    const result = await executeSubagent(buildExecuteParams())
    expect(loopSpy).toHaveBeenCalledTimes(1)
    expect('supervisedReceipt' in result).toBe(false)
    expect(result.output).toEqual({ type: 'lastMessage', value: [] })
  })

  it('flag explicitly false: identical to unset', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: options.agentState,
        output: { type: 'lastMessage', value: [] },
      }),
    )
    const result = await executeSubagent(
      buildExecuteParams({ processSupervision: false }),
    )
    expect(loopSpy).toHaveBeenCalledTimes(1)
    expect('supervisedReceipt' in result).toBe(false)
  })

  it('flag on without a wired seam: fails open to the in-process path with a warn', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: options.agentState,
        output: { type: 'lastMessage', value: [] },
      }),
    )
    const warnCalls: unknown[] = []
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        logger: {
          debug: () => {},
          info: () => {},
          warn: (data: unknown, msg?: string) => {
            warnCalls.push(msg)
          },
          error: () => {},
        },
      }),
    )
    expect(loopSpy).toHaveBeenCalledTimes(1)
    expect('supervisedReceipt' in result).toBe(false)
    expect(
      warnCalls.some((msg) => String(msg).includes('spawnSupervised')),
    ).toBe(true)
  })

  it('flag on with an injected seam: ok receipt routes to supervisedReceipt, loopAgentSteps untouched', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const seenRequests: SupervisedSpawnRequest[] = []
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async (request: SupervisedSpawnRequest) => {
          seenRequests.push(request)
          return settledOk(OK_RECEIPT)
        },
      }),
    )
    expect(loopSpy).not.toHaveBeenCalled()
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0].agentType).toBe('thinker')
    expect(seenRequests[0].child?.agentId).toBe('sup-child-1')
    // The request must be JSON-serializable (the default seam persists it to
    // a temp file): round-trip it.
    expect(() => JSON.stringify(seenRequests[0])).not.toThrow()
    expect(seenRequests[0].ancestorRunIds).toContain('sup-parent-run')
    expect(result.supervisedReceipt).toEqual({ ...OK_RECEIPT, supervision: { mode: 'prefer', backend: 'supervised-adapter' } })
    expect(result.output).toEqual({
      type: 'structuredOutput',
      value: { message: 'Supervised subagent thinker completed.' },
    })
  })

  for (const [label, projectRoot] of [
    ['missing', undefined],
    ['empty', ''],
  ] as const) {
    it(`refuses supervised MCP binding with a ${label} project root before spawning a child`, async () => {
      loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
        async () => {
          throw new Error('Missing MCP roots must not fall back in-process')
        },
      )
      const template = makeTemplate('thinker')
      template.mcpServers = {
        fixture: {
          type: 'http',
          url: 'https://fixture.invalid',
          params: {},
          headers: {},
        },
      }
      let spawnCalls = 0
      const chunks: Array<Record<string, unknown>> = []
      const result = await executeSubagent(
        buildExecuteParams({
          agentTemplate: template,
          fileContext: { ...mockFileContext, projectRoot },
          processSupervision: true,
          spawnSupervised: async () => {
            spawnCalls += 1
            return settledOk(OK_RECEIPT)
          },
          onResponseChunk: (chunk: unknown) => {
            chunks.push(chunk as Record<string, unknown>)
          },
        }),
      )
      expect(spawnCalls).toBe(0)
      expect(loopSpy).not.toHaveBeenCalled()
      expect(result.output).toMatchObject({
        type: 'error',
        message:
          'Subagent thinker crashed: supervised spawn prologue threw: Supervised MCP tools require a project root.',
      })
      expect(
        chunks.filter((chunk) => chunk.type === 'subagent_start'),
      ).toHaveLength(1)
      expect(
        chunks.filter((chunk) => chunk.type === 'subagent_finish'),
      ).toHaveLength(1)
      expect('supervisedReceipt' in result).toBe(false)
    })
  }

  it('flag on: a supervised receipt carrying sessionEvidence folds its entries into the parent ledger on settle', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    // The supervised child's subprocess-local ledger dies with it; the
    // receipt's sessionEvidence snapshot is the only transport for the gate
    // evidence its tools recorded. Two entries mirror what the child-side
    // serializer emits for two successful run_terminal_command calls.
    const sessionEvidence: AgentReceipt['sessionEvidence'] = [
      {
        toolName: 'run_terminal_command',
        commandText: 'bun run check:ci-local',
        atMs: 1_735_689_600_000,
      },
      {
        toolName: 'run_terminal_command',
        commandText: 'git status --short',
        atMs: 1_735_689_700_000,
      },
    ]
    const parent = getInitialSessionState(mockFileContext).mainAgentState
    await handleSpawnAgents({
      ...TEST_AGENT_RUNTIME_IMPL,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fingerprintId: 'test-fingerprint',
      fileContext: mockFileContext,
      repoId: undefined,
      repoUrl: undefined,
      previousToolCallFinished: Promise.resolve(),
      sendSubagentChunk: () => {},
      signal: new AbortController().signal,
      system: 'Test system prompt',
      tools: {},
      userId: TEST_USER_ID,
      userInputId: 'test-input',
      writeToClient: () => {},
      processSupervision: true,
      spawnSupervised: async () =>
        settledOk({ ...OK_RECEIPT, sessionEvidence }),
      agentState: parent,
      agentTemplate: makeTemplate('parent', ['thinker']),
      localAgentTemplates: { thinker: makeTemplate('thinker') },
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'sup-evidence-fold-1',
        input: { agents: [{ agent_type: 'thinker', prompt: 'Probe' }] },
      },
    } as never)
    expect(loopSpy).not.toHaveBeenCalled()
    // The acceptance-point fold (runSupervisedSubagent, immediately after
    // the receipt validates) landed the subprocess evidence on the parent's
    // ledger in order — the state-ledger settle merge alone would no-op here
    // (the parent-built child state carries no ledger), so deleting the
    // fold drops both entries and this case fails.
    expect(parentSessionEvidenceEntries(parent)).toEqual(sessionEvidence)
  })

  it('flag on: the supervised request carries the parent-resolved context window into the child slice', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const seenRequests: SupervisedSpawnRequest[] = []
    await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        resolveModelContextWindow: () => 1_000_000,
        spawnSupervised: async (request: SupervisedSpawnRequest) => {
          seenRequests.push(request)
          // A crashed settle keeps this test focused on the request shape
          // instead of the full ok-receipt settle chain.
          return settledCrash('settle outcome not asserted here')
        },
      }),
    )
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0].child?.contextWindowTokens).toBe(1_000_000)
    // The stamped window must be JSON-native: it has to survive the temp-file
    // transport round trip intact (see runSupervisedSubagent's child slice).
    expect(() => JSON.stringify(seenRequests[0])).not.toThrow()
  })

  it('flag on: the supervised request threads the child playbook rules into the child slice', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const seenRequests: SupervisedSpawnRequest[] = []
    const playbooks = [makePlaybook('pb-1'), makePlaybook('pb-2')]
    await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        agentState: {
          ...childState,
          playbookContext: playbooks,
        },
        spawnSupervised: async (request: SupervisedSpawnRequest) => {
          seenRequests.push(request)
          // A crashed settle keeps this test focused on the request shape
          // instead of the full ok-receipt settle chain.
          return settledCrash('settle outcome not asserted here')
        },
      }),
    )
    expect(seenRequests).toHaveLength(1)
    // The parent's active playbook rules ride the child slice so the child's
    // own gate/band see them after rehydration.
    expect(seenRequests[0].child?.playbookContext).toEqual(playbooks)
    // The rules must be JSON-native: they have to survive the temp-file
    // transport round trip intact (see runSupervisedSubagent's child slice).
    expect(() => JSON.stringify(seenRequests[0])).not.toThrow()
  })

  it('flag on: without playbook rules the child slice omits the playbookContext key entirely', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const seenRequests: SupervisedSpawnRequest[] = []
    await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async (request: SupervisedSpawnRequest) => {
          seenRequests.push(request)
          return settledCrash('settle outcome not asserted here')
        },
      }),
    )
    expect(seenRequests).toHaveLength(1)
    // Additive contract: a request from a parent without playbook rules stays
    // byte-identical to the pre-playbook shape — the key is absent from the
    // child slice, not present-with-undefined.
    expect(Object.hasOwn(seenRequests[0].child ?? {}, 'playbookContext')).toBe(
      false,
    )
  })

  it('flag on: crashed settle maps to the crash-envelope output with the stderr tail folded in', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async () => settledCrash('boom from child'),
      }),
    )
    expect('supervisedReceipt' in result).toBe(false)
    const output = result.output as { type: string; message: string }
    // The crash-envelope shape the settle chain classifies as outcome
    // 'crashed' → failed receipt with the stderr tail inside errors[].
    expect(output.type).toBe('error')
    expect(output.message).toContain('Subagent thinker crashed:')
    expect(output.message).toContain('boom from child')
  })

  it('flag on: a schema_invalid settle leads its message with the structured schemaError, stderr tail appended second', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async () => settledSchemaInvalid(),
      }),
    )
    expect(loopSpy).not.toHaveBeenCalled()
    expect('supervisedReceipt' in result).toBe(false)
    const output = result.output as {
      type: string
      message: string
      supervisedOutcome?: string
    }
    expect(output.type).toBe('error')
    // The parent-visible crash message LEADS with the supervisor's
    // structured schemaError (the real agentReceiptSchema failure) and
    // appends the bounded stderr tail second — previously only the stderr
    // tail was visible, which on a large-receipt flush race is just benign
    // child logging (the template re-coercion notice).
    expect(output.message).toBe(
      'Subagent thinker crashed: supervised receipt failed agentReceiptSchema (schema_invalid): agentReceiptSchema: errors[0].role: Invalid enum value | stderr: child-entry: re-coerced degraded schema members on 45 transported template(s)',
    )
    expect(output.supervisedOutcome).toBe('schema_invalid')
  })

  it('flag on: a child-declared failed receipt (unsupported-deps) is carried verbatim', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async () => settledOk(FAILED_RECEIPT),
      }),
    )
    // Honest degradation: the child's own failed receipt rides through
    // verbatim so the parent settle chain reconciles it like any failure.
    expect(result.supervisedReceipt?.receiptId).toBe(
      'sup-fixture-failed-receipt',
    )
    expect(result.supervisedReceipt?.errors[0]?.code).toBe('unsupported-deps')
    const output = result.output as { type: string; message: string }
    expect(output.type).toBe('error')
    expect(output.message).toContain('unsupported-deps')
  })

  it('flag on: a malformed envelope from the seam degrades to the crashed mapping', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async () =>
          settledOk({ nope: true } as unknown as AgentReceipt),
      }),
    )
    expect('supervisedReceipt' in result).toBe(false)
    const output = result.output as { type: string; message: string }
    expect(output.type).toBe('error')
    expect(output.message).toContain('Subagent thinker crashed:')
  })

  it('flag on: a throwing seam degrades to the structured error output without throwing', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        spawnSupervised: async () => {
          throw new Error('supervisor transport down')
        },
      }),
    )
    expect('supervisedReceipt' in result).toBe(false)
    const output = result.output as { type: string; message: string }
    expect(output.type).toBe('error')
    expect(output.message).toContain('supervised spawn seam threw')
    expect(output.message).toContain('supervisor transport down')
  })

  // Finding code-reviewer:spawn-agent-utils.ts:supervised-branch-unguarded-throw —
  // the supervised branch's runSupervisedSubagent call used to be unguarded: a
  // prologue throw (resolveModelContextWindow, or
  // serializeAgentTemplatesForTransport on a user-authored template schema)
  // propagated out of executeSubagent AFTER the subagent_start event was
  // emitted, skipping subagent_finish (started-but-never-finished subagent)
  // and failing the whole parent turn. The branch now mirrors the
  // in-process catch: finish event first, abort-only rethrow, structured
  // degrade otherwise.
  it('flag on: a throwing prologue (resolveModelContextWindow) still emits subagent_finish and degrades to the crash envelope', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const chunks: Array<Record<string, unknown>> = []
    const result = await executeSubagent(
      buildExecuteParams({
        processSupervision: true,
        resolveModelContextWindow: () => {
          throw new Error('route table unavailable')
        },
        // The prologue throw must never reach the seam: if it escaped the
        // new guard, the settle below would produce a DIFFERENT crash
        // message, failing the exact-message assertion.
        spawnSupervised: async () =>
          settledCrash('seam must not be reached when the prologue throws'),
        onResponseChunk: (chunk: unknown) => {
          chunks.push(chunk as Record<string, unknown>)
        },
      }),
    )
    expect(loopSpy).not.toHaveBeenCalled()
    expect('supervisedReceipt' in result).toBe(false)
    const output = result.output as { type: string; message: string }
    expect(output.type).toBe('error')
    expect(output.message).toBe(
      'Subagent thinker crashed: supervised spawn prologue threw: route table unavailable',
    )
    // The start event fired before the prologue; the finish event MUST pair
    // with it (started-but-never-finished was the reviewed failure mode) and
    // carry the error text.
    const startIdx = chunks.findIndex(
      (chunk) => chunk.type === 'subagent_start',
    )
    const finishIdx = chunks.findIndex(
      (chunk) => chunk.type === 'subagent_finish',
    )
    expect(startIdx).toBeGreaterThan(-1)
    expect(finishIdx).toBeGreaterThan(startIdx)
    expect(chunks[finishIdx]?.error).toBe('route table unavailable')
  })

  it('flag on: a prologue throw during genuine parent cancellation rethrows after the finish event', async () => {
    loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    const controller = new AbortController()
    controller.abort()
    const chunks: Array<Record<string, unknown>> = []
    await expect(
      executeSubagent(
        buildExecuteParams({
          processSupervision: true,
          signal: controller.signal,
          resolveModelContextWindow: () => {
            throw new Error('aborted during route resolution')
          },
          spawnSupervised: async () => settledOk(OK_RECEIPT),
          onResponseChunk: (chunk: unknown) => {
            chunks.push(chunk as Record<string, unknown>)
          },
        }),
      ),
    ).rejects.toThrow('aborted during route resolution')
    expect(loopSpy).not.toHaveBeenCalled()
    // The rethrow path must not leave a started-but-never-finished
    // subagent: the finish event fires BEFORE the cancellation rethrows.
    expect(chunks.some((chunk) => chunk.type === 'subagent_finish')).toBe(true)
  })
})

describe('P3.3 supervision at the real spawn handler', () => {
  it.each([
    ['require', false, { mode: 'require', backend: 'refused', reason: 'launcher-unavailable' }],
    ['require', true, { mode: 'require', backend: 'refused', reason: 'adapter-unverified' }],
    ['prefer', false, { mode: 'prefer', backend: 'in-process', reason: 'launcher-unavailable' }],
    ['prefer', true, { mode: 'prefer', backend: 'supervised-adapter' }],
  ] as const)('policy %s (injected adapter: %s) reports the backend actually chosen', async (policy, hasAdapter, supervision) => {
    const parent = getInitialSessionState(mockFileContext).mainAgentState
    parent.runId = 'p33-dispatch-parent'
    const child = {
      ...makeTemplate('thinker'),
      model: 'claude-3-5-sonnet-20241022',
      toolNames: ['read_files', 'end_turn'] as AgentTemplate['toolNames'],
    }
    const startAgentRun = mock(async () => 'p33-in-process-child')
    const read = mock<RequestFilesFn>(async ({ filePaths, capabilityIssuer }) =>
      buildWholeFileReadResultV1(filePaths, () => 'inert fixture contents', capabilityIssuer),
    )
    const provider = mock(async function* () {
      yield createToolCallChunk('read_files', { paths: ['fixture.txt'] })
      yield createToolCallChunk('end_turn', {})
      return promptSuccess('p33-in-process-response')
    })
    const adapter = mock(async () => settledOk({
      ...OK_RECEIPT,
      // Wire data cannot promote an injected adapter to the process backend.
      supervision: { mode: 'require', backend: 'supervised-process' },
    }))
    const events: PrintModeEvent[] = []
    const { output } = await handleSpawnAgents({
      ...TEST_AGENT_RUNTIME_IMPL,
      agentState: parent,
      agentTemplate: makeTemplate('parent', [child.id]),
      localAgentTemplates: { [child.id]: child },
      ancestorRunIds: [],
      clientSessionId: 'p33-session',
      fingerprintId: 'p33-fingerprint',
      fileContext: mockFileContext,
      repoId: undefined,
      repoUrl: undefined,
      previousToolCallFinished: Promise.resolve(),
      signal: new AbortController().signal,
      system: 'Test system prompt',
      tools: {},
      userId: TEST_USER_ID,
      userInputId: 'p33-input',
      sendAction: () => {},
      sendSubagentChunk: () => {},
      writeToClient: (chunk) => { if (typeof chunk !== 'string') events.push(chunk) },
      processSupervision: policy,
      ...(hasAdapter ? { spawnSupervised: adapter } : {}),
      startAgentRun,
      promptAiSdkStream: provider,
      requestFiles: read,
      requestOptionalFile: async () => null,
      consumeCreditsWithFallback: async () => success({ chargedToOrganization: false }),
      toolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'p33-dispatch',
        input: { agents: [{ agent_type: child.id, prompt: 'Read one inert fixture' }] },
      },
    })

    const inProcess = supervision.backend === 'in-process'
    const refused = supervision.backend === 'refused'
    expect(startAgentRun).toHaveBeenCalledTimes(inProcess ? 1 : 0)
    expect(provider).toHaveBeenCalledTimes(inProcess ? 1 : 0)
    expect(read).toHaveBeenCalledTimes(inProcess ? 1 : 0)
    expect(adapter).toHaveBeenCalledTimes(supervision.backend === 'supervised-adapter' ? 1 : 0)
    if (inProcess) expect(read.mock.calls[0]?.[0].filePaths).toEqual(['fixture.txt'])
    expect(parent.childRunIds).toEqual(inProcess ? ['p33-in-process-child'] : [])
    expect(output).toMatchObject([{ type: 'json', value: [{
      spawnIndex: 0, agentType: child.id,
      agentReceipt: { supervision, status: refused ? 'failed' : 'completed',
        ...(refused ? { runOutcome: { termination: 'failed', cause: { code: 'supervision_required' } } } : {}),
      },
    }] }])
    expect(events.filter((event) => event.type === 'subagent_start' || event.type === 'subagent_finish')).toMatchObject([
      { type: 'subagent_start', supervision, spawnToolCallId: 'p33-dispatch', spawnIndex: 0 },
      { type: 'subagent_finish', supervision, spawnToolCallId: 'p33-dispatch', spawnIndex: 0 },
    ])
  })
})

describe('extractSubagentContextParams supervision propagation (P2-T8)', () => {
  it('forwards processSupervision + spawnSupervised with the journal deps', () => {
    const spawnSupervised = async () => settledOk(OK_RECEIPT)
    const extracted = extractSubagentContextParams({
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      signal: new AbortController().signal,
      userId: TEST_USER_ID,
      processSupervision: true,
      spawnSupervised,
    } as unknown as Parameters<typeof extractSubagentContextParams>[0])
    expect(extracted.processSupervision).toBe(true)
    expect(extracted.spawnSupervised).toBe(spawnSupervised)
  })
})

// Handler-level settle-chain integration: the flag-on inline spawn must
// settle through the REAL reconcile chain with the child's receipt — no
// dangling spawns, no active leases.
describe('inline handler settle chain under supervision (P2-T8)', () => {
  it('ok receipt from the seam reconciles into the parent with no dangling spawns or leases', async () => {
    const { handleSpawnAgentInline } =
      await import('../tools/handlers/tool/spawn-agent-inline')
    // Own spy (the flag-routing describe's spy + afterEach live in that
    // describe's scope; this describe restores explicitly below).
    const inlineLoopSpy = spyOn(
      runAgentStep,
      'loopAgentSteps',
    ).mockImplementation(async () => {
      throw new Error('loopAgentSteps must not run when supervision is on')
    })
    try {
      const parent = getInitialSessionState(mockFileContext).mainAgentState
      const { output } = await handleSpawnAgentInline({
        ...TEST_AGENT_RUNTIME_IMPL,
        tools: {},
        agentState: parent,
        agentTemplate: makeTemplate('parent', ['thinker']),
        localAgentTemplates: { thinker: makeTemplate('thinker') },
        fileContext: mockFileContext,
        fingerprintId: 'test-fingerprint',
        previousToolCallFinished: Promise.resolve(),
        clientSessionId: 'test-session',
        userId: TEST_USER_ID,
        userInputId: 'test-input',
        writeToClient: () => {},
        processSupervision: true,
        spawnSupervised: async () => settledOk(OK_RECEIPT),
        toolCall: {
          toolName: 'spawn_agent_inline',
          toolCallId: 'sup-inline-1',
          input: { agent_type: 'thinker', prompt: 'Probe' },
        },
      } as never)
      expect(inlineLoopSpy).not.toHaveBeenCalled()

      // The child's validated receipt was reconciled verbatim.
      const report = (
        output as Array<{ type: string; value: Record<string, unknown> }>
      )[0].value as { agentReceipt: AgentReceipt }
      expect(report.agentReceipt.receiptId).toBe('sup-fixture-receipt')
      expect(report.agentReceipt.taskId).toBe('sup-fixture-task')

      // Same no-dangling / no-lease invariants the fault-injection suite asserts.
      const events = parent.orchestrationLedger?.events ?? []
      const finished = new Set(
        events
          .filter((event) => event.type === 'spawn_finished')
          .map((event) => event.spawnId),
      )
      const started = events.filter((event) => event.type === 'spawn_started')
      expect(started.length).toBeGreaterThan(0)
      for (const event of started) {
        expect(finished.has(event.spawnId)).toBe(true)
      }
      for (const lease of parent.workspacePathLeases ?? []) {
        expect(lease.status).not.toBe('active')
      }
    } finally {
      inlineLoopSpy.mockRestore()
    }
  })
})

// Compatibility finding
// compatibility-reviewer:serialization_and_persisted_formats:empty-runid-in-ancestor-chain:
// an unset parentAgentState.runId must never emit an empty-string runId
// ('' is not a valid runId) into a child's ancestorRunIds — neither into
// the serialized SupervisedSpawnRequest (the temp-file transport format)
// nor into the in-process loopAgentSteps call. The fallback is the parent's
// stable agentId (the same convention createAgentState and
// reconcileAgentReceiptIntoParent use).
describe('ancestorRunIds fallback for an unset parent runId', () => {
  const parentWithoutRunId = {
    agentId: 'sup-parent-no-run',
    agentType: 'parent',
    ancestorRunIds: [],
    childRunIds: [],
    messageHistory: [],
  } as unknown as AgentState

  it('supervised request falls back to the parent agentId, never an empty string', async () => {
    const seenRequests: SupervisedSpawnRequest[] = []
    await executeSubagent(
      buildExecuteParams({
        parentAgentState: parentWithoutRunId,
        processSupervision: true,
        spawnSupervised: async (request: SupervisedSpawnRequest) => {
          seenRequests.push(request)
          return settledOk(OK_RECEIPT)
        },
      }),
    )
    expect(seenRequests).toHaveLength(1)
    expect(seenRequests[0].ancestorRunIds).toEqual(['sup-parent-no-run'])
    expect(seenRequests[0].ancestorRunIds).not.toContain('')
  })

  it('in-process path falls back to the parent agentId, never an empty string', async () => {
    const loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: options.agentState,
        output: { type: 'lastMessage', value: [] },
      }),
    )
    try {
      await executeSubagent(
        buildExecuteParams({ parentAgentState: parentWithoutRunId }),
      )
      expect(loopSpy).toHaveBeenCalledTimes(1)
      const call = loopSpy.mock.calls[0][0] as unknown as {
        ancestorRunIds: string[]
      }
      expect(call.ancestorRunIds).toEqual(['sup-parent-no-run'])
      expect(call.ancestorRunIds).not.toContain('')
    } finally {
      loopSpy.mockRestore()
    }
  })
})

// Finding code-reviewer:packages/agent-runtime/src/supervision/supervised-spawn.ts:request-file-world-readable:
// the default seam persists the JSON-serialized SupervisedSpawnRequest (user
// prompt, child systemPrompt, child agent state) to disk. The request file
// must be written INSIDE the 0700 mkdtemp sandbox dir — never directly in the
// shared tmpdir — with mode 0o600, so only the owning user can read it for
// the spawn's duration. The writeFileSync spy both captures the call and
// aborts the seam before a real child process is spawned.
describe('buildDefaultSpawnSupervised request-file permissions', () => {
  it('writes the request file inside the mkdtemp sandbox with mode 0o600', async () => {
    const fs = await import('node:fs')
    const writeSpy = spyOn(fs, 'writeFileSync').mockImplementation((() => {
      throw new Error('stop before spawning a real child')
    }) as unknown as typeof writeFileSync)
    try {
      const { buildDefaultSpawnSupervised } =
        await import('../supervision/supervised-spawn')
      const seam = buildDefaultSpawnSupervised({})
      const request = {
        agentType: 'thinker',
        prompt: 'Probe',
        child: { agentId: 'child-1' },
        ancestorRunIds: [],
        clientSessionId: 'test-session',
        userInputId: 'test-input',
        fingerprintId: 'test-fingerprint',
      } as unknown as SupervisedSpawnRequest
      await expect(seam(request)).rejects.toThrow(
        'stop before spawning a real child',
      )

      expect(writeSpy).toHaveBeenCalledTimes(1)
      const [requestPath, serialized, options] = writeSpy.mock
        .calls[0] as unknown as [string, string, { mode?: number }]
      // Inside the 0700 mkdtemp sandbox dir, never the shared tmpdir root.
      expect(basename(dirname(requestPath))).toMatch(
        /^openbuff-supervised-cwd-/,
      )
      expect(dirname(dirname(requestPath))).toBe(tmpdir())
      // Owner-only read/write, regardless of the process umask.
      expect(options.mode).toBe(0o600)
      expect(serialized).toContain('thinker')
    } finally {
      writeSpy.mockRestore()
    }
  })
})

// P2-T8 pruner carve-out routing: under the SAME flag-on deps, a
// context-pruner child is DELIBERATELY in-process — its pruned history
// must land on the parent's in-memory AgentState, which a supervised
// serialized copy can never deliver (see the carve-out in
// spawn-agent-utils.ts executeSubagent). The identity check is
// agent-id-based (isContextPrunerAgentId), so the publisher-qualified +
// version-pinned spelling used here carves out exactly like a bare
// spelling. Contrast test: a non-pruner child routes to the seam under
// identical deps.
describe('context-pruner supervision carve-out routing (P2-T8)', () => {
  it('a context-pruner child runs loopAgentSteps in-process even when supervision is on', async () => {
    const loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async (options) => ({
        agentState: options.agentState,
        output: { type: 'lastMessage', value: [] },
      }),
    )
    try {
      const warnCalls: unknown[] = []
      const result = await executeSubagent(
        buildExecuteParams({
          agentTemplate: makeTemplate('acme/context-pruner@1.2.3'),
          processSupervision: true,
          spawnSupervised: async () => {
            throw new Error('supervised seam must not run for pruner children')
          },
          logger: {
            debug: () => {},
            info: () => {},
            warn: (data: unknown, msg?: string) => {
              warnCalls.push(msg)
            },
            error: () => {},
          },
        }),
      )
      expect(loopSpy).toHaveBeenCalledTimes(1)
      expect('supervisedReceipt' in result).toBe(false)
      expect(result.output).toEqual({ type: 'lastMessage', value: [] })
      // In-process pruner routing is DELIBERATE, not a misconfiguration:
      // the genuinely-unwired warn must NOT fire for a pruner child,
      // otherwise it would emit once per compaction pass.
      expect(
        warnCalls.some((msg) => String(msg).includes('spawnSupervised')),
      ).toBe(false)
    } finally {
      loopSpy.mockRestore()
    }
  })

  it('a non-pruner child still routes to the supervised seam under the same deps (contrast)', async () => {
    const loopSpy = spyOn(runAgentStep, 'loopAgentSteps').mockImplementation(
      async () => {
        throw new Error('loopAgentSteps must not run when supervision is on')
      },
    )
    try {
      const result = await executeSubagent(
        buildExecuteParams({
          agentTemplate: makeTemplate('thinker'),
          processSupervision: true,
          spawnSupervised: async () => settledOk(OK_RECEIPT),
        }),
      )
      expect(loopSpy).not.toHaveBeenCalled()
      expect('supervisedReceipt' in result).toBe(true)
      expect(result.supervisedReceipt).toEqual({ ...OK_RECEIPT, supervision: { mode: 'prefer', backend: 'supervised-adapter' } })
    } finally {
      loopSpy.mockRestore()
    }
  })
})
