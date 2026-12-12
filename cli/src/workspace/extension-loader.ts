import { readdirSync, readSync, lstatSync, closeSync, openSync, fstatSync, constants } from 'node:fs'
import { z } from 'zod'
import path from 'node:path'

import {
  WORKSPACE_EXTENSION_API_VERSION,
  createWorkspaceExtensionRegistry,
  type WorkspaceExtensionCapability,
} from './workspace-extensions'

export type LoadedExtensionEntry = Readonly<{
  id: string
  name: string
  file: string
  grantedCapabilities: readonly WorkspaceExtensionCapability[]
  hasPanel: boolean
  command?: string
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
  notice?: string
  registry: ReturnType<typeof createWorkspaceExtensionRegistry>
}>

const label = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const content = z
  .object({ title: label, text: z.string().regex(/^[^\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]*$/u) })
  .strict()
const schema = z
  .object({
    id: label,
    name: label,
    minApiVersion: z.number().int().positive(),
    maxApiVersion: z.number().int().positive(),
    requestedCapabilities: z.array(label),
    panel: z
      .object({ title: label, lines: z.array(label).max(200) })
      .strict()
      .optional(),
    document: content.optional(),
    review: content.optional(),
    command: z
      .object({
        id: label,
        action: z.enum(['show-document', 'show-panel', 'show-review', 'show-diagnostics']),
      })
      .strict()
      .optional(),
    diagnostics: z
      .array(
        z
          .object({
            path: label,
            line: z.number().int().positive().safe(),
            severity: z.enum(['info', 'warning', 'error']),
            message: label,
          })
          .strict(),
      )
      .max(200)
      .optional(),
  })
  .strict()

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
    if (!lstatSync(directory).isDirectory()) throw new Error()
    const all = readdirSync(directory)
      .filter((name) => name.endsWith('.extension.json'))
      .sort((a, b) => a.localeCompare(b))
    truncated = all.length > MAX_MANIFEST_FILES
    files = all.slice(0, MAX_MANIFEST_FILES)
  } catch (error) {
    return Object.freeze({
      notice:
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? undefined
          : 'Cannot read workspace extension directory.',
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
      const stat = lstatSync(fullPath)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_MANIFEST_BYTES) {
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

      const fd = openSync(
        fullPath,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      let raw: z.infer<typeof schema>
      try {
        const opened = fstatSync(fd)
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          opened.dev !== stat.dev ||
          opened.ino !== stat.ino ||
          opened.size !== stat.size
        )
          throw new Error()
        const bytes = Buffer.alloc(stat.size + 1)
        if (readSync(fd, bytes) !== stat.size) throw new Error()
        raw = schema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, stat.size))),
        )
      } finally {
        closeSync(fd)
      }
      const { panel, document, review, diagnostics, command, ...manifest } = raw
      if (command) {
        const required = {
          'show-document': 'document-provider',
          'show-panel': 'panel',
          'show-diagnostics': 'diagnostics',
          'show-review': 'review-source',
        }[command.action]
        if (!manifest.requestedCapabilities.includes(required))
          throw new Error('Missing command target grant')
      }
      const result = registry.register({
        manifest,
        ...(panel && { providePanel: () => panel }),
        ...(document && {
          provideDocument: (uri: string) => {
            if (uri !== 'default') throw new Error('Unknown document')
            return document
          },
        }),
        ...(diagnostics && { provideDiagnostics: () => diagnostics }),
        ...(review && { provideReview: () => review }),
        ...(command && {
          runCommand: (id: string) =>
            id === command.id ? { ok: true, action: command.action } : { ok: false },
        }),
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
          ...(command && result.grantedCapabilities.includes('command') && { command: command.id }),
          hasPanel: Boolean(panel && result.grantedCapabilities.includes('panel')),
        }),
      )
    } catch (error) {
      refused.push(
        Object.freeze({
          id: file,
          file,
          code: 'INVALID_JSON',
          reason:
            error instanceof SyntaxError
              ? 'Invalid JSON.'
              : 'Invalid or unreadable manifest or missing grant.',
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
