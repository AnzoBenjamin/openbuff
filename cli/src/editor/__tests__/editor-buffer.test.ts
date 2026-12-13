import { describe, expect, test } from 'bun:test'
import { EditorBuffer, EditorTextStore } from '../editor-buffer'
import { prepareUndoHistory } from '../editor-buffer-types'

const make = (text = '') => new EditorBuffer({ path: '/document', text, baseHash: 'base' })
const cursor = (offset: number) => ({ anchor: offset, head: offset })

describe('EditorBuffer', () => {
  test('prepared edits are immutable previews, copy inputs, and commit only once', () => {
    const buffer = make('abc')
    const before = buffer.snapshot()
    const edits = [{ start: 0, end: 1, text: 'X' }]
    const plan = buffer.prepareEdits(edits, 0)!
    expect(plan).toMatchObject({ buffer, path: '/document', expectedVersion: 0, before: 'abc', after: 'Xbc' })
    expect(Object.isFrozen(plan)).toBe(true)
    expect(buffer.snapshot()).toEqual(before)
    expect(buffer.undo()).toBe(false)
    edits[0]!.text = 'corrupted'
    edits.push({ start: 1, end: 2, text: 'corrupted' })
    expect(plan.isCurrent()).toBe(true)
    expect(plan.commit()).toBe(true)
    expect(plan.isCurrent()).toBe(false)
    expect(plan.commit()).toBe(false)
    expect(buffer.snapshot()).toMatchObject({ text: 'Xbc', version: 1, baseText: 'abc', baseHash: 'base' })
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('abc')
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe('Xbc')
  })

  test('prepared edits invalidate for selection, history, basis, conflict, and recovery changes', () => {
    const mutations = [
      (b: EditorBuffer) => b.setSelections([cursor(1)]),
      (b: EditorBuffer) => { b.insert('x'); b.undo() },
      (b: EditorBuffer) => b.markSaved({ version: 0, text: 'abc', hash: 'new-basis' }),
      (b: EditorBuffer) => { b.insert('x'); b.observeDisk('disk', 'disk-hash') },
      (b: EditorBuffer) => b.restore({ text: 'abc', baseText: 'abc', baseHash: 'base', version: 0 }),
      (b: EditorBuffer) => b.discardLocal(),
    ]
    for (const mutate of mutations) {
      const buffer = make('abc')
      const plan = buffer.prepareEdits([{ start: 0, end: 1, text: 'X' }], 0)!
      mutate(buffer)
      const changed = buffer.snapshot()
      expect(plan.isCurrent()).toBe(false)
      expect(plan.commit()).toBe(false)
      expect(buffer.snapshot()).toEqual(changed)
    }
    const dirty = make('abc')
    dirty.insert('local')
    const plan = dirty.prepareEdits([{ start: 0, end: 0, text: 'X' }], 1)!
    dirty.observeDisk('disk', 'disk-hash') // Conflict changes without a text version change.
    expect(dirty.snapshot().version).toBe(1)
    expect(plan.commit()).toBe(false)
  })

  test('staging enforces exact versions, graphemes, text budgets, and preserves redo', () => {
    const buffer = make('a\r\n🐈e\u0301')
    const before = buffer.snapshot()
    expect(buffer.prepareEdits([{ start: 0, end: 1, text: 'X' }], 1)).toBeUndefined()
    expect(buffer.prepareEdits([{ start: 0, end: 1, text: 'X' }], NaN)).toBeUndefined()
    expect(buffer.prepareEdits([{ start: 2, end: 2, text: 'X' }], 0)).toBeUndefined()
    expect(buffer.prepareEdits([{ start: 4, end: 4, text: 'X' }], 0)).toBeUndefined()
    expect(buffer.prepareEdits([{ start: 0, end: 0, text: '\ud800' }], 0)).toBeUndefined()
    expect(buffer.prepareEdits([{ start: 0, end: 0, text: 'X'.repeat(1024 * 1024) }], 0)).toBeUndefined()
    expect(buffer.prepareEdits([], 0)).toBeUndefined()
    expect(buffer.prepareEdits([
      { start: 0, end: 1, text: 'X'.repeat(600 * 1024) },
      { start: 3, end: 5, text: 'Y'.repeat(600 * 1024) },
    ], 0)).toBeUndefined()
    expect(buffer.snapshot()).toEqual(before)
    buffer.insert('x')
    buffer.undo()
    const plan = buffer.prepareEdits([{ start: 0, end: 1, text: 'X' }], buffer.snapshot().version)!
    expect(plan.isCurrent()).toBe(true)
    expect(buffer.redo()).toBe(true)
    expect(plan.commit()).toBe(false)
  })
  test('snapshots isolate selections and conflict objects', () => {
    const buffer = make('abc')
    buffer.setSelections([cursor(1)])
    buffer.insert('X')
    buffer.observeDisk('disk', 'disk-hash')
    const snapshot = buffer.snapshot()
    snapshot.selections[0]!.head = 100
    snapshot.conflict!.text = 'corrupted'
    expect(buffer.snapshot().selections).toEqual([cursor(2)])
    expect(buffer.snapshot().conflict).toEqual({ text: 'disk', hash: 'disk-hash' })
    expect(snapshot.path).toBe('/document')
  })

  test('text-input diffs create a minimal undo transaction and snap cursor to grapheme boundaries', () => {
    const buffer = new EditorBuffer({ path: 'input.ts', text: 'alpha 🐈 omega', baseHash: 'raw' })
    buffer.setSelections([{ anchor: 6, head: 6 }])
    expect(buffer.replaceFromInput('alpha X🐈 omega', 7)).toBe(true)
    expect(buffer.snapshot()).toMatchObject({ text: 'alpha X🐈 omega', selections: [{ anchor: 7, head: 7 }] })
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('alpha 🐈 omega')
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe('alpha X🐈 omega')
    expect(buffer.replaceFromInput('alpha X🐈 omega', 8)).toBe(true)
    expect(buffer.snapshot().selections).toEqual([{ anchor: 9, head: 9 }])
  })

  test('adjacent multicursor deletions undo in source order and preserve selection state', () => {
    const buffer = make('a🐈b')
    const cursors = [{ anchor: 1, head: 1 }, { anchor: 3, head: 3 }]
    buffer.setSelections(cursors)
    expect(buffer.delete('backward')).toBe(true)
    expect(buffer.snapshot().text).toBe('b')
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot()).toMatchObject({ text: 'a🐈b', selections: cursors })
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe('b')
    buffer.undo()
    buffer.setSelections([{ anchor: 0, head: 0 }, { anchor: 1, head: 1 }])
    expect(buffer.delete('backward')).toBe(true)
    expect(buffer.snapshot().text).toBe('🐈b')
  })

  test('atomic edits reject stale, overlapping, duplicate, and invalid ranges without mutation', () => {
    const buffer = make('abcdef')
    const initial = buffer.snapshot()
    const invalid = [
      [{ start: -1, end: 0, text: 'x' }],
      [{ start: 0, end: 7, text: 'x' }],
      [{ start: 2, end: 1, text: 'x' }],
      [{ start: 0.5, end: 1, text: 'x' }],
      [{ start: 0, end: 1, text: 'x' }, { start: 0, end: 0, text: 'y' }],
      [{ start: 0, end: 3, text: 'x' }, { start: 2, end: 4, text: 'y' }],
      [{ start: 0, end: 0, text: '\ud800' }],
      [{ start: 0, end: 0, text: '\udc00' }],
    ]
    for (const edits of invalid) {
      expect(buffer.applyEdits(edits)).toBe(false)
      expect(buffer.snapshot()).toEqual(initial)
    }
    expect(buffer.applyEdits([{ start: 0, end: 1, text: 'x' }], 9)).toBe(false)
    expect(buffer.applyEdits([])).toBe(false)
    expect(buffer.undo()).toBe(false)
    expect(buffer.applyEdits([
      { start: 4, end: 6, text: 'YZ' }, { start: 0, end: 2, text: 'X' },
    ], 0)).toBe(true)
    expect(buffer.snapshot().text).toBe('XcdYZ')
    expect(buffer.snapshot().version).toBe(1)
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('abcdef')
    expect(buffer.undo()).toBe(false)
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe('XcdYZ')
  })

  test('multi-cursor replacement preserves cursor order and handles adjacent ranges', () => {
    const buffer = make('abcdef')
    const selections = [{ anchor: 4, head: 6 }, { anchor: 2, head: 0 }, { anchor: 2, head: 4 }]
    buffer.setSelections(selections)
    expect(buffer.insert('XYZ')).toBe(true)
    expect(buffer.snapshot().text).toBe('XYZXYZXYZ')
    expect(buffer.snapshot().selections).toEqual([cursor(9), cursor(3), cursor(6)])
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().selections).toEqual(selections)
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().selections).toEqual([cursor(9), cursor(3), cursor(6)])
    buffer.setSelections([cursor(0), cursor(9)])
    expect(buffer.insert('!')).toBe(true)
    expect(buffer.snapshot().text).toBe('!XYZXYZXYZ!')
    expect(buffer.snapshot().selections).toEqual([cursor(1), cursor(11)])
  })

  test('overlapping selections reject insert atomically', () => {
    const buffer = make('abcdef')
    buffer.setSelections([{ anchor: 0, head: 4 }, { anchor: 2, head: 6 }])
    const before = buffer.snapshot()
    expect(buffer.insert('x')).toBe(false)
    expect(buffer.snapshot()).toEqual(before)
  })

  test('Unicode graphemes, BOM, and CRLF retain exact bytes across history', () => {
    const original = '\ufeffa\r\ne\u0301👨‍👩‍👧‍👦🇫🇷z'
    const buffer = make(original)
    const points = new Set([0, original.length])
    for (const part of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(original)) points.add(part.index)
    for (let i = 0; i <= original.length; i++) {
      if (points.has(i)) continue
      expect(() => buffer.setSelections([cursor(i)])).toThrow(RangeError)
      expect(buffer.applyEdits([{ start: i, end: i, text: 'x' }])).toBe(false)
    }
    buffer.setSelections([cursor(original.length)])
    expect(buffer.insert('é')).toBe(true)
    buffer.undo()
    expect(buffer.snapshot().text).toBe(original)
    expect(buffer.snapshot().dirty).toBe(false)
    buffer.redo()
    expect(buffer.snapshot().text).toBe(original + 'é')
    expect(buffer.find('\n')).toBeUndefined()
    expect(buffer.find('e')).toBeUndefined()
    expect(buffer.find('e\u0301')).toEqual({ start: 4, end: 6 })
  })

  test('inserted combining marks and joiners keep cursors on resulting grapheme boundaries', () => {
    const buffer = make('ab')
    buffer.setSelections([cursor(1)])
    buffer.insert('\u0301')
    expect(buffer.snapshot().text).toBe('a\u0301b')
    expect(buffer.snapshot().selections).toEqual([cursor(2)])
    const emoji = make('👩👧')
    emoji.setSelections([cursor(2)])
    expect(emoji.insert('\u200d')).toBe(true)
    expect(emoji.snapshot().selections).toEqual([cursor(5)])
  })

  test('literal find searches both directions without wrapping', () => {
    const buffer = make('a.b a.b')
    expect(buffer.find('a.b')).toEqual({ start: 0, end: 3 })
    expect(buffer.find('a.b', 1)).toEqual({ start: 4, end: 7 })
    expect(buffer.find('a.b', undefined, 'backward')).toEqual({ start: 4, end: 7 })
    expect(buffer.find('a.b', 3, -1)).toEqual({ start: 0, end: 3 })
    expect(buffer.find('missing')).toBeUndefined()
    expect(buffer.find('')).toBeUndefined()
  })

  test('select next word and repeated literal occurrences, wrap without overlap', () => {
    const buffer = make('cat dog cat cat')
    buffer.setSelections([cursor(9)])
    expect(buffer.selectNextOccurrence()).toBe(true)
    expect(buffer.snapshot().selections).toEqual([{ anchor: 8, head: 11 }])
    expect(buffer.selectNextOccurrence()).toBe(true)
    expect(buffer.selectNextOccurrence()).toBe(true)
    expect(buffer.snapshot().selections).toEqual([
      { anchor: 8, head: 11 }, { anchor: 12, head: 15 }, { anchor: 0, head: 3 },
    ])
    expect(buffer.selectNextOccurrence()).toBe(false)
    const overlap = make('aaaa')
    overlap.setSelections([{ anchor: 0, head: 3 }])
    expect(overlap.selectNextOccurrence()).toBe(false)
  })

  test('block selection clamps source lines and logical grapheme columns', () => {
    const buffer = make('a👩x\r\nq\r\ne\u0301\tZ')
    buffer.blockSelect(-1, 99, 1, 99)
    expect(buffer.snapshot().selections).toEqual([
      { anchor: 1, head: 4 }, { anchor: 7, head: 7 }, { anchor: 11, head: 13 },
    ])
    expect(buffer.insert('!')).toBe(true)
    expect(buffer.snapshot().text).toBe('a!\r\nq!\r\ne\u0301!')
    expect(() => buffer.blockSelect(NaN, 0, 0, 1)).toThrow(RangeError)
  })

  test('clean reload follows shifted source lines, preserving reversed and grapheme selections and clamping removed positions', () => {
    const buffer = make('first\r\nxy\r\ne\u0301🐈end\r\nlast')
    buffer.setSelections([
      { anchor: buffer.offsetAt(2, 3), head: buffer.offsetAt(1, 2) },
      cursor(buffer.offsetAt(3, 4)),
    ])
    expect(buffer.observeDisk('added\nfirst\nxy\ne\u0301🐈end\nlast', 'shift')).toBe('reloaded')
    expect(buffer.snapshot().selections).toEqual([
      { anchor: buffer.offsetAt(3, 3), head: buffer.offsetAt(2, 2) },
      cursor(buffer.offsetAt(4, 4)),
    ])
    expect(buffer.observeDisk('added\nfirst\nx\n🐈ab', 'shrink')).toBe('reloaded')
    expect(buffer.snapshot().selections).toEqual([
      { anchor: buffer.offsetAt(3, 3), head: buffer.offsetAt(2, 1) },
      cursor(buffer.length),
    ])
    expect(buffer.observeDisk('', 'empty')).toBe('reloaded')
    expect(buffer.snapshot().selections).toEqual([cursor(0)])
    expect(buffer.undo()).toBe(false)
  })

  test('clean disk reload and dirty conflicts preserve the saved basis until explicit discard', () => {
    const buffer = make('base')
    expect(buffer.observeDisk('base', 'base')).toBe('unchanged')
    expect(buffer.observeDisk('new', 'new-hash')).toBe('reloaded')
    expect(buffer.snapshot()).toMatchObject({ text: 'new', baseText: 'new', baseHash: 'new-hash', dirty: false })
    buffer.insert('local')
    expect(buffer.observeDisk('external', 'disk-hash')).toBe('conflict')
    expect(buffer.snapshot()).toMatchObject({
      text: 'localnew', baseText: 'new', baseHash: 'new-hash', dirty: true,
      conflict: { text: 'external', hash: 'disk-hash' },
    })
    expect(buffer.observeDisk('new', 'new-hash')).toBe('unchanged')
    expect(buffer.snapshot().conflict).toBeUndefined()
    buffer.observeDisk('external', 'disk-hash')
    buffer.useDisk()
    expect(buffer.snapshot()).toMatchObject({ text: 'external', baseText: 'external', baseHash: 'disk-hash', dirty: false })
    expect(buffer.snapshot().conflict).toBeUndefined()
    expect(buffer.undo()).toBe(false)
  })

  test('an equal-byte disk replacement is not adopted until explicitly rebased', () => {
    const original = { native: { dev: '1', ino: '2' } }
    const replacement = { native: { dev: '1', ino: '3' } }
    const buffer = new EditorBuffer({ path: 'test.txt', text: 'same', baseHash: 'same-hash', mutationBasis: original })
    buffer.insert('draft ')
    expect(buffer.observeDisk('same', 'same-hash', replacement)).toBe('conflict')
    expect(buffer.snapshot().mutationBasis?.native?.ino).toBe('2')
    expect(buffer.snapshot().conflict?.mutationBasis?.native?.ino).toBe('3')
    expect(buffer.rebaseOnDisk()).toBe(true)
    expect(buffer.snapshot().mutationBasis?.native?.ino).toBe('3')
    expect(buffer.snapshot().text).toBe('draft same')
  })

  test('async saves update the basis while retaining subsequent edits and ignore older completions', () => {
    const buffer = make('a')
    buffer.setSelections([cursor(1)])
    buffer.insert('b')
    const saving = buffer.snapshot()
    buffer.insert('c')
    buffer.markSaved({ version: saving.version, text: saving.text, hash: 'ab-hash' })
    expect(buffer.snapshot()).toMatchObject({ text: 'abc', baseText: 'ab', baseHash: 'ab-hash', dirty: true, version: 2 })
    buffer.markSaved({ version: 2, text: 'abc', hash: 'abc-hash' })
    buffer.markSaved({ version: 1, text: 'ab', hash: 'old-hash' })
    expect(buffer.snapshot()).toMatchObject({ text: 'abc', baseText: 'abc', baseHash: 'abc-hash', dirty: false })
    buffer.undo()
    expect(buffer.snapshot().dirty).toBe(true)
    expect(buffer.applyEdits([{ start: 0, end: 0, text: 'x' }], 2)).toBe(false)
    buffer.redo()
    expect(buffer.snapshot().dirty).toBe(false)
  })

  test('restore recovers local text and saved basis without fake undo or writes', () => {
    const buffer = make()
    buffer.restore({ baseText: '\ufeffdisk\r\n', baseHash: 'disk-hash', text: '\ufefflocal\r\n', version: 42 })
    expect(buffer.snapshot()).toMatchObject({ text: '\ufefflocal\r\n', baseText: '\ufeffdisk\r\n', baseHash: 'disk-hash', version: 42, dirty: true })
    expect(buffer.undo()).toBe(false)
    expect(buffer.redo()).toBe(false)
    const before = buffer.snapshot()
    expect(() => buffer.restore({ baseText: 'base', baseHash: 'x', text: '\ud800', version: 43 })).toThrow(RangeError)
    expect(buffer.snapshot()).toEqual(before)
  })

  test('typing past 100 transactions after Save keeps the nearest 100 undo/redo steps', () => {
    const buffer = make()
    const saved = '0123456789'.repeat(10)
    const typed = saved + ' after save'
    const floor = typed.length - 100
    for (let n = 1; n <= typed.length; n++) {
      const text = typed.slice(0, n)
      expect(buffer.replaceFromInput(text, n)).toBe(true)
      if (n === saved.length) buffer.markSaved({ version: buffer.currentVersion, text, hash: 'saved' })
    }
    expect(buffer.snapshot()).toMatchObject({ text: typed, version: typed.length, baseText: saved, baseHash: 'saved', dirty: true })
    const atLength = (n: number) => ({ text: typed.slice(0, n), selections: [cursor(n)], dirty: n !== saved.length })
    for (let n = typed.length - 1; n >= floor; n--) {
      expect(buffer.undo()).toBe(true)
      expect(buffer.snapshot()).toMatchObject(atLength(n))
    }
    expect(buffer.undo()).toBe(false)
    for (let n = floor + 1; n <= typed.length; n++) {
      expect(buffer.redo()).toBe(true)
      expect(buffer.snapshot()).toMatchObject(atLength(n))
    }
    expect(buffer.redo()).toBe(false)
  })

  test('a stale preview at capacity preserves both stacks; a committed branch replaces only redo', () => {
    const buffer = make()
    const limit = EditorBuffer.capabilities.maxTransactions
    for (let i = 0; i < limit; i++) expect(buffer.insert('x')).toBe(true)
    const full = buffer.snapshot()
    const plan = buffer.prepareEdits([{ start: 0, end: 1, text: '!' }], full.version)!
    expect(plan).toMatchObject({ before: full.text, after: '!' + full.text.slice(1) })
    expect(buffer.snapshot()).toEqual(full)
    expect(buffer.undo()).toBe(true)
    const undone = buffer.snapshot()
    expect(plan.commit()).toBe(false)
    expect(buffer.snapshot()).toEqual(undone)
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe(full.text)
    expect(buffer.undo()).toBe(true)
    expect(buffer.insert('y')).toBe(true)
    expect(buffer.redo()).toBe(false)
    expect(buffer.snapshot().text).toBe(undone.text + 'y')
    for (let i = 0; i < limit; i++) expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('')
    expect(buffer.undo()).toBe(false)
  })

  test('byte pressure evicts only the required oldest edits; oversized documents still refuse atomically', () => {
    const half = 512 * 1024, suffix = 'z'.repeat(half)
    const initial = 'a'.repeat(half) + suffix
    expect(() => make(initial + '!')).toThrow(RangeError)
    const buffer = make(initial)
    for (const char of ['b', 'c', 'd']) {
      expect(buffer.applyEdits([{ start: 0, end: half, text: char.repeat(half) }])).toBe(true)
    }
    // Each half replacement costs 2 MiB plus selections. The full replacement
    // costs 4 MiB plus selections, so exactly one older transaction still fits.
    const latest = 'e'.repeat(initial.length)
    expect(buffer.applyEdits([{ start: 0, end: buffer.length, text: latest }])).toBe(true)
    expect(buffer.snapshot()).toMatchObject({ text: latest, version: 4, baseText: initial, dirty: true })
    expect(buffer.undo()).toBe(true)
    const undone = buffer.snapshot()
    expect(undone.text).toBe('d'.repeat(half) + suffix)
    expect(buffer.insert('!')).toBe(false)
    expect(buffer.snapshot()).toEqual(undone)
    expect(buffer.redo()).toBe(true)
    expect(buffer.snapshot().text).toBe(latest)
    expect(buffer.undo()).toBe(true)
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('c'.repeat(half) + suffix)
    expect(buffer.undo()).toBe(false)
  })

  test('a single transaction must fit the byte budget including its selections', () => {
    // The selection snapshots leave 32 bytes: exactly eight replaced UTF-16
    // units in each direction. Stage directly to isolate the history charge.
    const start = EditorBuffer.capabilities.maxHistoryBytes / 32 - 1
    const selections = Array.from({ length: start }, (_, i) => cursor(i))
    const beforeStore = EditorTextStore.from('a'.repeat(start + 9))
    const stage = (width: number) => {
      const end = start + width, text = 'b'.repeat(width)
      return prepareUndoHistory([], { forward: [{ start, end, text }], beforeStore,
        afterStore: beforeStore.replace(start, end, text), beforeSelections: selections, afterSelections: selections })
    }
    expect(stage(8)?.[0]?.bytes).toBe(EditorBuffer.capabilities.maxHistoryBytes)
    expect(stage(9)).toBeUndefined()
  })

  test('deterministic randomized edits, undo, and redo match a string reference', () => {
    let seed = 0x12345678
    const random = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % max
    }
    const buffer = make('reference')
    let current = 'reference'
    const past: string[] = []
    const future: string[] = []
    for (let step = 0; step < 500; step++) {
      const operation = random(4)
      if (operation === 0) {
        const previous = past.pop()
        expect(buffer.undo()).toBe(previous !== undefined)
        if (previous !== undefined) { future.push(current); current = previous }
      } else if (operation === 1) {
        const next = future.pop()
        expect(buffer.redo()).toBe(next !== undefined)
        if (next !== undefined) { past.push(current); current = next }
      } else {
        const start = random(current.length + 1)
        const end = start + random(current.length - start + 1)
        const text = String.fromCharCode(97 + random(26)).repeat(random(4))
        const next = current.slice(0, start) + text + current.slice(end)
        const accepted = next !== current
        expect(buffer.applyEdits([{ start, end, text }])).toBe(accepted)
        if (accepted) {
          past.push(current)
          if (past.length > EditorBuffer.capabilities.maxTransactions) past.shift()
          current = next; future.length = 0
        }
      }
      expect(buffer.snapshot().text).toBe(current)
      expect(buffer.snapshot().dirty).toBe(current !== 'reference')
    }
  })
})
