import { describe, expect, test } from 'bun:test'
import { EditorBuffer, EditorTextStore } from '../editor-buffer'

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const points = (text: string) => [...segmenter.segment(text)].map(part => part.index).concat(text.length)
const make = (text = '') => new EditorBuffer({ path: '/indexed', text, baseHash: 'base' })
const encoder = new TextEncoder()
function check(store: EditorTextStore, text: string) {
  const boundaries = points(text)
  expect(store.toString()).toBe(text)
  expect(store.length).toBe(text.length)
  expect(store.byteLength).toBe(encoder.encode(text).length)
  expect(store.graphemeCount).toBe(boundaries.length - 1)
  for (let index = 0; index < boundaries.length; index++) {
    const offset = boundaries[index]!
    expect(store.isBoundary(offset)).toBe(true)
    expect(store.graphemeOffsetAt(index)).toBe(offset)
    expect(store.graphemeIndexAt(offset)).toBe(index)
    expect(store.byteOffsetAt(offset)).toBe(encoder.encode(text.slice(0, offset)).length)
    expect(store.offsetAtByte(store.byteOffsetAt(offset))).toBe(offset)
  }
  const lines = text.split(/\r\n|\r|\n/)
  expect(store.lineCount).toBe(lines.length)
  expect(store.lineRange(0, lines.length).lines).toEqual(lines)
  let offset = 0
  for (let line = 0; line < lines.length; line++) {
    const body = lines[line]!
    expect(store.line(line)).toMatchObject({ line, start: offset, end: offset + body.length, text: body })
    expect(store.lineRange(line, line + 1).lines).toEqual([body])
    const columns = points(body)
    for (let column = 0; column < columns.length; column++) {
      expect(store.offsetAt(line, column)).toBe(offset + columns[column]!)
      expect(store.positionAt(offset + columns[column]!)).toEqual({ line, column, character: columns[column]! })
    }
    offset += body.length
    if (line < lines.length - 1) offset += text.slice(offset, offset + 2) === '\r\n' ? 2 : 1
  }
  expect(store.stats().height).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(store.stats().leaves + 1)) + 1)
}
function rng(seed: number) {
  return (max: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed >>> 8) % max }
}
const atoms = ['a', ' ', '\t', '\ufeff', 'é', 'e\u0301', '🐈', '👩‍👧', '🇫🇷', '\r\n', '\n', '\r', '\u0301', '\u200d', 'क्', 'ष']

