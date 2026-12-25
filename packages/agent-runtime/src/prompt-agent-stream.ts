import { globalStopSequence } from './constants'
import { getModelSpawnCatalog } from './templates/prompts'

import type { AgentTemplate } from './templates/types'
import type { TrackEventFn } from '@codebuff/common/types/contracts/analytics'
import type { SendActionFn } from '@codebuff/common/types/contracts/client'
import type {
  CacheDebugUsageData,
  PromptAiSdkStreamFn,
  RequestContextTrimInfo,
} from '@codebuff/common/types/contracts/llm'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsOf } from '@codebuff/common/types/function-params'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import type { OpenRouterProviderOptions } from '@codebuff/internal/openrouter-ai-sdk'
import type { ToolSet } from 'ai'

export const getAgentStreamFromTemplate = (params: {
  agentId?: string
  requestScope?: Parameters<PromptAiSdkStreamFn>[0]['requestScope']
  contextOverflowRecoveryOwner?: Parameters<PromptAiSdkStreamFn>[0]['contextOverflowRecoveryOwner']
  requestRepairId?: string
  revalidateMessages?: Parameters<PromptAiSdkStreamFn>[0]['revalidateMessages']
  apiKey: string
  clientSessionId: string
  costMode?: string
  extraCodebuffMetadata?: Record<string, string>
  fingerprintId: string
  includeCacheControl?: boolean
  cacheControlToolBreakpoint?: string
  localAgentTemplates: Record<string, AgentTemplate>
  logger: Logger
  messages: Message[]
  runId: string
  signal: AbortSignal
  template: AgentTemplate
  tools: ToolSet
  userId: string | undefined
  userInputId: string
  cacheDebugCorrelation?: string
  onCacheDebugProviderRequestBuilt?: (params: {
    provider: string
    rawBody: unknown
    normalizedBody?: unknown
  }) => void
  onCacheDebugUsageReceived?: (usage: CacheDebugUsageData) => void
  onModelContextResolved?: (contextWindowTokens: number | undefined) => void
  onModelRouteResolved?: Parameters<PromptAiSdkStreamFn>[0]['onModelRouteResolved']
  onRequestContextTrimmed?: (info: RequestContextTrimInfo) => void

  onCostCalculated?: (providerCostCents: number) => Promise<void>
  promptAiSdkStream: PromptAiSdkStreamFn
  sendAction: SendActionFn
  trackEvent: TrackEventFn
}): ReturnType<PromptAiSdkStreamFn> => {
  const {
    agentId,
    apiKey,
    clientSessionId,
    costMode,
    extraCodebuffMetadata,
    fingerprintId,
    includeCacheControl,
    cacheControlToolBreakpoint,
    localAgentTemplates,
    logger,
    messages,
    runId,
    template,
    tools,
    userId,
    userInputId,
    cacheDebugCorrelation,
    onCacheDebugProviderRequestBuilt,
    onCacheDebugUsageReceived,
    onModelContextResolved,
    onRequestContextTrimmed,

    sendAction,
    onCostCalculated,
    promptAiSdkStream,
    trackEvent,
  } = params

  if (!template) {
    throw new Error('Agent template is null/undefined')
  }

  const { model } = template
  const resolvedAgentId = agentId ?? template.id
  const spawnCatalog = getModelSpawnCatalog(tools)
  const spawnableAgents = spawnCatalog && (Object.hasOwn(tools, 'spawn_agents') || spawnCatalog.directAliases.size > 0)
    ? spawnCatalog.targets.map(({ agentType }) => agentType)
    : []

  // Only forward templates for agents this step can actually spawn. Leaf
  // supervised children (editor, basher, reviewers) have no spawnable agents,
  // and shipping the entire repo template catalog (~10+ MiB) on every LLM
  // stream RPC wastes bandwidth and risks blowing past the bridge cap.
  const spawnableLocalAgentTemplates: Record<string, AgentTemplate> = {}
  if (spawnableAgents.length > 0) {
    const wanted = new Set(spawnableAgents)
    for (const [key, tpl] of Object.entries(localAgentTemplates)) {
      if (wanted.has(key) || wanted.has(tpl.id)) {
        spawnableLocalAgentTemplates[key] = tpl
      }
    }
  }

  const aiSdkStreamParams: ParamsOf<PromptAiSdkStreamFn> = {
    agentId: resolvedAgentId,
    apiKey,
    clientSessionId,
    costMode,
    extraCodebuffMetadata,
    fingerprintId,
    includeCacheControl,
    cacheControlToolBreakpoint,
    logger,
    localAgentTemplates: spawnableLocalAgentTemplates,
    maxRetries: 3,
    ...(params.contextOverflowRecoveryOwner && {
      contextOverflowRecoveryOwner: params.contextOverflowRecoveryOwner,
    }),
    ...(params.requestRepairId && { requestRepairId: params.requestRepairId }),
    ...(params.revalidateMessages && { revalidateMessages: params.revalidateMessages }),
    messages,
    model,
    // Optional per-template output ceiling forwarded to streamText. Without
    // it, provider defaults (the Anthropic path defaults to ~4k output
    // tokens) truncate large tool-call payloads such as multi-edit
    // edit_transaction transactions mid-JSON.
    maxOutputTokens: template.maxOutputTokens,
    requestScope: params.requestScope,
    runId,
    signal: params.signal,
    spawnableAgents,
    stopSequences: [globalStopSequence],
    // Keep native tool schemas available. The XML parser remains a fallback for
    // models that print <codebuff_tool_call> blocks, but hiding native schemas
    // makes many OpenAI-compatible models answer in prose and produce no usable
    // tool call at all.
    tools,
    userId,
    userInputId,
    cacheDebugCorrelation,
    onCacheDebugProviderRequestBuilt,
    onCacheDebugUsageReceived,
    onModelContextResolved,
    onModelRouteResolved: params.onModelRouteResolved,
    onRequestContextTrimmed,

    onCostCalculated,
    sendAction,
    trackEvent,
  }

  if (!aiSdkStreamParams.providerOptions) {
    aiSdkStreamParams.providerOptions = {}
  }
  for (const provider of ['openrouter', 'codebuff'] as const) {
    if (!aiSdkStreamParams.providerOptions[provider]) {
      aiSdkStreamParams.providerOptions[provider] = {}
    }
    ;(
      aiSdkStreamParams.providerOptions[provider] as OpenRouterProviderOptions
    ).reasoning = template.reasoningOptions
  }

  if (template.reasoningOptions && 'effort' in template.reasoningOptions) {
    for (const provider of ['openaiCompatible', 'openai'] as const) {
      aiSdkStreamParams.providerOptions[provider] = {
        ...(aiSdkStreamParams.providerOptions[provider] ?? {}),
        reasoningEffort: template.reasoningOptions.effort,
      }
    }
  }

  // Pass agent's provider routing options to SDK
  aiSdkStreamParams.agentProviderOptions = template.providerOptions

  return promptAiSdkStream(aiSdkStreamParams)
}
