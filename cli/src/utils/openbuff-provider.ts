import path from 'path'
import {
  OPENBUFF_PROVIDER_PRESETS,
  discoverProviderModels,
  formatDiscoveredModels,
  formatModelCapabilitiesSummary,
  getCachedProviderModels,
  getMissingProviderEnvVars,
  getProviderDiscoveryConfig,
  loadProviderConfigSync,
  readModelDiscoveryCache,
  recommendConfiguredModel,
  resolveConfiguredAgentModel,
  resolveConfiguredAgentModelConfig,
  resolveConfiguredProviderModel,
  resolveConfiguredProviderModelMetadata,
  resolveModelCapabilities,
  resolveProviderRoutePlan,
  providerConfigFileSchema,
} from '@openbuff/sdk'

import type { ModelDiscoveryFetch } from '@openbuff/sdk'

import { disconnectChatGptOAuth, getChatGptOAuthStatus } from './chatgpt-oauth'
import { AGENT_MODE_TO_ID } from './constants'
import { getSystemProcessEnv } from './env'
import {
  buildRouteEdit,
  describeProviderEditOutcome,
  notifyProviderRoutingChanged,
  readProviderEditArgs,
  runScopedProviderEdit,
  type ProviderEditIntent,
} from './provider-setup'

export { getModelRoutingRevision, subscribeToModelRouting } from './provider-setup'
export type { ProviderEditIntent } from './provider-setup'
export type ProviderPresetId = keyof typeof OPENBUFF_PROVIDER_PRESETS

import type {
  AgentDefinition,
  OpenbuffReasoningEffort,
  ProviderConfigEditScope,
  ProviderConfigFileInput,
  ProviderConfigPatch,
} from '@openbuff/sdk'
import type { AgentMode } from './constants'

function asAgentId(
  agent: AgentDefinition | string,
  fallbackMode: AgentMode,
): string {
  return typeof agent === 'string'
    ? agent
    : agent.id || AGENT_MODE_TO_ID[fallbackMode]
}

function asAgentModel(agent: AgentDefinition | string): string {
  return typeof agent === 'string' ? '' : (agent.model ?? '')
}

const REASONING_EFFORTS = [
  'default',
  'low',
  'medium',
  'high',
  'minimal',
  'none',
] as const

export type ReasoningEffortInput =
  | OpenbuffReasoningEffort
  | 'default'
  | undefined

export type ModelRouteTarget =
  | { type: 'default' }
  | { type: 'mode'; mode: 'default' | 'plan' | 'executePlan' }
  | { type: 'agent'; agentId: string }

export const OPENAI_COMPATIBLE_API_LABELS = {
  'chat-completions': 'Chat Completions',
  responses: 'Responses',
} as const

export type OpenAICompatibleApi = keyof typeof OPENAI_COMPATIBLE_API_LABELS

export type KnownModelOption = {
  /** Full Openbuff route id: <configured-provider>/<model>[#<api>]. */
  model: string
  /** API explicitly selected by this route; absent for the provider default. */
  api?: OpenAICompatibleApi
  /** Configured provider that owns this option, retained structurally for ids that contain '/'. */
  providerId: string
  /** Model id sent to that provider, which may itself contain '/'. */
  providerModelId: string
  accountSummary?: string
  capabilitiesSummary?: string
  /** True if this model was discovered from a provider endpoint but is not yet in the user's config. */
  discovered?: boolean
}

function formatReasoningEffort(
  effort: OpenbuffReasoningEffort | undefined,
): string {
  return effort ? ` (reasoning: ${effort})` : ''
}

function getProviderIdForModel(
  model: string,
  loadedConfig = loadProviderConfigSync(),
): string | undefined {
  const prefix = model.split('/')[0]
  if (prefix && loadedConfig.config.providers[prefix]) {
    return prefix
  }

  for (const [providerId, provider] of Object.entries(
    loadedConfig.config.providers,
  )) {
    if (Array.isArray(provider.models)) {
      if (provider.models.some((providerModel) => providerModel === model)) {
        return providerId
      }
      continue
    }
    if (
      model in provider.models ||
      Object.values(provider.models).some(
        (providerModel) => providerModel === model,
      )
    ) {
      return providerId
    }
  }

  return undefined
}

function formatCapabilitiesForModel(
  model: string,
  loadedConfig = loadProviderConfigSync(),
): string {
  const providerId = getProviderIdForModel(model, loadedConfig)
  if (!providerId) return ''

  return formatModelCapabilitiesSummary(
    resolveModelCapabilities({
      providerId,
      model,
      loadedConfig,
    }),
  )
}

function formatCapabilitiesSuffix(
  model: string,
  loadedConfig = loadProviderConfigSync(),
): string {
  const summary = formatCapabilitiesForModel(model, loadedConfig)
  return summary ? ` | ${summary}` : ''
}

function parseReasoningEffort(value: string | undefined): ReasoningEffortInput {
  if (!value) {
    return undefined
  }
  if (value === '-' || value.toLowerCase() === 'default') {
    return 'default'
  }
  const normalized = value.toLowerCase()
  if (!['low', 'medium', 'high', 'minimal', 'none'].includes(normalized)) {
    throw new Error(
      'Reasoning effort must be one of: low, medium, high, minimal, none, default',
    )
  }
  return normalized as OpenbuffReasoningEffort
}

