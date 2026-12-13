import { EmbeddedTerminalRenderable, type EmbeddedTerminalOptions } from '@opentui/core'
import { extend, useKeyboard } from '@opentui/react'
import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'

import { Button } from '../button'
import { useTheme } from '../../hooks/use-theme'
import { useTerminalLayout } from '../../hooks/use-terminal-layout'
import { sliceTextCells } from '../../utils/text-boundaries'
import { useWorkspaceChrome } from './workspace-chrome'
import { WorkspaceActionsMenu, type WorkspaceAction } from './workspace-actions'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { useOutputReaderStore } from '../../state/output-reader-store'
import type { TaskTerminal, WorkspaceTaskTerminals } from '../../workspace/task-terminals'

const renderables = { taskTerminal: EmbeddedTerminalRenderable }
if (typeof EmbeddedTerminalRenderable === 'function') extend(renderables)
// The registered custom host element is constructed by OpenTUI's reconciler.
function TaskTerminalElement(props: EmbeddedTerminalOptions & React.RefAttributes<EmbeddedTerminalRenderable>) {
  return React.createElement('taskTerminal', props)
}

const noRows: readonly TaskTerminal[] = []
const empty = () => noRows
const noopSubscribe = () => () => {}
const terminalKey = (row: TaskTerminal) => `${row.id}:${row.generation}`
const describe = (row: TaskTerminal, t: (label: string) => string) => row.state === 'exited'
  ? `${t('Exited')}${row.exitCode === undefined ? '' : ` (${row.exitCode})`}${t(' · ')}${t(row.cleanup === 'confirmed' ? 'terminal child reaped' : 'cleanup not verified')}`
  : t(row.state === 'lost' ? 'Owner unavailable · cleanup not verified'
    : row.state === 'stopping' ? 'Stopping…' : row.state === 'starting' ? 'Starting…' : 'Running')
const settled = (row: TaskTerminal) => row.state === 'exited' || row.state === 'lost'

export type TaskTerminalCapture = Readonly<{ id: string; generation: string; revision: number; text: string; truncated: boolean }>

type TerminalProps = {
  owner?: WorkspaceTaskTerminals
  unavailable?: string
  suspended?: boolean
  isInputActive?(): boolean
  canControl?(): boolean
  onCapture?(capture: TaskTerminalCapture, destination: 'output' | 'problems' | 'worktree-problems'): void
  onClose(): void
}

type Mode = 'list' | 'live' | 'start' | 'stop' | 'menu'

function TerminalSurface({ owner, row, width, height, visible, focus, canInput, canRespond, onWriteRef, onError }: {
  owner: WorkspaceTaskTerminals; row: TaskTerminal; width: number; height: number; visible: boolean; focus: boolean
  canInput(): boolean; canRespond(): boolean; onWriteRef(value: EmbeddedTerminalRenderable | null): void; onError(message: string): void
}) {
  const node = useRef<EmbeddedTerminalRenderable | null>(null)
  const live = useRef({ row, canInput, canRespond })
  live.current = { row, canInput, canRespond }
  const replay = useRef(false)
  const id = row.id, generation = row.generation
  const target = { id, generation }
  const limits = { cols: width, rows: height }
  useLayoutEffect(() => owner.observe({ id, generation }, (bytes, historical) => {
    const terminal = node.current
    if (!terminal || terminal.isDestroyed) return
    replay.current = historical
    try { terminal.write(bytes) } finally { replay.current = false }
  }), [owner, id, generation])
  useLayoutEffect(() => {
    const terminal = node.current
    if (!terminal) return
    if (focus && canInput()) terminal.focus()
    else terminal.blur()
    return () => { if (!terminal.isDestroyed) terminal.blur() }
  }, [focus])
  useLayoutEffect(() => {
    if (visible && canInput()) owner.resize(target, limits)
  }, [visible, focus, width, height, row.state, owner, id, generation])
  return <TaskTerminalElement ref={value => { node.current = value; onWriteRef(value) }} visible={visible}
    position="absolute" top={0} left={0} width={width} height={height} cols={width} rows={height}
    maxScrollback={1200} selectable transparentBackground={false}
    onData={(bytes, source) => {
      if (replay.current || (source === 'input' ? !live.current.canInput() : !live.current.canRespond())) return
      if (!owner.send(target, bytes) && source === 'input') onError('Input not accepted · terminal changed or busy.')
    }} />
}

