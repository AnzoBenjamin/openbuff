import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createWorkspaceDocument, WorkspaceDocumentStaleError } from '../workspace-document'
import { createLocalWorkspaceFiles } from '../workspace-files'

import type { WorkspaceFilesPort } from '../workspace-files'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture(text: string | Buffer) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-document-')); roots.push(root)
  await writeFile(path.join(root, 'text'), text)
  const files = createLocalWorkspaceFiles(root)
  return { root, files }
}

test('sparse byte-line index handles UTF-8, BOM, CRLF split at each chunk boundary and final empty lines', async () => {
  const text = '\ufeffé🐈\r\nnext\rthird\n\r\nlast\n'
  const { files } = await fixture(text)
  const lines = text.split(/\r\n|\r|\n/)
  for (const chunkBytes of [1, 2, 3, 5, 8, 13]) {
    const document = createWorkspaceDocument(files, 'text', { chunkBytes, indexStrideLines: 1, maxIndexEntries: 4 })
    // Reverse requests force indexed seeks rather than incidental sequential state.
    for (let line = lines.length; line >= 1; line--) {
      const window = await document.readWindow({ startLine: line })
      expect(window.startLine).toBe(line)
      expect(Buffer.from(text).subarray(window.offset, window.nextOffset).toString()).toBe(window.text)
      expect(lines[line - 1]!.startsWith(window.text.split(/\r\n|\r|\n/)[0]!)).toBe(true)
      expect(window.text).not.toContain('\ufffd')
    }
    expect(document.cacheStats().indexEntries).toBeLessThanOrEqual(4)
    document.dispose()
  }
})

test('repeated distant seeks use sparse anchors and LRU stays within the explicit clean-byte budget', async () => {
  const { files: local } = await fixture(Array.from({ length: 6000 }, (_, i) => `${i}: café\r\n`).join(''))
  let bytes = 0
  const files: WorkspaceFilesPort = { ...local, readRange: async (name, options, signal) => {
    const range = await local.readRange!(name, options, signal); bytes += Buffer.byteLength(range.text); return range
  } }
  const document = createWorkspaceDocument(files, 'text', { chunkBytes: 512, cleanChunkBudgetBytes: 2500, indexStrideLines: 16, maxIndexEntries: 32 })
  expect((await document.readWindow({ startLine: 5800 })).text.startsWith('5799: café')).toBe(true)
  const initial = bytes; bytes = 0
  expect((await document.readWindow({ startLine: 5801 })).text.startsWith('5800: café')).toBe(true)
  expect(bytes).toBeLessThan(initial / 4)
  expect(document.cacheStats().cleanBytes).toBeLessThanOrEqual(2500)
  expect(document.cacheStats().indexEntries).toBeLessThanOrEqual(32)
  expect(document.cacheStats().indexStrideLines).toBeGreaterThan(16)
})

test('long lines are bounded independently; full streaming search finds a cross-chunk suffix without retaining scanned chunks', async () => {
  const text = 'é'.repeat(200000) + '🐈needle\r\nend'
  const { files } = await fixture(text)
  const document = createWorkspaceDocument(files, 'text', { chunkBytes: 257, cleanChunkBudgetBytes: 4096 })
  const window = await document.readWindow({ startLine: 1, maxBytes: 100 })
  expect(Buffer.byteLength(window.text)).toBeLessThanOrEqual(100)
  expect(window.lineTruncated).toBe(true)
  const before = document.cacheStats().cleanBytes
  const hits = []
  for await (const hit of document.searchLiteral('🐈needle\r\nend')) hits.push(hit)
  expect(hits).toHaveLength(1)
  expect(hits[0]!.line).toBe(1)
  expect(hits[0]!.byteOffset).toBe(400000)
  expect(hits[0]!.preview.length).toBeLessThanOrEqual(500)
  expect(hits[0]!.previewTruncated).toBe(true)
  expect(document.cacheStats().cleanBytes).toBe(before)
  expect((await document.readWindow({ startLine: 2 })).text).toBe('end')
}, 30_000)

