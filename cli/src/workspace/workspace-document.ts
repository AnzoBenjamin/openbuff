import type { WorkspaceFilesPort, WorkspaceRange, WorkspaceFileSnapshot } from './workspace-files'

export class WorkspaceDocumentStaleError extends Error {
  constructor() { super('Workspace document version changed'); this.name = 'WorkspaceDocumentStaleError' }
}
export interface WorkspaceDocumentOptions {
  chunkBytes?: number
  cleanChunkBudgetBytes?: number
  maxIndexEntries?: number
  indexStrideLines?: number
}
export interface WorkspaceDocumentWindow extends WorkspaceRange {
  startLine: number
  endLine: number
  /** The returned final line continues beyond this bounded window. */
  lineTruncated: boolean
}
export interface WorkspaceDocumentMatch {
  path: string; version: string; line: number; byteOffset: number; preview: string
  previewTruncated: boolean
}
export interface WorkspaceDocument {
  readonly path: string
  readonly version: string | undefined
  readonly byteLength: number | undefined
  readonly capabilities: { readonly ranged: true; readonly editable: false }
  readRange(options: { offset: number; length: number; version?: string }, signal?: AbortSignal): Promise<WorkspaceRange>
  readWindow(options: { startLine: number; maxBytes?: number; lineCount?: number; version?: string }, signal?: AbortSignal): Promise<WorkspaceDocumentWindow>
  searchLiteral(query: string, options?: { maxResults?: number }, signal?: AbortSignal): AsyncGenerator<WorkspaceDocumentMatch>
  /** Complete small captures only; never provides a whole-text bridge for large files. */
  captureSmall(signal?: AbortSignal): Promise<WorkspaceFileSnapshot>
  cacheStats(): { cleanBytes: number; cleanChunks: number; indexEntries: number; indexStrideLines: number }
  dispose(): void
}
const positive = (value: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid ${name}`)
  return value
}
const nonnegative = (value: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${name}`)
  return value
}
type Anchor = { line: number; offset: number }
type IndexState = Anchor & { pendingCR: boolean }

/** Independent bounded read-only document. Metadata identity is observation, not
 * mutation authority. Index entries are byte/line anchors (not retained text),
 * adaptively thinned; all clean chunks participate in a byte-accounted LRU.
 * Dirty bytes and undo belong to the editor and are never silently evicted here.
 */
