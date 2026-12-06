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
    for (let i = 0; i < chunks.length && rows.length < count; i++) rows.push({ text: chunks[i]!, line, continuation: i > 0 })
  }
  return rows
}
export function EditorSourceView({ lines, scroll, count, width, wrap, horizontal, startLine, range, palette, theme, path }: {
  lines: readonly string[]; scroll: number; count: number; width: number; wrap: boolean; horizontal: number; startLine: number
  range?: { anchor: number; line: number }; palette: ReturnType<typeof createMarkdownPalette>; theme: ChatTheme; path: string
}) {
  const rows = sourceViewRows(lines, scroll, count, Math.max(1, width - 7), wrap, horizontal)
  return <box flexDirection="row" flexGrow={1} minHeight={0} overflow="hidden">
    <box width={7} flexShrink={0} flexDirection="column">{rows.map((row, i) => <text key={i} fg={range && row.line >= Math.min(range.anchor, range.line) && row.line <= Math.max(range.anchor, range.line) ? theme.primary : theme.muted}>{row.continuation ? '      ↳' : `${range?.line === row.line ? '›' : ' '} ${row.line + startLine}`}</text>)}</box>
    <CodeBlock content={rows.map(row => row.text).join('\n')} filetype={path.split('.').at(-1)} palette={palette} availableWidth={Math.max(1, width - 7)} />
  </box>
}
