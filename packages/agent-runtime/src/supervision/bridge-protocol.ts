/**
 * P2-T8b: shared parent↔child RPC bridge protocol.
 *
 * Transport: a Unix socket INSIDE the spawn's 0700 mkdtemp sandbox. Both
 * directions frame newline-delimited JSON (ndjson), mirroring the SDK ACP
 * ndJsonStream framing patterns. The supervisor's stdout settle contract is
 * UNTOUCHED: the child's stdout still carries EXACTLY ONE newline-terminated
 * `agentReceiptSchema` envelope, and the RPC never rides stdout/stderr.
 *
 * Wire messages:
 *  - child→parent request: { id: string, method: string, params: unknown }
 *  - parent reply (ok):    { id, ok: true, result: unknown }
 *  - parent reply (error): { id, ok: false, error: { message: string } }
 * Parent→child fire-and-forget notifications are NOT needed in slice 1: the
 * only parent→child data (prompt results) arrives as request replies.
 *
 * STREAMING LIMITATION (slice 1): `promptAiSdkStream` is bridged by the
 * parent handler collecting the chunk sequence and returning
 * `{ chunks: [...], result: <PromptResult> }`; the child reconstructs an
 * AsyncGenerator from the array. The collected sequence is BOUNDED by
 * BRIDGE_MAX_STREAM_CHUNKS_BYTES (strictly under the 16 MiB per-message cap
 * so the single stream reply ALWAYS encodes): chunk bytes beyond the budget
 * are dropped and the reply carries `truncated: true`, which the child logs
 * LOUDLY on stderr — a valid long stream truncates loudly instead of
 * overflowing the reply cap and settling a 'crashed' receipt the in-process
 * path could never produce.
 *
 * STREAMING, INCREMENTAL (P2-T8c): `promptAiSdkStreamStart` /
 * `promptAiSdkStreamNext` / `promptAiSdkStreamStop` bridge the SAME prompt
 * stream INCREMENTALLY — the parent keeps a bounded per-server registry of
 * started generators and each `next` round trip carries EXACTLY ONE chunk, so
 * no aggregation (and none of the full-collection truncation budget) is ever
 * needed; the per-reply cap is {@link BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES} and
 * a provably-oversized single chunk degrades into the structured
 * StreamTruncatedError-styled abort result
 * ({@link createStreamTruncationErrorResult}), never a socket destroy. The
 * legacy full-collection `promptAiSdkStream` method stays BYTE-IDENTICAL and
 * remains the fallback when a partial handler table does not supply the new
 * methods (see {@link isIncrementalStreamUnsupportedError}). Child→parent DISPLAY streaming still flows
 * incrementally via the fire-and-forget `sendSubagentChunk` /
 * `handleStepsLogChunk` RPCs. Those notifications carry a dedicated bounded
 * budget on the parent (MAX_CONCURRENT_BRIDGE_NOTIFIES, separate from
 * request/response traffic): at saturation the parent replies with a
 * structured 'bridge_notify_overflow' error, which the child client logs
 * LOUDLY on stderr — a saturated bridge is never a silent drop.
 *
 * STREAM TEARDOWN PARITY: the parent's built handler table
 * (buildSupervisedBridgeHandlers) exposes `cancelInFlightStreams`, which the
 * bridge server's close() invokes BEFORE killing the pending handlers: the
 * killed promptAiSdkStream collector cancels the underlying provider
 * iterator (abort the rehydrated signal + `iterator.return()`) exactly like
 * the consumer's early return on the in-process path, instead of buffering
 * chunks into an unbounded array with no consumer (continued provider spend
 * + memory growth).
 *
 * READ AUTHORITY: the parent authenticates original v4 read observations for
 * its host-pinned project and this table's host-issued run IDs. Only validated
 * raw basis/anchor facts cross the existing requestFiles response; the child
 * validates those facts against the returned source and mints a local v4 token.
 * Parent HMACs, callbacks, signing keys and approval authority do not cross.
 * Raw/legacy handler replies remain display-only.
 *
 * ErrorOr discipline: a handler failure NEVER throws across the bridge — it
 * is encoded as `{ ok: false, error: { message } }`. A malformed line or an
 * oversized message closes the socket (fail-closed).
 *
 * NOTE(P2-T1): request ids are a monotonic counter (`rpc-<n>`), not
 * crypto.randomUUID — the bridge needs correlation, not unguessability, and
 * socket authority comes from the owner-only sandbox directory, not id
 * secrecy. No Date.now/randomUUID in this module.
 */
