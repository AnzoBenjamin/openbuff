import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import path from 'node:path'

import {
  hasWin32AliasedSegment,
  normalizePathSpelling,
} from '@codebuff/common/util/project-path-containment'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { createWindowsWorkspaceReader, validateWindowsWorkspaceRelative } from './workspace-files-windows'

import type { BigIntStats } from 'node:fs'
import type { WorkspaceHeldPath, WorkspaceReadStat } from './workspace-files-windows'

export type WorkspacePhysicalIdentity = { readonly dev: string; readonly ino: string; readonly birthtimeNs?: string }
export type WorkspaceMutationBasis = {
  readonly native?: WorkspacePhysicalIdentity
  readonly cooperative?: WorkspacePhysicalIdentity
}

export function sameWorkspaceMutationBasis(a: WorkspaceMutationBasis | undefined, b: WorkspaceMutationBasis | undefined): boolean {
  if (!a || !b) return a === b
  const equal = (left: WorkspacePhysicalIdentity, right: WorkspacePhysicalIdentity) =>
    left.dev === right.dev && left.ino === right.ino &&
    (left.birthtimeNs === undefined || right.birthtimeNs === undefined || left.birthtimeNs === right.birthtimeNs)
  if (a.native && b.native && !equal(a.native, b.native)) return false
  if (a.cooperative && b.cooperative && !equal(a.cooperative, b.cooperative)) return false
  return !!((a.native && b.native) || (a.cooperative && b.cooperative))
}

export interface WorkspaceFileEntry {
  name: string
  path: string
  kind: 'directory' | 'file' | 'symlink' | 'other'
}

export interface WorkspaceDirectory {
  path: string
  entries: WorkspaceFileEntry[]
  /** Enumeration stopped early; the sorted entries are only a bounded subset. */
  truncated: boolean
  nextOffset?: number
  revision?: string
}

export interface WorkspaceFileSnapshot {
  path: string
  kind: 'text' | 'binary'
  text: string
  /** Full file size, including bytes beyond the preview. */
  byteLength: number
  truncated: boolean
  /** sha256:<digest>:<captured-byte-count>; a prefix observation, not edit authority. */
  revision: string
  /** Metadata observation only; never edit authority. */
  fileVersion?: string
  /** Captured on the same guarded read as the bytes. A writer must verify it again under its own authority. */
  mutationBasis?: WorkspaceMutationBasis
}

export interface WorkspaceRange {
  path: string
  text: string
  byteLength: number
  offset: number
  nextOffset: number
  version: string
  kind: 'text' | 'binary'
  truncated: boolean
}

export interface WorkspaceFilesPort {
  listDirectory(path: string, signal?: AbortSignal,
    page?: { offset?: number; limit?: number; revision?: string }): Promise<WorkspaceDirectory>
  readFile(path: string, signal?: AbortSignal): Promise<WorkspaceFileSnapshot>
  readRange?(path: string, options: { offset: number; length: number; version?: string },
    signal?: AbortSignal): Promise<WorkspaceRange>
}

const MAX_ENTRIES = 2000
const MAX_PREVIEW_BYTES = 256 * 1024
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const generation = (s: WorkspaceReadStat) =>
  `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`
