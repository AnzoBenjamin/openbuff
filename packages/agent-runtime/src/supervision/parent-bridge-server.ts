/**
 * P2-T8b: parent-side RPC bridge server.
 *
 * Listens on a Unix socket INSIDE the spawn's 0700 mkdtemp sandbox and
 * dispatches each child request to the matching handler.
 *
 * Socket auth model: NO extra token is needed — the socket file lives in the
 * per-spawn mkdtemp directory created with mode 0700 (owner-only), so only
 * processes of the owning user (the parent and its own child) can reach it,
 * and the directory is ephemeral: it is removed with the sandbox right after
 * settle. The path itself is passed to the child via the request file, which
 * is likewise 0600 inside the same sandbox.
 *
 * Transport: node:net Unix sockets for BOTH server and client (preferred over
 * Bun.listen/Bun.connect per the design risk note — identical API in Bun and
 * Node, cross-runtime safe, no new dependency).
 *
 * Fail-closed: a malformed line or an oversized message destroys the
 * connection; an unknown/unbridged method or a busy server gets a structured
 * error reply (never a crash), a saturated fire-and-forget notify budget gets
 * 'bridge_notify_overflow', and a handler throw becomes `{ ok: false, error }`.
 * `close()` cancels any in-flight `promptAiSdkStream` iterator the handler
 * table registered for teardown (see
 * {@link SupervisedBridgeHandlerTable.cancelInFlightStreams}), kills in-flight
 * handler promises with a typed {@link BridgeClosedError} and unlinks the
 * socket file.
 *
 * P2-T8c INCREMENTAL streams: `promptAiSdkStreamStart` / `promptAiSdkStreamNext`
 * / `promptAiSdkStreamStop` bridge the prompt stream chunk-by-chunk (one chunk
 * per reply — no aggregation, none of the legacy full-collection truncation
 * budget) through a per-server registry bounded by
 * {@link MAX_CONCURRENT_BRIDGE_STREAMS}; every entry registers its teardown in
 * the SAME activeStreamCancels set, so close()'s existing
 * cancelInFlightStreams probe drains unfinished incremental streams alongside
 * the legacy collectors (no second kill path). The legacy full-collection
 * `promptAiSdkStream` handler is UNCHANGED.
 */
import { unlinkSync } from 'node:fs'
import * as net from 'node:net'

import { convertJsonSchemaToZod } from 'zod-from-json-schema'
import { z } from 'zod/v4'

import { realIdGen } from '@codebuff/common/deps/real-runtime-deps'
import { runOutcomeSchema } from '@codebuff/common/types/run-outcome'
import { authenticateReadFilesItem } from '../util/authenticated-read-source'
import { retainJournalForChild } from '../util/run-journal'
import { matchesRepositoryActor, supervisedRevalidation } from '../util/repository-visibility'
import {
  createSupervisedJournalChunkReceiver,
  readSupervisedJournalAppend,
} from './supervised-journal'
import type { JournalWriter } from '@codebuff/common/types/contracts/agent-runtime'
import type { PrepareRepositoryContextRequest, RepositoryContextPacket } from '@codebuff/common/types/contracts/repository-intelligence'
import type { ReadCapabilityIssuer } from '@codebuff/common/util/content-hash'

import {
  coerceJsonSchemaMember,
  ensureAgentTemplateZodSchemas,
  isAiSdkJsonSchemaEnvelope,
} from '@codebuff/common/templates/agent-validation'

import {
  BRIDGE_CLOSE_ID,
  BRIDGE_MAX_MESSAGE_BYTES,
  BRIDGE_MAX_STREAM_CHUNKS_BYTES,
  BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES,
  BridgeClosedError,
  createBridgeStderrLogger,
  createNdjsonLineReader,
  createStreamTruncationErrorResult,
  encodeBridgeMessage,
  findNonRoundTripSafeResultPaths,
  isBridgeDateWireMarker,
  isBridgeMethod,
  isBridgeRequest,
  isBridgeWireMarker,
  stripBridgedReadAuthority,
  bridgedReadMatchesRequest,
  type ParentValidatedReadAnchor,
  type ParentValidatedReadFilesResponse,
  type BridgedCacheDebugRequestBuilt,
  type BridgedFetchParams,
  type BridgedPromptStreamResult,
  type BridgeReply,
  type BridgeMethod,
  type Logger,
  type PromptAiSdkFn,
  type PromptAiSdkStreamFn,
  type PromptAiSdkStreamNextParams,
  type PromptAiSdkStreamNextResult,
  type PromptAiSdkStreamParams,
  type PromptAiSdkStreamStartParams,
  type PromptAiSdkStreamStartResult,
  type PromptAiSdkStreamStopParams,
  type PromptAiSdkStructuredFn,
  type SendActionFn,
  BridgedStreamRouteError,
  projectStreamRouteUpdate,
  type StreamRouteUpdate,
  type TelemetryCaptors,
  type TrackEventFn,
} from './bridge-protocol'
import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import {
  resolveMcpBridgeParams,
  type McpBridgeScope,
} from '@codebuff/common/mcp/provenance'
import type { ConsumeCreditsWithFallbackFn } from '@codebuff/common/types/contracts/billing'
import type {
  HandleStepsLogChunkFn,
  RequestFilesFn,
  RequestMcpToolDataFn,
  RequestOptionalFileFn,
  RequestToolCallFn,
  SendSubagentChunkFn,
} from '@codebuff/common/types/contracts/client'
import type {
  AddAgentStepFn,
  FetchAgentFromDatabaseFn,
  FinishAgentRunFn,
  StartAgentRunFn,
} from '@codebuff/common/types/contracts/database'
import type {
  CacheDebugUsageData,
  RequestContextTrimInfo,
  StreamChunk,
} from '@codebuff/common/types/contracts/llm'
import type { PromptResult as PromptResultType } from '@codebuff/common/util/error'

/** Bound on concurrently in-flight REQUEST handler invocations; beyond it
 * requests get a structured 'bridge_busy' error reply (fail-closed, no
 * unbounded fan-out). */
export const MAX_CONCURRENT_BRIDGE_REQUESTS = 64

/**
 * Separate bound for fire-and-forget notifications (child ids prefixed
 * `notify-`: sendAction, handleStepsLogChunk, sendSubagentChunk, trackEvent).
 * Notifications get their OWN budget so display-stream chunks can neither be
 * starved by long prompt handlers nor crowd real requests out of the shared
 * dispatcher. Beyond it a notification gets a structured
 * 'bridge_notify_overflow' error reply, which the child client logs loudly on
 * stderr — saturation is never a silent drop of the display stream.
 */
export const MAX_CONCURRENT_BRIDGE_NOTIFIES = 128

/**
 * Bounded cap on the per-server incremental stream registry
 * (`promptAiSdkStreamStart`, P2-T8c). A child that keeps starting streams
 * without consuming or stopping them cannot grow the registry past this bound:
 * an overflow start request gets the structured 'too many concurrent streams'
 * error reply (the child wrapper throws it through the generator). Registry
 * entries are removed when a stream finishes (`next` → done, which includes
 * the final PromptResult), on an explicit `promptAiSdkStreamStop` (which tears
 * the provider iterator down exactly like the legacy cancelStream), or when
 * the server's close() runs (close() drains this registry through
 * cancelInFlightStreams-style teardown). A child that never calls stop and
 * whose stream never ends must still be bounded: the cap above + forced
 * close() (the supervisor's crash/deadline path) is that bound.
 */
export const MAX_CONCURRENT_BRIDGE_STREAMS = 256

/** One entry of the incremental-stream registry (see
 * MAX_CONCURRENT_BRIDGE_STREAMS). Fields are NEVER serialized. */
export type IncrementalStreamEntry = {
  /** Provider iterator started by the start handler. */
  iterator: AsyncGenerator<StreamChunk, PromptResultType<string | null>, void>
  /** Per-stream AbortController, aborted when the stream is torn down. */
  abort: AbortController
  /** Cancel bookkeeping for the close() drain (see cancelInFlightStreams). */
  cancel: () => void
  /** Reserved-bytes slot from the design's registry shape ({ id, iterator,
   * reservedBytes }): the incremental path aggregates NOTHING (each reply is
   * one chunk, capped by BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES), so this stays 0
   * — the legacy full-collection budget never applies to these entries. */
  readonly reservedBytes: number
  /** Per-request cost captor (see makeCostCaptor in
   * buildSupervisedBridgeHandlers): records the provider cost llm.ts reports
   * while THIS stream is consumed, so the DONE reply can relay it as
   * `providerCostCents` and the child re-applies it to its own loop callback
   * (creditsUsed + BYOK telemetry). */
  cost: {
    onCostCalculated: (providerCostCents: number) => Promise<void>
    read: () => number | undefined
  }
  /** Per-request telemetry captors (see makeTelemetryCaptors in
   * buildSupervisedBridgeHandlers): records the observational prompt telemetry
   * (request-context trim + cache-debug) while THIS stream is consumed, so
   * the DONE reply can relay it as `contextTrim` /
   * `cacheDebugRequestBuilt` / `cacheDebugUsage` and the child re-applies it
   * to its loop's callbacks (observational parity with the in-process
   * path). */
  telemetry: TelemetryCaptors
  route: { take: () => StreamRouteUpdate }
}

/**
 * Handler table: a partial record keyed by the bridged method names, with
 * param shapes derived from the real dep signatures (the dispatch boundary
 * casts the JSON-parsed params once — that parse is the trust boundary).
 * The `never` param keeps RAW dep functions assignable (their specific
 * params accept never) while still allowing unknown-param wrappers.
 */
export type ParentBridgeHandlers = Partial<
  Record<BridgeMethod, (params: never) => unknown>
>

/**
 * The handler table built by {@link buildSupervisedBridgeHandlers}: the
 * bridge methods plus the per-table marker nonce (see bridge-protocol.ts's
 * collision-proof sentinel) that the supervised-spawn seam stamps into the
 * request envelope (`rpcBridgeNonce`) for the child side. Assignable to
 * {@link ParentBridgeHandlers} everywhere the plain table is accepted.
 */
