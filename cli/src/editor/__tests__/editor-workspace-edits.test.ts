import { describe, expect, test } from 'bun:test'
import { EditorBuffer } from '../editor-buffer'
import { prepareWorkspaceEdits, type WorkspaceEditDocument } from '../editor-workspace-edits'

const make = (path: string, text = 'abc') => new EditorBuffer({ path, text, baseHash: `base:${path}` })
const change = (buffer: EditorBuffer, text = 'X'): WorkspaceEditDocument => ({
  path: buffer.snapshot().path, buffer, expectedVersion: buffer.snapshot().version,
  edits: [{ start: 0, end: 1, text }],
})

// No filesystem, renderer, SDK, or persistence dependencies: these are buffer transactions only.
describe('workspace edit proposals', () => {
  test('previews exact identities without mutation and applies one local undo step per buffer', () => {
    const a = make('a.ts', '\ufeffa\r\ne\u0301🐈')
    const b = make('b.ts', '👨‍👩‍👧‍👦\r\nz')
    a.setSelections([{ anchor: 2, head: 2 }])
    b.setSelections([{ anchor: 0, head: b.snapshot().text.length }])
    const before = [a.snapshot(), b.snapshot()]
    const plan = prepareWorkspaceEdits([
      { ...change(a), edits: [{ start: 1, end: 2, text: '🇫🇷' }, { start: 4, end: 6, text: 'é' }] },
      { ...change(b), edits: [{ start: 0, end: 11, text: '🐈' }] },
    ])!
    expect(plan.documents.map(d => [d.path, d.buffer, d.expectedVersion, d.before, d.after])).toEqual([
      ['a.ts', a, 0, before[0]!.text, '\ufeff🇫🇷\r\né🐈'],
      ['b.ts', b, 0, before[1]!.text, '🐈\r\nz'],
    ])
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.isFrozen(plan.documents)).toBe(true)
    expect(plan.documents.every(Object.isFrozen)).toBe(true)
    expect([a.snapshot(), b.snapshot()]).toEqual(before)
    expect(plan.isCurrent()).toBe(true)
    expect(plan.apply()).toBe(true)
    expect(plan.isCurrent()).toBe(false)
    expect(plan.apply()).toBe(false)
    for (const [index, buffer] of [a, b].entries()) {
      expect(buffer.snapshot()).toMatchObject({ dirty: true, baseText: before[index]!.text, baseHash: before[index]!.baseHash })
      expect(buffer.undo()).toBe(true)
      expect(buffer.snapshot()).toMatchObject({ text: before[index]!.text, selections: before[index]!.selections, dirty: false })
      expect(buffer.undo()).toBe(false)
      expect(buffer.redo()).toBe(true)
      expect(buffer.snapshot().text).toBe(plan.documents[index]!.after)
    }
  })

  test('replacement proposals use exact versions, never repeated stale offsets', () => {
    const buffer = make('a', 'foo foo')
    const request = { ...change(buffer), edits: [{ start: 0, end: 3, text: 'longer' }, { start: 4, end: 7, text: 'x' }] }
    const first = prepareWorkspaceEdits([request])!
    const competing = prepareWorkspaceEdits([request])!
    expect(first.apply()).toBe(true)
    const after = buffer.snapshot()
    expect(after.text).toBe('longer x')
    expect(competing.apply()).toBe(false)
    expect(prepareWorkspaceEdits([request])).toBeUndefined()
    expect(buffer.snapshot()).toEqual(after)
    expect(prepareWorkspaceEdits([{ ...change(buffer), edits: [{ start: 7, end: 8, text: 'y' }] }])!.apply()).toBe(true)
    expect(buffer.snapshot().text).toBe('longer y')
  })

  test('caller edits cannot change a preview or the committed text, and dirty basis stays unchanged', () => {
    const a = make('a')
    a.insert('local')
    const before = a.snapshot()
    const edits = [{ start: 0, end: 1, text: 'X' }]
    const documents: WorkspaceEditDocument[] = [{ ...change(a), edits }]
    const plan = prepareWorkspaceEdits(documents)!
    edits[0]!.text = 'tampered'
    edits[0]!.start = 999
    documents.push(change(make('unrelated')))
    expect(plan.documents).toHaveLength(1)
    expect(plan.apply()).toBe(true)
    expect(a.snapshot()).toMatchObject({ text: 'Xocalabc', baseText: before.baseText, baseHash: before.baseHash, dirty: true })
    a.undo()
    expect(a.snapshot().text).toBe(before.text)
  })

  test('a stale document causes zero changes to every other document, including history', () => {
    for (const staleFirst of [true, false]) {
      const a = make('a'), b = make('b')
      a.insert('local')
      a.undo() // Refusal must retain this redo stack too.
      const plan = prepareWorkspaceEdits([change(a), change(b)])!
      const stale = staleFirst ? a : b
      stale.setSelections([{ anchor: 1, head: 1 }])
      const before = [a.snapshot(), b.snapshot()]
      expect(plan.isCurrent()).toBe(false)
      expect(plan.apply()).toBe(false)
      expect([a.snapshot(), b.snapshot()]).toEqual(before)
      expect(b.undo()).toBe(false)
      expect(a.redo()).toBe(true)
    }
  })

  test('a text-stale document refuses the batch and preserves all other buffers and undo stacks', () => {
    const a = make('a'), b = make('b')
    const plan = prepareWorkspaceEdits([change(a), change(b)])!
    b.insert('local')
    const before = [a.snapshot(), b.snapshot()]
    expect(plan.apply()).toBe(false)
    expect([a.snapshot(), b.snapshot()]).toEqual(before)
    expect(a.undo()).toBe(false)
    expect(b.undo()).toBe(true)
    expect(b.snapshot().text).toBe('abc')
  })

  test('final buffer guards run after all live slot reads', () => {
    const a = make('a'), b = make('b')
    let armed = false
    const document = {
      ...change(b),
      get readOnly() {
        if (armed) { armed = false; a.setSelections([{ anchor: 1, head: 1 }]) }
        return false
      },
    }
    const plan = prepareWorkspaceEdits([change(a), document])!
    armed = true
    expect(plan.apply()).toBe(false)
    expect([a.snapshot().text, b.snapshot().text]).toEqual(['abc', 'abc'])
    expect(a.undo()).toBe(false)
    expect(b.undo()).toBe(false)
  })

  test('buffer instance callbacks cannot run during workspace preparation or commits', () => {
    const a = make('a'), b = make('b')
    const documents = [change(a), change(b)]
    const unexpected = () => { throw new Error('Unexpected user callback') }
    a.prepareEdits = unexpected
    b.prepareEdits = unexpected
    a.snapshot = unexpected
    b.snapshot = unexpected
    expect(prepareWorkspaceEdits(documents)!.apply()).toBe(true)
    expect(a.undo()).toBe(true)
    expect(b.undo()).toBe(true)
  })

  test('restore at the same text version and asynchronous save basis changes invalidate the whole proposal', () => {
    const mutations = [
      (b: EditorBuffer) => b.restore({ text: 'abc', baseText: 'abc', baseHash: 'base:b', version: 0 }),
      (b: EditorBuffer) => b.markSaved({ version: 0, text: 'abc', hash: 'saved' }),
    ]
    for (const mutate of mutations) {
      const a = make('a'), b = make('b')
      const plan = prepareWorkspaceEdits([change(a), change(b)])!
      mutate(b)
      const before = [a.snapshot(), b.snapshot()]
      expect(plan.apply()).toBe(false)
      expect([a.snapshot(), b.snapshot()]).toEqual(before)
    }
  })

  test('missing, readonly, duplicate, foreign-identity, invalid, and stale documents refuse the entire batch', () => {
    const a = make('a'), b = make('b')
    const before = [a.snapshot(), b.snapshot()]
    const bad: WorkspaceEditDocument[][] = [
      [], [change(a), change(a)], [change(a), { ...change(b), path: 'a' }],
      [change(a), { ...change(b), buffer: undefined }],
      [change(a), { ...change(b), buffer: null }],
      [change(a), { ...change(b), readOnly: true }],
      [change(a), { ...change(b), path: 'other' }],
      [change(a), { ...change(b), expectedVersion: 1 }],
      [change(a), { ...change(b), edits: [{ start: 2, end: 1, text: 'x' }] }],
      [change(a), { ...change(b), edits: [{ start: 0, end: 1, text: 'x' }, { start: 0, end: 2, text: 'y' }] }],
      [change(a), { ...change(b), edits: [{ start: 0, end: 0, text: '\ud800' }] }],
      [change(a), { ...change(b), edits: [] }],
    ]
    for (const input of bad) {
      expect(prepareWorkspaceEdits(input)).toBeUndefined()
      expect([a.snapshot(), b.snapshot()]).toEqual(before)
    }
    expect(a.undo()).toBe(false)
    expect(b.undo()).toBe(false)
  })

  test('removing, replacing, or making a supplied document readonly after preview refuses all buffers', () => {
    const mutations = [
      (d: WorkspaceEditDocument) => { d.buffer = undefined },
      (d: WorkspaceEditDocument) => { d.buffer = make('b') },
      (d: WorkspaceEditDocument) => { d.readOnly = true },
      (d: WorkspaceEditDocument) => { d.path = 'other' },
    ]
    for (const mutate of mutations) {
      const a = make('a'), b = make('b')
      const document = change(b)
      const plan = prepareWorkspaceEdits([change(a), document])!
      mutate(document)
      expect(plan.apply()).toBe(false)
      expect(a.snapshot().text).toBe('abc')
      expect(b.snapshot().text).toBe('abc')
    }
  })

  test('a generic live slot registry invalidates removed/replaced/readonly targets', () => {
    for (const action of ['remove', 'replace', 'readonly']) {
      const a = make('a'), b = make('b')
      const slots = new Map([['a', { buffer: a, readOnly: false }], ['b', { buffer: b, readOnly: false }]])
      const plan = prepareWorkspaceEdits([change(a), change(b)], slots)!
      if (action === 'remove') slots.delete('b')
      if (action === 'replace') slots.set('b', { buffer: make('b'), readOnly: false })
      if (action === 'readonly') slots.get('b')!.readOnly = true
      expect(plan.apply()).toBe(false)
      expect([a.snapshot().text, b.snapshot().text]).toEqual(['abc', 'abc'])
      expect(a.undo()).toBe(false)
    }
  })

  test('document count, path length, replacement bytes and edit metadata are bounded', () => {
    const docs = Array.from({ length: 32 }, (_, i) => change(make(`doc-${i}`)))
    expect(prepareWorkspaceEdits(docs)).toBeDefined()
    expect(prepareWorkspaceEdits([...docs, change(make('extra'))])).toBeUndefined()
    expect(prepareWorkspaceEdits([change(make('x'.repeat(4097)))])).toBeUndefined()
    expect(prepareWorkspaceEdits([change(make(''))])).toBeUndefined()
    expect(prepareWorkspaceEdits([change(make('a\0b'))])).toBeUndefined()
    const bounded = make('bounded')
    const atLimit = prepareWorkspaceEdits([change(bounded, 'x'.repeat(1024 * 1024 - 16))])!
    expect(atLimit).toBeDefined()
    expect(prepareWorkspaceEdits([change(bounded, 'x'.repeat(1024 * 1024 - 15))])).toBeUndefined()
    expect(bounded.snapshot().text).toBe('abc')
    const a = make('a'), b = make('b')
    expect(prepareWorkspaceEdits([
      change(a, 'é'.repeat(256 * 1024)), change(b, 'é'.repeat(256 * 1024)),
    ])).toBeUndefined()
    // Two 8-byte UTF-16 offsets per edit are charged even for empty replacements.
    expect(prepareWorkspaceEdits([{ ...change(a), edits: Array.from({ length: 65537 }, () => ({ start: 0, end: 1, text: '' })) }])).toBeUndefined()
    expect([a.snapshot().text, b.snapshot().text]).toEqual(['abc', 'abc'])
  })

  test('a full undo window previews exactly and is not evicted if the batch journal fails', () => {
    const a = make('a'), b = make('b', '')
    const limit = EditorBuffer.capabilities.maxTransactions
    for (let i = 0; i < limit; i++) expect(b.insert('x')).toBe(true)
    const before = [a.snapshot(), b.snapshot()]
    const plan = prepareWorkspaceEdits([change(a), change(b)])!
    expect(plan.documents.map(d => [d.before, d.after])).toEqual([
      ['abc', 'Xbc'], ['x'.repeat(limit), 'X' + 'x'.repeat(limit - 1)],
    ])
    expect(() => plan.apply(() => { throw new Error('recovery unavailable') })).toThrow('recovery unavailable')
    expect([a.snapshot(), b.snapshot()]).toEqual(before)
    expect(plan.isCurrent()).toBe(true)
    expect(a.undo()).toBe(false)
    for (let i = 0; i < limit; i++) expect(b.undo()).toBe(true)
    expect(b.snapshot().text).toBe('')
    expect(plan.apply()).toBe(false)
    expect(a.snapshot()).toEqual(before[0]!)
  })

  test('a batch commit rolls the undo window of a byte-limited document', () => {
    const size = 512 * 1024, latest = 'e'.repeat(size)
    const a = make('a'), b = make('b', 'a'.repeat(size))
    for (const char of ['b', 'c', 'd']) {
      expect(b.applyEdits([{ start: 0, end: size, text: char.repeat(size) }])).toBe(true)
    }
    const before = [a.snapshot(), b.snapshot()]
    const plan = prepareWorkspaceEdits([change(a), {
      ...change(b), edits: [{ start: 0, end: size, text: latest }],
    }])!
    expect([a.snapshot(), b.snapshot()]).toEqual(before)
    expect(plan.apply()).toBe(true)
    expect([a.snapshot().text, b.snapshot().text]).toEqual(['Xbc', latest])
    expect(a.undo()).toBe(true)
    expect(a.snapshot().text).toBe('abc')
    for (const char of ['d', 'c', 'b']) {
      expect(b.undo()).toBe(true)
      expect(b.snapshot().text).toBe(char.repeat(size))
    }
    expect(b.undo()).toBe(false)
  })
})