function nonnegative(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label}`)
  return value
}
function fileSize(s: WorkspaceReadStat): number {
  if (!Number.isSafeInteger(Number(s.size)) || s.size < 0n) throw new Error('Invalid workspace file size')
  return Number(s.size)
}
const sameIdentity = (a: WorkspaceReadStat, b: WorkspaceReadStat) =>
  a.dev === b.dev && a.ino === b.ino
const sameGeneration = (a: WorkspaceReadStat, b: WorkspaceReadStat) =>
  sameIdentity(a, b) && a.size === b.size && a.mode === b.mode &&
  a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink

function checkAbort(signal?: AbortSignal): void {
  signal?.throwIfAborted()
}

function relativePath(input: string): string {
  const spelling = normalizePathSpelling(input)
  if (input.includes('\0') || /^[\\/]/.test(input) || /^[a-z]:/i.test(input) ||
    input.includes('\\') || spelling.hasTraversalSegment ||
    (process.platform === 'win32' && (input.includes(':') || hasWin32AliasedSegment(spelling.canonical)))) {
    throw new Error('Workspace path must be relative and cannot traverse outside the root')
  }
  if (process.platform === 'win32') validateWindowsWorkspaceRelative(spelling.canonical)
  if (spelling.canonical.split('/').some(part => part.toLowerCase() === '.git')) {
    throw new Error('Git internals are not available in the Files browser')
  }
  return spelling.canonical
}

function requireReadable(relative: string, absolute: string): void {
  if (isMandatorySensitiveReadPath(relative) || isMandatorySensitiveReadPath(absolute)) {
    throw new Error('Sensitive file reads are refused in the Files browser')
  }
}

function decodePreview(bytes: Buffer, truncated: boolean): Pick<WorkspaceFileSnapshot, 'kind' | 'text'> {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new Error('Unsupported text encoding: UTF-16. Save the file as UTF-8 to preview it.')
  }
  if (bytes.includes(0)) return { kind: 'binary', text: '' }
  try {
    // Streaming decode discards only an incomplete character at a capped boundary.
    // ignoreBOM preserves a UTF-8 BOM, CRLF and all other source characters.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    return { kind: 'text', text: decoder.decode(bytes, { stream: truncated }) }
  } catch {
    throw new Error('Unsupported text encoding: file is not valid UTF-8. Save it as UTF-8 to preview it.')
  }
}

type HeldPath = WorkspaceHeldPath

/** Local, demand-driven reads only; no persistent descriptors or background work. */
export function createLocalWorkspaceFiles(root: string, options: { editorReadLimit?: number } = {}): WorkspaceFilesPort {
  const previewLimit = options.editorReadLimit ?? MAX_PREVIEW_BYTES
  if (!Number.isSafeInteger(previewLimit) || previewLimit < MAX_PREVIEW_BYTES || previewLimit > 1024 * 1024)
    throw new Error('Invalid editor workspace read bound')
  const configuredRoot = path.resolve(root)
  const pageAnchors = new Map<string, WorkspaceFileEntry>()
  const compareEntry = (a: WorkspaceFileEntry, b: WorkspaceFileEntry) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  let rootBasis: Promise<{ canonicalRoot: string; initialRoot: WorkspaceReadStat }> | undefined
  const windowsWithPath = createWindowsWorkspaceReader(configuredRoot)
  const captureRoot = async () => {
    const canonicalRoot = await realpath(configuredRoot)
    const initialRoot = await lstat(canonicalRoot, { bigint: true })
    if (!initialRoot.isDirectory()) throw new Error('Workspace root must be a directory')
    return { canonicalRoot, initialRoot }
  }
  // Anchor every descendant open to its held parent on Linux. Other POSIX
  // platforms use nofollow opens with fresh ancestor/realpath checks as well.
  const descriptorWalk = process.platform === 'linux'
  const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const directoryFlags = readFlags | constants.O_DIRECTORY
  const fdPath = (held: HeldPath) => descriptorWalk ? `/proc/self/fd/${held.handle.fd}` : held.absolute

  async function withPath<T>(relative: string, directory: boolean, signal: AbortSignal | undefined,
    observe: (target: HeldPath, verify: () => Promise<void>) => Promise<T>): Promise<T> {
    checkAbort(signal)
    if (process.platform === 'win32') return windowsWithPath(relative, directory, signal, observe)
    // Capture identity lazily: mounting Chat must not synchronously read disk,
    // and a missing project is a recoverable browser error, not a render crash.
    rootBasis ??= captureRoot().catch((error) => {
      rootBasis = undefined
      throw error
    })
    const { canonicalRoot, initialRoot } = await rootBasis
    checkAbort(signal)
    if (!constants.O_NOFOLLOW || !constants.O_DIRECTORY || !constants.O_NONBLOCK) {
      throw new Error('Safe nofollow workspace reads are unavailable on this platform')
    }
    const held: HeldPath[] = []
    async function verify(): Promise<void> {
      checkAbort(signal)
      if (await realpath(configuredRoot) !== canonicalRoot) throw new Error('Workspace root changed')
      for (const item of held) {
        const current = await lstat(item.entry, { bigint: true })
        if (!sameIdentity(item.stat, current) || current.isSymbolicLink() ||
          await realpath(fdPath(item)) !== item.absolute ||
          await realpath(item.absolute) !== item.absolute) {
          throw new Error('Workspace path changed during read')
        }
        const descriptor = await item.handle.stat({ bigint: true })
        if (!sameGeneration(item.stat, current) || !sameGeneration(item.stat, descriptor)) {
          throw new Error(item.stat.isFile() ? 'Workspace file changed during read' :
            'Workspace directory changed during read')
        }
        checkAbort(signal)
      }
    }
    async function hold(entry: string, absolute: string, isDirectory: boolean): Promise<HeldPath> {
      checkAbort(signal)
      const before = await lstat(entry, { bigint: true })
      if (before.isSymbolicLink()) throw new Error('Symlink traversal is refused')
      if (isDirectory ? !before.isDirectory() : !before.isFile() || before.nlink !== 1n) {
        throw new Error('Only directories and regular single-link files may be opened')
      }
      const handle = await open(entry, isDirectory ? directoryFlags : readFlags)
      try {
        const stat = await handle.stat({ bigint: true })
        if (!sameGeneration(before, stat)) throw new Error('Workspace path changed during open')
        const item = { handle, stat, entry, absolute }
        held.push(item)
        return item
      } catch (error) {
        await handle.close()
        throw error
      }
    }
    try {
      let target = await hold(canonicalRoot, canonicalRoot, true)
      if (!sameIdentity(initialRoot, target.stat)) throw new Error('Workspace root changed')
      const parts = relative ? relative.split('/') : []
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        target = await hold(path.join(fdPath(target), part), path.join(target.absolute, part),
          i < parts.length - 1 || directory)
      }
      if (!directory && !parts.length) throw new Error('Cannot preview a directory')
      await verify()
      const result = await observe(target, verify)
      await verify()
      return result
    } finally {
      for (const item of held.reverse()) await item.handle.close()
    }
  }

  return {
    async listDirectory(input, signal, page) {
      checkAbort(signal)
      const relative = relativePath(input)
      const offset = nonnegative(page?.offset ?? 0, 'page offset')
      const limit = Math.min(MAX_ENTRIES, nonnegative(page?.limit ?? MAX_ENTRIES, 'page limit'))
      if (!limit) throw new Error('Page limit must be positive')
      return withPath(relative, true, signal, async target => {
        const revision = generation(target.stat)
        if (page?.revision !== undefined && page.revision !== revision) {
          throw new Error('Workspace directory revision changed')
        }
        const dir = target.openDirectory ? await target.openDirectory() :
          await opendir(fdPath(target), { bufferSize: 32 })
        try {
          // Keep only one page in a max-heap. Offset cursors bind the last
          // emitted entry to this exact directory generation; no full inventory.
          const anchorKey = JSON.stringify([relative, revision, offset])
          const after = offset ? pageAnchors.get(anchorKey) : undefined
          if (offset && !after) throw new Error('Directory page cursor expired; restart at the first page')
          const entries: WorkspaceFileEntry[] = []
          const down = (index: number) => {
            for (;;) {
              let largest = index
              for (const child of [index * 2 + 1, index * 2 + 2]) if (child < entries.length && compareEntry(entries[child]!, entries[largest]!) > 0) largest = child
              if (largest === index) break
              ;[entries[index], entries[largest]] = [entries[largest]!, entries[index]!]; index = largest
            }
          }
          const retain = (entry: WorkspaceFileEntry) => {
            if (after && compareEntry(entry, after) <= 0) return
            if (entries.length === limit + 1) { if (compareEntry(entry, entries[0]!) < 0) { entries[0] = entry; down(0) }; return }
            entries.push(entry)
            let index = entries.length - 1
            while (index > 0) { const parent = Math.floor((index - 1) / 2); if (compareEntry(entries[index]!, entries[parent]!) <= 0) break; [entries[index], entries[parent]] = [entries[parent]!, entries[index]!]; index = parent }
          }
          while (true) {
            checkAbort(signal)
            const entry = await dir.read()
            checkAbort(signal)
            if (!entry) break
            if (entry.name.toLowerCase() === '.git') continue
            retain({
              name: entry.name,
              path: relative ? `${relative}/${entry.name}` : entry.name,
              kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' :
                entry.isFile() ? 'file' : 'other',
            })
          }
          entries.sort(compareEntry)
          if (!sameGeneration(target.stat, await target.handle.stat({ bigint: true }))) {
            throw new Error('Workspace directory changed during read')
          }
          const pageEntries = entries.slice(0, limit)
          const truncated = entries.length > limit
          if (truncated && pageEntries.length) {
            pageAnchors.set(JSON.stringify([relative, revision, offset + pageEntries.length]), pageEntries.at(-1)!)
            if (pageAnchors.size > 128) pageAnchors.delete(pageAnchors.keys().next().value!)
          }
          return { path: relative, entries: pageEntries, truncated, revision,
            ...(truncated ? { nextOffset: offset + pageEntries.length } : {}) }
        } finally {
          await dir.close()
        }
      })
    },
    async readFile(input, signal) {
      checkAbort(signal)
      const relative = relativePath(input)
      requireReadable(relative, path.join(configuredRoot, relative))
      return withPath(relative, false, signal, async (target, verify) => {
        requireReadable(relative, target.absolute)
        const byteLength = fileSize(target.stat)
        const length = Math.min(byteLength, previewLimit)
        // Never allocate according to an untrusted file size above this reader's fixed budget.
        const buffer = Buffer.alloc(length)
        let position = 0
        while (position < length) {
          checkAbort(signal)
          const { bytesRead } = await target.handle.read(buffer, position, Math.min(MAX_PREVIEW_BYTES, length - position), position)
          checkAbort(signal)
          if (!bytesRead) throw new Error('Workspace file changed during read')
          position += bytesRead
        }
        await verify()
        const truncated = byteLength > position
        const native = Object.freeze({ dev: String(target.stat.dev), ino: String(target.stat.ino) })
        // On NTFS the cooperative broker uses Node's volume representation.
        // Capture it while the same Windows path is held without write/delete
        // sharing, and require Node to prove the same full NTFS file index.
        // ReFS has 128-bit identifiers; only the native writer is eligible.
        const stat = process.platform !== 'win32' ? target.stat as BigIntStats : target.windowsNtfs
          ? await lstat(target.absolute, { bigint: true }).catch(() => undefined) : undefined
        const cooperative = stat?.isFile() && stat.ino !== 0n && stat.ino === target.stat.ino ? Object.freeze({
          dev: String(stat.dev), ino: String(stat.ino),
          ...(stat.birthtimeNs && stat.birthtimeNs > 0n ? { birthtimeNs: String(stat.birthtimeNs) } : {}),
        }) : undefined
        return {
          path: relative,
          ...decodePreview(buffer, truncated),
          byteLength,
          truncated,
          fileVersion: generation(target.stat),
          mutationBasis: Object.freeze({ native, cooperative }),
          revision: `sha256:${createHash('sha256').update(buffer).digest('hex')}:${position}`,
        }
      })
    },
    async readRange(input, options, signal) {
      checkAbort(signal)
      const relative = relativePath(input)
      requireReadable(relative, path.join(configuredRoot, relative))
      const requestedOffset = nonnegative(options.offset, 'range offset')
      const length = Math.min(MAX_PREVIEW_BYTES, nonnegative(options.length, 'range length'))
      return withPath(relative, false, signal, async (target, verify) => {
        requireReadable(relative, target.absolute)
        const version = generation(target.stat)
        if (options.version !== undefined && options.version !== version) {
          throw new Error('Workspace file version changed')
        }
        const byteLength = fileSize(target.stat)
        const start = Math.min(requestedOffset, byteLength)
        const available = byteLength - start
        const buffer = Buffer.alloc(Math.min(MAX_PREVIEW_BYTES, length ? length + 3 : 0, available))
        let count = 0
        while (count < buffer.length) {
          checkAbort(signal)
          const { bytesRead } = await target.handle.read(buffer, count, buffer.length - count, start + count)
          checkAbort(signal)
          if (!bytesRead) throw new Error('Workspace file changed during read')
          count += bytesRead
        }
        await verify()
        let skip = 0
        // A byte offset can land inside a UTF-8 scalar. Never emit its suffix.
        while (start > 0 && skip < Math.min(3, buffer.length) && (buffer[skip]! & 0xc0) === 0x80) skip++
        const offset = start + skip
        let chunk = buffer.subarray(skip, skip + length)
        // Do not return half a UTF-8 scalar. Use up to three lookahead bytes
        // to finish a scalar that crosses the requested page boundary; if the
        // source itself ends mid-scalar, fatal decoding will report it.
        if (chunk.length) {
          let leadIndex = chunk.length - 1
          while (leadIndex >= 0 && (chunk[leadIndex]! & 0xc0) === 0x80) leadIndex--
          if (leadIndex >= 0) {
            const lead = chunk[leadIndex]!
            const scalarWidth = lead < 0x80 ? 1 : lead >= 0xc2 && lead <= 0xdf ? 2 :
              lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 1
            const scalarEnd = leadIndex + scalarWidth
            if (scalarWidth > chunk.length - leadIndex) {
              const available = buffer.length - skip
              if (available < scalarEnd && start + buffer.length === byteLength) {
                throw new Error('Unsupported text encoding: file ends in incomplete UTF-8')
              }
              chunk = available >= scalarEnd ? buffer.subarray(skip, skip + scalarEnd) : chunk.subarray(0, leadIndex)
            }
          }
        }
        const decoded = decodePreview(chunk, offset + chunk.length < byteLength)
        const consumed = decoded.kind === 'binary' ? chunk.length : Buffer.byteLength(decoded.text)
        const nextOffset = offset + consumed
        return { path: relative, ...decoded, byteLength, offset, nextOffset, version,
          truncated: nextOffset < byteLength }
      })
    },
  }
}
