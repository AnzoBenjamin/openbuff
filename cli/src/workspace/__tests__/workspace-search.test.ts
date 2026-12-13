import { expect, test } from 'bun:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { WorkspaceDirectory, WorkspaceFilesPort } from '../workspace-files'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { createScopedWorkspaceFiles } from '../workspace-scope'
import { WorkspaceDocumentStaleError } from '../workspace-document'
import { assertWorkspaceSearchMatchCurrent, searchWorkspace } from '../workspace-search'

const file = (path: string) => ({ name: path.split('/').at(-1)!, path, kind: 'file' as const })
const dir = (path: string) => ({ name: path.split('/').at(-1)!, path, kind: 'directory' as const })
const snapshot = (path: string, text: string, truncated = false) => ({ path, kind: 'text' as const, text,
  byteLength: new TextEncoder().encode(text).length, truncated, revision: 'v1' })
const port = (tree: Record<string, WorkspaceDirectory>, texts: Record<string, string> = {}): WorkspaceFilesPort => ({
  listDirectory: async (path) => tree[path] ?? { path, entries: [], truncated: false },
  readFile: async (path, signal) => { signal?.throwIfAborted(); return snapshot(path, texts[path] ?? '') },
})

test('path mode traverses lazy directories, retains Unicode names, and applies explicit skips', async () => {
  const files = port({
    '': { path: '', truncated: false, entries: [dir('src'), dir('.git'), dir('vendor'), dir('.agents'), file('界面.ts')] },
    src: { path: 'src', truncated: false, entries: [file('src/éclair.ts')] },
    '.agents': { path: '.agents', truncated: false, entries: [dir('.agents/sessions'), file('.agents/guide.md')] },
    '.agents/sessions': { path: '.agents/sessions', truncated: false, entries: [file('.agents/sessions/private.md')] },
  })
  const result = await searchWorkspace(files, 'écl', { kind: 'path' })
  expect(result.matches.map((match) => match.path)).toEqual(['src/éclair.ts'])
  expect(result.scanned).toBe(3)
  expect(result.limited).toBe(false)
})

test('Quick Open ranks recent inventory matches before the cap and favors exact basenames over fuzzy recents', async () => {
  const paths = ['a/report.ts', 'b/report.ts', 'c/report.ts', 'r_e_p_o_r_t.ts', 'd/excluded.ts']
  const files = port({ '': { path: '', truncated: false, entries: paths.map(file) } })
  const options = { kind: 'path' as const, recent: ['gone.ts', 'r_e_p_o_r_t.ts', 'c/report.ts', 'b/report.ts'], maxResults: 2 }
  expect((await searchWorkspace(files, '', options)).matches.map(match => match.path)).toEqual(['r_e_p_o_r_t.ts', 'c/report.ts'])
  expect((await searchWorkspace(files, 'report.ts', options)).matches.map(match => match.path)).toEqual(['c/report.ts', 'b/report.ts'])
  expect((await searchWorkspace(files, 'a/re', options)).matches.map(match => match.path)).toEqual(['a/report.ts'])
})

test('text mode finds literal content with CRLF line numbers and bounded previews', async () => {
  const files = port({ '': { path: '', truncated: false, entries: [file('unicode-界.txt')] } },
    { 'unicode-界.txt': 'alpha\r\nsecond café needle\rthird needle\n' })
  const result = await searchWorkspace(files, 'needle', { kind: 'text' })
  expect(result.matches).toEqual([
    { path: 'unicode-界.txt', line: 2, preview: 'second café needle', source: 'disk', revision: 'v1' },
    { path: 'unicode-界.txt', line: 3, preview: 'third needle', source: 'disk', revision: 'v1' },
  ])
})

test('directory pages and file/result caps report partial coverage', async () => {
  const calls: number[] = []
  const files: WorkspaceFilesPort = {
    listDirectory: async (_path, _signal, page) => {
      calls.push(page?.offset ?? 0)
      return page?.offset ? { path: '', entries: [file('b.ts')], truncated: false } :
        { path: '', entries: [file('a.ts')], truncated: true, nextOffset: 1, revision: 'r' }
    },
    readFile: async (path) => snapshot(path, 'hit'),
  }
  const capped = await searchWorkspace(files, '', { kind: 'path', maxFiles: 1 })
  expect(capped.scanned).toBe(1)
  expect(capped.limited).toBe(true)
  const hits = await searchWorkspace(files, 'hit', { kind: 'text', maxResults: 1 })
  expect(hits.matches[0]?.line).toBe(1)
  expect(hits.limited).toBe(true)
  const absent = await searchWorkspace(files, 'absent', { kind: 'text' })
  expect(absent.scanned).toBe(2)
  expect(absent.matches).toEqual([])
  expect(calls).toEqual([0, 0, 0, 1])
})