export function setRouteModel(
  config: ProviderConfigFileInput,
  target: ModelRouteTarget,
  model: string,
  reasoningEffort?: ReasoningEffortInput,
): void {
  if (target.type === 'default') {
    config.defaultModel = model
    if (reasoningEffort === 'default') {
      delete config.defaultReasoningEffort
    } else if (reasoningEffort) {
      config.defaultReasoningEffort = reasoningEffort
    }
    return
  }

  if (target.type === 'mode') {
    config.modes = {
      ...(config.modes ?? {}),
      [target.mode]: model,
    }
    if (reasoningEffort === 'default') {
      delete config.modeReasoningEfforts?.[target.mode]
    } else if (reasoningEffort) {
      config.modeReasoningEfforts = {
        ...(config.modeReasoningEfforts ?? {}),
        [target.mode]: reasoningEffort,
      }
    }
    return
  }

  config.agents = {
    ...(config.agents ?? {}),
    [target.agentId]: model,
  }
  if (reasoningEffort === 'default') {
    delete config.agentReasoningEfforts?.[target.agentId]
  } else if (reasoningEffort) {
    config.agentReasoningEfforts = {
      ...(config.agentReasoningEfforts ?? {}),
      [target.agentId]: reasoningEffort,
    }
  }
}

function setRouteReasoningEffort(
  config: ProviderConfigFileInput,
  target: ModelRouteTarget,
  reasoningEffort: ReasoningEffortInput,
): void {
  if (target.type === 'default') {
    if (reasoningEffort === 'default' || !reasoningEffort) {
      delete config.defaultReasoningEffort
    } else {
      config.defaultReasoningEffort = reasoningEffort
    }
    return
  }
  if (target.type === 'mode') {
    if (reasoningEffort === 'default' || !reasoningEffort) {
      delete config.modeReasoningEfforts?.[target.mode]
    } else {
      config.modeReasoningEfforts = {
        ...(config.modeReasoningEfforts ?? {}),
        [target.mode]: reasoningEffort,
      }
    }
    return
  }
  if (reasoningEffort === 'default' || !reasoningEffort) {
    delete config.agentReasoningEfforts?.[target.agentId]
  } else {
    config.agentReasoningEfforts = {
      ...(config.agentReasoningEfforts ?? {}),
      [target.agentId]: reasoningEffort,
    }
  }
}

export { loadProviderConfigSync }

export function formatOpenbuffProviderStatus(): string {
  const loadedConfig = loadProviderConfigSync()
  const codexStatus = getChatGptOAuthStatus()
  const env = getSystemProcessEnv()
  const defaultModel = displayModelId(loadedConfig.config.defaultModel)
  const candidates = defaultModel ? inspectOpenbuffRouteReadiness(defaultModel, loadedConfig, { env }).candidates : []
  const presetList = Object.values(OPENBUFF_PROVIDER_PRESETS)
    .map((preset) => `- ${preset.id}: ${preset.description}`)
    .join('\n')

  return [
    'Openbuff provider status',
    `Active config: ${loadedConfig.sourceFilePaths.join(', ') || 'none'}${env.OPENBUFF_PROVIDER_CONFIG ? ' (pinned by OPENBUFF_PROVIDER_CONFIG)' : ''}`,
    '',
    ...(loadedConfig.diagnostics ?? []).map(({ filePath }) => `Invalid or withheld configuration: ${filePath}`),
    ...(loadedConfig.projectTrust?.gated.length ? ['Project trust policy withheld settings. Review trust before using project credentials.'] : []),
    ...Object.entries(loadedConfig.config.providers).map(([id, provider]) => {
      const credentials = provider.type === 'chatgpt-oauth'
        ? (codexStatus.connected ? 'OAuth connected' : 'OAuth not connected')
        : provider.apiKeyEnv
          ? `${provider.apiKeyEnv}: ${env[provider.apiKeyEnv] ? 'present' : 'missing'}`
          : 'no default key configured'
      const accounts = 'accounts' in provider ? Object.keys(provider.accounts ?? {}) : []
      return `- ${id}: ${provider.type}, ${credentials}${accounts.length ? `; accounts: ${accounts.join(', ')}` : ''}`
    }),
    `Default model: ${defaultModel ?? 'not set'}`,
    ...candidates.map(({ label }) => `  ${label}`),
    'Local readiness checks configuration and credentials, not inference.',
    `Codex subscription: ${codexStatus.connected ? 'connected' : 'not connected'}`,
    '',
    'Provider presets:',
    presetList,
    '',
    'Open /setup to choose a provider, or /models to select a route. Use /provider account and /provider route for scoped management commands.',
  ].join('\n')
}

function getRelativeConfigPath(filePath: string): string {
  try {
    return path.relative(process.cwd(), filePath)
  } catch {
    return filePath
  }
}

/**
 * Resolve the short model id for the active agent mode from the openbuff
 * provider config. Returns null if the config cannot be loaded or the
 * route is unresolved / falls back to the agent default placeholder.
 */
export function resolveModelNameForAgent(agentId: string): string | null {
  const loadedConfig = loadProviderConfigSync()
  const route = resolveConfiguredAgentModelConfig({
    agentId,
    model: '(agent default)',
    loadedConfig,
  })
  if (!route?.model || route.model === '(agent default)') return null
  return route.model
}

export type ConfiguredComposerModel = {
  route: string
  model: string
  provider: string | null
  effort: string
}

/** Resolve the selected route without looking up credentials or contacting its provider. */
export function resolveConfiguredComposerModel(
  agentId: string,
  config?: ReturnType<typeof loadProviderConfigSync>,
): ConfiguredComposerModel | null {
  try {
    const loadedConfig = config ?? loadProviderConfigSync()
    const route = resolveConfiguredAgentModelConfig({
      agentId,
      model: '(agent default)',
      loadedConfig,
    })
    if (!route.model || route.model === '(agent default)') return null
    const metadata = resolveConfiguredProviderModelMetadata({ model: route.model, loadedConfig })
    const reasoning = metadata && resolveModelCapabilities({
      providerId: metadata.providerId,
      model: route.model,
      loadedConfig,
    })?.reasoning
    const explicit = route.reasoningEffort
    return {
      route: route.model,
      model: metadata?.providerModel ?? route.model,
      provider: metadata?.providerId ?? null,
      effort: reasoning && reasoning.supported === false
        ? 'Off'
        : explicit
          ? explicit[0].toUpperCase() + explicit.slice(1)
          : loadedConfig.config.adaptiveReasoning === false ? 'Default' : 'Auto',
    }
  } catch {
    return null
  }
}

