import { describe, expect, test } from 'bun:test'
import { applyMergeChoices, buildMergeDocument, renderMergeResult } from '../editor-merge'

const block = (ours: string, base: string, theirs: string, style = 'diff3', eol = '\n', label = 'ours') =>
  `<<<<<<< ${label}${eol}${ours}${style === 'diff3' ? `||||||| base${eol}${base}` : ''}=======${eol}${theirs}>>>>>>> theirs${eol}`

describe('exact merge document', () => {
  test('validates ordered repeated and adjacent conflicts, preserving original marker labels', () => {
    const first = block('same\n', 'base\n', 'different\n')
    const second = block('many\nlines\n', '', 'one\n')
    const canonical = `prefix\n${first}${first}${second}tail`
    const actual = canonical.replaceAll('<<<<<<< ours', '<<<<<<< HEAD').replaceAll('>>>>>>> theirs', '>>>>>>> branch')
    const doc = buildMergeDocument(canonical, actual)
    const conflicts = doc.parts.filter(p => p.kind === 'conflict')
    expect(conflicts).toHaveLength(3)
    expect(new Set(conflicts.map(p => p.id)).size).toBe(3)
    expect(renderMergeResult(doc, {})).toBe(actual)
    expect(renderMergeResult(doc, { 'conflict-1': 'ours', 'conflict-2': 'theirs', 'conflict-3': 'both' }))
      .toBe('prefix\nsame\ndifferent\nmany\nlines\none\ntail')
    expect(Object.isFrozen(doc.parts)).toBe(true)
    expect(Object.isFrozen(conflicts[0])).toBe(true)
  })

  test('accepts merge style without a base, ignores labels only and preserves clean bytes', () => {
    const canonical = '\ufeffprefix\r\n' + block('ours\r\n', 'base\r\n', 'theirs\r\n', 'diff3', '\r\n') + 'tail'
    const actual = '\ufeffprefix\r\n' + block('ours\r\n', '', 'theirs\r\n', 'merge', '\r\n', 'HEAD') + 'tail'
    const doc = buildMergeDocument(canonical, actual)
    for (const [choice, expected] of [['base', 'base\r\n'], ['ours', 'ours\r\n'], ['theirs', 'theirs\r\n'], ['both', 'ours\r\ntheirs\r\n']] as const)
      expect(applyMergeChoices(doc, { 'conflict-1': choice })).toBe('\ufeffprefix\r\n' + expected + 'tail')
    expect(renderMergeResult(doc, { 'conflict-1': 'custom\r\n\ufeffexact' })).toBe('\ufeffprefix\r\ncustom\r\n\ufeffexacttail')
  })

  test('merge style hoisted shared edges are validated in whole-document order', () => {
    const canonical = 'head\n' + block('shared\nours\nend\n', 'old\n', 'shared\ntheirs\nend\n') + 'tail'
    const actual = 'head\nshared\n' + block('ours\n', '', 'theirs\n', 'merge') + 'end\ntail'
    const doc = buildMergeDocument(canonical, actual)
    expect(renderMergeResult(doc, {})).toBe(actual)
    expect(renderMergeResult(doc, { 'conflict-1': 'ours' })).toBe('head\nshared\nours\nend\ntail')
    expect(renderMergeResult(doc, { 'conflict-1': 'base' })).toBe('head\nold\ntail')
    expect(() => buildMergeDocument(canonical, actual.replace('shared', 'manual'))).toThrow(/Manual edits/)
  })

  test('restores exact missing EOF bytes from pinned stage tails; Both invents no newline', () => {
    const canonical = block('\ufeffours\r\n', 'base\r\n', 'theirs\r\n', 'diff3', '\r\n')
    const doc = buildMergeDocument(canonical, canonical, { base: 'base', ours: '\ufeffours', theirs: 'theirs' })
    expect(renderMergeResult(doc, { 'conflict-1': 'ours' })).toBe('\ufeffours')
    expect(renderMergeResult(doc, { 'conflict-1': 'base' })).toBe('base')
    expect(renderMergeResult(doc, { 'conflict-1': 'both' })).toBe('\ufeffourstheirs')
    expect(renderMergeResult(doc, {})).toBe(canonical)
  })

  test.each(['clean', 'ours', 'theirs', 'base', 'reordered', 'extra', 'zdiff3'])('refuses %s changes without substring matching', kind => {
    const canonical = `prefix\n${block('a\n', 'b\n', 'c\n')}between\n${block('x\nx\n', 'y\n', 'z\n')}tail`
    const changed = kind === 'clean' ? canonical.replace('prefix', 'edited') :
      kind === 'ours' ? canonical.replace('\na\n', '\nmanual\n') :
      kind === 'theirs' ? canonical.replace('\nc\n', '\nmanual\n') :
      kind === 'base' ? canonical.replace('\nb\n', '\nmanual\n') :
      kind === 'reordered' ? `prefix\n${block('x\nx\n', 'y\n', 'z\n')}between\n${block('a\n', 'b\n', 'c\n')}tail` :
      kind === 'extra' ? canonical + block('a\n', 'b\n', 'c\n') : canonical.replace('\nx\nx\n', '\nx\n')
    expect(() => buildMergeDocument(canonical, changed)).toThrow(/Manual edits.*zdiff3/)
  })

  test('rejects malformed, nested and custom-size marker grammar and foreign choice IDs', () => {
    const canonical = block('ours\n', 'base\n', 'theirs\n')
    for (const changed of [canonical.replace('=======', '========'), canonical.replace('||||||| base\nbase\n', ''),
      canonical.replace('ours\n||||', '<<<<<<< nested\n||||'), canonical.replace('>>>>>>> theirs\n', '')]) {
      expect(() => buildMergeDocument(changed, canonical)).toThrow()
    }
    expect(() => applyMergeChoices(buildMergeDocument(canonical, canonical), { foreign: 'ours' })).toThrow(/Unknown/)
  })
})
