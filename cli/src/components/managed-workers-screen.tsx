import { useKeyboard } from '@opentui/react'
import React, { useRef, useState } from 'react'

import { MultilineInput } from './multiline-input'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { ScrollBoxRenderable } from '@opentui/core'
import type { WorkspaceWorkerView } from '@openbuff/sdk'
import type { InputValue } from '../types/store'
import type { ManagedWorktreeDecision, ManagedWorktreeOperator, ManagedWorktreeReceipt, ManagedWorktreeRow, ManagedWorktreeSelection } from '../utils/managed-workspace-workers'

type Grant = { id: string; roster: readonly string[]; mode: 'read-only' | 'write'; capUsdMicros: number; maxConcurrent: number; expiresAt: number; paused?: boolean; revokedAt?: number }
type GrantInput = { agentId: string; mode: Grant['mode']; capUsdMicros: number; maxConcurrent: number; ttlMinutes: number }
type DelegateInput = { grantId: string; agentId: string; budgetUsdMicros: number; prompt: string; retrySessionId?: string }
export type ManagedWorkersScreenProps = {
  available: boolean
  agentIds: readonly string[]
  grants: readonly Grant[]
  workers: readonly WorkspaceWorkerView[]
  worktrees?: ManagedWorktreeOperator
  onClose(): void
  onGrant(input: GrantInput): string
  onDelegate(input: DelegateInput): string
  onCancel(sessionId: string): string
  onSteer(sessionId: string, text: string): string
  onGrantControl(grantId: string, action: 'pause' | 'resume' | 'revoke'): string
}

type AllocationTarget = { operator: ManagedWorktreeOperator; id: string }
type Modal = { kind: 'inspect'; id: string } | { kind: 'grant' } | { kind: 'steer'; id: string } |
  { kind: 'allocate'; operator: ManagedWorktreeOperator } |
  { kind: 'receipt'; operator: ManagedWorktreeOperator; row: ManagedWorktreeRow; receipt?: ManagedWorktreeReceipt; reason?: string } |
  { kind: 'delegate'; grantId: string; retry?: string; agentId: string; allocation?: AllocationTarget } |
  { kind: 'confirm'; label: string; run: (p: ManagedWorkersScreenProps) => string; details?: readonly string[]; operator?: ManagedWorktreeOperator }
const grantOpen = (grant?: Grant) => !!grant && !grant.paused && grant.revokedAt === undefined && grant.expiresAt > Date.now()
const canRetry = (worker?: WorkspaceWorkerView) => !!worker && (worker.phase === 'released' || (worker.phase === 'settled' && !!worker.terminal))
const defaultInput = (text = '') => ({ text, cursorPosition: text.length, lastEditDueToNav: false })
const workerLive = (w?: WorkspaceWorkerView) => w?.live === true && !w.stopping
const missing = 'The exact target is no longer available.'
const manual = 'Use a manually prepared local worktree.'
// Preserve the displayed identity, including path whitespace, without rendering
// terminal or bidi control characters as part of the approval text.
const quoted = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
const exactSelection = ({ allocationId, receiptId }: ManagedWorktreeReceipt) => ({ allocationId, receiptId })
const worktreeBasis = ({ id, cwd, source }: ManagedWorktreeRow) => [
  `Allocation ${id}`, `Checkout ${quoted(cwd)}`, `Source ${quoted(source.cwd)}`, `Ref ${source.ref}`, `Detached base ${source.commit}`,
]
const evidenceLines = (receipt: ManagedWorktreeReceipt) => [
  `Receipt ${receipt.receiptId} · review credit: none`,
  ...receipt.jobs.map(({ sessionId, runId, outcome }) => `Worker ${sessionId}\nRun ${runId} · ${outcome}`),
  ...(receipt.changes.length ? receipt.changes.map(({ path, before, after }) =>
    `${quoted(path)}\n  ${before ? `${before.mode} ${before.oid}` : 'absent'} → ${after ? `${after.mode} ${after.oid}` : 'absent'}`) : ['No changes']),
]

