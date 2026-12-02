import { createHash } from 'node:crypto'
import path from 'path'

import type { ToolCallContent } from '@agentclientprotocol/sdk'
import { webArtifactSchema } from '@codebuff/common/types/browser-evidence'
import type { BrowserEvidence, WebArtifact } from '@codebuff/common/types/browser-evidence'
import type { JSONValue } from '@codebuff/common/types/json'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type { PrintModeEvent, PrintModeToolCall, PrintModeToolResult } from '@codebuff/common/types/print-mode'
import type { FileMutationResultV1 } from '@codebuff/common/tools/results/filesystem'
import { toWireMutation } from '@codebuff/common/protocol/acp-ext-v1'
import {
  getConfirmedAppliedActionsV1,
  isFileMutationResultV1,
} from '@codebuff/common/tools/results/filesystem'
import { classifyActionOutput } from '@codebuff/common/util/action-outcomes'
import {
  isMcpToolResultEnvelope,
  projectMcpToolResultForDisplay,
} from '@codebuff/common/mcp/result'
import { runFailureMessage } from '@codebuff/common/types/run-outcome'
import type {
  ActionOutcome,
  RunOutcome,
  TaskAcceptance,
} from '@codebuff/common/types/run-outcome'

import { sanitizeOutbound } from './outbound-filter'

/**
 * Pure, transport-free ACP event bridge (P1-T2b, NORMATIVE contract §4.2 of
 * `.agents/sessions/polyglot-roadmap-v2/P1-T1-DESIGN.md`). Maps a
 * `PrintModeEvent` from the core run loop onto the `session/update` payload
 * shapes the ACP client consumes. The function performs NO I/O: it owns no
 * connection, spawns no process, and reads no environment — the host supplies
 * everything ambient through {@link EventBridgeContext}.
 *
 * Security posture inherited from §12.1 (SEC-1/SEC-6):
 * - `rawOutput` is NEVER attached to any emitted payload.
 * - Tool result text is bounded; only host-verified browser evidence can
 *   carry inline bytes. Final `sanitizeOutbound` stays at the transport chokepoint.
 * - Auto-recovering errors are never emitted; terminal errors are mapped by
 *   {@link printModeErrorToRpcError} instead of a session update.
 */
export type EventBridgeContext = {
  sessionId: string
  /** Run id stamped onto `agent_message_chunk`/`agent_thought_chunk` `messageId`. */
  runId: string | undefined
  /**
   * `'acp'` (default) keeps subagent text and telemetry variants off the wire;
   * `'full'` enables them per §4.2.
   */
  eventsMode: 'acp' | 'full'
  /** Root `tool_call` locations are resolved against. */
  projectRoot: string
  /**
   * The active tool call id, stamped onto the receipt envelope's `toolCallId`
   * (§6.2). Only meaningful while a `tool_result` is being mapped.
   */
  toolCallId?: string
  /**
   * §4.6 tool `kind` mapping, supplied by the host so this module stays
   * decoupled from the parallel stream's module layout.
   */
  toolKind: (
    toolName: string,
    mutation?: { actions: Array<{ action: string }> },
  ) => string
  /**
   * NEW-3 (§12.8): the configured credential VALUES the streaming holdback
   * redacts from chunk text. The holdback does NOT cover `tool_call`
   * rawInput, so the same value substitution is applied here over every
   * rawInput string field before emission. Omitted/empty → no credential
   * redaction (matching the holdback's default posture).
   */
  credentialValues?: readonly string[]
  /** An active, allowlisted child's already-visible spawn card for this turn. */
  browserSpawn?: BrowserSpawnCard
}

export type BrowserSpawnCard = {
  spawnToolCallId: string
  agentId: string
  parentAgentId?: string
  agentType: string
}

export function browserToolForAgentType(agentType: string) {
  if (agentType === 'researcher-web') return 'web_search'
  if (agentType === 'browser-use') return 'browser_logs'
  return undefined
}

export function isBrowserEvidenceTool(toolName: string) {
  return toolName === 'web_search' || toolName === 'browser_logs'
}

export function matchingBrowserSpawn(
  event: PrintModeToolCall | PrintModeToolResult,
  spawn: BrowserSpawnCard | undefined,
): BrowserSpawnCard | undefined {
  if (
    spawn && event.parentAgentId !== undefined && event.agentId === spawn.agentId &&
    // Older child forwarding stamps the child's id as parentAgentId.
    (event.parentAgentId === spawn.parentAgentId || event.parentAgentId === spawn.agentId) &&
    event.toolName === browserToolForAgentType(spawn.agentType)
  ) return spawn
  return undefined
}

/**
 * Thrown by the exhaustiveness default branch when a `PrintModeEvent` variant
 * has no §4.2 mapping. Typed so callers can distinguish contract drift from a
 * mapping bug.
 */
export class UnhandledPrintModeVariantError extends Error {
  readonly variant: string
  constructor(variant: string) {
    super(
      `printModeToSessionUpdates has no §4.2 mapping for PrintModeEvent variant '${variant}'`,
    )
    this.name = 'UnhandledPrintModeVariantError'
    this.variant = variant
  }
}

/** JSON-RPC error shape §4.2 prescribes for a terminal error on `session/prompt`. */
export type PrintModeRpcError = {
  code: number
  data: { 'openbuff.dev': { message: string } }
}

/**
 * Maps a terminal `error` event (one WITHOUT `autoRecovering: true`) onto the
 * JSON-RPC error §4.2 prescribes for `session/prompt`: -32603 with
 * `data["openbuff.dev"].message = userMessage ?? message`. Auto-recovering
 * errors are never emitted and never reach this function.
 */
export function printModeErrorToRpcError(
  event: Extract<PrintModeEvent, { type: 'error' }>,
): PrintModeRpcError {
  return {
    code: -32603,
    data: {
      'openbuff.dev': { message: event.userMessage ?? event.message },
    },
  }
}

/** The `_openbuff.dev/event` ext notification method (§4.2, events=`full`). */
const EXT_EVENT_METHOD = '_openbuff.dev/event'

/**
 * Input keys treated as filesystem paths when building `tool_call`
 * `locations`. Values are made absolute against `ctx.projectRoot`.
 */
const PATH_PARAM_KEYS = [
  'path',
  'paths',
  'filePath',
  'filePaths',
  'targetPath',
  'destinationPath',
] as const

/** §12.1: tool results cross as sanitized text capped at 64 KiB. */
const TOOL_RESULT_CONTENT_MAX_BYTES = 64 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Builds `tool_call` `locations` from the event's path-shaped input params,
 * made absolute against `projectRoot` and de-duplicated.
 */
