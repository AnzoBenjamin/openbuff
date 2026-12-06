import { describe, expect, test } from 'bun:test'

import { createWindowsWorkspaceReader, validateWindowsWorkspaceRelative } from '../workspace-files-windows'

import type { WindowsWorkspaceNative, WorkspaceReadStat } from '../workspace-files-windows'

type Node = { name: string; ino: bigint; kind: 'directory' | 'file' | 'reparse' | 'other';
  text: string; tick: bigint; links: bigint }
function fixture() {
  let ino = 1n
  const nodes = new Map<string, Node>()
  const add = (name: string, kind: Node['kind'], text = '') => {
    const node = { name, kind, text, ino: ino++, tick: 1n, links: 1n }
    nodes.set(name.toLowerCase(), node)
    return node
  }
  const volume = add('C:\\', 'directory')
  const root = add('C:\\Project', 'directory')
  const nested = add('C:\\Project\\nested', 'directory')
  const file = add('C:\\Project\\nested\\file.txt', 'file', 'hello')
  const active = new Set<Node>()
  const opens: string[] = []
  const closes: Node[] = []
  let onRead = () => {}
  let onStat = (_node: Node) => {}
  let onDirectoryRead = () => {}
  let bodyReads = 0
  const api: WindowsWorkspaceNative = {
    localVolume: () => 'NTFS',
    open(name) {
      const node = nodes.get(name.toLowerCase())
      if (!node) throw new Error('ENOENT')
      opens.push(name)
      active.add(node)
      return node
    },
    stat(raw): WorkspaceReadStat {
      const node = raw as Node
      onStat(node)
      const { ino, tick, links, text, kind } = node
      return { dev: 1n, ino, size: BigInt(Buffer.byteLength(text)), mode: 1n,
        mtimeNs: tick, ctimeNs: tick, nlink: links,
        isDirectory: () => kind === 'directory', isFile: () => kind === 'file',
        isSymbolicLink: () => kind === 'reparse' }
    },
    finalPath: raw => (raw as Node).name,
    read(raw, buffer, position) {
      bodyReads++
      const count = Buffer.from((raw as Node).text).copy(buffer, 0, position)
      onRead()
      return count
    },
    directory() {
      let emitted = false
      return {
        async read() {
          if (emitted) return null
          emitted = true
          onDirectoryRead()
          return { name: 'nested', isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false }
        },
        async close() {},
      }
    },
    close(raw) { active.delete(raw as Node); closes.push(raw as Node) },
  }
  const withPath = createWindowsWorkspaceReader('c:\\Project', async () => api)
  const read = (signal?: AbortSignal) => withPath('nested/file.txt', false, signal, async target => {
    const bytes = Buffer.alloc(5)
    await target.handle.read(bytes, 0, bytes.length, 0)
    return bytes.toString()
  })
  return { api, withPath, read, add, root, volume, nested, file, active, opens, closes,
    get bodyReads() { return bodyReads },
    onRead(callback: () => void) { onRead = callback },
    onStat(callback: (node: Node) => void) { onStat = callback },
    onDirectoryRead(callback: () => void) { onDirectoryRead = callback } }
}

