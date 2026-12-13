import { useKeyboard } from '@opentui/react'
import React, { useLayoutEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceChangeEntry } from '../../workspace/workspace-git'
import type { WorkspaceGitIndexContent, WorkspaceGitIndexPort, WorkspaceGitIndexPreview, WorkspaceGitIndexSelection } from '../../workspace/workspace-git-index'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

type Ready = Extract<WorkspaceGitIndexPreview, { kind: 'ready' }>
type View = 'operations' | 'before' | 'after'

function textLines(content: WorkspaceGitIndexContent | null, t: ReturnType<typeof useWorkspaceChrome>['t']) {
  if (!content) return [t('(path absent from index)')]
  if (content.bytes.includes(0)) return [t('(binary · {0} bytes · mode {1})', content.bytes.length, content.mode)]
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content.bytes).split('\n') }
  catch { return [t('(non-UTF-8 · {0} bytes · mode {1})', content.bytes.length, content.mode)] }
}

export function WorkspaceGitIndexPanel({ port, entry, width, height, active, onApplied, onClose }: {
  port: WorkspaceGitIndexPort; entry: WorkspaceChangeEntry; width: number; height: number
  active(): boolean; onApplied(): void; onClose(): void
}) {
  const { t, separator, selected: marker, asciiFallback } = useWorkspaceChrome()
  const theme = useTheme()
  const alive = useRef(false), pending = useRef<AbortController | undefined>(undefined)
  const liveActive = useRef(active)
  liveActive.current = active
  const approval = useRef<Ready | undefined>(undefined)
  const [base, setBase] = useState<Ready>(), [ready, setReady] = useState<Ready>()
  const [notice, setNotice] = useState(t('Preparing exact file preview…'))
  const [cursor, setCursor] = useState(0), [offset, setOffset] = useState(0)
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set())
  const [view, setView] = useState<View>('operations')
  const [busy, setBusy] = useState(false)
  const lines = base?.hunks.flatMap(hunk => hunk.lines.map(line => ({ hunk, line }))) ?? []
  const selected = lines[cursor]
  const page = Math.max(1, height - 7)
  const fit = (text: string) => sliceTextCells(cleanActivityText(text.replace(/\r/g, asciiFallback ? '\\r' : '␍').replace(/\n/g, ''))
    .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), 0, Math.max(1, width - 2))

  // Check both the starting modal's identity and the newest input state.
  const ownsInput = () => alive.current && active() && liveActive.current()
  const ownsRequest = (controller: AbortController) => alive.current && pending.current === controller
  const begin = () => {
    if (!ownsInput() || pending.current) return undefined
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
    approval.current = undefined
    setReady(undefined); setNotice(t('Preparing exact index preview…'))
    try {
      const result = await port.preview(entry, selection, controller.signal)
      if (!ownsRequest(controller)) return
      if (controller.signal.aborted || !ownsInput()) { setNotice('Preview interrupted. Press F to build a new file preview.'); return }
      if (result.kind === 'unavailable') { setNotice(result.notice); return }
      if (selection.kind === 'file') { setBase(result); setChosen(new Set()); setCursor(0) }
      approval.current = result; setReady(result)
      setNotice(t('{0} · {1} {2} · Tab Inspect exact index content · Y Apply', t(result.selection), t(result.action), result.path))
    } catch (error) {
      if (ownsRequest(controller)) setNotice(controller.signal.aborted ? 'Preview interrupted. Press F to build a new file preview.' : String(error))
    } finally { finish(controller) }
  }
  useLayoutEffect(() => {
    alive.current = true
    setBase(undefined); setReady(undefined); setBusy(false)
    setNotice('Press F to build a new file preview.')
    void preview({ kind: 'file' })
    return () => {
      alive.current = false; approval.current = undefined
      pending.current?.abort(); pending.current = undefined
    }
  }, [port, entry])
  useLayoutEffect(() => {
    // Revoke a pending request on a committed loss of input, even if the
    // modal resumes before the Git operation reaches its next consent check.
    if (!ownsInput()) pending.current?.abort()
  })
  const apply = async () => {
    if (!ready || approval.current !== ready) return
    const controller = begin()
    if (!controller) return
    approval.current = undefined
    setNotice(t('Revalidating and acquiring the real index lock…'))
    try {
      const stillOwned = () => ownsRequest(controller) && !controller.signal.aborted && ownsInput()
      const result = await port.apply(ready.token, controller.signal, stillOwned)
      if (!ownsRequest(controller)) return
      if (result.kind === 'applied') {
        if (ownsInput()) onApplied()
        else setNotice('Index updated. Refresh live Changes before retrying.')
      } else setNotice(result.notice)
    } catch (error) {
      if (ownsRequest(controller)) setNotice(`Index update not acknowledged: ${String(error)}. Refresh before retrying.`)
    } finally { finish(controller) }
  }
  const close = () => {
    if (!ownsInput()) return
    if (pending.current) {
      pending.current.abort()
      setNotice(t('Cancellation requested. Waiting for the operation outcome…'))
      return
    }
    alive.current = false; approval.current = undefined
    onClose()
  }
  const beforeAfter = view !== 'operations' && ready ? textLines(view === 'before' ? ready.staged : ready.nextStaged, t) : []
  useKeyboard(event => {
    if (!ownsInput() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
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
        approval.current = undefined; setNotice(t('Line selection changed. Enter Preview selected lines, then Y Apply.'))
      } else if ((key === 'enter' || key === 'return') && base && chosen.size) {
        void preview({ kind: 'lines', version: base.version, lineIds: [...chosen] })
      } else return
    } else return
    event.preventDefault()
  })
  const start = Math.max(0, Math.min(cursor - Math.floor(page / 2), lines.length - page))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text fg={theme.primary} wrapMode="none">{fit(t('Index only · {0} · worktree is never written', entry.path))}</text>
    <text fg={theme.muted} wrapMode="none">{fit(t(busy ? 'Esc Cancel request' : 'F File · H Hunk · Space Mark edit · Enter Preview · Tab Contents · Y Apply · Esc Back'))}</text>
    <text fg={theme.warning} wrapMode="none">{fit(notice)}</text>
    {!!base?.capabilities.precisionReason && <text fg={theme.muted} wrapMode="none">{fit(base.capabilities.precisionReason)}</text>}
    {view === 'operations' ? lines.slice(start, start + page).map(({ hunk, line }, i) =>
      <text key={line.id} fg={i + start === cursor ? theme.primary : line.kind === 'add' ? theme.success : theme.error} wrapMode="none">{fit(`${i + start === cursor ? marker : ' '} ${chosen.has(line.id) ? '[x]' : '[ ]'} ${hunk.id} ${line.kind === 'add' ? '+' : '-'}${line.line} ${line.text}`)}</text>,
    ) : <>
      <text fg={theme.primary}>{t(view === 'before' ? 'Current index' : 'Proposed index')}{separator}{offset + 1}/{beforeAfter.length}</text>
      {beforeAfter.slice(offset, offset + page - 1).map((line, i) => <text key={i} wrapMode="none">{fit(`${offset + i + 1} ${line}`)}</text>)}
    </>}
    {ready && approval.current === ready && !busy && <Button focusable={false} isInputActive={ownsInput} onClick={() => { void apply() }}><text>{t('Apply exact index preview · Y')}</text></Button>}
  </box>
}