export type SupervisedBridgeHandlerTable = ParentBridgeHandlers & {
  readonly bridgeNonce: string
  readonly runSteeringEnabled?: true
  readonly agentMailboxEnabled?: true
  readonly journalOwnership?: { initialRunId(): string | undefined; release(): void }
  readonly clearJournalTransfers?: () => void
  /**
   * Cancels every in-flight `promptAiSdkStream` iterator this table is
   * currently collecting: it aborts the rehydrated per-collection
   * AbortSignal (so a provider stream blocked mid-chunk stops producing
   * promptly) and invokes `iterator.return()`, which runs the generator's
   * finally blocks exactly like the consumer's early return on the
   * in-process path. `startParentBridgeServer.close()` probes for this hook
   * STRUCTURALLY and calls it BEFORE killing pending handlers — a killed
   * stream collector must not keep consuming the provider stream into an
   * unbounded array with no consumer (continued provider spend + memory
   * growth). Raw handler tables without the hook are unaffected (the probe
   * skips them).
   */
  readonly cancelInFlightStreams: () => void
}

export type ParentBridgeServer = {
  /** Resolves once the socket is listening (before the child is spawned). */
  ready: Promise<void>
  /** Idempotent. Cancels in-flight bridged promptAiSdkStream iterators (see
   * SupervisedBridgeHandlerTable.cancelInFlightStreams), kills pending
   * handlers with BridgeClosedError, destroys connections, closes + unlinks
   * the socket. */
  close: () => Promise<void>
}

/**
 * Starts the parent bridge server on `socketPath`. Dispatches each child
 * request to the matching handler; every reply is newline-delimited JSON
 * within the 16 MiB per-message cap.
 */
export function startParentBridgeServer(
  handlers: ParentBridgeHandlers,
  socketPath: string,
  onRequestActivity?: () => void,
): ParentBridgeServer {
  const logger = createBridgeStderrLogger('parent-bridge')
  const sockets = new Set<net.Socket>()
  const closedRejects = new Set<(error: BridgeClosedError) => void>()
  let inFlightCount = 0
  let inFlightNotifyCount = 0
  let closed = false
  let closePromise: Promise<void> | undefined

  const server = net.createServer((socket) => {
    sockets.add(socket)
    const readLine = createNdjsonLineReader({
      onLine: (line) => {
        handleLine(socket, line)
      },
      // Malformed/oversized framing: fail closed (destroy the connection).
      onProtocolError: (error) => {
        logger.warn(
          { error: error.message },
          'bridge protocol error; closing socket',
        )
        socket.destroy()
      },
    })
    socket.on('data', (chunk) => {
      readLine(new Uint8Array(chunk))
    })
    socket.on('error', () => {
      sockets.delete(socket)
    })
    socket.on('close', () => {
      sockets.delete(socket)
      const clearJournalTransfers = (
        handlers as Partial<SupervisedBridgeHandlerTable>
      ).clearJournalTransfers
      clearJournalTransfers?.()
    })
  })

  const reply = (socket: net.Socket, message: BridgeReply): void => {
    try {
      socket.write(encodeBridgeMessage(message))
    } catch (error) {
      // Unencodable reply (e.g. oversized result): fail closed with diagnostics.
      logger.warn(
        {
          id: message.id,
          ok: message.ok,
          error: error instanceof Error ? error.message : String(error),
        },
        'bridge reply encode failed; closing socket',
      )
      socket.destroy()
    }
  }

  const handleLine = (socket: net.Socket, line: string): void => {
    if (closed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      // Malformed line: fail closed.
      logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'bridge received malformed JSON line; closing socket',
      )
      socket.destroy()
      return
    }
    if (!isBridgeRequest(parsed)) {
      logger.warn('bridge received non-request line; closing socket')
      socket.destroy()
      return
    }
    // Every well-formed request/notification is an activity signal for the
    // supervisor's idle deadline (counted before method/budget checks so a
    // busy or unknown-method request still proves the child is alive).
    onRequestActivity?.()
    const failureReply = (message: string): void => {
      reply(socket, { id: parsed.id, ok: false, error: { message } })
    }
    if (!isBridgeMethod(parsed.method)) {
      failureReply(`unknown bridge method: ${parsed.method}`)
      return
    }
    const handler = handlers[parsed.method]
    if (!handler) {
      failureReply(`bridge method not supplied by the parent: ${parsed.method}`)
      return
    }
    // Fire-and-forget notifications (child ids prefixed `notify-`) get their
    // OWN bounded budget, separate from request/response traffic: at saturation
    // the notification gets a structured 'bridge_notify_overflow' error reply
    // (the child logs it loudly) instead of silently dropping the chunk.
    const isNotify = parsed.id.startsWith('notify-')
    if (isNotify) {
      if (inFlightNotifyCount >= MAX_CONCURRENT_BRIDGE_NOTIFIES) {
        failureReply(
          `bridge_notify_overflow: more than ${MAX_CONCURRENT_BRIDGE_NOTIFIES} concurrent fire-and-forget notifications`,
        )
        return
      }
      inFlightNotifyCount += 1
    } else if (inFlightCount >= MAX_CONCURRENT_BRIDGE_REQUESTS) {
      failureReply(
        `bridge_busy: more than ${MAX_CONCURRENT_BRIDGE_REQUESTS} concurrent bridge requests`,
      )
      return
    } else {
      inFlightCount += 1
    }
    let killPending: ((error: BridgeClosedError) => void) | undefined
    const killed = new Promise<never>((_, reject) => {
      killPending = reject
      closedRejects.add(reject)
    })
    killed.catch(() => {}) // avoid unhandled rejection when not raced
    // Invoke the handler INSIDE a try/catch: a SYNCHRONOUS throw (e.g.
    // promptAiSdkStructured's convertJsonSchemaToZod rejecting a
    // child-supplied JSON Schema before any promise exists) must become a
    // structured error reply like any async rejection — never an uncaught
    // exception escaping handleLine → the socket 'data' listener → the
    // parent (supervisor) process.
    let handlerOutcome: unknown
    try {
      handlerOutcome = handler(parsed.params as never)
    } catch (error) {
      handlerOutcome = Promise.reject(error)
    }
    void Promise.race([Promise.resolve(handlerOutcome), killed])
      .then((result) => {
        reply(socket, { id: parsed.id, ok: true, result })
      })
      .catch((error) => {
        reply(socket, {
          id: parsed.id,
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
            ...(error instanceof BridgedStreamRouteError ? error.routeUpdate : {}),
            ...(error &&
            typeof error === 'object' &&
            'code' in error &&
            error.code === 'request_spend_refused'
              ? { code: 'request_spend_refused' }
              : {}),
          },
        })
      })
      .finally(() => {
        if (isNotify) inFlightNotifyCount -= 1
        else inFlightCount -= 1
        if (killPending) closedRejects.delete(killPending)
      })
  }

  const ready = new Promise<void>((resolve, reject) => {
    server.once('error', (error) => {
      reject(
        error instanceof Error
          ? error
          : new Error(`parent bridge server failed: ${String(error)}`),
      )
    })
    server.once('listening', () => {
      resolve()
    })
    server.listen(socketPath)
  })

  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    closed = true
    // Cancel in-flight promptAiSdkStream iterators BEFORE killing the pending
    // handler promises (compatibility-reviewer:
    // stream-iterator-not-cancelled-on-bridge-close): the killed collector
    // must stop consuming the provider stream instead of buffering chunks
    // with no consumer. Raw handler tables without the hook skip this no-op.
    const cancelInFlightStreams = (
      handlers as Partial<SupervisedBridgeHandlerTable>
    ).cancelInFlightStreams
    if (typeof cancelInFlightStreams === 'function') cancelInFlightStreams()
    const closeError = new BridgeClosedError('parent bridge server closed')
    for (const reject of closedRejects) reject(closeError)
    closedRejects.clear()
    // Fail the child side closed deterministically: this final close-notification
    // reply lets a connected client settle its pending (and subsequent) calls
    // with a typed BridgeClosedError even where the idle socket's 'close' event
    // is slow to propagate. Sent ONLY here in close(), never on handler errors
    // (those get their own per-request error replies).
    const closeNotification = encodeBridgeMessage({
      id: BRIDGE_CLOSE_ID,
      ok: false,
      error: { message: 'bridge closed by parent' },
    })
    for (const socket of sockets) {
      try {
        socket.write(closeNotification)
      } catch {
        // Already-dead socket: the destroy below is the fail-closed path.
      }
      socket.destroy()
    }
    sockets.clear()
    try {
      unlinkSync(socketPath)
    } catch {
      // Socket file already gone (or never created).
    }
    closePromise = new Promise<void>((resolve) => {
      try {
        // Destroyed sockets end promptly; the callback fires once all do.
        server.close(() => {
          resolve()
        })
      } catch {
        // Server was never listening (ready already rejected).
        resolve()
      }
    })
    return closePromise
  }

  return { ready, close }
}

// ── Handler-table builder (rehydration of sanitized wire params) ──────────

/**
 * The deps the SDK impl seam supplies for the supervised-child bridge. The
 * builder wraps each raw dep so the JSON-sanitized wire params are rehydrated
 * into the live shapes the real deps expect.
 */
