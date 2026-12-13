import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { OutputDocument } from '../../utils/output-document'
import {
  createReviewExport, filterReviewNotes, MAX_WORKSPACE_REVIEW_MESSAGE_BYTES, MAX_WORKSPACE_REVIEW_REPLIES,
  reanchorReviewNote, reviewLiveStatus, reviewSide, type WorkspaceReviewCapture, type WorkspaceReviewExportFormat,
  type WorkspaceReviewFilter, type WorkspaceReviewNote, type WorkspaceReviewPort,
} from '../../workspace/workspace-review'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'

function clean(value: string) {
  return cleanActivityText(value).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
}

export function WorkspaceReviewInput({ title, placeholder, initial = '', active, onSubmit, onClose }: {
  title: string; placeholder: string; initial?: string; active(): boolean
  onSubmit(text: string): void | Promise<void>; onClose(): void
}) {
  const theme = useTheme()
  const { t } = useWorkspaceChrome()
  const [input, setInput] = useState({ text: initial, cursorPosition: initial.length, lastEditDueToNav: false })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false), alive = useRef(true), value = useRef(initial)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const submit = async () => {
    if (!active() || pending.current || !value.current.trim()) return
    pending.current = true; setBusy(true); setError('')
    try { await onSubmit(value.current.trim()) }
    catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)) }
    finally { pending.current = false; if (alive.current) setBusy(false) }
  }
  const close = () => { if (active() && !pending.current) onClose() }
  const enabled = () => active() && !pending.current
  const change = (next: typeof input) => {
    if (!enabled() || Buffer.byteLength(next.text) > MAX_WORKSPACE_REVIEW_MESSAGE_BYTES) return
    value.current = next.text; setInput(next)
  }
  return <box paddingLeft={1} paddingRight={1} flexDirection="column" width="100%" height="100%" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{clean(title)}</text>
    <text wrapMode="none" fg={theme.muted}>{t('Enter Confirm · Esc Back')}</text>
    <MultilineInput value={input.text} cursorPosition={input.cursorPosition} onChange={change}
      onPaste={createTextPasteHandler(input.text, input.cursorPosition, change)} onSubmit={submit} onKeyIntercept={key => {
      if (key.name === 'escape') { close(); return true }
      return false
    }} focused={active() && !busy} isInputActive={enabled} minHeight={1} maxHeight={4} placeholder={t(placeholder)} />
    {busy && <text fg={theme.muted}>{t('Working…')}</text>}
    {!!error && <text fg={theme.warning}>{clean(error)}</text>}
    <Button focusable={false} onClick={close}><text>{t('Back')}</text></Button>
  </box>
}