describe('indexed editor text store', () => {
  test('exact Unicode, mixed line endings, final newline, scalar byte floors and clamping', () => {
    for (const text of ['', '\n', '\r\n', 'a\r\nb\rc\n', '\ufeffé🐈e\u0301👩‍👧🇫🇷\r\nx\n']) check(EditorTextStore.from(text), text)
    const store = EditorTextStore.from('a🐈z\r\n')
    expect(store.offsetAtByte(2)).toBe(1)
    expect(store.offsetAtByte(4)).toBe(1)
    expect(store.byteOffsetAt(2)).toBe(1)
    expect(store.snap(2)).toBe(3)
    expect(store.lineRange(0, 1)).toMatchObject({ text: 'a🐈z\r\n', startOffset: 0, endOffset: 6, lines: ['a🐈z'] })
    expect(store.lineRange(1, 99).lines).toEqual([''])
    expect(store.lineRange(99, 100).lines).toEqual([])
    expect(store.offsetAt(-1, 99)).toBe(4)
    expect(() => store.positionAt(NaN)).toThrow(RangeError)
    expect(() => EditorTextStore.from('\ud800')).toThrow(RangeError)
  })

  test('persistent chunk joins repair CRLF, combining marks, ZWJ and long regional-indicator runs', () => {
    const cases = [
      { text: 'x'.repeat(1023) + '\rZ\nq', start: 1024, end: 1025, insert: '' },
      { text: 'x'.repeat(1023) + '👩👧' + 'y'.repeat(2200), start: 1025, end: 1025, insert: '\u200d' },
      { text: 'x'.repeat(1024) + 'a' + 'y'.repeat(2200), start: 1025, end: 1025, insert: '\u0301' },
      { text: '🇫'.repeat(2600) + 'x', start: 0, end: 0, insert: '🇷' },
      { text: 'a' + '\u0301'.repeat(8000) + 'b\r\n', start: 8001, end: 8001, insert: '\u0301' },
    ]
    for (const { text, start, end, insert } of cases) {
      const original = EditorTextStore.from(text)
      const next = original.replace(start, end, insert)
      check(next, text.slice(0, start) + insert + text.slice(end))
      expect(original.toString()).toBe(text)
    }
  })

  test('seeded Unicode property model covers edits, undo, redo, selections and CRLF', () => {
    for (const seed of [0x12345678, 0xcafebabe, 0xdeadbeef]) {
      const random = rng(seed)
      let current = '\ufeffa\r\ne\u0301👩‍👧🇫🇷\n'
      type State = { text: string; selections: { anchor: number; head: number }[] }
      type Transaction = { before: State; after: State }
      const buffer = make(current), past: Transaction[] = [], future: Transaction[] = []
      let selections = [{ anchor: 0, head: 0 }]
      for (let step = 0; step < 800; step++) {
        const operation = random(6)
        if (operation === 0 || operation === 1) {
          const stack = operation === 0 ? past : future, destination = operation === 0 ? future : past
          const next = stack.pop()
          expect(operation === 0 ? buffer.undo() : buffer.redo()).toBe(next !== undefined)
          if (next) {
            destination.push(next)
            const state = operation === 0 ? next.before : next.after
            current = state.text; selections = state.selections
          }
        } else {
          const boundaries = points(current)
          const anchor = boundaries[random(boundaries.length)]!, head = boundaries[random(boundaries.length)]!
          selections = [{ anchor, head }]; buffer.setSelections(selections)
          const a = random(boundaries.length), b = random(boundaries.length)
          const start = boundaries[Math.min(a, b)]!, end = boundaries[Math.max(a, b)]!
          const insert = Array.from({ length: random(4) }, () => atoms[random(atoms.length)]!).join('')
          const next = current.slice(0, start) + insert + current.slice(end)
          const accepted = next !== current
          const before = { text: current, selections }
          expect(buffer.applyEdits([{ start, end, text: insert }])).toBe(accepted)
          if (accepted) {
            const nextPoints = points(next)
            const map = (offset: number) => nextPoints.find(point => point >= (offset < start ? offset : offset <= end ? start + insert.length : offset + insert.length - (end - start)))!
            selections = [{ anchor: map(anchor), head: map(head) }]
            past.push({ before, after: { text: next, selections } })
            if (past.length > EditorBuffer.capabilities.maxTransactions) past.shift()
            future.length = 0; current = next
          }
        }
        expect(buffer.snapshot()).toMatchObject({ text: current, selections })
        expect(buffer.lineRange(0, buffer.lineCount).lines).toEqual(current.split(/\r\n|\r|\n/))
        expect(buffer.byteLength).toBe(encoder.encode(current).length)
      }
    }
  })

  test('random persistent chunk edits and viewport/position indexes agree with fresh segmentation', () => {
    const random = rng(986423)
    let text = ('abc🐈e\u0301\r\n🇫🇷\t').repeat(180)
    let store = EditorTextStore.from(text)
    for (let step = 0; step < 120; step++) {
      const boundaries = points(text)
      const at = random(boundaries.length)
      const start = boundaries[at]!, end = boundaries[Math.min(boundaries.length - 1, at + random(8))]!
      const insert = atoms[random(atoms.length)]!
      store = store.replace(start, end, insert)
      text = text.slice(0, start) + insert + text.slice(end)
      if (step % 15 === 0) check(store, text)
      expect(store.toString()).toBe(text)
    }
    check(store, text)
  })

  test('seeded batch transactions preserve simultaneous source offsets through Unicode joins', () => {
    const random = rng(885471)
    let text = ('🐈a\r\ne\u0301🇫🇷 ').repeat(120)
    const buffer = make(text)
    for (let step = 0; step < 90; step++) {
      const boundaries = points(text)
      const indexes = [...new Set(Array.from({ length: 6 }, () => random(boundaries.length)))].sort((a, b) => a - b)
      const edits = []
      for (let index = 0; index + 1 < indexes.length; index += 2) {
        edits.push({ start: boundaries[indexes[index]!]!, end: boundaries[indexes[index + 1]!]!, text: atoms[random(atoms.length)]! })
      }
      if (!edits.length) continue
      let next = text
      for (const edit of [...edits].reverse()) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end)
      expect(buffer.applyEdits(edits)).toBe(next !== text)
      if (next !== text) {
        expect(buffer.snapshot().text).toBe(next)
        expect(buffer.undo()).toBe(true)
        expect(buffer.snapshot().text).toBe(text)
        expect(buffer.redo()).toBe(true)
        text = next
      }
      expect(buffer.byteLength).toBe(encoder.encode(text).length)
      expect(buffer.lineRange(0, buffer.lineCount).lines).toEqual(text.split(/\r\n|\r|\n/))
    }
  })

  test('seeded controlled snapshots preserve exact text even when common prefixes split graphemes', () => {
    const random = rng(990671)
    const buffer = make('ab\r\n👩👧🇫🇷')
    let text = buffer.snapshot().text
    for (let step = 0; step < 90; step++) {
      const scalarPoints = [0]
      let units = 0
      for (const scalar of text) { units += scalar.length; scalarPoints.push(units) }
      const a = random(scalarPoints.length), b = random(scalarPoints.length)
      const start = scalarPoints[Math.min(a, b)]!, end = scalarPoints[Math.max(a, b)]!
      const next = text.slice(0, start) + atoms[random(atoms.length)]! + text.slice(end)
      const cursor = random(next.length + 1)
      expect(buffer.replaceFromInput(next, cursor)).toBe(true)
      const expectedCursor = points(next).find(point => point >= cursor)!
      expect(buffer.snapshot()).toMatchObject({ text: next, selections: [{ anchor: expectedCursor, head: expectedCursor }] })
      text = next
    }
  })

  test('metadata stays lazy and explicit text access is cached only for the captured generation', () => {
    const original = 'line\r\n'.repeat(4096)
    const buffer = make(original)
    expect(buffer.insert('first')).toBe(true)
    const first = buffer.snapshot()
    expect(first.dirty).toBe(true)
    expect(buffer.storageStats().materializedUnits).toBe(0)
    expect(first.text === 'first' + original).toBe(true)
    expect(buffer.snapshot().text === first.text).toBe(true)
    expect(buffer.storageStats().materializedUnits).toBe(buffer.length)
    expect(buffer.insert('second')).toBe(true)
    const second = buffer.snapshot()
    expect(buffer.storageStats().materializedUnits).toBe(0)
    expect(buffer.undo()).toBe(true)
    expect(second.text === 'firstsecond' + original).toBe(true)
    expect(first.text === 'first' + original).toBe(true)
  })

  test('operation and retained-memory benchmark stays local on 1 MiB documents including snapshot consumers', () => {
    const text = 'const x = 1;\r\n'.repeat(74000)
    const buffer = make(text)
    const initial = buffer.storageStats()
    const started = performance.now()
    let segmented = 0, allocated = 0
    for (let step = 0; step < 100; step++) {
      const at = buffer.offsetAt(40000, 4)
      buffer.setSelections([{ anchor: at, head: at }])
      expect(buffer.insert(step % 2 ? '🐈' : 'x')).toBe(true)
      const stats = buffer.storageStats()
      segmented += stats.segmentedUnits; allocated += stats.createdNodes
      expect(stats.segmentedUnits).toBeLessThan(5000)
      expect(stats.createdNodes).toBeLessThan(100)
      expect(stats.materializedUnits).toBe(0)
      expect(buffer.lineRange(39990, 40010).lines).toHaveLength(20)
      // Real callers request snapshots: old roots must never retain full strings.
      const snapshot = buffer.snapshot()
      expect(snapshot.dirty).toBe(true)
      expect(buffer.storageStats().materializedUnits).toBe(0)
      expect(snapshot.text.length).toBe(buffer.length)
      expect(buffer.storageStats().materializedUnits).toBe(buffer.length)
    }
    const final = buffer.storageStats()
    expect(final.retained.textUnits - initial.retained.textUnits).toBeLessThan(400000)
    expect(final.retained.estimatedBytes - initial.retained.estimatedBytes).toBeLessThan(16 * 1024 * 1024)
    expect(segmented).toBeLessThan(500000)
    for (let step = 0; step < 100; step++) expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe(text)
    console.info('indexed-editor benchmark', JSON.stringify({ utf8Bytes: initial.byteLength, edits: 100, elapsedMs: Math.round(performance.now() - started), segmented, allocated, retainedBytes: final.retained.estimatedBytes, initialRetainedBytes: initial.retained.estimatedBytes }))
  })

  test('long-line edits stay chunk-local and regional-indicator propagation is linear', () => {
    let store = EditorTextStore.from('a'.repeat(1024 * 1024 - 200))
    const started = performance.now()
    let segmented = 0
    for (let step = 0; step < 100; step++) {
      store = store.replace(500000, 500000, 'x')
      segmented += store.stats().segmentedUnits
      expect(store.stats().segmentedUnits).toBeLessThan(5000)
      expect(store.stats().createdNodes).toBeLessThan(100)
      expect(store.stats().materializedUnits).toBe(0)
      expect(store.positionAt(500001)).toEqual({ line: 0, column: 500001, character: 500001 })
      expect(store.offsetAt(0, 500001)).toBe(500001)
    }
    const flags = '🇫'.repeat(40000)
    const repaired = EditorTextStore.from(flags).replace(0, 0, '🇷')
    expect(repaired.toString()).toBe('🇷' + flags)
    expect(repaired.graphemeCount).toBe(20001)
    expect(repaired.stats().segmentedUnits).toBeLessThan(flags.length * 4)
    console.info('indexed-editor long-line benchmark', JSON.stringify({ edits: 100, elapsedMs: Math.round(performance.now() - started), segmented, propagatedUnits: repaired.stats().segmentedUnits }))
  })

  test('controlled input diffs segment local edits and keep joined cursors valid', () => {
    const buffer = make('a'.repeat(200000) + '👩👧\r\n')
    const next = 'a'.repeat(200000) + '👩‍👧\r\n'
    expect(buffer.replaceFromInput(next, 200003)).toBe(true)
    expect(buffer.storageStats().segmentedUnits).toBeLessThan(5000)
    expect(buffer.snapshot().selections).toEqual([{ anchor: 200005, head: 200005 }])
    expect(buffer.storageStats().materializedUnits).toBe(0)
    expect(buffer.undo()).toBe(true)
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe(next)
  })
})

