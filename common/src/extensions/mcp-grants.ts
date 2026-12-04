import type { MCPConfig } from '../types/mcp'
import type { ExtensionDiagnostic } from './types'
import type { ExtensionsSettings } from './settings'

type GrantTarget = {
  id: string
  toolNames?: readonly string[]
  mcpServers?: Record<string, unknown>
  mcpAllTools?: string[]
}

const isDefaultTarget = (agentId: string) => agentId.startsWith('base')

/**
 * Attach mcp.json servers to agents and apply extensions.json grants (option A:
 * explicit opt-in). Mutates and returns `definitions`.
 * - enabled:false → not attached anywhere
 * - agents:[...] → attached only to those ids (default: base*)
 * - tools:'*' → server added to mcpAllTools
 * - tools:[...] → 'server/tool' selectors appended to toolNames
 * - tools omitted → attached with no grant + 'grant_needed' warning
 */
export function applyMcpServerGrants<T extends GrantTarget>(
  definitions: T[],
  servers: Record<string, MCPConfig>,
  settings: ExtensionsSettings,
  settingsPath = 'extensions.json',
): { definitions: T[]; diagnostics: ExtensionDiagnostic[] } {
  const diagnostics: ExtensionDiagnostic[] = []
  for (const [name, config] of Object.entries(servers)) {
    const s = settings.mcpServers[name] ?? {}
    if (s.enabled === false) continue
    const targets = definitions.filter((d) =>
      s.agents ? s.agents.includes(d.id) : isDefaultTarget(d.id),
    )
    if (s.agents) {
      for (const id of s.agents) {
        if (!definitions.some((d) => d.id === id))
          diagnostics.push({
            code: 'invalid_name', severity: 'warning', id: name, sourcePath: settingsPath,
            message: `MCP server '${name}' targets unknown agent '${id}'`,
          })
      }
    }
    if (s.tools === undefined && targets.length > 0) {
      diagnostics.push({
        code: 'grant_needed', severity: 'warning', id: name, sourcePath: settingsPath,
        message: `MCP server '${name}' is attached but exposes 0 tools; grant tools in ${settingsPath}`,
      })
    }
    for (const def of targets) {
      def.mcpServers = { ...def.mcpServers, [name]: config } as T['mcpServers']
      if (s.tools === '*') {
        const all = new Set(def.mcpAllTools ?? [])
        all.add(name)
        def.mcpAllTools = [...all]
      } else if (Array.isArray(s.tools)) {
        const names = new Set(def.toolNames ?? [])
        for (const tool of s.tools) names.add(`${name}/${tool}`)
        def.toolNames = [...names] as T['toolNames']
      }
    }
  }
  return { definitions, diagnostics }
}
