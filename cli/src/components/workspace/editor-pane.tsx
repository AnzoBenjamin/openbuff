import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { TextAttributes, type BoxRenderable, type KeyEvent, type TextRenderable } from '@opentui/core'
import stringWidth from 'string-width'
import type { EditorLanguageService } from '@openbuff/sdk'
import { useAppContext } from '@opentui/react'
import { createHash } from 'node:crypto'

import { EditorBuffer } from '../../editor/editor-buffer'
import { editorInputChanges, editorInputWindow } from '../../editor/editor-buffer-input'
import { reloadLineMap } from '../../editor/editor-buffer-types'
import { createEditorComparison, type EditorCompareRevision } from '../../editor/editor-comparisons'
import { EditorTabs, EditorNavigationHistory, observeEditorSnapshot, resolveEditorConflict, savedEditorSnapshot, type EditorTab as Tab } from '../../editor/editor-tabs'
import type { createEditorPersistence } from '../../editor/editor-persistence'
import type { EditorLifecycle } from '../../editor/editor-lifecycle'
import { sameWorkspaceMutationBasis, type WorkspaceFilesPort, type WorkspaceFileSnapshot, type WorkspaceMutationBasis } from '../../workspace/workspace-files'
import type { WorkspaceSourceSelection } from '../../workspace/source-selection'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useWorkspaceChrome } from './workspace-chrome'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells, textOffsetAtDisplay } from '../../utils/text-boundaries'
import { createMarkdownPalette } from '../../utils/theme-system'
import { EditorSourceView, moveWrappedRow } from './editor-source-view'
import { loadSettings } from '../../utils/settings'
import { captureEditorView, restoreEditorView, type EditorViewControls } from './editor-views'
import { activateSearchOpen, type SearchOpen } from './search-open'
import { EditorReplacePanel } from './editor-replace-panel'
import { useEditorLanguage } from './use-editor-language'
import { copyTextToClipboard } from '../../utils/clipboard'
import { MultilineInput } from '../multiline-input'
import { Button } from '../button'
import { createTextPasteHandler } from '../../utils/strings'
import { createTextDocument } from '../../utils/output-document'
import { useOutputReaderStore } from '../../state/output-reader-store'
import { createWorkspaceDocument } from '../../workspace/workspace-document'
import { readWorkspaceLineWindow } from '../../workspace/workspace-lines'
import type { WorkspaceObservation } from '../../workspace/workspace-observation'
import type { WorkspaceProblemLocation, WorkspaceProblems } from '../../workspace/workspace-problems'
import { WorkspaceActionBar, WorkspaceActionsMenu, type WorkspaceAction } from './workspace-actions'

