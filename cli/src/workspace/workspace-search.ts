import { fuzzyMatch } from '../utils/fuzzy-match'
import { createWorkspaceDocument, WorkspaceDocumentStaleError } from './workspace-document'
import { createScopedWorkspaceFiles, workspacePathInScope, workspaceScopeOf } from './workspace-scope'

import type { WorkspaceFileSnapshot, WorkspaceFilesPort } from './workspace-files'
import type { WorkspaceScope } from './workspace-scope'

export interface WorkspaceSearchMatch {
  path: string; line?: number; preview: string
  version?: string | number
  /** Capture-only ports bind their prefix revision in addition to any file version. */
  revision?: string
  /** Process-local identity, without retaining the buffer's text or undo history. */
  owner?: symbol
  source?: 'disk' | 'buffer'
  byteOffset?: number
}
export interface WorkspaceSearchResult { matches: WorkspaceSearchMatch[]; scanned: number; limited: boolean }
const owners = new WeakMap<object, symbol>()
export function searchBufferOwner(buffer: object) {
  let id = owners.get(buffer)
  if (!id) { id = Symbol(); owners.set(buffer, id) }
  return id
}

export function assertWorkspaceSearchSnapshot(match: WorkspaceSearchMatch, file: WorkspaceFileSnapshot) {
  if (file.path !== match.path || match.source === 'buffer' ||
    match.line !== undefined && file.kind !== 'text' ||
    match.version !== undefined && file.fileVersion !== match.version ||
    match.revision !== undefined && file.revision !== match.revision) throw new WorkspaceDocumentStaleError()
}

/** Revalidate retained UI hits before navigation/replacement. A disk hit requires
 * the same ranged port; a dirty hit requires its live owner/version snapshot. */
export async function assertWorkspaceSearchMatchCurrent(files: WorkspaceFilesPort, match: WorkspaceSearchMatch,
  buffers: readonly WorkspaceSearchBuffer[] = [], signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  const live = buffers.find(buffer => buffer.path === match.path)
  if (match.source === 'disk' && live) throw new WorkspaceDocumentStaleError()
  if (match.source === 'buffer') {
    const buffer = live
    if (!buffer || match.owner !== searchBufferOwner(buffer.owner ?? buffer) || buffer.version !== match.version || buffer.isCurrent?.() === false) throw new WorkspaceDocumentStaleError()
  } else if (match.revision !== undefined) {
    assertWorkspaceSearchSnapshot(match, await files.readFile(match.path, signal))
  } else if (match.source === 'disk' && match.version !== undefined) {
    if (!files.readRange) throw new Error('Versioned range verification is unavailable')
    const range = await files.readRange(match.path, { offset: 0, length: 0, version: String(match.version) }, signal)
    if (range.path !== match.path || range.version !== match.version) throw new WorkspaceDocumentStaleError()
  }
  signal?.throwIfAborted()
}
export interface WorkspaceSearchBuffer {
  path: string; version: string | number; text: string
  /** Stable owner across independently taken snapshots. Defaults to the snapshot itself. */
  owner?: object
  /** Bind this snapshot to its live buffer owner/version; false rejects the search. */
  isCurrent?: () => boolean
}
export interface WorkspaceSearchOptions {
  kind: 'path' | 'text'; maxFiles?: number; maxResults?: number; maxDirectories?: number
  scope?: Partial<WorkspaceScope>
  buffers?: readonly WorkspaceSearchBuffer[]
  /** Most recent first. Ranking affects only paths in the admitted inventory. */
  recent?: readonly string[]
  /** Awaited before any further scanning: consumer-controlled backpressure. */
  onMatch?: (match: WorkspaceSearchMatch) => void | Promise<void>
}
// Compatibility for callers which have not opted into the shared scoped port.
// Scoped ports never apply these old hardcoded exclusions.
const LEGACY_SKIP = new Set(['.git', 'node_modules', '.codebuff-index', '.openbuff', 'debug', 'dist', 'vendor'])
const bound = (value: number | undefined, fallback: number) => value === undefined ? fallback : Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback

/** Sequential full-file streaming literal search for ranged ports. Small legacy
 * capture-only hosts retain their bounded adapter and disclose partial coverage.
 * Scoped listing and search use exactly the same port/policy. */
