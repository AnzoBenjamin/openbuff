import { createHash } from 'node:crypto'

import { describe, expect, test } from 'bun:test'

import { createGateReviewedContent } from '../services/gate-reviewed-content'

import type { GateReviewedText } from '@codebuff/common/util/gate-workspace'

const markerOf = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}:${Buffer.byteLength(text)}`
const fileText = (text: string): GateReviewedText => ({
  kind: 'file',
  digest: createHash('sha256').update(text).digest('hex'),
  byteLength: Buffer.byteLength(text),
  text,
})
const lines = (count: number, label = 'line') =>
  Array.from({ length: count }, (_unused, index) => `  const ${label}${index + 1} = ${index + 1}`).join('\n') + '\n'

describe('retain', () => {
  test('retains only exactly the approved bytes, as text, within bounds', () => {
    const store = createGateReviewedContent({ maxFileBytes: 64 })
    const approved = 'export const a = 1\n'
    expect(store.retain('a.ts', markerOf(approved), () => fileText(approved))).toBe(true)
    // The bytes moved after approval: nothing is retained under the old marker.
    expect(store.retain('b.ts', markerOf('old\n'), () => fileText('new\n'))).toBe(false)
    expect(store.retain('c.ts', markerOf('x'), () => ({ kind: 'unavailable', reason: 'protected' }))).toBe(false)
    const big = 'x'.repeat(65)
    expect(store.retain('big.ts', markerOf(big), () => fileText(big))).toBe(false)
  })

  test('evicts the oldest entries to stay within the entry and byte bounds', () => {
    const store = createGateReviewedContent({ maxEntries: 2 })
    const texts = ['one\n', 'two\n', 'three\n']
    texts.forEach((text, index) => {
      expect(store.retain(`f${index}.ts`, markerOf(text), () => fileText(text))).toBe(true)
    })
    const unread = () => fileText('changed\n')
    const ask = (index: number) =>
      store.describe({ path: `f${index}.ts`, priorMarker: markerOf(texts[index]!), contextLines: 0, maxPatchChars: 100 }, unread)
    expect(ask(0)).toEqual({ status: 'unavailable', reason: 'not-retained' })
    expect(ask(2).status).toBe('changed')
  })
})

describe('describe', () => {
  const approved = lines(300)

  test('reports merged context regions, the changed line count and a compact patch', () => {
    const store = createGateReviewedContent()
    store.retain('src/a.ts', markerOf(approved), () => fileText(approved))
    const current = approved
      .replace('  const line100 = 100', '  const line100 = 1000')
      .replace('  const line110 = 110', '  const line110 = 1100')
      .replace('  const line250 = 250', '  const line250 = 2500')
    const delta = store.describe(
      { path: 'src/a.ts', priorMarker: markerOf(approved), contextLines: 5, maxPatchChars: 10_000 },
      () => fileText(current),
    )
    expect(delta).toMatchObject({
      status: 'changed',
      marker: markerOf(current),
      totalLines: 300,
      changedLines: 6,
      declarationChanged: false,
      patchTruncated: false,
    })
    if (delta.status !== 'changed') throw new Error('expected a change')
    // Lines 100 and 110 share one region once their context overlaps.
    expect(delta.regions).toEqual([
      [95, 115],
      [245, 255],
    ])
    expect(delta.patch).toContain('-  const line100 = 100')
    expect(delta.patch).toContain('+  const line100 = 1000')
  })

  test('flags a changed declaration, export or import line', () => {
    const store = createGateReviewedContent()
    const base = `import { a } from './a'\n${lines(200)}export function run() {}\n`
    store.retain('src/b.ts', markerOf(base), () => fileText(base))
    for (const current of [
      base.replace("import { a } from './a'", "import { a, b } from './a'"),
      base.replace('export function run() {}', 'export function run(flag: boolean) {}'),
    ]) {
      const delta = store.describe(
        { path: 'src/b.ts', priorMarker: markerOf(base), contextLines: 3, maxPatchChars: 10_000 },
        () => fileText(current),
      )
      expect(delta).toMatchObject({ status: 'changed', declarationChanged: true })
    }
  })

  test('anchors a pure deletion, truncates the patch, and reports unchanged or unreadable files', () => {
    const store = createGateReviewedContent()
    store.retain('src/c.ts', markerOf(approved), () => fileText(approved))
    const current = approved.replace('  const line150 = 150\n', '')
    const delta = store.describe(
      { path: 'src/c.ts', priorMarker: markerOf(approved), contextLines: 0, maxPatchChars: 10 },
      () => fileText(current),
    )
    if (delta.status !== 'changed') throw new Error('expected a change')
    expect(delta.changedLines).toBe(1)
    expect(delta.regions).toEqual([[149, 150]])
    expect(delta.patch).toHaveLength(10)
    expect(delta.patchTruncated).toBe(true)
    expect(
      store.describe(
        { path: 'src/c.ts', priorMarker: markerOf(approved), contextLines: 0, maxPatchChars: 10 },
        () => fileText(approved),
      ),
    ).toEqual({ status: 'unchanged', reason: 'same-bytes' })
    expect(
      store.describe(
        { path: 'src/c.ts', priorMarker: markerOf(approved), contextLines: 0, maxPatchChars: 10 },
        () => ({ kind: 'absent' }),
      ),
    ).toEqual({ status: 'unavailable', reason: 'absent' })
  })
})

test('numbers an empty patch range by the line before it, as unified diffs do', () => {
  // The patch keeps 3 lines of context, so only deleting everything leaves
  // the new side empty.
  const store = createGateReviewedContent()
  const approved = 'only line\n'
  store.retain('src/d.ts', markerOf(approved), () => fileText(approved))
  const delta = store.describe(
    { path: 'src/d.ts', priorMarker: markerOf(approved), contextLines: 0, maxPatchChars: 10_000 },
    () => fileText(''),
  )
  if (delta.status !== 'changed') throw new Error('expected a change')
  expect(delta.patch.split('\n')[0]).toBe('@@ -1,1 +0,0 @@')
  expect(delta.totalLines).toBe(0)
})
