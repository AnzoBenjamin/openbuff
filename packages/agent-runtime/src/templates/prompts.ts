import { toolNames } from '@codebuff/common/tools/constants'
import { removedToolNames } from '@codebuff/common/tools/metadata'
import { coerceToObject } from '@codebuff/common/tools/params/utils'
import {
  agentHandoffSchema,
  spawnAgentTypeSelectors,
} from '@codebuff/common/tools/params/tool/spawn-agents'
import { buildArray } from '@codebuff/common/util/array'
import { schemaToJsonStr } from '@codebuff/common/util/zod-schema'
import { coerceJsonSchemaMember } from '@codebuff/common/templates/agent-validation'
import { asSchema } from 'ai'
import { z } from 'zod/v4'

import { getAgentTemplate } from './agent-registry'
import { isContextPrunerAgentId } from '../util/context-pruner-identity'
import { getWriterCeiling } from '../util/writer-scope'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { AgentRuntimeDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ParamsExcluding } from '@codebuff/common/types/function-params'
import type { AgentTemplateType } from '@codebuff/common/types/session-state'
import type { ToolSet } from 'ai'

/**
 * Injected resolver for a child's declared context window, threaded through
 * `AgentRuntimeDeps`. Synchronous and may return `undefined`, so callers must
 * never await it and must stay byte-identical when it is absent.
 */
export type ResolveModelContextWindow = NonNullable<
  AgentRuntimeDeps['resolveModelContextWindow']
>

function ensureJsonSchemaCompatible(schema: z.ZodType, agentType: string): z.ZodType {
  try {
    z.toJSONSchema(schema, { io: 'input' })
    return schema
  } catch (error) {
    throw new Error(`Cannot publish spawn input schema for agent ${agentType}`, {
      cause: error,
    })
  }
}

/**
 * Gets the short agent name from a fully qualified agent ID.
 * E.g., 'codebuff/file-picker@1.0.0' -> 'file-picker'
 */
export function getAgentShortName(agentType: AgentTemplateType): string {
  const withoutVersion = agentType.split('@')[0]
  const parts = withoutVersion.split('/')
  return parts[parts.length - 1]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function promptNamesParamKey(prompt: string, key: string): boolean {
  if (!prompt || !key) return false
  if (prompt.includes('`' + key + '`')) return true
  if (prompt.includes('params.' + key)) return true
  // Identifier form only: object/JSON key (`command:` or `"searchQueries":`),
  // never a bare English word such as "manager" or "directories".
  return new RegExp('\\b' + escapeRegExp(key) + '[\'"]?\\s*:').test(prompt)
}

/**
 * Required keys from a child's `inputSchema.params`.
 * Runtime templates store Zod (`z.toJSONSchema(..., { io: 'input' })`);
 * agent definitions use JSON Schema with a `required` array.
 */
export function getRequiredAgentParamKeys(paramsSchema: unknown): string[] {
  if (!paramsSchema) return []

  let jsonSchema: unknown = paramsSchema
  if (paramsSchema instanceof z.ZodType) {
    try {
      jsonSchema = z.toJSONSchema(paramsSchema, { io: 'input' })
    } catch {
      return []
    }
  }

  if (!jsonSchema || typeof jsonSchema !== 'object') return []
  const required = (jsonSchema as { required?: unknown }).required
  if (!Array.isArray(required)) return []
  return required.filter((key): key is string => typeof key === 'string')
}

const REPAIR_EDITOR_HANDOFF_HINT =
  'Requires a versioned `handoff` with schemaVersion 1, taskId, objective, at least one finding, and explicit permissions.'

function formatRequiredSpawnContractHint(
  agentType: AgentTemplateType,
  agentTemplate: AgentTemplate,
): string {
  const shortName =
    getAgentShortName(agentType) || getAgentShortName(agentTemplate.id)
  const prompt = agentTemplate.spawnerPrompt ?? ''

  if (shortName === 'repair-editor') {
    return promptNamesParamKey(prompt, 'handoff')
      ? ''
      : REPAIR_EDITOR_HANDOFF_HINT
  }

  const missing = getRequiredAgentParamKeys(
    agentTemplate.inputSchema?.params,
  ).filter((key) => !promptNamesParamKey(prompt, key))
  if (missing.length === 0) return ''
  return `Required params: ${missing.map((key) => '`' + key + '`').join(', ')}.`
}

/**
 * Upper bound on the optional-params summary (before the ` Optional params: `
 * wrapper) so one exotic schema cannot bloat the compact catalog line.
 */
const OPTIONAL_PARAMS_SUMMARY_MAX_LENGTH = 240

/**
 * One-key summary of an optional param: enum values inline when present
 * (`depth (enum: "shallow"|"deep")`), otherwise the schema type name
 * (`outputSchemaHint (string)`). Enum values are JSON.stringify'd so string
 * values stay quoted and non-string values render readably.
 */
function formatOptionalParamSummary(
  memberSchema: unknown,
  key: string,
): string {
  if (!memberSchema || typeof memberSchema !== 'object') return key
  const { type, enum: enumValues } = memberSchema as {
    type?: unknown
    enum?: unknown
  }
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    return `${key} (enum: ${enumValues
      .map((value) => JSON.stringify(value))
      .join('|')})`
  }
  if (typeof type === 'string') return `${key} (${type})`
  return key
}