export function formatOpenbuffModelStatus(): string {
  const loadedConfig = loadProviderConfigSync()
  const failover = getFailoverModels()
  const lines = [
    'Openbuff model routing',
    '',
    ...(failover.length > 0
      ? [`Failover chain: ${failover.join(' → ')}`, '']
      : []),
  ]

  for (const [mode, agentId] of Object.entries(AGENT_MODE_TO_ID)) {
    const route = resolveConfiguredAgentModelConfig({
      agentId,
      model: '(agent default)',
      loadedConfig,
    })
    const sourceFile =
      loadedConfig.sourceFiles?.routes?.modes?.[mode.toLowerCase()] ??
      loadedConfig.sourceFiles?.routes?.agents?.[agentId]
    const sourceSuffix = sourceFile
      ? ` (defined in ${getRelativeConfigPath(sourceFile)})`
      : ''
    lines.push(
      `${mode.toLowerCase()}: ${agentId} -> ${route.model}${formatReasoningEffort(route.reasoningEffort)}${formatCapabilitiesSuffix(route.model, loadedConfig)}${sourceSuffix}`,
    )
  }

  lines.push('')
  lines.push(
    `Config files: ${loadedConfig.sourceFilePaths.map(getRelativeConfigPath).join(', ') || 'not found'}`,
  )
  lines.push(
    `Agent overrides: ${Object.keys(loadedConfig.config.agents ?? {}).length}`,
  )

  const missing = getMissingProviderEnvVars({ loadedConfig })
  if (missing.length) {
    lines.push('')
    lines.push(`Missing env: ${missing.join(', ')}`)
  }

  lines.push('')
  lines.push(
    'Tip: Run `/models configure` to configure routing interactively in a graphical menu, or `/models set default <model-id>` to quickly route your defaults.',
  )

  return lines.join('\n')
}

export function getEditableConfig(): ProviderConfigFileInput {
  const loaded = loadProviderConfigSync()
  if (loaded.diagnostics?.length) throw new Error('Invalid provider configuration; see /provider status.')
  return loaded.config
}

export function buildDiscoveredModelEdit(option: KnownModelOption): ProviderEditIntent {
  return { title: `Add ${option.providerModelId} to ${option.providerId} models`, patch: [], discoveredModel: { ...option, discovered: true } }
}

/** Prefix exactly once; provider-side IDs such as `anthropic/claude-*` retain their seller namespace. */
function routableModelId(providerId: string, modelId: string): string {
  const prefix = `${providerId}/`
  return modelId.startsWith(prefix) ? modelId : `${prefix}${modelId}`
}

export function getKnownModelOptions(): KnownModelOption[] {
  const loadedConfig = loadProviderConfigSync()
  const cache = readModelDiscoveryCache(loadedConfig)
  const models: KnownModelOption[] = []
  const seen = new Set<string>()
  for (const [providerId, provider] of Object.entries(
    loadedConfig.config.providers,
  )) {
    const providerModels = provider.models
    if (!providerModels || typeof providerModels !== 'object') {
      continue
    }

    if (Array.isArray(providerModels)) {
      for (const configuredModel of providerModels) {
        if (typeof configuredModel !== 'string') continue
        const prefix = `${providerId}/`
        const providerModelId = configuredModel.startsWith(prefix)
          ? configuredModel.slice(prefix.length)
          : configuredModel
        const model = routableModelId(providerId, providerModelId)
        seen.add(model)
        models.push({
          model,
          providerId,
          providerModelId,
          capabilitiesSummary: formatCapabilitiesForModel(model, loadedConfig),
        })
      }
    } else {
      for (const [requestedModel, providerModelId] of Object.entries(
        providerModels,
      )) {
        const model = routableModelId(providerId, requestedModel)
        seen.add(model)
        models.push({
          model,
          providerId,
          providerModelId,
          capabilitiesSummary: formatCapabilitiesForModel(model, loadedConfig),
        })
      }
    }

    // Append cached discovered models not yet in config. Keep provider
    // identity separate from the model string: OpenRouter model IDs commonly
    // contain their own seller prefix (for example `anthropic/claude-*`).
    for (const discovered of cache[providerId]?.models ?? []) {
      const model = routableModelId(providerId, discovered.id)
      if (seen.has(model)) continue
      seen.add(model)
      models.push({
        model,
        providerId,
        providerModelId: discovered.id,
        capabilitiesSummary: discovered.capabilities
          ? formatModelCapabilitiesSummary(discovered.capabilities)
          : formatCapabilitiesForModel(model, loadedConfig) || undefined,
        discovered: true,
      })
    }
  }
  // Keep the plain route for the provider default. Add pinned variants only
  // after registering plain IDs, since an actual model ID can contain '#'.
  const explicitOptions = models.flatMap((option) => {
    const provider = loadedConfig.config.providers[option.providerId]
    if (provider.type !== 'openai-compatible') return []
    const apis = new Set(provider.apis)
    if (apis.size < 2) return []

    const variants: KnownModelOption[] = []
    for (const api of apis) {
      const model = `${option.model}#${api}`
      if (seen.has(model)) continue
      seen.add(model)
      variants.push({ ...option, model, api })
    }
    return variants
  })
  for (const routeId of Object.keys(loadedConfig.config.routes ?? {})) {
    const model = `route:${routeId}`
    const readiness = inspectOpenbuffRouteReadiness(model, loadedConfig)
    const first = readiness.candidates.find(({ providerId }) => providerId)
    if (!first?.providerId || !first.providerModel) continue
    const count = readiness.candidates.filter(({ ready }) => ready).length
    models.push({ model, providerId: first.providerId, providerModelId: first.providerModel, accountSummary: `${count}/${readiness.candidates.length} locally ready · ${readiness.candidates.map(({ account }) => account ?? 'default').join(', ')}` })
  }
  return models
    .concat(explicitOptions)
    .sort((a, b) => a.model.localeCompare(b.model))
}

