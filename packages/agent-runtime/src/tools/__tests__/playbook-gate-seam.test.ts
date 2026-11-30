/**
 * Integration coverage for the executeToolCall pre-dispatch playbook gate seam
 * (tool-executor.ts). The unit tests in memory/__tests__/playbook-gate.test.ts
 * would stay green if the seam were deleted, so this file drives executeToolCall
 * end-to-end with locally stubbed dependencies and proves the seam itself: a gated
 * spawn_agents call is refused BEFORE any dispatch, the same call proceeds once
 * the required evidence is recorded on the session ledger, and a failed
 * run_terminal_command result never becomes evidence. The producer-outcome
 * cases additionally pin the Phase 4 counter seam: every warned/blocked verdict
 * reaches the onPlaybookGateOutcome dep exactly once, a throwing or rejecting
 * producer can never reach the gate's fail-open catch (so a BLOCKED call still
 * aborts), and an absent dep keeps behavior byte-identical. The comply-
 * detection cases extend the Phase 4 seam: an `allowed` verdict is
 * behavior-invisible (no chunk, no dispatch change, never a store report on
 * its own) yet lands in the per-agent-state gate history, a blocked-then-
 * satisfied arc reports exactly one 'compliedAfterBlock', a heeded warn never
 * correlates, and a repeat allowed call reports nothing more.
 */
import { describe, expect, it, mock } from 'bun:test'

import { mockFileContext, TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/fixtures/agent-runtime'
import {
  MemoryPlaybookSchema,
  computeValidationDependencyFingerprint,
} from '@codebuff/common/types/memory-playbook'
import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { promptSuccess } from '@codebuff/common/util/error'
import { jsonToolResult } from '@codebuff/common/util/messages'

import { createSessionEvidenceLog } from '../../memory/session-evidence-log'
import { bindModelSpawnCatalog, resolveModelSpawnCatalog } from '../../templates/prompts'
import { getFileProcessingValues } from '../handlers/tool/write-file'
import { getToolSet } from '../prompts'
import { executeToolCall, recordToolEvidence } from '../tool-executor'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AgentState } from '@codebuff/common/types/session-state'

import type { Logger } from '@codebuff/common/types/contracts/logger'
import type {
  MemoryPlaybook,
  PlaybookGateOutcomeEvent,
  ValidationEvidenceContext,
  ValidationReceipt,
} from '@codebuff/common/types/memory-playbook'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'

const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

/**
 * Schema-valid block-mode playbook: run local CI before spawning the git
 * committer. Parsing through MemoryPlaybookSchema keeps the fixture honest —
 * an invalid shape would make the gate fail open and the block assertion below
 * would fail.
 */
const ciPlaybook: MemoryPlaybook = MemoryPlaybookSchema.parse({
  schemaVersion: 1,
  playbookId: 'pb-seam-1',
  workspaceId: 'ws-1',
  title: 'Run local CI before spawning the git committer',
  instruction:
    'Run `bun run check:ci-local` and fix failures before committing.',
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
  triggerSignature: 'sig-seam-1',
  createdAt: 1,
  updatedAt: 2,
})

const spawnGitCommitterInput = {
  agents: [
    { agent_type: 'git-committer', prompt: 'Commit the task-owned changes' },
  ],
}

const ciSuccessOutput = () =>
  jsonToolResult({
    command: 'bun run check:ci-local',
    output: 'all checks passed',
  })

const validationPlaybook = MemoryPlaybookSchema.parse({
  ...ciPlaybook,
  trigger: {
    ...ciPlaybook.trigger,
    requireEvidence: [
      {
        kind: 'validationSucceeded',
        validationKinds: ['ci-local', 'package-checks'],
        withinMs: 10_000,
      },
    ],
  },
})
const receiptDependencies = {
  'source:file.ts': 'hash-1',
  'config:package.json': 'hash-2',
}
const validationReceipt: ValidationReceipt = {
  receiptId: 'receipt-seam',
  workspaceId: 'ws-1',
  rootRunId: 'root-seam',
  checkKind: 'ci-local',
  command: 'bun run check:ci-local',
  cwd: '/tmp/playbook-gate-seam',
  exitCode: 0,
  completedAt: 1_000,
  producer: { runId: 'validation-child', agentId: 'basher' },
  dependencyHashes: receiptDependencies,
  dependencyFingerprint:
    computeValidationDependencyFingerprint(receiptDependencies),
}
const validationEvidence: ValidationEvidenceContext = {
  workspaceId: 'ws-1',
  rootRunId: 'root-seam',
  receipts: [validationReceipt],
  currentDependencyHashes: receiptDependencies,
}