function collectLocations(
  input: Record<string, unknown>,
  projectRoot: string,
): Array<{ path: string }> {
  const locations: Array<{ path: string }> = []
  const seen = new Set<string>()
  for (const key of PATH_PARAM_KEYS) {
    const value = input[key]
    if (value === undefined) continue
    for (const candidate of Array.isArray(value) ? value : [value]) {
      if (typeof candidate !== 'string' || candidate.length === 0) continue
      // An empty projectRoot (the host has not supplied a root yet) keeps the
      // path relative instead of silently resolving against process.cwd().
      const absolute =
        projectRoot === '' ? candidate : path.resolve(projectRoot, candidate)
      if (seen.has(absolute)) continue
      seen.add(absolute)
      locations.push({ path: absolute })
    }
  }
  return locations
}

/**
 * NEW-6 (§12.8, GV-25): paths whose basename marks credential material.
 * Case-insensitive on the basename: `.env`/`.env.*`, `*.pem`, `*.key`,
 * `id_rsa`/`id_rsa.*`, `id_ed25519`/`id_ed25519.*`, `.git-credentials`,
 * `.netrc`, `credentials`, and `secrets.*`.
 */
export function isSensitivePath(p: string): boolean {
  const basename = p.split(/[\\/]/).pop() ?? p
  const lower = basename.toLowerCase()
  if (lower === '.env' || lower.startsWith('.env.')) return true
  if (lower.endsWith('.pem') || lower.endsWith('.key')) return true
  if (lower === 'id_rsa' || lower.startsWith('id_rsa.')) return true
  if (lower === 'id_ed25519' || lower.startsWith('id_ed25519.')) return true
  if (
    lower === '.git-credentials' ||
    lower === '.netrc' ||
    // Package-registry auth files carry tokens; a card touching one must not
    // leak the registry credentials it writes.
    lower === '.npmrc' ||
    lower === '.pypirc' ||
    lower === 'credentials'
  ) {
    return true
  }
  return lower.startsWith('secrets.')
}

/** The placeholder NEW-6 substitutes into content-bearing rawInput fields. */
const SENSITIVE_PLACEHOLDER = '[sensitive]'

/** Top-level rawInput string fields redacted for a sensitive path. */
const RAW_INPUT_CONTENT_KEYS = [
  'content',
  'newString',
  'oldString',
  'diff',
  // `replace_range` carries its replacement text in `newContent`; a card
  // touching a sensitive path must never leak it (NEW-6/GV-25).
  'newContent',
]

/** rawInput list fields whose element string values are redacted at every depth. */
const RAW_INPUT_LIST_KEYS = ['replacements', 'edits']

/**
 * NEW-6 element-level redaction: EVERY string value at EVERY depth inside a
 * `replacements`/`edits` element becomes "[sensitive]". Edit elements carry
 * file content in nested positions a flat field list cannot cover — a
 * `structured` edit's `operation.text`/`importStatement`, a
 * `replace_range` edit's `occurrence.match`, or any future nested
 * content-bearing field — so the element rule is shape-recursive, not
 * field-listed. Arrays and plain objects are rebuilt; everything else passes
 * through.
 */
function redactAllStringsDeep(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return SENSITIVE_PLACEHOLDER
  }
  if (depth >= REDACT_WALK_MAX_DEPTH) {
    // Same fail-closed shape as redactCredentialValuesDeep: a capped subtree
    // is serialized rather than passed through, and redact-all-strings of
    // that serialized form is the marker itself.
    return SENSITIVE_PLACEHOLDER
  }
  if (Array.isArray(value)) {
    return value.map((element) => redactAllStringsDeep(element, depth + 1))
  }
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {}
    for (const [field, fieldValue] of Object.entries(value)) {
      copy[field] = redactAllStringsDeep(fieldValue, depth + 1)
    }
    return copy
  }
  return value
}

/**
 * Builds the NEW-6 redacted rawInput copy: top-level content-bearing string
 * fields become "[sensitive]", and EVERY string value of every
 * `replacements`/`edits` element becomes "[sensitive]" at EVERY nesting
 * depth (covering nested `content`/`newString`/`oldString`/`newContent`
 * inside edit elements, plus the nested content positions of structured and
 * occurrence-targeted edits). All other top-level fields — paths, ids,
 * flags — pass through untouched.
 */
function redactSensitiveRawInput(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...input }
  for (const key of RAW_INPUT_CONTENT_KEYS) {
    if (typeof redacted[key] === 'string') {
      redacted[key] = SENSITIVE_PLACEHOLDER
    }
  }
  for (const key of RAW_INPUT_LIST_KEYS) {
    const list = redacted[key]
    if (!Array.isArray(list)) continue
    redacted[key] = list.map((element) =>
      isRecord(element) ? redactAllStringsDeep(element, 0) : element,
    )
  }
  return redacted
}

/** The NEW-3 substitution literal, identical to OutboundHoldback's emit path. */
const CREDENTIAL_VALUE_REDACTED = '[REDACTED_SECRET]'

/**
 * Recursion bound shared by the deep-redaction walks (credential-value and
 * sensitive-string) over a hostile nested rawInput. At the cap a walk does
 * NOT pass the remaining subtree through: it is serialized and the
 * serialized text is redacted instead (fail-closed).
 */
const REDACT_WALK_MAX_DEPTH = 32

/** Applies the credential-value substitution to one serialized text blob. */
function redactCredentialValuesInString(
  text: string,
  credentials: readonly string[],
): string {
  let redacted = text
  for (const credential of credentials) {
    if (credential.length === 0) continue
    redacted = redacted.split(credential).join(CREDENTIAL_VALUE_REDACTED)
  }
  return redacted
}

/**
 * NEW-3 (§12.8): substitutes every configured credential VALUE found in any
 * string at any depth of a rawInput payload with "[REDACTED_SECRET]"
 * (mirroring OutboundHoldback's emit path, which only covers streaming chunk
 * text — rawInput bypassed the holdback entirely). Depth-bounded so a
 * hostile deep payload cannot overflow the stack; at the depth cap the
 * remaining subtree is serialized and the serialized text is redacted rather
 * than passed through unredacted (EV-2, fail-closed).
 */
function redactCredentialValuesDeep(
  value: unknown,
  credentials: readonly string[],
  depth: number,
  redact = redactCredentialValuesInString,
): unknown {
  if (typeof value === 'string') {
    return redact(value, credentials)
  }
  if (depth >= REDACT_WALK_MAX_DEPTH) {
    const serialized = JSON.stringify(value)
    return typeof serialized === 'string'
      ? redact(serialized, credentials)
      : value
  }
  if (Array.isArray(value)) {
    return value.map((element) =>
      redactCredentialValuesDeep(element, credentials, depth + 1, redact),
    )
  }
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {}
    for (const [field, fieldValue] of Object.entries(value)) {
      copy[field] = redactCredentialValuesDeep(
        fieldValue,
        credentials,
        depth + 1,
        redact,
      )
    }
    return copy
  }
  return value
}