export async function searchWorkspace(input: WorkspaceFilesPort, query: string,
  options: WorkspaceSearchOptions, signal?: AbortSignal): Promise<WorkspaceSearchResult> {
  const files = options.scope ? createScopedWorkspaceFiles(input, options.scope) : input
  const maxFiles = bound(options.maxFiles, 10000), maxResults = bound(options.maxResults, 200)
  const maxDirectories = bound(options.maxDirectories, 10000)
  const result: WorkspaceSearchResult = { matches: [], scanned: 0, limited: false }
  const check = () => signal?.throwIfAborted()
  check()
  if ((!query && options.kind === 'text') || !maxFiles || !maxResults || !maxDirectories) {
    result.limited = !maxFiles || !maxResults || !maxDirectories; return result
  }
  const recent = new Map(options.recent?.slice(0, 32).map((name, index) => [name, index] as const))
  const needle = query.toLowerCase()
  const ranked: { match: WorkspaceSearchMatch; score: number; rank: number }[] = []
  const buffers = new Map((options.buffers ?? []).map(buffer => [buffer.path, { snapshot: buffer, text: buffer.text, version: buffer.version, owner: searchBufferOwner(buffer.owner ?? buffer) }]))
  if (buffers.size > 128) throw new Error('Dirty search snapshot exceeds 128 buffers')
  let dirtyBytes = 0
  for (const buffer of buffers.values()) {
    const name = buffer.snapshot.path
    if (name.includes('\\') || name.startsWith('/') || name.split('/').some(part => part === '..' || part.toLowerCase() === '.git')) throw new Error('Dirty search requires a safe workspace path')
    dirtyBytes += Buffer.byteLength(buffer.text)
    if (dirtyBytes > 32 * 1024 * 1024) throw new Error('Dirty search snapshots exceed 32 MiB')
  }
  const seenBuffers = new Set<string>()
  const current = (buffer: NonNullable<ReturnType<typeof buffers.get>>) => {
    check()
    if (buffer.snapshot.version !== buffer.version || buffer.snapshot.text !== buffer.text || buffer.snapshot.isCurrent?.() === false) throw new WorkspaceDocumentStaleError()
  }
  const push = async (match: WorkspaceSearchMatch) => {
    check(); result.matches.push(match); await options.onMatch?.(match); check()
  }
  async function scanFile(name: string) {
    if (result.scanned >= maxFiles) { result.limited = true; return }
    result.scanned++
    const buffer = buffers.get(name)
    if (buffer) { current(buffer); seenBuffers.add(name) }
    const basis = buffer ? { source: 'buffer' as const, version: buffer.version, owner: buffer.owner } : undefined
    if (options.kind === 'path') {
      const match = fuzzyMatch(name, query)
      if (match) {
        const basename = name.slice(name.lastIndexOf('/') + 1)
        const direct = needle && fuzzyMatch(basename, query)
        const rank = recent.get(name) ?? 32
        // Exact names beat subsequences. Within a tier a recent visit can
        // offset a small gap, with recency breaking ties before path order.
        const score = !needle ? 0 : name.toLowerCase() === needle ? -Infinity :
          basename.toLowerCase() === needle ? -Number.MAX_VALUE :
          Math.min(match.score, direct ? direct.score : Infinity) - (rank < 32 ? 12 : 0)
        ranked.push({ match: { path: name, preview: name, ...basis }, score, rank })
        ranked.sort((a, b) => a.score - b.score || a.rank - b.rank || a.match.path.localeCompare(b.match.path))
        if (ranked.length > maxResults) { ranked.pop(); result.limited = true }
      }
      return
    }
    let document: ReturnType<typeof createWorkspaceDocument> | undefined
    try {
      if (buffer || files.readRange) {
        const source = buffer ? bufferPort(name, buffer.text, String(buffer.version), () => current(buffer)) : files
        document = createWorkspaceDocument(source, name, { cleanChunkBudgetBytes: 0 })
        for await (const hit of document.searchLiteral(query, { maxResults: maxResults - result.matches.length }, signal)) {
          await push({ path: name, line: hit.line, preview: hit.preview, byteOffset: hit.byteOffset,
            ...(basis ?? { source: 'disk', version: hit.version }) })
          // Preview clipping is represented by the result's existing limited bit.
          result.limited ||= hit.previewTruncated
          if (buffer) current(buffer)
        }
      } else {
        const snapshot = await files.readFile(name, signal)
        check()
        if (snapshot.path !== name) throw new WorkspaceDocumentStaleError()
        if (snapshot.kind === 'binary') return
        result.limited ||= snapshot.truncated
        // The small-capture compatibility path deliberately does not pretend a
        // truncated host snapshot is a full-file search.
        const text = snapshot.text.slice(0, 256 * 1024)
        result.limited ||= text.length < snapshot.text.length
        let at = text.indexOf(query), cursor = 0, line = 1
        while (at !== -1 && result.matches.length < maxResults) {
          line += (text.slice(cursor, at).match(/\r\n|\r|\n/g)?.length ?? 0)
          const start = Math.max(text.lastIndexOf('\n', at - 1), text.lastIndexOf('\r', at - 1)) + 1
          const raw = text.slice(start).split(/[\r\n]/, 1)[0]!
          await push({ path: name, line, preview: raw.slice(0, 500), source: 'disk', revision: snapshot.revision,
            ...(snapshot.fileVersion === undefined ? {} : { version: snapshot.fileVersion }) })
          result.limited ||= raw.length > 500
          cursor = at; at = text.indexOf(query, at + query.length)
        }
      }
    } catch (error) {
      check()
      if (buffer) current(buffer)
      if (error instanceof WorkspaceDocumentStaleError || /(?:version|file|path|root).*changed/i.test(String(error))) throw error
      // Binary data is excluded, not evidence of unreadable text coverage.
      if (!/Binary content/.test(String(error))) result.limited = true
    } finally { document?.dispose() }
    if (result.matches.length >= maxResults) result.limited = true
  }
  const stack: { path: string; offset: number; revision?: string }[] = [{ path: '', offset: 0 }]
  const visited = new Set([''])
  let directories = 1
  while (stack.length) {
    check()
    if (result.scanned >= maxFiles || (options.kind === 'text' && result.matches.length >= maxResults)) { result.limited = true; break }
    const page = stack.pop()!
    let listing
    try {
      listing = await files.listDirectory(page.path, signal, { offset: page.offset,
        limit: Math.min(256, Math.max(1, maxFiles - result.scanned)), revision: page.revision })
      check()
    } catch (error) {
      check()
      if (!page.path && !page.offset || /(?:version|revision).*changed/i.test(String(error))) throw error
      result.limited = true; continue
    }
    if (listing.nextOffset !== undefined) {
      if (listing.nextOffset > page.offset) stack.push({ path: page.path, offset: listing.nextOffset, revision: listing.revision ?? page.revision })
      else result.limited = true
    } else if (listing.truncated) result.limited = true
    for (const entry of listing.entries) {
      check()
      if (entry.kind === 'directory') {
        if (entry.name.toLowerCase() === '.git' || visited.has(entry.path)) continue
        if (!workspaceScopeOf(files) && (LEGACY_SKIP.has(entry.name.toLowerCase()) || entry.path.endsWith('.agents/sessions'))) continue
        if (directories >= maxDirectories) { result.limited = true; continue }
        visited.add(entry.path); directories++; stack.push({ path: entry.path, offset: 0 })
      } else if (entry.kind === 'file') {
        await scanFile(entry.path)
        if (options.kind === 'text' && result.matches.length >= maxResults) break
      }
      if (result.scanned >= maxFiles) { if (entry !== listing.entries.at(-1)) result.limited = true; break }
    }
  }
  // New dirty files need not exist on disk, but obey the same ignore/hidden policy.
  for (const [name, buffer] of buffers) {
    current(buffer)
    if (seenBuffers.has(name)) continue
    if (!await workspacePathInScope(files, name, signal)) continue
    if (options.kind === 'text' && result.matches.length >= maxResults) { result.limited = true; break }
    await scanFile(name)
  }
  check()
  for (const buffer of buffers.values()) current(buffer)
  if (options.kind === 'path') result.matches = ranked.map(item => item.match)
  return result
}

function bufferPort(path: string, text: string, version: string, check: () => void): WorkspaceFilesPort {
  if (Buffer.byteLength(text) > 8 * 1024 * 1024) throw new Error('Dirty search snapshot exceeds 8 MiB')
  const bytes = Buffer.from(text)
  return {
    listDirectory: async () => ({ path: '', entries: [], truncated: false }),
    readFile: async () => { throw new Error('Use bounded dirty ranges') },
    async readRange(_name, options, signal) {
      signal?.throwIfAborted(); check()
      if (options.version !== undefined && options.version !== version) throw new WorkspaceDocumentStaleError()
      let start = Math.min(options.offset, bytes.length), end = Math.min(bytes.length, start + options.length)
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
      while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end++
      end = Math.max(start, end)
      return { path, text: bytes.subarray(start, end).toString('utf8'), kind: 'text', offset: start, nextOffset: end,
        byteLength: bytes.length, version, truncated: end < bytes.length }
    },
  }
}
