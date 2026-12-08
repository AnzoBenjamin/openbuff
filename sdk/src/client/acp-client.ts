import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { connect } from 'node:net'
import type { Socket } from 'node:net'
import { Readable, Writable } from 'node:stream'

import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
} from '@agentclientprotocol/sdk'
import type {
  Client,
  SessionNotification,
  SessionUpdate,
  StopReason,
  Stream,
} from '@agentclientprotocol/sdk'

import type { ClientBackend } from './backend'
import { ACTIVITY_METHOD, CANCEL_ACTIVITY_WAIT, servedActivityReplySchema, type ServedActivityReply, type ServedActivityRequest } from '@codebuff/common/types/served-activity'
import {
  CANCEL_WORKSPACE_JOBS_WAIT, WORKSPACE_JOBS_METHOD, WORKSPACE_JOBS_VERSION, WORKSPACE_JOB_ORIGINS_VERSION,
  WORKSPACE_JOBS_CAPABILITIES_VERSION, projectWorkspaceJobsReply, workspaceJobsReplyFeatures,
  servedJobsReplySchema, servedJobsRequestSchema, type ServedJobsReply, type ServedJobsRequest,
} from '@codebuff/common/types/served-jobs'
import type { CoordinationControl, CoordinationControlReply } from '@codebuff/common/types/agent-coordination'
import {
  COORDINATION_CANCEL_WAIT, COORDINATION_TASKS_INIT_META, COORDINATION_METHOD,
  COORDINATION_SESSION_PREFIX, coordinationReplySchema, coordinationTaskIdSchema,
  coordinationTaskPromptMeta, offersCoordination, offersCoordinationTasks, ownerProofMeta, readOwnerProof,
} from '../services/acp/coordination'
import type { OpenbuffClientOptions, RunOptions } from '../run'
import {
  offersProviderTelemetry,
  providerCostUsdSchema,
  providerTelemetryNotificationSchema,
  PROVIDER_TELEMETRY_NOTIFICATION,
  PROVIDER_TELEMETRY_OFFER,
} from '../services/acp/provider-telemetry'
import type { RunState } from '../run-state'
import { CONVERSATION_STATUS_METHOD, CONVERSATION_STATUS_VERSION, servedConversationStatusSchema, type ServedConversationStatus } from '@codebuff/common/types/served-conversation'
import { projectRunOutcomes } from '../run-state'
import {
  actionOutcomeSchema,
  runOutcomeSchema,
  taskAcceptanceSchema,
} from '@codebuff/common/types/run-outcome'
import type {
  ActionOutcome,
  RunOutcome,
  TaskAcceptance,
} from '@codebuff/common/types/run-outcome'
import { OPENBUFF_ACP_NS, receiptEnvelopeV1Schema } from '@codebuff/common/protocol/acp-ext-v1'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { JSONValue } from '@codebuff/common/types/json'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import {
  browserToolFailure,
  browserToolForAgentType,
  isBrowserEvidenceTool,
  projectBrowserOutputFromWire,
  readBrowserEvidenceFromWire,
} from '../serve/event-bridge'
import type { BrowserSpawnCard } from '../serve/event-bridge'

/** Handle the host calls {@link AcpRemoteBackend.run} with; kept alive across detach/reattach. Exported for tests. */
export type ActiveRun = {
  options: RunOptions & OpenbuffClientOptions
  /** Text deltas accumulated for the turn's `lastMessage` output fallback. */
  text: string
  /** Aggregate cost observed from `usage_update` payloads for the finish event. */
  totalCost: number
  /** toolCallId → toolName, so tool_call_update can recover a tool result's name. */
  toolNames: Map<string, string>
  /** toolCallId → last observed status, so a pending card becomes tool_start first. */
  statuses: Map<string, string>
  /** Browser children announced on this turn, keyed by agent (spawns can share a card). */
  browserSpawns?: Map<string, BrowserSpawnCard>
  runOutcome?: RunOutcome
  taskAcceptance?: TaskAcceptance
  actionOutcomes?: ActionOutcome[]
}

type ActivePrompt = ActiveRun & {
  binding?: { connection: ClientSideConnection; sessionId: string }
}

function outcomeFields(
  value: unknown,
): Pick<RunState, 'runOutcome' | 'taskAcceptance' | 'actionOutcomes'> {
  if (!isRecord(value)) return {}
  const outcome = runOutcomeSchema.safeParse(value.runOutcome)
  const acceptance = taskAcceptanceSchema.safeParse(value.taskAcceptance)
  const actions = actionOutcomeSchema.array().safeParse(value.actionOutcomes)
  return {
    ...(outcome.success ? { runOutcome: outcome.data } : {}),
    ...(acceptance.success ? { taskAcceptance: acceptance.data } : {}),
    ...(actions.success ? { actionOutcomes: actions.data } : {}),
  }
}

function scopedMetadata(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) && isRecord(value['openbuff.dev'])
    ? value['openbuff.dev']
    : undefined
}

function browserSpawnFromMeta(
  toolCallId: string,
  meta: Record<string, unknown> | undefined,
) {
  const agent = meta?.agent
  if (!isRecord(agent) || typeof agent.agentId !== 'string' ||
      typeof agent.agentType !== 'string' || !browserToolForAgentType(agent.agentType) ||
      typeof agent.displayName !== 'string' || typeof agent.onlyChild !== 'boolean') return undefined
  return {
    spawnToolCallId: toolCallId,
    agentId: agent.agentId,
    agentType: agent.agentType,
    displayName: agent.displayName,
    onlyChild: agent.onlyChild,
    ...(typeof agent.parentAgentId === 'string' ? { parentAgentId: agent.parentAgentId } : {}),
    ...(typeof agent.spawnIndex === 'number' && Number.isSafeInteger(agent.spawnIndex) && agent.spawnIndex >= 0
      ? { spawnIndex: agent.spawnIndex } : {}),
  }
}

function browserChildFromMeta(run: ActiveRun, value: unknown, toolName: string) {
  if (!isRecord(value) || typeof value.agentId !== 'string') return undefined
  const spawn = run.browserSpawns?.get(value.agentId)
  if (spawn?.spawnToolCallId === value.spawnToolCallId && spawn &&
      spawn.parentAgentId === value.parentAgentId && spawn.agentType === value.agentType &&
      browserToolForAgentType(spawn.agentType) === toolName) {
    return { agentId: spawn.agentId, parentAgentId: spawn.parentAgentId ?? spawn.agentId }
  }
  return undefined
}