/** Whether any collected tool_call location points at a sensitive path. */
function anyLocationSensitive(locations: Array<{ path: string }>): boolean {
  return locations.some((location) => isSensitivePath(location.path))
}

type MutationActionSummary = {
  outcome: string
  path: string
  destinationPath?: string
  afterContent?: string
}

type MutationResultSummary = {
  outcome: string
  actions: MutationActionSummary[]
}

/**
 * Structurally narrows an output JSON value onto the slice of
 * `FileMutationResultV1` the diff/`failed` mapping needs. Deliberately loose
 * (it does NOT require the full result schema) so an existing tool_result
 * that carries only outcome/path/afterContent still drives the tool card's
 * status and diff content. Receipt attachment uses the strictly-validated
 * {@link asConfirmedMutation} instead.
 */
function asMutationResult(value: unknown): MutationResultSummary | undefined {
  if (!isRecord(value) || value.kind !== 'file_mutation_result')
    return undefined
  if (typeof value.outcome !== 'string' || !Array.isArray(value.actions)) {
    return undefined
  }
  const actions: MutationActionSummary[] = []
  for (const element of value.actions) {
    if (!isRecord(element)) continue
    if (
      typeof element.outcome !== 'string' ||
      typeof element.path !== 'string'
    ) {
      continue
    }
    actions.push({
      outcome: element.outcome,
      path: element.path,
      ...(typeof element.destinationPath === 'string'
        ? { destinationPath: element.destinationPath }
        : {}),
      afterContent:
        typeof element.afterContent === 'string'
          ? element.afterContent
          : undefined,
    })
  }
  return { outcome: value.outcome, actions }
}

/**
 * Strictly narrows an output JSON value onto a schema-clean
 * `FileMutationResultV1`, or `undefined`. Only a fully-validated mutation is
 * projected onto a §6.2 receipt envelope (cap.v3 authority is at stake).
 */
function asConfirmedMutation(value: unknown): FileMutationResultV1 | undefined {
  return isFileMutationResultV1(value) ? value : undefined
}

/** NEW-6/GV-25: the literal substituted for every redacted hash (§12.1). */
const REDACTED_HASH = 'sha256:redacted'

/** The NEW-6 placeholder text block substituted for a sensitive-path diff. */
function toolText(text: string): ToolCallContent {
  return { type: 'content', content: { type: 'text', text } }
}

function sensitiveDiffPlaceholder(path: string): ToolCallContent {
  // The text is constant-shape (no file content), so it leaks nothing beyond
  // the already-disclosed fact that this path changed.
  return toolText(`[sensitive file changed: ${path}]`)
}

/**
 * NEW-6 (§12.1, GV-25): the content block for one mutation action. A
 * non-sensitive action with after-text yields a `diff` block; a sensitive-path
 * action yields the `[sensitive file changed]` text placeholder instead of any
 * diff content (the post-edit content must never reach the wire for a
 * sensitive path).
 */
function mutationActionBlock(
  action: MutationActionSummary,
): ToolCallContent | undefined {
  if (
    isSensitivePath(action.path) ||
    (action.destinationPath && isSensitivePath(action.destinationPath))
  ) {
    return sensitiveDiffPlaceholder(action.path)
  }
  if (action.afterContent !== undefined) {
    return { type: 'diff', path: action.path, newText: action.afterContent }
  }
  return undefined
}

/** Content-bearing mutation-result fields redacted for a sensitive-path action. */
const MUTATION_RESULT_CONTENT_KEYS = [
  'afterContent',
  'beforeContent',
  'patch',
  'content',
] as const

/**
 * EV-1: returns `values` with the content-bearing fields of every
 * sensitive-path mutation action replaced with "[sensitive]" (the same
 * placeholder the diff block's convention uses) so the raw-JSON
 * `tool_result` text block never echoes post-edit file content for a
 * sensitive path. Values without a sensitive-path mutation pass through
 * unchanged (the same array when nothing is sensitive), and every serialized
 * line stays JSON.parse-able.
 */
function redactSensitiveMutationValues(values: unknown[]): unknown[] {
  return values.map((value) => {
    if (
      !isRecord(value) ||
      value.kind !== 'file_mutation_result' ||
      !Array.isArray(value.actions)
    ) {
      return value
    }
    return {
      ...value,
      freshCapabilities: [],
      actions: value.actions.map((action) => {
        if (!isRecord(action)) return action
        const { editAnchor: _anchor, ...safeAction } = action
        const redacted = redactHashAction(safeAction)
        if (actionTouchesSensitivePath(action)) {
          for (const key of MUTATION_RESULT_CONTENT_KEYS) {
            if (typeof redacted[key] === 'string')
              redacted[key] = SENSITIVE_PLACEHOLDER
          }
        }
        return redacted
      }),
      ...(isRecord(value.authorityReceipt)
        ? {
            authorityReceipt: redactReceiptHashes(value.authorityReceipt),
          }
        : {}),
    }
  })
}

function actionTouchesSensitivePath(action: {
  path?: unknown
  destinationPath?: unknown
}): boolean {
  return (
    (typeof action.path === 'string' && isSensitivePath(action.path)) ||
    (typeof action.destinationPath === 'string' &&
      isSensitivePath(action.destinationPath))
  )
}

function redactPathHashes<T>(hashes: T): T {
  if (!isRecord(hashes)) return hashes
  return Object.fromEntries(
    Object.entries(hashes).map(([file, hash]) => [
      file,
      isSensitivePath(file) && hash !== null ? REDACTED_HASH : hash,
    ]),
  ) as T
}

function redactHashAction<
  T extends {
    path?: unknown
    destinationPath?: unknown
    beforeHash?: unknown
    afterHash?: unknown
    forward?: unknown
  },
>(action: T): T {
  const sensitive = actionTouchesSensitivePath(action)
  return {
    ...action,
    ...(sensitive && action.beforeHash !== undefined
      ? { beforeHash: action.beforeHash === null ? null : REDACTED_HASH }
      : {}),
    ...(sensitive && action.afterHash !== undefined
      ? { afterHash: action.afterHash === null ? null : REDACTED_HASH }
      : {}),
    ...(isRecord(action.forward)
      ? {
          forward: {
            ...action.forward,
            afterHashes: redactPathHashes(action.forward.afterHashes),
          },
        }
      : {}),
  }
}

function redactReceiptHashes<
  T extends { actions?: unknown; finalHashes?: unknown },
>(receipt: T): T {
  return {
    ...receipt,
    ...(Array.isArray(receipt.actions)
      ? {
          actions: receipt.actions.map((action) =>
            isRecord(action) ? redactHashAction(action) : action,
          ),
        }
      : {}),
    ...(receipt.finalHashes
      ? { finalHashes: redactPathHashes(receipt.finalHashes) }
      : {}),
  }
}