export type SupervisedBridgeHandlerDeps = {
  receiveRunSteering?: import('@codebuff/common/types/contracts/agent-runtime').ReceiveRunSteering
  agentMailbox?: import('@codebuff/common/types/agent-coordination').AgentMailboxFn
  resolveMemoryAuthority?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['resolveMemoryAuthority']
  readContextArchiveBodyPage?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['readContextArchiveBodyPage']
  searchContextArchive?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['searchContextArchive']
  prepareRepositoryContext?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['prepareRepositoryContext']
  classifyPlaybookTerminalActions?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['classifyPlaybookTerminalActions']
  getPlaybookValidationEvidence?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['getPlaybookValidationEvidence']
  synchronizeWorkspace?: import('@codebuff/common/types/contracts/client').SynchronizeWorkspace
  authorizeToolRead?: import('@codebuff/common/types/contracts/client').AuthorizeToolRead
  onExecutionActionStart?: import('@codebuff/common/types/contracts/client').OnExecutionActionStart
  onNativeToolObservation?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['onNativeToolObservation']
  promptAiSdkStream: PromptAiSdkStreamFn
  promptAiSdk: PromptAiSdkFn
  promptAiSdkStructured: PromptAiSdkStructuredFn
  sendAction: SendActionFn
  requestToolCall: RequestToolCallFn
  requestFiles: RequestFilesFn
  requestOptionalFile: RequestOptionalFileFn
  requestMcpToolData: RequestMcpToolDataFn
  handleStepsLogChunk: HandleStepsLogChunkFn
  sendSubagentChunk: SendSubagentChunkFn
  trackEvent: TrackEventFn
  fetch: typeof globalThis.fetch
  startAgentRun: StartAgentRunFn
  /** Only set for a parent-authenticated actor-registration scope. */
  journalWriter?: JournalWriter
  /** A trusted host-bound ownership key, not a wire field. */
  journalOwner?: { id: string; parentRunId: string }
  finishAgentRun: FinishAgentRunFn
  resolveRunOutcome?: import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['resolveRunOutcome']
  /** No caller input: the host has captured the child and its assigned scope. */
  checkSpecialistReadGaps?: () => ReturnType<NonNullable<import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['checkSpecialistReadGaps']>>
  addAgentStep: AddAgentStepFn
  fetchAgentFromDatabase: FetchAgentFromDatabaseFn
  consumeCreditsWithFallback: ConsumeCreditsWithFallbackFn
  /** The PARENT's own credential, stamped into every bridged request whose
   * real dep takes an `apiKey` — the child's copied value is a fallback
   * only (the child reads its allowlisted OPENBUFF_API_KEY, which matches
   * for Openbuff-key runs but not for BYOK runs). */
  apiKey: string
  /** Parent-side logger rehydrated into sanitized params. */
  logger?: Logger
  /**
   * The parent's real model-context-window resolver (the same one the
   * in-process loop drives via `onModelContextResolved`). When supplied, the
   * prompt stream handlers call it parent-side on the already-sanitized wire
   * params (agentId/model are plain strings) and relay the resolved route
   * window back in the stream replies (`contextWindowTokens`), so the child's
   * context-window seed stays accurate across a mid-run failover to a
   * different-window model. OPTIONAL so raw dep tables in tests keep working.
   */
  resolveModelContextWindow?: (params: {
    agentId?: string
    model?: string
  }) => number | undefined
}

/**
 * Rehydrates nonce-stamped wire markers (see bridge-protocol.ts's
 * collision-proof sentinel) into live values. ONLY a marker whose `nonce`
 * equals the per-table `bridgeNonce` is substituted — a `__openbuffBridge`-
 * keyed object with a mismatching or absent nonce (the legacy content-only
 * shape, or agent-authored data) crosses verbatim.
 */
function rehydrateParams(
  params: unknown,
  logger: Logger,
  bridgeNonce: string,
): unknown {
  const walk = (value: unknown, depth: number): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (depth > 12) return undefined // bounded: drop runaway structures
    if (Array.isArray(value)) {
      return value.map((item) => walk(item, depth + 1))
    }
    if (isBridgeWireMarker(value, 'logger', bridgeNonce)) return logger
    if (isBridgeWireMarker(value, 'signal', bridgeNonce)) {
      return new AbortController().signal
    }
    // Nonce-stamped date markers (e.g. AddAgentStepFn's `startTime: Date`)
    // rehydrate into a live `new Date(iso)` — the real dep receives the same
    // typed shape the in-process path supplies, never the `{}` a Date would
    // collapse to across a plain-object JSON walk.
    if (isBridgeDateWireMarker(value, bridgeNonce)) {
      return new Date(value.iso)
    }
    const record = value as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      out[key] = walk(item, depth + 1)
    }
    return out
  }
  return walk(params, 0)
}

/** Schema members stashed from the RAW wire params before
 * rehydrateParams' plain-object walk (see rehydratePromptParamsForBridge
 * for why the stash exists). */
type PromptSchemaStash = {
  toolSchemas: Map<string, { inputSchema?: unknown; outputSchema?: unknown }>
  templateSchemas: Map<
    string,
    { prompt?: unknown; params?: unknown; outputSchema?: unknown }
  >
}

/** Stashes every schema member from the raw wire params:
 * tools[name].inputSchema / .outputSchema and each localAgentTemplates
 * value's inputSchema.prompt / .params / outputSchema. Non-object entries
 * are skipped defensively, never thrown on. */
function stashPromptSchemaMembers(params: unknown): PromptSchemaStash {
  const stash: PromptSchemaStash = {
    toolSchemas: new Map(),
    templateSchemas: new Map(),
  }
  const record = (params ?? {}) as Record<string, unknown>
  const tools = record.tools
  if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
    const toolMap = tools as Record<string, unknown>
    for (const [name, tool] of Object.entries(toolMap)) {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue
      const toolRecord = tool as Record<string, unknown>
      const entry: { inputSchema?: unknown; outputSchema?: unknown } = {}
      if (toolRecord.inputSchema !== undefined) {
        entry.inputSchema = toolRecord.inputSchema
      }
      if (toolRecord.outputSchema !== undefined) {
        entry.outputSchema = toolRecord.outputSchema
      }
      if (entry.inputSchema !== undefined || entry.outputSchema !== undefined) {
        stash.toolSchemas.set(name, entry)
      }
    }
  }
  const localAgentTemplates = record.localAgentTemplates
  if (
    localAgentTemplates &&
    typeof localAgentTemplates === 'object' &&
    !Array.isArray(localAgentTemplates)
  ) {
    const templateMap = localAgentTemplates as Record<string, unknown>
    for (const [id, template] of Object.entries(templateMap)) {
      if (
        !template ||
        typeof template !== 'object' ||
        Array.isArray(template)
      ) {
        continue
      }
      const templateRecord = template as Record<string, unknown>
      const inputSchema = templateRecord.inputSchema as
        | Record<string, unknown>
        | undefined
      const entry: {
        prompt?: unknown
        params?: unknown
        outputSchema?: unknown
      } = {}
      if (inputSchema?.prompt !== undefined) {
        entry.prompt = inputSchema?.prompt
      }
      if (inputSchema?.params !== undefined) {
        entry.params = inputSchema?.params
      }
      if (templateRecord.outputSchema !== undefined) {
        entry.outputSchema = templateRecord.outputSchema
      }
      if (
        entry.prompt !== undefined ||
        entry.params !== undefined ||
        entry.outputSchema !== undefined
      ) {
        stash.templateSchemas.set(id, entry)
      }
    }
  }
  return stash
}

/** Preserve live identity and complete JSON schemas. Schema validation below
 * rejects invalid members; the generic marker walk must not truncate them. */
function splicePromptSchemaMembers(
  rehydrated: Record<string, unknown>,
  stash: PromptSchemaStash,
): void {
  if (stash.toolSchemas.size === 0 && stash.templateSchemas.size === 0) {
    return
  }
  const tools = rehydrated.tools
  if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
    const toolMap = tools as Record<string, unknown>
    for (const [name, entry] of stash.toolSchemas) {
      const tool = toolMap[name]
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue
      const toolRecord = tool as Record<string, unknown>
      if (entry.inputSchema !== undefined) {
        toolRecord.inputSchema = entry.inputSchema
      }
      if (entry.outputSchema !== undefined) {
        toolRecord.outputSchema = entry.outputSchema
      }
    }
  }
  const templates = rehydrated.localAgentTemplates
  if (templates && typeof templates === 'object' && !Array.isArray(templates)) {
    const templateMap = templates as Record<string, unknown>
    for (const [id, entry] of stash.templateSchemas) {
      const template = templateMap[id]
      if (
        !template ||
        typeof template !== 'object' ||
        Array.isArray(template)
      ) {
        continue
      }
      const templateRecord = template as Record<string, unknown>
      const rawInputSchema = templateRecord.inputSchema
      const inputSchema: Record<string, unknown> =
        rawInputSchema &&
        typeof rawInputSchema === 'object' &&
        !Array.isArray(rawInputSchema)
          ? { ...(rawInputSchema as Record<string, unknown>) }
          : {}
      if (entry.prompt !== undefined) inputSchema.prompt = entry.prompt
      if (entry.params !== undefined) inputSchema.params = entry.params
      templateRecord.inputSchema = inputSchema
      if (entry.outputSchema !== undefined) {
        templateRecord.outputSchema = entry.outputSchema
      }
    }
  }
}

/** Restore a transported schema exactly; unsupported members refuse the prompt. */
function coerceBridgeSchemaMember(value: unknown): unknown {
  // Version tolerance: a child that did not unwrap its AI-SDK `jsonSchema()`
  // envelopes at the sanitize boundary still sends the inner schema verbatim
  // inside the envelope. Unwrap to the plain JSON Schema the coercion expects
  // instead of failing on the envelope's literal `jsonSchema` key — Ajv's
  // strict keywords reject it as `unknown keyword: jsonSchema`, which
  // otherwise crashes every supervised spawn's first prompt.
  if (isAiSdkJsonSchemaEnvelope(value)) {
    return coerceJsonSchemaMember(structuredClone(value.jsonSchema))
  }
  return coerceJsonSchemaMember(value)
}

/** Restore template schemas without broadening a failed member. */
function coerceBridgeAgentTemplate(template: unknown): unknown {
  if (!template || typeof template !== 'object' || Array.isArray(template)) {
    return template
  }
  return ensureAgentTemplateZodSchemas(template as AgentTemplate)
}

/** Applies the schema coercion to the rehydrated params IN PLACE. ONLY the
 * schema-bearing members are touched — messages, providerOptions and every
 * other member cross verbatim. */
function coerceBridgePromptSchemaMembers(
  rehydrated: Record<string, unknown>,
): void {
  const tools = rehydrated.tools
  if (tools && typeof tools === 'object' && !Array.isArray(tools)) {
    const toolMap = tools as Record<string, unknown>
    for (const tool of Object.values(toolMap)) {
      if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue
      const toolRecord = tool as Record<string, unknown>
      if (toolRecord.inputSchema !== undefined) {
        toolRecord.inputSchema = coerceBridgeSchemaMember(
          toolRecord.inputSchema,
        )
      }
      if (toolRecord.outputSchema !== undefined) {
        toolRecord.outputSchema = coerceBridgeSchemaMember(
          toolRecord.outputSchema,
        )
      }
    }
  }
  const templates = rehydrated.localAgentTemplates
  if (templates && typeof templates === 'object' && !Array.isArray(templates)) {
    const templateMap = templates as Record<string, unknown>
    for (const [id, template] of Object.entries(templateMap)) {
      if (
        !template ||
        typeof template !== 'object' ||
        Array.isArray(template)
      ) {
        continue
      }
      templateMap[id] = coerceBridgeAgentTemplate(template)
    }
  }
}