test('literal search maintains exact UTF-8 offsets and CRLF line numbers at all tiny chunk splits', async () => {
  const text = 'é🐈\r\na needle\rneedle\n界needle\r\nneedle'
  const { files } = await fixture(text)
  for (const chunkBytes of [1, 2, 3, 4, 5, 9]) {
    const document = createWorkspaceDocument(files, 'text', { chunkBytes, cleanChunkBudgetBytes: 0 })
    const hits = []
    for await (const hit of document.searchLiteral('needle')) hits.push(hit)
    expect(hits.map(hit => hit.line)).toEqual([2, 3, 4, 5])
    expect(hits.map(hit => Buffer.from(text).subarray(hit.byteOffset, hit.byteOffset + 6).toString())).toEqual(['needle', 'needle', 'needle', 'needle'])
    expect(document.cacheStats().cleanBytes).toBe(0)
  }
})

test('search is pull/backpressure driven and rejects changed versions after a paused hit', async () => {
  const { root, files: local } = await fixture('hit hit\n' + 'x'.repeat(300000))
  let reads = 0
  const files: WorkspaceFilesPort = { ...local, readRange: async (...args) => { reads++; return local.readRange!(...args) } }
  const document = createWorkspaceDocument(files, 'text', { chunkBytes: 64 })
  const iterator = document.searchLiteral('hit')
  expect(reads).toBe(0)
  expect((await iterator.next()).value?.line).toBe(1)
  const paused = reads
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(reads).toBe(paused)
  await writeFile(path.join(root, 'text'), 'new hit')
  await expect(iterator.next()).rejects.toThrow(/version changed/)
})

test('stale cached reads, explicit expected versions, cancellation, disposal and oversized captures fail closed', async () => {
  const { root, files } = await fixture('original\n')
  const document = createWorkspaceDocument(files, 'text')
  await expect(document.readWindow({ startLine: 1, version: 'wrong' })).rejects.toBeInstanceOf(WorkspaceDocumentStaleError)
  await document.readWindow({ startLine: 1 })
  await writeFile(path.join(root, 'text'), 'updated\n')
  await expect(document.readWindow({ startLine: 1 })).rejects.toThrow(/version changed/)
  await expect(document.readRange({ offset: 0, length: 20 }, AbortSignal.abort())).rejects.toThrow()
  document.dispose()
  await expect(document.readWindow({ startLine: 1 })).rejects.toThrow(/disposed/)
  await writeFile(path.join(root, 'text'), 'x'.repeat(300000))
  const large = createWorkspaceDocument(files, 'text')
  await expect(large.captureSmall()).rejects.toThrow(/bounded ranges/)
  await writeFile(path.join(root, 'text'), 'small\r\n')
  const small = createWorkspaceDocument(files, 'text')
  expect((await small.captureSmall()).text).toBe('small\r\n')
})

test('streaming search agrees with a whole-text oracle for Unicode and multiline literals', async () => {
  const text = ('a🐈\r\n界needle\rneedle\nend café\r\n').repeat(13) + '🐈tail'
  const { files } = await fixture(text)
  for (const query of ['🐈', 'needle', '\r\n界', 'é\r\n', 'end café', 'absent']) {
    const expected: { line: number; byteOffset: number }[] = []
    for (let at = text.indexOf(query); at !== -1; at = text.indexOf(query, at + query.length)) {
      expected.push({ line: 1 + (text.slice(0, at).match(/\r\n|\r|\n/g)?.length ?? 0), byteOffset: Buffer.byteLength(text.slice(0, at)) })
    }
    for (const chunkBytes of [3, 7, 17]) {
      const document = createWorkspaceDocument(files, 'text', { chunkBytes, cleanChunkBudgetBytes: 0 })
      const actual = []
      for await (const hit of document.searchLiteral(query)) actual.push({ line: hit.line, byteOffset: hit.byteOffset })
      expect(actual).toEqual(expected)
      document.dispose()
    }
  }
}, 30_000)

test('invalid UTF-8 at EOF cannot be silently dropped or trap a streaming scan', async () => {
  const { files } = await fixture(Buffer.from([0x61, 0xe2, 0x82]))
  const document = createWorkspaceDocument(files, 'text', { chunkBytes: 2 })
  await expect(document.readWindow({ startLine: 1 })).rejects.toThrow(/UTF-8/)
})