function redactActionOutcome(outcome: ActionOutcome): ActionOutcome {
  const sensitive =
    outcome.effect.confirmedPaths.some(isSensitivePath) ||
    outcome.effect.forward?.some((forward) =>
      Object.keys(forward.afterHashes).some(isSensitivePath),
    )
  return {
    ...outcome,
    basis: {
      ...outcome.basis,
      ...(sensitive ? { inputHash: REDACTED_HASH } : {}),
    },
    effect: {
      ...outcome.effect,
      ...(outcome.effect.forward
        ? {
            forward: outcome.effect.forward.map((forward) => ({
              ...forward,
              afterHashes: redactPathHashes(forward.afterHashes),
            })),
          }
        : {}),
    },
  }
}

export function redactWireErrorText(text: string, credentials: readonly string[]): string {
  return sanitizeOutbound(redactCredentialValuesInString(text, credentials))
}

/** Additive terminal metadata uses the same redaction as streamed action receipts. */
export function projectOutcomesForWire(result: {
  runOutcome?: RunOutcome
  taskAcceptance?: TaskAcceptance
  actionOutcomes?: ActionOutcome[]
}, credentials: readonly string[] = []): {
  runOutcome?: RunOutcome
  taskAcceptance?: TaskAcceptance
  actionOutcomes?: ActionOutcome[]
} {
  return {
    ...(result.runOutcome ? { runOutcome: redactCredentialValuesDeep(result.runOutcome, credentials, 0, redactWireErrorText) as RunOutcome } : {}),
    ...(result.taskAcceptance ? { taskAcceptance: redactCredentialValuesDeep(result.taskAcceptance, credentials, 0, redactWireErrorText) as TaskAcceptance } : {}),
    ...(result.actionOutcomes
      ? { actionOutcomes: result.actionOutcomes.map((outcome) =>
          redactCredentialValuesDeep(redactActionOutcome(outcome), credentials, 0, redactWireErrorText) as ActionOutcome) }
      : {}),
  }
}

/**
 * Builds the redacted §6.2 receipt envelope for a confirmed mutation, with
 * NEW-6 hash redaction applied to the mutation projection and its kept-verbatim
 * `authorityReceipt.finalHashes`. Mirrors `toWireReceipt` (the envelope
 * `toWireMutation` projection already drops `afterContent`/`patch`/`editAnchor`
 * and pins `freshCapabilities: []`), then rewrites the hashes of every
 * sensitive-path action to `"sha256:redacted"`.
 */
function buildReceiptEnvelope(
  mutation: FileMutationResultV1,
  ctx: EventBridgeContext,
): Record<string, unknown> {
  const wire = toWireMutation(mutation)
  wire.actions = wire.actions.map(redactHashAction)
  if (wire.authorityReceipt)
    wire.authorityReceipt = redactReceiptHashes(wire.authorityReceipt)
  const envelope: Record<string, unknown> = {
    kind: 'openbuff.receipt_envelope',
    version: 1,
    sessionId: ctx.sessionId,
    toolCallId: ctx.toolCallId,
    laneId: 'main',
    mutation: wire,
  }
  return envelope
}

/** The JSON values of a tool_result output (media parts are never emitted). */
function jsonValuesOf(output: ToolResultOutput[]): unknown[] {
  const values: unknown[] = []
  for (const part of output) {
    // `media` parts carry raw output bytes; they are never emitted (§12.1).
    if (part.type === 'json')
      values.push(
        isMcpToolResultEnvelope(part.value)
          ? projectMcpToolResultForDisplay(part.value)
          : part.value,
      )
  }
  return values
}

/** Caps serialized tool-result text at `maxBytes` UTF-8 with a marker (§12.1). */
function capUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder()
  if (encoder.encode(text).byteLength <= maxBytes) return text
  let truncated = text
  while (
    truncated.length > 0 &&
    encoder.encode(truncated).byteLength > maxBytes
  ) {
    truncated = truncated.slice(0, Math.ceil(truncated.length / 2))
  }
  return `${truncated}\n[truncated]`
}

// Separate from the legacy 64 KiB JSON display cap. Limit total raw bytes per
// action and the number of receipts even when reading an untrusted ACP peer.
const ACP_BROWSER_MAX_BYTES = 4 * 1024 * 1024
const ACP_BROWSER_MAX_RECEIPTS = 120
const BROWSER_RESOURCE_PREFIX = 'openbuff://browser/'
const BROWSER_EVIDENCE_MISSING = 'Browser evidence bytes were not delivered over ACP.'

type WireBrowserArtifact = Omit<WebArtifact, 'path'> & { uri: string }
type WireBrowserEvidence = {
  artifact: WireBrowserArtifact
  status: 'inline' | 'unavailable'
  reason?: string
}

function browserArtifactIdentity(artifact: WebArtifact): WireBrowserArtifact | undefined {
  const parsed = webArtifactSchema.safeParse(artifact)
  if (!parsed.success || !/^[a-f0-9]{64}$/.test(parsed.data.sha256) || parsed.data.sha256.length !== 64)
    return undefined
  const { path: _hostPath, ...identity } = parsed.data
  return { ...identity, uri: `${BROWSER_RESOURCE_PREFIX}${identity.sha256}` }
}

function sanitizeBrowserText(text: string, credentials: readonly string[]): string {
  return sanitizeOutbound(redactCredentialValuesInString(text, credentials))
    // The streaming chokepoint matches KEY= through non-whitespace. Remove
    // the prefix on already-redacted pairs so it cannot consume JSON syntax.
    .replace(/(?:OPENROUTER_API_KEY|ANTHROPIC_API_KEY|OPENAI_API_KEY)=(?:\[REDACTED_SECRET\])?/g, CREDENTIAL_VALUE_REDACTED)
}

/** Decode canonical base64 only after verifying the allocation bound. */
function decodeBrowserBlob(blob: unknown, bytes: number): Buffer | undefined {
  if (bytes === 0 || typeof blob !== 'string' || blob.length !== 4 * Math.ceil(bytes / 3)) return undefined
  const data = Buffer.from(blob, 'base64')
  return data.length === bytes && data.toString('base64') === blob ? data : undefined
}

function matchesBrowserDigest(data: Buffer, artifact: WireBrowserArtifact): boolean {
  return createHash('sha256').update(data).digest('hex') === artifact.sha256
}

