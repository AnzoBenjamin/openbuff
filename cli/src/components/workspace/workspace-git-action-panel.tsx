import { useKeyboard } from '@opentui/react'
import React, { useEffect, useMemo, useRef, useState } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { WorkspaceReviewInput } from './workspace-review-panel'

export type GitActionPreview = {
  kind: 'ready'
  token: string
  facts: readonly string[]
  documents: readonly { label: string; text: string }[]
} | { kind: 'unavailable'; notice: string }

export type GitActionResult = { kind: 'applied' | 'refused' | 'uncertain'; notice: string }

interface ActionPanelProps {
  title: string
  action: string
  confirmLabel: string
  width: number
  height: number
  suspended?: boolean
  active(): boolean
  requiresMessage?: boolean
  preview(signal: AbortSignal): Promise<GitActionPreview>
  apply(token: string, message: string, signal: AbortSignal, active: () => boolean): Promise<GitActionResult>
  onApplied(notice: string): void
  onClose(): void
}

const clean = (line: string) => cleanActivityText(line.replace(/\r/g, '␍').replace(/\t/g, '→ '))
  .replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
const detail = (cause: unknown) => cause instanceof Error ? cause.message : String(cause)
// Preview content must not run terminal controls or make unexpected bytes disappear.
const reviewLine = (line: string) => line.replace(/\\|[\x00-\x1f\x7f-\x9f\p{Cf}]/gu, char => {
  if (char === '\\') return '\\\\'
  if (char === '\t') return '\\t'
  if (char === '\r') return '\\r'
  return `\\u{${char.codePointAt(0)!.toString(16)}}`
})

