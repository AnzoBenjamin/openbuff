/**
 * P2-T8b: child-side RPC bridge client.
 *
 * Connects to the parent bridge server's Unix socket (node:net — cross-runtime
 * safe in Bun, see parent-bridge-server.ts) and exposes
 * {@link buildBridgedChildDeps}: a deps object implementing the SAME dep names
 * as the parent via RPC. Request/response methods await the reply;
 * fire-and-forget methods (sendAction, handleStepsLogChunk, sendSubagentChunk,
 * trackEvent) send without awaiting an ack beyond socket write acceptance, and
 * their failure replies (e.g. 'bridge_notify_overflow' at the parent's bounded
 * notify budget) are logged loudly on stderr — never silently dropped.
 *
 * Params sanitation (the wire is JSON): AbortSignal instances, logger-like
 * objects, and live Date instances are replaced with nonce-stamped wire
 * markers (see
 * bridge-protocol.ts's collision-proof sentinel) that the parent rehydrates
 * ONLY on an exact nonce match; the nonce reaches the child through the
 * request envelope (`rpcBridgeNonce`) and is supplied to
 * {@link buildBridgedChildDeps}. Function-valued members are dropped.
 * Child-side cancellation is LOCAL: when the child's own
 * signal aborts or the socket closes, the pending RPC rejects promptly
 * (fail-closed — the loop settles a failed receipt instead of hanging to the
 * supervisor deadline).
 *
 * NOTE(P2-T1): request ids are a monotonic counter (see bridge-protocol.ts).
 */
import * as net from 'node:net'

import { recordDecisionDurabilitySchema } from '@codebuff/common/tools/params/tool/record-decision'

import { MemoryAuthorityModeSchema } from '@codebuff/common/types/memory-v2'
import z from 'zod/v4'
import { encodeReadCapabilityToken } from '@codebuff/common/util/content-hash'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import {
  parseRawReadBasis,
  rawReadBasisV1Schema,
} from '@codebuff/common/util/raw-read-basis'
import type {
  ReadFilesResultV1,
  ReadFilesItemV1,
} from '@codebuff/common/tools/results/filesystem'
import type { RequestFilesFn } from '@codebuff/common/types/contracts/client'
import { authenticateReadFilesItem } from '../util/authenticated-read-source'
import {
  isAiSdkJsonSchemaEnvelope,
  isLiveZodSchema,
  serializeSchemaMemberForTransport,
} from '@codebuff/common/templates/agent-validation'
import { projectHostToolInputSchema } from '@codebuff/common/util/json-schema'

import type { ConsumeCreditsWithFallbackFn } from '@codebuff/common/types/contracts/billing'
import type { FetchAgentFromDatabaseFn } from '@codebuff/common/types/contracts/database'
import type { SendActionFn } from '@codebuff/common/types/contracts/client'
import type { TrackEventFn } from '@codebuff/common/types/contracts/analytics'
import type { PromptResult as PromptResultType } from '@codebuff/common/util/error'

import {
  BRIDGE_CLOSE_ID,
  BRIDGE_LOGGER_MARKER,
  BRIDGE_SIGNAL_MARKER,
  BridgeClosedError,
  BridgeProtocolError,
  BridgedStreamRouteError,
  projectStreamRouteUpdate,
  createBridgeDateWireMarker,
  createBridgeStderrLogger,
  createBridgeWireMarker,
  createNdjsonLineReader,
  encodeBridgeMessage,
  isBridgeMarkerShaped,
  isBridgeReply,
  isIncrementalStreamUnsupportedError,
  stripBridgedReadAuthority,
  rewriteBridgedRangeHeader,
  bridgedReadMatchesRequest,
  type ParentValidatedReadFilesResponse,
  type BridgedFetchParams,
  type BridgedFetchResult,
  type BridgedPromptStreamResult,
  type BridgeMethod,
  type PromptAiSdkFn,
  type PromptAiSdkParams,
  type PromptAiSdkStreamFn,
  type PromptAiSdkStreamNextResult,
  type PromptAiSdkStreamParams,
  type PromptAiSdkStreamStartParams,
  type PromptAiSdkStreamStartResult,
  type PromptAiSdkStreamStopParams,
  type PromptAiSdkStructuredFn,
  type PromptAiSdkStructuredParams,
} from './bridge-protocol'

/** Connect timeout: a live socket accepts immediately; anything longer means
 * the parent is gone — fail closed instead of hanging. */
const CONNECT_TIMEOUT_MS = 10_000

const parentReadProofSchema = z
  .object({
    itemIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    path: z.string(),
    selector: z.enum(['file', 'range']),
    anchor: z
      .object({
        startLine: z.number().int().positive(),
        endLine: z.number().int().positive(),
        contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
        rawBasis: rawReadBasisV1Schema,
      })
      .strict(),
  })
  .strict()

/** Remint facts only from the owned host response, never from a peer anchor. */
function restoreBridgedReadFiles(
  reply: unknown,
  params: Parameters<RequestFilesFn>[0],
  bridgeNonce: string | undefined,
): ReadFilesResultV1 {
  const response = reply as Partial<ParentValidatedReadFilesResponse> | null
  const wrapped =
    response?.kind === 'parent_validated_read_files' &&
    response.version === 1 &&
    response.result &&
    Array.isArray(response.result.results)
  const data = wrapped ? response.result! : (reply as ReadFilesResultV1)
  const result = stripBridgedReadAuthority(data)
  if (!result || !Array.isArray(result.results)) return result
  // A compact whole source still provides read-only display on old/mismatched
  // wrappers; displaying text never upgrades its claims to raw authority.
  result.results = result.results.map((item, index) => {
    const raw = data.results[index]
    if (
      !item ||
      item.selector !== 'file' ||
      item.status === 'error' ||
      raw?.selector !== 'file' ||
      raw.status === 'error' ||
      typeof raw.rawSourceContent !== 'string' ||
      typeof item.content === 'string'
    )
      return item
    try {
      const displayed = {
        ...item,
        content: captureTextDocument(raw.rawSourceContent).observation,
      }
      delete displayed.contentOmittedForLength
      return displayed
    } catch {
      return item
    }
  })
  const issuer = params.capabilityIssuer
  if (
    !wrapped ||
    !bridgeNonce ||
    response.bridgeNonce !== bridgeNonce ||
    !issuer ||
    response.issuer?.projectId !== issuer.projectId ||
    response.issuer.runId !== issuer.runId ||
    !Array.isArray(response.validatedAnchors) ||
    Object.keys(response).some(
      (key) =>
        ![
          'kind',
          'version',
          'bridgeNonce',
          'issuer',
          'result',
          'validatedAnchors',
        ].includes(key),
    )
  )
    return result
  const parsedProofs = parentReadProofSchema
    .array()
    .safeParse(response.validatedAnchors)
  if (!parsedProofs.success) return result
  const counts = new Map<number, number>()
  for (const proof of parsedProofs.data)
    counts.set(proof.itemIndex, (counts.get(proof.itemIndex) ?? 0) + 1)
  for (const proof of parsedProofs.data) {
    const index = proof.itemIndex
    const item = result.results[index]
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      counts.get(index) !== 1 ||
      !item ||
      item.status !== 'ok' ||
      item.path !== proof.path ||
      item.selector !== proof.selector ||
      (item.selector !== 'file' && item.selector !== 'range') ||
      !item.complete ||
      item.metadataComplete !== true ||
      !bridgedReadMatchesRequest(item, params, index) ||
      !proof.anchor ||
      Object.keys(proof.anchor).sort().join(',') !==
        'contentHash,endLine,rawBasis,startLine'
    )
      continue
    try {
      const rawBasis = parseRawReadBasis(proof.anchor.rawBasis)
      const readCapability = encodeReadCapabilityToken({
        startLine: proof.anchor.startLine,
        endLine: proof.anchor.endLine,
        hash: proof.anchor.contentHash,
        rawBasis,
        scope: { ...issuer, path: item.path },
      })
      let candidate: ReadFilesItemV1 = {
        ...item,
        editAnchor: { ...proof.anchor, rawBasis, readCapability },
      }
      if (candidate.selector === 'file') {
        const original = data.results[index]
        if (
          original.selector !== 'file' ||
          original.status === 'error' ||
          typeof original.rawSourceContent !== 'string'
        )
          continue
        const { contentOmittedForLength: _omitted, ...whole } = candidate
        candidate = {
          ...whole,
          rawSourceContent: original.rawSourceContent,
          content: captureTextDocument(original.rawSourceContent, rawBasis)
            .observation,
        }
      }
      const verified = authenticateReadFilesItem(candidate, issuer)
      if (!verified) continue
      if (
        candidate.selector === 'range' &&
        typeof candidate.content === 'string'
      ) {
        candidate.content = rewriteBridgedRangeHeader(
          candidate.content,
          readCapability,
        )
      }
      result.results[index] = candidate
    } catch {
      // Malformed/partial source or proof stays display-only; no remint authority.
    }
  }
  return result
}