function projectBrowserEvidence(
  evidence: readonly BrowserEvidence[],
  credentials: readonly string[],
) {
  const metadata: WireBrowserEvidence[] = []
  const content: ToolCallContent[] = []
  const receipts = new Map<string, WireBrowserEvidence>()
  let budget = ACP_BROWSER_MAX_BYTES
  for (const entry of evidence.slice(0, ACP_BROWSER_MAX_RECEIPTS)) {
    const artifact = browserArtifactIdentity(entry.artifact)
    if (!artifact) continue
    // Only the SDK event's sideband is an authority for bytes. The captured
    // path is used to match a display receipt below, never for filesystem I/O.
    artifact.expiresAt = sanitizeBrowserText(artifact.expiresAt, credentials).slice(0, 128)
    let reason: string | undefined
    const blob = entry.data
    if (entry.status !== 'inline') {
      reason = (entry.artifact.path && entry.reason?.replaceAll(entry.artifact.path, artifact.uri)) || entry.reason || BROWSER_EVIDENCE_MISSING
    } else if (artifact.bytes > budget) {
      reason = 'Browser evidence exceeds the ACP inline byte limit.'
    } else {
      budget -= artifact.bytes
      const data = decodeBrowserBlob(blob, artifact.bytes)
      if (!data || blob === undefined || !matchesBrowserDigest(data, artifact)) {
        reason = 'Browser evidence bytes do not match the receipt.'
      } else {
        // Redacting text changes its hash. The decoded bytes (not just the
        // base64 envelope) must pass the same policy as ordinary tool text.
        const text = data.toString('utf8')
        if (credentials.some((value) => value !== '' && (text.includes(value) || blob.includes(value))) ||
            sanitizeOutbound(text) !== text) {
          reason = 'Browser evidence requires credential redaction; original bytes withheld.'
        } else {
          content.push({ type: 'content', content: { type: 'resource', resource: {
            uri: artifact.uri, mimeType: artifact.mediaType, blob,
          } } })
        }
      }
    }
    const delivery: WireBrowserEvidence = reason !== undefined
      ? { artifact, status: 'unavailable', reason: sanitizeBrowserText(reason, credentials).slice(0, 512) || BROWSER_EVIDENCE_MISSING }
      : { artifact, status: 'inline' }
    metadata.push(delivery)
    receipts.set(entry.artifact.path, delivery)
  }
  return { metadata, content, receipts, unavailable: evidence.length !== content.length }
}

/** Recover only receipt-matched embedded resources; a URI is never opened. */
export function readBrowserEvidenceFromWire(metadata: unknown, content: unknown): BrowserEvidence[] {
  if (!Array.isArray(metadata)) return []
  const resources = new Map<string, Record<string, unknown>>()
  if (Array.isArray(content)) {
    for (const part of content) {
      if (!isRecord(part) || part.type !== 'content' || !isRecord(part.content) || part.content.type !== 'resource') continue
      const resource = part.content.resource
      if (isRecord(resource) && typeof resource.uri === 'string' &&
          resource.uri.length === BROWSER_RESOURCE_PREFIX.length + 64 && resource.uri.startsWith(BROWSER_RESOURCE_PREFIX) &&
          typeof resource.mimeType === 'string' && resource.mimeType.length <= 32) {
        resources.set(`${resource.uri}\0${resource.mimeType}`, resource)
      }
    }
  }
  const evidence: BrowserEvidence[] = []
  let budget = ACP_BROWSER_MAX_BYTES
  for (const entry of metadata.slice(0, ACP_BROWSER_MAX_RECEIPTS)) {
    if (!isRecord(entry) || (entry.status !== 'inline' && entry.status !== 'unavailable') || !isRecord(entry.artifact)) continue
    const parsed = webArtifactSchema.safeParse({ ...entry.artifact, path: entry.artifact.uri })
    if (!parsed.success) continue
    const identity = browserArtifactIdentity(parsed.data)
    if (!identity || entry.artifact.uri !== identity.uri) continue
    const artifact = { ...parsed.data, expiresAt: sanitizeBrowserText(parsed.data.expiresAt, []).slice(0, 128) }
    const resource = resources.get(`${identity.uri}\0${identity.mediaType}`)
    let reason = entry.status === 'unavailable' && typeof entry.reason === 'string'
      ? sanitizeBrowserText(entry.reason, []).slice(0, 512) : BROWSER_EVIDENCE_MISSING
    if (entry.status === 'inline' && identity.bytes > budget) {
      reason = 'Browser evidence exceeds the ACP inline byte limit.'
    } else if (entry.status === 'inline' && resource) {
      budget -= identity.bytes
      const data = typeof resource.blob === 'string'
        ? decodeBrowserBlob(resource.blob, identity.bytes)
        : identity.mediaType === 'text/plain' && identity.bytes > 0 && typeof resource.text === 'string' &&
            resource.text.length <= identity.bytes && Buffer.byteLength(resource.text) === identity.bytes
          ? Buffer.from(resource.text)
          : undefined
      if (data && matchesBrowserDigest(data, identity)) {
        evidence.push({ artifact, status: 'inline', data: data.toString('base64') })
        continue
      }
    }
    evidence.push({ artifact, status: 'unavailable', reason })
  }
  return evidence
}

/** Tool updates carry the bytes; the terminal report carries source identity. */
export function portableResearchReport(value: unknown, credentials: readonly string[]): Record<string, import('@codebuff/common/types/json').JSONValue> | undefined {
  if (!isRecord(value) || !Array.isArray(value.questions) || !Array.isArray(value.sources) || !Array.isArray(value.skippedQuestions)) return undefined
  let partial = false
  const scrub = (input: string, limit: number) => {
    if (input.length > limit) partial = true
    return sanitizeBrowserText(input.slice(0, limit * 2), credentials)
      .replace(/\/[^\s"<>]{0,4096}ob-web-evidence-[a-zA-Z0-9]+\/[^\s"<>]+/g, '[retained browser evidence]')
      .slice(0, limit)
  }
  const strings = (inputs: unknown, count: number, limit: number) => {
    if (!Array.isArray(inputs)) return []
    if (inputs.length > count) partial = true
    return inputs.slice(0, count).filter((input): input is string => typeof input === 'string').map(input => scrub(input, limit))
  }
  const questions = value.questions.slice(0, 32).filter(isRecord).map(question => ({
    question: scrub(String(question.question ?? ''), 420), status: scrub(String(question.status ?? ''), 32),
    answer: scrub(String(question.answer ?? ''), 1600), citations: strings(question.citations, 10, 2048), sourceIds: strings(question.sourceIds, 10, 100),
  }))
  const fields = ['url', 'title', 'sourceId', 'observedAt', 'excerpt', 'textSha256', 'coverage', 'backend'] as const
  const sources = value.sources.slice(0, 32).filter(isRecord).map(source => Object.fromEntries(fields.flatMap(field =>
    typeof source[field] === 'string' ? [[field, scrub(source[field], field === 'url' ? 2048 : field === 'excerpt' ? 1400 : 500)]] as const : [])))
  const skippedQuestions = strings(value.skippedQuestions, 32, 420)
  const backendNotes = strings(value.backendNotes, 16, 512)
  if (value.questions.length > questions.length || value.sources.length > sources.length) partial = true
  const report = { questions, sources, skippedQuestions, backendNotes, artifactDelivery: 'tool_updates', ...(partial ? { reportProjection: 'partial' } : {}) }
  if (Buffer.byteLength(JSON.stringify(report)) > TOOL_RESULT_CONTENT_MAX_BYTES) {
    return { ...report, questions: [], sources: [], skippedQuestions: [], backendNotes: [], reportProjection: 'partial', questionCount: value.questions.length, sourceCount: value.sources.length }
  }
  return report
}

