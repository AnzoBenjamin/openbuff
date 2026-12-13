import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import { createEditorPrivateStorage } from '../editor/editor-private-storage'
import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { createWorkspaceSelectionAttachment, type WorkspaceSourceSelection } from './source-selection'
import { isReanchorableReviewPatch, reanchorReviewNote, type WorkspaceReviewCapture } from './workspace-review-reanchor'

import type { WorkspaceGitComparison } from './workspace-git'

export { reanchorReviewNote }
export type { WorkspaceReviewCapture, WorkspaceReviewReanchor } from './workspace-review-reanchor'

const MAX_RECORD = 48 * 1024
const MAX_NOTES = 128
const MAX_FRAGMENT = 20 * 1024
const MAX_ROW_KEY = 8192
const MAX_VIEWED = 512
const MAX_VIEWED_RECORD = 128 * 1024
const VIEWED_FILE = 'review-viewed.v1.json'
export const MAX_WORKSPACE_REVIEW_MESSAGE_BYTES = 2 * 1024
export const MAX_WORKSPACE_REVIEW_REPLIES = 8
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

export interface WorkspaceReviewAnchor {
  path: string
  rowKey?: string
  /** Exact Git checkout identity, set by reviewAnchor for scoped single-file patches. */
  checkout?: string
  comparisonKey?: string
  overview?: true
  revision: string
  /** One-based selection range in the original captured diff (not the excerpt). */
  startLine: number
  endLine: number
  /** Original-file coordinates at the start of the selection, if present. */
  oldLine?: number
  newLine?: number
  patch: string
}

export interface WorkspaceReviewReply {
  message: string
  createdAt: number
}

export interface WorkspaceReviewNote extends WorkspaceReviewAnchor {
  id: string
  message: string
  createdAt: number
  resolved: boolean
  /** Absent on older notes. Replies never modify the original capture. */
  replies?: readonly WorkspaceReviewReply[]
}

export interface WorkspaceReviewPort {
  list(): Promise<WorkspaceReviewNote[]>
  add(anchor: WorkspaceReviewAnchor, message: string): Promise<WorkspaceReviewNote>
  resolve(id: string): Promise<WorkspaceReviewNote>
  reply?(id: string, message: string): Promise<WorkspaceReviewNote>
  markViewed?(rowKey: string, revision: string): Promise<void>
  isViewed?(rowKey: string, revision: string): Promise<boolean>
}

type WorkspaceReviewStore = Required<WorkspaceReviewPort>
export type WorkspaceReviewFilter = 'unresolved' | 'all'
export type WorkspaceReviewExportFormat = 'markdown' | 'json'
export type WorkspaceReviewLiveStatus = 'current' | 'outdated' | 'unknown'
export type WorkspaceReviewSide = 'old' | 'new' | 'both' | 'unknown'
type ReviewRevision = (note: WorkspaceReviewNote) => string | undefined

function coordinates(header: string): [number, number] | undefined {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?: |$)/.exec(header)
  if (!match) return undefined
  const result = [Number(match[1]), Number(match[2])] as [number, number]
  return result.every(Number.isSafeInteger) ? result : undefined
}

export function reviewHunkLines(patch: string): number[] {
  return patch.split('\n').flatMap((line, i) => coordinates(line) ? [i + 1] : [])
}

/** Row IDs stay stable across comparisons. Bind the requested scope separately,
 * including the explicit parent or pinned stash, while named branch tips may move. */
export function reviewComparisonKey(comparison: WorkspaceGitComparison): string {
  return digest(JSON.stringify([comparison.kind ?? 'branch', comparison.ref, comparison.parent,
    comparison.stashComponent, comparison.kind === 'stash' ? comparison.refRevision :
      comparison.kind === 'commit' ? comparison.target : undefined]))
}

