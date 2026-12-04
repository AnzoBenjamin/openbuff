import { TextAttributes } from '@opentui/core'
import React, { useLayoutEffect } from 'react'

import { useTerminalDimensions } from '../hooks/use-terminal-dimensions'
import { useTheme } from '../hooks/use-theme'
import {
  activityLine,
  activityRosterLabel,
  activityTargetKey,
  activityTurnLabel,
  isActivityTool,
  recentAgentText,
} from '../utils/agent-activity'
import { sliceTextCells, textDisplayOffset } from '../utils/text-boundaries'
import { AgentCardFrame } from './blocks/agent-branch-item'
import { Button } from './button'

import type { ScrollBoxRenderable } from '@opentui/core'
import type { RefObject } from 'react'
import type { ToolContentBlock } from '../types/chat'
import type { ChatTheme } from '../types/theme-system'
import type {
  ActivityRosterRow,
  ActivitySnapshotState,
} from '../utils/agent-activity'

export const AGENT_RUN_CARD_HEIGHT = 5

export function activityStatus(
  row: ActivityRosterRow,
  source: ActivitySnapshotState,
  theme: ChatTheme,
) {
  if (row.status === 'Running' || row.status === 'Starting') {
    if (source !== 'live' || row.capturedOnly) {
      return {
        label: `Last seen ${row.status.toLowerCase()}`,
        icon: '◌',
        color: theme.warning,
      }
    }
    return { label: row.status, icon: '●', color: theme.primary }
  }
  switch (row.status) {
    case 'Complete':
      return { label: row.status, icon: '✓', color: theme.success }
    case 'Failed':
      return { label: row.status, icon: '✗', color: theme.error }
    case 'Partial':
    case 'Cleanup unconfirmed':
    case 'Last seen running':
      return { label: row.status, icon: '◐', color: theme.warning }
    default:
      return { label: row.status, icon: '○', color: theme.muted }
  }
}

function AgentRunCard({
  row,
  id,
  width,
  selected,
  source,
  onSelect,
}: {
  row: ActivityRosterRow
  id: string
  width: number
  selected: boolean
  source: ActivitySnapshotState
  onSelect?(): void
}) {
  const theme = useTheme()
  const status = activityStatus(row, source, theme)
  const statusText = `${status.icon} ${status.label}`
  const innerWidth = width - 4
  const nameWidth = Math.max(1, innerWidth - statusText.length - 3)
  const name = sliceTextCells(
    activityRosterLabel(row.label, nameWidth),
    0,
    nameWidth,
  )
  const prefix = selected ? '› ' : (row.depth ?? 0) > 1 ? '↳ ' : '  '
  const tool =
    row.tools?.findLast(({ name }) => name !== 'end_turn')?.name ??
    row.blocks.findLast(
      (block): block is ToolContentBlock =>
        isActivityTool(block, row) && block.toolName !== 'end_turn',
    )?.toolName
  const summary = [
    row.background ? 'Background' : '',
    tool?.replaceAll('_', ' '),
    row.task && activityLine(row.task, 120),
  ]
    .filter(Boolean)
    .join(' · ')
  const recentOutput = recentAgentText(row).split('\n').at(-1)?.trim() ?? ''
  const outputWidth = textDisplayOffset(recentOutput, recentOutput.length)
  const preview = row.outcomeDetail
    ? activityLine(row.outcomeDetail, 160)
    : outputWidth > innerWidth
      ? `…${sliceTextCells(recentOutput, outputWidth - innerWidth + 1, innerWidth - 1)}`
      : recentOutput
  const line = (content: string) =>
    sliceTextCells(activityLine(content, 160), 0, innerWidth)

  return (
    <Button
      id={id}
      width={width}
      height={AGENT_RUN_CARD_HEIGHT}
      flexShrink={0}
      focusable={false}
      onClick={onSelect}
    >
      <AgentCardFrame
        highlighted={selected}
        backgroundColor={selected ? theme.surfaceHover : theme.surface}
      >
        <box paddingX={1} flexDirection="column">
          <box flexDirection="row" gap={1} justifyContent="space-between">
            <text
              fg={theme.foreground}
              attributes={TextAttributes.BOLD}
              wrapMode="none"
              minWidth={0}
            >
              <span fg={selected ? theme.primary : theme.muted}>{prefix}</span>
              {name}
            </text>
            <text fg={status.color} wrapMode="none" flexShrink={0}>
              {statusText}
            </text>
          </box>
          {summary && (
            <text fg={theme.muted} wrapMode="none">
              {line(summary)}
            </text>
          )}
          {preview && (
            <text fg={theme.foreground} wrapMode="none">
              {sliceTextCells(preview, 0, innerWidth)}
            </text>
          )}
        </box>
      </AgentCardFrame>
    </Button>
  )
}