/**
 * Compact hint for a child's OPTIONAL `inputSchema.params` members that the
 * spawnerPrompt does not already name (e.g. thinker's `depth` enum), so the
 * parent stops guessing param shapes and burning a failed spawn + retry.
 * Additive to and separate from the required-params hint. Mirrors
 * getRequiredAgentParamKeys' dual handling: runtime templates store zod
 * (`z.toJSONSchema(..., { io: 'input' })`), agent definitions use plain
 * JSON-Schema objects. Any conversion failure yields '' so catalog rendering
 * can never throw.
 */
function formatOptionalParamsHint(agentTemplate: AgentTemplate): string {
  const prompt = agentTemplate.spawnerPrompt ?? ''
  const paramsSchema = agentTemplate.inputSchema?.params
  if (!paramsSchema) return ''

  let jsonSchema: unknown = paramsSchema
  if (paramsSchema instanceof z.ZodType) {
    try {
      jsonSchema = z.toJSONSchema(paramsSchema, { io: 'input' })
    } catch {
      return ''
    }
  }
  if (!jsonSchema || typeof jsonSchema !== 'object') return ''
  const properties = (jsonSchema as { properties?: unknown }).properties
  if (!properties || typeof properties !== 'object') return ''

  const required = new Set(getRequiredAgentParamKeys(paramsSchema))
  const optionalSummaries = Object.keys(properties)
    .filter((key) => !required.has(key) && !promptNamesParamKey(prompt, key))
    .map((key) =>
      formatOptionalParamSummary(
        (properties as Record<string, unknown>)[key],
        key,
      ),
    )
  if (optionalSummaries.length === 0) return ''

  const summary = optionalSummaries.join(', ')
  const bounded =
    summary.length > OPTIONAL_PARAMS_SUMMARY_MAX_LENGTH
      ? `${summary.slice(0, OPTIONAL_PARAMS_SUMMARY_MAX_LENGTH - 1)}…`
      : summary
  return ` Optional params: ${bounded}.`
}

/** Compact token rendering for catalog lines: `200_000` -> `200k`. */
function formatContextWindowTokens(tokens: number): string {
  return tokens >= 1_000
    ? `${Math.round(tokens / 1000)}k`
    : `${Math.round(tokens)}`
}

/**
 * Compact catalog line for the "You can spawn the following agents" addendum.
 * Appends a one-line required-params/handoff hint when the child's contract
 * is not already named in `spawnerPrompt`, plus a one-line optional-params
 * hint for optional params the prompt does not name (so the parent stops
 * guessing param shapes), then the child's context window as
 * ` [context ~200k]` when the caller resolved one, so the parent can size
 * delegated work. An unknown window appends nothing, keeping the catalog
 * byte-identical for callers that inject no resolver.
 */
export function formatCompactAgentCatalogLine(
  agentType: AgentTemplateType,
  agentTemplate: AgentTemplate | null | undefined,
  contextWindowTokens?: number,
): string {
  const windowSuffix =
    typeof contextWindowTokens === 'number' &&
    Number.isFinite(contextWindowTokens) &&
    contextWindowTokens > 0
      ? ` [context ~${formatContextWindowTokens(contextWindowTokens)}]`
      : ''
  if (!agentTemplate) return `- ${agentType}${windowSuffix}`

  const prompt = agentTemplate.spawnerPrompt
  const hint = formatRequiredSpawnContractHint(agentType, agentTemplate)
  const optionalHint = formatOptionalParamsHint(agentTemplate)
  const base = prompt
    ? hint
      ? `- ${agentType}: ${prompt} ${hint}`
      : `- ${agentType}: ${prompt}`
    : hint
      ? `- ${agentType}: ${hint}`
      : `- ${agentType}`
  return `${base}${optionalHint}${windowSuffix}`
}

