import React, { useEffect, useRef, useState } from 'react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { InputValue } from '../../types/store'
import type { WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { EditorTabs } from '../../editor/editor-tabs'
import { workspacePathInScope, workspaceScopeOf } from '../../workspace/workspace-scope'
import { assertWorkspaceSearchMatchCurrent, type WorkspaceSearchBuffer } from '../../workspace/workspace-search'
import { searchWorkspace, type WorkspaceSearchMatch } from '../../workspace/workspace-search'
import { useWorkspaceChrome } from './workspace-chrome'
import { MultilineInput } from '../multiline-input'

export interface FileSearchScreenProps {
  tabs?: EditorTabs
  recent?: readonly string[]
  root: string
  files: WorkspaceFilesPort
  mode: 'path' | 'text'
  suspended?: boolean
  isInputActive?(): boolean
  onOpen(match: WorkspaceSearchMatch, signal: AbortSignal): void | Promise<void>
  onClose(): void
}
type State = 'idle' | 'loading' | 'ready' | 'error'
const safe = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ')
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function FileSearchScreen({ root, tabs, recent, files, mode, suspended = false, isInputActive, onOpen, onClose }: FileSearchScreenProps) {
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const { terminalWidth: width, terminalHeight: height } = useTerminalDimensions()
  const activeRef = useRef<() => boolean>(() => true)
  activeRef.current = () => !suspended && (isInputActive?.() ?? true)
  const active = () => activeRef.current()
  const completed = useRef<{ files: WorkspaceFilesPort; mode: string; query: string } | undefined>(undefined)
  const [refresh, setRefresh] = useState(0)
  const [input, setInput] = useState<InputValue>({ text: '', cursorPosition: 0, lastEditDueToNav: false })
  const inputRef = useRef(input)
  const [matches, setMatches] = useState<WorkspaceSearchMatch[]>([])
  const matchesRef = useRef(matches)
  const [selected, setSelected] = useState(0)
  const selectedRef = useRef(0)
  const [status, setStatus] = useState<State>('idle')
  const [notice, setNotice] = useState('')
  const generation = useRef(0)
  const request = useRef<AbortController | undefined>(undefined)
  const alive = useRef(true)
  const previewRows = mode === 'path' && height >= 12 ? Math.min(7, Math.floor((height - 6) / 3)) : 0
  const page = Math.max(1, height - 8 - previewRows)
  const [preview, setPreview] = useState<{ item: WorkspaceSearchMatch; target?: WorkspaceSearchMatch; lines: string[] }>()
  const previewRead = useRef<AbortController | undefined>(undefined)
  const scope = workspaceScopeOf(files)
  const activation = useRef<AbortController | undefined>(undefined)
  const cancelOpen = () => activation.current?.abort()
  const updateInput = (next: InputValue) => {
    if (inputRef.current.text !== next.text) cancelOpen()
    inputRef.current = next; setInput(next)
  }
  const select = (index: number) => {
    const next = Math.max(0, Math.min(matchesRef.current.length - 1, index))
    if (selectedRef.current !== next) cancelOpen()
    selectedRef.current = next
    setSelected(next)
  }
  const buffers = (): WorkspaceSearchBuffer[] => [...(tabs?.entries ?? [])].flatMap(([path, tab]) => {
    const buffer = tab.buffer, owner = buffer.textView, state = buffer.snapshot()
    if (tab.limited || !state.dirty) return []
    return [{ path, owner, text: state.text, version: state.version, isCurrent: () =>
      tabs?.entries.get(path)?.buffer === buffer && buffer.textView === owner &&
      buffer.currentVersion === state.version && buffer.snapshot().dirty }]
  })
  const openSelected = async () => {
    if (!active()) return
    const basis = completed.current
    if (!basis || basis.files !== files || basis.mode !== mode || basis.query !== inputRef.current.text) return
    const item = matchesRef.current[selectedRef.current]
    if (!item) return
    cancelOpen()
    const ticket = new AbortController()
    activation.current = ticket
    const stillSelected = () => alive.current && active() && !ticket.signal.aborted &&
      completed.current === basis && basis.query === inputRef.current.text && matchesRef.current[selectedRef.current] === item
    try {
      // The browser also validates the actual capture. A capture-only port
      // would otherwise read the same file twice without improving freshness.
      const target = preview?.item === item && preview.target || item
      if (target.revision === undefined) await assertWorkspaceSearchMatchCurrent(files, target, buffers(), ticket.signal)
      if (stillSelected()) await onOpen(target, ticket.signal)
    } catch {
      if (!stillSelected()) return
      setNotice(t('Search result is stale. Change the query or Refresh before opening.')); setStatus('error'); completed.current = undefined
    }
  }

  const highlighted = status === 'ready' && previewRows ? matches[selected] : undefined
  useEffect(() => {
    if (!highlighted || !active() || completed.current?.query !== input.text || completed.current.files !== files) return
    const item = highlighted
    const controller = new AbortController()
    previewRead.current = controller
    const { signal } = controller
    const show = (lines: string[], target?: WorkspaceSearchMatch) => {
      if (!signal.aborted && active() && matchesRef.current[selectedRef.current] === item) setPreview({ item, lines, target })
    }
    const read = async () => {
      if (!await workspacePathInScope(files, item.path, signal)) throw new Error('Outside Files scope')
      signal.throwIfAborted()
      let text: string, target = item
      if (item.source === 'buffer') {
        const live = buffers()
        await assertWorkspaceSearchMatchCurrent(files, item, live, signal)
        text = live.find(buffer => buffer.path === item.path)!.text
      } else {
        const file = await files.readFile(item.path, signal)
        if (file.path !== item.path) throw new Error('Unexpected preview path')
        target = { ...item, source: 'disk', version: file.fileVersion, revision: file.revision }
        text = file.kind === 'binary' ? t('Binary file · {0} bytes', file.byteLength) : file.text
      }
      show(text.slice(0, 8192).split(/\r\n|\r|\n/, previewRows - 1), target)
    }
    setPreview(undefined)
    void read().catch(error => show([t('Preview unavailable: {0}', message(error))]))
    return () => controller.abort()
  }, [highlighted, input.text, files, suspended, previewRows, refresh, tabs])

  useEffect(() => {
    alive.current = true
    if (!active()) {
      request.current?.abort()
      request.current = undefined
      generation.current++
      return () => { alive.current = false }
    }
    if (mode === 'text' && !input.text) {
      completed.current = undefined
      request.current?.abort(); request.current = undefined; generation.current++
      matchesRef.current = []; setMatches([]); selectedRef.current = 0; setSelected(0)
      setStatus('idle'); setNotice(t('Enter text to search project files.'))
      return () => { alive.current = false }
    }
    if (mode === 'text' && completed.current?.files === files && completed.current.mode === mode && completed.current.query === input.text) {
      return () => { alive.current = false; cancelOpen() }
    }
    completed.current = undefined
    const id = ++generation.current
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setStatus('loading'); setNotice('')
    const timer = setTimeout(() => {
      const names = [...(tabs?.entries.keys() ?? [])].reverse()
      const order = [...new Set([...(recent ?? []), ...names])].filter(name => tabs?.entries.has(name))
      void searchWorkspace(files, input.text, { kind: mode, buffers: buffers(), recent: order }, controller.signal).then((result) => {
        if (!alive.current || id !== generation.current || controller.signal.aborted || !active()) return
        const previous = matchesRef.current[selectedRef.current]
        const retained = result.matches.findIndex(item => item.path === previous?.path && item.line === previous?.line)
        const nextIndex = mode === 'path' || retained < 0 ? 0 : retained
        matchesRef.current = result.matches; setMatches(result.matches)
        selectedRef.current = nextIndex; setSelected(nextIndex); setStatus('ready')
        completed.current = { files, mode, query: input.text }
        setNotice(t(result.limited ? 'Partial results · scanned {0} files; coverage is limited.' : 'Scanned {0} files.', result.scanned))
      }).catch((error) => {
        if (!alive.current || id !== generation.current || controller.signal.aborted || !active()) return
        matchesRef.current = []; setMatches([]); selectedRef.current = 0; setSelected(0)
        setStatus('error'); setNotice(t('Search failed: {0}', message(error)))
      })
    }, 150)
    return () => {
      clearTimeout(timer)
      cancelOpen()
      controller.abort()
      if (request.current === controller) request.current = undefined
      alive.current = false
    }
  }, [files, mode, input.text, suspended, refresh, tabs])

  const interceptKey = (key: { name: string; ctrl?: boolean }) => {
    if (!active()) return true
    if (key.ctrl && key.name === 'r') { cancelOpen(); completed.current = undefined; setRefresh(value => value + 1); return true }
    if (key.name === 'escape') { cancelOpen(); previewRead.current?.abort(); onClose(); return true }
    if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      const step = key.name.startsWith('page') ? page : 1
      select(selectedRef.current + (key.name === 'up' || key.name === 'pageup' ? -step : step))
      return true
    }
    return false
  }

  if (suspended) return null
  const start = Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page))
  const visible = status === 'ready' ? matches.slice(start, start + page) : []
  const fit = (value: string) => sliceTextCells(safe(value), 0, Math.max(1, width - 5))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{fit([t(mode === 'path' ? 'Quick Open' : 'Project Text Search'),
      ...(scope ? [t('Hidden: {0}', t(scope.hidden ? 'on' : 'off')), t('Ignored: {0}', t(scope.ignored ? 'on' : 'off'))] : []), root].join(separator))}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(t('↑↓ Select · Enter Open · Ctrl+R Refresh · Esc Close'))}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(t('Includes unsaved buffers · version checked on open'))}</text>
    <MultilineInput value={input.text} cursorPosition={Math.min(input.cursorPosition, input.text.length)}
      onChange={updateInput} onSubmit={openSelected}
      onPaste={createTextPasteHandler(input.text, input.cursorPosition, updateInput)}
      onKeyIntercept={interceptKey}
      placeholder={t(mode === 'path' ? 'Find a file by path…' : 'Search for literal text…')}
      focused pasteEnabled isInputActive={active} maxHeight={2} minHeight={1} />
    {status === 'loading' && <text wrapMode="none" fg={theme.muted}>{t('Searching workspace…')}</text>}
    {status === 'idle' && <text wrapMode="none" fg={theme.muted}>{fit(notice)}</text>}
    {status === 'error' && <text wrapMode="none" fg={theme.warning}>{fit(notice)}</text>}
    {status === 'ready' && matches.length === 0 && <text wrapMode="none" fg={theme.muted}>{t('No matches.')} {fit(notice)}</text>}
    {visible.map((item, i) => {
      const index = start + i
      const label = (item.line === undefined ? item.path : `${item.path}:${item.line}: ${item.preview}`) + (item.source === 'buffer' ? ' ' + t('[unsaved]') : '')
      return <text key={`${item.path}:${item.line ?? ''}:${index}`} wrapMode="none"
        fg={index === selected ? theme.primary : theme.foreground}>{fit(`${index === selected ? marker : ' '} ${label}`)}</text>
    })}
    {status === 'ready' && matches.length > 0 && <text wrapMode="none" fg={theme.muted}>{fit(`${selected + 1}/${matches.length}${separator}${notice}`)}</text>}
    {highlighted && <box flexDirection="column" height={previewRows} overflow="hidden">
      <text wrapMode="none" fg={theme.primary}>{fit(t('Preview') + separator + highlighted.path)}</text>
      {(preview?.item === highlighted ? preview.lines : [t('Loading…')]).map((line, index) =>
        <text key={index} wrapMode="none" height={1} fg={theme.foreground}>{fit(line)}</text>)}
    </box>}
  </box>
}