/** Presentation coordinates only; never use these to construct mutation patches. */
export function reviewAnchor(
  selection: WorkspaceSourceSelection, capturedPatch: string, scope?: Pick<WorkspaceReviewCapture, 'rowKey' | 'checkout' | 'comparisonKey'>,
): WorkspaceReviewAnchor | undefined {
  if (selection.kind !== 'changes' || !selection.revision || selection.truncated || selection.startLine < 1 || selection.endLine < selection.startLine) return
  const lines = capturedPatch.split('\n')
  const start = selection.startLine - 1, end = selection.endLine - 1
  if (end >= lines.length || lines.slice(start, end + 1).join('\n') !== selection.text) return
  let hunk = start
  while (hunk >= 0 && !coordinates(lines[hunk]!)) hunk--
  if (hunk < 0 || lines.slice(hunk + 1, end + 1).some(line => !/^[ +\\-]/.test(line))) return
  const [oldBase, newBase] = coordinates(lines[hunk]!)!
  const fragment = [lines[hunk], ...lines.slice(Math.max(start, hunk + 1), end + 1)].join('\n')
  if (Buffer.byteLength(fragment) > MAX_FRAGMENT) return
  const before = lines.slice(hunk + 1, start)
  const at = lines[start]![0]
  return {
    path: selection.path, revision: selection.revision, startLine: selection.startLine, endLine: selection.endLine,
    ...(scope ? { rowKey: scope.rowKey } : {}),
    ...(scope?.comparisonKey ? { comparisonKey: scope.comparisonKey } : {}),
    ...(scope?.checkout && isReanchorableReviewPatch(capturedPatch) ? { checkout: scope.checkout } : {}),
    ...(at === '-' || at === ' ' ? { oldLine: oldBase + before.filter(line => line[0] === '-' || line[0] === ' ').length } : {}),
    ...(at === '+' || at === ' ' ? { newLine: newBase + before.filter(line => line[0] === '+' || line[0] === ' ').length } : {}),
    patch: fragment,
  }
}

export function reviewOverviewAnchor(scope: string, entries: readonly { id: string; path: string; basis?: { checkout: string; revision: string } }[]): WorkspaceReviewAnchor | undefined {
  const checkout = entries[0]?.basis?.checkout
  if (!checkout || entries.length > 1000 || !entries.every(entry => entry.basis?.checkout === checkout)) return undefined
  const stamps = entries.map(entry => JSON.stringify([entry.id, entry.path, entry.basis!.revision])).sort()
  const rowKey = `review-scope:${digest(JSON.stringify([checkout, scope]))}`
  const revision = `sha256:${digest(JSON.stringify([rowKey, stamps]))}`
  const patch = ['Review-wide change inventory (path and revision):', ...stamps].join('\n')
  if (Buffer.byteLength(patch) > MAX_FRAGMENT) return undefined
  return { path: 'Review overview', overview: true, checkout, rowKey, revision, startLine: 1, endLine: stamps.length + 1, patch }
}

/** Only a live revision supplied for this exact anchor can establish staleness. */
export function reviewLiveStatus(note: WorkspaceReviewNote, liveRevision?: string): WorkspaceReviewLiveStatus {
  return !liveRevision ? 'unknown' : liveRevision === note.revision ? 'current' : 'outdated'
}

/** Diff sides present in the immutable excerpt, not a remapping to live source. */
export function reviewSide(patch: string): WorkspaceReviewSide {
  const [header, ...lines] = patch.split('\n')
  if (!header || !coordinates(header.replace(/\r$/, ''))) return 'unknown'
  const old = lines.some(line => line.startsWith('-') || line.startsWith(' '))
  const added = lines.some(line => line.startsWith('+') || line.startsWith(' '))
  if (old && added) return 'both'
  return old ? 'old' : added ? 'new' : 'unknown'
}

export function filterReviewNotes(notes: readonly WorkspaceReviewNote[], filter: WorkspaceReviewFilter): readonly WorkspaceReviewNote[] {
  return filter === 'all' ? notes : notes.filter(note => !note.resolved)
}

