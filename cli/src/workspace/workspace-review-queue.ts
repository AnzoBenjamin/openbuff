import { isValidPlanSlug } from '@codebuff/common/util/plan-artifacts'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import z from 'zod/v4'

import { createEditorPrivateStorage, nativeMacPrivateAcl, nativeWindowsPrivateAcl } from '../editor/editor-private-storage'
import { AGENT_MODES } from '../utils/constants'
import { canPersistWorkspaceText, parseWorkspaceAttachments } from './workspace-attachment-codec'

import type { QueuedMessage } from '../hooks/use-message-queue'

export interface ReviewQueueScope { root: string; profile: string; chatId: string }
const MAX_BYTES = 8 * 1024 * 1024
const MAX_DATABASE_BYTES = 64 * 1024 * 1024
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const unavailable = () => new Error('Private review queue unavailable or changed. Check the profile and reopen this chat.')
const invalid = () => new Error('Review queue capture is invalid, sensitive or over the recovery limit.')
const at = (name: string) => lstatSync(name, { bigint: true, throwIfNoEntry: false })
const schema = z.strictObject({
  id: z.uuid(), content: z.string().max(1024 * 1024).refine(canPersistWorkspaceText),
  agentMode: z.enum(AGENT_MODES), attachments: z.array(z.unknown()).min(1).max(64),
  compactionPlanSession: z.string().max(256).refine(isValidPlanSlug).refine(canPersistWorkspaceText).optional(),
})

// /review is a separate command that never consumes workspace attachments.
export function hasWorkspaceReview(message: QueuedMessage) {
  return message.attachments.some(item => item.kind === 'text' && item.reviewProvenance !== undefined)
}

function validate(value: unknown, root: string): QueuedMessage[] {
  if (!Array.isArray(value) || value.length > 32) throw invalid()
  const ids = new Set<string>()
  let size = 0
  return value.map(item => {
    const result = schema.safeParse(item)
    if (!result.success || ids.has(result.data.id)) throw invalid()
    const entry = { ...result.data, attachments: parseWorkspaceAttachments(result.data.attachments, root) }
    size += Buffer.byteLength(JSON.stringify(entry))
    if (size > MAX_BYTES || !hasWorkspaceReview(entry)) throw invalid()
    ids.add(entry.id)
    return entry
  })
}

const norm = (value: string) => {
  if (process.platform !== 'win32') return value
  const dos = value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  const rooted = /^[a-z]:$/i.test(dos) ? `${dos}\\` : dos
  return path.resolve(rooted).replaceAll('/', '\\').replace(/[\\]+$/, '').toLowerCase()
}

function workspaceIdentity(root: string) {
  const real = realpathSync.native(root), stat = at(real)
  if (!stat?.isDirectory() || !stat.ino) throw unavailable()
  return hash(JSON.stringify([norm(real), String(stat.dev), String(stat.ino)]))
}

function privateNode(name: string, directory: boolean) {
  const stat = at(name)
  if (!stat || stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) throw unavailable()
  if (process.platform === 'win32') {
    if (directory) nativeWindowsPrivateAcl.verifyDirectory(name)
    else nativeWindowsPrivateAcl.verifyFile(name)
  } else {
    if (stat.uid !== BigInt(process.getuid!()) || (stat.mode & 0o777n) !== (directory ? 0o700n : 0o600n)) throw unavailable()
    if (process.platform === 'darwin') {
      if (directory) nativeMacPrivateAcl.verifyDirectory(name)
      else nativeMacPrivateAcl.verifyFile(name)
    }
  }
  return stat
}

