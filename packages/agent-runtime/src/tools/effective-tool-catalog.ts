import { toolParams } from '@codebuff/common/tools/list'
import { removedToolNames } from '@codebuff/common/tools/metadata'
import { isPlanModeRefusedTool } from '@codebuff/common/tools/plan-mode-policy'

import { getModelSpawnCatalog, isPatchCompatibilityAlias } from '../templates/prompts'
import {
  getEffectiveAgentToolNames,
  PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS,
} from '../util/agent-tool-names'
import { BASE2_TIER_TOOL_NAMES, type UnlockedToolTier } from '../util/base2-tool-tiers'
import { getWriterCeiling, isScopedWriterTool } from '../util/writer-scope'
import { getAvailableToolTiers } from './handlers/tool/base2-tool-disclosure'
import { getAdvertisedExternalToolDefinitions } from './prompts'

import type { AgentTemplate } from '@codebuff/common/types/agent-template'
import type { ToolSet } from 'ai'

type HostRequirement =
  | 'interactive elicitation'
  | 'interactive presentation'
  | 'native PLAN enforcement'
  | 'external host binding'
type ToolCapability = {
  name: string
  canonicalName: string
  /** Present only if the tool is in the prepared provider schema. */
  wireName?: string
  agentType?: string
  /** An independent grant to the generator, not an alternative wire alias. */
  generator?: true
} & (
  | { status: 'callable'; reason: 'prepared_schema' }
  | { status: 'loadable'; reason: 'locked_tier'; tier: UnlockedToolTier }
  | { status: 'generator_only'; reason: 'generator_grant' }
  | { status: 'requires_host'; reason: HostRequirement }
  | { status: 'unavailable'; reason: 'actor_or_mode' | 'not_published' | 'compatibility_only' }
)

/** Observational only. Neither a published schema nor a generator grant proves
 * that a particular call has approval, a working backend, or a valid input. */
export function projectEffectiveToolCatalog(agent: AgentTemplate, tools: ToolSet) {
  const wireNames = Object.keys(tools)
  const spawn = getModelSpawnCatalog(tools)
  const external = getAdvertisedExternalToolDefinitions(tools) ?? {}
  const planOnly = agent.programmaticConfig?.planOnly === true
  const writer = getWriterCeiling(agent)
  const withheld = (name: string) =>
    (planOnly && (isPlanModeRefusedTool(name) || Object.hasOwn(external, name))) ||
    (writer !== undefined && !isScopedWriterTool(name))
  // Valid templates (including prompt-only and older bundled agents) can
  // omit this list. Absence never implies an additional generator grant.
  const programmaticToolNames = agent.programmaticToolNames ?? []
  const grants = new Set(agent.handleSteps ? [
    ...programmaticToolNames,
    ...PROGRAMMATIC_CONTEXT_MANAGEMENT_TOOLS,
  ] : [])
  const entries: ToolCapability[] = []
  const resolvedNames = new Set(wireNames)
  for (const wireName of wireNames) {
    const target = spawn?.directAliases.get(wireName)
    const isExternal = Object.hasOwn(external, wireName)
    const identity = isExternal ? external[wireName]?.identity : undefined
    const canonicalName = target ? 'spawn_agents' : identity?.kind === 'mcp'
      ? `${identity.serverName}/${identity.toolName}`
      : identity?.toolName ?? wireName
    resolvedNames.add(canonicalName)
    const denied = withheld(wireName)
    const entry = {
      name: wireName, canonicalName, wireName,
      ...(target && { agentType: target.agentType }),
      ...(!target && !denied && (grants.has(wireName) || grants.has(canonicalName)) && { generator: true as const }),
    }
    const hostRequirement: HostRequirement | undefined = isExternal ? 'external host binding'
      : wireName === 'ask_user' ? 'interactive elicitation'
      : wireName === 'render_ui' ? 'interactive presentation'
      : planOnly && wireName === 'run_terminal_command' ? 'native PLAN enforcement'
      : undefined
    entries.push(denied ? { ...entry, status: 'unavailable', reason: 'actor_or_mode' }
      : hostRequirement ? { ...entry, status: 'requires_host', reason: hostRequirement }
      : { ...entry, status: 'callable', reason: 'prepared_schema' })
  }

  const canLoad = Object.hasOwn(tools, 'tool_load') && !withheld('tool_load')
  const loadable = new Map<string, UnlockedToolTier>()
  const tiers = canLoad ? getAvailableToolTiers(agent) : null
  for (const { tier, tools: tierTools } of tiers ?? []) {
    const nextNames = new Set(getEffectiveAgentToolNames(agent, { unlockedToolTiers: [tier] }))
    for (const name of tierTools) {
      if (nextNames.has(name) && !withheld(name)) loadable.set(name, tier)
    }
  }
  const tierNames = new Set<string>(tiers ? Object.values(BASE2_TIER_TOOL_NAMES).flat() : [])
  const candidates = new Set([
    ...agent.toolNames,
    ...programmaticToolNames,
    ...grants,
    ...tierNames,
  ])
  // A legacy patch spelling can get rewritten to edit_transaction by the
  // existing compatibility parser. It is not a second advertised schema.
  if (Object.hasOwn(tools, 'edit_transaction')) {
    for (const name of removedToolNames) if (isPatchCompatibilityAlias(name)) candidates.add(name)
  }
  let unknownCount = 0
  for (const name of candidates) {
    if (resolvedNames.has(name)) continue
    const patchAlias = isPatchCompatibilityAlias(name)
    const registered = Object.hasOwn(toolParams, name)
    if (!registered && !removedToolNames.some((removed) => removed === name)) {
      // A declared external selector without a prepared descriptor is not
      // evidence of availability. Do not probe it or echo its raw value.
      unknownCount++
      continue
    }
    const canonicalName = patchAlias ? 'edit_transaction' : name
    const entry = { name, canonicalName }
    const tier = loadable.get(name)
    if (!withheld(canonicalName) && tier) {
      entries.push({ ...entry, status: 'loadable', reason: 'locked_tier', tier,
        ...(grants.has(name) && { generator: true as const }) })
    } else if (!withheld(canonicalName) && registered && grants.has(name)) {
      entries.push({ ...entry, status: 'generator_only', reason: 'generator_grant', generator: true })
    } else {
      const reason = withheld(canonicalName) || (tierNames.has(name) && !agent.toolNames.includes(name))
        ? 'actor_or_mode'
        : patchAlias && Object.hasOwn(tools, canonicalName) ? 'compatibility_only' : 'not_published'
      entries.push({ ...entry, status: 'unavailable', reason })
    }
  }
  return { wireNames, entries, unknownCount }
}

