import React, { useMemo } from 'react'
import type { EditorBuffer } from '../../editor/editor-buffer'
import { useWorkspaceChrome } from './workspace-chrome'
import { CodeBlock } from '../blocks/code-block'
import { sliceTextCells } from '../../utils/text-boundaries'
import { isPrintableAscii, measureWidth, wrapTextToVisualLines } from '../../utils/text-layout'
import { cleanActivityText } from '../../utils/agent-activity'
import type { createMarkdownPalette } from '../../utils/theme-system'
import type { ChatTheme } from '../../types/theme-system'

type Source = EditorBuffer['textView']
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const cleanLine = (line: string) => cleanActivityText(line.replaceAll('\t', '    ')).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
function geometry(width: number, startLine: number, lineCount: number) {
  const digits = String(startLine + lineCount - 1).length
  const markerWidth = width >= 16 ? 2 : 1
  const gutterWidth = Math.min(Math.max(0, width - 3), digits + markerWidth + (width >= 24 ? 4 : width >= 12 ? 2 : 1))
  return { digits, markerWidth, gutterWidth, codeWidth: Math.max(1, width - gutterWidth) }
}

// Store offsets into the displayed line so a resize keeps the same text in view.
// Never split a grapheme when a wide token crosses a row boundary.
function wrapLine(text: string, width: number) {
  if (isPrintableAscii(text)) return wrapTextToVisualLines(text, width)
  const chunks: string[] = []
  let at = 0, cells = 0
  for (const part of graphemes.segment(text)) {
    const size = measureWidth(part.segment)
    if (cells && cells + size > width) {
      chunks.push(text.slice(at, part.index)); at = part.index; cells = 0
    }
    cells += size
  }
  chunks.push(text.slice(at))
  return chunks
}

const wraps = new WeakMap<Source, { width: number; lines: Map<number, { chunks: string[]; offsets: number[] }> }>()
function wrappedLine(source: Source, line: number, width: number) {
  let cache = wraps.get(source)
  if (!cache || cache.width !== width) {
    cache = { width, lines: new Map() }; wraps.set(source, cache)
  }
  const found = cache.lines.get(line)
  if (found) return found
  const chunks = wrapLine(cleanLine(source.lineRange(line, line + 1).lines[0] ?? ''), width)
  let at = 0
  const offsets = chunks.map(chunk => { const start = at; at += chunk.length; return start })
  if (cache.lines.size >= 256) cache.lines.delete(cache.lines.keys().next().value!)
  cache.lines.set(line, { chunks, offsets })
  return { chunks, offsets }
}
function rowAt(offsets: number[], character: number) {
  let low = 0, high = offsets.length - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (offsets[mid]! <= character) low = mid
    else high = mid - 1
  }
  return low
}

export function moveWrappedRow(source: Source, startLine: number, width: number, line: number, character: number, step: number) {
  const { codeWidth } = geometry(width, startLine, source.lineCount)
  let offsets = wrappedLine(source, line, codeWidth).offsets
  let row = rowAt(offsets, character) + step
  while (row < 0 && line > 0) {
    offsets = wrappedLine(source, --line, codeWidth).offsets
    row += offsets.length
  }
  while (row >= offsets.length && line < source.lineCount - 1) {
    row -= offsets.length
    offsets = wrappedLine(source, ++line, codeWidth).offsets
  }
  return { line, character: offsets[Math.max(0, Math.min(row, offsets.length - 1))]! }
}

export type SourceViewRow = { text: string; line: number; continuation: boolean }
/** View rows keep source-line identity; wrapping never changes selection coordinates. */
export function sourceViewRows(lines: readonly string[], first: number, count: number, width: number, wrap: boolean, horizontal = 0): SourceViewRow[] {
  const rows: SourceViewRow[] = []
  for (let line = first; line < lines.length && rows.length < count; line++) {
    const safe = cleanLine(lines[line]!)
    const chunks = wrap ? wrapLine(safe, Math.max(1, width)) : [sliceTextCells(safe, horizontal, Math.max(1, width))]
    for (let i = 0; i < chunks.length && rows.length < count; i++) rows.push({ text: sliceTextCells(chunks[i]!, 0, width), line, continuation: i > 0 })
  }
  return rows
}

