import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  WORKSPACE_EXTENSION_API_VERSION,
  createWorkspaceExtensionRegistry,
  type WorkspaceExtensionCapability,
  type WorkspaceExtensionManifest,
} from './workspace-extensions'

export type LoadedExtensionEntry = Readonly<{
  id: string
  name: string
  file: string
  grantedCapabilities: readonly WorkspaceExtensionCapability[]
  hasPanel: boolean
}>

export type RefusedExtensionEntry = Readonly<{
  id: string
  file: string
  code: string
  reason: string
}>

export type ExtensionLoadReport = Readonly<{
  directory: string
  hostApiVersion: number
  loaded: readonly LoadedExtensionEntry[]
  refused: readonly RefusedExtensionEntry[]
  truncated: boolean
  registry: ReturnType<typeof createWorkspaceExtensionRegistry>
}>

type DeclarativeManifestFile = Partial<WorkspaceExtensionManifest> & {
  panel?: { title?: string; lines?: readonly string[] }
}

const MAX_MANIFEST_FILES = 32
const MAX_MANIFEST_BYTES = 16 * 1024

/**
 * Discover and register declarative workspace extension manifests from a directory.
 * Never executes arbitrary scripts from disk; enforces versioned capability grants.
 */
export function loadWorkspaceExtensionsFromDirectory(
  directory: string,
  hostApiVersion: number = WORKSPACE_EXTENSION_API_VERSION,
): ExtensionLoadReport {
  const registry = createWorkspaceExtensionRegistry(hostApiVersion)
  const loaded: LoadedExtensionEntry[] = []
  const refused: RefusedExtensionEntry[] = []
  let files: string[] = []
  let truncated = false

  try {
    const all = readdirSync(directory)
      .filter((name) => name.endsWith('.extension.json'))
      .sort((a, b) => a.localeCompare(b))
    truncated = all.length > MAX_MANIFEST_FILES
    files = all.slice(0, MAX_MANIFEST_FILES)
  } catch {
    return Object.freeze({
      directory,
      hostApiVersion,
      loaded: Object.freeze([]),
      refused: Object.freeze([]),
      truncated: false,
      registry,
    })
  }

  for (const file of files) {
    const fullPath = path.join(directory, file)
    try {
      const stat = statSync(fullPath)
      if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
        refused.push(
          Object.freeze({
            id: file,
            file,
            code: 'MANIFEST_TOO_LARGE',
            reason: `Manifest exceeds ${MAX_MANIFEST_BYTES} byte limit or is not a regular file.`,
          }),
        )
        continue
      }

      const raw = JSON.parse(readFileSync(fullPath, 'utf8')) as DeclarativeManifestFile
      const manifest: WorkspaceExtensionManifest = {
        id: typeof raw.id === 'string' ? raw.id : '',
        name: typeof raw.name === 'string' ? raw.name : '',
        minApiVersion: typeof raw.minApiVersion === 'number' ? raw.minApiVersion : 0,
        maxApiVersion: typeof raw.maxApiVersion === 'number' ? raw.maxApiVersion : 0,
        requestedCapabilities: Array.isArray(raw.requestedCapabilities)
          ? raw.requestedCapabilities.filter((c): c is string => typeof c === 'string')
          : [],
      }

      const panelSpec =
        raw.panel && typeof raw.panel.title === 'string' && Array.isArray(raw.panel.lines)
          ? {
              title: raw.panel.title,
              lines: raw.panel.lines.filter((line): line is string => typeof line === 'string'),
            }
          : undefined

      const result = registry.register({
        manifest,
        ...(panelSpec ? { providePanel: () => panelSpec } : {}),
      })

      if (!result.ok) {
        refused.push(
          Object.freeze({
            id: manifest.id || file,
            file,
            code: result.code,
            reason: result.reason,
          }),
        )
        continue
      }

      loaded.push(
        Object.freeze({
          id: result.id,
          name: manifest.name,
          file,
          grantedCapabilities: result.grantedCapabilities,
          hasPanel: Boolean(panelSpec && result.grantedCapabilities.includes('panel')),
        }),
      )
    } catch (error) {
      refused.push(
        Object.freeze({
          id: file,
          file,
          code: 'INVALID_JSON',
          reason: error instanceof Error ? error.message : 'Could not parse extension manifest.',
        }),
      )
    }
  }

  return Object.freeze({
    directory,
    hostApiVersion,
    loaded: Object.freeze(loaded),
    refused: Object.freeze(refused),
    truncated,
    registry,
  })
}
