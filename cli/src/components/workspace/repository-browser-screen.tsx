import { useKeyboard } from '@opentui/react'
import { TextAttributes, type BoxRenderable, type KeyEvent } from '@opentui/core'
import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'

import { useTerminalLayout } from '../../hooks/use-terminal-layout'
import { EditorViews, useEditorLayout } from './editor-views'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextDocument, type OutputDocument } from '../../utils/output-document'
import { useWorkspaceChrome } from './workspace-chrome'
import { measureTerminalCells } from '../../workspace/workspace-release-hardening'
import { sliceTextCells } from '../../utils/text-boundaries'
import { workspaceReviewRunEvidenceDocument } from '../../workspace/workspace-review-evidence-document'
import type { createWorkspaceReviewRunStore } from '../../workspace/workspace-review-run-links'
import type { WorkspaceReviewSelectionRef, WorkspaceSourceSelection } from '../../workspace/source-selection'
import type { WorkspaceFileEntry, WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { WorkspaceChangeEntry, WorkspaceGitComparison, WorkspaceGitPort } from '../../workspace/workspace-git'
import type { WorkspaceGitIndexPort } from '../../workspace/workspace-git-index'
import type { WorkspaceGitCommitPort } from '../../workspace/workspace-git-commit'
import { captureWorkspaceGitValidation, stagedValidationLabel } from '../../workspace/workspace-git-validation'
import { useChatStore } from '../../state/chat-store'
import type { WorkspaceGitDiscardPort } from '../../workspace/workspace-git-discard'
import { WorkspaceGitActionPanel } from './workspace-git-action-panel'
import { WORKSPACE_DIFF_SPLIT_MIN_WIDTH, WorkspaceDiffReview, workspaceDiffReviewLineCount, workspaceDiffReviewVisibleOffsets } from './workspace-diff-review'
import { WorkspaceActionBar, WorkspaceActionsMenu, type WorkspaceAction } from './workspace-actions'
import { WorkspaceGitDiscardRecoveryList } from './workspace-git-discard-recovery-list'
import { createReviewSelection, reviewAnchor, reviewComparisonKey, reviewHunkLines, reviewOverviewAnchor, type WorkspaceReviewAnchor, type WorkspaceReviewCapture, type WorkspaceReviewNote, type WorkspaceReviewPort } from '../../workspace/workspace-review'
import { WorkspaceReviewInput, WorkspaceReviewNotes } from './workspace-review-panel'
import { WorkspaceHistoryPanel, type WorkspaceHistoryPort } from './workspace-history-panel'
import { WorkspaceMergeEditor } from './workspace-merge-editor'
import type { WorkspaceGitMergePort } from '../../workspace/workspace-git-merge'
import { WorkspaceGitIndexPanel } from './workspace-git-index-panel'
import { Button } from '../button'
import { EditorPane, type EditorServices } from './editor-pane'
import { createScopedWorkspaceFiles, DEFAULT_WORKSPACE_SCOPE, workspacePathInScope } from '../../workspace/workspace-scope'
import { createRepositoryFileTree, emptyRepositoryFileTree, fileTreeParent } from './repository-file-tree'
import { EditorFileActions } from './editor-file-actions'
import { EditorRecoveryScreen } from './editor-recovery-screen'
import type { EditorRecoverySnapshot } from '../../editor/editor-persistence'
import { WorkspaceReplaceScreen } from './workspace-replace-screen'
import { EditorTabs } from '../../editor/editor-tabs'
import { FileSearchScreen } from './file-search-screen'
import { prepareSearchOpen, type SearchOpen } from './search-open'
import { createWorkspaceObservation, type WorkspaceObservation } from '../../workspace/workspace-observation'
import type { WorkspaceFileSnapshot } from '../../workspace/workspace-files'
import { isWorkspaceProblemLocation, type WorkspaceProblemLocation, type WorkspaceProblems } from '../../workspace/workspace-problems'

type Mode = 'files' | 'changes'
export type { WorkspaceSourceSelection } from '../../workspace/source-selection'
export interface RepositoryBrowserScreenProps {
  retainedTabs?: EditorTabs
  manageScope?: boolean
  mode: Mode
  openLocation?: Readonly<{ path: string; line: number }>
  embedded?: boolean
  editorServices?: EditorServices
  problems?: WorkspaceProblems
  observation?: WorkspaceObservation
  root: string
  files?: WorkspaceFilesPort
  git?: WorkspaceGitPort
  gitIndex?: WorkspaceGitIndexPort
  gitCommit?: WorkspaceGitCommitPort
  gitDiscard?: WorkspaceGitDiscardPort
  gitMerge?: WorkspaceGitMergePort
  historyPort?: WorkspaceHistoryPort
  reviewStore?: WorkspaceReviewPort
  reviewRuns?: Pick<ReturnType<typeof createWorkspaceReviewRunStore>, 'list'>
  unavailable?: string
  suspended?: boolean
  isInputActive?(): boolean
  onClose(): void
  onModeChange(mode: Mode): void
  onInspect?(document: OutputDocument): void
  onAttachSelection?(selection: WorkspaceSourceSelection, review?: WorkspaceReviewSelectionRef): boolean | void
  onEditorDirtyChange?(path: string, dirty: boolean): void
}
type Row = { key: string; path: string; label: string; file?: WorkspaceFileEntry; change?: WorkspaceChangeEntry; depth?: number; expanded?: boolean }
type Capture = { document: OutputDocument; summary: string; file?: WorkspaceFileSnapshot; change?: WorkspaceChangeEntry; initialLine?: number; preview?: boolean; searchTarget?: SearchOpen }
type ChangeFilter = 'all' | 'staged' | 'unstaged'
type ReviewScope = { kind: 'branch'; ref: string } | { kind: 'commit'; ref: string; parent?: number } | { kind: 'combined' }
  | { kind: 'range'; base: string; target: string; mode: 'direct' | 'merge-base' } | { kind: 'stash'; oid: string; component: 'worktree' | 'index' | 'untracked' }
type ChangesModal = { kind: 'branch' | 'commit-scope' | 'path-filter' | 'diff-find' | 'notes' | 'commit' | 'discard-recovery' } | { kind: 'comment'; anchor: WorkspaceReviewAnchor }
  | { kind: 'history' | 'blame'; path: string } | { kind: 'stashes' | 'range' } | { kind: 'merge'; entry: WorkspaceChangeEntry }
  | { kind: 'index'; entry: WorkspaceChangeEntry } | { kind: 'discard'; entry: WorkspaceChangeEntry } | { kind: 'restore-discard'; id: string }
const CAP = 256 * 1024
const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
const single = (text: string) => clean(text).replace(/\s+/g, ' ')
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const disabledMessage = (unavailable: string | undefined, port: unknown) => unavailable || (!port ? 'Local service unavailable.' : undefined)

/** Root/mode identity prevents even a pre-effect response from crossing workspaces. */
export function RepositoryBrowserScreen(props: RepositoryBrowserScreenProps) {
  return <RepositoryBrowser key={JSON.stringify([props.root, props.mode])} {...props} />
}

function RepositoryBrowser({ mode, retainedTabs, openLocation, manageScope = false, embedded = false, root, files: suppliedFiles, git, gitIndex, gitCommit, gitDiscard, gitMerge, historyPort, reviewStore, reviewRuns, unavailable, suspended = false,
  onClose, onModeChange, onInspect, onAttachSelection, onEditorDirtyChange, isInputActive, editorServices, problems, observation: suppliedObservation }: RepositoryBrowserScreenProps) {
  const { t, separator, selected: marker, marked } = useWorkspaceChrome()
  const [changeFilter, setChangeFilter] = useState<ChangeFilter>('all')
  const filterRef = useRef<ChangeFilter>('all')
  const [comparison, setComparison] = useState<WorkspaceGitComparison>()
  const reviewScopeRef = useRef<ReviewScope | undefined>(undefined)
  const incompleteInventory = useRef(true)
  const [splitDiff, setSplitDiff] = useState(false)
  const [showWhitespace, setShowWhitespace] = useState(false)
  const [foldContext, setFoldContext] = useState(false)
  const [pathFilter, setPathFilter] = useState('')
  const pathFilterRef = useRef('')
  const diffNeedle = useRef('')
  const [viewedStamp, setViewedStamp] = useState<string>()
  const changesModalRef = useRef<ChangesModal | undefined>(undefined)
  const [changesModal, setChangesModal] = useState<ChangesModal>()
  const showChangesModal = (value?: ChangesModal) => { changesModalRef.current = value; setChangesModal(value) }
  const [reviewNotice, setReviewNotice] = useState('')
  const [actionsOpen, setActionsOpen] = useState(false)
  const actionsOpenRef = useRef(false)
  const showActions = (open: boolean) => { actionsOpenRef.current = open; setActionsOpen(open) }
  const [scope, setScope] = useState(DEFAULT_WORKSPACE_SCOPE)
  const scopeRef = useRef(scope)
  const files = useMemo(() => suppliedFiles && manageScope && mode === 'files' ? createScopedWorkspaceFiles(suppliedFiles, scope) : suppliedFiles, [suppliedFiles, manageScope, mode, scope])
  const tree = useMemo(() => mode === 'files' && files && !unavailable ? createRepositoryFileTree(files) : undefined, [mode, files, unavailable])
  const treeStore = tree ?? emptyRepositoryFileTree
  const treeView = useSyncExternalStore(treeStore.subscribe, treeStore.getSnapshot)
  const expandedBeforeScopeChange = useRef<string[]>([])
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
  const canShowRail = width >= 100 && height >= 24
  const page = Math.max(1, height - (embedded ? 7 : 8))
  const editorTabs = useMemo(() => retainedTabs ?? new EditorTabs(), [root, retainedTabs])
  const [restored] = useState(() => retainedTabs?.activePath ? retainedTabs.entries.get(retainedTabs.activePath) : undefined)
  const [tabsRevision, setTabsRevision] = useState(0)
  const [activeEditorPath, setActiveEditorPath] = useState<string | undefined>(restored?.snapshot.path)
  useEffect(() => { editorTabs.activePath = activeEditorPath }, [editorTabs, activeEditorPath])
  const [searchMode, setSearchMode] = useState<'path' | 'text'>()
  const recentEditors = useRef<string[]>([])
  useEffect(() => {
    if (activeEditorPath) recentEditors.current = [activeEditorPath, ...recentEditors.current.filter(path => path !== activeEditorPath)].slice(0, 32)
  }, [activeEditorPath])
  const [searchOpen, setSearchOpen] = useState(false)
  const [bodyHeight, setBodyHeight] = useState<number>()
  const measureBody = useCallback((node: BoxRenderable | null) => {
    if (!node) return
    const update = () => { if (node.height > 0) setBodyHeight(node.height) }
    node.onSizeChange = update
    update()
    return () => { if (node.onSizeChange === update) node.onSizeChange = undefined }
  }, [])
  const [changeRows, setChangeRows] = useState<Row[]>([])
  const rowsRef = useRef<Row[]>([])
  const filterPaths = (available: Row[], needle: string) => !needle ? available : available.filter(row =>
    [row.path, row.change?.previousPath].some(name => name?.toLowerCase().includes(needle)))
  const rows: Row[] = mode === 'files' ? treeView.rows : filterPaths(changeRows, pathFilter)
  const currentRows = (): Row[] => mode === 'files' ? treeStore.getSnapshot().rows : filterPaths(rowsRef.current, pathFilterRef.current)
  const [selected, setSelected] = useState<string>()
  const selectedRef = useRef<string | undefined>(undefined)
  const [focus, setFocus] = useState<'list' | 'detail'>(restored ? 'detail' : 'list')
  const focusRef = useRef<'list' | 'detail'>(focus)
  const [capture, setCapture] = useState<Capture | undefined>(() => restored && ({
    document: createTextDocument({ id: `restored:${restored.snapshot.path}`, title: restored.snapshot.path, text: restored.snapshot.text }),
    summary: 'Recovered editor view', file: restored.snapshot, preview: !restored.pinned,
  }))
  const captureRef = useRef<Capture | undefined>(capture)
  const scrollRef = useRef(0)
  const [scroll, renderScroll] = useState(0)
  const setScroll = (next: number | ((previous: number) => number)) => {
    scrollRef.current = typeof next === 'number' ? next : next(scrollRef.current)
    renderScroll(scrollRef.current)
  }
  const [selection, setSelection] = useState<{ anchor: number; line: number }>()
  const selectionRef = useRef<{ anchor: number; line: number } | undefined>(undefined)
  const [changeListState, setChangeListState] = useState('Loading…')
  const listState = mode === 'files' ? (disabledMessage(unavailable, files) ?? treeView.state) : changeListState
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
  const openEditorProblem = useRef<((location: WorkspaceProblemLocation) => boolean) | undefined>(undefined)
  const listRequest = useRef<AbortController | undefined>(undefined)
  const detailRequest = useRef<AbortController | undefined>(undefined)
  const historyRequest = useRef<AbortController | undefined>(undefined)
  const alive = useRef(true)
  const disabled = unavailable || (mode === 'files' ? !files : !git)
  const observation = useMemo(() => suppliedObservation ?? (files ? createWorkspaceObservation(files, { intervalMs: 1500 }) : undefined), [files, suppliedObservation])
  const moveFocus = (next: 'list' | 'detail') => {
    if (next === 'detail') tree?.cancelReveal()
    focusRef.current = next; setFocus(next)
  }
  const layout = useEditorLayout(mode, editorTabs, focus, suspended, moveFocus, !!capture || editorTabs.entries.size > 0)
  const cancelDetail = () => {
    detailRequest.current?.abort()
    detailRequest.current = undefined
    detailBusy.current = false
    setDetailState('')
  }
  const select = (row: Row) => {
    if (isSuspended() || disabled) return
    tree?.cancelReveal()
    if (selectedRef.current !== row.key) cancelDetail()
    selectedRef.current = row.key
    setSelected(row.key)
  }
  const load = async () => {
    if (mode === 'files') { setListNotice(''); await tree?.refresh(); return }
    listRequest.current?.abort()
    queuedListRefresh.current = false
    const controller = new AbortController()
    listRequest.current = controller
    listBusy.current = true
    // Keep the last committed list (including an empty result) readable
    // during polling. Only initial loads and scope changes start blank.
    // Writes still require a settled status and an exact matching basis.
    try {
      if (disabled) { incompleteInventory.current = true; setChangeListState(unavailable || 'Local service unavailable.'); return }
      const scope = reviewScopeRef.current
      const read = !scope ? () => git!.status(controller.signal) : scope.kind === 'combined'
        ? () => git!.combined?.(controller.signal) : scope.kind === 'commit'
          ? () => git!.commit?.(scope.ref, controller.signal, scope.parent) : scope.kind === 'range'
            ? () => git!.range?.(scope.base, scope.target, scope.mode, controller.signal) : scope.kind === 'stash'
              ? () => git!.stash?.(scope.oid, scope.component, controller.signal) : () => git!.compare?.(scope.ref, controller.signal)
      const result = await read()
      if (!alive.current || controller.signal.aborted || listRequest.current !== controller) return
      if (!result) throw new Error('This comparison scope is unavailable on the current host.')
      setComparison(result.comparison)
      const next = result.entries.filter(change => scope || filterRef.current === 'all' ||
        (filterRef.current === 'staged' ? change.group === 'staged' : change.group !== 'staged')).map((change) => ({ key: change.id, path: change.path,
        label: `${t(change.group)}${separator}${change.status}${separator}${change.previousPath ? `${change.previousPath} ${t('→')} ` : ''}${change.path}`, change }))
      incompleteInventory.current = result.incomplete ?? !!result.notice
      const notice = result.notice ?? (incompleteInventory.current ? 'Incomplete change inventory.' : '')
      rowsRef.current = next
      listBusy.current = false
      setChangeRows(next)
      // Preserve a vanished identity: Enter must never silently retarget a row.
      const firstVisible = filterPaths(next, pathFilterRef.current)[0]
      if (selectedRef.current === undefined && firstVisible) {
        selectedRef.current = firstVisible.key
        setSelected(firstVisible.key)
      }
      const emptyChanges = scope ? 'No changes in the comparison.' : filterRef.current === 'all' ? 'No local changes.' : `No ${filterRef.current} changes.`
      setChangeListState(next.length ? '' : notice ? 'Changes unavailable.' : emptyChanges)
      setListNotice(notice)
      setFreshness(notice && !next.length ? 'Last-seen observation' : editorServices ? 'Workspace observed' : 'Captured locally')
    } catch (error) {
      if (alive.current && !controller.signal.aborted && listRequest.current === controller) {
        rowsRef.current = []; setChangeRows([])
        setFreshness('Last-seen observation')
        incompleteInventory.current = true
        setChangeListState(`Unable to load: ${errorText(error)}`)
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
    if (mode === 'files') {
      tree?.start(expandedBeforeScopeChange.current)
      expandedBeforeScopeChange.current = []
    } else {
      rowsRef.current = []; setChangeRows([])
      setChangeListState('Loading…'); setListNotice('')
      void load()
    }
    return () => { alive.current = false; tree?.stop(); listRequest.current?.abort(); detailRequest.current?.abort(); historyRequest.current?.abort() }
  }, [tree, mode, git, unavailable])
  useEffect(() => {
    if (mode !== 'files' || selectedRef.current !== undefined || !treeView.rows[0]) return
    selectedRef.current = treeView.rows[0].key
    setSelected(treeView.rows[0].key)
  }, [mode, treeView.rows])

  const selectedTreeRow = mode === 'files' ? rows.find(row => row.key === selected) : undefined
  const observedDirectory = selectedTreeRow?.expanded ? selectedTreeRow.path : fileTreeParent(selectedTreeRow?.path ?? '')
  useEffect(() => {
    if (!observation || unavailable || suspended) return
    const directories = observedDirectory ? ['', observedDirectory] : ['']
    const paths = [...directories.map(path => path ? `${path}/` : ''), ...(capture?.file ? [capture.file.path] : [])]
    const refresh = () => {
      if (tree) void tree.refreshObserved(directories)
      else if (listBusy.current) queuedListRefresh.current = true
      else void load()
    }
    const stop = tree ? observation.subscribe(paths, refresh) : () => {}
    const timer = mode === 'changes' ? setInterval(() => { if (!reviewScopeRef.current && !listBusy.current) refresh() }, 3000) : undefined
    timer?.unref?.()
    return () => { stop(); clearInterval(timer) }
  }, [observation, mode, tree, observedDirectory, capture?.file?.path, unavailable, suspended])
  useEffect(() => {
    if (previousSuspension.current && !suspended && observation && !unavailable) {
      if (tree) void tree.refreshObserved(observedDirectory ? ['', observedDirectory] : [''])
      else if (listBusy.current) queuedListRefresh.current = true
      else void load()
    }
    previousSuspension.current = suspended
  }, [suspended, observation, unavailable, tree, observedDirectory])
  useEffect(() => () => { if (!suppliedObservation) observation?.dispose() }, [observation, suppliedObservation])

  const selectedRow = () => currentRows().find(row => row.key === selectedRef.current)
  const toggleScope = (setting: keyof typeof scope) => {
    if (!manageScope || !tree || isSuspended()) return
    const next = { ...scopeRef.current, [setting]: !scopeRef.current[setting] }
    scopeRef.current = next
    // Abort immediately, not after the next terminal batch. Keep the capture and editor instance.
    expandedBeforeScopeChange.current = tree.expandedPaths()
    tree.stop(); cancelDetail(); setListNotice(''); setScope(next)
  }
  const reveal = async (path = activeEditorPath) => {
    if (!tree || !path || isSuspended()) return
    moveFocus('list')
    const row = await tree.reveal(path)
    const visible = row && currentRows().find(item => item.key === row.key)
    if (visible) select(visible)
  }
  const folderBack = () => {
    const row = selectedRow()
    tree?.cancelReveal()
    if (row?.expanded) { tree?.collapse(row.path); return }
    const parent = fileTreeParent(row?.path ?? '')
    const parentRow = parent && currentRows().find(item => item.key === parent)
    if (parentRow) select(parentRow)
  }
  const expand = (row = selectedRow()) => {
    tree?.cancelReveal()
    if (row?.file?.kind === 'directory') void tree?.expand(row.path)
  }
  const more = () => {
    tree?.cancelReveal()
    const target = tree?.pageTarget(selectedRow())
    if (target !== undefined) void tree?.more(target)
  }
  const open = async (row: Row | undefined, initialLine?: number, preview = false, fromCitation = false) => {
    if (isSuspended() || disabled) return
    if (!row) { setDetailState('Choose an available entry first.'); return }
    if (row.file?.kind === 'directory') {
      tree?.cancelReveal()
      if (row.expanded) tree?.collapse(row.path)
      else void tree?.expand(row.path)
      return
    }
    cancelDetail()
    selectionRef.current = undefined; setSelection(undefined)
    setReviewNotice('')
    const controller = new AbortController()
    detailRequest.current = controller
    detailBusy.current = true
    moveFocus(fromCitation ? 'list' : 'detail'); setDetailState(t('Loading {0}…', row.path))
    if (fromCitation) setListNotice(`Opening citation: ${row.path}:${initialLine}`)
    try {
      let text: string, truncated: boolean, summary: string, version: string | undefined
      let file: WorkspaceFileSnapshot | undefined
      if (row.file) {
        // A cached tree row can outlive an external .gitignore update. This
        // does not affect already open captures or the port's mandatory denies.
        if (row.depth !== undefined && !await workspacePathInScope(files!, row.path, controller.signal)) {
          throw new Error('File is outside the current Files scope. Press R in the list to refresh.')
        }
        controller.signal.throwIfAborted()
        const result = await files!.readFile(row.path, controller.signal)
        if (fromCitation) {
          if (result.path !== row.path || result.kind !== 'text') throw new Error('Cited text file is unavailable.')
          const kept = editorTabs.entries.get(row.path)
          if (!kept && editorTabs.entries.size >= 32) throw new Error('Close a clean tab before opening this citation.')
          if (kept?.buffer.snapshot().dirty && kept.buffer.lineCount < initialLine!) throw new Error('Cited line is not present in the unsaved buffer.')
          if (!result.truncated && (result.text.match(/\r\n|\r|\n/g)?.length ?? 0) + 1 < initialLine!) throw new Error(`Source ends before cited line ${initialLine}.`)
        }
        file = result
        text = result.kind === 'binary' ? '' : result.text
        truncated = result.truncated
        version = result.revision
        summary = t(result.kind === 'binary' ? 'Binary file · {0} bytes · no text preview.' : '{0} bytes · read-only capture', result.byteLength)
      } else {
        const result = await git!.diff(row.change!, controller.signal)
        text = result.text; truncated = result.truncated; version = result.revision
        summary = [result.base && result.target ? `${result.base.slice(0, 12)} ${t('→')} ${result.target.slice(0, 12)}` : '',
          result.notice || t('Read-only diff capture (not live)')].filter(Boolean).join(separator)
      }
      if (!alive.current || controller.signal.aborted || detailRequest.current !== controller || (fromCitation && isSuspended())) return
      // Defensive bound even for injected ports; service byte caps remain authoritative.
      const encoded = new TextEncoder().encode(text)
      const bounded = encoded.length > CAP ? new TextDecoder().decode(encoded.subarray(0, CAP)) : text
      truncated ||= encoded.length > CAP
      const notice = `${truncated ? t('Source incomplete; bounded preview.') + ' ' : ''}${summary}`
      const document = createTextDocument({
        id: `repository:${JSON.stringify([root, mode, row.key, version ?? null])}`, title: single(row.path),
        text: bounded, kind: mode === 'changes' ? 'diff' : 'text',
        availability: truncated ? 'limited' : 'retained', notice: single(notice),
        provenance: { source: 'capture', identity: row.path, version, freshness: 'captured', exact: !truncated },
        coverage: { captured: bounded.length, unit: 'characters', reasons: truncated ? ['Bounded local capture'] : [] },
      })
      const next = { document, summary: notice, file, change: row.change, initialLine, preview }
      if (fromCitation) { setListNotice(''); moveFocus('detail') }
      detailBusy.current = false
      captureRef.current = next; setCapture(next); setScroll(0)
      selectionRef.current = undefined; setSelection(undefined)
      setDetailState('')
    } catch (error) {
      if (alive.current && !controller.signal.aborted && detailRequest.current === controller) {
        detailBusy.current = false
        const message = `Unable to read ${row.path}: ${errorText(error)}`
        if (fromCitation) setListNotice(message)
        setDetailState(message)
      }
    }
  }
  const consumedLocation = useRef<typeof openLocation>(undefined)
  useEffect(() => {
    if (!openLocation || mode !== 'files' || suspended || consumedLocation.current === openLocation || isSuspended()) return
    consumedLocation.current = openLocation
    const diagnostic = isWorkspaceProblemLocation(openLocation)
    if (searchOpen || replaceOpen || fileActionsOpen || recoveryOpen || actionsOpen) {
      setListNotice(`Close the open Files panel, then reopen the ${diagnostic ? 'problem' : 'citation'}.`); return
    }
    if (diagnostic) {
      // Never re-read disk or treat an expired/cross-Chat diagnostic as a regular citation.
      if (problems?.matchesRoot(root) && problems.canOpenEditor(openLocation) && openEditorProblem.current) {
        const restoredFocus = focusRef.current
        cancelDetail(); moveFocus('detail')
        if (openEditorProblem.current(openLocation)) { setListNotice(''); return }
        moveFocus(restoredFocus)
      }
      setListNotice('Editor problem is no longer available. Request Diagnostics again.'); return
    }
    const { path, line } = openLocation
    void open({ key: path, path, label: path, file: { path, name: path, kind: 'file' } }, line, false, true)
    const request = detailRequest.current
    return () => { if (request && detailRequest.current === request && detailBusy.current) cancelDetail() }
  }, [openLocation, mode, suspended])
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
    const next = { document, summary: t('Recovered draft · disk not written'), file }
    captureRef.current = next; setCapture(next); setRecoveryOpen(false); moveFocus('detail')
  }
  const inspect = () => { if (!isSuspended() && !detailBusy.current && !detailStateRef.current && captureRef.current) onInspect?.(captureRef.current.document) }
  const captureLineCount = (current?: Capture) => !current ? 0 : mode === 'changes'
    ? workspaceDiffReviewLineCount(current.document) : current.document.lineCount
  const diffVisualIndex = (current: Capture, raw: number) => {
    if (mode !== 'changes' || !foldContext) return raw
    const visible = workspaceDiffReviewVisibleOffsets(current.document, true)
    const index = visible.findIndex(row => (row.foldedEnd ?? row.offset) >= raw)
    return index === -1 ? Math.max(0, visible.length - 1) : index
  }
  const scrollCapture = (step: number) => {
    const current = captureRef.current
    if (current && mode === 'changes' && foldContext) {
      const visible = workspaceDiffReviewVisibleOffsets(current.document, true)
      const index = diffVisualIndex(current, scrollRef.current)
      const next = Math.max(0, Math.min(visible.length - 1, index + step))
      setScroll(visible[next]?.offset ?? 0)
    } else setScroll(value => Math.max(0, Math.min(Math.max(0, captureLineCount(current) - page), value + step)))
  }
  const beginSelection = () => {
    const count = captureLineCount(captureRef.current)
    if (!count || detailBusy.current || detailStateRef.current || focusRef.current !== 'detail') return
    const line = Math.max(0, Math.min(count - 1, scrollRef.current))
    if (mode === 'changes' && foldContext) setFoldContext(false)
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
  const switchComparison = (scope?: ReviewScope) => {
    reviewScopeRef.current = scope
    setComparison(undefined)
    selectedRef.current = undefined; setSelected(undefined)
    captureRef.current = undefined; setCapture(undefined)
    setReviewNotice('')
    rowsRef.current = []; setChangeRows([])
    setChangeListState('Loading…'); setListNotice('')
    cancelDetail(); clearSelection(); moveFocus('list')
    showChangesModal(); void load()
  }
  const applyPathFilter = (value: string) => {
    const needle = value.trim().toLowerCase()
    pathFilterRef.current = needle; setPathFilter(needle)
    const visible = currentRows()
    if (!visible.some(row => row.key === selectedRef.current)) {
      selectedRef.current = visible[0]?.key; setSelected(visible[0]?.key)
    }
    if (captureRef.current?.change && !visible.some(row => row.key === captureRef.current?.change?.id)) {
      cancelDetail(); clearSelection(); captureRef.current = undefined; setCapture(undefined)
    }
    moveFocus('list'); showChangesModal()
  }
  const chooseCommit = (input: string) => {
    const [ref, number, extra] = input.trim().split(/\s+/)
    const parent = number === undefined ? undefined : Number(number)
    if (!ref || extra || number !== undefined && (!/^\d+$/.test(number) || !Number.isSafeInteger(parent) || parent! < 1))
      throw new Error('Enter a Git ref followed by an optional positive parent number.')
    switchComparison({ kind: 'commit', ref, parent })
  }
  const chooseRange = (input: string) => {
    const [base, target, mode = 'direct', extra] = input.trim().split(/\s+/)
    if (!base || !target || extra || !['direct', 'merge-base'].includes(mode)) throw new Error('Enter base ref, target ref, and optional direct or merge-base.')
    switchComparison({ kind: 'range', base, target, mode: mode as 'direct' | 'merge-base' })
  }
  const findInDiff = (needle: string) => {
    const current = captureRef.current
    if (!current?.change || detailBusy.current || detailStateRef.current || isSuspended()) return
    const match = needle.toLowerCase()
    const lines = current.document.text.split('\n')
    for (let i = 1; i <= lines.length; i++) {
      const offset = (scrollRef.current + i) % lines.length
      if (!lines[offset]?.toLowerCase().includes(match)) continue
      diffNeedle.current = needle
      clearSelection(); setFoldContext(false); setScroll(offset)
      showChangesModal(); return
    }
    throw new Error('No match in the retained diff.')
  }
  const toggleFold = () => { clearSelection(); setFoldContext(value => !value) }
  const toggleChangeFilter = () => {
    if (reviewScopeRef.current) { switchComparison(); return }
    const next = filterRef.current === 'all' ? 'staged' : filterRef.current === 'staged' ? 'unstaged' : 'all'
    filterRef.current = next; setChangeFilter(next); switchComparison()
  }
  const overview = () => {
    if (mode !== 'changes' || listBusy.current || listNotice || listState) return undefined
    const scope = JSON.stringify(reviewScopeRef.current ?? { kind: filterRef.current })
    return reviewOverviewAnchor(scope, rowsRef.current.flatMap(row => row.change ? [row.change] : []))
  }
  const noteRevision = (note: WorkspaceReviewNote) => {
    if (note.overview) {
      const current = overview()
      return current?.rowKey === note.rowKey ? current?.revision : undefined
    }
    const candidates = rowsRef.current.filter(row => row.path === note.path && (!note.rowKey || note.rowKey === row.key))
    if (candidates.some(row => row.change?.basis?.revision === note.revision)) return note.revision
    return candidates.length === 1 ? candidates[0]?.change?.basis?.revision : undefined
  }
  const captureEntry = () => focusRef.current === 'detail' && !detailBusy.current && !detailStateRef.current ? captureRef.current?.change : undefined
  const currentReviewCapture = (current?: Capture): WorkspaceReviewCapture | undefined => {
    const entry = current?.change, revision = current?.document.provenance?.version
    if (!entry?.basis || !current || !revision || current.document.availability !== 'retained') return undefined
    const live = rowsRef.current.find(row => row.key === entry.id)?.change?.basis
    if (!live || live.checkout !== entry.basis.checkout || live.revision !== revision) return undefined
    return { checkout: entry.basis.checkout, path: entry.path, rowKey: entry.id, revision, patch: current.document.text, truncated: false,
      ...(entry.basis.kind === 'comparison' ? { comparisonKey: reviewComparisonKey(entry.basis.comparison) } : {}) }
  }
  const viewedBasis = (current?: Capture) => {
    const revision = current?.document.provenance?.version
    return current?.change && revision && current.document.availability === 'retained'
      ? { rowKey: current.change.id, revision, stamp: JSON.stringify([current.change.id, revision]) } : undefined
  }
  useEffect(() => {
    const basis = viewedBasis(capture)
    if (!basis || !reviewStore?.isViewed) return
    let active = true
    void reviewStore.isViewed(basis.rowKey, basis.revision).then(viewed => {
      if (active && viewed && viewedBasis(captureRef.current)?.stamp === basis.stamp) setViewedStamp(basis.stamp)
    }).catch(() => { /* Viewing remains available if private metadata cannot be read. */ })
    return () => { active = false }
  }, [capture, reviewStore])
  const markViewed = () => {
    const basis = viewedBasis(captureRef.current)
    if (isSuspended() || focusRef.current !== 'detail' || detailBusy.current || detailStateRef.current || !basis || !reviewStore?.markViewed) return
    const current = rowsRef.current.find(row => row.key === basis.rowKey)?.change
    if (!current || current.basis && current.basis.revision !== basis.revision) {
      setReviewNotice('The capture changed. Reopen it before marking it viewed.'); return
    }
    void reviewStore.markViewed(basis.rowKey, basis.revision).then(() => {
      if (alive.current && viewedBasis(captureRef.current)?.stamp === basis.stamp) setViewedStamp(basis.stamp)
    }).catch(error => { if (alive.current) setReviewNotice(errorText(error)) })
  }
  const retained = (kind: 'history' | 'blame') => {
    const row = focusRef.current === 'detail' ? undefined : selectedRow()
    const target = row?.path ?? captureRef.current?.change?.path
    if (target && row?.file?.kind !== 'directory' && (kind === 'history' ? historyPort?.historyPage : historyPort?.blameLines)) {
      showChangesModal({ kind, path: target }); return
    }
    const command = git?.[kind]
    if (!target || row?.file?.kind === 'directory' || !command || !onInspect) return
    historyRequest.current?.abort()
    const controller = new AbortController()
    historyRequest.current = controller
    const capturedRow = row ?? captureRef.current
    const stillSelected = () => !controller.signal.aborted && alive.current && !isSuspended() && !changesModalRef.current &&
      (row ? focusRef.current === 'list' && selectedRow()?.key === row.key : focusRef.current === 'detail' && captureRef.current === capturedRow)
    void command(target, controller.signal).then(result => {
      if (!stillSelected()) return
      onInspect(createTextDocument({ id: `git:${kind}:${target}:${result.revision ?? 'unavailable'}`, title: `${kind === 'history' ? 'History' : 'Blame'} · ${single(target)}`,
        text: result.text, notice: `${result.revision ? `Captured HEAD ${result.revision} · ` : ''}${result.notice ?? 'Read-only Git observation'}`,
        availability: result.truncated ? 'limited' : 'retained' }))
    }).catch(error => { if (stillSelected()) setListNotice(errorText(error)) })
  }
  const inspectHistoricalCommit = async (ref: string, historicalPath?: string) => {
    if (mode === 'changes') { switchComparison({ kind: 'commit', ref }); return }
    const modal = changesModalRef.current
    if (!onInspect || !git?.commit || !modal || isSuspended()) return
    historyRequest.current?.abort()
    const controller = new AbortController(); historyRequest.current = controller
    try {
      const snapshot = await git.commit(ref, controller.signal)
      if (snapshot.notice) throw new Error(snapshot.notice)
      const target = historicalPath ?? ('path' in modal ? modal.path : undefined)
      const entry = snapshot.entries.find(row => row.path === target || row.previousPath === target)
      if (!entry) throw new Error('This commit has no exact diff for the selected historical path. Open Changes to inspect all paths.')
      const diff = await git.diff(entry, controller.signal)
      if (!alive.current || controller.signal.aborted || isSuspended() || changesModalRef.current !== modal) return
      onInspect(createTextDocument({ id: `history-commit:${ref}:${entry.path}`, title: `Commit ${ref.slice(0, 12)} · ${entry.path}`, text: diff.text,
        notice: `${diff.base ?? 'unknown'} → ${diff.target ?? ref} · ${diff.notice ?? 'Read-only historical diff'}`, availability: diff.truncated ? 'limited' : 'retained' }))
    } catch (error) { if (!controller.signal.aborted && changesModalRef.current === modal) throw error }
  }
  const compareRevision = useCallback(async (path: string, ref: string, signal?: AbortSignal) => {
    if (!git?.range || !git.revisionFile) throw new Error('Revision comparison is unavailable on this host.')
    const snapshot = await git.range(ref, ref, 'direct', signal)
    const basis = snapshot.comparison
    if (!basis || basis.target !== basis.refRevision || snapshot.notice) throw new Error(snapshot.notice ?? 'Revision moved during capture; retry the comparison.')
    const file = await git.revisionFile({ commit: basis.target, path }, signal)
    if (file.notice || file.truncated) throw new Error(file.notice ?? 'Historical text capture is incomplete.')
    return { text: file.text, revision: `commit:${basis.target}:blob:${file.blob}`, truncated: file.truncated, notice: file.notice }
  }, [git])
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
  const nextChange = (direction: -1 | 1) => {
    if (isSuspended() || listState) return
    const available = currentRows()
    const at = available.findIndex(row => row.key === (selectedRef.current ?? captureRef.current?.change?.id))
    const target = at >= 0 ? available[at + direction] : undefined
    if (target) { select(target); void open(target) }
  }
  const openSearch = (kind: 'path' | 'text') => { setSearchMode(kind); setSearchOpen(true) }
  const back = () => {
    if (selectionRef.current) clearSelection()
    else if (focusRef.current === 'detail') moveFocus('list')
    else onClose()
  }
  const openSelected = () => {
    if (disabled) return
    if (mode === 'files') {
      if (treeStore.getSnapshot().rows.length) void open(selectedRow())
    } else if (!listState && rowsRef.current.length) void open(selectedRow())
  }
  const inspectReviewRuns = async (note: WorkspaceReviewNote) => {
    const modal = changesModalRef.current
    if (!onInspect || !reviewRuns || isSuspended() || modal?.kind !== 'notes') return
    const links = await reviewRuns.list(note.id, note.revision)
    if (!alive.current || isSuspended() || changesModalRef.current !== modal) return
    onInspect(workspaceReviewRunEvidenceDocument(note, links))
  }
  const openComment = () => {
    const source = selectedSource()
    const review = currentReviewCapture(captureRef.current)
    const anchor = source && captureRef.current && reviewAnchor(source, captureRef.current.document.text, review)
    if (anchor) showChangesModal({ kind: 'comment', anchor: { ...anchor, rowKey: captureRef.current?.change?.id } })
    else setReviewNotice('Select one complete, versioned diff hunk or a range inside it.')
  }
  const isCurrentReview = (basis: Pick<NonNullable<ReturnType<typeof viewedBasis>>, 'rowKey' | 'revision'>) => {
    const current = rowsRef.current.find(row => row.key === basis.rowKey)?.change
    return !!current && (!current.basis || current.basis.revision === basis.revision)
  }
  // Status can become incomplete while an index panel is already open. Keep
  // its port stable across polls so the panel never auto-refreshes a preview.
  const guardedIndex = useMemo<WorkspaceGitIndexPort | undefined>(() => gitIndex && ({
    async preview(entry, selection, signal) {
      if (incompleteInventory.current) return { kind: 'unavailable', notice: 'Incomplete change inventory. Refresh Changes.' }
      return gitIndex.preview(entry, selection, signal)
    },
    async apply(token, signal, owned) {
      if (incompleteInventory.current) return { kind: 'refused', notice: 'Incomplete change inventory. Refresh Changes.' }
      return gitIndex.apply(token, signal, () => !incompleteInventory.current && owned?.() === true)
    },
  }), [gitIndex])
  const liveWriteEntry = () => {
    const entry = captureEntry()
    const basis = viewedBasis(captureRef.current)
    return !reviewScopeRef.current && !listBusy.current && !incompleteInventory.current && entry?.basis?.kind === 'live' && !entry.notice && entry.group !== 'conflict' &&
      basis && isCurrentReview(basis) ? entry : undefined
  }
  const openIndex = () => {
    const entry = liveWriteEntry()
    if (entry) showChangesModal({ kind: 'index', entry })
    else setReviewNotice(incompleteInventory.current ? 'Incomplete change inventory. Refresh before staging or unstaging.' : 'Open a complete, current local diff to stage or unstage it.')
  }
  const openDiscard = () => {
    const entry = liveWriteEntry()
    if (entry?.group === 'unstaged') showChangesModal({ kind: 'discard', entry })
    else setReviewNotice(incompleteInventory.current ? 'Incomplete change inventory. Refresh before discarding.' : 'Open a complete, current unstaged diff before previewing discard.')
  }
  useKeyboard((event) => {
    if (isSuspended() || event.defaultPrevented || actionsOpenRef.current || changesModalRef.current || searchOpen || replaceOpen || recoveryOpen || fileActionsOpen) return
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'n') { setFileActionsOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'r') { setRecoveryOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && event.ctrl && event.shift && event.name === 'h') { setReplaceOpen(true); event.preventDefault(); return }
    if (mode === 'files' && editorServices && (event.name === 'q' && !event.ctrl && focusRef.current === 'list' || event.ctrl && event.shift && event.name === 'f')) {
      openSearch(event.ctrl ? 'text' : 'path'); event.preventDefault(); return
    }
    if (mode === 'files' && event.ctrl && event.shift && event.name === 'l') { reveal(); event.preventDefault(); return }
    if (editorServices && mode === 'files' && captureRef.current?.file && focusRef.current === 'detail') { editorKeyboard.current?.(event); return }
    if (event.ctrl || event.meta || event.option) return
    const key = event.name
    if (layout.controls.handle(key)) { event.preventDefault(); return }
    if (key === 'f6' || key === '?') showActions(true)
    else if (key === 'escape') back()
    else if (key === 'b' && mode === 'changes' && git?.compare) showChangesModal({ kind: 'branch' })
    else if (key === 'e' && mode === 'changes' && git?.commit) showChangesModal({ kind: 'commit-scope' })
    else if (key === 'z' && mode === 'changes' && git?.combined) switchComparison({ kind: 'combined' })
    else if (key === '/' && mode === 'changes' && captureEntry()) showChangesModal({ kind: 'diff-find' })
    else if (key === 'w' && mode === 'changes' && captureEntry() && detailWidth - 2 >= WORKSPACE_DIFF_SPLIT_MIN_WIDTH) setSplitDiff(value => !value)
    else if (key === 'f' && mode === 'changes') { if (event.shift) applyPathFilter(''); else showChangesModal({ kind: 'path-filter' }) }
    else if (key === 'j' && mode === 'changes' && captureEntry()) setShowWhitespace(value => !value)
    else if (key === 't' && mode === 'changes' && captureEntry()) toggleFold()
    else if (key === 'k' && mode === 'changes') markViewed()
    else if (key === 's' && mode === 'changes') toggleChangeFilter()
    else if ((key === 'h' || key === 'l') && git) retained(key === 'h' ? 'history' : 'blame')
    else if ((key === '[' || key === ']') && mode === 'changes' && focusRef.current === 'detail') jumpHunk(key === ']' ? 1 : -1)
    else if ((key === ',' || key === '.') && mode === 'changes' && focusRef.current === 'detail') nextChange(key === '.' ? 1 : -1)
    else if (key === 'n' && mode === 'changes' && reviewStore) showChangesModal({ kind: 'notes' })
    else if (key === 'c' && mode === 'changes' && reviewStore && focusRef.current === 'detail') openComment()
    else if (key === 'g' && mode === 'changes' && gitIndex && !reviewScopeRef.current) openIndex()
    else if (key === 'd' && mode === 'changes' && gitDiscard && !reviewScopeRef.current) openDiscard()
    else if (key === 'u' && mode === 'changes' && gitDiscard && !reviewScopeRef.current) showChangesModal({ kind: 'discard-recovery' })
    else if (key === 'p' && mode === 'changes' && gitCommit && !reviewScopeRef.current) showChangesModal({ kind: 'commit' })
    else if (key === 'v' && focusRef.current === 'detail') beginSelection()
    else if (key === 'a' && focusRef.current === 'detail') attachSelection()
    else if (key === 'tab') moveFocus(focusRef.current === 'list' ? 'detail' : 'list')
    else if (key === 'r') { if (!disabled) void load() }
    else if (mode === 'files' && focusRef.current === 'list' && key === '.' && manageScope) toggleScope('hidden')
    else if (mode === 'files' && focusRef.current === 'list' && key === 'm') more()
    else if (mode === 'files' && focusRef.current === 'list' && (key === 'left' || key === 'backspace')) folderBack()
    else if (mode === 'files' && focusRef.current === 'list' && key === 'right') expand()
    else if (key === 'i' && onInspect) inspect()
    else if (key === 'return' || key === 'enter') openSelected()
    else if (['up', 'down', 'pageup', 'pagedown'].includes(key)) {
      const direction = key === 'up' || key === 'pageup' ? -1 : 1
      const step = direction * (key.startsWith('page') ? page : 1)
      if (focusRef.current === 'detail') {
        const active = selectionRef.current
        if (active) {
          const lineCount = captureLineCount(captureRef.current)
          const nextLine = Math.max(0, Math.min(lineCount - 1, active.line + step))
          const next = { ...active, line: nextLine }
          selectionRef.current = next; setSelection(next)
          const visible = Math.max(1, page - 1)
          if (nextLine < scrollRef.current) setScroll(nextLine)
          else if (nextLine >= scrollRef.current + visible) setScroll(Math.max(0, nextLine - visible + 1))
        } else scrollCapture(step)
      } else if (mode === 'files' || !listState) {
        const choices = currentRows()
        const index = choices.findIndex((row) => row.key === selectedRef.current)
        const listStep = direction * (key.startsWith('page') ? listPage : 1)
        const next = choices[Math.max(0, Math.min(choices.length - 1, index < 0 ? 0 : index + listStep))]
        if (next) select(next)
      }
    } else return
    event.preventDefault()
  })
  const innerWidth = Math.max(0, width - 2)
  const fit = (text: string, cells = innerWidth) => sliceTextCells(single(text), 0, Math.max(0, cells))
  const listPage = Math.max(1, (bodyHeight ?? page + 2) - 2)
  const index = rows.findIndex((row) => row.key === selected)
  const offset = Math.max(0, Math.min(Math.max(0, index) - Math.floor(listPage / 2), rows.length - listPage))
  const railWidth = Math.floor((innerWidth - 1) * layout.rail / 100)
  const wide = canShowRail && layout.showRail && innerWidth - railWidth - 1 >= layout.needsWidth
  const listWidth = wide ? railWidth : innerWidth
  const detailWidth = wide ? innerWidth - listWidth - 1 : innerWidth
  const listCells = Math.max(0, listWidth - 2)
  const rowLabel = (row: Row) => {
    const prefix = `${selected === row.key ? marker : ' '} ${' '.repeat(Math.min((row.depth ?? 0) * 2, Math.floor(listCells / 2)))}`
    const name = row.file?.kind === 'directory' ? `${t(row.expanded ? '▾' : '▸')} ${row.label}/` : row.file?.kind === 'symlink' ? `${row.label} ${t('(symlink)')}` : row.label
    return sliceTextCells(prefix + single(name), 0, listCells)
  }
  const line = (text: string, cells: number, primary = false) => <text wrapMode="none" fg={primary ? theme.primary : theme.foreground}>{fit(text, cells)}</text>
  const reviewScope = reviewScopeRef.current
  const title = mode === 'files' ? t('Files') : reviewScope?.kind === 'combined' ? t('Combined Changes') :
    reviewScope?.kind === 'commit' ? t('Review commit {0}', reviewScope.ref) : reviewScope?.kind === 'range' ? `${t('Compare')} ${reviewScope.base} ${t('→')} ${reviewScope.target}` : reviewScope?.kind === 'stash' ? `${t('Stash')} ${reviewScope.oid.slice(0, 12)}${separator}${reviewScope.component}` : reviewScope ? `${t('Compare')} ${reviewScope.ref}` : t('Local Changes')
  const titleWidth = measureTerminalCells(title)
  const modeScopeLabel = mode === 'files' ? '/' : comparison ? `${comparison.base.slice(0, 10)} ${t('→')} ${comparison.target.slice(0, 10)}` :
    t(reviewScope?.kind === 'combined' ? 'HEAD → working tree · read-only' : reviewScope ? 'Historical · read-only' :
      changeFilter === 'all' ? 'Working tree and index' : changeFilter === 'staged' ? 'Index' : 'Working tree')
  const scopeLabel = pathFilter && mode === 'changes' ? `${modeScopeLabel}${separator}${t('Filter')}: ${pathFilter}` : modeScopeLabel
  const visibility = mode === 'files' && manageScope && tree ? [
    { key: 'hidden', label: t('. Hidden') }, { key: 'ignored', label: t('Ignored') },
  ] as const : []
  const visibilityLabel = (key: keyof typeof scope, label: string) => innerWidth >= 40 ? `${label}: ${t(scope[key] ? 'on' : 'off')}` : `${label}${scope[key] ? '+' : ''}`
  const headerCells = innerWidth - 2 - visibility.reduce((cells, { key, label }) => cells + measureTerminalCells(visibilityLabel(key, label)) + 1, 0)
  const pageTarget = tree?.pageTarget(selectedTreeRow)
  const hasFolderBack = !!(selectedTreeRow?.expanded || fileTreeParent(selectedTreeRow?.path ?? ''))
  const notice = listNotice || (mode === 'files' ? treeView.notice : '')
  const listFreshness = mode === 'files' ? (treeView.lastSeen ? 'Last-seen observation' : treeView.state === 'Loading…' ? 'Not captured' : editorServices ? 'Workspace observed' : 'Captured locally') : freshness
  const editorDetail = mode === 'files' && !!editorServices && !!files && !!capture?.file && focus === 'detail'
  const inputAvailable = () => !isSuspended() && !actionsOpenRef.current && !changesModalRef.current && !searchOpen && !replaceOpen && !recoveryOpen && !fileActionsOpen
  const action = (id: string, label: string, shortcut: string, group: string, invoke: () => void, disabled = false): WorkspaceAction =>
    ({ id, label, shortcut, group, invoke, disabled })
  const navigation = [
    action('open', 'Open', 'Enter', 'Navigate', openSelected, !!disabled || !selected),
    action('pane', focus === 'list' ? 'Focus preview' : 'Focus list', 'Tab', 'Navigate', () => moveFocus(focusRef.current === 'list' ? 'detail' : 'list')),
    action('refresh', 'Refresh', 'R', 'Navigate', () => { void load() }, !!disabled),
    action('back', selection ? 'Cancel selection' : 'Back', 'Esc', 'Navigate', back),
  ]
  const fileActions = mode === 'files' ? [
    ...(editorServices && files ? [
      action('quick-open', 'Quick Open', 'Q', 'Find files', () => openSearch('path')),
      action('search', 'Search project', 'Ctrl+Shift+F', 'Find files', () => openSearch('text')),
      action('project-replace', 'Replace in project', 'Ctrl+Shift+H', 'Find files', () => setReplaceOpen(true)),
      action('reveal', 'Reveal active file', 'Ctrl+Shift+L', 'Files', () => reveal(), !activeEditorPath),
      action('file-operations', 'New, Save As, Move or Delete', 'Ctrl+Shift+N', 'Files', () => setFileActionsOpen(true)),
      action('recover', t('Recover drafts') + (recoveries.length ? ` (${recoveries.length})` : ''), 'Ctrl+Shift+R', 'Files', () => setRecoveryOpen(true)),
    ] : []),
    action('parent', selectedTreeRow?.expanded ? 'Collapse folder' : 'Select parent', '←', 'Folders', folderBack, !hasFolderBack),
    action('expand', 'Expand folder', '→', 'Folders', () => expand(), selectedTreeRow?.file?.kind !== 'directory' || !!selectedTreeRow.expanded),
    ...(pageTarget !== undefined ? [action('next-page', 'More entries', 'M', 'Folders', more)] : []),
    ...(manageScope ? [
      action('hidden', `${scope.hidden ? 'Hide' : 'Show'} hidden files`, '.', 'Visibility', () => toggleScope('hidden'), !!disabled),
      action('ignored', `${scope.ignored ? 'Hide' : 'Show'} ignored files`, '', 'Visibility', () => toggleScope('ignored'), !!disabled),
    ] : []),
  ] : []
  const changeEntry = focus === 'detail' ? capture?.change : undefined
  const shownBasis = viewedBasis(capture)
  const staleCapture = !!shownBasis && !isCurrentReview(shownBasis)
  const viewed = !!shownBasis && shownBasis.stamp === viewedStamp
  const canIndex = !listState && !detailState && !!liveWriteEntry()
  const changeActions = mode === 'changes' ? [
    action('scope', reviewScope ? 'Return to local changes' : 'Change scope', 'S', 'Compare', toggleChangeFilter, !!disabled),
    ...(git?.compare ? [action('compare', 'Compare a branch or ref', 'B', 'Compare', () => showChangesModal({ kind: 'branch' }))] : []),
    ...(git?.combined ? [action('combined', 'Compare HEAD to working tree', 'Z', 'Compare', () => switchComparison({ kind: 'combined' }))] : []),
    ...(git?.commit ? [action('commit-scope', 'Review a commit', 'E', 'Compare', () => showChangesModal({ kind: 'commit-scope' }))] : []),
    action('path-filter', 'Filter changed paths', 'F', 'Compare', () => showChangesModal({ kind: 'path-filter' })),
    ...(pathFilter ? [action('clear-path-filter', 'Clear path filter', 'Shift+F', 'Compare', () => applyPathFilter(''))] : []),
    action('find-diff', 'Find in captured diff', '/', 'Review', () => showChangesModal({ kind: 'diff-find' }), !changeEntry),
    action('show-whitespace', showWhitespace ? 'Hide whitespace markers' : 'Show whitespace markers', 'J', 'Review', () => setShowWhitespace(value => !value), !changeEntry),
    action('fold-context', foldContext ? 'Expand unchanged lines' : 'Fold unchanged lines', 'T', 'Review', toggleFold, !changeEntry),
    action('diff-layout', splitDiff ? 'Unified diff' : 'Split diff', 'W', 'Review', () => setSplitDiff(value => !value), !changeEntry || detailWidth - 2 < WORKSPACE_DIFF_SPLIT_MIN_WIDTH),
    ...(reviewStore?.markViewed ? [action('mark-viewed', 'Mark this revision viewed', 'K', 'Review', markViewed, !changeEntry || !shownBasis || staleCapture || viewed)] : []),
    action('prev-path', 'Previous changed path', ',', 'Review', () => nextChange(-1), !changeEntry),
    action('next-path', 'Next changed path', '.', 'Review', () => nextChange(1), !changeEntry),
    action('prev-hunk', 'Previous hunk', '[', 'Review', () => jumpHunk(-1), !changeEntry),
    action('next-hunk', 'Next hunk', ']', 'Review', () => jumpHunk(1), !changeEntry),
    ...(reviewStore ? [
      action('comment', 'Comment on selected lines', 'C', 'Review', openComment, !changeEntry || !selection),
      action('overview-note', 'Note on entire review', '', 'Review', () => {
        const anchor = overview()
        if (anchor) showChangesModal({ kind: 'comment', anchor })
        else setReviewNotice('A complete, current change inventory is needed for a review-wide note.')
      }, !overview()),
      action('notes', 'Review notes', 'N', 'Review', () => showChangesModal({ kind: 'notes' })),
    ] : []),
    ...(!reviewScope ? [
      ...(gitIndex ? [action('index', changeEntry?.group === 'staged' ? 'Unstage…' : 'Stage…', 'G', 'Git', openIndex, !canIndex)] : []),
      ...(gitCommit ? [action('commit', 'Commit staged…', 'P', 'Git', () => showChangesModal({ kind: 'commit' }))] : []),
      ...(gitDiscard ? [
        action('discard', 'Discard unstaged…', 'D', 'Git', openDiscard, !canIndex || changeEntry?.group !== 'unstaged'),
        action('discard-recovery', 'Discard recovery', 'U', 'Git', () => showChangesModal({ kind: 'discard-recovery' })),
      ] : []),
    ] : []),
  ] : []
  const selectionActions = [
    ...(onInspect ? [action('inspect', 'Inspect', 'I', 'Read', inspect, !capture || !!detailState)] : []),
    ...(onAttachSelection ? [
      action('select', 'Select lines', 'V', 'Read', beginSelection, focus !== 'detail' || !capture || !!detailState),
      action('attach', 'Add context', 'A', 'Read', attachSelection, !selection || !!detailState),
    ] : []),
    ...(mode === 'changes' && historyPort?.stashes ? [action('stashes', 'Review stash snapshots', '', 'Review', () => showChangesModal({ kind: 'stashes' }))] : []),
    ...(mode === 'changes' && git?.range ? [action('range', 'Compare two revisions', '', 'Review', () => showChangesModal({ kind: 'range' }))] : []),
    ...(gitMerge && editorServices ? [action('merge', 'Resolve three-way conflict', '', 'Review', () => {
      const entry = captureEntry() ?? selectedRow()?.change
      if (entry?.group === 'conflict') showChangesModal({ kind: 'merge', entry })
    }, (captureEntry() ?? selectedRow()?.change)?.group !== 'conflict')] : []),
    ...(git?.history ? [action('history', 'File history', 'H', 'Read', () => retained('history'), !selected && !changeEntry)] : []),
    ...(git?.blame ? [action('blame', 'Blame', 'L', 'Read', () => retained('blame'), !selected && !changeEntry)] : []),
  ]
  const allActions = [...navigation, ...fileActions, ...changeActions, ...selectionActions, ...layout.controls.actions]
  const primaryIds = focus === 'detail' ? (selection ? ['attach', 'back', 'inspect'] : ['index', 'inspect', 'select', 'back']) :
    mode === 'files' ? ['quick-open', 'search', 'next-page', 'refresh', 'back'] : ['open', 'scope', 'compare', 'refresh', 'back']
  const primaryActions = primaryIds.flatMap(id => allActions.find(item => item.id === id) ?? [])
  const searchPanel = searchMode && files ? (['text', 'path'] as const).map(kind =>
    <box key={kind} visible={searchOpen && searchMode === kind} position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={20}>
    <FileSearchScreen root={root} tabs={editorTabs} recent={recentEditors.current} files={files} mode={kind}
    suspended={suspended || !searchOpen || searchMode !== kind} isInputActive={() => searchOpen && searchMode === kind && !isSuspended()} onClose={() => setSearchOpen(false)}
    onOpen={async (match, signal) => {
      const searchTarget = await prepareSearchOpen(files, editorTabs, match, signal)
      if (signal.aborted || !alive.current || isSuspended()) return
      const { file, window } = searchTarget
      const dirty = match.source === 'buffer'
      const text = dirty ? editorTabs.entries.get(match.path)!.buffer.snapshot().text : window?.text ?? file.text
      const document = createTextDocument({ id: `search:${root}:${match.path}:${match.version ?? file.revision}`,
        title: single(match.path), text, availability: file.truncated ? 'limited' : 'retained',
        notice: dirty ? 'Unsaved buffer' : 'Captured search result' })
      cancelDetail()
      clearSelection()
      const next = { document, summary: 'Search result', file, searchTarget, initialLine: match.line }
      captureRef.current = next; setCapture(next); setSearchOpen(false); moveFocus('detail')
    }} />
    </box>) : null
  return <box width="100%" flexGrow={1} flexBasis={0} minHeight={0} paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.background} overflow="hidden">
    {!embedded && <box flexDirection="row" gap={2} height={1} flexShrink={0}>
      <Button focusable={false} isInputActive={inputAvailable} onClick={onClose}><text fg={theme.link}>{t('Back')}</text></Button>
      {(['files', 'changes'] as const).map(item => <Button key={item} focusable={false} isInputActive={inputAvailable} onClick={() => onModeChange(item)}><text fg={mode === item ? theme.primary : theme.link}>{t(item === 'files' ? 'Files' : 'Changes')}</text></Button>)}
    </box>}
    <box height={1} flexShrink={0} flexDirection="row" gap={1} paddingLeft={1} paddingRight={1} backgroundColor={theme.surface} overflow="hidden">
      <text flexShrink={0} fg={theme.muted} wrapMode="none"><span fg={theme.primary} attributes={TextAttributes.BOLD}>{fit(title, headerCells)}</span><span>{headerCells > titleWidth + 3 ? fit(` ${separator} ${scopeLabel}`, headerCells - titleWidth) : ''}</span></text>
      {visibility.map(({ key, label }) => <Button key={key} flexShrink={0} focusable={false} isInputActive={inputAvailable} onClick={() => toggleScope(key)}>
        <text wrapMode="none" fg={scope[key] ? theme.primary : theme.link} attributes={scope[key] ? TextAttributes.BOLD : undefined}>{visibilityLabel(key, label)}</text>
      </Button>)}
    </box>
    {!!reviewNotice && <text height={1} flexShrink={0} fg={theme.warning} wrapMode="none">{fit(reviewNotice)}</text>}
    <box ref={measureBody} width="100%" flexDirection="row" flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden">
      <box visible={wide || focus === 'list'} width={listWidth} flexShrink={0} minHeight={0} flexDirection="column" paddingLeft={1} paddingRight={1} overflow="hidden">
        <text height={1} flexShrink={0} fg={focus === 'list' && !suspended ? theme.primary : theme.muted} attributes={TextAttributes.BOLD} wrapMode="none">{fit(t(mode === 'files' ? 'Browse' : 'Changed paths') + separator + t('{0} entries', rows.length), listCells)}</text>
        <box flexGrow={1} flexBasis={0} minHeight={0} flexDirection="column" overflow="hidden">
          {listState ? <text fg={theme.muted} wrapMode="none">{fit(unavailable || listState.startsWith('Unable to load:') ? listState : t(listState), listCells)}</text> : pathFilter && !rows.length ?
            <text fg={theme.muted} wrapMode="none">{fit(t('No changed paths match. Shift+F clears the filter.'), listCells)}</text> : rows.slice(offset, offset + listPage).map((row) => {
            const chosen = selected === row.key
            return <text key={row.key} height={1} flexShrink={0} wrapMode="none" fg={chosen ? theme.primary : row.file?.kind === 'directory' ? theme.directory : theme.foreground}
              bg={chosen ? theme.surfaceHover : undefined}
              onMouseDown={event => {
                if (event.button !== 0 || !inputAvailable()) return
                const current = currentRows().find(item => item.key === row.key)
                if (!current) return
                moveFocus('list'); select(current)
                if (current.change || current.file?.kind === 'directory' || editorServices && mode === 'files') void open(current, undefined, true)
              }}>{rowLabel(row)}</text>
          })}
        </box>
        <text height={1} flexShrink={0} fg={notice ? theme.warning : theme.muted} wrapMode="none">{fit(notice && listFreshness === 'Last-seen observation' ? t(listFreshness) + separator + notice : notice || t(listFreshness), listCells)}</text>
      </box>
      {wide && <box width={1} flexShrink={0} backgroundColor={theme.border} />}
      <box visible={wide || focus === 'detail'} width={detailWidth} flexShrink={0} minHeight={0} paddingLeft={1} paddingRight={1} flexDirection="column" overflow="hidden">
        {editorDetail && detailState && <text height={1} flexShrink={0} wrapMode="none" fg={theme.warning}>{fit(detailState, detailWidth - 2)}</text>}
        {editorServices && files && mode === 'files' && capture?.file ? <EditorViews layout={layout} width={Math.max(1, detailWidth - 2)} height={Math.max(1, (bodyHeight ?? page) - (editorDetail && detailState ? 1 : 0))}
          enabled={inputAvailable} focus={() => moveFocus('detail')}>
          <EditorPane views={layout.controls} root={root} problems={problems} registerProblemOpen={handler => { openEditorProblem.current = handler; return () => { if (openEditorProblem.current === handler) openEditorProblem.current = undefined } }} compareRevision={git?.range && git.revisionFile ? compareRevision : undefined} editorTabs={editorTabs} tabsRevision={tabsRevision} onActivePathChange={setActiveEditorPath} onReveal={reveal} onOpen={(path, line) => { void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }, line) }} snapshot={capture.file} searchTarget={capture.searchTarget} preview={capture.preview} observation={observation} onDirtyChange={onEditorDirtyChange} initialLine={capture.initialLine} files={files} services={editorServices} active={focus === 'detail' && !suspended && !actionsOpen && !searchOpen && !replaceOpen && !recoveryOpen && !fileActionsOpen} registerKeyboard={handler => { editorKeyboard.current = handler; return () => { if (editorKeyboard.current === handler) editorKeyboard.current = undefined } }} isInputActive={() => focusRef.current === 'detail' && inputAvailable()} onLeave={() => moveFocus('list')} onAttach={onAttachSelection} />
        </EditorViews> : <>
        <text fg={focus === 'detail' && !suspended ? theme.primary : theme.muted} attributes={TextAttributes.BOLD} wrapMode="none">{fit(capture ? t('Read-only') + separator + capture.document.title : t('Preview'), detailWidth - 2)}</text>
        {selection && line(t('Selecting lines {0}–{1}', Math.min(selection.anchor, selection.line) + 1, Math.max(selection.anchor, selection.line) + 1), detailWidth - 2, true)}
        {detailState ? line(detailState, detailWidth - 2) : capture ? <>
          <text fg={staleCapture ? theme.warning : theme.muted} wrapMode="none">{fit(`${staleCapture ? t('Historical capture') + separator : ''}${viewed ? t('Viewed') + separator : ''}${capture.summary}`, detailWidth - 2)}</text>
          {mode === 'changes' ? <WorkspaceDiffReview document={capture.document} start={diffVisualIndex(capture, scroll)} count={Math.max(1, page - 1)}
            width={detailWidth - 2} selection={selection} split={splitDiff && detailWidth - 2 >= WORKSPACE_DIFF_SPLIT_MIN_WIDTH}
            showWhitespace={showWhitespace} foldContext={foldContext} /> :
          <box flexDirection="column" flexGrow={1} minHeight={0} overflow="hidden" backgroundColor={theme.surface}>
            {capture.document.range(scroll, Math.max(1, page - 1)).map((text, i) => {
              const lineIndex = scroll + i
              const selectedLine = selection && lineIndex >= Math.min(selection.anchor, selection.line) && lineIndex <= Math.max(selection.anchor, selection.line)
              const activeLine = selection?.line === lineIndex
              return <text key={lineIndex} wrapMode="none" fg={selectedLine ? theme.primary : theme.foreground} bg={selectedLine ? theme.surfaceHover : undefined}>{`${activeLine ? marker : selectedLine ? marked : ' '} ${lineIndex + 1} ${sliceTextCells(clean(text), 0, Math.max(1, detailWidth - String(lineIndex + 1).length - 5))}`}</text>
            })}
          </box>}
          <text fg={theme.muted} wrapMode="none">{fit(mode === 'changes' && foldContext ? t('Context folded · raw line {0} of {1}', scroll + 1, captureLineCount(capture)) :
            captureLineCount(capture) ? t('Lines {0}–{1} / {2} · horizontally clipped', scroll + 1, Math.min(captureLineCount(capture), scroll + page - 1), captureLineCount(capture)) : t('No diff lines in this capture.'), detailWidth - 2)}</text>
        </> : line(t('Select an entry and press Enter.'), detailWidth - 2)}
        </>}
      </box>
    </box>
    {!suspended && !editorDetail && <WorkspaceActionBar width={width - 2} actions={primaryActions} active={inputAvailable} onMore={() => showActions(true)} />}
    {actionsOpen && <WorkspaceActionsMenu title={`${mode === 'files' ? 'Files' : 'Changes'} actions`} width={width} height={height}
      actions={allActions} active={() => actionsOpenRef.current && !isSuspended()} onClose={() => showActions(false)} />}
    {fileActionsOpen && editorServices && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={23}><EditorFileActions tabs={editorTabs} path={activeEditorPath} services={editorServices} isInputActive={() => fileActionsOpen && !isSuspended()} onClose={() => setFileActionsOpen(false)} onOpen={path => { void load(); void open({ key: path, path, label: path, file: { path, name: path.split('/').at(-1)!, kind: 'file' } }) }} onRemoved={path => { editorTabs.close(path); onEditorDirtyChange?.(path, false); const remaining = editorTabs.entries.values().next().value; const next = remaining ? { document: createTextDocument({ id: `file:${remaining.snapshot.path}`, title: remaining.snapshot.path, text: remaining.snapshot.text }), summary: 'Retained editor', file: remaining.snapshot } : undefined; captureRef.current = next; setCapture(next); setActiveEditorPath(remaining?.snapshot.path); moveFocus('list'); void load() }} /></box>}
    {recoveryOpen && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={22}><EditorRecoveryScreen records={recoveries} isInputActive={() => recoveryOpen && !isSuspended()} onOpen={openRecovery} onClose={() => setRecoveryOpen(false)} /></box>}
    {replaceOpen && files && <box position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={21}><WorkspaceReplaceScreen root={root} files={files} tabs={editorTabs} services={editorServices} active={!isSuspended()} isInputActive={() => replaceOpen && !isSuspended()} onClose={() => setReplaceOpen(false)} onApplied={paths => { setTabsRevision(value => value + 1); for (const path of paths) { const tab = editorTabs.entries.get(path); if (tab) onEditorDirtyChange?.(path, tab.buffer.snapshot().dirty) }; if (!captureRef.current?.file && paths[0]) { const first = editorTabs.entries.get(paths[0]); if (first) { const document = createTextDocument({ id: `replacement:${root}:${paths[0]}`, title: paths[0], text: first.snapshot.text }); const next = { document, summary: 'Modified replacement buffers', file: first.snapshot }; captureRef.current = next; setCapture(next) } } }} /></box>}
    {changesModal && <box position="absolute" top={0} left={0} width="100%" height="100%" backgroundColor={theme.surface} zIndex={24}>
      {(changesModal.kind === 'history' || changesModal.kind === 'blame' || changesModal.kind === 'stashes') && historyPort && <WorkspaceHistoryPanel
        port={historyPort} kind={changesModal.kind} path={'path' in changesModal ? changesModal.path : ''} width={width} height={height}
        active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()}
        onCommit={inspectHistoricalCommit}
        onStash={(oid, component) => switchComparison({ kind: 'stash', oid, component })} />}
      {changesModal.kind === 'range' && <WorkspaceReviewInput title="Compare immutable revisions" placeholder="base target [direct|merge-base]" active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={chooseRange} />}
      {changesModal.kind === 'merge' && gitMerge && editorServices && <WorkspaceMergeEditor port={gitMerge} onInspect={onInspect} entry={changesModal.entry} services={editorServices} width={width} height={height}
        active={() => changesModalRef.current === changesModal && !isSuspended()} lifecycleActive={() => changesModalRef.current === changesModal && !suspended} onClose={() => showChangesModal()} onSaved={() => effectApplied('Merge result saved to worktree only. The index remains unchanged.')} />}
      {changesModal.kind === 'branch' && <WorkspaceReviewInput title="Compare merge base of ref and captured HEAD → captured HEAD" placeholder="Ref, e.g. main" initial={reviewScope?.kind === 'branch' ? reviewScope.ref : undefined} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={ref => switchComparison({ kind: 'branch', ref })} />}
      {changesModal.kind === 'commit-scope' && <WorkspaceReviewInput title="Review one commit without changing the checkout" placeholder="Git ref and optional parent, e.g. HEAD 2" initial={reviewScope?.kind === 'commit' ? [reviewScope.ref, reviewScope.parent].filter(value => value !== undefined).join(' ') : undefined} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={chooseCommit} />}
      {changesModal.kind === 'path-filter' && <WorkspaceReviewInput title="Filter changed paths (Shift+F clears the filter)" placeholder="Path contains…" initial={pathFilter} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={applyPathFilter} />}
      {changesModal.kind === 'diff-find' && <WorkspaceReviewInput title="Find in captured diff" placeholder="Text to find…" initial={diffNeedle.current} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={findInDiff} />}
      {changesModal.kind === 'comment' && reviewStore && <WorkspaceReviewInput title={changesModal.anchor.overview ? 'Review-wide note' : `Review note · ${changesModal.anchor.path}:${changesModal.anchor.newLine ?? changesModal.anchor.oldLine ?? changesModal.anchor.startLine}`} placeholder="What should the agent revise?" active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onSubmit={async text => {
        await reviewStore.add(changesModal.anchor, text)
        if (alive.current && changesModalRef.current === changesModal) { showChangesModal({ kind: 'notes' }); setReviewNotice('Review note saved. No prompt was sent.') }
      }} />}
      {changesModal.kind === 'notes' && reviewStore && <WorkspaceReviewNotes store={reviewStore} width={width} height={height} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} revision={noteRevision} currentCapture={currentReviewCapture(capture)} onInspectExport={onInspect} onInspectRuns={reviewRuns && onInspect ? inspectReviewRuns : undefined} onAttach={note => {
        if (isSuspended() || !onAttachSelection) return
        const attached = onAttachSelection(createReviewSelection(root, note, noteRevision(note)), { noteId: note.id, revision: note.revision, root })
        if (attached === false) return
        showChangesModal(); setReviewNotice('Review note added to composer context. Nothing was sent.')
      }} />}
      {changesModal.kind === 'index' && guardedIndex && <WorkspaceGitIndexPanel port={guardedIndex} entry={changesModal.entry} width={width} height={height} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onApplied={() => { showChangesModal(); effectApplied('Index updated. Refreshing live changes; retained diff is historical.') }} />}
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
          if (changesModal.kind === 'discard' && incompleteInventory.current) return { kind: 'unavailable', notice: 'Incomplete change inventory. Refresh Changes.' }
          const result = changesModal.kind === 'discard' ? await gitDiscard.preview(changesModal.entry, signal) : await gitDiscard.previewRecovery(changesModal.id, signal)
          return result.kind !== 'ready' ? result : { kind: 'ready', token: result.token,
            facts: [result.path, changesModal.kind === 'discard' ? 'Index and HEAD stay unchanged. Private recovery is required before writing.' : 'Index and HEAD stay unchanged. The original verified postimage is required.'],
            documents: [{ label: 'Current worktree', text: result.before }, { label: changesModal.kind === 'discard' ? 'Proposed worktree (index)' : 'Proposed worktree (retained bytes)', text: result.after }] }
        }}
        apply={async (token, _, signal, active) => {
          const eligible = () => changesModal.kind !== 'discard' || !incompleteInventory.current
          if (!eligible()) return { kind: 'refused', notice: 'Incomplete change inventory. Refresh Changes.' }
          const result = await gitDiscard.apply(token, signal, () => eligible() && active())
          if (result.kind === 'applied') return { kind: 'applied', notice: `Discarded unstaged changes in ${result.path}. Private recovery: ${result.recoveryId}.` }
          if (result.kind === 'restored') return { kind: 'applied', notice: result.notice ?? `Restored the retained bytes for ${result.path}.` }
          return { kind: result.kind, notice: result.kind === 'uncertain' ? `${result.notice} Recovery ID: ${result.recoveryId}` : result.notice }
        }} />}
      {changesModal.kind === 'commit' && gitCommit && <WorkspaceGitActionPanel
        title="Commit the complete staged tree" action="Commit" confirmLabel="Commit reviewed tree locally" width={width} height={height}
        requiresMessage suspended={suspended} active={() => changesModalRef.current === changesModal && !isSuspended()} onClose={() => showChangesModal()} onApplied={effectApplied}
        preview={async signal => {
          const evidence = captureWorkspaceGitValidation(useChatStore.getState().runState?.sessionState)
          const result = await gitCommit.preview(signal, evidence)
          return result.kind !== 'ready' ? result : { kind: 'ready', token: result.token,
            facts: [`Branch ${result.branch} · ${result.paths.length} staged paths · no push`, `Parent ${result.head ?? '(unborn)'}`, `Tree ${result.tree}`, stagedValidationLabel(result.validation)],
            documents: [{ label: 'Complete staged patch', text: result.diff }, { label: 'Every staged path', text: result.paths.map(path => JSON.stringify(path)).join('\n') }] }
        }}
        apply={async (token, message, signal, active) => {
          const result = await gitCommit.apply(token, message, signal, active)
          return result.kind === 'applied' ? { kind: 'applied', notice: result.notice ?? `Committed ${result.oid} on ${result.branch}. Nothing was pushed.` }
            : { kind: result.kind === 'unknown' ? 'uncertain' : 'refused', notice: result.notice }
        }} />}
    </box>}
    {searchPanel}
  </box>
}