export type ChildBridgeClient = {
  /** Request/response RPC: awaits the parent's reply. */
  call: (
    method: BridgeMethod,
    params: unknown,
    options?: { timeoutMs?: number },
  ) => Promise<unknown>
  /** Fire-and-forget: resolves once the write is accepted by the socket. */
  notify: (method: BridgeMethod, params: unknown) => void
  /** Idempotent; closes the socket and rejects pending calls. */
  close: () => void
  /** Invoked once when the socket closes/errors (fail-closed signal). */
  onClose: (callback: (reason?: unknown) => void) => void
}

const DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS = 2 * 60 * 1000
const LONG_BRIDGE_REQUEST_TIMEOUT_MS = 30 * 60 * 1000
const PROVIDER_BRIDGE_REQUEST_TIMEOUT_MS = 10 * 60 * 1000

/** A timed-out RPC may still complete parent-side; callers must not retry it. */
export class BridgeRequestTimeoutError extends Error {
  readonly code = 'bridge_request_timeout'

  constructor(
    readonly method: BridgeMethod,
    readonly requestId: string,
    readonly timeoutMs: number,
  ) {
    super(
      `bridge request ${method} (${requestId}) timed out after ${timeoutMs}ms; the remote outcome is unconfirmed`,
    )
    this.name = 'BridgeRequestTimeoutError'
  }
}

function bridgeRequestTimeoutMs(method: BridgeMethod): number {
  if (
    method === 'agentMailbox' ||
    method === 'receiveRunSteering' ||
    method === 'requestToolCall'
  )
    return LONG_BRIDGE_REQUEST_TIMEOUT_MS
  if (
    method === 'fetch' ||
    method === 'promptAiSdk' ||
    method === 'promptAiSdkStructured' ||
    method === 'promptAiSdkStream' ||
    method === 'promptAiSdkStreamStart' ||
    method === 'promptAiSdkStreamNext'
  )
    return PROVIDER_BRIDGE_REQUEST_TIMEOUT_MS
  return DEFAULT_BRIDGE_REQUEST_TIMEOUT_MS
}

/**
 * Connects to the parent bridge socket. Rejects on connect failure/timeout.
 */
export function connectChildBridge(
  socketPath: string,
): Promise<ChildBridgeClient> {
  return new Promise<ChildBridgeClient>((resolve, reject) => {
    const socket = net.connect({ path: socketPath })
    let settled = false
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(
        new BridgeClosedError(
          `bridge connect timed out after ${CONNECT_TIMEOUT_MS}ms`,
        ),
      )
    }, CONNECT_TIMEOUT_MS)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      resolve(createChildBridgeClient(socket))
    })
    socket.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      socket.destroy()
      reject(
        error instanceof Error
          ? error
          : new BridgeClosedError(`bridge connect failed: ${String(error)}`),
      )
    })
  })
}

function createChildBridgeClient(socket: net.Socket): ChildBridgeClient {
  const logger = createBridgeStderrLogger('child-bridge')
  const pending = new Map<
    string,
    {
      resolve: (value: unknown) => void
      reject: (error: unknown) => void
      timeout: ReturnType<typeof setTimeout>
    }
  >()
  const timedOutRequests = new Set<string>()
  const closeCallbacks = new Set<(reason?: unknown) => void>()
  let nextRequestId = 0
  let nextNotifyId = 0
  let closed = false

  const failClosed = (error: unknown): void => {
    if (closed) return
    closed = true
    // A native transport error can precede the parent's close notification.
    // Keep closure typed while retaining the original transport error as cause;
    // malformed/oversized protocol failures keep their distinct classification.
    const rejection =
      error instanceof BridgeClosedError ||
      error instanceof BridgeProtocolError ||
      error instanceof BridgeRequestTimeoutError
        ? error
        : new BridgeClosedError('bridge socket closed', { cause: error })
    for (const entry of pending.values()) {
      clearTimeout(entry.timeout)
      entry.reject(rejection)
    }
    pending.clear()
    for (const callback of closeCallbacks) {
      try {
        callback(rejection)
      } catch {
        // A close callback must never break fail-closed teardown.
      }
    }
  }

  const readLine = createNdjsonLineReader({
    onLine: (line) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        failClosed(
          new BridgeProtocolError(
            'malformed',
            'parent sent a malformed bridge line',
          ),
        )
        socket.destroy()
        return
      }
      if (!isBridgeReply(parsed)) {
        failClosed(
          new BridgeProtocolError(
            'malformed',
            'parent sent a non-reply bridge line',
          ),
        )
        socket.destroy()
        return
      }
      if (parsed.id === BRIDGE_CLOSE_ID) {
        // The parent's close() notification: fail closed with the typed error
        // instead of routing through the pending-request lookup (it is not a
        // reply to any child request).
        failClosed(new BridgeClosedError('bridge closed by parent'))
        return
      }
      const entry = pending.get(parsed.id)
      if (!entry) {
        if (timedOutRequests.delete(parsed.id)) {
          logger.warn(
            { id: parsed.id },
            'late bridge reply for timed-out request ignored; remote outcome was unconfirmed',
          )
          return
        }
        // Replies to fire-and-forget notifications have no pending entry by
        // design — but a FAILURE reply (e.g. 'bridge_notify_overflow' at the
        // parent's bounded notify budget) must be LOUD, never silently
        // swallowed: a dropped display-stream chunk is a data-loss divergence
        // from the in-process path, where every chunk is delivered.
        if (parsed.id.startsWith('notify-') && !parsed.ok) {
          logger.warn(
            { id: parsed.id, error: parsed.error.message },
            'bridge notify failure: the parent refused/dropped a fire-and-forget notification',
          )
        }
        return
      }
      pending.delete(parsed.id)
      clearTimeout(entry.timeout)
      if (parsed.ok) {
        entry.resolve(parsed.result)
      } else {
        const routeUpdate = projectStreamRouteUpdate(parsed.error)
        const error = (Object.keys(routeUpdate).length
          ? new BridgedStreamRouteError(parsed.error.message, routeUpdate)
          : new Error(parsed.error.message)) as Error & { code?: string }
        if (parsed.error.code) error.code = parsed.error.code
        entry.reject(error)
      }
    },
    onProtocolError: (error) => {
      failClosed(error)
      socket.destroy()
    },
  })

  socket.on('data', (chunk) => {
    readLine(new Uint8Array(chunk))
  })
  socket.on('error', (error) => {
    logger.warn({ error: error.message }, 'bridge socket error; failing closed')
    failClosed(error)
  })
  socket.on('close', () => {
    failClosed(new BridgeClosedError('bridge socket closed'))
  })

  const writeMessage = (
    method: BridgeMethod,
    id: string | null,
    params: unknown,
  ): boolean => {
    if (closed) return false
    try {
      socket.write(
        encodeBridgeMessage(
          id === null
            ? { id: `notify-${method}`, method, params }
            : { id, method, params },
        ),
      )
      return true
    } catch (error) {
      logger.warn(
        {
          method,
          id,
          error: error instanceof Error ? error.message : String(error),
        },
        'bridge request write/encode failed; failing closed',
      )
      failClosed(error)
      return false
    }
  }

  return {
    call: (method, params, options) => {
      // Liveness check: after the parent server closed, Bun's node:net
      // emulation may not propagate the idle socket's 'close' event promptly,
      // so the `closed` flag alone is not enough — a destroyed socket must
      // reject instead of registering a pending request that never settles.
      if (closed || socket.destroyed) {
        return Promise.reject(new BridgeClosedError('bridge socket closed'))
      }
      const timeoutMs = options?.timeoutMs ?? bridgeRequestTimeoutMs(method)
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return Promise.reject(
          new RangeError('bridge request timeout must be a positive finite number'),
        )
      }
      nextRequestId += 1
      const id = `rpc-${nextRequestId}`
      return new Promise<unknown>((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (!pending.delete(id)) return
          if (timedOutRequests.size >= 128) {
            const oldest = timedOutRequests.values().next().value
            if (oldest) timedOutRequests.delete(oldest)
          }
          timedOutRequests.add(id)
          const error = new BridgeRequestTimeoutError(method, id, timeoutMs)
          logger.warn({ id, method, timeoutMs }, error.message)
          // A timed-out operation may still finish parent-side. Fail this
          // child closed so it cannot continue after an uncertain RPC or
          // accidentally retry the same side effect under a fresh request id.
          failClosed(error)
          socket.destroy()
          reject(error)
        }, timeoutMs)
        timeout.unref?.()
        pending.set(id, { resolve, reject, timeout })
        if (!writeMessage(method, id, params)) {
          pending.delete(id)
          clearTimeout(timeout)
          reject(new BridgeClosedError('bridge socket closed before write'))
        }
      })
    },
    notify: (method, params) => {
      // Fire-and-forget: no ack beyond socket write acceptance. A UNIQUE
      // per-notification id (distinct from call ids) lets the parent's
      // failure replies be recognized and logged child-side (never silently
      // swallowed) and keeps them outside the parent's request budget: the
      // parent gives notifications their own bounded budget
      // ('bridge_notify_overflow' at saturation — see parent-bridge-server.ts
      // MAX_CONCURRENT_BRIDGE_NOTIFIES).
      nextNotifyId += 1
      writeMessage(method, `notify-${method}-${nextNotifyId}`, params)
    },
    close: () => {
      if (closed) return
      socket.destroy()
      failClosed(new BridgeClosedError('child bridge client closed'))
    },
    onClose: (callback) => {
      closeCallbacks.add(callback)
    },
  }
}

