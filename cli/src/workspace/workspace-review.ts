import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'

import { createEditorPrivateStorage } from '../editor/editor-private-storage'
import type { WorkspaceSourceSelection } from './source-selection'

const MAX_RECORD = 30 * 1024
const MAX_NOTES = 128
const MAX_FRAGMENT = 20 * 1024
const MAX_COMMENT = 2 * 1024
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'

export interface WorkspaceReviewAnchor {
  path: string
  rowKey?: string
  revision: string
  /** Coordinates in the retained patch, including the hunk header. */
  startLine: number
  endLine: number
  oldLine?: number
  newLine?: number
  patch: string
}

export interface WorkspaceReviewNote extends WorkspaceReviewAnchor {
  id: string
  message: string
  createdAt: number
  resolved: boolean
}

export interface WorkspaceReviewPort {
  list(): Promise<WorkspaceReviewNote[]>
  add(anchor: WorkspaceReviewAnchor, message: string): Promise<WorkspaceReviewNote>
  resolve(id: string): Promise<WorkspaceReviewNote>
}

function coordinates(header: string): [number, number] | undefined {
  const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?: |$)/.exec(header)
  if (!match) return undefined
  const result = [Number(match[1]), Number(match[2])] as [number, number]
  return result.every(Number.isSafeInteger) ? result : undefined
}

export function reviewHunkLines(patch: string): number[] {
  return patch.split('\n').flatMap((line, i) => coordinates(line) ? [i + 1] : [])
}

/** Presentation coordinates only; never use these to construct mutation patches. */
export function reviewAnchor(selection: WorkspaceSourceSelection, capturedPatch: string): WorkspaceReviewAnchor | undefined {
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
    ...(at === '-' || at === ' ' ? { oldLine: oldBase + before.filter(line => line[0] === '-' || line[0] === ' ').length } : {}),
    ...(at === '+' || at === ' ' ? { newLine: newBase + before.filter(line => line[0] === '+' || line[0] === ' ').length } : {}),
    patch: fragment,
  }
}

export function createReviewSelection(root: string, note: WorkspaceReviewNote, currentRevision?: string): WorkspaceSourceSelection {
  return {
    root, path: note.path, kind: 'changes', startLine: note.startLine, endLine: note.endLine,
    revision: note.revision, truncated: false,
    text: [
      `Review request (${currentRevision === note.revision ? 'matching capture' : 'historical capture; verify the live basis'}):`,
      note.message,
      ...(note.oldLine !== undefined || note.newLine !== undefined ? [`Source coordinate: old ${note.oldLine ?? '—'}, new ${note.newLine ?? '—'}`] : []),
      '', 'Retained patch excerpt:', note.patch,
    ].join('\n'),
  }
}

const validate = (value: unknown, expectedId: string): WorkspaceReviewNote => {
  const note = value as WorkspaceReviewNote
  const line = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
  if (!note || note.id !== expectedId || !uuid.test(note.id) || typeof note.resolved !== 'boolean' || !Number.isSafeInteger(note.createdAt) ||
      typeof note.message !== 'string' || !note.message.trim() || Buffer.byteLength(note.message) > MAX_COMMENT ||
      typeof note.path !== 'string' || !note.path || Buffer.byteLength(note.path) > 4096 || note.path.includes('\0') ||
      (note.rowKey !== undefined && (typeof note.rowKey !== 'string' || Buffer.byteLength(note.rowKey) > 8192)) ||
      typeof note.revision !== 'string' || !note.revision || note.revision.length > 1024 || typeof note.patch !== 'string' || !note.patch ||
      Buffer.byteLength(note.patch) > MAX_FRAGMENT || !line(note.startLine) || !line(note.endLine) || note.endLine < note.startLine ||
      (note.oldLine !== undefined && !line(note.oldLine)) || (note.newLine !== undefined && !line(note.newLine))) throw new Error('Invalid workspace review note')
  return note
}

/** Separate private, bounded records; never writes project files or starts an agent. */
export function createWorkspaceReviewStore(root: string, stateDir: string): WorkspaceReviewPort {
  const storage = createEditorPrivateStorage(path.resolve(root), path.resolve(stateDir))
  type Directory = Awaited<ReturnType<typeof storage.openRecoveryDirectory>>
  let pinned: string | undefined
  let serial: Promise<unknown> = Promise.resolve()
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = serial.then(work)
    serial = next.catch(() => {})
    return next
  }
  async function directory(create: boolean) {
    const canonical = await realpath(root)
    const stat = await lstat(canonical, { bigint: true })
    if (!stat.isDirectory()) throw new Error('Review scope is not a directory')
    const identity = digest(JSON.stringify([canonical, String(stat.dev), String(stat.ino)]))
    if (pinned !== undefined && pinned !== identity) throw new Error('Review workspace identity changed')
    pinned = identity
    return storage.openRecoveryDirectory(identity, create)
  }
  const file = (dir: Directory, id: string) => `${dir.location}/${id}.json`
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
  async function read(dir: Directory, id: string) {
    if (!uuid.test(id)) throw new Error('Invalid review note ID')
    const name = file(dir, id)
    await dir.verify()
    await storage.verifyPrivateFile(name)
    const handle = await open(name, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > MAX_RECORD) throw new Error('Review note exceeds private record limits')
      const bytes = Buffer.alloc(Number(before.size) + 1)
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      const after = await lstat(name, { bigint: true })
      if (bytesRead !== Number(before.size) || after.ino !== before.ino || after.dev !== before.dev || after.ctimeNs !== before.ctimeNs) throw new Error('Review note changed during read')
      await storage.verifyPrivateFile(name)
      await dir.verify()
      return validate(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead))), id)
    } finally { await handle.close() }
  }
  async function put(dir: Directory, note: WorkspaceReviewNote) {
    validate(note, note.id)
    const bytes = JSON.stringify(note)
    if (Buffer.byteLength(bytes) > MAX_RECORD) throw new Error('Review note exceeds private record limits')
    const temporary = `${dir.location}/.${randomUUID()}.review.tmp`
    const handle = await storage.createPrivateFile(temporary)
    try {
      try { await handle.writeFile(bytes, 'utf8'); await handle.sync() } finally { await handle.close() }
      await dir.verify()
      await rename(temporary, file(dir, note.id))
      await dir.sync()
    } finally { await unlink(temporary).catch((error) => { if (!missing(error)) throw error }) }
    return note
  }
  return {
    list: () => enqueue(async () => {
      let dir: Directory
      try { dir = await directory(false) } catch (error) { if (missing(error)) return []; throw error }
      try {
        const notes: WorkspaceReviewNote[] = []
        for (const id of await ids(dir)) notes.push(await read(dir, id))
        return notes.sort((a, b) => Number(a.resolved) - Number(b.resolved) || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
      } finally { await dir.close() }
    }),
    add: (anchor, message) => {
      const note = { ...anchor, id: randomUUID(), message: message.trim(), createdAt: Date.now(), resolved: false }
      return enqueue(async () => {
        validate(note, note.id)
        const dir = await directory(true)
        try {
          if ((await ids(dir)).length >= MAX_NOTES) throw new Error('Review note storage limit reached')
          return await put(dir, note)
        } finally { await dir.close() }
      })
    },
    resolve: id => enqueue(async () => {
      const dir = await directory(false)
      try {
        const current = await read(dir, id)
        return current.resolved ? current : await put(dir, { ...current, resolved: true })
      } finally { await dir.close() }
    }),
  }
}
