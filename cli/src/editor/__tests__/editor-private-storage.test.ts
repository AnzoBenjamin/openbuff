import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createEditorPersistence, type EditorRecoverySnapshot } from '../editor-persistence'
import type { MacPrivateAcl, WindowsPrivateAcl } from '../editor-private-storage'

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
  test(`portable recovery contracts through the ${platform} storage adapter seam`, async () => {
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

test('portable storage refuses a replaced or symlinked macOS path component', async () => {
  const f = await fixture()
  const outside = path.join(f.temp, 'outside')
  await mkdir(outside)
  const aliasedState = path.join(f.temp, 'state-alias', 'editor')
  const { symlink } = await import('node:fs/promises')
  await symlink(outside, path.dirname(aliasedState))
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
  const persistence = createEditorPersistence(f.root, path.join(f.root, 'state'), { platform: 'darwin', macAcl: testMacAcl })
  cleanup.push(() => persistence.dispose())
  await expect(persistence.initializeRecovery()).rejects.toThrow('outside the workspace')
  expect(persistence.capabilities.recovery).toBe(false)
})

test('workspace contents remain untouched by portable recovery', async () => {
  const f = await fixture()
  const persistence = createEditorPersistence(f.root, f.state, { platform: 'darwin', macAcl: testMacAcl })
  cleanup.push(() => persistence.dispose())
  await persistence.initializeRecovery()
  persistence.enqueueRecovery({ ...snapshot(), dirty: true })
  expect(await Bun.file(path.join(f.root, 'source.ts')).text()).toBe('base')
})
