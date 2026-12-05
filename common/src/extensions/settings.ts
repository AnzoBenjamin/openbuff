import { z } from 'zod/v4'

import type { ExtensionDiagnostic, ExtensionRegistrySnapshot } from './types'

export const EXTENSIONS_SETTINGS_FILE_NAME = 'extensions.json'

const skillSettingSchema = z.strictObject({
  enabled: z.boolean().optional(),
})

const mcpServerSettingSchema = z.strictObject({
  enabled: z.boolean().optional(),
  /**
   * Tool grant for this server. Omitted = no grant (attached, 0 tools exposed).
   * '*' = all discovered tools (mcpAllTools). Array = exact allowlist; tools the
   * server adds later are NOT granted automatically.
   */
  tools: z.union([z.literal('*'), z.array(z.string().min(1))]).optional(),
  /** Agent ids that receive this server. Omitted = current default (base*). */
  agents: z.array(z.string().min(1)).optional(),
})

export const extensionsSettingsSchema = z.strictObject({
  $schema: z.string().optional(),
  skills: z.record(z.string(), skillSettingSchema).default(() => ({})),
  mcpServers: z.record(z.string(), mcpServerSettingSchema).default(() => ({})),
})

export type ExtensionsSettings = z.infer<typeof extensionsSettingsSchema>
export type McpServerSetting = z.infer<typeof mcpServerSettingSchema>

export const emptyExtensionsSettings = (): ExtensionsSettings => ({
  skills: {},
  mcpServers: {},
})

/**
 * Parse one extensions.json. Invalid input returns null plus a diagnostic:
 * a broken file never silently disables anything.
 */
export function parseExtensionsSettings(
  content: string,
  sourcePath: string,
): { settings: ExtensionsSettings | null; diagnostics: ExtensionDiagnostic[] } {
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch (error) {
    return {
      settings: null,
      diagnostics: [{
        code: 'invalid_json',
        severity: 'error',
        sourcePath,
        message: `${error instanceof Error ? error.message : String(error)} (settings ignored)`,
      }],
    }
  }
  const parsed = extensionsSettingsSchema.safeParse(raw)
  if (!parsed.success) {
    return {
      settings: null,
      diagnostics: [{
        code: 'invalid_schema',
        severity: 'error',
        sourcePath,
        message: `${parsed.error.message} (settings ignored)`,
      }],
    }
  }
  return { settings: parsed.data, diagnostics: [] }
}

/** Merge settings lowest → highest precedence, per key, per field. */
export function mergeExtensionsSettings(
  layers: ExtensionsSettings[],
): ExtensionsSettings {
  const out = emptyExtensionsSettings()
  for (const layer of layers) {
    for (const [name, s] of Object.entries(layer.skills)) {
      out.skills[name] = { ...out.skills[name], ...s }
    }
    for (const [name, s] of Object.entries(layer.mcpServers)) {
      out.mcpServers[name] = { ...out.mcpServers[name], ...s }
    }
  }
  return out
}

/**
 * Apply enabled flags to a snapshot. Unknown names in settings produce a
 * warning so typos are visible. Returns a new snapshot.
 */
export function applyExtensionsSettings<TValue>(
  snapshot: ExtensionRegistrySnapshot<TValue>,
  settings: ExtensionsSettings,
  settingsPath = EXTENSIONS_SETTINGS_FILE_NAME,
): ExtensionRegistrySnapshot<TValue> {
  const table: Record<string, { enabled?: boolean }> =
    snapshot.kind === 'skill' ? settings.skills : settings.mcpServers
  const known = new Set(snapshot.entries.map((e) => e.id))
  const diagnostics = [...snapshot.diagnostics]
  for (const name of Object.keys(table)) {
    if (!known.has(name)) {
      diagnostics.push({
        code: 'invalid_name',
        severity: 'warning',
        id: name,
        sourcePath: settingsPath,
        message: `${snapshot.kind === 'skill' ? 'Skill' : 'MCP server'} '${name}' in ${settingsPath} was not found`,
      })
    }
  }
  return {
    ...snapshot,
    diagnostics,
    entries: snapshot.entries.map((e) => ({
      ...e,
      enabled: table[e.id]?.enabled ?? true,
    })),
  }
}
