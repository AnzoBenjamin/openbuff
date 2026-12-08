export type MergeChoice = 'base' | 'ours' | 'theirs' | 'both'
export type MergePart = { kind: 'text'; text: string } | {
  kind: 'conflict'; id: string; base: string; ours: string; theirs: string; original: string
}
export interface MergeDocument { parts: readonly MergePart[] }
export interface MergeStages { base: string; ours: string; theirs: string }

type ParsedConflict = { kind: 'conflict'; base?: string; ours: string; theirs: string; original: string; eol: string }
type ParsedPart = { kind: 'text'; text: string } | ParsedConflict
const refusal = () => new Error('Merge markers do not match the generated diff3 document. Manual edits, ambiguous markers and unmappable zdiff3 conflicts are unsupported; disk was preserved.')

/** Line grammar only: no searching for side snippets or assigning repeated blocks by content. */
function parse(text: string, requireBase: boolean): ParsedPart[] {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const parts: ParsedPart[] = []
  const marker = (line: string) => {
    const body = line.replace(/\r?\n$/, '')
    const match = /^(<{7}|\|{7}|={7}|>{7})(?:[ \t].*)?$/.exec(body)
    // Longer/custom markers and source lines that look like markers are refused.
    if (!match && /^(?:<{7}|\|{7}|={7}|>{7})/.test(body)) throw refusal()
    return match?.[1]?.[0]
  }
  let clean = ''
  for (let i = 0; i < lines.length;) {
    const first = lines[i]!, start = marker(first)
    if (!start) { clean += first; i++; continue }
    if (start !== '<' || !first.endsWith('\n')) throw refusal()
    parts.push({ kind: 'text', text: clean }); clean = ''
    const from = i++, eol = first.endsWith('\r\n') ? '\r\n' : '\n'
    const read = () => {
      let body = ''
      while (i < lines.length && !marker(lines[i]!)) body += lines[i++]!
      return body
    }
    const consumeMarker = (expected: string) => {
      const line = lines[i]
      if (!line || marker(line) !== expected || !line.endsWith(eol) ||
        (eol === '\n' && line.endsWith('\r\n')) || (expected === '=' && line !== `=======${eol}`)) throw refusal()
      i++
    }
    const ours = read()
    let base: string | undefined
    if (i < lines.length && marker(lines[i]!) === '|') { consumeMarker('|'); base = read() }
    if (requireBase && base === undefined) throw refusal()
    consumeMarker('=')
    const theirs = read()
    consumeMarker('>')
    parts.push({ kind: 'conflict', ours, base, theirs, original: lines.slice(from, i).join(''), eol })
  }
  parts.push({ kind: 'text', text: clean })
  return parts
}

/**
 * Validate the entire generated diff3 against an actual merge/diff3 worktree in
 * order, including every clean segment. Labels alone are ignored. IDs identify
 * occurrences, so adjacent and byte-identical conflicts remain independent.
 * Stages recover Git's synthesized delimiter newline at the document's EOF.
 */
export function buildMergeDocument(canonicalDiff3: string, worktreeText: string, stages?: MergeStages): MergeDocument {
  const canonical = parse(canonicalDiff3, true), actual = parse(worktreeText, false)
  if (canonical.length !== actual.length || !canonical.some(p => p.kind === 'conflict')) throw refusal()
  let ordinal = 0
  // Ordinary merge style hoists identical complete side lines out of its
  // markers. Derive those boundaries from canonical side sequences only,
  // then validate every resulting clean segment in order against disk.
  const edges = canonical.map((part, index) => {
    const disk = actual[index]!
    if (part.kind !== 'conflict' || disk.kind !== 'conflict' || disk.base !== undefined)
      return { prefix: '', suffix: '', ours: '', theirs: '' }
    const ours = part.ours.match(/[^\n]*\n|[^\n]+$/g) ?? [], theirs = part.theirs.match(/[^\n]*\n|[^\n]+$/g) ?? []
    let start = 0, end = 0
    while (start < ours.length && start < theirs.length && ours[start] === theirs[start]) start++
    while (end < ours.length - start && end < theirs.length - start && ours[ours.length - end - 1] === theirs[theirs.length - end - 1]) end++
    return { prefix: ours.slice(0, start).join(''), suffix: end ? ours.slice(-end).join('') : '',
      ours: ours.slice(start, ours.length - end).join(''), theirs: theirs.slice(start, theirs.length - end).join('') }
  })
  const parts = canonical.map((part, index): MergePart => {
    const disk = actual[index]!, edge = edges[index]!
    if (part.kind === 'text') {
      const expected = (edges[index - 1]?.suffix ?? '') + part.text + (edges[index + 1]?.prefix ?? '')
      if (disk.kind !== 'text' || disk.text !== expected) throw refusal()
      return Object.freeze({ kind: 'text', text: part.text })
    }
    if (disk.kind !== 'conflict' || disk.ours !== (disk.base === undefined ? edge.ours : part.ours) ||
      disk.theirs !== (disk.base === undefined ? edge.theirs : part.theirs) ||
      (disk.base !== undefined && disk.base !== part.base) || disk.eol !== part.eol) throw refusal()
    const sides = { base: part.base!, ours: part.ours, theirs: part.theirs }
    if (stages && index === canonical.length - 2 && canonical.at(-1)?.kind === 'text' &&
      (canonical.at(-1) as { text: string }).text === '') {
      for (const side of ['base', 'ours', 'theirs'] as const) {
        const source = stages[side], body = sides[side]
        if (body && source && !source.endsWith('\n')) {
          // Only the final conflict can reach stage EOF. Anchor the exact side
          // to that EOF; never locate or guess an occurrence within the stage.
          if (!body.endsWith(part.eol)) throw refusal()
          const exact = body.slice(0, -part.eol.length)
          if (!source.endsWith(exact)) throw refusal()
          sides[side] = exact
        }
      }
    }
    return Object.freeze({ kind: 'conflict', id: `conflict-${++ordinal}`, ...sides, original: edge.prefix + disk.original + edge.suffix })
  })
  return Object.freeze({ parts: Object.freeze(parts) })
}

/** Missing choices preserve markers; other strings are literal custom replacements. */
export function renderMergeResult(document: MergeDocument, choices: Readonly<Record<string, MergeChoice | string>>): string {
  return document.parts.map(part => {
    if (part.kind === 'text') return part.text
    const choice = Object.hasOwn(choices, part.id) ? choices[part.id] : undefined
    return choice === undefined ? part.original : choice === 'both' ? part.ours + part.theirs :
      choice === 'base' || choice === 'ours' || choice === 'theirs' ? part[choice] : choice
  }).join('')
}

/** Omitted choices retain exact original markers. Both is literal ours + theirs. */
export function applyMergeChoices(document: MergeDocument,
  choices: Readonly<Record<string, MergeChoice>> | ReadonlyMap<string, MergeChoice>): string {
  const selected: ReadonlyMap<string, MergeChoice> = choices instanceof Map ? choices : new Map(Object.entries(choices))
  const ids = new Set(document.parts.flatMap(part => part.kind === 'conflict' ? [part.id] : []))
  for (const [id, choice] of selected) {
    if (!ids.has(id) || !['base', 'ours', 'theirs', 'both'].includes(choice)) throw new Error('Unknown merge conflict ID or choice')
  }
  return document.parts.map(part => {
    if (part.kind === 'text') return part.text
    const choice = selected.get(part.id)
    return choice === undefined ? part.original : choice === 'both' ? part.ours + part.theirs : part[choice]
  }).join('')
}
