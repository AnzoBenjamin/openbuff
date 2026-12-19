import { useKeyboard } from '@opentui/react'
import React, { useRef, useState } from 'react'

import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useWorkspaceChrome } from './workspace/workspace-chrome'
import { Button } from './button'
import { useWorkspaceNextAttention, type WorkspaceAttentionProps } from './workspace-next-attention'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import { sliceTextCells } from '../utils/text-boundaries'
import { workspaceNavigation, type WorkspaceSessionRow } from '../utils/workspace-navigation'

const source = { current: 'Current', saved: 'Saved', linked: 'Linked', managed: 'Worker' } as const

function section(row: WorkspaceSessionRow) {
  if (row.kind === 'current' && (row.status === 'Waiting for input' || row.status === 'Blocked' || row.status === 'Interrupted' || row.status === 'Failed' || row.status === 'Cleanup unconfirmed')) return 'attention'
  if (row.kind === 'managed' && (row.status === 'Failed' || row.status === 'Cleanup unconfirmed')) return 'attention'
  if (row.status === 'Waiting for input') return 'waiting'
  if (row.status === 'Active' || row.status === 'Stopping' || row.status === 'Admitted') return 'running'
  return 'recent'
}

export function WorkspaceScreen({ scope, projectLabel, rows: inputRows, historyNotice, inboxNotice, unread, sessionSwitchBlocked,
  recoveryNotice, suspended = false, isInputActive, nextAttention, onClose, onActivity, onJobs, onCoordination, onSelectSession, onRecoverSession,
  onManagedWorkers, onOpenWorker, onNewChat, onHistory, onSetLead, onFiles, onChanges, onWorkboard, onViews,
}: {
  scope: string
  projectLabel: string
  rows: readonly WorkspaceSessionRow[]
  historyNotice?: string
  inboxNotice?: string
  unread: number
  sessionSwitchBlocked?: string
  recoveryNotice?: string
  suspended?: boolean
  isInputActive?(): boolean
  nextAttention?: WorkspaceAttentionProps
  onClose(): void
  onActivity(): void
  onJobs(): void
  onCoordination(peerId?: string): void
  onSelectSession(chatId: string): boolean
  onRecoverSession?(chatId: string): void
  onManagedWorkers?(): void
  onOpenWorker?(sessionId: string, runId: string): void
  onNewChat?(): boolean
  onHistory?(chatId?: string): void
  onSetLead?(): void
  onFiles?(): void
  onChanges?(): void
  onWorkboard?(): void
  onViews?(): void
}) {
  const ownsInput = () => !suspended && isInputActive?.() !== false
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const groups: Record<ReturnType<typeof section>, WorkspaceSessionRow[]> = { attention: [], waiting: [], running: [], recent: [] }
  for (const row of inputRows) groups[section(row)].push(row)
  const { attention, waiting, running, recent } = groups
  const rows = [...attention, ...waiting, ...running, ...recent]
  const current = inputRows.find((row) => row.kind === 'current')
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const next = useWorkspaceNextAttention(nextAttention, ownsInput, suspended, terminalWidth)
  const controlsActive = () => ownsInput() && !next.checking()
  const [selectedKey, setSelectedKey] = useState(() => workspaceNavigation.selection(scope) ?? rows[0]?.key)
  const selectionRef = useRef(selectedKey)
  const [notice, setNotice] = useState('')
  // Neither a vanished row nor a section reorder can retarget Enter.
  const indexFor = (key: string | undefined) => rows.findIndex((row) => row.key === key)
  const index = indexFor(selectedKey)
  const selected = rows[index]
  const page = Math.max(1, terminalHeight - (onRecoverSession ? 13 : 10) - (onFiles || onChanges ? 1 : 0) - (attention.length ? 2 : 0) - Number(!!nextAttention))
  const offset = Math.max(0, Math.min(Math.max(0, index) - Math.floor(page / 2), rows.length - page))
  const showingAttention = offset < attention.length
  const select = (row: WorkspaceSessionRow) => {
    if (!controlsActive()) return
    // A terminal can deliver multiple keys before React commits a frame.
    selectionRef.current = row.key
    setSelectedKey(row.key)
    workspaceNavigation.select(scope, row.key)
    setNotice('')
  }
  const openSelected = (selected: WorkspaceSessionRow | undefined) => {
    if (!controlsActive()) return
    if (!selected) { setNotice('Choose a session first.'); return }
    if (selected.kind === 'current') { onClose(); return }
    if (selected.kind === 'linked') {
      if (selected.available) onCoordination(selected.id)
      else setNotice('The linked session is only a last-seen observation.')
      return
    }
    if (selected.kind === 'managed') {
      if (selected.available && selected.runId && onOpenWorker) onOpenWorker(selected.id, selected.runId)
      else setNotice('The exact worker capture is unavailable.')
      return
    }
    if (!selected.available) {
      if (onHistory) onHistory(selected.id)
      else setNotice('This saved session is unavailable.')
      return
    }
    if (sessionSwitchBlocked) { setNotice(sessionSwitchBlocked); return }
    if (!onSelectSession(selected.id)) setNotice('This session can no longer be opened safely.')
  }
  const newChat = () => {
    if (!controlsActive() || !onNewChat) return
    if (!onNewChat()) setNotice(sessionSwitchBlocked ?? 'This worktree cannot open a new chat right now.')
  }
  useKeyboard((event) => {
    if (!ownsInput() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    const key = event.name
    const index = indexFor(selectionRef.current)
    const target = rows[index]
    if (key === 'escape' || key === 'f7') onClose()
    else if (key === 't' && !event.shift && next.inspect) void next.inspect()
    else if (next.checking()) return // The old list no longer owns Enter or session actions.
    else if (key === 'b' && onWorkboard) onWorkboard()
    else if (key === 'f' && onFiles) onFiles()
    else if (key === 'g' && onChanges) onChanges()
    else if (key === 'a' || key === 'f8') onActivity()
    else if (key === 'j' || key === 'f10') onJobs()
    else if (key === 'm' && onManagedWorkers) onManagedWorkers()
    else if (key === 'n' && onNewChat) newChat()
    else if (key === 'h' && onHistory) onHistory()
    else if (key === 'l' && onSetLead) onSetLead()
    else if (key === 'c') onCoordination(target?.kind === 'linked' && target.available ? target.id : undefined)
    else if (key === 'r' && onViews) onViews()
    else if (key === 'r' && onRecoverSession) {
      if (target?.kind === 'current') onRecoverSession(target.id)
      else setNotice('Select the current attachment to reattach.')
    }
    else if (key === 'return') openSelected(target)
    else if (key === 'up' || key === 'down' || key === 'pageup' || key === 'pagedown') {
      const direction = key === 'up' || key === 'pageup' ? -1 : 1
      const next = rows[index < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, index + direction * (key.startsWith('page') ? page : 1)))]
      if (next) select(next)
    } else return
    event.preventDefault()
  })

  const fit = (text: string) => sliceTextCells(cleanActivityText(text).replace(/\s+/g, ' '), 0, Math.max(1, terminalWidth - 2))
  const line = (text: string, primary = false) => (
    <text fg={primary ? theme.primary : theme.foreground} wrapMode="none">{fit(text)}</text>
  )
  return (
    <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.surface}>
      {line(t('Workspace') + separator + projectLabel, true)}
      {line(t('Sessions waiting {0} · Running {1} · Recent {2}', waiting.length + Number(current?.status === 'Waiting for input'), running.length, recent.length))}
      {next.control}
      <box flexDirection="row" height={1} gap={2}>
        {line(t('A Agents · J Worktree jobs'))}
        {onWorkboard && <Button focusable={false} isInputActive={controlsActive} onClick={onWorkboard}><text fg={theme.link}>{t('B Workboard')}</text></Button>}
      </box>
      {line(`${t('C Sessions & inbox')}${unread ? ` (${t('{0} unread', unread)})` : ''}${onManagedWorkers ? separator + t('M Managed workers') : ''}`)}
      {onNewChat || onHistory || onSetLead ? (
        <box flexDirection="row" gap={2}>
          <Button isInputActive={controlsActive} onClick={() => openSelected(current)}><text fg={theme.primary}>{current?.title === 'Current conversation' && !recent.some((row) => row.kind === 'saved') ? t('Start a task') : t('Continue')}</text></Button>
          {onNewChat && <Button isInputActive={controlsActive} onClick={newChat}><text fg={theme.link}>{t('N New chat')}</text></Button>}
          {onHistory && <Button isInputActive={controlsActive} onClick={() => onHistory()}><text fg={theme.link}>{t('H History')}</text></Button>}
          {onSetLead && <Button isInputActive={controlsActive} onClick={onSetLead}><text fg={theme.link}>{t('L Set up Lead')}</text></Button>}
        </box>
      ) : null}
      {(onFiles || onChanges) && <box flexDirection="row" gap={2}>
        {onFiles && <Button isInputActive={controlsActive} onClick={onFiles}><text fg={theme.link}>{t('F Files')}</text></Button>}
        {onChanges && <Button isInputActive={controlsActive} onClick={onChanges}><text fg={theme.link}>{t('G Changes')}</text></Button>}
        {onViews && <Button isInputActive={controlsActive} onClick={onViews}><text fg={theme.link}>{t('R Saved views')}</text></Button>}
      </box>}
      <box flexDirection="row" height={1}>
        {line(t('↑↓ Select · Enter Open · '))}
        <Button isInputActive={ownsInput} focusable={false} onClick={onClose}><text fg={theme.link}>{t('Esc Back')}</text></Button>
      </box>
      {onRecoverSession && <text fg={theme.foreground} wrapMode="word">Attached worktree allocation is unavailable. Use a manually prepared local worktree.</text>}
      {showingAttention && line(t('Needs attention') + separator + attention.length, true)}
      {rows.slice(offset, offset + page).map((row, pageIndex) => (
        <React.Fragment key={row.key}>
          {showingAttention && offset + pageIndex === attention.length && line(t('Other sessions'))}
          <text onMouseDown={() => select(row)} wrapMode="none" fg={row.key === selected?.key ? theme.primary : theme.foreground}>
            {fit(`${row.key === selected?.key ? marker : ' '} ${t(source[row.kind])}${separator}${row.lastSeen && !row.status.startsWith('Last seen') ? t('Last seen') + separator : ''}${t(row.status)}${separator}${row.title}`)}
          </text>
        </React.Fragment>
      ))}
      {rows.length > page && line(`${Math.max(0, index + 1)} / ${t('{0} sessions', rows.length)}`)}
      {selected?.detail && line(selected.detail)}
      {onRecoverSession && selected?.kind === 'current' && (
        <>
          {line(t('R Reattach · Client chat ID:'))}
          <text fg={theme.foreground} wrapMode="char">{cleanActivityText(selected.id)}</text>
        </>
      )}
      {recoveryNotice && line(recoveryNotice, true)}
      {historyNotice && line(historyNotice)}
      {inboxNotice && line(inboxNotice)}
      {notice && line(notice, true)}
    </box>
  )
}