/**
 * Rehydrates bridged prompt params and re-coerces the schema-bearing
 * members into live zod before the REAL prompt deps run. Shared by the
 * three prompt handlers (the legacy collectPromptStream, the incremental
 * buildStreamParams path, and promptAiSdk). promptAiSdkStructured is
 * deliberately NOT routed through this helper: its schema crosses the
 * bridge as JSON Schema by design and is converted back explicitly.
 *
 * Child serialization transports the original JSON Schema. Plain JSON-Schema
 * members become live validators; degraded Zod internals and unsupported
 * schemas refuse the prompt before any provider call. Already-live members
 * pass through by reference.
 *
 * Schema members bypass the generic marker walk: it destroys live identity
 * and truncates valid nested JSON schemas at its depth limit. JSON Schema
 * literals also must not be interpreted as bridge markers.
 */
function rehydratePromptParamsForBridge(
  params: unknown,
  logger: Logger,
  bridgeNonce: string,
): Record<string, unknown> {
  const stash = stashPromptSchemaMembers(params)
  const rehydrated = {
    ...(rehydrateParams(params, logger, bridgeNonce) as Record<
      string,
      unknown
    >),
  }
  splicePromptSchemaMembers(rehydrated, stash)
  coerceBridgePromptSchemaMembers(rehydrated)
  return rehydrated
}

/**
 * Builds the full parent-side handler table for the bridged dep set.
 *
 * Rehydration rules (see child-bridge-client.ts for the sanitize side):
 *  - nonce-stamped wire markers (see bridge-protocol.ts's collision-proof
 *    sentinel) are rehydrated into live values ONLY on an exact `bridgeNonce`
 *    match; `__openbuffBridge`-keyed objects without that nonce are
 *    agent-authored DATA and cross verbatim. When `options.bridgeNonce` is
 *    omitted, a fresh per-table nonce is minted — the supervised-spawn seam
 *    reads it off the returned table ({@link SupervisedBridgeHandlerTable})
 *    and stamps it into the request envelope as `rpcBridgeNonce`;
 *  - prompt methods: nested `sendAction` / `trackEvent` / `logger` / `signal`
 *    are re-injected from the parent's own live deps (the child dropped them
 *    before sending); a fresh never-aborted AbortSignal is supplied — child
 *    cancellation flows as a bridge-level failure instead;
 *  - `promptAiSdkStructured`: the zod schema travels as JSON Schema and is
 *    converted back with `convertJsonSchemaToZod` (the same converter the
 *    tool-surface builder uses); wire params WITHOUT a schema fail closed
 *    (structured error reply) instead of widening to `{ type: 'object' }`;
 *  - `fetch`: the Response is flattened to status/headers/bodyText and
 *    reconstructed child-side;
 *  - `promptAiSdkStream` teardown: every in-flight collection registers a
 *    cancel hook and the built table exposes it as
 *    {@link SupervisedBridgeHandlerTable.cancelInFlightStreams} so the bridge
 *    server's close() cancels the underlying provider iterator (abort the
 *    rehydrated signal + `iterator.return()`), matching the in-process
 *    consumer-early-return teardown;
 *  - every method whose real dep takes an `apiKey` gets the PARENT's own
 *    apiKey stamped in (see {@link SupervisedBridgeHandlerDeps.apiKey});
 *  - `fetchAgentFromDatabase` / `consumeCreditsWithFallback` are bridged in
 *    addition to the design's enumerated 15. `fetchAgentFromDatabase`'s
 *    result is validated ROUND-TRIP-SAFE before it crosses the JSON wire
 *    ({@link findNonRoundTripSafeResultPaths}): a template carrying a
 *    programmatic `handleSteps` function or live `z.ZodSchema`
 *    inputSchema.prompt/params / outputSchema members is REJECTED with a
 *    structured error naming the offending paths (the child settles a
 *    failed receipt) instead of silently delivering a structurally damaged
 *    AgentTemplate — the in-process FetchAgentFromDatabaseFn contract is
 *    never silently diverged from;
 *  - every other method: markers are rehydrated, the dep is called directly.
 */
