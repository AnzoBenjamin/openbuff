import { stripAnsiSequences, TextAttributes } from '@opentui/core'
import React from 'react'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { useWorkspaceChrome } from './workspace-chrome'
import { useTheme } from '../../hooks/use-theme'
import type { OutputDocument } from '../../utils/output-document'
import { sliceTextCells } from '../../utils/text-boundaries'

// Cover the service's 128 KiB capture without scanning an unbounded injected document.
const MAX_CAPTURE_CHARS = 128 * 1024
const MAX_ROWS = 512
const MAX_WIDTH = 1024
const MAX_INTRALINE_CHARS = 512
const CONTEXT_EDGE_ROWS = 2
const MIN_FOLDED_ROWS = 2
export const WORKSPACE_DIFF_SPLIT_MIN_WIDTH = 70
const MIN_SIDE_TEXT_WIDTH = 26
const DIVIDER = ' │ '

type RowKind = 'header' | 'mode' | 'hunk' | 'context' | 'remove' | 'add' | 'newline' | 'binary' | 'fallback'
type PatchLocation = { kind: RowKind; oldLine?: number; newLine?: number; displayOverride?: string; hunk?: Hunk }
type Tone = 'foreground' | 'muted' | 'primary' | 'success' | 'error'
type Emphasis = { start: number; end: number }
type Cell = { width: number; text: string; tone: Tone; emphasis?: Emphasis }

export interface WorkspaceDiffReviewOffset {
  /** A 0-based raw patch offset, or the first represented offset for a summary. */
  readonly offset: number
  /** Inclusive raw end of a fold summary. When present, this row is not selectable. */
  readonly foldedEnd?: number
}

type ReviewRow = WorkspaceDiffReviewOffset & {
  kind: RowKind | 'fold'
  oldLine?: number
  newLine?: number
  marker: '›' | '◆' | ' '
  cells: Cell[]
}

export interface WorkspaceDiffReviewProps {
  document: OutputDocument
  /** The viewport uses visible row indices; selection uses raw patch offsets. */
  start: number
  count: number
  width: number
  selection?: { anchor: number; line: number }
  split?: boolean
  showWhitespace?: boolean
  foldContext?: boolean
}

type PatchIndex = {
  lines: string[]
  locations: (PatchLocation | undefined)[]
  digits: number
  hasNumberedRows: boolean
  partialLastLine: boolean
  visibleOffsets?: readonly WorkspaceDiffReviewOffset[]
  foldedOffsets?: readonly WorkspaceDiffReviewOffset[]
}
type Span = { line: number; remaining: number }
type Hunk = { old: Span; new: Span; complete?: boolean }
const emptyIndex: PatchIndex = { lines: [], locations: [], digits: 1, hasNumberedRows: false, partialLastLine: false }
const indexes = new WeakMap<OutputDocument, PatchIndex>()

function parseSpan(start: string, count = '1'): Span | undefined {
  const line = Number(start)
  const remaining = Number(count)
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(remaining)) return undefined
  if (remaining && (line < 1 || remaining - 1 > Number.MAX_SAFE_INTEGER - line)) return undefined
  return { line, remaining }
}