const entriesOf = (agentState: Record<string, unknown>) =>
  (agentState.sessionEvidenceLog as { entries: unknown[] }).entries

const gateHistoryEntriesOf = (agentState: Record<string, unknown>) =>
  (agentState.sessionGateHistory as { entries: unknown[] }).entries

const spawnCallId = 'playbook-gate-call'
const gitCommitterTemplate: AgentTemplate = {
  id: 'git-committer',
  displayName: 'Git committer fixture',
  model: 'claude-3-5-sonnet-20241022',
  inputSchema: {},
  outputMode: 'last_message',
  includeMessageHistory: false,
  inheritParentSystemPrompt: false,
  mcpServers: {},
  toolNames: ['end_turn'],
  spawnableAgents: [],
  systemPrompt: '',
  instructionsPrompt: '',
  stepPrompt: '',
}

/**
 * Use the published generic spawn roster for the modeled call. An allowed
 * spawn executes an inert child step so a preflight rejection cannot count
 * as a successful dispatch. No actual Git or terminal commands are run.
 */
const dispatchGatedSpawn = async (
  agentState: Partial<AgentState>,
  overrides?: {
    agentTemplateId?: string
    toolName?: 'spawn_agents' | 'run_terminal_command'
    input?: Record<string, unknown>
    clock?: { now(): number }
    getPlaybookValidationEvidence?: (
      actor: ExecutionActor,
    ) => Promise<ValidationEvidenceContext | undefined>
    classifyPlaybookTerminalActions?: (
      command: string,
    ) => Promise<readonly ('git-commit' | 'git-push' | 'git-stage')[]>
    /** Gate-mode env; defaults to block mode like the original harness. */
    clientEnv?: Record<string, string | undefined>
    /** Producer-outcome stub riding the additive AgentRuntimeDeps seam. */
    onPlaybookGateOutcome?: (
      event: PlaybookGateOutcomeEvent,
    ) => void | Promise<void>
  },
) => {
  const toolName = overrides?.toolName ?? 'spawn_agents'
  const agentTemplate: AgentTemplate = {
    ...gitCommitterTemplate,
    id: overrides?.agentTemplateId ?? 'test-agent',
    toolNames: [toolName],
    spawnableAgents: toolName === 'spawn_agents' ? [gitCommitterTemplate.id] : [],
    spawnableAgentToolMode: 'generic',
  }
  const localAgentTemplates = { [gitCommitterTemplate.id]: gitCommitterTemplate }
  const catalog = await resolveModelSpawnCatalog({
    ...TEST_AGENT_RUNTIME_IMPL,
    agentTemplates: localAgentTemplates,
    agentTemplate,
    spawnableAgents: agentTemplate.spawnableAgents,
    spawnableAgentToolMode: agentTemplate.spawnableAgentToolMode,
  })
  const tools = await getToolSet({
    toolNames: agentTemplate.toolNames,
    agentTools: {},
    spawnableAgentTypes: catalog.targets.map(({ agentType }) => agentType),
    additionalToolDefinitions: async () => ({}),
    skills: {},
  })
  bindModelSpawnCatalog(tools, catalog)

  const runtimeState = Object.assign(agentState, {
    ...getInitialAgentState(),
    ...agentState,
  })
  const chunks: PrintModeEvent[] = []
  const toolResults: ToolMessage[] = []
  const toolResultsToAddToMessageHistory: ToolMessage[] = []
  const startAgentRun = mock(async () => 'playbook-fixture-child-run')
  await executeToolCall({
    ...TEST_AGENT_RUNTIME_IMPL,
    toolName,
    toolCallId: spawnCallId,
    input: overrides?.input ?? spawnGitCommitterInput,
    runId: 'run-seam',
    ancestorRunIds: ['root-seam'],
    agentState: runtimeState,
    agentTemplate,
    localAgentTemplates,
    tools,
    logger,
    // The seam reads the gate mode from params.clientEnv, never process.env.
    clientEnv: {
      ...TEST_AGENT_RUNTIME_IMPL.clientEnv,
      ...(overrides?.clientEnv ?? { OPENBUFF_PLAYBOOK_GATE: 'block' }),
    },
    // The producer-outcome seam dep: absent (the default) reports nothing.
    onPlaybookGateOutcome: overrides?.onPlaybookGateOutcome,
    getPlaybookValidationEvidence: overrides?.getPlaybookValidationEvidence,
    classifyPlaybookTerminalActions: overrides?.classifyPlaybookTerminalActions,
    clock: overrides?.clock,
    // Once the gate allows the call, post-seam dispatch dereferences
    // fileContext.projectRoot for filesystem containment; a virtual tree keeps
    // the harness free of real filesystem paths.
    fileContext: { ...mockFileContext, projectRoot: '/tmp/playbook-gate-seam', fileTreeSource: 'virtual' },
    agentContext: {},
    agentStepId: 'playbook-fixture-step',
    clientSessionId: 'playbook-fixture-session',
    fingerprintId: 'playbook-fixture-fingerprint',
    fullResponse: '',
    prompt: undefined,
    repoId: undefined,
    repoUrl: undefined,
    system: '',
    userId: undefined,
    userInputId: 'playbook-fixture-input',
    fileProcessingState: getFileProcessingValues({}),
    previousToolCallFinished: Promise.resolve(),
    signal: new AbortController().signal,
    toolCalls: [],
    toolCallsToAddToMessageHistory: [],
    toolResults,
    toolResultsToAddToMessageHistory,
    onResponseChunk: (chunk) => { if (typeof chunk !== 'string') chunks.push(chunk) },
    requestToolCall: async () => ({ output: [] }),
    startAgentRun,
    promptAiSdkStream: async function* () {
      yield { type: 'text', text: 'Inert fixture child completed.' }
      yield { type: 'tool-call', toolName: 'end_turn', toolCallId: 'fixture-end-turn', input: {} }
      return promptSuccess('playbook-fixture-message')
    },
    sendAction: () => {},
    sendSubagentChunk: () => {},
    onCostCalculated: async () => undefined,
  })
  return { chunks, toolResults, toolResultsToAddToMessageHistory, startAgentRun }
}

