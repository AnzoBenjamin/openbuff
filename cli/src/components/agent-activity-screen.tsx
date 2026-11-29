import { useKeyboard } from '@opentui/react'
import React, { useMemo, useRef, useState } from 'react'

import {
  CoordinationPanel,
  type ActivityCoordination,
} from './coordination-panel'
import { MultilineInput } from './multiline-input'
import { OutputReaderScreen } from './output-reader-screen'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import {
  activityLine,
  activityRosterLabel,
  activityTargetKey,
  activityTurnLabel,
  captureActivityOutput,
  isActivityTool,
  recentAgentText,
} from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'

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
  rows,
  omittedActors,
  selectedKey: controlledSelection,
  onSelectionChange,
  connection,
  onRetry,
  onClose,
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
  connection?: ActivityConnection
  onRetry?(): void
  onClose(): void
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
  const { terminalHeight, terminalWidth } = useTerminalLayout()
  const wide = terminalWidth >= 100
  const [localSelection, setLocalSelection] = useState<string | null>(null)
  const selection = onSelectionChange ? controlledSelection ?? null : localSelection
  const select = onSelectionChange ?? setLocalSelection
  const strideSelection = useRef(selection)
  strideSelection.current = selection
  const [editing, setEditing] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [inspection, setInspection] = useState<ReturnType<
    typeof captureActivityOutput
  > | null>(null)
  const showSessions = sessionsOpen && coordination !== undefined
  const submitting = useRef(new Set<string>())
  const lastRecovered = useRef<string | null>(null)
  const roster = useMemo(() => {
    const indexes = new Map<string, number>()
    const turns = new Map<string | null, number>()
    let activeCount = 0
    rows.forEach((item, index) => {
      indexes.set(rowKey(item), index)
      if (!turns.has(item.turnId)) turns.set(item.turnId, index)
      if (item.status === 'Running' || item.status === 'Starting') activeCount++
    })
    return { indexes, turnStarts: [...turns.values()], activeCount }
  }, [rows])
  const selectedIndex = selection === null ? 0 : roster.indexes.get(selection) ?? -1
  const selectionLost = selectedIndex < 0
  const index = Math.max(0, selectedIndex)
  const row = rows[selectedIndex]
  const eligible =
    !!row?.steerable && row.turnId !== null && canSteer(row.turnId, row.agentId)
  const listSize = wide
    ? Math.max(2, terminalHeight - 8)
    : Math.max(2, Math.min(6, Math.floor(terminalHeight / 3)))
  const listStart = Math.max(
    0,
    Math.min(index - Math.floor(listSize / 2), rows.length - listSize),
  )
  const shown = rows.slice(listStart, listStart + listSize)
  const preview = useMemo(() => row ? recentAgentText(row) : '', [row])
  const lastTool = row?.tools?.at(-1)?.name ?? row?.blocks.findLast((block) => isActivityTool(block, row))?.toolName
  const pick = (key: string | null) => {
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
    setNotice('')
    if (selectionLost || strideSelection.current !== selection) {
      setNotice('Selected agent changed. Choose a target again.')
      return
    }
    if (!row || row.turnId === null || selectedKey === null) return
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
    if (!eligible) {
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
      !draftIsOpen ||
      !draft ||
      editing === null ||
      submitting.current.has(editing)
    )
      return
    const key = editing
    const latest = input ?? draft.input
    if (!latest.text.trim()) return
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
    if (selectionLost || strideSelection.current !== selection) {
      setNotice('Selected agent changed. Choose a target again.')
      return
    }
    if (!row) return
    pick(rowKey(row))
    setInspection(captureActivityOutput(row.turnId ?? 'idle', row, section))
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
    if (row?.parentKey && roster.indexes.has(row.parentKey)) {
      pick(row.parentKey)
      setNotice('')
    } else if (row?.agentId !== undefined) setNotice('Parent is not captured for this turn.')
  }

  useKeyboard((key) => {
    if (
      key.defaultPrevented ||
      inspection ||
      showSessions ||
      draftIsOpen ||
      key.ctrl ||
      key.meta
    )
      return
    if (key.name === 'escape' || key.name === 'f8') {
      key.preventDefault()
      onClose()
    } else if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      key.preventDefault()
      const direction = key.name === 'up' || key.name === 'pageup' ? -1 : 1
      move(direction * (key.name.startsWith('page') ? listSize : 1))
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
    } else if (key.name === 'i' && !key.shift) {
      key.preventDefault()
      openInspection()
    } else if ((key.name === 't' || key.name === 'y') && !key.shift) {
      key.preventDefault()
      openInspection(key.name === 't' ? 'task' : 'thinking')
    } else if (key.name === 'c' && !key.shift && coordination) {
      key.preventDefault()
      setSessionsOpen(true)
    }
  })

  if (inspection) {
    return (
      <OutputReaderScreen {...inspection} onClose={() => setInspection(null)} />
    )
  }
  if (showSessions && coordination) {
    return (
      <CoordinationPanel
        key={coordination.snapshot?.id}
        coordination={coordination}
        rows={rows}
        onClose={() => setSessionsOpen(false)}
      />
    )
  }

  const changeDraft = (input: InputValue) => {
    if (editing !== null)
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
  const transportNotice = connection?.status === 'connecting' ? 'Connecting to Activity…'
    : connection?.status === 'disconnected' ? [
      'Disconnected',
      connection.lastSeen === undefined ? 'no snapshot' : `last seen ${new Date(connection.lastSeen).toLocaleTimeString()}`,
      connection.retrying ? 'retrying' : 'R retry',
    ].join(' · ') : ''
  const detailRows =
    2 +
    Number(Boolean(row?.parent)) +
    Number(Boolean(row?.task)) +
    Number(Boolean(lastTool)) +
    Number(eligible)
  const listRows = wide ? 0 : shown.length + Number(rows.length > listSize) + 1
  const previewRows = Math.max(
    0,
    Math.min(
      16,
      terminalHeight -
        5 -
        Number(Boolean(transportNotice)) -
        listRows -
        detailRows -
        Number(Boolean(notice || draftStatus)),
    ),
  )

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={theme.background ?? 'transparent'}
    >
      <text fg={theme.primary} wrapMode="none">
        Agent activity · {roster.activeCount} active
        {omittedActors ? ' · some history/actors omitted' : ''}
        {queuedCount > 0 ? ` · ${queuedCount} guidance queued` : ''}
      </text>
      <text fg={theme.muted} wrapMode="none">
        {draftIsOpen
          ? 'Enter send · Shift+Enter new line · Esc keep draft'
          : '↑↓ select · S steer · D drafts · L latest · Esc back'}
      </text>
      {transportNotice && <text fg={theme.muted} wrapMode="none">{transportNotice}</text>}
      {!draftIsOpen && (
        <text fg={theme.muted} wrapMode="none">← newer · older → · P parent · PgUp/PgDn</text>
      )}
      {!draftIsOpen && (
        <box flexDirection="row" gap={2}>
          <text fg={theme.primary} wrapMode="none" onMouseDown={() => openInspection()}>
            I Inspect
          </text>
          <text fg={row?.task ? theme.primary : theme.muted} wrapMode="none" onMouseDown={() => openInspection('task')}>
            T Task
          </text>
          <text fg={row?.thinking ? theme.primary : theme.muted} wrapMode="none" onMouseDown={() => openInspection('thinking')}>
            Y Thinking
          </text>
          {coordination && (
            <text
              fg={theme.primary}
              wrapMode="none"
              onMouseDown={() => setSessionsOpen(true)}
            >
              C Sessions + inbox
            </text>
          )}
        </box>
      )}
      {draftIsOpen && draft ? (
        <box flexDirection="column">
          <text fg={theme.primary} wrapMode="none">
            Guidance → {draft.label}
          </text>
          {!canSteer(draft.turnId, draft.agentId) && (
            <text fg={theme.muted} wrapMode="none">
              Target is no longer steerable. You can recover the text here.
            </text>
          )}
          <MultilineInput
            value={draft.input.text}
            cursorPosition={draft.input.cursorPosition}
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
          <box flexDirection="column" width={wide ? 38 : '100%'} flexShrink={0}>
            {shown.map((item) => (
              <text
                key={rowKey(item)}
                fg={item === row ? theme.primary : theme.foreground}
                wrapMode="none"
                onMouseDown={() => {
                  pick(rowKey(item))
                  setNotice('')
                }}
              >
                {item === row ? '›' : ' '}
                {' '.repeat(Math.min(item.depth ?? 0, 3) * 2)}{' '}
                {activityRosterLabel(
                  item.agentId === undefined && item.turnId !== null
                    ? `${item.turnLabel ?? activityTurnLabel(item.turnId)} · ${item.label}`
                    : item.label,
                  wide ? 22 : Math.max(12, terminalWidth - 32),
                )}{' '}
                · {item.status}
              </text>
            ))}
            {rows.length > listSize && (
              <text fg={theme.muted}>
                {index + 1} of {rows.length} agents
              </text>
            )}
          </box>
          {row ? (
            <box flexDirection="column" flexGrow={1} minWidth={0} minHeight={0}>
              <text fg={theme.primary} wrapMode="none">
                {row.label} · {row.status}
                {row.turnId !== null ? ` · ${row.turnLabel ?? activityTurnLabel(row.turnId)}` : ''}
                {row.turnId !== rows[0]?.turnId ? ' · earlier turn' : ''}
              </text>
              {row.parent && (
                <text fg={theme.muted} wrapMode="none" onMouseDown={jumpParent}>
                  Parent: {row.parent}
                </text>
              )}
              {row.task && (
                <text fg={theme.muted} wrapMode="none">
                  Task: {activityLine(row.task, 240)}
                </text>
              )}
              {lastTool && (
                <text fg={theme.muted} wrapMode="none">
                  Latest tool: {lastTool}
                </text>
              )}
              <text fg={theme.muted} wrapMode="none">
                {preview
                  ? row.truncated
                    ? 'Recent output (capture truncated)'
                    : 'Recent output (preview)'
                  : 'No captured text output yet'}
              </text>
              {preview && previewRows > 0 && (
                <scrollbox
                  key={rowKey(row)}
                  height={previewRows}
                  maxHeight={previewRows}
                  minHeight={0}
                  stickyScroll
                  stickyStart="bottom"
                >
                  <text fg={theme.foreground} wrapMode="word">
                    {preview}
                  </text>
                </scrollbox>
              )}
              {eligible && (
                <text
                  fg={theme.primary}
                  wrapMode="none"
                  onMouseDown={startSteering}
                >
                  [S] Steer {row.label}
                </text>
              )}
            </box>
          ) : (
            <text fg={theme.muted} wrapMode="none">
              Selected agent is no longer listed. Choose another target.
            </text>
          )}
        </box>
      )}
      {(notice || draftStatus) && (
        <text fg={theme.muted} wrapMode="none">
          {notice || draftStatus}
        </text>
      )}
    </box>
  )
}