function locationIndex(document: OutputDocument): PatchIndex {
  // The Git service authorizes both paths before capture. This view performs no
  // reads, and also withholds explicitly unavailable or known sensitive captures.
  if (document.availability === 'pending' || document.availability === 'unavailable' ||
    [document.provenance?.identity, document.title].some(path => path && (path.length > 4096 || isMandatorySensitiveReadPath(path))))
    return emptyIndex
  const cached = indexes.get(document)
  if (cached) return cached

  const source = document.text.slice(0, MAX_CAPTURE_CHARS)
  const endsInLF = source.endsWith('\n')
  const lines = source ? source.split('\n') : []
  if (endsInLF) lines.pop() // A terminal LF ends a patch line; it does not create one.
  const partialLastLine = !endsInLF && (document.text.length > source.length || document.availability === 'limited')
  const locations: PatchIndex['locations'] = []
  let hunk: Hunk | undefined
  // Keep prefix coordinates for incomplete captures, but only decorate hunks
  // whose declared counts agree with all captured body rows.
  const finishHunk = () => {
    if (hunk) hunk.complete = hunk.old.remaining === 0 && hunk.new.remaining === 0
  }
  let largestNumber = 1
  let hasNumberedRows = false
  let afterBodyRow = false
  let inFileHeader = true
  let binaryPayload = false
  let combined = false

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '')
    if (partialLastLine && i === lines.length - 1) {
      if (binaryPayload) locations[i] = { kind: 'binary', displayOverride: '' }
      hunk = undefined
      break
    }
    if (/^diff --(?:git|cc|combined) /.test(line)) {
      finishHunk()
      locations[i] = { kind: 'header' }
      combined = !line.startsWith('diff --git ')
      binaryPayload = false
      hunk = undefined
      afterBodyRow = false
      inFileHeader = true
      continue
    }
    if (binaryPayload) {
      locations[i] = { kind: 'binary', displayOverride: '' }
      continue
    }
    if (line === '\\ No newline at end of file' && afterBodyRow) {
      locations[i] = { kind: 'newline' }
      afterBodyRow = false
      continue
    }
    afterBodyRow = false
    if (line.startsWith('@@')) {
      finishHunk()
      const match = !combined && /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?=$|[ \t])/.exec(line)
      const old = match ? parseSpan(match[1]!, match[2]) : undefined
      const next = match ? parseSpan(match[3]!, match[4]) : undefined
      hunk = old && next && (old.remaining || next.remaining) ? { old, new: next } : undefined
      if (hunk) locations[i] = { kind: 'hunk' }
      inFileHeader = false
      continue
    }
    if (hunk) {
      // Git's diff.suppressBlankEmpty can omit the space on an empty context line.
      const prefix = line[0] ?? ' '
      const consumesOld = prefix === '-' || prefix === ' '
      const consumesNew = prefix === '+' || prefix === ' '
      if ((consumesOld || consumesNew) && (!consumesOld || hunk.old.remaining > 0) && (!consumesNew || hunk.new.remaining > 0)) {
        const oldLine = consumesOld ? hunk.old.line : undefined
        const newLine = consumesNew ? hunk.new.line : undefined
        if (consumesOld && --hunk.old.remaining) hunk.old.line++
        if (consumesNew && --hunk.new.remaining) hunk.new.line++
        locations[i] = { kind: prefix === '-' ? 'remove' : prefix === '+' ? 'add' : 'context', oldLine, newLine, hunk }
        largestNumber = Math.max(largestNumber, oldLine ?? 0, newLine ?? 0)
        hasNumberedRows = afterBodyRow = true
        continue
      }
      hunk = undefined // Don't guess line numbers after an invalid body row.
    }
    if (!inFileHeader) continue
    if (line === 'GIT binary patch') {
      locations[i] = { kind: 'binary', displayOverride: 'Binary patch · payload hidden' }
      binaryPayload = true
    } else if (/^Binary files .+ differ$/.test(line)) {
      locations[i] = { kind: 'binary', displayOverride: 'Binary files differ · no text diff' }
    } else if (/^(?:old mode|new mode|new file mode|deleted file mode) [0-7]{6}$/.test(line)) {
      locations[i] = { kind: 'mode' }
    } else if (/^(?:--- |\+\+\+ |index [\da-f]+\.\.[\da-f]+|(?:rename|copy) (?:from|to) |(?:dis)?similarity index )/.test(line)) {
      locations[i] = { kind: 'header' }
    } else {
      inFileHeader = false
    }
  }

  finishHunk()

  const index = { lines, locations, digits: String(largestNumber).length, hasNumberedRows, partialLastLine }
  indexes.set(document, index)
  return index
}