// Queue admission is synchronous. Use the editor's native ACL checks and FULL
// rollback-journal commits so even an immediate process kill needs no exit hook.
export function openWorkspaceReviewQueue({ root, profile, chatId }: ReviewQueueScope) {
  if (!path.isAbsolute(root) || !path.isAbsolute(profile) || !chatId || chatId.length > 256 ||
    !['linux', 'darwin', 'win32'].includes(process.platform)) throw unavailable()
  const identity = workspaceIdentity(root)
  const directory = path.resolve(profile, 'state', 'review-queue')
  let pinnedDirectory: string | undefined
  let pinnedFile: string | undefined
  let basis: string | null = null

  function checkScope() {
    if (workspaceIdentity(root) !== identity) throw unavailable()
  }
  function prepare(create: boolean): { physicalFile: string; key: string } | null {
    checkScope()
    const workspace = realpathSync.native(root)
    // Resolve OS aliases above the profile (including macOS /var and Windows 8.3
    // short TEMP names like RUNNER~1) after checking lexical ancestry for reparse
    // points, and never follow a redirected profile, state directory or database.
    // A cold read creates no files or directories.
    let parent = path.dirname(path.resolve(profile))
    while (!at(parent)) {
      const next = path.dirname(parent)
      if (next === parent) throw unavailable()
      parent = next
    }
    if (process.platform === 'win32') {
      for (let entry = parent; ; entry = path.dirname(entry)) {
        nativeWindowsPrivateAcl.verifyNoReparse(entry)
        if (path.dirname(entry) === entry) break
      }
    }
    const physicalParent = realpathSync.native(parent)
    const physicalProfile = path.join(physicalParent, path.relative(parent, path.resolve(profile)))
    const physical = path.join(physicalParent, path.relative(parent, directory))
    const relative = path.relative(norm(workspace), norm(physical))
    if (!(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))) throw unavailable()
    const key = hash(JSON.stringify([norm(physicalProfile), identity, chatId]))
    let current = physicalParent
    for (const part of path.relative(parent, directory).split(path.sep).filter(Boolean)) {
      current = path.join(current, part)
      const existing = at(current)
      if (!existing) {
        if (pinnedDirectory) throw unavailable()
        if (!create) return null
        if (process.platform === 'win32') nativeWindowsPrivateAcl.createDirectory(current)
        else {
          mkdirSync(current, { mode: 0o700 })
          if (process.platform === 'darwin') nativeMacPrivateAcl.provisionDirectory(current)
        }
      } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
        throw unavailable()
      }
      if (!at(current)?.isDirectory() || at(current)?.isSymbolicLink()) throw unavailable()
      if (process.platform === 'win32') nativeWindowsPrivateAcl.verifyNoReparse(current)
    }
    if (norm(realpathSync.native(physical)) !== norm(physical)) throw unavailable()
    const dir = privateNode(physical, true)
    const dirId = `${dir.dev}:${dir.ino}`
    if (pinnedDirectory && dirId !== pinnedDirectory) throw unavailable()
    pinnedDirectory = dirId
    const physicalFile = path.join(physical, `${identity}.sqlite`)
    if (!at(physicalFile)) {
      if (pinnedFile) throw unavailable()
      if (!create) return null
      // Seed page one before opening the database. SQLite can otherwise delete
      // a pre-created, owner-private Windows journal for a zero-page database.
      const seed = new Database(':memory:')
      try {
        seed.run('CREATE TABLE queues (scope TEXT PRIMARY KEY, digest TEXT NOT NULL, payload BLOB NOT NULL)')
        const win = process.platform === 'win32'
        if (win) nativeWindowsPrivateAcl.createFile(physicalFile)
        const fd = openSync(physicalFile, win ? 'r+' : 'wx', 0o600)
        try { writeFileSync(fd, seed.serialize()); fsyncSync(fd) } finally { closeSync(fd) }
      } finally { seed.close() }
    }
    const file = privateNode(physicalFile, false)
    const fileId = `${file.dev}:${file.ino}`
    if ((pinnedFile && pinnedFile !== fileId) || file.size < 512n || file.size > MAX_DATABASE_BYTES) throw unavailable()
    pinnedFile = fileId
    if (at(`${physicalFile}-wal`) || at(`${physicalFile}-shm`)) throw unavailable()
    if (at(`${physicalFile}-journal`)) privateNode(`${physicalFile}-journal`, false)
    return { physicalFile, key }
  }

  function access(entries?: QueuedMessage[]): QueuedMessage[] {
    const prepared = prepare(entries !== undefined)
    if (!prepared) return []
    const { physicalFile, key } = prepared
    const payload = entries === undefined ? undefined : entries.length ? JSON.stringify({ version: 1, key, entries }) : ''
    if (payload !== undefined) {
      if (Buffer.byteLength(payload) > MAX_BYTES) throw invalid()
      createEditorPrivateStorage(root, path.dirname(physicalFile)).prepareSqliteJournal(physicalFile)
    }
    const db = new Database(physicalFile, { readwrite: true, create: false, strict: true })
    try {
      db.run('PRAGMA busy_timeout = 1000')
      db.run('PRAGMA trusted_schema = OFF')
      db.run('PRAGMA synchronous = FULL')
      db.run('PRAGMA secure_delete = ON')
      const mode = db.query('PRAGMA journal_mode').get() as { journal_mode: string }
      if (mode.journal_mode !== 'delete') throw unavailable()
      if (payload === undefined) {
        const row = db.query(`SELECT digest, CASE WHEN length(payload) <= ? THEN payload END AS bytes
          FROM queues WHERE scope = ?`).get(MAX_BYTES, key) as { digest: string; bytes: Uint8Array | null } | null
        if (!row) return []
        if (!(row.bytes instanceof Uint8Array)) throw invalid()
        const text = new TextDecoder('utf-8', { fatal: true }).decode(row.bytes)
        if (hash(text) !== row.digest) throw invalid()
        const parsed = JSON.parse(text)
        const decoded = validate(parsed.entries, root)
        if (JSON.stringify({ version: 1, key, entries: decoded }) !== text) throw invalid()
        basis = row.digest
        return decoded
      }
      const digest = payload ? hash(payload) : null
      db.run('PRAGMA max_page_count = 16384')
      db.transaction(() => {
        const row = db.query('SELECT digest FROM queues WHERE scope = ?').get(key) as { digest: string } | null
        if ((row?.digest ?? null) !== basis) throw unavailable()
        if (digest) db.query('INSERT OR REPLACE INTO queues VALUES (?, ?, ?)').run(key, digest, Buffer.from(payload))
        else db.query('DELETE FROM queues WHERE scope = ?').run(key)
      }).immediate()
      basis = digest
      return []
    } finally { db.close() }
  }
  return {
    entries: access(),
    checkScope,
    replace(messages: readonly QueuedMessage[]) {
      const entries = validate(messages, root)
      access(entries)
    },
  }
}
