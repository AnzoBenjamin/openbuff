import { useKeyboard } from '@opentui/react'
import React, { useRef, useState } from 'react'

import { MultilineInput } from './multiline-input'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { WorkspaceWorkerView } from '@openbuff/sdk'
import type { InputValue } from '../types/store'

type Grant = { id: string; roster: readonly string[]; mode: 'read-only' | 'write'; capUsdMicros: number; maxConcurrent: number; expiresAt: number; paused?: boolean; revokedAt?: number }
type GrantInput = { agentId: string; mode: Grant['mode']; capUsdMicros: number; maxConcurrent: number; ttlMinutes: number }
type DelegateInput = { grantId: string; agentId: string; budgetUsdMicros: number; prompt: string; retrySessionId?: string }
export type ManagedWorkersScreenProps = {
  available: boolean
  agentIds: readonly string[]
  grants: readonly Grant[]
  workers: readonly WorkspaceWorkerView[]
  onClose(): void
  onGrant(input: GrantInput): string
  onDelegate(input: DelegateInput): string
  onCancel(sessionId: string): string
  onSteer(sessionId: string, text: string): string
  onGrantControl(grantId: string, action: 'pause' | 'resume' | 'revoke'): string
}

type Modal = { kind: 'inspect'; id: string } | { kind: 'grant' } | { kind: 'steer'; id: string } |
  { kind: 'delegate'; grantId: string; retry?: string; agentId: string } |
  { kind: 'confirm'; label: string; run: (p: ManagedWorkersScreenProps) => string }
const grantOpen = (grant?: Grant) => !!grant && !grant.paused && grant.revokedAt === undefined && grant.expiresAt > Date.now()
const canRetry = (worker?: WorkspaceWorkerView) => !!worker && (worker.phase === 'released' || (worker.phase === 'settled' && !!worker.terminal))
const defaultInput = (text = '') => ({ text, cursorPosition: text.length, lastEditDueToNav: false })
const workerLive = (w?: WorkspaceWorkerView) => w?.live === true && !w.stopping
const missing = 'The exact target is no longer available.'

