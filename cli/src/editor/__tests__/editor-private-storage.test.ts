import { afterEach, expect, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import * as childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createEditorPersistence, type EditorRecoverySnapshot } from '../editor-persistence'
import { createEditorPrivateStorage, nativeWindowsPrivateAcl, type MacPrivateAcl, type WindowsPrivateAcl } from '../editor-private-storage'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const snapshot = (text = 'portable private draft'): EditorRecoverySnapshot => ({
  path: 'source.ts', baseHash: hash('base'), baseText: 'base', text, version: 4,
})
const cleanup: Array<() => Promise<unknown>> = []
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

for (const platform of ['darwin', 'win32'] as const) {
  // The darwin seam needs real POSIX no-follow descriptors and getuid.
  test.skipIf(platform === 'darwin' && process.platform === 'win32')(`portable recovery contracts through the ${platform} storage adapter seam`, async () => {
    const f = await fixture()
    const calls: string[] = []
    const windowsAcl: WindowsPrivateAcl = {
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

test.skipIf(process.platform !== 'win32')('native Windows ACL verification observes changed DACLs without PowerShell per ancestor', async () => {
  const f = await fixture()
  const directory = path.join(f.temp, 'acl-private')
  await mkdir(directory)
  nativeWindowsPrivateAcl.provisionDirectory(directory)
  nativeWindowsPrivateAcl.verifyDirectory(directory)
  const file = path.join(directory, 'draft')
  await writeFile(file, 'private')
  const launches = spyOn(childProcess, 'spawnSync')
  try {
    for (let repeat = 0; repeat < 10; repeat++) {
      nativeWindowsPrivateAcl.verifyNoReparse(directory)
      nativeWindowsPrivateAcl.verifyDirectory(directory)
      nativeWindowsPrivateAcl.verifyFile(file)
      nativeWindowsPrivateAcl.syncDirectory(directory)
    }
    expect(launches).not.toHaveBeenCalled()
  } finally { launches.mockRestore() }
  const junction = path.join(f.temp, 'junction')
  await symlink(directory, junction, 'junction')
  expect(() => nativeWindowsPrivateAcl.verifyNoReparse(junction)).toThrow()
  const storage = createEditorPrivateStorage(f.root, path.join(junction, 'state'))
  await expect(storage.openRecoveryDirectory(hash('root'), true)).rejects.toThrow('owner-private Windows ACL')
  // Add a foreign read grant without changing ownership; each verification
  // must reread the DACL. Provisioning preserves the object's existing SACL.
  const script = `$ErrorActionPreference='Stop'; $p=$env:OPENBUFF_TEST_ACL_PATH; $acl=Get-Acl -LiteralPath $p; ` +
    `$sid=[Security.Principal.SecurityIdentifier]'S-1-1-0'; ` +
    `$rule=New-Object Security.AccessControl.FileSystemAccessRule($sid,'Read','Allow'); ` +
    `$acl.AddAccessRule($rule); Set-Acl -LiteralPath $p -AclObject $acl`
  const result = childProcess.spawnSync(path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, OPENBUFF_TEST_ACL_PATH: file }, encoding: 'utf8', timeout: 5000,
    })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  expect(() => nativeWindowsPrivateAcl.verifyFile(file)).toThrow('owner-private Windows ACL')
}, 15_000)
