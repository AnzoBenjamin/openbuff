import { describe, expect, test } from 'bun:test'
import { completionChoices, formatChoice, languageDiagnostics, languageLocations, languagePositionOffset, renameChoice, codeActionChoices } from '../editor-language-actions'
import { EditorTabs } from '../editor-tabs'
import { prepareWorkspaceEdits } from '../editor-workspace-edits'

const range = (start: number, end: number) => ({ start: { line: 0, character: start }, end: { line: 0, character: end } })
const basis = { path: 'a.ts', text: '😀name\r\nlast', version: 3, offset: 2 }
function tabs() {
  const tabs = new EditorTabs()
  for (const path of ['a.ts', 'b.ts']) tabs.open({ path, text: 'name', kind: 'text', byteLength: 4, truncated: false, revision: 'revision' })
  return tabs
}
const proposal = { documents: ['a.ts', 'b.ts'].map(file => ({ uri: `file:///project/${file}`, version: 17, edits: [{ range: range(0, 4), newText: 'next' }] })) }

describe('actionable editor language parsers', () => {
  test('converts plain strings, normalized snippets and edits to version-bound proposals', () => {
    const choices = completionChoices(['literal', { label: 'snippet', edits: [{ range: range(2, 6), newText: 'call(arg)' }] }], basis)
    expect(choices).toEqual([
      { label: 'literal', path: 'a.ts', expectedVersion: 3, edits: [{ start: 2, end: 2, text: 'literal' }] },
      { label: 'snippet', path: 'a.ts', expectedVersion: 3, edits: [{ start: 2, end: 6, text: 'call(arg)' }] },
    ])
    expect(formatChoice([{ range: range(2, 6), newText: 'x' }], basis)?.edits).toEqual([{ start: 2, end: 6, text: 'x' }])
    expect(languagePositionOffset(basis.text, { line: 1, character: 2 })).toBe(10)
    expect(languagePositionOffset(basis.text, { line: 0, character: 7 })).toBeUndefined()
  })

  test('refuses split scalars/graphemes, overlaps, raw snippets, insertReplace and resource excess', () => {
    for (const edits of [
      [{ range: range(1, 2), newText: 'x' }],
      [{ range: range(2, 4), newText: 'x' }, { range: range(3, 5), newText: 'y' }],
      [{ range: range(2, 2), newText: 'x' }, { range: range(2, 2), newText: 'y' }],
      [{ range: range(2, 6), newText: '\ud800' }],
      [{ range: range(2, 6), newText: 'x'.repeat(1024 * 1024) }],
    ]) expect(completionChoices([{ label: 'bad', edits }], basis)).toEqual([])
    expect(completionChoices([{ label: 'raw', insertTextFormat: 2, insertText: '${1:x}' }], basis)).toEqual([])
    expect(completionChoices([{ label: 'raw', textEdit: { insert: range(2, 2), replace: range(2, 6), newText: 'x' } }], basis)).toEqual([])
    expect(formatChoice([{ range: range(0, 1), newText: 'x' }], { ...basis, text: 'e\u0301' })).toBeUndefined()
    expect(completionChoices({ items: ['x'], itemDefaults: { editRange: range(2, 6) } }, basis)).toEqual([])
  })

  test('navigates Location and LocationLink within root with one-based lines and tagged unknown columns', () => {
    expect(languageLocations([
      { uri: 'file:///project/a%20b.ts', range: range(2, 6) },
      { targetUri: 'file:///project/other.ts', targetSelectionRange: { ...range(2, 6), positionEncoding: 'utf-8' } },
      { uri: 'file:///outside.ts', range: range(0, 1) },
      { uri: 'https://evil/source', range: range(0, 1) },
      { uri: 'file:///project/a%00b.ts', range: range(0, 1) },
    ], '/project')).toEqual([
      { path: 'a b.ts', line: 1, character: 2 },
      { path: 'other.ts', line: 1, character: 2, positionEncoding: 'utf-8' },
    ])
  })

  test('diagnostics bind offsets/version and sanitize server messages', () => {
    expect(languageDiagnostics({ items: [{ message: 'bad\x1b[31m\u202etext', range: range(2, 6), severity: 1, source: 'fake' }] }, basis)).toEqual([
      { message: 'bad [31m text', line: 1, character: 2, severity: 1, source: 'fake', start: 2, end: 6, expectedVersion: 3 },
    ])
    expect(languageDiagnostics({ items: [{ message: 'old', range: { ...range(2, 6), positionEncoding: 'utf-8' } }] }, basis)).toEqual([])
  })

  test('previews multi-file rename atomically and binds different language/buffer versions', () => {
    const shared = tabs(), versions = new Map(['a.ts', 'b.ts'].map(file => [file, { version: 17, bufferVersion: 0, text: 'name' }]))
    const choice = renameChoice(proposal, '/project', shared, versions)!
    expect(choice.documents.map(doc => doc.expectedVersion)).toEqual([0, 0])
    const preview = prepareWorkspaceEdits(choice.documents)!
    expect(preview.documents.map(doc => doc.after)).toEqual(['next', 'next'])
    expect(shared.entries.get('a.ts')!.buffer.snapshot().text).toBe('name')
    expect(preview.apply()).toBe(true)
    expect(shared.entries.get('b.ts')!.buffer.snapshot().text).toBe('next')
    expect(preview.apply()).toBe(false)
    expect(renameChoice(proposal, '/project', shared, versions)).toBeUndefined()
    expect(shared.entries.get('a.ts')!.buffer.undo()).toBe(true)
  })

  test('closing or replacing a shared tab invalidates an already staged proposal', () => {
    const shared = tabs(), versions = new Map([['a.ts', 17], ['b.ts', 17]])
    const choice = renameChoice(proposal, '/project', shared, versions)!
    const preview = prepareWorkspaceEdits(choice.documents)!
    shared.entries.delete('b.ts')
    expect(preview.apply()).toBe(false)
    expect(shared.entries.get('a.ts')!.buffer.snapshot().text).toBe('name')
    shared.open({ path: 'b.ts', text: 'name', kind: 'text', byteLength: 4, truncated: false, revision: 'new' })
    expect(preview.apply()).toBe(false)
  })

  test('refuses closed/limited/unknown/stale targets and command actions; proposals stay unmodified', () => {
    const shared = tabs(), versions = new Map([['a.ts', 17], ['b.ts', 17]])
    expect(renameChoice(proposal, '/project', shared)).toBeUndefined()
    expect(codeActionChoices([{ title: 'Fix', edit: proposal }, { title: 'Run', command: 'evil', edit: proposal }, { title: 'Disabled', unavailable: 'unsupported' }], '/project', shared, versions)).toHaveLength(1)
    const choice = renameChoice(proposal, '/project', shared, versions)!
    const preview = prepareWorkspaceEdits(choice.documents)!
    shared.entries.get('b.ts')!.buffer.insert('changed')
    expect(preview.apply()).toBe(false)
    expect(shared.entries.get('a.ts')!.buffer.snapshot().text).toBe('name')
    shared.entries.delete('b.ts')
    expect(renameChoice(proposal, '/project', shared, versions)).toBeUndefined()
    expect(renameChoice({ documents: [proposal.documents[0], proposal.documents[0]] }, '/project', shared, versions)).toBeUndefined()
  })
})
