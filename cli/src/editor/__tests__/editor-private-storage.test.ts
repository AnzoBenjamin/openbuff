import { afterEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import * as childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createEditorPersistence, type EditorRecoverySnapshot } from '../editor-persistence'
import { createEditorPrivateStorage, createMacPrivateAcl, nativeMacPrivateAcl, nativeWindowsPrivateAcl, type MacPrivateAcl, type MacPrivateAclNative, type WindowsPrivateAcl } from '../editor-private-storage'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const snapshot = (text = 'portable private draft'): EditorRecoverySnapshot => ({
  path: 'source.ts', baseHash: hash('base'), baseText: 'base', text, version: 4,
})
const cleanup: Array<() => Promise<unknown>> = []
const testCreation = {
  createDirectory(directory: string) { mkdirSync(directory, { mode: 0o700 }) },
  createFile(file: string) { closeSync(openSync(file, 'wx', 0o600)) },
}
const testMacAcl: MacPrivateAcl = {
  provisionDirectory() {},
  verifyDirectory() {},
  verifyFile() {},
}
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

async function fixture() {
  const temp = await mkdtemp(path.join(tmpdir(), 'ob-editor-private-storage-'))
  const root = path.join(temp, 'project')
  const state = path.join(temp, 'profile', 'editor')
  await mkdir(root)
  await writeFile(path.join(root, 'source.ts'), 'base')
  cleanup.push(() => rm(temp, { recursive: true, force: true }))
  return { temp, root, state }
}

for (const scenario of [
  { name: 'absent ACL', acl: null, valid: 0, entry: -1, errno: 2, accepted: true },
  { name: 'empty validated ACL', acl: 123, valid: 0, entry: -1, errno: 22, accepted: true },
  { name: 'Darwin successful first entry', acl: 123, valid: 0, entry: 0, errno: 22, accepted: false },
  { name: 'Linux-style return must not pass', acl: 123, valid: 0, entry: 1, errno: 22, accepted: false },
  { name: 'invalid ACL with EINVAL', acl: 123, valid: -1, entry: -1, errno: 22, accepted: false },
  { name: 'ACL retrieval denied', acl: null, valid: 0, entry: -1, errno: 13, accepted: false },
  { name: 'unsupported ACL filesystem', acl: null, valid: 0, entry: -1, errno: 45, accepted: false },
  { name: 'null ACL without an absence error', acl: null, valid: 0, entry: -1, errno: 0, accepted: false },
  { name: 'entry failure without errno', acl: 123, valid: 0, entry: -1, errno: 0, accepted: false },
  { name: 'entry failure other than EINVAL', acl: 123, valid: 0, entry: -1, errno: 5, accepted: false },
] as const) {
  test(`Darwin native ACL contract: ${scenario.name}`, async () => {
    const f = await fixture(), descriptors: number[] = [], freed: number[] = []
    let validations = 0, entries = 0
    const mac = createMacPrivateAcl(() => ({
      getFd(fd, type) { expect(type).toBe(0x100); descriptors.push(fd); return scenario.acl },
      valid() { validations++; return scenario.valid },
      getEntry(acl, entry) { expect(acl).toBe(123); expect(entry).toBe(0); entries++; return scenario.entry },
      free(acl) { freed.push(acl); return 0 },
      errno: () => scenario.errno,
    }))
    if (scenario.accepted) expect(() => mac.verifyDirectory(f.root)).not.toThrow()
    else expect(() => mac.verifyDirectory(f.root)).toThrow()
    expect(validations).toBe(scenario.acl === null ? 0 : 1)
    expect(entries).toBe(scenario.acl !== null && scenario.valid === 0 ? 1 : 0)
    expect(freed).toEqual(scenario.acl === null ? [] : [123])
    for (const fd of descriptors) expect(() => fstatSync(fd)).toThrow()
  })
}

test('Darwin ACL verification rereads every object without subprocesses or cached verdicts', async () => {
  const f = await fixture()
  let loads = 0, reads = 0, frees = 0, entry = -1
  const api: MacPrivateAclNative = {
    getFd() { reads++; return reads }, valid: () => 0,
    getEntry: () => entry, free() { frees++; return 0 }, errno: () => 22,
  }
  const mac = createMacPrivateAcl(() => { loads++; return api })
  const launches = spyOn(childProcess, 'spawnSync').mockImplementation(() => { throw new Error('Unexpected verification subprocess') })
  try {
    for (let check = 0; check < 2303; check++) mac.verifyFile(path.join(f.root, 'source.ts'))
    entry = 0
    expect(() => mac.verifyFile(path.join(f.root, 'source.ts'))).toThrow('extended ACL')
    entry = -1
    mac.verifyFile(path.join(f.root, 'source.ts'))
    expect(reads).toBe(2305)
    expect(frees).toBe(reads)
    expect(loads).toBe(1)
    expect(launches).not.toHaveBeenCalled()
  } finally { launches.mockRestore() }
})

