import type { WorkspaceReviewNote, WorkspaceReviewSide } from './workspace-review'

export interface WorkspaceReviewCapture {
  /** Exact checkout identity from the already-loaded Git basis. */
  checkout: string
  path: string
  /** Stable selection identity. All historical comparisons of a path share this ID. */
  rowKey: string
  comparisonKey?: string
  revision: string
  patch: string
  truncated: boolean
}

export interface WorkspaceReviewReanchor {
  path: string
  rowKey: string
  revision: string
  side: Exclude<WorkspaceReviewSide, 'unknown'>
  /** One-based range in the candidate diff, never in the retained excerpt. */
  startLine: number
  endLine: number
  oldLine?: number
  newLine?: number
}

const MAX_PATCH_BYTES = 256 * 1024
const NO_NEWLINE = '\\ No newline at end of file'
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?=$|[ \t])/
const FILE_METADATA = /^(?:index |old mode |new mode |new file mode |deleted file mode |--- |\+\+\+ )/

type Span = { start: number; count: number }
function span(startText: string, countText = '1'): Span | undefined {
  const start = Number(startText), count = Number(countText)
  return Number.isSafeInteger(start) && Number.isSafeInteger(count) &&
    (!count || (start > 0 && count - 1 <= Number.MAX_SAFE_INTEGER - start)) ? { start, count } : undefined
}

function hunkHeader(text: string) {
  const match = HUNK.exec(text.replace(/\r$/, ''))
  if (!match) return undefined
  const old = span(match[1]!, match[2]), next = span(match[3]!, match[4])
  return old && next && (old.count || next.count) ? { old, next } : undefined
}

type DiffLine = { text: string; oldLine?: number; newLine?: number }
type Hunk = { headerIndex: number; lines: DiffLine[] }
const prefix = (text: string) => text === '' ? ' ' : text[0]
const onOld = (sign: string | undefined) => sign === '-' || sign === ' '
const onNew = (sign: string | undefined) => sign === '+' || sign === ' '

/** Fail closed on a malformed/partial hunk or a patch for multiple file sections. */
function parseHunks(patch: string): Hunk[] | undefined {
  const source = patch.split('\n')
  if (source.at(-1) === '') source.pop()
  const hunks: Hunk[] = []
  let i = 0
  if (source[i]?.startsWith('diff --git ')) {
    i++
    while (i < source.length && FILE_METADATA.test(source[i]!)) i++
  }
  for (; i < source.length;) {
    const headerIndex = i
    const header = hunkHeader(source[i++]!)
    if (!header) return undefined
    const lines: DiffLine[] = []
    let oldUsed = 0, newUsed = 0, afterSourceLine = false
    for (; i < source.length; i++) {
      const text = source[i]!
      if (text === NO_NEWLINE && afterSourceLine) {
        lines.push({ text }); afterSourceLine = false; continue
      }
      if (oldUsed === header.old.count && newUsed === header.next.count) break
      const sign = prefix(text), hasOld = onOld(sign), hasNew = onNew(sign)
      if ((!hasOld && !hasNew) || (hasOld && oldUsed === header.old.count) || (hasNew && newUsed === header.next.count)) return undefined
      lines.push({ text,
        ...(hasOld ? { oldLine: header.old.start + oldUsed++ } : {}),
        ...(hasNew ? { newLine: header.next.start + newUsed++ } : {}),
      })
      afterSourceLine = true
    }
    if (oldUsed !== header.old.count || newUsed !== header.next.count) return undefined
    hunks.push({ headerIndex, lines })
  }
  return hunks
}

function readCompletePatch(patch: string): Hunk[] | undefined {
  if (patch.length > MAX_PATCH_BYTES || Buffer.byteLength(patch) > MAX_PATCH_BYTES || /[\0\ufffd]/.test(patch)) return undefined
  const hunks = parseHunks(patch)
  return hunks?.length ? hunks : undefined
}

/** Source citation projection, not a patch or write basis. Never map a deleted line,
 * incomplete hunk, quoted/ambiguous path, or a gap between hunks onto current source. */