// ── Params sanitation ──────────────────────────────────────────────────────

const SANITIZE_MAX_DEPTH = 12

/**
 * Converts live params into JSON-safe wire params:
 *  - AbortSignal → a nonce-stamped signal marker (the parent rehydrates a
 *    fresh never-aborted signal ONLY on an exact nonce match; child-side
 *    cancellation is local);
 *  - logger-like objects → a nonce-stamped logger marker;
 *  - Date → a nonce-stamped date marker (the three-key shape carries the ISO
 *    payload; the parent rehydrates a live `new Date(iso)` ONLY on an exact
 *    nonce match — e.g. AddAgentStepFn's required `startTime: Date`, which a
 *    plain-object walk would otherwise collapse to `{}`); without a nonce
 *    the ISO string JSON.stringify renders natively crosses as data;
 *  - when `bridgeNonce` is undefined (raw handler tables, which never
 *    rehydrated), the LEGACY content-only marker shapes are emitted — they
 *    cross the bridge as data, exactly as before;
 *  - live zod schema members → serialized to plain JSON Schema for the
 *    wire (the io projection follows the member name); AI-SDK
 *    `jsonSchema()` envelopes → unwrapped to the inner plain JSON Schema —
 *    the parent's strict schema coercion refuses both envelope keys and
 *    degraded zod husks, so neither may cross as walked plain data. A
 *    live member whose EXACT semantics JSON Schema cannot represent
 *    (Zod counts string length in UTF-16 code units, JSON Schema counts
 *    Unicode code points) degrades to the ADVISORY projection the
 *    in-process path already advertises for host-validated tools — the
 *    wire copy is the provider-facing advertisement, never the
 *    validation authority; a schema z.toJSONSchema cannot project at
 *    all still fails closed;
 *  - functions → dropped (optional callback hooks are invoked with `?.`);
 *  - depth-bounded so runaway structures cannot balloon a message past the
 *    16 MiB cap unnoticed (the cap itself is the backstop).
 */
export function sanitizeBridgeParams(
  params: unknown,
  bridgeNonce?: string,
): unknown {
  const signalMarker = (): unknown =>
    bridgeNonce === undefined
      ? BRIDGE_SIGNAL_MARKER
      : createBridgeWireMarker('signal', bridgeNonce)
  const loggerMarker = (): unknown =>
    bridgeNonce === undefined
      ? BRIDGE_LOGGER_MARKER
      : createBridgeWireMarker('logger', bridgeNonce)
  const walk = (
    value: unknown,
    depth: number,
    path: string[] = [],
  ): unknown => {
    const key = path.at(-1)
    const isPromptSchema =
      (path.length === 3 &&
        path[0] === 'tools' &&
        (key === 'inputSchema' || key === 'outputSchema')) ||
      (path[0] === 'localAgentTemplates' &&
        ((path.length === 3 && key === 'outputSchema') ||
          (path.length === 4 &&
            path[2] === 'inputSchema' &&
            (key === 'prompt' || key === 'params'))))
    // JSON-only members (including schemas forwarded by a parent) must not
    // enter the generic depth-limited marker walk. Preserve all constraints
    // and leave schema literals as data; the receiver validates the schema.
    if (isPromptSchema && !isLiveZodSchema(value)) {
      return structuredClone(
        isAiSdkJsonSchemaEnvelope(value) ? value.jsonSchema : value,
      )
    }
    if (value === null || typeof value !== 'object') {
      // Functions (and primitives) pass through; JSON.stringify drops functions.
      return value
    }
    if (depth > SANITIZE_MAX_DEPTH) return undefined
    if (value instanceof AbortSignal) return signalMarker()
    // Live Date params (e.g. AddAgentStepFn's required `startTime: Date`):
    // Object.entries of a Date has no own enumerable properties, so the
    // plain-object walk below would deliver `{}` where the in-process path
    // delivers a Date. Emit the nonce-stamped date marker instead (the
    // parent rehydrates a live `new Date(iso)` on an exact nonce match);
    // without a nonce the ISO string JSON.stringify renders natively
    // crosses as data.
    if (value instanceof Date) {
      return bridgeNonce === undefined
        ? value.toISOString()
        : createBridgeDateWireMarker(value, bridgeNonce)
    }
    if (isBridgeMarkerShaped(value)) return value
    if (isLoggerLike(value)) return loggerMarker()
    // Schema members (tools[name].inputSchema/.outputSchema, template
    // inputSchema.prompt/.params/.outputSchema) must cross as ROUND-TRIP-SAFE
    // plain JSON Schema: the parent rehydrates them into live validators and
    // its strict coercion refuses anything else — a plain-object walk of the
    // AI-SDK `jsonSchema()` envelope fails parent-side with `unknown keyword:
    // jsonSchema`, and a walked live zod schema degrades to a husk the parent
    // refuses with `Cannot restore degraded Zod schema`. Detection is
    // shape-based rather than position-based: only a schema carries these
    // shapes, wherever it sits in the params. Exact transport first; an
    // unrepresentable-but-projectable schema degrades to the ADVISORY
    // fallback below (advertisement parity with the in-process path), and
    // a schema that cannot project at all PROPAGATES the serialization
    // error (the bridged call rejects) — never silently widens.
    if (isLiveZodSchema(value)) {
      const io =
        // The io projection follows the member name: output projections
        // differ from input projections for coercing/transforming schemas.
        key === 'outputSchema' ? 'output' : 'input'
      try {
        return serializeSchemaMemberForTransport(value, io)
      } catch {
        // ADVISORY FALLBACK (in-process parity). The exact transport
        // refuses members whose semantics JSON Schema cannot represent —
        // Zod counts string length in UTF-16 code units, JSON Schema
        // counts Unicode code points — and propagating that refusal here
        // crashed every supervised child at its FIRST prompt (the wire
        // copy rides in every prompt request; the reviewer gate itself
        // died this way). The prompt-params wire copy of a tool/template
        // schema is the provider-facing ADVERTISEMENT, never the
        // validation authority: tool calls execute against each side's
        // own live schemas, exactly like the in-process path, where
        // projectHostToolInputSchema already advertises host-validated
        // tools with this same advisory projection. Degrade to it instead
        // of failing the spawn; a schema z.toJSONSchema cannot project
        // at all still throws (fail closed).
        return projectHostToolInputSchema(value)
      }
    }
    if (isAiSdkJsonSchemaEnvelope(value)) {
      return structuredClone(value.jsonSchema)
    }
    if (Array.isArray(value)) {
      return value.map((item, index) =>
        walk(item, depth + 1, [...path, String(index)]),
      )
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = walk(item, depth + 1, [...path, key])
    }
    return out
  }
  return walk(params, 0)
}

