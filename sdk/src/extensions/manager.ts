import { EventEmitter } from 'events'
import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'

import {
  EXTENSIONS_SETTINGS_FILE_NAME,
  applyExtensionsSettings,
  emptyExtensionsSettings,
  extensionsSettingsSchema,
  parseExtensionsSettings,
  type ExtensionsSettings,
} from '@codebuff/common/extensions/settings'

import { loadMCPConfigDetailed, type MCPRegistrySnapshot } from '../agents/load-mcp-config'
import { loadSkillsDetailed, type SkillsRegistrySnapshot } from '../skills/load-skills'
import { loadExtensionsSettings } from './load-settings'

import type { ExtensionDiagnostic } from '@codebuff/common/extensions/types'
import type { MCPConfig, McpToolCatalog } from '@codebuff/common/types/mcp'

export type SettingsTarget = 'project' | 'global'

export type McpProbeResult = {
  ok: boolean
  latencyMs: number
  catalog?: McpToolCatalog
  error?: string
}

export type ExtensionsState = {
  skills: SkillsRegistrySnapshot
  mcp: MCPRegistrySnapshot
  settings: ExtensionsSettings
  diagnostics: ExtensionDiagnostic[]
  probes: Record<string, McpProbeResult>
}

export type ExtensionsManagerOptions = {
  cwd?: string
  homeDir?: string
  trustProject?: boolean
  /** Connect + full discovery for one server. Injected so tests need no real server. */
  probe?: (name: string, config: MCPConfig) => Promise<McpToolCatalog>
  now?: () => number
}

/**
 * Single owner of extension state for UI/CLI. Emits 'change' after every
 * reload or successful write.
 */
export class ExtensionsManager extends EventEmitter {
  private state: ExtensionsState | null = null
  private probes: Record<string, McpProbeResult> = {}
  private readonly cwd: string
  private readonly homeDir: string
  private readonly trustProject: boolean

  constructor(private readonly options: ExtensionsManagerOptions = {}) {
    super()
    this.cwd = options.cwd ?? process.cwd()
    this.homeDir = options.homeDir ?? os.homedir()
    this.trustProject = options.trustProject ?? false
  }

  settingsPath(target: SettingsTarget): string {
    const base = target === 'project' ? this.cwd : this.homeDir
    return path.join(base, '.agents', EXTENSIONS_SETTINGS_FILE_NAME)
  }

  async reload(): Promise<ExtensionsState> {
    const [skills, mcp, loaded] = await Promise.all([
      loadSkillsDetailed({
        cwd: this.cwd,
        homeDir: this.homeDir,
        includeProjectSkills: this.trustProject,
      }),
      loadMCPConfigDetailed({ includeProjectConfig: this.trustProject }),
      loadExtensionsSettings({
        cwd: this.cwd,
        homeDir: this.homeDir,
        includeProjectSettings: this.trustProject,
      }),
    ])
    const source = loaded.sources.at(-1)
    const s = applyExtensionsSettings(skills, loaded.settings, source)
    const m = applyExtensionsSettings(mcp, loaded.settings, source)
    this.state = {
      skills: s,
      mcp: m,
      settings: loaded.settings,
      diagnostics: [...loaded.diagnostics, ...s.diagnostics, ...m.diagnostics],
      probes: { ...this.probes },
    }
    this.emit('change', this.state)
    return this.state
  }

  async list(): Promise<ExtensionsState> {
    return this.state ?? this.reload()
  }

  setSkillEnabled(name: string, enabled: boolean, target: SettingsTarget = 'project') {
    return this.update(target, (s) => {
      s.skills[name] = { ...s.skills[name], enabled }
    })
  }

  setServerEnabled(name: string, enabled: boolean, target: SettingsTarget = 'project') {
    return this.update(target, (s) => {
      s.mcpServers[name] = { ...s.mcpServers[name], enabled }
    })
  }

  /** tools: '*' for all, or an exact list (replaces the previous grant). */
  grant(name: string, tools: '*' | string[], target: SettingsTarget = 'project') {
    return this.update(target, (s) => {
      s.mcpServers[name] = {
        ...s.mcpServers[name],
        tools: tools === '*' ? '*' : [...new Set(tools)],
      }
    })
  }

  /** Remove specific tools, or the whole grant when `tools` is omitted. */
  revoke(name: string, tools?: string[], target: SettingsTarget = 'project') {
    return this.update(target, (s) => {
      const current = s.mcpServers[name]
      if (!current) return
      if (!tools || current.tools === '*') {
        const { tools: _drop, ...rest } = current
        s.mcpServers[name] = rest
        return
      }
      current.tools = (current.tools ?? []).filter((t) => !tools.includes(t))
    })
  }

  async probe(name: string): Promise<McpProbeResult> {
    const state = await this.list()
    const entry = state.mcp.entries.find((e) => e.id === name)
    const now = this.options.now ?? Date.now
    const started = now()
    let result: McpProbeResult
    if (!entry) result = { ok: false, latencyMs: 0, error: `Unknown MCP server '${name}'` }
    else if (!this.options.probe) result = { ok: false, latencyMs: 0, error: 'No probe available' }
    else {
      try {
        const catalog = await this.options.probe(name, entry.value)
        result = { ok: catalog.complete, latencyMs: now() - started, catalog }
        if (!catalog.complete) result.error = catalog.incompleteReasons.join(', ')
      } catch (error) {
        result = {
          ok: false,
          latencyMs: now() - started,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    }
    this.probes[name] = result
    this.state = { ...state, probes: { ...this.probes } }
    this.emit('change', this.state)
    return result
  }

  private async update(
    target: SettingsTarget,
    mutate: (settings: ExtensionsSettings) => void,
  ): Promise<ExtensionsState> {
    if (target === 'project' && !this.trustProject)
      throw new Error('Project is not trusted; write to global settings instead')
    const file = this.settingsPath(target)
    let current = emptyExtensionsSettings()
    try {
      const parsed = parseExtensionsSettings(await fsPromises.readFile(file, 'utf8'), file)
      if (!parsed.settings)
        throw new Error(`Refusing to overwrite invalid ${file}: ${parsed.diagnostics[0]?.message}`)
      current = parsed.settings
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error
    }
    mutate(current)
    const validated = extensionsSettingsSchema.parse(current)
    await fsPromises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    await fsPromises.writeFile(tmp, JSON.stringify(validated, null, 2) + '\n')
    await fsPromises.rename(tmp, file)
    return this.reload()
  }
}
