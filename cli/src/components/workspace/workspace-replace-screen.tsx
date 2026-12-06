import React, { useEffect, useRef, useState } from 'react'
import stringWidth from 'string-width'

import { prepareProjectReplacement, type ProjectEditPreview, type ProjectEditRecovery } from '../../editor/editor-project-edits'
import type { EditorTabs } from '../../editor/editor-tabs'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import type { InputValue } from '../../types/store'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceFilesPort } from '../../workspace/workspace-files'
import { MultilineInput } from '../multiline-input'

export interface WorkspaceReplaceScreenProps {
  root: string
  files: WorkspaceFilesPort
  tabs: EditorTabs
  services?: ProjectEditRecovery
  active?: boolean
  isInputActive?(): boolean
  onClose(): void
  onApplied(paths: string[]): void
}
const empty = (): InputValue => ({ text: '', cursorPosition: 0, lastEditDueToNav: false })
const safe = (s: string) => cleanActivityText(s).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ')
const sourceText = (s: string) => safe(s.replace(/\r/g, '\\r').replace(/\n/g, '\\n').replace(/\t/g, '\\t'))

/** Enter builds a preview, never applies it. Ctrl+Enter applies the exact preview.
 * Dirty buffers remain owned by the shared tabs registry when the screen closes. */
