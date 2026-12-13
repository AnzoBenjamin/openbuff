import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { WorkspaceMutationBroker } from '@openbuff/sdk'
import { EditorBuffer } from '../editor-buffer'
import { createEditorPersistence, type EditorRecoverySnapshot } from '../editor-persistence'
import { createLocalWorkspaceFiles } from '../../workspace/workspace-files'
import { supportsWorkspaceFileSymlinks } from '../../workspace/__tests__/fixtures/workspace-files-capabilities'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
let temporary: string
let root: string
let state: string
let source: string
let originalSocket: string | undefined
const restores: Array<() => void> = []
const killChild = (child: ReturnType<typeof Bun.spawn>) => process.platform === 'win32' ? child.kill() : child.kill('SIGKILL')
const snapshot = (overrides: Partial<EditorRecoverySnapshot> = {}): EditorRecoverySnapshot => ({
  path: 'source.ts', baseHash: hash('original\r\n'), baseText: 'original\r\n',
  text: '\ufefflocal edits\r\n🙂', version: 17, ...overrides,
})
const persistence = () => createEditorPersistence(root, state)
const save = (editor = persistence(), text = 'edited\r\n') => editor.save({
  path: 'source.ts', beforeHash: hash('original\r\n'), text,
})
async function recordPath() {
  const roots = await readdir(path.join(state, 'editor-recovery'))
  const directory = path.join(state, 'editor-recovery', roots[0]!)
  return path.join(directory, `${hash('source.ts')}.json`)
}

