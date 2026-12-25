import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useKeyboard } from '@opentui/react'

import { languagePositionOffset } from '../../editor/editor-language-actions'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { createTextDocument, type OutputDocument } from '../../utils/output-document'
import { sliceTextCells } from '../../utils/text-boundaries'
import { readWorkspaceLineWindow } from '../../workspace/workspace-lines'
import { workspacePathInScope } from '../../workspace/workspace-scope'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

import type { WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { WorkspaceProblem, WorkspaceProblemBatch, WorkspaceProblemLocation, WorkspaceProblems } from '../../workspace/workspace-problems'

export interface WorkspaceProblemsScreenProps {
  problems: WorkspaceProblems
  files?: WorkspaceFilesPort
  suspended?: boolean
  isInputActive?(): boolean
  onOpenSource?(location: WorkspaceProblemLocation): void
  onInspect?(document: OutputDocument): void
  onClose(): void
}

type Item = { id: number; batch: WorkspaceProblemBatch; row: WorkspaceProblem }
const rowIdentities = new WeakMap<WorkspaceProblem, number>()
let nextRowIdentity = 0
function rowIdentity(row: WorkspaceProblem) {
  const id = rowIdentities.get(row) ?? ++nextRowIdentity
  rowIdentities.set(row, id)
  return id
}
const severities = ['all', 'error', 'warning', 'info', 'hint', 'unknown'] as const
const sources = ['all', 'editor', 'agent', 'task', 'extension', 'verification'] as const
const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1)
const freshness = (batch: WorkspaceProblemBatch) =>
  batch.source === 'verification'
    ? batch.freshness === 'live'
      ? 'Fresh verification receipt'
      : batch.freshness === 'stale'
        ? 'Stale/revoked verification'
        : 'Captured verification'
    : batch.freshness === 'live'
      ? 'Live editor buffer'
      : batch.freshness === 'stale'
        ? 'Stale editor evidence'
        : 'Captured (not live)'
const location = (row: WorkspaceProblem) => row.path ? `${row.path}${row.line === undefined ? '' : `:${row.line}${row.column === undefined ? '' : `:${row.column}`}`}` : 'No source location'
const version = (batch: WorkspaceProblemBatch) => batch.revision ?? 'not reported'
const selectedItem = (rows: readonly Item[], id?: number) => rows.find(item => item.id === id)
const collect = (batches: readonly WorkspaceProblemBatch[], severityIndex: number, sourceIndex: number): Item[] => batches.flatMap(batch =>
  sourceIndex === 0 || batch.source === sources[sourceIndex] ? batch.diagnostics.flatMap(row =>
    severityIndex === 0 || row.severity === severities[severityIndex] ? [{ id: rowIdentity(row), batch, row }] : []) : [])

async function readDiskLine(files: WorkspaceFilesPort, name: string, line: number, signal: AbortSignal) {
  let text: string, revision: string, partial = false
  if (files.readRange) {
    let calls = 0
    const window = await readWorkspaceLineWindow({ ...files, readRange: async (path, range, signal) => {
      // Each range is already bounded; also cap the total line-seeking work.
      if (++calls > 64) throw new Error('Line exceeds preview scan budget')
      const captured = await files.readRange!(path, range, signal)
      if (captured.path !== path || captured.offset !== range.offset || captured.text.length > range.length + 3)
        throw new Error('Source range does not match the request')
      return captured
    } }, name, line, signal)
    if (window.path !== name || window.kind !== 'text' || window.startLine !== line) throw new Error('No exact line')
    text = window.text; revision = window.version; partial = window.lineTruncated
  } else {
    const file = await files.readFile(name, signal)
    if (file.path !== name || file.kind !== 'text' || file.truncated || file.text.length > 1024 * 1024)
      throw new Error('Not a complete bounded source capture')
    const offset = languagePositionOffset(file.text, { line: line - 1, character: 0 })
    if (offset === undefined) throw new Error('No exact line')
    text = file.text.slice(offset); revision = file.revision
  }
  const sample = text.slice(0, 4097), end = sample.search(/[\r\n]/)
  if (end === -1 && (partial || sample.length > 4096)) throw new Error('Line exceeds preview budget')
  return { text: end < 0 ? sample : sample.slice(0, end), revision }
}