export function buildSupervisedBridgeHandlers(
  deps: SupervisedBridgeHandlerDeps,
  options?: {
    /**
     * Explicit per-table bridge marker nonce. When omitted, a fresh
     * `randomUUID` nonce is minted for this table.
     */
    bridgeNonce?: string
    mcpScope?: McpBridgeScope
    /** Host-owned project, independently of whether this agent has MCP servers. */
    readCapabilityProjectId?: string
    /** Optional already-bound issuer for hosts/tests that preallocate a run. */
    readCapabilityIssuer?: ReadCapabilityIssuer
  },
): SupervisedBridgeHandlerTable {
  const logger = deps.logger ?? createBridgeStderrLogger('parent-bridge')
  const bridgeNonce = options?.bridgeNonce ?? realIdGen.uuid()
  const readProjectId =
    options?.readCapabilityProjectId ?? options?.readCapabilityIssuer?.projectId
  const issuedReadRunIds = new Set<string>()
  // Child callbacks cannot cross JSON. Capture a fresh guard for each request
  // from the actor's authenticated host preparation, including legacy streams.
  const visibilityByRun = new Map<string, {
    request: PrepareRepositoryContextRequest
    basis: Pick<RepositoryContextPacket, 'visibilityRevision' | 'projectId' | 'queryHash'> | number
    refreshed?: RepositoryContextPacket
  }>()
  const promptGuard = (params: unknown) => {
    const runId = (params as { runId?: string } | null)?.runId
    const entry = runId && visibilityByRun.get(runId)
    const prepare = deps.prepareRepositoryContext
    return {
      revalidateMessages: entry && prepare
        ? supervisedRevalidation(prepare, entry.request, entry.basis, (packet) => {
            entry.refreshed = packet ?? undefined
          })
        : undefined,
    }
  }
  const writer = deps.journalWriter
  const journalOwner = deps.journalOwner
  const appendDurable = journalOwner && writer?.appendDurable?.bind(writer)
  let releasedJournal = false
  const journalChunkReceiver = appendDurable
    ? createSupervisedJournalChunkReceiver(async (append) => {
        if (releasedJournal || !issuedReadRunIds.has(append.runId))
          throw new Error('Supervised journal run is not owned by this bridge')
        await appendDurable(append.runId, append.event)
        return null
      })
    : undefined
  const retainedRuns: (() => void)[] = []
  let initialRunId: string | undefined
  if (appendDurable && journalOwner) {
    const release = retainJournalForChild(writer, journalOwner.id, journalOwner.parentRunId)
    if (release) retainedRuns.push(release)
  }
  const journalOwnership = appendDurable ? {
    initialRunId: () => initialRunId,
    release() {
      releasedJournal = true
      for (const release of retainedRuns.splice(0).reverse()) release()
    },
  } : undefined
  const ownsReadIssuer = (
    issuer: ReadCapabilityIssuer | undefined,
  ): issuer is ReadCapabilityIssuer =>
    Boolean(
      issuer &&
      typeof issuer.projectId === 'string' &&
      issuer.projectId.length > 0 &&
      typeof issuer.runId === 'string' &&
      issuer.runId.length > 0 &&
      issuer.projectId === readProjectId &&
      (issuedReadRunIds.has(issuer.runId) ||
        (options?.readCapabilityIssuer?.projectId === issuer.projectId &&
          options.readCapabilityIssuer.runId === issuer.runId)),
    )

  // In-flight promptAiSdkStream cancellations (registered by
  // collectPromptStream below): close() drains this set so a killed stream
  // collector stops consuming the provider stream with no consumer.
  const activeStreamCancels = new Set<() => void>()

  // Parent-resolved route context window (see
  // SupervisedBridgeHandlerDeps.resolveModelContextWindow): read from the RAW
  // wire params (agentId/model are plain strings that survive the
  // sanitize/rehydrate walk untouched — the resolver is called on the PARENT
  // side, before/independent of rehydration). Undefined when the dep is
  // absent (partial handler tables) — the reply shape stays byte-identical.
  const resolveRouteWindow = (params: unknown): number | undefined => {
    const p = (params ?? {}) as Record<string, unknown>
    const agentId = typeof p.agentId === 'string' ? p.agentId : undefined
    const model = typeof p.model === 'string' ? p.model : undefined
    return deps.resolveModelContextWindow?.({
      ...(agentId !== undefined ? { agentId } : {}),
      ...(model !== undefined ? { model } : {}),
    })
  }

  // The loop's onCostCalculated is a FUNCTION (dropped at the wire by the
  // child sanitizer and never re-injected by the handler table), so the
  // parent injects a captor that records the provider cost llm.ts reports
  // during prompt/stream execution; the reply relays it as
  // `providerCostCents` so the child re-applies it to its own loop callback
  // (creditsUsed budget enforcement + BYOK cost telemetry — the same relay
  // pattern as the context-window relay above). The captor is a plain
  // assignment — it NEVER throws or rejects (llm.ts awaits it) — and a
  // FRESH captor is minted per prompt request: no shared state across
  // sequential prompts in one loop.
  const makeCostCaptor = (): {
    onCostCalculated: (providerCostCents: number) => Promise<void>
    read: () => number | undefined
  } => {
    let costCents: number | undefined
    return {
      onCostCalculated: async (providerCostCents: number) => {
        costCents = providerCostCents
      },
      read: () => costCents,
    }
  }
  // Conditional spread so a provider that never reported a cost keeps the
  // exact old reply shape (no `providerCostCents: undefined` member — the
  // child treats an absent field as "no update", never a 0-cost call).
  const costSpread = (cost: number | undefined): Record<string, unknown> =>
    cost !== undefined ? { providerCostCents: cost } : {}

  // TELEMETRY RELAY (observational prompt-param callbacks): the loop's
  // onRequestContextTrimmed / onCacheDebugProviderRequestBuilt /
  // onCacheDebugUsageReceived are FUNCTIONS dropped by the child sanitizer
  // and never re-injected by the handler table, so their telemetry would be
  // silently lost in a supervised child. Same relay pattern as the cost
  // captor above: the parent injects a FRESH per-request captor set (no
  // cross-request state), each callback is a plain VOID assignment that
  // NEVER throws, and the captured values ride the prompt/stream replies as
  // `contextTrim` / `cacheDebugRequestBuilt` / `cacheDebugUsage` so the child
  // wrapper re-applies them to the loop's callbacks — observational parity
  // with the in-process path. LAST-WRITE-WINS per slot:\  // onCacheDebugProviderRequestBuilt may in principle fire more than once per
  // request. SIZE GUARD (cacheDebugRequestBuilt only by design): rawBody can
  // be a huge provider request body, so an argument serializing past 1 MB
  // degrades to `{ provider, rawBodyDropped: true, bytes }` — the relay never
  // risks the 16 MiB per-message bridge cap. The same try/catch + size check
  // guards contextTrim / cacheDebugUsage defense-in-depth; an oversize or
  // unserializable value there is DROPPED (absent = no event, never a crash).
  const TELEMETRY_RELAY_MAX_BYTES = 1_000_000
  const makeTelemetryCaptors = (): TelemetryCaptors => {
    let contextTrim: RequestContextTrimInfo | undefined
    let cacheDebugRequestBuilt: BridgedCacheDebugRequestBuilt | undefined
    let cacheDebugUsage: CacheDebugUsageData | undefined
    // Serialized length of a captured value, or undefined when it cannot be
    // measured (stringify threw / returned undefined) — an unmeasurable
    // value is treated as oversize (fail-closed toward the bridge cap).
    // JSON.stringify is the ONLY fallible operation inside the captors and
    // it is guarded here, so the captors are never the throw source.
    const relayBytes = (value: unknown): number | undefined => {
      try {
        const json = JSON.stringify(value)
        return json === undefined ? undefined : json.length
      } catch {
        return undefined
      }
    }
    const fitsRelay = (value: unknown): boolean => {
      const bytes = relayBytes(value)
      return bytes !== undefined && bytes <= TELEMETRY_RELAY_MAX_BYTES
    }
    return {
      callbacks: {
        onRequestContextTrimmed: (info: RequestContextTrimInfo): void => {
          // LAST-WRITE-WINS. RequestContextTrimInfo is a small fixed shape
          // in practice: an oversize/unmeasurable payload is DROPPED
          // (absent = no event) — defense-in-depth for the bridge cap.
          if (fitsRelay(info)) contextTrim = info
        },
        onCacheDebugProviderRequestBuilt: (
          payload: BridgedCacheDebugRequestBuilt,
        ): void => {
          // LAST-WRITE-WINS: the callback may in principle fire more than
          // once per request. An oversize/unmeasurable rawBody degrades to
          // the REPLACEMENT object (never the giant body) so the loop still
          // observes the event and the relay never risks the 16 MiB
          // per-message cap.
          if (fitsRelay(payload)) {
            cacheDebugRequestBuilt = payload
          } else {
            const p = (payload ?? {}) as { provider?: unknown }
            const provider =
              typeof p.provider === 'string' ? p.provider : 'unknown'
            cacheDebugRequestBuilt = {
              provider,
              rawBodyDropped: true,
              bytes: relayBytes(payload) ?? -1,
            }
          }
        },
        onCacheDebugUsageReceived: (usage: CacheDebugUsageData): void => {
          // LAST-WRITE-WINS. CacheDebugUsageData is a small fixed shape in
          // practice: an oversize/unmeasurable payload is DROPPED
          // (defense-in-depth for the bridge cap).
          if (fitsRelay(usage)) cacheDebugUsage = usage
        },
      },
      read: () => ({
        ...(contextTrim !== undefined ? { contextTrim } : {}),
        ...(cacheDebugRequestBuilt !== undefined
          ? { cacheDebugRequestBuilt }
          : {}),
        ...(cacheDebugUsage !== undefined ? { cacheDebugUsage } : {}),
      }),
    }
  }
  // Conditional spread of the telemetry relay members: an unset slot stays
  // ABSENT (no `key: undefined` member), so a provider that never fired a
  // callback keeps the exact old reply shape (back-compat with partial
  // handler tables and quiet providers).
  const telemetrySpread = (
    read: TelemetryCaptors['read'],
  ): Record<string, unknown> => {
    const captured = read()
    return {
      ...(captured.contextTrim !== undefined
        ? { contextTrim: captured.contextTrim }
        : {}),
      ...(captured.cacheDebugRequestBuilt !== undefined
        ? { cacheDebugRequestBuilt: captured.cacheDebugRequestBuilt }
        : {}),
      ...(captured.cacheDebugUsage !== undefined
        ? { cacheDebugUsage: captured.cacheDebugUsage }
        : {}),
    }
  }

  const makeStreamRouteCaptor = () => {
    let update: StreamRouteUpdate = {}
    return {
      callbacks: {
        onModelContextResolved: (window: number | undefined) => {
          update.resolvedContextWindowTokens = window ?? null
        },
        onModelRouteResolved: (route: NonNullable<StreamRouteUpdate['resolvedModelRoute']>) => {
          update.resolvedModelRoute = route
        },
      },
      take: () => {
        const projected = projectStreamRouteUpdate(update)
        update = {}
        return projected
      },
    }
  }

  const collectPromptStream = async (
    params: PromptAiSdkStreamParams,
  ): Promise<BridgedPromptStreamResult> => {
    // Resolved ONCE on the raw wire params, before consuming: relayed in BOTH
    // return shapes below (truncated and non-truncated) so a supervised child
    // can re-seed its compaction budget on a mid-run model failover (see
    // bridge-protocol.ts BridgedPromptStreamResult.contextWindowTokens).
    const contextWindowTokens = resolveRouteWindow(params)
    // A FRESH per-request cost captor (see makeCostCaptor): injected into
    // the rehydrated params below so the real prompt dep can report cost.
    const cost = makeCostCaptor()
    // A FRESH per-request telemetry captor set (see makeTelemetryCaptors):
    // injected alongside the cost captor so the loop's observational
    // prompt-param callbacks (request-context trim + cache-debug) are
    // captured parent-side and relayed on the reply.
    const telemetry = makeTelemetryCaptors()
    const route = makeStreamRouteCaptor()
    // The rehydrated signal is OWNED by this collection: cancelling the
    // collection aborts it, so the real provider stream stops producing
    // (provider spend stops) even though no consumer will read the tail.
    const streamAbort = new AbortController()
    const rehydrated = {
      ...(rehydratePromptParamsForBridge(params, logger, bridgeNonce) as Record<
        string,
        unknown
      >),
      apiKey: deps.apiKey,
      sendAction: deps.sendAction,
      trackEvent: deps.trackEvent,
      onCostCalculated: cost.onCostCalculated,
      ...telemetry.callbacks,
      ...route.callbacks,
      ...promptGuard(params),
      logger,
      signal: streamAbort.signal,
    } as unknown as PromptAiSdkStreamParams
    const iterator = deps.promptAiSdkStream(rehydrated)[Symbol.asyncIterator]()
    // Teardown parity with the in-process path (compatibility-reviewer:
    // stream-iterator-not-cancelled-on-bridge-close): when the bridge closes
    // and the server kills this handler, the collector must ALSO cancel the
    // underlying iterator — `return()` runs the generator's finally blocks
    // exactly like the consumer's early return in-process — and abort the
    // rehydrated signal so a provider stream blocked mid-chunk stops
    // producing promptly. Without this, a killed handler kept consuming the
    // provider stream into an unbounded array with no consumer (continued
    // provider spend + memory growth).
    const cancelStream = (): void => {
      streamAbort.abort()
      // `return()` runs the generator's finally blocks exactly like the
      // consumer's early return in-process; a rejection during that teardown
      // (e.g. a provider throwing in its finally) must never surface as an
      // unhandled rejection — the handler reply is already settled by the
      // close-time killed race.
      const returned = iterator.return?.(undefined as never)
      if (returned) returned.catch(() => {})
    }
    activeStreamCancels.add(cancelStream)
    const chunks: BridgedPromptStreamResult['chunks'] = []
    try {
      // Bounded collection (see bridge-protocol.ts
      // BRIDGE_MAX_STREAM_CHUNKS_BYTES):
      // the reply is ONE message under the 16 MiB per-message cap, so an
      // aggregate chunk payload past the budget TRUNCATES (truncated: true,
      // logged loudly child-side) instead of making encodeBridgeMessage throw
      // in the reply path — which would destroy the socket and settle a valid
      // run as 'crashed', a failure the in-process path cannot exhibit.
      let collectedBytes = 0
      let truncated = false
      for (;;) {
        const next = await iterator.next()
        if (next.done) {
          // BOTH return shapes carry the resolved route window (Risks note:
          // the truncated and non-truncated replies must match) AND the
          // captured provider cost (the cost relay rides BOTH shapes too —
          // a truncated reply must not lose the loop's cost accounting) AND
          // the captured observational telemetry (the TELEMETRY RELAY rides
          // BOTH shapes for the same reason — see
          // bridge-protocol.ts BridgedPromptStreamResult).
          return truncated
            ? {
                chunks,
                result: next.value,
                truncated,
                ...(contextWindowTokens !== undefined
                  ? { contextWindowTokens }
                  : {}),
                ...costSpread(cost.read()),
                ...telemetrySpread(telemetry.read),
                ...route.take(),
              }
            : {
                chunks,
                result: next.value,
                ...(contextWindowTokens !== undefined
                  ? { contextWindowTokens }
                  : {}),
                ...costSpread(cost.read()),
                ...telemetrySpread(telemetry.read),
                ...route.take(),
              }
        }
        if (!truncated) {
          collectedBytes += Buffer.byteLength(
            JSON.stringify(next.value) ?? '',
            'utf8',
          )
          if (collectedBytes > BRIDGE_MAX_STREAM_CHUNKS_BYTES) {
            truncated = true
            logger.warn(
              {
                collectedChunks: chunks.length,
                budgetBytes: BRIDGE_MAX_STREAM_CHUNKS_BYTES,
              },
              'promptAiSdkStream reply truncated at the stream-chunk byte budget (kept under the 16 MiB per-message cap)',
            )
            continue
          }
          chunks.push(next.value)
        }
      }
    } catch (error) {
      throw new BridgedStreamRouteError(error, route.take())
    } finally {
      activeStreamCancels.delete(cancelStream)
    }
  }

  // ── Incremental promptAiSdkStream bridging (P2-T8c) ──────────────────────
  // Per-server registry of started-but-unfinished incremental streams:
  // BOUNDED by MAX_CONCURRENT_BRIDGE_STREAMS (a child that keeps starting
  // streams without consuming/stopping them cannot grow it past that bound —
  // overflow starts get the structured 'too many concurrent streams' error
  // reply), and drained ON close() by the shared cancelInFlightStreams hook
  // below. Entries are NEVER serialized; ids come from realIdGen.uuid()
  // (P2-T1: already the bridgeNonce source — monotonic-enough correlation ids,
  // authority comes from the owner-only sandbox socket, not id secrecy).
  const incrementalStreams = new Map<string, IncrementalStreamEntry>()

  const tearStreamDown = (entry: IncrementalStreamEntry): void => {
    // Exactly the legacy cancelStream teardown: abort the per-stream signal
    // so a provider blocked mid-chunk stops producing (spend stops), and
    // `return()` runs the generator's finally blocks exactly like the
    // consumer's early return on the in-process path. Teardown rejections
    // (e.g. a provider throwing in its finally) are dropped silently: the
    // caller's reply is already settled and a bridge must never crash on
    // teardown.
    entry.abort.abort()
    const returned = entry.iterator.return?.(undefined as never)
    if (returned) returned.catch(() => {})
  }

  const buildStreamParams = (
    params: PromptAiSdkStreamStartParams,
    streamAbort: AbortController,
    cost: ReturnType<typeof makeCostCaptor>,
    telemetry: TelemetryCaptors,
    route: ReturnType<typeof makeStreamRouteCaptor>,
  ): PromptAiSdkStreamStartParams =>
    ({
      ...(rehydratePromptParamsForBridge(params, logger, bridgeNonce) as Record<
        string,
        unknown
      >),
      apiKey: deps.apiKey,
      sendAction: deps.sendAction,
      trackEvent: deps.trackEvent,
      onCostCalculated: cost.onCostCalculated,
      ...telemetry.callbacks,
      ...route.callbacks,
      ...promptGuard(params),
      logger,
      signal: streamAbort.signal,
    }) as unknown as PromptAiSdkStreamStartParams

  const handleIncrementalStreamStart = async (
    params: PromptAiSdkStreamStartParams,
  ): Promise<PromptAiSdkStreamStartResult> => {
    if (incrementalStreams.size >= MAX_CONCURRENT_BRIDGE_STREAMS) {
      throw new Error(
        `too many concurrent streams: the parent bridge's incremental-stream registry is capped at ${MAX_CONCURRENT_BRIDGE_STREAMS} entries`,
      )
    }
    const streamAbort = new AbortController()
    // FRESH per-request cost captor (see makeCostCaptor): records the cost
    // llm.ts reports while THIS stream is consumed; stored on the registry
    // entry so the DONE reply can relay it.
    const cost = makeCostCaptor()
    // FRESH per-request telemetry captors (see makeTelemetryCaptors): the
    // observational counterpart, stored on the registry entry so the DONE
    // reply can relay it alongside the cost.
    const telemetry = makeTelemetryCaptors()
    const route = makeStreamRouteCaptor()
    const iterator = deps
      .promptAiSdkStream(
        buildStreamParams(params, streamAbort, cost, telemetry, route),
      )
      [Symbol.asyncIterator]()
    const streamId = realIdGen.uuid()
    const cancel = (): void => {
      incrementalStreams.delete(streamId)
      activeStreamCancels.delete(cancel)
      tearStreamDown({
        iterator,
        abort: streamAbort,
        cancel,
        reservedBytes: 0,
        cost,
        telemetry,
        route,
      })
    }
    incrementalStreams.set(streamId, {
      iterator,
      abort: streamAbort,
      cancel,
      reservedBytes: 0,
      cost,
      telemetry,
      route,
    })
    activeStreamCancels.add(cancel)
    // SUCCESS reply only: the resolved route window rides the start reply so
    // the child's context-window seed stays accurate across failover (error
    // paths above — the concurrency-cap throw — stay unchanged).
    const contextWindowTokens = resolveRouteWindow(params)
    return {
      streamId,
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    }
  }

  const handleIncrementalStreamNext = async (
    params: PromptAiSdkStreamNextParams,
  ): Promise<PromptAiSdkStreamNextResult> => {
    const entry = incrementalStreams.get(params.streamId)
    if (!entry) {
      // Unknown stream: stale id (already finished/consumed) or a stop was
      // already honored. A stream-finished semantic is the least surprising
      // structured answer for a wrapper that polled once past the end.
      return { done: true }
    }
    let next: IteratorResult<StreamChunk, PromptResultType<string | null>>
    try {
      next = await entry.iterator.next()
    } catch (error) {
      // The provider iterator threw: remove the entry (nothing left to
      // consume or stop) and surface the failure as a structured error reply
      // (never a crash, never a silent drop).
      incrementalStreams.delete(params.streamId)
      activeStreamCancels.delete(entry.cancel)
      throw new BridgedStreamRouteError(error, entry.route.take())
    }
    const routeUpdate = entry.route.take()
    if (next.done) {
      // The stream finished: the final reply CARRIES the PromptResult (the
      // loop's final result flows back exactly like today — see the Risks
      // note: never return undefined for an aborted/prompt result) and the
      // registry entry is removed (nothing left to stop or consume).
      incrementalStreams.delete(params.streamId)
      activeStreamCancels.delete(entry.cancel)
      // NOTE: unlike the legacy collectPromptStream, the incremental path
      // never needs a truncation budget: each reply is ONE chunk.
      // The cost relay rides the DONE reply (cost fires during stream
      // consumption, at/near the final usage chunk — see
      // bridge-protocol.ts PromptAiSdkStreamNextResult), and so does the
      // TELEMETRY RELAY (the observational callbacks fire during stream
      // consumption too).
      return {
        done: true,
        result: next.value,
        ...costSpread(entry.cost.read()),
        ...telemetrySpread(entry.telemetry.read),
        ...routeUpdate,
      }
    }
    // Per-reply cap contract (reviewer-facing; see
    // bridge-protocol.ts BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES): the reply is a
    // ONE-chunk message whose FULL line is the `{ id, ok, result:{ done:false,
    // chunk } }` envelope plus a newline. The per-reply cap is the hard
    // BRIDGE_MAX_MESSAGE_BYTES MINUS the envelope reserve, so a chunk this
    // probe admits always leaves room for the wrapper and the reply-path
    // encodeBridgeMessage can never throw 'oversized'. The pre-encode probe
    // below is the backstop: for a chunk whose JSON serialization provably
    // exceeds the per-reply cap (practically impossible for AI SDK
    // StreamChunks) we must NOT let encodeBridgeMessage throw in the reply
    // path (that destroys the socket and settles a valid run as 'crashed').
    // Instead: remove the registry entry (nothing left to consume) and answer
    // with a structured StreamTruncatedError-styled failure reply — the
    // socket stays usable and the degraded stream is LOUD, never a silent
    // drop.
    const chunk = next.value
    let chunkBytes: number
    try {
      chunkBytes = Buffer.byteLength(JSON.stringify(chunk) ?? '', 'utf8')
    } catch {
      chunkBytes = Number.POSITIVE_INFINITY
    }
    if (
      !Number.isFinite(chunkBytes) ||
      chunkBytes > BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES
    ) {
      incrementalStreams.delete(params.streamId)
      activeStreamCancels.delete(entry.cancel)
      // Registry hygiene: the truncated stream is ENDED from the child's
      // perspective, so tear the provider iterator down (abort + return) —
      // never leave a suspended generator buffering with no consumer.
      tearStreamDown(entry)
      return {
        done: true,
        result: createStreamTruncationErrorResult(
          params.streamId,
          Number.isFinite(chunkBytes) ? chunkBytes : -1,
        ),
        ...routeUpdate,
      }
    }
    return { done: false, chunk, ...routeUpdate }
  }

  const handleIncrementalStreamStop = (
    params: PromptAiSdkStreamStopParams,
  ): { stopped: boolean } => {
    const entry = incrementalStreams.get(params.streamId)
    if (!entry) return { stopped: false }
    incrementalStreams.delete(params.streamId)
    activeStreamCancels.delete(entry.cancel)
    // Registry hygiene: STOP tears the provider stream down exactly like the
    // legacy cancelStream (iterator.return(undefined as never) + abort) so a
    // caller's early break/return stops provider spend like the in-process
    // consumer-early-return teardown.
    tearStreamDown(entry)
    return { stopped: true }
  }

  const handlers: ParentBridgeHandlers = {
    promptAiSdkStream: (params) =>
      collectPromptStream(params as PromptAiSdkStreamParams),
    promptAiSdkStreamStart: (params) =>
      handleIncrementalStreamStart(params as PromptAiSdkStreamStartParams),
    promptAiSdkStreamNext: (params) =>
      handleIncrementalStreamNext(params as PromptAiSdkStreamNextParams),
    promptAiSdkStreamStop: (params) =>
      handleIncrementalStreamStop(params as PromptAiSdkStreamStopParams),
    promptAiSdk: async (params) => {
      // Cost relay: inject the per-request captor, then attach the captured
      // provider cost as an EXTRA MEMBER on the returned PromptResult-shaped
      // object (the child strips it before use). Defensive: PromptResult is
      // always an object in practice; a non-object reply passes verbatim.
      // TELEMETRY RELAY (same pattern): the observational captor set rides
      // the rehydrated params too, and its captured members spread in
      // alongside providerCostCents.
      const cost = makeCostCaptor()
      const telemetry = makeTelemetryCaptors()
      const result = await deps.promptAiSdk({
        ...(rehydratePromptParamsForBridge(
          params,
          logger,
          bridgeNonce,
        ) as Record<string, unknown>),
        apiKey: deps.apiKey,
        sendAction: deps.sendAction,
        trackEvent: deps.trackEvent,
        onCostCalculated: cost.onCostCalculated,
        ...telemetry.callbacks,
        ...promptGuard(params),
        logger,
        signal: new AbortController().signal,
      } as unknown as Parameters<PromptAiSdkFn>[0])
      return typeof result === 'object' && result !== null
        ? {
            ...(result as Record<string, unknown>),
            ...costSpread(cost.read()),
            ...telemetrySpread(telemetry.read),
          }
        : result
    },
    promptAiSdkStructured: async (params) => {
      // Cost relay (same as promptAiSdk): the per-request captor rides the
      // rehydrated params, and the captured provider cost is attached as an
      // EXTRA MEMBER on the returned PromptResult-shaped object.
      // TELEMETRY RELAY (same pattern): the observational captor set rides
      // the rehydrated params too, and its captured members spread in
      // alongside providerCostCents.
      const cost = makeCostCaptor()
      const telemetry = makeTelemetryCaptors()
      const record = (params ?? {}) as Record<string, unknown>
      const { schema } = record as {
        schema?: Record<string, unknown>
      }
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        // FAIL-CLOSED: the child's zod schema is authoritative for the
        // in-process PromptAiSdkStructuredFn contract. A missing/unusable wire
        // schema must NOT silently widen to a permissive `{ type: 'object' }`
        // (the parent would validate against a schema the child never
        // authored); the throw is encoded as a structured error reply (the
        // socket stays usable) and the child settles a failed receipt.
        throw new Error(
          'bridged promptAiSdkStructured: wire params carry no JSON Schema — refusing to widen to { type: "object" }',
        )
      }
      const result = await deps.promptAiSdkStructured({
        ...(rehydrateParams(record, logger, bridgeNonce) as Record<
          string,
          unknown
        >),
        apiKey: deps.apiKey,
        sendAction: deps.sendAction,
        trackEvent: deps.trackEvent,
        onCostCalculated: cost.onCostCalculated,
        ...telemetry.callbacks,
        ...promptGuard(params),
        logger,
        signal: new AbortController().signal,
        // The zod schema crossed the bridge as JSON Schema; convert it back
        // so the real structured-prompt dep keeps its contract.
        schema: convertJsonSchemaToZod(schema),
      } as unknown as Parameters<PromptAiSdkStructuredFn>[0])
      // Extra-member relay, defensively (PromptResult is always an object in
      // practice): the child strips providerCostCents and the telemetry
      // relay members before re-validation.
      return typeof result === 'object' && result !== null
        ? {
            ...(result as Record<string, unknown>),
            ...costSpread(cost.read()),
            ...telemetrySpread(telemetry.read),
          }
        : result
    },
    // sendAction is rehydrated like every other method: the child sanitizer
    // replaces nested logger-like objects / AbortSignals with wire markers,
    // and delivering those raw markers to the REAL sendAction dep would leak
    // marker garbage across the exported dep boundary.
    sendAction: (params) =>
      deps.sendAction(rehydrateParams(params, logger, bridgeNonce) as never),
    ...(deps.resolveRunOutcome
      ? {
          resolveRunOutcome: (params: unknown) => {
            const input = z.object({
              runId: z.string().min(1),
              ancestorRunIds: z.array(z.string()),
              outcome: runOutcomeSchema,
            }).parse(params)
            return deps.resolveRunOutcome!(input)
          },
        }
      : {}),
    ...(deps.checkSpecialistReadGaps ? {
      checkSpecialistReadGaps: async (params: unknown) => {
        if (params !== null) throw new Error('Specialist read check takes no actor or file parameters')
        return (await deps.checkSpecialistReadGaps!()) ?? null
      },
    } : {}),
    onExecutionActionStart: async (params) => {
      await deps.onExecutionActionStart?.(
        rehydrateParams(params, logger, bridgeNonce) as Parameters<
          NonNullable<SupervisedBridgeHandlerDeps['onExecutionActionStart']>
        >[0],
      )
      return null
    },
    onNativeToolObservation: async (params) => {
      const observer = deps.onNativeToolObservation
      if (!observer)
        throw new Error(
          'Native tool observation observer is unavailable; capture is unconfirmed',
        )
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // Bound only metadata/RPC occupancy; never replace the actor's signal.
        return (await Promise.race([
          Promise.resolve().then(() =>
            observer(
              rehydrateParams(params, logger, bridgeNonce) as Parameters<
                typeof observer
              >[0],
            ),
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error(
                    'Native tool observation metadata budget expired; capture is unconfirmed',
                  ),
                ),
              2_000,
            )
            timer.unref?.()
          }),
        ])) ?? null
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
    resolveMemoryAuthority: async (params) =>
      (await deps.resolveMemoryAuthority?.(
        rehydrateParams(params, logger, bridgeNonce) as Parameters<
          NonNullable<SupervisedBridgeHandlerDeps['resolveMemoryAuthority']>
        >[0],
      )) ?? null,
    readContextArchiveBodyPage: async (params) =>
      (await deps.readContextArchiveBodyPage?.(
        rehydrateParams(params, logger, bridgeNonce) as Parameters<
          NonNullable<SupervisedBridgeHandlerDeps['readContextArchiveBodyPage']>
        >[0],
      )) ?? {
        status: 'unavailable',
        reason: 'The parent has no original-body archive reader.',
      },
    searchContextArchive: async (params) =>
      (await deps.searchContextArchive?.(
        rehydrateParams(params, logger, bridgeNonce) as Parameters<
          NonNullable<SupervisedBridgeHandlerDeps['searchContextArchive']>
        >[0],
      )) ?? {
        status: 'unavailable',
        reasons: ['The parent has no durable archive search.'],
        matches: [],
        snapshotsSearched: 0,
      },
    ...(deps.agentMailbox ? { agentMailbox: deps.agentMailbox } : {}),
    ...(deps.receiveRunSteering
      ? { receiveRunSteering: (request: Parameters<NonNullable<SupervisedBridgeHandlerDeps['receiveRunSteering']>>[0]) => deps.receiveRunSteering!(request) }
      : {}),
    prepareRepositoryContext: async (params) => {
      const prepare = deps.prepareRepositoryContext
      if (!prepare) return null
      const request = rehydrateParams(params, logger, bridgeNonce) as Parameters<typeof prepare>[0]
      if (request.visibilityOnly) return (await prepare(request)) ?? null
      const runId = request.actor.runId
      const previous = visibilityByRun.get(runId)
      const refreshed = previous?.refreshed
      // The child still holds its pre-retry revision. Hand it the host's
      // replacement once, only after authenticating and checking visibility again.
      let basis: RepositoryContextPacket | number | undefined
      if (previous && refreshed && matchesRepositoryActor(refreshed, request) &&
          request.query === previous.request.query &&
          JSON.stringify(request.focusPaths) === JSON.stringify(previous.request.focusPaths)) {
        previous.refreshed = undefined
        const current = await prepare({ ...request, visibilityOnly: true })
        if (current === refreshed.visibilityRevision) basis = refreshed
      }
      basis ??= await prepare(request)
      if (typeof basis === 'number') {
        visibilityByRun.set(runId, { request, basis })
      } else if (basis?.visibilityRevision !== undefined && matchesRepositoryActor(basis, request)) {
        const { visibilityRevision, projectId, queryHash } = basis
        visibilityByRun.set(runId, { request, basis: { visibilityRevision, projectId, queryHash } })
      }
      return basis ?? null
    },
    classifyPlaybookTerminalActions: async (params: { command?: unknown }) => {
      if (typeof params.command !== 'string' || params.command.length > 32_768)
        throw new Error('Invalid command classification request')
      return (
        (await deps.classifyPlaybookTerminalActions?.(params.command)) ?? []
      )
    },
    getPlaybookValidationEvidence: async (params) =>
      (await deps.getPlaybookValidationEvidence?.(
        rehydrateParams(
          params,
          logger,
          bridgeNonce,
        ) as import('@codebuff/common/types/contracts/client').ExecutionActor,
      )) ?? null,
    synchronizeWorkspace: async (params) =>
      (await deps.synchronizeWorkspace?.(
        rehydrateParams(
          params,
          logger,
          bridgeNonce,
        ) as import('@codebuff/common/types/contracts/client').ExecutionActor,
      )) ?? null,
    authorizeToolRead: async (params) =>
      (await deps.authorizeToolRead?.(
        rehydrateParams(params, logger, bridgeNonce) as Parameters<
          NonNullable<SupervisedBridgeHandlerDeps['authorizeToolRead']>
        >[0],
      )) ?? { allowed: true },
    requestToolCall: (params) => {
      const request = rehydrateParams(
        params,
        logger,
        bridgeNonce,
      ) as Parameters<RequestToolCallFn>[0]
      return deps.requestToolCall(
        request.mcpConfig
          ? resolveMcpBridgeParams(
              request as typeof request & {
                mcpConfig: NonNullable<typeof request.mcpConfig>
              },
              options?.mcpScope,
            )
          : request,
      )
    },
    requestFiles: async (params): Promise<ParentValidatedReadFilesResponse> => {
      const request = rehydrateParams(
        params,
        logger,
        bridgeNonce,
      ) as Parameters<RequestFilesFn>[0]
      const original = await deps.requestFiles(request)
      const result = stripBridgedReadAuthority(original)
      const validatedAnchors: ParentValidatedReadAnchor[] = []
      const issuer = request.capabilityIssuer
      if (ownsReadIssuer(issuer) && Array.isArray(original?.results)) {
        original.results.forEach((item, itemIndex) => {
          if (!bridgedReadMatchesRequest(item, request, itemIndex)) return
          let anchor
          try {
            anchor = authenticateReadFilesItem(item, issuer)
          } catch {
            return
          }
          if (
            !anchor?.rawBasis ||
            (item.selector !== 'file' && item.selector !== 'range')
          )
            return
          validatedAnchors.push({
            itemIndex,
            path: item.path,
            selector: item.selector,
            anchor: {
              startLine: anchor.startLine,
              endLine: anchor.endLine,
              contentHash: anchor.contentHash,
              rawBasis: anchor.rawBasis,
            },
          })
          if (
            item.selector === 'file' &&
            item.status === 'ok' &&
            typeof item.rawSourceContent === 'string'
          ) {
            // One raw payload crosses the bounded wire. The child reconstructs
            // the already-validated observation instead of duplicating up to 10 MiB.
            result.results[itemIndex] = {
              ...result.results[itemIndex],
              content: undefined,
              contentOmittedForLength: true,
              rawSourceContent: item.rawSourceContent,
            } as typeof item
          }
        })
      }
      const response: ParentValidatedReadFilesResponse = {
        kind: 'parent_validated_read_files',
        version: 1,
        bridgeNonce,
        ...(ownsReadIssuer(issuer) ? { issuer } : {}),
        result,
        validatedAnchors,
      }
      return boundBridgedReadFilesResponse(response, logger)
    },
    requestOptionalFile: (params) =>
      deps.requestOptionalFile(
        rehydrateParams(params, logger, bridgeNonce) as never,
      ),
    requestMcpToolData: (params) =>
      deps.requestMcpToolData(
        resolveMcpBridgeParams(
          rehydrateParams(
            params,
            logger,
            bridgeNonce,
          ) as Parameters<RequestMcpToolDataFn>[0],
          options?.mcpScope,
        ),
      ),
    handleStepsLogChunk: (params) =>
      deps.handleStepsLogChunk(
        rehydrateParams(params, logger, bridgeNonce) as never,
      ),
    sendSubagentChunk: (params) =>
      deps.sendSubagentChunk(
        rehydrateParams(params, logger, bridgeNonce) as never,
      ),
    trackEvent: (params) =>
      deps.trackEvent(rehydrateParams(params, logger, bridgeNonce) as never),
    fetch: async (params) => {
      const { input, init } = (params ?? {}) as BridgedFetchParams
      const response = await deps.fetch(input, init)
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key] = value
      })
      return {
        status: response.status,
        statusText: response.statusText,
        headers,
        bodyText: await response.text(),
      }
    },
    startAgentRun: async (params) => {
      const runId = await deps.startAgentRun({
        ...(rehydrateParams(params, logger, bridgeNonce) as Record<
          string,
          unknown
        >),
        apiKey: deps.apiKey,
      } as unknown as Parameters<StartAgentRunFn>[0])
      if (typeof runId === 'string' && runId.length > 0) {
        issuedReadRunIds.add(runId)
        if (journalOwnership && journalOwner) {
          if (releasedJournal) throw new Error('Supervised journal ownership has ended')
          const release = retainJournalForChild(writer, `${journalOwner.id}:${runId}`, runId)
          if (release) retainedRuns.push(release)
          initialRunId ??= runId
        }
      }
      return runId
    },
    ...(appendDurable ? {
      appendRunJournal: async (raw: unknown) => {
        const { runId, event } = readSupervisedJournalAppend(raw)
        if (releasedJournal || !issuedReadRunIds.has(runId)) throw new Error('Supervised journal run is not owned by this bridge')
        await appendDurable(runId, event)
        return null
      },
      appendRunJournalChunk: (raw: unknown) => {
        if (!journalChunkReceiver)
          throw new Error('Supervised journal chunk transfer is unavailable')
        return journalChunkReceiver.append(raw)
      },
    } : {}),
    finishAgentRun: (params) => {
      const input = rehydrateParams(params, logger, bridgeNonce) as Parameters<FinishAgentRunFn>[0]
      visibilityByRun.delete(input.runId)
      return deps.finishAgentRun({ ...input, apiKey: deps.apiKey })
    },
    addAgentStep: (params) =>
      deps.addAgentStep({
        ...(rehydrateParams(params, logger, bridgeNonce) as Record<
          string,
          unknown
        >),
        apiKey: deps.apiKey,
      } as unknown as Parameters<AddAgentStepFn>[0]),
    fetchAgentFromDatabase: async (params) => {
      const template = await deps.fetchAgentFromDatabase({
        ...(rehydrateParams(params, logger, bridgeNonce) as Record<
          string,
          unknown
        >),
        apiKey: deps.apiKey,
      } as unknown as Parameters<FetchAgentFromDatabaseFn>[0])
      if (template === null) return null
      // Fail-closed round-trip-safety validation
      // (compatibility-reviewer:
      // bridged-agent-template-not-json-roundtrip-safe): the result crosses
      // the JSON wire, so a live z.ZodSchema inputSchema.prompt/params or
      // outputSchema member and a programmatic `handleSteps` function would
      // be silently dropped/degraded — the child would run with a
      // structurally damaged AgentTemplate diverging from the
      // FetchAgentFromDatabaseFn contract the in-process path satisfies.
      // Instead: a structured error reply (the socket stays usable) naming
      // the offending members; the child settles a failed receipt, exactly
      // like the loop failing on the same template in-process.
      const offenses = findNonRoundTripSafeResultPaths(template)
      if (offenses.length > 0) {
        throw new Error(
          `bridged fetchAgentFromDatabase: the resolved AgentTemplate is not JSON-round-trip-safe and cannot cross the bridge without silent damage (${offenses.join('; ')})`,
        )
      }
      return template
    },
    consumeCreditsWithFallback: (params) =>
      deps.consumeCreditsWithFallback(
        rehydrateParams(
          params,
          logger,
          bridgeNonce,
        ) as unknown as Parameters<ConsumeCreditsWithFallbackFn>[0],
      ),
  }
  // The per-table marker nonce rides on the returned table so the
  // supervised-spawn seam can stamp it into the request envelope
  // (`rpcBridgeNonce`) for the child side (see bridge-protocol.ts's
  // collision-proof sentinel), and the in-flight stream cancel hook rides
  // alongside it so the bridge server's close() can tear down the provider
  // iterators a killed collector would otherwise keep consuming.
  //
  // INCREMENTAL streams (P2-T8c) drain through the SAME hook: every
  // incrementalStreams entry registers its cancel in activeStreamCancels, so
  // close()'s existing cancelInFlightStreams probe (a structural check on the
  // returned table — no NEW kill path) tears down every unfinished incremental
  // stream (abort + iterator.return) alongside the legacy collectors, and
  // removes them from the registry. A pending in-flight promptAiSdkStreamNext
  // request is a normal handler invocation: close()'s existing
  // BridgeClosedError kill path settles its reply — no second kill path here.
  return {
    ...handlers,
    bridgeNonce,
    ...(deps.receiveRunSteering ? { runSteeringEnabled: true as const } : {}),
    ...(deps.agentMailbox ? { agentMailboxEnabled: true as const } : {}),
    ...(journalOwnership ? { journalOwnership } : {}),
    ...(journalChunkReceiver
      ? { clearJournalTransfers: () => journalChunkReceiver.reset() }
      : {}),
    cancelInFlightStreams: () => {
      for (const cancel of activeStreamCancels) {
        try {
          cancel()
        } catch {
          // Teardown must never throw past close().
        }
      }
      activeStreamCancels.clear()
    },
  }
}