describe('indexed editor line and literal commands', () => {
  test('Tab and comments use union of selected lines and exclude exclusive next-line endpoints', () => {
    const buffer = make('a\r\n  b\r\nc\n')
    const selections = [{ anchor: 0, head: 8 }, { anchor: 3, head: 8 }]
    buffer.setSelections(selections)
    expect(buffer.indentSelection()).toBe(true)
    expect(buffer.snapshot().text).toBe('  a\r\n    b\r\nc\n')
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().selections).toEqual(selections)
    expect(buffer.toggleLineComment()).toBe(true)
    expect(buffer.snapshot().text).toBe('// a\r\n  // b\r\nc\n')
    expect(buffer.toggleLineComment()).toBe(true)
    expect(buffer.snapshot().text).toBe('a\r\n  b\r\nc\n')
    expect(buffer.indentSelection(true)).toBe(true)
    expect(buffer.snapshot().text).toBe('a\r\nb\r\nc\n')
    const tabbed = make('\tfoo\r\n\n  bar')
    tabbed.blockSelect(0, 2, 0, 0)
    expect(tabbed.toggleLineComment('#')).toBe(true)
    expect(tabbed.snapshot().text).toBe('\t# foo\r\n\n  # bar')
    expect(tabbed.indentSelection(true)).toBe(true)
    expect(tabbed.snapshot().text).toBe('# foo\r\n\n# bar')
  })

  test('line commands and one/all literal replacement are version-bound single undo steps', () => {
    const buffer = make('e\u0301 foo\r\nfoo\n')
    expect(buffer.replaceLiteral('e', 'x', 0, true)).toBe(false)
    expect(buffer.replaceLiteral('foo', 'longer', 0, true)).toBe(true)
    expect(buffer.snapshot().text).toBe('e\u0301 longer\r\nlonger\n')
    expect(buffer.replaceLiteral('longer', 'x', 0)).toBe(false)
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('e\u0301 foo\r\nfoo\n')
    expect(buffer.indentLines(0, 1, '\t', false, 0)).toBe(false)
    expect(buffer.indentLines(0, 1, '\t')).toBe(true)
    expect(buffer.toggleLineComments(0, 1, '//')).toBe(true)
    expect(buffer.undo()).toBe(true)
    expect(buffer.undo()).toBe(true)
    expect(buffer.findNext('foo', 0)).toEqual({ start: 3, end: 6 })
    expect(buffer.findPrevious('foo', buffer.length)).toEqual({ start: 8, end: 11 })
  })
})