/**
 * Converts an agent ID into the provider-facing tool name used for direct
 * subagent calls. Agent IDs remain hyphenated; tool names use underscores.
 */
export function getAgentToolName(agentType: AgentTemplateType): string {
  return getAgentShortName(agentType).replace(/-/g, '_')
}

/** Runtime-internal agents stay declared for programmatic permission checks,
 * but must never be advertised as model-callable capabilities. */
export function getModelVisibleSpawnableAgents(
  spawnableAgents: AgentTemplateType[],
): AgentTemplateType[] {
  return spawnableAgents.filter((agentType) => !isContextPrunerAgentId(agentType))
}

const PATCH_COMPAT_ALIASES = new Set(['apply_patch', 'apply_smart_patch'])
export function isPatchCompatibilityAlias(toolName: string): boolean {
  return PATCH_COMPAT_ALIASES.has(toolName)
}

const reservedSpawnAliases = new Set<string>([...toolNames, ...removedToolNames])

const spawnSelectorOmissionMessages = {
  ambiguous_alias: 'More than one declared agent has this normalized alias.',
  reserved_alias: 'The alias is reserved for a built-in or compatibility tool.',
  invalid_alias: 'The alias is not a valid provider tool name.',
  unresolved_target: 'The declared agent does not exist or could not be loaded.',
  internal_only: 'The agent is available only to the runtime with a compaction permit.',
} as const

export type SpawnSelectorOmission = keyof typeof spawnSelectorOmissionMessages

export function spawnSelectorOmissionDiagnostic(reason: SpawnSelectorOmission) {
  return {
    reason,
    errorCode: reason === 'unresolved_target' ? 'spawn_unavailable' : 'spawn_not_allowed',
    errorMessage: spawnSelectorOmissionMessages[reason],
  }
}

export type ModelSpawnTarget = {
  agentType: AgentTemplateType
  agentTemplate: AgentTemplate
  toolName: string
}

export type ModelSpawnCatalog = {
  targets: readonly ModelSpawnTarget[]
  bySelector: ReadonlyMap<string, ModelSpawnTarget>
  directAliases: ReadonlyMap<string, ModelSpawnTarget>
  omittedSelectors: ReadonlyMap<string, SpawnSelectorOmission>
}

// Bound to the exact provider ToolSet, not serialized or borrowed from a parent.
const modelSpawnCatalogs = new WeakMap<ToolSet, ModelSpawnCatalog>()
export function bindModelSpawnCatalog(tools: ToolSet, catalog: ModelSpawnCatalog): void {
  modelSpawnCatalogs.set(tools, catalog)
}
export function getModelSpawnCatalog(tools: ToolSet): ModelSpawnCatalog | undefined {
  return modelSpawnCatalogs.get(tools)
}

export function getPublishedDirectSpawnTarget(
  tools: ToolSet,
  catalog: ModelSpawnCatalog | undefined,
  name: string,
): ModelSpawnTarget | undefined {
  return tools && Object.hasOwn(tools, name) ? catalog?.directAliases.get(name) : undefined
}

/** An unbound legacy ToolSet may still publish a narrowed selector enum. */
export function getPublishedGenericSpawnSelectors(tools: ToolSet): ReadonlySet<string> | undefined {
  if (!Object.hasOwn(tools, 'spawn_agents')) return
  try {
    const schema = asSchema(tools.spawn_agents.inputSchema).jsonSchema as {
      properties?: { agents?: { items?: { properties?: { agent_type?: { enum?: unknown; const?: unknown } } } } }
    }
    const selector = schema.properties?.agents?.items?.properties?.agent_type
    if (Array.isArray(selector?.enum)) {
      return new Set(selector.enum.filter((name): name is string => typeof name === 'string'))
    }
    if (typeof selector?.const === 'string') return new Set([selector.const])
    // Older generic schemas use an unconstrained string; the declared map
    // still provides the ceiling in that case.
  } catch {
    return new Set()
  }
  return undefined
}

export function modelToolNamesWithSpawnCatalog(
  names: readonly string[],
  catalog: ModelSpawnCatalog,
): string[] {
  return names.filter((name) => name !== 'spawn_agent_inline' &&
    (name !== 'spawn_agents' || catalog.targets.length > 0))
}