const size = (value: number, max: number) => Number.isFinite(value) ? Math.max(0, Math.min(Math.floor(value), max)) : 0
const rowTone: Record<ReviewRow['kind'], Tone> = {
  header: 'primary', hunk: 'primary', add: 'success', remove: 'error', context: 'foreground',
  mode: 'muted', newline: 'muted', binary: 'muted', fallback: 'foreground', fold: 'muted',
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const stripDiffControls = (text: string) => stripAnsiSequences(text.replace(/\r$/, ''))
  .replace(/[\x00-\x08\x0A-\x1F\x7F-\x9F\u2028\u2029\p{Bidi_Control}]/gu, '')

function fit(text: string, width: number, clipMark: string, emphasis?: Emphasis): Pick<Cell, 'text' | 'emphasis'> {
  let kept = sliceTextCells(text, 0, width)
  const truncated = kept !== text && !(width === 1 && kept)
  if (truncated) kept = sliceTextCells(text, 0, width - 1)
  const fitted = truncated ? kept + clipMark : kept
  // Clip the emphasis before the ellipsis, never within a grapheme.
  if (!emphasis || kept.length <= emphasis.start) return { text: fitted }
  return { text: fitted, emphasis: { start: emphasis.start, end: Math.min(emphasis.end, kept.length) } }
}

function isChange(location?: PatchLocation) {
  return location?.kind === 'remove' || location?.kind === 'add'
}

function intraline(index: PatchIndex, offset: number, location: PatchLocation): Emphasis | undefined {
  const removing = location.kind === 'remove'
  const left = removing ? offset : offset - 1
  const right = left + 1
  const before = index.locations[left - 1]
  const after = index.locations[right + 1]
  // Only an isolated adjacent -/+ replacement inside one verified hunk. Do not
  // align longer change blocks or cross a newline marker, file or hunk boundary.
  if (!location.hunk?.complete || index.locations[left]?.kind !== 'remove' || index.locations[right]?.kind !== 'add' ||
    index.locations[removing ? right : left]?.hunk !== location.hunk ||
    (before?.hunk === location.hunk && isChange(before)) || (after?.hunk === location.hunk && isChange(after))) return
  const a = index.lines[left]!
  const b = index.lines[right]!
  if (a.length > MAX_INTRALINE_CHARS || b.length > MAX_INTRALINE_CHARS) return
  const old = a.replace(/\r$/, '')
  const next = b.replace(/\r$/, '')
  if (old !== stripDiffControls(a) || next !== stripDiffControls(b)) return
  const oldParts = Array.from(graphemes.segment(old))
  const newParts = Array.from(graphemes.segment(next))
  // A leading combining mark may share a grapheme with the patch prefix.
  if (oldParts[0]?.segment !== '-' || newParts[0]?.segment !== '+') return
  const overlap = Math.min(oldParts.length, newParts.length)
  let prefix = 1
  let suffix = 0
  while (prefix < overlap && oldParts[prefix]!.segment === newParts[prefix]!.segment) prefix++
  while (prefix + suffix < overlap && oldParts.at(-1 - suffix)!.segment === newParts.at(-1 - suffix)!.segment) suffix++
  if (prefix === 1 && !suffix) return // No common text to anchor a useful emphasis.
  const parts = removing ? oldParts : newParts
  const length = removing ? old.length : next.length
  const start = parts[prefix]?.index ?? length
  const end = parts[parts.length - suffix]?.index ?? length
  return start < end ? { start, end } : undefined
}

function displayLine(safe: string, showWhitespace: boolean, ascii: boolean, emphasis?: Emphasis) {
  const whitespace = (text: string) => showWhitespace
    ? text.replace(/ /g, ascii ? '.' : '·').replace(/\t/g, ascii ? '>...' : '→···') : text.replace(/\t/g, '    ')
  const prefix = safe.slice(0, 1) // Leave the patch prefix and gutters unchanged.
  const text = showWhitespace ? prefix + whitespace(safe.slice(1)) : whitespace(safe)
  if (!emphasis) return { text }
  const start = 1 + whitespace(safe.slice(1, emphasis.start)).length
  const end = start + whitespace(safe.slice(emphasis.start, emphasis.end)).length
  // Tab expansion can join a subsequent combining mark to the last new glyph.
  const parts = graphemes.segment(text)
  if (parts.containing(start)?.index !== start || (end < text.length && parts.containing(end)?.index !== end)) return { text }
  return { text, emphasis: { start, end } }
}

export function workspaceDiffReviewLineCount(document: OutputDocument) {
  return locationIndex(document).lines.length
}

/** Read-only visual order for keyboard navigation; endpoints remain raw offsets. */
export function workspaceDiffReviewVisibleOffsets(document: OutputDocument, foldContext = false): readonly WorkspaceDiffReviewOffset[] {
  const index = locationIndex(document)
  const raw = (index.visibleOffsets ??= Object.freeze(index.lines.map((_, offset) => Object.freeze({ offset }))))
  if (!foldContext) return raw
  if (index.foldedOffsets) return index.foldedOffsets
  const folded: WorkspaceDiffReviewOffset[] = []
  const keep = (start: number, end: number) => {
    for (let i = start; i < end; i++) folded.push(raw[i]!)
  }
  for (let offset = 0; offset < raw.length;) {
    const location = index.locations[offset]
    if (location?.kind === 'context' && location.hunk?.complete) {
      let end = offset + 1
      while (index.locations[end]?.kind === 'context' && index.locations[end]?.hunk === location.hunk) end++
      if (end - offset >= CONTEXT_EDGE_ROWS * 2 + MIN_FOLDED_ROWS) {
        keep(offset, offset + CONTEXT_EDGE_ROWS)
        folded.push(Object.freeze({ offset: offset + CONTEXT_EDGE_ROWS, foldedEnd: end - CONTEXT_EDGE_ROWS - 1 }))
        keep(end - CONTEXT_EDGE_ROWS, end)
      } else keep(offset, end)
      offset = end
    } else folded.push(raw[offset++]!)
  }
  return (index.foldedOffsets = folded.length === raw.length ? raw : Object.freeze(folded))
}

/** Display-only projection. The owner retains the original document for review actions. */
export function buildWorkspaceDiffReview({ document, start, count, width: requestedWidth, selection, split, showWhitespace = false, foldContext = false }: WorkspaceDiffReviewProps, chrome?: ReturnType<typeof useWorkspaceChrome>) {
  const ascii = chrome?.asciiFallback ?? false
  const clipMark = chrome?.clipMark ?? '…'
  const divider = ascii ? ' | ' : DIVIDER
  const index = locationIndex(document)
  const visible = workspaceDiffReviewVisibleOffsets(document, foldContext)
  const width = size(requestedWidth, MAX_WIDTH)
  const lineCount = index.lines.length
  const startRow = size(start, visible.length)
  const endRow = Math.min(visible.length, startRow + size(count, MAX_ROWS))
  const gutterWidth = index.digits + 1
  const markerWidth = width >= 3 ? 2 : width === 2 ? 1 : 0
  const payloadWidth = width - markerWidth
  const leftWidth = Math.floor((payloadWidth - DIVIDER.length) / 2)
  const rightWidth = payloadWidth - DIVIDER.length - leftWidth
  const layout = split && index.hasNumberedRows && width >= WORKSPACE_DIFF_SPLIT_MIN_WIDTH && leftWidth - gutterWidth >= MIN_SIDE_TEXT_WIDTH ? 'split' : 'unified'
  const rows: ReviewRow[] = []
  const hasSelection = selection && Number.isSafeInteger(selection.anchor) && Number.isSafeInteger(selection.line)
  const firstSelected = hasSelection ? Math.min(selection.anchor, selection.line) : -1
  const lastSelected = hasSelection ? Math.max(selection.anchor, selection.line) : -1

  for (let i = startRow; width > 0 && i < endRow; i++) {
    const visibleRow = visible[i]!
    const { offset, foldedEnd } = visibleRow
    const location = foldedEnd === undefined ? index.locations[offset] : undefined
    const { oldLine, newLine, displayOverride } = location ?? {}
    const kind = foldedEnd !== undefined ? 'fold' : location?.kind ?? 'fallback'
    const marker = foldedEnd !== undefined ? ' ' : offset === (hasSelection ? selection.line : -1) ? '›' : offset >= firstSelected && offset <= lastSelected ? '◆' : ' '
    const source = foldedEnd === undefined
      ? displayOverride === undefined ? index.lines[offset]! : chrome?.t(displayOverride) ?? displayOverride
      : chrome?.t('… {0} unchanged lines folded', foldedEnd - offset + 1) ?? `… ${foldedEnd - offset + 1} unchanged lines folded`
    // Sanitize and mark whitespace only for painting, never for raw line mapping.
    const change = location && isChange(location) ? intraline(index, offset, location) : undefined
    const display = displayLine(stripDiffControls(source), showWhitespace && location?.hunk?.complete === true, ascii, change)
    const text = display.text + (displayOverride === undefined && index.partialLastLine && offset === lineCount - 1 ? clipMark : '')
    const tone = rowTone[kind]
    const cells: Cell[] = []
    const put = (width: number, text: string, tone: Tone) => cells.push({ width, text, tone })
    const putText = (width: number, blank = false) => cells.push({ width, tone, ...(blank ? { text: '' } : fit(text, width, clipMark, display.emphasis)) })
    const gutter = (line?: number) => put(gutterWidth, line === undefined ? '' : `${String(line).padStart(index.digits)} `, 'muted')
    const numbered = oldLine !== undefined || newLine !== undefined

    const visibleMarker = chrome?.t(marker) ?? marker
    if (markerWidth) put(markerWidth, visibleMarker, 'primary')
    if (width === 1 && marker !== ' ') put(1, visibleMarker, 'primary')
    else if (!numbered) putText(payloadWidth)
    else if (layout === 'split') {
      gutter(oldLine)
      putText(leftWidth - gutterWidth, oldLine === undefined)
      put(divider.length, divider, 'muted')
      gutter(newLine)
      putText(rightWidth - gutterWidth, newLine === undefined)
    } else {
      // Very narrow panes retain the actual +/- marker before the gutters.
      const showGutters = payloadWidth - gutterWidth * 2 >= 8
      if (showGutters) { gutter(oldLine); gutter(newLine) }
      putText(payloadWidth - (showGutters ? gutterWidth * 2 : 0))
    }
    rows.push({ ...visibleRow, kind, oldLine, newLine, marker, cells })
  }
  return { layout, width, lineCount, rows }
}

export function WorkspaceDiffReview(props: WorkspaceDiffReviewProps) {
  const theme = useTheme()
  const chrome = useWorkspaceChrome()
  const { rows, width } = buildWorkspaceDiffReview(props, chrome)
  return <box width={width} flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" overflow="hidden" backgroundColor={theme.surface}>
    {rows.map(row => <box key={row.offset} width={width} height={1} flexShrink={0} flexDirection="row" overflow="hidden"
      backgroundColor={row.marker === ' ' ? undefined : theme.surfaceHover}>
      {row.cells.map((cell, index) => <text key={index} width={cell.width} height={1} flexShrink={0} wrapMode="none"
        fg={theme[cell.tone]} attributes={row.kind === 'header' || row.kind === 'hunk' ? TextAttributes.BOLD : undefined}>
        {cell.emphasis ? <>
          {cell.text.slice(0, cell.emphasis.start)}
          <span attributes={TextAttributes.BOLD}>{cell.text.slice(cell.emphasis.start, cell.emphasis.end)}</span>
          {cell.text.slice(cell.emphasis.end)}
        </> : cell.text}
      </text>)}
    </box>)}
  </box>
}