function mergeActions(
  left: ActionOutcome[] = [],
  right: ActionOutcome[] = [],
): ActionOutcome[] {
  const retained = new Map(left.map((action) => [action.attemptId, action]))
  for (const action of right)
    if (!retained.has(action.attemptId)) retained.set(action.attemptId, action)
  return [...retained.values()]
}

/** JSON-RPC error surface we read the `openbuff.dev` message out of. */
type RpcErrorLike = {
  code?: unknown
  message?: unknown
  data?: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRpcErrorLike(error: unknown): error is RpcErrorLike {
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as RpcErrorLike).code === 'number'
  )
}

/**
 * Extracts the terminal error message the serve bridge attaches at
 * `data["openbuff.dev"].message` (printModeErrorToRpcError, §4.2), falling
 * back to the generic JSON-RPC message.
 */
function rpcErrorMessage(error: unknown): string {
  if (isRpcErrorLike(error)) {
    const data = error.data
    if (isRecord(data)) {
      const scoped = data['openbuff.dev']
      if (isRecord(scoped) && typeof scoped.message === 'string') {
        return scoped.message
      }
    }
    if (typeof error.message === 'string') return error.message
  }
  return error instanceof Error ? error.message : String(error)
}

/** The `content[]` texts of a tool_call_update, joined into one result blob. */
function toolCallUpdateContentText(update: Record<string, unknown>): string {
  const content = update.content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    // ACP `tool_call_update` content items are wrapped ToolCallContent:
    // `{ type: 'content', content: <ContentBlock> }` — the ContentBlock
    // carries the actual `{ type: 'text', text }`. (The unwrapped
    // `{ type: 'text' }` form is not a valid tool_call_update item.)
    if (isRecord(part)) {
      const inner = part.type === 'content' ? part.content : part
      if (
        isRecord(inner) &&
        inner.type === 'text' &&
        typeof inner.text === 'string'
      ) {
        texts.push(inner.text)
      }
    }
  }
  return texts.join('\n')
}

/**
 * Maps one ACP `session/update` payload back onto zero or more
 * `PrintModeEvent`-shaped events (the inverse of the serve bridge's §4.2
 * printModeToSessionUpdates). Covers every variant the TUI consumes: text
 * chunks (`agent_message_chunk`), reasoning (`agent_thought_chunk`), tool
 * cards (`tool_call`/`tool_call_update`), errors (surfaced as prompt
 * rejections, not updates), and `usage_update` cost → `finish`.
 *
 * The mapping is best-effort: payloads that carry no forwardable state (plan,
 * current_mode_update, other sessions' notifications) emit nothing.
 */
export function acpSessionUpdateToPrintModeEvents(
  update: SessionUpdate,
  run: ActiveRun,
): PrintModeEvent[] {
  if (!isRecord(update)) return []
  const events: PrintModeEvent[] = []
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const content = (update as { content?: unknown }).content
      if (
        isRecord(content) &&
        content.type === 'text' &&
        typeof content.text === 'string'
      ) {
        run.text += content.text
        events.push({ type: 'text', text: content.text })
      }
      break
    }
    case 'agent_thought_chunk': {
      const content = (update as { content?: unknown }).content
      if (
        isRecord(content) &&
        content.type === 'text' &&
        typeof content.text === 'string'
      ) {
        events.push({
          type: 'reasoning_delta',
          text: content.text,
          runId: '',
          ancestorRunIds: [],
        })
      }
      break
    }
    case 'tool_call': {
      const toolCallId = (update as { toolCallId?: unknown }).toolCallId
      if (typeof toolCallId !== 'string') break
      const title = (update as { title?: unknown }).title
      const rawInput = (update as { rawInput?: unknown }).rawInput
      const meta = scopedMetadata(update._meta)
      const spawn = browserSpawnFromMeta(toolCallId, meta)
      if (spawn) {
        if (!run.browserSpawns) run.browserSpawns = new Map()
        run.browserSpawns.set(spawn.agentId, spawn)
        events.push({ type: 'subagent_start', ...spawn })
        break
      }
      // The serve bridge maps toolName onto the ACP `title` field (the
      // schema's `name` is optional and the bridge does not set it), so the
      // reverse mapping recovers the tool name from `title`.
      const toolName = typeof title === 'string' ? title : 'unknown'
      const browserChild = browserChildFromMeta(run, meta?.browserChild, toolName)
      if (meta?.browserChild !== undefined && !browserChild) break
      run.toolNames.set(toolCallId, toolName)
      run.statuses.set(toolCallId, 'pending')
      events.push({
        type: 'tool_call',
        toolCallId,
        toolName,
        input: isRecord(rawInput) ? rawInput : {},
        ...browserChild,
      })
      break
    }
    case 'tool_call_update': {
      const toolCallId = (update as { toolCallId?: unknown }).toolCallId
      if (typeof toolCallId !== 'string') break
      const status = (update as { status?: unknown }).status
      const toolName = run.toolNames.get(toolCallId) ?? 'unknown'
      if (status === 'in_progress') {
        // A pending card now running maps to the tool_start edge.
        if (run.statuses.get(toolCallId) === 'pending') {
          events.push({ type: 'tool_start', toolCallId })
        }
        run.statuses.set(toolCallId, 'in_progress')
        break
      }
      if (status === 'completed' || status === 'failed') {
        const meta = scopedMetadata(update._meta)
        const spawn = browserSpawnFromMeta(toolCallId, meta)
        if (spawn && run.browserSpawns?.get(spawn.agentId)?.spawnToolCallId === toolCallId) {
          run.browserSpawns.delete(spawn.agentId)
          events.push({
            type: 'subagent_finish', ...spawn, ...outcomeFields(meta?.agent),
            ...(status === 'failed' ? { error: 'Remote browser agent failed.' } : {}),
          })
          break
        }
        const browserChild = browserChildFromMeta(run, meta?.browserChild, toolName)
        if (meta?.browserChild !== undefined && !browserChild) break
        const text = toolCallUpdateContentText(
          update as Record<string, unknown>,
        )
        const action = actionOutcomeSchema.safeParse(meta?.actionOutcome)
        const receipt = receiptEnvelopeV1Schema.safeParse(meta?.receipt)
        let output: ToolResultOutput[]
        if (receipt.success) {
          output = [{ type: 'json', value: receipt.data.mutation }]
        } else {
          try {
            const values = text
              .split('\n')
              .filter((line) => line.trim())
              .map((line) => JSON.parse(line) as JSONValue)
            output = values.length
              ? values.map((value) => ({ type: 'json' as const, value }))
              : [
                  {
                    type: 'json',
                    value:
                      status === 'failed'
                        ? { errorMessage: text || 'Remote tool failed.' }
                        : { message: text },
                  },
                ]
          } catch {
            output = [
              {
                type: 'json',
                value:
                  status === 'failed'
                    ? { errorMessage: text || 'Remote tool failed.' }
                    : { message: text },
              },
            ]
          }
        }
        const isBrowserTool = isBrowserEvidenceTool(toolName) && !receipt.success
        const browserEvidence = isBrowserTool
          ? readBrowserEvidenceFromWire(meta?.browserEvidence, update.content)
          : []
        const malformedEvidence = meta?.browserEvidence !== undefined &&
          (!Array.isArray(meta.browserEvidence) || meta.browserEvidence.length !== browserEvidence.length)
        const unavailableEvidence = browserEvidence.find((item) => item.status === 'unavailable')
        if (isBrowserTool) {
          output = projectBrowserOutputFromWire(output, browserEvidence, malformedEvidence || unavailableEvidence !== undefined)
        }
        const browserFailure = isBrowserTool
          ? unavailableEvidence?.reason ??
            (malformedEvidence ? 'Invalid browser evidence receipt on the ACP wire.' : undefined) ??
            output.flatMap((part) => (part.type === 'json' ? browserToolFailure(part.value) ?? [] : []))[0]
          : undefined
        const failed = status === 'failed' || browserFailure !== undefined
        const failureMessage = browserFailure ?? (text || 'Remote tool failed.')
        run.statuses.set(toolCallId, failed ? 'failed' : 'completed')
        const transportedAction = action.success
          ? failed && action.data.outcome === 'succeeded'
            ? {
                ...action.data,
                outcome: 'failed' as const,
                cause: {
                  code: 'remote_tool_failed',
                  message: failureMessage,
                },
              }
            : action.data
          : undefined
        if (transportedAction)
          run.actionOutcomes = mergeActions(run.actionOutcomes, [
            transportedAction,
          ])
        // A failed transport status survives even when its text is valid JSON.
        if (
          failed &&
          (!action.success || action.data.outcome === 'succeeded') &&
          !output.some(
            (part) =>
              part.type === 'json' &&
              isRecord(part.value) &&
              typeof part.value.errorMessage === 'string',
          )
        ) {
          output.push({
            type: 'json',
            value: { errorMessage: failureMessage },
          })
        }
        events.push({
          type: 'tool_result',
          toolCallId,
          toolName,
          output,
          ...browserChild,
          ...(browserEvidence.length ? { browserEvidence } : {}),
          ...(transportedAction ? { actionOutcome: transportedAction } : {}),
        })
      }
      break
    }
    case 'usage_update': {
      const cost = (update as { cost?: unknown }).cost
      if (isRecord(cost) && typeof cost.amount === 'number' &&
          Number.isFinite(cost.amount) && cost.amount >= 0 &&
          (cost.currency === undefined || cost.currency === 'USD')) {
        // Unnegotiated Openbuff peers historically transported cents here.
        run.totalCost += cost.amount
      }
      const outcomes = outcomeFields(
        scopedMetadata((update as Record<string, unknown>)._meta),
      )
      if (outcomes.runOutcome) run.runOutcome = outcomes.runOutcome
      if (outcomes.taskAcceptance) run.taskAcceptance = outcomes.taskAcceptance
      if (outcomes.actionOutcomes)
        run.actionOutcomes = mergeActions(
          run.actionOutcomes,
          outcomes.actionOutcomes,
        )
      break
    }
    default:
      // plan / current_mode_update / available_commands_update / ... carry no
      // PrintModeEvent the TUI consumes from a remote turn.
      break
  }
  return events
}