export function AgentRunRoster({
  rows,
  turnStarts,
  selectedIndex,
  source,
  width,
  columns,
  scrollRef,
  onSelect,
}: {
  rows: readonly ActivityRosterRow[]
  turnStarts: readonly number[]
  selectedIndex: number
  source: ActivitySnapshotState
  width: number
  columns: number
  scrollRef: RefObject<ScrollBoxRenderable | null>
  onSelect?: (key: string) => void
}) {
  const theme = useTheme()
  const { terminalHeight } = useTerminalDimensions()
  const selected = rows[selectedIndex]
  const selectedKey =
    selected && activityTargetKey(selected.turnId, selected.agentId)
  const cardWidth = Math.max(1, Math.floor((width - columns) / columns))
  useLayoutEffect(() => {
    if (selectedKey)
      scrollRef.current?.scrollChildIntoView(`run-card:${selectedKey}`)
  }, [
    columns,
    rows.length,
    scrollRef,
    selectedIndex,
    selectedKey,
    terminalHeight,
    width,
  ])

  return (
    <box
      flexDirection="column"
      width={width}
      height="100%"
      flexShrink={0}
      minHeight={0}
    >
      <box
        flexDirection="row"
        justifyContent="space-between"
        backgroundColor={theme.surface}
        paddingX={1}
        flexShrink={0}
      >
        <text fg={theme.foreground} attributes={TextAttributes.BOLD}>
          Runs
        </text>
        <text fg={theme.muted}>
          {selected
            ? `${selectedIndex + 1} / ${rows.length}`
            : `${rows.length} captured`}
        </text>
      </box>
      <scrollbox
        ref={scrollRef}
        flexBasis={0}
        flexGrow={1}
        minHeight={0}
        width="100%"
        scrollX={false}
        horizontalScrollbarOptions={{ visible: false }}
      >
        <box flexDirection="column">
          {turnStarts.map((start, turn) => {
            const first = rows[start]!
            const group = rows.slice(start, turnStarts[turn + 1] ?? rows.length)
            const label =
              turn === 0
                ? 'Current turn'
                : `${first.turnLabel ?? activityTurnLabel(first.turnId)} · earlier turn`
            return (
              <box
                key={activityTargetKey(first.turnId)}
                flexDirection="column"
                flexShrink={0}
              >
                <text fg={theme.muted} wrapMode="none">{` ${label}`}</text>
                {Array.from(
                  { length: Math.ceil(group.length / columns) },
                  (_, line) => (
                    <box
                      key={line}
                      flexDirection="row"
                      height={AGENT_RUN_CARD_HEIGHT}
                      gap={1}
                      flexShrink={0}
                    >
                      {group
                        .slice(line * columns, (line + 1) * columns)
                        .map((row) => {
                          const key = activityTargetKey(row.turnId, row.agentId)
                          return (
                            <AgentRunCard
                              key={key}
                              id={`run-card:${key}`}
                              row={row}
                              width={cardWidth}
                              selected={key === selectedKey}
                              source={source}
                              onSelect={onSelect && (() => onSelect(key))}
                            />
                          )
                        })}
                    </box>
                  ),
                )}
              </box>
            )
          })}
        </box>
      </scrollbox>
    </box>
  )
}