function fenced(value: string, language: string) {
  const maxRun = (marker: RegExp) => {
    let max = 2
    for (const match of value.matchAll(marker)) max = Math.max(max, match[0].length)
    return max + 1
  }
  const ticks = maxRun(/`+/g), tildes = maxRun(/~+/g)
  const fence = ticks <= tildes ? '`'.repeat(ticks) : '~'.repeat(tildes)
  return `${fence}${language}\n${value}\n${fence}`
}

/** In-memory report; it never exports to disk, reads live files, or queues a prompt. */
export function createReviewExport(
  notes: readonly WorkspaceReviewNote[], revision: ReviewRevision, format: WorkspaceReviewExportFormat, filter: WorkspaceReviewFilter,
  currentCapture?: WorkspaceReviewCapture,
): OutputDocument {
  const entries = filterReviewNotes(notes, filter).map(note => {
    const observed = revision(note)
    const liveRevision = validRevision(observed) ? observed : undefined
    const reanchor = currentCapture && currentCapture.revision === liveRevision ? reanchorReviewNote(note, currentCapture) : undefined
    return {
      id: note.id, path: note.path, rowKey: note.rowKey ?? null, revision: note.revision,
      liveRevision: liveRevision ?? null, status: reviewLiveStatus(note, liveRevision), side: reviewSide(note.patch),
      range: { startLine: note.startLine, endLine: note.endLine, oldLine: note.oldLine ?? null, newLine: note.newLine ?? null },
      ...(note.comparisonKey ? { comparisonKey: note.comparisonKey } : {}),
      ...(note.overview ? { scope: 'review-overview' } : {}),
      ...(reanchor ? { reanchor } : {}),
      createdAt: note.createdAt, resolved: note.resolved, message: note.message, patch: note.patch,
      replies: (note.replies ?? []).map(({ message, createdAt }) => ({ message, createdAt })),
    }
  })
  const text = format === 'json' ? JSON.stringify({ version: 1, filter, notes: entries }, null, 2) : [
    '# Review notes', `Filter: ${filter} · Report version: 1`,
    ...entries.map(({ message, patch, replies, ...metadata }, i) => [
      `## Note ${i + 1}`, fenced(JSON.stringify(metadata, null, 2), 'json'),
      '### Note', fenced(message, 'text'), metadata.scope ? '### Retained review inventory' : '### Retained patch excerpt', fenced(patch, metadata.scope ? 'text' : 'diff'),
      ...replies.map((reply, index) => `### Reply ${index + 1} · ${reply.createdAt}\n\n${fenced(reply.message, 'text')}`),
    ].join('\n\n')),
  ].join('\n\n')
  const id = `workspace-review:${filter}:${format}`
  const document = createTextDocument({
    id, title: `Review notes · ${format === 'json' ? 'JSON' : 'Markdown'}`, kind: format, text,
    notice: 'Private retained notes · live status at export · copy the whole report section for exact text',
  })
  const whole = `${id}:whole`
  document.landmarks.splice(0, document.landmarks[0]?.line === 0 ? 1 : 0,
    { id: whole, label: 'Whole report (exact)', level: 1, line: 0 })
  return document
}

export function createReviewSelection(root: string, note: WorkspaceReviewNote, currentRevision?: string): WorkspaceSourceSelection {
  const selection: WorkspaceSourceSelection = {
    root, path: note.path, kind: 'changes', startLine: note.startLine, endLine: note.endLine,
    revision: note.revision, truncated: false,
    text: [
      `Review request (${currentRevision === note.revision ? 'matching capture' : 'historical capture; verify the live basis'}):`,
      note.message,
      ...(note.oldLine !== undefined || note.newLine !== undefined ? [`Source coordinate: old ${note.oldLine ?? '—'}, new ${note.newLine ?? '—'}`] : []),
      '', note.overview ? 'Retained review inventory:' : 'Retained patch excerpt:', note.patch,
    ].join('\n'),
  }
  const replies = note.replies ?? []
  // Try only complete replies; neither their size nor the attachment wrapper can
  // crowd out the captured note, revision, range or excerpt.
  for (let count = Math.min(replies.length, MAX_WORKSPACE_REVIEW_REPLIES); replies.length && count >= 0; count--) {
    const omitted = replies.length - count
    const candidate = { ...selection, text: [
      selection.text, '', 'Captured replies:',
      ...replies.slice(0, count).map((reply, index) => `Reply ${index + 1}:\n${reply.message}`),
      ...(omitted ? [`${omitted} ${omitted === 1 ? 'reply' : 'replies'} omitted to fit the attachment limit.`] : []),
    ].join('\n') }
    if (createWorkspaceSelectionAttachment(candidate, 'review-size-check')) return candidate
  }
  return selection
}

const validMessage = (value: unknown) => typeof value === 'string' && !!value.trim() && Buffer.byteLength(value) <= MAX_WORKSPACE_REVIEW_MESSAGE_BYTES
const validRowKey = (value: unknown) => typeof value === 'string' && Buffer.byteLength(value) <= MAX_ROW_KEY
const validRevision = (value: unknown): value is string => typeof value === 'string' && !!value && value.length <= 1024
const validReply = (reply: unknown): reply is WorkspaceReviewReply => {
  const value = reply as WorkspaceReviewReply
  return !!value && validMessage(value.message) && Number.isSafeInteger(value.createdAt)
}

const validate = (value: unknown, expectedId: string): WorkspaceReviewNote => {
  const note = value as WorkspaceReviewNote
  const line = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
  if (!note || note.id !== expectedId || !uuid.test(note.id) || typeof note.resolved !== 'boolean' || !Number.isSafeInteger(note.createdAt) ||
      !validMessage(note.message) ||
      typeof note.path !== 'string' || !note.path || Buffer.byteLength(note.path) > 4096 || note.path.includes('\0') ||
      (note.rowKey !== undefined && !validRowKey(note.rowKey)) || (note.checkout !== undefined && !validRevision(note.checkout)) ||
      (note.comparisonKey !== undefined && (typeof note.comparisonKey !== 'string' || !/^[0-9a-f]{64}$/.test(note.comparisonKey))) ||
      (note.overview !== undefined && note.overview !== true) || !validRevision(note.revision) || typeof note.patch !== 'string' || !note.patch ||
      Buffer.byteLength(note.patch) > MAX_FRAGMENT || !line(note.startLine) || !line(note.endLine) || note.endLine < note.startLine ||
      (note.oldLine !== undefined && !line(note.oldLine)) || (note.newLine !== undefined && !line(note.newLine)) ||
      (note.replies !== undefined && (!Array.isArray(note.replies) || note.replies.length > MAX_WORKSPACE_REVIEW_REPLIES || !note.replies.every(validReply))))
    throw new Error('Invalid workspace review note')
  return note
}

type ViewedKey = [rowKey: string, revision: string]
const validViewedKey = (key: unknown): key is ViewedKey => Array.isArray(key) && key.length === 2 &&
  !!key[0] && validRowKey(key[0]) && validRevision(key[1])
const sameViewedKey = (a: ViewedKey, b: ViewedKey) => a[0] === b[0] && a[1] === b[1]

// Serialize cooperating stores in this process so reopening doesn't leave a
// separate read/modify/write lane for the same physical worktree.
const queues = new Map<string, Promise<unknown>>()
function enqueue<T>(identity: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(identity) ?? Promise.resolve()).then(work)
  const tail = next.catch(() => {})
  queues.set(identity, tail)
  void tail.then(() => { if (queues.get(identity) === tail) queues.delete(identity) })
  return next
}