export function WorkspaceReviewNotes({ store, width, height, revision, currentCapture, active, onAttach, onClose, onInspectExport, onInspectRuns }: {
  store: WorkspaceReviewPort; width: number; height: number
  /** Return undefined when there is no unambiguous live revision for the note. */
  revision(note: WorkspaceReviewNote): string | undefined
  /** Optional already-loaded capture of the same review scope. Never read on demand. */
  currentCapture?: WorkspaceReviewCapture
  active(): boolean; onAttach(note: WorkspaceReviewNote): void; onClose(): void
  onInspectExport?: (document: OutputDocument) => void
  onInspectRuns?: (note: WorkspaceReviewNote) => Promise<void>
}) {
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const [notes, setNotes] = useState<WorkspaceReviewNote[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [filter, setFilter] = useState<WorkspaceReviewFilter>('unresolved')
  const [loaded, setLoaded] = useState(false)
  const [message, setMessage] = useState(t('Loading retained notes…'))
  const [inspectingId, setInspectingId] = useState<string>()
  const [offset, setOffset] = useState(0)
  const [replying, setReplying] = useState<WorkspaceReviewNote>()
  const replyId = useRef<string | undefined>(undefined)
  const confirm = useRef<string | undefined>(undefined)
  const busy = useRef(false), epoch = useRef(0)
  const visible = filterReviewNotes(notes, filter)
  const index = Math.max(0, visible.findIndex(note => note.id === selectedId))
  const current = visible[index]
  const inspecting = current !== undefined && inspectingId === current.id
  const detail = inspecting ? [
    ...current.message.split('\n'), t(current.overview ? 'Retained review inventory:' : 'Retained patch excerpt:'), ...current.patch.split('\n'),
    ...(current.replies ?? []).flatMap((reply, i) => [t('Reply {0}:', i + 1), ...reply.message.split('\n')]),
  ] : []
  const view = (note: WorkspaceReviewNote) => {
    const live = revision(note)
    return {
      status: reviewLiveStatus(note, live),
      candidate: currentCapture && currentCapture.revision === live ? reanchorReviewNote(note, currentCapture) : undefined,
    }
  }
  const detailView = inspecting ? view(current) : undefined
  const mapped = detailView?.candidate
  const heightLimit = Math.max(1, height - (inspecting ? 6 : 4) - Number(!!message) - (mapped ? 2 : 0))
  function work<T>(operation: () => Promise<T>, complete: (value: T) => void) {
    if (busy.current) return
    busy.current = true
    const generation = epoch.current
    void Promise.resolve().then(operation).then(result => {
      if (generation === epoch.current) complete(result)
    }, error => { if (generation === epoch.current) setMessage(String(error)) }).finally(() => {
      if (generation === epoch.current) busy.current = false
    })
  }
  const refresh = () => work(() => store.list(), items => { setNotes(items); setLoaded(true); setMessage('') })
  useEffect(() => {
    busy.current = false; confirm.current = undefined; replyId.current = undefined
    setNotes([]); setSelectedId(undefined); setInspectingId(undefined); setReplying(undefined)
    setLoaded(false); setMessage(t('Loading retained notes…'))
    refresh()
    return () => { epoch.current++ }
  }, [store])
  const fit = (value: string) => sliceTextCells(clean(value), 0, Math.max(1, width - 3))
  const update = (updated: WorkspaceReviewNote) => setNotes(items => items.map(item => item.id === updated.id ? updated : item))
  const attach = () => { if (!busy.current && current && !current.resolved) onAttach(current) }
  const resolve = () => {
    if (busy.current || !current || current.resolved) return
    if (confirm.current !== current.id) {
      confirm.current = current.id; setMessage(t('Press X again to mark this exact note resolved.')); return
    }
    confirm.current = undefined
    work(() => store.resolve(current.id), updated => {
      update(updated)
      if (filter === 'unresolved') { setInspectingId(undefined); setOffset(0) }
      setMessage(t('Review note resolved. No prompt or Git command was run.'))
    })
  }
  const beginReply = () => {
    if (busy.current || !store.reply || !current) return
    if ((current.replies?.length ?? 0) >= MAX_WORKSPACE_REVIEW_REPLIES) { setMessage('Review reply limit reached.'); return }
    replyId.current = current.id; setReplying(current); setMessage('')
  }
  const closeReply = () => { replyId.current = undefined; setReplying(undefined) }
  const exportNotes = (format: WorkspaceReviewExportFormat) => {
    if (busy.current || !loaded || !onInspectExport) return
    try { onInspectExport(createReviewExport(notes, revision, format, filter, currentCapture)) }
    catch (error) { setMessage(String(error)) }
  }
  useKeyboard(event => {
    if (!active() || replyId.current !== undefined || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name !== 'x' && confirm.current !== undefined) { confirm.current = undefined; setMessage('') }
    if (event.name === 'escape') { if (inspecting) setInspectingId(undefined); else onClose() }
    else if (event.name === 'up' || event.name === 'down') {
      const delta = event.name === 'up' ? -1 : 1
      if (inspecting) setOffset(i => Math.max(0, Math.min(detail.length - heightLimit, i + delta)))
      else setSelectedId(visible[Math.max(0, Math.min(visible.length - 1, index + delta))]?.id)
    } else if ((event.name === 'return' || event.name === 'enter') && current) { setInspectingId(inspecting ? undefined : current.id); setOffset(0) }
    else if (event.name === 'a') attach()
    else if (event.name === 'x') resolve()
    else if (event.name === 'r') refresh()
    else if (event.name === 'f') {
      setFilter(value => value === 'unresolved' ? 'all' : 'unresolved')
      setSelectedId(current?.id); setInspectingId(undefined); setOffset(0)
    } else if (event.name === 'p' && store.reply) beginReply()
    else if (event.name === 'm' && onInspectExport) exportNotes('markdown')
    else if (event.name === 'l' && onInspectRuns && current) work(() => onInspectRuns(current), () => {})
    else if (event.name === 'j' && onInspectExport) exportNotes('json')
    else return
    event.preventDefault()
  })
  if (replying && store.reply) return <WorkspaceReviewInput title={t('Reply to review note · {0}', replying.path)} placeholder="Add a private reply"
    active={() => active() && replyId.current === replying.id} onClose={closeReply} onSubmit={async text => {
      const generation = epoch.current
      const updated = await store.reply!(replying.id, text)
      if (generation === epoch.current && replyId.current === replying.id) { update(updated); closeReply() }
    }} />
  const start = Math.max(0, Math.min(index - Math.floor(heightLimit / 2), visible.length - heightLimit))
  const detailStart = Math.max(0, Math.min(detail.length - heightLimit, offset))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{fit(`${t('Review notes')}${separator}${t(filter === 'unresolved' ? 'Unresolved' : 'All')} (${visible.length})`)}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(t('↑↓ Select · Enter Inspect · A Attach · X Resolve · Esc Back'))}</text>
    <text wrapMode="none" fg={theme.muted}>{fit(['F Filter', ...(store.reply ? ['P Reply'] : []), ...(onInspectRuns ? ['L Run evidence'] : []), ...(onInspectExport ? ['M Export MD', 'J Export JSON'] : []), 'R Refresh'].map(label => t(label)).join(separator))}</text>
    {!!message && <text wrapMode="none" fg={theme.warning}>{fit(message)}</text>}
    {!visible.length && loaded && <text wrapMode="none" fg={theme.muted}>{fit(t(filter === 'unresolved' ? 'No unresolved review notes.' : 'No review notes yet.'))}</text>}
    {inspecting ? <>
      <text wrapMode="none" fg={theme.primary}>{fit([current.path, ...(current.resolved ? [t('resolved')] : []), t(detailView?.status ?? 'unknown'), t(reviewSide(current.patch)), current.revision].join(separator))}</text>
      <text wrapMode="none" fg={theme.muted}>{fit(current.overview ? t('Review-wide snapshot · all captured paths') : t('Captured diff lines {0}–{1} · old {2} · new {3}', current.startLine, current.endLine, current.oldLine ?? t('—'), current.newLine ?? t('—')))}</text>
      {mapped && <>
        <text wrapMode="none" fg={theme.primary}>{fit(t('Mapped candidate · diff lines {0}–{1} · old {2} · new {3}', mapped.startLine, mapped.endLine, mapped.oldLine ?? t('—'), mapped.newLine ?? t('—')))}</text>
        <text wrapMode="none" fg={theme.muted}>{fit(t('Live revision: {0}', mapped.revision))}</text>
      </>}
      {detail.slice(detailStart, detailStart + heightLimit).map((line, i) => <text key={detailStart + i} wrapMode="none">{fit(line)}</text>)}
    </> : visible.slice(start, start + heightLimit).map((note, i) => {
      const { status, candidate } = view(note)
      const selected = start + i === index
      return <text key={note.id} wrapMode="none" fg={selected ? theme.primary : theme.foreground}>{fit(`${selected ? marker : ' '} ${note.resolved ? t('resolved') + separator : ''}${t(status)}${candidate ? separator + t('mapped') : ''}${separator}${note.path}:${note.newLine ?? note.oldLine ?? note.startLine}${separator}${note.replies?.length ? `[${note.replies.length}] ` : ''}${note.message}`)}</text>
    })}
  </box>
}