/**
 * User-facing model display: a configured route is either a bare model id or
 * a `{ model, reasoningEffort }` object; screens show the model part. Shared
 * so pickers, status surfaces, and command output agree on one rendering.
 */
export function displayModelId(route: unknown): string | undefined {
  if (!route) return undefined
  if (typeof route === 'string') return route
  if (typeof route === 'object' && 'model' in route) {
    const model = (route as { model?: unknown }).model
    if (typeof model === 'string' && model) return model
  }
  return undefined
}

/**
 * The configured failover chain tried after the primary model fails
 * (see provider-config `failoverModels`). Previously this existed only as a
 * hand-edited openbuff.json key with no surface to view or change it.
 */
export function getFailoverModels(): string[] {
  const config = loadProviderConfigSync().config
  return Array.isArray(config.failoverModels)
    ? config.failoverModels.filter((m): m is string => typeof m === 'string')
    : []
}

/** Local diagnostics without sending a credential, prompt or request. */
export async function testProviderConnection(
  providerId: string,
  _signal?: AbortSignal,
): Promise<{
  ok: boolean
  message: string
}> {
  const loaded = loadProviderConfigSync()
  const provider = loaded.config.providers[providerId]
  if (!provider) return { ok: false, message: `Provider '${providerId}' is not effective.` }
  if (provider.type === 'chatgpt-oauth') {
    const ok = getChatGptOAuthStatus().connected
    return { ok, message: `${providerId}: OAuth ${ok ? 'connected' : 'not connected'}; inference unverified.` }
  }
  const key = provider.apiKeyEnv
  const ok = !key || Boolean(getSystemProcessEnv()[key])
  const discovery = getProviderDiscoveryConfig(providerId, provider)
  const cached = readModelDiscoveryCache(loaded)[providerId]
  return { ok, message: `${providerId}: ${key ? `${key} ${ok ? 'present' : 'missing'}` : 'no default key configured'}; catalog ${!discovery ? 'unsupported' : !cached ? 'not cached' : cached.partial ? 'partial' : `${cached.models.length} cached`}; inference unverified.` }
}

export function getKnownModels(): string[] {
  return getKnownModelOptions().map((option) => option.model)
}

function resolveModelChoice(input: string): string {
  const trimmed = input.trim()
  const models = getKnownModels()
  const numeric = Number(trimmed)
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= models.length) {
    return models[numeric - 1]!
  }
  return trimmed
}

export function configureOpenbuffModelFromArgs(args: string): string {
  const parts = args.trim().split(/\s+/).filter(Boolean)
  if (parts[0] === 'configure' || parts[0] === 'wizard') {
    return 'Run `/models` to open the model routing picker — the typed routing wizard was retired.'
  }

  if (parts[0] === 'recommend') {
    const [language, taskType, agentRole] = parts.slice(1)
    if (!language) {
      throw new Error(
        'Usage: /models recommend <language> [task-type] [agent-role]',
      )
    }
    const recommendation = recommendConfiguredModel({
      context: { language, taskType, agentRole },
    })
    if (!recommendation) {
      return `No empirical model measurements match language=${language}${taskType ? `, task=${taskType}` : ''}${agentRole ? `, role=${agentRole}` : ''}. Add provider modelCapabilities.quality.coding measurements or run multilingual evaluations first.`
    }
    return [
      `Recommended model: ${recommendation.model}`,
      `Measured score: ${recommendation.score}/100${recommendation.sampleSize ? ` across ${recommendation.sampleSize} samples` : ''}`,
      recommendation.benchmark
        ? `Benchmark: ${recommendation.benchmark}`
        : 'Benchmark: not recorded',
      `Matched evidence: ${
        Object.entries(recommendation.matchedContext)
          .filter(([, value]) => value)
          .map(([key, value]) => `${key}=${value}`)
          .join(', ') || 'general coding measurement'
      }`,
      'This is an opt-in recommendation; explicit default, mode, and agent routes remain unchanged.',
    ].join('\n')
  }

  if (parts[0] !== 'set') {
    return [
      formatOpenbuffModelStatus(),
      '',
      'Commands:',
      '- /models configure',
      '- /models recommend <language> [task-type] [agent-role]',
      '- /models set default <provider/model> [reasoningEffort]',
      '- /models set mode <default|plan|execute-plan> <provider/model> [reasoningEffort]',
      '- /models set agent <agent-id> <provider/model> [reasoningEffort]',
      '- /models set reasoning default|mode|agent ... <effort>',
    ].join('\n')
  }

  const { intent, scope } = parseOpenbuffModelEdit(args)
  if (!scope) return 'No configuration was written. Open /models to review a destination or pass --scope global|project|explicit.'
  return describeProviderEditOutcome(runScopedProviderEdit(intent, scope))
}