export type EditorLanguagePort = Pick<EditorLanguageService, 'request' | 'dispose'> & Partial<Pick<EditorLanguageService, 'releaseDocument'>>
type EditorPersistence = ReturnType<typeof createEditorPersistence>
export interface EditorServices {
  persistence: Pick<EditorPersistence, 'save' | 'writeRecovery' | 'readRecovery' | 'clearRecovery'> & Partial<Omit<EditorPersistence, 'save' | 'writeRecovery' | 'readRecovery' | 'clearRecovery'>>
  lifecycle?: EditorLifecycle
  language?: EditorLanguagePort
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const fit = (value: string, width: number, clipMark: string) => stringWidth(value) <= width ? value : width > 0 ? sliceTextCells(value, 0, width - 1) + clipMark : ''
type EditorShortcut = Pick<KeyEvent, 'name'> & Partial<Pick<KeyEvent, 'ctrl' | 'shift' | 'meta' | 'option'>>
type EditorPrompt = 'find' | 'goto' | 'block' | 'rename' | 'compare'

function EditorTabStrip({ entries, path, width, focused, active, onSwitch }: {
  entries: Map<string, Tab>; path: string; width: number; focused: boolean; active(): boolean; onSwitch(path: string): void
}) {
  const theme = useTheme()
  const chrome = useWorkspaceChrome()
  const tabs = [...entries]
  const index = Math.max(0, tabs.findIndex(([name]) => name === path))
  const limit = Math.max(1, Math.min(8, Math.floor((width - 5) / 14)))
  const start = Math.max(0, Math.min(index - Math.floor(limit / 2), tabs.length - limit))
  const hidden = Math.max(0, tabs.length - limit)
  const overflow = hidden && width >= 10 ? `+${hidden}` : ''
  const shown = tabs.slice(start, start + limit)
  const tabWidth = Math.min(30, Math.floor((width - (overflow ? overflow.length + 1 : 0) - Math.max(0, shown.length - 1)) / Math.max(1, shown.length)))
  return <box flexDirection="row" gap={1} height={1} flexShrink={0} overflow="hidden">
    {shown.map(([name, tab]) => {
      const selected = path === name
      const marker = selected ? chrome.selected + ' ' : ''
      const dirty = tab.buffer.snapshot().dirty ? '*' : ''
      const preview = !tab.pinned && tabWidth >= 14 ? ` [${chrome.t('preview')}]` : !tab.pinned && tabWidth >= 6 ? '~' : ''
      const filename = fit(clean(name.split('/').at(-1) ?? name), Math.max(0, tabWidth - marker.length - dirty.length - stringWidth(preview)), chrome.clipMark)
      return <Button key={name} flexShrink={0} focusable={false} isInputActive={active} onClick={() => onSwitch(name)} backgroundColor={selected ? theme.surface : undefined}>
        <text wrapMode="none" fg={selected ? focused ? theme.primary : theme.foreground : theme.muted} attributes={selected ? TextAttributes.BOLD : 0}>{sliceTextCells(`${marker}${filename}${dirty}${preview}`, 0, tabWidth)}</text>
      </Button>
    })}
    {!!overflow && <text fg={theme.muted} wrapMode="none">{overflow}</text>}
  </box>
}
// The source outside the controlled input still accepts click-to-position.
// Clip by grapheme before rendering so a neighboring giant line stays cheap.
function InputContext({ buffer, first, count, width, active, render }: {
  buffer: EditorBuffer; first: number; count: number; width: number; active(): boolean; render(): void
}) {
  const node = useRef<TextRenderable | null>(null)
  const theme = useTheme()
  const rows = Math.min(count, buffer.lineCount - first)
  if (rows <= 0) return null
  const lines = Array.from({ length: rows }, (_, i) => {
    const line = first + i
    return buffer.slice(buffer.offsetAt(line, 0), buffer.offsetAt(line, width))
  })
  const text = lines.map(line => clean(line.replaceAll('\t', '    '))).join('\n')
  return <box flexShrink={1} minHeight={0} height={rows} paddingLeft={1} paddingRight={1} overflow="hidden">
    <text ref={node} wrapMode="none" fg={theme.inputFocusedFg} onMouseDown={event => {
      if (!active() || !node.current) return
      const row = Math.floor(event.y - node.current.y), source = lines[row]
      if (source === undefined || clean(source.replaceAll('\t', '')) !== source.replaceAll('\t', '')) return
      const offset = buffer.offsetAt(first + row, 0) + textOffsetAtDisplay(source, Math.max(0, event.x - node.current.x))
      buffer.setSelections([{ anchor: offset, head: offset }]); render()
    }}>{text}</text>
  </box>
}

// Viewport indices are zero-based; the editable caret uses UTF-16 offsets.
function focusSourceLine(tab: Tab, line: number) {
  const row = Math.max(0, Math.min(tab.buffer.lineCount - 1, line))
  const offset = tab.buffer.offsetAt(row, 0)
  tab.buffer.setSelections([{ anchor: offset, head: offset }])
  return row
}

type ComparedDisk = { path: string; version: number; diskHash: string; diskIdentity?: WorkspaceMutationBasis }
const sameComparedDisk = (a: ComparedDisk | undefined, b: ComparedDisk) =>
  a?.path === b.path && a.version === b.version && a.diskHash === b.diskHash &&
  sameWorkspaceMutationBasis(a.diskIdentity, b.diskIdentity)

/** One buffer owner per path; switching previews never discards dirty content. */
export function EditorPane({ root, snapshot, searchTarget, views, preview = false, editorTabs, tabsRevision, onActivePathChange, onReveal, files, services, observation, active, isInputActive, onLeave, onAttach, onOpen, initialLine, registerKeyboard, onDirtyChange, compareRevision, problems, registerProblemOpen }: {
  root: string; snapshot: WorkspaceFileSnapshot; preview?: boolean; files: WorkspaceFilesPort; services: EditorServices; observation?: WorkspaceObservation
  searchTarget?: SearchOpen
  views?: EditorViewControls
  editorTabs?: EditorTabs; tabsRevision?: number; onActivePathChange?(path: string): void; onReveal?(path: string): void
  active: boolean; initialLine?: number; isInputActive?(): boolean; onLeave(): void
  registerKeyboard?(handler: (event: KeyEvent) => void): () => void
  onAttach?(selection: WorkspaceSourceSelection): void
  onOpen?(path: string, line?: number): void
  onDirtyChange?(path: string, dirty: boolean): void
  compareRevision?: EditorCompareRevision
  problems?: WorkspaceProblems
  registerProblemOpen?(handler: (location: WorkspaceProblemLocation) => boolean): () => void
}) {
  const theme = useTheme()
  const { t, separator, clipMark } = useWorkspaceChrome()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const { terminalWidth, terminalHeight } = useTerminalDimensions()
  const tabLifecycle = useRef(editorTabs ?? new EditorTabs())
  const tabs = useRef(tabLifecycle.current.entries)
  const history = useRef(new EditorNavigationHistory())
  const navigationRequest = useRef<AbortController | undefined>(undefined)
  const [path, setPath] = useState(snapshot.path)
  const pathRef = useRef(path); pathRef.current = path
  const activatedTab = useRef<Tab | undefined>(undefined)
  const [revision, redraw] = useState(0)
  const [recoveryReady, setRecoveryReady] = useState(!services.persistence.initializeRecovery)
  const recoveryReadyRef = useRef(recoveryReady); recoveryReadyRef.current = recoveryReady
  const [editing, setEditing] = useState(false)
  const editingRef = useRef(false)
  const [scroll, setScroll] = useState(0)
  const scrollRef = useRef(0)
  const [range, setRange] = useState<{ anchor: number; line: number }>()
  const rangeRef = useRef<typeof range>(undefined)
  const [notice, setNotice] = useState('')
  const [replaceOpen, updateReplaceOpen] = useState(false)
  const replaceRef = useRef(false)
  const setReplaceOpen = (open: boolean) => { replaceRef.current = open; updateReplaceOpen(open) }
  // Keyboard and paste can arrive in the same native batch before the modal mounts.
  const [actionsOpen, updateActionsOpen] = useState(false)
  const actionsRef = useRef(false)
  const setActionsOpen = (open: boolean) => { actionsRef.current = open; updateActionsOpen(open) }
  const wrapOffsets = useRef(new WeakMap<Tab, number>())
  const [character, setCharacter] = useState(0)
  const [horizontal, setHorizontal] = useState(0)
  const bookmarks = useRef(new Map<string, number>())
  const lastFind = useRef('')
  const [prompt, updatePrompt] = useState<EditorPrompt>()
  const promptRef = useRef<EditorPrompt | undefined>(undefined)
  const setPrompt = (value: EditorPrompt | undefined) => { promptRef.current = value; updatePrompt(value) }
  const [query, setQuery] = useState('')
  const [queryCursor, setQueryCursor] = useState(0)
  const [recovery, setRecovery] = useState<Awaited<ReturnType<EditorServices['persistence']['readRecovery']>>>()
  const offeredRecovery = (tab: Tab) => recovery?.path === tab.snapshot.path && !tab.buffer.matchesText(recovery.text) ? recovery : undefined
  const recoveryReadVersion = useRef(0)
  const [saving, setSaving] = useState(false)
  const discard = useRef<ComparedDisk | undefined>(undefined)
  const compared = useRef<ComparedDisk | undefined>(undefined)
  const rebaseArmed = useRef<ComparedDisk | undefined>(undefined)
  const saveBusy = useRef(false)
  const observer = useRef<{ pause(): void; resume(): void } | undefined>(undefined)
  const recoveryQueue = useRef({ pending: new Map<string, ReturnType<EditorBuffer['snapshot']> | undefined>(), running: false })
  const request = useRef<AbortController | undefined>(undefined)
  const comparisonRequest = useRef<AbortController | undefined>(undefined)
  const inputOwner = useRef({ active, isInputActive }); inputOwner.current = { active, isInputActive }
  const enabled = () => inputOwner.current.isInputActive ? inputOwner.current.isInputActive() : inputOwner.current.active
  const cancelComparison = () => { comparisonRequest.current?.abort(); comparisonRequest.current = undefined }
  useLayoutEffect(() => { if (!enabled()) cancelComparison() })
  useLayoutEffect(() => () => cancelComparison(), [root, files, active])
  useEffect(() => useOutputReaderStore.subscribe((next, previous) => {
    if (next.request !== previous.request) cancelComparison()
  }), [])
  const contentActive = () => enabled() && !actionsRef.current && !promptRef.current && !replaceRef.current
  const editingActive = () => contentActive() && editingRef.current
  const promptActive = () => enabled() && !actionsRef.current && !replaceRef.current && !!promptRef.current
  const menuActive = () => enabled() && actionsRef.current
  const openActions = () => {
    if (!contentActive() || !current()) return
    navigationRequest.current?.abort(); cancelComparison()
    setActionsOpen(true)
  }
  const [bodyHeight, setBodyHeight] = useState<number>()
  const captureBody = useCallback((node: BoxRenderable | null) => {
    if (!node) return
    const update = () => { setBodyHeight(Math.max(0, Math.floor(node.height))) }
    node.onSizeChange = update
    update()
    return () => { if (node.onSizeChange === update) node.onSizeChange = undefined }
  }, [])
  const visibleCount = Math.max(0, bodyHeight ?? terminalHeight - 3)
  const { keyHandler } = useAppContext()
  const render = () => redraw(n => n + 1)
  const current = () => tabs.current.get(pathRef.current)
  const dirtyNow = tabs.current.get(path)?.buffer.snapshot().dirty ?? false
  useEffect(() => { if (path) onDirtyChange?.(path, dirtyNow) }, [path, dirtyNow, onDirtyChange])
  useEffect(() => { if (path) onActivePathChange?.(path) }, [path, onActivePathChange])
  useEffect(() => { tabLifecycle.current.onViewChange?.() }, [path, scroll, revision, tabsRevision])
  const setPosition = (value: number, offset = 0) => {
    const tab = current()
    const line = tab ? Math.max(0, Math.min(value, tab.buffer.lineCount - 1)) : 0
    if (tab) { tab.scroll = line; wrapOffsets.current.set(tab, offset) }
    scrollRef.current = line; setScroll(line); setCharacter(offset)
  }
  const toggleWrap = () => {
    const tab = current(); if (!tab) return
    tab.wrap = !tab.wrap
    setPosition(tab.scroll); render()
  }
  useEffect(() => {
    let valid = true
    if (!services.persistence.initializeRecovery) return
    void services.persistence.initializeRecovery().then(() => { if (valid) { recoveryReadyRef.current = true; setRecoveryReady(true) } }).catch(error => { if (valid) setNotice(`Recovery unavailable; editing is disabled: ${errorText(error)}`) })
    return () => { valid = false }
  }, [services.persistence])
  const setEdit = (value: boolean) => { if (value && !recoveryReadyRef.current) { setNotice('Durable recovery is not ready; editing is disabled.'); return }; if (value) tabLifecycle.current.pin(pathRef.current); editingRef.current = value; setEditing(value); setNotice('') }
  const clearRange = () => { rangeRef.current = undefined; setRange(undefined) }
  const rememberRecovery = (tab: Tab, retainClean = true) => {
    const state = tab.buffer.snapshot()
    if (!state.dirty && retainClean) return
    if (services.persistence.enqueueRecovery) {
      try { if (services.lifecycle) services.lifecycle.track(state); else services.persistence.enqueueRecovery(state) }
      catch (error) { recoveryReadyRef.current = false; setRecoveryReady(false); setNotice(`Recovery failed; edits retained in memory: ${errorText(error)}`) }
      return
    }
    const queue = recoveryQueue.current
    queue.pending.set(state.path, state.dirty ? state : undefined)
    if (queue.running) return
    queue.running = true
    void (async () => {
      try {
        while (queue.pending.size) {
          const [target, record] = queue.pending.entries().next().value!
          queue.pending.delete(target)
          try {
            if (record) await services.persistence.writeRecovery(record)
            else await services.persistence.clearRecovery(target)
          } catch (error) { setNotice(`Recovery unavailable: ${errorText(error)}`) }
        }
      } finally { queue.running = false }
    })()
  }
  const update = () => {
    const tab = current()
    if (tab) { const state = tab.buffer.snapshot(); if (state.dirty) tabLifecycle.current.pin(state.path); onDirtyChange?.(state.path, state.dirty); rememberRecovery(tab, false) }
    cancelComparison()
    request.current?.abort(); request.current = undefined
    languageActions.clear()
    render()
  }
  const rememberPosition = () => {
    const tab = current()
    if (tab && tab === activatedTab.current) history.current.update({ path: pathRef.current, line: tab.startLine + tab.scroll })
  }
  const observeTab = (tab: Tab, disk: WorkspaceFileSnapshot) => {
    const previous = tab.snapshot, buffer = tab.buffer
    const result = observeEditorSnapshot(tab, disk)
    if (buffer !== tab.buffer) views?.syncRangeWindow?.(tab)
    if (result !== 'reloaded' || buffer !== tab.buffer) return result
    const lineAt = reloadLineMap(previous.text, disk.text)
    tab.scroll = lineAt(tab.scroll)
    const prefix = `${disk.path}:`
    const marks = [...bookmarks.current].filter(([key]) => key.startsWith(prefix))
    for (const [key] of marks) bookmarks.current.delete(key)
    for (const [, value] of marks) {
      const target = tab.startLine + lineAt(value - tab.startLine)
      bookmarks.current.set(`${prefix}${target}`, target)
    }
    if (activatedTab.current === tab && current() === tab) {
      setPosition(tab.scroll, wrapOffsets.current.get(tab))
      const selected = rangeRef.current
      if (selected) {
        const next = { anchor: lineAt(selected.anchor), line: lineAt(selected.line) }
        rangeRef.current = next; setRange(next)
      }
      rememberPosition()
      cancelComparison(); languageActions.clear()
    }
    return result
  }
  const switchTab = (next: string, line?: number, record = true) => {
    if (record) rememberPosition()
    const tab = tabs.current.get(next); if (!tab) return
    navigationRequest.current?.abort(); request.current?.abort(); cancelComparison()
    if (line !== undefined && !tab.limited) tab.scroll = focusSourceLine(tab, line - 1)
    activatedTab.current = tab
    if (next !== pathRef.current) setRecovery(undefined)
    tab.wrap ??= loadSettings().editorWrap ?? false
    pathRef.current = next; setPath(next); setPosition(tab.scroll, line === undefined ? wrapOffsets.current.get(tab) : 0); clearRange(); setPrompt(undefined); setReplaceOpen(false); setActionsOpen(false); languageActions.clear(); compared.current = undefined; rebaseArmed.current = undefined; discard.current = undefined; setEdit(false)
    if (record) history.current.visit({ path: next, line: line ?? tab.startLine + tab.scroll })
    render()
  }
  useEffect(() => {
    if (activatedTab.current) rememberPosition()
    if (searchTarget) {
      try {
        activateSearchOpen(tabLifecycle.current, searchTarget)
        switchTab(snapshot.path, initialLine)
      } catch (error) { setNotice(`Cannot open search result: ${errorText(error)}`) }
      return
    }
    const opened = tabLifecycle.current.open(snapshot, preview)
    const tab = opened.tab
    if (!tab) { setNotice(opened.reason!); return }
    const sameView = activatedTab.current === tab && initialLine === undefined && !tab.limited
    // A retained tab can already hold a newer disk observation. Its saved base
    // is not another disk read and must not clear that pending conflict.
    const observed = tab.snapshot === snapshot ? 'unchanged' : observeTab(tab, snapshot)
    if (sameView && !tab.limited) render()
    else switchTab(snapshot.path, initialLine)
    if (observed === 'retained-dirty') setNotice('Disk content is now limited or binary · local draft and undo retained · save will recheck the disk basis')
    else if (initialLine !== undefined && tab.limited) void rangeWindow(initialLine, false)
  }, [snapshot, preview, initialLine, searchTarget])
  useEffect(() => {
    if (!path) return
    let valid = true
    const version = recoveryReadVersion.current
    const isCurrent = () => valid && pathRef.current === path && recoveryReadVersion.current === version
    services.persistence.readRecovery(path).then(value => { if (isCurrent()) { if (value && !current()?.buffer.matchesText(value.text)) tabLifecycle.current.pin(path); setRecovery(value); render() } }).catch(error => { if (isCurrent()) setNotice(`Recovery unavailable: ${errorText(error)}`) })
    return () => { valid = false; request.current?.abort() }
  }, [path, services])
  const watchedTab = tabs.current.get(path)
  const watchedBuffer = watchedTab?.limited ? undefined : watchedTab?.buffer
  useLayoutEffect(() => {
    if (!path || !active || !observation || !watchedTab || !watchedBuffer) return
    let busy = false, queued = false
    const controller = new AbortController()
    const live = () => !controller.signal.aborted && pathRef.current === path && current() === watchedTab &&
      watchedTab.buffer === watchedBuffer && !watchedTab.limited
    const resume = () => { if (queued && !busy && !saveBusy.current) void check() }
    const check = async () => {
      if (!live()) return
      if (busy || saveBusy.current) { queued = true; return }
      const accepted = watchedTab.snapshot, pending = watchedTab.observedConflict
      busy = true; queued = false
      try {
        const disk = await files.readFile(path, controller.signal)
        // A notification supersedes even a successful read. Applying the stale
        // capture first could move the caret or change the accepted disk basis.
        if (live() && !queued && !saveBusy.current && watchedTab.snapshot === accepted &&
          watchedTab.observedConflict === pending && !disk.truncated && disk.kind === 'text') {
          const result = observeTab(watchedTab, disk)
          if (result !== 'unchanged' || pending) render()
        }
      } catch (error) { if (live() && !queued) setNotice(`Disk observation unavailable: ${errorText(error)}`) }
      finally { busy = false; resume() }
    }
    const owner = { pause: () => { if (busy) queued = true }, resume }
    observer.current = owner
    const stop = observation.subscribe([path], () => { void check() })
    void check()
    return () => {
      if (observer.current === owner) observer.current = undefined
      controller.abort(); stop()
    }
  }, [root, path, files, active, observation, watchedTab, watchedBuffer])
  useEffect(() => () => { navigationRequest.current?.abort() }, [])
  const saveTab = async (tab: Tab | undefined = current()): Promise<boolean> => {
    if (!tab || tab.limited || saveBusy.current) return false
    const buffer = tab.buffer, basis = buffer.snapshot()
    saveBusy.current = true; observer.current?.pause(); setSaving(true); setNotice('Saving…')
    try {
      const result = await services.persistence.save({ path: basis.path, beforeHash: basis.baseHash, text: basis.text,
        expectedIdentity: basis.mutationBasis })
      if (tabs.current.get(basis.path) !== tab || tab.buffer !== buffer) return false
      if (result.status === 'saved') {
        tab.buffer.markSaved({ version: basis.version, text: basis.text, hash: result.revision, mutationBasis: result.mutationBasis })
        tab.snapshot = savedEditorSnapshot(basis.path, basis.text, result.revision, result.mutationBasis)
        if (!tab.buffer.snapshot().conflict) tab.observedConflict = undefined
        onDirtyChange?.(basis.path, tab.buffer.snapshot().dirty)
        rememberRecovery(tab, false)
        setNotice('Saved · exact disk basis verified')
        return !tab.buffer.snapshot().dirty
      } else { setNotice(`${result.status}: ${result.message}`); return false }
    } catch (error) { setNotice(`Save failed: ${errorText(error)}`); return false }
    finally { saveBusy.current = false; observer.current?.resume(); setSaving(false); render() }
  }
  useEffect(() => {
    if (!services.lifecycle) return
    const stops = [...tabs.current].map(([name, tab]) => services.lifecycle!.register(name, { snapshot: () => tab.buffer.snapshot(), save: () => saveTab(tab) }))
    return () => { for (const stop of stops) stop() }
  }, [services.lifecycle, revision, path, tabsRevision])
  const save = () => saveTab()
  const jumpToLine = (line: number, character = 0) => {
    const tab = current(); if (!tab || tab.limited) return
    rememberPosition()
    const row = focusSourceLine(tab, line)
    clearRange(); setPosition(row, tab.wrap ? character : 0)
    history.current.visit({ path: pathRef.current, line: tab.startLine + row })
  }
  const rangeWindow = async (line?: number, record = true) => {
    const tab = current(); if (!tab || !files.readRange || !tab.limited) return
    if (tab.buffer.snapshot().dirty) { setNotice('Modified buffer retained; source windows cannot replace local edits.'); return }
    if (record) rememberPosition()
    request.current?.abort(); const controller = new AbortController(); request.current = controller
    setNotice(line ? `Locating source line ${line}…` : 'Reading next source window…')
    try {
      const sourcePath = tab.snapshot.path
      const knownDisk = tab.snapshot
      const window = line ? await readWorkspaceLineWindow(files, sourcePath, line, controller.signal)
        : await files.readRange(sourcePath, { offset: tab.nextOffset, length: 128 * 1024, version: knownDisk.fileVersion }, controller.signal)
      if (controller.signal.aborted || current() !== tab) return
      if (window.kind !== 'text') { setNotice('Binary content has no text window.'); return }
      tab.startLine = 'startLine' in window ? window.startLine as number : tab.startLine + (tab.buffer.snapshot().text.match(/\n/g)?.length ?? 0)
      tab.nextOffset = window.nextOffset
      tab.buffer = new EditorBuffer({ path: sourcePath, text: window.text, baseHash: hash(window.text) })
      tab.snapshot = { ...tab.snapshot, text: window.text, fileVersion: window.version, revision: `range:${window.version}:${window.offset}` }
      views?.syncRangeWindow?.(tab)
      if (record) history.current.visit({ path: sourcePath, line: tab.startLine })
      setPosition(0); clearRange(); render(); setNotice(`Read-only byte window ${window.offset}–${window.nextOffset} / ${window.byteLength} · N next · G source line`)
    } catch (error) { if (!controller.signal.aborted) setNotice(errorText(error)) }
  }
  const navigateHistory = async (direction: -1 | 1) => {
    rememberPosition()
    const target = history.current.target(direction)
    if (!target) return
    navigationRequest.current?.abort(); request.current?.abort()
    const controller = new AbortController(); navigationRequest.current = controller
    try {
      let tab = tabs.current.get(target.location.path)
      const disk = tab ? undefined : await files.readFile(target.location.path, controller.signal)
      if (disk && disk.path !== target.location.path) throw new Error('File response does not match the history path')
      const limited = tab?.limited ?? (disk!.truncated || disk!.kind === 'binary')
      // Resolve the exact source window before committing history or evicting a preview.
      if (limited && tab?.buffer.snapshot().dirty) throw new Error('Modified buffer retained; history cannot replace it with a source window')
      const window = limited && (tab?.snapshot ?? disk!).kind === 'text' ? await readWorkspaceLineWindow(files, target.location.path, target.location.line, controller.signal) : undefined
      if (controller.signal.aborted || !enabled() || navigationRequest.current !== controller) return
      if (!tab) {
        const opened = tabLifecycle.current.open(disk!, true)
        if (!opened.tab) { setNotice(opened.reason!); return }
        tab = opened.tab
      }
      if (!history.current.commit(target)) return
      if (window) {
        tab.startLine = window.startLine; tab.nextOffset = window.nextOffset; tab.scroll = 0
        tab.buffer = new EditorBuffer({ path: target.location.path, text: window.text, baseHash: hash(window.text) })
        tab.snapshot = { ...tab.snapshot, text: window.text, fileVersion: window.version, revision: `range:${window.version}:${window.offset}` }
        views?.syncRangeWindow?.(tab)
      }
      switchTab(target.location.path, target.location.line, false)
    } catch (error) { if (!controller.signal.aborted) setNotice(`Cannot reopen ${target.location.path}: ${errorText(error)}`) }
  }
  const closeTab = (approved = false, targetPath = pathRef.current, expectedTab = tabs.current.get(targetPath)) => {
    const tab = tabs.current.get(targetPath); if (!tab || tab !== expectedTab) return
    if (tab.buffer.snapshot().dirty && !approved) {
      if (services.lifecycle) services.lifecycle.request(`Close ${targetPath}`, () => closeTab(true, targetPath, tab), [targetPath])
      else setNotice('Save this modified tab before closing. Its recovery is retained.')
      return
    }
    rememberPosition()
    const names = [...tabs.current.keys()], index = names.indexOf(targetPath)
    if (!tabLifecycle.current.close(targetPath, tab)) return
    if (pathRef.current !== targetPath) { render(); return }
    if (names.length > 1) switchTab(names[index === 0 ? 1 : index - 1]!)
    else { languageActions.clear(); request.current?.abort(); navigationRequest.current?.abort(); pathRef.current = ''; setPath(''); setEdit(false); onLeave(); render() }
  }
  const compareBuffer = async (source: 'BASE' | 'DISK' | 'COMMIT', ref?: string) => {
    const tab = current(); if (!contentActive() || !tab || tab.limited) return
    cancelComparison()
    const buffer = tab.buffer, state = buffer.snapshot(), controller = new AbortController()
    comparisonRequest.current = controller
    const valid = () => {
      const now = buffer.snapshot()
      return !controller.signal.aborted && comparisonRequest.current === controller && contentActive() &&
        pathRef.current === state.path && current() === tab && tab.buffer === buffer && !tab.limited &&
        now.version === state.version && now.text === state.text && now.baseHash === state.baseHash && now.baseText === state.baseText
    }
    try {
      let text = state.baseText, revision = `sha256:${state.baseHash}`, sourceNotice: string | undefined
      if (source === 'DISK') {
        setNotice('Reading current disk for comparison…')
        const disk = await files.readFile(state.path, controller.signal)
        if (!valid()) return
        if (disk.path !== state.path) throw new Error('File response does not match the comparison path')
        if (disk.truncated || disk.kind !== 'text' || Buffer.byteLength(disk.text) !== disk.byteLength) throw new Error('Current disk comparison requires a complete text capture')
        text = disk.text; revision = disk.revision
      } else if (source === 'COMMIT') {
        if (!compareRevision || !ref) throw new Error('Revision comparison is unavailable')
        setNotice(`Reading ${ref} for comparison…`)
        const captured = await compareRevision(state.path, ref, controller.signal)
        if (!valid()) return
        if (captured.truncated || !captured.revision) throw new Error('Revision comparison requires a complete pinned text capture')
        text = captured.text; revision = captured.revision; sourceNotice = captured.notice
      }
      if (!valid()) return
      const document = createEditorComparison({ root, buffer: state, source, text, revision, ref, notice: sourceNotice })
      if (!valid()) return
      comparisonRequest.current = undefined
      setNotice('Comparison captured · local draft and save basis retained')
      useOutputReaderStore.getState().open({ document })
    } catch (error) { if (valid()) setNotice(`Comparison unavailable: ${errorText(error)}`) }
    finally { if (comparisonRequest.current === controller) comparisonRequest.current = undefined }
  }
  const runPrompt = async () => {
    const tab = current(); if (!tab || !promptActive()) return
    if (prompt === 'compare') {
      const ref = query.trim() || 'HEAD'
      setPrompt(undefined); setQuery(''); void compareBuffer('COMMIT', ref); return
    }
    const state = tab.buffer.snapshot()
    if (prompt === 'rename') { setPrompt(undefined); void languageActions.run('rename', query); return }
    if (prompt === 'block') {
      const values = query.split(':').map(Number)
      if (values.length !== 4 || values.some(value => !Number.isSafeInteger(value) || value < 1)) { setNotice('Use firstLine:lastLine:firstColumn:lastColumn, all 1-based.'); return }
      if (tab.limited) { setNotice('Bounded source windows are read-only. Reload the complete file before editing.'); setPrompt(undefined); return }
      tab.buffer.blockSelect(values[0]! - 1, values[1]! - 1, values[2]! - 1, values[3]! - 1)
      setEdit(true); setNotice(`${tab.buffer.snapshot().selections.length} block selections · typing replaces each selection`)
    } else if (prompt === 'goto') {
      const number = Number(query)
      if (!Number.isSafeInteger(number) || number < 1) { setNotice('Enter a positive source line.'); return }
      if (tab.limited) await rangeWindow(number)
      else { if (number > tab.buffer.lineCount) { setNotice('That line is beyond this document.'); return }; jumpToLine(number - 1) }
    } else {
      lastFind.current = query
      if (tab.limited && files.readRange) {
        request.current?.abort(); const controller = new AbortController(); request.current = controller
        const document = createWorkspaceDocument(files, pathRef.current, { cleanChunkBudgetBytes: 0 })
        setNotice('Searching full file… Esc cancels')
        try {
          for await (const match of document.searchLiteral(query, { maxResults: 1 }, controller.signal)) {
            if (!enabled() || current() !== tab || controller.signal.aborted) return
            await rangeWindow(match.line); setPrompt(undefined); setQuery(''); return
          }
          setNotice('No match in the full file.')
        } catch (error) { if (!controller.signal.aborted) setNotice(errorText(error)) }
        finally { document.dispose() }
        return
      }
      const match = tab.buffer.find(query)
      if (!match) { setNotice('No match in this buffer.'); return }
      const hit = tab.buffer.positionAt(match.start)
      jumpToLine(hit.line, hit.character); tab.buffer.setSelections([{ anchor: match.start, head: match.end }])
    }
    setPrompt(undefined); setQuery(''); render()
  }
  const languageActions = useEditorLanguage({ root, files, tabs: tabLifecycle.current, service: services.language,
    problems: problems?.matchesRoot(root) ? problems : undefined,
    current, path: () => pathRef.current, enabled: contentActive, canMutate: () => recoveryReadyRef.current, notice: setNotice, update, jump: jumpToLine,
    changed: paths => { for (const path of paths) { const tab = tabs.current.get(path); if (tab) { tabLifecycle.current.pin(path); onDirtyChange?.(path, tab.buffer.snapshot().dirty); rememberRecovery(tab, false) } }; update() },
    open: (target, line) => onOpen?.(target, line), width: terminalWidth, height: terminalHeight })
  useLayoutEffect(() => registerProblemOpen?.(location => {
    const tab = tabs.current.get(location.path)
    if (!contentActive() || !tab || tab.limited || location.line > tab.buffer.lineCount || !problems?.canOpenEditor(location)) return false
    switchTab(location.path, location.line)
    setNotice('Diagnostic location opened · original editor buffer')
    return true
  }))
  const runShortcut = (event: EditorShortcut): boolean => {
    if (!editingRef.current && event.option && !event.ctrl && ['left', 'right'].includes(event.name)) {
      void navigateHistory(event.name === 'left' ? -1 : 1); return true
    }
    const tab = current(); if (!tab) return false
    const state = tab.buffer.snapshot()
    const readKey = !editingRef.current && !event.ctrl && !event.option && !event.meta
    if (readKey) {
      if (views?.handle(event.name)) return true
      if (event.name === '[' || event.name === ']') { tabLifecycle.current.move(pathRef.current, event.name === '[' ? -1 : 1); render(); return true }
      if (event.name === 'w') { toggleWrap(); return true }
      if (event.name === 'left' || event.name === 'right') { setHorizontal(value => Math.max(0, value + (event.name === 'left' ? -8 : 8))); return true }
      if (event.name === 'x') { if (tab.limited) setNotice('Replace requires a complete editable document.'); else setReplaceOpen(true); return true }
      if (event.name === 'k') { const key = `${path}:${tab.startLine + scrollRef.current}`; if (bookmarks.current.has(key)) bookmarks.current.delete(key); else if (bookmarks.current.size < 128) bookmarks.current.set(key, tab.startLine + scrollRef.current); setNotice(`Bookmark ${bookmarks.current.has(key) ? 'set' : 'removed'} · J next bookmark`); return true }
      if (event.name === 'j') { const prefix = `${path}:`, marks = [...bookmarks.current].filter(([key]) => key.startsWith(prefix)).map(([, line]) => line).sort((a,b) => a-b); const line = marks.find(line => line > tab.startLine + scrollRef.current) ?? marks[0]; if (line !== undefined) { if (tab.limited) void rangeWindow(line); else jumpToLine(line - 1) }; return true }
      if (event.name === 'n' && !tab.limited && lastFind.current) { const selected = state.selections[0]; const from = event.shift ? Math.min(selected?.anchor ?? 0, selected?.head ?? 0) - 1 : Math.max(selected?.anchor ?? 0, selected?.head ?? 0); const match = tab.buffer.find(lastFind.current, from, event.shift ? 'backward' : 'forward') ?? tab.buffer.find(lastFind.current, undefined, event.shift ? 'backward' : 'forward'); if (match) { const hit = tab.buffer.positionAt(match.start); jumpToLine(hit.line, hit.character); tab.buffer.setSelections([{anchor:match.start,head:match.end}]); render() }; return true }
      if (event.name === 't') { const selected = rangeRef.current, first = selected ? Math.min(selected.anchor,selected.line) : scrollRef.current, last = selected ? Math.max(selected.anchor,selected.line) : first; void copyTextToClipboard(state.text.split('\n').slice(first,last+1).join('\n')); return true }
    }
    if (event.ctrl && event.name === 'tab') {
      const names = [...tabs.current.keys()]; const index = names.indexOf(pathRef.current)
      switchTab(names[(index + (event.shift ? names.length - 1 : 1)) % names.length]!)
    }
    else if (event.ctrl && event.name === 'w') closeTab()
    else if ((event.name === 'p' || event.name === 'return' || event.name === 'enter') && !editingRef.current && !event.ctrl && !event.meta && !event.option) { tabLifecycle.current.pin(path); render() }
    else if (event.name === 'tab' && editingRef.current && !event.ctrl && !tab.limited) { if (tab.buffer.indentSelection(event.shift)) update() }
    else if (event.ctrl && ['/', '_'].includes(event.name) && editingRef.current && !tab.limited) { if (tab.buffer.toggleLineComment(path.endsWith('.py') || path.endsWith('.sh') ? '#' : '//')) update() }
    else if (event.ctrl && event.name === 's') { void save() }
    else if (event.ctrl && event.name === 'z') { tab.buffer.undo(); update() }
    else if (event.ctrl && event.name === 'y') { tab.buffer.redo(); update() }
    else if (event.ctrl && event.name === 'd' && editingRef.current) { tab.buffer.selectNextOccurrence(); render(); setNotice(`${tab.buffer.snapshot().selections.length} cursors · typed text replaces every selection`) }
    else if (editingRef.current && ['backspace', 'delete'].includes(event.name) &&
      (state.selections.length > 1 || state.selections.some(selection => selection.anchor !== selection.head))) {
      if (tab.buffer.delete(event.name === 'backspace' ? 'backward' : 'forward')) update()
    }
    else if (editingRef.current && (event.ctrl && ['home', 'end'].includes(event.name) || event.meta && ['up', 'down'].includes(event.name))) {
      const head = event.name === 'home' || event.name === 'up' ? 0 : tab.buffer.length
      tab.buffer.setSelections([{ anchor: head, head }]); render()
    }
    else if (event.ctrl && event.name === 'f') { setPrompt('find'); setQuery(''); setQueryCursor(0) }
    else if (event.name === 'escape') {
      if (rangeRef.current) clearRange()
      else if (editingRef.current) setEdit(false)
      else onLeave()
    } else if (readKey && event.name === 'm' && state.conflict) {
      const identity = { path, version: state.version, diskHash: state.conflict.hash, diskIdentity: state.conflict.mutationBasis }
      if (!sameComparedDisk(compared.current, identity)) {
        setNotice('Inspect base/local/disk with I, then edit the local buffer to the merged result before rebasing.')
        rebaseArmed.current = undefined
      } else if (sameComparedDisk(rebaseArmed.current, identity)) {
        if (resolveEditorConflict(tab, 'rebase')) { rebaseArmed.current = undefined; compared.current = undefined; update(); setNotice('Disk revision adopted as save basis · local buffer retained · Ctrl+S to write') }
      } else {
        rebaseArmed.current = identity
        setNotice('Press M again to adopt this exact disk revision as the save basis. The local buffer remains unchanged; Ctrl+S is still required.')
      }
    } else if (readKey && event.name === 'o' && (state.dirty || state.conflict)) {
      const target = { path: state.path, version: state.version, diskHash: state.conflict?.hash ?? state.baseHash,
        diskIdentity: state.conflict ? state.conflict.mutationBasis : state.mutationBasis }
      if (!sameComparedDisk(discard.current, target)) {
        discard.current = target
        setNotice(state.dirty ? 'Press O again to discard local edits and use the observed disk or saved basis. Recovery retains the local draft.'
          : 'Press O again to reload the observed disk revision. Nothing is written.')
        return true
      }
      if (state.dirty) {
        try {
          if (services.lifecycle) services.lifecycle.retain([state])
          else if (services.persistence.retainRecovery) services.persistence.retainRecovery([state])
          else throw new Error('Durable retained recovery is unavailable')
        } catch (error) {
          setNotice(`Discard refused; local edits retained: ${errorText(error)}`); return true
        }
        // An older asynchronous lookup must not hide the explicitly retained draft.
        recoveryReadVersion.current++; setRecovery(state)
      }
      if (state.conflict) resolveEditorConflict(tab, 'use-disk')
      else tab.buffer.discardLocal()
      onDirtyChange?.(state.path, false)
      discard.current = undefined; compared.current = undefined; rebaseArmed.current = undefined
      clearRange(); setPosition(Math.min(scrollRef.current, tab.buffer.lineCount - 1)); languageActions.clear()
      setNotice(state.dirty ? 'Local edits discarded · recovery retains the previous local draft · disk unchanged' : 'Reloaded observed disk revision · disk unchanged')
      render()
    }
    else if (readKey && event.name === 'i' && state.conflict) { compared.current = { path, version: state.version, diskHash: state.conflict.hash, diskIdentity: state.conflict.mutationBasis }; useOutputReaderStore.getState().open({ document: createTextDocument({ id: `conflict:${path}:${state.version}`, title: `Compare base / local / disk · ${path}`, text: `BASE (${state.baseHash})\n${state.baseText}\n\nLOCAL (buffer ${state.version})\n${state.text}\n\nDISK (${state.conflict.hash})\n${state.conflict.text}` }) }) }
    else if (editingRef.current) return false
    else if (event.ctrl || event.meta || event.option) return false
    else if (event.name === 'n' && tab.limited) { void rangeWindow() }
    else if (event.name === 'e') { if (tab.limited) setNotice('Bounded/binary captures are read-only.'); else setEdit(true) }
    else if (event.name === 'tab') onLeave()
    else if (event.name === 'b') { if (tab.limited) setNotice('Bounded source windows are read-only.') ; else { setPrompt('block'); setQuery(''); setQueryCursor(0) } }
    else if (event.name === 'g') { setPrompt('goto'); setQuery(''); setQueryCursor(0) }
    else if (event.name === '/') { setPrompt('find'); setQuery(''); setQueryCursor(0) }
    else if (event.name === 'v') { const next = { anchor: scrollRef.current, line: scrollRef.current }; rangeRef.current = next; setRange(next) }
    else if (event.name === 'a' && rangeRef.current && onAttach) {
      const selected = rangeRef.current; const start = Math.min(selected.anchor, selected.line), end = Math.max(selected.anchor, selected.line)
      const revision = !state.dirty && state.text === tab.snapshot.text ? tab.snapshot.revision : `buffer:${state.version}`
      onAttach({ root, path: state.path, kind: 'files', startLine: start + tab.startLine, endLine: end + tab.startLine, revision, truncated: tab.limited, text: tab.buffer.lineRange(start, end + 1).text.replace(/(?:\r\n|\r|\n)$/, '') })
    }
    else if (event.name === 'u') {
      const draft = offeredRecovery(tab)
      if (!draft) void languageActions.run('codeActions')
      else if (state.dirty) setNotice('Save or close the existing modified tab before restoring a different draft.')
      else if (tab.limited) setNotice('Read-only source windows cannot restore a full editor draft.')
      else if (!recoveryReadyRef.current) setNotice('Durable recovery is not ready; restore is disabled.')
      else {
        const disk = tab.observedConflict ?? tab.snapshot
        tab.buffer.restore(draft)
        observeEditorSnapshot(tab, disk)
        recoveryReadVersion.current++; setRecovery(undefined); update(); setNotice('Recovered local draft · disk unchanged')
      }
    }
    else if (event.name === 'i') useOutputReaderStore.getState().open({ document: createTextDocument({ id: `buffer:${root}:${path}:${state.version}`, title: `${path}${state.dirty ? ' · unsaved buffer' : ''}`, text: state.text, availability: tab.limited ? 'limited' : 'retained', notice: tab.limited ? 'Bounded source window' : 'Captured editor buffer', provenance: { source: 'capture', identity: path, version: String(state.version), freshness: 'captured', exact: !tab.limited } }) })
    else if (event.name === 'h') { void languageActions.run('hover') }
    else if (event.name === 's') { void languageActions.run('symbols') }
    else if (event.name === 'd') { void languageActions.run('definition') }
    else if (event.name === 'r') { void languageActions.run('references') }
    else if (event.name === 'c') { void languageActions.run('completion') }
    else if (event.name === 'f') { void languageActions.run('format') }
    else if (event.name === 'l') { void languageActions.run('diagnostics') }
    else if (event.name === 'z') { setPrompt('rename'); setQuery(''); setQueryCursor(0) }
    else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name)) {
      const step = (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? Math.max(1, visibleCount) : 1)
      const next = tab.wrap
        ? moveWrappedRow(tab.buffer.textView, tab.startLine, Math.max(1, terminalWidth), tab.scroll, wrapOffsets.current.get(tab) ?? 0, step)
        : { line: Math.max(0, Math.min(tab.buffer.lineCount - 1, (rangeRef.current?.line ?? scrollRef.current) + step)), character: 0 }
      if (rangeRef.current) { const selected = { ...rangeRef.current, line: next.line }; rangeRef.current = selected; setRange(selected) }
      if (tab.wrap || !rangeRef.current || next.line < scrollRef.current || next.line >= scrollRef.current + visibleCount) setPosition(next.line, next.character)
    } else return false
    return true
  }
  const handleKey = (event: KeyEvent) => {
    if (!contentActive() || event.defaultPrevented) return
    cancelComparison()
    if (current() && !event.ctrl && !event.meta && !event.option && (event.name === 'f6' || !editingRef.current && (event.name === '?' || event.name === '/' && event.shift))) {
      openActions(); event.preventDefault(); return
    }
    const historyKey = !editingRef.current && event.option && !event.ctrl && ['left', 'right'].includes(event.name)
    if (!historyKey) {
      navigationRequest.current?.abort()
      if (!editingRef.current && current() && languageActions.handle(event)) { event.preventDefault(); return }
    }
    if (runShortcut(event)) event.preventDefault()
  }
  useLayoutEffect(() => {
    if (!views) return
    views.port.current = {
      capture: () => {
        const tab = current()
        if (!tab || actionsRef.current || replaceRef.current || promptRef.current) return
        return captureEditorView(tab, wrapOffsets.current.get(tab) ?? 0, horizontal, lastFind.current, rangeRef.current)
      },
      activate: other => {
        const view = restoreEditorView(other)
        wrapOffsets.current.set(view.tab, view.character)
        switchTab(view.tab.snapshot.path, undefined, false)
        lastFind.current = view.find; setHorizontal(view.horizontal)
        rangeRef.current = view.range; setRange(view.range)
      },
    }
    return () => { views.port.current = undefined }
  })
  useLayoutEffect(() => { views?.refresh?.() }, [views?.refresh, revision, tabsRevision, path])
  const keyboard = useRef(handleKey); keyboard.current = handleKey
  useLayoutEffect(() => {
    const handler = (event: KeyEvent) => keyboard.current(event)
    if (registerKeyboard) return registerKeyboard(handler)
    keyHandler?.on('keypress', handler)
    return () => { keyHandler?.off('keypress', handler) }
  }, [keyHandler, registerKeyboard])
  const tab = current(); const state = tab?.buffer.snapshot()
  if (!tab || !state) return <text fg={theme.muted}>{t('No open files · choose a file from the list.')}</text>
  if (replaceOpen) return <EditorReplacePanel key={path} buffer={tab.buffer} isInputActive={() => enabled() && replaceRef.current} onClose={() => setReplaceOpen(false)} onApplied={update} />
  const width = Math.max(1, terminalWidth)
  const wrap = tab.wrap ?? false
  const draft = offeredRecovery(tab)
  const cannotRestore = state.dirty || tab.limited || !recoveryReady
  const guarded = (invoke: () => void) => () => {
    if (!contentActive() || path !== pathRef.current) return
    navigationRequest.current?.abort(); cancelComparison()
    invoke()
  }
  const action = (group: string, id: string, label: string, shortcut: string, name: string, options: {
    ctrl?: boolean; shift?: boolean; option?: boolean; disabled?: boolean; tone?: WorkspaceAction['tone']
  } = {}): WorkspaceAction => ({ id, label, shortcut, group, invoke: guarded(() => { runShortcut({ name, ...options }) }), disabled: options.disabled, tone: options.tone })
  const edit = action('Document', 'edit', 'Edit', 'E', 'e', { disabled: tab.limited || !recoveryReady, tone: 'primary' })
  const find = editing ? action('Document', 'find', 'Find', 'Ctrl+F', 'f', { ctrl: true }) : action('Document', 'find', 'Find', '/', '/', { disabled: tab.snapshot.kind === 'binary' })
  const select = action('Document', 'range', range ? 'Reset range' : 'Range', 'V', 'v', { disabled: tab.snapshot.kind === 'binary' })
  const attach = action('Selection', 'attach', 'Add context', 'A', 'a', { disabled: !range || !onAttach, tone: 'primary' })
  const saveAction = action('Document', 'save', 'Save', 'Ctrl+S', 's', { ctrl: true, disabled: tab.limited || saving, tone: editing ? 'primary' : undefined })
  const read = action('Document', 'read', range ? 'Clear range' : 'Read', 'Esc', 'escape')
  const primary = editing ? [saveAction, read] : range && onAttach ? [attach, find, select] : [edit, find, select]
  if (actionsOpen) {
    const undo = [action('Buffer', 'undo', 'Undo', 'Ctrl+Z', 'z', { ctrl: true }), action('Buffer', 'redo', 'Redo', 'Ctrl+Y', 'y', { ctrl: true })]
    const shared = [
      action('Tabs', 'next-tab', 'Next tab', 'Ctrl+Tab', 'tab', { ctrl: true, disabled: tabs.current.size < 2 }),
      action('Tabs', 'previous-tab', 'Previous tab', 'Ctrl+Shift+Tab', 'tab', { ctrl: true, shift: true, disabled: tabs.current.size < 2 }),
      action('Tabs', 'close', 'Close tab', 'Ctrl+W', 'w', { ctrl: true }),
    ]
    const reveal = onReveal ? [{ id: 'reveal', label: 'Reveal file', group: 'Tabs', shortcut: 'Ctrl+Shift+L', invoke: guarded(() => onReveal(path)) }] : []
    const historyActions = ([-1, 1] as const).map((direction): WorkspaceAction => ({
      id: direction === -1 ? 'back' : 'forward', label: direction === -1 ? 'Back in history' : 'Forward in history',
      group: 'Navigation', shortcut: editing ? undefined : direction === -1 ? 'Alt+←' : 'Alt+→',
      disabled: !history.current.target(direction), invoke: guarded(() => { void navigateHistory(direction) }),
    }))
    const replaceAction: WorkspaceAction = { id: 'replace', label: 'Replace', group: 'Buffer', shortcut: editing ? undefined : 'X', disabled: tab.limited, invoke: guarded(() => setReplaceOpen(true)) }
    const wrapAction: WorkspaceAction = { id: 'wrap', label: wrap ? 'Unwrap lines' : 'Wrap lines', group: 'View', shortcut: editing ? undefined : 'W', invoke: guarded(toggleWrap) }
    const languageDisabled = tab.limited || !services.language
    const comparisonActions: WorkspaceAction[] = [
      { id: 'compare-base', label: 'Compare buffer with saved base', group: 'Compare', disabled: tab.limited, invoke: guarded(() => { void compareBuffer('BASE') }) },
      { id: 'compare-disk', label: 'Compare buffer with current disk', group: 'Compare', disabled: tab.limited, invoke: guarded(() => { void compareBuffer('DISK') }) },
      { id: 'compare-head', label: 'Compare buffer with HEAD', group: 'Compare', disabled: tab.limited || !compareRevision, invoke: guarded(() => { void compareBuffer('COMMIT', 'HEAD') }) },
      { id: 'compare-ref', label: 'Compare buffer with selected ref…', group: 'Compare', disabled: tab.limited || !compareRevision, invoke: guarded(() => { setPrompt('compare'); setQuery(''); setQueryCursor(0) }) },
    ]
    const actions = editing ? [saveAction, read, find, ...comparisonActions, ...undo,
      action('Buffer', 'cursor', 'Select next occurrence', 'Ctrl+D', 'd', { ctrl: true }),
      action('Buffer', 'comment', 'Toggle line comment', 'Ctrl+/', '/', { ctrl: true }),
      action('Buffer', 'indent', 'Indent', 'Tab', 'tab'),
      action('Buffer', 'outdent', 'Outdent', 'Shift+Tab', 'tab', { shift: true }),
      replaceAction, ...shared, ...reveal, ...historyActions, wrapAction,
    ] : [
      edit, find, select, saveAction, ...(views?.actions ?? []), ...comparisonActions,
      ...(range ? [attach, action('Selection', 'clear-range', 'Clear range', 'Esc', 'escape')] : []),
      action('Selection', 'copy-lines', range ? 'Copy range' : 'Copy line', 'T', 't', { disabled: tab.snapshot.kind === 'binary' }),
      ...shared,
      ...(!tab.pinned ? [action('Tabs', 'pin', 'Pin preview', 'Enter', 'p')] : []),
      action('Tabs', 'move-left', 'Move tab left', '[', '[', { disabled: path === tabs.current.keys().next().value }),
      action('Tabs', 'move-right', 'Move tab right', ']', ']', { disabled: path === [...tabs.current.keys()].at(-1) }),
      ...reveal,
      action('Navigation', 'files', 'Back to files', 'Tab', 'tab'),
      ...historyActions,
      action('Navigation', 'line', 'Go to line', 'G', 'g', { disabled: tab.limited && !files.readRange || tab.snapshot.kind === 'binary' }),
      ...(tab.limited ? [action('Navigation', 'window', 'Next source window', 'N', 'n', { disabled: !files.readRange || tab.snapshot.kind === 'binary' })] : [
        action('Navigation', 'next-match', 'Next match', 'N', 'n', { disabled: !lastFind.current }),
        action('Navigation', 'previous-match', 'Previous match', 'Shift+N', 'n', { shift: true, disabled: !lastFind.current }),
      ]),
      action('Navigation', 'mark', 'Toggle bookmark', 'K', 'k'),
      action('Navigation', 'next-mark', 'Next bookmark', 'J', 'j', { disabled: ![...bookmarks.current.keys()].some(key => key.startsWith(`${path}:`)) }),
      wrapAction,
      action('View', 'pan-left', 'Pan left', '←', 'left', { disabled: wrap || horizontal === 0 }),
      action('View', 'pan-right', 'Pan right', '→', 'right', { disabled: wrap }),
      action('View', 'inspect', state.conflict ? 'Compare base, local and disk' : 'Inspect captured text', 'I', 'i'),
      ...undo,
      replaceAction,
      action('Buffer', 'block', 'Select block', 'B', 'b', { disabled: tab.limited || !recoveryReady }),
      ...(draft ? [action('Recovery', 'restore', 'Restore draft', 'U', 'u', { disabled: cannotRestore })] : []),
      ...(state.dirty || state.conflict ? [action('Recovery', 'discard', state.conflict ? 'Use disk' : 'Discard local edits', 'O', 'o', { tone: 'warning' })] : []),
      ...(state.conflict ? [action('Recovery', 'rebase', 'Adopt disk save basis', 'M', 'm', { tone: 'warning' })] : []),
      ...([
        ['symbols', 'Symbols', 's'], ['definition', 'Definition', 'd'], ['references', 'References', 'r'],
        ['hover', 'Symbol information', 'h'], ['completion', 'Completion', 'c'], ['format', 'Format', 'f'],
        ['diagnostics', 'Diagnostics', 'l'], ['rename', 'Rename symbol', 'z'], ['language-actions', 'Code actions', 'u'],
      ] as const).map(([id, label, key]) => action('Language', id, label, key.toUpperCase(), key, { disabled: languageDisabled || key === 'u' && !!draft })),
    ]
    return <box width="100%" height="100%" minHeight={0} minWidth={0} position="relative" overflow="hidden">
      <WorkspaceActionsMenu title="Editor actions" width={width} height={terminalHeight} actions={actions} active={menuActive} onClose={() => setActionsOpen(false)} />
    </box>
  }

  const buffer = tab.buffer
  const input = editing ? editorInputWindow(buffer, state.selections[0]!.head, width, visibleCount) : undefined
  const change = input && editorInputChanges(buffer, input)
  const canEdit = () => editingActive() && recoveryReadyRef.current && current() === tab && tab.buffer === buffer
  const refuseEdit = () => { setNotice('Edit refused: the buffer or undo-history budget was reached.'); render() }
  const applyInput = (value: { text: string; cursorPosition: number }) => {
    if (!change || !canEdit()) return
    const result = change(value)
    if (result === 'refused') refuseEdit()
    else if (result === 'moved') render()
    else update()
  }
  const insertNewline = () => {
    if (!canEdit()) return
    const head = buffer.snapshot().selections[0]!.head
    const start = buffer.offsetAt(buffer.positionAt(head).line, 0)
    const indent = /^[\t ]*/.exec(buffer.slice(start, head))?.[0] ?? ''
    if (buffer.insert(buffer.newline + indent)) update()
    else refuseEdit()
  }
  const mode = t(editing ? 'Editing' : 'Read-only')
  const modeWidth = stringWidth(mode)
  const filename = clean(path)
  const status = t(saving ? 'Saving…' : state.dirty ? 'Modified' : 'Saved basis')
  const showStatus = stringWidth([mode, filename, status].join(separator)) <= width
  return <box flexDirection="column" width="100%" height="100%" minHeight={0} overflow="hidden">
    <EditorTabStrip entries={tabs.current} path={path} width={width} focused={active} active={contentActive} onSwitch={switchTab} />
    <text wrapMode="none" fg={theme.foreground} flexShrink={0}>
      <span fg={active ? theme.primary : theme.foreground} attributes={TextAttributes.BOLD}>{fit(mode, width, clipMark)}</span>
      {width > modeWidth + 3 && separator + fit(filename, width - modeWidth - 3, clipMark)}
      {showStatus && <span fg={state.dirty ? theme.warning : theme.muted}>{separator + status}</span>}
    </text>
    {tab.limited && <text fg={theme.muted} wrapMode="none">{fit(t('Read-only {0} · {1} bytes · bounded window', tab.snapshot.kind, tab.snapshot.byteLength), width, clipMark)}</text>}
    {range && <text wrapMode="none" fg={active ? theme.primary : theme.foreground}>{fit(t('Selecting lines {0}–{1}', Math.min(range.anchor, range.line) + tab.startLine, Math.max(range.anchor, range.line) + tab.startLine), width, clipMark)}</text>}
    {state.conflict && <text fg={theme.warning} wrapMode="none">{fit(t(state.dirty ? 'Disk changed · local draft retained · I Compare · O Use disk' : 'Disk changed · O Use disk · I Compare · showing saved basis'), width, clipMark)}</text>}
    {draft && <text fg={theme.warning} wrapMode="none">{fit(t('Recovered draft available') + separator + t(cannotRestore ? 'restore disabled' : 'U Restore'), width, clipMark)}</text>}
    {!!notice && <text fg={notice.startsWith('Saved ·') ? theme.success : theme.muted} wrapMode="word" maxHeight={3}>{clean(notice === 'Saving…' || notice === 'Saved · exact disk basis verified' ? t(notice) : notice)}</text>}
    {languageActions.panel}
    <box ref={captureBody} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden">
      {prompt ? <box backgroundColor={theme.surface} flexDirection="column">
        <MultilineInput value={query} cursorPosition={queryCursor} onPaste={createTextPasteHandler(query, queryCursor, value => { if (promptActive()) { setQuery(value.text); setQueryCursor(value.cursorPosition) } })} focused={promptActive()} isInputActive={promptActive} minHeight={1} maxHeight={2} placeholder={prompt === 'compare' ? 'Git ref to compare (default HEAD)' : prompt === 'rename' ? 'New symbol name' : prompt === 'goto' ? 'Source line number' : prompt === 'block' ? 'firstLine:lastLine:firstColumn:lastColumn' : 'Find literal text in buffer'} onChange={value => { if (promptActive()) { setQuery(value.text); setQueryCursor(value.cursorPosition) } }} onSubmit={runPrompt} onKeyIntercept={event => { if (event.name === 'escape') { request.current?.abort(); setPrompt(undefined); return true }; return false }} />
      </box> : input ? <box backgroundColor={palette.codeBackground} flexDirection="column" flexGrow={1} minHeight={0}>
        <box height={input.available} flexDirection="column" flexShrink={0} overflow="hidden">
          <InputContext buffer={buffer} first={input.from - input.above} count={input.above} width={width} active={canEdit} render={render} />
          <MultilineInput externalUndo value={input.text} cursorPosition={input.cursorPosition}
            onPaste={createTextPasteHandler(input.text, input.cursorPosition, applyInput)} focused={canEdit()} isInputActive={canEdit}
            minHeight={1} maxHeight={input.available - input.above + (input.partial ? 1 : 0)} fitToContent wrapWidth={width}
            onChange={applyInput} onSubmit={insertNewline}
            onKeyIntercept={event => event.ctrl && ['s','z','y','d','w','tab','/','_','home','end'].includes(event.name) || event.meta && ['up','down'].includes(event.name) || event.name === 'tab' || event.name === 'escape'} />
          <InputContext buffer={buffer} first={input.to + 1} count={input.available - input.above - (input.to - input.from + 1)} width={width} active={canEdit} render={render} />
        </box>
        {input.partial && visibleCount > 1 && <text height={1} fg={theme.muted} wrapMode="none">{t('Line {0}/{1} · column {2} · Ctrl+Z undo', input.line + 1, buffer.lineCount, input.column + 1)}</text>}
      </box> : <EditorSourceView key={path} source={tab.buffer.textView} scroll={scroll} character={character} count={visibleCount} width={width} wrap={wrap} horizontal={horizontal} startLine={tab.startLine} range={range} palette={palette} theme={theme} path={path} />}
    </box>
    {active && !prompt && <WorkspaceActionBar width={width} actions={primary} active={contentActive} onMore={openActions} />}
  </box>
}