const BROWSER_NON_SUCCESS = new Set(['blocked', 'partial', 'denied', 'unavailable', 'cancelled', 'error'])

export function browserToolFailure(value: unknown): string | undefined {
  if (!isRecord(value) || isMcpToolResultEnvelope(value)) return undefined
  if (typeof value.artifactError === 'string' && value.artifactError) return value.artifactError
  if (typeof value.status === 'string' && BROWSER_NON_SUCCESS.has(value.status))
    return typeof value.errorMessage === 'string' && value.errorMessage ? value.errorMessage : `Browser action reported ${value.status}.`
  if (value.success === false)
    return typeof value.error === 'string' && value.error ? value.error : 'Browser action failed.'
  return undefined
}

/** Project native browser JSON for display, not for evidence authorization. */
function projectBrowserValues(
  values: readonly unknown[],
  receipts: ReadonlyMap<string, WireBrowserEvidence>,
  credentials: readonly string[],
  unavailable: boolean,
) {
  const attachmentTypes = {
    screenshotAttached: 'image/', diffAttached: 'image/',
    recordingAttached: 'image/', pdfAttached: 'application/pdf',
  }
  const visit = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') return sanitizeBrowserText(value, credentials)
    if (depth >= REDACT_WALK_MAX_DEPTH) return '[omitted]'
    if (Array.isArray(value)) return value.map((item) => visit(item, depth + 1))
    if (!isRecord(value)) return value
    const { artifact, screenshots: _media, mediaIndices: _indices, ...rest } = value
    const delivery = isRecord(artifact) && typeof artifact.path === 'string'
      ? receipts.get(artifact.path) : undefined
    const matches = delivery && isRecord(artifact) && artifact.sha256 === delivery.artifact.sha256 &&
      artifact.mediaType === delivery.artifact.mediaType && artifact.bytes === delivery.artifact.bytes
    const fields = Object.fromEntries(Object.entries(rest).map(([key, field]) => [sanitizeBrowserText(key, credentials), visit(field, depth + 1)]))
    if (matches) {
      const { uri, ...identity } = delivery.artifact
      fields.artifact = { ...identity, path: uri }
    }
    let missing = artifact !== undefined && (!matches || delivery.status !== 'inline')
    for (const [key, mediaType] of Object.entries(attachmentTypes)) {
      if (fields[key] === true && (!matches || delivery.status !== 'inline' || !delivery.artifact.mediaType.startsWith(mediaType))) {
        fields[key] = false
        missing = true
      }
    }
    if (missing) {
      unavailable = true
      fields.artifactError ??= matches ? delivery.reason ?? BROWSER_EVIDENCE_MISSING : BROWSER_EVIDENCE_MISSING
    }
    return fields
  }
  const projected = values.map((value) => isRecord(value) && !isMcpToolResultEnvelope(value)
    ? visit(value, 0) : value)
  if (unavailable) {
    const first = projected.find((value) => isRecord(value) && !isMcpToolResultEnvelope(value))
    if (isRecord(first)) first.artifactError ??= BROWSER_EVIDENCE_MISSING
  }
  return { projected, unavailable }
}

export function projectBrowserOutputFromWire(
  output: ToolResultOutput[],
  evidence: readonly BrowserEvidence[],
  unavailable: boolean,
): ToolResultOutput[] {
  const receipts = new Map<string, WireBrowserEvidence>()
  for (const entry of evidence) {
    const { path, ...identity } = entry.artifact
    receipts.set(path, { artifact: { ...identity, uri: path },
      status: entry.status === 'inline' ? 'inline' : 'unavailable', reason: entry.reason })
  }
  const { projected } = projectBrowserValues(
    output.flatMap((part) => part.type === 'json' ? [part.value] : []),
    receipts, [], unavailable,
  )
  return projected.map((value) => ({ type: 'json', value: value as JSONValue }))
}

function compactBrowserResult(value: Record<string, unknown>) {
  // Keep the decision and citation fields even if the page/diagnostic body
  // overflows. Clip individual display fields before serialization so the
  // replacement is itself a complete JSON record (not an invalid prefix).
  const fields = (record: Record<string, unknown>, bounds: Record<string, number>) => {
    const clipped: Record<string, string | number | boolean> = {}
    for (const [key, bytes] of Object.entries(bounds)) {
      const field = record[key]
      if (typeof field === 'number' || typeof field === 'boolean') clipped[key] = field
      else if (typeof field === 'string' && bytes) {
        let preview = field.slice(0, bytes)
        while (Buffer.byteLength(JSON.stringify(preview)) > bytes) preview = preview.slice(0, preview.length >>> 1)
        clipped[key] = preview
      }
    }
    return clipped
  }
  return {
    ...fields(value, {
      backend: 32, status: 32, errorMessage: 768, retryAfterSeconds: 0,
      url: 4096, title: 500, cached: 0, snapshotId: 64, artifactError: 512,
      success: 0, action: 64, error: 768, reason: 500, nextStep: 500,
      fallbackReason: 500, screenshotAttached: 0, diffAttached: 0,
      recordingAttached: 0, pdfAttached: 0,
    }),
    ...(value.artifact ? { artifact: value.artifact } : {}),
    ...(isRecord(value.source) ? { source: {
      ...fields(value.source, {
        sourceId: 128, url: 8192, title: 4096, observedAt: 128, excerpt: 8192,
        textSha256: 128, coverage: 32, backend: 32,
      }),
      ...(value.source.artifact ? { artifact: value.source.artifact } : {}),
    } } : {}),
    resultOmittedForLength: true,
  }
}

function browserResultText(values: unknown[]): string {
  const text = values.map((value) => JSON.stringify(value)).join('\n')
  if (Buffer.byteLength(text) <= TOOL_RESULT_CONTENT_MAX_BYTES) return text
  const lines: string[] = []
  let remaining = TOOL_RESULT_CONTENT_MAX_BYTES
  for (const value of values) {
    if (!isRecord(value) || isMcpToolResultEnvelope(value)) continue
    const line = JSON.stringify(compactBrowserResult(value))
    const bytes = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (bytes > remaining) continue
    lines.push(line)
    remaining -= bytes
  }
  return lines.join('\n')
}