function expectBlockedSpawn(result: Awaited<ReturnType<typeof dispatchGatedSpawn>>) {
  expect(result.chunks).toEqual([expect.objectContaining({ type: 'error' })])
  expect(result.startAgentRun).not.toHaveBeenCalled()
  expect(result.toolResultsToAddToMessageHistory).toEqual([])
  expect(result.toolResults).toEqual([{
    role: 'tool',
    toolName: 'spawn_agents',
    toolCallId: spawnCallId,
    sentAt: expect.any(Number),
    content: jsonToolResult([{
      spawnIndex: 0,
      agentType: 'git-committer',
      agentName: 'git-committer',
      value: {
        status: 'rejected',
        errorCode: 'spawn_playbook_blocked',
        errorMessage: 'Spawn was refused by the active playbook.',
      },
    }]),
  }])
}

function expectAllowedSpawn(result: Awaited<ReturnType<typeof dispatchGatedSpawn>>) {
  expect(result.chunks).toContainEqual(expect.objectContaining({
    type: 'tool_call',
    toolName: 'spawn_agents',
  }))
  expect(result.startAgentRun).toHaveBeenCalledTimes(1)
  expect(result.toolResults).toMatchObject([{
    toolName: 'spawn_agents',
    toolCallId: spawnCallId,
    content: [{ type: 'json', value: [{
      spawnIndex: 0,
      agentType: 'git-committer',
      agentReceipt: { status: 'completed' },
    }] }],
  }])
}

