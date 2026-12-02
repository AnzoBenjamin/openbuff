/**
 * Model provider abstraction for Openbuff local/BYOK routing.
 *
 * This module handles:
 * - OpenAI-compatible providers configured in openbuff.json
 * - Anthropic-compatible providers (native Messages API: api.anthropic.com or
 *   any gateway speaking the same protocol, e.g. https://cc.freemodel.dev)
 * - Optional ChatGPT/Codex OAuth direct requests for allowlisted OpenAI models
 *
 * Openbuff intentionally has no Codebuff hosted inference fallback.
 */

import { createHash, createHmac } from 'node:crypto'

import {
  CHATGPT_BACKEND_BASE_URL,
  CHATGPT_OAUTH_ENABLED,
  isChatGptOAuthModelAllowed,
  isOpenAIProviderModel,
  toOpenAIModelId,
} from '@codebuff/common/constants/chatgpt-oauth'
import {
  OpenAICompatibleChatLanguageModel,
  VERSION,
} from '@codebuff/internal/openai-compatible/index'
import { createAnthropic } from '@ai-sdk/anthropic'

import { getValidChatGptOAuthCredentials } from '../credentials'
import {
  DEFAULT_PROVIDER_COMPATIBILITY,
  OPENCODE_GO_RESPONSES_MODELS,
  isLegacyOpenCodeGoResponsesRoute,
  isOpenRouterAnthropicRoute,
  loadProviderConfigSync,
  resolveConfiguredAgentModelConfig,
  resolveConfiguredProviderModel,
  resolveConfiguredProviderModelMetadata,
  resolveModelCapabilities,
} from '../provider-config'
import type { ModelPricing } from './llm'
import {
  createChatGptBackendFetch,
  extractChatGptAccountId,
} from './chatgpt-backend-fetch'
import {
  createOpenAIResponsesFetch,
  createOpenCodeGoResponsesFetch,
} from './opencode-go-responses-fetch'
import {
  assertProviderHostContext,
  getCapturedProviderConfig,
} from '../host-config'
import { shouldDefaultIncludeUsage } from '../model-capability-catalog'
import type { ProviderHostContext } from '../host-config'
import { resolveModelsToTry } from './failover'
import { createAnthropicCacheAttempt } from './anthropic-cache-checkpoints'

type AnthropicCacheAttempt = ReturnType<typeof createAnthropicCacheAttempt>

import type {
  OpenAIApi,
  OpenbuffReasoningEffort,
  ProviderRouteCandidate,
  LoadedProviderConfig,
  ProviderCompatibility,
  ResolvedProviderModel,
  ResolvedProviderModelMetadata,
  ProviderRouteTarget,
} from '../provider-config'
import type { FetchFunction } from '@ai-sdk/provider-utils'
import type { LanguageModel } from 'ai'

// ============================================================================
// ChatGPT OAuth Rate Limit Cache
// ============================================================================

/**
 * ChatGPT OAuth rate-limit cache.
 *
 * Encapsulated in a closure factory so the timestamp is only mutable through
 * the three exported accessors, not via a module-level `let`. This removes the
 * concurrent-run race where a stray import could read or overwrite the raw
 * `let` binding.
 */
function createChatGptOAuthRateLimitCache(): {
  mark: (resetAt?: Date) => void
  isLimited: () => boolean
  reset: () => void
} {
  /** Timestamp (ms) when rate limit expires, or null if not rate-limited */
  let rateLimitedUntil: number | null = null
  return {
    mark(resetAt?: Date): void {
      const fiveMinutesFromNow = Date.now() + 5 * 60 * 1000
      rateLimitedUntil = resetAt ? resetAt.getTime() : fiveMinutesFromNow
    },
    isLimited(): boolean {
      if (rateLimitedUntil === null) {
        return false
      }
      if (Date.now() >= rateLimitedUntil) {
        rateLimitedUntil = null
        return false
      }
      return true
    },
    reset(): void {
      rateLimitedUntil = null
    },
  }
}

const chatGptOAuthRateLimit = createChatGptOAuthRateLimitCache()

/**
 * Mark ChatGPT OAuth as rate-limited. Subsequent requests will skip direct ChatGPT OAuth
 * until the reset time.
 */
export function markChatGptOAuthRateLimited(resetAt?: Date): void {
  chatGptOAuthRateLimit.mark(resetAt)
}

/**
 * Check if ChatGPT OAuth is currently rate-limited.
 */
export function isChatGptOAuthRateLimited(): boolean {
  return chatGptOAuthRateLimit.isLimited()
}

/**
 * Reset the ChatGPT OAuth rate-limit cache.
 * Call this when user reconnects their ChatGPT subscription.
 */
export function resetChatGptOAuthRateLimit(): void {
  chatGptOAuthRateLimit.reset()
}

export const OPENCODE_GO_SESSION_HEADER = 'x-opencode-session'
export const OPENBUFF_USER_AGENT = 'openbuff'

const LEGACY_GO_PATH = '/zen/go/v1'
const GO_OPENAI_PATH = '/inference/go/openai/v1'
const GO_ANTHROPIC_PATH = '/inference/go/anthropic/v1'