type PlanEntry = {
  content: string
  priority: 'medium'
  status: 'pending' | 'in_progress' | 'completed'
}

/**
 * Builds §4.2 `plan` entries from a `write_todos` result's `currentTodos`
 * (`{task, completed}[]`): each todo becomes
 * `{content: task, priority: 'medium', status: completed ? 'completed' : 'pending'}`
 * and the FIRST incomplete todo becomes `in_progress`. Returns `undefined`
 * when the output carries no todo list at all.
 */
function planEntriesFromWriteTodos(values: unknown[]): PlanEntry[] | undefined {
  for (const value of values) {
    if (!isRecord(value) || !Array.isArray(value.currentTodos)) continue
    const entries: PlanEntry[] = []
    let markedFirstIncomplete = false
    for (const todo of value.currentTodos) {
      if (!isRecord(todo) || typeof todo.task !== 'string') continue
      if (todo.completed === true) {
        entries.push({
          content: todo.task,
          priority: 'medium',
          status: 'completed',
        })
        continue
      }
      if (!markedFirstIncomplete) {
        markedFirstIncomplete = true
        entries.push({
          content: todo.task,
          priority: 'medium',
          status: 'in_progress',
        })
        continue
      }
      entries.push({
        content: todo.task,
        priority: 'medium',
        status: 'pending',
      })
    }
    return entries
  }
  return undefined
}

/**
 * Maps one `PrintModeEvent` onto zero or more ACP `session/update` payloads
 * per §4.2. Payload shapes are the ACP `SessionUpdate` union members (a
 * `sessionUpdate` discriminant) plus the `_openbuff.dev/event` ext
 * notification, emitted as `{ method, params }` so the host can dispatch it
 * as a notification rather than a session update.
 *
 * Variants with no §4.2 row (`start`) emit nothing; an UNKNOWN variant throws
 * {@link UnhandledPrintModeVariantError} naming it.
 */