// Keep the same native code renderables (and their parsed tokens) while the
// viewport moves. One extra block on each side warms the next page without
// laying out the whole file. Block boundaries are source lines, not screen rows.
const BLOCK_LINES = 64

export function EditorSourceView({ source, scroll, character = 0, count, width, wrap, horizontal, startLine, range, palette, theme, path }: {
  source: Source; scroll: number; character?: number; count: number; width: number; wrap: boolean; horizontal: number; startLine: number
  range?: { anchor: number; line: number }; palette: ReturnType<typeof createMarkdownPalette>; theme: ChatTheme; path: string
}) {
  const chrome = useWorkspaceChrome()
  const { digits, markerWidth, gutterWidth, codeWidth } = geometry(width, startLine, source.lineCount)
  const first = wrap ? scroll : Math.max(0, Math.floor(scroll / BLOCK_LINES) - 1) * BLOCK_LINES
  const end = Math.min(source.lineCount, (Math.ceil((scroll + count) / BLOCK_LINES) + 1) * BLOCK_LINES)
  const { blocks, visualRows, offsets } = useMemo(() => {
    const blocks: { line: number; top: number; height: number; content: string }[] = []
    const visualRows: SourceViewRow[] = []
    const offsets: number[] = []
    if (count < 1) return { blocks, visualRows, offsets }
    if (wrap) {
      // Only send visible rows to the native renderer, even for a single huge line.
      for (let line = first; line < end && visualRows.length < count; line++) {
        const wrapped = wrappedLine(source, line, codeWidth)
        const start = line === first ? rowAt(wrapped.offsets, character) : 0
        for (let i = start; i < wrapped.chunks.length && visualRows.length < count; i++) {
          visualRows.push({ line, continuation: i > 0, text: wrapped.chunks[i]! })
        }
      }
      blocks.push({ line: first, top: 0, height: visualRows.length, content: visualRows.map(row => row.text).join('\n') })
      return { blocks, visualRows, offsets: [0] }
    }
    const { lines } = source.lineRange(first, end)
    for (let i = 0; i < lines.length; i += BLOCK_LINES) {
      const top = visualRows.length
      for (let j = i; j < Math.min(i + BLOCK_LINES, lines.length); j++) {
        offsets.push(visualRows.length)
        visualRows.push({ line: first + j, continuation: false, text: sliceTextCells(cleanLine(lines[j]!), horizontal, codeWidth) })
      }
      const content = visualRows.slice(top).map(row => row.text).join('\n')
      blocks.push({ line: first + i, top, height: visualRows.length - top, content })
    }
    return { blocks, visualRows, offsets }
  }, [source, first, end, count, codeWidth, wrap, horizontal, character])
  const offset = offsets[scroll - first] ?? visualRows.length
  const rows = visualRows.slice(offset, offset + count)
  const selected = (line: number) => range && line >= Math.min(range.anchor, range.line) && line <= Math.max(range.anchor, range.line)
  return <box flexDirection="row" flexGrow={1} minHeight={0} overflow="hidden" backgroundColor={palette.codeBackground}>
    {gutterWidth > 0 && <box width={gutterWidth} flexShrink={0} flexDirection="column" backgroundColor={theme.surface}>
      {rows.map((row, i) => {
        const active = range?.line === row.line && !row.continuation
        const label = row.continuation ? chrome.t('↳').padStart(digits) : String(row.line + startLine).padStart(digits)
        return <text key={i} height={1} flexShrink={0} wrapMode="none" fg={selected(row.line) ? theme.primary : theme.muted} bg={selected(row.line) ? theme.surfaceHover : undefined}>{sliceTextCells((active ? chrome.selected : ' ').padEnd(markerWidth) + label, 0, gutterWidth)}</text>
      })}
    </box>}
    <box width={codeWidth} flexShrink={0} minHeight={0} overflow="hidden" position="relative">
      {blocks.map(block => <box key={block.line} position="absolute" top={block.top - offset}
        width={codeWidth} height={block.height} overflow="hidden">
        {codeWidth >= 10 ? <CodeBlock content={block.content} filetype={path.split('.').at(-1)} palette={palette} availableWidth={codeWidth} wrapMode="none" /> :
          <text wrapMode="none" fg={palette.codeTextFg}>{block.content}</text>}
      </box>)}
    </box>
  </box>
}
