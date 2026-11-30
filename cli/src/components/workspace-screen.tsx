import { useKeyboard } from '@opentui/react'
import React, { useRef, useState } from 'react'

import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import { sliceTextCells } from '../utils/text-boundaries'
import { workspaceNavigation, type WorkspaceSessionRow } from '../utils/workspace-navigation'

const source = { current: 'Current', saved: 'Saved', linked: 'Linked' } as const

export function WorkspaceScreen({ scope, projectLabel, rows, historyNotice, inboxNotice, unread, sessionSwitchBlocked,
  recoveryNotice, onClose, onActivity, onJobs, onCoordination, onSelectSession, onRecoverSession, onManagedWorkers,
}: {
  scope: string
  projectLabel: string
  rows: readonly WorkspaceSessionRow[]
  historyNotice?: string
  inboxNotice?: string
  unread: number
  sessionSwitchBlocked?: string
  recoveryNotice?: string
  onClose(): void
  onActivity(): void
  onJobs(): void
  onCoordination(peerId?: string): void
  onSelectSession(chatId: string): boolean
  onRecoverSession?(chatId: string): void
  onManagedWorkers?(): void
}) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const [selectedKey, setSelectedKey] = useState(() => workspaceNavigation.selection(scope))
  const selectionRef = useRef(selectedKey)
  const [notice, setNotice] = useState('')
  // A vanished peer cannot turn Enter into opening an unrelated row.
  const indexFor = (key: string | undefined) => key === undefined ? 0 : rows.findIndex((row) => row.key === key)
  const index = indexFor(selectedKey)
  const selected = rows[index]
  const page = Math.max(1, terminalHeight - (onRecoverSession ? 12 : 9))
  const offset = Math.max(0, Math.min(Math.max(0, index) - Math.floor(page / 2), rows.length - page))
  const select = (row: WorkspaceSessionRow) => {
    // A terminal can deliver multiple keys before React commits a frame.
    selectionRef.current = row.key
    setSelectedKey(row.key)
    workspaceNavigation.select(scope, row.key)
    setNotice('')
  }
  const openSelected = (selected: WorkspaceSessionRow | undefined) => {
    if (!selected) { setNotice('Choose a session first.'); return }
    if (selected.kind === 'current') { onClose(); return }
    if (selected.kind === 'linked') {
      if (selected.available) onCoordination(selected.id)
      else setNotice('The linked session is only a last-seen observation.')
      return
    }
    if (!selected.available) { setNotice('This saved session is unavailable.'); return }
    if (sessionSwitchBlocked) { setNotice(sessionSwitchBlocked); return }
    if (!onSelectSession(selected.id)) setNotice('This session can no longer be opened safely.')
  }
  useKeyboard((event) => {
    if (event.defaultPrevented || event.ctrl || event.meta || event.option) return
    const key = event.name
    const index = indexFor(selectionRef.current)
    const target = rows[index]
    if (key === 'escape' || key === 'f7') onClose()
    else if (key === 'a' || key === 'f8') onActivity()
    else if (key === 'j' || key === 'f10') onJobs()
    else if (key === 'm' && onManagedWorkers) onManagedWorkers()
    else if (key === 'c') onCoordination(target?.kind === 'linked' && target.available ? target.id : undefined)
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
      {line(`Workspace · ${projectLabel}`, true)}
      {line(`A Activity · J Jobs · C Sessions & inbox${unread ? ` (${unread} unread)` : ''}`)}
      {line('↑↓ Select · PgUp/PgDn Page · Enter Open · Esc Chat')}
      {onManagedWorkers && line('M Managed workers')}
      {onRecoverSession && <text fg={theme.foreground} wrapMode="word">Attached worktree allocation is unavailable. Use a manually prepared local worktree.</text>}
      {rows.slice(offset, offset + page).map((row) => (
        <text key={row.key} onMouseDown={() => select(row)} wrapMode="none" fg={row.key === selected?.key ? theme.primary : theme.foreground}>
          {fit(`${row.key === selected?.key ? '›' : ' '} ${source[row.kind]} · ${row.status} · ${row.title}`)}
        </text>
      ))}
      {rows.length > page && line(`${Math.max(0, index + 1)} / ${rows.length} sessions`)}
      {selected?.detail && line(selected.detail)}
      {onRecoverSession && selected?.kind === 'current' && (
        <>
          {line('R Reattach · Client chat ID:')}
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