function awaitAcp<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    const finish = () => signal.removeEventListener('abort', abort)
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return operation()
    }).then((value) => { finish(); resolve(value) }, (error) => { finish(); reject(error) })
  })
}

/** Writes the SEC-4 auth line as the socket's FIRST bytes. */
function authenticateSocket(socket: Socket, token: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: unknown) => {
      signal.removeEventListener('abort', onAbort)
      socket.off('connect', onConnect)
      socket.off('close', onClose)
      socket.off('error', finish)
      if (error) reject(error)
      else resolve()
    }
    const onAbort = () => finish(signal.reason)
    const onClose = () => finish(new Error('ACP connection closed during socket authentication'))
    const onConnect = () => socket.write(
      `${JSON.stringify({ type: 'openbuff.serve.auth', token })}\n`,
      finish,
    )
    socket.once('error', finish)
    socket.once('close', onClose)
    socket.once('connect', onConnect)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

type SessionSetup = {
  abort: AbortController
  requireSession: boolean
  jobsOnly: boolean
  recovering: boolean
  promise: Promise<ClientSideConnection>
}

/**
 * The ACP-remote client backend (P1-T3): drives a running `openbuff serve`
 * agent over ACP instead of the in-process runtime.
 *
 * Transport (unix-socket ONLY, or a spawned stdio child — never TCP):
 * - `{ kind: 'socket', socketPath, token }` connects to the SEC-4 listener
 *   and presents the token as its first line, exactly as
 *   `serveAcpOverSocket` expects.
 * - `{ kind: 'stdio', command, args? }` spawns `openbuff serve --stdio` and
 *   speaks ACP over the child's stdin/stdout.
 * - Tests may inject `{ kind: 'stream', stream }` to skip transport setup.
 *
 * Event surface: the host's `handleEvent` receives the SAME `PrintModeEvent`
 * shapes the in-process client emits — the backend maps ACP `session/update`
 * notifications back (text chunks, tool_call/tool_start/tool_result,
 * reasoning, finish, error), so a host sees an identical event stream.
 *
 * Detach/reattach: {@link detach} releases the connection WITHOUT cancelling
 * the session (the agent keeps working) and returns the live session id;
 * {@link attach} reconnects and `session/load`s it. {@link close} is
 * idempotent and releases the transport so no socket leaks.
 */
export type AcpCoordinationOwnerRecord = { sessionId: string; proof: string }
export type AcpCoordinationOwnerStore = {
  key: string
  /** A caller-selected saved identity must never fall back to session/new. */
  requireExisting?: boolean
  read(): AcpCoordinationOwnerRecord | undefined
  save(record: AcpCoordinationOwnerRecord): void
}