export function WorkspaceReplaceScreen({ root, files, tabs, services, active = true, isInputActive, onClose, onApplied }: WorkspaceReplaceScreenProps) {
  const theme = useTheme()
  const { terminalWidth: width, terminalHeight: height } = useTerminalDimensions()
  const [query, setQuery] = useState(empty)
  const [replacement, setReplacement] = useState(empty)
  const [field, setField] = useState<'query' | 'replacement'>('query')
  const [preview, setPreview] = useState<ProjectEditPreview>()
  const [selected, setSelected] = useState(0)
  const [detailPage, setDetailPage] = useState(0)
  const [notice, setNotice] = useState('Enter a literal query and replacement, then preview. No automatic disk save.')
  const [busy, setBusy] = useState(false)
  const live = useRef({ active, isInputActive, query, replacement, preview, field, busy, onApplied, onClose })
  live.current = { active, isInputActive, query, replacement, preview, field, busy, onApplied, onClose }
  const request = useRef<AbortController | undefined>(undefined)
  const generation = useRef(0)
  const canInput = () => live.current.active && (live.current.isInputActive?.() ?? true)
  const cancel = () => { request.current?.abort(); request.current = undefined; generation.current++; live.current.busy = false; setBusy(false) }
  useEffect(() => {
    if (!active) cancel()
    return () => { request.current?.abort(); generation.current++ }
  }, [active, files, tabs, root, services])
  const invalidate = () => { cancel(); live.current.preview = undefined; setPreview(undefined); setSelected(0); setDetailPage(0) }
  const change = (next: InputValue) => {
    if (!canInput()) return
    invalidate()
    if (live.current.field === 'query') { live.current.query = next; setQuery(next) }
    else { live.current.replacement = next; setReplacement(next) }
    setNotice('Inputs changed. Build a fresh preview before applying.')
  }
  const build = async () => {
    if (!canInput() || live.current.busy) return
    invalidate()
    const id = ++generation.current, controller = new AbortController()
    request.current = controller; live.current.busy = true; setBusy(true)
    setNotice('Scanning complete eligible text files and unsaved buffers…')
    const result = await prepareProjectReplacement({ files, tabs, recovery: services, query: live.current.query.text,
      replacement: live.current.replacement.text, signal: controller.signal })
    if (id !== generation.current || controller.signal.aborted) return
    request.current = undefined; live.current.busy = false; setBusy(false)
    if (!canInput()) { setNotice('Preview interrupted; rebuild when active.'); return }
    if (result.ok) {
      live.current.preview = result.preview; setPreview(result.preview)
      setNotice(`${result.preview.count} replacements in ${result.preview.documents.length} files. Review before explicit apply.`)
    } else setNotice(result.reason)
  }
  const apply = async () => {
    const plan = live.current.preview
    if (!canInput() || live.current.busy || !plan) return
    const id = ++generation.current, controller = new AbortController()
    request.current = controller; live.current.busy = true; setBusy(true)
    setNotice('Revalidating disk and live buffers…')
    // Recheck input authority after awaited disk validation, before mutation.
    const result = await plan.apply(controller.signal, canInput)
    if (id !== generation.current || controller.signal.aborted) return
    request.current = undefined; live.current.busy = false; setBusy(false)
    live.current.preview = undefined; setPreview(undefined)
    if (result.ok) {
      setNotice(`Applied to ${result.paths.length} dirty buffers with Undo. Save each file separately; disk was not written.`)
      live.current.onApplied(result.paths)
    } else setNotice(result.reason)
  }
  const intercept = (key: { name: string; ctrl?: boolean }) => {
    if (!canInput()) return true
    if (key.name === 'escape') {
      if (live.current.busy) { cancel(); setNotice('Cancelled; nothing applied.') }
      else live.current.onClose()
      return true
    }
    if (key.name === 'tab') {
      const next = live.current.field === 'query' ? 'replacement' : 'query'
      live.current.field = next; setField(next); return true
    }
    if (key.ctrl && (key.name === 'return' || key.name === 'enter' || key.name === 'a')) { void apply(); return true }
    if (key.name === 'pageup' || key.name === 'pagedown') {
      setDetailPage(p => p + (key.name === 'pageup' ? -1 : 1))
      return true
    }
    if (key.name === 'up' || key.name === 'down') {
      setDetailPage(0)
      setSelected(i => Math.max(0, Math.min((live.current.preview?.documents.length ?? 1) - 1, i + (key.name === 'up' ? -1 : 1))))
      return true
    }
    return false
  }
  const fit = (s: string) => sliceTextCells(safe(s), 0, Math.max(1, width - 4))
  const value = field === 'query' ? query : replacement
  const doc = preview?.documents[selected]
  const detailWidth = Math.max(1, width - 14)
  let difference = 0
  if (doc) while (difference < Math.min(doc.before.length, doc.after.length) && doc.before[difference] === doc.after[difference]) difference++
  const before = sourceText(doc?.before ?? ''), after = sourceText(doc?.after ?? '')
  const firstCell = doc ? Math.max(0, stringWidth(sourceText(doc.before.slice(0, difference))) - 20) : 0
  const totalCells = Math.max(stringWidth(before), stringWidth(after))
  const offset = Math.max(0, Math.min(Math.max(0, totalCells - detailWidth), firstCell + detailPage * detailWidth))
  const listRows = Math.max(1, Math.min(6, height - 14))
  const start = Math.max(0, selected - listRows + 1)
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{fit(`Project Replace · ${root}`)}</text>
    <text wrapMode="none" fg={theme.muted}>{fit('Tab Field · Enter Preview · Ctrl+Enter/Ctrl+A Apply · ↑↓ File · Esc Back')}</text>
    <text wrapMode="none" fg={theme.muted}>{fit('Literal, case-sensitive · shared Files scope · includes dirty buffers · binary/symlinks excluded')}</text>
    <text wrapMode="none" fg={field === 'query' ? theme.primary : theme.foreground}>{fit(`Find: ${query.text || '(empty)'}`)}</text>
    <text wrapMode="none" fg={field === 'replacement' ? theme.primary : theme.foreground}>{fit(`Replace: ${replacement.text || '(empty — delete matches)'}`)}</text>
    <MultilineInput value={value.text} cursorPosition={Math.min(value.cursorPosition, value.text.length)}
      onChange={change} onSubmit={() => { void build() }}
      onPaste={createTextPasteHandler(value.text, value.cursorPosition, change)} onKeyIntercept={intercept}
      placeholder={field === 'query' ? 'Literal text to replace…' : 'Replacement text (empty deletes)…'}
      focused={active} pasteEnabled={active} isInputActive={canInput} minHeight={1} maxHeight={2} />
    <text wrapMode="none" fg={theme.warning}>{fit(notice)}</text>
    {preview?.documents.slice(start, start + listRows).map((d, i) => <text key={d.path} wrapMode="none"
      fg={start + i === selected ? theme.primary : theme.foreground}>{fit(`${start + i === selected ? '›' : ' '} ${d.path} · ${d.count} replacement${d.count === 1 ? '' : 's'}`)}</text>)}
    {doc && <>
      <text wrapMode="none" fg={theme.foreground}>{`Before: ${sliceTextCells(before, offset, detailWidth)}`}</text>
      <text wrapMode="none" fg={theme.primary}>{`After:  ${sliceTextCells(after, offset, detailWidth)}`}</text>
      <text wrapMode="none" fg={theme.muted}>{fit(`Excerpt cells ${offset + 1}–${Math.min(totalCells, offset + detailWidth)} of ${totalCells} · PgUp/PgDn review text`)}</text>
      <text wrapMode="none" fg={theme.muted}>{fit('Apply changes buffers only. Undo per file; Save is a separate explicit editor action.')}</text>
    </>}
    {busy && <text fg={theme.muted}>Working… Esc cancels</text>}
  </box>
}
