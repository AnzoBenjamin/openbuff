import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import type { WorkspaceBlameCapture, WorkspaceGitLocation, WorkspaceHistoryPage, WorkspaceRevisionFile } from '../../workspace/workspace-git-navigation'

export interface WorkspaceHistoryPort {
  historyPage?(path: string, signal?: AbortSignal, cursor?: { tip: string; path: string; offset: number }): Promise<WorkspaceHistoryPage>
  blameLines?(path: string, signal?: AbortSignal, commit?: string): Promise<WorkspaceBlameCapture>
  revisionFile?(location: WorkspaceGitLocation, signal?: AbortSignal): Promise<WorkspaceRevisionFile>
  stashes?(signal?: AbortSignal): Promise<{ entries: { oid: string; label: string; date: string }[]; notice?: string }>
}
type View = { kind: 'history'; page: WorkspaceHistoryPage } | { kind: 'blame'; capture: WorkspaceBlameCapture }
  | { kind: 'file'; capture: WorkspaceRevisionFile } | { kind: 'stashes'; entries: { oid: string; label: string; date: string }[]; notice?: string }
type Frame = { view: View; selected: number; offset: number }

/** Historical panes own only captured source. They never open today's editor at an old line. */
export function WorkspaceHistoryPanel({ port, kind, path, width, height, active, onClose, onCommit, onStash }: {
  port: WorkspaceHistoryPort; kind: 'history' | 'blame' | 'stashes'; path: string; width: number; height: number
  active(): boolean; onClose(): void; onCommit(commit: string, path?: string): void | Promise<void>
  onStash(oid: string, component: 'worktree' | 'index' | 'untracked'): void
}) {
  const { t, separator, selected: marker, asciiFallback } = useWorkspaceChrome()
  const theme = useTheme()
  const [frame, update] = useState<Frame>(), [notice, setNotice] = useState(t('Loading historical capture…'))
  const current = useRef<Frame | undefined>(undefined), stack = useRef<Frame[]>([])
  const alive = useRef(false), request = useRef<AbortController | undefined>(undefined)
  const liveActive = useRef(active); liveActive.current = active
  const owns = () => alive.current && liveActive.current()
  const set = (next: Frame) => { current.current = next; update(next) }
  const run = async (read: (signal: AbortSignal) => Promise<View>, push = false, selected = 0) => {
    if (!owns() || request.current) return
    const controller = new AbortController(); request.current = controller; setNotice(t('Loading historical capture…'))
    try {
      const view = await read(controller.signal)
      if (!owns() || request.current !== controller || controller.signal.aborted) return
      if (push && current.current) stack.current.push(current.current)
      set({ view, selected, offset: 0 }); setNotice('')
    } catch (error) { if (alive.current && request.current === controller) setNotice(String(error)) }
    finally { if (request.current === controller) request.current = undefined }
  }
  const load = () => {
    if (kind === 'history' && port.historyPage) void run(async signal => ({ kind, page: await port.historyPage!(path, signal) }))
    else if (kind === 'blame' && port.blameLines) void run(async signal => ({ kind, capture: await port.blameLines!(path, signal) }))
    else if (kind === 'stashes' && port.stashes) void run(async signal => ({ kind, ...await port.stashes!(signal) }))
    else setNotice('This historical view is unavailable on the current host.')
  }
  useEffect(() => {
    alive.current = true; current.current = undefined; stack.current = []; update(undefined); load()
    return () => { alive.current = false; request.current?.abort(); request.current = undefined }
  }, [port, kind, path])
  useEffect(() => { if (!owns()) request.current?.abort() })
  const fit = (text: string) => sliceTextCells(cleanActivityText(text).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), 0, Math.max(1, width - 2))
  const view = frame?.view
  const count = view?.kind === 'history' ? view.page.entries.length : view?.kind === 'blame' ? view.capture.lines.length : view?.kind === 'stashes' ? view.entries.length : view?.capture.text.split('\n').length ?? 0
  const page = Math.max(1, height - 7)
  const back = () => {
    if (!owns()) return
    if (request.current) { request.current.abort(); setNotice('Cancellation requested.'); return }
    const previous = stack.current.pop()
    if (previous) { set(previous); setNotice('') } else onClose()
  }
  const open = () => {
    const f = current.current
    if (!owns() || request.current || !f || !port.revisionFile) return
    const location: WorkspaceGitLocation | undefined = f.view.kind === 'history' ? (() => { const entry = f.view.page.entries[f.selected]; return entry && { commit: entry.commit, path: entry.path } })()
      : f.view.kind === 'blame' ? f.view.capture.lines[f.selected]?.origin : undefined
    if (location) void run(async signal => ({ kind: 'file', capture: await port.revisionFile!(location, signal) }), true, Math.max(0, (location.line ?? 1) - 1))
  }
  const commit = () => {
    const f = current.current
    if (!owns() || request.current || !f) return
    const oid = f.view.kind === 'history' ? f.view.page.entries[f.selected]?.commit : f.view.kind === 'blame' ? f.view.capture.lines[f.selected]?.origin.commit : f.view.kind === 'file' ? f.view.capture.location.commit : undefined
    const path = f.view.kind === 'history' ? f.view.page.entries[f.selected]?.path : f.view.kind === 'blame' ? f.view.capture.lines[f.selected]?.origin.path : f.view.kind === 'file' ? f.view.capture.location.path : undefined
    if (oid) void Promise.resolve(onCommit(oid, path)).catch(error => { if (owns()) setNotice(String(error)) })
  }
  const stash = (component: 'worktree' | 'index' | 'untracked') => {
    const f = current.current
    if (owns() && !request.current && f?.view.kind === 'stashes') { const entry = f.view.entries[f.selected]; if (entry) onStash(entry.oid, component) }
  }
  useKeyboard(event => {
    if (!owns() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape') back()
    else if (request.current) return
    else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name) && current.current) {
      const f = current.current, delta = (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? page : 1)
      set({ ...f, selected: Math.max(0, Math.min(count - 1, f.selected + delta)) })
    } else if (event.name === 'return' || event.name === 'enter') open()
    else if (event.name === 'c') commit()
    else if (event.name === 'r') { stack.current = []; load() }
    else if (event.name === 'w') stash('worktree')
    else if (event.name === 'i') stash('index')
    else if (event.name === 'u') stash('untracked')
    else if (event.name === 'n' && view?.kind === 'history' && view.page.next && port.historyPage) {
      const cursor = view.page.next
      void run(async signal => ({ kind: 'history', page: await port.historyPage!(path, signal, cursor) }), true)
    } else return
    event.preventDefault()
  })
  const start = Math.max(0, Math.min((frame?.selected ?? 0) - Math.floor(page / 2), count - page))
  const rows = view?.kind === 'history' ? view.page.entries.map(entry => `${entry.commit.slice(0, 12)} ${entry.date} ${entry.subject}${separator}${entry.previousPath ? `${entry.previousPath} ${t('→')} ` : ''}${entry.path}`)
    : view?.kind === 'blame' ? view.capture.lines.map(line => `${line.line} ${line.origin.commit.slice(0, 12)}${separator}${line.origin.path}:${line.origin.line} ${line.text}`)
      : view?.kind === 'file' ? view.capture.text.split('\n').map((line, i) => `${i + 1} ${line.replace(/\r$/, asciiFallback ? '\\r' : '␍')}`)
        : view?.kind === 'stashes' ? view.entries.map(entry => `${entry.oid.slice(0, 12)} ${entry.date} ${entry.label}`) : []
  const identity = view?.kind === 'history' ? view.page.tip : view?.kind === 'blame' || view?.kind === 'file' ? view.capture.location.commit : t('captured stash OIDs')
  const note = view?.kind === 'history' ? view.page.notice : view?.kind === 'blame' || view?.kind === 'file' ? view.capture.notice : view?.notice
  return <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{fit(t('{0} · {1} · read-only', t(view?.kind ?? kind), path))}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(identity ?? '')}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(t(view?.kind === 'stashes' ? '↑↓ Select · W Worktree · I Index · U Untracked · Esc Back' : '↑↓ Select · Enter Historical file · C Commit · N Next page · Esc Back'))}</text>
    {!!(notice || note) && <text wrapMode="none" fg={theme.warning}>{fit(notice || note || '')}</text>}
    {!rows.length && !notice && <text fg={theme.muted}>{t('No captured entries.')}</text>}
    {rows.slice(start, start + page).map((line, i) => <Button key={start + i} focusable={false} isInputActive={owns} onClick={() => { if (owns() && !request.current && current.current) set({ ...current.current, selected: start + i }) }}><text wrapMode="none" fg={start + i === frame?.selected ? theme.primary : theme.foreground}>{fit(`${start + i === frame?.selected ? marker : ' '} ${line}`)}</text></Button>)}
    <box flexDirection="row" gap={2}>
      <Button focusable={false} isInputActive={owns} onClick={back}><text>{t('Back')}</text></Button>
      <Button focusable={false} isInputActive={owns} onClick={load}><text>{t('Refresh')}</text></Button>
      {view?.kind === 'stashes' ? <>{(['worktree', 'index', 'untracked'] as const).map(component => <Button key={component} focusable={false} isInputActive={owns} onClick={() => stash(component)}><text>{t(component)}</text></Button>)}</> : <><Button focusable={false} isInputActive={owns} onClick={open}><text>{t('Historical file')}</text></Button><Button focusable={false} isInputActive={owns} onClick={commit}><text>{t('Commit')}</text></Button></>}
    </box>
  </box>
}