export class AcpRemoteBackend implements ClientBackend {
  private connection: ClientSideConnection | undefined
  private sessionId: string | undefined
  private cwd: string | undefined
  private initialized = false
  private coordinationSupported = false
  private coordinationTasksSupported = false
  private workspaceJobsSupported = false
  private jobsReplyFeatures = workspaceJobsReplyFeatures()
  private conversationStatusSupported = false
  private providerTelemetry = false
  private activeRun: ActivePrompt | undefined
  private closed = false
  /** Held across detach so reattach() can resume the same live session. */
  private detachedSessionId: string | undefined
  private sessionSetup: SessionSetup | undefined
  private ownerStoreKey?: string
  private readonly ownerProofs = new Map<string, string>()
  /** Owned stdio child (spawned by this backend), killed on close. */
  private ownedChild: ChildProcess | undefined
  /** Owned unix socket, destroyed on close. */
  private ownedSocket: Socket | undefined
  /** Lets a deadline stop the ACP reader even for a caller-supplied stream. */
  private streamInput: AbortController | undefined

  constructor(
    private readonly transport:
      | {
          kind: 'socket'
          socketPath: string
          token: string
          /** Deadline for connect, authenticate, initialize and new/load together. */
          timeoutMs?: number
          coordinationOwnerStore?: (cwd: string) => AcpCoordinationOwnerStore
        }
      | { kind: 'stdio'; command: string; args?: string[]; timeoutMs?: number }
      | { kind: 'stream'; stream: Stream; timeoutMs?: number },
  ) {}

  private async ensureConnection(signal: AbortSignal): Promise<ClientSideConnection> {
    if (this.connection) return this.connection
    const stream = await this.openStream(signal)
    signal.throwIfAborted()
    const client: Client = {
      sessionUpdate: async (params: SessionNotification) => {
        this.onSessionUpdate(connection, params)
      },
      extNotification: async (method, params) => {
        if (!this.providerTelemetry || method !== PROVIDER_TELEMETRY_NOTIFICATION) return
        const update = providerTelemetryNotificationSchema.safeParse(params)
        if (!update.success) return
        const run = this.boundRun(connection, update.data.sessionId)
        await run?.options.handleEvent?.(update.data.event)
      },
      // The serve bridge never issues these for a remote run; fail closed and
      // cheaply rather than pretending the client can service them.
      requestPermission: async () => {
        throw new Error(
          'requestPermission is not supported by the ACP-remote backend',
        )
      },
    }
    const connection = new ClientSideConnection(() => client, stream)
    this.connection = connection
    const disconnected = () => {
      if (this.connection !== connection) return
      if (this.transport.kind === 'socket') {
        this.detachedSessionId = this.sessionId ?? this.detachedSessionId
      }
      this.sessionSetup?.abort.abort(new Error('ACP connection closed during session setup'))
      this.closeConnection()
    }
    void connection.closed.then(disconnected, disconnected)
    return connection
  }

