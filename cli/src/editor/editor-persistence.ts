import { createHash, randomUUID } from 'node:crypto'
import { Database } from 'bun:sqlite'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'

import { WorkspaceMutationBroker, NativeRepositoryWriter, withNativeRepositoryAction } from '@openbuff/sdk'
import { EditorRecoveryQueue } from './editor-recovery-queue'
import { createEditorPrivateStorage, type EditorPrivateStorageOptions } from './editor-private-storage'
import { normalizePathSpelling, hasWin32AliasedSegment } from '@codebuff/common/util/project-path-containment'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import { createLocalWorkspaceFiles } from '../workspace/workspace-files'
import { isRepositoryAuthorityEndpoint } from '@codebuff/common/util/repository-authority-endpoint'
import { getCliEnv } from '../utils/env'
import type { FileHandle } from 'node:fs/promises'

export interface EditorRecoverySnapshot {
  path: string
  baseHash: string
  baseText: string
  text: string
  version: number
}
export type EditorSaveResult =
  | { status: 'saved'; revision: string; receiptId: string }
  | { status: 'conflict' | 'unavailable'; message: string }

const MAX_RECORD = 2 * 1024 * 1024
const MAX_RECORDS = 64
const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const within = (root: string, target: string) => {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

function checkedPath(input: string): string {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\\') ||
    path.isAbsolute(input) || /^[a-z]:/i.test(input)) throw new Error('Invalid workspace path')
  const spelling = normalizePathSpelling(input)
  if (!spelling.canonical || spelling.hasTraversalSegment || hasWin32AliasedSegment(input) ||
    input.includes(':') || spelling.canonical.split('/').some(p => p.toLowerCase() === '.git') ||
    isMandatorySensitiveReadPath(spelling.canonical)) throw new Error('Unsafe or sensitive workspace path')
  return spelling.canonical
}

function snapshotValid(value: unknown, expectedPath: string): value is EditorRecoverySnapshot {
  if (!value || typeof value !== 'object') return false
  const s = value as EditorRecoverySnapshot
  return s.path === expectedPath && digest(s.baseHash) && typeof s.baseText === 'string' &&
    typeof s.text === 'string' && Number.isSafeInteger(s.version) && s.version >= 0 &&
    hash(s.baseText) === s.baseHash
}

