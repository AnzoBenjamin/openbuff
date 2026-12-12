import React, { useMemo } from 'react'
import type { EditorBuffer } from '../../editor/editor-buffer'
import { CodeBlock } from '../blocks/code-block'
import { sliceTextCells } from '../../utils/text-boundaries'
import { wrapTextToVisualLines } from '../../utils/text-layout'
import { cleanActivityText } from '../../utils/agent-activity'
import type { createMarkdownPalette } from '../../utils/theme-system'
import type { ChatTheme } from '../../types/theme-system'

export type SourceViewRow = { text: string; line: number; continuation: boolean }
/** View rows keep source-line identity; wrapping never changes selection coordinates. */
export function sourceViewRows(lines: readonly string[], first: number, count: number, width: number, wrap: boolean, horizontal = 0): SourceViewRow[] {
  const rows: SourceViewRow[] = []
  for (let line = first; line < lines.length && rows.length < count; line++) {
    const safe = cleanActivityText(lines[line]!).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    const chunks = wrap ? wrapTextToVisualLines(safe, Math.max(1, width)) : [sliceTextCells(safe, horizontal, Math.max(1, width))]
    for (let i = 0; i < chunks.length && rows.length < count; i++) rows.push({ text: sliceTextCells(chunks[i]!, 0, width), line, continuation: i > 0 })
  }
  return rows
}

// Keep the same native code renderables (and their parsed tokens) while the
// viewport moves. One extra block on each side warms the next page without
// laying out the whole file. Block boundaries are source lines, not screen rows.
const BLOCK_LINES = 64

export function EditorSourceView({ source, scroll, count, width, wrap, horizontal, startLine, range, palette, theme, path }: {
  source: EditorBuffer['textView']; scroll: number; count: number; width: number; wrap: boolean; horizontal: number; startLine: number
  range?: { anchor: number; line: number }; palette: ReturnType<typeof createMarkdownPalette>; theme: ChatTheme; path: string
}) {
  const digits = String(startLine + source.lineCount - 1).length
  const markerWidth = width >= 16 ? 2 : 1
  const gutterWidth = Math.min(Math.max(0, width - 3), digits + markerWidth + (width >= 24 ? 4 : width >= 12 ? 2 : 1))
  const codeWidth = Math.max(1, width - gutterWidth)
  const first = Math.max(0, Math.floor(scroll / BLOCK_LINES) - 1) * BLOCK_LINES
  const end = Math.min(source.lineCount, (Math.ceil((scroll + count) / BLOCK_LINES) + 1) * BLOCK_LINES)
  const { blocks, visualRows, offsets } = useMemo(() => {
    const blocks: { line: number; top: number; height: number; content: string }[] = []
    const visualRows: SourceViewRow[] = []
    const offsets: number[] = []
    if (count < 1) return { blocks, visualRows, offsets }
    const { lines } = source.lineRange(first, end)
    for (let i = 0; i < lines.length; i += BLOCK_LINES) {
      const top = visualRows.length
      for (let j = i; j < Math.min(i + BLOCK_LINES, lines.length); j++) {
        offsets.push(visualRows.length)
        // A single long wrapped line can fill the entire visible area.
        for (const row of sourceViewRows([lines[j]!], 0, count, codeWidth, wrap, horizontal)) {
          visualRows.push({ ...row, line: first + j })
        }
      }
      const content = visualRows.slice(top).map(row => row.text).join('\n')
      blocks.push({ line: first + i, top, height: visualRows.length - top, content })
    }
    return { blocks, visualRows, offsets }
  }, [source, first, end, count, codeWidth, wrap, horizontal])
  const offset = offsets[scroll - first] ?? visualRows.length
  const rows = visualRows.slice(offset, offset + count)
  const selected = (line: number) => range && line >= Math.min(range.anchor, range.line) && line <= Math.max(range.anchor, range.line)
  return <box flexDirection="row" flexGrow={1} minHeight={0} overflow="hidden" backgroundColor={palette.codeBackground}>
    {gutterWidth > 0 && <box width={gutterWidth} flexShrink={0} flexDirection="column" backgroundColor={theme.surface}>
      {rows.map((row, i) => {
        const active = range?.line === row.line && !row.continuation
        const label = row.continuation ? '↳'.padStart(digits) : String(row.line + startLine).padStart(digits)
        return <text key={i} height={1} flexShrink={0} wrapMode="none" fg={selected(row.line) ? theme.primary : theme.muted} bg={selected(row.line) ? theme.surfaceHover : undefined}>{sliceTextCells((active ? '›' : ' ').padEnd(markerWidth) + label, 0, gutterWidth)}</text>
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