/**
 * Ensures a multi-file `requestFiles` bridge reply stays strictly under the
 * 16 MiB bridge per-message cap ({@link BRIDGE_MAX_MESSAGE_BYTES}).
 *
 * `read_files` allows up to 10 MiB per file and 20 MiB aggregate across a
 * multi-file call, which can exceed the 16 MiB NDJSON frame cap and destroy
 * the bridge socket. When the serialized reply exceeds `maxBytes` (default
 * {@link BRIDGE_MAX_STREAM_CHUNKS_BYTES} = 12 MiB, leaving envelope headroom),
 * items are kept greedily in request order while they fit and overflow items
 * are downgraded to schema-valid `too_large` error items with
 * `recovery: 'read_smaller_range'` (and their validated anchors omitted).
 */
export function boundBridgedReadFilesResponse(
  response: ParentValidatedReadFilesResponse,
  logger?: Logger,
  maxBytes: number = BRIDGE_MAX_STREAM_CHUNKS_BYTES,
): ParentValidatedReadFilesResponse {
  if (!response?.result || !Array.isArray(response.result.results)) {
    return response
  }
  const initialBytes = Buffer.byteLength(JSON.stringify(response), 'utf8')
  if (initialBytes <= maxBytes) {
    return response
  }

  const originalItems = response.result.results
  const anchorsByIndex = new Map<number, ParentValidatedReadAnchor>()
  for (const anchor of response.validatedAnchors ?? []) {
    anchorsByIndex.set(anchor.itemIndex, anchor)
  }

  const makeTooLargeItem = (
    item: (typeof originalItems)[number],
  ): (typeof originalItems)[number] => ({
    selector: item.selector,
    requestIndex: item.requestIndex,
    path: item.path,
    status: 'error',
    error: {
      code: 'too_large',
      message: `Read result omitted to stay within the ${BRIDGE_MAX_MESSAGE_BYTES}-byte supervised bridge limit; read fewer files per request or a smaller line range.`,
      retryable: true,
      recovery: 'read_smaller_range',
    },
  })

  const boundedItems = originalItems.map((item) =>
    item.status === 'error' ? item : makeTooLargeItem(item),
  )
  const keptAnchors: ParentValidatedReadAnchor[] = []

  // Measure the base envelope with all non-error items replaced by compact
  // `too_large` placeholders, then greedily restore items in request order.
  let runningBytes = Buffer.byteLength(
    JSON.stringify({
      ...response,
      result: {
        ...response.result,
        results: boundedItems,
      },
      validatedAnchors: [],
    }),
    'utf8',
  )

  let downgradedCount = 0
  for (let i = 0; i < originalItems.length; i++) {
    const item = originalItems[i]!
    if (item.status === 'error') continue
    const placeholder = boundedItems[i]!
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8')
    const placeholderBytes = Buffer.byteLength(
      JSON.stringify(placeholder),
      'utf8',
    )
    const anchor = anchorsByIndex.get(i)
    const anchorBytes = anchor
      ? Buffer.byteLength(JSON.stringify(anchor), 'utf8') + 1
      : 0
    const delta = itemBytes - placeholderBytes + anchorBytes
    if (runningBytes + delta <= maxBytes) {
      boundedItems[i] = item
      if (anchor) keptAnchors.push(anchor)
      runningBytes += delta
    } else {
      downgradedCount++
    }
  }

  const requested = boundedItems.length
  const ok = boundedItems.filter((item) => item.status === 'ok').length
  const partial = boundedItems.filter((item) => item.status === 'partial').length
  const failed = boundedItems.filter((item) => item.status === 'error').length
  const uniquePaths = new Set(boundedItems.map((item) => item.path)).size
  const status: 'ok' | 'partial' | 'error' =
    failed === requested && failed > 0
      ? 'error'
      : failed > 0 || partial > 0
        ? 'partial'
        : 'ok'

  if (downgradedCount > 0) {
    logger?.warn(
      {
        initialBytes,
        boundedBytes: runningBytes,
        maxBytes,
        requested,
        downgradedCount,
      },
      'Bounded oversized multi-file requestFiles bridge reply to stay under the bridge frame cap',
    )
  }

  return {
    ...response,
    result: {
      ...response.result,
      status,
      summary: {
        requested,
        ok,
        partial,
        failed,
        uniquePaths,
      },
      results: boundedItems,
    },
    validatedAnchors: keptAnchors,
  }
}