describe('Windows workspace handle policy (deterministic, no OS execution credit)', () => {
  test('holds volume, root and ancestors, tolerates casing and closes in reverse order', async () => {
    const f = fixture()
    expect(await f.read()).toBe('hello')
    expect(f.opens).toEqual(['c:\\', 'C:\\Project', 'C:\\Project\\nested', 'C:\\Project\\nested\\file.txt'])
    expect(f.closes).toEqual([f.file, f.nested, f.root, f.volume])
    expect(f.active.size).toBe(0)
  })

  test('accepts the volume-root spelling returned by GetFinalPathNameByHandle without a trailing separator', async () => {
    const f = fixture()
    f.volume.name = 'C:'
    expect(await f.read()).toBe('hello')
    expect(f.active.size).toBe(0)
  })

  test('resolves short names in configured root ancestry, while rejecting aliases inside the workspace', async () => {
    const f = fixture(), open = f.api.open
    f.api.open = (name, directory) => open(name.replace(/PROJEC~1/i, 'Project'), directory)
    const reader = createWindowsWorkspaceReader('C:\\PROJEC~1', async () => f.api)
    expect(await reader('nested/file.txt', false, undefined, async target => target.absolute)).toBe(f.file.name)
    expect(f.active.size).toBe(0)
    f.api.open = (name, directory) => open(name.replace(/NESTED~1/i, 'nested'), directory)
    await expect(f.withPath('NESTED~1/file.txt', false, undefined, async () => 'unexpected')).rejects.toThrow(/changed/)
    expect(f.active.size).toBe(0)
  })

  test('refuses file and ancestor reparse points, non-files and hardlinks before body I/O', async () => {
    for (const kind of ['file reparse', 'ancestor reparse', 'hardlink', 'other']) {
      const f = fixture()
      if (kind === 'ancestor reparse') f.nested.kind = 'reparse'
      if (kind === 'file reparse') f.file.kind = 'reparse'
      if (kind === 'hardlink') f.file.links = 2n
      if (kind === 'other') f.file.kind = 'other'
      await expect(f.read()).rejects.toThrow(/reparse|single-link/)
      expect(f.bodyReads).toBe(0)
      expect(f.active.size).toBe(0)
    }
  })

  test('pins root and ancestors across calls, even when the root object survives', async () => {
    for (const replace of ['root', 'volume']) {
      const f = fixture()
      expect(await f.read()).toBe('hello')
      f.add(replace === 'root' ? f.root.name : f.volume.name, 'directory')
      await expect(f.read()).rejects.toThrow(/root changed/)
      expect(f.bodyReads).toBe(1)
      expect(f.active.size).toBe(0)
    }
  })

  test('discards reads after generation, identity, hardlink, reparse or final-path changes', async () => {
    for (const mutate of [
      (f: ReturnType<typeof fixture>) => { f.file.tick++ },
      (f: ReturnType<typeof fixture>) => { f.file.ino++ },
      (f: ReturnType<typeof fixture>) => { f.file.links++ },
      (f: ReturnType<typeof fixture>) => { f.file.kind = 'reparse' },
      (f: ReturnType<typeof fixture>) => { f.file.name = 'C:\\outside' },
      (f: ReturnType<typeof fixture>) => { f.nested.tick++ },
      (f: ReturnType<typeof fixture>) => { f.root.name = 'C:\\elsewhere' },
    ]) {
      const f = fixture()
      f.onRead(() => mutate(f))
      await expect(f.read()).rejects.toThrow(/changed/)
      expect(f.active.size).toBe(0)
    }
  })

  test('ignores outside-project sibling churn but detects ancestor reparse changes before body I/O', async () => {
    const f = fixture()
    f.onRead(() => { f.volume.tick++ })
    expect(await f.read()).toBe('hello')
    const unsafe = fixture()
    unsafe.onStat(node => { if (node === unsafe.file) unsafe.nested.kind = 'reparse' })
    await expect(unsafe.read()).rejects.toThrow(/changed/)
    expect(unsafe.bodyReads).toBe(0)
    expect(unsafe.active.size).toBe(0)
  })

  test('enumerates the held handle and discards changed directory observations', async () => {
    const f = fixture()
    f.onDirectoryRead(() => { f.root.tick++ })
    await expect(f.withPath('', true, undefined, async target => {
      const directory = await target.openDirectory!()
      try { return await directory.read() } finally { await directory.close() }
    })).rejects.toThrow(/changed/)
    expect(f.active.size).toBe(0)
  })

  test('cleans up on metadata failure, callback failure, cancellation and partial walks', async () => {
    for (const failure of ['metadata', 'callback', 'abort', 'missing']) {
      const f = fixture()
      const controller = new AbortController()
      if (failure === 'metadata') f.onStat(node => { if (node === f.file) throw new Error('metadata failed') })
      if (failure === 'abort') f.onRead(() => controller.abort())
      const pending = failure === 'callback' ? f.withPath('', true, undefined, async () => { throw new Error('callback') }) :
        failure === 'missing' ? f.withPath('missing', false, undefined, async () => undefined) : f.read(controller.signal)
      await expect(pending).rejects.toThrow()
      expect(f.active.size).toBe(0)
    }
  })

  test('refuses a final path redirected outside or through short-name aliases before reading', async () => {
    const f = fixture()
    f.file.name = 'C:\\Project\\nested\\credentials.json'
    await expect(f.read()).rejects.toThrow(/changed/)
    expect(f.bodyReads).toBe(0)
    expect(f.active.size).toBe(0)
  })

  test('retries lazy backend setup and closes all handles even when one close fails', async () => {
    const f = fixture()
    let attempts = 0
    const reader = createWindowsWorkspaceReader('C:\\Project', async () => {
      if (++attempts === 1) throw new Error('backend unavailable')
      return f.api
    })
    await expect(reader('', true, undefined, async () => 1)).rejects.toThrow(/backend unavailable/)
    expect(f.opens).toHaveLength(0)
    expect(await reader('', true, undefined, async () => 1)).toBe(1)
    const close = f.api.close
    f.api.close = raw => { close(raw); if (raw === f.root) throw new Error('close failed') }
    await expect(f.read()).rejects.toThrow(/close failed/)
    expect(f.active.size).toBe(0)
  })

  test('rejects unsafe root namespaces, network drives, depth, and names before opening', async () => {
    const f = fixture()
    for (const root of ['\\\\server\\share', '\\\\?\\C:\\project', '\\\\.\\C:', 'C:relative', '/project']) {
      const reader = createWindowsWorkspaceReader(root, async () => f.api)
      await expect(reader('', true, undefined, async () => 1)).rejects.toThrow(/local drive root/)
    }
    f.api.localVolume = () => false
    await expect(f.read()).rejects.toThrow(/local fixed/)
    expect(f.opens).toHaveLength(0)
    for (const unsafe of ['../file', 'x/../y', '/absolute', 'C:/x', 'x:stream', 'x\\y', 'x.', 'x ',
      'NUL.txt', 'com1', 'LPT¹.log', 'CON', 'x\0y', 'x\ny', 'x?y', 'x|y', 'x<y', 'x'.repeat(32761),
      Array(258).fill('x').join('/')]) {
      expect(() => validateWindowsWorkspaceRelative(unsafe)).toThrow()
    }
    for (const safe of ['', '.hidden', 'space name/世界 🐈.txt', '-file', 'COM10.txt', 'nested/file']) {
      expect(() => validateWindowsWorkspaceRelative(safe)).not.toThrow()
    }
  })
})