function isLoggerLike(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.debug === 'function' &&
    typeof record.info === 'function' &&
    typeof record.warn === 'function' &&
    typeof record.error === 'function'
  )
}

/**
 * Converts a child-side zod schema to JSON Schema for the wire.
 *
 * FAIL-CLOSED: `z.toJSONSchema` throws for schemas it cannot represent
 * (e.g. `z.date()`, `z.bigint()`). Silently widening to a permissive
 * `{ type: 'object' }` would diverge from the in-process
 * PromptAiSdkStructuredFn contract — the parent would validate against a
 * schema the child never authored — so the error PROPAGATES instead: the
 * bridged promise rejects (and the loop settles a structured failed
 * receipt), exactly like the in-process dep failing on the same schema.
 */
export function toBridgeJsonSchema(
  schema: PromptAiSdkStructuredParams['schema'],
): Record<string, unknown> {
  return z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>
}

// ── Bridged child deps ─────────────────────────────────────────────────────

/**
 * The child's deps object implementing the SAME dep names as the parent via
 * RPC. Shapes match the real contracts; params are sanitized at the wire
 * boundary (documented per-method below).
 */
export type BridgedChildDeps = {
  resolveMemoryAuthority: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['resolveMemoryAuthority']
  >
  readContextArchiveBodyPage: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['readContextArchiveBodyPage']
  >
  searchContextArchive: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['searchContextArchive']
  >
  prepareRepositoryContext: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['prepareRepositoryContext']
  >
  classifyPlaybookTerminalActions: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['classifyPlaybookTerminalActions']
  >
  getPlaybookValidationEvidence: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['getPlaybookValidationEvidence']
  >
  synchronizeWorkspace: import('@codebuff/common/types/contracts/client').SynchronizeWorkspace
  authorizeToolRead: import('@codebuff/common/types/contracts/client').AuthorizeToolRead
  onExecutionActionStart: import('@codebuff/common/types/contracts/client').OnExecutionActionStart
  onNativeToolObservation: NonNullable<
    import('@codebuff/common/types/contracts/agent-runtime').AgentRuntimeDeps['onNativeToolObservation']
  >
  promptAiSdkStream: PromptAiSdkStreamFn
  promptAiSdk: PromptAiSdkFn
  promptAiSdkStructured: PromptAiSdkStructuredFn
  sendAction: SendActionFn
  requestToolCall: import('@codebuff/common/types/contracts/client').RequestToolCallFn
  requestFiles: import('@codebuff/common/types/contracts/client').RequestFilesFn
  requestOptionalFile: import('@codebuff/common/types/contracts/client').RequestOptionalFileFn
  requestMcpToolData: import('@codebuff/common/types/contracts/client').RequestMcpToolDataFn
  handleStepsLogChunk: import('@codebuff/common/types/contracts/client').HandleStepsLogChunkFn
  sendSubagentChunk: import('@codebuff/common/types/contracts/client').SendSubagentChunkFn
  trackEvent: TrackEventFn
  fetch: typeof globalThis.fetch
  startAgentRun: import('@codebuff/common/types/contracts/database').StartAgentRunFn
  finishAgentRun: import('@codebuff/common/types/contracts/database').FinishAgentRunFn
  addAgentStep: import('@codebuff/common/types/contracts/database').AddAgentStepFn
  fetchAgentFromDatabase: FetchAgentFromDatabaseFn
  consumeCreditsWithFallback: ConsumeCreditsWithFallbackFn
}

/**
 * Builds the bridged deps from a connected client.
 *
 * Per-method notes:
 *  - prompt methods: nested `sendAction` / `trackEvent` / `logger` / `signal`
 *    are DROPPED — the parent re-injects its own live values (so provider
 *    status chunks and cost accounting flow through the real parent channel);
 *  - `promptAiSdkStream`: INCREMENTAL chunk-pull bridging (P2-T8c) — one
 *    `promptAiSdkStreamStart` opens the parent-side registered generator, then
 *    each `promptAiSdkStreamNext` round trip yields EXACTLY ONE chunk (no
 *    aggregation; the final PromptResult rides the done reply, so the loop's
 *    result semantics are unchanged); the caller's early return/break sends a
 *    best-effort `promptAiSdkStreamStop` (abort + iterator.return, the
 *    consumer-early-return teardown parity). A PARTIAL parent table (no
 *    start/next) falls back to the LEGACY full-collection `promptAiSdkStream`
 *    reply (chunks array + PromptResult, bounded by
 *    BRIDGE_MAX_STREAM_CHUNKS_BYTES — truncated:true logs loudly);
 *  - `promptAiSdkStructured`: the zod schema travels as JSON Schema; an
 *    unrepresentable schema fails CLOSED child-side (the promise rejects)
 *    instead of silently widening to `{ type: 'object' }`, and the reply is
 *    RE-VALIDATED against the authored schema (the JSON-Schema round trip
 *    drops refinements/transforms — a violating reply is a fail-closed
 *    rejection);
 *  - `requestFiles`: the host authenticates its original v4 observation and
 *    owner, then sends basis facts over this owned RPC. The child verifies the
 *    returned source against those facts and mints under its own local key;
 *    it never attempts to verify a parent HMAC with the child key;
 *  - `fetch`: string/URL inputs only; the Response is reconstructed from the
 *    flattened status/headers/bodyText (init body must be a string);
 *  - fire-and-forget methods resolve on write acceptance, not on an ack.
 */
