import { useKeyboard } from '@opentui/react'
import type { KeyEvent } from '@opentui/core'
import React, { useEffect, useMemo, useRef, useState } from 'react'

import { useTerminalLayout } from '../../hooks/use-terminal-layout'
import { TerminalViewport } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextDocument, type OutputDocument } from '../../utils/output-document'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceSourceSelection } from '../../workspace/source-selection'
import type { WorkspaceFileEntry, WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { WorkspaceChangeEntry, WorkspaceGitPort } from '../../workspace/workspace-git'
import { Button } from '../button'
import { EditorPane, type EditorServices } from './editor-pane'
import { createScopedWorkspaceFiles } from '../../workspace/workspace-scope'
import { EditorFileActions } from './editor-file-actions'
import { EditorRecoveryScreen } from './editor-recovery-screen'
import type { EditorRecoverySnapshot } from '../../editor/editor-persistence'
import { WorkspaceReplaceScreen } from './workspace-replace-screen'
import { EditorTabs } from '../../editor/editor-tabs'
import { FileSearchScreen } from './file-search-screen'
import { createWorkspaceObservation, type WorkspaceObservation } from '../../workspace/workspace-observation'
import type { WorkspaceFileSnapshot } from '../../workspace/workspace-files'

type Mode = 'files' | 'changes'
export type { WorkspaceSourceSelection } from '../../workspace/source-selection'
export interface RepositoryBrowserScreenProps {
  manageScope?: boolean
  mode: Mode
  embedded?: boolean
  editorServices?: EditorServices
  observation?: WorkspaceObservation
  root: string
  files?: WorkspaceFilesPort
  git?: WorkspaceGitPort
  unavailable?: string
  suspended?: boolean
  isInputActive?(): boolean
  onClose(): void
  onModeChange(mode: Mode): void
  onInspect?(document: OutputDocument): void
  onAttachSelection?(selection: WorkspaceSourceSelection): void
  onEditorDirtyChange?(path: string, dirty: boolean): void
}
type Row = { key: string; path: string; label: string; file?: WorkspaceFileEntry; change?: WorkspaceChangeEntry }
type Capture = { document: OutputDocument; summary: string; file?: WorkspaceFileSnapshot; initialLine?: number; preview?: boolean }
const CAP = 256 * 1024
const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
const single = (text: string) => clean(text).replace(/\s+/g, ' ')
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Root/mode identity prevents even a pre-effect response from crossing workspaces. */
export function RepositoryBrowserScreen(props: RepositoryBrowserScreenProps) {
  return <RepositoryBrowser key={JSON.stringify([props.root, props.mode])} {...props} />
}

function RepositoryBrowser({ mode, manageScope = false, embedded = false, root, files: suppliedFiles, git, unavailable, suspended = false,
  onClose, onModeChange, onInspect, onAttachSelection, onEditorDirtyChange, isInputActive, editorServices, observation: suppliedObservation }: RepositoryBrowserScreenProps) {
  const [scope, setScope] = useState({ hidden: false, ignored: false })
  const files = useMemo(() => suppliedFiles && manageScope ? createScopedWorkspaceFiles(suppliedFiles, scope) : suppliedFiles, [suppliedFiles, manageScope, scope])
  const [fileActionsOpen, setFileActionsOpen] = useState(false)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [recoveries, setRecoveries] = useState<EditorRecoverySnapshot[]>([])
  useEffect(() => {
    let valid = true
    void editorServices?.persistence.listRecovery?.().then(records => { if (valid) setRecoveries(records) }).catch(error => { if (valid) setListNotice(`Recovery unavailable: ${errorText(error)}`) })
    return () => { valid = false }
  }, [editorServices])
  const [replaceOpen, setReplaceOpen] = useState(false)
  const isSuspended = () => isInputActive ? !isInputActive() : suspended
  const theme = useTheme()
  const { terminalWidth: width, terminalHeight: height } = useTerminalLayout()
  const wide = width >= 100 && height >= 24
  const page = Math.max(1, height - 10)
  const editorTabs = useMemo(() => new EditorTabs(), [root])
  const [tabsRevision, setTabsRevision] = useState(0)
  const [activeEditorPath, setActiveEditorPath] = useState<string>()
  const [searchMode, setSearchMode] = useState<'path' | 'text'>()
  const [searchOpen, setSearchOpen] = useState(false)
  const [pageOffset, setPageOffset] = useState<number>()
  const [directoryRevision, setDirectoryRevision] = useState<string>()
  const [directory, setDirectory] = useState('')
  const directoryRef = useRef('')
  const [rows, setRows] = useState<Row[]>([])
  const rowsRef = useRef<Row[]>([])
  const [selected, setSelected] = useState<string>()
  const selectedRef = useRef<string | undefined>(undefined)
  const [focus, setFocus] = useState<'list' | 'detail'>('list')
  const focusRef = useRef<'list' | 'detail'>('list')
  const [capture, setCapture] = useState<Capture>()
  const captureRef = useRef<Capture | undefined>(undefined)
  const [scroll, setScroll] = useState(0)
  const [selection, setSelection] = useState<{ anchor: number; line: number }>()
  const selectionRef = useRef<{ anchor: number; line: number } | undefined>(undefined)
  const [listState, setListState] = useState('Loading…')
  const [detailState, setDetailState] = useState('')
  const [listNotice, setListNotice] = useState('')
  const [freshness, setFreshness] = useState('Not captured')
  const listBusy = useRef(true)
  const detailBusy = useRef(false)
  const editorKeyboard = useRef<((event: KeyEvent) => void) | undefined>(undefined)
  const listRequest = useRef<AbortController | undefined>(undefined)
  const detailRequest = useRef<AbortController | undefined>(undefined)
  const alive = useRef(true)
  const disabled = unavailable || (mode === 'files' ? !files : !git)
  const observation = useMemo(() => suppliedObservation ?? (files ? createWorkspaceObservation(files, { intervalMs: 1500 }) : undefined), [files, suppliedObservation])
  const moveFocus = (next: 'list' | 'detail') => { focusRef.current = next; setFocus(next) }
  const cancelDetail = () => {
    detailRequest.current?.abort()
    detailRequest.current = undefined
    detailBusy.current = false
    setDetailState('')
  }
  const select = (row: Row) => {
    if (isSuspended() || disabled) return
    if (selectedRef.current !== row.key) cancelDetail()
    selectedRef.current = row.key
    setSelected(row.key)
  }
  const load = async (path = directoryRef.current, append = false) => {
    listRequest.current?.abort()
    cancelDetail()
    const controller = new AbortController()
    listRequest.current = controller
    listBusy.current = true
    setListState('Loading…')
    setListNotice('')
    try {
      if (disabled) { setListState(unavailable || 'Local service unavailable.'); return }
      let next: Row[]
      let notice = ''
      if (mode === 'files') {
        const result = await files!.listDirectory(path, controller.signal, append ? { offset: pageOffset, revision: directoryRevision } : undefined)
        if (!alive.current || controller.signal.aborted || listRequest.current !== controller) return
        setPageOffset(result.nextOffset); setDirectoryRevision(result.revision)
        next = [...result.entries].sort((a, b) =>
          Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name, undefined, { numeric: true }))
          .map((file) => ({ key: file.path, path: file.path, label: `${file.kind === 'directory' ? '▸ ' : ''}${file.name}${file.kind === 'directory' ? '/' : file.kind === 'symlink' ? ' (symlink)' : ''}`, file }))
        notice = result.truncated ? 'Directory listing capped; some entries are not shown.' : ''
      } else {
        const result = await git!.status(controller.signal)
        next = result.entries.map((change) => ({ key: change.id, path: change.path,
          label: `${change.group} · ${change.status} · ${change.previousPath ? `${change.previousPath} → ` : ''}${change.path}`, change }))
        notice = result.notice ?? ''
      }
      if (!alive.current || controller.signal.aborted || listRequest.current !== controller) return
      if (append) next = [...rowsRef.current, ...next.filter(row => !rowsRef.current.some(existing => existing.key === row.key))]
      rowsRef.current = next
      listBusy.current = false
      setRows(next)
      // Preserve a vanished identity: Enter must never silently retarget a row.
      if (selectedRef.current === undefined && next[0]) {
        selectedRef.current = next[0].key
        setSelected(next[0].key)
      }
      setListState(next.length ? '' : mode === 'files' ? 'Empty directory.' : notice ? 'Changes unavailable.' : 'No local changes.')
      setListNotice(notice)
      setFreshness(notice && !next.length && mode === 'changes' ? 'Last-seen observation · R Refresh' : editorServices ? 'Workspace observed · R Refresh' : 'Captured locally · R Refresh')
    } catch (error) {
      if (alive.current && !controller.signal.aborted && listRequest.current === controller) {
        rowsRef.current = []; setRows([])
        setFreshness('Last-seen observation · R Refresh')
        setListState(`Unable to load: ${errorText(error)}`)
      }
    } finally { if (listRequest.current === controller) listBusy.current = false }
  }
  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; listRequest.current?.abort(); detailRequest.current?.abort() }
  }, [files, git, unavailable])

  useEffect(() => {
    if (!observation || unavailable || suspended) return
    const paths = mode === 'files' ? [directory ? `${directory}/` : '', ...(capture?.file ? [capture.file.path] : [])] : []
    const stop = paths.length ? observation.subscribe(paths, () => { if (!listBusy.current) void load() }) : () => {}
    const timer = mode === 'changes' ? setInterval(() => { if (!listBusy.current) void load() }, 3000) : undefined
    timer?.unref?.()
    return () => { stop(); clearInterval(timer) }
  }, [observation, mode, directory, capture?.file?.path, unavailable, suspended])
  useEffect(() => () => { if (!suppliedObservation) observation?.dispose() }, [observation, suppliedObservation])

  const navigate = (path: string, selection?: string) => {
    directoryRef.current = path; setDirectory(path)
    selectedRef.current = selection; setSelected(selection)
    rowsRef.current = []; setRows([])
    cancelDetail()
    selectionRef.current = undefined; setSelection(undefined)
    moveFocus('list'); setScroll(0)
    void load(path)
  }
  const reveal = (path = activeEditorPath) => {
    if (!path || isSuspended()) return
    navigate(path.split('/').slice(0, -1).join('/'), path)
  }
  const parent = () => {
    if (!directoryRef.current) return
    const child = directoryRef.current
    navigate(child.split('/').slice(0, -1).join('/'), child)
  }
  const open = async (row: Row | undefined, initialLine?: number, preview = false) => {
    if (isSuspended() || disabled) return
    if (!row) { setDetailState('Choose an available entry first.'); return }
    if (row.file?.kind === 'directory') { navigate(row.path); return }
    cancelDetail()
    const controller = new AbortController()
    detailRequest.current = controller
    detailBusy.current = true
    moveFocus('detail'); setDetailState(`Loading ${row.path}…`)
    try {
      let text: string, truncated: boolean, summary: string, version: string | undefined
      let file: WorkspaceFileSnapshot | undefined
      if (row.file) {
        const result = await files!.readFile(row.path, controller.signal)
        file = result
        text = result.kind === 'binary' ? '' : result.text
        truncated = result.truncated
        version = result.revision
        summary = result.kind === 'binary' ? `Binary file · ${result.byteLength} bytes · no text preview.` : `${result.byteLength} bytes · read-only capture`
      } else {
        const result = await git!.diff(row.change!, controller.signal)
        text = result.text; truncated = result.truncated
        summary = result.notice || 'Read-only diff capture (not live)'
      }
      if (!alive.current || controller.signal.aborted || detailRequest.current !== controller) return
      // Defensive bound even for injected ports; service byte caps remain authoritative.
      const encoded = new TextEncoder().encode(text)
      const bounded = encoded.length > CAP ? new TextDecoder().decode(encoded.subarray(0, CAP)) : text
      truncated ||= encoded.length > CAP
      const notice = `${truncated ? 'Source incomplete; bounded preview. ' : ''}${summary}`
      const document = createTextDocument({
        id: `repository:${JSON.stringify([root, mode, row.key])}`, title: single(row.path),
        text: bounded, kind: mode === 'changes' ? 'diff' : 'text',
        availability: truncated ? 'limited' : 'retained', notice: single(notice),
        provenance: { source: 'capture', identity: row.path, version, freshness: 'captured', exact: !truncated },
        coverage: { captured: bounded.length, unit: 'characters', reasons: truncated ? ['Bounded local capture'] : [] },
      })
      const next = { document, summary: notice, file, initialLine, preview }
      detailBusy.current = false
      captureRef.current = next; setCapture(next); setScroll(0)
      selectionRef.current = undefined; setSelection(undefined)
      setDetailState('')
    } catch (error) {
      if (alive.current && !controller.signal.aborted && detailRequest.current === controller) {
        detailBusy.current = false
        setDetailState(`Unable to read ${row.path}: ${errorText(error)}`)
      }
    }
  }
  const openRecovery = (record: EditorRecoverySnapshot) => {
    if (isSuspended()) return
    const file: WorkspaceFileSnapshot = { path: record.path, text: record.baseText, kind: 'text', byteLength: Buffer.byteLength(record.baseText), truncated: false, revision: `sha256:${record.baseHash}:${Buffer.byteLength(record.baseText)}` }
    const opened = editorTabs.open(file)
    if (!opened.tab) { setListNotice(opened.reason!); return }
    if (opened.tab.buffer.snapshot().dirty) { setListNotice('Save or close the existing modified tab before restoring a different draft.'); return }
    opened.tab.buffer.restore(record)
    const restored = opened.tab.buffer.snapshot()
    onEditorDirtyChange?.(record.path, true)
    if (editorServices?.lifecycle) editorServices.lifecycle.track(restored)
    else editorServices?.persistence.enqueueRecovery?.(restored)
    const document = createTextDocument({ id: `recovery:${root}:${record.path}`, title: record.path, text: record.text })
    const next = { document, summary: 'Recovered draft · disk not written', file }
    captureRef.current = next; setCapture(next); setRecoveryOpen(false); moveFocus('detail')
  }
  const inspect = () => { if (!isSuspended() && !detailBusy.current && !detailState && captureRef.current) onInspect?.(captureRef.current.document) }
  const beginSelection = () => {
    if (!captureRef.current || detailBusy.current || detailState || focusRef.current !== 'detail') return
    const line = Math.max(0, Math.min(captureRef.current.document.lineCount - 1, scroll))
    const next = { anchor: line, line }
    selectionRef.current = next
    setSelection(next)
  }
  const clearSelection = () => { selectionRef.current = undefined; setSelection(undefined) }
  const attachSelection = () => {
    const active = selectionRef.current
    const current = captureRef.current
    if (!active || !current || !onAttachSelection) return
    const start = Math.min(active.anchor, active.line)
    const end = Math.max(active.anchor, active.line)
    const text = current.document.text.split('\n').slice(start, end + 1).join('\n')
    if (!text) return
    onAttachSelection({
      root, path: current.document.provenance?.identity ?? current.document.title, kind: mode,
      startLine: start + 1, endLine: end + 1, revision: current.document.provenance?.version,
      truncated: current.document.availability === 'limited', text,
    })
  }
  useKeyboard((event) => {
    if (isSuspended() || event.defaultPrevented || searchOpen || replaceOpen || recoveryOpen || fileActionsOpen) return
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'n') { setFileActionsOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'r') { setRecoveryOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'h') { setReplaceOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && (event.name === 'q' && !event.ctrl && focusRef.current === 'list' || event.ctrl && event.shift && event.name === 'f')) {
      setSearchMode(event.ctrl ? 'text' : 'path'); setSearchOpen(true); event.preventDefault(); return
    }
    if (mode === 'files' && event.ctrl && event.shift && event.name === 'l') { reveal(); event.preventDefault(); return }
    if (editorServices && mode === 'files' && captureRef.current?.file && focusRef.current === 'detail') { editorKeyboard.current?.(event); return }
    if (event.ctrl || event.meta || event.option) return
    const key = event.name
    if (key === 'escape') {
      if (selectionRef.current) clearSelection()
      else if (focusRef.current === 'detail') moveFocus('list')
      else onClose()
    } else if (key === 'v' && focusRef.current === 'detail') beginSelection()
    else if (key === 'a' && focusRef.current === 'detail') attachSelection()
    else if (key === 'tab') moveFocus(focusRef.current === 'list' ? 'detail' : 'list')
    else if (key === 'r') { if (!disabled) void load() }
    else if (key === 'm' && pageOffset !== undefined) { void load(directoryRef.current, true) }
    else if (key === 'm' && pageOffset !== undefined && mode === 'files') { void load(directoryRef.current, true) }
    else if (key === 'backspace' && mode === 'files') { if (!disabled) parent() }
    else if (key === 'i' && onInspect) inspect()
    else if (key === 'return') {
      if (!listBusy.current && !listState && !disabled) void open(rowsRef.current.find((row) => row.key === selectedRef.current))
    } else if (['up', 'down', 'pageup', 'pagedown'].includes(key)) {
      const direction = key === 'up' || key === 'pageup' ? -1 : 1
      const step = direction * (key.startsWith('page') ? page : 1)
      if (focusRef.current === 'detail') {
        const active = selectionRef.current
        if (active) {
          const lineCount = captureRef.current?.document.lineCount ?? 0
          const nextLine = Math.max(0, Math.min(lineCount - 1, active.line + step))
          const next = { ...active, line: nextLine }
          selectionRef.current = next; setSelection(next)
          const visible = Math.max(1, page - 1)
          if (nextLine < scroll) setScroll(nextLine)
          else if (nextLine >= scroll + visible) setScroll(Math.max(0, nextLine - visible + 1))
        } else {
          setScroll((value) => Math.max(0, Math.min(Math.max(0, (captureRef.current?.document.lineCount ?? 0) - page), value + step)))
        }
      } else if (!listBusy.current && !listState) {
        const index = rowsRef.current.findIndex((row) => row.key === selectedRef.current)
        const next = rowsRef.current[Math.max(0, Math.min(rowsRef.current.length - 1, index < 0 ? 0 : index + step))]
        if (next) select(next)
      }
    } else return
    event.preventDefault()
  })
  const fit = (text: string, cells = width - 2) => sliceTextCells(single(text), 0, Math.max(1, cells))
  const index = rows.findIndex((row) => row.key === selected)
  const offset = Math.max(0, Math.min(Math.max(0, index) - Math.floor(page / 2), rows.length - page))
  const listWidth = wide ? Math.max(30, Math.floor((width - 3) * 0.38)) : width - 2
  const detailWidth = wide ? width - listWidth - 4 : width - 2
  const line = (text: string, cells: number, primary = false) => <text wrapMode="none" fg={primary ? theme.primary : theme.foreground}>{fit(text, cells)}</text>
  const searchPanel = searchMode ? <FileSearchScreen root={root} tabs={editorTabs} files={files!} mode={searchMode} suspended={suspended || !searchOpen} isInputActive={() => searchOpen && !isSuspended()} onClose={() => setSearchOpen(false)} onOpen={(path, line) => { setSearchOpen(false); void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }, line) }} /> : null
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    {!embedded && <box flexDirection="row" gap={2} height={1} flexShrink={0}>
      <Button focusable={false} onClick={() => { if (!isSuspended()) onClose() }}><text fg={theme.link}>Back</text></Button>
      {(['files', 'changes'] as const).map((item) => <Button key={item} focusable={false} onClick={() => { if (!isSuspended()) onModeChange(item) }}><text fg={mode === item ? theme.primary : theme.link}>{item === 'files' ? 'Files' : 'Changes'}</text></Button>)}
    </box>}
    {line(`Project · ${root}`, width - 2)}
    {line(freshness, width - 2)}
    {line(`↑↓ Move · Enter Open · Tab Pane · R Refresh · Esc Back${onAttachSelection ? ' · V Select · A Add context' : ''}`, width - 2)}
    {line(`${mode === 'files' ? `/${directory} · Backspace Parent` : 'Local Changes'}${onInspect ? ' · I Inspect capture' : ''}`, width - 2)}
    <box flexDirection="row" flexGrow={1} minHeight={0}>
      {(wide || focus === 'list') && <box width={listWidth} flexDirection="column" overflow="hidden">
        {line(`${focus === 'list' ? '› ' : ''}${mode === 'files' ? 'Files' : 'Changes'} · ${rows.length} entries`, listWidth, true)}
        {listState ? line(listState, listWidth) : rows.slice(offset, offset + page).map((row) =>
          <text key={row.key} wrapMode="none" fg={selected === row.key ? theme.primary : theme.foreground}
            onMouseDown={() => { if (!isSuspended()) { moveFocus('list'); select(row); if (editorServices && mode === 'files' && row.file?.kind !== 'directory') void open(row, undefined, true) } }}>{fit(`${selected === row.key ? '›' : ' '} ${row.label}`, listWidth)}</text>)}
        {!!listNotice && line(listNotice, listWidth)}
        {pageOffset !== undefined && <Button onClick={() => { if (!isSuspended()) void load(directoryRef.current, true) }}><text fg={theme.link}>M Load next directory page</text></Button>}
        {editorServices && mode === 'files' && <Button focusable={false} onClick={() => reveal()}><text fg={theme.link}>Reveal active · Ctrl+Shift+L</text></Button>}
        {editorServices && mode === 'files' && <Button focusable={false} onClick={() => { if (!isSuspended()) setFileActionsOpen(true) }}><text fg={theme.link}>New / Save As / Move / Delete · Ctrl+Shift+N</text></Button>}
        {!!recoveries.length && mode === 'files' && <Button focusable={false} onClick={() => { if (!isSuspended()) setRecoveryOpen(true) }}><text fg={theme.warning}>Recover drafts · {recoveries.length} · Ctrl+Shift+R</text></Button>}
        {manageScope && mode === 'files' && <box flexDirection="row" gap={1}><Button focusable={false} onClick={() => { if (!isSuspended()) setScope(value => ({ ...value, hidden: !value.hidden })) }}><text>Hidden {scope.hidden ? 'on' : 'off'}</text></Button><Button focusable={false} onClick={() => { if (!isSuspended()) setScope(value => ({ ...value, ignored: !value.ignored })) }}><text>Ignored {scope.ignored ? 'on' : 'off'}</text></Button></box>}
        {editorServices && mode === 'files' && <Button focusable={false} onClick={() => { if (!isSuspended()) setReplaceOpen(true) }}><text fg={theme.link}>Project Replace · Ctrl+Shift+H</text></Button>}
        {editorServices && mode === 'files' && line('Q Quick Open · Ctrl+Shift+F Search', listWidth)}
      </box>}
      {wide && <box width={1} />}
      <box visible={wide || focus === 'detail'} width={detailWidth} height="100%" flexDirection="column" overflow="hidden">
        {editorServices && files && mode === 'files' && capture?.file ? <TerminalViewport.Provider value={{ width: detailWidth, height: Math.max(1, height - 5) }}><EditorPane root={root} editorTabs={editorTabs} tabsRevision={tabsRevision} onActivePathChange={setActiveEditorPath} onReveal={reveal} onOpen={(path, line) => { void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }, line) }} snapshot={capture.file} preview={capture.preview} observation={observation} onDirtyChange={onEditorDirtyChange} initialLine={capture.initialLine} files={files} services={editorServices} active={focus === 'detail' && !suspended && !searchOpen && !replaceOpen && !recoveryOpen && !fileActionsOpen} registerKeyboard={handler => { editorKeyboard.current = handler; return () => { if (editorKeyboard.current === handler) editorKeyboard.current = undefined } }} isInputActive={() => !searchOpen && !replaceOpen && !recoveryOpen && !fileActionsOpen && focusRef.current === 'detail' && !isSuspended()} onLeave={() => moveFocus('list')} onAttach={onAttachSelection} /></TerminalViewport.Provider> : <>
        {line(`${focus === 'detail' ? '› ' : ''}Read-only · ${capture?.document.title ?? 'Preview'}`, detailWidth, true)}
        {selection && line(`Selecting lines ${Math.min(selection.anchor, selection.line) + 1}–${Math.max(selection.anchor, selection.line) + 1} · A Add context · V reset · Esc cancel`, detailWidth, true)}
        {!selection && capture && onAttachSelection && line('V Select source lines · ↑↓ scroll · I Inspect', detailWidth)}
        {detailState ? line(detailState, detailWidth) : capture ? <>
          {line(capture.summary, detailWidth)}
          {capture.document.range(scroll, Math.max(1, page - 1)).map((text, i) => {
            const lineIndex = scroll + i
            const selectedLine = selection && lineIndex >= Math.min(selection.anchor, selection.line) && lineIndex <= Math.max(selection.anchor, selection.line)
            const activeLine = selection?.line === lineIndex
            return <text key={`${lineIndex}`} wrapMode="none" fg={selectedLine ? theme.primary : theme.foreground}>{`${activeLine ? '›' : selectedLine ? '◆' : ' '} ${lineIndex + 1} ${sliceTextCells(clean(text), 0, Math.max(1, detailWidth - String(lineIndex + 1).length - 2))}`}</text>
          })}
          {line(`Lines ${scroll + 1}–${Math.min(capture.document.lineCount, scroll + page - 1)} / ${capture.document.lineCount} · horizontally clipped`, detailWidth)}
        </> : line('Select an entry and press Enter.', detailWidth)}
        </>}
      </box>
    </box>
    {fileActionsOpen && editorServices && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={23}><EditorFileActions tabs={editorTabs} path={activeEditorPath} services={editorServices} isInputActive={() => fileActionsOpen && !isSuspended()} onClose={() => setFileActionsOpen(false)} onOpen={path => { void load(); void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }) }} onRemoved={path => { editorTabs.entries.delete(path); onEditorDirtyChange?.(path, false); const remaining = editorTabs.entries.values().next().value; const next = remaining ? { document: createTextDocument({ id: `file:${remaining.snapshot.path}`, title: remaining.snapshot.path, text: remaining.snapshot.text }), summary: 'Retained editor', file: remaining.snapshot } : undefined; captureRef.current = next; setCapture(next); setActiveEditorPath(remaining?.snapshot.path); moveFocus('list'); void load() }} /></box>}
    {recoveryOpen && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={22}><EditorRecoveryScreen records={recoveries} isInputActive={() => recoveryOpen && !isSuspended()} onOpen={openRecovery} onClose={() => setRecoveryOpen(false)} /></box>}
    {replaceOpen && files && <box position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={21}><WorkspaceReplaceScreen root={root} files={files} tabs={editorTabs} active={!isSuspended()} isInputActive={() => replaceOpen && !isSuspended()} onClose={() => setReplaceOpen(false)} onApplied={paths => { setTabsRevision(value => value + 1); for (const path of paths) { const tab = editorTabs.entries.get(path); if (tab) { const state = tab.buffer.snapshot(); onEditorDirtyChange?.(path, state.dirty); if (editorServices?.lifecycle) editorServices.lifecycle.track(state); else editorServices?.persistence.enqueueRecovery?.(state) } }; if (!captureRef.current?.file && paths[0]) { const first = editorTabs.entries.get(paths[0]); if (first) { const document = createTextDocument({ id: `replacement:${root}:${paths[0]}`, title: paths[0], text: first.snapshot.text }); const next = { document, summary: 'Modified replacement buffers', file: first.snapshot }; captureRef.current = next; setCapture(next) } } }} /></box>}
    {searchPanel && <box visible={searchOpen} position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={20}>{searchPanel}</box>}
  </box>
}