export function capturedReviewLines(patch: string, path: string, first: number, last: number): string | undefined {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first ||
      last - first >= 120 || patch.length > MAX_PATCH_BYTES || Buffer.byteLength(patch) > MAX_PATCH_BYTES) return
  const sections = patch.split(/(?=^diff --git )/m).filter(section => {
    const start = section.indexOf('\n@@ ')
    return section.startsWith('diff --git ') && start >= 0 &&
      section.slice(0, start).split('\n').some(line => line.replace(/\t$/, '') === `+++ b/${path}`)
  })
  if (sections.length !== 1) return
  const hunks = readCompletePatch(sections[0]!)
  if (!hunks) return
  const selected = new Map<number, string>()
  for (const hunk of hunks) for (const line of hunk.lines) {
    const n = line.newLine
    if (n === undefined || n < first || n > last) continue
    if (selected.has(n)) return
    selected.set(n, line.text.slice(1).replace(/\r$/, ''))
  }
  if (selected.size !== last - first + 1) return
  return Array.from({ length: last - first + 1 }, (_, i) => selected.get(first + i)!).join('\n')
}

export function isReanchorableReviewPatch(patch: string): boolean {
  return readCompletePatch(patch) !== undefined
}

function matchTable(snippet: string[]) {
  const fallback = [0]
  for (let i = 1, length = 0; i < snippet.length; i++) {
    while (length && snippet[i] !== snippet[length]) length = fallback[length - 1]!
    if (snippet[i] === snippet[length]) length++
    fallback.push(length)
  }
  return fallback
}

/** Derive a read-only candidate from exact retained diff lines, never an edit basis. */
export function reanchorReviewNote(note: WorkspaceReviewNote, current: WorkspaceReviewCapture): WorkspaceReviewReanchor | undefined {
  if (!note.checkout || note.checkout !== current.checkout || !note.rowKey || note.rowKey !== current.rowKey || note.path !== current.path ||
    !current.revision || current.revision.length > 1024 || current.revision === note.revision || current.truncated !== false) return undefined

  // Older comparison notes retain their excerpts but have no proven scope.
  if (note.comparisonKey !== current.comparisonKey ||
    (!note.comparisonKey && note.rowKey === JSON.stringify(['comparison', note.path]))) return undefined

  const [originalHeader, ...snippet] = note.patch.split('\n')
  const original = hunkHeader(originalHeader ?? '')
  if (!original || !snippet.length || ![note.startLine, note.endLine].every(Number.isSafeInteger) || note.startLine < 1) return undefined
  const rangeLength = note.endLine - note.startLine + 1
  const includesHeader = rangeLength === snippet.length + 1
  if (!includesHeader && rangeLength !== snippet.length) return undefined

  let oldCount = 0, newCount = 0, afterSourceLine = false
  for (const text of snippet) {
    if (text === NO_NEWLINE && afterSourceLine) { afterSourceLine = false; continue }
    const sign = prefix(text), old = onOld(sign), next = onNew(sign)
    if (!old && !next) return undefined
    oldCount += Number(old); newCount += Number(next)
    afterSourceLine = true
  }
  if (oldCount > original.old.count || newCount > original.next.count) return undefined
  if (includesHeader && (oldCount !== original.old.count || newCount !== original.next.count)) return undefined
  const side = oldCount && newCount ? 'both' : oldCount ? 'old' : 'new'
  const hunks = readCompletePatch(current.patch)
  if (!hunks) return undefined

  // Match whole raw lines within each hunk, resetting at hunk boundaries. The
  // failure table keeps repeated/overlapping snippets linear and counts them all.
  const fallback = matchTable(snippet)
  let result: WorkspaceReviewReanchor | undefined
  for (const { headerIndex, lines } of hunks) {
    if (includesHeader && lines.length !== snippet.length) continue
    for (let i = 0, length = 0; i < lines.length; i++) {
      const { text } = lines[i]!
      while (length && text !== snippet[length]) length = fallback[length - 1]!
      if (text === snippet[length]) length++
      if (length !== snippet.length) continue
      if (result) return undefined
      // A missing EOF marker cannot be inferred from an excerpt ending before it.
      if (lines[i + 1]?.text === NO_NEWLINE) return undefined
      const start = i - snippet.length + 1
      const row = includesHeader ? undefined : lines[start]
      result = {
        path: current.path, rowKey: current.rowKey, revision: current.revision, side,
        startLine: headerIndex + (includesHeader ? 1 : start + 2), endLine: headerIndex + i + 2,
        ...(row?.oldLine !== undefined ? { oldLine: row.oldLine } : {}),
        ...(row?.newLine !== undefined ? { newLine: row.newLine } : {}),
      }
      length = fallback[length - 1]!
    }
  }
  return result
}
