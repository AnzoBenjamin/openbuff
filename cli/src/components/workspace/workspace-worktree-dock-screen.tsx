import React, { useLayoutEffect, useRef, useState } from 'react'
import { useKeyboard } from '@opentui/react'

import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'
import { useTerminalLayout } from '../../hooks/use-terminal-layout'
import { useTheme } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import { inspectDockWorktree, isDockWorktreeCurrent, type WorktreeDockEntry } from '../../workspace/worktree-dock'

export type WorktreeDockRow = Readonly<{ entry: WorktreeDockEntry; current?: boolean; status: string }>
type Props = {
  rows: readonly WorktreeDockRow[]
  issue?: string
  readOnly?: string
  suspended?: boolean
  isInputActive?(): boolean
  onAdd(entry: WorktreeDockEntry): void
  onRemove(entry: WorktreeDockEntry): void
  onGroup(entry: WorktreeDockEntry, group?: string): void
  onSwitch?(entry: WorktreeDockEntry): string | undefined
  onRefresh(): void
  onClose(): void
}
type Dialog = { kind: 'add-path' } | { kind: 'group'; entry: WorktreeDockEntry } |
  { kind: 'add' | 'remove' | 'switch'; entry: WorktreeDockEntry }
const rowKey = (entry: WorktreeDockEntry) => `${entry.identity}:${entry.root}`
const compare = (a: WorktreeDockRow, b: WorktreeDockRow) => (a.entry.group ?? '').localeCompare(b.entry.group ?? '') ||
  a.entry.label.localeCompare(b.entry.label) || a.entry.root.localeCompare(b.entry.root) || a.entry.identity.localeCompare(b.entry.identity)