export function buildBridgedChildDeps(
  client: ChildBridgeClient,
  options?: {
    /**
     * Per-table bridge marker nonce (see bridge-protocol.ts's collision-proof
     * sentinel), carried to the child through the request envelope
     * (`rpcBridgeNonce` in SupervisedSpawnRequest). When omitted, the
     * sanitizer emits the LEGACY content-only marker shapes, which no parent
     * recognizes anymore — they cross the bridge as data.
     */
    bridgeNonce?: string
  },
): BridgedChildDeps {
  const bridgeNonce = options?.bridgeNonce
  const callParams = (params: unknown): unknown =>
    sanitizeBridgeParams(params, bridgeNonce)

  const dropPromptChannelKeys = (
    params:
      | PromptAiSdkStreamParams
      | PromptAiSdkParams
      | PromptAiSdkStructuredParams,
  ): Record<string, unknown> => {
    // Strip parent-reinjected channel deps and any full-handler-bag fields
    // accidentally spread into promptAiSdk({ ...params, ... }): fileContext
    // (10+ MiB with agentTemplates), agentState, clientEnv, etc. are never
    // part of the LLM wire contract and would blow past BRIDGE_MAX_MESSAGE_BYTES.
    const {
      sendAction: _sendAction,
      trackEvent: _trackEvent,
      logger: _logger,
      signal: _signal,
      fileContext: _fileContext,
      agentState: _agentState,
      clientEnv: _clientEnv,
      ciEnv: _ciEnv,
      agentTemplate: _agentTemplate,
      fileProcessingState: _fileProcessingState,
      journalWriter: _journalWriter,
      ...rest
    } = params as Record<string, unknown>
    return rest
  }

  // Pick only exact contract fields for runtime methods frequently invoked via
  // `{ ...params, ... }` spreads (startAgentRun, finishAgentRun, addAgentStep,
  // fetchAgentFromDatabase). Without picking, the spread carries `fileContext`
  // (~13 MiB in this repo) + `localAgentTemplates` (~10 MiB) + `agentState`
  // (~23+ MiB total), deterministically exceeding the 16 MiB bridge cap and
  // closing the socket mid-run.
  const pickStartAgentRunParams = (
    params: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of [
      'apiKey',
      'userId',
      'agentId',
      'ancestorRunIds',
      'logger',
      'userInputId',
      'executionIdentity',
      'executionHostOperation',
    ] as const) {
      if (params[key] !== undefined) out[key] = params[key]
    }
    const agentState = params.agentState as
      | { agentId?: unknown }
      | undefined
    if (agentState && typeof agentState.agentId === 'string') {
      out.agentState = { agentId: agentState.agentId }
    }
    return out
  }

  const pickFinishAgentRunParams = (
    params: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of [
      'apiKey',
      'userId',
      'runId',
      'status',
      'totalSteps',
      'directCredits',
      'totalCredits',
      'errorMessage',
      'runOutcome',
      'taskAcceptance',
      'actionOutcomes',
      'logger',
    ] as const) {
      if (params[key] !== undefined) out[key] = params[key]
    }
    return out
  }

  const pickAddAgentStepParams = (
    params: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of [
      'apiKey',
      'userId',
      'agentRunId',
      'stepNumber',
      'credits',
      'childRunIds',
      'messageId',
      'status',
      'errorMessage',
      'startTime',
      'logger',
    ] as const) {
      if (params[key] !== undefined) out[key] = params[key]
    }
    return out
  }

  const pickFetchAgentFromDatabaseParams = (
    params: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const key of ['apiKey', 'parsedAgentId', 'logger'] as const) {
      if (params[key] !== undefined) out[key] = params[key]
    }
    return out
  }

  /**
   * Fire-and-forget relay of the parent-captured provider cost to the loop's
   * `onCostCalculated` callback (the same relay pattern as the
   * context-window relay): the callback is a FUNCTION, so the sanitizer drops
   * it from the wire params and the parent injects a captor instead; the
   * captured cost rides the replies as `providerCostCents` and this helper
   * re-applies it locally so the child's creditsUsed budget enforcement and
   * BYOK cost telemetry match the in-process path. DEFENSIVE: an absent,
   * non-numeric, non-finite, or negative value means "no update" — never a
   * crash and never a 0-cost call. Fire-and-forget is fine: the loop's own
   * callback is fire-and-forget at tool-executor level too.
   */
  const relayCostTo = (
    onCostCalculated: ((cents: number) => Promise<void>) | undefined,
    value: unknown,
  ): void => {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      void onCostCalculated?.(value)
    }
  }

  /**
   * Fire-and-forget relay of the parent-captured observational telemetry to
   * the loop's prompt-param callbacks (the TELEMETRY RELAY — the observational
   * counterpart of relayCostTo): `onRequestContextTrimmed` /
   * `onCacheDebugProviderRequestBuilt` / `onCacheDebugUsageReceived` are
   * FUNCTIONS dropped at the wire by the sanitizer, so the parent injects
   * per-request captors and their captured values ride the replies as
   * `contextTrim` / `cacheDebugRequestBuilt` / `cacheDebugUsage`; this helper
   * re-applies a present member locally so the supervised child's telemetry
   * matches the in-process path. DEFENSIVE: an absent or null member means
   * "no event" — never a crash and never a synthetic call. Fire-and-forget is
   * fine: the loop's own callbacks are fire-and-forget too.
   */
  const relayTelemetryTo = (
    apply: (value: never) => void,
    value: unknown,
  ): void => {
    if (value !== undefined && value !== null) apply(value as never)
  }

  const bridgedPromptAiSdkStream = (
    params: PromptAiSdkStreamParams,
  ): ReturnType<PromptAiSdkStreamFn> => {
    // Start replies still carry the legacy pre-attempt seed. Actual route
    // updates arrive with pulls (including failure) and can clear that seed.
    const onModelContextResolved = params.onModelContextResolved
    const relayRouteUpdate = (value: unknown): void => {
      const { resolvedContextWindowTokens, resolvedModelRoute } = projectStreamRouteUpdate(value)
      if (resolvedContextWindowTokens !== undefined) {
        onModelContextResolved?.(resolvedContextWindowTokens ?? undefined)
      }
      if (resolvedModelRoute) params.onModelRouteResolved?.(resolvedModelRoute)
    }
    const relayWindow = (value: unknown): void => {
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        onModelContextResolved?.(value)
      }
    }
    // Same story for the loop's onCostCalculated (a FUNCTION, dropped at the
    // wire): capture it BEFORE sanitization and re-apply the parent-relayed
    // provider cost (`providerCostCents`) locally — the parent injects a
    // captor and llm.ts's cost rides the replies (see bridge-protocol.ts).
    const onCostCalculated = (
      params as { onCostCalculated?: (cents: number) => Promise<void> }
    ).onCostCalculated
    const relayCost = (value: unknown): void =>
      relayCostTo(onCostCalculated, value)
    // Same story for the loop's OBSERVATIONAL prompt-param callbacks (all
    // FUNCTIONS, dropped at the wire): capture them BEFORE sanitization and
    // re-apply the parent-relayed members (`contextTrim` /
    // `cacheDebugRequestBuilt` / `cacheDebugUsage`) locally — observational
    // parity with the in-process path (see bridge-protocol.ts's TELEMETRY
    // RELAY note). The parent size-guards cacheDebugRequestBuilt at 1 MB, so
    // an oversize provider rawBody arrives as
    // `{ provider, rawBodyDropped: true, bytes }` — never a socket-destroying
    // giant reply.
    const onRequestContextTrimmed = (
      params as { onRequestContextTrimmed?: (info: unknown) => void }
    ).onRequestContextTrimmed
    const onCacheDebugProviderRequestBuilt = (
      params as {
        onCacheDebugProviderRequestBuilt?: (payload: unknown) => void
      }
    ).onCacheDebugProviderRequestBuilt
    const onCacheDebugUsageReceived = (
      params as { onCacheDebugUsageReceived?: (usage: unknown) => void }
    ).onCacheDebugUsageReceived
    /** Re-applies every present telemetry relay member of a wire reply. */
    const relayTelemetryReply = (reply: unknown): void => {
      if (reply === null || typeof reply !== 'object') return
      const record = reply as Record<string, unknown>
      relayTelemetryTo(
        (value) => onRequestContextTrimmed?.(value),
        record.contextTrim,
      )
      relayTelemetryTo(
        (value) => onCacheDebugProviderRequestBuilt?.(value),
        record.cacheDebugRequestBuilt,
      )
      relayTelemetryTo(
        (value) => onCacheDebugUsageReceived?.(value),
        record.cacheDebugUsage,
      )
    }

    // Chunk-PULL wire params: sanitized exactly once (the incremental start
    // and the legacy fallback share the SAME sanitized member set — channel
    // functions/keys are dropped and the parent re-injects its live values,
    // exactly like the pre-incremental wrapper).
    const wireParams = callParams(
      dropPromptChannelKeys(params),
    ) as PromptAiSdkStreamStartParams

    /**
     * LEGACY full-collection path (P2-T8c fallback): the parent collects the
     * FULL chunk sequence (streaming limitation, see bridge-protocol.ts) and
     * this wrapper reconstructs an AsyncGenerator yielding the chunks and
     * returning the PromptResult. BYTE-IDENTICAL semantics with the
     * pre-incremental implementation — reached ONLY when a partial handler
     * table does not supply the incremental start/next methods (the single
     * fallback decision comes from {@link isIncrementalStreamUnsupportedError}
     * against the parent's structured missing-method error reply).
     */
    const legacyFullCollectionPromptAiSdkStream =
      async function* (): AsyncGenerator<
        import('@codebuff/common/types/contracts/llm').StreamChunk,
        PromptResultType<string | null>,
        void
      > {
        const wire = (await client.call(
          'promptAiSdkStream',
          wireParams,
        )) as BridgedPromptStreamResult
        // Re-apply the relayed route window (defensive: a non-finite/absent
        // value means "no update", never a reset of the loop's seed).
        relayWindow(
          (wire as { contextWindowTokens?: unknown }).contextWindowTokens,
        )
        relayRouteUpdate(wire)
        // Re-apply the relayed provider cost BEFORE yielding chunks (defensive:
        // an absent/non-finite/negative value means "no update", never a
        // 0-cost call — the loop's cost accounting is credited exactly once).
        relayCost((wire as { providerCostCents?: unknown }).providerCostCents)
        // The observational telemetry relay rides the legacy reply too:
        // re-apply every present member BEFORE yielding chunks.
        relayTelemetryReply(wire)
        // A truncated reply means the parent DROPPED chunk bytes to keep the
        // single stream reply under the 16 MiB per-message cap (see
        // bridge-protocol.ts BRIDGE_MAX_STREAM_CHUNKS_BYTES). Loud on stderr — a
        // bounded bridge is never a silent drop.
        if (wire.truncated) {
          createBridgeStderrLogger('child-bridge').warn(
            { deliveredChunks: wire.chunks.length },
            'bridge stream reply was truncated: the parent dropped chunk bytes past BRIDGE_MAX_STREAM_CHUNKS_BYTES to stay under the 16 MiB per-message cap',
          )
        }
        for (const chunk of wire.chunks) {
          yield chunk
        }
        return wire.result
      }

    /**
     * INCREMENTAL path (P2-T8c): one `promptAiSdkStreamStart` call opens a
     * parent-side registered generator, then each `promptAiSdkStreamNext`
     * round trip yields EXACTLY ONE chunk — no aggregation, so the
     * full-collection truncation budget never applies to this path. The
     * caller's early return/break (the loop canceling a stream) triggers this
     * generator's finally, which sends a best-effort
     * `promptAiSdkStreamStop` (the parent tears the provider iterator down
     * exactly like the in-process consumer-early-return: abort +
     * iterator.return). The stop is BEST-EFFORT: failures (a partial table
     * without stop, a closed socket) are caught and ignored — the client's
     * call budget already protects the socket; the parent registry is bounded
     * either way (MAX_CONCURRENT_BRIDGE_STREAMS + forced close()).
     */
    let incrementalOpened = false
    const incrementalPromptAiSdkStream = async function* (): AsyncGenerator<
      import('@codebuff/common/types/contracts/llm').StreamChunk,
      PromptResultType<string | null>,
      void
    > {
      let streamId: string | null = null
      let finished = false
      try {
        const start = (await client.call(
          'promptAiSdkStreamStart',
          wireParams,
        )) as PromptAiSdkStreamStartResult
        // Re-apply the relayed route window (see the onModelContextResolved
        // note above): the incremental start reply carries the SAME
        // contextWindowTokens relay as the legacy full-collection reply.
        relayWindow(
          (start as { contextWindowTokens?: unknown }).contextWindowTokens,
        )
        streamId = start.streamId
        incrementalOpened = true
        for (;;) {
          // One chunk per round trip; when done, the reply INCLUDES the final
          // PromptResult (the loop's result flows back exactly like today) and
          // the parent's registry entry is already removed — never return
          // undefined instead of the result (reviewer risk note). A
          // StreamTruncatedError-styled result (an oversized single chunk,
          // practically impossible) flows back as a structured aborted
          // PromptResult — the loop settles its aborted path, never a
          // socket-destroy 'crashed' receipt.
          const reply = (await client.call('promptAiSdkStreamNext', {
            streamId,
          })) as PromptAiSdkStreamNextResult
          relayRouteUpdate(reply)
          if (reply.done) {
            finished = true
            // A done reply WITHOUT a result is the wire marker for an
            // unknown/stale streamId (JSON carries no undefined): fail closed
            // loudly instead of returning an undefined PromptResult — the
            // loop's final result semantics are never silently degraded.
            if (reply.result === undefined) {
              throw new Error(
                `incremental bridged stream ${streamId} ended without a result (the parent no longer has this stream registered)`,
              )
            }
            // The provider cost rides the DONE reply (it fires during stream
            // consumption, at/near the final usage chunk): re-apply it to the
            // loop's callback before returning the result. The observational
            // telemetry relay rides the DONE reply too.
            relayCost(
              (reply as { providerCostCents?: unknown }).providerCostCents,
            )
            relayTelemetryReply(reply)
            return reply.result as PromptResultType<string | null>
          }
          yield reply.chunk
        }
      } finally {
        // Registry hygiene (P2-T8c): only an UNFINISHED stream needs the
        // explicit stop — after a natural done the parent already removed the
        // entry. The stop is BEST-EFFORT: failures (a partial table without a
        // stop method, a dying socket) are caught and ignored — the client's
        // call budget already protects the socket; the parent's bounded
        // registry + close() drain is the backstop.
        if (streamId !== null && !finished) {
          try {
            await client.call('promptAiSdkStreamStop', {
              streamId,
            } satisfies PromptAiSdkStreamStopParams)
          } catch {
            // Best-effort stop: see the registry-hygiene note above.
          }
        }
      }
    }

    return (async function* (): AsyncGenerator<
      import('@codebuff/common/types/contracts/llm').StreamChunk,
      PromptResultType<string | null>,
      void
    > {
      try {
        // `return yield*` threads the delegated generator's final PromptResult
        // (the done reply's result) through as THIS wrapper's return value —
        // the loop's result semantics are identical on both paths and the
        // generator's TReturn is never void.
        return yield* incrementalPromptAiSdkStream()
      } catch (error) {
        if (error instanceof BridgedStreamRouteError) relayRouteUpdate(error.routeUpdate)
        if (incrementalOpened || !isIncrementalStreamUnsupportedError(error)) throw error
        // Partial handler table (no incremental start/next method supplied by
        // the parent): fall back to the LEGACY full-collection path. Safe from
        // duplication: the fallback decision can only fire on the FIRST
        // incremental round trip (method presence is static per table), before
        // any incremental chunk has been yielded; a best-effort stop for an
        // already-started stream rode the incremental generator's finally.
        try {
          return yield* legacyFullCollectionPromptAiSdkStream()
        } catch (legacyError) {
          if (legacyError instanceof BridgedStreamRouteError) relayRouteUpdate(legacyError.routeUpdate)
          throw legacyError
        }
      }
    })() as ReturnType<PromptAiSdkStreamFn>
  }

  const bridgedFetch = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1],
  ): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input instanceof Request
            ? input.url
            : String(input)
    // Fail-closed body handling (compatibility-reviewer:
    // bridged-fetch-body-silent-drop): a non-string init.body (binary/
    // FormData/ReadableStream/URLSearchParams/ArrayBuffer...) cannot cross
    // the JSON wire. Silently omitting it — the old behavior — would send a
    // BODYLESS request, a worse divergence than an explicit failure, so the
    // bridged fetch rejects BEFORE any parent-side network call.
    if (
      init !== undefined &&
      init.body !== undefined &&
      init.body !== null &&
      typeof init.body !== 'string'
    ) {
      throw new Error(
        'bridged fetch: non-string init.body cannot cross the supervision bridge (binary/FormData/stream bodies are unsupported) — refusing to send a bodyless request',
      )
    }
    // NOTE: init.signal (a live AbortSignal) and other non-JSON-native init
    // members are intentionally NOT forwarded — child-side cancellation is
    // local (see sanitizeBridgeParams), and the flattened wire init below is
    // the only shape the parent's fetch handler accepts.
    const wireInit: BridgedFetchParams['init'] = init
      ? {
          ...(init.method ? { method: init.method } : {}),
          ...(init.headers
            ? {
                headers: (() => {
                  // Mirror parent-bridge-server.ts's fetch handler: Headers has
                  // no .entries() in this TS lib target, so collect via forEach
                  // into a Record<string, string> (same runtime result).
                  const headers: Record<string, string> = {}
                  new Headers(init.headers as HeadersInit).forEach(
                    (value, key) => {
                      headers[key] = value
                    },
                  )
                  return headers
                })(),
              }
            : {}),
          ...(typeof init.body === 'string' ? { body: init.body } : {}),
        }
      : undefined
    const wire = (await client.call(
      'fetch',
      callParams({
        input: url,
        ...(wireInit ? { init: wireInit } : {}),
      } satisfies BridgedFetchParams),
    )) as BridgedFetchResult
    return new Response(wire.bodyText, {
      status: wire.status,
      statusText: wire.statusText,
      headers: wire.headers,
    })
  }

  return {
    promptAiSdkStream: bridgedPromptAiSdkStream,
    promptAiSdk: async (params: PromptAiSdkParams) => {
      // Capture the loop's onCostCalculated and the OBSERVATIONAL telemetry
      // callbacks BEFORE sanitization (the sanitizer drops all of them from
      // the wire params); after the reply resolves, strip the parent-relayed
      // providerCostCents extra member AND the telemetry relay members in one
      // pass and re-apply each present one locally. CONDITIONAL: a reply with
      // NONE of the four members (or a non-object reply) is returned UNTOUCHED
      // — partial handler tables, cost-less providers, and quiet telemetry
      // keep the exact old reply shape.
      const onCostCalculated = (
        params as { onCostCalculated?: (cents: number) => Promise<void> }
      ).onCostCalculated
      const onRequestContextTrimmed = (
        params as { onRequestContextTrimmed?: (info: unknown) => void }
      ).onRequestContextTrimmed
      const onCacheDebugProviderRequestBuilt = (
        params as {
          onCacheDebugProviderRequestBuilt?: (payload: unknown) => void
        }
      ).onCacheDebugProviderRequestBuilt
      const onCacheDebugUsageReceived = (
        params as { onCacheDebugUsageReceived?: (usage: unknown) => void }
      ).onCacheDebugUsageReceived
      const reply = await client.call(
        'promptAiSdk',
        callParams(dropPromptChannelKeys(params)),
      )
      if (reply !== null && typeof reply === 'object') {
        const record = reply as Record<string, unknown>
        const hasCost = 'providerCostCents' in record
        const hasTelemetry =
          'contextTrim' in record ||
          'cacheDebugRequestBuilt' in record ||
          'cacheDebugUsage' in record
        if (hasCost || hasTelemetry) {
          const {
            providerCostCents: cost,
            contextTrim: _contextTrim,
            cacheDebugRequestBuilt: _cacheDebugRequestBuilt,
            cacheDebugUsage: _cacheDebugUsage,
            ...clean
          } = record
          if (hasCost) relayCostTo(onCostCalculated, cost)
          if ('contextTrim' in record)
            relayTelemetryTo(
              (value) => onRequestContextTrimmed?.(value),
              record.contextTrim,
            )
          if ('cacheDebugRequestBuilt' in record)
            relayTelemetryTo(
              (value) => onCacheDebugProviderRequestBuilt?.(value),
              record.cacheDebugRequestBuilt,
            )
          if ('cacheDebugUsage' in record)
            relayTelemetryTo(
              (value) => onCacheDebugUsageReceived?.(value),
              record.cacheDebugUsage,
            )
          return clean as Awaited<ReturnType<PromptAiSdkFn>>
        }
      }
      return reply as Awaited<ReturnType<PromptAiSdkFn>>
    },
    // `promptAiSdkStructured`: the zod schema is serialized to JSON Schema
    // BEFORE the request is sent; a schema `z.toJSONSchema` cannot represent
    // fails CLOSED here (the promise rejects) instead of silently widening to
    // a permissive `{ type: 'object' }` the parent would validate against.
    // The REPLY is RE-VALIDATED against the authored schema: the parent
    // validates against a zod schema rebuilt from JSON Schema, which drops
    // refinements/transforms, so a result violating the schema the child
    // AUTHORED is a fail-closed rejection — never a silent divergence from
    // the in-process contract. Aborted replies and non-PromptResult shapes
    // pass through verbatim.
    promptAiSdkStructured: (async (params: PromptAiSdkStructuredParams) => {
      const { schema, ...rest } = params
      // Capture the loop's onCostCalculated and the OBSERVATIONAL telemetry
      // callbacks BEFORE sanitization (see the promptAiSdk wrapper above):
      // the parent-relayed providerCostCents extra member and the telemetry
      // relay members (`contextTrim` / `cacheDebugRequestBuilt` /
      // `cacheDebugUsage`) are stripped and re-applied BEFORE the
      // re-validation flow below — they are never part of the value passed to
      // schema.safeParse and never part of the returned object.
      const onCostCalculated = (
        params as { onCostCalculated?: (cents: number) => Promise<void> }
      ).onCostCalculated
      const onRequestContextTrimmed = (
        params as { onRequestContextTrimmed?: (info: unknown) => void }
      ).onRequestContextTrimmed
      const onCacheDebugProviderRequestBuilt = (
        params as {
          onCacheDebugProviderRequestBuilt?: (payload: unknown) => void
        }
      ).onCacheDebugProviderRequestBuilt
      const onCacheDebugUsageReceived = (
        params as { onCacheDebugUsageReceived?: (usage: unknown) => void }
      ).onCacheDebugUsageReceived
      const wireReply = (await client.call(
        'promptAiSdkStructured',
        callParams({ ...rest, schema: toBridgeJsonSchema(schema) }),
      )) as unknown
      let reply = wireReply as { aborted?: unknown; value?: unknown }
      if (reply !== null && typeof reply === 'object') {
        const record = reply as Record<string, unknown>
        const hasCost = 'providerCostCents' in record
        const hasTelemetry =
          'contextTrim' in record ||
          'cacheDebugRequestBuilt' in record ||
          'cacheDebugUsage' in record
        if (hasCost || hasTelemetry) {
          const {
            providerCostCents: cost,
            contextTrim: _contextTrim,
            cacheDebugRequestBuilt: _cacheDebugRequestBuilt,
            cacheDebugUsage: _cacheDebugUsage,
            ...clean
          } = record
          if (hasCost) relayCostTo(onCostCalculated, cost)
          if ('contextTrim' in record)
            relayTelemetryTo(
              (value) => onRequestContextTrimmed?.(value),
              record.contextTrim,
            )
          if ('cacheDebugRequestBuilt' in record)
            relayTelemetryTo(
              (value) => onCacheDebugProviderRequestBuilt?.(value),
              record.cacheDebugRequestBuilt,
            )
          if ('cacheDebugUsage' in record)
            relayTelemetryTo(
              (value) => onCacheDebugUsageReceived?.(value),
              record.cacheDebugUsage,
            )
          reply = clean as { aborted?: unknown; value?: unknown }
        }
      }
      if (
        reply !== null &&
        typeof reply === 'object' &&
        reply.aborted === false &&
        reply.value !== undefined
      ) {
        const parsed = schema.safeParse(reply.value as unknown)
        if (parsed.success) {
          return { ...reply, value: parsed.data } as Awaited<
            ReturnType<PromptAiSdkStructuredFn>
          >
        }
        throw new Error(
          'bridged promptAiSdkStructured: parent result violates the authored schema (JSON-Schema round trip drops refinements/transforms): ' +
            JSON.stringify(parsed.error.issues),
        )
      }
      return reply as Awaited<ReturnType<PromptAiSdkStructuredFn>>
    }) as PromptAiSdkStructuredFn,
    sendAction: (params) => {
      client.notify('sendAction', callParams(params))
    },
    onExecutionActionStart: async (params) => {
      await client.call('onExecutionActionStart', callParams(params))
    },
    onNativeToolObservation: async (params) => {
      const receipt = await client.call('onNativeToolObservation', callParams(params))
      return recordDecisionDurabilitySchema.safeParse(receipt).data
    },
    resolveMemoryAuthority: async (params) => {
      const mode = await client.call(
        'resolveMemoryAuthority',
        callParams(params),
      )
      return mode == null ? undefined : MemoryAuthorityModeSchema.parse(mode)
    },
    readContextArchiveBodyPage: async (params) => {
      const { isContextArchiveBodyPageOutcome } =
        await import('@codebuff/common/util/context-archive-body')
      const outcome = await client.call(
        'readContextArchiveBodyPage',
        callParams(params),
      )
      return isContextArchiveBodyPageOutcome(outcome)
        ? outcome
        : {
            status: 'corrupt',
            reason: 'The parent returned an invalid original-body page.',
          }
    },
    searchContextArchive: async (params) =>
      (await client.call(
        'searchContextArchive',
        callParams(params),
      )) as import('@codebuff/common/types/context-archive-search').ContextArchiveSearchOutcome,
    prepareRepositoryContext: async (params) =>
      ((await client.call('prepareRepositoryContext', callParams(params))) as
        | import('@codebuff/common/types/contracts/repository-intelligence').RepositoryContextPacket
        | number
        | null) ?? undefined,
    classifyPlaybookTerminalActions: async (command) =>
      (await client.call('classifyPlaybookTerminalActions', {
        command,
      })) as readonly ('git-commit' | 'git-push' | 'git-stage')[],
    getPlaybookValidationEvidence: async (actor) =>
      ((await client.call(
        'getPlaybookValidationEvidence',
        callParams(actor),
      )) as
        | import('@codebuff/common/types/memory-playbook').ValidationEvidenceContext
        | null) ?? undefined,
    synchronizeWorkspace: async (actor) =>
      ((await client.call('synchronizeWorkspace', callParams(actor))) as
        | import('@codebuff/common/types/workspace-state').WorkspaceStateV1
        | null) ?? undefined,
    authorizeToolRead: async (params) => {
      const result = (await client.call(
        'authorizeToolRead',
        callParams(params),
      )) as { allowed?: unknown; reason?: unknown } | null
      if (result?.allowed === true) return { allowed: true }
      if (result?.allowed === false && typeof result.reason === 'string')
        return { allowed: false, reason: result.reason }
      return {
        allowed: false,
        reason:
          'Strict project read dispatch availability is unavailable from the parent.',
      }
    },
    requestToolCall: (params) =>
      client.call('requestToolCall', callParams(params)) as ReturnType<
        import('@codebuff/common/types/contracts/client').RequestToolCallFn
      >,
    requestFiles: async (params) =>
      restoreBridgedReadFiles(
        await client.call('requestFiles', callParams(params)),
        params,
        bridgeNonce,
      ),
    requestOptionalFile: (params) => {
      // Tool handlers frequently call `requestOptionalFile({ ...params, filePath })`,
      // spreading the full handler bag (agentState, fileContext, localAgentTemplates).
      // Pick only the RequestOptionalFileFn contract fields so huge unrelated state
      // cannot blow past BRIDGE_MAX_MESSAGE_BYTES and destroy the bridge socket.
      const wireParams: Record<string, unknown> = { filePath: params.filePath }
      if (params.executionActor !== undefined)
        wireParams.executionActor = params.executionActor
      if (params.executionIdentity !== undefined)
        wireParams.executionIdentity = params.executionIdentity
      if (params.signal !== undefined) wireParams.signal = params.signal
      return client.call('requestOptionalFile', callParams(wireParams)) as ReturnType<
        import('@codebuff/common/types/contracts/client').RequestOptionalFileFn
      >
    },
    requestMcpToolData: (params) =>
      client.call('requestMcpToolData', callParams(params)) as ReturnType<
        import('@codebuff/common/types/contracts/client').RequestMcpToolDataFn
      >,
    handleStepsLogChunk: (params) => {
      client.notify('handleStepsLogChunk', callParams(params))
    },
    sendSubagentChunk: (params) => {
      client.notify('sendSubagentChunk', callParams(params))
    },
    trackEvent: (params) => {
      client.notify('trackEvent', callParams(params))
    },
    fetch: bridgedFetch as typeof globalThis.fetch,
    startAgentRun: (params) =>
      client.call(
        'startAgentRun',
        callParams(
          pickStartAgentRunParams(params as unknown as Record<string, unknown>),
        ),
      ) as ReturnType<
        import('@codebuff/common/types/contracts/database').StartAgentRunFn
      >,
    finishAgentRun: (params) =>
      client
        .call(
          'finishAgentRun',
          callParams(
            pickFinishAgentRunParams(
              params as unknown as Record<string, unknown>,
            ),
          ),
        )
        .then(() => undefined),
    addAgentStep: (params) =>
      client.call(
        'addAgentStep',
        callParams(
          pickAddAgentStepParams(params as unknown as Record<string, unknown>),
        ),
      ) as ReturnType<
        import('@codebuff/common/types/contracts/database').AddAgentStepFn
      >,
    fetchAgentFromDatabase: (params) =>
      client.call(
        'fetchAgentFromDatabase',
        callParams(
          pickFetchAgentFromDatabaseParams(
            params as unknown as Record<string, unknown>,
          ),
        ),
      ) as ReturnType<FetchAgentFromDatabaseFn>,
    consumeCreditsWithFallback: (params) =>
      client.call(
        'consumeCreditsWithFallback',
        callParams(params),
      ) as ReturnType<ConsumeCreditsWithFallbackFn>,
  }
}