type ResolveModelSpawnCatalogParams = {
  spawnableAgents: readonly AgentTemplateType[]
  spawnableAgentToolMode?: AgentTemplate['spawnableAgentToolMode']
  agentTemplates: Record<string, AgentTemplate>
  agentTemplate?: AgentTemplate
} & ParamsExcluding<typeof getAgentTemplate, 'agentId' | 'localAgentTemplates'>

export async function resolveModelSpawnCatalog(
  params: ResolveModelSpawnCatalogParams,
): Promise<ModelSpawnCatalog> {
  const { agentTemplates, logger } = params
  const declared = new Map<string, string[]>()
  const omittedSelectors = new Map<string, SpawnSelectorOmission>()
  const targets: ModelSpawnTarget[] = []
  const omit = (reason: SpawnSelectorOmission, toolName: string, agentTypes: string[]) => {
    for (const selector of spawnAgentTypeSelectors(agentTypes)) {
      omittedSelectors.set(selector, reason)
    }
    logger.warn({ reason, toolName, agentTypes }, 'Omitted spawn selector from the model catalog')
  }
  // Model admission is declared-only, even for legacy programmatic roots.
  // Scoped writers cannot publish a direct delegation alias in place of a
  // withheld spawn_agents tool.
  for (const agentType of new Set(params.agentTemplate && getWriterCeiling(params.agentTemplate)
    ? [] : params.spawnableAgents)) {
    const toolName = getAgentToolName(agentType)
    const group = declared.get(toolName) ?? []
    group.push(agentType)
    declared.set(toolName, group)
  }
  for (const [toolName, agentTypes] of declared) {
    if (agentTypes.every(isContextPrunerAgentId)) {
      omit('internal_only', toolName, agentTypes)
      continue
    }
    if (reservedSpawnAliases.has(toolName) || Object.hasOwn(Object.prototype, toolName)) {
      omit('reserved_alias', toolName, agentTypes)
      continue
    }
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(toolName)) {
      omit('invalid_alias', toolName, agentTypes)
      continue
    }
    if (agentTypes.length !== 1) {
      omit('ambiguous_alias', toolName, agentTypes)
      continue
    }
    const [agentType] = agentTypes
    let agentTemplate: AgentTemplate | null = null
    try {
      agentTemplate = await getAgentTemplate({
        ...params,
        agentId: agentType,
        localAgentTemplates: agentTemplates,
      })
    } catch {
      // A failed resolution is unavailable, not a promise to attempt a spawn.
    }
    if (!agentTemplate) {
      omit('unresolved_target', toolName, agentTypes)
      continue
    }
    if (isContextPrunerAgentId(agentTemplate.id)) {
      omit('internal_only', toolName, agentTypes)
      continue
    }
    targets.push({ agentType, agentTemplate, toolName })
  }
  const bySelector = new Map<string, ModelSpawnTarget>()
  const directAliases = new Map<string, ModelSpawnTarget>()
  for (const target of targets) {
    for (const selector of spawnAgentTypeSelectors([target.agentType])) bySelector.set(selector, target)
    if (params.spawnableAgentToolMode !== 'generic') directAliases.set(target.toolName, target)
  }
  return { targets, bySelector, directAliases, omittedSelectors }
}

export function buildAgentToolInputSchema(
  agentTemplate: AgentTemplate,
): z.ZodType {
  const { inputSchema } = agentTemplate

  // Build schema with prompt and params as top-level fields (consistent with spawn_agents)
  // Preserve the original optionality from the inputSchema
  let schemaFields: Record<string, z.ZodType> = {}

  if (inputSchema?.prompt) {
    // Defensive: a template that crossed a JSON boundary (bundled agents,
    // parent→child bridge) can still carry a plain JSON-Schema object here;
    // asSchema would route it to the zod-v3 converter and crash, so coerce
    // before wrapping.
    schemaFields.prompt = coerceJsonSchemaMember(
      inputSchema.prompt,
    ) as z.ZodType
  }

  if (inputSchema?.params) {
    // Same JSON-boundary hazard as `prompt` above: the inner schema must be
    // zod before z.preprocess wraps it.
    schemaFields.params = z.preprocess(
      coerceToObject,
      coerceJsonSchemaMember(inputSchema.params) as z.ZodType,
    )
  }

  schemaFields.handoff = agentHandoffSchema
    .optional()
    .describe(
      'Optional structured handoff payload. Purely additive — children that do not consume `handoff` continue to receive `prompt` and `params` as before.',
    )
  schemaFields.background = z
    .boolean()
    .optional()
    .describe('Launch the agent as a background job when true.')

  return z
    .object(schemaFields)
    .describe(
      agentTemplate.spawnerPrompt ||
        `Spawn the ${agentTemplate.displayName} agent`,
    )
}