test('Darwin ACL native exceptions and free failures release the descriptor', async () => {
  const f = await fixture(), descriptors: number[] = []
  for (const stage of ['get', 'entry', 'free']) {
    const mac = createMacPrivateAcl(() => ({
      getFd(fd) { descriptors.push(fd); if (stage === 'get') throw new Error('injected read failure'); return 123 },
      valid: () => 0,
      getEntry() { if (stage === 'entry') throw new Error('injected entry failure'); return -1 },
      free: () => stage === 'free' ? -1 : 0,
      errno: () => 22,
    }))
    expect(() => mac.verifyDirectory(f.root)).toThrow()
    expect(() => fstatSync(descriptors.at(-1)!)).toThrow()
  }
})

test.skipIf(process.platform !== 'darwin')('native macOS detects new extended ACL grants on each read without verification subprocesses', async () => {
  const f = await fixture(), directory = path.join(f.temp, 'private-native')
  await mkdir(directory, { mode: 0o700 })
  nativeMacPrivateAcl.provisionDirectory(directory)
  const file = path.join(directory, 'draft')
  await writeFile(file, 'private', { mode: 0o600 })
  nativeMacPrivateAcl.verifyFile(file)
  const add = childProcess.spawnSync('/bin/chmod', ['+a', 'everyone allow read', file], { encoding: 'utf8' })
  expect(add.status).toBe(0)
  const launches = spyOn(childProcess, 'spawnSync').mockImplementation(() => { throw new Error('Unexpected verification subprocess') })
  try {
    for (let check = 0; check < 100; check++) nativeMacPrivateAcl.verifyDirectory(directory)
    expect(() => nativeMacPrivateAcl.verifyFile(file)).toThrow('extended ACL')
    expect(launches).not.toHaveBeenCalled()
  } finally { launches.mockRestore() }
  const remove = childProcess.spawnSync('/bin/chmod', ['-N', file], { encoding: 'utf8' })
  expect(remove.status).toBe(0)
  nativeMacPrivateAcl.verifyFile(file)
  await rm(file)
  expect(() => nativeMacPrivateAcl.verifyFile(file)).toThrow()
})

for (const failure of ['root-stat', 'ancestor-stat', 'ancestor-realpath', 'private-acl', 'close'] as const) {
  test.skipIf(process.platform === 'win32')(`macOS directory ownership closes every acquired handle on ${failure} failure`, async () => {
    const f = await fixture(), physicalTemp = await realpath(f.temp)
    const originalOpen = fsPromises.open, originalRealpath = fsPromises.realpath
    const held: fsPromises.FileHandle[] = [], restores: Array<() => void> = []
    let ancestorOpened = false
    const realpathSpy = spyOn(fsPromises, 'realpath').mockImplementation(async (...args) => {
      if (failure === 'ancestor-realpath' && ancestorOpened && String(args[0]) === physicalTemp)
        throw Object.assign(new Error('injected ancestor disappeared'), { code: 'ENOENT' })
      return Reflect.apply(originalRealpath, fsPromises, args)
    })
    const openSpy = spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
      const handle = await originalOpen(...args)
      held.push(handle)
      const name = String(args[0])
      if (name === physicalTemp) ancestorOpened = true
      if ((failure === 'root-stat' && name === path.parse(physicalTemp).root) ||
        (failure === 'ancestor-stat' && name === physicalTemp)) {
        const spy = spyOn(handle, 'stat').mockRejectedValue(new Error('injected directory stat failure'))
        restores.push(() => spy.mockRestore())
      }
      if (failure === 'close' && name === physicalTemp) {
        const close = handle.close.bind(handle)
        const spy = spyOn(handle, 'close').mockImplementation(async () => { await close(); throw new Error('injected close failure') })
        restores.push(() => spy.mockRestore())
      }
      return handle
    })
    const storage = createEditorPrivateStorage(f.root, f.state, {
      platform: 'darwin', macAcl: {
        ...testMacAcl,
        provisionDirectory() { if (failure === 'private-acl') throw new Error('injected ACL failure') },
      },
    })
    try {
      if (failure === 'close') {
        const directory = await storage.openRecoveryDirectory(hash('root'), true)
        await expect(directory.close()).rejects.toThrow('Could not close recovery directories')
        await directory.close()
        await expect(directory.verify()).rejects.toThrow('closed')
      } else await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow(/injected/)
      expect(held.length).toBeGreaterThan(0)
      for (const handle of held) expect(handle.fd).toBe(-1)
      Bun.gc(true)
    } finally {
      openSpy.mockRestore(); realpathSpy.mockRestore()
      for (const restore of restores.reverse()) restore()
      // Only a failing regression needs this cleanup; no GC-owned descriptors.
      for (const handle of held) if (handle.fd !== -1) await handle.close()
    }
  })
}

