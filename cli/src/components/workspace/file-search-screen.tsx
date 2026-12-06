import React, { useEffect, useRef, useState } from 'react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { InputValue } from '../../types/store'
import type { WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { EditorTabs } from '../../editor/editor-tabs'
import { assertWorkspaceSearchMatchCurrent, type WorkspaceSearchBuffer } from '../../workspace/workspace-search'
import { searchWorkspace, type WorkspaceSearchMatch } from '../../workspace/workspace-search'
import { MultilineInput } from '../multiline-input'

export interface FileSearchScreenProps {
  tabs?: EditorTabs
  root: string
  files: WorkspaceFilesPort
  mode: 'path' | 'text'
  suspended?: boolean
  isInputActive?(): boolean
  onOpen(path: string, line?: number): void
  onClose(): void
}
type State = 'idle' | 'loading' | 'ready' | 'error'
const safe = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ')
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function FileSearchScreen({ root, tabs, files, mode, suspended = false, isInputActive, onOpen, onClose }: FileSearchScreenProps) {
  const theme = useTheme()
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
  const page = Math.max(1, height - 8)
  const activation = useRef(0)
  const updateInput = (next: InputValue) => {
    if (inputRef.current.text !== next.text) activation.current++
    inputRef.current = next; setInput(next)
  }
  const select = (index: number) => {
    const next = Math.max(0, Math.min(matchesRef.current.length - 1, index))
    if (selectedRef.current !== next) activation.current++
    selectedRef.current = next
    setSelected(next)
  }
  const buffers = (): WorkspaceSearchBuffer[] => [...(tabs?.entries ?? [])].filter(([,tab]) => !tab.limited && tab.buffer.snapshot().dirty).map(([path,tab]) => {
    const state = tab.buffer.snapshot()
    return { path, text: state.text, version: state.version, isCurrent: () => tabs?.entries.get(path)?.buffer === tab.buffer && tab.buffer.snapshot().version === state.version }
  })
  const openSelected = async () => {
    if (!active()) return
    const basis = completed.current
    if (!basis || basis.files !== files || basis.mode !== mode || basis.query !== inputRef.current.text) return
    const item = matchesRef.current[selectedRef.current]
    if (!item) return
    const ticket = ++activation.current
    const stillSelected = () => alive.current && active() && activation.current === ticket &&
      completed.current === basis && basis.query === inputRef.current.text && matchesRef.current[selectedRef.current] === item
    try {
      await assertWorkspaceSearchMatchCurrent(files, item, buffers())
      if (stillSelected()) onOpen(item.path, item.line)
    } catch {
      if (!stillSelected()) return
      setNotice('Search result is stale. Change the query or Refresh before opening.'); setStatus('error'); completed.current = undefined
    }
  }

  useEffect(() => {
    alive.current = true
    if (!active()) {
      request.current?.abort()
      request.current = undefined
      generation.current++
      return () => { alive.current = false }
    }
    if (mode === 'text' && !input.text) {
      request.current?.abort(); request.current = undefined; generation.current++
      matchesRef.current = []; setMatches([]); selectedRef.current = 0; setSelected(0)
      setStatus('idle'); setNotice('Enter text to search project files.')
      return () => { alive.current = false }
    }
    if (completed.current?.files === files && completed.current.mode === mode && completed.current.query === input.text) {
      return () => { alive.current = false; activation.current++ }
    }
    completed.current = undefined
    const id = ++generation.current
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setStatus('loading'); setNotice('')
    const timer = setTimeout(() => {
      void searchWorkspace(files, input.text, { kind: mode, buffers: buffers() }, controller.signal).then((result) => {
        if (!alive.current || id !== generation.current || controller.signal.aborted || !active()) return
        const previous = matchesRef.current[selectedRef.current]
        const retained = result.matches.findIndex(item => item.path === previous?.path && item.line === previous?.line)
        const nextIndex = retained < 0 ? 0 : retained
        matchesRef.current = result.matches; setMatches(result.matches)
        selectedRef.current = nextIndex; setSelected(nextIndex); setStatus('ready')
        completed.current = { files, mode, query: input.text }
        setNotice(result.limited ? `Partial results · scanned ${result.scanned} files; coverage is limited.` : `Scanned ${result.scanned} files.`)
      }).catch((error) => {
        if (!alive.current || id !== generation.current || controller.signal.aborted || !active()) return
        matchesRef.current = []; setMatches([]); selectedRef.current = 0; setSelected(0)
        setStatus('error'); setNotice(`Search failed: ${message(error)}`)
      })
    }, 150)
    return () => {
      clearTimeout(timer)
      controller.abort()
      if (request.current === controller) request.current = undefined
      alive.current = false
    }
  }, [files, mode, input.text, suspended, refresh])

  const interceptKey = (key: { name: string; ctrl?: boolean }) => {
    if (!active()) return true
    if (key.ctrl && key.name === 'r') { completed.current = undefined; setRefresh(value => value + 1); return true }
    if (key.name === 'escape') { activation.current++; onClose(); return true }
    if (key.name === 'up' || key.name === 'down' || key.name === 'pageup' || key.name === 'pagedown') {
      const step = key.name.startsWith('page') ? page : 1
      select(selectedRef.current + (key.name === 'up' || key.name === 'pageup' ? -step : step))
      return true
    }
    return false
  }

  const visible = matches.slice(Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page)),
    Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page)) + page)
  const start = Math.max(0, Math.min(selected - Math.floor(page / 2), matches.length - page))
  const fit = (value: string) => sliceTextCells(safe(value), 0, Math.max(1, width - 5))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{fit(mode === 'path' ? `Quick Open · ${root}` : `Project Text Search · ${root}`)}</text>
    <text wrapMode="none" fg={theme.muted}>{fit('↑↓ Select · Enter Open · Ctrl+R Refresh · Esc Close')}</text>
    <text wrapMode="none" fg={theme.muted}>{fit('Includes unsaved buffers · version checked on open')}</text>
    <MultilineInput value={input.text} cursorPosition={Math.min(input.cursorPosition, input.text.length)}
      onChange={updateInput} onSubmit={openSelected}
      onPaste={createTextPasteHandler(input.text, input.cursorPosition, updateInput)}
      onKeyIntercept={interceptKey}
      placeholder={mode === 'path' ? 'Find a file by path…' : 'Search for literal text…'}
      focused={!suspended} pasteEnabled={!suspended} isInputActive={active} maxHeight={2} minHeight={1} />
    {status === 'loading' && <text wrapMode="none" fg={theme.muted}>Searching workspace…</text>}
    {status === 'idle' && <text wrapMode="none" fg={theme.muted}>{fit(notice)}</text>}
    {status === 'error' && <text wrapMode="none" fg={theme.warning}>{fit(notice)}</text>}
    {status === 'ready' && matches.length === 0 && <text wrapMode="none" fg={theme.muted}>No matches. {fit(notice)}</text>}
    {visible.map((item, i) => {
      const index = start + i
      const label = (item.line === undefined ? item.path : `${item.path}:${item.line}: ${item.preview}`) + (item.source === 'buffer' ? ' [unsaved]' : '')
      return <text key={`${item.path}:${item.line ?? ''}:${index}`} wrapMode="none"
        fg={index === selected ? theme.primary : theme.foreground}>{fit(`${index === selected ? '›' : ' '} ${label}`)}</text>
    })}
    {status === 'ready' && matches.length > 0 && <text wrapMode="none" fg={theme.muted}>{fit(`${selected + 1}/${matches.length} · ${notice}`)}</text>}
  </box>
}