  private ensureSession(
    cwd: string,
    coordinationOnly = false,
    run?: ActivePrompt,
    jobsOnly = false,
    recovery?: { signal?: AbortSignal },
  ): Promise<ClientSideConnection> {
    if (this.closed) return Promise.reject(new Error('The ACP-remote backend is closed.'))
    recovery?.signal?.throwIfAborted()
    const ownerStore = this.transport.kind === 'socket' ? this.transport.coordinationOwnerStore : undefined
    const store = ownerStore?.(cwd)
    const switched = this.cwd !== undefined && (this.cwd !== cwd || this.ownerStoreKey !== store?.key)
    if (this.sessionSetup) {
      if (switched || recovery || this.sessionSetup.recovering) return Promise.reject(new Error('An ACP session change is in progress.'))
      this.sessionSetup.requireSession ||= !coordinationOnly
      this.sessionSetup.jobsOnly &&= jobsOnly
      return this.sessionSetup.promise.then((connection) =>
        !coordinationOnly && this.connection === connection && !this.sessionId
          ? this.ensureSession(cwd, false, run)
          : connection,
      )
    }
    if (switched && this.activeRun && this.activeRun !== run) return Promise.reject(new Error('Stop the current ACP turn before switching chats.'))
    if (recovery && (switched || this.activeRun || !store))
      return Promise.reject(new Error('The saved ACP seat is not available in this scope.'))
    const saved = recovery ? store?.read() : undefined
    const expected = saved && { sessionId: saved.sessionId, proof: saved.proof }
    const validOwner = (owner: AcpCoordinationOwnerRecord) =>
      owner.sessionId.startsWith(COORDINATION_SESSION_PREFIX) && /^[a-f0-9]{64}$/.test(owner.proof)
    if (recovery && (!expected || !validOwner(expected) ||
        (this.sessionId !== undefined && this.sessionId !== expected.sessionId) ||
        (this.detachedSessionId !== undefined && this.detachedSessionId !== expected.sessionId)))
      return Promise.reject(new Error('No saved session is available for this attachment.'))

    this.ownerStoreKey = store?.key
    this.cwd = cwd
    const abort = new AbortController()
    const signal = recovery?.signal ? AbortSignal.any([abort.signal, recovery.signal]) : abort.signal
    const timeout = setTimeout(() => abort.abort(new Error('Timed out during ACP session setup.')), this.transport.timeoutMs ?? 5_000)
    const exchange = async () => {
      if (expected) {
        this.closeConnection()
        this.detachedSessionId = expected.sessionId
        this.ownerProofs.set(expected.sessionId, expected.proof)
      } else if (switched) {
        this.detachedSessionId = undefined
        this.closeConnection()
      }
      // A saved owner is a decision to resume, not just an optimization when
      // the current listener happens to advertise coordination.
      if (!this.sessionId && !this.detachedSessionId) {
        const persisted = store?.read()
        if (persisted) {
          if (!validOwner(persisted)) throw new Error('The saved coordination owner record is invalid.')
          this.detachedSessionId = persisted.sessionId
          this.ownerProofs.set(persisted.sessionId, persisted.proof)
        }
      }
      const savedOnly = recovery !== undefined || store?.requireExisting === true
      const assertSavedOwner = (sessionId: string, proof?: string) => {
        if (!savedOnly) return
        const current = ownerStore?.(cwd)
        const record = current?.key === store?.key ? current?.read() : undefined
        if (!proof || !record || record.sessionId !== sessionId || record.proof !== proof)
          throw new Error('The saved session binding changed during recovery.')
      }
      if (savedOnly && !this.sessionId) {
        if (!this.detachedSessionId?.startsWith(COORDINATION_SESSION_PREFIX))
          throw new Error('No saved session is available for this attachment.')
        assertSavedOwner(this.detachedSessionId, this.ownerProofs.get(this.detachedSessionId))
      }
      const connection = await this.ensureConnection(signal)
      const assertConnected = () => {
        signal.throwIfAborted()
        connection.signal.throwIfAborted()
      }
      assertConnected()
      if (!this.initialized) {
        const initialized = await connection.initialize({
          protocolVersion: PROTOCOL_VERSION,
          _meta: {
            ...PROVIDER_TELEMETRY_OFFER,
            ...(this.transport.kind === 'socket' ? { [OPENBUFF_ACP_NS]: {
              ...COORDINATION_TASKS_INIT_META[OPENBUFF_ACP_NS], workspaceJobs: WORKSPACE_JOBS_VERSION,
              workspaceJobOrigins: WORKSPACE_JOB_ORIGINS_VERSION,
              workspaceJobsCapabilities: WORKSPACE_JOBS_CAPABILITIES_VERSION,
              conversationStatus: CONVERSATION_STATUS_VERSION,
            } } : {}),
          },
        })
        assertConnected()
        this.coordinationSupported = offersCoordination(initialized._meta)
        this.coordinationTasksSupported = this.transport.kind === 'socket' && offersCoordinationTasks(initialized._meta)
        const features = initialized._meta?.[OPENBUFF_ACP_NS]
        this.workspaceJobsSupported = this.coordinationSupported && isRecord(features) && features.workspaceJobs === WORKSPACE_JOBS_VERSION
        this.jobsReplyFeatures = workspaceJobsReplyFeatures(this.workspaceJobsSupported && isRecord(features) ? features : undefined)
        this.conversationStatusSupported = this.coordinationSupported && !!features && typeof features === 'object' && 'conversationStatus' in features && features.conversationStatus === CONVERSATION_STATUS_VERSION
        this.providerTelemetry = offersProviderTelemetry(initialized._meta)
        this.initialized = true
      }
      if (this.sessionId) return connection
      const detached = this.detachedSessionId
      const coordinated = detached?.startsWith(COORDINATION_SESSION_PREFIX)
      if (coordinated && !this.coordinationSupported) {
        throw new Error('Cannot resume the saved coordination session: this host did not negotiate coordination. Reconnect to the original host with its private owner store, or explicitly reset the saved owner to start fresh.')
      }
      if (!setup.requireSession && (!this.coordinationSupported || (setup.jobsOnly && !this.workspaceJobsSupported))) return connection
      if (detached) {
        const proof = this.ownerProofs.get(detached)
        if (coordinated && !proof)
          throw new Error('The coordination session possession proof is unavailable.')
        assertSavedOwner(detached, proof)
        await connection.loadSession({ sessionId: detached, cwd, mcpServers: [], ...(proof ? { _meta: ownerProofMeta(proof) } : {}) })
        assertConnected()
        assertSavedOwner(detached, proof)
        this.sessionId = detached
        this.detachedSessionId = undefined
      } else {
        if (savedOnly) throw new Error('No saved session is available for this attachment.')
        const created = await connection.newSession({ cwd, mcpServers: [] })
        assertConnected()
        const proof = readOwnerProof(created._meta)
        if (proof) {
          this.ownerProofs.set(created.sessionId, proof)
          this.detachedSessionId = created.sessionId
          store?.save({ sessionId: created.sessionId, proof })
          this.detachedSessionId = undefined
        }
        this.sessionId = created.sessionId
      }
      return connection
    }
    const setup: SessionSetup = {
      abort,
      requireSession: !coordinationOnly,
      jobsOnly,
      recovering: recovery !== undefined,
      promise: awaitAcp(exchange, signal).catch((error) => {
        this.closeConnection()
        throw error
      }).finally(() => {
        clearTimeout(timeout)
        if (this.sessionSetup === setup) this.sessionSetup = undefined
      }),
    }
    this.sessionSetup = setup
    return setup.promise
  }

  async prepareSession(options?: Pick<OpenbuffClientOptions, 'cwd'>): Promise<void> {
    if (this.closed) throw new Error('The ACP-remote backend is closed.')
    try {
      const connection = await this.ensureSession(options?.cwd ?? this.cwd ?? process.cwd())
      if (this.closed || this.connection !== connection || !this.sessionId)
        throw new Error('The ACP connection no longer owns a session.')
    } catch (error) {
      // The socket auth protocol intentionally sends no rejection detail.
      // Distinguish a closed handshake from an absent socket or a server
      // refusing session/new or session/load; never echo the supplied token.
      if (this.transport.kind === 'socket' && error instanceof Error &&
          /\b(EPIPE|ECONNRESET)\b|connection (closed|terminated)/i.test(error.message)) {
        throw new Error('The ACP connection closed before the session was ready. Check the server status and serve token.', { cause: error })
      }
      throw error
    }
  }

  async recoverSavedConversation(options?: { cwd?: string; signal?: AbortSignal }): Promise<boolean> {
    const signal = options?.signal
    signal?.throwIfAborted()
    if (this.closed || this.transport.kind !== 'socket') return false
    try {
      const connection = await this.ensureSession(options?.cwd ?? this.cwd ?? process.cwd(), false, undefined, false, { signal })
      signal?.throwIfAborted()
      return this.connection === connection && !!this.sessionId
    } catch {
      signal?.throwIfAborted()
      return false
    }
  }

  private boundCoordinationConnection(cwd: string): ClientSideConnection | undefined {
    if (this.transport.kind !== 'socket' || this.sessionSetup || this.cwd !== cwd ||
        this.ownerStoreKey !== this.transport.coordinationOwnerStore?.(cwd)?.key ||
        this.connection?.signal.aborted) return undefined
    return this.connection
  }

