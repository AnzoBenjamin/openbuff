import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyEvent } from '@opentui/core'
import type { EditorLanguageService } from '@openbuff/sdk'
import { useAppContext } from '@opentui/react'
import { createHash } from 'node:crypto'

import { EditorBuffer } from '../../editor/editor-buffer'
import { EditorTabs, EditorNavigationHistory, type EditorTab as Tab } from '../../editor/editor-tabs'
import type { createEditorPersistence } from '../../editor/editor-persistence'
import type { EditorLifecycle } from '../../editor/editor-lifecycle'
import { sameWorkspaceMutationBasis, type WorkspaceFilesPort, type WorkspaceFileSnapshot, type WorkspaceMutationBasis } from '../../workspace/workspace-files'
import type { WorkspaceSourceSelection } from '../../workspace/source-selection'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import { createMarkdownPalette } from '../../utils/theme-system'
import { EditorSourceView } from './editor-source-view'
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
type ComparedDisk = { path: string; version: number; diskHash: string; diskIdentity?: WorkspaceMutationBasis }
const sameComparedDisk = (a: ComparedDisk | undefined, b: ComparedDisk) =>
  a?.path === b.path && a.version === b.version && a.diskHash === b.diskHash &&
  sameWorkspaceMutationBasis(a.diskIdentity, b.diskIdentity)