/** The browser's effect-only modal. Loading/refreshing previews never applies an effect. */
export function WorkspaceGitActionPanel(props: ActionPanelProps) {
  const { t, separator } = useWorkspaceChrome()
  const theme = useTheme()
  const live = useRef(props)
  live.current = props
  const alive = useRef(false)
  const pending = useRef<AbortController | undefined>(undefined)
  const ready = useRef<Extract<GitActionPreview, { kind: 'ready' }> | undefined>(undefined)
  const messageValue = useRef('')
  const editingMessage = useRef(false)
  const [capture, setCapture] = useState(ready.current)
  const [message, setMessage] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState<'preview' | 'apply'>()
  const [notice, setNotice] = useState(t('Preparing a read-only preview…'))
  const [documentIndex, setDocumentIndex] = useState(0)
  const [top, setTop] = useState(0)
  const [left, setLeft] = useState(0)
  const [currentOutcome, setCurrentOutcome] = useState<GitActionResult['kind']>()
  const [terminalOutcome, setTerminalOutcome] = useState(false)
  const terminal = useRef(false)
  const page = Math.max(1, props.height - 11)
  const document = capture?.documents[documentIndex]
  const lines = useMemo(() => document ? document.text.split('\n') : [], [document])
  const fit = (value: string, cells = props.width - 2) => sliceTextCells(clean(value), 0, Math.max(1, cells))

  const begin = (operation: 'preview' | 'apply') => {
    if (!alive.current || !live.current.active() || pending.current || terminal.current) return undefined
    const controller = new AbortController()
    pending.current = controller
    setBusy(operation)
    return controller
  }
  const finish = (controller: AbortController) => {
    if (pending.current !== controller) return
    pending.current = undefined
    if (alive.current) setBusy(undefined)
  }
  async function refresh() {
    const controller = begin('preview')
    if (!controller) return
    ready.current = undefined; setCapture(undefined); setCurrentOutcome(undefined)
    setNotice(t('Preparing a read-only preview…'))
    setDocumentIndex(0); setTop(0); setLeft(0)
    try {
      const result = await live.current.preview(controller.signal)
      if (!alive.current || pending.current !== controller) return
      if (controller.signal.aborted || !live.current.active()) { setNotice('Preview interrupted. Press R to review again.'); return }
      if (result.kind !== 'ready') { setNotice(result.notice); return }
      ready.current = result; setCapture(result)
      setNotice(t(live.current.requiresMessage ? 'Review all staged changes. M sets a message; Y confirms the exact commit.' : 'Review the exact change before confirming.'))
    } catch (error) {
      if (alive.current && pending.current === controller) setNotice(controller.signal.aborted ? 'Preview interrupted. Press R to review again.' : detail(error))
    } finally { finish(controller) }
  }
  useEffect(() => {
    alive.current = true
    void refresh()
    return () => { alive.current = false; pending.current?.abort(); pending.current = undefined; ready.current = undefined }
  }, [])
  useEffect(() => { if (props.suspended) pending.current?.abort() }, [props.suspended])

  const showMessage = (open: boolean) => { editingMessage.current = open; setEditing(open) }
  async function confirm() {
    const review = ready.current
    const text = messageValue.current
    if (!review || editingMessage.current) return
    if (live.current.requiresMessage && !text.trim()) { setNotice('Set a commit message with M first.'); return }
    const controller = begin('apply')
    if (!controller) return
    ready.current = undefined // one consumption, even if confirmation or publication fails
    setNotice(t('Revalidating before {0}…', t(live.current.action.toLowerCase())))
    let result: GitActionResult
    try {
      const stillOwned = () => alive.current && pending.current === controller && !controller.signal.aborted && live.current.active()
      result = await live.current.apply(review.token, text, controller.signal, stillOwned)
    } catch (cause) {
      result = { kind: 'uncertain', notice: `Outcome not acknowledged: ${detail(cause)}. Inspect live Changes before starting another action.` }
    } finally { finish(controller) }
    if (!alive.current) return
    setCurrentOutcome(result.kind); setNotice(result.notice)
    if (result.kind !== 'refused') { terminal.current = true; setTerminalOutcome(true) }
    if (result.kind === 'applied') live.current.onApplied(result.notice)
  }
  const close = () => {
    if (!live.current.active()) return
    if (pending.current) { pending.current.abort(); setNotice(t('Cancellation requested. Waiting for the operation outcome…')); return }
    live.current.onClose()
  }
  useKeyboard(event => {
    if (event.defaultPrevented || !live.current.active() || editingMessage.current || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape') close()
    else if (pending.current) return
    else if (event.name === 'r' && !terminal.current) void refresh()
    else if (event.name === 'm' && props.requiresMessage && !!ready.current) showMessage(true)
    else if (event.name === 'y') void confirm()
    else if (event.name === 'tab' && capture?.documents.length) {
      setDocumentIndex(index => (index + 1) % capture.documents.length); setTop(0); setLeft(0)
    } else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name)) {
      const step = (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? page : 1)
      setTop(value => Math.max(0, Math.min(Math.max(0, lines.length - page), value + step)))
    } else if (event.name === 'left' || event.name === 'right') {
      const direction = event.name === 'left' ? -1 : 1
      setLeft(value => Math.max(0, Math.min(512 * 1024, value + direction * Math.max(1, props.width - 8))))
    } else return
    event.preventDefault()
  })

  if (editing) return <WorkspaceReviewInput title={t('Commit message (press Enter to keep; this does not commit)')} initial={message}
    placeholder="Summarize the staged changes…" active={() => live.current.active() && editingMessage.current}
    onSubmit={value => { messageValue.current = value; setMessage(value); showMessage(false) }} onClose={() => showMessage(false)} />
  return <box width="100%" height="100%" paddingLeft={1} paddingRight={1} flexDirection="column" backgroundColor={theme.surface}>
    <text fg={theme.primary} wrapMode="none">{fit(t(props.title))}</text>
    <text fg={theme.muted} wrapMode="none">{fit(t(busy ? 'Esc Cancel request' : 'Tab View · ↑↓ Pg Up/Down · ←→ horizontal · Esc Back'))}</text>
    {capture?.facts.slice(0, 4).map((fact, index) => <text key={index} wrapMode="none" fg={theme.muted}>{fit(fact)}</text>)}
    <text fg={currentOutcome === 'applied' ? theme.success : theme.warning} wrapMode="word">{clean(notice)}</text>
    {props.requiresMessage && <text wrapMode="none">{fit(t('Message: {0}', message || t('(not set)')))}</text>}
    {document && <>
      <text fg={theme.primary} wrapMode="none">{fit(t('{0} · {1}–{2} / {3}', t(document.label), top + 1, Math.min(top + page, lines.length), lines.length) + (left ? separator + t('column {0}', left + 1) : ''))}</text>
      <box minHeight={0} flexShrink={1} overflow="hidden" flexDirection="column">
        {lines.slice(top, top + page).map((line, i) => <text key={i + top} wrapMode="none">{sliceTextCells(reviewLine(line), left, Math.max(1, props.width - 2))}</text>)}
      </box>
    </>}
    {!terminalOutcome && !busy && ready.current && <box flexShrink={0} flexDirection="row" gap={1}>
      {props.requiresMessage && <Button focusable={false} onClick={() => { if (live.current.active() && !pending.current && ready.current) showMessage(true) }}><text fg={theme.link}>{t('M Message')}</text></Button>}
      {(!props.requiresMessage || !!message) && <Button focusable={false} onClick={() => { void confirm() }}><text fg={theme.warning}>{t(props.confirmLabel)}{separator}Y</text></Button>}
    </box>}
    {!terminalOutcome && !busy && !ready.current && <text fg={theme.muted}>{t('R New preview · Esc Back')}</text>}
  </box>
}
