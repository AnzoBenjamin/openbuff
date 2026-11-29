import { stripAnsiSequences } from '@opentui/core'
import { memo } from 'react'

import { useTheme } from '../hooks/use-theme'
import { sliceTextCells } from '../utils/text-boundaries'
import { measureWidth } from '../utils/text-layout'

import type { ActiveTodoList } from '../utils/active-todos'

type PinnedTodosProps = {
  list: ActiveTodoList | null
  width: number
  compact: boolean
}

const MAX_VISIBLE_TASKS = 3
const INSET = 1

function oneLine(task: string): string {
  return (
    stripAnsiSequences(task)
      .replace(/\s+/g, ' ')
      .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
      .trim() || '(untitled task)'
  )
}

function fitLine(text: string, cells: number): string {
  return measureWidth(text) <= cells
    ? text
    : `${sliceTextCells(text, 0, cells - 1).trimEnd()}…`
}

export const PinnedTodos = memo(function PinnedTodos({
  list,
  width,
  compact,
}: PinnedTodosProps) {
  const theme = useTheme()
  const cells = width - INSET * 2
  if (!list || cells < 1) return null

  const { totalCount, completedCount, pendingTasks } = list
  const progress = `${completedCount}/${totalCount}`
  const title = `TODOs · ${progress} done`
  const shortTitle = `TODOs ${progress}`
  let header =
    measureWidth(title) <= cells
      ? title
      : measureWidth(shortTitle) <= cells
        ? shortTitle
        : progress
  const visible = compact ? [] : pendingTasks.slice(0, MAX_VISIBLE_TASKS)
  const pendingCount = totalCount - completedCount
  if (compact) {
    const prefix = `${header} · Next: `
    if (pendingTasks[0] !== undefined && measureWidth(prefix) < cells)
      header = `${prefix}${oneLine(pendingTasks[0])}`
  } else if (pendingCount > visible.length) {
    const suffix = ` · +${pendingCount - visible.length} more`
    if (measureWidth(header + suffix) <= cells) header += suffix
  }

  return (
    <box
      width="100%"
      flexDirection="column"
      flexShrink={0}
      paddingLeft={INSET}
      paddingRight={INSET}
    >
      <text
        height={1}
        wrapMode="none"
        fg={pendingCount ? theme.secondary : theme.success}
      >
        {fitLine(header, cells)}
      </text>
      {visible.map((task, i) => (
        <text key={i} height={1} wrapMode="none" fg={theme.foreground}>
          {fitLine(`  ☐ ${oneLine(task)}`, cells)}
        </text>
      ))}
    </box>
  )
})