import type { TrackEventFn } from '@codebuff/common/types/contracts/analytics'
import type { ReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'
import type { RawReadBasisV1 } from '@codebuff/common/util/raw-read-basis'
import type { ReadCapabilityIssuer } from '@codebuff/common/util/content-hash'
import type { ConsumeCreditsWithFallbackFn } from '@codebuff/common/types/contracts/billing'
import type {
  HandleStepsLogChunkFn,
  RequestFilesFn,
  RequestMcpToolDataFn,
  RequestOptionalFileFn,
  RequestToolCallFn,
  SendActionFn,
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
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredFn,
  RequestContextTrimInfo,
  StreamChunk,
} from '@codebuff/common/types/contracts/llm'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import { promptAborted } from '@codebuff/common/util/error'
import type { PromptResult } from '@codebuff/common/util/error'

/**
 * Every bridged method name. A handler-table key outside this list fails
 * closed at dispatch (error reply, never a crash).
 *
 * Slice-1 additions beyond the design's enumerated 15:
 *  - `fetchAgentFromDatabase` — REQUIRED for the child loop to resolve the
 *    spawned agent's template when it is not in `localAgentTemplates`
 *    (getAgentTemplate is the loop's first await). Its result is validated
 *    ROUND-TRIP-SAFE fail-closed before it crosses the JSON wire (see
 *    {@link findNonRoundTripSafeResultPaths}): a template carrying a live
 *    z.ZodSchema inputSchema.prompt/params or outputSchema member, or a
 *    programmatic `handleSteps` function, is REJECTED with a structured
 *    error naming the offending members — the child never receives a
 *    structurally damaged AgentTemplate silently diverging from the
 *    FetchAgentFromDatabaseFn contract the in-process path satisfies;
 *  - `consumeCreditsWithFallback` — bridging it keeps child-side paid-tool
 *    gating honest instead of silently free.
 *
 * Typed dep fields that are not JSON-native cross the bridge as
 * nonce-stamped wire markers and rehydrate parent-side (the per-dep
 * serializability rule holds modulo the marker protocol): notably
 * `addAgentStep`'s required `startTime: Date` — a live Date crosses as a
 * date marker and the parent's real dep receives a live `new Date(iso)`,
 * never the `{}` the plain-object sanitize walk alone would produce.
 *
 * Deliberately NOT bridged:
 *  - `databaseAgentCache` — a stateful Map handle with SYNCHRONOUS
 *    has/get/set, which cannot cross an async RPC boundary; the child
 *    reconstructs a fresh per-run Map (see child-entry.ts);
 *  - `getUserInfoFromApiKey` — its result carries a non-serializable Date
 *    column; the child fails closed to `null`.
 */
export const BRIDGE_METHODS = [
  'promptAiSdkStream',
  'promptAiSdk',
  'promptAiSdkStructured',
  'sendAction',
  'requestToolCall',
  'onExecutionActionStart',
  'onNativeToolObservation',
  'synchronizeWorkspace',
  'prepareRepositoryContext',
  'receiveRunSteering',
  'agentMailbox',
  'resolveMemoryAuthority',
  'readContextArchiveBodyPage',
  'searchContextArchive',
  'classifyPlaybookTerminalActions',
  'getPlaybookValidationEvidence',
  'authorizeToolRead',
  'requestFiles',
  'requestOptionalFile',
  'requestMcpToolData',
  'handleStepsLogChunk',
  'sendSubagentChunk',
  'trackEvent',
  'fetch',
  'startAgentRun',
  'appendRunJournal',
  'appendRunJournalChunk',
  'resolveRunOutcome',
  'checkSpecialistReadGaps',
  'finishAgentRun',
  'addAgentStep',
  'fetchAgentFromDatabase',
  'consumeCreditsWithFallback',
  // P2-T8c: INCREMENTAL promptAiSdkStream bridging. Appending to this array
  // is wire-safe for server/client (both read the same source). The legacy
  // full-collection `promptAiSdkStream` above stays unchanged; these new
  // methods pull one chunk per round trip so per-reply messages stay small.
  'promptAiSdkStreamStart',
  'promptAiSdkStreamNext',
  'promptAiSdkStreamStop',
] as const

export type BridgeMethod = (typeof BRIDGE_METHODS)[number]

const BRIDGE_METHOD_SET: ReadonlySet<string> = new Set(BRIDGE_METHODS)

export function isBridgeMethod(value: unknown): value is BridgeMethod {
  return typeof value === 'string' && BRIDGE_METHOD_SET.has(value)
}

/** Per-message size cap: 16 MiB, both directions. */
export const BRIDGE_MAX_MESSAGE_BYTES = 16 * 1024 * 1024

/**
 * Headroom reserved for the INCREMENTAL `promptAiSdkStreamNext` reply
 * ENVELOPE — the `{ id, ok, result }` wrapper plus the `{ done:false, chunk }`
 * result object and the trailing newline — so the per-reply chunk budget below
 * stays strictly UNDER {@link BRIDGE_MAX_MESSAGE_BYTES}. The real envelope is
 * only ~70 bytes (a short `rpc-<n>` id plus fixed JSON structure); 4 KiB is a
 * generous over-reserve that keeps the probe's accounting robust against id
 * growth and future envelope fields while staying negligible against 16 MiB.
 */
export const BRIDGE_STREAM_NEXT_REPLY_ENVELOPE_RESERVE_BYTES = 4 * 1024

/**
 * Per-reply budget for the INCREMENTAL promptAiSdkStream bridging
 * (`promptAiSdkStreamStart` / `promptAiSdkStreamNext` /
 * `promptAiSdkStreamStop`, P2-T8c). Each `next` reply carries at most ONE
 * chunk, so the aggregate full-collection truncation budget
 * {@link BRIDGE_MAX_STREAM_CHUNKS_BYTES} is NOT applied here — a budget over
 * a multi-chunk aggregate is meaningless when replies are per-chunk. This
 * constant DOCUMENTS the per-reply cap contract: the reply LINE (the
 * `{ id, ok, result:{ done:false, chunk } }` envelope plus newline) must fit
 * {@link BRIDGE_MAX_MESSAGE_BYTES} (16 MiB), so the CHUNK itself is bounded by
 * that cap MINUS {@link BRIDGE_STREAM_NEXT_REPLY_ENVELOPE_RESERVE_BYTES} — the
 * envelope overhead the raw chunk size would otherwise ignore. A single chunk
 * provably past this cap is answered with the structured
 * StreamTruncatedError-styled prompt-failure result
 * ({@link createStreamTruncationErrorResult}), never an oversized-encode
 * socket destroy that would settle a valid run as 'crashed'. Keeping the cap
 * strictly under the per-message cap mirrors
 * {@link BRIDGE_MAX_STREAM_CHUNKS_BYTES}: the reply path's
 * `encodeBridgeMessage` can never throw 'oversized' for a chunk this probe
 * admitted.
 */
export const BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES =
  BRIDGE_MAX_MESSAGE_BYTES - BRIDGE_STREAM_NEXT_REPLY_ENVELOPE_RESERVE_BYTES

/**
 * Byte budget for the parent-side collected `promptAiSdkStream` chunk
 * sequence, kept strictly under {@link BRIDGE_MAX_MESSAGE_BYTES} so the
 * single stream reply (chunks + the final PromptResult envelope) always
 * encodes: a valid long stream TRUNCATES (the reply carries `truncated: true`,
 * logged loudly child-side) instead of overflowing the per-message cap in the
 * reply path — an `encodeBridgeMessage` throw there destroys the socket and
 * settles a valid run as 'crashed', a failure the in-process path cannot
 * exhibit.
 */
export const BRIDGE_MAX_STREAM_CHUNKS_BYTES = 12 * 1024 * 1024

/**
 * Id of the parent→child close-notification reply the parent bridge server's
 * `close()` writes before destroying its sockets. The child client fails
 * closed with a typed BridgeClosedError on this id instead of routing it
 * through the pending-request lookup.
 */
export const BRIDGE_CLOSE_ID = 'bridge-close'

/** Child→parent request. */
export type BridgeRequest = {
  id: string
  method: string
  params: unknown
}

/** Parent reply — success. */
export type BridgeSuccess = {
  id: string
  ok: true
  result: unknown
}

/** Parent reply — failure (never throws across the bridge). */
export type BridgeFailure = {
  id: string
  ok: false
  error: { message: string; code?: string } & StreamRouteUpdate
}

export type BridgeReply = BridgeSuccess | BridgeFailure

export function isBridgeRequest(value: unknown): value is BridgeRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.method === 'string' &&
    record.method.length > 0
  )
}