export function printModeToSessionUpdates(
  event: PrintModeEvent,
  ctx: EventBridgeContext,
): Array<unknown> {
  switch (event.type) {
    case 'text': {
      // Subagent text is forwarded only when events=`full`. The real `text`
      // variant carries `agentId` but no `parentAgentId`, so only `agentId`
      // is forwarded in `_meta` rather than invented.
      const isSubagent = event.agentId !== undefined
      if (isSubagent && ctx.eventsMode !== 'full') return []
      const payload: Record<string, unknown> = {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: event.text },
      }
      if (ctx.runId !== undefined) payload.messageId = ctx.runId
      if (isSubagent) {
        payload._meta = { 'openbuff.dev': { agentId: event.agentId } }
      }
      return [payload]
    }
    case 'reasoning_delta': {
      // `ancestorRunIds` is empty exactly for the root run, so root-only means
      // an empty lineage unless events=`full`.
      if (event.ancestorRunIds.length > 0 && ctx.eventsMode !== 'full') {
        return []
      }
      const payload: Record<string, unknown> = {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: event.text },
      }
      if (ctx.runId !== undefined) payload.messageId = ctx.runId
      return [payload]
    }
    case 'tool_call': {
      const locations = collectLocations(event.input, ctx.projectRoot)
      const payload: Record<string, unknown> = {
        sessionUpdate: 'tool_call',
        toolCallId: event.toolCallId,
        // The tool registry's display label is not reachable from a pure,
        // transport-free function, so the tool name stands in as the title.
        title: event.toolName,
        kind: ctx.toolKind(event.toolName),
        status: 'pending',
      }
      if (locations.length > 0) payload.locations = locations
      // NEW-6 (§12.8): rawInput rides every tool card. When any collected
      // location path is sensitive, the content-bearing input fields are
      // replaced with "[sensitive]" (GV-25) before emission; the §12.1
      // transport chokepoint stays the last line of defense for the rest.
      // NEW-6 (§12.8): rawInput rides every tool card. When any collected
      // location path is sensitive, the content-bearing input fields are
      // replaced with "[sensitive]" (GV-25) before emission; the §12.1
      // transport chokepoint stays the last line of defense for the rest.
      // NEW-3 (§12.8): the streaming holdback only covers chunk text, so the
      // credential-value substitution is applied to rawInput here too — any
      // configured credential value embedded in the tool input is replaced
      // with "[REDACTED_SECRET]" before the card crosses the wire.
      const rawInput = anyLocationSensitive(locations)
        ? redactSensitiveRawInput(event.input)
        : event.input
      const credentials = ctx.credentialValues ?? []
      payload.rawInput = isBrowserEvidenceTool(event.toolName)
        ? redactCredentialValuesDeep(rawInput, credentials, 0, sanitizeBrowserText)
        : credentials.some((value) => value.length > 0)
          ? redactCredentialValuesDeep(rawInput, credentials, 0)
          : rawInput
      const browserChild = matchingBrowserSpawn(event, ctx.browserSpawn)
      if (browserChild) payload._meta = { 'openbuff.dev': { browserChild } }
      return [payload]
    }
    case 'tool_start': {
      return [
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: event.toolCallId,
          status: 'in_progress',
        },
      ]
    }
    case 'tool_result': {
      // GV-16: keep internal results off the wire except the native browser
      // tool on an explicitly tracked browser/researcher's spawn card.
      const browserChild = matchingBrowserSpawn(event, ctx.browserSpawn)
      if (event.parentAgentId !== undefined && !browserChild) return []

      const values = jsonValuesOf(event.output)
      const browser = isBrowserEvidenceTool(event.toolName) &&
        values.some((value) => isRecord(value) && !isMcpToolResultEnvelope(value))
      if (browserChild && !browser) return []
      const planEntries =
        event.toolName === 'write_todos'
          ? planEntriesFromWriteTodos(values)
          : undefined
      if (planEntries !== undefined) {
        return [{ sessionUpdate: 'plan', entries: planEntries }]
      }

      const classified =
        event.actionOutcome ??
        classifyActionOutput(event.toolName, event.output)
      let failed = classified.outcome !== 'succeeded'
      // Keep canonical refused/uncertain receipts as observations too.
      let canonicalMutation: FileMutationResultV1 | undefined
      for (const value of values) {
        if (!isRecord(value)) continue
        // The classifier consumed the MCP envelope's authoritative isError.
        // Its other fields are peer data, never native error/mutation receipts.
        if (isMcpToolResultEnvelope(value)) continue
        const errorMessage = value.errorMessage
        if (typeof errorMessage === 'string' && errorMessage.length > 0) {
          failed = true
        }
        // A native tool-result error carries `error.message`, not
        // `errorMessage`, but is by definition a failed result.
        if (value.kind === 'native_tool_result_error') failed = true
        const parsed = asMutationResult(value)
        if (parsed !== undefined) {
          // §4.2: a mutation outcome outside {applied} fails the tool card.
          if (parsed.outcome !== 'applied') failed = true
        }
        const confirmed = asConfirmedMutation(value)
        if (confirmed !== undefined) canonicalMutation = confirmed
      }

      const content: ToolCallContent[] = []
      // EV-1: redact sensitive mutation bodies before projecting JSON. Native
      // browser results also scrub host paths and keep typed status/coverage
      // parseable when the display body has to be omitted.
      const credentials = ctx.credentialValues ?? []
      const evidence = browser ? projectBrowserEvidence(event.browserEvidence ?? [], credentials) : undefined
      const browserValues = evidence && projectBrowserValues(values, evidence.receipts, credentials, evidence.unavailable)
      const text = browserValues
        ? browserResultText(browserValues.projected)
        : capUtf8(redactSensitiveMutationValues(values).map((value) => JSON.stringify(value)).join('\n'), TOOL_RESULT_CONTENT_MAX_BYTES)
      if (browserValues?.unavailable || browser && values.some((value) => browserToolFailure(value) !== undefined)) failed = true
      if (text.length > 0) content.push(toolText(text))
      if (evidence) content.push(...evidence.content)
      if (canonicalMutation !== undefined) {
        for (const action of getConfirmedAppliedActionsV1(canonicalMutation)) {
          // Mutations add `diff` content when after-text is available
          // (`afterContent` present, §4.2). The tool_result variant carries
          // no before-text, so the block omits `oldText` rather than
          // inventing it. NEW-6 (§12.1, GV-25): a sensitive-path action emits
          // a `[sensitive file changed]` text placeholder instead of any
          // `diff` content, and its hashes are redacted on the receipt.
          const block = mutationActionBlock(action)
          if (block !== undefined) content.push(block)
        }
      }

      const payload: Record<string, unknown> = {
        sessionUpdate: 'tool_call_update',
        toolCallId: event.toolCallId,
        status: failed ? 'failed' : 'completed',
      }
      if (content.length > 0) payload.content = content
      // §4.2/§6.2: a confirmed mutation attaches the redacted receipt
      // envelope to `_meta["openbuff.dev"].receipt` (cap.v3 tokens never
      // leave the core — toWireMutation drops afterContent/patch/editAnchor
      // and pins freshCapabilities to []).
      if (canonicalMutation !== undefined || event.actionOutcome || evidence?.metadata.length || browserChild) {
        payload._meta = {
          'openbuff.dev': {
            ...(evidence?.metadata.length ? { browserEvidence: evidence.metadata } : {}),
            ...(browserChild ? { browserChild } : {}),
            ...(canonicalMutation
              ? {
                  receipt: buildReceiptEnvelope(canonicalMutation, {
                    ...ctx,
                    toolCallId: event.toolCallId,
                  }),
                }
              : {}),
            ...(event.actionOutcome
              ? { actionOutcome: redactActionOutcome(event.actionOutcome) }
              : {}),
          },
        }
      }
      // `rawOutput` is deliberately never attached (§12.1).
      return [payload]
    }
    case 'subagent_start': {
      // Without the parent's spawn toolCallId there is no card to attach to,
      // so nothing is emitted rather than inventing an id.
      if (event.spawnToolCallId === undefined) return []
      return [
        {
          sessionUpdate: 'tool_call',
          toolCallId: event.spawnToolCallId,
          title: event.displayName,
          kind: ctx.toolKind('spawn_agents'),
          status: 'pending',
          _meta: {
            'openbuff.dev': {
              agent: {
                agentId: event.agentId,
                agentType: event.agentType,
                displayName: event.displayName,
                ...(browserToolForAgentType(event.agentType) ? {
                  onlyChild: event.onlyChild,
                  parentAgentId: event.parentAgentId,
                  spawnIndex: event.spawnIndex,
                } : {}),
              },
            },
          },
        },
      ]
    }
    case 'subagent_finish': {
      if (event.spawnToolCallId === undefined) return []
      return [
        {
          sessionUpdate: 'tool_call_update',
          toolCallId: event.spawnToolCallId,
          status:
            event.error !== undefined || runFailureMessage(event)
              ? 'failed'
              : 'completed',
          _meta: {
            'openbuff.dev': {
              agent: {
                agentId: event.agentId,
                agentType: event.agentType,
                displayName: event.displayName,
                ...(browserToolForAgentType(event.agentType) ? {
                  onlyChild: event.onlyChild,
                  parentAgentId: event.parentAgentId,
                  spawnIndex: event.spawnIndex,
                } : {}),
                ...(event.runOutcome ? { runOutcome: event.runOutcome } : {}),
                ...(event.taskAcceptance
                  ? { taskAcceptance: event.taskAcceptance }
                  : {}),
              },
            },
          },
        },
      ]
    }
    case 'context_window': {
      // The variant carries `used`/`max` (and optional compaction telemetry
      // this mapping does not surface), so only used/size are emitted.
      return [
        {
          sessionUpdate: 'usage_update',
          used: event.used,
          size: event.max,
        },
      ]
    }
    case 'finish': {
      // `totalCost` is required on the variant; cost is local estimation only.
      return [
        {
          sessionUpdate: 'usage_update',
          cost: { amount: event.totalCost, currency: 'USD' },
          ...(event.runOutcome || event.taskAcceptance || event.actionOutcomes
            ? {
                _meta: { 'openbuff.dev': projectOutcomesForWire(event, ctx.credentialValues) },
              }
            : {}),
        },
      ]
    }
    case 'error': {
      // Auto-recovering errors are never emitted (§4.2); terminal errors are
      // mapped to the `session/prompt` JSON-RPC error by
      // printModeErrorToRpcError, not to a session update.
      return []
    }
    case 'start': {
      // No §4.2 row maps `start` onto any client-visible message.
      return []
    }
    case 'usage':
    case 'provider_status':
      // Only the turn-bound, separately negotiated provider telemetry channel
      // may carry these, even when the generic events extension is enabled.
      return []
    case 'job_update':
    case 'terminal_output_status':
    case 'phase':
    case 'context_compaction':
    case 'context_compaction_status':
    case 'context_compaction_progress':
    case 'context_request_trim':
    case 'memory_reuse':
    case 'download': {
      // §4.2: telemetry variants reach the client ONLY as the
      // `_openbuff.dev/event` ext notification when events=`full`, and never
      // as `tool_call`/`tool_result`.
      if (ctx.eventsMode !== 'full') return []
      return [
        {
          method: EXT_EVENT_METHOD,
          params: { sessionId: ctx.sessionId, event },
        },
      ]
    }
    default: {
      const unhandled = event as { type?: unknown }
      const unhandledType = unhandled.type
      throw new UnhandledPrintModeVariantError(
        typeof unhandledType === 'string'
          ? unhandledType
          : String(unhandledType),
      )
    }
  }
}