beforeEach(async () => {
  originalSocket = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  temporary = await mkdtemp(path.join(os.tmpdir(), 'ob-editor-'))
  root = path.join(temporary, 'project')
  state = path.join(temporary, 'state')
  source = path.join(root, 'source.ts')
  await mkdir(root)
  await writeFile(source, 'original\r\n', { mode: 0o751 })
})
afterEach(async () => {
  for (const restore of restores.splice(0).reverse()) restore()
  if (originalSocket === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = originalSocket
  await rm(temporary, { recursive: true, force: true })
})

describe('explicit human editor saves', () => {
  test('construction and absent recovery reads create no state', async () => {
    const editor = persistence()
    expect(await readdir(temporary)).toEqual(['project'])
    expect(await editor.readRecovery('source.ts')).toBeUndefined()
    await editor.clearRecovery('source.ts')
    expect(await readdir(temporary)).toEqual(['project'])
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('saves exact UTF-8 bytes through the exported broker and preserves mode', async () => {
    const text = '\ufeffnew text\r\n🙂\r\n'
    const result = await save(persistence(), text)
    expect(result).toMatchObject({ status: 'saved', revision: hash(text), receiptId: expect.any(String) })
    expect(await readFile(source, 'utf8')).toBe(text)
    if (process.platform !== 'win32') expect((await lstat(source)).mode & 0o777).toBe(0o751)
  })

  test('stale base and deletion never recreate or overwrite the source', async () => {
    const editor = persistence()
    await writeFile(source, 'external')
    expect((await save(editor)).status).toBe('conflict')
    expect(await readFile(source, 'utf8')).toBe('external')
    await rm(source)
    expect((await save(editor)).status).toBe('unavailable')
    expect(await readdir(root)).toEqual([])
  })

  test('CAS rejects an external change after the final guarded read', async () => {
    const original = WorkspaceMutationBroker.prototype.conditionalCommit
    const spy = spyOn(WorkspaceMutationBroker.prototype, 'conditionalCommit').mockImplementation(async function (this: WorkspaceMutationBroker, ...args) {
      await writeFile(source, 'racing external writer')
      return original.apply(this, args)
    })
    restores.push(() => spy.mockRestore())
    expect((await save()).status).toBe('conflict')
    expect(await readFile(source, 'utf8')).toBe('racing external writer')
  })

  test('Save refuses an equal-byte replacement installed after opening', async () => {
    const editor = persistence()
    const opened = await createLocalWorkspaceFiles(root).readFile('source.ts')
    expect(opened.mutationBasis?.cooperative).toBeDefined()
    const replacement = path.join(root, 'replacement')
    await writeFile(replacement, opened.text, { mode: 0o751 })
    expect((await lstat(replacement, { bigint: true })).ino).not.toBe((await lstat(source, { bigint: true })).ino)
    await rename(replacement, source)
    expect(await editor.save({ path: opened.path, beforeHash: hash(opened.text), text: 'never written',
      expectedIdentity: opened.mutationBasis })).toMatchObject({ status: 'conflict' })
    expect(await readFile(source, 'utf8')).toBe(opened.text)
  })

  test('the broker rejects an equal-byte replacement after the editor preflight', async () => {
    const opened = await createLocalWorkspaceFiles(root).readFile('source.ts')
    const replacement = path.join(root, 'replacement')
    await writeFile(replacement, opened.text, { mode: 0o751 })
    const inode = (await lstat(replacement, { bigint: true })).ino
    const original = WorkspaceMutationBroker.prototype.conditionalCommit
    const spy = spyOn(WorkspaceMutationBroker.prototype, 'conditionalCommit').mockImplementation(async function (this: WorkspaceMutationBroker, ...args) {
      await rename(replacement, source)
      return original.apply(this, args)
    })
    restores.push(() => spy.mockRestore())
    expect(await persistence().save({ path: opened.path, beforeHash: hash(opened.text), text: 'never written',
      expectedIdentity: opened.mutationBasis })).toMatchObject({ status: 'conflict' })
    expect(await readFile(source, 'utf8')).toBe(opened.text)
    expect((await lstat(source, { bigint: true })).ino).toBe(inode)
  })

  test('repeated saves use the committed identity after crossing the preview boundary', async () => {
    const editor = persistence(), files = createLocalWorkspaceFiles(root)
    const atLimit = 'a'.repeat(256 * 1024)
    await writeFile(source, atLimit)
    const opened = await files.readFile('source.ts')
    expect(opened.truncated).toBe(false)
    const first = await editor.save({ path: opened.path, beforeHash: hash(atLimit), text: atLimit + '🙂',
      expectedIdentity: opened.mutationBasis })
    if (first.status !== 'saved') throw new Error(first.message)
    expect(first.mutationBasis?.cooperative?.ino).toMatch(/^[1-9]\d*$/)
    expect((await files.readFile(opened.path)).truncated).toBe(true)
    const second = await editor.save({ path: opened.path, beforeHash: first.revision, text: atLimit + '🙂\r\n',
      expectedIdentity: first.mutationBasis })
    if (second.status !== 'saved') throw new Error(second.message)
    expect(second.mutationBasis?.cooperative?.ino).toMatch(/^[1-9]\d*$/)
    expect(await editor.save({ path: opened.path, beforeHash: second.revision, text: 'back below the boundary',
      expectedIdentity: second.mutationBasis })).toMatchObject({ status: 'saved' })
    expect(await readFile(source, 'utf8')).toBe('back below the boundary')
  })

  test('two editors racing with the same base cannot both save', async () => {
    const results = await Promise.all([save(persistence(), 'first'), save(persistence(), 'second')])
    expect(results.filter(result => result.status === 'saved')).toHaveLength(1)
    expect(results.filter(result => result.status === 'conflict')).toHaveLength(1)
    expect(['first', 'second']).toContain(await readFile(source, 'utf8'))
  })

  test('rejects symlinks, hardlinks, traversal, sensitive paths, and truncated bases', async () => {
    const candidates = ['.env', '../outside', '/absolute', '.git/config']
    if (supportsWorkspaceFileSymlinks) {
      await symlink(source, path.join(root, 'alias.ts'))
      candidates.push('alias.ts')
    }
    await writeFile(path.join(root, '.env'), 'original\r\n')
    for (const candidate of candidates) {
      expect((await persistence().save({ path: candidate, beforeHash: hash('original\r\n'), text: 'bad' })).status)
        .toBe('unavailable')
    }
    await link(source, path.join(root, 'hard.ts'))
    expect((await save()).status).toBe('unavailable')
    await rm(path.join(root, 'hard.ts'))
    const large = 'x'.repeat(256 * 1024 + 1)
    await writeFile(source, large)
    expect((await persistence().save({ path: 'source.ts', beforeHash: hash(large), text: 'small' })).status).toBe('unavailable')
    expect(await readFile(source, 'utf8')).toBe(large)
  })

  test('refuses a replaced workspace root after it was pinned', async () => {
    const editor = persistence()
    await editor.writeRecovery(snapshot())
    await rename(root, `${root}-old`)
    await mkdir(root)
    await writeFile(source, 'original\r\n')
    expect((await save(editor)).status).toBe('unavailable')
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('rejects state inside the workspace, including aliased parents', async () => {
    expect((await save(createEditorPersistence(root, path.join(root, 'state')))).status).toBe('unavailable')
    if (supportsWorkspaceFileSymlinks) {
      await symlink(root, path.join(temporary, 'state-alias'))
      expect((await save(createEditorPersistence(root, path.join(temporary, 'state-alias', 'state')))).status).toBe('unavailable')
    }
    expect(await readdir(root)).toEqual(['source.ts'])
  })

  test('a selected unavailable authority socket never falls back to source writes', async () => {
    process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = path.join(temporary, 'absent.sock')
    const editor = persistence()
    delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
    const result = await save(editor)
    expect(result.status).toBe('unavailable')
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('empty and relative selected sockets fail closed', async () => {
    for (const socket of ['', 'relative.sock']) {
      process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = socket
      expect((await save()).status).toBe('unavailable')
    }
    expect(await readdir(temporary)).toEqual(['project'])
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('a daemon-bound workspace without its selected socket fails closed', async () => {
    await mkdir(path.join(root, '.openbuff'))
    await writeFile(path.join(root, '.openbuff', 'repository-authority-store.json'), '{}')
    expect((await save()).status).toBe('unavailable')
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test.skipIf(process.platform === 'win32')('admitted native transaction preserves exact bytes/mode and rejects uncertain acknowledgements', async () => {
    const socket = path.join(temporary, 'authority.sock')
    // Exercise a lexical root alias on Linux too, rather than relying on the
    // macOS /var -> /private/var temp-directory spelling to expose mistakes.
    const aliasedRoot = path.join(temporary, 'project-alias')
    await symlink(root, aliasedRoot)
    const nativePersistence = () => createEditorPersistence(aliasedRoot, state)
    // The real daemon reports its canonical root. Returning the lexical alias
    // makes writer selection refuse before any transaction, as it should.
    const canonicalRoot = await realpath(aliasedRoot)
    const operations: string[] = []
    let uncertain = false, racing = false
    const server = createServer(connection => {
      let buffer = '', chain = Promise.resolve()
      connection.on('data', bytes => {
        buffer += bytes.toString()
        let newline: number
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const request = JSON.parse(buffer.slice(0, newline))
          buffer = buffer.slice(newline + 1)
          chain = chain.then(async () => {
            operations.push(request.op)
            let reply: Record<string, unknown> = { ok: true }
            if (request.op === 'hello') reply = { ...reply, root: canonicalRoot, backend: 'native', phase: 'native-active', epoch: 2, repositoryId: 'fixture' }
            if (request.op === 'register') { expect(request.taskId).toBe('explicit-save'); reply.ticket = 'admitted' }
            if (request.op === 'lease-acquire') reply.generation = 1
            if (request.op === 'commit-transaction') {
              expect(request.ticket).toBe('admitted')
              const [change] = request.changes
              expect(change).toMatchObject({ scope: 'source.ts', basis: `sha256:${hash('original\r\n')}`, generation: 1, requireParent: true })
              expect(change.mode).toBeUndefined() // authority retains the observed mode
              const text = Buffer.from(change.contentHex, 'hex')
              expect(text.toString()).toBe('\ufeffnative\r\n🙂')
              if (racing) {
                await writeFile(source, 'concurrent native writer')
                reply = { ok: false, error: 'basis-conflict', message: 'source changed' }
              } else {
                await writeFile(source, text)
                reply = uncertain ? { ok: true } : { ok: true, transactionId: request.transactionId, status: 'committed' }
              }
            }
            connection.write(JSON.stringify(reply) + '\n')
          })
        }
      })
    })
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve) })
    try {
      process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = socket
      const result = await save(nativePersistence(), '\ufeffnative\r\n🙂')
      expect(result).toMatchObject({ status: 'saved' })
      expect(await readFile(source, 'utf8')).toBe('\ufeffnative\r\n🙂')
      if (process.platform !== 'win32') expect((await lstat(source)).mode & 0o777).toBe(0o751)
      expect(operations).toContain('register')
      expect(operations).toContain('lease-acquire')
      expect(operations).not.toContain('enroll-ts-writer')
      await writeFile(source, 'original\r\n')
      uncertain = true
      expect((await save(nativePersistence(), '\ufeffnative\r\n🙂')).status).toBe('unavailable')
      expect(await readFile(source, 'utf8')).toBe('\ufeffnative\r\n🙂')
      await writeFile(source, 'original\r\n')
      racing = true; uncertain = false
      expect((await save(nativePersistence(), '\ufeffnative\r\n🙂')).status).toBe('conflict')
      expect(await readFile(source, 'utf8')).toBe('concurrent native writer')
    } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  })

  test('cancellation before commit leaves source alone; late abort preserves a committed receipt', async () => {
    const controller = new AbortController()
    controller.abort()
    expect((await persistence().save({ path: 'source.ts', beforeHash: hash('original\r\n'), text: 'no' }, controller.signal)).status)
      .toBe('unavailable')
    expect(await readdir(temporary)).toEqual(['project'])
    const late = new AbortController()
    const original = WorkspaceMutationBroker.prototype.conditionalCommit
    const spy = spyOn(WorkspaceMutationBroker.prototype, 'conditionalCommit').mockImplementation(async function (this: WorkspaceMutationBroker, ...args) {
      const result = await original.apply(this, args)
      late.abort()
      return result
    })
    restores.push(() => spy.mockRestore())
    expect((await persistence().save({ path: 'source.ts', beforeHash: hash('original\r\n'), text: 'yes' }, late.signal)).status)
      .toBe('saved')
    expect(await readFile(source, 'utf8')).toBe('yes')
  })

  test('cancellation while authority initializes prevents the source commit', async () => {
    const controller = new AbortController()
    const original = WorkspaceMutationBroker.create
    const spy = spyOn(WorkspaceMutationBroker, 'create').mockImplementation(async options => {
      const broker = await original.call(WorkspaceMutationBroker, options)
      controller.abort()
      return broker
    })
    restores.push(() => spy.mockRestore())
    expect((await persistence().save({ path: 'source.ts', beforeHash: hash('original\r\n'), text: 'no' }, controller.signal)).status)
      .toBe('unavailable')
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('a missing commit receipt never reports saved', async () => {
    const spy = spyOn(WorkspaceMutationBroker.prototype, 'conditionalCommit').mockResolvedValue({
      applied: true, receipt: undefined,
    } as unknown as Awaited<ReturnType<WorkspaceMutationBroker['conditionalCommit']>>)
    restores.push(() => spy.mockRestore())
    const result = await save()
    expect(result.status).toBe('unavailable')
    if (result.status === 'unavailable') expect(result.message).toContain('uncertain')
  })

  test('uncertain commit exceptions never report saved', async () => {
    const original = WorkspaceMutationBroker.prototype.conditionalCommit
    const spy = spyOn(WorkspaceMutationBroker.prototype, 'conditionalCommit').mockImplementation(async function (this: WorkspaceMutationBroker, ...args) {
      await original.apply(this, args)
      throw new Error('receipt outcome unknown')
    })
    restores.push(() => spy.mockRestore())
    expect((await save()).status).toBe('unavailable')
  })
})

describe('private recovery records', () => {
  test('synchronous recovery encodes exact escaped and Unicode chunks without flattening the buffer', async () => {
    const editor = persistence()
    const baseText = 'original\r\n'
    const buffer = new EditorBuffer({ path: 'source.ts', text: baseText, baseHash: hash(baseText) })
    const prefix = 'x'.repeat(1023) + '界\u0301' + '\\"\r\n\t\0\u2028\u{1f408}'.repeat(300)
    try {
      await editor.initializeRecovery()
      expect(buffer.insert(prefix)).toBe(true)
      const captured = buffer.snapshot()
      editor.enqueueRecovery(captured)
      expect(buffer.storageStats().materializedUnits).toBe(0)
      expect(await editor.listRecovery()).toEqual([snapshot({ version: 1, text: prefix + baseText })])
      expect(buffer.insert('next')).toBe(true)
      editor.enqueueRecoveryBatch([buffer.snapshot()])
      expect(buffer.storageStats().materializedUnits).toBe(0)
      expect(await editor.listRecovery()).toEqual([snapshot({ version: 2, text: prefix + 'next' + baseText })])
      editor.retainRecovery([captured])
      expect(await editor.listRecovery()).toEqual([snapshot({ version: 1, text: prefix + baseText })])
      expect(buffer.insert('\0'.repeat(400_000))).toBe(true)
      expect(() => editor.enqueueRecovery(buffer.snapshot())).toThrow('Oversized recovery snapshot')
      expect(await editor.listRecovery()).toEqual([snapshot({ version: 1, text: prefix + baseText })])
    } finally { await editor.dispose() }
  })

  test('restart preserves base/local text and version without writing source', async () => {
    const recovery = snapshot()
    await persistence().writeRecovery(recovery)
    expect(await persistence().readRecovery('source.ts')).toEqual(recovery)
    const record = await recordPath()
    if (process.platform !== 'win32') {
      expect((await lstat(state)).mode & 0o777).toBe(0o700)
      expect((await lstat(path.dirname(record))).mode & 0o777).toBe(0o700)
      expect((await lstat(record)).mode & 0o777).toBe(0o600)
    }
    expect(record).not.toContain(root)
    expect(path.basename(record)).toBe(`${hash('source.ts')}.json`)
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
    await persistence().clearRecovery('source.ts')
    expect(await persistence().readRecovery('source.ts')).toBeUndefined()
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('a killed recovery lock holder cannot strand the next edit', async () => {
    await persistence().writeRecovery(snapshot())
    const authority = path.join(path.dirname(await recordPath()), 'authority.sqlite')
    const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
      import { Database } from 'bun:sqlite'
      const db = new Database(process.argv[1])
      db.run('BEGIN EXCLUSIVE')
      console.log('locked')
      setInterval(() => {}, 1000)
    `, authority], { stdout: 'pipe', stderr: 'pipe' })
    try {
      const reader = child.stdout.getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('locked')
      reader.releaseLock()
      killChild(child)
      await child.exited
      await persistence().writeRecovery(snapshot({ version: 18, text: 'newest draft' }))
      expect(await persistence().readRecovery('source.ts')).toMatchObject({ version: 18, text: 'newest draft' })
    } finally {
      if (child.exitCode === null) { killChild(child); await child.exited }
    }
  })

  test('restoring a stale base is read-only, including after source deletion', async () => {
    await persistence().writeRecovery(snapshot())
    await writeFile(source, 'external revision')
    const editor = persistence()
    expect(await editor.readRecovery('source.ts')).toEqual(snapshot())
    expect((await save(editor)).status).toBe('conflict')
    await rm(source)
    expect(await editor.readRecovery('source.ts')).toEqual(snapshot())
    expect(await readdir(root)).toEqual([])
  })

  test('rejects corrupted, foreign-root, mismatched-path, and malformed snapshots', async () => {
    await persistence().writeRecovery(snapshot())
    const record = await recordPath()
    const valid = JSON.parse(await readFile(record, 'utf8'))
    for (const content of ['{broken', JSON.stringify({ ...valid, root: hash('foreign') }),
      JSON.stringify({ ...valid, snapshot: { ...valid.snapshot, path: 'other.ts' } }),
      JSON.stringify({ ...valid, snapshot: { ...valid.snapshot, version: 1.2 } }),
      JSON.stringify({ ...valid, snapshot: { ...valid.snapshot, baseText: 'wrong basis' } })]) {
      await writeFile(record, content)
      expect(await persistence().readRecovery('source.ts')).toBeUndefined()
    }
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  })

  test('rejects symlink records, hardlinks, and permissive modes', async () => {
    await persistence().writeRecovery(snapshot())
    const record = await recordPath()
    await rm(record)
    if (supportsWorkspaceFileSymlinks) {
      await symlink(source, record)
      expect(await persistence().readRecovery('source.ts')).toBeUndefined()
      await expect(persistence().writeRecovery(snapshot())).rejects.toThrow()
      await expect(persistence().clearRecovery('source.ts')).rejects.toThrow()
      expect(await readFile(source, 'utf8')).toBe('original\r\n')
    }
    await rm(record, { force: true })
    await link(source, record)
    expect(await persistence().readRecovery('source.ts')).toBeUndefined()
    await rm(record)
    await persistence().writeRecovery(snapshot())
    if (process.platform !== 'win32') {
      await chmod(record, 0o644)
      expect(await persistence().readRecovery('source.ts')).toBeUndefined()
    }
  })

  test('rejects symlink recovery directories and another root cannot restore records', async () => {
    await persistence().writeRecovery(snapshot())
    const record = await recordPath()
    const directory = path.dirname(record)
    if (supportsWorkspaceFileSymlinks) {
      await rename(directory, `${directory}-held`)
      await symlink(`${directory}-held`, directory)
      expect(await persistence().readRecovery('source.ts')).toBeUndefined()
      await expect(persistence().writeRecovery(snapshot())).rejects.toThrow()
    }
    const otherRoot = path.join(temporary, 'other')
    await mkdir(otherRoot)
    expect(await createEditorPersistence(otherRoot, state).readRecovery('source.ts')).toBeUndefined()
  })

  test('nested missing state directories are created privately', async () => {
    const editor = createEditorPersistence(root, path.join(state, 'nested', 'editor'))
    await editor.writeRecovery(snapshot())
    expect(await editor.readRecovery('source.ts')).toEqual(snapshot())
    if (process.platform !== 'win32') expect((await lstat(path.join(state, 'nested', 'editor'))).mode & 0o777).toBe(0o700)
  })

  // Real host correctness checks, not latency benchmarks: each write rereads
  // private ACLs and flushes bytes/namespace. On macOS 64 writes plus a full
  // recovery read launch thousands of /bin/ls ACL inspections; retain all 64
  // records and fresh checks with a 30-second per-case budget.
  test('bounds record size and count, allows replacing one of 64 records', async () => {
    const editor = persistence()
    await expect(editor.writeRecovery(snapshot({ text: 'x'.repeat(2 * 1024 * 1024) }))).rejects.toThrow(/large/)
    for (let i = 0; i < 64; i++) await editor.writeRecovery(snapshot({ path: `file-${i}.ts` }))
    await expect(editor.writeRecovery(snapshot())).rejects.toThrow(/limit/)
    await editor.writeRecovery(snapshot({ path: 'file-0.ts', version: 19 }))
    expect((await editor.readRecovery('file-0.ts'))?.version).toBe(19)
    expect(await readFile(source, 'utf8')).toBe('original\r\n')
  }, 30_000)

  test('concurrent records honor the cap across factory instances', async () => {
    for (let i = 0; i < 63; i++) await persistence().writeRecovery(snapshot({ path: `file-${i}.ts` }))
    const results = await Promise.allSettled([persistence().writeRecovery(snapshot({ path: 'one.ts' })),
      persistence().writeRecovery(snapshot({ path: 'two.ts' }))])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  }, 30_000)
})
