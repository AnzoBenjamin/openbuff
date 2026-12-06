import React from 'react'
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
export function EditorSourceView({ lines, scroll, count, width, wrap, horizontal, startLine, range, palette, theme, path }: {
  lines: readonly string[]; scroll: number; count: number; width: number; wrap: boolean; horizontal: number; startLine: number
  range?: { anchor: number; line: number }; palette: ReturnType<typeof createMarkdownPalette>; theme: ChatTheme; path: string
}) {
  const digits = String(startLine + Math.max(0, Math.min(lines.length, scroll + count) - 1)).length
  const markerWidth = width >= 16 ? 2 : 1
  const gutterWidth = Math.min(Math.max(0, width - 3), digits + markerWidth + (width >= 24 ? 4 : width >= 12 ? 2 : 1))
  const codeWidth = Math.max(1, width - gutterWidth)
  const rows = sourceViewRows(lines, scroll, count, codeWidth, wrap, horizontal)
  const selected = (line: number) => range && line >= Math.min(range.anchor, range.line) && line <= Math.max(range.anchor, range.line)
  const content = rows.map(row => row.text).join('\n')
  return <box flexDirection="row" flexGrow={1} minHeight={0} overflow="hidden" backgroundColor={palette.codeBackground}>
    {gutterWidth > 0 && <box width={gutterWidth} flexShrink={0} flexDirection="column" backgroundColor={theme.surface}>
      {rows.map((row, i) => {
        const active = range?.line === row.line && !row.continuation
        const label = row.continuation ? '↳'.padStart(digits) : String(row.line + startLine).padStart(digits)
        return <text key={i} height={1} flexShrink={0} wrapMode="none" fg={selected(row.line) ? theme.primary : theme.muted} bg={selected(row.line) ? theme.surfaceHover : undefined}>{sliceTextCells((active ? '›' : ' ').padEnd(markerWidth) + label, 0, gutterWidth)}</text>
      })}
    </box>}
    <box width={codeWidth} flexShrink={0} minHeight={0} overflow="hidden">
      {codeWidth >= 10 ? <CodeBlock content={content} filetype={path.split('.').at(-1)} palette={palette} availableWidth={codeWidth} wrapMode="none" /> :
        <text wrapMode="none" fg={palette.codeTextFg}>{content}</text>}
    </box>
  </box>
}