/** Separate private, bounded records; never writes project files or starts an agent. */
export function createWorkspaceReviewStore(root: string, stateDir: string): WorkspaceReviewStore {
  const absoluteRoot = path.resolve(root)
  const storage = createEditorPrivateStorage(absoluteRoot, path.resolve(stateDir))
  type Directory = Awaited<ReturnType<typeof storage.openRecoveryDirectory>>
  let pinned: string | undefined
  let serial: Promise<unknown> = Promise.resolve()
  function withDirectory<T>(create: boolean, work: (dir: Directory) => Promise<T>, ifMissing?: () => T): Promise<T> {
    const next = serial.then(async () => {
      let identity: string
      try {
        const canonical = await realpath(absoluteRoot)
        const stat = await lstat(canonical, { bigint: true })
        if (!stat.isDirectory()) throw new Error('Review scope is not a directory')
        identity = digest(JSON.stringify([canonical, String(stat.dev), String(stat.ino)]))
      } catch (error) { if (ifMissing && missing(error)) return ifMissing(); throw error }
      if (pinned !== undefined && pinned !== identity) throw new Error('Review workspace identity changed')
      pinned = identity
      return enqueue(identity, async () => {
        let dir: Directory
        try { dir = await storage.openRecoveryDirectory(identity, create) }
        catch (error) { if (ifMissing && missing(error)) return ifMissing(); throw error }
        try { return await work(dir) } finally { await dir.close() }
      })
    })
    serial = next.catch(() => {})
    return next
  }
  const file = (dir: Directory, name: string) => `${dir.location}/${name}`
  async function ids(dir: Directory) {
    const result: string[] = []
    const entries = await opendir(dir.location)
    for await (const entry of entries) {
      if (!entry.name.endsWith('.json') || !uuid.test(entry.name.slice(0, -5))) continue
      result.push(entry.name.slice(0, -5))
      if (result.length > MAX_NOTES) throw new Error('Review note storage limit exceeded')
    }
    return result
  }
  async function readRecord(dir: Directory, filename: string, limit: number): Promise<unknown> {
    const name = file(dir, filename)
    await dir.verify()
    await storage.verifyPrivateFile(name)
    const handle = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > limit) throw new Error('Review private record exceeds storage limits')
      const bytes = Buffer.alloc(Number(before.size) + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      const after = await lstat(name, { bigint: true })
      if (bytesRead !== Number(before.size) || after.ino !== before.ino || after.dev !== before.dev || after.ctimeNs !== before.ctimeNs) throw new Error('Review private record changed during read')
      await storage.verifyPrivateFile(name)
      await dir.verify()
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)))
    } finally { await handle.close() }
  }
  async function putRecord(dir: Directory, filename: string, bytes: string, limit: number) {
    if (Buffer.byteLength(bytes) > limit) throw new Error('Review private record exceeds storage limits')
    const temporary = `${dir.location}/.${randomUUID()}.review.tmp`
    const handle = await storage.createPrivateFile(temporary)
    try {
      try { await handle.writeFile(bytes, 'utf8'); await handle.sync() } finally { await handle.close() }
      await dir.verify()
      await rename(temporary, file(dir, filename))
      await dir.sync()
    } finally { await unlink(temporary).catch((error) => { if (!missing(error)) throw error }) }
  }
  async function readNote(dir: Directory, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid review note ID')
    return validate(await readRecord(dir, `${id}.json`, MAX_RECORD), id)
  }
  async function putNote(dir: Directory, note: WorkspaceReviewNote) {
    validate(note, note.id)
    await putRecord(dir, `${note.id}.json`, JSON.stringify(note), MAX_RECORD)
    return note
  }
  async function readViewed(dir: Directory): Promise<ViewedKey[]> {
    let value: unknown
    try { value = await readRecord(dir, VIEWED_FILE, MAX_VIEWED_RECORD) }
    catch (error) { if (missing(error)) return []; throw error }
    if (!Array.isArray(value) || value.length > MAX_VIEWED || !value.every(validViewedKey))
      throw new Error('Invalid workspace review viewed state')
    return value
  }
  return {
    list: () => withDirectory(false, async dir => {
      const notes: WorkspaceReviewNote[] = []
      for (const id of await ids(dir)) notes.push(await readNote(dir, id))
      return notes.sort((a, b) => Number(a.resolved) - Number(b.resolved) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    }, () => []),
    add: async (anchor, message) => {
      const { path, rowKey, checkout, revision, startLine, endLine, oldLine, newLine, patch } = anchor
      const id = randomUUID()
      const note = validate({ path, revision, startLine, endLine, patch,
        ...(rowKey === undefined ? {} : { rowKey }), ...(checkout === undefined ? {} : { checkout }),
        ...(anchor.comparisonKey === undefined ? {} : { comparisonKey: anchor.comparisonKey }),
        ...(oldLine === undefined ? {} : { oldLine }),
        ...(newLine === undefined ? {} : { newLine }),
        id, message: message.trim(), createdAt: Date.now(), resolved: false,
      }, id)
      return withDirectory(true, async dir => {
        if ((await ids(dir)).length >= MAX_NOTES) throw new Error('Review note storage limit reached')
        return putNote(dir, note)
      })
    },
    resolve: id => withDirectory(false, async dir => {
      const current = await readNote(dir, id)
      return current.resolved ? current : putNote(dir, { ...current, resolved: true })
    }),
    reply: async (id, message) => {
      const reply = { message: message.trim(), createdAt: Date.now() }
      if (!validReply(reply)) throw new Error('Invalid workspace review reply')
      return withDirectory(false, async dir => {
        const current = await readNote(dir, id)
        const replies = current.replies ?? []
        if (replies.length >= MAX_WORKSPACE_REVIEW_REPLIES) throw new Error('Review reply limit reached')
        return putNote(dir, { ...current, replies: [...replies, reply] })
      })
    },
    markViewed: async (rowKey, revision) => {
      const key: ViewedKey = [rowKey, revision]
      if (!validViewedKey(key)) throw new Error('Invalid workspace review viewed key')
      return withDirectory(true, async dir => {
        const viewed = await readViewed(dir)
        if (viewed.some(item => sameViewedKey(item, key))) return
        const records = [...viewed, key].slice(-MAX_VIEWED).map(item => JSON.stringify(item))
        let size = 1 + records.reduce((sum, item) => sum + Buffer.byteLength(item) + 1, 0)
        // Keep the newest marks under both byte and count limits.
        let first = 0
        while (size > MAX_VIEWED_RECORD && first < records.length - 1) size -= Buffer.byteLength(records[first++]!) + 1
        await putRecord(dir, VIEWED_FILE, `[${records.slice(first).join(',')}]`, MAX_VIEWED_RECORD)
      })
    },
    isViewed: async (rowKey, revision) => {
      const key: ViewedKey = [rowKey, revision]
      if (!validViewedKey(key)) return false
      return withDirectory(false, async dir => (await readViewed(dir)).some(item => sameViewedKey(item, key)), () => false)
    },
  }
}