/** Exact child-specific portion of a generic spawn entry, rendered from the
 * same input schemas used for direct agent tools. The shared `agent_type`,
 * `handoff`, and `background` fields are already described by spawn_agents. */
export function formatGenericAgentInputContract(
  agentType: AgentTemplateType,
  agentTemplate: AgentTemplate,
): string {
  const fields: Record<string, z.ZodType> = {}
  if (agentTemplate.inputSchema?.prompt) {
    fields.prompt = coerceJsonSchemaMember(agentTemplate.inputSchema.prompt) as z.ZodType
  }
  if (agentTemplate.inputSchema?.params) {
    fields.params = coerceJsonSchemaMember(agentTemplate.inputSchema.params) as z.ZodType
  }
  try {
    const schema = z.toJSONSchema(z.object(fields), { io: 'input' })
    delete schema.$schema
    return `Spawn input for ${agentType} (native JSON; merge these fields into the agent entry): ${JSON.stringify(schema)}`
  } catch (error) {
    throw new Error(`Cannot publish spawn input schema for agent ${agentType}`, { cause: error })
  }
}

/**
 * Builds AI SDK tool definitions for spawnable agents.
 * These tools allow the model to call agents directly as tool calls.
 */
export async function buildAgentToolSet(
  params: ResolveModelSpawnCatalogParams & { modelSpawnCatalog?: ModelSpawnCatalog },
): Promise<ToolSet> {
  const catalog = params.modelSpawnCatalog ?? await resolveModelSpawnCatalog(params)
  const toolSet: ToolSet = Object.create(null)
  for (const [toolName, { agentType, agentTemplate }] of catalog.directAliases) {
    const inputSchema = ensureJsonSchemaCompatible(
      buildAgentToolInputSchema(agentTemplate),
      agentType,
    )

    // Use the same structure as other tools in toolParams
    toolSet[toolName] = {
      description:
        agentTemplate.spawnerPrompt ||
        `Spawn the ${agentTemplate.displayName} agent`,
      inputSchema,
    }
  }

  bindModelSpawnCatalog(toolSet, catalog)
  return toolSet
}

/**
 * Builds the description of a single agent for the system prompt.
 */
function buildSingleAgentDescription(
  agentType: AgentTemplateType,
  agentTemplate: AgentTemplate,
  contextWindowTokens: number | undefined,
  directToolName: string | undefined,
): string {
  const { inputSchema } = agentTemplate
  const inputSchemaStr = inputSchema
    ? [
        `prompt: ${schemaToJsonStr(inputSchema.prompt)}`,
        `params: ${schemaToJsonStr(inputSchema.params)}`,
      ].join('\n')
    : ['prompt: None', 'params: None'].join('\n')

  return buildArray(
    formatCompactAgentCatalogLine(
      agentType,
      agentTemplate,
      contextWindowTokens,
    ),
    agentTemplate.includeMessageHistory &&
      'This agent can see the current message history.',
    agentTemplate.inheritParentSystemPrompt &&
      "This agent inherits the parent's system prompt for prompt caching.",
    inputSchemaStr,
    directToolName ? `Direct tool: \`${directToolName}\`.` : formatGenericAgentInputContract(agentType, agentTemplate),
  ).join('\n')
}

/**
 * Builds the full spawnable agents specification for subagent instructions.
 * This is used when inheritSystemPrompt is true to tell subagents which agents they can spawn.
 */
export function buildFullSpawnableAgentsSpec(params: {
  targets: readonly ModelSpawnTarget[]
  useGenericTool: boolean
  resolveModelContextWindow?: ResolveModelContextWindow
}): string {
  const agentsDescription = params.targets.map(({ agentType, agentTemplate, toolName }) =>
    buildSingleAgentDescription(agentType, agentTemplate, params.resolveModelContextWindow?.({
      agentId: agentTemplate.id,
      model: agentTemplate.model,
    }), params.useGenericTool ? undefined : toolName),
  ).join('\n\n')
  const route = params.useGenericTool ? ' using the spawn_agents tool' : ' using the listed direct tools'
  return `You are a subagent that can only spawn the following agents${route}:\n\n${agentsDescription}`
}