/** One buffer owner per path; switching previews never discards dirty content. */
export function EditorPane({ root, snapshot, preview = false, editorTabs, tabsRevision, onActivePathChange, onReveal, files, services, observation, active, isInputActive, onLeave, onAttach, onOpen, initialLine, registerKeyboard, onDirtyChange }: {
  root: string; snapshot: WorkspaceFileSnapshot; preview?: boolean; files: WorkspaceFilesPort; services: EditorServices; observation?: WorkspaceObservation
  editorTabs?: EditorTabs; tabsRevision?: number; onActivePathChange?(path: string): void; onReveal?(path: string): void
  active: boolean; initialLine?: number; isInputActive?(): boolean; onLeave(): void
  registerKeyboard?(handler: (event: KeyEvent) => void): () => void
  onAttach?(selection: WorkspaceSourceSelection): void
  onOpen?(path: string, line?: number): void
  onDirtyChange?(path: string, dirty: boolean): void
}) {
  const theme = useTheme()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const { terminalWidth, terminalHeight } = useTerminalDimensions()
  const tabLifecycle = useRef(editorTabs ?? new EditorTabs())
  const tabs = useRef(tabLifecycle.current.entries)
  const history = useRef(new EditorNavigationHistory())
  const navigationRequest = useRef<AbortController | undefined>(undefined)
  const [path, setPath] = useState(snapshot.path)
  const pathRef = useRef(path); pathRef.current = path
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
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [horizontal, setHorizontal] = useState(0)
  const bookmarks = useRef(new Map<string, number>())
  const lastFind = useRef('')
  const [prompt, setPrompt] = useState<'find' | 'goto' | 'block' | 'rename' | undefined>()
  const [query, setQuery] = useState('')
  const [queryCursor, setQueryCursor] = useState(0)
  const [recovery, setRecovery] = useState<Awaited<ReturnType<EditorServices['persistence']['readRecovery']>>>()
  const [saving, setSaving] = useState(false)
  const discard = useRef<{ path: string; version: number; diskHash: string } | undefined>(undefined)
  const compared = useRef<ComparedDisk | undefined>(undefined)
  const rebaseArmed = useRef<ComparedDisk | undefined>(undefined)
  const saveBusy = useRef(false)
  const recoveryQueue = useRef({ pending: new Map<string, ReturnType<EditorBuffer['snapshot']> | undefined>(), running: false })
  const request = useRef<AbortController | undefined>(undefined)
  const enabled = () => isInputActive ? isInputActive() : active
  const { keyHandler } = useAppContext()
  const render = () => redraw(n => n + 1)
  const current = () => tabs.current.get(pathRef.current)
  const dirtyNow = tabs.current.get(path)?.buffer.snapshot().dirty ?? false
  useEffect(() => { if (path) onDirtyChange?.(path, dirtyNow) }, [path, dirtyNow, onDirtyChange])
  useEffect(() => { if (path) onActivePathChange?.(path) }, [path, onActivePathChange])
  const setPosition = (value: number) => { scrollRef.current = value; setScroll(value) }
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
    request.current?.abort(); request.current = undefined
    languageActions.clear()
    render()
  }
  const rememberPosition = () => {
    const tab = current()
    if (tab) { tab.scroll = scrollRef.current; history.current.update({ path: pathRef.current, line: tab.startLine + tab.scroll }) }
  }
  const switchTab = (next: string, line?: number, record = true) => {
    if (record) rememberPosition()
    const tab = tabs.current.get(next); if (!tab) return
    navigationRequest.current?.abort(); request.current?.abort()
    if (line !== undefined && !tab.limited) tab.scroll = Math.max(0, Math.min(tab.buffer.lineCount - 1, line - 1))
    pathRef.current = next; setPath(next); setPosition(tab.scroll); clearRange(); setRecovery(undefined); setReplaceOpen(false); languageActions.clear(); compared.current = undefined; rebaseArmed.current = undefined; discard.current = undefined; setEdit(false)
    if (record) history.current.visit({ path: next, line: line ?? tab.startLine + tab.scroll })
    render()
  }
  useEffect(() => {
    rememberPosition()
    const opened = tabLifecycle.current.open(snapshot, preview)
    const tab = opened.tab
    if (!tab) { setNotice(opened.reason!); return }
    const basis = tab.buffer.snapshot()
    if (!tab.limited && snapshot.truncated && snapshot.kind === 'text' && basis.mutationBasis &&
      sameWorkspaceMutationBasis(basis.mutationBasis, snapshot.mutationBasis)) {
      // Reopening a retained full buffer that grew after Save must not replace
      // its verified basis with the browser's now-partial preview.
      switchTab(snapshot.path, initialLine)
      return
    }
    if (basis.dirty && (snapshot.truncated || snapshot.kind !== 'text')) {
      switchTab(snapshot.path)
      setNotice('Disk content is now limited or binary · local draft and undo retained · save will recheck the disk basis')
      return
    }
    if (!snapshot.truncated && snapshot.kind === 'text') tab.buffer.observeDisk(snapshot.text, hash(snapshot.text), snapshot.mutationBasis)
    tab.limited = snapshot.truncated || snapshot.kind === 'binary'
    tab.snapshot = snapshot
    switchTab(snapshot.path, initialLine)
    if (initialLine !== undefined && tab.limited) void rangeWindow(initialLine, false)
  }, [snapshot, preview, initialLine])
  useEffect(() => {
    if (!path) return
    let valid = true
    services.persistence.readRecovery(path).then(value => { if (valid) { if (value && value.text !== current()?.buffer.snapshot().text) tabLifecycle.current.pin(path); setRecovery(value); render() } }).catch(error => { if (valid) setNotice(`Recovery unavailable: ${errorText(error)}`) })
    return () => { valid = false; request.current?.abort() }
  }, [path, services])
  useEffect(() => {
    if (!path || !active || !observation || tabs.current.get(path)?.limited) return
    let stopped = false, busy = false
    const controller = new AbortController()
    const check = async () => {
      if (busy || stopped || saveBusy.current) return
      busy = true
      try {
        const disk = await files.readFile(path, controller.signal)
        if (!stopped && !saveBusy.current && !disk.truncated && disk.kind === 'text') {
          const tab = tabs.current.get(path)
          if (tab) {
            const prior = tab.buffer.snapshot().conflict
            const result = tab.buffer.observeDisk(disk.text, hash(disk.text), disk.mutationBasis)
            if (result !== 'unchanged' || prior) { tab.snapshot = disk; render() }
          }
        }
      } catch (error) { if (!stopped && !controller.signal.aborted) setNotice(`Disk observation unavailable: ${errorText(error)}`) }
      finally { busy = false }
    }
    void check()
    const stop = observation.subscribe([path], () => { void check() })
    return () => { stopped = true; controller.abort(); stop() }
  }, [path, files, active, observation])
  useEffect(() => () => { navigationRequest.current?.abort() }, [])
  const saveTab = async (tab: Tab | undefined = current()): Promise<boolean> => {
    if (!tab || tab.limited || saveBusy.current) return false
    const basis = tab.buffer.snapshot()
    saveBusy.current = true; setSaving(true); setNotice('Saving…')
    try {
      const result = await services.persistence.save({ path: basis.path, beforeHash: basis.baseHash, text: basis.text,
        expectedIdentity: basis.mutationBasis })
      if (result.status === 'saved') {
        tab.buffer.markSaved({ version: basis.version, text: basis.text, hash: result.revision, mutationBasis: result.mutationBasis })
        const byteLength = Buffer.byteLength(basis.text)
        tab.snapshot = { path: basis.path, kind: 'text', text: basis.text, byteLength, truncated: false,
          revision: `sha256:${result.revision}:${byteLength}`, mutationBasis: result.mutationBasis }
        onDirtyChange?.(basis.path, tab.buffer.snapshot().dirty)
        rememberRecovery(tab, false)
        setNotice('Saved · exact disk basis verified')
        return !tab.buffer.snapshot().dirty
      } else { setNotice(`${result.status}: ${result.message}`); return false }
    } catch (error) { setNotice(`Save failed: ${errorText(error)}`); return false }
    finally { saveBusy.current = false; setSaving(false); render() }
  }
  useEffect(() => {
    if (!services.lifecycle) return
    const stops = [...tabs.current].map(([name, tab]) => services.lifecycle!.register(name, { snapshot: () => tab.buffer.snapshot(), save: () => saveTab(tab) }))
    return () => { for (const stop of stops) stop() }
  }, [services.lifecycle, revision, path, tabsRevision])
  const save = () => saveTab()
  const jumpToLine = (line: number) => {
    rememberPosition(); setPosition(line)
    history.current.visit({ path: pathRef.current, line: (current()?.startLine ?? 1) + line })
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
  const runPrompt = async () => {
    const tab = current(); if (!tab) return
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
      jumpToLine(tab.buffer.positionAt(match.start).line); tab.buffer.setSelections([{ anchor: match.start, head: match.end }])
    }
    setPrompt(undefined); setQuery(''); render()
  }
  const languageActions = useEditorLanguage({ root, files, tabs: tabLifecycle.current, service: services.language,
    current, path: () => pathRef.current, enabled, canMutate: () => recoveryReadyRef.current, notice: setNotice, update, jump: jumpToLine,
    changed: paths => { for (const path of paths) { const tab = tabs.current.get(path); if (tab) { tabLifecycle.current.pin(path); onDirtyChange?.(path, tab.buffer.snapshot().dirty); rememberRecovery(tab, false) } }; update() },
    open: (target, line) => onOpen?.(target, line), width: terminalWidth, height: terminalHeight })
  const handleKey = (event: KeyEvent) => {
    if (!enabled() || event.defaultPrevented || prompt || replaceOpen) return
    if (!editingRef.current && event.option && !event.ctrl && ['left', 'right'].includes(event.name)) {
      void navigateHistory(event.name === 'left' ? -1 : 1); event.preventDefault(); return
    }
    navigationRequest.current?.abort()
    const tab = current(); if (!tab) return
    const state = tab.buffer.snapshot()
    if (!editingRef.current && languageActions.handle(event)) { event.preventDefault(); return }
    if (!editingRef.current && !event.ctrl && !event.option && !event.meta) {
      if (event.name === '[' || event.name === ']') { tabLifecycle.current.move(pathRef.current, event.name === '[' ? -1 : 1); render(); event.preventDefault(); return }
      if (event.name === 'w') { setWrap(value => !value); event.preventDefault(); return }
      if (event.name === 'left' || event.name === 'right') { setHorizontal(value => Math.max(0, value + (event.name === 'left' ? -8 : 8))); event.preventDefault(); return }
      if (event.name === 'x') { if (tab.limited) setNotice('Replace requires a complete editable document.'); else setReplaceOpen(true); event.preventDefault(); return }
      if (event.name === 'k') { const key = `${path}:${tab.startLine + scrollRef.current}`; if (bookmarks.current.has(key)) bookmarks.current.delete(key); else if (bookmarks.current.size < 128) bookmarks.current.set(key, tab.startLine + scrollRef.current); setNotice(`Bookmark ${bookmarks.current.has(key) ? 'set' : 'removed'} · J next bookmark`); event.preventDefault(); return }
      if (event.name === 'j') { const prefix = `${path}:`, marks = [...bookmarks.current].filter(([key]) => key.startsWith(prefix)).map(([, line]) => line).sort((a,b) => a-b); const line = marks.find(line => line > tab.startLine + scrollRef.current) ?? marks[0]; if (line !== undefined) { if (tab.limited) void rangeWindow(line); else jumpToLine(line - 1) }; event.preventDefault(); return }
      if (event.name === 'n' && !tab.limited && lastFind.current) { const selected = state.selections[0]; const from = event.shift ? Math.min(selected?.anchor ?? 0, selected?.head ?? 0) - 1 : Math.max(selected?.anchor ?? 0, selected?.head ?? 0); const match = tab.buffer.find(lastFind.current, from, event.shift ? 'backward' : 'forward') ?? tab.buffer.find(lastFind.current, undefined, event.shift ? 'backward' : 'forward'); if (match) { jumpToLine(tab.buffer.positionAt(match.start).line); tab.buffer.setSelections([{anchor:match.start,head:match.end}]); render() }; event.preventDefault(); return }
      if (event.name === 't') { const selected = rangeRef.current, first = selected ? Math.min(selected.anchor,selected.line) : scrollRef.current, last = selected ? Math.max(selected.anchor,selected.line) : first; void copyTextToClipboard(state.text.split('\n').slice(first,last+1).join('\n')); event.preventDefault(); return }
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
    else if (event.ctrl && event.name === 'f') { setPrompt('find'); setQuery(''); setQueryCursor(0) }
    else if (event.name === 'escape') {
      if (rangeRef.current) clearRange()
      else if (editingRef.current) setEdit(false)
      else onLeave()
    } else if (event.name === 'm' && !editingRef.current && state.conflict) {
      const identity = { path, version: state.version, diskHash: state.conflict.hash, diskIdentity: state.conflict.mutationBasis }
      if (!sameComparedDisk(compared.current, identity)) {
        setNotice('Inspect base/local/disk with I, then edit the local buffer to the merged result before rebasing.')
        rebaseArmed.current = undefined
      } else if (sameComparedDisk(rebaseArmed.current, identity)) {
        if (tab.buffer.rebaseOnDisk()) { rebaseArmed.current = undefined; compared.current = undefined; update(); setNotice('Disk revision adopted as save basis · local buffer retained · Ctrl+S to write') }
      } else {
        rebaseArmed.current = identity
        setNotice('Press M again to adopt this exact disk revision as the save basis. The local buffer remains unchanged; Ctrl+S is still required.')
      }
    } else if (event.name === 'o' && !editingRef.current && state.dirty) {
      const diskHash = state.conflict?.hash ?? state.baseHash
      if (discard.current?.path === path && discard.current.version === state.version && discard.current.diskHash === diskHash) {
        try {
          if (services.lifecycle) services.lifecycle.retain([state])
          else if (services.persistence.retainRecovery) services.persistence.retainRecovery([state])
          else throw new Error('Durable retained recovery is unavailable')
        } catch (error) {
          setNotice(`Discard refused; local edits retained: ${errorText(error)}`); return
        }
        if (state.conflict) tab.buffer.useDisk()
        else tab.buffer.discardLocal()
        setRecovery(state)
        onDirtyChange?.(path, false)
        discard.current = undefined; compared.current = undefined
        setNotice('Local edits discarded · recovery retains the previous local draft · disk unchanged'); render()
      } else {
        discard.current = { path, version: state.version, diskHash }
        setNotice('Press O again to discard local edits and use the observed disk or saved basis. Recovery retains the local draft.')
      }
    }
    else if (event.name === 'i' && !editingRef.current && state.conflict) { compared.current = { path, version: state.version, diskHash: state.conflict.hash, diskIdentity: state.conflict.mutationBasis }; useOutputReaderStore.getState().open({ document: createTextDocument({ id: `conflict:${path}:${state.version}`, title: `Compare base / local / disk · ${path}`, text: `BASE (${state.baseHash})\n${state.baseText}\n\nLOCAL (buffer ${state.version})\n${state.text}\n\nDISK (${state.conflict.hash})\n${state.conflict.text}` }) }) }
    else if (editingRef.current) return
    else if (event.ctrl || event.meta || event.option) return
    else if (event.name === 'n' && tab.limited) { void rangeWindow() }
    else if (event.name === 'e') { if (tab.limited) setNotice('Bounded/binary captures are read-only.'); else setEdit(true) }
    else if (event.name === 'tab') onLeave()
    else if (event.name === 'b') { if (tab.limited) setNotice('Bounded source windows are read-only.') ; else { setPrompt('block'); setQuery(''); setQueryCursor(0) } }
    else if (event.name === 'g') { setPrompt('goto'); setQuery('') }
    else if (event.name === '/' ) { setPrompt('find'); setQuery('') }
    else if (event.name === 'v') { const next = { anchor: scrollRef.current, line: scrollRef.current }; rangeRef.current = next; setRange(next) }
    else if (event.name === 'a' && rangeRef.current && onAttach) {
      const selected = rangeRef.current; const start = Math.min(selected.anchor, selected.line), end = Math.max(selected.anchor, selected.line)
      onAttach({ root, path, kind: 'files', startLine: start + tab.startLine, endLine: end + tab.startLine, revision: state.dirty ? `buffer:${state.version}` : tab.snapshot.revision, truncated: tab.limited, text: tab.buffer.lineRange(start, end + 1).text.replace(/(?:\r\n|\r|\n)$/, '') })
    }
    else if (event.name === 'u' && recovery) { if (tab.limited) setNotice('Read-only source windows cannot restore a full editor draft.'); else { tab.buffer.restore(recovery); setRecovery(undefined); update(); setNotice('Recovered local draft · disk unchanged') } }
    else if (event.name === 'i') useOutputReaderStore.getState().open({ document: createTextDocument({ id: `buffer:${root}:${path}:${state.version}`, title: `${path}${state.dirty ? ' · unsaved buffer' : ''}`, text: state.text, availability: tab.limited ? 'limited' : 'retained', notice: tab.limited ? 'Bounded source window' : 'Captured editor buffer', provenance: { source: 'capture', identity: path, version: String(state.version), freshness: 'captured', exact: !tab.limited } }) })
    else if (event.name === 'h') { void languageActions.run('hover') }
    else if (event.name === 's') { void languageActions.run('symbols') }
    else if (event.name === 'd') { void languageActions.run('definition') }
    else if (event.name === 'r') { void languageActions.run('references') }
    else if (event.name === 'c') { void languageActions.run('completion') }
    else if (event.name === 'f') { void languageActions.run('format') }
    else if (event.name === 'l') { void languageActions.run('diagnostics') }
    else if (event.name === 'z') { setPrompt('rename'); setQuery(''); setQueryCursor(0) }
    else if (event.name === 'u') { void languageActions.run('codeActions') }
    else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name)) {
      const step = (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? Math.max(1, terminalHeight - 12) : 1)
      const nextLine = Math.max(0, Math.min(tab.buffer.lineCount - 1, (rangeRef.current?.line ?? scrollRef.current) + step))
      if (rangeRef.current) { const next = { ...rangeRef.current, line: nextLine }; rangeRef.current = next; setRange(next) }
      if (!rangeRef.current || nextLine < scrollRef.current || nextLine >= scrollRef.current + terminalHeight - 12) setPosition(nextLine)
    } else return
    event.preventDefault()
  }
  const keyboard = useRef(handleKey); keyboard.current = handleKey
  useLayoutEffect(() => {
    const handler = (event: KeyEvent) => keyboard.current(event)
    if (registerKeyboard) return registerKeyboard(handler)
    keyHandler?.on('keypress', handler)
    return () => { keyHandler?.off('keypress', handler) }
  }, [keyHandler, registerKeyboard])
  const applyInput = (value: { text: string; cursorPosition: number }) => {
    const tab = current(); if (!tab || !enabled() || !recoveryReadyRef.current) return
    const basis = tab.buffer.snapshot()
    if (value.text === basis.text) { tab.buffer.setSelections([{ anchor: value.cursorPosition, head: value.cursorPosition }]); render(); return }
    const selected = basis.selections.length > 1 || basis.selections.some(range => range.anchor !== range.head)
    const delta = value.text.length - basis.text.length
    const applied = selected
      ? tab.buffer.insert(delta > 0 ? value.text.slice(value.cursorPosition - delta, value.cursorPosition) : '')
      : tab.buffer.replaceFromInput(value.text, value.cursorPosition)
    if (!applied) { setNotice('Edit refused: the buffer or undo-history budget was reached.'); return }
    update()
  }
  const tab = current(); const state = tab?.buffer.snapshot()
  if (!tab || !state) return <text>No open files · choose a file from the list.</text>
  if (replaceOpen) return <EditorReplacePanel key={path} buffer={tab.buffer} isInputActive={enabled} onClose={() => setReplaceOpen(false)} onApplied={update} />
  const visibleCount = Math.max(1, terminalHeight - 12)
  const viewport = tab.buffer.lineRange(scroll, Math.min(tab.buffer.lineCount, scroll + visibleCount))
  const lines = viewport.lines
  const cursor = state.selections[0]?.head ?? 0
  return <box flexDirection="column" width="100%" height="100%" minHeight={0}>
    <box flexDirection="row" gap={1} height={1} flexShrink={0}>
      <Button focusable={false} onClick={() => { if (enabled()) void navigateHistory(-1) }}><text fg={history.current.target(-1) ? theme.link : theme.muted}>←</text></Button>
      <Button focusable={false} onClick={() => { if (enabled()) void navigateHistory(1) }}><text fg={history.current.target(1) ? theme.link : theme.muted}>→</text></Button>
      {[...tabs.current].map(([name, item]) => <Button key={name} focusable={false} onClick={() => { if (enabled()) switchTab(name) }}><text fg={path === name ? theme.primary : theme.muted}>{sliceTextCells(`${name.split('/').at(-1)}${item.buffer.snapshot().dirty ? '*' : ''}${item.pinned ? '' : ' [preview]'}`, 0, 34)}</text></Button>)}
    </box>
    <box flexDirection="row" gap={1} height={1} flexShrink={0}>
      {!tab.pinned && <Button focusable={false} onClick={() => { if (enabled()) { tabLifecycle.current.pin(path); render() } }}><text fg={theme.link}>Pin</text></Button>}
      <Button focusable={false} onClick={() => { if (enabled()) closeTab() }}><text fg={theme.link}>Close</text></Button>
      <Button focusable={false} onClick={() => { if (enabled()) onReveal?.(path) }}><text fg={theme.link}>Reveal</text></Button>
      <Button focusable={false} onClick={() => { if (enabled() && !tab.limited) setReplaceOpen(true) }}><text fg={theme.link}>Replace</text></Button>
      <Button focusable={false} onClick={() => { if (enabled()) setWrap(value => !value) }}><text fg={theme.link}>{wrap ? 'Wrap on' : 'Wrap off'}</text></Button>
      <text fg={theme.muted} wrapMode="none">Ctrl+Tab Switch · Ctrl+W Close · Alt+←/→ Read history</text>
    </box>
    <text fg={theme.primary} wrapMode="none">{sliceTextCells(`${editing ? 'Editing' : 'Read-only'} · ${path} · ${state.dirty ? 'Modified' : 'Saved basis'}${saving ? ' · Saving' : ''}`, 0, terminalWidth)}</text>
    <text fg={theme.muted} wrapMode="none">{editing ? 'Editing · Ctrl+S Save · Ctrl+Z/Y Undo/Redo · Ctrl+D Cursor · Esc Read' : 'E Edit · / Find · G Line · V Range · X Replace · L Diagnostics · Z Rename · U Actions'}</text>
    {tab.limited && <text fg={theme.muted}>Read-only {tab.snapshot.kind} · {tab.snapshot.byteLength} bytes · bounded window</text>}
    {range && <text fg={theme.primary}>Selecting lines {Math.min(range.anchor, range.line) + tab.startLine}–{Math.max(range.anchor, range.line) + tab.startLine} · A Add context</text>}
    {state.conflict && <text fg={theme.warning}>Disk changed · local draft retained · O use disk · compare base/local/disk before saving</text>}
    {recovery && recovery.text !== state.text && <text fg={theme.warning}>Recovered draft available · U restore without writing disk</text>}
    {!!notice && <text fg={theme.warning} wrapMode="word">{clean(notice)}</text>}
    {languageActions.panel}
    {prompt ? <MultilineInput value={query} cursorPosition={queryCursor} onPaste={createTextPasteHandler(query, queryCursor, value => { setQuery(value.text); setQueryCursor(value.cursorPosition) })} focused={enabled()} minHeight={1} maxHeight={2} placeholder={prompt === 'rename' ? 'New symbol name' : prompt === 'goto' ? 'Source line number' : prompt === 'block' ? 'firstLine:lastLine:firstColumn:lastColumn' : 'Find literal text in buffer'} onChange={value => { setQuery(value.text); setQueryCursor(value.cursorPosition) }} onSubmit={runPrompt} onKeyIntercept={event => { if (event.name === 'escape') { request.current?.abort(); setPrompt(undefined); return true }; return false }} /> :
      editing ? <MultilineInput externalUndo value={state.text} cursorPosition={cursor} onPaste={createTextPasteHandler(state.text, cursor, applyInput)} focused={enabled()} isInputActive={enabled} pasteEnabled={enabled()} minHeight={3} maxHeight={Math.max(3, terminalHeight - 9)} onChange={applyInput} onSubmit={() => { const basis = tab.buffer.snapshot(); const before = basis.text.slice(0, basis.selections[0]?.head ?? 0).split('\n').at(-1)!; const indent = /^[\t ]*/.exec(before)?.[0] ?? ''; tab.buffer.insert(`${basis.text.includes('\r\n') ? '\r\n' : '\n'}${indent}`); update() }} onKeyIntercept={event => event.ctrl && ['s','z','y','d','w','tab','/','_'].includes(event.name) || event.name === 'tab' || event.name === 'escape'} /> :
      <EditorSourceView lines={lines} scroll={0} count={visibleCount} width={terminalWidth} wrap={wrap} horizontal={horizontal} startLine={tab.startLine + scroll} range={range ? { anchor: range.anchor - scroll, line: range.line - scroll } : undefined} palette={palette} theme={theme} path={path} />}
  </box>
}