export function isBridgeReply(value: unknown): value is BridgeReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id.length === 0) return false
  if (record.ok === true) return true
  if (record.ok === false) {
    const error = record.error
    return (
      !!error &&
      typeof error === 'object' &&
      !Array.isArray(error) &&
      typeof (error as Record<string, unknown>).message === 'string' &&
      ((error as Record<string, unknown>).code === undefined ||
        (typeof (error as Record<string, unknown>).code === 'string' &&
          ((error as Record<string, unknown>).code as string).length <= 128))
    )
  }
  return false
}

/** Protocol-level failure: the socket must close (fail-closed). */
export class BridgeProtocolError extends Error {
  readonly kind: 'malformed' | 'oversized'

  constructor(kind: 'malformed' | 'oversized', message: string) {
    super(message)
    this.name = 'BridgeProtocolError'
    this.kind = kind
  }
}

/** Typed error used to kill pending requests when the bridge closes. */
export class BridgeClosedError extends Error {
  constructor(message = 'bridge socket closed', options?: ErrorOptions) {
    super(message, options)
    this.name = 'BridgeClosedError'
  }
}

/**
 * Encodes one ndjson message as a newline-terminated line, enforcing the
 * per-message cap. Throws {@link BridgeProtocolError} for non-serializable
 * values (malformed) or oversized payloads — callers close the socket.
 */