export function parseOpenbuffModelEdit(args: string): { intent: ProviderEditIntent; scope?: ProviderConfigEditScope } {
  const { parts, scope } = readProviderEditArgs(args)
  const [, verb, ...rest] = parts
  const reasoningOnly = verb === 'reasoning' || verb === 'effort'
  const [route, ...values] = reasoningOnly ? rest : [verb, ...rest]
  let target: ModelRouteTarget
  if (route === 'default') {
    target = { type: 'default' }
  } else if (route === 'agent' && values[0]) {
    target = { type: 'agent', agentId: values.shift()! }
  } else if (route === 'mode') {
    const input = values.shift()
    const mode = input === 'execute-plan' ? 'executePlan' : input
    if (mode !== 'default' && mode !== 'plan' && mode !== 'executePlan') throw new Error('Choose a mode: default, plan, or execute-plan.')
    target = { type: 'mode', mode }
  } else {
    throw new Error('Usage: /models set [reasoning] default|mode|agent ...')
  }
  if (parts[0] !== 'set' || !values.length || values.length > (reasoningOnly ? 1 : 2)) throw new Error('Usage: /models set [reasoning] default|mode|agent ...')
  const model = reasoningOnly ? undefined : resolveModelChoice(values[0])
  const effort = parseReasoningEffort(values[reasoningOnly ? 0 : 1])
  const option = model ? getKnownModelOptions().find(({ model: id }) => id === model) : undefined
  return { intent: buildRouteEdit(target, model, effort, option), scope }
}

export type ProviderSetupDraft = {
  title: string
  providers: NonNullable<ProviderConfigFileInput['providers']>
  models: string[]
  recommendedModel?: string
  credentialHints: string[]
  warnings: string[]
}

export function buildPresetSetupDraft(presetId: string): ProviderSetupDraft {
  if (!Object.hasOwn(OPENBUFF_PROVIDER_PRESETS, presetId)) throw new Error('Unknown provider preset. Open /setup to list presets.')
  const preset = OPENBUFF_PROVIDER_PRESETS[presetId as ProviderPresetId]
  const loaded = loadProviderConfigSync()
  const providers = Object.fromEntries(Object.entries(preset.config.providers ?? {}).filter(([id, proposed]) => {
    const current = loaded.config.providers[id]
    if (current && current.type !== proposed.type) throw new Error(`Provider '${id}' already exists with a different protocol. Setup will not replace it.`)
    return !current
  }))
  const effectiveProviders = Object.fromEntries(Object.entries(preset.config.providers ?? {}).map(([id, config]) => [id, loaded.config.providers[id] ?? config]))
  return makeSetupDraft(preset.label, providers, effectiveProviders, displayModelId(preset.config.defaultModel))
}

function makeSetupDraft(
  title: string,
  providers: ProviderSetupDraft['providers'],
  options: ProviderSetupDraft['providers'],
  recommendedModel?: string,
): ProviderSetupDraft {
  const models = [...new Set(Object.entries(options).flatMap(([id, provider]) => (Array.isArray(provider.models) ? provider.models : Object.keys(provider.models ?? {})).map((model) => routableModelId(id, model))))]
  const env = getSystemProcessEnv()
  const credentialHints = Object.entries(options).map(([id, provider]) => {
    if (provider.type === 'chatgpt-oauth') return `${id}: ${getChatGptOAuthStatus().connected ? 'Connected to ChatGPT' : 'Connect to ChatGPT before routing'}`
    const key = provider.apiKeyEnv
    return `${id}: ${key ? `${key} ${env[key] ? 'present locally' : 'missing (set it outside Openbuff)'}` : 'no default key configured'}`
  })
  const warnings = Object.entries(providers).map(([id, provider]) => {
    if (provider.type === 'chatgpt-oauth') return `${id}: uses the ChatGPT subscription endpoint.`
    const origin = new URL(provider.baseURL ?? 'https://api.anthropic.com').origin
    return `${id}: ${provider.type} at ${origin}${provider.type === 'openai-compatible' && provider.apis ? ` (${provider.apis.join(', ')})` : ''}`
  })
  return { title, providers, models, recommendedModel: models.includes(recommendedModel ?? '') ? recommendedModel : undefined, credentialHints, warnings }
}

export function buildProviderSetupEdit(draft: ProviderSetupDraft, model?: string): ProviderEditIntent {
  if (model && !draft.models.includes(model)) throw new Error('Choose a model from the setup list.')
  const patch: Array<ProviderConfigPatch[number]> = Object.entries(draft.providers).map(([id, value]) => ({ op: 'set', path: ['providers', id], value }))
  if (model) patch.push({ op: 'set', path: ['defaultModel'], value: model })
  return {
    title: `${draft.title} · ${model ? `set default → ${model}` : 'keep existing routes'}`,
    patch,
    models: model ? [model] : undefined,
    warnings: [...draft.warnings, ...draft.credentialHints, ...(model ? ['Mode or agent overrides (and an explicit run model) still take precedence.'] : [])],
  }
}

export type CustomOpenbuffProvider = {
  id: string
  baseURL: string
  apiKeyEnv?: string
  models: string[]
} & (
  | {
      type: 'openai-compatible'
      apis?: OpenAICompatibleApi[]
      defaultApi?: OpenAICompatibleApi
    }
  | { type: 'anthropic-compatible'; apis?: never; defaultApi?: never }
)

function customProviderConfig(
  provider: CustomOpenbuffProvider,
): ProviderConfigFileInput {
  const apiKeyEnv = provider.apiKeyEnv?.trim()
  const base = {
    baseURL: provider.baseURL.trim(),
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    models: provider.models.map((model) => model.trim()).filter(Boolean),
  }
  return {
    providers: {
      [provider.id.trim()]:
        provider.type === 'openai-compatible'
          ? {
              ...base,
              type: provider.type,
              ...(provider.apis ? { apis: provider.apis } : {}),
              ...(provider.defaultApi ? { defaultApi: provider.defaultApi } : {}),
            }
          : { ...base, type: provider.type },
    },
  }
}

