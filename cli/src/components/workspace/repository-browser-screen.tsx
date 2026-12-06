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
import type { WorkspaceChangeEntry, WorkspaceGitComparison, WorkspaceGitPort } from '../../workspace/workspace-git'
import type { WorkspaceGitIndexPort } from '../../workspace/workspace-git-index'
import type { WorkspaceGitCommitPort } from '../../workspace/workspace-git-commit'
import type { WorkspaceGitDiscardPort } from '../../workspace/workspace-git-discard'
import { WorkspaceGitActionPanel } from './workspace-git-action-panel'
import { WorkspaceGitDiscardRecoveryList } from './workspace-git-discard-recovery-list'
import { createReviewSelection, reviewAnchor, reviewHunkLines, type WorkspaceReviewAnchor, type WorkspaceReviewNote, type WorkspaceReviewPort } from '../../workspace/workspace-review'
import { WorkspaceReviewInput, WorkspaceReviewNotes } from './workspace-review-panel'
import { WorkspaceGitIndexPanel } from './workspace-git-index-panel'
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
  gitIndex?: WorkspaceGitIndexPort
  gitCommit?: WorkspaceGitCommitPort
  gitDiscard?: WorkspaceGitDiscardPort
  reviewStore?: WorkspaceReviewPort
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
type Capture = { document: OutputDocument; summary: string; file?: WorkspaceFileSnapshot; change?: WorkspaceChangeEntry; initialLine?: number; preview?: boolean }
type ChangeFilter = 'all' | 'staged' | 'unstaged'
type ChangesModal = { kind: 'branch' | 'notes' | 'commit' | 'discard-recovery' } | { kind: 'comment'; anchor: WorkspaceReviewAnchor }
  | { kind: 'index'; entry: WorkspaceChangeEntry } | { kind: 'discard'; entry: WorkspaceChangeEntry } | { kind: 'restore-discard'; id: string }
const CAP = 256 * 1024
const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
const single = (text: string) => clean(text).replace(/\s+/g, ' ')
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Root/mode identity prevents even a pre-effect response from crossing workspaces. */
export function RepositoryBrowserScreen(props: RepositoryBrowserScreenProps) {
  return <RepositoryBrowser key={JSON.stringify([props.root, props.mode])} {...props} />
}