export function encodeBridgeMessage(value: unknown): string {
  let line: string
  try {
    line = JSON.stringify(value)
  } catch (error) {
    throw new BridgeProtocolError(
      'malformed',
      `bridge message is not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (line === undefined) {
    throw new BridgeProtocolError(
      'malformed',
      'bridge message serialized to undefined',
    )
  }
  if (Buffer.byteLength(line, 'utf8') > BRIDGE_MAX_MESSAGE_BYTES) {
    throw new BridgeProtocolError(
      'oversized',
      `bridge message exceeds the ${BRIDGE_MAX_MESSAGE_BYTES}-byte cap`,
    )
  }
  return `${line}\n`
}

/**
 * Incremental ndjson line reader over a byte stream (Bun.Socket-ish or
 * node:net socket). Emits complete newline-terminated lines; a line beyond
 * the cap (or a partial buffer growing past it) raises a protocol error so
 * the caller can fail closed. Malformed JSON is the CALLER's concern: the
 * reader delivers raw lines.
 */
export function createNdjsonLineReader(options: {
  onLine: (line: string) => void
  onProtocolError: (error: BridgeProtocolError) => void
}): (chunk: Uint8Array) => void {
  const { onLine, onProtocolError } = options
  const decoder = new TextDecoder()
  let buffer = ''
  return (chunk) => {
    buffer += decoder.decode(chunk, { stream: true })
    for (;;) {
      const newlineIndex = buffer.indexOf('\n')
      if (newlineIndex === -1) {
        if (Buffer.byteLength(buffer, 'utf8') > BRIDGE_MAX_MESSAGE_BYTES) {
          const error = new BridgeProtocolError(
            'oversized',
            `bridge message exceeds the ${BRIDGE_MAX_MESSAGE_BYTES}-byte cap`,
          )
          buffer = ''
          onProtocolError(error)
        }
        return
      }
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      if (Buffer.byteLength(line, 'utf8') > BRIDGE_MAX_MESSAGE_BYTES) {
        onProtocolError(
          new BridgeProtocolError(
            'oversized',
            `bridge message exceeds the ${BRIDGE_MAX_MESSAGE_BYTES}-byte cap`,
          ),
        )
        continue
      }
      onLine(line)
    }
  }
}

// ── Incremental promptAiSdkStream bridging (P2-T8c) ───────────────────────

/** Parameters of the incremental `promptAiSdkStreamStart` bridge method. */
export type PromptAiSdkStreamStartParams = PromptAiSdkStreamParams

/** Parameters of the incremental `promptAiSdkStreamNext` bridge method. */
export type PromptAiSdkStreamNextParams = { streamId: string }

/** Parameters of the incremental `promptAiSdkStreamStop` bridge method. */
export type PromptAiSdkStreamStopParams = { streamId: string }

/**
 * Success result of `promptAiSdkStreamStart`.
 *
 * `contextWindowTokens` is the parent-resolved BYOK route context window for
 * this request's agent/model, relayed so a supervised child can update its
 * compaction budget (the loop's `onModelContextResolved` callback) on a
 * mid-run failover to a different-window model. OPTIONAL so partial handler
 * tables (which do not supply the `resolveModelContextWindow` dep) keep the
 * exact old reply shape — the child wrapper treats an absent field as "no
 * update" (fail-closed), never as a reset.
 */
export type PromptAiSdkStreamStartResult = {
  streamId: string
  contextWindowTokens?: number
}

/**
 * Result of `promptAiSdkStreamNext`:
 *  - `{ done: false, chunk }` — one chunk per round trip (small reply);
 *  - `{ done: true, result }` — the provider finished; the PromptResult is
 *    included and the stream is removed from the parent registry;
 *  - `{ done: true, result: <StreamTruncatedError-styled prompt failure> }` —
 *    a single oversized chunk could not encode (practically impossible): the
 *    failure is a STRUCTURED error-shaped reply, never a socket destroy.
 *
 * The provider-cost relay (`providerCostCents`) and the TELEMETRY RELAY
 * (`contextTrim` / `cacheDebugRequestBuilt` / `cacheDebugUsage`) ride the
 * DONE reply: the loop's `onCostCalculated` and the observational telemetry
 * callbacks fire DURING stream consumption — at/near the final usage chunk —
 * so the values are fully captured parent-side by the injected captors when
 * the iterator returns (see the cost-relay / telemetry-relay notes by the
 * prompt param type aliases below). OPTIONAL so partial handler tables keep
 * the exact old reply shape.
 */
export type StreamRouteUpdate = {
  /** `null` clears a previous seed; omitted means not reported. */
  resolvedContextWindowTokens?: number | null
  /** Only bounded capability facts, never raw route or provider config. */
  resolvedModelRoute?: Parameters<NonNullable<PromptAiSdkStreamParams['onModelRouteResolved']>>[0]
}

export class BridgedStreamRouteError extends Error {
  readonly code?: string

  constructor(error: unknown, readonly routeUpdate: StreamRouteUpdate) {
    super(error instanceof Error ? error.message : String(error), { cause: error })
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
      this.code = error.code
    }
  }
}

export function projectStreamRouteUpdate(value: unknown): StreamRouteUpdate {
  if (!value || typeof value !== 'object') return {}
  const { resolvedContextWindowTokens: window, resolvedModelRoute: route } = value as StreamRouteUpdate
  const positive = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n > 0
  return {
    ...(window === null || positive(window) ? { resolvedContextWindowTokens: window } : {}),
    ...(route && typeof route === 'object' && !Array.isArray(route) ? {
      resolvedModelRoute: {
        ...(typeof route.model === 'string' ? { model: route.model.slice(0, 256) } : {}),
        ...(typeof route.providerId === 'string' ? { providerId: route.providerId.slice(0, 128) } : {}),
        ...(positive(route.contextWindowTokens) ? { contextWindowTokens: route.contextWindowTokens } : {}),
        ...(positive(route.maxOutputTokens) ? { maxOutputTokens: route.maxOutputTokens } : {}),
        ...(typeof route.supportsTools === 'boolean' ? { supportsTools: route.supportsTools } : {}),
        ...(typeof route.supportsVision === 'boolean' ? { supportsVision: route.supportsVision } : {}),
        ...(typeof route.supportsStructuredOutput === 'boolean' ? { supportsStructuredOutput: route.supportsStructuredOutput } : {}),
        ...(route.reasoningReplay === 'required' || route.reasoningReplay === 'none' ? { reasoningReplay: route.reasoningReplay } : {}),
      },
    } : {}),
  }
}

export type PromptAiSdkStreamNextResult = StreamRouteUpdate & (
  | { done: false; chunk: StreamChunk }
  | {
      done: true
      result?: PromptResult<string | null>
      providerCostCents?: number
      /**
       * Parent-captured request-context-trim telemetry (the loop's
       * `onRequestContextTrimmed` payload), relayed so the supervised
       * child's callback fires like the in-process path. OPTIONAL: absent =
       * no trim event (partial handler tables / quiet providers).
       */
      contextTrim?: RequestContextTrimInfo
      /**
       * Parent-captured cache-debug provider-request-built payload (the
       * loop's `onCacheDebugProviderRequestBuilt` argument), relayed so the
       * supervised child's callback fires like the in-process path.
       * Size-guarded parent-side at 1 MB: an oversize provider rawBody
       * degrades to `{ provider, rawBodyDropped: true, bytes }` so the relay
       * never risks the per-message bridge cap. OPTIONAL: absent = no event.
       */
      cacheDebugRequestBuilt?: BridgedCacheDebugRequestBuilt
      /**
       * Parent-captured cache-debug usage telemetry (the loop's
       * `onCacheDebugUsageReceived` payload), relayed so the supervised
       * child's callback fires like the in-process path. OPTIONAL: absent =
       * no usage event.
       */
      cacheDebugUsage?: CacheDebugUsageData
    }
)

/**
 * PromptResult-styled failure returned for a SINGLE incremental-stream chunk
 * that could not encode within the per-reply cap (practically impossible for
 * AI SDK StreamChunks; the pre-encode probe is the backstop). The wording
 * carries the StreamTruncatedError naming convention so reviewers see the
 * shared contract with the legacy full-collection budget: an oversized stream
 * DEGRADES LOUDLY into a structured abort failure the child surfaces, never a
 * silent drop and never an oversized-encode socket destroy.
 */
export function createStreamTruncationErrorResult(
  streamId: string,
  chunkBytes: number,
): PromptResult<string | null> {
  return promptAborted(
    `StreamTruncatedError: incremental bridged stream ${streamId} dropped a single chunk serializing to ${chunkBytes} bytes, past the ${BRIDGE_MAX_STREAM_NEXT_REPLY_BYTES}-byte per-message cap; the remaining chunks were not delivered`,
  )
}

/**
 * SELF-CONTAINED fallback-decision helper for the incremental promptAiSdkStream
 * path (P2-T8c). The child wrapper calls `promptAiSdkStreamStart` first; when
 * the parent's handler table is PARTIAL (it does not supply the new methods —
 * e.g. raw dep tables in tests / the plain bridge harness), dispatch answers
 * with the parent's structured
 * `bridge method not supplied by the parent: <method>` failure reply, and the
 * wrapper must fall back to the LEGACY full-collection `promptAiSdkStream`
 * call (exact pre-incremental behavior). This helper is the single decision
 * rule shared by both retries (start-missing and next-missing) so there is no
 * second lookup path; exported so it is directly unit-testable against both
 * structured reply shapes.
 *
 * A table that supplies start but not next is the pathological partial case:
 * the child wrapper also stops the started stream (best-effort) before falling
 * back, so no registry entry leaks (see child-bridge-client.ts).
 */
export function isIncrementalStreamUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.startsWith('bridge method not supplied by the parent:') &&
    (message.includes('promptAiSdkStreamStart') ||
      message.includes('promptAiSdkStreamNext'))
  )
}

// ── Wire markers for non-serializable param members ────────────────────────
// The child replaces non-serializable param members (AbortSignal instances,
// logger objects, live Date instances) with nonce-stamped markers before
// sending; the parent
// rehydrates them with its own live values (see child-bridge-client.ts /
// parent-bridge-server.ts). Remaining function-valued members (optional
// callback hooks such as onCostCalculated) are dropped by the sanitizer.
//
// COLLISION-PROOF SENTINEL: a marker is recognized parent-side ONLY when it
// carries the exact per-table `nonce` minted alongside the handler table
// (buildSupervisedBridgeHandlers) and shared with the child through the
// request envelope (`rpcBridgeNonce`, stamped by the supervised-spawn seam).
// Agent-authored param data that happens to carry the `__openbuffBridge` key
// — with a different nonce, or none at all (e.g. the legacy content-only
// `{ __openbuffBridge: 'logger' }` shape below) — is DATA: it crosses the
// bridge verbatim and is never substituted parent-side with a live Logger, a
// fresh AbortSignal, or a live Date.
export const BRIDGE_MARKER_KEY = '__openbuffBridge'

export type BridgeMarkerKind = 'logger' | 'signal' | 'date'

/** A nonce-stamped wire marker (see the collision-proof sentinel note above). */
export type BridgeWireMarker = {
  __openbuffBridge: BridgeMarkerKind
  nonce: string
}

/** Mints a nonce-stamped wire marker for `kind` (child-side sanitizer).
 * Date markers use {@link createBridgeDateWireMarker} (three-key shape). */
export function createBridgeWireMarker(
  kind: Exclude<BridgeMarkerKind, 'date'>,
  nonce: string,
): BridgeWireMarker {
  return { [BRIDGE_MARKER_KEY]: kind, nonce }
}

/**
 * True ONLY when `value` is an EXACT pure wire marker of `kind` stamped with
 * EXACTLY `nonce` — i.e. precisely the two-key object
 * `{ __openbuffBridge: kind, nonce }` that {@link createBridgeWireMarker}
 * emits. A mismatching or absent nonce, or extra agent-authored members
 * riding alongside a correct nonce, means the value is DATA and must cross
 * the bridge verbatim — this exact-shape/exact-nonce gate is the
 * collision-proof sentinel.
 */
export function isBridgeWireMarker(
  value: unknown,
  kind: Exclude<BridgeMarkerKind, 'date'>,
  nonce: string,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length !== 2) return false
  return record[BRIDGE_MARKER_KEY] === kind && record.nonce === nonce
}

/**
 * True for ANY `__openbuffBridge`-keyed marker-shaped object (any marker
 * kind, any nonce). NOT a recognition predicate: the child sanitizer uses it to
 * pass already-marked values through untouched instead of re-processing
 * them; only {@link isBridgeWireMarker} with the exact nonce authorizes
 * parent-side substitution.
 */
export function isBridgeMarkerShaped(
  value: unknown,
): value is { __openbuffBridge: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const kind = (value as Record<string, unknown>)[BRIDGE_MARKER_KEY]
  return kind === 'logger' || kind === 'signal' || kind === 'date'
}

/**
 * Legacy content-only markers (the pre-nonce wire shape). They are NEVER
 * recognized parent-side: a `__openbuffBridge`-keyed object without the
 * exact per-table nonce crosses the bridge as data. The child sanitizer
 * emits them only when the request carries no `rpcBridgeNonce` (raw handler
 * tables, which never rehydrated), preserving that historical wire shape.
 */
export const BRIDGE_LOGGER_MARKER = { __openbuffBridge: 'logger' } as const
export const BRIDGE_SIGNAL_MARKER = { __openbuffBridge: 'signal' } as const

// ── Date wire marker ───────────────────────────────────────────────
// A live Date param (e.g. AddAgentStepFn's required `startTime: Date`) cannot
// survive the plain-object sanitize walk: Object.entries of a Date has no own
// enumerable properties, so the child would deliver `{}` where the in-process
// path delivers a Date. Instead the child emits this THREE-key nonce-stamped
// marker and the parent rehydrates a live `new Date(iso)` on an exact nonce
// match — the same collision-proof sentinel as logger/signal, extended with
// the ISO payload. An `__openbuffBridge: 'date'` object with a mismatching
// nonce, a non-string `iso`, or extra agent-authored members is DATA and
// crosses verbatim.

/** A nonce-stamped Date wire marker (child-side sanitizer emission). */
export type BridgeDateWireMarker = {
  __openbuffBridge: 'date'
  nonce: string
  iso: string
}

/** Mints a nonce-stamped Date wire marker for a live `Date` param. */
export function createBridgeDateWireMarker(
  date: Date,
  nonce: string,
): BridgeDateWireMarker {
  return { [BRIDGE_MARKER_KEY]: 'date', nonce, iso: date.toISOString() }
}

/**
 * True ONLY for the EXACT three-key pure date marker
 * `{ __openbuffBridge: 'date', nonce, iso }` stamped with EXACTLY `nonce`
 * (see {@link createBridgeDateWireMarker}). A mismatching or absent nonce, a
 * non-string `iso`, or extra agent-authored members means DATA: it crosses
 * the bridge verbatim and is never rehydrated into a live Date.
 */
export function isBridgeDateWireMarker(
  value: unknown,
  nonce: string,
): value is BridgeDateWireMarker {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 3) return false
  return (
    record[BRIDGE_MARKER_KEY] === 'date' &&
    record.nonce === nonce &&
    typeof record.iso === 'string'
  )
}

/**
 * Bounded stderr diagnostic logger shared by both bridge sides. Diagnostics
 * go to stderr ONLY (never parsed into receipts / bridge messages) and are
 * size-capped per line so a logging loop cannot balloon the 64 KiB stderr
 * capture cap into silence.
 */
export function createBridgeStderrLogger(scope: string): Logger {
  const write = (
    level: 'debug' | 'info' | 'warn' | 'error',
    data: unknown,
    msg?: string,
  ): void => {
    let detail = ''
    try {
      detail = JSON.stringify(data) ?? ''
    } catch {
      detail = '[unserializable]'
    }
    if (detail.length > 2_000) detail = `${detail.slice(0, 2_000)}…`
    process.stderr.write(
      `[${scope}] ${level}${msg ? `: ${msg}` : ''}${detail ? ` ${detail}` : ''}\n`,
    )
  }
  return {
    debug: (data, msg) => {
      write('debug', data, msg)
    },
    info: (data, msg) => {
      write('info', data, msg)
    },
    warn: (data, msg) => {
      write('warn', data, msg)
    },
    error: (data, msg) => {
      write('error', data, msg)
    },
  }
}

// ── Result round-trip-safety validation (fail-closed) ──────────────

/** Bounded walk depth for {@link findNonRoundTripSafeResultPaths}. */
const RESULT_SAFETY_WALK_MAX_DEPTH = 12

/** Bounded number of reported offending paths per validation. */
const RESULT_SAFETY_MAX_OFFENSES = 8

function isZodSchemaLike(record: Record<string, unknown>): boolean {
  return (
    typeof record.parse === 'function' && typeof record.safeParse === 'function'
  )
}

/**
 * Paths of members of a parent-side handler RESULT that cannot survive the
 * JSON round trip intact. Used to fail closed BEFORE a structurally damaged
 * value crosses the wire (the bridged `fetchAgentFromDatabase` result: a
 * template carrying a programmatic `handleSteps` function or live
 * `z.ZodSchema` inputSchema.prompt/params / outputSchema instances would
 * otherwise reach the child with those members dropped/degraded — a silent
 * divergence from the contract the in-process path satisfies):
 *  - function-valued members are DROPPED by JSON.stringify;
 *  - live zod schema instances degrade to partial plain objects (their
 *    runtime internals are not own enumerable properties);
 *  - live Date instances degrade to ISO strings.
 * Bounded: the walk stops at a fixed depth and reports at most
 * {@link RESULT_SAFETY_MAX_OFFENSES} paths — a diagnostic, not an audit.
 */
export function findNonRoundTripSafeResultPaths(value: unknown): string[] {
  const offenses: string[] = []
  const walk = (node: unknown, path: string, depth: number): void => {
    if (offenses.length >= RESULT_SAFETY_MAX_OFFENSES) return
    if (typeof node === 'function') {
      offenses.push(
        `${path || '<result>'}: function-valued member (dropped by JSON.stringify)`,
      )
      return
    }
    if (node === null || typeof node !== 'object') return
    if (depth > RESULT_SAFETY_WALK_MAX_DEPTH) return
    if (node instanceof Date) {
      offenses.push(
        `${path || '<result>'}: live Date instance (degrades to an ISO string across the JSON wire)`,
      )
      return
    }
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1))
      return
    }
    const record = node as Record<string, unknown>
    if (isZodSchemaLike(record)) {
      offenses.push(
        `${path || '<result>'}: live zod schema instance (degrades to a partial plain object across the JSON wire)`,
      )
      return
    }
    for (const [key, item] of Object.entries(record)) {
      walk(item, path ? `${path}.${key}` : key, depth + 1)
    }
  }
  walk(value, '', 0)
  return offenses
}

// ── Per-method wire shapes derived from the real dep signatures ───────────

/**
 * Wire shape of the parent-captured `onCacheDebugProviderRequestBuilt`
 * payload. Normal case: the callback's argument verbatim. Size-guarded case
 * (see the TELEMETRY RELAY note below): a provider rawBody whose
 * serialization exceeds the 1 MB captor guard degrades to the
 * `rawBodyDropped` variant so the relay never risks the per-message cap.
 */
export type BridgedCacheDebugRequestBuilt =
  | { provider: string; rawBody: unknown; normalizedBody?: unknown }
  | { provider: string; rawBodyDropped: true; bytes: number }

/**
 * Per-request observational telemetry captors (the TELEMETRY RELAY
 * counterpart of the cost captor; minted by makeTelemetryCaptors in
 * parent-bridge-server.ts): each callback is a plain VOID assignment that
 * NEVER throws and stores its latest argument (LAST-WRITE-WINS per slot);
 * `read()` returns only the slots that fired so the reply spread stays
 * byte-identical when nothing fired.
 */
export type TelemetryCaptors = {
  callbacks: {
    onRequestContextTrimmed: (info: RequestContextTrimInfo) => void
    onCacheDebugProviderRequestBuilt: (
      payload: BridgedCacheDebugRequestBuilt,
    ) => void
    onCacheDebugUsageReceived: (usage: CacheDebugUsageData) => void
  }
  read: () => {
    contextTrim?: RequestContextTrimInfo
    cacheDebugRequestBuilt?: BridgedCacheDebugRequestBuilt
    cacheDebugUsage?: CacheDebugUsageData
  }
}

/** Wire result of the bridged `promptAiSdkStream` (streaming limitation). */
export type BridgedPromptStreamResult = StreamRouteUpdate & {
  chunks: StreamChunk[]
  result: PromptResult<string | null>
  /**
   * Set when aggregate chunk bytes exceeded
   * {@link BRIDGE_MAX_STREAM_CHUNKS_BYTES}: the dropped tail kept the reply
   * under the per-message cap. The child logs this LOUDLY on stderr — a
   * bounded bridge is never a silent drop.
   */
  truncated?: boolean
  /**
   * Parent-resolved BYOK route context window for this request's agent/model,
   * relayed so a supervised child can update its compaction budget (the
   * loop's `onModelContextResolved` callback) on a mid-run failover to a
   * different-window model — the legacy full-collection path carries the
   * SAME relay as the incremental `promptAiSdkStreamStart` reply. OPTIONAL:
   * partial handler tables (which do not supply the
   * `resolveModelContextWindow` dep) keep the exact old reply shape.
   */
  contextWindowTokens?: number
  /**
   * Provider cost in cents captured PARENT-SIDE by the injected
   * `onCostCalculated` captor during stream collection, relayed so the
   * supervised child can credit its loop's cost accounting (creditsUsed /
   * BYOK telemetry) the way the in-process path does. OPTIONAL so partial
   * handler tables keep the exact old reply shape.
   */
  providerCostCents?: number
  /**
   * Parent-captured request-context-trim telemetry (the loop's
   * `onRequestContextTrimmed` payload), relayed so the supervised child's
   * callback fires like the in-process path. OPTIONAL: absent = no trim
   * event (partial handler tables / quiet providers).
   */
  contextTrim?: RequestContextTrimInfo
  /**
   * Parent-captured cache-debug provider-request-built payload (the loop's
   * `onCacheDebugProviderRequestBuilt` argument), relayed so the supervised
   * child's callback fires like the in-process path. Size-guarded
   * parent-side at 1 MB: an oversize provider rawBody degrades to
   * `{ provider, rawBodyDropped: true, bytes }` so the relay never risks the
   * per-message bridge cap. OPTIONAL: absent = no event.
   */
  cacheDebugRequestBuilt?: BridgedCacheDebugRequestBuilt
  /**
   * Parent-captured cache-debug usage telemetry (the loop's
   * `onCacheDebugUsageReceived` payload), relayed so the supervised child's
   * callback fires like the in-process path. OPTIONAL: absent = no usage
   * event.
   */
  cacheDebugUsage?: CacheDebugUsageData
}

/** Wire params/result of the bridged `fetch` (Response reconstructed child-side). */
export type BridgedFetchParams = {
  input: string
  init?: {
    method?: string
    headers?: Record<string, string>
    body?: string
  }
}

export type BridgedFetchResult = {
  status: number
  statusText: string
  headers: Record<string, string>
  bodyText: string
}

/**
 * COST RELAY (prompt-family callbacks): the loop's `onCostCalculated` (and
 * every other function-valued prompt-param callback) is DROPPED by the child
 * sanitizer at the wire — the parent's real prompt dep never receives it, so
 * the provider cost sdk/src/impl/llm.ts computes would be discarded and the
 * supervised child would under-count `creditsUsed` and BYOK cost telemetry.
 * Instead the PARENT injects a per-request captor into the rehydrated params;
 * the captured cost rides the prompt/stream replies as `providerCostCents`
 * (BridgedPromptStreamResult / the PromptAiSdkStreamNextResult DONE variant),
 * and the child wrapper re-applies it to the loop's callback locally. For
 * `promptAiSdk` / `promptAiSdkStructured` the relay rides as an EXTRA MEMBER
 * on the returned PromptResult-shaped object — the handler spreads it in and
 * the child strips it before re-validation/return (no PromptResult type
 * change).
 *
 * TELEMETRY RELAY (same pattern): the loop's `onRequestContextTrimmed` and
 * the two cache-debug callbacks (`onCacheDebugProviderRequestBuilt` /
 * `onCacheDebugUsageReceived`) are FUNCTIONS dropped by the same sanitizer —
 * the parent injects per-request captors for them too, and the captured
 * observational telemetry rides the replies as `contextTrim` /
 * `cacheDebugRequestBuilt` / `cacheDebugUsage` (BridgedPromptStreamResult /
 * the DONE variant of PromptAiSdkStreamNextResult; extra members on the
 * promptAiSdk / promptAiSdkStructured reply objects), and the child wrapper
 * re-applies them to the loop's callbacks locally — full observational
 * parity with the in-process path (no runtime effect). LAST-WRITE-WINS per
 * slot: `onCacheDebugProviderRequestBuilt` may in principle fire more than
 * once per request. `rawBody` can be a huge provider request body, so the
 * parent size-guards `cacheDebugRequestBuilt` at 1 MB (oversize degrades to
 * `{ provider, rawBodyDropped: true, bytes }`). OPTIONAL members (absent =
 * no event) keep partial handler tables byte-identical.
 */
export type PromptAiSdkStreamParams = Parameters<PromptAiSdkStreamFn>[0]
export type PromptAiSdkParams = Parameters<PromptAiSdkFn>[0]
export type PromptAiSdkStructuredParams = Parameters<PromptAiSdkStructuredFn>[0]
export type {
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredFn,
  TrackEventFn,
  SendActionFn,
  RequestToolCallFn,
  RequestFilesFn,
  RequestOptionalFileFn,
  RequestMcpToolDataFn,
  HandleStepsLogChunkFn,
  SendSubagentChunkFn,
  StartAgentRunFn,
  FinishAgentRunFn,
  AddAgentStepFn,
  FetchAgentFromDatabaseFn,
  ConsumeCreditsWithFallbackFn,
  Logger,
}

/** Facts authenticated by this parent table, correlated to one returned item. */
export type ParentValidatedReadAnchor = {
  itemIndex: number
  path: string
  selector: 'file' | 'range'
  anchor: {
    startLine: number
    endLine: number
    contentHash: string
    rawBasis: RawReadBasisV1
  }
}

/** The existing requestFiles RPC's parent-owned response; never a peer claim. */
export type ParentValidatedReadFilesResponse = {
  kind: 'parent_validated_read_files'
  version: 1
  bridgeNonce: string
  issuer?: ReadCapabilityIssuer
  result: ReadFilesResultV1
  validatedAnchors: ParentValidatedReadAnchor[]
}

/** Replace header copies only; sourceContent and source text stay untouched. */
export function rewriteBridgedRangeHeader(
  content: string,
  token?: string,
): string {
  return content.replace(/^\[RANGE_BLOCK [^\n]*\]\n/, (header) =>
    header
      .replace(
        /readCapability=[^;\s\]]+/g,
        `readCapability=${token ?? 'omitted'}`,
      )
      .replace(
        /readCapability:\s*"[^"]*"/g,
        `readCapability: "${token ?? 'omitted'}"`,
      )
      .replace(/basedOnRead="[^"]*"/g, `basedOnRead="${token ?? 'omitted'}"`),
  )
}

/** Authority follows the requested item and bounds, never just a returned path. */
export function bridgedReadMatchesRequest(
  item: ReadFilesResultV1['results'][number],
  params: Parameters<RequestFilesFn>[0],
  itemIndex: number,
): boolean {
  if (
    !item ||
    item.requestIndex !== itemIndex ||
    !Array.isArray(params.filePaths)
  )
    return false
  if (itemIndex < params.filePaths.length) {
    return item.selector === 'file' && item.path === params.filePaths[itemIndex]
  }
  const range = params.ranges?.[itemIndex - params.filePaths.length]
  if (
    !range ||
    item.selector !== 'range' ||
    item.path !== range.path ||
    item.status !== 'ok'
  )
    return false
  const requestedStart = Math.max(1, range.startLine ?? 1)
  const requestedEnd = range.endLine ?? Math.max(1, item.totalLines)
  return (
    item.startLine === requestedStart &&
    item.endLine <= requestedEnd &&
    item.endLine >= Math.min(requestedEnd, Math.max(1, item.totalLines))
  )
}

/** Drop authority claims from ordinary callback data before transporting it. */
export function stripBridgedReadAuthority(
  result: ReadFilesResultV1,
): ReadFilesResultV1 {
  if (!result || typeof result !== 'object' || !Array.isArray(result.results))
    return result
  const strip = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return value
    const clean = { ...(value as Record<string, unknown>) }
    for (const field of [
      'editAnchor',
      'rawBasis',
      'readCapability',
      'rawSourceContent',
      'capability',
      'capabilities',
    ])
      delete clean[field]
    if (Array.isArray(clean.slices)) clean.slices = clean.slices.map(strip)
    if (clean.selector === 'range' && typeof clean.content === 'string')
      clean.content = rewriteBridgedRangeHeader(clean.content)
    return clean
  }
  return {
    ...result,
    results: result.results.map((item) => strip(item) as typeof item),
  }
}