function inspectEvidence({ id, batch, row }: Item): OutputDocument {
  return createTextDocument({ id: `workspace-problem:${id}`, title: `${title(batch.source)} diagnostic`,
    text: [`Source: ${title(batch.source)}${row.producer ? ` · ${row.producer}` : ''}`,
      `Receipt: ${batch.receipt}`, `Revision: ${version(batch)}`, `Freshness at inspection: ${freshness(batch)}`,
      `Severity: ${title(row.severity)}${row.code ? ` · ${row.code}` : ''}`, `Location: ${location(row)}`, '', row.message].join('\n'),
    notice: 'Retained diagnostic evidence · not source content or edit permission',
    availability: batch.limited ? 'limited' : 'retained', diagnostics: [row],
    provenance: { source: 'capture', identity: batch.receipt, version: String(version(batch)), exact: false,
      freshness: batch.freshness === 'stale' ? 'stale' : 'captured' } })
}

/** Browsing never reads files or starts a provider. A disk excerpt is a separate explicit inspection. */
export function WorkspaceProblemsScreen(props: WorkspaceProblemsScreenProps) {
  const { problems, files, suspended, onOpenSource, onInspect } = props
  const theme = useTheme(), { terminalWidth: width, terminalHeight: height } = useTerminalDimensions()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const snapshot = useSyncExternalStore(problems.subscribe, problems.getSnapshot)
  const live = useRef(props); live.current = props
  const active = () => !live.current.suspended && (live.current.isInputActive?.() ?? true)
  const request = useRef<AbortController | undefined>(undefined)
  const [notice, setNotice] = useState('')
  const [selection, setSelection] = useState<{ severity: number; source: number; id?: number }>({ severity: 0, source: 0 })
  const selectionRef = useRef(selection)
  const cancel = () => { request.current?.abort(); request.current = undefined }
  useLayoutEffect(() => () => cancel(), [problems, files, suspended])
  const change = (next: typeof selection) => { cancel(); setNotice(''); selectionRef.current = next; setSelection(next) }
  const rows = useMemo(() => collect(snapshot.batches, selection.severity, selection.source), [snapshot, selection.severity, selection.source])
  const selected = selectedItem(rows, selection.id)
  // Keep input tied to the displayed snapshot: a newer batch can reuse a row index.
  const currentRows = () => collect(snapshot.batches, selectionRef.current.severity, selectionRef.current.source)
  const currentItem = () => selectedItem(currentRows(), selectionRef.current.id)
  const page = Math.max(1, Math.min(40, height - 8))
  const index = Math.max(0, rows.indexOf(selected!))
  const start = Math.max(0, Math.min(index - Math.floor(page / 2), rows.length - page))
  const fit = (value: string) => sliceTextCells(value, 0, Math.max(1, width - 2))
  const cycle = (key: 'severity' | 'source', length: number) => {
    if (active()) change({ ...selectionRef.current, [key]: (selectionRef.current[key] + 1) % length, id: undefined })
  }
  const move = (key: string) => {
    const rows = currentRows(), i = rows.findIndex(item => item.id === selectionRef.current.id)
    const back = key.endsWith('up'), step = key.startsWith('page') ? page : 1
    const next = key === 'home' ? 0 : key === 'end' ? rows.length - 1 : i < 0 ? (back ? rows.length - 1 : 0) : i + (back ? -step : step)
    change({ ...selectionRef.current, id: rows[Math.max(0, Math.min(rows.length - 1, next))]?.id })
  }
  const open = () => {
    if (!active()) return
    const item = currentItem()
    if (!item) return
    cancel()
    if (item.batch.source !== 'editor') { setNotice('Captured evidence is not live. Inspect the diagnostic or a read-only disk preview.'); return }
    const target = live.current.problems.editorLocation(item.batch, item.row)
    if (!target) { setNotice('Editor evidence is stale. Request Diagnostics again in Files.'); return }
    if (live.current.onOpenSource) live.current.onOpenSource(target)
    else setNotice('Opening an editor location is unavailable here.')
  }
  const inspect = () => {
    if (!active()) return
    const item = currentItem()
    if (!item || !problems.isRetained(item.batch)) return
    cancel(); setNotice(''); live.current.onInspect?.(inspectEvidence(item))
  }
  const diskPreview = async () => {
    if (!active() || !files || !onInspect) return
    const item = currentItem(), name = item?.row.path, line = item?.row.line
    if (!item || item.batch.source === 'editor' || !name || line === undefined || !problems.isRetained(item.batch)) return
    cancel()
    const controller = new AbortController(), { signal } = controller
    request.current = controller; setNotice('Reading a separate disk preview…')
    const stillSelected = () => request.current === controller && !signal.aborted && active() && live.current.problems === problems &&
      live.current.files === files && problems.isRetained(item.batch)
    try {
      const inScope = await workspacePathInScope(files, name, signal)
      if (!stillSelected()) return
      if (!inScope) throw new Error('Source outside the files scope')
      const preview = await readDiskLine(files, name, line, signal)
      if (!stillSelected()) return
      setNotice('')
      live.current.onInspect?.(createTextDocument({ id: `workspace-problem-disk:${item.id}`, title: `Read-only disk · ${name}:${line}`,
        text: preview.text, notice: 'Current disk capture, not a match or verification of the original diagnostic',
        provenance: { source: 'capture', identity: name, version: preview.revision, freshness: 'captured', startLine: line, exact: true } }))
    } catch {
      if (stillSelected()) setNotice('No complete, in-scope disk preview of that line is available.')
    } finally { if (request.current === controller) request.current = undefined }
  }
  const close = () => { if (active()) { cancel(); live.current.onClose() } }
  useKeyboard(event => {
    if (!active() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape') close()
    else if (event.name === 's') cycle('severity', severities.length)
    else if (event.name === 'f') cycle('source', sources.length)
    else if (event.name === 'return' || event.name === 'enter') open()
    else if (event.name === 'i') inspect()
    else if (event.name === 'd') void diskPreview()
    else if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(event.name)) move(event.name)
    else return
    event.preventDefault(); event.stopPropagation()
  })

  const selectedBatch = selected?.batch
  const visibleNotice = !selected && rows.length ? (selection.id === undefined ? 'Choose a diagnostic.' : 'Selection changed. Choose a diagnostic again.') : notice
  return <box width="100%" height="100%" minHeight={0} paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface} overflow="hidden">
    <text wrapMode="none" fg={theme.primary}>{fit(t('Problems') + separator + t('{0} matching', rows.length) + (snapshot.limited ? separator + t('limited capture') : ''))}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(t('↑↓ Choose · Enter Open live · I Inspect · D Disk preview · Esc Back'))}</text>
    <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      <Button focusable={false} isInputActive={active} onClick={() => cycle('severity', severities.length)}><text fg={theme.link} wrapMode="none">{t('S Severity')}: {t(title(severities[selection.severity]!))}</text></Button>
      <Button focusable={false} isInputActive={active} onClick={() => cycle('source', sources.length)}><text fg={theme.link} wrapMode="none">{t('F Source')}: {t(title(sources[selection.source]!))}</text></Button>
    </box>
    {!rows.length && <text fg={theme.muted} wrapMode="none">{t('No diagnostics match these filters.')}</text>}
    {rows.slice(start, start + page).map(item => <Button key={item.id} width="100%" height={1} flexShrink={0} focusable={false} isInputActive={active}
      onClick={() => { if (active() && live.current.problems === problems && problems.isRetained(item.batch)) change({ ...selectionRef.current, id: item.id }) }}>
      <text wrapMode="none" fg={selected?.id === item.id ? theme.primary : theme.foreground}>{fit(`${selected?.id === item.id ? marker : ' '} ` + [t(title(item.row.severity)), t(title(item.batch.source)), item.row.path ? location(item.row) : t('No source location'), item.row.message].join(separator))}</text>
    </Button>)}
    {selectedBatch && <>
      <text fg={theme.muted} wrapMode="none">{fit(`${t(freshness(selectedBatch))}${separator}${t('Revision')}: ${selectedBatch.revision ?? t('not reported')}${selectedBatch.limited ? separator + t('limited') : ''}`)}</text>
      <text fg={theme.muted} wrapMode="none">{fit(`${t('Receipt')}: ${selectedBatch.receipt}${selected?.row.producer ? separator + selected.row.producer : ''}`)}</text>
    </>}
    <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {selectedBatch?.freshness === 'live' && onOpenSource && <Button focusable={false} isInputActive={active} onClick={open}><text fg={theme.link}>{t('Open selected')}</text></Button>}
      {selected && onInspect && <Button focusable={false} isInputActive={active} onClick={inspect}><text fg={theme.link}>{t('Inspect evidence')}</text></Button>}
      {files && onInspect && selectedBatch && selectedBatch.source !== 'editor' && selected?.row.line !== undefined &&
        <Button focusable={false} isInputActive={active} onClick={diskPreview}><text fg={theme.link}>{t('Disk preview')}</text></Button>}
      <Button focusable={false} isInputActive={active} onClick={close}><text fg={theme.link}>{t('Back')}</text></Button>
    </box>
    {!!visibleNotice && <text fg={theme.warning} wrapMode="none">{fit(t(visibleNotice))}</text>}
  </box>
}