function aliasText(name: string): string {
  // Canonical external names can contain characters that were encoded away
  // in the wire alias. Never let one masquerade as another help line or tag.
  return name.replace(/[\p{Cc}\p{Cf}<>]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)
}

export function formatEffectiveToolHelp(catalog: ReturnType<typeof projectEffectiveToolCatalog>): string | undefined {
  const { wireNames, entries, unknownCount } = catalog
  if (!entries.length && !unknownCount) return
  const lines = [`Prepared model tools: ${wireNames.join(', ') || 'none'}`]
  const aliases = entries.filter(({ wireName, canonicalName }) => wireName && wireName !== canonicalName)
  if (aliases.length) lines.push(`Published aliases: ${aliases.map(({ name, canonicalName, agentType }) =>
    `${name} → ${aliasText(canonicalName)}${agentType ? ` (${aliasText(agentType)})` : ''}`).join(', ')}`)
  const loadable = new Map<UnlockedToolTier, string[]>()
  for (const entry of entries) {
    if (entry.status !== 'loadable') continue
    const names = loadable.get(entry.tier) ?? []
    names.push(entry.name)
    loadable.set(entry.tier, names)
  }
  for (const [tier, names] of loadable) lines.push(`Loadable via tool_load (${tier}): ${names.join(', ')}`)
  const generatorOnly = entries.filter(({ status }) => status === 'generator_only')
  if (generatorOnly.length) lines.push(`Generator only: ${generatorOnly.map(({ name }) => name).join(', ')}`)
  const hostRequired = entries.filter(({ status }) => status === 'requires_host')
  if (hostRequired.length) lines.push(`Requires host: ${hostRequired.map(({ name, reason }) => `${name} (${reason})`).join(', ')}`)
  const blocked = entries.filter(({ reason }) => reason === 'actor_or_mode')
  if (blocked.length) lines.push(`Unavailable (actor or mode): ${blocked.map(({ name }) => name).join(', ')}`)
  const absent = entries.filter(({ reason }) => reason === 'not_published')
  if (absent.length) lines.push(`Unavailable (no published schema): ${absent.map(({ name }) => name).join(', ')}`)
  const legacy = entries.filter(({ reason }) => reason === 'compatibility_only')
  if (legacy.length) lines.push(`Compatibility only (not published): ${legacy.map(({name, canonicalName}) => `${name} → ${canonicalName}`).join(', ')}`)
  if (unknownCount) lines.push(`Unknown (no prepared definition): ${unknownCount}`)
  return `${lines.join('\n')}\nTool publication does not guarantee host availability or authorize effects.`
}
