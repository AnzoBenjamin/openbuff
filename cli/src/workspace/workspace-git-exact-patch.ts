export interface WorkspaceGitExactLine {
  id: string
  kind: 'add' | 'delete'
  /** One-based position on the line's own side. Text includes the LF. */
  line: number
  text: string
  /** Select all lines of a replacement together. */
  atomId: string
}

export interface WorkspaceGitExactHunk {
  id: string
  oldStart: number
  newStart: number
  lines: readonly WorkspaceGitExactLine[]
}

type Atom = { hunkId: string; from: number; remove: number; insert: string[]; ids: string[] }
export type ExactPatch = {
  hunks: readonly WorkspaceGitExactHunk[]
  select(selection: { hunkId: string } | { lineIds: readonly string[] }): Buffer
}

const CONTEXT = 3
const MAX_CELLS = 2_000_000
const MAX_LINES = 20_000
const MAX_CHANGE_LINES = 2_000

function split(bytes: Uint8Array): string[] {
  if (bytes.includes(0)) throw new Error('Binary files do not support precise index operations.')
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }
  catch { throw new Error('Precise index operations require UTF-8 text.') }
  if (text.includes('\r') || (text.length > 0 && !text.endsWith('\n')))
    throw new Error('Precise index operations require LF text with a final newline.')
  const lines = text.match(/[^\n]*\n/g) ?? []
  if (lines.length > MAX_LINES) throw new Error('File exceeds the precise line limit.')
  return lines
}

// Equal counts alone don't establish a pairing. Require an unchanged leading
// identifier unique to each corresponding line on both sides of the block.
// This only groups operations. Selection always splices the original LF lines.
function pairedReplacements(before: string[], after: string[]): boolean {
  if (before.length < 2 || before.length !== after.length) return false
  const identifier = /[\p{L}_$][\p{L}\p{N}_$]*/gu
  const keys = new Set<string>()
  for (let i = 0; i < before.length; i++) {
    const left = before[i]!, right = after[i]!
    let end = 0
    while (end < left.length && left[end] === right[end]) end++
    // A partial identifier (e.g. retriesA -> retriesB) isn't a stable key.
    let key: string | undefined
    for (const word of left.matchAll(identifier)) {
      if (word.index + word[0].length >= end) break
      key = word[0]
    }
    if (!key || keys.has(key)) return false
    keys.add(key)
  }
  // A key chosen deeper in one line might also appear in a sibling whose
  // common prefix ended earlier. Reject every such ambiguous association.
  return [before, after].every(lines => lines.every(line => {
    let matches = 0
    for (const word of line.matchAll(identifier)) {
      if (keys.has(word[0]) && ++matches > 1) return false
    }
    return matches === 1
  }))
}

/** Exact regular UTF-8/LF text only. No Git patch input, fuzzy matches or display re-parsing. */
export function workspaceGitExactPatch(oldBytes: Uint8Array, newBytes: Uint8Array): ExactPatch {
  const old = split(oldBytes)
  const next = split(newBytes)
  let start = 0, aEnd = old.length, bEnd = next.length
  while (start < aEnd && start < bEnd && old[start] === next[start]) start++
  while (aEnd > start && bEnd > start && old[aEnd - 1] === next[bEnd - 1]) { aEnd--; bEnd-- }
  const width = bEnd - start + 1
  const cells = (aEnd - start + 1) * width
  if (cells > MAX_CELLS) throw new Error('Precise comparison exceeds the complexity limit.')

  // Bounded LCS identifies unchanged anchors. Strings round-trip losslessly because
  // split accepts only valid UTF-8, preserves BOM, and retains each LF terminator.
  const lcs = new Uint32Array(cells)
  const cell = (a: number, b: number) => (a - start) * width + b - start
  for (let a = aEnd - 1; a >= start; a--) for (let b = bEnd - 1; b >= start; b--)
    lcs[cell(a, b)] = old[a] === next[b] ? lcs[cell(a + 1, b + 1)]! + 1 :
      Math.max(lcs[cell(a + 1, b)]!, lcs[cell(a, b + 1)]!)

  const atoms: Atom[] = []
  const hunks: Array<Omit<WorkspaceGitExactHunk, 'lines'> & { lines: WorkspaceGitExactLine[] }> = []
  let a = start, b = start, oldEnd = -Infinity, count = 0
  while (a < aEnd || b < bEnd) {
    if (a < aEnd && b < bEnd && old[a] === next[b]) { a++; b++; continue }
    const oldStart = a, newStart = b
    do {
      if (b === bEnd || (a < aEnd && lcs[cell(a + 1, b)]! >= lcs[cell(a, b + 1)]!)) a++
      else b++
      if (++count > MAX_CHANGE_LINES) throw new Error('Change exceeds the precise line preview limit.')
    } while ((a < aEnd || b < bEnd) && !(a < aEnd && b < bEnd && old[a] === next[b]))
    if (oldStart - oldEnd > 2 * CONTEXT) {
      hunks.push({ id: `h${hunks.length + 1}`, oldStart: oldStart + 1, newStart: newStart + 1, lines: [] })
    }
    const hunk = hunks[hunks.length - 1]!
    oldEnd = a
    const block = (from: number, remove: number, insert: string[], boundary: number) => {
      const atomId = `a${atoms.length + 1}`
      const display = (kind: WorkspaceGitExactLine['kind'], line: number, text: string) => {
        const id = `${kind === 'add' ? '+' : '-'}${line + 1}`
        hunk.lines.push({ id, kind, line: line + 1, text, atomId })
        return id
      }
      const ids = [...old.slice(from, from + remove).map((text, i) => display('delete', from + i, text)),
        ...insert.map((text, i) => display('add', boundary + i, text))]
      atoms.push({ hunkId: hunk.id, from, remove, insert, ids })
    }
    if (a > oldStart && b > newStart) {
      const insert = next.slice(newStart, b)
      if (pairedReplacements(old.slice(oldStart, a), insert)) {
        insert.forEach((text, i) => block(oldStart + i, 1, [text], newStart + i))
      } else block(oldStart, a - oldStart, insert, newStart)
    } else if (a > oldStart) for (let i = oldStart; i < a; i++) block(i, 1, [], newStart)
    else for (let i = newStart; i < b; i++) block(oldStart, 0, [next[i]!], i)
  }

  return { hunks, select(selection) {
    const ids = 'lineIds' in selection ? new Set(selection.lineIds) : undefined
    if (ids && (!ids.size || ids.size !== ('lineIds' in selection ? selection.lineIds.length : 0)))
      throw new Error('Select unique changed lines.')
    let cursor = 0, matched = 0
    const result: string[] = []
    for (const atom of atoms) {
      const matches = ids ? atom.ids.filter(id => ids.has(id)).length :
        ('hunkId' in selection && atom.hunkId === selection.hunkId ? atom.ids.length : 0)
      if (!matches) continue
      if (matches !== atom.ids.length) throw new Error('Select all lines in a replacement together.')
      matched += matches
      result.push(...old.slice(cursor, atom.from), ...atom.insert)
      cursor = atom.from + atom.remove
    }
    if (!matched || (ids && matched !== ids.size)) throw new Error('Selection is not in this exact patch.')
    result.push(...old.slice(cursor))
    return Buffer.from(result.join(''))
  } }
}