export function createWorkspaceDocument(files: WorkspaceFilesPort, path: string,
  options: WorkspaceDocumentOptions = {}): WorkspaceDocument {
  if (!files.readRange) throw new Error('Ranged reads are unavailable on this host')
  const chunkBytes = Math.min(128 * 1024, positive(options.chunkBytes ?? 128 * 1024, 'chunk size'))
  const budget = nonnegative(options.cleanChunkBudgetBytes ?? 2 * 1024 * 1024, 'clean chunk budget')
  const maxIndex = Math.max(2, positive(options.maxIndexEntries ?? 4096, 'index budget'))
  let stride = positive(options.indexStrideLines ?? 1024, 'line index stride')
  let version: string | undefined, byteLength: number | undefined, disposed = false, cleanBytes = 0
  let anchors: Anchor[] = [{ line: 1, offset: 0 }]
  const cache = new Map<number, { range: WorkspaceRange; bytes: number }>()
  const check = (signal?: AbortSignal, expected?: string) => {
    signal?.throwIfAborted()
    if (disposed) throw new Error('Workspace document is disposed')
    if (expected !== undefined && version !== undefined && version !== expected) throw new WorkspaceDocumentStaleError()
  }
  function accept(range: WorkspaceRange) {
    if (version !== undefined && version !== range.version) throw new WorkspaceDocumentStaleError()
    if (range.kind !== 'text') throw new Error('Binary content cannot be navigated by source line')
    version ??= range.version
    byteLength ??= range.byteLength
    if (byteLength !== range.byteLength) throw new WorkspaceDocumentStaleError()
  }
  async function verify(signal?: AbortSignal, expected?: string) {
    check(signal, expected)
    if (version === undefined) return
    const basis = await files.readRange!(path, { offset: 0, length: 0, version }, signal)
    check(signal, expected); accept(basis)
  }
  async function load(offset: number, signal?: AbortSignal, retain = true): Promise<WorkspaceRange> {
    check(signal)
    const cached = retain ? cache.get(offset) : undefined
    if (cached) {
      await verify(signal)
      cache.delete(offset); cache.set(offset, cached)
      return cached.range
    }
    const range = await files.readRange!(path, { offset, length: chunkBytes, version }, signal)
    check(signal); accept(range)
    if (range.nextOffset <= offset && range.nextOffset < range.byteLength) throw new Error('Workspace range did not advance')
    if (retain) {
      // Account conservatively for retained UTF-16 strings, not just UTF-8 bytes.
      const bytes = Math.max(Buffer.byteLength(range.text), range.text.length * 2) + 128
      if (bytes <= budget) {
        while (cleanBytes + bytes > budget && cache.size) {
          const first = cache.keys().next().value!
          cleanBytes -= cache.get(first)!.bytes; cache.delete(first)
        }
        cache.set(offset, { range, bytes }); cleanBytes += bytes
      }
    }
    return range
  }
  function remember(line: number, offset: number) {
    if ((line - 1) % stride || anchors.some(anchor => anchor.line === line)) return
    anchors.push({ line, offset }); anchors.sort((a, b) => a.line - b.line)
    while (anchors.length > maxIndex) {
      stride *= 2
      anchors = anchors.filter(anchor => (anchor.line - 1) % stride === 0)
    }
  }
  // CR at a chunk's end is resolved with at most one byte of next-chunk state;
  // anchors never point between CR and LF. UTF-8 newline bytes cannot occur in
  // the middle of a scalar, so indexing does not need whole-line decoding.
  function scan(range: WorkspaceRange, state: IndexState, target = Infinity): number | undefined {
    const bytes = Buffer.from(range.text)
    let i = 0
    const emit = (offset: number) => {
      state.line++; remember(state.line, offset)
      return state.line === target ? offset : undefined
    }
    if (state.pendingCR) {
      state.pendingCR = false
      if (bytes[0] === 10) i = 1
      const found = emit(range.offset + i)
      if (found !== undefined) return found
    }
    for (; i < bytes.length; i++) {
      if (bytes[i] !== 10 && bytes[i] !== 13) continue
      if (bytes[i] === 13) {
        if (i + 1 === bytes.length && range.truncated) { state.pendingCR = true; break }
        if (bytes[i + 1] === 10) i++
      }
      const found = emit(range.offset + i + 1)
      if (found !== undefined) return found
    }
    state.offset = range.nextOffset
    return undefined
  }
  const document: WorkspaceDocument = {
    path, get version() { return version }, get byteLength() { return byteLength },
    capabilities: Object.freeze({ ranged: true, editable: false }),
    async readRange(request, signal) {
      check(signal, request.version)
      nonnegative(request.offset, 'range offset'); nonnegative(request.length, 'range length')
      await verify(signal, request.version)
      const range = await load(request.offset, signal)
      check(signal, request.version)
      return clipRange(range, Math.min(chunkBytes, request.length))
    },
    async readWindow(request, signal) {
      check(signal, request.version)
      const line = positive(request.startLine, 'positive source line')
      const maxBytes = Math.min(chunkBytes, positive(request.maxBytes ?? chunkBytes, 'window size'))
      const lineCount = positive(request.lineCount ?? 1000, 'line count')
      await verify(signal, request.version)
      let anchor = anchors[0]!
      for (const candidate of anchors) { if (candidate.line > line) break; anchor = candidate }
      const state: IndexState = { ...anchor, pendingCR: false }
      let offset = anchor.offset
      for (;;) {
        const range = await load(offset, signal)
        check(signal, request.version)
        let found = state.line === line && !state.pendingCR ? offset : scan(range, state, line)
        if (found !== undefined && found >= range.nextOffset && range.truncated) {
          offset = range.nextOffset
          // A target after a trailing CRLF starts in the following chunk.
          if (offset >= range.byteLength) found = offset
          else continue
        }
        if (found !== undefined) {
          const prefix = found - range.offset
          const bytes = Buffer.from(range.text)
          const tail = bytes.subarray(Math.max(0, prefix))
          const clipped = clipRange({ ...range, offset: found, text: tail.toString('utf8') }, maxBytes)
          let count = 0, end = clipped.text.length
          const newline = /\r\n|\r|\n/g
          for (let match; (match = newline.exec(clipped.text));) {
            if (++count === lineCount) { end = match.index + match[0].length; break }
          }
          const text = clipped.text.slice(0, end)
          const nextOffset = found + Buffer.byteLength(text)
          const truncated = range.truncated || nextOffset < range.nextOffset
          return { ...range, text, offset: found, nextOffset, truncated,
            startLine: line, endLine: line + (text.match(/\r\n|\r|\n/g)?.length ?? 0),
            lineTruncated: truncated && !/[\r\n]$/.test(text) }
        }
        if (!range.truncated || range.nextOffset >= range.byteLength) throw new Error(`Source ends before line ${line}`)
        if (range.nextOffset <= offset) throw new Error('Workspace range did not advance')
        offset = range.nextOffset
      }
    },
    async *searchLiteral(query, searchOptions = {}, signal) {
      check(signal)
      if (!query) return
      if (Buffer.byteLength(query) > 64 * 1024) throw new Error('Literal query exceeds 64 KiB')
      const maxResults = nonnegative(searchOptions.maxResults ?? Number.MAX_SAFE_INTEGER, 'result limit')
      if (!maxResults) return
      await verify(signal)
      let offset = 0, carry = '', line = 1, byteOffset = 0, previousCR = false, prefix = '', prefixClipped = false, hits = 0
      const advance = (text: string) => {
        if (!text) return
        const newline = /\r\n|\r|\n/g
        let lastEnd = 0, broke = false
        for (let match; (match = newline.exec(text));) {
          if (!(match.index === 0 && match[0] === '\n' && previousCR)) line++
          lastEnd = match.index + match[0].length; broke = true
        }
        if (broke) { prefix = ''; prefixClipped = false }
        const tail = text.slice(lastEnd)
        const available = Math.max(0, 500 - prefix.length)
        prefix += scalarPrefix(tail, available)
        prefixClipped ||= tail.length > available
        previousCR = text.endsWith('\r')
        byteOffset += Buffer.byteLength(text)
      }
      const index: IndexState = { line: 1, offset: 0, pendingCR: false }
      for (;;) {
        const range = await load(offset, signal, false) // streaming never retains scanned chunks
        scan(range, index)
        const text = carry + range.text
        const last = !range.truncated || range.nextOffset >= range.byteLength
        let safeEnd = last ? text.length : Math.max(0, text.length - query.length + 1)
        if (safeEnd > 0 && safeEnd < text.length && /[\uDC00-\uDFFF]/.test(text[safeEnd]!) && /[\uD800-\uDBFF]/.test(text[safeEnd - 1]!)) safeEnd--
        let cursor = 0, at = text.indexOf(query)
        while (at !== -1 && at < safeEnd) {
          advance(text.slice(cursor, at))
          const suffix = text.slice(at).split(/[\r\n]/, 1)[0]!
          const raw = prefix + suffix
          check(signal)
          yield { path, version: version!, line, byteOffset, preview: scalarPrefix(raw, 500),
            previewTruncated: prefixClipped || raw.length > 500 || (!last && !/[\r\n]/.test(text.slice(at))) }
          // Consumer backpressure: do not read ahead; on resumption revalidate
          // even when the next match is in the same previously fetched chunk.
          await verify(signal)
          if (++hits >= maxResults) return
          cursor = at + query.length
          advance(text.slice(at, cursor))
          at = text.indexOf(query, cursor)
        }
        const consumed = Math.max(cursor, safeEnd)
        advance(text.slice(cursor, consumed)); carry = text.slice(consumed)
        if (last) return
        offset = range.nextOffset
      }
    },
    async captureSmall(signal) {
      check(signal)
      const snapshot = await files.readFile(path, signal)
      check(signal)
      if (snapshot.truncated || snapshot.byteLength > 256 * 1024) throw new Error('Large documents require bounded ranges')
      if (version !== undefined && snapshot.fileVersion !== version) throw new WorkspaceDocumentStaleError()
      return snapshot
    },
    cacheStats: () => ({ cleanBytes, cleanChunks: cache.size, indexEntries: anchors.length, indexStrideLines: stride }),
    dispose() { disposed = true; cache.clear(); cleanBytes = 0; anchors = [] },
  }
  return document
}

function scalarPrefix(text: string, limit: number): string {
  let end = Math.min(text.length, limit)
  if (end > 0 && end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
  return text.slice(0, end)
}

function clipRange(range: WorkspaceRange, maxBytes: number): WorkspaceRange {
  const bytes = Buffer.from(range.text)
  let end = Math.min(bytes.length, maxBytes)
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--
  const text = bytes.subarray(0, end).toString('utf8')
  const nextOffset = range.offset + end
  return { ...range, text, nextOffset, truncated: range.truncated || nextOffset < range.nextOffset }
}
