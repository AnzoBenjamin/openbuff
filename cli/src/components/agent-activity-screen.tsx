import { useKeyboard, useRenderer } from '@opentui/react'
import React, { Activity, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { documentForTool } from '../utils/output-catalog'
import { Button } from './button'
import {
  CoordinationPanel,
  type ActivityCoordination,
} from './coordination-panel'
import { MultilineInput } from './multiline-input'
import { OutputReaderScreen } from './output-reader-screen'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import {
  ACTIVITY_SNAPSHOT_LABEL,
  activityLine,
  activityRosterLabel,
  activityRowFreshness,
  activitySnapshotState,
  activityTargetKey,
  activityTimeline,
  activityTurnLabel,
  captureActivityOutput,
  isActivityTool,
  recentAgentText,
} from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { BoxRenderable, Renderable, ScrollBoxRenderable } from '@opentui/core'

import type { ActivityDraft, ActivityDrafts, ActivityGuidanceSettlement, ActivityRosterRow, ActivitySteeringReceipt } from '../utils/agent-activity'
import type { ActivityConnection } from '../hooks/use-served-activity'
import type { ToolContentBlock } from '../types/chat'
import type { InputValue } from '../types/store'

export type { ActivityDrafts } from '../utils/agent-activity'
const rowKey = ({ turnId, agentId }: ActivityRosterRow) =>
  activityTargetKey(turnId, agentId)
const MAX_RETAINED_DRAFTS = 32

const EMPTY_INPUT: InputValue = {
  text: '',
  cursorPosition: 0,
  lastEditDueToNav: false,
}

export function AgentActivityScreen({
  rows: suppliedRows,
  omittedActors,
  selectedKey: controlledSelection,
  onSelectionChange,
  detailOnOpen = false,
  onLoadEarlier,
  connection,
  activityAvailable,
  suspended = false,
  onRetry,
  onClose,
  onOpenCoordination,
  onOpenManagedWorkers,
  canSteer,
  onSteer,
  drafts,
  setDrafts,
  canRetainDraft,
  coordination,
}: {
  rows: readonly ActivityRosterRow[]
  omittedActors?: boolean
  selectedKey?: string | null
  onSelectionChange?(key: string | null): void
  detailOnOpen?: boolean
  onLoadEarlier?(): void
  connection?: ActivityConnection
  /** Set false for an unobserved source when no connection state is available. */
  activityAvailable?: boolean
  /** Keep this frame and its input state mounted without claiming events. */
  suspended?: boolean
  onRetry?(): void
  onClose(): void
  onOpenCoordination?(): void
  onOpenManagedWorkers?(): void
  canSteer(turnId: string, agentId?: string): boolean
  onSteer(
    turnId: string,
    agentId: string | undefined,
    text: string,
  ): ActivitySteeringReceipt
  drafts: ActivityDrafts
  setDrafts: React.Dispatch<React.SetStateAction<ActivityDrafts>>
  canRetainDraft?(): boolean
  coordination?: ActivityCoordination
}) {
  const theme = useTheme()
  const renderer = useRenderer()
  const { terminalHeight, terminalWidth } = useTerminalLayout()
  const wide = terminalWidth >= 100
  const [narrowDetail, setNarrowDetail] = useState(detailOnOpen)
  const timelineBox = useRef<ScrollBoxRenderable>(null)
  const showRoster = wide || !narrowDetail
  const showDetail = wide || narrowDetail
  const snapshot = activitySnapshotState(connection, activityAvailable)
  const source = (snapshot === 'no-snapshot' || snapshot === 'connecting') &&
    activityAvailable && suppliedRows.some(({ capturedOnly }) => capturedOnly)
    ? 'last-seen' : snapshot
  const rows = useMemo(() => source === 'live' || source === 'last-seen'
    ? suppliedRows.filter(({ turnId }) => turnId !== null) : [], [source, suppliedRows])
  const [localSelection, setLocalSelection] = useState<string | null>(null)
  const selection = onSelectionChange ? controlledSelection ?? null : localSelection
  const select = onSelectionChange ?? setLocalSelection
  const strideSelection = useRef(selection)
  useLayoutEffect(() => { strideSelection.current = selection }, [selection])
  const [editing, setEditing] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [inspection, setInspection] = useState<ReturnType<
    typeof captureActivityOutput
  > | null>(null)
  const readerRoot = useRef<BoxRenderable>(null)
  const readerFocus = useRef<Renderable | null>(null)
  useLayoutEffect(() => {
    if (!inspection) { readerFocus.current = null; return }
    if (suspended && readerRoot.current?.hasFocusedDescendant) {
      readerFocus.current = renderer.currentFocusedRenderable
      readerFocus.current?.blur()
    } else if (!suspended && readerFocus.current) {
      if (!readerFocus.current.isDestroyed) readerFocus.current.focus()
      readerFocus.current = null
    }
  }, [inspection, renderer, suspended])
  const showSessions = sessionsOpen && coordination !== undefined
  const canOpenCoordination = !!(onOpenCoordination || coordination)
  const submitting = useRef(new Set<string>())
  const lastRecovered = useRef<string | null>(null)
  const roster = useMemo(() => {
    const indexes = new Map<string, number>()
    const turns = new Map<string | null, number>()
    let activeCount = 0
    rows.forEach((item, index) => {
      indexes.set(rowKey(item), index)
      if (!turns.has(item.turnId)) turns.set(item.turnId, index)
      if (item.agentId !== undefined && (item.status === 'Running' || item.status === 'Starting')) activeCount++
    })
    return { indexes, turnStarts: [...turns.values()], activeCount }
  }, [rows])
  const selectedIndex = selection === null ? 0 : roster.indexes.get(selection) ?? -1
  const currentRow = () => {
    const key = strideSelection.current
    return rows[key === null ? 0 : roster.indexes.get(key) ?? -1]
  }
  const index = Math.max(0, selectedIndex)
  const row = rows[selectedIndex]
  const isEligible = (target?: ActivityRosterRow) =>
    source === 'live' && !!target?.steerable && target.turnId !== null && canSteer(target.turnId, target.agentId)
  const eligible = isEligible(row)
  const showRowDetail = wide && terminalHeight >= 26
  const listSize = wide
    ? Math.max(1, Math.floor((terminalHeight - 8) / (showRowDetail ? 2 : 1)))
    : Math.max(1, terminalHeight - (terminalWidth < 76 ? 12 : 10))
  const listStart = Math.max(
    0,
    Math.min(index - Math.floor(listSize / 2), rows.length - listSize),
  )
  const shown = rows.slice(listStart, listStart + listSize)
  const preview = useMemo(() => row ? recentAgentText(row) : '', [row])
  const timeline = useMemo(() => row && showDetail ? activityTimeline(row) : [], [row, showDetail])
  const pick = (key: string | null) => {
    if (suspended) return
    strideSelection.current = key
    select(key)
  }
  const selectedKey = row?.turnId != null ? rowKey(row) : null
  const selectedDraft = selectedKey === null ? undefined : drafts[selectedKey]
  const draft = editing === null ? undefined : drafts[editing]
  const queuedCount = Object.values(drafts).filter(
    (item) => item.phase === 'queued',
  ).length
  const draftIsOpen =
    !!draft && draft.phase !== 'queued' && draft.phase !== 'applied'

  const updateDraft = (
    key: string,
    update: (old: ActivityDraft | undefined) => ActivityDraft | undefined,
  ) => {
    setDrafts((previous) => {
      const entry = update(previous[key])
      if (entry === previous[key]) return previous
      const next = { ...previous }
      if (entry) next[key] = entry
      else delete next[key]
      return next
    })
  }

  const startSteering = () => {
    if (suspended) return
    setNotice('')
    const row = currentRow()
    if (!row || row.turnId === null) {
      if (strideSelection.current !== null) setNotice('Selected agent changed. Choose a target again.')
      return
    }
    const selectedKey = rowKey(row)
    const selectedDraft = drafts[selectedKey]
    const turnId = row.turnId
    pick(selectedKey)
    if (selectedDraft?.phase === 'queued') {
      setNotice('Guidance is already queued for this agent.')
      return
    }
    if (selectedDraft?.input.text) {
      setEditing(selectedKey)
      return
    }
    if (!isEligible(row)) {
      setNotice('Live steering is unavailable for this agent.')
      return
    }
    if (canRetainDraft && !canRetainDraft()) {
      setNotice('Too many sessions have retained guidance drafts. Clear one first.')
      return
    }
    const keys = Object.keys(drafts)
    if (!selectedDraft && keys.length >= MAX_RETAINED_DRAFTS) {
      const evict = keys.find(
        (key) => drafts[key]?.phase === 'applied' || !drafts[key]?.input.text,
      )
      if (!evict) {
        setNotice(
          'Too many retained drafts. Use D to recover and clear one first.',
        )
        return
      }
      updateDraft(evict, () => undefined)
    }
    updateDraft(selectedKey, () => ({
      turnId,
      turnLabel: row.turnLabel,
      agentId: row.agentId,
      label: row.label,
      input: EMPTY_INPUT,
      phase: 'draft',
    }))
    setEditing(selectedKey)
  }

  const recoverDraft = () => {
    const pending = Object.keys(drafts).filter(
      (key) => drafts[key]?.input.text && drafts[key]?.phase !== 'queued',
    )
    if (pending.length === 0) {
      setNotice('No guidance drafts to recover.')
      return
    }
    const previous = lastRecovered.current
    const key =
      pending[
        (previous === null ? 0 : pending.indexOf(previous) + 1) % pending.length
      ]!
    lastRecovered.current = key
    setNotice('')
    setEditing(key)
  }

  const submit = (input?: InputValue) => {
    if (
      suspended ||
      !draftIsOpen ||
      !draft ||
      editing === null ||
      submitting.current.has(editing)
    )
      return
    const key = editing
    const latest = input ?? draft.input
    if (!latest.text.trim()) return
    if (!isEligible(rows[roster.indexes.get(key) ?? -1])) {
      setNotice('This target is no longer steerable. Your draft is kept.')
      return
    }
    const result = onSteer(draft.turnId, draft.agentId, latest.text)
    if (result.status === 'rejected') {
      setNotice(
        result.reason === 'unavailable'
          ? 'This target is no longer steerable. Your draft is kept.'
          : result.reason === 'full'
            ? 'Inbox full. Your draft is kept.'
            : 'Guidance must be non-empty and at most 4096 characters.',
      )
      return
    }
    submitting.current.add(key)
    setNotice('')
    setEditing(null)
    updateDraft(key, () => ({
      ...draft,
      input: latest,
      phase: 'queued',
      receiptId: result.id,
    }))
    const settleDraft = (settled: ActivityGuidanceSettlement) => {
      submitting.current.delete(key)
      updateDraft(key, (current) =>
        current?.receiptId === result.id
          ? {
              ...current,
              phase: settled,
              input: settled === 'applied' ? EMPTY_INPUT : current.input,
            }
          : current,
      )
    }
    void result.settled.then(settleDraft, () => settleDraft('not-delivered'))
  }

  const openInspection = (section: 'output' | 'task' | 'thinking' = 'output') => {
    if (suspended) return
    const row = currentRow()
    if (!row || row.turnId === null) {
      if (strideSelection.current !== null) setNotice('Selected agent changed. Choose a target again.')
      return
    }
    pick(rowKey(row))
    setInspection(captureActivityOutput(row.turnId, row, section, source))
  }

  const openCoordination = () => {
    if (suspended) return
    if (onOpenCoordination) onOpenCoordination()
    else if (coordination) setSessionsOpen(true)
  }

  const move = (offset: number) => {
    const key = strideSelection.current
    const from = key === null ? 0 : roster.indexes.get(key) ?? -1
    const next = rows[from < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, from + offset))]
    if (next) pick(rowKey(next))
    setNotice('')
  }
  const jumpTurn = (direction: number) => {
    const key = strideSelection.current
    const from = key === null ? 0 : roster.indexes.get(key) ?? -1
    const current = roster.turnStarts.findLastIndex((start) => start <= from)
    const offset = roster.turnStarts[Math.max(0, Math.min(roster.turnStarts.length - 1, current + direction))]
    if (offset !== undefined) pick(rowKey(rows[offset]!))
    setNotice('')
  }
  const jumpParent = () => {
    if (suspended) return
    const row = currentRow()
    if (row?.parentKey && roster.indexes.has(row.parentKey)) {
      pick(row.parentKey)
      setNotice('')
    } else if (row?.agentId !== undefined) setNotice('Parent is not captured for this turn.')
  }

  useKeyboard((key) => {
    if (
      suspended ||
      key.defaultPrevented ||
      inspection ||
      showSessions ||
      draftIsOpen ||
      key.ctrl ||
      key.meta ||
      key.option
    )
      return
    if (key.name === 'escape' || key.name === 'f8') {
      key.preventDefault()
      if (key.name === 'escape' && !wide && narrowDetail) setNarrowDetail(false)
      else onClose()
    } else if (key.name === 'tab' && !wide) {
      key.preventDefault()
      setNarrowDetail((show) => !show)
    } else if (key.name === 'h' && !key.shift && onLoadEarlier) {
      key.preventDefault()
      onLoadEarlier()
    } else if (key.name === 'j' || key.name === 'k') {
      key.preventDefault()
      timelineBox.current?.scrollBy(key.name === 'j' ? 1 : -1)
    } else if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      key.preventDefault()
      const direction = key.name === 'up' || key.name === 'pageup' ? -1 : 1
      if (!wide && narrowDetail) {
        const box = timelineBox.current
        box?.scrollBy(direction * (key.name.startsWith('page') ? Math.max(1, box.viewport.height - 1) : 1))
      } else move(direction * (key.name.startsWith('page') ? listSize : 1))
    } else if (key.name === 'left' || key.name === 'right') {
      key.preventDefault()
      jumpTurn(key.name === 'left' ? -1 : 1)
    } else if (key.name === 'p' && !key.shift) {
      key.preventDefault()
      jumpParent()
    } else if (key.name === 'r' && !key.shift && connection?.status === 'disconnected' && onRetry) {
      key.preventDefault()
      onRetry()
    } else if (key.name === 'l' && !key.shift) {
      key.preventDefault()
      pick(null)
      setNotice('')
    } else if (key.name === 'd' && !key.shift) {
      key.preventDefault()
      recoverDraft()
    } else if (key.name === 's' && !key.shift) {
      key.preventDefault()
      startSteering()
    } else if (key.name === 'return' || (key.name === 'i' && !key.shift)) {
      key.preventDefault()
      if (key.name === 'return' && !wide && !narrowDetail && currentRow()) setNarrowDetail(true)
      else openInspection()
    } else if ((key.name === 't' || key.name === 'y') && !key.shift) {
      key.preventDefault()
      openInspection(key.name === 't' ? 'task' : 'thinking')
    } else if (key.name === 'c' && !key.shift && canOpenCoordination) {
      key.preventDefault()
      openCoordination()
    } else if (key.name === 'm' && !key.shift && onOpenManagedWorkers) {
      key.preventDefault()
      onOpenManagedWorkers()
    }
  })

  if (inspection) {
    return (
      <box ref={readerRoot} visible={!suspended} width="100%" height="100%" flexDirection="column">
        {/* The reader has its own global keys and inputs. Disconnect its effects
            without discarding its current mode, search input, or document anchor. */}
        <Activity mode={suspended ? 'hidden' : 'visible'}>
          <OutputReaderScreen {...inspection} onClose={() => setInspection(null)} />
        </Activity>
      </box>
    )
  }
  if (showSessions && coordination) {
    return (
      <CoordinationPanel
        coordination={coordination}
        rows={rows}
        connection={connection}
        activityAvailable={activityAvailable}
        suspended={suspended}
        onClose={() => setSessionsOpen(false)}
      />
    )
  }

  const changeDraft = (input: InputValue) => {
    if (!suspended && editing !== null)
      updateDraft(editing, (previous) =>
        previous ? { ...previous, input } : previous,
      )
  }
  const draftStatus =
    selectedDraft?.phase === 'queued'
      ? `Queued for ${selectedDraft.label} · next model step`
      : selectedDraft?.phase === 'applied'
        ? `Added guidance to ${selectedDraft.label}'s context`
        : selectedDraft?.phase === 'full'
          ? `Inbox full for ${selectedDraft.label} · S to recover draft`
          : selectedDraft?.phase === 'unavailable'
            ? `${selectedDraft.label} is unavailable · S to recover draft`
            : selectedDraft?.phase === 'not-delivered'
              ? `Not delivered to ${selectedDraft.label} · S to recover draft`
              : selectedDraft?.input.text
                ? `Draft for ${selectedDraft.label} · S to resume`
                : ''
  const transportNotice = connection?.status === 'disconnected' ? [
    'Disconnected',
    connection.lastSeen === undefined ? '' : new Date(connection.lastSeen).toLocaleTimeString(),
    connection.retrying ? 'retrying' : onRetry ? 'R retry' : '',
  ].filter(Boolean).join(' · ') : ''
  const draftTarget = editing === null ? undefined : rows[roster.indexes.get(editing) ?? -1]
  const extraActionRow = terminalWidth < 76 && canOpenCoordination && !!onOpenManagedWorkers
  const fit = (text: string, width = terminalWidth - 2) => sliceTextCells(text, 0, Math.max(1, width))
  const action = (label: string, run: (() => void) | undefined, enabled = !!run) => (
    <Button onClick={!suspended && enabled ? run : undefined} focusable={false} flexShrink={0}>
      <text fg={enabled ? theme.primary : theme.muted} wrapMode="none">{fit(label)}</text>
    </Button>
  )
  const headerStatus = source === 'live'
    ? rows.length === 0 ? omittedActors ? 'No actors captured' : 'Idle' : `${roster.activeCount} ${queuedCount ? 'active' : 'workers active'}`
    : ACTIVITY_SNAPSHOT_LABEL[source]
  const managedLabel = "M This Lead's workers"
  const rosterWidth = wide ? Math.min(48, Math.floor(terminalWidth * 0.39)) : terminalWidth - 2
  const detailWidth = terminalWidth - (wide ? rosterWidth + 4 : 2)
  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      paddingLeft={1}
      paddingRight={1}
      visible={!suspended}
      backgroundColor={theme.background ?? 'transparent'}
    >
      <text fg={theme.primary} wrapMode="none" flexShrink={0}>
        {fit(`Agents · ${headerStatus}${queuedCount ? ` · ${queuedCount} guidance queued` : ''}`)}
      </text>
      <text fg={theme.muted} wrapMode="none" flexShrink={0}>
        {fit(draftIsOpen
          ? 'Enter send · Shift+Enter new line · Esc keep draft'
          : wide ? '↑↓ select · I inspect · J/K scroll activity · S steer · Esc back'
            : narrowDetail ? '↑↓ scroll · I inspect · Tab agents · S steer · Esc back'
              : '↑↓ select · Enter activity · S steer · D drafts · Esc back')}
      </text>
      {transportNotice && <text fg={theme.muted} wrapMode="none">{transportNotice}</text>}
      {!draftIsOpen && (
        <>
          <text fg={theme.muted} wrapMode="none">{fit('← newer · older → · P parent · L latest · D drafts')}</text>
          <box flexDirection="row" gap={2} flexShrink={0}>
            {action('I Inspect', () => openInspection(), !!row)}
            {onLoadEarlier && action('H Earlier', onLoadEarlier)}
            {action('T Task', () => openInspection('task'), !!row)}
            {action('Y Thinking', () => openInspection('thinking'), !!row)}
            {canOpenCoordination && action('C Coordination', openCoordination)}
            {onOpenManagedWorkers && !extraActionRow && action(managedLabel, onOpenManagedWorkers)}
          </box>
          {extraActionRow && action(managedLabel, onOpenManagedWorkers)}
        </>
      )}
      {draftIsOpen && draft ? (
        <box flexDirection="column">
          <text fg={theme.primary} wrapMode="none">
            {fit(`Guidance → ${draft.label}`)}
          </text>
          <text fg={theme.muted} wrapMode="none">
            {fit(`${draft.turnLabel ?? activityTurnLabel(draft.turnId)} · ${draftTarget
              ? `${activityRowFreshness(draftTarget, source)} · ${draftTarget.status}`
              : source === 'live' ? 'Target unavailable' : ACTIVITY_SNAPSHOT_LABEL[source]}`)}
          </text>
          {!isEligible(draftTarget) && (
            <text fg={theme.muted} wrapMode="none">
              Target not steerable. Your draft is kept.
            </text>
          )}
          <MultilineInput
            value={draft.input.text}
            cursorPosition={draft.input.cursorPosition}
            focused={!suspended}
            pasteEnabled={!suspended}
            isInputActive={() => !suspended && editing !== null && !submitting.current.has(editing)}
            onChange={changeDraft}
            onSubmit={submit}
            onPaste={createTextPasteHandler(
              draft.input.text,
              draft.input.cursorPosition,
              changeDraft,
            )}
            placeholder="Guide this agent at its next step…"
            onKeyIntercept={(key) => {
              if (key.name !== 'escape') return false
              if (!draft.input.text && editing !== null)
                updateDraft(editing, () => undefined)
              setEditing(null)
              setNotice('')
              return true
            }}
          />
        </box>
      ) : (
        <box
          flexDirection={wide ? 'row' : 'column'}
          flexGrow={1}
          minHeight={0}
          gap={1}
        >
          {showRoster && (
            <box flexDirection="column" width={rosterWidth} flexShrink={0} minHeight={0}
              backgroundColor={theme.surface} paddingX={1}>
              {shown.map((item) => {
                const selected = item === row
                const turn = item.turnId === rows[0]?.turnId ? 'Current turn' : item.turnLabel ?? activityTurnLabel(item.turnId)
                const name = item.agentId === undefined ? `${turn} · ${item.label}` : item.label
                const status = source === 'last-seen' && item.status === 'Running' ? 'Last seen running' : item.status
                const statusLabel = item.background ? `${status} · background` : status
                const indent = ' '.repeat(Math.min(item.depth ?? 0, 3) * 2)
                const latestAction = item.tools?.at(-1)?.name ??
                  item.blocks.findLast((block): block is ToolContentBlock => isActivityTool(block, item))?.toolName
                const detail = [latestAction?.replaceAll('_', ' '), item.task && activityLine(item.task, 120)].filter(Boolean).join(' · ')
                const statusColor = status === 'Failed' ? theme.error : status === 'Complete' ? theme.success : theme.muted
                return (
                  <Button key={rowKey(item)} focusable={false} flexDirection="column"
                    onClick={suspended ? undefined : () => {
                      pick(rowKey(item))
                      setNotice('')
                      if (!wide) setNarrowDetail(true)
                    }}>
                    <text fg={selected ? theme.primary : theme.foreground} wrapMode="none"
                      bg={selected ? theme.surfaceHover : theme.surface}>
                      {selected ? '› ' : '  '}{indent}
                      {activityRosterLabel(name, Math.max(8, rosterWidth - indent.length - statusLabel.length - 8))}
                      <span fg={statusColor}>{` · ${statusLabel}`}</span>
                    </text>
                    {showRowDetail && detail && <text fg={theme.muted} wrapMode="none">{fit(`  ${indent}${detail}`, rosterWidth - 2)}</text>}
                  </Button>
                )
              })}
              {rows.length > listSize && <text fg={theme.muted}>{index + 1} of {rows.length} actors</text>}
              {!wide && row && (
                <box flexShrink={0} flexDirection="column">
                  {row.turnId !== rows[0]?.turnId && <text fg={theme.muted} wrapMode="none">{fit(`${row.turnLabel ?? activityTurnLabel(row.turnId)} · earlier turn`, rosterWidth - 2)}</text>}
                  {row.task && <text fg={theme.muted} wrapMode="none">{fit(activityLine(row.task, 240), rosterWidth - 2)}</text>}
                  {preview && <text fg={theme.muted} wrapMode="none">{fit(activityLine(preview, 240), rosterWidth - 2)}</text>}
                </box>
              )}
            </box>
          )}
          {showDetail && row && (
            <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
              <text fg={theme.primary} wrapMode="none" flexShrink={0}>{fit(row.label, detailWidth)}</text>
              <text fg={theme.muted} wrapMode="none" flexShrink={0}>
                {fit(`${row.turnLabel ?? activityTurnLabel(row.turnId)} · ${activityRowFreshness(row, source)} · ${row.status}${row.background ? ' · background' : ''}${row.turnId !== rows[0]?.turnId ? ' · earlier turn' : ''}`, detailWidth)}
              </text>
              {row.parent && (
                <text fg={theme.muted} wrapMode="none" flexShrink={0} onMouseDown={suspended ? undefined : jumpParent}>
                  {fit(`Parent  ${row.parent}`, detailWidth)}
                </text>
              )}
              {row.task && <text fg={theme.foreground} wrapMode="none" flexShrink={0}>{fit(`Task  ${activityLine(row.task, 240)}`, detailWidth)}</text>}
              <text fg={theme.secondary} wrapMode="none" flexShrink={0}>
                {timeline.length ? 'Activity · newest first' : 'No activity captured yet'}
              </text>
              <scrollbox ref={timelineBox} key={rowKey(row)} flexGrow={1} minHeight={0} scrollX={false}
                horizontalScrollbarOptions={{ visible: false }}>
                <box flexDirection="column" gap={1} paddingRight={1}>
                  {timeline.slice(-80).reverse().map((entry) => {
                    const firstLine = entry.tool ? `${entry.text}${entry.status ? ` · ${entry.status}` : ''}` : entry.text
                    const openTool = () => {
                      if (suspended || !entry.tool || row.turnId === null) return
                      const capture = captureActivityOutput(row.turnId, row, 'output', source)
                      setInspection({ ...capture, initialDocument: documentForTool(entry.tool) })
                    }
                    return entry.tool ? (
                      <Button key={entry.key} focusable={false} onClick={openTool}>
                        <text fg={theme.link} wrapMode="word">{`${firstLine} ↗`}</text>
                      </Button>
                    ) : <text key={entry.key} fg={entry.status ? theme.muted : theme.foreground} wrapMode="word">
                      {entry.status ? `${firstLine} · ${entry.status}` : firstLine}
                    </text>
                  })}
                  {timeline.length > 80 && <text fg={theme.muted}>I Inspect for earlier captured output</text>}
                  {(row.truncated || row.toolsOmitted) && <text fg={theme.muted}>Some output was unavailable or limited.</text>}
                </box>
              </scrollbox>
              {eligible && action(`S Steer ${row.label}`, startSteering)}
            </box>
          )}
          {!row && (
            <text fg={theme.muted} wrapMode="none">
              {selection !== null ? 'Selected agent changed. Its activity may be unavailable.' :
                source === 'live' ? 'No turns or workers captured in this chat.' : ACTIVITY_SNAPSHOT_LABEL[source]}
            </text>
          )}
        </box>
      )}
      {(notice || draftStatus || omittedActors) && (
        <text fg={theme.muted} wrapMode="none">
          {fit(notice || draftStatus || 'Some history or actors were omitted from this capture.')}
        </text>
      )}
    </box>
  )
}
