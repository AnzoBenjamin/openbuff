import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createLocalWorkspaceFiles } from '../workspace-files'
import { createWindowsWorkspaceReader } from '../workspace-files-windows'
import { supportsWorkspaceFileSymlinks } from './fixtures/workspace-files-capabilities'

// Real DLL/NTFS fixtures, never credited when skipped on another host.
// File symlink fixtures require Windows Developer Mode or SeCreateSymbolicLinkPrivilege.
// Use an owned local NTFS temp directory; UNC, network mappings and Wine are not
// substitutes for a real Windows host when claiming platform acceptance.
describe.skipIf(process.platform !== 'win32')('Windows workspace reads (actual host)', () => {
  let temporary: string
  let root: string
  beforeEach(async () => {
    temporary = await mkdtemp(path.join(os.tmpdir(), 'openbuff-workspace-win-'))
    root = path.join(temporary, 'Project 世界')
    await mkdir(root)
  })
  afterEach(async () => { await rm(temporary, { recursive: true, force: true }) })

  test('lists/pages, previews and ranges unusual Unicode paths with Windows casing and versions', async () => {
    await mkdir(path.join(root, 'Nested'))
    const name = 'Nested/space 🐈 name.txt'
    await writeFile(path.join(root, name), '\ufeffA🐈B\r\n')
    await writeFile(path.join(root, 'file10'), 'ten')
    await writeFile(path.join(root, 'file2'), 'two')
    const files = createLocalWorkspaceFiles(root.replace(/^[A-Z]:/, drive => drive.toLowerCase()))
    const first = await files.listDirectory('', undefined, { limit: 2 })
    expect(first.entries.map(entry => entry.name)).toEqual(['Nested', 'file2'])
    const second = await files.listDirectory('', undefined, { offset: first.nextOffset, limit: 2, revision: first.revision })
    expect(second.entries.map(entry => entry.name)).toEqual(['file10'])
    const snapshot = await files.readFile(name.toLowerCase())
    expect(snapshot.text).toBe('\ufeffA🐈B\r\n')
    const range = await files.readRange!(name, { offset: 4, length: 4, version: snapshot.fileVersion })
    expect(range.text).toBe('🐈')
    await writeFile(path.join(root, name), 'changed')
    await expect(files.readRange!(name, { offset: 0, length: 1, version: snapshot.fileVersion })).rejects.toThrow(/version changed/)
    await writeFile(path.join(root, 'new'), '')
    await expect(files.listDirectory('', undefined, { offset: first.nextOffset, revision: first.revision })).rejects.toThrow(/revision changed/)
  })

  test('refuses ADS, reserved devices, aliases, UNC and device spellings across every read port', async () => {
    const files = createLocalWorkspaceFiles(root)
    await writeFile(path.join(root, 'plain'), 'public')
    await writeFile(path.join(root, 'plain:secret'), 'private stream')
    for (const name of ['plain:secret', 'plain::$DATA', 'NUL', 'CON.txt', 'COM1', 'LPT¹',
      'plain.', 'plain ', '../plain', '\\\\server\\share', '\\\\?\\C:\\Windows', 'C:plain', 'C:/plain']) {
      await expect(files.readFile(name)).rejects.toThrow(/relative|traverse|aliases/)
      await expect(files.readRange!(name, { offset: 0, length: 1 })).rejects.toThrow(/relative|traverse|aliases/)
      await expect(files.listDirectory(name)).rejects.toThrow(/relative|traverse|aliases/)
    }
    expect((await files.readFile('plain')).text).toBe('public')
  })

  test('lists reparse entries but refuses directory junctions, root junctions and hardlinks', async () => {
    const outside = path.join(temporary, 'outside')
    await mkdir(outside)
    await writeFile(path.join(outside, 'secret'), 'outside')
    await symlink(outside, path.join(root, 'junction'), 'junction')
    await link(path.join(outside, 'secret'), path.join(root, 'hardlink'))
    const files = createLocalWorkspaceFiles(root)
    expect((await files.listDirectory('')).entries.find(entry => entry.name === 'junction')?.kind).toBe('symlink')
    for (const name of ['junction', 'junction/secret']) {
      await expect(files.readFile(name)).rejects.toThrow(/reparse|refused/)
      await expect(files.listDirectory(name)).rejects.toThrow(/reparse|refused/)
      await expect(files.readRange!(name, { offset: 0, length: 1 })).rejects.toThrow(/reparse|refused/)
    }
    await expect(files.readFile('hardlink')).rejects.toThrow(/single-link/)
    await expect(files.readRange!('hardlink', { offset: 0, length: 1 })).rejects.toThrow(/single-link/)
    const alias = path.join(temporary, 'alias')
    await symlink(root, alias, 'junction')
    await expect(createLocalWorkspaceFiles(alias).listDirectory('')).rejects.toThrow(/reparse|refused/)
  })

  test.skipIf(!supportsWorkspaceFileSymlinks)('refuses file symlinks including dangling symlinks (requires host privilege)', async () => {
    await writeFile(path.join(temporary, 'outside'), 'outside')
    await symlink(path.join(temporary, 'outside'), path.join(root, 'symlink'), 'file')
    await symlink(path.join(temporary, 'missing'), path.join(root, 'dangling'), 'file')
    const files = createLocalWorkspaceFiles(root)
    for (const name of ['symlink', 'dangling']) {
      await expect(files.readFile(name)).rejects.toThrow(/reparse|refused/)
      await expect(files.readRange!(name, { offset: 0, length: 1 })).rejects.toThrow(/reparse|refused/)
    }
  })

  test('pins root and its ancestors across separate calls', async () => {
    const parent = path.join(root, 'parent')
    const project = path.join(parent, 'project')
    await mkdir(project, { recursive: true })
    await writeFile(path.join(project, 'file'), 'original')
    const files = createLocalWorkspaceFiles(project)
    expect((await files.readFile('file')).text).toBe('original')
    const original = path.join(root, 'original')
    await rename(parent, original)
    await mkdir(parent)
    // Move the SAME project inode back under a replacement ancestor.
    await rename(path.join(original, 'project'), project)
    await expect(files.readFile('file')).rejects.toThrow(/root changed/)
    await expect(files.listDirectory('')).rejects.toThrow(/root changed/)
    await expect(files.readRange!('file', { offset: 0, length: 1 })).rejects.toThrow(/root changed/)
  })

  test('held Windows handles deny writes, target/ancestor/root replacement and junction insertion', async () => {
    await mkdir(path.join(root, 'nested'))
    await writeFile(path.join(root, 'nested/file'), 'original')
    const withPath = createWindowsWorkspaceReader(root)
    await withPath('nested/file', false, undefined, async target => {
      await expect(writeFile(path.join(root, 'nested/file'), 'replacement')).rejects.toThrow()
      for (const source of [path.join(root, 'nested/file'), path.join(root, 'nested'), root, temporary]) {
        await expect(rename(source, `${source}-moved`)).rejects.toThrow()
      }
      await expect(rm(path.join(root, 'nested'), { recursive: true })).rejects.toThrow()
      const buffer = Buffer.alloc(8)
      expect((await target.handle.read(buffer, 0, 8, 0)).bytesRead).toBe(8)
      expect(buffer.toString()).toBe('original')
    })
    // Existing writable handles must cause refusal before body I/O as well.
    const writer = await open(path.join(root, 'nested/file'), 'r+')
    try { await expect(createLocalWorkspaceFiles(root).readFile('nested/file')).rejects.toThrow(/refused/) }
    finally { await writer.close() }
    // Every handle was released; ordinary writes/renames work again.
    await rename(path.join(root, 'nested'), path.join(root, 'renamed'))
    await writeFile(path.join(root, 'renamed/file'), 'after')
  })

  test('supports paths longer than legacy MAX_PATH and remains cancellable during enumeration', async () => {
    const relative = `${'a'.repeat(120)}/${'b'.repeat(120)}/space 世界.txt`
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true })
    await writeFile(path.join(root, relative), 'long path')
    const files = createLocalWorkspaceFiles(root)
    expect((await files.readFile(relative)).text).toBe('long path')
    for (let i = 0; i < 96; i++) await writeFile(path.join(root, `entry-${i}`), '')
    const controller = new AbortController()
    const pending = files.listDirectory('', controller.signal)
    const cancel = setImmediate(() => controller.abort())
    try { await expect(pending).rejects.toThrow(/abort/i) } finally { clearImmediate(cancel) }
    expect((await files.listDirectory('')).entries.length).toBe(97)
  })

  test('bounds file/range allocations, preserves cancellation, and releases handles on failure', async () => {
    const bytes = Buffer.alloc(1024 * 1024, 0x61)
    await writeFile(path.join(root, 'large'), bytes)
    const files = createLocalWorkspaceFiles(root)
    const snapshot = await files.readFile('large')
    expect(snapshot.text.length).toBe(256 * 1024)
    expect(snapshot.truncated).toBe(true)
    const range = await files.readRange!('large', { offset: 0, length: Number.MAX_SAFE_INTEGER })
    expect(range.text.length).toBe(256 * 1024)
    const controller = new AbortController()
    const pending = files.readRange!('large', { offset: 0, length: 1 }, controller.signal)
    queueMicrotask(() => controller.abort())
    await expect(pending).rejects.toThrow(/abort/i)
    await rename(path.join(root, 'large'), path.join(root, 'moved'))
    expect((await files.readFile('moved')).truncated).toBe(true)
  })
})