export function validateCustomOpenbuffProvider(
  provider: CustomOpenbuffProvider,
): {
  field: 'id' | 'baseURL' | 'apiKeyEnv' | 'models' | 'providerType' | 'api'
  message: string
} | null {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(provider.id.trim())) {
    return {
      field: 'id',
      message: 'Provider id must use letters, numbers, dashes, or underscores.',
    }
  }
  try {
    const url = new URL(provider.baseURL.trim())
    if (url.username || url.password || url.search || url.hash) {
      return { field: 'baseURL', message: 'Use a base URL without credentials, query parameters, or fragments.' }
    }
  } catch {
    return { field: 'baseURL', message: 'Enter a valid provider base URL.' }
  }
  const parsed = providerConfigFileSchema.safeParse(
    customProviderConfig(provider),
  )
  if (parsed.success) return null
  const issue = parsed.error.issues[0]
  const pathField = issue.path[2]
  return {
    field:
      pathField === 'apiKeyEnv'
        ? 'apiKeyEnv'
        : pathField === 'models'
          ? 'models'
          : pathField === 'type'
            ? 'providerType'
            : pathField === 'apis' || pathField === 'defaultApi'
              ? 'api'
              : 'baseURL',
    message: issue.message,
  }
}

export function clearAgentRouteOverride(
  config: ProviderConfigFileInput,
  agentId: string,
): void {
  delete config.agents?.[agentId]
  delete config.agentReasoningEfforts?.[agentId]
}

export function parseCustomOpenbuffProviderType(
  value: string,
): CustomOpenbuffProvider['type'] | null {
  const normalized = value.trim().toLowerCase()
  if (
    normalized === '1' ||
    normalized === 'openai' ||
    normalized === 'openai-compatible'
  ) {
    return 'openai-compatible'
  }
  if (
    normalized === '2' ||
    normalized === 'anthropic' ||
    normalized === 'anthropic-compatible' ||
    normalized === 'claude'
  ) {
    return 'anthropic-compatible'
  }
  return null
}

export function buildCustomProviderSetupDraft(provider: CustomOpenbuffProvider): ProviderSetupDraft {
  const validation = validateCustomOpenbuffProvider(provider)
  if (validation) throw new Error(validation.message)
  const providers = customProviderConfig(provider).providers!
  const draft = makeSetupDraft(`Custom provider ${provider.id.trim()}`, providers, providers)
  if (loadProviderConfigSync().config.providers[provider.id.trim()]) {
    draft.warnings.push(`Replaces '${provider.id.trim()}' if declared in the selected scope. Existing routes may be affected; use a different ID to keep both.`)
  }
  return draft
}

export function parseOpenbuffSetupArgs(args: string): { preset: ProviderPresetId; scope?: ProviderConfigEditScope } {
  const { parts, scope } = readProviderEditArgs(args)
  if (parts.length !== 1 || !Object.hasOwn(OPENBUFF_PROVIDER_PRESETS, parts[0])) throw new Error('Choose a valid provider preset; open /setup to list options.')
  return { preset: parts[0] as ProviderPresetId, scope }
}