test('binary, read failures and aborts never manufacture successful coverage', async () => {
  const base = port({ '': { path: '', truncated: false, entries: [file('bad.txt')] } })
  const failing: WorkspaceFilesPort = { ...base, readFile: async () => { throw new Error('denied') } }
  const partial = await searchWorkspace(failing, 'x', { kind: 'text' })
  expect(partial.matches).toEqual([])
  expect(partial.limited).toBe(true)
  const controller = new AbortController()
  controller.abort()
  await expect(searchWorkspace(base, '', { kind: 'path' }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

test('ranged project search reaches beyond previews, binds disk hits, and revalidates retained hits', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-search-'))
  try {
    await writeFile(path.join(root, 'huge.txt'), 'no match\r\n'.repeat(50000) + 'target needle\n')
    const files = createScopedWorkspaceFiles(createLocalWorkspaceFiles(root))
    const result = await searchWorkspace(files, 'needle', { kind: 'text' })
    expect(result.matches).toHaveLength(1)
    expect(result.matches[0]).toMatchObject({ path: 'huge.txt', line: 50001, preview: 'target needle', source: 'disk' })
    expect(typeof result.matches[0]!.version).toBe('string')
    expect(result.limited).toBe(false)
    await assertWorkspaceSearchMatchCurrent(files, result.matches[0]!)
    await writeFile(path.join(root, 'huge.txt'), 'changed')
    await expect(assertWorkspaceSearchMatchCurrent(files, result.matches[0]!)).rejects.toThrow(/version changed/)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('versioned dirty snapshots override disk and new paths obey shared scope', async () => {
  const files = port({ '': { path: '', truncated: false, entries: [file('file.txt')] } }, { 'file.txt': 'disk needle' })
  const buffers = [{ path: 'file.txt', version: 7, text: 'dirty\r\nneedle' },
    { path: 'new.txt', version: 1, text: 'new needle' }, { path: '.hidden', version: 1, text: 'hidden needle' }]
  const result = await searchWorkspace(createScopedWorkspaceFiles(files), 'needle', { kind: 'text', buffers })
  expect(result.matches.map(hit => [hit.path, hit.line, hit.version, hit.source])).toEqual([
    ['file.txt', 2, 7, 'buffer'], ['new.txt', 1, 1, 'buffer'],
  ])
  await assertWorkspaceSearchMatchCurrent(files, result.matches[0]!, buffers)
  buffers[0]!.version++
  await expect(assertWorkspaceSearchMatchCurrent(files, result.matches[0]!, buffers)).rejects.toBeInstanceOf(WorkspaceDocumentStaleError)
})

test.each(['path', 'text'] as const)('a %s hit refuses another owner with identical path, bytes and numeric version', async kind => {
  const files = port({})
  const original = { path: 'hit.txt', text: 'hit', version: 1, owner: {} }
  const { matches } = await searchWorkspace(files, 'hit', { kind, buffers: [original] })
  const hit = matches[0]!
  await assertWorkspaceSearchMatchCurrent(files, hit, [{ ...original }])
  await expect(assertWorkspaceSearchMatchCurrent(files, hit, [{ ...original, owner: {} }])).rejects.toBeInstanceOf(WorkspaceDocumentStaleError)
  await expect(assertWorkspaceSearchMatchCurrent(files, hit, [])).rejects.toBeInstanceOf(WorkspaceDocumentStaleError)
})

test('consumer callbacks provide backpressure and live dirty versions reject changes while paused', async () => {
  const files = port({ '': { path: '', truncated: false, entries: [file('file.txt')] } })
  let current = true, delivered = 0
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const search = searchWorkspace(files, 'hit', { kind: 'text',
    buffers: [{ path: 'file.txt', text: 'hit hit', version: 1, isCurrent: () => current }],
    onMatch: async () => { delivered++; await gate },
  })
  await new Promise(resolve => setTimeout(resolve, 5))
  expect(delivered).toBe(1)
  current = false; release()
  await expect(search).rejects.toBeInstanceOf(WorkspaceDocumentStaleError)
  expect(delivered).toBe(1)
})
