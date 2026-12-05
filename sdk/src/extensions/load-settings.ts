import fsPromises from 'fs/promises'
import os from 'os'
import path from 'path'

import {
  EXTENSIONS_SETTINGS_FILE_NAME,
  mergeExtensionsSettings,
  parseExtensionsSettings,
  type ExtensionsSettings,
} from '@codebuff/common/extensions/settings'

import type { ExtensionDiagnostic } from '@codebuff/common/extensions/types'

export type LoadedExtensionsSettings = {
  settings: ExtensionsSettings
  /** Files that parsed successfully, lowest → highest precedence. */
  sources: string[]
  diagnostics: ExtensionDiagnostic[]
}

/**
 * Load ~/.agents/extensions.json, then {cwd}/.agents/extensions.json when the
 * project is trusted. Missing files are not errors; invalid files are
 * reported and ignored.
 */
export async function loadExtensionsSettings(options: {
  cwd?: string
  homeDir?: string
  includeProjectSettings?: boolean
} = {}): Promise<LoadedExtensionsSettings> {
  const {
    cwd = process.cwd(),
    homeDir = os.homedir(),
    includeProjectSettings = false,
  } = options
  const paths = [path.join(homeDir, '.agents', EXTENSIONS_SETTINGS_FILE_NAME)]
  if (includeProjectSettings)
    paths.push(path.join(cwd, '.agents', EXTENSIONS_SETTINGS_FILE_NAME))

  const layers: ExtensionsSettings[] = []
  const sources: string[] = []
  const diagnostics: ExtensionDiagnostic[] = []
  for (const p of paths) {
    let content: string
    try {
      content = await fsPromises.readFile(p, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue
      diagnostics.push({
        code: 'read_failed',
        severity: 'error',
        sourcePath: p,
        message: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    const parsed = parseExtensionsSettings(content, p)
    diagnostics.push(...parsed.diagnostics)
    if (parsed.settings) {
      layers.push(parsed.settings)
      sources.push(p)
    }
  }
  return { settings: mergeExtensionsSettings(layers), sources, diagnostics }
}