export async function handleOpenbuffProviderCommand(args: string): Promise<{
  message: string
  connectCodex?: true
  setup?: ReturnType<typeof parseOpenbuffSetupArgs>
  edit?: { intent: ProviderEditIntent; scope?: ProviderConfigEditScope }
}> {
  const scoped = readProviderEditArgs(args.replace(/(?:^|\s)--(?:refresh|confirm)(?=\s|$)/g, ' '))
  const { parts, scope } = scoped
  const [command, ...rest] = parts
  const flags = args.trim().split(/\s+/).filter((token) => token === '--refresh' || token === '--confirm')
  if (flags.length && (command !== 'models' || rest.length !== 1 || scope || new Set(flags).size !== flags.length || !flags.includes('--refresh'))) {
    throw new Error('Use --refresh [--confirm] only when listing one provider catalog.')
  }
  const pending = (intent: ProviderEditIntent) => ({ message: '', edit: { intent, scope } })
  const scopedActions = command === 'add' || command === 'wizard' || command === 'remove' || command === 'account' || command === 'route' || (command === 'models' && rest[1] === 'add')
  if (scope && !scopedActions) throw new Error('--scope is only used for configuration edits.')
  if (!command || command === 'status' || command === 'info') {
    return { message: formatOpenbuffProviderStatus() }
  }

  if (command === 'add' || command === 'wizard') {
    if (rest.length === 0) {
      return {
        message:
          'Run `/provider` (or `/setup`) to open the provider picker — the typed setup wizard was retired.',
      }
    }
    return { message: '', setup: parseOpenbuffSetupArgs(rest.join(' ') + (scope ? ` --scope ${scope}` : '')) }
  }

  if (command === 'retry' && !rest.length) {
    notifyProviderRoutingChanged()
    return { message: 'Cleared session provider demotions. The next request can retry your configured routes.' }
  }

  if (command === 'remove') {
    const [providerId] = rest
    if (!providerId || rest.length !== 1) throw new Error('Usage: /provider remove <provider-id>')
    if (getChatGptOAuthStatus().connected && loadProviderConfigSync().config.providers[providerId]?.type === 'chatgpt-oauth') {
      // Removing a config entry does not remove subscription credentials.
      return pending({ title: `Remove provider '${providerId}'`, patch: [{ op: 'unset', path: ['providers', providerId] }], warnings: ['ChatGPT will remain connected. Existing routes that use this provider may stop working.'] })
    }
    return pending({ title: `Remove provider '${providerId}'`, patch: [{ op: 'unset', path: ['providers', providerId] }], warnings: ['Existing routes that use this provider may stop working.'] })
  }

  if (command === 'account') {
    const [action, provider, account, key, quotaGroup] = rest
    if (action !== 'set' || !provider || !account || !key || rest.length > 5 || !/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      return { message: 'Usage: /provider account set <provider> <account> <API_KEY_ENV> [quota-group]. Enter the environment variable name, never the key.' }
    }
    if (!/^[A-Za-z0-9_-]+$/.test(account) || (quotaGroup && !/^[A-Za-z0-9_-]+$/.test(quotaGroup))) throw new Error('Use letters, numbers, underscores or dashes for account and quota-group labels.')
    const loaded = loadProviderConfigSync()
    const config = loaded.config.providers[provider]
    if (!config || config.type === 'chatgpt-oauth') throw new Error('Choose an effective API provider, not an OAuth provider.')
    return pending({ title: `Set account ${provider}/${account}`, providerOwner: provider, patch: [{ op: 'set', path: ['providers', provider, 'accounts', account], value: { apiKeyEnv: key, ...(quotaGroup ? { quotaGroup } : {}) } }], warnings: [`${key} is ${getSystemProcessEnv()[key] ? 'available' : 'missing'} locally. No key value is written.`, 'Changing an existing account replaces its credential reference.'] })
  }

  if (command === 'route') {
    const [action, id, ...values] = rest
    if (action !== 'set' || !id || !values.length) {
      return { message: 'Usage: /provider route set <id> <provider/model[,api[,account]]> … (in order). Use ,,account for the default API. Then select route:<id> in /models.' }
    }
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Use letters, numbers, underscores or dashes for the route ID.')
    const providers = Object.keys(loadProviderConfigSync().config.providers).sort((a, b) => b.length - a.length)
    const candidates = values.map((value) => {
      const [route, api, account, ...extra] = value.split(',')
      const provider = providers.find((candidate) => route.startsWith(`${candidate}/`))
      const model = provider ? route.slice(provider.length + 1) : ''
      if (!provider || !model || extra.length || (api && api !== 'chat-completions' && api !== 'responses') || (account && !/^[A-Za-z0-9_-]+$/.test(account))) {
        throw new Error('Enter each ordered candidate as provider/model[,api[,account]].')
      }
      return { provider, model, ...(api ? { api } : {}), ...(account ? { account } : {}) }
    })
    return pending({ title: `Set named route ${id}`, patch: [{ op: 'set', path: ['routes', id], value: { candidates } }], models: [`route:${id}`], warnings: candidates.map(({ provider, model, api, account }) => `${provider}/${model} · ${api ?? 'default API'} · ${account ?? 'default account'}`) })
  }

  if (command === 'connect' && (rest[0] === 'codex' || rest[0] === 'chatgpt')) {
    return {
      message: 'Starting Codex/ChatGPT OAuth. Follow the banner instructions.',
      connectCodex: true,
    }
  }

  if (
    ['disconnect', 'logout'].includes(command) &&
    (rest[0] === 'codex' || rest[0] === 'chatgpt')
  ) {
    disconnectChatGptOAuth()
    notifyProviderRoutingChanged()
    return { message: 'Disconnected Codex/ChatGPT subscription credentials.' }
  }

  if (command === 'models') {
    const providerId = rest[0]
    if (!providerId) {
      return {
        message: [
          'Usage:',
          '- /provider models <provider-id>              — list cached discovered models',
          '- /provider models <provider-id> --refresh   — refresh from provider endpoint',
          '- /provider models <provider-id> add <model-id> — add a model to config',
        ].join('\n'),
      }
    }
    const loadedConfig = loadProviderConfigSync()
    const provider = loadedConfig.config.providers[providerId]
    if (!provider) {
      return {
        message: `Provider '${providerId}' is not configured. Run /provider add first.`,
      }
    }

    if (rest[1] === 'add') {
      // Strip provider prefix if user pasted a full routable ID like "ollama/llama3"
      // so we add "llama3" rather than "ollama/llama3" inside the provider models list.
      const prefix = `${providerId}/`
      const input = rest[2]
      const pastedRoute = input?.startsWith(prefix)
      let modelId = pastedRoute ? input.slice(prefix.length) : input
      if (modelId && pastedRoute && provider.type === 'openai-compatible') {
        const api = provider.apis?.find((api) => input.endsWith(`#${api}`))
        // An exact catalog match is a literal model ID, not a route selector.
        if (
          api &&
          !getCachedProviderModels(providerId, loadedConfig).some(
            ({ id }) => id === modelId,
          )
        ) {
          const baseRoute = input.slice(0, -api.length - 1)
          const alreadyConfigured = [input, baseRoute].some(
            (model) =>
              resolveConfiguredProviderModelMetadata({ model, loadedConfig })
                ?.providerId === providerId,
          )
          // Don't replace a configured alias with an identity mapping.
          if (alreadyConfigured) {
            return { message: `Model route '${input}' is already configured.` }
          }
          modelId = baseRoute.slice(prefix.length)
        }
      }
      if (!modelId) {
        return {
          message: 'Usage: /provider models <provider-id> add <model-id>',
        }
      }
      if (rest.length !== 3) throw new Error('Usage: /provider models <provider-id> add <model-id>')
      return pending(buildDiscoveredModelEdit({ providerId, providerModelId: modelId, model: routableModelId(providerId, modelId) }))
    }

    if (rest.length !== 1) throw new Error('Usage: /provider models <provider-id> [--refresh [--confirm]]')
    if (flags.includes('--refresh')) {
      const discoveryConfig = getProviderDiscoveryConfig(providerId, provider)
      if (!discoveryConfig) {
        return {
          message: `Provider '${providerId}' does not support live model discovery. Add a 'discovery' field to its config in openbuff.json.`,
        }
      }
      const endpoint = new URL(discoveryConfig.endpoint ?? (provider.type === 'chatgpt-oauth' ? '' : provider.baseURL))
      if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
        return { message: 'Catalog verification refused: use an endpoint without credentials, query parameters, or fragments.' }
      }
      if (!flags.includes('--confirm')) {
        return { message: `Catalog request to ${endpoint.origin} only; it may send the provider's configured default credential. No prompt or project data is sent, and inference is not verified. Add --confirm to run it.` }
      }
      try {
        const result = await discoverProviderModels({
          providerId,
          loadedConfig,
          fetch: globalThis.fetch as ModelDiscoveryFetch,
        })
        return { message: `${formatDiscoveredModels(providerId, result, loadedConfig)}\nCatalog only (${result.partial ? 'partial' : 'complete'}); inference unverified.` }
      } catch {
        return { message: `Catalog request failed for '${providerId}'. Inference remains unverified.` }
      }
    }

    // Show cached discovered models
    const cache = readModelDiscoveryCache()
    const cachedResult = cache[providerId]
    const discoveryConfig = getProviderDiscoveryConfig(providerId, provider)
    if (!cachedResult) {
      const hint = discoveryConfig
        ? `Run /provider models ${providerId} --refresh to discover available models, then /provider models ${providerId} add <model-id> to add one to config.`
        : `Provider '${providerId}' does not support live model discovery.`
      return {
        message: `No cached discovered models for '${providerId}'. ${hint}`,
      }
    }
    return {
      message: formatDiscoveredModels(providerId, cachedResult, loadedConfig),
    }
  }

  return {
    message: [
      formatOpenbuffProviderStatus(),
      '',
      'Commands:',
      '- /provider status',
      '- /provider add',
      '- /provider add <preset>',
      '- /provider remove <provider-id>',
      '- /provider models <provider-id> [--refresh]',
      '- /provider models <provider-id> add <model-id>',
      '- /provider connect codex',
      '- /provider account set <provider> <account> <API_KEY_ENV> [quota-group]',
      '- /provider route set <id> <provider/model[,api[,account]]> …',
      '- /provider disconnect codex',
      '- /provider retry',
    ].join('\n'),
  }
}

