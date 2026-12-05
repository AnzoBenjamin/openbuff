import { TextAttributes, type BoxRenderable, type Renderable, type ScrollBoxRenderable } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import React, { useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import stringWidth from 'string-width'

import { activityStatus } from './agent-run-roster'
import { ContentWithMarkdown } from './blocks/content-with-markdown'
import { ToolBranch } from './blocks/tool-branch'
import { Button } from './button'
import { InspectAction } from './inspect-action'
import { StructuredResult } from './tools/structured-result'
import { ToolCallItem } from './tools/tool-call-item'
import { useTheme } from '../hooks/use-theme'
import {
  activityLine,
  activityRowFreshness,
  activityTargetKey,
  activityTimeline,
  activityTurnLabel,
  cleanActivityText,
  type ActivityRosterRow,
  type ActivitySnapshotState,
  type ActivityTimelineEntry,
} from '../utils/agent-activity'
import { formatAgentTelemetryLines } from '../utils/agent-telemetry'
import { boundedFallbackOutput } from '../utils/fallback-input-summary'
import { hasMarkdown } from '../utils/markdown-renderer'
import { capturedArtifacts } from '../utils/output-artifact'
import { documentForTool } from '../utils/output-catalog'
import { createTextDocument, type OutputDocument } from '../utils/output-document'
import { sliceTextCells } from '../utils/text-boundaries'
import { createMarkdownPalette } from '../utils/theme-system'
import { toolDisplayOutput } from '../utils/tool-display-output'

import type { ToolContentBlock } from '../types/chat'

const TIMELINE_LIMIT = 80
const PROSE_WIDTH = 96

// Only use registry renderers whose controls disclose existing evidence. In
// particular, do not mount follow-up, question, spawn or live-UI actions here.
const DETAIL_TOOL_RENDERERS: ReadonlySet<string> = new Set([
  'read_files', 'run_terminal_command', 'edit_transaction', 'str_replace',
  'replace_range', 'set_output', 'code_search', 'query_index', 'glob',
])

function usesDetailToolRenderer(tool: ToolContentBlock) {
  // Saved artifacts are reachable through the scoped reader's block catalog;
  // the in-chat set_output artifact control opens chat's global reader.
  return DETAIL_TOOL_RENDERERS.has(tool.toolName) &&
    (tool.toolName !== 'set_output' || !capturedArtifacts(tool.outputRaw).length)
}

function taskPreview(task: string, width: number) {
  // Preserve source line breaks and Markdown indentation. Bound both source
  // rows and the wrap cost of very long lines (including unbroken code).
  const source = cleanActivityText(task).trimEnd()
  const lines: string[] = []
  let remainingRows = 5
  for (const line of source.split('\n', remainingRows)) {
    if (remainingRows <= 0) break
    const cells = stringWidth(line)
    lines.push(sliceTextCells(line, 0, remainingRows * width))
    remainingRows -= Math.max(1, Math.ceil(cells / width))
  }
  const text = lines.join('\n')
  return { text, partial: text !== source }
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function DetailProse({ text, width }: { text: string; width: number }) {
  const theme = useTheme()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const proseWidth = Math.min(PROSE_WIDTH, width)
  return (
    <box flexDirection="column" maxWidth={proseWidth}>
      {hasMarkdown(text) ? (
        <ContentWithMarkdown content={text} codeBlockWidth={proseWidth} palette={palette} isStreaming={false} />
      ) : (
        <text fg={theme.foreground} wrapMode="word">{text}</text>
      )}
    </box>
  )
}

function CapturedToolRow({
  entry,
  id,
  width,
  onInspect,
}: {
  entry: Extract<ActivityTimelineEntry, { kind: 'tool' | 'served-tool' }>
  id: string
  width: number
  onInspect(document: OutputDocument): void
}) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const { tool } = entry
  const served = entry.kind === 'served-tool' ? entry.captured : undefined
  // Served strings are evidence, never registry input, structured results or
  // artifact references. Only local blocks use the typed result adapter.
  const display = useMemo(() => served ? undefined : toolDisplayOutput(tool.outputRaw, tool.output), [served, tool])
  const hasCapture = !!served || tool.output !== undefined || tool.outputRaw !== undefined
  const status = served?.state ?? tool.lifecycle ?? (tool.interrupted ? 'interrupted' : 'unknown')
  const suffix = `· ${capitalize(status)}`
  const name = sliceTextCells(capitalize(activityLine(tool.toolName.replaceAll('_', ' '), 128)),
    0, Math.max(1, width - stringWidth(suffix) - 3))
  const text = cleanActivityText(served?.result ?? display?.text ?? '')
  const preview = text.trim().split('\n', 1)[0] || display?.preview ||
    (hasCapture ? (served?.result === undefined && served ? 'Result was not captured' : 'Captured result') : 'No result captured')
  const inspect = () => onInspect(served ? createTextDocument({
    id,
    title: name,
    text: tool.output ?? '',
    kind: 'text',
    availability: served.omitted ? 'limited' : 'retained',
    notice: 'Served call · captured text only',
  }) : documentForTool(tool, id))
  return (
    <box flexDirection="column" minWidth={0}>
      <ToolCallItem
        name={name}
        titleSuffix={suffix}
        availableWidth={width}
        isCollapsed={!expanded}
        isStreaming={false}
        streamingPreview=""
        finishedPreview={activityLine(preview, Math.max(1, Math.min(100, width - 4)))}
        onToggle={() => setExpanded((show) => !show)}
        content={expanded && (
          <box flexDirection="column" gap={1}>
            {served && (
              <text fg={theme.muted} wrapMode="word">
                <span attributes={TextAttributes.BOLD}>Arguments </span>
                {served.args === undefined ? 'Not captured' : cleanActivityText(served.args) || 'None'}
              </text>
            )}
            <box flexDirection="column">
              <text fg={theme.muted} attributes={TextAttributes.BOLD}>Result</text>
              {text ? (
                <text fg={theme.foreground} wrapMode="word">{boundedFallbackOutput(text)}</text>
              ) : display?.value === undefined && (
                <text fg={theme.muted} wrapMode="word">{served?.result === '' ? 'Empty result' : 'No result text captured'}</text>
              )}
              {display?.value !== undefined && <StructuredResult value={display.value} />}
            </box>
            {served?.omitted && <text fg={theme.warning} wrapMode="word">Some call details were withheld or limited.</text>}
          </box>
        )}
      />
      {expanded && hasCapture && <InspectAction label="Inspect captured output" onClick={inspect} />}
    </box>
  )
}

function RegisteredToolRow({
  tool,
  id,
  scope,
  width,
  onInspect,
}: {
  tool: ToolContentBlock
  id: string
  scope: string
  width: number
  onInspect(document: OutputDocument): void
}) {
  const theme = useTheme()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const [expanded, setExpanded] = useState(false)
  return (
    <ToolBranch
      keyPrefix={id}
      messageId={`activity:${scope}`}
      toolBlock={{ ...tool, isCollapsed: !expanded, browserEvidence: undefined }}
      availableWidth={width}
      onToggleCollapsed={() => setExpanded((open) => !open)}
      onInspectOutput={onInspect}
      markdownPalette={palette}
    />
  )
}

export function AgentActivityDetail({
  row,
  source,
  width,
  scrollRef,
  suspended,
  onParent,
  onInspectTask,
  onInspectTool,
}: {
  row: ActivityRosterRow
  source: ActivitySnapshotState
  width: number
  scrollRef: Ref<ScrollBoxRenderable>
  suspended: boolean
  onParent?(): void
  onInspectTask?(): void
  onInspectTool(document: OutputDocument): void
}) {
  const theme = useTheme()
  const renderer = useRenderer()
  const detailRoot = useRef<BoxRenderable>(null)
  const previousFocus = useRef<Renderable | null>(null)
  useLayoutEffect(() => {
    if (suspended && detailRoot.current?.hasFocusedDescendant) {
      previousFocus.current = renderer.currentFocusedRenderable
      previousFocus.current?.blur()
    } else if (!suspended && previousFocus.current) {
      if (!previousFocus.current.isDestroyed) previousFocus.current.focus()
      previousFocus.current = null
    }
  }, [renderer, suspended])
  const timeline = useMemo(() => activityTimeline(row), [row])
  const status = activityStatus(row, source, theme)
  const scope = activityTargetKey(row.turnId, row.agentId)
  const inset = width >= 46 ? 2 : 1
  const contentWidth = Math.max(1, width - inset * 2 - 1)
  const task = row.task ? taskPreview(row.task, Math.min(PROSE_WIDTH, contentWidth)) : undefined
  const outcome = row.outcomeDetail && cleanActivityText(row.outcomeDetail.slice(0, 4096))
  const omission = [
    row.taskTruncated && 'Task capture is incomplete.',
    row.truncated && 'Some output was not captured.',
    row.toolsOmitted && 'Some tool calls were not captured.',
  ].filter(Boolean).join(' ')
  const fit = (text: string, cells = contentWidth) => sliceTextCells(text, 0, Math.max(0, cells))

  return (
    <box ref={detailRoot} flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
      <box flexDirection="column" paddingX={inset} flexShrink={0}>
        <text fg={theme.foreground} attributes={TextAttributes.BOLD} wrapMode="none">
          {fit(row.label)}
        </text>
        <text fg={theme.muted} wrapMode="word">
          <span fg={status.color}>{`${status.icon} ${status.label}`}</span>
          {` · ${activityRowFreshness(row, source)} · ${row.turnLabel ?? activityTurnLabel(row.turnId)}${row.background ? ' · Background' : ''}`}
        </text>
        {row.parent && (
          <Button focusable={false} onClick={onParent}>
            <text fg={theme.muted} wrapMode="none">
              <span fg={theme.primary}>P</span>{fit(` Parent  ${row.parent}`, contentWidth - 1)}
            </text>
          </Button>
        )}
      </box>
      <scrollbox ref={scrollRef} key={scope} flexBasis={0} flexGrow={1} minHeight={0} scrollX={false}
        horizontalScrollbarOptions={{ visible: false }}>
        <box flexDirection="column" paddingX={inset} gap={1}>
          {row.telemetry && (
            <box flexDirection="column">
              <text fg={theme.foreground} attributes={TextAttributes.BOLD}>Usage</text>
              {formatAgentTelemetryLines(row.telemetry).map((line) => (
                <text key={line} fg={theme.muted} wrapMode="word">{line}</text>
              ))}
            </box>
          )}
          {task?.text && (
            <box flexDirection="column">
              <box flexDirection="row" columnGap={2} flexWrap="wrap">
                <text fg={theme.foreground} attributes={TextAttributes.BOLD}>Task brief</text>
                <Button focusable={false} onClick={onInspectTask}>
                  <text fg={theme.muted} wrapMode="none"><span fg={theme.primary}>T</span> Full task</text>
                </Button>
              </box>
              <DetailProse text={task.text} width={contentWidth} />
              {task.partial && <text fg={theme.muted} wrapMode="word">Preview · T to read the full capture</text>}
            </box>
          )}
          {outcome && (
            <box flexDirection="column">
              <text fg={status.color} attributes={TextAttributes.BOLD}>Outcome</text>
              <DetailProse text={outcome} width={contentWidth} />
            </box>
          )}
          {omission && <text fg={theme.warning} wrapMode="word">{omission}</text>}
          <text fg={timeline.length ? theme.foreground : theme.muted} wrapMode="word">
            {timeline.length ? <><span attributes={TextAttributes.BOLD}>Activity</span><span fg={theme.muted}> · newest first</span></> : 'No activity captured yet'}
          </text>
          {timeline.slice(-TIMELINE_LIMIT).reverse().map((entry) => {
            if (entry.kind === 'prose') return <DetailProse key={entry.key} text={entry.text} width={contentWidth} />
            if (entry.kind === 'delegation') return (
              <text key={entry.key} fg={theme.muted} wrapMode="word">{entry.text} · {entry.status}</text>
            )
            const key = JSON.stringify([scope, entry.key])
            if (entry.kind === 'tool' && usesDetailToolRenderer(entry.tool)) return (
              <RegisteredToolRow key={entry.key} tool={entry.tool} id={key} scope={scope}
                width={contentWidth} onInspect={onInspectTool} />
            )
            return <CapturedToolRow key={entry.key} entry={entry} id={`tool:${key}`} width={contentWidth} onInspect={onInspectTool} />
          })}
          {timeline.length > TIMELINE_LIMIT && <text fg={theme.muted}>I Inspect for earlier captured output</text>}
        </box>
      </scrollbox>
    </box>
  )
}
