import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { getContentHash } from '@codebuff/common/util/content-hash'
import type { ChatMessage } from '../../types/chat'
import { answerLocations, createAnswerCitations } from '../answer-citations'

const answer: ChatMessage = { id: 'answer', variant: 'ai', isComplete: true, timestamp: '', content: '' }

test('collects explicit source locations once in answer order, never from reasoning, external links or unsafe paths', () => {
  const root = '/work/checkout'
  const found = answerLocations({ ...answer, blocks: [
    { type: 'text', textType: 'reasoning', content: 'private.ts:17' },
    { type: 'text', content: 'See [the fix](src/a.ts#L12-L15), `folder with space/b.ts:9`, src/a.ts:12-15. Then /work/checkout/main.ts:2.' },
    { type: 'text', content: '[src/no.ts:5](https://example.test/a.ts#L1) /work/other.ts:55 ../bad.ts:1 .git/config:3 .env:1 http://host:80 a.ts:0 a.ts:4-2 at 12:34 localhost:3000' },
  ] }, root)
  expect(found.locations).toEqual([{ path: 'src/a.ts', line: 12, endLine: 15 }, { path: 'folder with space/b.ts', line: 9, endLine: 9 }, { path: 'main.ts', line: 2, endLine: 2 }])
  expect(found.limited).toBe(false)
  expect(answerLocations({ content: 'Do not rename `_config.ts:1` or **src/_other.ts:2**.' }).locations.map(row => row.path)).toEqual(['_config.ts', 'src/_other.ts'])
  expect(answerLocations({ ...answer, content:'no.ts:3', blocks:[{type:'text',textType:'reasoning',content:'no.ts:3'}] }).locations).toEqual([])
})

test('opens a native absolute citation at its exact line, without matching a neighboring worktree', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ob-citation-')))
  try {
    const name = 'source example.ts', file = join(root, name)
    writeFileSync(file, 'first\r\ncafé at the citation\r\nthird\r\n')
    const capture = createAnswerCitations({ ...answer, content: `Inspect \`${file}:2\`, not \`${join(root + '-other', name)}:2\`.` }, root)
    expect(capture.locations).toEqual([{ path: name, line: 2, endLine: 2 }])
    const source = await capture.preview(0, createLocalWorkspaceFiles(root), new AbortController().signal)
    expect(source.text).toBe('café at the citation')
    expect(source.provenance).toMatchObject({ identity: name, startLine: 2 })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('matches an explicit Windows drive under the bound root, not a different or implicit drive', () => {
  const root = String.raw`C:\Users\RUNNER~1\checkout`
  const content = `\`${root}\\src\\file.ts:8\` \`D:\\checkout\\src\\file.ts:9\` \`\\Users\\RUNNER~1\\checkout\\src\\file.ts:10\``
  expect(answerLocations({ content }, root).locations).toEqual([{ path: 'src/file.ts', line: 8, endLine: 8 }])
})

test('bounds the answer index and does not turn a clipped token into a location', () => {
  const result = answerLocations({ ...answer, content: Array.from({ length: 40 }, (_, i) => `a.ts:${i + 1}`).join(' ') })
  expect(result.locations).toHaveLength(32); expect(result.limited).toBe(true)
  const prefix = ' '.repeat(65536 - 'ab.ts:5'.length)
  expect(answerLocations({ ...answer, content: `${prefix}ab.ts:56789` }).locations).toEqual([])
})

test('projects the exact new-side lines of an untruncated same-answer review bundle; never interpolates hunks', async () => {
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,2 +2,2 @@\n-old\n+new\n context\n'
  const capture = createAnswerCitations({ ...answer, blocks: [{ type: 'tool', toolName: 'get_change_review_bundle', input: {}, toolCallId: 'diff-1', outputRaw: [{ type: 'json', value: { diff, snapshotId: 'd'.repeat(64), truncated: false } }] },
    { type: 'text', content: 'See a.ts:2-3, a.ts:3-4 and b.ts:2.' }] })
  const signal = new AbortController().signal, preview = await capture.preview(0, undefined, signal)
  expect(preview.text).toBe('new\ncontext'); expect(preview.notice).toContain('Retained diff'); expect(preview.provenance?.version).toBe('d'.repeat(64))
  for (const index of [1, 2]) await expect(capture.preview(index, undefined, signal)).rejects.toThrow('Current source unavailable')
})

test('uses only matching undecorated retained source, without requiring a local files port', async () => {
  const text = 'old beta\nold gamma'
  const block = { type: 'tool', toolCallId: 'read-1', toolName: 'read_files', input: {}, outputRaw: [{ type: 'json', value: {
    kind: 'read_files_result', version: 1, results: [{ selector: 'range', path: 'a.ts', complete: true, status: 'ok', startLine: 2, endLine: 3,
      content: '2|decorated', sourceContent: text, editAnchor: { contentHash: getContentHash(text) } }],
  } }] } as const
  const capture = createAnswerCitations({ ...answer, blocks: [block, { type: 'text', content: 'At a.ts:3 and b.ts:1.' }] })
  expect(capture.document.text).toContain('a.ts:3')
  const source = await capture.preview(0, undefined, new AbortController().signal)
  expect(source.text).toBe('old gamma'); expect(source.provenance?.startLine).toBe(3)
  expect(source.notice).toContain('Retained read'); expect(source.notice).toContain('read-1')
  await expect(capture.preview(1, undefined, new AbortController().signal)).rejects.toThrow('Current source unavailable')
})
