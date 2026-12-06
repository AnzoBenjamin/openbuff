import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm, symlink, link, rename, open, chmod } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createLocalWorkspaceFiles } from '../workspace-files'
import { supportsWorkspaceFileSymlinks } from './fixtures/workspace-files-capabilities'

import type { WorkspaceFilesPort } from '../workspace-files'

const CAP = 256 * 1024
const revision = (bytes: Buffer | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}:${Buffer.byteLength(bytes)}`

let temporary: string
let root: string
let files: WorkspaceFilesPort

beforeEach(async () => {
  temporary = await mkdtemp(path.join(os.tmpdir(), 'openbuff-workspace-files-'))
  root = path.join(temporary, 'project')
  await mkdir(root)
  files = createLocalWorkspaceFiles(root)
})

afterEach(async () => {
  await rm(temporary, { recursive: true, force: true })
})

describe('workspace directory reads', () => {
  test('lists one level, including hidden entries, with natural directories-first sorting', async () => {
    await Promise.all([
      mkdir(path.join(root, 'dir10')),
      mkdir(path.join(root, 'dir2')),
      mkdir(path.join(root, '.hidden')),
      mkdir(path.join(root, '.git')),
      writeFile(path.join(root, 'file10.txt'), ''),
      writeFile(path.join(root, 'file2.txt'), ''),
      writeFile(path.join(root, '.env'), 'secret'),
      writeFile(path.join(root, '.gitignore'), '*.log'),
    ])
    await writeFile(path.join(root, 'dir2', 'nested.txt'), 'nested')
    const result = await files.listDirectory('')
    expect(result.path).toBe('')
    expect(result.truncated).toBe(false)
    expect(result.entries.map(entry => entry.name)).toEqual([
      '.hidden', 'dir2', 'dir10', '.env', '.gitignore', 'file2.txt', 'file10.txt',
    ])
    expect(result.entries.filter(entry => entry.kind === 'directory')).toHaveLength(3)
    expect(await files.listDirectory('dir2')).toEqual({
      path: 'dir2', entries: [{ name: 'nested.txt', path: 'dir2/nested.txt', kind: 'file' }], truncated: false,
      revision: expect.any(String),
    })
    expect((await files.readFile('dir2/nested.txt')).text).toBe('nested')
  })

  test('reports an empty directory and normalizes harmless relative spellings', async () => {
    expect(await files.listDirectory('./')).toEqual({ path: '', entries: [], truncated: false, revision: expect.any(String) })
    await mkdir(path.join(root, 'nested'))
    expect(await files.listDirectory('./nested//')).toEqual({ path: 'nested', entries: [], truncated: false, revision: expect.any(String) })
  })

  test('caps enumeration and honestly marks its bounded subset', async () => {
    // Batch fixture writes to avoid thousands of simultaneously open descriptors.
    for (let start = 0; start < 2005; start += 100) {
      await Promise.all(Array.from({ length: Math.min(100, 2005 - start) }, (_, i) =>
        writeFile(path.join(root, `item${start + i}`), '')))
    }
    const result = await files.listDirectory('')
    expect(result.entries).toHaveLength(2000)
    expect(result.truncated).toBe(true)
    await Promise.all(result.entries.slice(0, 5).map(entry => rm(path.join(root, entry.path))))
    expect((await files.listDirectory('')).truncated).toBe(false)
  })

  test('paginates with a stable directory revision and rejects stale pages', async () => {
    await Promise.all(Array.from({ length: 7 }, (_, i) => writeFile(path.join(root, `page-${i}`), '')))
    const first = await files.listDirectory('', undefined, { limit: 3 })
    expect(first.entries).toHaveLength(3)
    expect(first.truncated).toBe(true)
    expect(first.nextOffset).toBe(3)
    const second = await files.listDirectory('', undefined, {
      offset: first.nextOffset, limit: 3, revision: first.revision,
    })
    expect(second.entries).toHaveLength(3)
    expect(second.revision).toBe(first.revision)
    const last = await files.listDirectory('', undefined, {
      offset: second.nextOffset, limit: 3, revision: first.revision,
    })
    expect(last.entries).toHaveLength(1)
    const complete = await files.listDirectory('')
    expect([...first.entries, ...second.entries, ...last.entries].map(entry => entry.name))
      .toEqual(complete.entries.map(entry => entry.name))
    await writeFile(path.join(root, 'new-entry'), '')
    await expect(files.listDirectory('', undefined, {
      offset: second.nextOffset, limit: 3, revision: first.revision,
    })).rejects.toThrow(/revision changed/)
  })

  test('rejects invalid page bounds and caps requested page sizes', async () => {
    await expect(files.listDirectory('', undefined, { limit: 0 })).rejects.toThrow(/positive/)
    await expect(files.listDirectory('', undefined, { offset: -1 })).rejects.toThrow(/offset/)
    await Promise.all(Array.from({ length: 2001 }, (_, i) => writeFile(path.join(root, `cap-${i}`), '')))
    const result = await files.listDirectory('', undefined, { limit: 5000 })
    expect(result.entries).toHaveLength(2000)
    expect(result.truncated).toBe(true)
  })

  test.skipIf(process.platform === 'win32')('does not recurse into unreadable child directories', async () => {
    const child = path.join(root, 'child')
    await mkdir(child, { mode: 0 })
    try {
      expect((await files.listDirectory('')).entries).toEqual([
        { name: 'child', path: 'child', kind: 'directory' },
      ])
    } finally {
      await chmod(child, 0o700)
    }
  })
})

describe('workspace read boundaries', () => {
  test('rejects traversal and absolute paths even when traversal would land inside', async () => {
    await writeFile(path.join(temporary, 'outside.txt'), 'outside')
    for (const unsafe of ['..', '../outside.txt', 'child/../file', '/etc/passwd', root,
      'C:/Windows/file', 'C:relative', '\\\\server\\share', '..\\outside.txt', 'a\0b']) {
      await expect(files.listDirectory(unsafe)).rejects.toThrow(/relative|traverse/)
      await expect(files.readFile(unsafe)).rejects.toThrow(/relative|traverse/)
    }
  })

  test('hides .git and refuses direct Git internals access', async () => {
    await mkdir(path.join(root, '.git'))
    await writeFile(path.join(root, '.git', 'config'), 'private git metadata')
    expect((await files.listDirectory('')).entries).toEqual([])
    for (const unsafe of ['.git', './.git/config', '.git//config']) {
      await expect(files.listDirectory(unsafe)).rejects.toThrow(/Git internals/)
      await expect(files.readFile(unsafe)).rejects.toThrow(/Git internals/)
    }
  })

  test.skipIf(!supportsWorkspaceFileSymlinks)('lists symlinks without following file, directory, or dangling links', async () => {
    await mkdir(path.join(root, 'inside'))
    await writeFile(path.join(root, 'inside', 'file'), 'inside')
    await writeFile(path.join(temporary, 'outside'), 'outside')
    await Promise.all([
      symlink(path.join(root, 'inside'), path.join(root, 'dir-link')),
      symlink(path.join(root, 'inside', 'file'), path.join(root, 'file-link')),
      symlink(path.join(temporary, 'outside'), path.join(root, 'outside-link')),
      symlink(path.join(temporary, 'missing'), path.join(root, 'dangling-link')),
    ])
    const listing = await files.listDirectory('')
    expect(listing.entries.filter(entry => entry.kind === 'symlink')).toHaveLength(4)
    for (const unsafe of ['dir-link', 'dir-link/file', 'file-link', 'outside-link', 'dangling-link']) {
      await expect(files.readFile(unsafe)).rejects.toThrow(/Symlink/)
      await expect(files.listDirectory(unsafe)).rejects.toThrow(/Symlink/)
    }
  })

  test('refuses sensitive basenames and path-aware credentials, but permits templates', async () => {
    for (const name of ['.env', '.env.local', 'private.pem', 'credentials.json', '.git-credentials',
      '.aws/config', '.docker/config.json', 'gh/hosts.yml']) {
      await mkdir(path.dirname(path.join(root, name)), { recursive: true })
      await writeFile(path.join(root, name), 'secret')
      await expect(files.readFile(name)).rejects.toThrow(/Sensitive/)
    }
    await writeFile(path.join(root, '.env.example'), 'EXAMPLE=placeholder')
    expect((await files.readFile('.env.example')).text).toBe('EXAMPLE=placeholder')
  })

  test('rejects hard links, file-as-directory, and directory-as-file', async () => {
    await writeFile(path.join(temporary, 'outside'), 'secret')
    await link(path.join(temporary, 'outside'), path.join(root, 'hard-link'))
    await expect(files.readFile('hard-link')).rejects.toThrow(/single-link/)
    await expect(files.readFile('')).rejects.toThrow(/directory/)
    await mkdir(path.join(root, 'folder'))
    await expect(files.readFile('folder')).rejects.toThrow(/regular/)
    await writeFile(path.join(root, 'plain'), 'plain')
    await expect(files.listDirectory('plain')).rejects.toThrow(/directories/)
  })

  test.skipIf(process.platform === 'win32')('lists but refuses FIFO reads without blocking', async () => {
    const fifo = path.join(root, 'pipe')
    const result = spawnSync('mkfifo', [fifo])
    if (result.status !== 0) throw new Error(`mkfifo fixture failed: ${result.stderr}`)
    expect((await files.listDirectory('')).entries).toEqual([{ name: 'pipe', path: 'pipe', kind: 'other' }])
    await expect(files.readFile('pipe')).rejects.toThrow(/regular/)
  })

  test('pins root identity across calls and refuses replacement roots', async () => {
    await files.listDirectory('')
    await rename(root, path.join(temporary, 'original'))
    await mkdir(root)
    await writeFile(path.join(root, 'imposter'), 'replacement')
    await expect(files.listDirectory('')).rejects.toThrow(/root changed/)
    await expect(files.readFile('imposter')).rejects.toThrow(/root changed/)
  })

  test('refuses root replacement while a read is pending', async () => {
    await files.listDirectory('')
    await writeFile(path.join(root, 'file'), 'original')
    const pending = files.readFile('file')
    // Attach the rejection handler before racing real filesystem operations.
    const settled = pending.then(value => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }))
    if (process.platform === 'win32') {
      // The native read may already hold a root handle denying FILE_SHARE_DELETE.
      // Refused replacement is an allowed outcome; Linux still races the rename.
      try {
        await rename(root, path.join(temporary, 'original'))
        await mkdir(root)
        await writeFile(path.join(root, 'file'), 'replacement')
      } catch (error) {
        expect(['EPERM', 'EACCES', 'EBUSY']).toContain((error as NodeJS.ErrnoException).code!)
      }
    } else {
      await rename(root, path.join(temporary, 'original'))
      await mkdir(root)
      await writeFile(path.join(root, 'file'), 'replacement')
    }
    const result = await settled
    // A read that completed before the replacement is valid; replaced bytes are not.
    if (result.value) expect(result.value.text).toBe('original')
    else expect(result.error).toBeDefined()
  })

  test.skipIf(process.platform === 'win32')('refuses a captured root alias that is retargeted', async () => {
    const alias = path.join(temporary, 'alias')
    await symlink(root, alias, process.platform === 'win32' ? 'junction' : undefined)
    const aliased = createLocalWorkspaceFiles(alias)
    if (process.platform === 'win32') await expect(aliased.listDirectory('')).rejects.toThrow(/reparse|refused/)
    else expect((await aliased.listDirectory('')).entries).toEqual([])
    await rm(alias, { recursive: true, force: true })
    await symlink(temporary, alias, process.platform === 'win32' ? 'junction' : undefined)
    await expect(aliased.listDirectory('')).rejects.toThrow(/root changed|reparse|refused/)
  })
})

describe('workspace file previews', () => {
  test('preserves Unicode, BOM, CRLF and terminal controls without sanitization', async () => {
    const text = '\ufeffHello 世界 🐈\r\n\u001b[31mraw\t\u0007\r\n'
    await writeFile(path.join(root, 'unicode.txt'), text)
    expect(await files.readFile('unicode.txt')).toEqual({
      path: 'unicode.txt', kind: 'text', text, byteLength: Buffer.byteLength(text),
      truncated: false, revision: revision(text), fileVersion: expect.any(String), mutationBasis: expect.any(Object),
    })
  })

  test('supports empty files and exact-cap files without marking truncation', async () => {
    await writeFile(path.join(root, 'empty'), '')
    expect(await files.readFile('empty')).toEqual({
      path: 'empty', kind: 'text', text: '', byteLength: 0, truncated: false, revision: revision(''),
      fileVersion: expect.any(String), mutationBasis: expect.any(Object),
    })
    const bytes = Buffer.alloc(CAP, 0x61)
    await writeFile(path.join(root, 'exact'), bytes)
    const exact = await files.readFile('exact')
    expect(exact.text.length).toBe(CAP)
    expect(exact.truncated).toBe(false)
    expect(exact.revision).toBe(revision(bytes))
  })

  test.skipIf(process.platform === 'win32')('reads only a bounded prefix of a huge sparse file and hashes captured bytes', async () => {
    const prefix = Buffer.alloc(CAP, 0x61)
    const huge = await open(path.join(root, 'huge'), 'w')
    try {
      await huge.write(prefix)
      await huge.truncate(2 ** 33)
    } finally {
      await huge.close()
    }
    const snapshot = await files.readFile('huge')
    expect(snapshot.byteLength).toBe(2 ** 33)
    expect(snapshot.text).toBe(prefix.toString())
    expect(snapshot.kind).toBe('text')
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.revision).toBe(revision(prefix))
    // A suffix-only edit does not alter the captured-prefix revision.
    const writable = await open(path.join(root, 'huge'), 'r+')
    try { await writable.write(Buffer.from('suffix'), 0, 6, CAP + 10) } finally { await writable.close() }
    expect((await files.readFile('huge')).revision).toBe(snapshot.revision)
  })

  test('does not turn a UTF-8 character split at the cap into a replacement character', async () => {
    for (const character of ['é', '€', '🐈']) {
      for (let partial = 1; partial < Buffer.byteLength(character); partial++) {
        const bytes = Buffer.concat([Buffer.alloc(CAP - partial, 0x61), Buffer.from(character), Buffer.from('end')])
        await writeFile(path.join(root, 'split'), bytes)
        const snapshot = await files.readFile('split')
        expect(snapshot.text).toBe('a'.repeat(CAP - partial))
        expect(snapshot.truncated).toBe(true)
        expect(snapshot.revision).toBe(revision(bytes.subarray(0, CAP)))
      }
    }
  })

  test('distinguishes binary data and binary truncation', async () => {
    await writeFile(path.join(root, 'binary'), Buffer.from([0x89, 0x50, 0, 0xff]))
    expect(await files.readFile('binary')).toEqual({
      path: 'binary', kind: 'binary', text: '', byteLength: 4, truncated: false,
      revision: revision(Buffer.from([0x89, 0x50, 0, 0xff])), fileVersion: expect.any(String), mutationBasis: expect.any(Object),
    })
    await writeFile(path.join(root, 'binary'), Buffer.alloc(CAP + 1))
    const snapshot = await files.readFile('binary')
    expect(snapshot.kind).toBe('binary')
    expect(snapshot.text).toBe('')
    expect(snapshot.truncated).toBe(true)
  })

  test('rejects invalid UTF-8 and UTF-16 with useful encoding errors', async () => {
    for (const bytes of [Buffer.from([0xff, 0xfe, 0x61, 0]), Buffer.from([0xfe, 0xff, 0, 0x61]),
      Buffer.from([0x61, 0xff]), Buffer.from([0xe2, 0x82])]) {
      await writeFile(path.join(root, 'unsupported'), bytes)
      await expect(files.readFile('unsupported')).rejects.toThrow(/Unsupported text encoding.*UTF-/)
    }
    const invalidPrefix = Buffer.alloc(CAP + 1, 0x61)
    invalidPrefix[CAP - 1] = 0xff
    await writeFile(path.join(root, 'unsupported'), invalidPrefix)
    await expect(files.readFile('unsupported')).rejects.toThrow(/not valid UTF-8/)
  })

  test('reads byte ranges with UTF-8 alignment, caps chunks, and checks file versions', async () => {
    const text = 'A🐈BéC'
    await writeFile(path.join(root, 'ranged'), text)
    const initial = await files.readFile('ranged')
    const insideCat = await files.readRange!('ranged', { offset: 2, length: 3 })
    expect(insideCat.offset).toBe(5)
    expect(insideCat.text).toBe('Bé')
    expect(insideCat.nextOffset).toBe(8)
    expect(insideCat.version).toBe(initial.fileVersion!)
    await writeFile(path.join(root, 'ranged'), 'changed')
    await expect(files.readRange!('ranged', {
      offset: 0, length: 1, version: initial.fileVersion,
    })).rejects.toThrow(/version changed/)
  })

  test('UTF-8 range lookahead completes a scalar crossing the requested boundary', async () => {
    await writeFile(path.join(root, 'eof-range'), 'a€')
    const first = await files.readRange!('eof-range', { offset: 0, length: 2 })
    expect(first.text).toBe('a€')
    expect(first.nextOffset).toBe(Buffer.byteLength('a€'))
    expect(first.truncated).toBe(false)
    const second = await files.readRange!('eof-range', { offset: first.nextOffset, length: 2, version: first.version })
    expect(second.text).toBe('')
    expect(second.truncated).toBe(false)
  })

  test('caps range size and never returns partial UTF-8 characters at boundaries', async () => {
    const bytes = Buffer.concat([Buffer.alloc(CAP - 1, 0x61), Buffer.from('🐈end')])
    await writeFile(path.join(root, 'boundary'), bytes)
    const range = await files.readRange!('boundary', { offset: 0, length: CAP + 100 })
    expect(Buffer.byteLength(range.text)).toBe(CAP - 1)
    expect(range.nextOffset).toBe(CAP - 1)
    expect(range.truncated).toBe(true)
    const middle = await files.readRange!('boundary', { offset: CAP, length: 8 })
    expect(middle.offset).toBe(CAP + 3)
    expect(middle.text).toBe('end')
  })

  test('distinguishes binary ranges and refuses sensitive ranged reads', async () => {
    await writeFile(path.join(root, 'binary-range'), Buffer.from([0x41, 0, 0xff]))
    expect((await files.readRange!('binary-range', { offset: 0, length: 2 })).kind).toBe('binary')
    await writeFile(path.join(root, '.env'), 'secret')
    await expect(files.readRange!('.env', { offset: 0, length: 1 })).rejects.toThrow(/Sensitive/)
  })

  test('constructs lazily and reports a missing project on observation instead of crashing Chat', async () => {
    const missing = createLocalWorkspaceFiles(path.join(temporary, 'missing'))
    await expect(missing.listDirectory('')).rejects.toThrow(/ENOENT/)
    await mkdir(path.join(temporary, 'missing'))
    expect((await missing.listDirectory('')).entries).toEqual([])
  })

  test('propagates missing-file errors', async () => {
    await expect(files.readFile('missing')).rejects.toThrow(/ENOENT/)
    await expect(files.listDirectory('missing')).rejects.toThrow(/ENOENT/)
  })
})

describe('workspace cancellation', () => {
  test('checks abort before any path validation or filesystem access', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(files.listDirectory('../missing', controller.signal)).rejects.toThrow(/abort/i)
    await expect(files.readFile('.env', controller.signal)).rejects.toThrow(/abort/i)
  })

  test('honors cancellation after operations have begun', async () => {
    await writeFile(path.join(root, 'text'), 'content')
    for (const start of [
      (signal: AbortSignal) => files.listDirectory('', signal),
      (signal: AbortSignal) => files.readFile('text', signal),
      (signal: AbortSignal) => files.readRange!('text', { offset: 0, length: 1 }, signal),
    ]) {
      const controller = new AbortController()
      const pending = start(controller.signal)
      queueMicrotask(() => controller.abort())
      await expect(pending).rejects.toThrow(/abort/i)
    }
    // Cancellation does not leave a background operation or poison later reads.
    expect((await files.readFile('text')).text).toBe('content')
  })
})