export function ManagedWorkersScreen(props: ManagedWorkersScreenProps) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const columns = Math.max(10, terminalWidth - 2)
  const [tab, setTab] = useState<'workers' | 'grants' | 'worktrees'>('workers')
  const tabRef = useRef(tab)
  const workerId = useRef<string | undefined>(undefined)
  const grantId = useRef<string | undefined>(undefined)
  const worktreeId = useRef<string | undefined>(undefined)
  const [worktreeView, setWorktreeView] = useState<{ operator: ManagedWorktreeOperator; rows: ManagedWorktreeRow[] }>()
  const receiptChoices = useRef<{ operator: ManagedWorktreeOperator; receipts: ManagedWorktreeSelection[] } | undefined>(undefined)
  const detailScroll = useRef<ScrollBoxRenderable | null>(null)
  const operator = props.available ? props.worktrees : undefined
  const worktrees = worktreeView && worktreeView.operator === operator ? worktreeView.rows : []
  const choices = (owner: ManagedWorktreeOperator) => receiptChoices.current?.operator === owner ? receiptChoices.current.receipts : []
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
  const selectedWorktree = () => worktreeId.current === undefined ? worktrees[0] : worktrees.find(({ id }) => id === worktreeId.current)
  const adjust = (direction: number) => {
    const ref = tabRef.current === 'workers' ? workerId : tabRef.current === 'grants' ? grantId : worktreeId
    const ids = tabRef.current === 'workers' ? props.workers.map(({ sessionId }) => sessionId) :
      (tabRef.current === 'grants' ? props.grants : worktrees).map(({ id }) => id)
    const at = ref.current === undefined ? 0 : ids.indexOf(ref.current)
    ref.current = ids[at < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, at + direction))] ?? ref.current
    update((n) => n + 1)
  }
  const confirm = (label: string, run: (p: ManagedWorkersScreenProps) => string) => selectModal({ kind: 'confirm', label, run })
  const refreshWorktrees = (owner: ManagedWorktreeOperator) => {
    const result = owner.list()
    if (result.status === 'listed') setWorktreeView({ operator: owner, rows: result.rows })
    else setWorktreeView(undefined)
    return result.status === 'unavailable' ? `Worktrees unavailable (${result.reason}). ${result.alternative}` : ''
  }
  const confirmWorktree = (owner: ManagedWorktreeOperator, label: string, details: readonly string[], perform: () => string) => {
    selectModal({ kind: 'confirm', label, details, operator: owner, run: (p) => {
      if (p.worktrees !== owner) return missing
      const message = perform()
      return refreshWorktrees(owner) || message
    } })
  }
  const submit = (latest?: InputValue) => {
    const value = (latest ?? input).text.trim()
    if (!props.available || !modal || modal !== modalRef.current) return
    if (modal.kind === 'allocate') {
      if (operator !== modal.operator) { setNotice(missing); return }
      const [ref, agentId, cap, ttl, extra] = value.split(/\s+/)
      if (extra || !ref || !agentId || !props.agentIds.includes(agentId) || !/^\d+$/.test(cap ?? '') || !/^\d+$/.test(ttl ?? '') ||
          Number(cap) < 1 || Number(cap) > 1e12 || Number(ttl) < 1 || Number(ttl) > 480) {
        setNotice('Use: refs/heads/<branch> agent USD-micros minutes'); return
      }
      const preview = operator.preview({ ref, agentId, capUsdMicros: Number(cap), ttlMinutes: Number(ttl) })
      if (preview.status !== 'previewed') { setNotice(`Preview refused (${preview.reason}). ${preview.alternative}`); return }
      setNotice('')
      confirmWorktree(operator, 'Approve allocation?', [
        `Source ${quoted(preview.source.cwd)}`, `Ref ${preview.source.ref}`, `Detached commit ${preview.source.commit}`,
        `Strict writer: ${agentId} · ${cap} USD-micros · 1 at a time · ${ttl} minutes`,
        'Creates a detached checkout and its own grant, not a worker run. Every edit still needs approval.',
      ], () => {
        const result = preview.approve()
        if (result.status === 'allocated') { worktreeId.current = result.allocation.id; return 'Detached worktree allocated.' }
        if (result.status === 'unconfirmed') { worktreeId.current = result.allocationId; return `Allocation unconfirmed; retained for inspection. ${result.alternative}` }
        return `Allocation refused (${result.reason}). ${result.alternative}`
      })
    } else if (modal.kind === 'grant') {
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
      const { grantId, agentId, retry, allocation } = modal
      const row = allocation && allocation.operator === operator ? worktrees.find(({ id }) => id === allocation.id) : undefined
      const grant = allocation ? row?.grant : props.grants.find(({ id }) => id === grantId)
      if (!grantOpen(grant) || grant?.id !== grantId || (retry && !canRetry(props.workers.find(({ sessionId }) => sessionId === retry)))) { setNotice(missing); return }
      const match = /^(\d+)\s*:\s*([\s\S]+)$/.exec(value)
      const budgetUsdMicros = match ? Number(match[1]) : Math.min(100_000, grant.capUsdMicros)
      const prompt = match?.[2] ?? value
      if (!prompt.trim() || prompt.length > 4096 || budgetUsdMicros < 1 || budgetUsdMicros > grant.capUsdMicros) { setNotice('Give an eligible budget and a task (up to 4096 characters).'); return }
      if (allocation && row) {
        confirmWorktree(allocation.operator, 'Delegate isolated worker?', [
          ...worktreeBasis(row), `${agentId} · ${budgetUsdMicros} USD-micros · strict per-edit approval`,
        ], () => {
          const result = allocation.operator.delegate({ allocationId: row.id, grantId, agentId, budgetUsdMicros, prompt })
          return result.status === 'started' ? 'Isolated worker started.' : `Isolated worker not started (${result.status}).`
        })
        return
      }
      confirm(retry ? 'Reassign worker?' : 'Delegate and start worker?', (p) => {
        const latest = p.grants.find(({ id }) => id === grantId)
        if (!grantOpen(latest) || !latest?.roster.includes(agentId) || (retry && !canRetry(p.workers.find(({ sessionId }) => sessionId === retry)))) return missing
        return p.onDelegate({ grantId, agentId, budgetUsdMicros, prompt, ...(retry && { retrySessionId: retry }) })
      })
    }
  }
  const worktreeKey = (key: string, owner: ManagedWorktreeOperator) => {
    const row = selectedWorktree()
    if (key === 'n' && props.agentIds.length) {
      setNotice(''); selectModal({ kind: 'allocate', operator: owner })
    } else if (key === 'r') setNotice(refreshWorktrees(owner))
    else if ((key === 'i' || key === 'return') && row) {
      worktreeId.current = row.id
      const result = owner.receipt(row.id)
      setNotice('')
      selectModal({ kind: 'receipt', operator: owner, row, ...(result.status === 'observed' ? { receipt: result.receipt } : { reason: result.reason }) })
    } else if (key === 'd') {
      if (!row || !row.grant || !grantOpen(row.grant)) setNotice('Choose an active isolated grant for this Lead.')
      else {
        worktreeId.current = row.id
        selectModal({ kind: 'delegate', grantId: row.grant.id, agentId: row.grant.roster[0]!, allocation: { operator: owner, id: row.id } })
      }
    } else if (key === 'x') {
      if (!row || !workerLive(row.worker)) setNotice('Refresh and choose an exact live isolated worker.')
      else {
        const sessionId = row.worker!.sessionId
        confirmWorktree(owner, 'Cancel isolated worker?', [...worktreeBasis(row), `Worker ${sessionId}`, `Run ${row.worker!.runId}`], () =>
          owner.cancel(row.id, sessionId).status === 'requested' ? 'Cancellation requested.' : missing)
      }
    } else if (key === 'a' || key === 'k') {
      const receipts = choices(owner)
      if (receipts.length < 2) { setNotice('Select at least two exact receipts in their inspection views.'); return true }
      const decision: ManagedWorktreeDecision['decision'] = key === 'a' ? 'review-manual-integration' : 'keep-separate'
      confirmWorktree(owner, key === 'a' ? 'Review manual integration?' : 'Keep separate?', [
        'No merge. No review credit; integrated bytes need fresh checks and review.',
        ...receipts.map(({ allocationId, receiptId }) => `Allocation ${allocationId}\nReceipt ${receiptId}`),
      ], () => {
        const result = owner.decide({ decision, receipts })
        if (result.status === 'kept-separate') return 'Kept separate. No review credit.'
        if (result.status === 'manual-review-required') return 'Manual review required. Nothing was merged; run fresh checks and review on integrated bytes.'
        const conflict = result.status === 'blocked' ? result.conflict : undefined
        return `Integration blocked (${result.reason})${conflict ? `: ${quoted(conflict.path)} overlaps ${quoted(conflict.otherPath)}` : ''}. No review credit.`
      })
    } else return false
    return true
  }
  useKeyboard((event) => {
    if (event.defaultPrevented || event.ctrl || event.meta || event.option) return
    const current = modalRef.current
    const key = event.name
    if (current?.kind === 'grant' || current?.kind === 'delegate' || current?.kind === 'steer' || current?.kind === 'allocate') return
    if (key === 'escape') {
      if (current) selectModal()
      else if (tabRef.current === 'worktrees') { tabRef.current = 'workers'; setTab('workers'); setNotice('') }
      else props.onClose()
    } else if (detailScroll.current && current && ['up', 'down', 'pageup', 'pagedown'].includes(key)) {
      const height = Math.max(1, terminalHeight - 6)
      detailScroll.current.scrollTop += key === 'up' ? -1 : key === 'down' ? 1 : key === 'pageup' ? -height : height
    } else if (current?.kind === 'confirm') {
      if (key !== 'y' || modal !== current) return
      selectModal()
      setNotice(props.available ? current.run(props) : missing)
    } else if (current?.kind === 'receipt') {
      const { operator: owner, receipt, reason, row } = current
      if (modal !== current || operator !== owner || (key !== 'space' && key !== 'c')) return
      if (!receipt) setNotice(`Receipt retained (${reason}). ${manual}`)
      else if (key === 'space') {
        const all = choices(owner)
        const other = all.filter(({ allocationId }) => allocationId !== receipt.allocationId)
        const marked = all.some(({ receiptId }) => receiptId === receipt.receiptId)
        if (!marked && other.length >= 8) setNotice('Select no more than eight exact receipts.')
        else {
          receiptChoices.current = { operator: owner, receipts: marked ? other : [...other, exactSelection(receipt)] }
          setNotice(marked ? 'Receipt unselected.' : 'Receipt selected.')
        }
      } else if (receipt.changes.length) setNotice('Retained (dirty). No cleanup was attempted.')
      else confirmWorktree(owner, 'Remove clean worktree?', [...worktreeBasis(row), `Receipt ${receipt.receiptId}`,
        'Only this clean, service-owned checkout can be removed. Changes or unconfirmed ownership will be retained.',
      ], () => {
        const result = owner.cleanup(exactSelection(receipt))
        if (result.status !== 'removed') return `Worktree retained (${result.reason}). ${manual}`
        receiptChoices.current = { operator: owner, receipts: choices(owner).filter(({ allocationId }) => allocationId !== row.id) }
        return 'Worktree removed.'
      })
    } else if (current?.kind === 'inspect') return
    else if (key === 'up' || key === 'down') adjust(key === 'up' ? -1 : 1)
    else if (tabRef.current === 'worktrees') {
      if (!operator || !worktreeKey(key, operator)) return
    } else if (key === 'w') {
      tabRef.current = 'worktrees'; setTab('worktrees')
      setNotice(operator ? refreshWorktrees(operator) : '')
    } else if (key === 'tab') { tabRef.current = tabRef.current === 'workers' ? 'grants' : 'workers'; setTab(tabRef.current) }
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
  const form = modal?.kind === 'grant' || modal?.kind === 'delegate' || modal?.kind === 'steer' || modal?.kind === 'allocate'
  const rows = tab === 'workers' ? props.workers.map((w) => ({ id: w.sessionId, label: `${w.phase}${w.stopping ? ' · stopping' : ''} · ${w.agentId} · ${w.sessionId}`, selected: selectedWorker()?.sessionId === w.sessionId }))
    : tab === 'grants' ? props.grants.map((g) => ({ id: g.id, label: `${g.revokedAt !== undefined ? 'revoked' : g.paused ? 'paused' : grantOpen(g) ? 'active' : 'expired'} · ${g.mode} · ${g.roster.join(', ')} · ${g.capUsdMicros} µUSD`, selected: selectedGrant()?.id === g.id }))
    : worktrees.map((row) => ({ id: row.id, selected: selectedWorktree()?.id === row.id,
      label: `${operator && choices(operator).some(({ allocationId }) => allocationId === row.id) ? '[marked] ' : ''}${row.phase} · ${row.id.slice(0, 8)} · ${row.worker?.phase ?? (grantOpen(row.grant) ? 'strict' : 'no active grant')} · ${row.source.ref}`,
    }))
  const detail = modal?.kind === 'receipt' && modal.operator === operator ? [
    ...worktreeBasis(modal.row), ...(modal.receipt ? evidenceLines(modal.receipt) : [`Receipt retained (${modal.reason}).`, manual]),
  ] : modal?.kind === 'confirm' && modal.operator === operator ? modal.details : undefined
  const staleModal = modal && 'operator' in modal && modal.operator && modal.operator !== operator
  const page = Math.max(1, terminalHeight - (tab === 'worktrees' ? 10 : 7))
  const start = Math.max(0, Math.min(rows.length - page, rows.findIndex((row) => row.selected) - 1))
  return <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.surface}>
    {line('Managed workers · exact local Lead', true)}
    {tab === 'worktrees' ? <>
      {line('Worktrees · explicit detached allocation · Esc Workers', true)}
      {operator ? <>
        {line('N Preview allocation · I Receipt · R Refresh')}
        {line('↑↓ Select · D Delegate · X Cancel')}
        {line(`A Manual review · K Keep separate · ${choices(operator).length} marked`)}
      </> : <text fg={theme.foreground} wrapMode="word">{`Worktrees require an authenticated local Linux Lead. ${manual}`}</text>}
    </> : <>
      {line('Tab Workers / Grants · W Worktrees · G Grant · D Delegate')}
      {line(tab === 'workers' ? '↑↓ select · I Inspect · X Cancel · S Steer · R Reassign' : '↑↓ select · P Pause · U Resume · V Revoke')}
      {!props.available && line('No authenticated local Lead or the worker host is unavailable.')}
    </>}
    {staleModal ? line(missing) : detail ? <>
      {modal?.kind === 'receipt' && line(modal.receipt ? 'Exact receipt · ↑↓ scroll · Space mark · C Cleanup' : 'Retained allocation · ↑↓ scroll', true)}
      <scrollbox key={modal?.kind === 'receipt' ? modal.row.id : modal?.kind} ref={detailScroll} flexGrow={1} minHeight={0} scrollX={false}>
        <text fg={theme.foreground} wrapMode="char">{detail.join('\n')}</text>
      </scrollbox>
      {modal?.kind === 'confirm' && <text fg={theme.primary} wrapMode="word">{`${modal.label} Y confirm · ↑↓ details · Esc back`}</text>}
    </> : modal?.kind === 'inspect' ? (inspected ? <>
      {line(`Session ${inspected.sessionId} · ${inspected.phase}`)}{line(`Run ${inspected.runId}`)}
      <text fg={theme.foreground} wrapMode="char">{cleanActivityText((inspected.output || inspected.terminal?.summary || 'No output captured.').slice(-4096))}</text>
    </> : line(missing)) : form ? <>
      {line(modal.kind === 'grant' ? 'agent mode USD-micros concurrency minutes' : modal.kind === 'steer' ? 'Guidance for the captured worker' :
        modal.kind === 'allocate' ? 'refs/heads/<branch> agent USD-micros minutes' : 'Task, or budget-in-micros: task')}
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
    {notice && (tab === 'worktrees' ? <text fg={theme.primary} wrapMode="word">{notice}</text> : line(notice, true))}
  </box>
}