for (const platform of ['darwin', 'win32'] as const) {
  // The darwin seam needs real POSIX no-follow descriptors and getuid.
  test.skipIf(platform === 'darwin' && process.platform === 'win32')(`portable recovery contracts through the ${platform} storage adapter seam`, async () => {
    const f = await fixture()
    const calls: string[] = []
    const windowsAcl: WindowsPrivateAcl = {
      ...testCreation,
      verifyNoReparse(directory) { calls.push(`no-reparse:${directory}`) },
      provisionDirectory(directory) { calls.push(`provision:${directory}`) },
      verifyDirectory(directory) { calls.push(`verify-directory:${directory}`) },
      verifyFile(file) { calls.push(`verify-file:${file}`) },
      syncDirectory(directory) { calls.push(`sync:${directory}`) },
    }
    const macAcl: MacPrivateAcl = {
      provisionDirectory(directory) { calls.push(`mac-provision:${directory}`) },
      verifyDirectory(directory) { calls.push(`mac-verify-directory:${directory}`) },
      verifyFile(file) { calls.push(`mac-verify-file:${file}`) },
    }
    const persistence = createEditorPersistence(f.root, f.state, {
      platform,
      ...(platform === 'win32' ? { windowsAcl } : { macAcl }),
    })
    cleanup.push(() => persistence.dispose())
    expect(persistence.capabilities.recovery).toBe(false)
    await persistence.initializeRecovery()
    expect(persistence.capabilities.recovery).toBe(true)
    persistence.enqueueRecovery({ ...snapshot(), dirty: true })
    await persistence.flushRecovery()
    expect(await persistence.listRecovery()).toEqual([snapshot()])

    const restarted = createEditorPersistence(f.root, f.state, {
      platform,
      ...(platform === 'win32' ? { windowsAcl } : { macAcl }),
    })
    cleanup.push(() => restarted.dispose())
    await restarted.initializeRecovery()
    expect(await restarted.listRecovery()).toEqual([snapshot()])
    if (platform === 'win32') {
      expect(calls.some(call => call.startsWith('no-reparse:'))).toBe(true)
      expect(calls.some(call => call.startsWith('provision:'))).toBe(true)
      expect(calls.some(call => call.startsWith('verify-directory:'))).toBe(true)
      expect(calls.some(call => call.startsWith('verify-file:'))).toBe(true)
      expect(calls.some(call => call.startsWith('sync:'))).toBe(true)
    } else {
      expect(calls.some(call => call.startsWith('mac-provision:'))).toBe(true)
      expect(calls.some(call => call.startsWith('mac-verify-directory:'))).toBe(true)
      expect(calls.some(call => call.startsWith('mac-verify-file:'))).toBe(true)
    }
  })
}

test.skipIf(process.platform === 'win32')('portable storage refuses a symlink at the private state directory', async () => {
  const f = await fixture()
  const outside = path.join(f.temp, 'outside')
  await mkdir(outside)
  const aliasedState = path.join(f.temp, 'state-alias')
  await symlink(outside, aliasedState)
  const persistence = createEditorPersistence(f.root, aliasedState, { platform: 'darwin', macAcl: testMacAcl })
  cleanup.push(() => persistence.dispose())
  await expect(persistence.initializeRecovery()).rejects.toThrow()
  expect(persistence.capabilities.recovery).toBe(false)
})

test.skipIf(process.platform !== 'darwin')('macOS uses held no-follow directories and recovers private bytes after restart', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, f.state)
  cleanup.push(() => persistence.dispose())
  await persistence.initializeRecovery()
  persistence.enqueueRecovery({ ...snapshot('macOS crash-survivable draft'), dirty: true })
  await persistence.flushRecovery()
  expect(await persistence.listRecovery()).toEqual([snapshot('macOS crash-survivable draft')])
})

test.skipIf(process.platform !== 'win32')('Windows provisions and verifies owner-private ACLs before durable recovery', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, f.state)
  cleanup.push(() => persistence.dispose())
  await persistence.initializeRecovery()
  persistence.enqueueRecovery({ ...snapshot('Windows crash-survivable draft'), dirty: true })
  await persistence.flushRecovery()
  expect(await persistence.listRecovery()).toEqual([snapshot('Windows crash-survivable draft')])
  expect(persistence.capabilities.recovery).toBe(true)
})

test('portable Windows storage fails closed when ACL verification fails', async () => {
  const f = await fixture()
  const windowsAcl: WindowsPrivateAcl = {
    ...testCreation,
    verifyNoReparse() {},
    provisionDirectory() { throw new Error('ACL capability unavailable') },
    verifyDirectory() { throw new Error('ACL capability unavailable') },
    verifyFile() { throw new Error('ACL capability unavailable') },
    syncDirectory() { throw new Error('ACL capability unavailable') },
  }
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl })
  cleanup.push(() => persistence.dispose())
  await expect(persistence.initializeRecovery()).rejects.toThrow('ACL capability unavailable')
  expect(persistence.capabilities.recovery).toBe(false)
  expect(persistence.capabilities.reason).toContain('ACL capability unavailable')
  expect(() => persistence.enqueueRecovery({ ...snapshot(), dirty: true })).toThrow('Initialize durable recovery')
})

test('portable recovery cannot be placed inside the workspace', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, path.join(f.root, 'state'))
  cleanup.push(() => persistence.dispose())
  await expect(persistence.initializeRecovery()).rejects.toThrow('outside the workspace')
  expect(persistence.capabilities.recovery).toBe(false)
})