export function inspectOpenbuffRouteReadiness(
  model: string,
  loadedConfig = loadProviderConfigSync(),
  dependencies: { env?: NodeJS.ProcessEnv; oauthConnected?: () => boolean } = {},
): { candidates: Array<{ ready: boolean; label: string; account?: string; providerId?: string; providerModel?: string }> } {
  try {
    const plan = resolveProviderRoutePlan({ model, loadedConfig })
    const env = dependencies.env ?? getSystemProcessEnv()
    return {
      candidates: plan.candidates.map((candidate, index) => {
        const args = { model: candidate.model, target: candidate.target, loadedConfig }
        const metadata = resolveConfiguredProviderModelMetadata(args)
        const account = candidate.target?.account
        const label = `${index + 1}. ${candidate.model}${account ? ` (${account})` : ''}`
        if (!metadata) return { ready: false, label: `${label}: unmapped or denied`, account }
        const info = { account, providerId: metadata.providerId, providerModel: metadata.providerModel }
        if (metadata.provider.type === 'chatgpt-oauth') {
          const ready = (dependencies.oauthConnected ?? (() => getChatGptOAuthStatus().connected))()
          return { ...info, ready, label: `${label}: Codex/ChatGPT ${ready ? 'connected' : 'not connected'}` }
        }
        try {
          const ready = Boolean(resolveConfiguredProviderModel({ ...args, env }))
          return { ...info, ready, label: `${label}: ${ready ? 'locally ready' : 'unavailable'}` }
        } catch {
          const configured = account && 'accounts' in metadata.provider ? metadata.provider.accounts?.[account] : undefined
          const key = configured ? configured.apiKeyEnv : metadata.provider.apiKeyEnv
          return { ...info, ready: false, label: `${label}: ${key ? `${key} missing` : 'credential unavailable'}` }
        }
      }),
    }
  } catch {
    return { candidates: [] }
  }
}

export function getOpenbuffProviderReadiness(params: {
  agent: AgentDefinition | string
  agentMode: AgentMode
  /** An explicit run primary must be checked instead of the configured default route. */
  model?: string
}, dependencies: { load?: typeof loadProviderConfigSync; env?: NodeJS.ProcessEnv; oauthConnected?: () => boolean } = {}): { ok: true } | { ok: false; message: string } {
  const loadedConfig = (dependencies.load ?? loadProviderConfigSync)({ env: dependencies.env })
  if (loadedConfig.diagnostics?.length) {
    const details = loadedConfig.diagnostics
      .map(({ filePath }) => `- ${filePath}`)
      .join('\n')
    return {
      ok: false,
      message: `Openbuff provider configuration is invalid. Fix the configuration before running an agent:\n${details}`,
    }
  }
  if (
    loadedConfig.sourceFilePaths.length === 0 &&
    Object.keys(loadedConfig.config.providers).length === 0
  ) {
    return {
      ok: false,
      message:
        'Openbuff provider is not configured. Run `/setup opencode-go`, `/setup openai`, `/setup anthropic`, `/setup openrouter`, `/setup ollama`, or `/provider` for details.',
    }
  }

  const agentId = asAgentId(params.agent, params.agentMode)
  const fallbackModel = asAgentModel(params.agent)

  const requestedModel = params.model ?? resolveConfiguredAgentModel({ agentId, model: fallbackModel, loadedConfig })
  const { candidates } = inspectOpenbuffRouteReadiness(requestedModel, loadedConfig, dependencies)
  // A credential failure on a mapped primary can fall back. A route that
  // was never mapped or was withheld by configuration is not an eligible
  // explicit selection just because an unrelated legacy backup is present.
  if (candidates[0]?.providerId && candidates.some(({ ready }) => ready)) return { ok: true }
  if (!candidates[0]?.providerId) {
    return { ok: false, message: `Openbuff could not route ${agentId} to model '${requestedModel}': unmapped or denied. Open /models to choose an eligible route.` }
  }
  return { ok: false, message: `No eligible model candidate is locally ready for ${agentId}.\n${candidates.map(({ label }) => label).join('\n')}\nOpen /setup or /models to update credentials or routing.` }
}