export function ManagedWorkersScreen(props: ManagedWorkersScreenProps) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const columns = Math.max(10, terminalWidth - 2)
  const [tab, setTab] = useState<'workers' | 'grants'>('workers')
  const tabRef = useRef(tab)
  const workerId = useRef<string | undefined>(undefined)
  const grantId = useRef<string | undefined>(undefined)
  const [, update] = useState(0)
  const [modal, setModalState] = useState<Modal>()
  const modalRef = useRef<Modal | undefined>(undefined)
  const [notice, setNotice] = useState('')
  const [input, setInput] = useState<InputValue>(defaultInput())
  const selectModal = (value?: Modal, draft = '') => {
    modalRef.current = value
    setModalState(value)
    setInput(defaultInput(draft))
  }
  const selectedWorker = () => workerId.current === undefined ? props.workers[0] : props.workers.find(({ sessionId }) => sessionId === workerId.current)
  const selectedGrant = () => grantId.current === undefined ? props.grants[0] : props.grants.find(({ id }) => id === grantId.current)
  const adjust = (direction: number) => {
    const ref = tabRef.current === 'workers' ? workerId : grantId
    const ids = tabRef.current === 'workers' ? props.workers.map(({ sessionId }) => sessionId) : props.grants.map(({ id }) => id)
    const at = ref.current === undefined ? 0 : ids.indexOf(ref.current)
    ref.current = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + direction))] ?? ref.current
    update((n) => n + 1)
  }
  const confirm = (label: string, run: (p: ManagedWorkersScreenProps) => string) => selectModal({ kind: 'confirm', label, run })
  const submit = (latest?: InputValue) => {
    const value = (latest ?? input).text.trim()
    if (!props.available || !modal || modal !== modalRef.current) return
    if (modal.kind === 'grant') {
      const [agentId, mode, cap, concurrent, ttl, extra] = value.split(/\s+/)
      if (extra || !props.agentIds.includes(agentId ?? '') || (mode !== 'read-only' && mode !== 'write') ||
          ![cap, concurrent, ttl].every((part) => /^\d+$/.test(part ?? '')) ||
          Number(cap) < 1 || Number(cap) > 1e12 || Number(concurrent) < 1 || Number(concurrent) > 8 || Number(ttl) < 1 || Number(ttl) > 480) {
        setNotice('Use: agent read-only|write USD-micros concurrency minutes'); return
      }
      confirm('Grant access?', (p) => p.agentIds.includes(agentId!) ? p.onGrant({ agentId: agentId!, mode, capUsdMicros: Number(cap), maxConcurrent: Number(concurrent), ttlMinutes: Number(ttl) }) : missing)
    } else if (modal.kind === 'steer') {
      if (workerLive(props.workers.find(({ sessionId }) => sessionId === modal.id)) && value && value.length <= 4096) {
        setNotice(props.onSteer(modal.id, value)); selectModal()
      } else setNotice(missing)
    } else if (modal.kind === 'delegate') {
      const { grantId, agentId, retry } = modal
      const grant = props.grants.find(({ id }) => id === grantId)
      if (!grantOpen(grant) || (retry && !canRetry(props.workers.find(({ sessionId }) => sessionId === retry)))) { setNotice(missing); return }
      const match = /^(\d+)\s*:\s*([\s\S]+)$/.exec(value)
      const budgetUsdMicros = match ? Number(match[1]) : Math.min(100_000, grant!.capUsdMicros)
      const prompt = match?.[2] ?? value
      if (!prompt.trim() || prompt.length > 4096 || budgetUsdMicros < 1 || budgetUsdMicros > grant!.capUsdMicros) { setNotice('Give an eligible budget and a task (up to 4096 characters).'); return }
      confirm(retry ? 'Reassign worker?' : 'Delegate and start worker?', (p) => {
        const latest = p.grants.find(({ id }) => id === grantId)
        if (!grantOpen(latest) || !latest?.roster.includes(agentId) || (retry && !canRetry(p.workers.find(({ sessionId }) => sessionId === retry)))) return missing
        return p.onDelegate({ grantId, agentId, budgetUsdMicros, prompt, ...(retry && { retrySessionId: retry }) })
      })
    }
  }
  useKeyboard((event) => {
    if (event.defaultPrevented || event.ctrl || event.meta || event.option) return
    const current = modalRef.current
    const key = event.name
    if (current?.kind === 'grant' || current?.kind === 'delegate' || current?.kind === 'steer') return
    if (key === 'escape') { if (current) selectModal(); else props.onClose() }
    else if (current?.kind === 'confirm') {
      if (key !== 'y' || modal !== current) return
      selectModal()
      setNotice(props.available ? current.run(props) : missing)
    } else if (current?.kind === 'inspect') return
    else if (key === 'tab') { tabRef.current = tabRef.current === 'workers' ? 'grants' : 'workers'; setTab(tabRef.current) }
    else if (key === 'up' || key === 'down') adjust(key === 'up' ? -1 : 1)
    else if ((key === 'i' || key === 'return') && selectedWorker() && tabRef.current === 'workers') {
      workerId.current = selectedWorker()!.sessionId
      selectModal({ kind: 'inspect', id: workerId.current })
    } else if (props.available && key === 'g' && props.agentIds[0]) selectModal({ kind: 'grant' }, `${props.agentIds[0]} read-only 100000 1 15`)
    else if (props.available && key === 'd') {
      const grant = selectedGrant()
      if (grantOpen(grant)) selectModal({ kind: 'delegate', grantId: grant!.id, agentId: grant!.roster[0]! })
      else setNotice('Choose an active grant first.')
    } else if (props.available && tabRef.current === 'workers' && (key === 'x' || key === 's' || key === 'r')) {
      const worker = selectedWorker()
      if (worker) workerId.current = worker.sessionId
      if ((key === 'x' || key === 's') && workerLive(worker)) {
        const id = worker!.sessionId
        if (key === 'x') confirm('Cancel worker?', (p) => workerLive(p.workers.find(({ sessionId }) => sessionId === id)) ? p.onCancel(id) : missing)
        else selectModal({ kind: 'steer', id })
      } else if (key === 'r' && canRetry(worker)) {
        const row = worker!
        selectModal({ kind: 'delegate', grantId: row.grantId, agentId: row.agentId, retry: row.sessionId })
      } else setNotice('An exact live worker or confirmed terminal receipt is required.')
    } else if (props.available && tabRef.current === 'grants' && ['p','u','v'].includes(key)) {
      const grant = selectedGrant()
      if (!grant || grant.revokedAt !== undefined) { setNotice(missing); return }
      grantId.current = grant.id
      const id = grant.id
      if (key === 'v') confirm('Revoke grant?', (p) => p.grants.some((row) => row.id === id && row.revokedAt === undefined) ? p.onGrantControl(id, 'revoke') : missing)
      else setNotice(props.onGrantControl(id, key === 'p' ? 'pause' : 'resume'))
    } else return
    event.preventDefault()
  })
  const line = (text: string, active = false, key?: string) => <text key={key} fg={active ? theme.primary : theme.foreground} wrapMode="none">
    {sliceTextCells(cleanActivityText(text).replace(/\s+/g, ' '), 0, columns)}
  </text>
  const inspected = modal?.kind === 'inspect' ? props.workers.find(({ sessionId }) => sessionId === modal.id) : undefined
  const form = modal?.kind === 'grant' || modal?.kind === 'delegate' || modal?.kind === 'steer'
  const rows = tab === 'workers' ? props.workers.map((w) => ({ id: w.sessionId, label: `${w.phase}${w.stopping ? ' · stopping' : ''} · ${w.agentId} · ${w.sessionId}`, selected: selectedWorker()?.sessionId === w.sessionId }))
    : props.grants.map((g) => ({ id: g.id, label: `${g.revokedAt !== undefined ? 'revoked' : g.paused ? 'paused' : grantOpen(g) ? 'active' : 'expired'} · ${g.mode} · ${g.roster.join(', ')} · ${g.capUsdMicros} µUSD`, selected: selectedGrant()?.id === g.id }))
  const page = Math.max(1, terminalHeight - 7)
  const start = Math.max(0, Math.min(rows.length - page, rows.findIndex((row) => row.selected) - 1))
  return <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.surface}>
    {line('Managed workers · exact local Lead', true)}
    {line('Tab Workers / Grants · G Grant · D Delegate')}
    {line(tab === 'workers' ? '↑↓ select · I Inspect · X Cancel · S Steer · R Reassign' : '↑↓ select · P Pause · U Resume · V Revoke')}
    {!props.available && line('No authenticated local Lead or the worker host is unavailable.')}
    {modal?.kind === 'inspect' ? (inspected ? <>
      {line(`Session ${inspected.sessionId} · ${inspected.phase}`)}{line(`Run ${inspected.runId}`)}
      <text fg={theme.foreground} wrapMode="char">{cleanActivityText((inspected.output || inspected.terminal?.summary || 'No output captured.').slice(-4096))}</text>
    </> : line(missing)) : form ? <>
      {line(modal.kind === 'grant' ? 'agent mode USD-micros concurrency minutes' : modal.kind === 'steer' ? 'Guidance for the captured worker' : 'Task, or budget-in-micros: task')}
      <MultilineInput value={input.text} cursorPosition={input.cursorPosition} onChange={setInput} onSubmit={submit}
        onPaste={createTextPasteHandler(input.text, input.cursorPosition, setInput)} placeholder="Type here…"
        wrapWidth={columns} maxHeight={3} onKeyIntercept={(key) => {
          if (key.name !== 'escape' && !(key.ctrl && key.name === 'u')) return false
          key.preventDefault()
          if (key.name === 'escape') selectModal(); else setInput(defaultInput())
          return true
        }} />
    </> : <>
      {rows.slice(start, start + page).map((row) => line(`${row.selected ? '›' : ' '} ${row.label}`, row.selected, row.id))}
      {modal?.kind === 'confirm' && line(`${modal.label} Y confirm · Esc back`, true)}
    </>}
    {notice && line(notice, true)}
  </box>
}