export function WorkspaceWorktreeDockScreen(props: Props) {
  const { t, selected: marker, separator } = useWorkspaceChrome()
  const theme = useTheme()
  const { terminalWidth: width, terminalHeight: height } = useTerminalLayout()
  const latest = useRef(props); latest.current = props
  const active = () => !latest.current.suspended && latest.current.isInputActive?.() !== false
  const mayWrite = () => active() && !latest.current.readOnly
  const [selection, renderSelection] = useState<string>()
  const selectedKey = useRef<string | undefined>(undefined)
  const [dialog, renderDialog] = useState<Dialog>()
  const currentDialog = useRef<Dialog | undefined>(undefined)
  const setDialog = (next?: Dialog) => { currentDialog.current = next; renderDialog(next) }
  const [input, setInput] = useState({ text: '', cursorPosition: 0 })
  const [notice, setNotice] = useState('')
  useLayoutEffect(() => {
    const disarm = () => { if (currentDialog.current) setDialog() }
    if (props.suspended) disarm()
    const stops = [
      useChatStore.subscribe(state => { if (state.askUserState || state.sessionRestore) disarm() }),
      usePermissionsStore.subscribe(state => { if (state.isOpen) disarm() }),
    ]
    return () => stops.forEach(stop => stop())
  }, [props.suspended])
  const rows = [...props.rows].sort(compare)
  const focus = rows.find(row => rowKey(row.entry) === selection)
  const pick = (row: WorktreeDockRow) => {
    if (!active() || currentDialog.current || !latest.current.rows.some(candidate => rowKey(candidate.entry) === rowKey(row.entry))) return
    selectedKey.current = rowKey(row.entry); renderSelection(selectedKey.current); setNotice('')
  }
  const selected = () => latest.current.rows.find(row => rowKey(row.entry) === selectedKey.current)
  const start = (action: 'add-path' | 'group' | 'remove' | 'switch') => {
    if (!mayWrite() || currentDialog.current) return
    const row = selected()
    if (action === 'add-path') { setInput({ text: '', cursorPosition: 0 }); setDialog({ kind: action }); return }
    if (!row || row.current) { setNotice(t('Choose an admitted, inactive worktree.')); return }
    if (action === 'group') setInput({ text: row.entry.group ?? '', cursorPosition: row.entry.group?.length ?? 0 })
    setDialog({ kind: action, entry: row.entry })
  }
  const message = (error: unknown) => error instanceof Error && !('code' in error) ? t(error.message) : t('This worktree operation was refused.')
  const submitInput = (value: { text: string } = input) => {
    const step = currentDialog.current
    if (!mayWrite() || !step) return
    try {
      if (step.kind === 'add-path') setDialog({ kind: 'add', entry: inspectDockWorktree(value.text.trim()) })
      else if (step.kind === 'group') {
        latest.current.onGroup(step.entry, value.text.trim() || undefined); setDialog(); setNotice(t('Group updated in this profile.'))
      }
    } catch (error) { setNotice(message(error)) }
  }
  const confirm = () => {
    const step = currentDialog.current
    if (!mayWrite() || !step || step.kind === 'add-path' || step.kind === 'group') return
    if (step.kind !== 'add' && rowKey(selected()?.entry ?? { ...step.entry, identity: '' }) !== rowKey(step.entry)) { setDialog(); setNotice(t('The selected worktree changed.')); return }
    setDialog()
    try {
      if (step.kind === 'add') {
        latest.current.onAdd(step.entry); setNotice(t('Added for read-only observations. No project was opened.'))
      } else if (step.kind === 'remove') {
        latest.current.onRemove(step.entry); setNotice(t('Removed from this dock. No files or processes were changed.'))
      } else {
        if (!isDockWorktreeCurrent(step.entry)) { setNotice(t('Worktree is no longer the admitted directory.')); return }
        setNotice(latest.current.onSwitch?.(step.entry) ?? t('Opening the selected worktree…'))
      }
    } catch (error) { setNotice(message(error)) }
  }
  const page = Math.max(1, Math.min(36, height - 9))
  const index = rows.findIndex(row => rowKey(row.entry) === selection)
  const at = Math.max(0, Math.min(index - Math.floor(page / 2), rows.length - page))
  useKeyboard(key => {
    if (!active() || key.defaultPrevented || key.ctrl || key.meta || key.option || key.shift) return
    const step = currentDialog.current
    if (step?.kind === 'add-path' || step?.kind === 'group') return
    if (key.name === 'escape') { if (step) setDialog(); else latest.current.onClose() }
    else if (step) { if (key.name === 'y') confirm(); else return }
    else if (key.name === 'a') start('add-path')
    else if (key.name === 'g') start('group')
    else if (key.name === 'x') start('remove')
    else if (key.name === 'return') start('switch')
    else if (key.name === 'r') latest.current.onRefresh()
    else if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      const list = [...latest.current.rows].sort(compare)
      const i = list.findIndex(row => rowKey(row.entry) === selectedKey.current)
      const delta = (key.name.endsWith('up') ? -1 : 1) * (key.name.startsWith('page') ? page : 1)
      const row = list[Math.max(0, Math.min(list.length - 1, i < 0 ? 0 : i + delta))]
      if (row) pick(row)
    } else return
    key.preventDefault(); key.stopPropagation()
  })
  const fit = (value: string) => sliceTextCells(value.replace(/[\p{Cc}\p{Cf}]/gu, ' '), 0, Math.max(1, width - 2))
  const line = (value: string, accent = false) => <text height={1} wrapMode="none" fg={accent ? theme.link : theme.foreground}>{fit(value)}</text>
  const button = (title: string, action: () => void) => <Button focusable={false} isInputActive={active} onClick={action}>{line(t(title), true)}</Button>
  const editing = dialog?.kind === 'add-path' || dialog?.kind === 'group'
  const changed = (value: typeof input) => { if (mayWrite()) setInput({ text: value.text.slice(0, 1024), cursorPosition: Math.min(value.cursorPosition, 1024) }) }
  return <box width="100%" height="100%" flexDirection="column" paddingX={1} overflow="hidden" backgroundColor={theme.surface}>
    {line(t('Worktree dock · local profile'), true)}
    {line(props.readOnly ? t(props.readOnly) : props.issue ? t(props.issue) : t('Only explicitly admitted roots are observed. No workers are launched.'))}
    {editing ? <>
      {line(t(dialog.kind === 'group' ? 'Group label · empty clears the group' : 'Review an exact local checkout · absolute canonical path'))}
      <MultilineInput value={input.text} cursorPosition={input.cursorPosition} focused={mayWrite()} isInputActive={mayWrite} minHeight={1} maxHeight={2}
        onChange={changed} onPaste={createTextPasteHandler(input.text, input.cursorPosition, changed)} onSubmit={submitInput}
        onKeyIntercept={key => { if (key.name !== 'escape' || !active()) return false; setDialog(); return true }} />
      {line(t('Enter Review · Esc Cancel'))}
    </> : dialog ? <>
      {line(t(dialog.kind === 'add' ? 'Admit this worktree for read-only observations?' : dialog.kind === 'remove' ? 'Remove this worktree from the dock?' : 'Open this exact worktree?'), true)}
      <text wrapMode="word" fg={theme.foreground}>{dialog.entry.root}</text>
      {line(t(dialog.kind === 'switch' ? 'The current draft and tabs will be saved privately. Project trust is checked separately.' : 'No files, authorizations or processes will be changed.'))}
      <box gap={2} flexDirection="row">{button('Y Confirm', confirm)}{button('Esc Cancel', () => setDialog())}</box>
    </> : <>
      <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" overflow="hidden">
        {!rows.length && line(t('No worktrees in this dock.'))}
        {rows.slice(at, at + page).map(row => <Button key={rowKey(row.entry)} focusable={false} isInputActive={active} onClick={() => pick(row)}>
          {line(`${rowKey(row.entry) === selection ? marker : ' '} ${row.entry.group ? `[${row.entry.group}] ` : ''}${row.entry.label}${separator}${row.status}`, rowKey(row.entry) === selection)}
        </Button>)}
      </box>
      {focus && line(focus.entry.root)}
      <box flexDirection="row" gap={2} height={1}>
        {!props.readOnly && button('A Add worktree', () => start('add-path'))}
        {button('R Refresh', () => latest.current.onRefresh())}{button('Esc Back', () => latest.current.onClose())}
      </box>
      {!props.readOnly && focus && !focus.current && <box flexDirection="row" gap={2} height={1}>
        {props.onSwitch && button('Enter Open', () => start('switch'))}{button('G Group', () => start('group'))}{button('X Remove', () => start('remove'))}
      </box>}
    </>}
    {notice && line(notice)}
  </box>
}