function RepositoryBrowser({ mode, manageScope = false, embedded = false, root, files: suppliedFiles, git, gitIndex, gitCommit, gitDiscard, reviewStore, unavailable, suspended = false,
  onClose, onModeChange, onInspect, onAttachSelection, onEditorDirtyChange, isInputActive, editorServices, observation: suppliedObservation }: RepositoryBrowserScreenProps) {
  const [changeFilter, setChangeFilter] = useState<ChangeFilter>('all')
  const filterRef = useRef<ChangeFilter>('all')
  const [comparison, setComparison] = useState<WorkspaceGitComparison>()
  const branchRef = useRef<string | undefined>(undefined)
  const changesModalRef = useRef<ChangesModal | undefined>(undefined)
  const [changesModal, setChangesModal] = useState<ChangesModal>()
  const showChangesModal = (value?: ChangesModal) => { changesModalRef.current = value; setChangesModal(value) }
  const [reviewNotice, setReviewNotice] = useState('')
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
  // The live shell owns focus across a terminal batch (e.g. F5 then A).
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
  const scrollRef = useRef(0)
  const [scroll, renderScroll] = useState(0)
  const setScroll = (next: number | ((previous: number) => number)) => {
    scrollRef.current = typeof next === 'number' ? next : next(scrollRef.current)
    renderScroll(scrollRef.current)
  }
  const [selection, setSelection] = useState<{ anchor: number; line: number }>()
  const selectionRef = useRef<{ anchor: number; line: number } | undefined>(undefined)
  const [listState, setListState] = useState('Loading…')
  const detailStateRef = useRef('')
  const [detailState, renderDetailState] = useState('')
  const setDetailState = (message: string) => { detailStateRef.current = message; renderDetailState(message) }
  const [listNotice, setListNotice] = useState('')
  const [freshness, setFreshness] = useState('Not captured')
  const listBusy = useRef(true)
  const queuedListRefresh = useRef(false)
  const previousSuspension = useRef(suspended)
  const detailBusy = useRef(false)
  const editorKeyboard = useRef<((event: KeyEvent) => void) | undefined>(undefined)
  const listRequest = useRef<AbortController | undefined>(undefined)
  const detailRequest = useRef<AbortController | undefined>(undefined)
  const historyRequest = useRef<AbortController | undefined>(undefined)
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
    queuedListRefresh.current = false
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
        const branch = branchRef.current
        const result = branch && git!.compare ? await git!.compare(branch, controller.signal) : await git!.status(controller.signal)
        if (!alive.current || controller.signal.aborted || listRequest.current !== controller) return
        setComparison(result.comparison)
        next = result.entries.filter(change => branch || filterRef.current === 'all' ||
          (filterRef.current === 'staged' ? change.group === 'staged' : change.group !== 'staged')).map((change) => ({ key: change.id, path: change.path,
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
      const emptyChanges = branchRef.current ? 'No changes in the comparison.' : filterRef.current === 'all' ? 'No local changes.' : `No ${filterRef.current} changes.`
      setListState(next.length ? '' : mode === 'files' ? 'Empty directory.' : notice ? 'Changes unavailable.' : emptyChanges)
      setListNotice(notice)
      setFreshness(notice && !next.length && mode === 'changes' ? 'Last-seen observation · R Refresh' : editorServices ? 'Workspace observed · R Refresh' : 'Captured locally · R Refresh')
    } catch (error) {
      if (alive.current && !controller.signal.aborted && listRequest.current === controller) {
        rowsRef.current = []; setRows([])
        setFreshness('Last-seen observation · R Refresh')
        setListState(`Unable to load: ${errorText(error)}`)
      }
    } finally {
      if (listRequest.current === controller) {
        listBusy.current = false
        if (alive.current && !controller.signal.aborted && queuedListRefresh.current) void load()
      }
    }
  }
  useEffect(() => {
    alive.current = true
    void load()
    return () => { alive.current = false; listRequest.current?.abort(); detailRequest.current?.abort(); historyRequest.current?.abort() }
  }, [files, git, unavailable])

  useEffect(() => {
    if (!observation || unavailable || suspended) return
    const paths = mode === 'files' ? [directory ? `${directory}/` : '', ...(capture?.file ? [capture.file.path] : [])] : []
    const refresh = () => { if (listBusy.current) queuedListRefresh.current = true; else void load() }
    const stop = paths.length ? observation.subscribe(paths, refresh) : () => {}
    const timer = mode === 'changes' ? setInterval(() => { if (!branchRef.current) refresh() }, 3000) : undefined
    timer?.unref?.()
    return () => { stop(); clearInterval(timer) }
  }, [observation, mode, directory, capture?.file?.path, unavailable, suspended])
  useEffect(() => {
    if (previousSuspension.current && !suspended && observation && !unavailable) {
      if (listBusy.current) queuedListRefresh.current = true
      else void load()
    }
    previousSuspension.current = suspended
  }, [suspended, observation, unavailable])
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
    selectionRef.current = undefined; setSelection(undefined)
    setReviewNotice('')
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
        text = result.text; truncated = result.truncated; version = result.revision
        summary = [result.base && result.target ? `${result.base.slice(0, 12)} → ${result.target.slice(0, 12)}` : '',
          result.notice || 'Read-only diff capture (not live)'].filter(Boolean).join(' · ')
      }
      if (!alive.current || controller.signal.aborted || detailRequest.current !== controller) return
      // Defensive bound even for injected ports; service byte caps remain authoritative.
      const encoded = new TextEncoder().encode(text)
      const bounded = encoded.length > CAP ? new TextDecoder().decode(encoded.subarray(0, CAP)) : text
      truncated ||= encoded.length > CAP
      const notice = `${truncated ? 'Source incomplete; bounded preview. ' : ''}${summary}`
      const document = createTextDocument({
        id: `repository:${JSON.stringify([root, mode, row.key, version ?? null])}`, title: single(row.path),
        text: bounded, kind: mode === 'changes' ? 'diff' : 'text',
        availability: truncated ? 'limited' : 'retained', notice: single(notice),
        provenance: { source: 'capture', identity: row.path, version, freshness: 'captured', exact: !truncated },
        coverage: { captured: bounded.length, unit: 'characters', reasons: truncated ? ['Bounded local capture'] : [] },
      })
      const next = { document, summary: notice, file, change: row.change, initialLine, preview }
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
  const inspect = () => { if (!isSuspended() && !detailBusy.current && !detailStateRef.current && captureRef.current) onInspect?.(captureRef.current.document) }
  const beginSelection = () => {
    if (!captureRef.current || detailBusy.current || detailStateRef.current || focusRef.current !== 'detail') return
    const line = Math.max(0, Math.min(captureRef.current.document.lineCount - 1, scrollRef.current))
    const next = { anchor: line, line }
    selectionRef.current = next
    setSelection(next)
  }
  const clearSelection = () => { selectionRef.current = undefined; setSelection(undefined) }
  const selectedSource = (): WorkspaceSourceSelection | undefined => {
    const active = selectionRef.current
    const current = captureRef.current
    if (!active || !current || isSuspended() || detailBusy.current || detailStateRef.current) return
    const start = Math.min(active.anchor, active.line)
    const end = Math.max(active.anchor, active.line)
    const text = current.document.text.split('\n').slice(start, end + 1).join('\n')
    if (!text) return
    return {
      root, path: current.document.provenance?.identity ?? current.document.title, kind: mode,
      startLine: start + 1, endLine: end + 1, revision: current.document.provenance?.version,
      truncated: current.document.availability === 'limited', text,
    }
  }
  const attachSelection = () => {
    const selection = selectedSource()
    if (selection) onAttachSelection?.(selection)
  }
  const switchComparison = (branch?: string) => {
    branchRef.current = branch
    setComparison(undefined)
    selectedRef.current = undefined; setSelected(undefined)
    cancelDetail(); clearSelection(); moveFocus('list')
    showChangesModal(); void load()
  }
  const toggleChangeFilter = () => {
    if (branchRef.current) { switchComparison(); return }
    const next = filterRef.current === 'all' ? 'staged' : filterRef.current === 'staged' ? 'unstaged' : 'all'
    filterRef.current = next; setChangeFilter(next); switchComparison()
  }
  const noteRevision = (note: WorkspaceReviewNote) => {
    const candidates = rowsRef.current.filter(row => row.path === note.path && (!note.rowKey || note.rowKey === row.key))
    if (candidates.some(row => row.change?.basis?.revision === note.revision)) return note.revision
    return candidates.length === 1 ? candidates[0]?.change?.basis?.revision : undefined
  }
  const captureEntry = () => focusRef.current === 'detail' && !detailBusy.current && !detailStateRef.current ? captureRef.current?.change : undefined
  const retained = (kind: 'history' | 'blame') => {
    const row = focusRef.current === 'detail' ? undefined : rowsRef.current.find(item => item.key === selectedRef.current)
    const target = row?.path ?? captureRef.current?.change?.path
    const command = git?.[kind]
    if (!target || row?.file?.kind === 'directory' || !command || !onInspect) return
    historyRequest.current?.abort()
    const controller = new AbortController()
    historyRequest.current = controller
    const capturedRow = row ?? captureRef.current
    const stillSelected = () => !controller.signal.aborted && alive.current && !isSuspended() && !changesModalRef.current &&
      (row ? focusRef.current === 'list' && rowsRef.current.find(item => item.key === selectedRef.current)?.key === row.key : focusRef.current === 'detail' && captureRef.current === capturedRow)
    void command(target, controller.signal).then(result => {
      if (!stillSelected()) return
      onInspect(createTextDocument({ id: `git:${kind}:${target}:${result.revision ?? 'unavailable'}`, title: `${kind === 'history' ? 'History' : 'Blame'} · ${single(target)}`,
        text: result.text, notice: `${result.revision ? `Captured HEAD ${result.revision} · ` : ''}${result.notice ?? 'Read-only Git observation'}`,
        availability: result.truncated ? 'limited' : 'retained' }))
    }).catch(error => { if (stillSelected()) setListNotice(errorText(error)) })
  }
  const effectApplied = (notice: string) => {
    clearSelection()
    setReviewNotice(notice)
    void load()
  }
  const jumpHunk = (direction: 1 | -1) => {
    if (detailBusy.current || detailStateRef.current || !captureRef.current) return
    const lines = reviewHunkLines(captureRef.current.document.text).map(line => line - 1)
    const position = direction === 1 ? lines.find(line => line > scrollRef.current) : lines.findLast(line => line < scrollRef.current)
    if (position !== undefined) { clearSelection(); setScroll(position) }
  }
  useKeyboard((event) => {
    if (isSuspended() || event.defaultPrevented || changesModalRef.current || searchOpen || replaceOpen || recoveryOpen || fileActionsOpen) return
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
    } else if (key === 'b' && mode === 'changes' && git?.compare) showChangesModal({ kind: 'branch' })
    else if (key === 's' && mode === 'changes') toggleChangeFilter()
    else if ((key === 'h' || key === 'l') && git) retained(key === 'h' ? 'history' : 'blame')
    else if ((key === '[' || key === ']') && mode === 'changes' && focusRef.current === 'detail') jumpHunk(key === ']' ? 1 : -1)
    else if (key === 'n' && mode === 'changes' && reviewStore) showChangesModal({ kind: 'notes' })
    else if (key === 'c' && mode === 'changes' && reviewStore && focusRef.current === 'detail') {
      const source = selectedSource()
      const anchor = source && captureRef.current && reviewAnchor(source, captureRef.current.document.text)
      if (anchor) showChangesModal({ kind: 'comment', anchor: { ...anchor, rowKey: captureRef.current?.change?.id } })
      else setReviewNotice('Select one complete, versioned diff hunk or a range inside it.')
    } else if (key === 'g' && mode === 'changes' && gitIndex && !branchRef.current) {
      const entry = captureEntry()
      if (entry && !entry.notice && entry.basis?.kind === 'live' && entry.group !== 'conflict') showChangesModal({ kind: 'index', entry })
    } else if (key === 'd' && mode === 'changes' && gitDiscard && !branchRef.current) {
      const entry = captureEntry()
      if (entry?.group === 'unstaged' && entry.basis?.kind === 'live' && !entry.notice) showChangesModal({ kind: 'discard', entry })
      else setReviewNotice('Open a live unstaged file before previewing discard.')
    } else if (key === 'u' && mode === 'changes' && gitDiscard && !branchRef.current) showChangesModal({ kind: 'discard-recovery' })
    else if (key === 'p' && mode === 'changes' && gitCommit && !branchRef.current) showChangesModal({ kind: 'commit' })
    else if (key === 'v' && focusRef.current === 'detail') beginSelection()
    else if (key === 'a' && focusRef.current === 'detail') attachSelection()
    else if (key === 'tab') moveFocus(focusRef.current === 'list' ? 'detail' : 'list')
    else if (key === 'r') { if (!disabled) void load() }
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
          if (nextLine < scrollRef.current) setScroll(nextLine)
          else if (nextLine >= scrollRef.current + visible) setScroll(Math.max(0, nextLine - visible + 1))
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
    {line(`${mode === 'files' ? `/${directory} · Backspace Parent` : branchRef.current ? `Compare ${branchRef.current} · ${comparison ? `${comparison.base.slice(0, 12)} → ${comparison.target.slice(0, 12)} · ` : ''}S Local` : `Local Changes · ${changeFilter} · S Scope${git?.compare ? ' · B Compare' : ''}`}${onInspect ? ' · I Inspect capture' : ''}`, width - 2)}
    {mode === 'changes' && (reviewStore || gitIndex || git?.history) && line([
      '[ ] Hunk', gitIndex && !branchRef.current ? 'G Index preview' : '', reviewStore ? 'C Comment · N Notes' : '', git?.history ? 'H History · L Blame' : '',
    ].filter(Boolean).join(' · '), width - 2)}
    {mode === 'changes' && !branchRef.current && (gitDiscard || gitCommit) && line([
      gitDiscard ? 'D Discard preview · U Discard recovery' : '', gitCommit ? 'P Commit staged' : '',
    ].filter(Boolean).join(' · '), width - 2)}
    {!!reviewNotice && line(reviewNotice, width - 2)}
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
    {fileActionsOpen && editorServices && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={23}><EditorFileActions tabs={editorTabs} path={activeEditorPath} services={editorServices} isInputActive={() => fileActionsOpen && !isSuspended()} onClose={() => setFileActionsOpen(false)} onOpen={path => { void load(); void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }) }} onRemoved={path => { editorTabs.close(path); onEditorDirtyChange?.(path, false); const remaining = editorTabs.entries.values().next().value; const next = remaining ? { document: createTextDocument({ id: `file:${remaining.snapshot.path}`, title: remaining.snapshot.path, text: remaining.snapshot.text }), summary: 'Retained editor', file: remaining.snapshot } : undefined; captureRef.current = next; setCapture(next); setActiveEditorPath(remaining?.snapshot.path); moveFocus('list'); void load() }} /></box>}
    {recoveryOpen && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={22}><EditorRecoveryScreen records={recoveries} isInputActive={() => recoveryOpen && !isSuspended()} onOpen={openRecovery} onClose={() => setRecoveryOpen(false)} /></box>}
    {replaceOpen && files && <box position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={21}><WorkspaceReplaceScreen root={root} files={files} tabs={editorTabs} services={editorServices} active={!isSuspended()} isInputActive={() => replaceOpen && !isSuspended()} onClose={() => setReplaceOpen(false)} onApplied={paths => { setTabsRevision(value => value + 1); for (const path of paths) { const tab = editorTabs.entries.get(path); if (tab) onEditorDirtyChange?.(path, tab.buffer.snapshot().dirty) }; if (!captureRef.current?.file && paths[0]) { const first = editorTabs.entries.get(paths[0]); if (first) { const document = createTextDocument({ id: `replacement:${root}:${paths[0]}`, title: paths[0], text: first.snapshot.text }); const next = { document, summary: 'Modified replacement buffers', file: first.snapshot }; captureRef.current = next; setCapture(next) } } }} /></box>}
    {changesModal && <box position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={24}>
      {changesModal.kind === 'branch' && <WorkspaceReviewInput title="Compare merge base of ref and captured HEAD → captured HEAD" placeholder="Ref, e.g. main" initial={branchRef.current} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={switchComparison} />}
      {changesModal.kind === 'comment' && reviewStore && <WorkspaceReviewInput title={`Review note · ${changesModal.anchor.path}:${changesModal.anchor.newLine ?? changesModal.anchor.oldLine ?? changesModal.anchor.startLine}`} placeholder="What should the agent revise?" active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={async text => {
        await reviewStore.add(changesModal.anchor, text)
        if (alive.current && changesModalRef.current === changesModal) { showChangesModal({ kind: 'notes' }); setReviewNotice('Review note saved. No prompt was sent.') }
      }} />}
      {changesModal.kind === 'notes' && reviewStore && <WorkspaceReviewNotes store={reviewStore} width={width} height={height} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} revision={noteRevision} onAttach={note => {
        if (isSuspended() || !onAttachSelection) return
        onAttachSelection(createReviewSelection(root, note, noteRevision(note))); showChangesModal(); setReviewNotice('Review note added to composer context. Nothing was sent.')
      }} />}
      {changesModal.kind === 'index' && gitIndex && <WorkspaceGitIndexPanel port={gitIndex} entry={changesModal.entry} width={width} height={height} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onApplied={() => { showChangesModal(); effectApplied('Index updated. Refreshing live changes; retained diff is historical.') }} />}
      {changesModal.kind === 'discard-recovery' && gitDiscard && <WorkspaceGitDiscardRecoveryList port={gitDiscard} width={width} height={height}
        active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()}
        onSelect={id => showChangesModal({ kind: 'restore-discard', id })} />}
      {(changesModal.kind === 'discard' || changesModal.kind === 'restore-discard') && gitDiscard && <WorkspaceGitActionPanel
        key={changesModal.kind === 'discard' ? 'discard' : changesModal.id}
        title={changesModal.kind === 'discard' ? 'Discard unstaged changes · restore index bytes' : 'Restore a private discard recovery record'}
        action={changesModal.kind === 'discard' ? 'Discard' : 'Restore'}
        confirmLabel={changesModal.kind === 'discard' ? 'Discard reviewed worktree changes' : 'Restore reviewed worktree bytes'} width={width} height={height}
        suspended={suspended} active={() => changesModalRef.current === changesModal && !isSuspended()}
        onClose={() => showChangesModal(changesModal.kind === 'restore-discard' ? { kind: 'discard-recovery' } : undefined)} onApplied={effectApplied}
        preview={async signal => {
          const result = changesModal.kind === 'discard' ? await gitDiscard.preview(changesModal.entry, signal) : await gitDiscard.previewRecovery(changesModal.id, signal)
          return result.kind !== 'ready' ? result : { kind: 'ready', token: result.token,
            facts: [result.path, changesModal.kind === 'discard' ? 'Index and HEAD stay unchanged. Private recovery is required before writing.' : 'Index and HEAD stay unchanged. The original verified postimage is required.'],
            documents: [{ label: 'Current worktree', text: result.before }, { label: changesModal.kind === 'discard' ? 'Proposed worktree (index)' : 'Proposed worktree (retained bytes)', text: result.after }] }
        }}
        apply={async (token, _, signal, active) => {
          const result = await gitDiscard.apply(token, signal, active)
          if (result.kind === 'applied') return { kind: 'applied', notice: `Discarded unstaged changes in ${result.path}. Private recovery: ${result.recoveryId}.` }
          if (result.kind === 'restored') return { kind: 'applied', notice: result.notice ?? `Restored the retained bytes for ${result.path}.` }
          return { kind: result.kind, notice: result.kind === 'uncertain' ? `${result.notice} Recovery ID: ${result.recoveryId}` : result.notice }
        }} />}
      {changesModal.kind === 'commit' && gitCommit && <WorkspaceGitActionPanel
        title="Commit the complete staged tree" action="Commit" confirmLabel="Commit reviewed tree locally" width={width} height={height}
        requiresMessage suspended={suspended} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onApplied={effectApplied}
        preview={async signal => {
          const result = await gitCommit.preview(signal)
          return result.kind !== 'ready' ? result : { kind: 'ready', token: result.token,
            facts: [`Branch ${result.branch}`, `Parent ${result.head ?? '(unborn)'}`, `Tree ${result.tree}`, `${result.paths.length} staged paths · no push`],
            documents: [{ label: 'Complete staged patch', text: result.diff }, { label: 'Every staged path', text: result.paths.map(path => JSON.stringify(path)).join('\n') }] }
        }}
        apply={async (token, message, signal, active) => {
          const result = await gitCommit.apply(token, message, signal, active)
          return result.kind === 'applied' ? { kind: 'applied', notice: result.notice ?? `Committed ${result.oid} on ${result.branch}. Nothing was pushed.` }
            : { kind: result.kind === 'unknown' ? 'uncertain' : 'refused', notice: result.notice }
        }} />}
    </box>}
    {searchPanel && <box visible={searchOpen} position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={20}>{searchPanel}</box>}
  </box>
}
