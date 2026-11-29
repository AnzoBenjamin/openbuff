import { createHash } from 'node:crypto'

import { AnalyticsEvent } from '@codebuff/common/constants/analytics-events'
import {
  isOpenAIProviderModel,
  isChatGptOAuthModelAllowed,
} from '@codebuff/common/constants/chatgpt-oauth'
import { models } from '@codebuff/common/old-constants'
import { withTransportTruncation } from '@codebuff/common/types/contracts/llm'
import { buildArray } from '@codebuff/common/util/array'
import { normalizeProviderRequestBodyForCacheDebug } from '@codebuff/common/util/cache-debug'
import {
  getErrorObject,
  promptAborted,
  promptSuccess,
} from '@codebuff/common/util/error'
import { convertCbToModelMessages } from '@codebuff/common/util/messages'
import { isExplicitlyDefinedModel } from '@codebuff/common/util/model-utils'
import { StopSequenceHandler } from '@codebuff/common/util/stop-sequence'
import {
  asSchema,
  streamText,
  generateText,
  generateObject,
  NoSuchToolError,
  NoOutputGeneratedError,
  APICallError,
  ToolCallRepairError,
  InvalidToolInputError,
  TypeValidationError,
} from 'ai'

import {
  getModelForRequest,
  resolveModelContextWindow,
} from './model-provider'
import { classifyNamedProviderFailure, getScopedSessionRouteHealth } from './failover'
import type { RouteHealthRegistry } from './failover'
import {
  createRetryCoordinator,
  readProviderStream,
  rememberProviderRepair,
  takeProviderRepair,
  waitForSignal,
} from './provider-retry'
import type { AttemptDecision } from './provider-retry'
import { buildSpawnAgentsInputForDirectAgentCall } from './direct-agent-tool-repair'
import { createCachePrefixTracker } from './cache-prefix-tracker'
import {
  getMaxOutputBytesForModel,
  loadProviderConfigSync,
  resolveConfiguredAgentModelConfig,
  resolveConfiguredProviderModelMetadata,
  resolveModelCapabilities,
  resolveProviderRoutePlan,
} from '../provider-config'
import type { ProviderRouteCandidate } from '../provider-config'
import {
  getCapturedProviderConfig,
  getProviderCredentialHealthIdentity,
} from '../host-config'
import type { ProviderHostContext } from '../host-config'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { PrintModeProviderStatus } from '@codebuff/common/types/print-mode'
import type {
  RequestAdmissionStore,
  RequestAdmissionBasis,
  RequestCostProvenance,
  SpendingPolicy,
} from '@codebuff/common/types/request-admission'
import {
  centsToUsdMicros,
  computeStrictReservationUsdMicros,
} from '../services/request-admission-store'
import { observeRetryWait } from '../services/retry-wait-status'
import { refreshChatGptOAuthToken } from '../credentials'
import { getSystemProcessEnv } from '../env'

export type LlmHostDeps = Readonly<{
  providerContext: ProviderHostContext
  getModel?: typeof getModelForRequest
  /** Explicit session health; otherwise scoped to config and captured credential values. */
  routeHealth?: RouteHealthRegistry
  /** Host-owned durable authority shared by root and descendant attempts. */
  requestAdmission?: RequestAdmissionStore
  /** Stable across ordinary turns, isolated from new conversations and forks. */
  promptCacheSessionId?: string
}>

const trackCachePrefix = createCachePrefixTracker()
import {
  getProviderContentPolicyFinishError,
  getErrorStatusCode,
  isProviderAbortError,
  normalizeProviderContentPolicyError,
} from '../error-utils'
import { getRetryAfterHeader, parseRetryAfterMs, waitForBackoffDelay } from '../retry-config'
import type { RetryExecutionOptions } from '../retry-config'

import type { ModelRequestParams } from './model-provider'
import type { OpenRouterProviderRoutingOptions } from '@codebuff/common/types/agent-template'
import type {
  PromptAiSdkFn,
  PromptAiSdkStreamFn,
  PromptAiSdkStructuredInput,
  PromptAiSdkStructuredOutput,
  RequestContextTrimInfo,
} from '@codebuff/common/types/contracts/llm'
import type { ParamsOf } from '@codebuff/common/types/function-params'
import type { JSONObject } from '@codebuff/common/types/json'
import type {
  StreamChunk,
  ToolCallStreamChunk,
} from '@codebuff/common/types/contracts/llm'
import type { OpenRouterProviderOptions } from '@codebuff/internal/openrouter-ai-sdk'
import type { LanguageModel, ModelMessage, Tool, ToolSet } from 'ai'
import type z from 'zod/v4'
import { trimMessagesToFitTokenLimit } from '@codebuff/agent-runtime/util/messages'
import { getModelContextMessageLimit } from '@codebuff/agent-runtime/util/context-pruning'
import { countTokensJson } from '@codebuff/agent-runtime/util/token-counter'
import {
  AgentContextOverflowError,
  classifyContextOverflowError,
} from '@codebuff/agent-runtime/util/context-overflow'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'

// Provider routing documentation: https://openrouter.ai/docs/features/provider-routing
const providerOrder = {
  [models.openrouter_claude_sonnet_4]: [
    'Google',
    'Anthropic',
    'Amazon Bedrock',
  ],
  [models.openrouter_claude_sonnet_4_5]: [
    'Google',
    'Anthropic',
    'Amazon Bedrock',
  ],
  [models.openrouter_claude_opus_4]: ['Google', 'Anthropic'],
}

/**
 * Attempt to repair a model tool-call `input` string whose JSON was cut off
 * mid-stream (a common invalid-tool-input failure for truncated
 * generations). The repair is strictly bounded: at most 64 trailing
 * characters of garbage are dropped (whitespace, a dangling value, a
 * dangling key/colon or a trailing comma), an unterminated string at the
 * cut point is closed, and missing closing brackets are appended. Returns
 * the repaired text only when it parses to a plain JSON object or array;
 * `undefined` means 'unrepairable' and the caller keeps the original input
 * so per-tool validation produces the model-visible error (M2-T5).
 */
export function repairTruncatedToolInputJson(
  input: string,
): string | undefined {
  const text = input.trim()
  if (text.length === 0) return undefined
  if (text[0] !== '{' && text[0] !== '[') return undefined

  const tryParse = (
    candidate: string,
  ): Record<string, unknown> | unknown[] | undefined => {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (Array.isArray(parsed)) return parsed
      if (typeof parsed === 'object' && parsed !== null) {
        return parsed as Record<string, unknown>
      }
      return undefined
    } catch {
      return undefined
    }
  }

  if (tryParse(text) !== undefined) return text

  // M2-T5 repair (bounded-faithfulness guard): a WRONG closing bracket in the
  // produced text (e.g. `{"a": 1]`) is a structural mismatch, not a clean
  // truncation — silently dropping it would misrepresent content the model
  // already produced. Return undefined so the call fails explicitly through
  // validation instead of being silently rewritten.
  // An unterminated string is NOT a mismatch (the repair below legitimately
  // closes it), so quotes are skipped in this scan.
  const hasMismatchedCloseBracket = (candidate: string): boolean => {
    const stack: string[] = []
    let inString = false
    let escaped = false
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') stack.push('}')
      else if (ch === '[') stack.push(']')
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== ch) return true
      }
    }
    return false
  }
  if (hasMismatchedCloseBracket(text)) return undefined

  // A cut inside a string literal cannot parse without closing the quote.
  const openQuoteAt = (candidate: string): number => {
    let quote: string | null = null
    let escaped = false
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i]
      if (quote === null) {
        if (ch === '"' || ch === "'") quote = ch
      } else if (quote === ch && !escaped) {
        quote = null
      } else if (ch === '\\') {
        escaped = !escaped
        continue
      }
      escaped = false
    }
    return quote === null ? -1 : candidate.lastIndexOf(quote)
  }

  const closeBrackets = (candidate: string): string | undefined => {
    const stack: string[] = []
    let inString = false
    let escaped = false
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') stack.push('}')
      else if (ch === '[') stack.push(']')
      else if (ch === '}' || ch === ']') {
        if (stack.pop() !== ch) return undefined
      }
    }
    if (inString) return undefined
    return candidate + stack.reverse().join('')
  }

  const MAX_TRUNCATION_CHARS = 64
  const cutFrom = Math.max(0, text.length - MAX_TRUNCATION_CHARS)
  for (let cut = text.length; cut >= cutFrom; cut--) {
    let candidate = text.slice(0, cut)
    // Drop a trailing comma / dangling key / dangling colon left by the cut.
    candidate = candidate.replace(/[,:\s]+$/, '')
    const quoteAt = openQuoteAt(candidate)
    if (quoteAt >= 0) {
      // Close the unterminated string at the cut point, keeping the value
      // text the model already produced before the cut (M2-T5).
      candidate = candidate + '"'
    }
    candidate = candidate.replace(/,\s*$/, '')
    const closed = closeBrackets(candidate)
    if (closed === undefined) continue
    const parsedClosed = tryParse(closed)
    if (parsedClosed === undefined) continue
    // M2-T5 repair: a reconstruction that discards EVERY key the model
    // produced (parses to an empty `{}`/`[]`) loses all content and must
    // fail explicitly instead.
    const isEmptyContainer = Array.isArray(parsedClosed)
      ? parsedClosed.length === 0
      : Object.keys(parsedClosed).length === 0
    if (!isEmptyContainer) return closed
  }

  return undefined
}

function isImageMediaType(mediaType: unknown): boolean {
  return (
    typeof mediaType === 'string' &&
    mediaType.toLowerCase().startsWith('image/')
  )
}

function valueContainsImageInput(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(valueContainsImageInput)
  }
  if (!value || typeof value !== 'object') {
    return false
  }

  const record = value as Record<string, unknown>
  if (record.type === 'image') {
    return true
  }
  if (
    (record.type === 'file' || record.type === 'media') &&
    isImageMediaType(record.mediaType)
  ) {
    return true
  }
  return valueContainsImageInput(record.content)
}

export { computeCostCentsFromUsage } from './cost-accounting'
export type { ModelPricing, UsageTokenCounts } from './cost-accounting'
import type { ModelPricing } from './cost-accounting'
import {
  computeCostCentsFromUsage,
  calculateProviderCostCents,
  providerCostDollars,
  normalizeProviderUsage,
} from './cost-accounting'

class RequestSpendRefusalError extends Error {
  readonly code = 'request_spend_refused'
  readonly retryable = false

  constructor(message: string) {
    super(message)
    this.name = 'RequestSpendRefusalError'
  }
}

type RequestAdmissionHandle = {
  authorityId: string
  attemptId: string
}