function parseProviderURL(value: string): URL | undefined {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

function canonicalGoPath(baseURL?: string): string | undefined {
  if (!baseURL) return undefined
  const url = parseProviderURL(baseURL)
  if (
    !url ||
    url.origin !== 'https://opencode.ai' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return undefined
  return url.pathname.replace(/\/+$/, '')
}

function isOpenCodeGoProvider(baseURL?: string): boolean {
  const path = canonicalGoPath(baseURL)
  return (
    path === LEGACY_GO_PATH ||
    path === `${LEGACY_GO_PATH}/responses` ||
    path === `${LEGACY_GO_PATH}/chat/completions` ||
    path === `${LEGACY_GO_PATH}/messages` ||
    path === GO_OPENAI_PATH ||
    path === `${GO_OPENAI_PATH}/responses` ||
    path === `${GO_OPENAI_PATH}/chat/completions` ||
    path === GO_ANTHROPIC_PATH ||
    path === `${GO_ANTHROPIC_PATH}/messages`
  )
}

type InferencePath = '/chat/completions' | '/responses' | '/messages'

function validateProviderURL(baseURL: string): URL {
  const url = parseProviderURL(baseURL)
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    baseURL.includes('#')
  ) {
    throw new Error(
      'Invalid provider inference URL: expected an HTTP(S) URL without user information or a fragment.',
    )
  }
  return url
}

function inferenceURL(baseURL: string, path: InferencePath): URL {
  const url = validateProviderURL(baseURL)
  const basePath = url.pathname.replace(/\/+$/, '')
  const expanded = ['/chat/completions', '/responses', '/messages'].find(
    (suffix) => basePath.endsWith(suffix),
  )
  if (expanded && expanded !== path) {
    throw new Error(
      'Configured inference URL does not match the selected API protocol.',
    )
  }
  url.pathname = expanded
    ? basePath
    : `${basePath}${path === '/messages' && !basePath ? '/v1' : ''}${path}`
  return url
}

/**
 * Parameters for requesting a model.
 */
export interface ModelRequestParams {
  /** SDK host dependency; never sourced from a model or wire payload. */
  providerContext?: ProviderHostContext
  /** Historical Codebuff API key slot. Openbuff local provider routing does not require it. */
  apiKey: string
  /** Model ID requested by an agent. Can be remapped by openbuff.json. If omitted, resolved entirely from openbuff.json. */
  model?: string
  /** Agent ID requesting this model. Used for per-agent model overrides. */
  agentId?: string
  /** If true, skip ChatGPT OAuth. */
  skipChatGptOAuth?: boolean
  /** Routing cost mode ('lite' | 'normal' | 'max' | …). Accepted for caller
   *  compatibility; does not affect BYOK provider resolution. */
  costMode?: string
  /** True when the prompt/message history contains image input parts. */
  requiresVision?: boolean
  /** Stable per-conversation session id forwarded as x-opencode-session to
   * OpenCode Go for routing and prompt caching. Callers pass fingerprintId
   * (stable per client) falling back to clientSessionId. */
  sessionId?: string
  /** Stable conversation identity used only to derive an opaque, route-scoped prompt cache key. */
  promptCacheSessionId?: string
  /** Isolate the conversation's main transcript from independent child runs. */
  promptCacheHistoryScope?: string
  /** When true, an explicit `model` wins over mode/agent/defaultModel routing
   *  in openbuff.json. Used by the provider-failover loop so each configured
   *  failover model is actually attempted instead of being re-resolved to the
   *  same primary model (M8.1). */
  preferModelParam?: boolean
  /** One already selected attempt. A concrete target must not be re-routed. */
  routeCandidate?: ProviderRouteCandidate
}

/**
 * Result from getModelForRequest.
 */
export interface ModelResult {
  /** The language model to use for requests */
  model: LanguageModel
  /** Actual configured provider ID (or named provider for an implicit route). */
  providerId?: string
  /** Protocol actually used on the wire rather than the SDK facade's protocol. */
  apiProtocol?: OpenAIApi | 'anthropic-messages' | 'codex-responses'
  /** Only content-part text is cacheable on the Anthropic-backed Chat route. */
  cacheControlTextOnly?: boolean
  /** Publish the prepared checkpoint only after the attempt finishes successfully. */
  commitAnthropicCheckpoints?: () => void
  /** Whether this model uses ChatGPT OAuth direct (affects cost tracking) */
  isChatGptOAuth: boolean
  /** Compatibility behavior requested by the provider config. */
  compatibility: ProviderCompatibility
  /** Optional reasoning effort selected by openbuff.json routing. */
  reasoningEffort?: OpenbuffReasoningEffort
  /** The resolved effective model string after openbuff.json routing (e.g. for provider-options computation). */
  effectiveModel: string
  /** Context window in tokens for the resolved configured model, when known from provider metadata. */
  contextWindowTokens?: number
  /** Adapter usage semantics selected from the configured provider type; never inferred from a model-name substring. */
  usageFormat?: 'anthropic' | 'compatible'
  /** Resolved per-million-token pricing for the selected model. Explicit config/discovery wins over exact-route catalog fallback. */
  pricing?: ModelPricing
  /** Configured per-response output token ceiling for the resolved model, from
   *  provider config `defaultCapabilities`/`modelCapabilities`
   *  `context.outputTokens`. Forwarded to the provider as `maxOutputTokens`
   *  when the agent template does not declare its own. */
  maxOutputTokens?: number
}

export function selectAdaptiveReasoningEffort(params: {
  agentId?: string
  supported?: boolean
  efforts?: OpenbuffReasoningEffort[]
}): OpenbuffReasoningEffort | undefined {
  if (params.supported === false) return undefined
  const id = (params.agentId ?? '').toLowerCase()
  const preferred: OpenbuffReasoningEffort =
    /thinker|debugger|reviewer|plan|base-deep|architect|integration-agent|performance-specialist|incident-coordinator|release-manager|docs-architect|evaluator/.test(
      id,
    )
      ? 'high'
      : /editor|test-writer|general-agent|base2|base$/.test(id)
        ? 'medium'
        : /file-picker|context-pruner|researcher|synthesizer/.test(id)
          ? 'low'
          : 'medium'
  const efforts = params.efforts
  if (!efforts?.length) return params.supported ? preferred : undefined
  if (efforts.includes(preferred)) return preferred
  const order: OpenbuffReasoningEffort[] = [
    'high',
    'medium',
    'low',
    'minimal',
    'none',
  ]
  return order.find((effort) => efforts.includes(effort))
}

/**
 * Get the appropriate model for a request.
 *
 * Resolves the requested agent model through openbuff.json, then routes to a
 * matching OpenAI-compatible or Anthropic-compatible provider. If configured,
 * ChatGPT OAuth can still serve allowlisted OpenAI models directly. There is no Codebuff backend
 * inference fallback in Openbuff.
 *
 * This function is async because it may need to refresh the OAuth token.
 */
export async function getModelForRequest(
  params: ModelRequestParams,
): Promise<ModelResult> {
  const { model, agentId, skipChatGptOAuth, preferModelParam, routeCandidate } =
    params
  const target = routeCandidate?.target
  const sessionId = params.sessionId
  if (params.providerContext) assertProviderHostContext(params.providerContext)
  let loadedProviderConfig = params.providerContext
    ? getCapturedProviderConfig(params.providerContext.snapshot)
    : loadProviderConfigSync()
  const effectiveAgentModelConfig = resolveConfiguredAgentModelConfig({
    agentId,
    model: routeCandidate?.model ?? model,
    loadedConfig: loadedProviderConfig,
    preferModelParam: Boolean(routeCandidate) || preferModelParam,
  })
  let effectiveModel = effectiveAgentModelConfig.model
  let reasoningEffort = effectiveAgentModelConfig.reasoningEffort

  let configuredProviderMetadata = resolveConfiguredProviderModelMetadata({
    model: effectiveModel,
    loadedConfig: loadedProviderConfig,
    target,
  })
  if (target && !configuredProviderMetadata) {
    throw Object.assign(
      new Error('Openbuff could not route the selected provider target.'),
      {
        name: 'ProviderRoutingError',
        code: 'provider_route_excluded',
      },
    )
  }
  if (!target && !configuredProviderMetadata) {
    // Old saved configurations sometimes predate the old Go Responses
    // entries. Admit only an explicitly qualified, known legacy route.
    const legacyConfig = addLegacyGoResponsesMapping(
      effectiveModel,
      loadedProviderConfig,
    )
    if (legacyConfig) {
      loadedProviderConfig = legacyConfig
      configuredProviderMetadata = resolveConfiguredProviderModelMetadata({
        model: effectiveModel,
        loadedConfig: legacyConfig,
      })
    }
  }
  const isOAuthRoute =
    configuredProviderMetadata?.provider.type === 'chatgpt-oauth' ||
    (!configuredProviderMetadata &&
      isOpenAIProviderModel(effectiveModel) &&
      isChatGptOAuthModelAllowed(effectiveModel))
  if (isOAuthRoute && (skipChatGptOAuth || isChatGptOAuthRateLimited())) {
    const fallback =
      !target &&
      loadedProviderConfig.config.failoverModels?.find((candidate) => {
        const metadata = resolveConfiguredProviderModelMetadata({
          model: candidate,
          loadedConfig: loadedProviderConfig,
        })
        return metadata && metadata.provider.type !== 'chatgpt-oauth'
      })
    if (fallback)
      return getModelForRequest({
        ...params,
        routeCandidate: undefined,
        model: fallback,
        skipChatGptOAuth: true,
        preferModelParam: true,
      })
    throw Object.assign(
      new Error(
        `Openbuff could not route model '${effectiveModel}': ChatGPT/Codex OAuth is ${skipChatGptOAuth ? 'excluded for this request' : 'rate limited'}. Configure an eligible BYOK failoverModels route or reconnect with /connect:chatgpt.`,
      ),
      { name: 'ProviderRoutingError', code: 'provider_route_excluded' },
    )
  }
  if (params.requiresVision && configuredProviderMetadata && target) {
    const support = getModelVisionSupport({
      configuredProviderModel: configuredProviderMetadata,
      effectiveModel,
      target,
      loadedConfig: loadedProviderConfig,
    })
    if (support !== 'yes') {
      throw Object.assign(
        new Error('Selected provider target does not support image input.'),
        {
          name: 'ProviderRoutingError',
          code: 'provider_route_excluded',
        },
      )
    }
  } else if (params.requiresVision && configuredProviderMetadata) {
    const visionRoute = resolveVisionModelIfNeeded({
      configuredProviderModel: configuredProviderMetadata,
      effectiveModel,
      loadedConfig: loadedProviderConfig,
      reasoningEffort,
      excludeChatGptOAuth: Boolean(
        skipChatGptOAuth || isChatGptOAuthRateLimited(),
      ),
    })
    effectiveModel = visionRoute.effectiveModel
    reasoningEffort = visionRoute.reasoningEffort
    configuredProviderMetadata = visionRoute.configuredProviderModel
  }
  // Only the final selected route validates its credentials. Metadata scans
  // above never inspect dormant provider keys.
  const configuredProviderModel = configuredProviderMetadata
    ? resolveConfiguredProviderModel({
        model: effectiveModel,
        loadedConfig: loadedProviderConfig,
        env: params.providerContext?.credentialEnvironment,
        credentialStoreDir: params.providerContext
          ? (params.providerContext.snapshot.configDir ?? null)
          : undefined,
        target,
      })
    : undefined
  if (target && !configuredProviderModel) {
    throw Object.assign(
      new Error('Openbuff could not materialize the selected provider target.'),
      {
        name: 'ProviderRoutingError',
        code: 'provider_route_excluded',
      },
    )
  }
  const resolvedCapabilities = configuredProviderModel
    ? resolveModelCapabilities({
        providerId: configuredProviderModel.providerId,
        model: effectiveModel,
        target,
        loadedConfig: loadedProviderConfig,
      })
    : undefined
  if (
    reasoningEffort === undefined &&
    loadedProviderConfig.config.adaptiveReasoning !== false
  ) {
    reasoningEffort = selectAdaptiveReasoningEffort({
      agentId,
      supported: resolvedCapabilities?.reasoning?.supported,
      efforts: resolvedCapabilities?.reasoning?.efforts,
    })
  }
  const contextWindowTokens = resolvedCapabilities?.context?.windowTokens
  const pricing = resolvedCapabilities?.pricing
  const maxOutputTokens = resolvedCapabilities?.context?.outputTokens

  if (configuredProviderModel) {
    const { openAIApi, providerId, compatibility } = configuredProviderModel
    const routeDetails = {
      providerId,
      compatibility,
      reasoningEffort,
      effectiveModel: target
        ? configuredProviderModel.requestedModel
        : effectiveModel,
      contextWindowTokens,
      pricing,
      maxOutputTokens,
    }
    if (
      configuredProviderModel.provider.type === 'openai-compatible' &&
      (openAIApi === 'responses' ||
        (openAIApi === undefined &&
          isLegacyOpenCodeGoResponsesRoute(
            configuredProviderModel.provider,
            configuredProviderModel.providerModel,
          )))
    ) {
      return {
        ...routeDetails,
        model: createConfiguredResponsesModel(
          configuredProviderModel,
          sessionId,
          params.promptCacheSessionId,
        ),
        apiProtocol: 'responses',
        isChatGptOAuth: false,
      }
    }
    if (configuredProviderModel.provider.type === 'chatgpt-oauth') {
      const chatGptOAuthCredentials = await (params.providerContext
        ? params.providerContext.credentials.getValidChatGptOAuthCredentials()
        : getValidChatGptOAuthCredentials())
      if (!chatGptOAuthCredentials) {
        const error = new Error(
          `ChatGPT/Codex OAuth credentials unavailable for provider '${configuredProviderModel.providerId}'. Please reconnect with /connect.`,
        )
        throw target
          ? Object.assign(error, { code: 'provider_candidate_unavailable' })
          : error
      }

      return {
        ...routeDetails,
        model: createOpenAIOAuthModel(
          configuredProviderModel.providerModel,
          chatGptOAuthCredentials.accessToken,
        ),
        apiProtocol: 'codex-responses',
        isChatGptOAuth: true,
      }
    }

    if (configuredProviderModel.provider.type === 'anthropic-compatible') {
      const cacheAttempt = compatibility.stripCacheControl === false
        ? createAnthropicCacheAttempt('anthropic-messages', historyCachePartition(configuredProviderModel, params))
        : undefined
      return {
        ...routeDetails,
        model: createConfiguredAnthropicModel(configuredProviderModel, sessionId, cacheAttempt),
        ...(cacheAttempt ? { commitAnthropicCheckpoints: cacheAttempt.commit } : {}),
        apiProtocol: 'anthropic-messages',
        usageFormat: 'anthropic',
        isChatGptOAuth: false,
      }
    }

    const cacheControlTextOnly = isOpenRouterAnthropicRoute(configuredProviderModel.provider, configuredProviderModel.providerModel)
    const cacheAttempt = cacheControlTextOnly && compatibility.stripCacheControl === false
      ? createAnthropicCacheAttempt('openrouter-chat', historyCachePartition(configuredProviderModel, params))
      : undefined
    return {
      ...routeDetails,
      model: createConfiguredOpenAICompatibleModel(
        configuredProviderModel,
        sessionId,
        params.promptCacheSessionId,
        cacheAttempt,
      ),
      ...(cacheControlTextOnly ? { cacheControlTextOnly: true } : {}),
      ...(cacheAttempt ? { commitAnthropicCheckpoints: cacheAttempt.commit } : {}),
      apiProtocol: 'chat-completions',
      isChatGptOAuth: false,
    }
  }

  // Check if we should use ChatGPT OAuth direct.
  // Only attempt for allowlisted models.
  if (
    CHATGPT_OAUTH_ENABLED &&
    !skipChatGptOAuth &&
    isOpenAIProviderModel(effectiveModel) &&
    isChatGptOAuthModelAllowed(effectiveModel)
  ) {
    if (isChatGptOAuthRateLimited()) {
      throw new Error(
        'ChatGPT rate limit reached. Please wait a few minutes and try again.',
      )
    } else {
      const chatGptOAuthCredentials = await (params.providerContext
        ? params.providerContext.credentials.getValidChatGptOAuthCredentials()
        : getValidChatGptOAuthCredentials())

      if (chatGptOAuthCredentials) {
        return {
          model: createOpenAIOAuthModel(
            effectiveModel,
            chatGptOAuthCredentials.accessToken,
          ),
          providerId: 'openai',
          apiProtocol: 'codex-responses',
          isChatGptOAuth: true,
          compatibility: {
            ...DEFAULT_PROVIDER_COMPATIBILITY,
            stripProviderMetadata: true,
            supportsRequiredToolChoice: true,
          },
          reasoningEffort,
          effectiveModel,
          contextWindowTokens,
          maxOutputTokens,
        }
      }

      throw new Error(
        'ChatGPT OAuth credentials unavailable. Please reconnect with /connect:chatgpt.',
      )
    }
  }

  throw new Error(
    `Openbuff could not route model '${effectiveModel}'${
      agentId ? ` for agent '${agentId}'` : ''
    }. Add a provider mapping in openbuff.json or set OPENBUFF_PROVIDER_CONFIG.`,
  )
}

/**
 * Resolve model capacity without constructing a provider client or touching
 * credentials. The runtime uses this before the first LLM request so pruning
 * and context-window telemetry share the same BYOK capability source as the
 * request path.
 */
export function resolveModelContextWindow(params: {
  agentId?: string
  model?: string
  loadedConfig?: LoadedProviderConfig
}): number | undefined {
  const loadedConfig = params.loadedConfig ?? loadProviderConfigSync()
  const effectiveModel = resolveConfiguredAgentModelConfig({
    agentId: params.agentId,
    model: params.model,
    loadedConfig,
  }).model
  const windows = resolveModelsToTry(effectiveModel, loadedConfig).flatMap(
    (candidateModel) => {
      const configured = resolveConfiguredProviderModelMetadata({
        model: candidateModel,
        loadedConfig,
      })
      if (!configured) return []
      const windowTokens = resolveModelCapabilities({
        providerId: configured.providerId,
        model: candidateModel,
        loadedConfig,
      })?.context?.windowTokens
      return typeof windowTokens === 'number' &&
        Number.isFinite(windowTokens) &&
        windowTokens > 0
        ? [windowTokens]
        : []
    },
  )
  // Seed the run with the primary route's capacity. The request loop updates
  // the agent to the actual attempt window before each provider call, so a
  // smaller failover still triggers compaction when it is selected without
  // forcing a 1M-token primary to behave like its 32K emergency fallback from
  // the beginning of the run.
  return windows[0]
}

export function resolveModelContextWindows(params: {
  agentId?: string
  model?: string
  loadedConfig?: LoadedProviderConfig
}): { primary?: number; failoverFloor?: number } {
  const loadedConfig = params.loadedConfig ?? loadProviderConfigSync()
  const effectiveModel = resolveConfiguredAgentModelConfig({
    agentId: params.agentId,
    model: params.model,
    loadedConfig,
  }).model
  const windows = resolveModelsToTry(effectiveModel, loadedConfig).flatMap(
    (candidateModel) => {
      const configured = resolveConfiguredProviderModelMetadata({
        model: candidateModel,
        loadedConfig,
      })
      const value = configured
        ? resolveModelCapabilities({
            providerId: configured.providerId,
            model: candidateModel,
            loadedConfig,
          })?.context?.windowTokens
        : undefined
      return typeof value === 'number' && value > 0 ? [value] : []
    },
  )
  return {
    ...(windows[0] ? { primary: windows[0] } : {}),
    ...(windows.length > 0 ? { failoverFloor: Math.min(...windows) } : {}),
  }
}

type VisionSupport = 'yes' | 'no' | 'unknown'

function isLikelyVisionModelName(modelNames: string): boolean {
  return /(^|[-_/])(claude|gemini|gpt-4o|gpt-5|vision)([-_/.:]|$)/i.test(
    modelNames,
  )
}

function isLikelyNonVisionModelName(modelNames: string): boolean {
  return /(^|[-_/])(deepseek|qwen|kimi|minimax|glm|llama|mistral)([-_/.:]|$)/i.test(
    modelNames,
  )
}

function getModelVisionSupport(params: {
  configuredProviderModel: ResolvedProviderModelMetadata
  effectiveModel: string
  target?: ProviderRouteTarget
  loadedConfig: LoadedProviderConfig
}): VisionSupport {
  const { configuredProviderModel, effectiveModel, target, loadedConfig } =
    params
  const capabilities = resolveModelCapabilities({
    providerId: configuredProviderModel.providerId,
    model: effectiveModel,
    target,
    loadedConfig,
  })

  if (capabilities.input?.image === true) return 'yes'
  if (capabilities.input?.image === false) return 'no'
  if (configuredProviderModel.provider.type === 'anthropic-compatible') {
    return 'yes'
  }

  const modelNames = [
    effectiveModel,
    configuredProviderModel.requestedModel,
    configuredProviderModel.providerModel,
  ].join(' ')
  if (isLikelyVisionModelName(modelNames)) {
    return 'yes'
  }
  if (isLikelyNonVisionModelName(modelNames)) {
    return 'no'
  }
  return 'unknown'
}

function getProviderRoutableModels(
  providerId: string,
  provider: ResolvedProviderModel['provider'],
): string[] {
  if (Array.isArray(provider.models)) {
    return provider.models.map((model) => `${providerId}/${model}`)
  }

  return Object.keys(provider.models).map((model) =>
    model.startsWith(`${providerId}/`) ? model : `${providerId}/${model}`,
  )
}

function getVisionFallbackRank(model: string): number {
  if (/opus/i.test(model)) return 0
  if (/sonnet/i.test(model)) return 1
  if (/gpt-5/i.test(model)) return 2
  if (/gpt-4o/i.test(model)) return 3
  if (/gemini/i.test(model)) return 4
  if (/claude/i.test(model)) return 5
  return 10
}

function findProviderVisionFallback(params: {
  configuredProviderModel: ResolvedProviderModelMetadata
  loadedConfig: LoadedProviderConfig
  excludeChatGptOAuth?: boolean
}): string | undefined {
  const { configuredProviderModel, loadedConfig } = params
  // Search the currently-configured provider first (intra-provider fallback)
  // so we prefer same-provider models before crossing providers.
  const candidateProviderIds = [
    configuredProviderModel.providerId,
    ...Object.keys(loadedConfig.config.providers).filter(
      (id) => id !== configuredProviderModel.providerId,
    ),
  ]

  const candidates: { model: string; support: VisionSupport }[] = []
  for (const providerId of candidateProviderIds) {
    const provider = loadedConfig.config.providers[providerId]
    if (!provider) continue
    const providerModels = getProviderRoutableModels(providerId, provider)
    for (const candidate of providerModels) {
      const candidateProviderModel = resolveConfiguredProviderModelMetadata({
        model: candidate,
        loadedConfig,
      })
      if (!candidateProviderModel) continue
      if (
        params.excludeChatGptOAuth &&
        candidateProviderModel.provider.type === 'chatgpt-oauth'
      )
        continue
      const support = getModelVisionSupport({
        configuredProviderModel: candidateProviderModel,
        effectiveModel: candidate,
        loadedConfig,
      })
      if (support === 'yes') {
        candidates.push({ model: candidate, support })
      }
    }
  }

  return candidates.sort(
    (left, right) =>
      getVisionFallbackRank(left.model) - getVisionFallbackRank(right.model),
  )[0]?.model
}

function resolveVisionModelIfNeeded(params: {
  configuredProviderModel: ResolvedProviderModelMetadata
  effectiveModel: string
  loadedConfig: LoadedProviderConfig
  reasoningEffort?: OpenbuffReasoningEffort
  excludeChatGptOAuth?: boolean
}): {
  configuredProviderModel: ResolvedProviderModelMetadata
  effectiveModel: string
  reasoningEffort?: OpenbuffReasoningEffort
} {
  const { configuredProviderModel, effectiveModel, loadedConfig } = params
  const visionSupport = getModelVisionSupport({
    configuredProviderModel,
    effectiveModel,
    loadedConfig,
  })
  if (visionSupport === 'yes') {
    return params
  }

  const visionModel =
    loadedConfig.config.visionModel ??
    findProviderVisionFallback({
      configuredProviderModel,
      loadedConfig,
      excludeChatGptOAuth: params.excludeChatGptOAuth,
    })
  if (!visionModel) {
    throw new Error(
      `Model '${effectiveModel}' ${
        visionSupport === 'no'
          ? 'is not image-capable'
          : 'is not annotated as image-capable'
      }, but this request contains image input. Configure visionModel in openbuff.json or route this agent to an image-capable model.`,
    )
  }

  const visionProviderModel = resolveConfiguredProviderModelMetadata({
    model: visionModel,
    loadedConfig,
  })
  if (!visionProviderModel) {
    throw new Error(
      `Configured visionModel '${visionModel}' could not be routed to a provider. Add it to openbuff.json providers before sending image input.`,
    )
  }
  if (
    params.excludeChatGptOAuth &&
    visionProviderModel.provider.type === 'chatgpt-oauth'
  ) {
    throw Object.assign(
      new Error(
        `Configured visionModel '${visionModel}' uses excluded ChatGPT/Codex OAuth. Configure an eligible BYOK image-capable visionModel.`,
      ),
      { name: 'ProviderRoutingError', code: 'provider_route_excluded' },
    )
  }

  const fallbackVisionSupport = getModelVisionSupport({
    configuredProviderModel: visionProviderModel,
    effectiveModel: visionModel,
    loadedConfig,
  })
  if (fallbackVisionSupport === 'no') {
    throw new Error(
      `Configured visionModel '${visionModel}' is marked non-vision, but this request contains image input. Choose an image-capable model.`,
    )
  }

  return {
    configuredProviderModel: visionProviderModel,
    effectiveModel: visionModel,
    reasoningEffort:
      loadedConfig.config.visionReasoningEffort ?? params.reasoningEffort,
  }
}

function derivePromptCacheKey(
  resolvedModel: ResolvedProviderModel,
  api: OpenAIApi,
  sessionId?: string,
): string | undefined {
  const { provider, providerId, providerModel, apiKey, compatibility } =
    resolvedModel
  if (!sessionId || provider.type !== 'openai-compatible') return undefined
  const enabled =
    'promptCacheKey' in compatibility ? compatibility.promptCacheKey : undefined
  if (api === 'chat-completions' ? enabled !== true : enabled === false)
    return undefined

  // Bind authenticated routes to the selected credential without including its
  // bytes in the cache key or serializing them into the digest input.
  const digest = apiKey ? createHmac('sha256', apiKey) : createHash('sha256')
  return digest
    .update(
      JSON.stringify([
        'openbuff.prompt-cache.v1',
        sessionId,
        providerId,
        providerModel,
        api,
        inferenceURL(
          provider.baseURL,
          api === 'responses' ? '/responses' : '/chat/completions',
        ).href,
        resolvedModel.credentialEnv ?? provider.apiKeyEnv ?? null,
        resolvedModel.account ?? null,
      ]),
    )
    .digest('hex')
}

function historyCachePartition(resolved: ResolvedProviderModel, params: ModelRequestParams): string | undefined {
  if (!params.promptCacheSessionId || !params.promptCacheHistoryScope) return undefined
  // Credentials bind affinity without entering state, diagnostics, or the
  // HTTP body. The transport adds the actual endpoint/version to this scope.
  const digest = resolved.apiKey ? createHmac('sha256', resolved.apiKey) : createHash('sha256')
  return digest.update(JSON.stringify([
    'openbuff.anthropic-history.v1', params.promptCacheSessionId, params.promptCacheHistoryScope,
    resolved.providerId, resolved.providerModel, resolved.account ?? null, resolved.credentialEnv ?? null,
  ])).digest('hex')
}

function createConfiguredOpenAICompatibleModel(
  resolvedModel: ResolvedProviderModel,
  sessionId?: string,
  promptCacheSessionId?: string,
  cacheAttempt?: AnthropicCacheAttempt,
): LanguageModel {
  const { providerId, provider, providerModel, apiKey } = resolvedModel
  if (provider.type !== 'openai-compatible') {
    throw new Error(
      `Provider '${providerId}' is not an OpenAI-compatible provider.`,
    )
  }
  const endpoint = inferenceURL(provider.baseURL, '/chat/completions')
  const headers = createOpenAICompatibleHeaders(apiKey, {
    baseURL: provider.baseURL,
    sessionId,
  })

  return new OpenAICompatibleChatLanguageModel(providerModel, {
    provider: providerId,
    url: () => endpoint.href,
    headers: () => headers,
    fetch: createConfiguredProviderFetch(resolvedModel, endpoint, headers, {
      key: derivePromptCacheKey(
        resolvedModel,
        'chat-completions',
        promptCacheSessionId,
      ),
    }, cacheAttempt),
    includeUsage:
      ('includeUsage' in resolvedModel.compatibility
        ? resolvedModel.compatibility.includeUsage
        : undefined) ??
      shouldDefaultIncludeUsage({
        providerType: provider.type,
        baseURL: provider.baseURL,
      }),
    supportsStructuredOutputs: provider.supportsStructuredOutputs,
    stringifyTextContent: resolvedModel.compatibility.stringifyTextContent,
    anthropicContentBlocks: isOpenRouterAnthropicRoute(provider, providerModel),
    reasoningReplay: resolvedModel.compatibility.reasoningReplay === 'required',
  })
}

function createConfiguredResponsesModel(
  resolvedModel: ResolvedProviderModel,
  sessionId?: string,
  promptCacheSessionId?: string,
): LanguageModel {
  const { providerId, provider, providerModel, apiKey } = resolvedModel
  if (provider.type !== 'openai-compatible') {
    throw new Error(
      `Provider '${providerId}' is not an OpenAI-compatible provider.`,
    )
  }
  const endpoint = inferenceURL(provider.baseURL, '/responses')
  const headers = createOpenAICompatibleHeaders(apiKey, {
    baseURL: provider.baseURL,
    sessionId,
  })

  return new OpenAICompatibleChatLanguageModel(providerModel, {
    provider: providerId,
    url: () => endpoint.href,
    headers: () => headers,
    fetch:
      resolvedModel.openAIApi === 'responses'
        ? createOpenAIResponsesFetch({
            modelId: providerModel,
            protectedHeaders: headers,
            promptCacheKey: derivePromptCacheKey(
              resolvedModel,
              'responses',
              promptCacheSessionId,
            ),
            supportsRequiredToolChoice:
              resolvedModel.compatibility.supportsRequiredToolChoice,
          })
        : createOpenCodeGoResponsesFetch({
            modelId: providerModel,
            protectedHeaders: headers,
          }),
    includeUsage: undefined,
    supportsStructuredOutputs: provider.supportsStructuredOutputs,
    stringifyTextContent: resolvedModel.compatibility.stringifyTextContent,
  })
}

function addLegacyGoResponsesMapping(
  effectiveModel: string,
  loadedConfig: LoadedProviderConfig,
): LoadedProviderConfig | undefined {
  if (effectiveModel.includes('#')) return undefined
  const slash = effectiveModel.indexOf('/')
  if (slash < 1) return undefined
  const providerId = effectiveModel.slice(0, slash)
  const providerModel = effectiveModel.slice(slash + 1)
  const provider = Object.hasOwn(loadedConfig.config.providers, providerId)
    ? loadedConfig.config.providers[providerId]
    : undefined
  if (
    provider?.type !== 'openai-compatible' ||
    provider.apis !== undefined ||
    canonicalGoPath(provider.baseURL) !== LEGACY_GO_PATH ||
    !(OPENCODE_GO_RESPONSES_MODELS as readonly string[]).includes(providerModel)
  )
    return undefined
  return {
    ...loadedConfig,
    config: {
      ...loadedConfig.config,
      providers: {
        ...loadedConfig.config.providers,
        [providerId]: {
          ...provider,
          models: Array.isArray(provider.models)
            ? [...provider.models, providerModel]
            : { ...provider.models, [providerModel]: providerModel },
        },
      },
    },
  }
}

export function createOpenAICompatibleHeaders(
  apiKey?: string,
  opts?: { baseURL?: string; sessionId?: string },
): Record<string, string> {
  const isGo = isOpenCodeGoProvider(opts?.baseURL)
  return {
    ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    'user-agent': isGo
      ? OPENBUFF_USER_AGENT
      : `ai-sdk/openai-compatible/${VERSION}/openbuff-custom-provider`,
    ...(isGo && opts?.sessionId
      ? { [OPENCODE_GO_SESSION_HEADER]: opts.sessionId }
      : {}),
  }
}

/**
 * Normalize an Anthropic baseURL to the path the AI SDK expects.
 *
 * The AI SDK posts to `<baseURL>/messages`, while the Claude Code convention
 * (ANTHROPIC_BASE_URL) treats a bare host as the root and posts to
 * `<host>/v1/messages`. So when the configured URL has no version path
 * (e.g. https://cc.freemodel.dev), append `/v1`. If it already carries a path
 * segment (e.g. .../v1, .../anthropic/v1), leave it untouched.
 */
export function normalizeAnthropicBaseURL(baseURL: string): string {
  const endpoint = inferenceURL(baseURL, '/messages')
  endpoint.pathname = endpoint.pathname.slice(0, -'/messages'.length)
  endpoint.search = '' // the scoped fetch preserves configured query parameters
  return endpoint.href
}

function createConfiguredAnthropicModel(
  resolvedModel: ResolvedProviderModel,
  sessionId?: string,
  cacheAttempt?: AnthropicCacheAttempt,
): LanguageModel {
  const { providerId, provider, providerModel, apiKey } = resolvedModel
  if (provider.type !== 'anthropic-compatible') {
    throw new Error(
      `Provider '${providerId}' is not an Anthropic-compatible provider.`,
    )
  }

  const endpoint = inferenceURL(provider.baseURL, '/messages')
  const isGo = isOpenCodeGoProvider(provider.baseURL)
  const modernGo =
    canonicalGoPath(provider.baseURL) === GO_ANTHROPIC_PATH ||
    canonicalGoPath(provider.baseURL) === `${GO_ANTHROPIC_PATH}/messages`
  const headers = {
    'user-agent': isGo
      ? OPENBUFF_USER_AGENT
      : `ai-sdk/anthropic/${VERSION}/openbuff-custom-provider`,
    ...(isGo && sessionId ? { [OPENCODE_GO_SESSION_HEADER]: sessionId } : {}),
    ...(apiKey
      ? modernGo
        ? { authorization: `Bearer ${apiKey}` }
        : { 'x-api-key': apiKey }
      : {}),
  }
  const anthropic = createAnthropic({
    baseURL: normalizeAnthropicBaseURL(provider.baseURL),
    // Explicit empty placeholder prevents reading ambient ANTHROPIC_API_KEY.
    // The scoped transport sets the correct auth header for the route.
    apiKey: '',
    headers,
    fetch: createConfiguredProviderFetch(resolvedModel, endpoint, headers, undefined, cacheAttempt),
    name: providerId,
  })

  return anthropic(providerModel)
}

function shouldDisableThinkingForProviderModel(providerModel: string): boolean {
  return /(^|[-_/])deepseek([-_/]|$)/i.test(providerModel)
}

function shouldDowngradeRequiredToolChoiceForProviderModel(
  resolvedModel: Pick<ResolvedProviderModel, 'providerModel'> & {
    compatibility?: Partial<ProviderCompatibility>
  },
): boolean {
  if (resolvedModel.compatibility?.supportsRequiredToolChoice === false) {
    return true
  }

  // Some OpenAI-compatible coding providers accept tool schemas but hang or
  // reject when tool_choice is forced to "required". Omitting the forced
  // choice lets these models complete normally.
  return /(^|[-_/])(deepseek|glm)([-_/]|$)/i.test(resolvedModel.providerModel)
}

function shouldStripStopSequencesForProviderModel(
  resolvedModel: Pick<ResolvedProviderModel, 'providerModel'> & {
    compatibility?: Partial<ProviderCompatibility>
  },
): boolean {
  return resolvedModel.compatibility?.supportsStopSequences === false
}

function shouldTransformRequestForProviderModel(
  resolvedModel: Pick<ResolvedProviderModel, 'providerModel'> & {
    compatibility?: Partial<ProviderCompatibility>
  },
): boolean {
  return (
    shouldDisableThinkingForProviderModel(resolvedModel.providerModel) ||
    shouldDowngradeRequiredToolChoiceForProviderModel(resolvedModel) ||
    shouldStripStopSequencesForProviderModel(resolvedModel)
  )
}

export function applyConfiguredProviderRequestCompatibility(
  body: Record<string, unknown>,
  resolvedModel: Pick<ResolvedProviderModel, 'providerModel'> & {
    compatibility?: Partial<ProviderCompatibility>
  },
): Record<string, unknown> {
  if (!shouldTransformRequestForProviderModel(resolvedModel)) {
    return body
  }

  const shouldDisableThinking = shouldDisableThinkingForProviderModel(
    resolvedModel.providerModel,
  )
  const shouldDowngradeRequiredToolChoice =
    shouldDowngradeRequiredToolChoiceForProviderModel(resolvedModel) &&
    body.tool_choice === 'required'
  const shouldStripStopSequences =
    shouldStripStopSequencesForProviderModel(resolvedModel) &&
    ('stop' in body || 'stop_sequences' in body)

  const transformed: Record<string, unknown> = {
    ...body,
    ...(shouldDisableThinking
      ? {
          thinking: { type: 'disabled' },
          reasoning_effort: undefined,
        }
      : {}),
    ...(shouldDowngradeRequiredToolChoice
      ? {
          tool_choice: undefined,
        }
      : {}),
  }

  if (shouldStripStopSequences) {
    delete transformed.stop
    delete transformed.stop_sequences
  }

  return transformed
}

function createConfiguredProviderFetch(
  resolvedModel: ResolvedProviderModel,
  endpoint: URL,
  protectedHeaders: Record<string, string>,
  chatPromptCache?: { key: string | undefined },
  cacheAttempt?: AnthropicCacheAttempt,
): FetchFunction {
  const transformCompatibility =
    shouldTransformRequestForProviderModel(resolvedModel)

  const fetchFn = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const sdkURL = new URL(input instanceof Request ? input.url : input)
    if (
      sdkURL.origin !== endpoint.origin ||
      sdkURL.pathname !== endpoint.pathname
    ) {
      throw new Error(
        'The provider adapter attempted a request outside its configured endpoint.',
      )
    }
    const url = new URL(endpoint)
    // Anthropic may append its own beta query flag. Configured parameters win.
    for (const [key, value] of sdkURL.searchParams) {
      if (!url.searchParams.has(key)) url.searchParams.set(key, value)
    }
    const headers = new Headers(init?.headers)
    for (const name of [
      'authorization',
      'api-key',
      'x-api-key',
      OPENCODE_GO_SESSION_HEADER,
      'user-agent',
    ])
      headers.delete(name)
    for (const [name, value] of Object.entries(protectedHeaders))
      headers.set(name, value)
    let transformedInit: RequestInit = { ...init, headers, redirect: 'error' }

    if (init?.body && typeof init.body === 'string') {
      const body = JSON.parse(init.body) as Record<string, unknown>
      const transformed = transformCompatibility
        ? applyConfiguredProviderRequestCompatibility(body, resolvedModel)
        : body
      // Raw Chat provider options must not change the selected wire model.
      transformed.model = resolvedModel.providerModel
      if (chatPromptCache) {
        delete transformed.prompt_cache_key
        if (chatPromptCache.key)
          transformed.prompt_cache_key = chatPromptCache.key
      }
      cacheAttempt?.prepare(transformed, JSON.stringify([
        url.href, headers.get('anthropic-version'), headers.get('anthropic-beta'), headers.get(OPENCODE_GO_SESSION_HEADER),
      ]))
      transformedInit = {
        ...transformedInit,
        body: JSON.stringify(transformed),
      }
    }

    return globalThis.fetch(url.href, transformedInit)
  }

  return fetchFn as FetchFunction
}

/**
 * Create an OpenAI model that routes through the ChatGPT backend API (Codex endpoint).
 * Uses a custom fetch that transforms between Chat Completions and Responses API formats.
 */
function createOpenAIOAuthModel(
  model: string,
  oauthToken: string,
): LanguageModel {
  const openAIModelId = toOpenAIModelId(model)
  const accountId = extractChatGptAccountId(oauthToken)
  const headers = {
    Authorization: `Bearer ${oauthToken}`,
    'Content-Type': 'application/json',
    'OpenAI-Beta': 'responses=experimental',
    originator: 'codex_cli_rs',
    accept: 'text/event-stream',
    'user-agent': `ai-sdk/openai-compatible/${VERSION}/openbuff-chatgpt-oauth`,
    ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
  }

  return new OpenAICompatibleChatLanguageModel(openAIModelId, {
    provider: 'openai',
    url: () => `${CHATGPT_BACKEND_BASE_URL}/codex/responses`,
    headers: () => headers,
    fetch: createChatGptBackendFetch({ modelId: openAIModelId, headers }),
    supportsStructuredOutputs: true,
    stringifyTextContent: true,
    includeUsage: undefined,
  })
}
