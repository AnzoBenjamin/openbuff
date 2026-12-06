import { useKeyboard } from '@opentui/react'
import React, { useEffect, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { createTextPasteHandler } from '../../utils/strings'
import { sliceTextCells } from '../../utils/text-boundaries'
import type { WorkspaceReviewNote, WorkspaceReviewPort } from '../../workspace/workspace-review'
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
    if (!enabled() || Buffer.byteLength(next.text) > 2048) return
    value.current = next.text; setInput(next)
  }
  return <box paddingLeft={1} paddingRight={1} flexDirection="column" width="100%" height="100%" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>{clean(title)}</text>
    <text wrapMode="none" fg={theme.muted}>Enter Confirm · Esc Back</text>
    <MultilineInput value={input.text} cursorPosition={input.cursorPosition} onChange={change}
      onPaste={createTextPasteHandler(input.text, input.cursorPosition, change)} onSubmit={submit} onKeyIntercept={key => {
      if (key.name === 'escape') { close(); return true }
      return false
    }} focused={active() && !busy} isInputActive={enabled} minHeight={1} maxHeight={4} placeholder={placeholder} />
    {busy && <text fg={theme.muted}>Working…</text>}
    {!!error && <text fg={theme.warning}>{clean(error)}</text>}
    <Button focusable={false} onClick={close}><text>Back</text></Button>
  </box>
}

export function WorkspaceReviewNotes({ store, width, height, revision, active, onAttach, onClose }: {
  store: WorkspaceReviewPort; width: number; height: number; revision(note: WorkspaceReviewNote): string | undefined
  active(): boolean; onAttach(note: WorkspaceReviewNote): void; onClose(): void
}) {
  const theme = useTheme()
  const [notes, setNotes] = useState<WorkspaceReviewNote[]>([])
  const [index, setIndex] = useState(0)
  const [message, setMessage] = useState('Loading retained notes…')
  const [inspecting, setInspecting] = useState(false)
  const [offset, setOffset] = useState(0)
  const [confirm, setConfirm] = useState<string>()
  const busy = useRef(false), alive = useRef(true)
  const current = notes[index]
  const heightLimit = Math.max(1, height - 6)
  function refresh() {
    if (busy.current) return
    busy.current = true
    void store.list().then(items => {
      if (!alive.current) return
      setNotes(items); setIndex(i => Math.min(i, Math.max(0, items.length - 1)))
      setMessage(items.length ? '' : 'No review notes yet.')
    }, error => { if (alive.current) setMessage(String(error)) }).finally(() => { busy.current = false })
  }
  useEffect(() => { alive.current = true; refresh(); return () => { alive.current = false } }, [store])
  const fit = (value: string) => sliceTextCells(clean(value), 0, Math.max(1, width - 3))
  const status = (note: WorkspaceReviewNote) => {
    const currentRevision = revision(note)
    return currentRevision === undefined ? 'retained' : currentRevision === note.revision ? 'current' : 'outdated'
  }
  const attach = () => { if (active() && !busy.current && current && !current.resolved) onAttach(current) }
  const resolve = () => {
    if (!active() || busy.current || !current || current.resolved) return
    if (confirm !== current.id) { setConfirm(current.id); setMessage('Press X again to mark this exact note resolved.'); return }
    busy.current = true
    void store.resolve(current.id).then(updated => {
      if (!alive.current) return
      setNotes(items => items.map(item => item.id === updated.id ? updated : item))
      setMessage('Review note resolved. No prompt or Git command was run.')
    }, error => { if (alive.current) setMessage(String(error)) }).finally(() => { busy.current = false; if (alive.current) setConfirm(undefined) })
  }
  const close = () => { if (active()) onClose() }
  useKeyboard(event => {
    if (!active() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape') { if (inspecting) setInspecting(false); else close() }
    else if (event.name === 'up' || event.name === 'down') {
      const delta = event.name === 'up' ? -1 : 1
      if (inspecting) setOffset(i => Math.max(0, Math.min((current?.patch.split('\n').length ?? 1) - 1, i + delta)))
      else { setIndex(i => Math.max(0, Math.min(notes.length - 1, i + delta))); setConfirm(undefined) }
    } else if ((event.name === 'return' || event.name === 'enter') && current) { setInspecting(!inspecting); setOffset(0) }
    else if (event.name === 'a') attach()
    else if (event.name === 'x') resolve()
    else if (event.name === 'r') refresh()
    else return
    event.preventDefault()
  })
  const start = Math.max(0, Math.min(index - Math.floor(heightLimit / 2), notes.length - heightLimit))
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text wrapMode="none" fg={theme.primary}>Review notes · retained diff excerpts</text>
    <text wrapMode="none" fg={theme.muted}>{fit('↑↓ Select · Enter Inspect · A Add to composer · X Resolve · Esc Back')}</text>
    {!!message && <text wrapMode="none" fg={theme.warning}>{fit(message)}</text>}
    {inspecting && current ? <>
      <text wrapMode="none" fg={theme.primary}>{fit(`${current.path} · ${status(current)} · ${current.revision}`)}</text>
      <text wrapMode="none">{fit(current.message)}</text>
      {current.patch.split('\n').slice(offset, offset + heightLimit).map((line, i) => <text key={i} wrapMode="none">{fit(line)}</text>)}
    </> : notes.slice(start, start + heightLimit).map((note, i) => <text key={note.id} wrapMode="none" fg={start + i === index ? theme.primary : theme.foreground}>{fit(`${start + i === index ? '›' : ' '} ${note.resolved ? 'resolved' : status(note)} · ${note.path}:${note.newLine ?? note.oldLine ?? note.startLine} · ${note.message}`)}</text>)}
  </box>
}
