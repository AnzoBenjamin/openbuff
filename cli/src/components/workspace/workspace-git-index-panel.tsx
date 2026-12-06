import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceChangeEntry } from '../../workspace/workspace-git'
import type { WorkspaceGitIndexContent, WorkspaceGitIndexPort, WorkspaceGitIndexPreview, WorkspaceGitIndexSelection } from '../../workspace/workspace-git-index'
import { Button } from '../button'

type Ready = Extract<WorkspaceGitIndexPreview, { kind: 'ready' }>
type View = 'operations' | 'before' | 'after'

function textLines(content: WorkspaceGitIndexContent | null) {
  if (!content) return ['(path absent from index)']
  if (content.bytes.includes(0)) return [`(binary · ${content.bytes.length} bytes · mode ${content.mode})`]
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content.bytes).split('\n') }
  catch { return [`(non-UTF-8 · ${content.bytes.length} bytes · mode ${content.mode})`] }
}

export function WorkspaceGitIndexPanel({ port, entry, width, height, active, onApplied, onClose }: {
  port: WorkspaceGitIndexPort; entry: WorkspaceChangeEntry; width: number; height: number
  active(): boolean; onApplied(): void; onClose(): void
}) {
  const theme = useTheme()
  const alive = useRef(true), pending = useRef<AbortController | undefined>(undefined)
  const [base, setBase] = useState<Ready>(), [ready, setReady] = useState<Ready>()
  const [notice, setNotice] = useState('Preparing exact file preview…')
  const [cursor, setCursor] = useState(0), [offset, setOffset] = useState(0)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [view, setView] = useState<View>('operations')
  const [busy, setBusy] = useState(false)
  const lines = base?.hunks.flatMap(hunk => hunk.lines.map(line => ({ hunk, line }))) ?? []
  const selected = lines[cursor]
  const page = Math.max(1, height - 7)
  const [confirmedPreview, setConfirmedPreview] = useState(false)
  const fit = (text: string) => sliceTextCells(cleanActivityText(text.replace(/\r/g, '␍').replace(/\n/g, ''))
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), 0, Math.max(1, width - 2))

  const begin = () => {
    if (!active() || pending.current) return undefined
    const controller = new AbortController()
    pending.current = controller; setBusy(true)
    return controller
  }
  const finish = (controller: AbortController) => {
    if (pending.current === controller) { pending.current = undefined; if (alive.current) setBusy(false) }
  }
  async function preview(selection: WorkspaceGitIndexSelection) {
    const controller = begin()
    if (!controller) return
    setReady(undefined); setConfirmedPreview(false); setNotice('Preparing exact index preview…')
    try {
      const result = await port.preview(entry, selection, controller.signal)
      if (controller.signal.aborted || !alive.current) return
      if (!active()) { setNotice('Preview interrupted. Press F to build a new file preview.'); return }
      if (result.kind === 'unavailable') { setNotice(result.notice); return }
      if (selection.kind === 'file') { setBase(result); setChosen(new Set()); setCursor(0) }
      setReady(result); setConfirmedPreview(true)
      setNotice(`${result.selection} · ${result.action} ${result.path} · Tab Inspect exact index content · Y Apply`)
    } catch (error) { if (alive.current && !controller.signal.aborted) setNotice(String(error)) }
    finally { finish(controller) }
  }
  useEffect(() => {
    alive.current = true
    void preview({ kind: 'file' })
    return () => { alive.current = false; pending.current?.abort(); pending.current = undefined }
  }, [port, entry])
  const apply = async () => {
    if (!ready || !confirmedPreview) return
    const controller = begin()
    if (!controller) return
    setConfirmedPreview(false); setNotice('Revalidating and acquiring the real index lock…')
    try {
      const result = await port.apply(ready.token, controller.signal)
      if (!alive.current) return
      if (result.kind === 'applied') onApplied()
      else setNotice(result.notice)
    } catch (error) { if (alive.current) setNotice(`Index update not acknowledged: ${String(error)}. Refresh before retrying.`) }
    finally { finish(controller) }
  }
  const close = () => { if (active() && !pending.current) onClose() }
  const beforeAfter = view !== 'operations' && ready ? textLines(view === 'before' ? ready.staged : ready.nextStaged) : []
  useKeyboard(event => {
    if (!active() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    const key = event.name
    if (key === 'escape') close()
    else if (!pending.current) {
      if (key === 'f') void preview({ kind: 'file' })
      else if (key === 'y') void apply()
      else if (key === 'tab' && ready) { setView(view === 'operations' ? 'before' : view === 'before' ? 'after' : 'operations'); setOffset(0) }
      else if (['up', 'down', 'pageup', 'pagedown'].includes(key)) {
        const delta = (key === 'up' || key === 'pageup' ? -1 : 1) * (key.startsWith('page') ? page : 1)
        if (view === 'operations') setCursor(i => Math.max(0, Math.min(lines.length - 1, i + delta)))
        else setOffset(i => Math.max(0, Math.min(beforeAfter.length - 1, i + delta)))
      } else if (key === 'h' && base?.capabilities.hunk && selected) {
        setChosen(new Set()); void preview({ kind: 'hunk', version: base.version, hunkId: selected.hunk.id })
      } else if (key === 'space' && base?.capabilities.lines && selected && view === 'operations') {
        const atom = selected.line.atomId
        setChosen(previous => {
          const next = new Set(previous), remove = next.has(selected.line.id)
          for (const { line } of lines) if (line.atomId === atom) { if (remove) next.delete(line.id); else next.add(line.id) }
          return next
        })
        setConfirmedPreview(false); setNotice('Line selection changed. Enter Preview selected lines, then Y Apply.')
      } else if ((key === 'enter' || key === 'return') && base && chosen.size) {
        void preview({ kind: 'lines', version: base.version, lineIds: [...chosen] })
      } else return
    } else return
    event.preventDefault()
  })
  const start = Math.max(0, Math.min(cursor - Math.floor(page / 2), lines.length - page))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text fg={theme.primary} wrapMode="none">{fit(`Index only · ${entry.path} · worktree is never written`)}</text>
    <text fg={theme.muted} wrapMode="none">{fit('F File · H Hunk · Space Mark edit · Enter Preview · Tab Contents · Y Apply · Esc Back')}</text>
    <text fg={theme.warning} wrapMode="none">{fit(notice)}</text>
    {!!base?.capabilities.precisionReason && <text fg={theme.muted} wrapMode="none">{fit(base.capabilities.precisionReason)}</text>}
    {view === 'operations' ? lines.slice(start, start + page).map(({ hunk, line }, i) =>
      <text key={line.id} fg={i + start === cursor ? theme.primary : line.kind === 'add' ? theme.success : theme.error} wrapMode="none">{fit(`${i + start === cursor ? '›' : ' '} ${chosen.has(line.id) ? '[x]' : '[ ]'} ${hunk.id} ${line.kind === 'add' ? '+' : '-'}${line.line} ${line.text}`)}</text>,
    ) : <>
      <text fg={theme.primary}>{view === 'before' ? 'Current index' : 'Proposed index'} · {offset + 1}/{beforeAfter.length}</text>
      {beforeAfter.slice(offset, offset + page - 1).map((line, i) => <text key={i} wrapMode="none">{fit(`${offset + i + 1} ${line}`)}</text>)}
    </>}
    {confirmedPreview && !busy && <Button focusable={false} onClick={() => { void apply() }}><text>Apply exact index preview · Y</text></Button>}
  </box>
}
