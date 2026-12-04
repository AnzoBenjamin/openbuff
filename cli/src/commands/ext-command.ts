import { ExtensionsManager, createMcpProbe } from '@openbuff/sdk'

import type { ExtensionsState, SettingsTarget } from '@openbuff/sdk'

import type { ExtCommandArgs } from './ext-command-args'

export type { ExtCommandArgs }
export { parseExtArgs } from './ext-command-args'

export type ExtCommandOptions = {
  cwd: string
  trustProject: boolean
  global: boolean
  homeDir?: string
  manager?: ExtensionsManager
  out?: (line: string) => void
  err?: (line: string) => void
}

export const EXT_USAGE = [
  'Usage: openbuff ext <command> [--global] [--trust-project-agents]',
  '  list [--json]                     Skills and MCP servers with status and grants',
  '  enable|disable <name> [--skill|--mcp]',
  '  grant <server> <tool...> | --all   Expose tools to agents',
  '  revoke <server> [tool...]          Remove some tools, or the whole grant',
  '  probe <server> [--json]            Connect and list tools (runs the server command)',
].join('\n')

const grantText = (tools: '*' | string[] | undefined) =>
  tools === '*' ? 'all tools' : tools?.length ? tools.join(', ') : 'no grant (0 tools exposed)'

function formatList(state: ExtensionsState): string[] {
  const lines = ['MCP servers:']
  if (!state.mcp.entries.length) lines.push('  (none in mcp.json)')
  for (const e of state.mcp.entries)
    lines.push(`  ${e.enabled ? '●' : '○'} ${e.id}  [${e.scope}]  ${grantText(state.settings.mcpServers[e.id]?.tools)}`)
  lines.push('Skills:')
  if (!state.skills.entries.length) lines.push('  (none)')
  for (const e of state.skills.entries)
    lines.push(`  ${e.enabled ? '●' : '○'} ${e.id}  [${e.scope}]${e.shadows.length ? `  overrides ${e.shadows.length}` : ''}`)
  const diags = state.diagnostics.filter((d) => d.severity !== 'info')
  if (diags.length) {
    lines.push('Diagnostics:')
    for (const d of diags) lines.push(`  ${d.severity}: ${d.message}`)
  }
  return lines
}

/** Returns the process exit code. */
export async function runExtCommand(args: ExtCommandArgs, options: ExtCommandOptions): Promise<number> {
  const out = options.out ?? ((l) => process.stdout.write(l + '\n'))
  const err = options.err ?? ((l) => process.stderr.write(l + '\n'))
  if (args.action === 'help') {
    if (args.error) err(args.error)
    ;(args.error ? err : out)(EXT_USAGE)
    return args.error ? 2 : 0
  }
  const target: SettingsTarget = options.global ? 'global' : 'project'
  const manager = options.manager ?? new ExtensionsManager({
    cwd: options.cwd,
    trustProject: options.trustProject,
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    probe: createMcpProbe(),
  })
  const writes = args.action === 'enable' || args.action === 'disable' || args.action === 'grant' || args.action === 'revoke'
  if (writes && target === 'project' && !options.trustProject) {
    err('Project is not trusted; pass --trust-project-agents or use --global to write ~/.agents/extensions.json')
    return 1
  }
  try {
    const saved = () => out(`Saved → ${manager.settingsPath(target)}`)
    switch (args.action) {
      case 'list': {
        const state = await manager.list()
        if (args.json) out(JSON.stringify({
          mcpServers: state.mcp.entries.map((e) => ({ name: e.id, enabled: e.enabled, scope: e.scope, source: e.sourcePath, tools: state.settings.mcpServers[e.id]?.tools ?? null })),
          skills: state.skills.entries.map((e) => ({ name: e.id, enabled: e.enabled, scope: e.scope, source: e.sourcePath })),
          diagnostics: state.diagnostics,
        }, null, 2))
        else formatList(state).forEach(out)
        return 0
      }
      case 'enable':
      case 'disable': {
        const state = await manager.list()
        const isSkill = state.skills.entries.some((e) => e.id === args.name)
        const isMcp = state.mcp.entries.some((e) => e.id === args.name)
        const kind = args.kind ?? (isSkill && isMcp ? undefined : isSkill ? 'skill' : isMcp ? 'mcp' : undefined)
        if (!kind) {
          err(isSkill && isMcp
            ? `'${args.name}' is both a skill and an MCP server; pass --skill or --mcp`
            : `No skill or MCP server named '${args.name}'`)
          return 1
        }
        const enabled = args.action === 'enable'
        await (kind === 'skill' ? manager.setSkillEnabled(args.name, enabled, target) : manager.setServerEnabled(args.name, enabled, target))
        saved()
        return 0
      }
      case 'grant': {
        const state = await manager.list()
        if (!state.mcp.entries.some((e) => e.id === args.server)) {
          err(`No MCP server named '${args.server}' in mcp.json`)
          return 1
        }
        await manager.grant(args.server, args.tools, target)
        out(`${args.server}: ${grantText(args.tools)}`)
        saved()
        return 0
      }
      case 'revoke': {
        await manager.revoke(args.server, args.tools, target)
        saved()
        return 0
      }
      case 'probe': {
        const r = await manager.probe(args.server)
        if (args.json) out(JSON.stringify(r, null, 2))
        else if (r.ok) {
          out(`● ${args.server} healthy · ${r.latencyMs}ms · ${r.catalog?.tools.length ?? 0} tools`)
          for (const t of r.catalog?.tools ?? []) out(`  ${t.name}${t.description ? ` — ${t.description}` : ''}`)
        } else err(`✕ ${args.server}: ${r.error ?? 'unavailable'}`)
        return r.ok ? 0 : 1
      }
    }
  } catch (e) {
    err(`Error: ${e instanceof Error ? e.message : String(e)}`)
    return 1
  }
}
