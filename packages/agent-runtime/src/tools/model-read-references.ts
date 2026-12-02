import { createHash } from 'node:crypto'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'
import {
  decodeReadCapabilityToken,
  readCapabilityMatchesScope,
  type ReadCapabilityIssuer,
} from '@codebuff/common/util/content-hash'

type Data = Record<string, unknown>
const asData = (value: unknown): Data | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Data : undefined
const mutationTools = new Set(['edit_transaction', 'str_replace', 'replace_range', 'rewrite_symbol', 'write_file'])

export const MODEL_READ_REFERENCE_INSTRUCTION =
  'Copy the exact read: reference shown in the current editAnchor.readCapability into basedOnRead or readCapability. ' +
  'Reuse that same reference for multiple edits inside the same recorded block. Do not reconstruct a cap.v4 token. ' +
  'A reference only works for its listed file and observed bounds; use a fresh read if no current reference covers the edit.'

/**
 * Provider view and resolver for only the authenticated capabilities in THIS
 * request's tool receipts. Raw state, SDK output, journaled tool results and
 * all native authorization/freshness checks keep the original capabilities.
 */
export function projectModelReadReferences(messages: Message[], issuer: ReadCapabilityIssuer) {
  const references = new Map<string, { path: string; token: string }>()
  const projectToken = (value: string, path: unknown): string | undefined => {
    if (typeof path !== 'string' || !issuer.projectId || !issuer.runId || !value.startsWith('cap.v4.')) return undefined
    const capability = decodeReadCapabilityToken(value)
    if (typeof capability === 'string' || capability.tokenVersion !== 'v4' ||
        !readCapabilityMatchesScope(capability, { ...issuer, path })) return undefined
    const ref = `read:${createHash('sha256').update(value).digest('hex').slice(0, 12)}`
    const existing = references.get(ref)
    if (existing && (existing.token !== value || existing.path !== path)) return undefined
    references.set(ref, { path, token: value })
    return ref
  }

  const projectField = (object: Data, key: string, path: unknown): Data => {
    const value = object[key]
    if (typeof value !== 'string') return object
    const ref = projectToken(value, path)
    if (ref) return { ...object, [key]: ref }
    // Hide expired or foreign capabilities in the provider view rather than
    // giving the model a stale opaque token to copy again.
    const next = { ...object }
    delete next[key]
    return next
  }
  const projectAnchor = (item: unknown): unknown => {
    const entry = asData(item)
    if (!entry) return item
    const anchor = asData(entry.editAnchor)
    return anchor ? { ...entry, editAnchor: projectField(anchor, 'readCapability', entry.path) } : entry
  }
  const projectReadItem = (item: unknown): unknown => {
    const entry = asData(projectAnchor(item))
    if (!entry || !Array.isArray(entry.slices)) return entry ?? item
    return { ...entry, slices: entry.slices.map(slice => {
      const record = asData(slice)
      return record ? projectField(record, 'readCapability', entry.path) : slice
    }) }
  }
  const projectList = (items: unknown, key: string) => Array.isArray(items)
    ? items.map(item => {
        const row = asData(item)
        return row ? projectField(row, key, row.path) : item
      }) : items

  const projected = messages.map(message => {
    if (message.role !== 'tool' || (message.toolName !== 'read_files' && !mutationTools.has(message.toolName))) return message
    return { ...message, content: message.content.map(part => {
      if (part.type !== 'json') return part
      const value = asData(part.value)
      if (!value) return part
      if (message.toolName === 'read_files' && value.kind === 'read_files_result' && Array.isArray(value.results)) {
        return { ...part, value: { ...value, results: value.results.map(projectReadItem) } }
      }
      if (mutationTools.has(message.toolName) && value.kind === 'file_mutation_result' && Array.isArray(value.actions)) {
        return { ...part, value: {
          ...value, actions: value.actions.map(projectAnchor),
          ...(Array.isArray(value.freshCapabilities) && { freshCapabilities: projectList(value.freshCapabilities, 'token') }),
        } }
      }
      if (mutationTools.has(message.toolName) && Array.isArray(value.postEditCapabilities)) {
        return { ...part, value: { ...value, postEditCapabilities: projectList(value.postEditCapabilities, 'readCapability') } }
      }
      return part
    }) }
  })

  const restoreFields = (owner: Data, path: unknown): Data => {
    let output = owner
    for (const key of ['basedOnRead', 'readCapability']) {
      const value = owner[key]
      const entry = typeof value === 'string' ? references.get(value) : undefined
      if (entry && entry.path === path) output = { ...output, [key]: entry.token }
    }
    return output
  }
  const restoreEdit = (entry: unknown): unknown => {
    const data = asData(entry)
    if (!data) return entry
    const restored = restoreFields(data, data.path)
    return Array.isArray(data.replacements)
      ? { ...restored, replacements: data.replacements.map(replacement => {
          const fields = asData(replacement)
          return fields ? restoreFields(fields, data.path) : replacement
        }) }
      : restored
  }

  return {
    messages: projected as Message[],
    hasReferences: references.size > 0,
    resolve(toolName: string, input: Data): Data {
      if (!references.size || !mutationTools.has(toolName)) return input
      if (toolName === 'edit_transaction') {
        return Array.isArray(input.edits) ? { ...input, edits: input.edits.map(restoreEdit) } : input
      }
      return restoreEdit(input) as Data
    },
  }
}

export type ResolveModelReadReferences = ReturnType<typeof projectModelReadReferences>['resolve']