/** Human-save authority only. Constructing this object performs no filesystem I/O. */
export function createEditorPersistence(root: string, stateDir: string,
  privateStorageOptions: EditorPrivateStorageOptions = {}) {
  const configuredRoot = path.resolve(root)
  const configuredState = path.resolve(stateDir)
  const files = createLocalWorkspaceFiles(configuredRoot)
  const privateStorage = createEditorPrivateStorage(configuredRoot, configuredState, privateStorageOptions)
  let basis: Promise<{ root: string; identity: string }> | undefined
  let broker: Promise<WorkspaceMutationBroker> | undefined
  let writer: Promise<NativeRepositoryWriter | undefined> | undefined
  let recoveryQueue: Pick<EditorRecoveryQueue, 'enqueue' | 'flush' | 'list' | 'discard' | 'close'> | undefined
  let recoveryInit: Promise<void> | undefined
  let recoveryDirectoryHandle: Awaited<ReturnType<typeof recoveryDirectory>> | undefined
  let recoveryVerified = false
  let recoveryFailure: unknown
  let disposed = false
  let disposal: Promise<void> | undefined
  const recoveryAbort = new AbortController()
  const assertLive = () => { if (disposed) throw new Error('Editor persistence is disposed') }
  // Capture once, including absence: a later environment change must not select another writer.
  const repositoryAuthoritySocket = getCliEnv().OPENBUFF_REPOSITORY_AUTHORITY_SOCKET

  async function identity(signal?: AbortSignal) {
    assertLive()
    signal?.throwIfAborted()
    await files.listDirectory('', signal, { limit: 1 })
    basis ??= (async () => {
      const canonical = await realpath(configuredRoot)
      const stat = await lstat(canonical, { bigint: true })
      return { root: canonical, identity: hash(`${canonical}\0${stat.dev}:${stat.ino}`) }
    })()
    const result = await basis
    const stat = await lstat(result.root, { bigint: true })
    if (hash(`${await realpath(configuredRoot)}\0${stat.dev}:${stat.ino}`) !== result.identity) {
      throw new Error('Workspace root changed')
    }
    await files.listDirectory('', signal, { limit: 1 })
    assertLive()
    return result
  }

  async function recoveryDirectory(create: boolean, signal?: AbortSignal) {
    const rootBasis = await identity(signal)
    return privateStorage.openRecoveryDirectory(rootBasis.identity, create, signal)
  }

  async function readRecord(location: string, expectedPath: string | undefined, rootIdentity: string,
    directory?: Awaited<ReturnType<typeof recoveryDirectory>>) {
    await directory?.verify()
    const pathStat = await lstat(location, { bigint: true })
    await privateStorage.verifyPrivateFile(location)
    const fd = await open(location, privateStorage.platform === 'win32' ? constants.O_RDONLY | constants.O_NONBLOCK
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await fd.stat({ bigint: true })
      if (!stat.isFile() || stat.size > BigInt(MAX_RECORD) || stat.dev !== pathStat.dev || stat.ino !== pathStat.ino)
        throw new Error('Unsafe or replaced recovery record')
      await directory?.verify()
      await privateStorage.verifyPrivateFile(location)
      const bytes = Buffer.alloc(MAX_RECORD + 1)
      let count = 0
      while (count < bytes.length) {
        const { bytesRead } = await fd.read(bytes, count, bytes.length - count, count)
        if (!bytesRead) break
        count += bytesRead
      }
      if (count > MAX_RECORD) throw new Error('Recovery record is too large')
      const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)))
      const relative = checkedPath(record.snapshot?.path)
      if (record.schema !== 1 || record.root !== rootIdentity || !snapshotValid(record.snapshot, expectedPath ?? relative) ||
        path.basename(location) !== `${hash(relative)}.json`) {
        throw new Error('Malformed or foreign recovery record')
      }
      await directory?.verify()
      await privateStorage.verifyPrivateFile(location)
      const after = await lstat(location, { bigint: true })
      if (after.dev !== stat.dev || after.ino !== stat.ino) throw new Error('Recovery record changed while reading')
      return record.snapshot as EditorRecoverySnapshot
    } finally { await fd.close() }
  }

  async function ensureRecoveryDatabase(location: string): Promise<void> {
    let created: FileHandle | undefined
    try { created = await privateStorage.createPrivateFile(location) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    if (created) {
      try {
        // A zero-page disk database makes SQLite's hasHotJournal delete even a
        // correctly precreated journal. Materialize page 1 entirely in memory,
        // then flush it through only this call's exclusive creation descriptor.
        // A concurrent factory or a restart must never repair an existing empty
        // file: the creator may still be writing, or may have crashed mid-image.
        const seed = new Database(':memory:')
        let image: Buffer
        try {
          seed.run('PRAGMA user_version = 0')
          image = seed.serialize()
        } finally { seed.close() }
        if (image.length < 512 || image.toString('ascii', 0, 16) !== 'SQLite format 3\0')
          throw new Error('Could not bootstrap private SQLite database')
        await created.writeFile(image)
        await created.sync()
      } finally { await created.close() }
    }
    await privateStorage.verifyPrivateFile(location)
    const stat = await lstat(location, { bigint: true })
    const incomplete = () => new Error('Private SQLite database bootstrap is incomplete; existing bytes were preserved')
    if (stat.size < 512n) throw incomplete()
    const file = await open(location, privateStorage.platform === 'win32' ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const held = await file.stat({ bigint: true }), header = Buffer.alloc(100)
      if (held.dev !== stat.dev || held.ino !== stat.ino) throw incomplete()
      const { bytesRead } = await file.read(header, 0, header.length, 0)
      const encoded = header.readUInt16BE(16), pageSize = encoded === 1 ? 65536 : encoded
      if (bytesRead !== header.length || header.toString('ascii', 0, 16) !== 'SQLite format 3\0' ||
        pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 ||
        held.size < BigInt(pageSize) || held.size % BigInt(pageSize) !== 0n) throw incomplete()
    } finally { await file.close() }
  }

  function createRecoveryQueue(location: string) {
    // SQLite's Windows VFS otherwise uses TokenDefaultOwner for each new
    // rollback journal (Administrators for an elevated token). Precreate it
    // with explicit security before every writing transaction. Never rewrite
    // existing journal ownership or discard a hot journal.
    privateStorage.prepareSqliteJournal(location)
    const queue = new EditorRecoveryQueue(location)
    if (privateStorage.platform !== 'win32') return queue
    const pending = new Map<string, EditorRecoverySnapshot | null>()
    const flush = () => {
      // At most one row can remain pending inside queue after a failed commit.
      // Drain it first; the outer map retains all newer snapshots for retries.
      privateStorage.prepareSqliteJournal(location)
      queue.flush()
      for (const [name, snapshot] of pending) {
        privateStorage.prepareSqliteJournal(location)
        queue.enqueue(name, snapshot)
        pending.delete(name)
      }
    }
    return {
      enqueue(name: string, snapshot: EditorRecoverySnapshot | null) {
        pending.set(name, snapshot ? { ...snapshot } : null)
        flush()
      },
      flush,
      list: () => queue.list(),
      discard(name: string) {
        privateStorage.prepareSqliteJournal(location)
        queue.discard(name)
        pending.delete(name)
      },
      close: () => queue.close(),
    }
  }

  async function locked<T>(directory: Awaited<ReturnType<typeof recoveryDirectory>>,
    signal: AbortSignal | undefined, action: () => Promise<T>) {
    await directory.verify()
    const lockPath = `${directory.location}/authority.sqlite`
    // The persistent inode is never unlinked. SQLite's OS lock disappears on
    // process death, so a crashed recovery write cannot strand the next editor.
    await ensureRecoveryDatabase(lockPath)
    privateStorage.prepareSqliteJournal(lockPath)
    const lock = new Database(lockPath)
    try {
      lock.run('PRAGMA busy_timeout = 0')
      let acquired = false
      for (let attempt = 0; !acquired && attempt < 200; attempt++) {
        signal?.throwIfAborted()
        try { lock.run('BEGIN EXCLUSIVE'); acquired = true } catch (error) {
          if (!/locked|busy/i.test(String(error))) throw error
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      if (!acquired) throw new Error('Recovery storage is busy')
      try { signal?.throwIfAborted(); return await action() } finally { lock.run('ROLLBACK') }
    } finally { lock.close() }
  }

  async function initializeRecovery() {
    assertLive()
    recoveryInit ??= (async () => {
      let directory: Awaited<ReturnType<typeof recoveryDirectory>> | undefined
      try {
        directory = await recoveryDirectory(true, recoveryAbort.signal)
        recoveryAbort.signal.throwIfAborted()
        const location = `${directory.location}/drafts.sqlite`
        await directory.verify()
        await ensureRecoveryDatabase(location)
        // EditorRecoveryQueue sets synchronous=FULL on its own connection and
        // never changes journal mode. Require rollback journaling before opening
        // it: OFF/MEMORY cannot acknowledge durable edits, and WAL needs a
        // different sidecar/checkpoint contract. Do not use Windows directory
        // FlushFileBuffers as a capability probe (it is unsupported). FULL uses
        // SQLite's native journal/database flushes, including on Windows.
        privateStorage.prepareSqliteJournal(location)
        const probe = new Database(location)
        try {
          const mode = probe.query('PRAGMA journal_mode = DELETE').get() as { journal_mode: string }
          if (mode.journal_mode.toLowerCase() !== 'delete') throw new Error('Recovery requires SQLite rollback journaling')
          probe.run('PRAGMA synchronous = FULL')
          const sync = probe.query('PRAGMA synchronous').get() as { synchronous: number }
          if (sync.synchronous !== 2) throw new Error('Recovery requires SQLite FULL synchronous commits')
        } finally { probe.close() }
        recoveryAbort.signal.throwIfAborted()
        recoveryQueue = createRecoveryQueue(location)
        await privateStorage.verifyPrivateFile(location)
        // Flush the initialized DB before advertising recovery. All file flush
        // errors propagate. Windows has no directory fsync: this acknowledges
        // SQLite commits/process-crash recovery, not power-loss namespace
        // durability for newly created directories or legacy JSON renames.
        const databaseFile = await open(location, privateStorage.platform === 'win32' ? constants.O_RDWR
          : constants.O_RDWR | constants.O_NOFOLLOW)
        try { await databaseFile.sync() } finally { await databaseFile.close() }
        await directory.sync()
        recoveryAbort.signal.throwIfAborted()
        recoveryDirectoryHandle = directory
        recoveryVerified = true
        recoveryFailure = undefined
      } catch (error) {
        const queue = recoveryQueue
        recoveryQueue = undefined
        recoveryVerified = false
        recoveryFailure = error
        try { queue?.close() } finally { await directory?.close() }
        throw error
      }
    })().catch(error => { recoveryInit = undefined; throw error })
    return recoveryInit
  }

  return {
    capabilities: {
      get recovery() { return !disposed && recoveryVerified },
      get reason() {
        if (disposed) return 'Editor persistence is disposed'
        if (recoveryVerified) return undefined
        if (recoveryFailure) return message(recoveryFailure)
        return ['linux', 'darwin', 'win32'].includes(privateStorage.platform)
          ? 'Private recovery storage has not completed host permission verification'
          : 'Private editor recovery is unavailable on this host'
      },
    },
    initializeRecovery,
    enqueueRecovery(snapshot: EditorRecoverySnapshot & { dirty: boolean }): void {
      assertLive()
      if (!recoveryQueue) throw new Error('Initialize durable recovery before accepting edits')
      const relative = checkedPath(snapshot.path)
      if (!snapshotValid(snapshot, relative) || Buffer.byteLength(JSON.stringify(snapshot)) > MAX_RECORD - 256)
        throw new Error('Invalid or oversized recovery snapshot')
      const { path: name, baseHash, baseText, text, version } = snapshot
      recoveryQueue.enqueue(relative, snapshot.dirty ? { path: name, baseHash, baseText, text, version } : null)
    },
    async flushRecovery(): Promise<void> { assertLive(); recoveryQueue?.flush() },
    async listRecovery(): Promise<EditorRecoverySnapshot[]> {
      assertLive()
      if (!recoveryQueue) {
        let existing: Awaited<ReturnType<typeof recoveryDirectory>> | undefined
        try {
          existing = await recoveryDirectory(false)
          await lstat(`${existing.location}/drafts.sqlite`)
          await initializeRecovery()
        } catch (error) { if (!missing(error)) throw error } finally { await existing?.close() }
      }
      const records: EditorRecoverySnapshot[] = []
      for (const value of recoveryQueue?.list() ?? []) {
        const relative = checkedPath((value as EditorRecoverySnapshot).path)
        if (!snapshotValid(value, relative)) throw new Error('Malformed durable recovery snapshot')
        records.push(value)
      }
      let directory: Awaited<ReturnType<typeof recoveryDirectory>>
      try { directory = await recoveryDirectory(false) } catch (error) { if (missing(error)) return records; throw error }
      try {
        await directory.verify()
        const { readdir } = await import('node:fs/promises')
        const names = await readdir(directory.location)
        for (const name of names.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(0, MAX_RECORDS)) {
          records.push(await readRecord(`${directory.location}/${name}`, undefined, directory.rootIdentity, directory))
        }
        return records
      } finally { await directory.close() }
    },
    dispose(): Promise<void> {
      if (disposal) return disposal
      // Unmount cleanup cannot await us. Close admission synchronously so a
      // pending lifecycle .then(listRecovery) cannot reopen this owner later.
      disposed = true
      recoveryVerified = false
      recoveryAbort.abort(new Error('Editor persistence is disposed'))
      disposal = (async () => {
        await recoveryInit?.catch(() => undefined)
        const queue = recoveryQueue, directory = recoveryDirectoryHandle
        recoveryQueue = undefined
        recoveryDirectoryHandle = undefined
        try { queue?.close() } finally { await directory?.close() }
      })()
      return disposal
    },
    async createFile(request: { path: string; text: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      return this.fileOperation({ kind: 'create', ...request }, signal)
    },
    async saveAs(request: { path: string; text: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      return this.fileOperation({ kind: 'create', ...request }, signal)
    },
    async moveFile(request: { path: string; destination: string; beforeHash: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      return this.fileOperation({ kind: 'move', ...request }, signal)
    },
    async deleteFile(request: { path: string; beforeHash: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      return this.fileOperation({ kind: 'delete', ...request }, signal)
    },
    async fileOperation(request: { kind: 'create'; path: string; text: string } |
      { kind: 'move'; path: string; destination: string; beforeHash: string } |
      { kind: 'delete'; path: string; beforeHash: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      try {
        const source = checkedPath(request.path)
        const destination = request.kind === 'move' ? checkedPath(request.destination) : source
        if (request.kind === 'move' && destination === source) throw new Error('Move requires a different destination')
        const rootBasis = await identity(signal)
        const before = request.kind === 'create' ? undefined : await files.readFile(source, signal)
        if (before && (before.kind !== 'text' || before.truncated)) throw new Error('File operations require complete UTF-8 bytes')
        if (request.kind !== 'create' && (!digest(request.beforeHash) || hash(before!.text) !== request.beforeHash))
          return { status: 'conflict', message: 'File changed before operation' }
        const text = request.kind === 'create' ? request.text : before!.text
        if (typeof text !== 'string' || Buffer.byteLength(text) > 256 * 1024 || text.includes('\0') ||
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(text)) !== text)
          throw new Error('File operation requires bounded full UTF-8 text')
        const parent = path.posix.dirname(destination)
        await files.listDirectory(parent === '.' ? '' : parent, signal, { limit: 1 })
        // Destination admission does not create missing parents or replace symlinks.
        if (request.kind !== 'delete') {
          try { await lstat(path.join(rootBasis.root, destination)); return { status: 'conflict', message: 'Destination already exists' } }
          catch (error) { if (!missing(error)) throw error }
        }
        await this.writeRecovery({ path: source, baseHash: hash(before?.text ?? ''), baseText: before?.text ?? '',
          text, version: 0 }, signal)
        if (repositoryAuthoritySocket !== undefined && !isRepositoryAuthorityEndpoint(repositoryAuthoritySocket))
          throw new Error('Selected repository authority requires an absolute socket path or local Windows authority named pipe')
        let native: NativeRepositoryWriter | undefined
        if (repositoryAuthoritySocket) {
          writer ??= NativeRepositoryWriter.select(rootBasis.root, repositoryAuthoritySocket)
            .catch(error => { writer = undefined; throw error })
          native = await writer
        }
        await identity(signal)
        signal?.throwIfAborted()
        const absolute = (relative: string) => path.join(rootBasis.root, relative)
        if (native) {
          const id = randomUUID()
          const changes = request.kind === 'create' ? [{ path: source, content: text, basis: null, requireParent: true }]
            : request.kind === 'delete' ? [{ path: source, content: null, basis: `sha256:${request.beforeHash}`, requireParent: true }]
            : [{ path: source, content: null, basis: `sha256:${request.beforeHash}`, requireParent: true },
              { path: destination, content: text, basis: null, requireParent: true,
                ...(process.platform === 'win32' ? { securityFrom: source } : {}),
                mode: (await lstat(absolute(source))).mode & 0o777 }]
          const outcome = await withNativeRepositoryAction({ sessionId: 'human-editor', runId: id, turnId: id,
            taskId: request.kind, actionId: id, attemptId: id }, () => native!.commitTransaction(id, changes))
          if (outcome.transactionId !== id || outcome.status !== 'committed')
            return { status: outcome.status === 'aborted' ? 'conflict' : 'unavailable', message: `Native operation ${outcome.status}; inspect authority journal` }
          return { status: 'saved', revision: hash(text), receiptId: id }
        }
        broker ??= WorkspaceMutationBroker.create({ cwd: rootBasis.root, stateDir: configuredState,
          repositoryAuthoritySocket }).catch(error => { broker = undefined; throw error })
        const authority = await broker
        await identity(signal); signal?.throwIfAborted()
        const result = request.kind === 'create' ? await authority.createExclusive(absolute(source), text)
          : request.kind === 'delete' ? await authority.conditionalDelete(absolute(source), `sha256:${request.beforeHash}`)
            : await authority.conditionalMove(absolute(source), absolute(destination), `sha256:${request.beforeHash}`)
        if (!result.applied) return { status: 'conflict', message: 'File basis or destination changed during operation' }
        if (!result.receipt?.receiptId || result.receipt.authorityKind !== 'cooperative_cas')
          return { status: 'unavailable', message: 'File operation outcome uncertain: no verified receipt' }
        return { status: 'saved', revision: hash(text), receiptId: result.receipt.receiptId }
      } catch (error) {
        return { status: (error as { code?: string }).code === 'basis-conflict' ? 'conflict' : 'unavailable', message: message(error) }
      }
    },
    async save(request: { path: string; beforeHash: string; text: string }, signal?: AbortSignal): Promise<EditorSaveResult> {
      try {
        signal?.throwIfAborted()
        if (repositoryAuthoritySocket !== undefined && !isRepositoryAuthorityEndpoint(repositoryAuthoritySocket)) {
          throw new Error('Selected repository authority requires an absolute socket path or local Windows authority named pipe')
        }
        request = { path: request.path, beforeHash: request.beforeHash, text: request.text }
        const relative = checkedPath(request.path)
        if (!digest(request.beforeHash) || typeof request.text !== 'string' ||
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(request.text)) !== request.text ||
          request.text.includes('\0')) throw new Error('Save requires full UTF-8 text and a raw SHA-256 base hash')
        const rootBasis = await identity(signal)
        const observed = await files.readFile(relative, signal)
        if (observed.kind !== 'text' || observed.truncated) throw new Error('Only complete UTF-8 files can be saved')
        if (hash(observed.text) !== request.beforeHash) return { status: 'conflict', message: 'Source bytes changed since this editor was opened' }
        const privateState = await recoveryDirectory(true, signal)
        await privateState.close()
        if (repositoryAuthoritySocket) {
          writer ??= NativeRepositoryWriter.select(rootBasis.root, repositoryAuthoritySocket)
            .catch(error => { writer = undefined; throw error })
          const native = await writer
          if (native) {
            await identity(signal)
            const current = await files.readFile(relative, signal)
            if (current.kind !== 'text' || current.truncated || hash(current.text) !== request.beforeHash ||
              current.fileVersion !== observed.fileVersion)
              return { status: 'conflict', message: 'Source bytes changed before native save' }
            const id = randomUUID()
            signal?.throwIfAborted()
            const outcome = await withNativeRepositoryAction({ sessionId: 'human-editor', runId: id,
              turnId: id, taskId: 'explicit-save', actionId: id, attemptId: id },
              () => native.commitTransaction(id, [{ path: relative, basis: `sha256:${request.beforeHash}`,
                content: request.text, requireParent: true }]))
            if (outcome.transactionId !== id || outcome.status !== 'committed')
              return { status: outcome.status === 'aborted' ? 'conflict' : 'unavailable',
                message: `Native save ${outcome.status}: ${outcome.reason ?? 'inspect authority journal before retrying'}` }
            return { status: 'saved', revision: hash(request.text), receiptId: id }
          }
        }
        broker ??= WorkspaceMutationBroker.create({ cwd: rootBasis.root, stateDir: configuredState,
          repositoryAuthoritySocket }).catch(error => { broker = undefined; throw error })
        const authority = await broker
        // Authority selection may await a daemon or recovery: revalidate immediately before CAS.
        await identity(signal)
        const current = await files.readFile(relative, signal)
        if (current.kind !== 'text' || current.truncated || hash(current.text) !== request.beforeHash ||
          current.fileVersion !== observed.fileVersion) {
          return { status: 'conflict', message: 'Source bytes changed before save' }
        }
        signal?.throwIfAborted()
        const result = await authority.conditionalCommit(path.join(rootBasis.root, relative), request.text,
          `sha256:${request.beforeHash}`)
        if (!result.applied) return { status: 'conflict', message: 'Source bytes changed during save' }
        if (typeof result.receipt?.receiptId !== 'string' || !result.receipt.receiptId ||
          !Number.isSafeInteger(result.receipt.brokerRevision) || result.receipt.brokerRevision < 1 ||
          result.receipt.authorityKind !== 'cooperative_cas') {
          return { status: 'unavailable', message: 'Save outcome is uncertain: no verified receipt was returned' }
        }
        // A committed receipt wins over an abort delivered after the commit began.
        return { status: 'saved', revision: hash(request.text), receiptId: result.receipt.receiptId }
      } catch (error) {
        if ((error as { code?: string }).code === 'basis-conflict')
          return { status: 'conflict', message: message(error) }
        return { status: 'unavailable', message: message(error) }
      }
    },

    async writeRecovery(snapshot: EditorRecoverySnapshot, signal?: AbortSignal): Promise<void> {
      const relative = checkedPath(snapshot.path)
      if (!snapshotValid(snapshot, relative)) throw new Error('Invalid recovery snapshot')
      // Copy now so a caller cannot mutate the submitted snapshot across an await.
      const copy = { path: snapshot.path, baseHash: snapshot.baseHash, baseText: snapshot.baseText,
        text: snapshot.text, version: snapshot.version }
      if (Buffer.byteLength(JSON.stringify(copy)) > MAX_RECORD - 256) throw new Error('Recovery record is too large')
      const directory = await recoveryDirectory(true, signal)
      try {
        await locked(directory, signal, async () => {
          const { readdir, rename, unlink } = await import('node:fs/promises')
          const filename = `${hash(relative)}.json`
          const destination = `${directory.location}/${filename}`
          await directory.verify()
          const names = await readdir(directory.location)
          if (!names.includes(filename) && names.filter(name => name.endsWith('.json')).length >= MAX_RECORDS) {
            throw new Error('Recovery record limit reached')
          }
          if (names.includes(filename)) await readRecord(destination, relative, directory.rootIdentity, directory)
          const content = JSON.stringify({ schema: 1, root: directory.rootIdentity, snapshot: copy })
          if (Buffer.byteLength(content) > MAX_RECORD) throw new Error('Recovery record is too large')
          const temporary = `${directory.location}/.${randomUUID()}.tmp`
          let fd: FileHandle | undefined
          let temporaryCreated = false
          try {
            fd = await privateStorage.createPrivateFile(temporary)
            temporaryCreated = true
            await privateStorage.verifyPrivateFile(temporary)
            await fd.writeFile(content, 'utf8')
            await fd.sync()
            await fd.close(); fd = undefined
            signal?.throwIfAborted()
            await directory.verify()
            await rename(temporary, destination)
            await directory.sync()
          } finally {
            await fd?.close()
            if (temporaryCreated) await unlink(temporary).catch(error => { if (!missing(error)) throw error })
          }
        })
      } finally { await directory.close() }
    },

    async readRecovery(input: string): Promise<EditorRecoverySnapshot | undefined> {
      let directory: Awaited<ReturnType<typeof recoveryDirectory>> | undefined
      try {
        const relative = checkedPath(input)
        const durable = (await this.listRecovery()).find(record => record.path === relative)
        if (durable) return durable
        directory = await recoveryDirectory(false)
        return await readRecord(`${directory.location}/${hash(relative)}.json`, relative, directory.rootIdentity, directory)
      } catch { return undefined } finally { await directory?.close() }
    },

    async clearRecovery(input: string): Promise<void> {
      const relative = checkedPath(input)
      recoveryQueue?.discard(relative)
      let directory: Awaited<ReturnType<typeof recoveryDirectory>>
      try { directory = await recoveryDirectory(false) } catch (error) { if (missing(error)) return; throw error }
      try {
        await locked(directory, undefined, async () => {
          const { unlink } = await import('node:fs/promises')
          const location = `${directory.location}/${hash(relative)}.json`
          try {
            await readRecord(location, relative, directory.rootIdentity, directory)
            await unlink(location)
            await directory.sync()
          } catch (error) { if (!missing(error)) throw error }
        })
      } finally { await directory.close() }
    },
  }
}