function reserveProviderAttempt(params: {
  policy: SpendingPolicy | undefined
  authorityId: string | undefined
  store: RequestAdmissionStore | undefined
  runId: string
  effectiveModel: string
  providerId?: string
  pricing: ModelPricing | undefined
  contextWindowTokens: number | undefined
  maxOutputTokens: number | undefined
  cacheWritesPossible: boolean
}): RequestAdmissionHandle | undefined {
  const policy = params.policy
  if (!policy || policy.mode === 'uncapped') return undefined
  if (!params.authorityId)
    throw new RequestSpendRefusalError(
      'Capped request admission requires a durable authority identity.',
    )
  if (!params.store)
    throw new RequestSpendRefusalError(
      'Capped request admission requires an available durable store.',
    )

  let reservationUsdMicros: number
  let basis: RequestAdmissionBasis
  if (policy.mode === 'strict-capped') {
    const bound = computeStrictReservationUsdMicros({
      pricing: params.pricing,
      contextWindowTokens: params.contextWindowTokens,
      maxOutputTokens: params.maxOutputTokens,
      cacheWritesPossible: params.cacheWritesPossible,
    })
    if (!bound.ok)
      throw new RequestSpendRefusalError(
        `Strict capped request refused: ${bound.reason}.`,
      )
    reservationUsdMicros = bound.reservationUsdMicros
    basis = { kind: 'strict-bound', description: bound.description }
  } else {
    reservationUsdMicros = centsToUsdMicros(policy.estimator.reservationCents)
    basis = {
      kind: 'estimated-reservation',
      estimatorId: policy.estimator.id,
      description: `Explicit degraded reservation: ${policy.estimator.reservationCents} USD cents per provider attempt.`,
    }
  }

  const provider = params.providerId ?? (params.effectiveModel.split('/')[0] || 'unknown')
  let reservation
  try {
    reservation = params.store.reserve({
      authorityId: params.authorityId,
      runId: params.runId,
      provider,
      model: params.effectiveModel,
      reservationUsdMicros,
      basis,
    })
  } catch (error) {
    throw new RequestSpendRefusalError(
      `Capped request admission store failed closed: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!reservation.ok) throw new RequestSpendRefusalError(reservation.message)
  return {
    authorityId: params.authorityId,
    attemptId: reservation.attemptId,
  }
}

function markProviderAttemptIncomplete(params: {
  handle: RequestAdmissionHandle | undefined
  store: RequestAdmissionStore | undefined
  reason:
    | 'missing-usage'
    | 'provider-error'
    | 'cancelled'
    | 'timeout'
    | 'invalid-usage'
    | 'unknown'
  logger: Logger
}): void {
  if (!params.handle || !params.store) return
  try {
    params.store.markIncomplete({
      authorityId: params.handle.authorityId,
      attemptId: params.handle.attemptId,
      reason: params.reason,
    })
  } catch (error) {
    params.logger.warn(
      { error, attemptId: params.handle.attemptId },
      'Request admission incomplete-attempt persistence failed closed',
    )
  }
}

function reconcileProviderAttempt(params: {
  handle: RequestAdmissionHandle | undefined
  store: RequestAdmissionStore | undefined
  costCents: number | undefined
  provenance: RequestCostProvenance | undefined
  logger: Logger
}): void {
  if (!params.handle || !params.store) return
  if (params.costCents === undefined || !params.provenance) {
    markProviderAttemptIncomplete({
      handle: params.handle,
      store: params.store,
      reason: 'missing-usage',
      logger: params.logger,
    })
    return
  }
  try {
    params.store.reconcile({
      authorityId: params.handle.authorityId,
      attemptId: params.handle.attemptId,
      costUsdMicros: centsToUsdMicros(params.costCents),
      provenance: params.provenance,
    })
  } catch (error) {
    params.logger.warn(
      { error, attemptId: params.handle.attemptId },
      'Request admission reconciliation failed closed',
    )
  }
}

export function getProviderOptions(params: {
  model?: string
  runId: string
  clientSessionId: string
  providerOptions?: Record<string, JSONObject>
  agentProviderOptions?: OpenRouterProviderRoutingOptions
  n?: number
  costMode?: string
  cacheDebugCorrelation?: string
  extraCodebuffMetadata?: Record<string, string>
}): { openbuff: JSONObject } {
  const {
    model = '',
    runId,
    clientSessionId,
    providerOptions,
    agentProviderOptions,
    n,
    costMode,
    cacheDebugCorrelation,
    extraCodebuffMetadata,
  } = params

  let providerConfig: Record<string, any>

  // Use agent's provider options if provided, otherwise use defaults
  if (agentProviderOptions) {
    providerConfig = agentProviderOptions
  } else {
    // Set allow_fallbacks based on whether model is explicitly defined
    const isExplicitlyDefined = isExplicitlyDefinedModel(model)

    providerConfig = {
      order: providerOrder[model as keyof typeof providerOrder],
      allow_fallbacks: !isExplicitlyDefined,
    }
  }

  return {
    ...providerOptions,
    // Use openbuff key for provider metadata (formerly "codebuff").
    // Provider metadata is stripped by BYOK compatibility layers that don't
    // support it, so this is harmless for third-party providers.
    openbuff: {
      ...(providerOptions as any)?.codebuff,
      ...(providerOptions as any)?.openbuff,
      codebuff_metadata: {
        // Caller-supplied keys go first so they can't override reserved
        // identifiers like run_id/client_id/cost_mode that the server trusts.
        ...(extraCodebuffMetadata ?? {}),
        run_id: runId,
        client_id: clientSessionId,
        ...(n && { n }),
        ...(costMode && { cost_mode: costMode }),
        ...(cacheDebugCorrelation && {
          cache_debug_correlation: cacheDebugCorrelation,
        }),
      },
      provider: providerConfig,
    },
  }
}

/**
 * Check if an error is an OAuth rate limit error that should trigger fallback.
 */
function isOAuthRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false

  // Check status code (handles both 'status' from AI SDK and 'statusCode' from our errors)
  const statusCode = getErrorStatusCode(error)
  if (statusCode === 429) return true

  // Check error message for rate limit indicators
  const err = error as {
    message?: string
    responseBody?: string
  }
  const message = (err.message || '').toLowerCase()
  const responseBody = (err.responseBody || '').toLowerCase()

  if (message.includes('rate_limit') || message.includes('rate limit'))
    return true
  if (
    responseBody.includes('rate_limit') ||
    responseBody.includes('rate limit')
  )
    return true

  return false
}

/**
 * Check if an error is an OAuth authentication error (expired/invalid token).
 * This indicates we should try refreshing the token.
 */
function isOAuthAuthError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false

  // Check status code (handles both 'status' from AI SDK and 'statusCode' from our errors)
  const statusCode = getErrorStatusCode(error)
  if (statusCode === 401 || statusCode === 403) return true

  // Check error message for auth indicators
  const err = error as {
    message?: string
    responseBody?: string
  }
  const message = (err.message || '').toLowerCase()
  const responseBody = (err.responseBody || '').toLowerCase()

  if (message.includes('unauthorized') || message.includes('invalid_token'))
    return true
  if (message.includes('authentication') || message.includes('expired'))
    return true
  if (
    responseBody.includes('unauthorized') ||
    responseBody.includes('invalid_token')
  )
    return true
  if (
    responseBody.includes('authentication') ||
    responseBody.includes('expired')
  )
    return true

  return false
}

function getModelProvider(model: LanguageModel): string {
  if (typeof model === 'string') return model
  return model.provider
}

function emitCacheDebugProviderRequest(params: {
  callback?: (params: {
    provider: string
    rawBody: unknown
    normalizedBody?: unknown
  }) => void
  provider: string
  rawBody: unknown
}) {
  if (!params.callback) return

  const normalized = normalizeProviderRequestBodyForCacheDebug({
    provider: params.provider,
    body: params.rawBody,
  })

  params.callback({
    provider: params.provider,
    rawBody: params.rawBody,
    normalizedBody: normalized,
  })
}

function emitCacheDebugUsage(params: {
  callback?: (usage: {
    inputTokens: number
    outputTokens: number
    cachedInputTokens: number
    totalTokens: number
    inputTokensIncludesCache?: boolean
    cacheWriteInputTokens?: number
    cacheUsageComplete?: boolean
  }) => void
  usage: {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    cacheWriteInputTokens?: number
    accountingComplete?: boolean
    cachedInputTokens?: number
  }
}) {
  if (!params.callback) return

  const isValidTokenCount = (value: number | undefined) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
  const cacheUsageComplete =
    params.usage.accountingComplete !== false &&
    isValidTokenCount(params.usage.inputTokens) &&
    isValidTokenCount(params.usage.cachedInputTokens) &&
    params.usage.cachedInputTokens! <= params.usage.inputTokens! &&
    Number.isSafeInteger(params.usage.inputTokens!)

  params.callback({
    inputTokens: params.usage.inputTokens ?? 0,
    outputTokens: params.usage.outputTokens ?? 0,
    cachedInputTokens: params.usage.cachedInputTokens ?? 0,
    totalTokens: params.usage.totalTokens ?? 0,
    cacheUsageComplete,
    inputTokensIncludesCache: true,
    cacheWriteInputTokens: params.usage.cacheWriteInputTokens,
  })
}

const POST_STREAM_METADATA_TIMEOUT_MS = 500

/**
 * Depth cap for the JSON-safety probe below. Real JSON Schemas nest far
 * shallower than this, and the cap also bounds the walk on a self-referential
 * object instead of recursing forever.
 */
const MAX_TOOL_SCHEMA_PROBE_DEPTH = 12

/**
 * Floor for the per-tool reservation of an `inputSchema` that is a
 * validation-library schema instance (`tool({ inputSchema: z.object({...}) })`
 * — the canonical form the published `promptAiSdkStream`/`promptAiSdk` param
 * types accept) rather than a plain JSON Schema. Such objects are not JSON
 * data: they carry functions and self-references, so serializing them either
 * throws on a cycle or emits library internals whose size bears no relation to
 * the schema the provider actually receives. The schema is therefore converted
 * to a real JSON Schema and counted from that projection (see
 * {@link countOpaqueToolSchemaTokens}); this floor is what a tool reserves when
 * the conversion is impossible or yields something smaller, so a failed
 * conversion never reserves less than the previous flat estimate did.
 */
const OPAQUE_TOOL_SCHEMA_FALLBACK_TOKENS = 120

/**
 * Per-tool ceiling on the converted schema count above. Counting the real JSON
 * Schema keeps a large tool surface from being materially under-reserved, but
 * `getMessagesForModelContext` subtracts this overhead from the message budget
 * one-for-one, so a single absurd schema must not be able to collapse that
 * budget to nothing.
 */
const MAX_COUNTED_TOOL_SCHEMA_TOKENS = 8_000

/**
 * True when `value` is plain JSON data that `JSON.stringify` reproduces
 * faithfully: primitives, arrays, and plain objects only. Class instances
 * (Zod and other Standard Schema objects), functions, and anything nested
 * deeper than {@link MAX_TOOL_SCHEMA_PROBE_DEPTH} — which includes every
 * self-referential structure — are rejected.
 */
function isJsonData(value: unknown, depth = 0): boolean {
  if (value === null) return true
  const valueType = typeof value
  if (
    valueType === 'string' ||
    valueType === 'number' ||
    valueType === 'boolean'
  ) {
    return true
  }
  if (valueType !== 'object') return false
  if (depth >= MAX_TOOL_SCHEMA_PROBE_DEPTH) return false
  if (Array.isArray(value)) {
    return value.every((entry) => isJsonData(entry, depth + 1))
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  return Object.values(value as Record<string, unknown>).every(
    (entry) => entry === undefined || isJsonData(entry, depth + 1),
  )
}

/**
 * The plain JSON Schema for a tool's `inputSchema` when one is directly
 * available — either the AI-SDK `jsonSchema()` wrapper's own `jsonSchema`
 * property or a bare JSON Schema object. Returns `undefined` for an opaque
 * validation-library schema, which is then estimated rather than serialized.
 */
function getPlainToolInputSchema(inputSchema: unknown): unknown {
  if (!inputSchema || typeof inputSchema !== 'object') return undefined
  const record = inputSchema as Record<string, unknown>
  if (isJsonData(record.jsonSchema)) return record.jsonSchema
  if (isJsonData(record)) return record
  return undefined
}

/** Render the actual active tool surface for providers without native tools. */
export function buildTextToolInstructions(tools: unknown): string {
  if (!tools || typeof tools !== 'object' || Object.keys(tools).length === 0)
    return ''
  const entries = Object.entries(tools as Record<string, unknown>).map(
    ([name, value]) => {
      const definition = value as {
        description?: string
        inputSchema?: unknown
      }
      let schema = getPlainToolInputSchema(definition.inputSchema)
      if (schema === undefined) {
        try {
          schema = asSchema(
            definition.inputSchema as Parameters<typeof asSchema>[0],
          ).jsonSchema
        } catch {
          throw new Error(
            `Cannot render input schema for tool ${name} on a provider without native tools`,
          )
        }
      }
      if (schema === undefined)
        throw new Error(
          `Missing input schema for tool ${name} on a provider without native tools`,
        )
      return JSON.stringify({
        name,
        description: definition.description,
        inputSchema: schema,
      })
    },
  )
  return [
    'You can call only the tools listed below. Each inputSchema describes the JSON object parameters for that tool.',
    'To call a tool, output <codebuff_tool_call> followed by one JSON object with "cb_tool_name" set to the tool name and the tool parameters as other fields, followed by </codebuff_tool_call>. Use JSON arrays and objects, not strings containing JSON.',
    ...entries,
  ].join('\n')
}

/** Convert prior native tool exchanges into text for providers without tool roles. */
export function textOnlyToolHistory(messages: ModelMessage[]): ModelMessage[] {
  return messages.map((message): ModelMessage => {
    if (message.role === 'tool') {
      return {
        role: 'user',
        content: message.content.map((part) => ({
          type: 'text' as const,
          text: `Tool result for ${part.toolName} (${part.toolCallId}): ${JSON.stringify(part.output)}`,
        })),
      }
    }
    if (message.role !== 'assistant' || typeof message.content === 'string')
      return message
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === 'tool-call'
          ? {
              type: 'text' as const,
              text: `<codebuff_tool_call>\n${JSON.stringify({ cb_tool_name: part.toolName, ...(part.input as object) })}\n</codebuff_tool_call>`,
            }
          : part,
      ),
    }
  })
}

/**
 * Size-aware token reservation for a tool whose `inputSchema` is an opaque
 * validation-library schema instance. The instance itself is never
 * `JSON.stringify`-ed: it is converted to a real JSON Schema with the AI SDK's
 * `asSchema` helper, validated with {@link isJsonData}, counted from that
 * projection, and clamped into
 * `[OPAQUE_TOOL_SCHEMA_FALLBACK_TOKENS, MAX_COUNTED_TOOL_SCHEMA_TOKENS]`.
 *
 * Conversion is best-effort and can never propagate a failure out of
 * {@link countRequestOverheadTokens}: a non-schema or self-referential object
 * makes `asSchema` (or reading its `jsonSchema` property) throw, and any result
 * that is not plain JSON data — a `Promise`, a wrapper, an absent property — is
 * treated as a failed conversion. Both cases fall back to the floor instead of
 * charging library internals against the message budget.
 */
function countOpaqueToolSchemaTokens(inputSchema: unknown): number {
  let counted = 0
  try {
    const { jsonSchema } = asSchema(
      inputSchema as Parameters<typeof asSchema>[0],
    ) as { jsonSchema?: unknown }
    if (isJsonData(jsonSchema)) {
      // `isJsonData` returns a plain boolean rather than a type predicate, so
      // narrow explicitly. It has already proven this is JSON data, and only a
      // non-null object or primitive reaches `countTokensJson`.
      counted = countTokensJson(jsonSchema as string | object)
    }
  } catch {
    // Any conversion failure (non-schema input, cycle, throwing getter) leaves
    // `counted` at 0 so the clamp below reserves the flat floor.
  }
  return Math.max(
    OPAQUE_TOOL_SCHEMA_FALLBACK_TOKENS,
    Math.min(MAX_COUNTED_TOOL_SCHEMA_TOKENS, counted),
  )
}

/**
 * Token cost of the tool surface of a request, counted from a JSON-safe
 * projection of the caller-supplied `tools` rather than from the object
 * itself. The projection mirrors the Anthropic-shaped `toolsForTokenCount`
 * list the runtime counts for pruning, so both budgets measure the same
 * surface.
 */
function countToolSurfaceTokens(tools: unknown): number {
  if (!tools || typeof tools !== 'object') return 0

  let total = 0
  for (const [name, tool] of Object.entries(tools as Record<string, unknown>)) {
    const definition =
      tool && typeof tool === 'object' ? (tool as Record<string, unknown>) : {}
    const description =
      typeof definition.description === 'string'
        ? definition.description
        : undefined
    const inputSchema = getPlainToolInputSchema(definition.inputSchema)

    total += countTokensJson({
      name,
      ...(description !== undefined && { description }),
      ...(inputSchema !== undefined && { input_schema: inputSchema }),
    })
    if (inputSchema === undefined && definition.inputSchema !== undefined) {
      total += countOpaqueToolSchemaTokens(definition.inputSchema)
    }
  }
  return total
}

/**
 * Token cost of the non-message request surface (system prompt + tool schemas)
 * that the request-time trim must subtract from the model's message budget so
 * the SDK brake reserves the same kind of overhead the runtime's
 * `maybePruneContext` reserves. The two numbers are not required to be equal:
 * this count is derived from the request's own tool objects (see the
 * compatibility contract below), not from the runtime's serialized tool
 * definitions, so for the same model the two projections can diverge.
 *
 * Compatibility contract for the exported request paths: the caller-supplied
 * `tools` object is never serialized directly, because the published param
 * types accept AI-SDK tools whose `inputSchema` is a Zod (or other Standard
 * Schema) instance. Counting those by `JSON.stringify` would throw on a
 * self-reference and, when it did not throw, would charge library internals
 * against the message budget and collapse it. Names, descriptions, and plain
 * JSON Schemas are counted exactly; an opaque schema instance is instead
 * converted to a real JSON Schema with the AI SDK's `asSchema` helper and
 * counted from that projection, clamped into
 * `[OPAQUE_TOOL_SCHEMA_FALLBACK_TOKENS, MAX_COUNTED_TOOL_SCHEMA_TOKENS]` so the
 * reservation is size-aware without being pathological. That conversion never
 * throws out of this function: a non-schema or self-referential `inputSchema`
 * falls back to the floor. Absent fields count 0 rather than counting
 * `undefined` — a tool with no `inputSchema` at all reserves nothing for a
 * schema — and `includeTools` is false when the provider-compatibility layer
 * strips tools from the request.
 */
export function countRequestOverheadTokens(params: {
  system?: unknown
  tools?: unknown
  includeTools: boolean
}): number {
  const { system } = params
  const systemTokens =
    typeof system === 'string'
      ? countTokensJson(system)
      : typeof system === 'object' && system !== null && isJsonData(system)
        ? countTokensJson(system)
        : 0

  return (
    systemTokens +
    (params.includeTools ? countToolSurfaceTokens(params.tools) : 0)
  )
}

/**
 * Request-time emergency-brake trim (M4.3, SPEC R4/AC4).
 *
 * The resolved message limit comes from `getModelContextMessageLimit` applied
 * to the active model's context window (falling back to the flat
 * `DEFAULT_MAX_CONTEXT_TOKENS` when the window is unknown). `systemTokens` —
 * the token cost of the system prompt plus the tool schemas actually sent with
 * the request — is subtracted from that limit, so the effective message budget
 * reserves request overhead the way the runtime's `maybePruneContext` does.
 * The two budgets are parallel brakes, not mirrored ones: each side counts its
 * own projection of the tool surface, and the runtime's limit may additionally
 * be capped by a provider `maxContextLength`, so the resulting message budgets
 * can differ substantially for the same model. Omitting `systemTokens` (or
 * passing 0) reproduces the previous, more permissive behavior in which the
 * whole message limit was available to messages alone.
 *
 * This is the *last line of defense*: the runtime `maybePruneContext` and the
 * LLM-based context-pruner agent are expected to keep the conversation under
 * the unified threshold in steady state. When this function actually has to
 * drop messages, it emits a `CACHE_EMERGENCY_TRIM` telemetry event so any
 * threshold regression is directly observable. That payload separates the two
 * budgets explicitly: `maxTotalTokens` is the resolved request budget,
 * `systemTokens` the counted overhead, and `effectiveMessageBudgetTokens` the
 * message-only budget actually applied. `triggerBudgetTokens`/
 * `targetBudgetTokens` report that same message-only budget, because they are
 * the fields consumers compare against message token counts.
 */
export function getMessagesForModelContext(params: {
  messages: Message[]
  contextWindowTokens?: number
  maxTotalTokensOverride?: number
  /**
   * Tokens consumed by the system prompt + tool schemas of this request.
   * Subtracted from the resolved message limit; defaults to 0.
   */
  systemTokens?: number
  logger: ParamsOf<PromptAiSdkStreamFn>['logger']
  trackEvent?: ParamsOf<PromptAiSdkStreamFn>['trackEvent']
  userId?: string
  userInputId?: string
  model?: string
  /**
   * Observational report of a trim that actually dropped messages. It can
   * never change the returned messages, and a throwing consumer is caught and
   * logged so a UI/telemetry callback cannot abort the request.
   */
  onTrimmed?: (info: RequestContextTrimInfo) => void
}): Message[] {
  const resolvedMessageLimit = getModelContextMessageLimit(
    params.contextWindowTokens,
  )
  const maxTotalTokens =
    params.maxTotalTokensOverride === undefined
      ? resolvedMessageLimit
      : Math.max(
          1,
          Math.min(
            resolvedMessageLimit,
            Math.floor(params.maxTotalTokensOverride),
          ),
        )
  // Same numeric sanitation as maxTotalTokensOverride above (non-finite or
  // negative coerces to 0, value is floored), plus a floor on the resulting
  // message budget: trimMessagesToFitTokenLimit derives
  // `maxMessageTokens = maxTotalTokens - systemTokens`, so an oversized system
  // surface must not yield a zero/negative budget.
  const requestedSystemTokens =
    params.systemTokens === undefined ||
    !Number.isFinite(params.systemTokens) ||
    params.systemTokens < 0
      ? 0
      : Math.floor(params.systemTokens)
  const systemTokens = Math.min(
    requestedSystemTokens,
    Math.max(0, maxTotalTokens - 1),
  )
  const effectiveMessageBudgetTokens = maxTotalTokens - systemTokens
  const trimmed = trimMessagesToFitTokenLimit({
    messages: params.messages,
    systemTokens,
    maxTotalTokens,
    logger: params.logger,
  })

  // Emergency-brake telemetry: only emit when the request-time trim actually
  // dropped messages (trimMessagesToFitTokenLimit returns the same ref when
  // under the limit). A non-zero count here means the unified threshold was
  // exceeded downstream and the SDK fallback caught it.
  if (trimmed !== params.messages) {
    const inputTokens = countTokensJson(params.messages)
    const outputTokens = countTokensJson(trimmed)
    const telemetryProperties = {
      contextWindowTokens: params.contextWindowTokens,
      // `maxTotalTokens` keeps its existing meaning (the resolved request
      // budget). The message-only budget after subtracting the system + tool
      // surface is reported separately so neither field is ambiguous.
      maxTotalTokens,
      systemTokens,
      effectiveMessageBudgetTokens,
      // `triggerBudgetTokens`/`targetBudgetTokens` are the pair consumers
      // compare against message token counts, so they report the threshold
      // actually applied to messages — the message-only budget — rather than
      // the pre-subtraction request budget. With no system surface (or
      // `systemTokens: 0`) both still equal `maxTotalTokens`, so the previous
      // values are unchanged for callers that pass no overhead.
      triggerBudgetTokens: effectiveMessageBudgetTokens,
      targetBudgetTokens: effectiveMessageBudgetTokens,
      reason:
        'Messages exceeded the provider-safe request budget at dispatch time.',
      inputTokens,
      outputTokens,
      tokensDropped: Math.max(0, inputTokens - outputTokens),
      inputMessageCount: params.messages.length,
      outputMessageCount: trimmed.length,
      userInputId: params.userInputId,
      model: params.model,
    }

    params.logger.warn(
      {
        eventId: AnalyticsEvent.CACHE_EMERGENCY_TRIM,
        ...telemetryProperties,
      },
      'Emergency request-time context trim fired (cache_emergency_trim). ' +
        `Resolved window=${params.contextWindowTokens ?? 'unknown'}, ` +
        `trigger=${effectiveMessageBudgetTokens}, target=${effectiveMessageBudgetTokens}, ` +
        `systemTokens=${systemTokens}, ` +
        `messageBudget=${effectiveMessageBudgetTokens}. ` +
        'This indicates the provider-safe request budget was exceeded before ' +
        'the SDK fallback; expected ~0 in steady state.',
    )

    params.trackEvent?.({
      event: AnalyticsEvent.CACHE_EMERGENCY_TRIM,
      userId: params.userId ?? '',
      properties: telemetryProperties,
      logger: params.logger,
    })

    if (params.onTrimmed) {
      // Never allowed to abort the trim: the messages are already computed, so
      // a throwing consumer is absorbed here and the trimmed result is
      // returned unchanged.
      try {
        params.onTrimmed({
          contextWindowTokens: params.contextWindowTokens,
          messageBudgetTokens: effectiveMessageBudgetTokens,
          beforeTokens: inputTokens,
          afterTokens: outputTokens,
          beforeMessages: params.messages.length,
          afterMessages: trimmed.length,
          model: params.model,
        })
      } catch (error) {
        params.logger.warn(
          { error: getErrorObject(error) },
          'Ignoring request-time context-trim consumer error; the trim itself is unaffected',
        )
      }
    }
  }

  return trimmed
}

export function getProviderContextLimitFromError(
  error: unknown,
): number | undefined {
  const texts: string[] = []
  const visit = (value: unknown, depth = 0): void => {
    if (depth > 5 || value == null) return
    if (typeof value === 'string') {
      texts.push(value)
      return
    }
    if (value instanceof Error) texts.push(value.message)
    if (typeof value !== 'object') return
    const record = value as Record<string, unknown>
    for (const key of ['message', 'responseBody', 'body', 'cause']) {
      if (key in record) visit(record[key], depth + 1)
    }
  }
  visit(error)
  const text = texts.join('\n')
  const patterns = [
    /tokens?\s*>\s*([\d,]+)\s+maximum/i,
    /maximum context length(?:\s+is|:)\s*([\d,]+)\s*tokens?/i,
    /context(?:_|\s)length(?:\s+is|:)\s*([\d,]+)\s*tokens?/i,
  ]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    const parsed = match?.[1]
      ? Number.parseInt(match[1].replace(/,/g, ''), 10)
      : Number.NaN
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

async function awaitOptionalPostStreamMetadata<T>(params: {
  promise: PromiseLike<T>
  label: string
  logger: ParamsOf<PromptAiSdkStreamFn>['logger']
  timeoutMs?: number
  signal: AbortSignal
}): Promise<T | undefined> {
  const {
    promise,
    label,
    logger,
    timeoutMs = POST_STREAM_METADATA_TIMEOUT_MS,
  } = params

  let timeout: number | undefined
  const guardedPromise = Promise.resolve(promise).catch((error) => {
    logger.warn(
      { error: getErrorObject(error) },
      `Ignoring ${label} error after stream completed`,
    )
    return undefined
  })
  const timeoutPromise = new Promise<undefined>((resolve) => {
    timeout = globalThis.setTimeout(resolve, timeoutMs)
  })

  let value: T | undefined
  try {
    value = await waitForSignal(Promise.race([guardedPromise, timeoutPromise]), params.signal)
  } finally {
    if (timeout !== undefined) globalThis.clearTimeout(timeout)
  }
  if (value === undefined) {
    logger.debug(
      { timeoutMs },
      `Skipping ${label}; provider did not settle it after stream completion`,
    )
  }
  return value
}

export type ChatGptOAuthStreamErrorPolicy =
  | 'fallback-rate-limit'
  | 'fail-auth-reconnect'
  | 'fail-fast'
  | 'ignore'

function withConfiguredReasoningEffort(
  providerOptions: Record<string, JSONObject> | undefined,
  reasoningEffort: string | undefined,
): Record<string, JSONObject> | undefined {
  if (!reasoningEffort) return providerOptions

  return {
    ...(providerOptions ?? {}),
    'openai-compatible': {
      ...((providerOptions?.['openai-compatible'] as JSONObject | undefined) ??
        {}),
      reasoningEffort,
    },
    openai: {
      ...((providerOptions?.openai as JSONObject | undefined) ?? {}),
      reasoningEffort,
    },
  }
}

function hasProviderOptions(
  providerOptions: Record<string, JSONObject> | undefined,
): providerOptions is Record<string, JSONObject> {
  return Object.keys(providerOptions ?? {}).length > 0
}

/**
 * Token cost of the TOOL surface only (names, descriptions, input schemas) —
 * {@link countRequestOverheadTokens} minus its system component, exposed so a
 * caller that prices `system` itself can still charge the same tool bytes the
 * provider does.
 *
 * sec-tc-calibration-denominator-bypass: the runtime's calibration loop records
 * provider `inputTokens` against a pre-request estimate. That estimate used to
 * be `countTokensJson({system, messages})` only, while an OpenAI-routed request
 * also charges the serialized function definitions. A workspace-controlled
 * tool config (large read-only schemas with verbose descriptions) could then
 * inflate the ESTIMATE — the ratio's denominator — until every observation sat
 * inside the calibration credibility band and drove the persisted family factor
 * to its floor, shrinking the agent's context budget across runs. Counting the
 * tool surface through the same projection the provider charges removes that
 * free knob. `includeTools` is false when the provider-compatibility layer
 * strips tools from the request; the result is then 0 and callers must not
 * charge anything.
 */
export function countToolSurfaceTokensForCalibration(
  tools: unknown,
  includeTools: boolean,
): number {
  if (!includeTools) return 0
  return countToolSurfaceTokens(tools)
}

/**
 * N01: put prompt-cache metadata on the selected tool definition, defaulting
 * to the last tool. A template can select an earlier stable prefix boundary
 * when later tools vary by mode. The message anchors placed by
 * `convertCbToModelMessages` use at most three breakpoints, so this remains
 * the fourth and last one Anthropic allows. An absent configured tool leaves
 * the input unchanged rather than placing a misleading breakpoint.
 */
export function withToolsCacheBreakpoint<T>(
  tools: T,
  requestedName?: string,
): T {
  if (!tools || typeof tools !== 'object') return tools
  const record = tools as Record<
    string,
    { providerOptions?: Record<string, Record<string, unknown>> }
  >
  const names = Object.keys(record)
  const breakpointName = requestedName ?? names[names.length - 1]
  if (
    breakpointName === undefined ||
    !Object.prototype.hasOwnProperty.call(record, breakpointName)
  ) {
    return tools
  }
  const breakpointTool = record[breakpointName]
  if (!breakpointTool || typeof breakpointTool !== 'object') return tools
  return {
    ...record,
    [breakpointName]: {
      ...breakpointTool,
      providerOptions: {
        ...(breakpointTool.providerOptions ?? {}),
        anthropic: {
          ...(breakpointTool.providerOptions?.anthropic ?? {}),
          ...(breakpointTool.providerOptions?.anthropic?.cacheControl === undefined &&
            breakpointTool.providerOptions?.anthropic?.cache_control === undefined
            ? { cacheControl: { type: 'ephemeral' } }
            : {}),
        },
        openaiCompatible: {
          cache_control: { type: 'ephemeral' },
          ...(breakpointTool.providerOptions?.openaiCompatible ?? {}),
        },
      },
    },
  } as T
}

export function classifyChatGptOAuthStreamError(params: {
  isChatGptOAuth: boolean
  skipChatGptOAuth?: boolean
  hasYieldedContent: boolean
  error: unknown
}): ChatGptOAuthStreamErrorPolicy {
  const { isChatGptOAuth, skipChatGptOAuth, hasYieldedContent, error } = params

  if (!isChatGptOAuth || skipChatGptOAuth || hasYieldedContent) {
    return 'ignore'
  }
  if (isProviderAbortError(error) || normalizeProviderContentPolicyError(error))
    return 'fail-fast'

  if (isOAuthRateLimitError(error)) {
    return 'fallback-rate-limit'
  }

  if (isOAuthAuthError(error)) {
    return 'fail-auth-reconnect'
  }

  return 'fail-fast'
}

type RoutingInput = Pick<ParamsOf<PromptAiSdkStreamFn>,
  'apiKey' | 'model' | 'agentId' | 'userId' | 'userInputId' | 'logger' | 'trackEvent' | 'sendAction'>

type ProviderStatus = Omit<PrintModeProviderStatus, 'type'>

type ResolvedAttempt = Awaited<ReturnType<typeof getModelForRequest>>

function prepareProviderRoutes(params: RoutingInput, deps?: LlmHostDeps, allowAdapterSelection = false) {
  const loadedConfig = deps
    ? getCapturedProviderConfig(deps.providerContext.snapshot)
    : loadProviderConfigSync()
  let model: string
  try {
    model = resolveConfiguredAgentModelConfig({ agentId: params.agentId, model: params.model, loadedConfig }).model
  } catch (error) {
    if (!allowAdapterSelection || params.model) throw error
    // Legacy nonstream hosts could delegate an omitted model to their adapter.
    // The real adapter still fails closed if it has no configured model.
    model = ''
  }
  const plan = model ? resolveProviderRoutePlan({ model, loadedConfig }) : {
    model, kind: 'legacy' as const, candidates: [{ id: 'deferred-model', model, logicalModel: model }] as ProviderRouteCandidate[],
  }
  const metadata = (candidate: ProviderRouteCandidate) => {
    const providerId = candidate.target?.provider
    if (providerId) {
      const provider = loadedConfig.config.providers[providerId]
      const account = candidate.target?.account
      if (!provider) return undefined
      const apiKeyEnv = 'accounts' in provider && account ? provider.accounts?.[account]?.apiKeyEnv
        : 'apiKeyEnv' in provider ? provider.apiKeyEnv : undefined
      return { provider, providerId, apiKeyEnv }
    }
    const route = resolveConfiguredProviderModelMetadata({ model: candidate.model, loadedConfig })
    return route && { ...route, apiKeyEnv: 'apiKeyEnv' in route.provider ? route.provider.apiKeyEnv : undefined }
  }
  const health = deps?.routeHealth ?? getScopedSessionRouteHealth({
    loadedConfig,
    configurationIdentity: deps ? JSON.stringify([
      deps.providerContext.snapshot.inputs.projectRoot,
      deps.providerContext.snapshot.configDir ?? null,
      deps.providerContext.snapshot.inputs.selection,
    ]) : undefined,
    credentialSourceIdentity: deps ? (id) => {
      const candidate = plan.candidates.find((route) => route.id === id)
      const selected = candidate && metadata(candidate)
      const oauth = selected?.provider.type === 'chatgpt-oauth' || (!selected &&
        candidate !== undefined && isOpenAIProviderModel(candidate.model) && isChatGptOAuthModelAllowed(candidate.model))
      return getProviderCredentialHealthIdentity(deps.providerContext, oauth)
    } : undefined,
    environment: deps?.providerContext.credentialEnvironment ?? getSystemProcessEnv(),
    apiKey: params.apiKey,
  })
  const candidatesWithQuota = plan.candidates.map((candidate) => {
    if (!candidate.target || candidate.quotaKey) return candidate
    const selected = metadata(candidate)
    // Different models or protocols on the same credential share quota.
    const quotaKey = selected?.apiKeyEnv
      ? `env:${selected.apiKeyEnv}`
      : JSON.stringify(['account', candidate.target.provider, candidate.target.account ?? null])
    return { ...candidate, quotaKey }
  })
  // A caller-supplied legacy registry has historically exposed model lookup.
  const healthKey = (route: ProviderRouteCandidate) => deps?.routeHealth && !route.target ? route.model : route.id
  const eligible = plan.kind === 'named'
    ? candidatesWithQuota.filter(route => !health.getCooldown?.(route.quotaKey ?? route.id))
    : candidatesWithQuota
  if (!eligible.length && candidatesWithQuota.length) {
    throw Object.assign(new Error('All configured route candidates are waiting for provider quota. Try again after the provider’s cooldown.'), {
      code: 'provider_quota_cooldown',
    })
  }
  const candidates = [...eligible.filter((route) => !health.get(healthKey(route))),
    ...eligible.filter((route) => health.get(healthKey(route)))]
  function emit(chunk: ProviderStatus) {
    try {
      params.sendAction({ action: {
        type: 'response-chunk', userInputId: params.userInputId,
        chunk: { type: 'provider_status', ...chunk },
      } })
    } catch {
      params.logger.debug({}, 'Provider status observer failed (non-fatal)')
    }
  }
  function switchRoute(details: Extract<AttemptDecision, { type: 'switch' }>,
    candidate: ProviderRouteCandidate, error: unknown, resolved?: ResolvedAttempt, attemptId?: string) {
    const next = candidates[details.index]
    const fromModel = resolved?.effectiveModel ?? candidate.model
    const statusCode = getErrorStatusCode(error)
    const configured = metadata(candidate)
    const providerId = resolved?.providerId ?? configured?.providerId
    const apiKeyEnv = configured?.apiKeyEnv
    const actualRoute = resolved?.isChatGptOAuth === true
      ? configured?.provider.type === 'chatgpt-oauth'
      : !resolved?.providerId || resolved.providerId === configured?.providerId
    // Legacy vision and implicit OAuth may resolve somewhere else. Don't mark
    // the nominal route when we cannot tie the failure to its account.
    const degraded = details.degrade && statusCode !== undefined && (plan.kind === 'named' || actualRoute)
    if (degraded) health.markDegraded({ model: healthKey(candidate), statusCode, replacementModel: next.model })
    const failureKind = plan.kind === 'named' ? classifyNamedProviderFailure(error) : undefined
    if (failureKind === 'quota' || failureKind === 'rate-limit') {
      const delayMs = parseRetryAfterMs({ header: getRetryAfterHeader(error), maxDelayMs: Infinity }) ??
        (failureKind === 'quota' ? 300_000 : 30_000)
      health.markCooldown?.(candidate.quotaKey ?? candidate.id, Date.now() + delayMs)
    }
    try {
      params.trackEvent({ event: AnalyticsEvent.PROVIDER_FAILOVER, userId: params.userId ?? '',
        properties: { fromModel, toModel: next.model, statusCode, userInputId: params.userInputId }, logger: params.logger })
      params.logger.warn({ fromModel, toModel: next.model, statusCode, providerId }, 'Provider failover: trying next configured route')
    } catch { /* Observers do not control recovery. */ }
    emit({ status: 'failover', model: fromModel, nextModel: next.model,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(providerId ? { providerId } : {}), ...(apiKeyEnv && actualRoute ? { apiKeyEnv } : {}),
      ...(degraded ? { degraded: true } : {}),
      ...(plan.kind === 'named' ? {
        logicalModel: candidate.logicalModel, accountId: candidate.target?.account,
        nextProviderId: metadata(next)?.providerId, nextAccountId: next.target?.account,
        failureKind: failureKind === 'terminal' ? undefined : failureKind,
        attemptId, candidateId: publicCandidateId(candidate), apiProtocol: resolved?.apiProtocol,
      } : {}),
    })
  }
  return { model, loadedConfig, candidates, kind: plan.kind, primary: candidatesWithQuota[0], emit, switchRoute, metadata }
}

function requireNamedCapabilities(
  candidate: ProviderRouteCandidate,
  resolved: ResolvedAttempt,
  loadedConfig: ReturnType<typeof loadProviderConfigSync>,
  requirements: { tools?: ToolSet; structured?: boolean },
): void {
  if (!candidate.target) return
  const capabilities = resolveModelCapabilities({ providerId: candidate.target.provider, model: resolved.effectiveModel,
    target: candidate.target, loadedConfig })
  const required = requirements.tools && Object.keys(requirements.tools).length > 0 && resolved.compatibility.supportsTools === false
    ? 'tool calls' : requirements.structured && capabilities?.tools?.structuredOutputs === false ? 'structured output' : undefined
  if (required) throw Object.assign(new Error(`The selected candidate does not support required ${required}.`), { code: 'provider_candidate_unavailable' })
}

function publicCandidateId(candidate: ProviderRouteCandidate) {
  return createHash('sha256').update(candidate.id).digest('hex').slice(0, 24)
}

function keepsCallerOptions(candidate: ProviderRouteCandidate, primary: ProviderRouteCandidate | undefined, resolved: ResolvedAttempt, configuredProviderId?: string) {
  if (candidate !== primary) return false
  if (candidate.target) return true // exact model/account contract
  if (!resolved.providerId) return true // backwards-compatible DI seam
  return resolved.effectiveModel === candidate.model &&
    (!configuredProviderId || configuredProviderId === resolved.providerId)
}

// The only header explicitly portable across independent provider accounts.
function routeHeaders(headers: Record<string, string | undefined> | undefined, bound: boolean) {
  if (bound || !headers) return headers
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() === 'accept-language'))
}

function withoutRouteMessageOptions(messages: Message[]): Message[] {
  return messages.map(({ providerOptions: _options, ...message }) => ({
    ...message,
    content: message.content.map((part) => {
      if (!('providerOptions' in part)) return part
      const { providerOptions: _partOptions, ...portable } = part
      return portable
    }),
  })) as Message[]
}

function committedTools(tools: ToolSet | undefined, bound: boolean): ToolSet | undefined {
  if (!tools) return undefined
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => {
    const { execute: _execute, onInputStart, onInputDelta, onInputAvailable, providerOptions, ...definition } = tool
    if (onInputStart || onInputDelta || onInputAvailable)
      throw new Error('Provider retry does not support tool input lifecycle callbacks before commit')
    return [name, { ...definition, ...(bound ? { providerOptions } : {}) }]
  })) as ToolSet
}

async function executeCommittedTools(params: {
  tools?: ToolSet
  calls: readonly { toolName: string; toolCallId: string; input: unknown; invalid?: boolean; providerExecuted?: boolean }[]
  messages: ModelMessage[]
  signal: AbortSignal
}) {
  const executed = new Set<string>()
  for (const call of params.calls) {
    const execute = params.tools?.[call.toolName]?.execute as Tool['execute']
    if (!execute || call.invalid || call.providerExecuted || executed.has(call.toolCallId)) continue
    params.signal.throwIfAborted()
    executed.add(call.toolCallId)
    const result = execute(call.input, { toolCallId: call.toolCallId, messages: params.messages, abortSignal: params.signal })
    if (result && typeof result === 'object' && Symbol.asyncIterator in result) {
      for await (const _ of readProviderStream(result as AsyncIterable<unknown>, params.signal)) { /* drain */ }
    } else await waitForSignal(Promise.resolve(result), params.signal)
  }
}

function assertSingleStepCallbacks(params: { tools?: ToolSet; stopWhen?: unknown; prepareStep?: unknown }) {
  if (params.prepareStep)
    throw new Error('Provider retry does not support prepareStep overriding the admitted request')
  if (params.stopWhen !== undefined)
    throw new Error('Provider retry supports one provider step per attempt; stopWhen is not supported')
  if (Object.values(params.tools ?? {}).some(({ onInputStart, onInputDelta, onInputAvailable }) => onInputStart || onInputDelta || onInputAvailable))
    throw new Error('Provider retry does not support tool input lifecycle callbacks before commit')
}

function checkProviderFinish(finishReason: string | undefined, model: string, responseLabel?: string, hasBufferedTools = false) {
  const policyError = getProviderContentPolicyFinishError({ finishReason, model, responseLabel })
  if (policyError) throw policyError
  if (finishReason === 'error' || (hasBufferedTools && finishReason === 'unknown'))
    throw Object.assign(new Error('Provider did not confirm a successful finish'), { code: 'provider_finish_error' })
}

/** Inspect the provider finish even when generateObject's JSON parsing fails. */
function validateNonStreamingModelFinish(model: LanguageModel, effectiveModel: string, responseLabel?: string): LanguageModel {
  if (typeof model === 'string' || typeof model.doGenerate !== 'function') return model
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doStream: (options) => model.doStream(options),
    async doGenerate(options) {
      const result = await model.doGenerate(options)
      checkProviderFinish(result.finishReason, effectiveModel, responseLabel)
      return result
    },
  }
}

export async function* promptAiSdkStream(
  params: ParamsOf<PromptAiSdkStreamFn> &
    RetryExecutionOptions & {
      skipChatGptOAuth?: boolean
      chatGptOAuthRetried?: boolean
    },
  deps?: LlmHostDeps,
): ReturnType<PromptAiSdkStreamFn> {
  const { providerOptions: originalProviderOptions, ...streamParams } = params

  const {
    logger,
    trackEvent,
    userId,
    userInputId,
    model: requestedModel,
  } = params
  const agentChunkMetadata =
    params.agentId != null ? { agentId: params.agentId } : undefined

  // Tool-call chunks are held here until the provider's finishReason is known.
  // `finishReason === 'length'` (max-token cut) is the provider's AUTHORITATIVE
  // truncation fact, and it only resolves after the stream ends — so the only
  // way to ride that fact on the tool-call chunks the runtime parses is to
  // publish them once the finish reason has resolved. Text and reasoning chunks
  // are untouched and still stream through immediately.
  const pendingToolCallChunks: ToolCallStreamChunk[] = []
  const pendingToolErrors: StreamChunk[] = []
  async function* flushPendingToolCallChunks(truncated: boolean): AsyncGenerator<StreamChunk> {
    for (const pending of pendingToolCallChunks.splice(0))
      yield truncated ? withTransportTruncation(pending) : pending
    for (const error of pendingToolErrors.splice(0)) yield error
  }

  if (params.signal.aborted) {
    logger.info(
      {
        userId: params.userId,
        userInputId: params.userInputId,
      },
      'Skipping stream due to canceled user input',
    )
    return promptAborted('User cancelled input')
  }

  assertSingleStepCallbacks(params)
  const routes = prepareProviderRoutes(params, deps)
  const { loadedConfig, model: effectiveRequestedModel, emit: emitProviderStatus } = routes
  const repairOwner = deps?.providerContext ?? params.signal
  const repairKey = params.requestRepairId && JSON.stringify([params.clientSessionId, params.runId, params.requestRepairId])
  const repair = repairKey ? takeProviderRepair(repairOwner, repairKey) : undefined
  const candidates = routes.candidates
  if (repair) {
    const byId = new Map(candidates.map((route) => [route.id, route]))
    if (repair.routeIds.length !== candidates.length || repair.routeIds.some((id) => !byId.has(id)))
      throw new Error('Provider routes changed during request repair')
    // Retain original order for a repair even if auth health has since changed.
    candidates.splice(0, candidates.length, ...repair.routeIds.map((id) => byId.get(id)!))
  }
  const retry = createRetryCoordinator({
    ...params, kind: routes.kind, routes: candidates, resume: repair?.ledger,
    signals: [params.signal, ...(params.abortSignal ? [params.abortSignal] : [])],
  })
  let skipChatGptOAuth = repair?.skipChatGptOAuth ?? params.skipChatGptOAuth
  let chatGptOAuthRetried = repair?.chatGptOAuthRetried ?? params.chatGptOAuthRetried
  const pauseForRuntime = (index: number) => {
    if (repairKey) rememberProviderRepair(repairOwner, repairKey, { ledger: retry.checkpoint(),
      routeIds: candidates.map((route) => route.id), index, skipChatGptOAuth, chatGptOAuthRetried })
  }

  try {
    const routeContextWindowTokens = resolveModelContextWindow({ agentId: params.agentId, model: effectiveRequestedModel, loadedConfig })
    params.onModelContextResolved?.(routeContextWindowTokens)
    let failoverIndex = repair?.index ?? 0
    candidateLoop: while (failoverIndex < candidates.length) {
      const candidate = candidates[failoverIndex]
      const failoverModel = candidate.model
      let promptTooLongRetried = false
      let providerMessageLimitOverride: number | undefined
      for (let attempt = 0; ; attempt++) {
        const scope = retry.begin(candidate)
        let attemptModel = failoverModel
        let modelResult: ResolvedAttempt | undefined
        pendingToolCallChunks.length = 0
        pendingToolErrors.length = 0
        const validatedInlineCalls: Awaited<ReturnType<typeof generateText>>['toolCalls'] = []
        let requestAdmissionAttempt: RequestAdmissionHandle | undefined
        const deferredObservers: Array<() => void | PromiseLike<void>> = []
        function settleIncomplete(reason: Parameters<typeof markProviderAttemptIncomplete>[0]['reason']) {
          markProviderAttemptIncomplete({ handle: requestAdmissionAttempt, store: deps?.requestAdmission, reason, logger })
          requestAdmissionAttempt = undefined
        }
        // Caller may pause indefinitely after receiving a chunk. The deadline
        // still cancels upstream and releases the concurrent spend slot.
        const onAbort = () => settleIncomplete(retry.isDeadline() || scope.signal.reason?.name === 'TimeoutError' ? 'timeout' : 'cancelled')
        scope.signal.addEventListener('abort', onAbort, { once: true })
        function abandon(reason: Parameters<typeof markProviderAttemptIncomplete>[0]['reason']) {
          scope.signal.removeEventListener('abort', onAbort)
          scope.close()
          settleIncomplete(reason)
        }
        try {
          if (candidate.target && skipChatGptOAuth && routes.metadata(candidate)?.provider.type === 'chatgpt-oauth')
            throw newUnsupportedOAuthAttempt(routes.kind)
          const modelParams: ModelRequestParams = {
            apiKey: params.apiKey,
            model: failoverModel,
            agentId: params.agentId,
            skipChatGptOAuth,
            costMode: params.costMode,
            requiresVision: valueContainsImageInput(params.messages),
            sessionId: params.fingerprintId ?? params.clientSessionId,
            ...(deps?.promptCacheSessionId ? {
              promptCacheSessionId: deps.promptCacheSessionId,
              promptCacheHistoryScope: params.requestScope === 'root' ? 'main' : `run:${params.runId}`,
            } : {}),
            preferModelParam: candidate !== routes.primary,
            ...(candidate.target ? { routeCandidate: candidate } : {}),
          }
          modelResult = await waitForSignal((deps?.getModel ?? getModelForRequest)({
            ...modelParams, providerContext: deps?.providerContext,
          }).catch((error) => {
            if (routes.kind === 'named' || retry.lastError === undefined) throw error
            throw Object.assign(new Error(error instanceof Error ? error.message : String(error), { cause: retry.lastError }), {
              name: 'ProviderConfigurationError', code: 'provider_configuration', routeError: error,
            })
          }), scope.signal)
          attemptModel = modelResult.effectiveModel
          const aiSDKModel = modelResult.model
          const isChatGptOAuth = modelResult.isChatGptOAuth
          const compatibility = modelResult.compatibility
          requireNamedCapabilities(candidate, modelResult, loadedConfig, { tools: streamParams.tools })
          const {
            reasoningEffort,
            effectiveModel,
            contextWindowTokens,
            pricing,
            usageFormat,
          } = modelResult
          const safeContextWindowTokens =
            candidate.target ? contextWindowTokens : routeContextWindowTokens === undefined
              ? contextWindowTokens
              : contextWindowTokens === undefined
                ? routeContextWindowTokens
                : Math.min(routeContextWindowTokens, contextWindowTokens)
          const effectiveMaxOutputTokens = streamParams.maxOutputTokens ?? modelResult.maxOutputTokens
          params.onModelContextResolved?.(safeContextWindowTokens)
          if (params.onModelRouteResolved) {
            const selected = routes.metadata(candidate)
            const providerId = modelResult.providerId ?? selected?.providerId
            const capabilities = providerId && resolveModelCapabilities({ providerId, model: effectiveModel, loadedConfig, target: candidate.target })
            params.onModelRouteResolved({ contextWindowTokens: safeContextWindowTokens,
              maxOutputTokens: effectiveMaxOutputTokens, supportsTools: compatibility.supportsTools !== false,
              supportsVision: capabilities ? capabilities.input?.image : undefined,
              supportsStructuredOutput: capabilities ? capabilities.tools?.structuredOutputs : undefined,
              reasoningReplay: compatibility.reasoningReplay,
            })
          }
          const boundOptions = skipChatGptOAuth === params.skipChatGptOAuth &&
            keepsCallerOptions(candidate, routes.primary, modelResult, routes.metadata(candidate)?.providerId)

          if (isChatGptOAuth && failoverIndex === 0 && attempt === 0) {
            trackEvent({
              event: AnalyticsEvent.CHATGPT_OAUTH_REQUEST,
              userId: userId ?? '',
              properties: {
                model: requestedModel,
                userInputId,
              },
              logger,
            })
          }

          const providerOptionsWithReasoning = withConfiguredReasoningEffort(
            boundOptions ? originalProviderOptions as Record<string, JSONObject> | undefined : undefined,
            reasoningEffort,
          )
          const requestProviderOptions =
            isChatGptOAuth || compatibility.stripProviderMetadata
              ? providerOptionsWithReasoning
              : getProviderOptions({
                  ...params,
                  // Use the resolved effective model (post-openbuff.json routing) so
                  // provider ordering and allow_fallbacks are based on the actual
                  // model being used, not the optional requested template field.
                  model: effectiveModel,
                  providerOptions: providerOptionsWithReasoning,
                  agentProviderOptions: boundOptions ? params.agentProviderOptions : undefined,
                  cacheDebugCorrelation: boundOptions ? params.cacheDebugCorrelation : undefined,
                  extraCodebuffMetadata: boundOptions ? params.extraCodebuffMetadata : undefined,
                })

          // Computed inside the attempt loop rather than hoisted: failover
          // and retries can resolve a different model whose compatibility
          // layer strips `tools` from the request, and the emergency brake
          // must subtract the overhead of the request actually sent.
          const textToolInstructions =
            compatibility.supportsTools === false
              ? buildTextToolInstructions(streamParams.tools)
              : ''
          const requestSystem = [streamParams.system, textToolInstructions]
            .filter(Boolean)
            .join('\n\n')
          let requestOverheadTokens = countRequestOverheadTokens({
            system: requestSystem,
            tools: streamParams.tools,
            includeTools: compatibility.supportsTools !== false,
          })
          if (compatibility.supportsTools === false) {
            // Reserve the expansion from rendering historical calls/results as
            // text before trimming. Counting the complete history is a safe
            // upper bound even if trimming subsequently removes some calls.
            const history = convertCbToModelMessages({
              messages: params.messages,
              includeCacheControl: false,
              logger,
            })
            requestOverheadTokens += Math.max(
              0,
              countTokensJson(textOnlyToolHistory(history)) -
                countTokensJson(history),
            )
          }

          const requestCacheControl = compatibility.stripCacheControl === false
          const diagnosticSession = deps?.providerContext.credentialEnvironment.OPENBUFF_CACHE_DIAGNOSTICS === '1'
            ? deps.promptCacheSessionId
            : undefined
          let requestTrimmed = false
          const requestMessages = convertCbToModelMessages({
            ...params,
            messages: getMessagesForModelContext({
              messages: boundOptions ? params.messages : withoutRouteMessageOptions(params.messages),
              contextWindowTokens: safeContextWindowTokens,
              maxTotalTokensOverride: providerMessageLimitOverride,
              systemTokens: requestOverheadTokens,
              logger,
              trackEvent,
              userId,
              userInputId,
              model: effectiveModel,
              onTrimmed: diagnosticSession
                ? (trim) => {
                    requestTrimmed = true
                    params.onRequestContextTrimmed?.(trim)
                  }
                : params.onRequestContextTrimmed,
            }),
            // N01: same gate as the non-streaming paths. The route's resolved
            // compatibility decides; the provider type and the caller's hint do not.
            includeCacheControl: requestCacheControl,
            cacheControlTextOnly: modelResult.cacheControlTextOnly,
          })
          const tools = compatibility.supportsTools === false ? undefined : committedTools(streamParams.tools, boundOptions)
          const dispatchMessages = compatibility.supportsTools === false ? textOnlyToolHistory(requestMessages) : requestMessages
          scope.dispatch(() => {
            requestAdmissionAttempt = reserveProviderAttempt({
              policy: params.spendingPolicy, authorityId: params.requestAdmissionAuthorityId,
              store: deps?.requestAdmission, runId: params.runId, effectiveModel,
              providerId: modelResult?.providerId, pricing, contextWindowTokens: safeContextWindowTokens,
              maxOutputTokens: effectiveMaxOutputTokens, cacheWritesPossible: usageFormat === 'anthropic',
            })
          })
          const response = streamText({
            ...streamParams,
            headers: routeHeaders(streamParams.headers, boundOptions),
            tools: requestCacheControl ? withToolsCacheBreakpoint(tools, streamParams.cacheControlToolBreakpoint) : tools,
            system: requestSystem || undefined,
            // Provider-config default output ceiling (defaultCapabilities/modelCapabilities
            // context.outputTokens). The caller's explicit maxOutputTokens (agent template)
            // always wins; this only fills the gap when the template leaves it unset.
            ...(effectiveMaxOutputTokens === undefined
              ? {}
              : { maxOutputTokens: effectiveMaxOutputTokens }),
            abortSignal: scope.signal,
            // SDK hooks are observers, not a second publication path for
            // buffered tool calls. Visible deltas commit before notification.
            onError: () => {},
            onChunk: streamParams.onChunk ? (event) => {
              if (event.chunk.type === 'text-delta' || event.chunk.type === 'reasoning-delta') {
                retry.commit()
                return streamParams.onChunk!(event)
              }
              deferredObservers.push(() => streamParams.onChunk!(event))
            } : undefined,
            onStepFinish: streamParams.onStepFinish ? (event) => {
              deferredObservers.push(() => streamParams.onStepFinish!(event))
            } : undefined,
            onFinish: streamParams.onFinish ? (event) => {
              deferredObservers.push(() => streamParams.onFinish!(event))
            } : undefined,
            ...(compatibility.supportsTools === false
              ? { tools: undefined, toolChoice: undefined }
              : {}),
            prompt: undefined,
            model: aiSDKModel,
            messages: dispatchMessages,
            // Host-assembled history carries system/cache-control blocks as messages.
            allowSystemInMessages: true,
            maxRetries: 0,
            ...(hasProviderOptions(requestProviderOptions)
              ? { providerOptions: requestProviderOptions }
              : {}),
            // Handle tool call errors gracefully by passing them through to our validation layer
            // instead of throwing (which would halt the agent). The only special case is when
            // the tool name matches a spawnable agent - transform those to spawn_agents calls.
            experimental_repairToolCall: async ({ toolCall, tools, error }) => {
              const { spawnableAgents = [], localAgentTemplates = {} } = params
              const toolName = toolCall.toolName

              // Check if this is a NoSuchToolError for a spawnable agent
              // If so, transform to spawn_agents call
              if (
                NoSuchToolError.isInstance(error) &&
                'spawn_agents' in tools
              ) {
                // Also check for underscore variant (e.g., "file_picker" -> "file-picker")
                const toolNameWithHyphens = toolName.replace(/_/g, '-')

                const matchingAgentId = spawnableAgents.find((agentId) => {
                  const withoutVersion = agentId.split('@')[0]
                  const parts = withoutVersion.split('/')
                  const agentName = parts[parts.length - 1]
                  return (
                    agentName === toolName ||
                    agentName === toolNameWithHyphens ||
                    agentId === toolName
                  )
                })
                const isSpawnableAgent = matchingAgentId !== undefined
                const isLocalAgent =
                  toolName in localAgentTemplates ||
                  toolNameWithHyphens in localAgentTemplates

                if (isSpawnableAgent || isLocalAgent) {
                  // Use the matching agent ID or corrected name with hyphens
                  const correctedAgentType =
                    matchingAgentId ??
                    (toolNameWithHyphens in localAgentTemplates
                      ? toolNameWithHyphens
                      : toolName)

                  const spawnAgentsInput =
                    buildSpawnAgentsInputForDirectAgentCall({
                      agentType: correctedAgentType,
                      input: toolCall.input,
                    })
                  if (!spawnAgentsInput) {
                    logger.warn(
                      { originalToolName: toolName },
                      'Could not safely parse direct agent tool input; leaving the original call for normal validation',
                    )
                    return toolCall
                  }

                  logger.info(
                    {
                      originalToolName: toolName,
                      transformedInput: spawnAgentsInput,
                    },
                    'Transformed agent tool call to spawn_agents',
                  )

                  return {
                    ...toolCall,
                    toolName: 'spawn_agents',
                    input: JSON.stringify(spawnAgentsInput),
                  }
                }
              }

              // InvalidToolInputError: attempt a bounded truncation repair
              // of the tool input JSON. The AI SDK only hands the repair hook
              // NoSuchToolError / InvalidToolInputError errors and, when the
              // hook returns a call, re-validates it against the tool's
              // schema (a failed re-validation falls through to the SDK's
              // invalid tool-call error path, which is the model-visible
              // graceful failure). Unrepairable input keeps the original
              // call so that validation error surfaces unchanged (M2-T5).
              if (InvalidToolInputError.isInstance(error)) {
                if (typeof toolCall.input === 'string') {
                  const repairedInput = repairTruncatedToolInputJson(
                    toolCall.input,
                  )
                  if (repairedInput !== undefined) {
                    logger.info(
                      {
                        toolName,
                        originalLength: toolCall.input.length,
                        repairedLength: repairedInput.length,
                      },
                      'Repaired truncated tool-call input JSON',
                    )
                    return { ...toolCall, input: repairedInput }
                  }
                  logger.info(
                    {
                      toolName,
                      errorType: error.name,
                      error: error.message,
                    },
                    'Tool input repair attempt failed - returning the call un-repaired after a failed repair attempt so per-tool validation produces the model-visible tool error',
                  )
                  return toolCall
                }
              }

              // For all other cases (unknown tools etc.), pass through
              // the original tool call.
              logger.info(
                {
                  toolName,
                  errorType: error.name,
                  error: error.message,
                },
                'Tool error - passing through for graceful error handling',
              )
              return toolCall
            },
          })

          const stopSequenceHandler = new StopSequenceHandler(
            params.stopSequences,
          )

          // The provider's AUTHORITATIVE finish reason, preferring the in-stream
          // `finish` chunk (captured in the loop below) over the late-resolved
          // `response.finishReason` promise.
          let streamFinishReason:
            | Awaited<typeof response.finishReason>
            | undefined

          for await (const chunkValue of readProviderStream(response.fullStream, scope.signal)) {
            scope.signal.throwIfAborted()
            if (chunkValue.type === 'abort') throw new DOMException('Provider stream aborted', 'AbortError')
            if (chunkValue.type !== 'text-delta') {
              const flushed = stopSequenceHandler.flush()
              if (flushed) {
                retry.commit()
                yield {
                  type: 'text',
                  text: flushed,
                  ...(agentChunkMetadata ?? {}),
                }
              }
            }
            if (chunkValue.type === 'error') {
              // Error chunks from fullStream are non-network errors (tool failures, model issues, rate limits, etc.)
              // Network errors which cannot be recovered from are thrown, not yielded as chunks.

              const errorBody = APICallError.isInstance(chunkValue.error)
                ? chunkValue.error.responseBody
                : undefined
              const mainErrorMessage =
                chunkValue.error instanceof Error
                  ? chunkValue.error.message
                  : typeof chunkValue.error === 'string'
                    ? chunkValue.error
                    : JSON.stringify(chunkValue.error)
              const errorMessage = buildArray([
                mainErrorMessage,
                errorBody,
              ]).join('\n')

              // Pass these errors back to the agent so it can see what went wrong and retry.
              // Note: If you find any other error types that should be passed through to the agent, add them here!
              if (
                NoSuchToolError.isInstance(chunkValue.error) ||
                InvalidToolInputError.isInstance(chunkValue.error) ||
                ToolCallRepairError.isInstance(chunkValue.error) ||
                TypeValidationError.isInstance(chunkValue.error)
              ) {
                logger.warn(
                  { errorType: chunkValue.error instanceof Error ? chunkValue.error.name : 'tool-input-error', model: attemptModel },
                  'Tool call error in AI SDK stream - retaining for finish validation',
                )
                pendingToolErrors.push({ type: 'error', message: errorMessage })
                continue
              }

              logger.error(
                {
                  chunk: { ...chunkValue, error: undefined },
                  error: getErrorObject(chunkValue.error, {
                    includeRequestBody: false,
                  }),
                  model: params.model,
                },
                'Error in AI SDK stream',
              )

              // For all other errors, throw them -- they are fatal.
              throw chunkValue.error
            }
            if (chunkValue.type === 'reasoning-delta') {
              const reasoningExcluded = (
                ['openrouter', 'codebuff'] as const
              ).some(
                (p) =>
                  (
                    params.providerOptions?.[p] as
                      | OpenRouterProviderOptions
                      | undefined
                  )?.reasoning?.exclude,
              )
              if (
                !reasoningExcluded ||
                compatibility.reasoningReplay === 'required'
              ) {
                retry.commit()
                yield {
                  type: 'reasoning',
                  text: chunkValue.text,
                  ...(compatibility.reasoningReplay === 'required' && {
                    replayRequired: true,
                  }),
                  ...(reasoningExcluded && { suppressDisplay: true }),
                }
              }
            }
            if (chunkValue.type === 'text-delta') {
              if (!params.stopSequences) {
                if (chunkValue.text) {
                  retry.commit()
                  yield {
                    type: 'text',
                    text: chunkValue.text,
                    ...(agentChunkMetadata ?? {}),
                  }
                }
                continue
              }

              const stopSequenceResult = stopSequenceHandler.process(
                chunkValue.text,
              )
              if (stopSequenceResult.text) {
                retry.commit()
                yield {
                  type: 'text',
                  text: stopSequenceResult.text,
                  ...(agentChunkMetadata ?? {}),
                }
              }
              if (stopSequenceResult.endOfStream) {
                streamFinishReason = 'stop'
                break
              }
            }
            if (chunkValue.type === 'tool-call') {
              validatedInlineCalls.push(chunkValue)
              const { providerMetadata, ...toolCall } = chunkValue
              pendingToolCallChunks.push({
                ...toolCall,
                ...(providerMetadata
                  ? { providerOptions: providerMetadata }
                  : {}),
              })
            }
            if (chunkValue.type === 'finish') {
              // Capture the provider's finish reason as soon as the stream
              // reports it. Some providers only report it on the in-stream
              // `finish` chunk (the late-resolved `response.finishReason`
              // promise can disagree or resolve to 'unknown'), and a missed
              // 'length' would leave the buffered tool calls unflagged — the
              // exact silent max-token cut this signal exists to remove.
              streamFinishReason = chunkValue.finishReason
            }
          }
          scope.signal.throwIfAborted()
          const flushed = stopSequenceHandler.flush()
          if (flushed) {
            retry.commit()
            yield {
              type: 'text',
              text: flushed,
              ...(agentChunkMetadata ?? {}),
            }
          }

          const finishReason =
            streamFinishReason ?? (await waitForSignal(response.finishReason, scope.signal))
          checkProviderFinish(finishReason, attemptModel, undefined, pendingToolCallChunks.length > 0)
          const runtimeMayRepairEmpty = !retry.committed && pendingToolCallChunks.length === 0 && pendingToolErrors.length === 0
            && (finishReason === 'stop' || finishReason === 'unknown')
          if (!runtimeMayRepairEmpty && (finishReason === 'stop' || finishReason === 'tool-calls' || finishReason === 'length')) {
            modelResult.commitAnthropicCheckpoints?.()
          }
          retry.commit()
          // Band diagnostic (config-side envelope, not a producer comparison):
          // the marker below is set solely from the provider's 'length' report.
          // When pending payloads exceed the configured transport band WITHOUT
          // that report, the configured band looks stale for this model —
          // surface it for operators instead of leaving the number unobserved.
          // Runs once per stream and only when tool calls are pending; the
          // check must precede the flush, which drains the pending buffer.
          if (finishReason !== 'length' && pendingToolCallChunks.length > 0) {
            const configured = resolveConfiguredProviderModelMetadata({
              model: attemptModel,
              loadedConfig,
              target: candidate.target,
            })
            if (configured) {
              // Pass providerId so a per-model override keyed by the
              // provider-mapped or unprefixed id is found through the same
              // capability-key candidates resolveModelCapabilities uses.
              const band = getMaxOutputBytesForModel(
                configured.provider,
                attemptModel,
                configured.providerId,
              )
              // Serialized UTF-8 byte count, matching the byte-band semantics
              // of MAX_TRANSPORT_SAFE_PAYLOAD_BYTES (string .length counts
              // UTF-16 code units and undercounts non-ASCII payloads).
              const serializedBytes = pendingToolCallChunks.reduce(
                (total, pending) => {
                  try {
                    const serialized = JSON.stringify(pending.input)
                    return serialized === undefined
                      ? total
                      : total + Buffer.byteLength(serialized, 'utf8')
                  } catch {
                    return total
                  }
                },
                0,
              )
              if (serializedBytes > band) {
                logger.warn(
                  { model: attemptModel, band, serializedBytes },
                  'Tool-call payloads exceeded the configured maxOutputBytes transport band without a provider length report; the configured band for this model looks stale.',
                )
              }
            }
          }
          // Stream completed successfully — collect post-stream metadata
          const responseValue = await awaitOptionalPostStreamMetadata({
            promise: response.response,
            label: 'provider response metadata',
            signal: scope.signal,
            logger,
          })
          const messageId =
            responseValue && typeof responseValue.id === 'string'
              ? responseValue.id
              : null

          const reportedProvider = (modelResult.providerId || getModelProvider(aiSDKModel)).slice(0, 128) || undefined
          let cachePrefix: import('@codebuff/common/types/print-mode').CachePrefixObservation | undefined
          if (params.onCacheDebugProviderRequestBuilt || diagnosticSession) {
            const requestMetadata = await awaitOptionalPostStreamMetadata({
              promise: response.request,
              label: 'provider request metadata',
              signal: scope.signal,
              logger,
            })
            if (requestMetadata) {
              if (diagnosticSession) {
                // Compare successful requests only. A child has its own
                // history series even when it shares route/cache affinity.
                const series = JSON.stringify([
                  diagnosticSession,
                  params.requestScope === 'root' ? 'main' : params.runId,
                ])
                const route = JSON.stringify([
                  reportedProvider,
                  modelResult.apiProtocol,
                  attemptModel,
                ])
                cachePrefix = trackCachePrefix(series, route, requestMetadata.body, requestTrimmed)
              }
              if (params.onCacheDebugProviderRequestBuilt) {
                emitCacheDebugProviderRequest({
                  callback: params.onCacheDebugProviderRequestBuilt,
                  provider: getModelProvider(aiSDKModel),
                  rawBody: requestMetadata.body,
                })
              }
            }
          }

          const usageResult = await awaitOptionalPostStreamMetadata({
            promise: response.usage,
            label: 'provider usage metadata',
            signal: scope.signal,
            logger,
          })
          const metadata = !isChatGptOAuth
            ? await awaitOptionalPostStreamMetadata({
                promise: response.providerMetadata,
                label: 'provider cost metadata',
                signal: scope.signal,
                logger,
              })
            : undefined
          const normalizedUsage = normalizeProviderUsage(
            usageResult,
            metadata,
            usageFormat,
          )
          if (usageResult)
            emitCacheDebugUsage({
              callback: params.onCacheDebugUsageReceived,
              usage: normalizedUsage,
            })
          const reportedCost = calculateProviderCostCents(
            providerCostDollars(metadata),
          )
          const requestCostCents = isChatGptOAuth
            ? undefined
            : (reportedCost ??
              (usageResult
                ? computeCostCentsFromUsage({ usage: normalizedUsage, pricing })
                : undefined))
          const costStatus = isChatGptOAuth
            ? ('subscription' as const)
            : reportedCost !== undefined
              ? ('observed' as const)
              : requestCostCents !== undefined
                ? ('estimated' as const)
                : ('unknown' as const)
          reconcileProviderAttempt({
            handle: requestAdmissionAttempt,
            store: deps?.requestAdmission,
            costCents: requestCostCents,
            provenance:
              reportedCost !== undefined
                ? 'provider-reported'
                : requestCostCents !== undefined
                  ? 'usage-plus-configured-pricing'
                  : undefined,
            logger,
          })
          requestAdmissionAttempt = undefined
          // Per-request NDJSON telemetry uses observed counts only. Missing
          // metadata remains unknown; an observer cannot trigger model retries.
          const tokenCount = (value: unknown) =>
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0
              ? value
              : undefined
          const inputTokens = tokenCount(normalizedUsage.inputTokens)
          const outputTokens = tokenCount(normalizedUsage.outputTokens)
          try {
            params.sendAction({
              action: {
                type: 'response-chunk',
                userInputId,
                chunk: {
                  type: 'usage',
                  runId: params.runId,
                  agentId: params.agentId,
                  model: attemptModel,
                  ...(reportedProvider ? { providerId: reportedProvider } : {}),
                  ...(modelResult.apiProtocol ? { apiProtocol: modelResult.apiProtocol } : {}),
                  ...(params.requestScope ? { scope: params.requestScope } : {}),
                  ...(cachePrefix ? { cachePrefix } : {}),
                  inputTokens,
                  outputTokens,
                  cacheWriteInputTokens: tokenCount(
                    normalizedUsage.cacheWriteInputTokens,
                  ),
                  cachedInputTokens: tokenCount(
                    normalizedUsage.cachedInputTokens,
                  ),
                  totalTokens: tokenCount(normalizedUsage.totalTokens),
                  complete:
                    normalizedUsage.accountingComplete &&
                    inputTokens !== undefined &&
                    outputTokens !== undefined,
                  costCents: requestCostCents,
                  costStatus,
                  ...(costStatus === 'unknown'
                    ? {
                        costReason:
                          !usageResult ||
                          inputTokens === undefined ||
                          outputTokens === undefined
                            ? 'Provider usage is incomplete; request cost is unknown.'
                            : !pricing
                              ? 'No provider cost or configured USD token pricing is available.'
                              : 'Configured pricing/usage is incomplete, invalid, or not USD; request cost is unknown.',
                      }
                    : {}),
                },
              },
            })
          } catch (error) {
            logger.debug(
              { error },
              'Provider usage observer failed (non-fatal)',
            )
          }

          // Report a zero only when it is explicitly attested, not because metadata was absent.
          if (requestCostCents !== undefined && params.onCostCalculated)
            await waitForSignal(params.onCostCalculated(requestCostCents), scope.signal)

          // A single committed SDK step may invoke inline executes. Length cuts
          // still reach runtime validation but are never eligible for inline effects.
          if (finishReason === 'tool-calls' || finishReason === 'stop')
            await executeCommittedTools({ tools: streamParams.tools, calls: validatedInlineCalls, messages: dispatchMessages, signal: scope.signal })
          // Only fully accepted finishes notify SDK observers about tools.
          if (finishReason !== 'length') {
            for (const observe of deferredObservers) {
              scope.signal.throwIfAborted()
              await waitForSignal(Promise.resolve(observe()), scope.signal)
            }
          }
          scope.signal.throwIfAborted()
          yield* flushPendingToolCallChunks(finishReason === 'length')

          if (attempt > 0 || failoverIndex > 0 || (routes.kind === 'named' && candidate !== routes.primary)) {
            // Legacy resolution may redirect a nominal route. Named targets are
            // exact, so report the confirmed route and account after success.
            emitProviderStatus({ status: 'recovered', ...(routes.kind === 'named' ? {
              model: modelResult.effectiveModel, logicalModel: candidate.logicalModel, accountId: candidate.target?.account,
              candidateId: publicCandidateId(candidate), attemptId: scope.id, providerId: modelResult.providerId, apiProtocol: modelResult.apiProtocol,
            } : {}) })
          }
          // Stream-only finish marker (the `finish` StreamChunk variant in
          // common/src/types/contracts/llm.ts): publishes the provider's
          // authoritative finish reason so the runtime's stream parser can
          // tell a max-token cut from an oversized payload in its tool-call
          // error reports. Yielded ONLY here, at successful completion —
          // nothing after this point can re-enter the retry/failover paths,
          // so the marker can never block a retry or failover
          // (.agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md).
          if (runtimeMayRepairEmpty) pauseForRuntime(failoverIndex)
          yield { type: 'finish', finishReason }
          return promptSuccess(messageId)
        } catch (caughtError) {
          const attemptError = scope.failure(caughtError)
          const error = normalizeProviderContentPolicyError(attemptError) ?? attemptError
          abandon(retry.isDeadline() || (error instanceof Error && error.name === 'TimeoutError')
            ? 'timeout' : retry.signal.aborted || isProviderAbortError(error) ? 'cancelled' : 'provider-error')
          retry.check()
          if (retry.committed || isProviderAbortError(error) || normalizeProviderContentPolicyError(error)) throw error

          // A legacy OAuth transition re-resolves the same logical candidate,
          // on the same deadline and attempt allowance. The former stream and
          // spend reservation have already been closed; no recursive attempt.
          if (routes.kind === 'legacy') {
            const oauth = classifyChatGptOAuthStreamError({ isChatGptOAuth: modelResult?.isChatGptOAuth === true,
              skipChatGptOAuth, hasYieldedContent: false, error })
            if ((oauth === 'fallback-rate-limit' || oauth === 'fail-auth-reconnect') && retry.canAdmit(candidate)) {
              retry.remember(error)
              const auth = oauth === 'fail-auth-reconnect'
              trackEvent({ event: auth ? AnalyticsEvent.CHATGPT_OAUTH_AUTH_ERROR : AnalyticsEvent.CHATGPT_OAUTH_RATE_LIMITED,
                userId: userId ?? '', properties: { model: requestedModel, userInputId }, logger })
              if (auth && !chatGptOAuthRetried) {
                chatGptOAuthRetried = true
                const refreshed = await waitForSignal(deps
                  ? deps.providerContext.credentials.refreshChatGptOAuthToken?.() ?? Promise.resolve(null)
                  : refreshChatGptOAuthToken(), retry.signal)
                if (refreshed) continue
              }
              skipChatGptOAuth = true
              continue
            }
          }

          // Runtime owns compaction when it can update the underlying history.
          if (params.contextOverflowRecoveryOwner === 'agent-runtime') {
            const overflow = classifyContextOverflowError(error)
            if (overflow) {
              pauseForRuntime(failoverIndex)
              throw new AgentContextOverflowError(overflow, error)
            }
          }
          const providerContextLimit = getProviderContextLimitFromError(error)
          if (providerContextLimit !== undefined && !promptTooLongRetried && retry.canAdmit(candidate)) {
            promptTooLongRetried = true
            providerMessageLimitOverride = getModelContextMessageLimit(providerContextLimit)
            logger.warn({ model: attemptModel, providerContextLimit, messageLimit: providerMessageLimitOverride },
              'Provider rejected an oversized prompt; retrying once with an adaptive context trim')
            emitProviderStatus({ status: 'retrying', model: attemptModel, attempt: attempt + 2, maxAttempts: retry.maxAttempts(candidate) })
            continue
          }

          const decision = retry.decide(error, failoverIndex, scope.id !== undefined)
          if (decision.type === 'stop') {
            if (NoOutputGeneratedError.isInstance(error)) pauseForRuntime(failoverIndex)
            throw error
          }
          if (decision.type === 'switch') {
            routes.switchRoute(decision, candidate, error, modelResult, scope.id)
            failoverIndex = decision.index
            continue candidateLoop
          }
          const statusCode = getErrorStatusCode(error)
          const { delayMs } = decision
          logger.warn({ attempt: attempt + 1, delayMs, statusCode }, 'Retryable provider failure during stream')
          const status = {
            status: 'retrying' as const, model: attemptModel, attempt: attempt + 2,
            maxAttempts: retry.maxAttempts(candidate), delayMs,
            ...(statusCode !== undefined ? { statusCode } : {}),
            ...(routes.kind === 'named' ? { candidateId: publicCandidateId(candidate), attemptId: scope.id, providerId: modelResult?.providerId, apiProtocol: modelResult?.apiProtocol } : {}),
          }
          emitProviderStatus({ ...status, remainingDelayMs: delayMs })
          await retry.sleep(delayMs, (ms, signal) => observeRetryWait({
            delayMs: ms, signal, sleep: (wait, activeSignal) => params.retrySleep?.(wait, activeSignal) ??
              waitForBackoffDelay({ delayMs: wait, signal: activeSignal }),
            onRemaining: (remainingDelayMs) => emitProviderStatus({ ...status, remainingDelayMs }),
          }))
        } finally {
          abandon(retry.isDeadline() ? 'timeout' : 'cancelled')
        }
      }
    }
    throw retry.lastError ?? new Error('No eligible provider route configured')
  } catch (error) {
    if (params.onError && !retry.signal.aborted) {
      try { await waitForSignal(Promise.resolve(params.onError({ error })), retry.signal) }
      catch { logger.debug({}, 'Provider error observer failed (non-fatal)') }
    }
    throw error
  } finally {
    retry.close()
  }
}

type NonStreamingInput = (ParamsOf<PromptAiSdkFn> | PromptAiSdkStructuredInput<unknown>) & RetryExecutionOptions

type NonStreamingRequest<T> = {
  maxOutputTokens?: number
  responseLabel?: string
  system?: string
  tools?: ToolSet
  abortSignal?: AbortSignal
  headers?: Record<string, string | undefined>
  providerOptions?: Record<string, JSONObject>
  generate: (request: {
    model: LanguageModel
    messages: ModelMessage[]
    maxOutputTokens?: number
    providerOptions?: Record<string, JSONObject>
    abortSignal: AbortSignal
    headers?: Record<string, string | undefined>
    supportsTools: boolean
    boundOptions: boolean
    requestCacheControl: boolean
  }) => Promise<{
    response: Pick<Awaited<ReturnType<typeof generateText>>, 'finishReason' | 'usage' | 'providerMetadata' | 'request'>
    content: T
    toolCalls?: Awaited<ReturnType<typeof generateText>>['toolCalls']
  }>
}

function newUnsupportedOAuthAttempt(kind: 'named' | 'legacy') {
  return Object.assign(new Error('This request excludes ChatGPT/Codex OAuth'), {
    code: kind === 'named' ? 'provider_candidate_unavailable' : 'provider_route_excluded',
  })
}

async function runNonStreaming<T>(params: NonStreamingInput, options: NonStreamingRequest<T>, deps?: LlmHostDeps) {
  const { logger } = params
  if (params.signal.aborted) return promptAborted('User cancelled input')
  const routes = prepareProviderRoutes(params, deps, true)
  const retry = createRetryCoordinator({ ...params, kind: routes.kind, routes: routes.candidates,
    signals: [params.signal, ...(options.abortSignal ? [options.abortSignal] : [])] })
  try {
    let index = 0
    candidateLoop: while (index < routes.candidates.length) {
      const candidate = routes.candidates[index]
      let resolved: ResolvedAttempt | undefined
      let messages: ModelMessage[] | undefined
      while (true) {
        const scope = retry.begin(candidate)
        let handle: RequestAdmissionHandle | undefined
        try {
          if (candidate.target && routes.metadata(candidate)?.provider.type === 'chatgpt-oauth')
            throw newUnsupportedOAuthAttempt(routes.kind)
          resolved ??= await waitForSignal((deps?.getModel ?? getModelForRequest)({
            apiKey: params.apiKey, model: candidate.model || undefined, agentId: params.agentId,
            skipChatGptOAuth: true, requiresVision: valueContainsImageInput(params.messages),
            ...('costMode' in params ? { costMode: params.costMode } : {}),
            sessionId: params.fingerprintId ?? params.clientSessionId,
            ...(deps?.promptCacheSessionId ? {
              promptCacheSessionId: deps.promptCacheSessionId,
              promptCacheHistoryScope: `run:${params.runId}`,
            } : {}),
            preferModelParam: candidate !== routes.primary,
            ...(candidate.target ? { routeCandidate: candidate } : {}),
            providerContext: deps?.providerContext,
          }), scope.signal)
          const { model, effectiveModel, compatibility, reasoningEffort, pricing, contextWindowTokens, usageFormat } = resolved
          if (resolved.isChatGptOAuth) throw newUnsupportedOAuthAttempt(routes.kind)
          requireNamedCapabilities(candidate, resolved, routes.loadedConfig, { tools: options.tools, structured: options.responseLabel !== undefined })
          const boundOptions = keepsCallerOptions(candidate, routes.primary, resolved, routes.metadata(candidate)?.providerId)
          const providerOptionsWithReasoning = withConfiguredReasoningEffort(boundOptions ? options.providerOptions : undefined, reasoningEffort)
          const providerOptions = compatibility.stripProviderMetadata ? providerOptionsWithReasoning : getProviderOptions({
            ...params, model: effectiveModel, providerOptions: providerOptionsWithReasoning,
            agentProviderOptions: boundOptions ? params.agentProviderOptions : undefined,
            cacheDebugCorrelation: boundOptions ? params.cacheDebugCorrelation : undefined,
          })
          const supportsTools = compatibility.supportsTools !== false
          messages ??= convertCbToModelMessages({
            ...params,
            messages: getMessagesForModelContext({
              messages: boundOptions ? params.messages : withoutRouteMessageOptions(params.messages),
              contextWindowTokens,
              systemTokens: countRequestOverheadTokens({ system: options.system, tools: options.tools, includeTools: supportsTools }),
              logger, trackEvent: params.trackEvent, userId: params.userId, userInputId: params.userInputId,
              model: effectiveModel, onTrimmed: params.onRequestContextTrimmed,
            }),
            includeCacheControl: compatibility.stripCacheControl === false,
            cacheControlTextOnly: resolved.cacheControlTextOnly,
          })
          const maxOutputTokens = options.maxOutputTokens ?? resolved.maxOutputTokens
          const requestMessages = supportsTools ? messages : textOnlyToolHistory(messages)
          scope.dispatch(() => { handle = reserveProviderAttempt({
            policy: params.spendingPolicy, authorityId: params.requestAdmissionAuthorityId,
            store: deps?.requestAdmission, runId: params.runId, providerId: resolved?.providerId, effectiveModel,
            pricing, contextWindowTokens, maxOutputTokens, cacheWritesPossible: usageFormat === 'anthropic',
          }) })
          const { response, content, toolCalls } = await waitForSignal(options.generate({
            model: validateNonStreamingModelFinish(model, effectiveModel, options.responseLabel),
            messages: requestMessages, maxOutputTokens, providerOptions, abortSignal: scope.signal,
            headers: routeHeaders(options.headers, boundOptions), supportsTools, boundOptions,
            requestCacheControl: compatibility.stripCacheControl === false,
          }), scope.signal)
          checkProviderFinish(response.finishReason, effectiveModel, options.responseLabel)
          scope.signal.throwIfAborted()
          if (response.finishReason === 'stop' || response.finishReason === 'tool-calls' || response.finishReason === 'length') {
            resolved.commitAnthropicCheckpoints?.()
          }
          retry.commit()
          const usage = normalizeProviderUsage(response.usage, response.providerMetadata, usageFormat)
          const reported = calculateProviderCostCents(providerCostDollars(response.providerMetadata))
          const cents = reported ?? computeCostCentsFromUsage({ usage, pricing })
          reconcileProviderAttempt({ handle, store: deps?.requestAdmission, costCents: cents,
            provenance: reported !== undefined ? 'provider-reported' : cents !== undefined ? 'usage-plus-configured-pricing' : undefined,
            logger })
          handle = undefined
          emitCacheDebugProviderRequest({ callback: params.onCacheDebugProviderRequestBuilt, provider: getModelProvider(model), rawBody: response.request?.body })
          emitCacheDebugUsage({ callback: params.onCacheDebugUsageReceived, usage })
          if (cents !== undefined && params.onCostCalculated)
            await waitForSignal(params.onCostCalculated(cents), scope.signal)
          if (toolCalls && (response.finishReason === 'tool-calls' || response.finishReason === 'stop'))
            await executeCommittedTools({ tools: options.tools, calls: toolCalls, messages: requestMessages, signal: scope.signal })
          scope.signal.throwIfAborted()
          if (index > 0 || scope.number > 1 || (routes.kind === 'named' && candidate !== routes.primary)) routes.emit({ status: 'recovered', ...(routes.kind === 'named' ? {
            model: resolved.effectiveModel, logicalModel: candidate.logicalModel, accountId: candidate.target?.account,
            candidateId: publicCandidateId(candidate), attemptId: scope.id, providerId: resolved.providerId, apiProtocol: resolved.apiProtocol,
          } : {}) })
          return promptSuccess(content)
        } catch (caught) {
          const attemptError = scope.failure(caught)
          const error = normalizeProviderContentPolicyError(attemptError) ?? attemptError
          scope.close()
          markProviderAttemptIncomplete({ handle, store: deps?.requestAdmission,
            reason: retry.isDeadline() || (error instanceof Error && error.name === 'TimeoutError') ? 'timeout'
              : retry.signal.aborted || isProviderAbortError(error) ? 'cancelled' : 'provider-error', logger })
          const decision = retry.decide(error, index, scope.id !== undefined)
          if (decision.type === 'stop') throw error
          if (decision.type === 'switch') {
            routes.switchRoute(decision, candidate, error, resolved, scope.id)
            index = decision.index
            continue candidateLoop
          }
          const statusCode = getErrorStatusCode(error)
          logger.warn({ statusCode, attempt: scope.number, delayMs: decision.delayMs }, 'Retryable provider failure during non-streaming prompt')
          routes.emit({ status: 'retrying', model: resolved?.effectiveModel ?? candidate.model,
            attempt: scope.number + 1, maxAttempts: retry.maxAttempts(candidate), delayMs: decision.delayMs, statusCode,
            ...(routes.kind === 'named' ? { candidateId: publicCandidateId(candidate), attemptId: scope.id,
              providerId: resolved?.providerId, apiProtocol: resolved?.apiProtocol } : {}),
          })
          await retry.sleep(decision.delayMs)
        } finally {
          scope.close()
        }
      }
    }
    throw retry.lastError ?? new Error('No eligible provider route configured')
  } finally {
    retry.close()
  }
}

export async function promptAiSdk(
  params: ParamsOf<PromptAiSdkFn> & RetryExecutionOptions,
  deps?: LlmHostDeps,
): ReturnType<PromptAiSdkFn> {
  if (!params.signal.aborted) assertSingleStepCallbacks(params)
  return runNonStreaming(params, {
    system: params.system, tools: params.tools, maxOutputTokens: params.maxOutputTokens,
    headers: params.headers, providerOptions: params.providerOptions, abortSignal: params.abortSignal,
    generate: async ({ supportsTools, boundOptions, requestCacheControl, ...request }) => {
      const tools = supportsTools ? committedTools(params.tools, boundOptions) : undefined
      const response = await generateText({
        ...params, ...request, prompt: undefined, allowSystemInMessages: true, maxRetries: 0,
        tools: requestCacheControl ? withToolsCacheBreakpoint(tools) : tools,
        toolChoice: supportsTools ? params.toolChoice : undefined,
      })
      return { response, content: response.text, toolCalls: response.toolCalls }
    },
  }, deps)
}


export async function promptAiSdkStructured<T>(
  params: PromptAiSdkStructuredInput<T> & RetryExecutionOptions,
  deps?: LlmHostDeps,
): PromptAiSdkStructuredOutput<T> {
  const requestOptions = params as PromptAiSdkStructuredInput<T> & {
    headers?: Record<string, string | undefined>
    providerOptions?: Record<string, JSONObject>
    abortSignal?: AbortSignal
  }
  return runNonStreaming(params, {
    responseLabel: 'structured response', maxOutputTokens: params.maxTokens,
    headers: requestOptions.headers, providerOptions: requestOptions.providerOptions,
    abortSignal: requestOptions.abortSignal,
    generate: async ({ supportsTools: _tools, boundOptions: _bound, requestCacheControl: _cacheControl, ...request }) => {
      const response = await generateObject<z.ZodType<T>, 'object'>({
        ...params, ...request, output: 'object', prompt: undefined, allowSystemInMessages: true, maxRetries: 0,
      })
      return { response, content: response.object }
    },
  }, deps)
}
