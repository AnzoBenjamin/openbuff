import { TextAttributes } from '@opentui/core'
import { useKeyboard, useRenderer } from '@opentui/react'
import React, { Activity, useLayoutEffect, useMemo, useRef, useState } from 'react'

import { AgentActivityDetail } from './agent-activity-detail'
import { activityStatus, AgentRunRoster, AGENT_RUN_CARD_HEIGHT } from './agent-run-roster'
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
  activityRowFreshness,
  activitySnapshotState,
  activityTargetKey,
  activityTurnLabel,
  activityWorkerSummary,
  captureActivityOutput,
} from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { BoxRenderable, Renderable, ScrollBoxRenderable } from '@opentui/core'

import type { ActivityDraft, ActivityDrafts, ActivityGuidanceSettlement, ActivityRosterRow, ActivitySteeringReceipt } from '../utils/agent-activity'
import type { ActivityConnection } from '../hooks/use-served-activity'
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
  const rosterBox = useRef<ScrollBoxRenderable>(null)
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
    rows.forEach((item, index) => {
      indexes.set(rowKey(item), index)
      if (!turns.has(item.turnId)) turns.set(item.turnId, index)
    })
    return { indexes, turnStarts: [...turns.values()], summary: activityWorkerSummary(rows.filter(({ capturedOnly }) => !capturedOnly)) }
  }, [rows])
  const selectedIndex = selection === null ? 0 : roster.indexes.get(selection) ?? -1
  const currentRow = () => {
    const key = strideSelection.current
    return rows[key === null ? 0 : roster.indexes.get(key) ?? -1]
  }
  const row = rows[selectedIndex]
  const isEligible = (target?: ActivityRosterRow) =>
    source === 'live' && !!target?.steerable && target.turnId !== null && canSteer(target.turnId, target.agentId)
  const eligible = isEligible(row)
  const rosterWidth = wide ? Math.min(100, Math.floor(terminalWidth * 0.54)) : Math.max(1, terminalWidth - 2)
  const rosterColumns = rosterWidth >= 77 ? 2 : 1
  const detailWidth = terminalWidth - (wide ? rosterWidth + 3 : 2)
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

  const goBack = () => {
    if (!wide && narrowDetail) setNarrowDetail(false)
    else onClose()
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
      if (key.name === 'escape') goBack()
      else onClose()
    } else if (key.name === 'tab' && !wide) {
      key.preventDefault()
      setNarrowDetail((show) => !show)
    } else if (key.name === 'h' && !key.shift && onLoadEarlier) {
      key.preventDefault()
      onLoadEarlier()
    } else if (key.name === 'j' || key.name === 'k') {
      key.preventDefault()
      const direction = key.name === 'j' ? 1 : -1
      if (showDetail && row) timelineBox.current?.scrollBy(direction)
      else move(direction)
    } else if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      key.preventDefault()
      const direction = key.name === 'up' || key.name === 'pageup' ? -1 : 1
      if (!wide && narrowDetail) {
        const box = timelineBox.current
        box?.scrollBy(direction * (key.name.startsWith('page') ? Math.max(1, box.viewport.height - 1) : 1))
      } else {
        const page = Math.max(1, Math.floor((rosterBox.current?.viewport.height ?? 0) / AGENT_RUN_CARD_HEIGHT))
        move(direction * (key.name.startsWith('page') ? page * rosterColumns : 1))
      }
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
    connection.retrying ? 'retrying' : '',
  ].filter(Boolean).join(' · ') : ''
  const draftTarget = editing === null ? undefined : rows[roster.indexes.get(editing) ?? -1]
  const fit = (text: string, width = terminalWidth - 2) => sliceTextCells(text, 0, Math.max(1, width))
  const action = (key: string, label: string, run: () => void) => (
    <Button onClick={suspended ? undefined : run} focusable={false} flexShrink={0}>
      <text fg={theme.foreground} wrapMode="none"><span fg={theme.primary}>{key}</span>{` ${label}`}</text>
    </Button>
  )
  const headerStatus = source === 'live'
    ? rows.length === 0 ? omittedActors ? 'No actors captured' : 'Idle'
      : roster.summary === 'none captured' ? activityStatus(rows[0]!, source, theme).label : roster.summary
    : ACTIVITY_SNAPSHOT_LABEL[source]
  const selectCard = (key: string) => {
    pick(key)
    setNotice('')
    if (!wide) setNarrowDetail(true)
  }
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
      <box backgroundColor={theme.surface} paddingX={1} flexDirection="row" justifyContent="space-between" gap={1} flexShrink={0}>
        <text fg={theme.muted} wrapMode="none" minWidth={0}>
          <span fg={theme.primary} attributes={TextAttributes.BOLD}>Agents</span>
          {` · ${headerStatus}${queuedCount ? ` · ${queuedCount} guidance queued` : ''}`}
        </text>
        {!draftIsOpen && action('Esc', !wide && narrowDetail ? 'Runs' : 'Back', goBack)}
      </box>
      {transportNotice && <text fg={theme.warning} wrapMode="none" flexShrink={0}>{fit(transportNotice)}</text>}
      {!draftIsOpen && (
        <box flexDirection="row" flexWrap="wrap" columnGap={2} paddingX={1} flexShrink={0}>
          {row && action('I', 'Inspect', () => openInspection())}
          {!showDetail && row?.task && action('T', 'Task', () => openInspection('task'))}
          {row?.thinking && action('Y', 'Thinking', () => openInspection('thinking'))}
          {(eligible || selectedDraft?.input.text) && action('S', 'Steer', startSteering)}
          {onLoadEarlier && action('H', 'Earlier', onLoadEarlier)}
          {connection?.status === 'disconnected' && !connection.retrying && onRetry && action('R', 'Retry', onRetry)}
          {canOpenCoordination && action('C', 'Sessions & inbox', openCoordination)}
          {onOpenManagedWorkers && action('M', "This Lead's workers", onOpenManagedWorkers)}
        </box>
      )}
      {draftIsOpen && draft ? (
        <box flexDirection="column" gap={1} paddingX={1} paddingTop={1}>
          <text fg={theme.primary} attributes={TextAttributes.BOLD} wrapMode="none">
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
          flexBasis={0}
          flexGrow={1}
          minHeight={0}
          overflow="hidden"
          gap={1}
          marginTop={terminalHeight >= 24 ? 1 : 0}
        >
          {showRoster && rows.length > 0 && (
            <AgentRunRoster
              rows={rows}
              turnStarts={roster.turnStarts}
              selectedIndex={selectedIndex}
              source={source}
              width={rosterWidth}
              columns={rosterColumns}
              scrollRef={rosterBox}
              onSelect={suspended ? undefined : selectCard}
            />
          )}
          {showDetail && row && (
            <AgentActivityDetail
              key={rowKey(row)}
              row={row}
              source={source}
              width={detailWidth}
              scrollRef={timelineBox}
              suspended={suspended}
              onParent={suspended ? undefined : jumpParent}
              onInspectTask={suspended ? undefined : () => openInspection('task')}
              onInspectTool={(initialDocument) => {
                const target = currentRow()
                if (suspended || !target || target.turnId === null || rowKey(target) !== rowKey(row)) return
                pick(rowKey(target))
                const capture = captureActivityOutput(target.turnId, target, 'output', source)
                setInspection({ ...capture, initialDocument })
              }}
            />
          )}
          {!row && (
            <box backgroundColor={theme.surface} flexDirection="column" paddingX={1} paddingY={1} flexGrow={1} alignSelf="flex-start">
              <text fg={theme.foreground} wrapMode="word">
                {selection !== null ? 'Selected agent changed. Its activity may be unavailable.' :
                  source === 'live' ? 'No turns or workers captured in this chat.' : ACTIVITY_SNAPSHOT_LABEL[source]}
              </text>
              {selection !== null && action('L', 'Latest', () => pick(null))}
            </box>
          )}
        </box>
      )}
      {(notice || draftStatus || omittedActors) && (
        <text fg={theme.warning} wrapMode="none" flexShrink={0}>
          {fit(notice || draftStatus || 'Some history or actors were omitted from this capture.')}
        </text>
      )}
      <box backgroundColor={theme.surface} paddingX={1} flexDirection="column" flexShrink={0}>
        <text fg={theme.muted} wrapMode="none">
          {fit(draftIsOpen ? 'Enter send · Shift+Enter new line · Esc keep draft'
            : wide ? '↑↓ select · J/K scroll activity · ← newer / older → · L latest · D drafts'
              : narrowDetail ? '↑↓ scroll · Tab runs · P parent · D drafts'
                : '↑↓ select · Enter open · ←→ turns · L latest · D drafts', terminalWidth - 4)}
        </text>
      </box>
    </box>
  )
}