  async coordinate(request: CoordinationControl, options?: { cwd?: string; signal?: AbortSignal; existingOnly?: boolean }): Promise<CoordinationControlReply> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const unavailable = { status: 'unavailable' } as const
    if (this.closed || this.transport.kind !== 'socket') return unavailable
    try {
      const cwd = options?.cwd ?? this.cwd ?? process.cwd()
      const connection = options?.existingOnly ? this.boundCoordinationConnection(cwd) : await this.ensureSession(cwd, true)
      signal?.throwIfAborted()
      const sessionId = this.sessionId
      if (!connection || this.connection !== connection || !sessionId || !this.ownerProofs.has(sessionId)) return unavailable
      if (!this.coordinationTasksSupported && (request.op === 'task' ||
          (request.op === 'invite' && request.grants.includes('assign')))) return unavailable
      const cancel = () => { void connection.extMethod(COORDINATION_CANCEL_WAIT, { sessionId }).catch(() => {}) }
      if (request.op === 'wait') signal?.addEventListener('abort', cancel, { once: true })
      try {
        const result = coordinationReplySchema.safeParse(await connection.extMethod(COORDINATION_METHOD, { sessionId, request }))
        signal?.throwIfAborted()
        if (!result.success || this.connection !== connection || this.sessionId !== sessionId) return unavailable
        return result.data
      } finally {
        signal?.removeEventListener('abort', cancel)
      }
    } catch {
      signal?.throwIfAborted()
      return unavailable
    }
  }

  async activity(request: ServedActivityRequest, options?: { cwd?: string; signal?: AbortSignal; existingOnly?: boolean }): Promise<ServedActivityReply> {
    const signal = options?.signal
    signal?.throwIfAborted()
    const unavailable = { status: 'unavailable' } as const
    if (this.closed || this.transport.kind !== 'socket') return unavailable
    try {
      const cwd = options?.cwd ?? this.cwd ?? process.cwd()
      const connection = options?.existingOnly || request.op === 'steer'
        ? this.boundCoordinationConnection(cwd)
        : await this.ensureSession(cwd, true)
      signal?.throwIfAborted()
      const sessionId = this.sessionId
      if (!connection || connection !== this.connection || !sessionId || !this.ownerProofs.has(sessionId)) return unavailable
      const cancel = () => {
        if (request.op === 'wait') void connection.extMethod(CANCEL_ACTIVITY_WAIT, { sessionId, waitId: request.waitId }).catch(() => {})
      }
      if (request.op === 'wait') signal?.addEventListener('abort', cancel, { once: true })
      try {
        const raw = await connection.extMethod(ACTIVITY_METHOD, { sessionId, request })
        signal?.throwIfAborted()
        if (this.connection !== connection || this.sessionId !== sessionId) return unavailable
        const parsed = servedActivityReplySchema.safeParse(raw)
        return parsed.success ? parsed.data : unavailable
      } finally { signal?.removeEventListener('abort', cancel) }
    } catch { signal?.throwIfAborted(); return unavailable }
  }

  async conversationStatus(options?: { cwd?: string; signal?: AbortSignal }): Promise<ServedConversationStatus | undefined> {
    options?.signal?.throwIfAborted()
    if (this.closed || this.transport.kind !== 'socket' || !this.conversationStatusSupported) return undefined
    const { connection, sessionId } = this
    const cwd = options?.cwd ?? this.cwd
    const ownerStore = this.transport.coordinationOwnerStore
    const isCurrent = () => cwd === this.cwd && cwd !== undefined &&
      this.ownerStoreKey === ownerStore?.(cwd)?.key && this.connection === connection && this.sessionId === sessionId
    if (!connection || !sessionId || !this.ownerProofs.has(sessionId)) return undefined
    const deadline = AbortSignal.timeout(this.transport.timeoutMs ?? 5_000)
    const signal = options?.signal ? AbortSignal.any([options.signal, deadline]) : deadline
    try {
      if (!isCurrent()) return undefined
      const result = await awaitAcp(() => connection.extMethod(CONVERSATION_STATUS_METHOD, { sessionId }), signal)
      if (!isCurrent()) return undefined
      const parsed = servedConversationStatusSchema.safeParse(result)
      return parsed.success ? parsed.data : undefined
    } catch {
      options?.signal?.throwIfAborted()
      return undefined
    }
  }

  async jobs(request: ServedJobsRequest, options?: { cwd?: string; signal?: AbortSignal; existingOnly?: boolean }): Promise<ServedJobsReply> {
    options?.signal?.throwIfAborted()
    const unavailable = { status: 'unavailable' } as const
    const unsupported = { status: 'unsupported' } as const
    if (this.closed) return unavailable
    const transport = this.transport
    if (transport.kind !== 'socket') return unsupported
    const parsed = servedJobsRequestSchema.safeParse(request)
    if (!parsed.success) return unavailable
    request = parsed.data
    const deadline = AbortSignal.timeout(request.op === 'wait' ? 24_000 : 6_000)
    const signal = options?.signal ? AbortSignal.any([deadline, options.signal]) : deadline
    const cwd = options?.cwd ?? this.cwd ?? process.cwd()
    try {
      // Never send a previously confirmed mutation through a new owner seat.
      const connection = options?.existingOnly || request.op === 'stop'
        ? this.boundCoordinationConnection(cwd)
        : await awaitAcp(() => this.ensureSession(cwd, true, undefined, true), signal)
      signal.throwIfAborted()
      if (!connection || this.connection !== connection) return unavailable
      if (!this.workspaceJobsSupported) return unsupported
      const sessionId = this.sessionId
      if (!sessionId || !this.ownerProofs.has(sessionId)) return unavailable
      const cancel = () => {
        if (request.op === 'wait') void connection.extMethod(CANCEL_WORKSPACE_JOBS_WAIT, { sessionId, waitId: request.waitId }).catch(() => {})
      }
      if (request.op === 'wait') signal.addEventListener('abort', cancel, { once: true })
      try {
        const raw = await awaitAcp(() => connection.extMethod(WORKSPACE_JOBS_METHOD, { sessionId, request }), signal)
        signal.throwIfAborted()
        if (this.connection !== connection || this.sessionId !== sessionId) return unavailable
        const result = servedJobsReplySchema.safeParse(raw)
        return result.success ? projectWorkspaceJobsReply(result.data, this.jobsReplyFeatures) : unavailable
      } finally { signal.removeEventListener('abort', cancel) }
    } catch { options?.signal?.throwIfAborted(); return unavailable }
  }

  private async openStream(signal: AbortSignal): Promise<Stream> {
    const transport = this.transport
    if (transport.kind === 'stream') {
      const abort = new AbortController()
      this.streamInput = abort
      const readable = transport.stream.readable.pipeThrough(new TransformStream(), { signal: abort.signal })
      return { readable, writable: transport.stream.writable }
    }
    if (transport.kind === 'socket') {
      const socket = connect(transport.socketPath)
      this.ownedSocket = socket
      // The authentication handler and stream reader take turns observing errors.
      // Keep a listener installed in the short handoff and teardown windows.
      socket.on('error', () => {})
      const disconnected = () => {
        if (this.ownedSocket === socket) {
          this.sessionSetup?.abort.abort(new Error('ACP connection closed during session setup'))
        }
      }
      socket.once('end', disconnected)
      socket.once('close', disconnected)
      await authenticateSocket(socket, transport.token, signal)
      signal.throwIfAborted()
      return ndJsonStream(
        Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
      )
    }
    const child = spawn(transport.command, transport.args ?? [], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
    this.ownedChild = child
    child.once('error', (error) => {
      if (this.ownedChild === child) this.sessionSetup?.abort.abort(error)
    })
    // stdio:['pipe','pipe','inherit'] pipes stdin/stdout (the ACP wire) while
    // inheriting the parent's stderr, so a spawned `openbuff serve --stdio`
    // child's diagnostics never pollute the parent's stdout.
    if (!child.stdin || !child.stdout) {
      throw new Error(
        'Failed to open stdio pipes to the spawned openbuff serve child process.',
      )
    }
    return ndJsonStream(
      Writable.toWeb(child.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    )
  }

  private boundRun(connection: ClientSideConnection, sessionId: string): ActivePrompt | undefined {
    const run = this.activeRun
    if (this.connection === connection && this.sessionId === sessionId &&
        run?.binding?.connection === connection && run.binding.sessionId === sessionId) return run
    return undefined
  }

  private onSessionUpdate(connection: ClientSideConnection, params: SessionNotification): void {
    const run = this.boundRun(connection, params.sessionId)
    if (!run) return
    const events = acpSessionUpdateToPrintModeEvents(params.update, run)
    for (const event of events) {
      // Attached TUI clients render text from the same stream callback used
      // by in-process runs. Retain the SDK's existing typed-event channel.
      if (event.type === 'text') void run.options.handleStreamChunk?.(event.text)
      void run.options.handleEvent?.(event)
    }
  }

  private buildErrorRunState(
    message: string,
    outcomes?: Pick<
      RunState,
      'runOutcome' | 'taskAcceptance' | 'actionOutcomes'
    >,
  ): RunState {
    return projectRunOutcomes({
      sessionState: undefined,
      output: { type: 'error', message },
      ...outcomes,
    })
  }

  /**
   * Runs one prompt turn against the remote session. Lazily performs the ACP
   * handshake (initialize → session/new or session/load on reattach) and maps
   * the streamed session/update notifications onto the host's handleEvent.
   */
  async run(options: RunOptions & OpenbuffClientOptions): Promise<RunState> {
    if (options.advisoryReview !== undefined) {
      const message = 'The ACP peer cannot attest a read-only advisory review. No prompt was sent; run /review in a local session.'
      return {
        ...this.buildErrorRunState(message, {
          runOutcome: { termination: 'failed', cause: { code: 'remote_advisory_review_unavailable', message } },
        }),
        advisoryReview: { scope: options.advisoryReview, status: 'evidence_gap', reason: message },
      }
    }
    if (options.signal?.aborted) {
      return this.buildErrorRunState('Run cancelled by user.', {
        runOutcome: { termination: 'cancelled' },
      })
    }
    if (this.closed) {
      return this.buildErrorRunState('The ACP-remote backend is closed.')
    }
    const refuse = (code: string, message: string): RunState =>
      this.buildErrorRunState(message, {
        runOutcome: { termination: 'failed', cause: { code, message } },
        taskAcceptance: { status: 'unknown' },
      })
    if (options.runAuthority !== undefined) {
      return refuse('remote_plan_authority_unavailable',
        'The ACP server owns the run mode. This client cannot require or verify PLAN authority on the server; no prompt was sent.')
    }
    if (options.resumeInterruptedTurn) {
      return refuse('remote_exact_resume_unavailable',
        'The ACP-remote backend does not support exact interrupted-turn replay. Continuing a conversation starts a fresh turn.')
    }
    const content = options.content
    if ((options.params && Object.keys(options.params).length > 0) ||
        (content !== undefined && (!Array.isArray(content) ||
          content.some((part) => part?.type !== 'text' || typeof part.text !== 'string')))) {
      return refuse('remote_prompt_content_unavailable',
        'The ACP-remote backend supports plain text prompts only; it cannot send this structured input.')
    }
    // Retain the single native text-block shape for plain ACP peers. Refuse
    // rich input rather than treating required content as a fallback string.
    const explicitText = content?.map((part) => part.type === 'text' ? part.text : '').join('\n')
    const promptText = explicitText?.trim() ? explicitText : options.prompt
    if (options.outputSchema !== undefined) {
      const message =
        'The ACP-remote backend cannot negotiate a per-run output schema. Use the in-process backend or select a structured-output agent on the server.'
      return this.buildErrorRunState(message, {
        runOutcome: {
          termination: 'failed',
          cause: { code: 'remote_output_schema_unavailable', message },
        },
        taskAcceptance: { status: 'unknown' },
      })
    }
    if (options.model !== undefined) {
      const message =
        'The ACP-remote backend cannot negotiate a per-run model override. Select the model on the server or use the in-process backend.'
      return this.buildErrorRunState(message, {
        runOutcome: {
          termination: 'failed',
          cause: { code: 'remote_model_override_unavailable', message },
        },
        taskAcceptance: { status: 'unknown' },
      })
    }
    if (this.activeRun) return refuse('prompt_in_flight', 'A prompt is already running for this ACP backend.')
    // Reserve before the handshake can yield or another caller can join it.
    const runState: ActivePrompt = {
      options,
      text: '',
      totalCost: 0,
      toolNames: new Map(),
      statuses: new Map(),
      actionOutcomes: [],
    }
    this.activeRun = runState
    const signal = options.signal
    try {
      const setup = () => this.ensureSession(options.cwd ?? this.cwd ?? process.cwd(), false, runState)
      const connection = await (signal ? awaitAcp(setup, signal) : setup())
      if (signal?.aborted) {
        return this.buildErrorRunState('Run cancelled by user.', { runOutcome: { termination: 'cancelled' } })
      }
      const sessionId = this.sessionId
      if (!sessionId || this.connection !== connection || this.closed) {
        throw new Error('The ACP connection no longer owns a session.')
      }
      const taskId = options.coordinationTaskId
      if (taskId !== undefined) {
        if (!this.coordinationTasksSupported || !this.ownerProofs.has(sessionId)) {
          return refuse('remote_coordination_tasks_unavailable', 'This ACP host did not negotiate Lead assignments for the owned session. No prompt was sent.')
        }
        if (!coordinationTaskIdSchema.safeParse(taskId).success) {
          return refuse('remote_coordination_task_invalid', 'Invalid Lead assignment ID. No prompt was sent.')
        }
      }
      runState.binding = { connection, sessionId }
      const onAbort = () => {
        if (this.boundRun(connection, sessionId) === runState) {
          void connection.cancel({ sessionId }).catch(() => {})
        }
      }
      const prompt = connection.prompt({
        sessionId,
        prompt: [{ type: 'text', text: promptText }],
        ...(taskId === undefined ? {} : { _meta: coordinationTaskPromptMeta(taskId) }),
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      if (signal?.aborted) onAbort()
      const response = await prompt.finally(() => {
        signal?.removeEventListener('abort', onAbort)
        delete runState.binding
      })
      {
        const stopReason: StopReason = response.stopReason
        const finalMetadata = scopedMetadata(response._meta)
        if (this.providerTelemetry) {
          const cost = providerCostUsdSchema.safeParse(finalMetadata?.providerCost)
          if (cost.success && Number.isFinite(cost.data.amount * 100)) {
            runState.totalCost = cost.data.amount * 100
          }
        }
        const outcomes = outcomeFields(finalMetadata)
        const research = finalMetadata?.research
        const structuredResearch = options.agent === 'researcher-web' && stopReason === 'end_turn' &&
          isRecord(research) && Array.isArray(research.questions) && Array.isArray(research.sources) && Array.isArray(research.skippedQuestions)
          ? research as Record<string, JSONValue> : undefined
        const fallbackOutcome: RunOutcome =
          stopReason === 'cancelled'
            ? { termination: 'cancelled' }
            : stopReason === 'max_tokens'
              ? {
                  termination: 'budget_exhausted',
                  cause: {
                    code: 'remote_token_limit',
                    message: 'The remote run exhausted its token budget.',
                  },
                }
              : stopReason === 'max_turn_requests'
                ? {
                    termination: 'step_exhausted',
                    cause: {
                      code: 'remote_step_limit',
                      message: 'The remote run exhausted its turn limit.',
                    },
                  }
                : stopReason === 'end_turn'
                  ? { termination: 'completed' }
                  : {
                      termination: 'failed',
                      cause: {
                        code: 'remote_stop',
                        message: `The remote run stopped: ${stopReason}.`,
                      },
                    }
        const result = projectRunOutcomes({
          sessionState: undefined,
          output: structuredResearch ? { type: 'structuredOutput', value: structuredResearch } : {
            type: 'lastMessage',
            value: runState.text ? [{ type: 'text', text: runState.text }] : [],
          },
          runOutcome:
            stopReason !== 'end_turn'
              ? fallbackOutcome
              : (outcomes.runOutcome ?? runState.runOutcome ?? fallbackOutcome),
          taskAcceptance: outcomes.taskAcceptance ?? runState.taskAcceptance,
          actionOutcomes: mergeActions(
            runState.actionOutcomes,
            outcomes.actionOutcomes,
          ),
        })
        await options.handleEvent?.({
          type: 'finish',
          totalCost: runState.totalCost,
          runOutcome: result.runOutcome,
          taskAcceptance: result.taskAcceptance,
          actionOutcomes: result.actionOutcomes,
        })
        return result
      }
    } catch (error) {
      const message = rpcErrorMessage(error)
      const remote = outcomeFields(
        scopedMetadata(isRpcErrorLike(error) ? error.data : undefined),
      )
      const outcomes = {
        runOutcome:
          remote.runOutcome ??
          (options.signal?.aborted
            ? { termination: 'cancelled' as const }
            : runState.runOutcome),
        taskAcceptance: remote.taskAcceptance ?? runState.taskAcceptance,
        actionOutcomes: mergeActions(
          runState.actionOutcomes,
          remote.actionOutcomes,
        ),
      }
      const result =
        remote.runOutcome?.termination === 'completed' &&
        remote.taskAcceptance?.status === 'rejected'
          ? projectRunOutcomes({
              output: {
                type: 'lastMessage',
                value: [{ type: 'text', text: message }],
              },
              ...outcomes,
            })
          : this.buildErrorRunState(message, outcomes)
      await options.handleEvent?.({
        type: 'error',
        message,
        runOutcome: result.runOutcome,
        taskAcceptance: result.taskAcceptance,
      })
      return result
    } finally {
      if (this.activeRun === runState) this.activeRun = undefined
    }
  }

  /** The live (or last detached) ACP session id, if one exists. */
  get currentSessionId(): string | undefined {
    return this.sessionId ?? this.detachedSessionId
  }

  /**
   * Detaches from the live session WITHOUT cancelling it: the connection is
   * released (no socket leak) while the remote agent keeps working, and the
   * session id is returned so a later attach() can resume it.
   */
  async detach(): Promise<string | undefined> {
    const sessionId = this.sessionId
    if (sessionId) this.detachedSessionId = sessionId
    this.sessionSetup?.abort.abort(new Error('ACP connection closed by detach'))
    this.closeConnection()
    return sessionId
  }

  /** Reattaches to a previously detached session via `session/load`. */
  async attach(sessionId: string): Promise<void> {
    if (this.closed) {
      throw new Error('The ACP-remote backend is closed.')
    }
    await this.sessionSetup?.promise
    if (this.sessionId === sessionId) return
    if (this.sessionId) await this.detach()
    this.detachedSessionId = sessionId
    await this.ensureSession(this.cwd ?? process.cwd())
  }

  /** Tear down before waiting on any RPC: the SDK has no public close method. */
  private closeConnection(): void {
    this.connection = undefined
    this.sessionId = undefined
    this.initialized = false
    this.coordinationSupported = false
    this.coordinationTasksSupported = false
    this.workspaceJobsSupported = false
    this.jobsReplyFeatures = workspaceJobsReplyFeatures()
    this.conversationStatusSupported = false
    this.providerTelemetry = false
    const socket = this.ownedSocket
    this.ownedSocket = undefined
    socket?.destroy()
    const child = this.ownedChild
    this.ownedChild = undefined
    child?.stdin?.destroy()
    child?.stdout?.destroy()
    child?.kill()
    const input = this.streamInput
    this.streamInput = undefined
    input?.abort(new Error('ACP connection closed'))
  }

  /** Releases the transport AND any owned child process. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.sessionSetup?.abort.abort(new Error('The ACP-remote backend is closed.'))
    this.closeConnection()
  }
}