test('workspace contents remain untouched by portable recovery', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, f.state)
  cleanup.push(() => persistence.dispose())
  await persistence.initializeRecovery()
  persistence.enqueueRecovery({ ...snapshot(), dirty: true })
  expect(await Bun.file(path.join(f.root, 'source.ts')).text()).toBe('base')
})

const testWindowsAcl: WindowsPrivateAcl = {
  ...testCreation,
  verifyNoReparse() {}, provisionDirectory() {}, verifyDirectory() {}, verifyFile() {}, syncDirectory() {},
}
// Only POSIX hosts can exercise the held POSIX descriptor seam. The Windows
// adapter seam and junction tests run on every host; native ACL tests stay native.
for (const platform of (process.platform === 'win32' ? ['win32'] : ['darwin', 'win32']) as Array<'darwin' | 'win32'>) {
  test(`${platform}: trusted ancestor aliases are pinned and retargeting is refused across opens`, async () => {
    const f = await fixture()
    const physical = await realpath(f.temp)
    const target = path.join(physical, 'trusted'), other = path.join(physical, 'other')
    const alias = path.join(physical, 'alias')
    await mkdir(target); await mkdir(other)
    await symlink(target, alias, 'junction')
    const storage = createEditorPrivateStorage(f.root, path.join(alias, 'state'), {
      platform, macAcl: testMacAcl, windowsAcl: testWindowsAcl,
    })
    const directory = await storage.openRecoveryDirectory(hash('root'), true)
    expect(await realpath(directory.location)).toBe(path.join(target, 'state', 'editor-recovery', hash('root')))
    await directory.verify()
    await directory.close()
    await rm(alias); await symlink(other, alias, 'junction')
    await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('ancestor changed')
    await expect(lstat(path.join(other, 'state'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  test(`${platform}: aliases inside private state and replacement physical directories remain refused`, async () => {
    const f = await fixture()
    const storage = createEditorPrivateStorage(f.root, f.state, { platform, macAcl: testMacAcl, windowsAcl: testWindowsAcl })
    const directory = await storage.openRecoveryDirectory(hash('root'), true)
    const location = await realpath(directory.location)
    await directory.close()
    await rename(location, `${location}-old`)
    await symlink(`${location}-old`, location, 'junction')
    await expect(storage.openRecoveryDirectory(hash('root'), false)).rejects.toThrow()
    await rm(location)
    await mkdir(location, { mode: 0o700 })
    await expect(storage.openRecoveryDirectory(hash('root'), false)).rejects.toThrow('replaced')
  })

  test(`${platform}: an alias in the trusted ancestor cannot place state inside the workspace`, async () => {
    const f = await fixture()
    const alias = path.join(f.temp, 'alias')
    await symlink(f.root, alias, 'junction')
    const storage = createEditorPrivateStorage(f.root, path.join(alias, 'state'), {
      platform, macAcl: testMacAcl, windowsAcl: testWindowsAcl,
    })
    await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('outside the workspace')
  })
}

test('Windows recovery capability propagates database file flush failures and permits retry', async () => {
  const f = await fixture()
  const handle = await open(path.join(f.root, 'source.ts'), 'r')
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const original = prototype.sync
  const spy = spyOn(prototype, 'sync').mockImplementation(function (this: typeof handle) {
    return this.stat().then(stat => {
      if (stat.isFile()) throw new Error('injected file flush failure')
      return original.call(this)
    })
  })
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  cleanup.push(() => persistence.dispose())
  try {
    await expect(persistence.initializeRecovery()).rejects.toThrow('injected file flush failure')
    expect(persistence.capabilities.recovery).toBe(false)
    expect(persistence.capabilities.reason).toContain('injected file flush failure')
    expect(() => persistence.enqueueRecovery({ ...snapshot(), dirty: true })).toThrow('Initialize durable recovery')
  } finally { spy.mockRestore() }
  await persistence.initializeRecovery()
  persistence.enqueueRecovery({ ...snapshot(), dirty: true })
  expect(await persistence.listRecovery()).toEqual([snapshot()])
})

test('SQLite FULL setup failures never advertise recovery or acknowledge an edit', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  cleanup.push(() => persistence.dispose())
  const original = Database.prototype.run
  const spy = spyOn(Database.prototype, 'run').mockImplementation(function (this: Database, sql, ...bindings) {
    if (sql === 'PRAGMA synchronous = FULL') throw new Error('injected SQLite FULL failure')
    return original.call(this, sql, ...bindings)
  })
  try {
    await expect(persistence.initializeRecovery()).rejects.toThrow('injected SQLite FULL failure')
    expect(persistence.capabilities.recovery).toBe(false)
    expect(() => persistence.enqueueRecovery({ ...snapshot(), dirty: true })).toThrow('Initialize durable recovery')
  } finally { spy.mockRestore() }
})

test('Windows journal preparation preserves multiple pending snapshots and rejects unverified journals', async () => {
  const f = await fixture()
  let rejectJournals = false, journalVerifications = 0
  const windowsAcl: WindowsPrivateAcl = {
    ...testWindowsAcl,
    verifyFile(file) {
      if (!file.endsWith('-journal')) return
      journalVerifications++
      if (rejectJournals) throw new Error('foreign recovery journal')
    },
  }
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl })
  cleanup.push(() => persistence.dispose())
  await persistence.initializeRecovery()
  const [identity] = await (await import('node:fs/promises')).readdir(path.join(f.state, 'editor-recovery'))
  const location = path.join(f.state, 'editor-recovery', identity!, 'drafts.sqlite')
  const competing = new Database(location)
  try {
    competing.run('BEGIN IMMEDIATE')
    expect(() => persistence.enqueueRecovery({ ...snapshot('old'), dirty: true })).toThrow()
    expect(() => persistence.enqueueRecovery({ ...snapshot('second'), path: 'second.ts', dirty: true })).toThrow()
    expect(() => persistence.enqueueRecovery({ ...snapshot('newest'), dirty: true })).toThrow()
    competing.run('ROLLBACK')
    rejectJournals = true
    await expect(persistence.flushRecovery()).rejects.toThrow('foreign recovery journal')
    rejectJournals = false
    const beforeRetry = journalVerifications
    await persistence.flushRecovery()
    // Each retried commit verifies the journal, whether pre-existing or new.
    expect(journalVerifications - beforeRetry).toBe(2)
    expect((await persistence.listRecovery()).map(s => s.text).sort()).toEqual(['newest', 'second'])
    await persistence.clearRecovery('second.ts')
    expect((await persistence.listRecovery()).map(s => s.text)).toEqual(['newest'])
  } finally { competing.close() }
})

test('fresh Windows SQLite bootstrap retains the explicitly created journal through the initial schema commit', async () => {
  const f = await fixture()
  let journal = '', schemaCommits = 0
  const windowsAcl: WindowsPrivateAcl = {
    ...testWindowsAcl,
    createFile(file) {
      if (file.endsWith('-journal')) {
        const image = readFileSync(file.slice(0, -8))
        expect(image.toString('ascii', 0, 16)).toBe('SQLite format 3\0')
        expect(image.length).toBeGreaterThanOrEqual(512)
        journal = file
      }
      testCreation.createFile(file)
    },
  }
  const original = Database.prototype.run
  const spy = spyOn(Database.prototype, 'run').mockImplementation(function (this: Database, sql, ...bindings) {
    if (!sql.startsWith('CREATE TABLE IF NOT EXISTS drafts')) return original.call(this, sql, ...bindings)
    const held = openSync(journal, 'r'), before = fstatSync(held, { bigint: true })
    try {
      // Retain the journal after the real commit so its identity can be checked.
      // Reading schema still executes hasHotJournal, including its zero-page
      // deletion rule. The held inode cannot be reused after an unlink.
      expect(this.query('PRAGMA journal_mode = PERSIST').get()).toEqual({ journal_mode: 'persist' })
      const result = original.call(this, sql, ...bindings)
      const after = lstatSync(journal, { bigint: true })
      expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
      expect(after.size).toBeGreaterThan(0n)
      expect(this.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
      expect(this.query('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' })
      schemaCommits++
      return result
    } finally { closeSync(held) }
  })
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl })
  cleanup.push(() => persistence.dispose())
  try {
    await persistence.initializeRecovery()
    expect(schemaCommits).toBe(1)
    persistence.enqueueRecovery({ ...snapshot(), dirty: true })
    expect(await persistence.listRecovery()).toEqual([snapshot()])
    await persistence.writeRecovery(snapshot('legacy')) // also bootstraps authority.sqlite
  } finally { spy.mockRestore() }
})

test('a concurrent initializer refuses an in-progress zero-byte bootstrap and retries after its exclusive creator finishes', async () => {
  const f = await fixture()
  const handle = await open(path.join(f.root, 'source.ts'), 'r'), prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const original = prototype.writeFile
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const spy = spyOn(prototype, 'writeFile').mockImplementation(async function (this: typeof handle, ...args: Parameters<typeof handle.writeFile>) {
    if (Buffer.isBuffer(args[0]) && args[0].toString('ascii', 0, 16) === 'SQLite format 3\0') {
      enter()
      await gate
    }
    return original.apply(this, args)
  })
  const first = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  const second = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  cleanup.push(() => first.dispose(), () => second.dispose())
  const initializing = first.initializeRecovery()
  try {
    await entered
    await expect(second.initializeRecovery()).rejects.toThrow('bootstrap is incomplete')
    expect(second.capabilities.recovery).toBe(false)
    release()
    await initializing
    await second.initializeRecovery()
    first.enqueueRecovery({ ...snapshot('first owner'), dirty: true })
    second.enqueueRecovery({ ...snapshot('second owner'), dirty: true })
    expect((await first.listRecovery()).map(s => s.text).sort()).toEqual(['first owner', 'second owner'])
  } finally { release(); await initializing; spy.mockRestore() }
})

test('existing empty or partial SQLite databases and hot journals are never repaired', async () => {
  const f = await fixture()
  const storage = createEditorPrivateStorage(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  // Obtain the actual workspace identity without accepting a draft.
  const creator = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
  await creator.initializeRecovery()
  await creator.dispose()
  const { readdir } = await import('node:fs/promises')
  const [identity] = await readdir(path.join(f.state, 'editor-recovery'))
  const directory = await storage.openRecoveryDirectory(identity!, false)
  try {
    for (const image of [Buffer.alloc(0), Buffer.from('partial bootstrap')]) {
      const database = path.join(directory.location, 'drafts.sqlite'), journal = `${database}-journal`
      await writeFile(database, image)
      await writeFile(journal, 'retained hot journal bytes', { mode: 0o600 })
      const persistence = createEditorPersistence(f.root, f.state, { platform: 'win32', windowsAcl: testWindowsAcl })
      cleanup.push(() => persistence.dispose())
      await expect(persistence.initializeRecovery()).rejects.toThrow('bootstrap is incomplete')
      expect(await Bun.file(database).bytes()).toEqual(new Uint8Array(image))
      expect(await Bun.file(journal).text()).toBe('retained hot journal bytes')
      expect(() => persistence.enqueueRecovery({ ...snapshot(), dirty: true })).toThrow('Initialize durable recovery')
    }
  } finally { await directory.close() }
})

// Native fixture setup avoids making ACL tests depend on PowerShell startup.
async function windowsAclFixture() {
  const { dlopen, read: ffiRead, toArrayBuffer } = await import('bun:ffi')
  const kernel = dlopen('kernel32.dll', {
    GetCurrentProcess: { args: [], returns: 'u64' },
    CloseHandle: { args: ['ptr'], returns: 'i32' },
    LocalFree: { args: ['ptr'], returns: 'ptr' },
  })
  const security = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['ptr', 'u32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    ConvertSidToStringSidW: { args: ['ptr', 'ptr'], returns: 'i32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    GetSecurityDescriptorDacl: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    GetSecurityDescriptorSacl: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    GetAclInformation: { args: ['ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
    SetNamedSecurityInfoW: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    GetNamedSecurityInfoW: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
  })
  const pointer = (buffer: Buffer) => Number(buffer.readBigUInt64LE()) as import('bun:ffi').Pointer
  const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le')
  const tokenSid = (kind: number) => {
    const token = Buffer.alloc(8), needed = Buffer.alloc(4), output = Buffer.alloc(8)
    expect(security.symbols.OpenProcessToken(kernel.symbols.GetCurrentProcess(), 8, token)).toBe(1)
    try {
      security.symbols.GetTokenInformation(pointer(token), kind, null, 0, needed)
      const info = Buffer.alloc(needed.readUInt32LE())
      expect(security.symbols.GetTokenInformation(pointer(token), kind, info, info.length, needed)).toBe(1)
      expect(security.symbols.ConvertSidToStringSidW(pointer(info), output)).toBe(1)
      try {
        let units = 0
        while (units < 256 && ffiRead.u16(pointer(output), units * 2)) units++
        expect(units).toBeLessThan(256)
        return Buffer.from(toArrayBuffer(pointer(output), 0, units * 2)).toString('utf16le')
      } finally { kernel.symbols.LocalFree(pointer(output)) }
    } finally { kernel.symbols.CloseHandle(pointer(token)) }
  }
  return {
    userSid: tokenSid(1),
    defaultOwnerSid: tokenSid(4),
    setDacl(item: string, sddl: string) {
      const descriptor = Buffer.alloc(8), dacl = Buffer.alloc(8), present = Buffer.alloc(4), defaulted = Buffer.alloc(4)
      expect(security.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl), 1, descriptor, null)).toBe(1)
      try {
        expect(security.symbols.GetSecurityDescriptorDacl(pointer(descriptor), present, dacl, defaulted)).toBe(1)
        expect(present.readUInt32LE()).toBe(1)
        expect(security.symbols.SetNamedSecurityInfoW(wide(path.toNamespacedPath(item)), 1, 0x80000004,
          null, null, pointer(dacl), null)).toBe(0)
      } finally { kernel.symbols.LocalFree(pointer(descriptor)) }
    },
    ownerSid(item: string): string {
      const owner = Buffer.alloc(8), descriptor = Buffer.alloc(8), output = Buffer.alloc(8)
      expect(security.symbols.GetNamedSecurityInfoW(wide(path.toNamespacedPath(item)), 1, 1,
        owner, null, null, null, descriptor)).toBe(0)
      try {
        expect(pointer(owner)).toBeGreaterThan(0)
        expect(security.symbols.ConvertSidToStringSidW(pointer(owner), output)).toBe(1)
        try {
          const address = pointer(output)
          expect(address).toBeGreaterThan(0)
          let units = 0
          while (units < 256 && ffiRead.u16(address, units * 2)) units++
          expect(units).toBeGreaterThan(0)
          expect(units).toBeLessThan(256)
          return Buffer.from(toArrayBuffer(address, 0, units * 2)).toString('utf16le')
        } finally { kernel.symbols.LocalFree(pointer(output)) }
      } finally { kernel.symbols.LocalFree(pointer(descriptor)) }
    },
    inspect(item: string, information = 7): string {
      const descriptor = Buffer.alloc(8), output = Buffer.alloc(8)
      expect(security.symbols.GetNamedSecurityInfoW(wide(path.toNamespacedPath(item)), 1, information,
        null, null, null, null, descriptor)).toBe(0)
      try {
        expect(security.symbols.ConvertSecurityDescriptorToStringSecurityDescriptorW(pointer(descriptor), 1,
          information, output, null)).toBe(1)
        try {
          const address = pointer(output)
          expect(address).toBeGreaterThan(0)
          // The output length is optional. Read the returned NUL-terminated
          // string within a fixed bound without assuming a length convention.
          let units = 0
          while (units < 65536 && ffiRead.u16(address, units * 2)) units++
          expect(units).toBeLessThan(65536)
          const text = units ? Buffer.from(toArrayBuffer(address, 0, units * 2)).toString('utf16le') : ''
          if (text) return text
          // A successful conversion of an absent LABEL can be just its NUL.
          // Prove actual descriptor absence; never turn malformed output or an
          // empty owner/DACL probe into a passing preservation comparison.
          expect(information).toBe(0x10)
          const present = Buffer.alloc(4), sacl = Buffer.alloc(8), defaulted = Buffer.alloc(4)
          expect(security.symbols.GetSecurityDescriptorSacl(pointer(descriptor), present, sacl, defaulted)).toBe(1)
          if (present.readUInt32LE() && pointer(sacl)) {
            const info = Buffer.alloc(12)
            expect(security.symbols.GetAclInformation(pointer(sacl), info, info.length, 2)).toBe(1)
            expect(info.readUInt32LE()).toBe(0)
          }
          return '<no integrity label>'
        }
        finally { kernel.symbols.LocalFree(pointer(output)) }
      } finally { kernel.symbols.LocalFree(pointer(descriptor)) }
    },
    close() { security.close(); kernel.close() },
  }
}

test.skipIf(process.platform !== 'win32')('native Windows provisions protected inheritable DACLs and verifies without subprocesses', async () => {
  const f = await fixture()
  const directory = path.join(await realpath(f.temp), 'acl-private')
  nativeWindowsPrivateAcl.createDirectory(directory)
  const native = await windowsAclFixture()
  cleanup.push(async () => native.close())
  const ownerGroup = native.inspect(directory, 3)
  // LABEL_SECURITY_INFORMATION reads the integrity label without requesting the
  // privileged audit SACL. DACL provisioning must preserve it as well.
  const label = native.inspect(directory, 0x10)
  const file = path.join(directory, 'draft')
  const launches = spyOn(childProcess, 'spawnSync').mockImplementation(() => { throw new Error('Unexpected ACL subprocess') })
  try {
    nativeWindowsPrivateAcl.provisionDirectory(directory)
    expect(native.inspect(directory, 3)).toBe(ownerGroup)
    expect(native.inspect(directory, 0x10)).toBe(label)
    const dacl = native.inspect(directory, 4)
    expect(dacl).toContain('D:P')
    expect(dacl.match(/\(A;OICI;FA;;;/g)).toHaveLength(2)
    nativeWindowsPrivateAcl.createFile(file)
    await writeFile(file, 'private')
    const child = path.join(directory, 'child')
    nativeWindowsPrivateAcl.createDirectory(child)
    nativeWindowsPrivateAcl.createFile(path.join(child, 'draft'))
    await writeFile(path.join(child, 'draft'), 'inherited')
    nativeWindowsPrivateAcl.verifyFile(path.join(child, 'draft'))
    for (let repeat = 0; repeat < 10; repeat++) {
      nativeWindowsPrivateAcl.verifyNoReparse(directory)
      nativeWindowsPrivateAcl.verifyDirectory(directory)
      nativeWindowsPrivateAcl.verifyFile(file)
      nativeWindowsPrivateAcl.syncDirectory(directory)
    }
    expect(launches).not.toHaveBeenCalled()
  } finally { launches.mockRestore() }
  const junction = path.join(await realpath(f.temp), 'junction')
  await symlink(directory, junction, 'junction')
  const before = native.inspect(directory)
  expect(() => nativeWindowsPrivateAcl.provisionDirectory(junction)).toThrow()
  expect(native.inspect(directory)).toBe(before)
  expect(() => nativeWindowsPrivateAcl.verifyNoReparse(junction)).toThrow()
  const storage = createEditorPrivateStorage(f.root, path.join(junction, 'state'))
  await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('owner-private Windows ACL')
  native.setDacl(file, 'D:P(A;;FA;;;WD)')
  expect(() => nativeWindowsPrivateAcl.verifyFile(file)).toThrow('owner-private Windows ACL')
})

test.skipIf(process.platform !== 'win32')('native exclusive creation uses TokenUser rather than elevated TokenDefaultOwner and never repairs existing paths', async () => {
  const f = await fixture(), native = await windowsAclFixture()
  cleanup.push(async () => native.close())
  const temp = await realpath(f.temp), directory = path.join(temp, 'explicit-owner')
  nativeWindowsPrivateAcl.createDirectory(directory)
  expect(native.ownerSid(directory)).toBe(native.userSid)
  const file = path.join(directory, 'private')
  nativeWindowsPrivateAcl.createFile(file)
  await writeFile(file, 'retained bytes')
  expect(native.ownerSid(file)).toBe(native.userSid)
  const before = native.inspect(file)
  expect(() => nativeWindowsPrivateAcl.createFile(file)).toThrow(/Win32 (80|183)/)
  expect(await Bun.file(file).text()).toBe('retained bytes')
  expect(native.inspect(file)).toBe(before)
  expect(() => nativeWindowsPrivateAcl.createDirectory(directory)).toThrow(/Win32 (80|183)/)
  // The hosted elevated runner's TokenDefaultOwner is Administrators. On a
  // normal token these are equal; always assert explicit TokenUser ownership,
  // and exercise actual foreign-owner refusal when that host condition exists.
  if (native.defaultOwnerSid !== native.userSid) {
    const foreign = path.join(temp, 'default-owner')
    await mkdir(foreign)
    expect(native.ownerSid(foreign)).not.toBe(native.userSid)
    const original = native.inspect(foreign)
    expect(() => nativeWindowsPrivateAcl.provisionDirectory(foreign)).toThrow('different owner')
    expect(() => nativeWindowsPrivateAcl.createDirectory(foreign)).toThrow(/Win32 (80|183)/)
    const storage = createEditorPrivateStorage(f.root, foreign)
    await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('owner-private')
    expect(native.inspect(foreign)).toBe(original)
  }
})

test.skipIf(process.platform !== 'win32')('native Windows creates current-user SQLite databases, journals and legacy records before acknowledging recovery', async () => {
  const f = await fixture(), native = await windowsAclFixture()
  cleanup.push(async () => native.close())
  const created: string[] = [], original = nativeWindowsPrivateAcl.createFile
  const spy = spyOn(nativeWindowsPrivateAcl, 'createFile').mockImplementation(file => {
    if (file.endsWith('-journal')) {
      const image = readFileSync(file.slice(0, -8))
      expect(image.toString('ascii', 0, 16)).toBe('SQLite format 3\0')
      const encoded = image.readUInt16BE(16), pageSize = encoded === 1 ? 65536 : encoded
      expect(image.length).toBeGreaterThanOrEqual(pageSize)
    }
    original.call(nativeWindowsPrivateAcl, file)
    expect(native.ownerSid(file)).toBe(native.userSid)
    nativeWindowsPrivateAcl.verifyFile(file)
    created.push(path.basename(file))
  })
  let schemaCommits = 0
  const run = Database.prototype.run
  const schema = spyOn(Database.prototype, 'run').mockImplementation(function (this: Database, sql, ...bindings) {
    if (!sql.startsWith('CREATE TABLE IF NOT EXISTS drafts')) return run.call(this, sql, ...bindings)
    const journal = `${this.filename}-journal`, held = openSync(journal, 'r')
    const before = fstatSync(held, { bigint: true })
    try {
      expect(this.query('PRAGMA journal_mode = PERSIST').get()).toEqual({ journal_mode: 'persist' })
      const result = run.call(this, sql, ...bindings)
      const after = lstatSync(journal, { bigint: true })
      expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
      expect(native.ownerSid(journal)).toBe(native.userSid)
      nativeWindowsPrivateAcl.verifyFile(journal)
      expect(this.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 })
      expect(this.query('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' })
      schemaCommits++
      return result
    } finally { closeSync(held) }
  })
  const persistence = createEditorPersistence(f.root, f.state)
  cleanup.push(() => persistence.dispose())
  try {
    await persistence.initializeRecovery()
    expect(schemaCommits).toBe(1)
    persistence.enqueueRecovery({ ...snapshot('first'), dirty: true })
    persistence.enqueueRecovery({ ...snapshot('second'), dirty: true })
    expect(await persistence.listRecovery()).toEqual([snapshot('second')])
    await persistence.writeRecovery(snapshot('legacy'))
    await persistence.clearRecovery('source.ts')
    expect(created).toContain('drafts.sqlite')
    expect(created).toContain('authority.sqlite')
    expect(created.filter(name => name === 'drafts.sqlite-journal').length).toBeGreaterThanOrEqual(3)
    expect(created.some(name => name.endsWith('.tmp'))).toBe(true)
  } finally { schema.mockRestore(); spy.mockRestore() }
})

test.skipIf(process.platform !== 'win32')('native Windows refuses existing broad private state without rewriting its DACL', async () => {
  const f = await fixture()
  await mkdir(path.dirname(f.state), { recursive: true })
  const directory = path.join(await realpath(path.dirname(f.state)), path.basename(f.state))
  nativeWindowsPrivateAcl.createDirectory(directory)
  const native = await windowsAclFixture()
  cleanup.push(async () => native.close())
  native.setDacl(directory, 'D:P(A;OICI;FA;;;WD)')
  const before = native.inspect(directory)
  expect(() => nativeWindowsPrivateAcl.verifyDirectory(directory)).toThrow('owner-private Windows ACL')
  const storage = createEditorPrivateStorage(f.root, f.state)
  await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('owner-private Windows ACL')
  expect(native.inspect(directory)).toBe(before)
})