/** The pane owns focus; the worktree host owns the process. No action starts a shell on mount. */
export function WorkspaceTaskTerminalScreen({ owner, unavailable, suspended, isInputActive, canControl, onCapture, onClose }: TerminalProps) {
  const rows = useSyncExternalStore(owner?.subscribe ?? noopSubscribe, owner?.getSnapshot ?? empty)
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const width = Math.max(1, terminalWidth - 2)
  const size = { cols: Math.max(2, Math.min(256, width)), rows: Math.max(2, Math.min(96, terminalHeight - 5)) }
  const canRender = typeof EmbeddedTerminalRenderable === 'function'
  const owns = () => !suspended && isInputActive?.() !== false
  const controls = () => owns() && !unavailable && canControl?.() !== false
  const [mode, renderMode] = useState<Mode>('list')
  const modeRef = useRef<Mode>('list')
  const setMode = (value: Mode) => { modeRef.current = value; renderMode(value) }
  const [selection, renderSelection] = useState<string>()
  const selectedRef = useRef<string | undefined>(undefined)
  const pick = (row: TaskTerminal) => { selectedRef.current = terminalKey(row); renderSelection(terminalKey(row)) }
  const selected = rows.find(row => terminalKey(row) === selection)
  const nodeRefs = useRef(new Map<string, EmbeddedTerminalRenderable>())
  const [notice, setNotice] = useState('')
  const armed = useRef<string | undefined>(undefined)
  const currentRow = () => owner?.getSnapshot().find(row => terminalKey(row) === selectedRef.current)
  const returnTo = useRef<Mode>('list')
  // Disarm even when a question or overlay opens and closes in one React batch.
  useLayoutEffect(() => {
    const disarm = () => {
      if (modeRef.current !== 'stop' && modeRef.current !== 'start') return
      armed.current = undefined; setMode(returnTo.current); setNotice(t('Confirmation canceled by the active panel.'))
    }
    if (suspended || unavailable) disarm()
    const unsubscribes = [
      useChatStore.subscribe(state => { if (state.askUserState || state.sessionRestore || state.agentMode === 'PLAN') disarm() }),
      usePermissionsStore.subscribe(state => { if (state.isOpen) disarm() }),
      useOutputReaderStore.subscribe(state => { if (state.request) disarm() }),
    ]
    return () => unsubscribes.forEach(unsubscribe => unsubscribe())
  }, [suspended, unavailable])
  const openSelected = (row = currentRow()) => {
    if (!owns() || modeRef.current !== 'list' || !row || !owner?.getSnapshot().some(candidate => terminalKey(candidate) === terminalKey(row))) return
    pick(row); setNotice(''); setMode('live')
  }
  const askStart = () => {
    if (!controls() || modeRef.current !== 'list' || !owner || !canRender) return
    returnTo.current = 'list'; setNotice(''); setMode('start')
  }
  const askStop = (expected?: string) => {
    if (!controls() || !['list', 'live', 'menu'].includes(modeRef.current)) return
    const row = currentRow()
    if (!row || settled(row) || row.state === 'stopping' || (expected && terminalKey(row) !== expected)) return
    if (modeRef.current !== 'menu') returnTo.current = modeRef.current
    armed.current = terminalKey(row); setNotice(''); setMode('stop')
  }
  const confirm = () => {
    if (!controls() || !owner) return
    if (modeRef.current === 'start') {
      setMode('list')
      try { const row = owner.start(size); pick(row); setNotice(''); setMode('live') }
      catch (error) { setNotice(error instanceof Error ? error.message : 'Cannot start a terminal.') }
    } else if (modeRef.current === 'stop') {
      const target = currentRow(), expected = armed.current
      armed.current = undefined; setMode(returnTo.current)
      if (!target || terminalKey(target) !== expected || !owner.stop(target)) setNotice(t('The exact terminal could not be stopped.'))
    }
  }
  const cancel = () => { if (owns()) { armed.current = undefined; setMode(returnTo.current) } }
  const capture = (kind: 'output' | 'problems' | 'worktree-problems', expected?: string) => {
    const row = currentRow()
    if (!owns() || !row || (expected && terminalKey(row) !== expected)) return
    const snapshot = owner?.capture(row)
    if (!snapshot) { setNotice(t('No capture for this terminal generation.')); return }
    const utf8 = new TextDecoder().decode(snapshot.bytes)
    onCapture?.({ id: row.id, generation: row.generation, revision: snapshot.revision, truncated: snapshot.truncated, text: utf8 }, kind)
  }
  const forget = () => {
    const row = currentRow()
    if (!owns() || modeRef.current !== 'list' || !row || !settled(row) || !owner?.forget(row)) return
    selectedRef.current = undefined; renderSelection(undefined); setNotice('')
  }
  const openMenu = () => {
    if (!owns() || modeRef.current !== 'live') return
    returnTo.current = 'live'; setMode('menu')
  }
  useKeyboard(key => {
    if (!owns() || key.defaultPrevented || key.ctrl || key.meta || key.option || key.shift) return
    const mode = modeRef.current
    if (mode === 'menu') return // Its picker owns input; no key is sent to the PTY.
    if (mode === 'live') {
      if (key.name !== 'f6') return // Includes Escape and Ctrl+C: these belong to the application running in the PTY.
      openMenu()
    } else if (mode === 'start' || mode === 'stop') {
      if (key.name === 'return') confirm()
      else if (key.name === 'escape') cancel()
      else return
    } else if (key.name === 'up' || key.name === 'down') {
      const current = owner?.getSnapshot() ?? noRows
      const index = current.findIndex(row => terminalKey(row) === selectedRef.current)
      const next = current[Math.max(0, Math.min(current.length - 1, index < 0 ? 0 : index + (key.name === 'up' ? -1 : 1)))]
      if (next) pick(next)
    } else if (key.name === 'n') askStart()
    else if (key.name === 'x') askStop()
    else if (key.name === 'd') forget()
    else if (key.name === 'return') openSelected()
    else if (key.name === 'escape') onClose()
    else return
    key.preventDefault()
  })
  const label = (text: string, accent = false) => <text height={1} flexShrink={0} wrapMode="none" fg={accent ? theme.primary : theme.muted}>
    {sliceTextCells(text.replace(/[\p{Cc}\p{Cf}]/gu, ' '), 0, width)}
  </text>
  const action = (text: string, handler: () => void) => <Button focusable={false} isInputActive={owns} onClick={handler}>{label(t(text), true)}</Button>
  const showLive = mode === 'live' || mode === 'menu' || mode === 'stop' && returnTo.current === 'live'
  const selectedKey = selected && terminalKey(selected)
  // Preserve the native emulator (including alternate screen and scrollback) for each retained generation.
  const actions: WorkspaceAction[] = [
    { id: 'list', label: 'Terminal list · keep process', invoke: () => setMode('list') },
    ...(onCapture ? [
      { id: 'inspect', label: 'Inspect output and source locations', invoke: () => capture('output', selectedKey) },
      { id: 'problems', label: 'Capture Problems · absolute paths', invoke: () => capture('problems', selectedKey) },
      { id: 'worktree-problems', label: 'Capture Problems · assume paths relative to worktree', invoke: () => capture('worktree-problems', selectedKey) },
    ] : []),
    { id: 'copy', label: 'Copy selected terminal text', disabled: !selectedKey, invoke: () => {
      const text = selectedKey ? nodeRefs.current.get(selectedKey)?.getSelectedText() : undefined
      if (text) void import('../../utils/clipboard').then(({ copyTextToClipboard }) => copyTextToClipboard(text)).catch(() => setNotice(t('Copy unavailable.')))
      else setNotice(t('Select text in the terminal to copy.'))
    } },
    { id: 'stop', label: 'Stop this process…', disabled: !selected || settled(selected) || selected.state === 'stopping' || !controls(), invoke: () => askStop(selectedKey), tone: 'warning' },
    { id: 'back', label: 'Back · keep process', invoke: onClose },
  ]
  return <box width="100%" height="100%" flexDirection="column" paddingX={1} overflow="hidden" backgroundColor={theme.background}>
    {label(showLive && selected ? t('Task terminal') + separator + selected.title : t('Task terminals · this Openbuff process'), true)}
    {label(unavailable || (!canRender ? t('The embedded terminal renderer is unavailable.') : showLive && selected ? describe(selected, t) : t('Only explicitly started local terminals are interactive.')))}
    <box flexBasis={0} flexGrow={1} minHeight={0} overflow="hidden" position="relative" flexDirection="column">
      {!showLive && mode !== 'start' && mode !== 'stop' && (rows.length === 0 ? label(t(!unavailable && owner && canRender ? 'No task terminals. Press N to start one.' : 'No local terminals available here.')) : rows.map(row => {
        const key = terminalKey(row)
        return <Button key={key} focusable={false} isInputActive={owns} onClick={() => openSelected(row)}>
          {label(`${selection === key ? marker : ' '} ${row.title}${separator}${describe(row, t)}`, selection === key)}
        </Button>
      }))}
      {owner && canRender && rows.map(row => {
        const key = terminalKey(row)
        const visible = showLive && selection === key && !suspended
        const writable = () => controls() && modeRef.current === 'live' && selectedRef.current === key && currentRow()?.state === 'running'
        return <TerminalSurface key={key} row={row} owner={owner} width={size.cols} height={size.rows} visible={visible} focus={visible && mode === 'live' && row.state === 'running' && !unavailable}
          canInput={writable} canRespond={() => canControl?.() !== false && !unavailable && !settled(row)}
          onWriteRef={node => { if (node) nodeRefs.current.set(key, node); else nodeRefs.current.delete(key) }} onError={message => setNotice(t(message))} />
      })}
      {mode === 'menu' && <WorkspaceActionsMenu title="Task terminal controls" width={width} height={size.rows} actions={actions}
        active={() => owns() && modeRef.current === 'menu'} onClose={() => setMode('live')} />}
      {(mode === 'start' || mode === 'stop') && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={40} flexDirection="column" backgroundColor={theme.surface}>
        {label(mode === 'start' ? t('Start a local interactive shell?') : t('Stop {0}?', selected?.title ?? t('this exact terminal')), true)}
        {label(t(mode === 'start' ? 'Runs with your OS permissions in this worktree.' : 'Stops the owned terminal child; descendant cleanup is not guaranteed.'))}
        <box gap={2} flexDirection="row">{action('Enter Confirm', confirm)}{action('Esc Cancel', cancel)}</box>
      </box>}
    </box>
    {label(notice || selected?.notice || t(showLive ? 'Closing the view keeps the task running.' : 'Terminals are not restored after CLI exit.'))}
    <box gap={2} flexDirection="row" height={1} flexShrink={0} overflow="hidden">
      {mode === 'list' && <>{owner && !unavailable && canRender && action('N New terminal', askStart)}{selected && action('Enter Open', () => openSelected())}
        {selected && settled(selected) && action('D Forget', forget)}{action('Esc Back', onClose)}</>}
      {mode === 'live' && <>{action('F6 Controls', openMenu)}{action('Back · keep process', onClose)}</>}
    </box>
  </box>
}