describe('executeToolCall playbook gate seam', () => {
  it('accepts reusable host receipts only, binds lookup to the acting run and invalidates changed inputs', async () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-receipts',
      playbookContext: [validationPlaybook],
    }
    const clock = { now: () => 1_500 }
    // Model-facing JSON can contain an arbitrary receipt claim. The recorder
    // treats it only as legacy tool success; it cannot attest validation.
    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'echo check:ci-local' },
      output: jsonToolResult({ output: 'passed', validationReceipt }),
      atMs: 1_000,
    } as any)
    const withoutHostReceipt = await dispatchGatedSpawn(agentState, { clock })
    expectBlockedSpawn(withoutHostReceipt)

    const actors: ExecutionActor[] = []
    const allowed = await dispatchGatedSpawn(agentState, {
      clock,
      getPlaybookValidationEvidence: async (actor) => {
        actors.push(actor)
        return validationEvidence
      },
    })
    expect(actors).toEqual([
      { runId: 'run-seam', rootRunId: 'root-seam', agentId: 'agent-receipts' },
    ])
    expectAllowedSpawn(allowed)
    expect(entriesOf(agentState)).toHaveLength(2)
    expect((entriesOf(agentState)[1] as { kind: string }).kind).toBe(
      'validationSucceeded',
    )

    const invalidated = await dispatchGatedSpawn(agentState, {
      clock,
      getPlaybookValidationEvidence: async () => ({
        ...validationEvidence,
        currentDependencyHashes: {
          ...receiptDependencies,
          'source:file.ts': 'new-hash',
        },
      }),
    })
    expectBlockedSpawn(invalidated)
  })

  it('keeps validation unsatisfied when the trusted registry is unavailable', async () => {
    const blocked = await dispatchGatedSpawn(
      { agentId: 'actor-unavailable', playbookContext: [validationPlaybook] },
      {
        getPlaybookValidationEvidence: async () => {
          throw new Error('registry unavailable')
        },
      },
    )
    expectBlockedSpawn(blocked)
  })

  it('uses the actual editor role and path focus while keeping global and unknown-path obligations', async () => {
    const scopedToCommitter = {
      ...validationPlaybook,
      scope: { repos: [], agentTypes: ['git-committer'] },
    }
    const excluded = await dispatchGatedSpawn(
      {
        agentId: 'editor-actor',
        playbookContext: [scopedToCommitter],
        playbookApplicability: { actorAgentType: 'git-committer' },
      },
      { agentTemplateId: 'editor' },
    )
    expectAllowedSpawn(excluded)
    expect(
      excluded.chunks.some((chunk) =>
        chunk.type === 'error' && chunk.message.includes('Playbook'),
      ),
    ).toBe(false)

    const scopedToPaths = {
      ...validationPlaybook,
      scope: { repos: [], glob: ['cli/**'] },
    }
    const outside = await dispatchGatedSpawn(
      {
        agentId: 'editor-paths',
        playbookContext: [scopedToPaths],
        playbookApplicability: { affectedPaths: ['sdk/file.ts'] },
      },
      { agentTemplateId: 'editor' },
    )
    expectAllowedSpawn(outside)
    const unknown = await dispatchGatedSpawn(
      { agentId: 'editor-paths', playbookContext: [scopedToPaths] },
      { agentTemplateId: 'editor' },
    )
    expectBlockedSpawn(unknown)
    const global = await dispatchGatedSpawn(
      {
        agentId: 'editor-global',
        playbookContext: [{ ...validationPlaybook, status: 'verified' }],
      },
      { agentTemplateId: 'editor' },
    )
    expectBlockedSpawn(global)
  })

  it('consumes canonical host terminal actions for wrapped and compound commands', async () => {
    const push: MemoryPlaybook = {
      ...validationPlaybook,
      trigger: {
        ...validationPlaybook.trigger,
        tool: 'run_terminal_command',
        terminalAction: 'git-push',
        spawnAgentType: undefined,
      },
    }
    const commands: string[] = []
    const command = 'git status && env git -C "repo with spaces" push'
    const blocked = await dispatchGatedSpawn(
      { agentId: 'push-actor', playbookContext: [push] },
      {
        toolName: 'run_terminal_command',
        input: { command },
        classifyPlaybookTerminalActions: async (captured) => {
          commands.push(captured)
          return ['git-push']
        },
      },
    )
    expect(commands).toEqual([command])
    expect(blocked.toolResults).toHaveLength(0)
    const echo = await dispatchGatedSpawn(
      { agentId: 'echo-actor', playbookContext: [push] },
      {
        toolName: 'run_terminal_command',
        input: { command: 'echo git push' },
        classifyPlaybookTerminalActions: async () => [],
      },
    )
    expect(echo.toolResults).toHaveLength(1)
  })

  it('refuses the gated spawn before dispatch, then allows it once the CI evidence is recorded', async () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-1',
      playbookContext: [ciPlaybook],
    }

    // Missing evidence: return a typed refusal without dispatching the child
    // or presenting an unpaired tool result to the model.
    const blocked = await dispatchGatedSpawn(agentState)
    expectBlockedSpawn(blocked)
    const error = blocked.chunks.find((chunk) => chunk.type === 'error')
    const blockedMessage = error?.message ?? ''
    expect(blockedMessage).toContain('Playbook')
    expect(blockedMessage).toContain(ciPlaybook.title)
    expect(blockedMessage).toContain('*check:ci-local*')
    expect(blockedMessage).toContain('spawn_agents')

    // Recording the real successful CI check satisfies the playbook.
    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)
    expect(entriesOf(agentState)).toHaveLength(1)

    // The SAME call now proceeds past the seam and completes the child.
    const allowed = await dispatchGatedSpawn(agentState)
    expectAllowedSpawn(allowed)
    expect(allowed.chunks.some((chunk) => chunk.type === 'error')).toBe(false)
  })

  it('records nothing for a failed run_terminal_command output', () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-2',
      sessionEvidenceLog: createSessionEvidenceLog(),
    }

    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: jsonToolResult({
        command: 'bun run check:ci-local',
        errorMessage: 'Command failed with exit code 1',
      }),
    } as any)
    expect(entriesOf(agentState)).toHaveLength(0)

    // Positive control: the same call with a successful output records exactly
    // one entry, so the zero above is the error skip, not a dead recorder.
    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)
    expect(entriesOf(agentState)).toHaveLength(1)
    expect(
      (entriesOf(agentState)[0] as { commandText?: string }).commandText,
    ).toBe('bun run check:ci-local')
  })

  it('uses an injected timestamp when recording evidence', () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-3',
      sessionEvidenceLog: createSessionEvidenceLog(),
    }

    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
      atMs: 12_345,
    } as any)

    expect((entriesOf(agentState)[0] as { atMs?: number }).atMs).toBe(12_345)
  })

  it('reports a warned outcome to the producer and still dispatches under warn mode', async () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-outcome-warn',
      playbookContext: [ciPlaybook],
    }
    const events: PlaybookGateOutcomeEvent[] = []

    const warned = await dispatchGatedSpawn(agentState, {
      // An unset gate env resolves to warn mode; a 'block' playbook only warns.
      clientEnv: {},
      onPlaybookGateOutcome: (event) => {
        events.push(event)
      },
    })

    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'warned',
      },
    ])
    // The warned verdict is advisory: the spawn still dispatched.
    expectAllowedSpawn(warned)
  })

  it('reports a blocked outcome to the producer when block mode aborts the dispatch', async () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-outcome-block',
      playbookContext: [ciPlaybook],
    }
    const events: PlaybookGateOutcomeEvent[] = []

    const blocked = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: (event) => {
        events.push(event)
      },
    })

    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'blocked',
      },
    ])
    expectBlockedSpawn(blocked)
  })

  it('isolates a synchronously throwing producer so the blocked abort still happens', async () => {
    // The hazard this seam must never allow: a throwing producer inside the
    // gate's fail-open try block would be swallowed by its catch and let a
    // BLOCKED call proceed. The reporter isolates the emission, so the
    // blocked abort stands and the tool call returns without dispatch.
    const agentState: Record<string, unknown> = {
      agentId: 'agent-outcome-throw',
      playbookContext: [ciPlaybook],
    }

    const blocked = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: () => {
        throw new Error('producer callback exploded')
      },
    })

    expectBlockedSpawn(blocked)
  })

  it('isolates a rejecting producer with no unhandled rejection and unchanged behavior', async () => {
    const agentState: Record<string, unknown> = {
      agentId: 'agent-outcome-reject',
      playbookContext: [ciPlaybook],
    }

    const blocked = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: () =>
        Promise.reject(new Error('producer callback rejected')),
    })
    // Give the rejection a microtask to propagate through the reporter's
    // .catch; an unhandled rejection would fail this test run.
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))

    expectBlockedSpawn(blocked)
  })

  it('behaves byte-identically when the producer dep is absent', async () => {
    const clock = { now: () => 1_500 }
    const withStub = await dispatchGatedSpawn(
      { agentId: 'agent-outcome-absent-a', playbookContext: [ciPlaybook] },
      { clock, onPlaybookGateOutcome: () => undefined },
    )
    const without = await dispatchGatedSpawn(
      { agentId: 'agent-outcome-absent-b', playbookContext: [ciPlaybook] },
      { clock },
    )

    expectBlockedSpawn(without)
    expect(without.chunks).toEqual(withStub.chunks)
    expect(without.toolResults).toEqual(withStub.toolResults)
  })

  it('records a satisfied playbook as an allowed verdict that is invisible to dispatch and to the store', async () => {
    // Comply-detection case (a): fresh arc with the evidence already
    // recorded, so the very first gated call yields an `allowed` verdict. It
    // must be behavior-invisible — no playbook error chunk, dispatch
    // unaffected — while landing exactly one `allowed` entry in the agent
    // state's session gate history. The `allowed` outcome itself is NEVER
    // reported to the producer (the outcome mapping's counter effect is '—'),
    // so a wired producer sees an empty events array.
    const agentState: Record<string, unknown> = {
      agentId: 'agent-comply-allowed',
      playbookContext: [ciPlaybook],
    }
    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)
    const events: PlaybookGateOutcomeEvent[] = []

    const allowed = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: (event) => {
        events.push(event)
      },
    })

    expect(events).toEqual([])
    expectAllowedSpawn(allowed)
    expect(allowed.chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(gateHistoryEntriesOf(agentState)).toHaveLength(1)
    const recorded = gateHistoryEntriesOf(agentState)[0] as {
      playbookId?: string
      triggerSignature?: string
      outcome?: string
      atMs?: number
    }
    expect(recorded.playbookId).toBe(ciPlaybook.playbookId)
    expect(recorded.triggerSignature).toBe(ciPlaybook.triggerSignature)
    expect(recorded.outcome).toBe('allowed')
    expect(typeof recorded.atMs).toBe('number')
  })

  it('reports exactly one compliedAfterBlock when a blocked call is later satisfied in-session', async () => {
    // Comply-detection case (b): blocked(sig) at t1 under block mode, the
    // required evidence recorded, then the SAME call at t2. The t2 call
    // surfaces no playbook error and reports exactly ONE
    // 'compliedAfterBlock' through the same isolation seam.
    const agentState: Record<string, unknown> = {
      agentId: 'agent-comply-block-then-allowed',
      playbookContext: [ciPlaybook],
    }
    const events: PlaybookGateOutcomeEvent[] = []
    const producer = (event: PlaybookGateOutcomeEvent) => {
      events.push(event)
    }

    // t1: the harness's default env is OPENBUFF_PLAYBOOK_GATE=block and the
    // playbook enforces 'block', so the verdict is a hard block.
    const blocked = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: producer,
    })
    expectBlockedSpawn(blocked)
    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'blocked',
      },
    ])

    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)

    // t2: satisfied — no playbook error chunk, dispatch proceeds, and the
    // correlated comply report fires exactly once.
    const allowed = await dispatchGatedSpawn(agentState, {
      onPlaybookGateOutcome: producer,
    })
    expectAllowedSpawn(allowed)
    expect(allowed.chunks.some((chunk) => chunk.type === 'error')).toBe(false)
    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'blocked',
      },
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'compliedAfterBlock',
      },
    ])
    // The prior block is the correlated (compensated) entry; the allowed
    // verdict is recorded beside it.
    const historyEntries = gateHistoryEntriesOf(agentState) as Array<{
      outcome?: string
      compensated?: boolean
    }>
    expect(historyEntries).toHaveLength(2)
    expect(historyEntries[0]?.outcome).toBe('blocked')
    expect(historyEntries[0]?.compensated).toBe(true)
    expect(historyEntries[1]?.outcome).toBe('allowed')
  })

  it('never reports compliedAfterBlock for a heeded warn', async () => {
    // Comply-detection case (c), the design-doc invariant:
    // 'compliedAfterBlock' correlates ONLY against a prior 'blocked' — NEVER
    // a 'warned'. A warned-then-allowed arc must report the warn and nothing
    // more; polluting the after-block counter would destroy the one strong
    // effectiveness signal.
    const agentState: Record<string, unknown> = {
      agentId: 'agent-comply-warn-then-allowed',
      playbookContext: [ciPlaybook],
    }
    const events: PlaybookGateOutcomeEvent[] = []
    const producer = (event: PlaybookGateOutcomeEvent) => {
      events.push(event)
    }

    // t1: an unset gate env resolves to warn mode, so the 'block' playbook
    // downgrades to a warning and the spawn still dispatches.
    const warned = await dispatchGatedSpawn(agentState, {
      clientEnv: {},
      onPlaybookGateOutcome: producer,
    })
    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'warned',
      },
    ])
    expect(warned.chunks.some((chunk) => chunk.type === 'tool_call')).toBe(true)

    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)

    // t2: satisfied under warn mode yields the allowed verdict, but the only
    // prior outcome for the signature is a WARN — no compliedAfterBlock may
    // ever fire.
    await dispatchGatedSpawn(agentState, {
      clientEnv: {},
      onPlaybookGateOutcome: producer,
    })
    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'warned',
      },
    ])
  })

  it('does not report a second compliedAfterBlock on a repeat allowed call', async () => {
    // Comply-detection case (d): once per prior block. After the
    // block→comply arc reports once, a repeat satisfied call must report
    // nothing more — the blocked entry is already compensated.
    const agentState: Record<string, unknown> = {
      agentId: 'agent-comply-once-per-block',
      playbookContext: [ciPlaybook],
    }
    const events: PlaybookGateOutcomeEvent[] = []
    const producer = (event: PlaybookGateOutcomeEvent) => {
      events.push(event)
    }

    await dispatchGatedSpawn(agentState, { onPlaybookGateOutcome: producer })
    recordToolEvidence({
      agentState,
      toolName: 'run_terminal_command',
      input: { command: 'bun run check:ci-local' },
      output: ciSuccessOutput(),
    } as any)
    await dispatchGatedSpawn(agentState, { onPlaybookGateOutcome: producer })
    expect(
      events.filter((event) => event.outcome === 'compliedAfterBlock'),
    ).toHaveLength(1)

    // t3: the same satisfied call again — no second comply report, and the
    // allowed verdict itself is still never a store event.
    await dispatchGatedSpawn(agentState, { onPlaybookGateOutcome: producer })
    expect(
      events.filter((event) => event.outcome === 'compliedAfterBlock'),
    ).toHaveLength(1)
    expect(events).toEqual([
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'blocked',
      },
      {
        playbookId: ciPlaybook.playbookId,
        triggerSignature: ciPlaybook.triggerSignature,
        outcome: 'compliedAfterBlock',
      },
    ])
    const historyEntries = gateHistoryEntriesOf(agentState) as Array<{
      outcome?: string
      compensated?: boolean
    }>
    expect(historyEntries).toHaveLength(3)
    expect(historyEntries[0]?.outcome).toBe('blocked')
    expect(historyEntries[0]?.compensated).toBe(true)
  })
})
