import { useKeyboard } from '@opentui/react'
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { Button } from './button'
import { MultilineInput } from './multiline-input'
import { OutputReaderScreen } from './output-reader-screen'
import { SelectableList } from './selectable-list'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import { createTextDocument } from '../utils/output-document'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { KeyEvent, ScrollBoxRenderable } from '@opentui/core'
import type { WorkspaceWorkerView } from '@openbuff/sdk'
import type { InputValue } from '../types/store'
import type { ManagedWorktreeDecision, ManagedWorktreeOperator, ManagedWorktreeReceipt, ManagedWorktreeRow, ManagedWorktreeSelection } from '../utils/managed-workspace-workers'
import type { OutputDocument } from '../utils/output-document'

type Grant = {
  id: string; roster: readonly string[]; mode: 'read-only' | 'write'
  capUsdMicros: number; maxConcurrent: number; expiresAt: number; paused?: boolean; revokedAt?: number
  leadSessionId?: string; worktree?: { cwd: string; dev?: string; ino?: string }
}
type GrantInput = { agentId: string; mode: Grant['mode']; capUsdMicros: number; maxConcurrent: number; ttlMinutes: number }
type DelegateInput = { grantId: string; agentId: string; budgetUsdMicros: number; prompt: string; retrySessionId?: string; label?: string }
type Progress = { id: string; kind: 'phase' | 'tool' | 'approval' | 'guidance'; label: string; effect?: 'confirmed' | 'partial' }
// Older SDK builds supply ledger phases and plain captured text only.
type Worker = WorkspaceWorkerView & {
  label?: string; freshness?: 'live' | 'last-seen' | 'retained'
  events?: readonly Progress[]; blockedOnApproval?: boolean
  execution?: 'scheduled' | 'running' | 'stop-requested' | 'joined' | 'never-dispatched'
  cleanup?: 'confirmed' | 'unconfirmed'; termination?: string; taskAcceptance?: 'accepted' | 'rejected' | 'unknown'
  actorId?: string; publisherGeneration?: string; worktree?: Grant['worktree']
  observedAt?: number; omittedEvents?: number; detailsOmitted?: boolean
}
export type ManagedWorkersScreenProps = {
  /** Control eligibility, not permission to render the caller's observations. */
  available: boolean
  suspended?: boolean
  /** Exact worker session ID, not a run, task or saved chat ID. */
  initialWorkerId?: string
  availabilityNotice?: string
  agentIds: readonly string[]
  grants: readonly Grant[]
  workers: readonly Worker[]
  worktrees?: ManagedWorktreeOperator
  onClose(): void
  onGrant(input: GrantInput): string
  onDelegate(input: DelegateInput): string
  onCancel(sessionId: string): string
  onSteer(sessionId: string, text: string): string
  onGrantControl(grantId: string, action: 'pause' | 'resume' | 'revoke'): string
}

type Tab = 'workers' | 'grants' | 'worktrees'
type WorkerTarget = { id: string; exact?: string }
type Allocation = { owner: ManagedWorktreeOperator; row: ManagedWorktreeRow }
type Field = { key: string; label: string; value: InputValue; options?: readonly string[]; placeholder?: string; multiline?: boolean }
type Form = {
  kind: 'form'; fields: Field[]; index: number
  target: { kind: 'grant' } | { kind: 'allocate'; owner: ManagedWorktreeOperator } |
    { kind: 'guide'; worker: Worker } | { kind: 'delegate'; grant: Grant; retry?: Worker; allocation?: Allocation }
}
type Page = ({ kind: 'list'; tab: Tab } | { kind: 'choose-grant' } | { kind: 'worker'; target: WorkerTarget } |
  { kind: 'grant'; id: string } | { kind: 'worktree'; target: Allocation } | Form |
  { kind: 'confirm'; title: string; details: string[]; run: () => ConfirmationResult; owner?: ManagedWorktreeOperator; form?: Form } |
  { kind: 'reader'; document: OutputDocument }) & { scroll?: number }
type WorktreeCapture = {
  owner: ManagedWorktreeOperator; rows: ManagedWorktreeRow[]; issue?: string
  receipts: Map<string, { receipt?: ManagedWorktreeReceipt; reason?: string }>
  marked: Map<string, ManagedWorktreeSelection>
}
type Action = { key: string; label: string; run: () => void }
type ConfirmationResult = string | { message: string; completed: boolean }
const confirmed = (message: string, success: string): ConfirmationResult => ({ message, completed: message === success })
const timestamp = (value: number) => {
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : 'not reported'
}

const missing = 'The exact target is no longer available. Select it again.'
const manual = 'Use a manually prepared local worktree.'
const workerKey = (w: Worker) => JSON.stringify([w.leadSessionId, w.sessionId, w.runId, w.taskId, w.grantId, w.agentId, w.requestId])
const workerBinding = (w: Worker) => JSON.stringify([workerKey(w), w.actorId, w.publisherGeneration, w.worktree?.cwd, w.worktree?.dev, w.worktree?.ino])
const grantKey = (g: Grant) => JSON.stringify([g.id, g.leadSessionId, g.worktree?.cwd, g.worktree?.dev, g.worktree?.ino, g.mode, g.roster, g.capUsdMicros, g.maxConcurrent, g.expiresAt])
const allocationKey = (w: ManagedWorktreeRow) => JSON.stringify([w.id, w.cwd, w.source.cwd, w.source.ref, w.source.commit])
const workerTarget = (id: string, workers: readonly Worker[]): WorkerTarget => {
  const row = workers.find((w) => w.sessionId === id)
  return { id, exact: row && workerKey(row) }
}
const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
const singleLine = (text: string) => clean(text).replace(/\s+/g, ' ').trim()
// Keep exact path whitespace without rendering controls as part of an approval.
const quoted = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
const workerName = (w: Worker) => singleLine(w.label ?? '').slice(0, 80) || 'Unnamed assignment'
const freshness = (w: Worker) => w.freshness ?? (w.phase === 'settled' || w.phase === 'released' ? 'retained' : w.live ? 'live' : 'last-seen')
const freshnessLabel = (w: Worker) => ({ live: 'Live', 'last-seen': 'Last seen', retained: 'Retained' })[freshness(w)]
const workerState = (w: Worker) => {
  if (w.cleanup === 'unconfirmed') return 'Cleanup unconfirmed'
  switch (w.phase) {
    case 'released': return 'Never launched'
    case 'reserved': return 'Reserved · not admitted'
    case 'cleanup-unconfirmed': return 'Cleanup unconfirmed'
    case 'settled': return w.terminal ? `Run ${w.terminal.outcome}` : 'Settled · outcome unavailable'
    case 'admitted':
      if (w.stopping || w.execution === 'stop-requested') return 'Stopping · request sent'
      if (w.blockedOnApproval) return 'Waiting for approval'
      if (w.execution === 'scheduled') return 'Admitted · scheduled'
      if (w.execution === 'running') return 'Running'
      if (w.execution === 'joined') return 'Run joined · awaiting cleanup'
      if (w.execution === 'never-dispatched') return 'Not dispatched · awaiting cleanup'
      return 'Admitted'
  }
}
const controllableWorker = (w?: Worker) => !!w && w.phase === 'admitted' && w.live && freshness(w) === 'live' && !w.cleanup &&
  !w.stopping && w.execution !== 'stop-requested' && w.execution !== 'joined' && w.execution !== 'never-dispatched'
const retryable = (w?: Worker) => !!w && w.cleanup !== 'unconfirmed' && (w.phase === 'released' || (w.phase === 'settled' && !!w.terminal))
function progress(w: Worker) {
  const entries = new Map<string, Progress>()
  for (const event of (w.events ?? []).slice(-64)) if (!entries.has(event.id)) entries.set(event.id, event)
  return [...entries.values()]
}
const progressLine = ({ kind, label, effect }: Progress) => `${{ phase: 'Phase', tool: 'Tool', approval: 'Approval', guidance: 'Guidance' }[kind]} · ${singleLine(label).slice(0, 240)}${effect ? ` · effect ${effect}` : ''}`
const grantStatus = (g: Grant) => g.revokedAt !== undefined ? 'Revoked' : g.expiresAt <= Date.now() ? 'Expired' : g.paused ? 'Paused' : 'Active'
const openGrant = (g?: Grant): g is Grant => !!g && grantStatus(g) === 'Active'
const access = (mode: Grant['mode']) => mode === 'write' ? 'Write · each edit requires approval' : 'Read-only · no edits'
const usd = (micros: number) => `${Math.floor(micros / 1_000_000)}.${String(micros % 1_000_000).padStart(6, '0').replace(/0+$/, '').padEnd(2, '0')}`
const money = (micros: number) => `$${usd(micros)} · ${micros} USD-micros`
function dollars(text: string) {
  const match = /^\$?(\d{1,7})?(?:\.(\d{1,6}))?$/.exec(text.trim())
  if (!match || (!match[1] && !match[2])) return undefined
  const micros = Number(match[1] ?? '0') * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'))
  return micros > 0 && micros <= 1_000_000_000_000 ? micros : undefined
}
const integer = (text: string, max: number) => /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= max ? Number(text) : undefined
const inputValue = (text = '') => ({ text, cursorPosition: text.length, lastEditDueToNav: false })
const field = (key: string, label: string, value = '', options?: readonly string[]): Field => ({ key, label, value: inputValue(value), options })
const budgetField = (micros = 100_000) => field('budget', 'Budget (USD)', usd(micros))
const expiryField = () => field('ttl', 'Expiry (minutes)', '15')
const detailsOfWorker = (w: Worker) => [`Session ${w.sessionId}`, `Run ${w.runId}`, `Task ${w.taskId}`, `Grant ${w.grantId}`, `Lead ${w.leadSessionId}`, `Request ${w.requestId}`,
  ...(w.worktree ? [`Worktree ${quoted(w.worktree.cwd)}`] : []), ...(w.actorId ? [`Actor ${w.actorId}`] : []),
  ...(w.publisherGeneration ? [`Publisher ${w.publisherGeneration}`] : []), ...(w.replacesSessionId ? [`Previous session ${w.replacesSessionId}`] : [])]
const detailsOfGrant = (g: Grant) => [`Grant ${g.id}`, ...(g.worktree ? [`Worktree ${quoted(g.worktree.cwd)}`] : []),
  ...(g.leadSessionId ? [`Lead ${g.leadSessionId}`] : [])]
const detailsOfWorktree = (row: ManagedWorktreeRow) => [
  `Ref ${quoted(row.source.ref)}`, `Detached base ${row.source.commit}`, `Checkout ${quoted(row.cwd)}`,
  `Source ${quoted(row.source.cwd)}`, `Allocation ${row.id}`,
]
const receiptSelection = ({ allocationId, receiptId }: ManagedWorktreeReceipt) => ({ allocationId, receiptId })
const matchesReceipt = (receipt: ManagedWorktreeReceipt, row: ManagedWorktreeRow) => receipt.allocationId === row.id &&
  receipt.cwd === row.cwd && receipt.source.cwd === row.source.cwd && receipt.source.ref === row.source.ref &&
  receipt.source.commit === row.source.commit && receipt.head.kind === 'detached' && receipt.head.commit === row.source.commit &&
  (!row.grant || receipt.grantId === row.grant.id)
const receiptLines = (r: ManagedWorktreeReceipt) => [
  ...r.jobs.map(({ sessionId, runId, outcome }) => `Session ${sessionId}\nRun ${runId} · ${outcome}`),
  `Receipt ${r.receiptId} · review credit: none`,
  ...(r.changes.length ? r.changes.map(({ path, before, after }) =>
    `${quoted(path)}\n  ${before ? `${before.mode} ${before.oid}` : 'absent'} → ${after ? `${after.mode} ${after.oid}` : 'absent'}`) : ['No changes']),
]
const refusal = (status: string): string | undefined => ({
  budget: 'The grant has insufficient remaining budget. Lower the amount or explicitly select a different grant.',
  capacity: 'The grant or write scope is at capacity. Check the admitted workers before trying again.',
  full: 'The authority storage is full. No worker was started; retained receipts were not deleted.',
} as Record<string, string>)[status]
const grantIssue = (g: Grant | undefined) => !g ? missing : `${grantStatus(g)} grant. Select an active grant for new work.`

export function ManagedWorkersScreen(props: ManagedWorkersScreenProps) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const width = Math.max(12, terminalWidth - 2)
  const latest = useRef(props)
  latest.current = props
  const [, redraw] = useState(0)
  const draw = () => redraw((n) => n + 1)
  const [notice, setNotice] = useState('')
  const stack = useRef<Page[]>(props.initialWorkerId ?
    [{ kind: 'worker', target: workerTarget(props.initialWorkerId, props.workers) }] : [{ kind: 'list', tab: 'workers' }])
  const requestedId = useRef(props.initialWorkerId)
  const selected = useRef<Partial<Record<Tab | 'choose-grant', string>>>({
    workers: props.initialWorkerId ? workerTarget(props.initialWorkerId, props.workers).exact ?? '' : props.workers[0] && workerKey(props.workers[0]),
    grants: props.grants[0]?.id,
  })
  const worktrees = useRef<WorktreeCapture | undefined>(undefined)
  const scroll = useRef<ScrollBoxRenderable | null>(null)
  const readerCache = useRef(new Map<string, OutputDocument>())
  const current = () => stack.current.at(-1)!
  const page = current()
  const enabled = () => latest.current.available && !latest.current.suspended
  const active = (p: Page) => current() === p && !latest.current.suspended
  const captureFor = (owner = latest.current.worktrees) => owner === latest.current.worktrees && worktrees.current?.owner === owner ? worktrees.current : undefined
  const workerFor = (target: WorkerTarget) => latest.current.workers.find((w) => w.sessionId === target.id && target.exact === workerKey(w))
  const boundWorker = (w: Worker) => {
    const fresh = workerFor({ id: w.sessionId, exact: workerKey(w) })
    return fresh && workerBinding(fresh) === workerBinding(w) ? fresh : undefined
  }
  const grantFor = (id?: string) => latest.current.grants.find((g) => g.id === id)
  const allocationFor = (target: Allocation) => captureFor(target.owner)?.rows.find((w) => allocationKey(w) === allocationKey(target.row))
  const canObserveWorktrees = (owner: ManagedWorktreeOperator) => !latest.current.suspended && latest.current.worktrees === owner
  const canUseWorktrees = (owner: ManagedWorktreeOperator) => enabled() && canObserveWorktrees(owner)
  const canChangeWorktrees = (owner: ManagedWorktreeOperator) => canUseWorktrees(owner) && !captureFor(owner)?.issue
  const replace = (next: Page[], message = '') => {
    stack.current = next
    setNotice(message)
    draw()
  }
  const push = (next: Page) => replace([...stack.current, next])
  const back = () => stack.current.length > 1 ? replace(stack.current.slice(0, -1)) : latest.current.onClose()
  const choose = (tab: Tab | 'choose-grant', id: string) => { selected.current[tab] = id; draw() }

  useLayoutEffect(() => {
    const currentPage = current()
    // An approval or another surface may take focus between review and Y.
    if (currentPage.kind === 'confirm' && (!enabled() || (currentPage.owner && currentPage.owner !== props.worktrees) ||
      (!!props.initialWorkerId && requestedId.current !== props.initialWorkerId)))
      replace(stack.current.slice(0, -1), 'Review the action again before confirming.')
    if (requestedId.current !== props.initialWorkerId) {
      requestedId.current = props.initialWorkerId
      if (props.initialWorkerId) {
        const target = workerTarget(props.initialWorkerId, props.workers)
        selected.current.workers = target.exact ?? ''
        push({ kind: 'worker', target })
      }
    }
    let changed = false
    for (const frame of stack.current) if (frame.kind === 'worker' && !frame.target.exact) {
      const resolved = workerTarget(frame.target.id, props.workers)
      if (resolved.exact) {
        frame.target.exact = resolved.exact
        if (selected.current.workers === '') selected.current.workers = resolved.exact
        changed = true
      }
    }
    if (selected.current.workers === undefined && props.workers[0]) { selected.current.workers = workerKey(props.workers[0]); changed = true }
    if (selected.current.grants === undefined && props.grants[0]) { selected.current.grants = props.grants[0].id; changed = true }
    if (changed) draw()
    // These effects react to source/scope changes, not to transient form editing.
  }, [props.initialWorkerId, props.workers, props.grants, props.suspended, props.available, props.worktrees])
  const attachScroll = useCallback((node: ScrollBoxRenderable | null) => {
    if (!node) return
    scroll.current = node
    const viewport = node.viewport
    const original = viewport.onSizeChange
    let restore = page.scroll
    const resize = () => {
      original?.call(viewport)
      if (restore !== undefined) { node.scrollTop = restore; restore = undefined }
    }
    viewport.onSizeChange = resize
    if (viewport.height > 0) resize()
    return () => {
      page.scroll = restore ?? node.scrollTop
      if (viewport.onSizeChange === resize) viewport.onSizeChange = original
      if (scroll.current === node) scroll.current = null
    }
  }, [page])

  function refreshWorktrees(owner: ManagedWorktreeOperator) {
    if (!canObserveWorktrees(owner)) return missing
    // Listing re-reads a bounded observation. It never opens an allocation writer.
    let capture = captureFor(owner)
    if (!capture || worktrees.current?.owner !== owner) {
      capture = { owner, rows: [], receipts: new Map(), marked: new Map() }
      worktrees.current = capture
      delete selected.current.worktrees
    }
    const result = owner.list()
    if (result.status === 'listed') {
      capture.rows = result.rows
      capture.issue = undefined
      selected.current.worktrees ??= result.rows[0] && allocationKey(result.rows[0])
    } else capture.issue = `Worktrees unavailable (${result.reason}). ${result.alternative}`
    draw()
    return capture.issue ?? ''
  }
  function loadReceipt({ owner, row }: Allocation) {
    const capture = captureFor(owner)
    if (!capture || !canObserveWorktrees(owner) || capture.issue) return
    const result = row.phase === 'allocating' ? { status: 'retained' as const, reason: 'allocation-unconfirmed' } : owner.receipt(row.id)
    const key = allocationKey(row)
    const old = capture.receipts.get(key)?.receipt
    capture.receipts.set(key, result.status === 'observed' && matchesReceipt(result.receipt, row) ?
      { receipt: result.receipt } : { receipt: old, reason: result.status === 'observed' ? 'receipt identity mismatch' : result.reason })
  }
  function switchTab(tab: Tab) {
    if (latest.current.suspended) return
    const from = current()
    if (from.kind === 'list' && from.tab === tab) return
    if (tab === 'worktrees') push({ kind: 'list', tab })
    else if (from.kind === 'list') replace([...stack.current.slice(0, -1), { kind: 'list', tab }])
  }
  const confirm = (title: string, details: string[], run: () => ConfirmationResult, owner?: ManagedWorktreeOperator, form?: Form) =>
    push({ kind: 'confirm', title, details, run, owner, form })
  function finish(page: Extract<Page, { kind: 'confirm' }>) {
    // The user must see this particular confirmation before it can be consumed.
    if (!active(page) || !enabled()) return
    const parent = stack.current.slice(0, -1)
    // Disarm before any callback, including callbacks that re-enter rendering.
    replace(parent)
    if (page.owner && !canChangeWorktrees(page.owner)) { setNotice(missing); return }
    const result = page.run()
    if (typeof result === 'string') setNotice(result)
    else if (page.form && parent.at(-1) === page.form && result.completed) {
      const origin = parent.slice(0, -1)
      replace(origin.at(-1)?.kind === 'choose-grant' ? origin.slice(0, -1) : origin, result.message)
    } else setNotice(result.message)
  }
  function startForm(target: Form['target'], fields: Field[]) { push({ kind: 'form', target, fields, index: 0 }) }
  function startGrant() {
    const roster = latest.current.agentIds
    if (!enabled() || !roster[0]) return
    startForm({ kind: 'grant' }, [field('agent', 'Roster agent', roster.includes('base2') ? 'base2' : roster[0], roster), field('mode', 'Access', 'read-only', ['read-only', 'write']),
      budgetField(), field('limit', 'Concurrency', '1'), expiryField()])
  }
  function startAllocation(owner: ManagedWorktreeOperator) {
    const roster = latest.current.agentIds
    if (!canChangeWorktrees(owner) || !roster[0]) return
    startForm({ kind: 'allocate', owner }, [{ ...field('ref', 'Exact ref'), placeholder: 'refs/heads/<branch>' },
      field('agent', 'Roster agent', roster.includes('base2') ? 'base2' : roster[0], roster), budgetField(), expiryField()])
  }
  function startDelegate(grant?: Grant, retry?: Worker, allocation?: Allocation) {
    if (!enabled()) return
    if (!openGrant(grant)) { setNotice(grantIssue(grant)); return }
    const roster = retry ? [retry.agentId] : grant.roster
    const eligible = roster.filter((id) => latest.current.agentIds.includes(id) && grant.roster.includes(id))
    if (!eligible[0]) { setNotice('The exact agent is no longer in the local roster.'); return }
    startForm({ kind: 'delegate', grant, retry, allocation }, [field('label', 'Task name'),
      { ...field('prompt', 'Task instructions'), multiline: true }, budgetField(Math.min(100_000, grant.capUsdMicros)),
      field('agent', 'Roster agent', eligible[0], eligible)])
  }
  function review(form: Form) {
    if (!active(form) || !enabled()) return
    const { target } = form
    const get = (key: string) => form.fields.find((f) => f.key === key)?.value.text.trim() ?? ''
    if (target.kind === 'guide') {
      const worker = target.worker
      if (!controllableWorker(boundWorker(worker))) { setNotice(missing); return }
      const text = get('guidance')
      if (!text || text.length > 4096) { setNotice('Enter guidance up to 4096 characters.'); return }
      confirm('Send guidance?', [`${workerName(worker)} · ${worker.agentId}`, ...detailsOfWorker(worker).slice(0, 2), text],
        () => controllableWorker(boundWorker(worker)) ? confirmed(latest.current.onSteer(worker.sessionId, text), 'Guidance queued.') : missing, undefined, form)
      return
    }
    const agentId = get('agent')
    if (!latest.current.agentIds.includes(agentId)) { setNotice('Choose an agent from the local roster.'); return }
    const budgetUsdMicros = dollars(get('budget'))
    if (!budgetUsdMicros) { setNotice('Enter a positive USD amount with up to six decimal places (at most $1,000,000).'); return }
    if (target.kind === 'grant' || target.kind === 'allocate') {
      const ttlMinutes = integer(get('ttl'), 480)
      if (!ttlMinutes) { setNotice('Expiry must be between 1 and 480 minutes.'); return }
      if (target.kind === 'grant') {
        const mode = get('mode')
        const maxConcurrent = integer(get('limit'), 8)
        if (mode !== 'read-only' && mode !== 'write') return
        if (!maxConcurrent) { setNotice('Concurrency must be between 1 and 8.'); return }
        confirm('Grant access?', [`Agent ${agentId} · current Lead worktree`, money(budgetUsdMicros),
          `${maxConcurrent} at a time · expires in ${ttlMinutes} minutes`, mode === 'write' ? 'Write access. Each edit requires approval.' : access(mode),
          'Approves a grant only; does not start a worker.'],
        () => latest.current.agentIds.includes(agentId) ? confirmed(latest.current.onGrant({ agentId, mode, capUsdMicros: budgetUsdMicros, maxConcurrent, ttlMinutes }), 'Grant created.') : missing,
        undefined, form)
      } else {
        const { owner } = target
        const ref = get('ref')
        if (!/^refs\/heads\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,155}$/.test(ref)) { setNotice('Use an exact branch ref: refs/heads/<branch>.'); return }
        if (!canChangeWorktrees(owner)) { setNotice(missing); return }
        const preview = owner.preview({ ref, agentId, capUsdMicros: budgetUsdMicros, ttlMinutes })
        if (preview.status !== 'previewed') { setNotice(`Preview refused (${preview.reason}). ${preview.alternative}`); return }
        if (preview.source.ref !== ref) { setNotice('The operator returned a different ref. No allocation was approved.'); return }
        confirm('Approve allocation?', [`Agent ${agentId} · strict write · 1 at a time`, money(budgetUsdMicros),
          `Expires in ${ttlMinutes} minutes`, `Ref ${quoted(preview.source.ref)}`, `Detached commit ${preview.source.commit}`, `Source ${quoted(preview.source.cwd)}`,
          'Creates a separate checkout and grant, not a worker. Each edit requires approval.'], () => {
          if (!latest.current.agentIds.includes(agentId)) return missing
          const result = preview.approve()
          const issue = refreshWorktrees(owner)
          if (result.status === 'allocated' || result.status === 'unconfirmed') {
            const id = result.status === 'allocated' ? result.allocation.id : result.allocationId
            const row = captureFor(owner)?.rows.find((w) => w.id === id)
            choose('worktrees', row ? allocationKey(row) : '')
          }
          const status = result.status === 'allocated' ? 'Detached worktree allocated.' : result.status === 'unconfirmed' ?
            `Allocation unconfirmed; retained for inspection. ${result.alternative}` : `Allocation refused (${result.reason}). ${result.alternative}`
          return { message: [status, issue].filter(Boolean).join(' '), completed: result.status === 'allocated' || result.status === 'unconfirmed' }
        }, owner, form)
      }
      return
    }
    const { grant, retry, allocation } = target
    const currentGrant = () => allocation ? allocationFor(allocation)?.grant : grantFor(grant.id)
    const valid = (g?: Grant) => openGrant(g) && grantKey(g) === grantKey(grant) && g.roster.includes(agentId) &&
      latest.current.agentIds.includes(agentId) && (!retry || retryable(boundWorker(retry)))
    if (!valid(currentGrant())) { setNotice(!openGrant(currentGrant()) ? grantIssue(currentGrant()) : missing); return }
    const label = singleLine(get('label')), prompt = get('prompt')
    if (!/^[\p{L}\p{M}\p{N} .,:()&+_/-]+$/u.test(label) || label.length > 80 || !prompt || prompt.length > 4096) {
      setNotice('Use a short task name (letters, numbers, or plain punctuation; max 80) and instructions (max 4096).'); return
    }
    if (budgetUsdMicros > grant.capUsdMicros) { setNotice(`Budget exceeds the selected grant cap (${money(grant.capUsdMicros)}).`); return }
    const title = allocation ? 'Delegate isolated worker?' : retry ? 'Reassign worker?' : 'Delegate and start worker?'
    confirm(title, [`Task: ${label} · agent ${agentId}`, money(budgetUsdMicros), access(grant.mode), `Grant ${grant.id}`,
      ...(retry ? [`Replaces ${workerName(retry)}`, ...detailsOfWorker(retry).slice(0, 2)] : []),
      ...(allocation ? detailsOfWorktree(allocation.row) : [grant.worktree ? `Worktree ${quoted(grant.worktree.cwd)}` : 'Destination: current Lead worktree']),
      'Instructions:', prompt], () => {
      if (allocation) {
        const { owner, row } = allocation
        if (refreshWorktrees(owner)) return missing
        const exact = allocationFor(allocation)
        if (exact?.phase !== 'allocated' || !valid(exact.grant)) return missing
        // Pass the name at the boundary; older worktree adapters ignore it.
        const input = { allocationId: row.id, grantId: grant.id, agentId, budgetUsdMicros, prompt, label }
        const result = owner.delegate(input)
        refreshWorktrees(owner)
        return result.status === 'started' ? { message: 'Isolated worker started.', completed: true } :
          `Isolated worker not started (${result.status}). ${refusal(result.status) ?? ('reason' in result ? result.reason : '')}`.trim()
      }
      const fresh = currentGrant()
      if (!valid(fresh)) return !openGrant(fresh) && fresh ? grantIssue(fresh) : missing
      const result = latest.current.onDelegate({ grantId: grant.id, agentId, budgetUsdMicros, label, prompt, ...(retry && { retrySessionId: retry.sessionId }) })
      const code = /^Worker not started \(([^)]+)\)/.exec(result)?.[1]
      return code ? [result, refusal(code)].filter(Boolean).join(' ') : { message: result, completed: result === 'Worker scheduled.' || result === 'Worker started.' }
    }, allocation?.owner, form)
  }

  function showDocument(id: string, title: string, sections: [string, string][], observed?: Worker) {
    let line = 0
    const landmarks = sections.map(([label, body], index) => {
      const item = { line, label, id: String(index), level: 1 }
      line += body.split('\n').length + 3
      return item
    })
    const text = sections.map(([label, body]) => `${label}\n${body}`).join('\n\n')
    const notice = observed?.output ? 'Captured text; earlier output may not have been retained.' : observed?.detailsOmitted ?
      'Model text and tool payloads were not captured.' : 'Only reported evidence is shown.'
    const sourceFreshness = observed && freshness(observed) === 'last-seen' ? 'stale' : 'captured'
    const cache = readerCache.current
    const cached = cache.get(id)
    const document = cached?.title === title && cached.text === text && cached.notice === notice && cached.provenance?.freshness === sourceFreshness ? cached : createTextDocument({
      id, title, text, landmarks, notice, provenance: { source: 'capture', freshness: sourceFreshness, exact: true },
    })
    cache.delete(id)
    cache.set(id, document)
    if (cache.size > 8) cache.delete(cache.keys().next().value!)
    push({ kind: 'reader', document })
  }
  const workerSections = (w: Worker): [string, string][] => {
    const sections: [string, string][] = []
    if (w.output?.trim()) sections.push(['Captured output', clean(w.output)])
    if (w.terminal && w.phase === 'settled' && w.cleanup !== 'unconfirmed') sections.push(['Terminal receipt · cleanup confirmed', [workerState(w), clean(w.terminal.summary),
      ...(w.termination ? [`Termination: ${w.termination.replaceAll('_', ' ')}`] : []),
      w.taskAcceptance ? `Task acceptance: ${w.taskAcceptance}` : 'Task outcome not reported.', 'Validation outcome not reported.'].join('\n')])
    const entries = progress(w)
    if (entries.length) sections.push(['Reported activity', [...entries.map(progressLine),
      ...(w.omittedEvents ? [`${w.omittedEvents} older events omitted by the source.`] : [])].join('\n')])
    return sections
  }
  function workerActions(w: Worker, allocation?: Allocation): Action[] {
    if (!enabled()) return []
    const actions: Action[] = []
    if (controllableWorker(w) && (!allocation || canChangeWorktrees(allocation.owner))) {
      actions.push({ key: 'x', label: 'Cancel', run: () => {
        confirm(allocation ? 'Cancel isolated worker?' : 'Cancel worker?', [`${workerName(w)} · ${w.agentId}`,
          ...detailsOfWorker(w).slice(0, 2), 'Requests cancellation. Cleanup must be confirmed separately.',
          ...(allocation ? detailsOfWorktree(allocation.row) : [])], () => {
          if (!allocation) return controllableWorker(boundWorker(w)) ? latest.current.onCancel(w.sessionId) : missing
          if (refreshWorktrees(allocation.owner)) return missing
          const exact = allocationFor(allocation)?.worker
          if (!exact || workerBinding(exact) !== workerBinding(w) || !controllableWorker(exact)) return missing
          const result = allocation.owner.cancel(allocation.row.id, w.sessionId)
          refreshWorktrees(allocation.owner)
          return result.status === 'requested' ? 'Cancellation requested.' : missing
        }, allocation?.owner)
      } })
      if (!allocation) actions.push({ key: 's', label: 'Guidance', run: () => startForm({ kind: 'guide', worker: w }, [{ ...field('guidance', 'Guidance'), multiline: true }]) })
    }
    if (!allocation && retryable(w)) actions.push({ key: 'r', label: 'Reassign', run: () => startDelegate(grantFor(w.grantId), w) })
    return actions
  }
  function grantActions(g: Grant): Action[] {
    if (!enabled()) return []
    const canControl = (candidate: Grant, action: 'pause' | 'resume' | 'revoke') =>
      action === 'revoke' ? candidate.revokedAt === undefined : grantStatus(candidate) === (action === 'pause' ? 'Active' : 'Paused')
    const controls = ([['p', 'pause'], ['u', 'resume'], ['v', 'revoke']] as const).filter(([, action]) => canControl(g, action))
    return [{ key: 'd', label: 'Delegate', run: () => startDelegate(grantFor(g.id)) }, ...controls.map(([key, action]) => {
      const label = `${action[0]!.toUpperCase()}${action.slice(1)}`
      return { key, label, run: () => confirm(`${label} grant?`, [`${g.roster.join(', ')} · ${access(g.mode)}`, ...detailsOfGrant(g),
        money(g.capUsdMicros), 'Changes new admission only. Already admitted work remains owned.'], () => {
        const fresh = grantFor(g.id)
        return fresh && grantKey(g) === grantKey(fresh) && canControl(fresh, action) ? latest.current.onGrantControl(g.id, action) : missing
      }) }
    })]
  }
  function decide(owner: ManagedWorktreeOperator, decision: ManagedWorktreeDecision['decision']) {
    const capture = captureFor(owner)
    if (!capture || !canChangeWorktrees(owner)) return
    const receipts = [...capture.marked.values()]
    if (receipts.length < 2) { setNotice('Mark at least two exact receipts in their Worktree details.'); return }
    confirm(decision === 'keep-separate' ? 'Keep separate?' : 'Review manual integration?', [
      'No merge. No review credit; integrated bytes need fresh checks and review.',
      ...receipts.map(({ allocationId, receiptId }) => {
        const row = capture.rows.find(({ id }) => id === allocationId)
        return `${row ? `Ref ${quoted(row.source.ref)} · checkout ${quoted(row.cwd)}\n` : ''}Allocation ${allocationId}\nReceipt ${receiptId}`
      }),
    ], () => {
      const result = owner.decide({ decision, receipts })
      if (result.status === 'kept-separate') return 'Kept separate. No review credit.'
      if (result.status === 'manual-review-required') return `Merge preview ${result.merge.tree.slice(0, 12)} · ${result.merge.changedPaths} changed paths. Manual integration and fresh validation required.`
      const conflict = result.status === 'blocked' ? result.conflict : undefined
      return `Integration blocked (${result.reason})${conflict ? `: ${quoted(conflict.path)} overlaps ${quoted(conflict.otherPath)}` : ''}. No review credit.`
    }, owner)
  }
  function landWorktrees(owner: ManagedWorktreeOperator) {
    const capture = captureFor(owner)
    if (!capture || !canChangeWorktrees(owner) || !owner.landingAvailable) return
    const receipts = [...capture.marked.values()]
    const preview = owner.decide({ decision: 'review-manual-integration', receipts })
    if (preview.status !== 'manual-review-required') { setNotice(`Landing blocked (${preview.status === 'kept-separate' ? 'no preview' : preview.reason}).`); return }
    const { tree, baseCommit, changedPaths } = preview.merge
    confirm('Publish this worktree landing?', [
      `Base commit ${baseCommit}`, `Selected tree ${tree}`, `${changedPaths} changed paths`,
      'Runs the configured validation command in both checkouts before publishing a dedicated local Git ref.',
    ], () => {
      void owner.land({ receipts, expectedTree: tree }).then(result => {
        if (!captureFor(owner)) return
        if (result.status === 'landed') setNotice(`Published ${result.ref} at ${result.commit}.`)
        else if (result.status === 'unconfirmed' && 'ref' in result) setNotice(`Landing acknowledgement unavailable. Inspect ${result.ref}.`)
        else setNotice(`Landing blocked (${result.reason}).`)
      }, () => { if (captureFor(owner)) setNotice('Landing acknowledgement unavailable.') })
      return 'Publishing the selected worktree landing…'
    }, owner)
  }
  function worktreeActions(target: Allocation): Action[] {
    const { owner } = target, row = allocationFor(target)
    const capture = captureFor(owner)
    if (!row || !capture || !canChangeWorktrees(owner)) return []
    return [...(row.worker ? workerActions(row.worker, target) : []), ...(row.phase === 'allocated' && row.grant ? [{
      key: 'd', label: 'Delegate', run: () => startDelegate(row.grant, undefined, target),
    }] : [])]
  }

  const tab = page.kind === 'list' ? page.tab : undefined
  const owner = props.worktrees
  const observedWorktrees = captureFor(owner)
  const listType = tab ?? (page.kind === 'choose-grant' ? 'choose-grant' : undefined)
  const rowWidth = width - 3
  const items = listType === 'workers' ? props.workers.map((w) => ({ id: workerKey(w),
    label: `${workerState(w)} · ${freshnessLabel(w)} — ${workerName(w)} · ${w.agentId}` })) : listType === 'worktrees' ?
    (observedWorktrees?.rows ?? []).map((row) => ({ id: allocationKey(row), label: [
      observedWorktrees?.marked.has(row.id) ? 'Marked' : '', row.phase === 'allocated' ? 'Detached' : row.phase === 'allocating' ? 'Allocation unconfirmed' : row.phase === 'removing' ? 'Removal unconfirmed' : 'Removed',
      row.worker && `${workerName(row.worker)} · ${workerState(row.worker)}`, row.source.ref,
    ].filter(Boolean).join(' · ') })) : listType ? props.grants.map((g) => ({ id: g.id,
      label: `${grantStatus(g)} · ${g.roster.join(', ')} · ${g.mode} · $${usd(g.capUsdMicros)}` })) : []
  const listSelection = () => listType && selected.current[listType]
  const worktreeAtSelection = () => {
    const row = captureFor(owner)?.rows.find((w) => allocationKey(w) === listSelection())
    return owner && row ? { owner, row } : undefined
  }
  function selectedRowActions() {
    if (tab === 'workers') {
      const row = latest.current.workers.find((w) => workerKey(w) === listSelection())
      return row ? workerActions(row) : []
    }
    if (tab === 'grants') {
      const grant = grantFor(listSelection())
      return grant ? grantActions(grant) : []
    }
    const target = tab === 'worktrees' && worktreeAtSelection()
    return target ? worktreeActions(target) : []
  }
  function openRow(id?: string) {
    if (!active(page) || !listType) return
    if (id === undefined || !items.some((item) => item.id === id)) { if (items.length) setNotice(missing); return }
    choose(listType, id)
    if (listType === 'workers') {
      const row = latest.current.workers.find((w) => workerKey(w) === id)
      if (row) push({ kind: 'worker', target: { id: row.sessionId, exact: id } })
    } else if (listType === 'grants') push({ kind: 'grant', id })
    else if (listType === 'choose-grant') startDelegate(grantFor(id))
    else if (owner) {
      const row = captureFor(owner)?.rows.find((w) => allocationKey(w) === id)
      if (!row) { setNotice(missing); return }
      const target = { owner, row }
      loadReceipt(target)
      push({ kind: 'worktree', target })
    }
  }

  const actions: Action[] = []
  const add = (key: string, label: string, run: () => void) => actions.push({ key, label, run })
  const worker = page.kind === 'worker' ? workerFor(page.target) : undefined
  const grant = page.kind === 'grant' ? grantFor(page.id) : undefined
  const allocation = page.kind === 'worktree' ? page.target : undefined
  const row = allocation && allocationFor(allocation)
  const receipt = allocation && row && captureFor(allocation.owner)?.receipts.get(allocationKey(row))
  if (tab || page.kind === 'choose-grant') {
    add('return', page.kind === 'choose-grant' ? 'Select grant' : 'Open', () => openRow(listSelection()))
    if (enabled() && (tab === 'workers' || tab === 'grants')) {
      if (props.agentIds.length) add('g', 'New grant', startGrant)
      if (tab === 'workers') add('d', 'Delegate', () => { delete selected.current['choose-grant']; push({ kind: 'choose-grant' }) })
    }
    if (tab === 'worktrees' && owner && canObserveWorktrees(owner)) {
      if (canChangeWorktrees(owner)) {
        if (props.agentIds.length) add('n', 'Preview allocation', () => startAllocation(owner))
        if (observedWorktrees?.marked.size) {
          add('a', 'Manual review', () => decide(owner, 'review-manual-integration'))
          if (owner.landingAvailable && observedWorktrees.marked.size >= 2) add('l', 'Publish landing', () => landWorktrees(owner))
          add('k', 'Keep separate', () => decide(owner, 'keep-separate'))
        }
      }
      add('r', observedWorktrees ? 'Refresh' : 'Read local allocations', () => setNotice(refreshWorktrees(owner)))
    }
  } else if (page.kind === 'worker' && worker) {
    const sections = workerSections(worker)
    if (sections.length) add('o', 'Open evidence', () => showDocument(`worker:${workerKey(worker)}:evidence`, `${workerName(worker)} · ${freshnessLabel(worker)}`, sections, worker))
    add('i', 'Details', () => showDocument(`worker:${workerKey(worker)}:details`, `${workerName(worker)} · details`, [['Identity', [
      ...detailsOfWorker(worker), ...(worker.observedAt !== undefined ? [`Observed ${timestamp(worker.observedAt)}`] : []),
    ].join('\n')]], worker))
    const related = owner && observedWorktrees?.rows.find((item) => item.worker && workerKey(item.worker) === workerKey(worker))
    if (related && owner) add('w', 'Worktree', () => { const target = { owner, row: related }; loadReceipt(target); push({ kind: 'worktree', target }) })
    actions.push(...workerActions(worker))
  } else if (page.kind === 'grant' && grant) actions.push(...grantActions(grant))
  else if (page.kind === 'worktree' && allocation && row) {
    const { owner } = allocation
    const isolatedWorker = row.worker
    const sections = isolatedWorker ? workerSections(isolatedWorker) : []
    if (receipt?.receipt) sections.push(['Exact Worktree receipt', receiptLines(receipt.receipt).join('\n')])
    if (sections.length) add('o', 'Open evidence', () => showDocument(`allocation:${allocationKey(row)}:evidence`, `${row.source.ref} · Worktree evidence`, sections, isolatedWorker))
    add('i', 'Details', () => showDocument(`allocation:${allocationKey(row)}:details`, 'Worktree details', [['Identity', [
      ...detailsOfWorktree(row), ...(row.grant ? detailsOfGrant(row.grant) : []), ...(isolatedWorker ? detailsOfWorker(isolatedWorker) : []),
    ].join('\n')]]))
    const review = receipt?.receipt
    if (review && !receipt?.reason && row.phase === 'allocated') {
      add('space', 'Mark receipt', () => {
        const marked = captureFor(owner)?.marked
        if (!marked) return
        if (marked.get(row.id)?.receiptId === review.receiptId) { marked.delete(row.id); setNotice('Receipt unselected.') }
        else if (!marked.has(row.id) && marked.size >= 8) setNotice('Select no more than eight exact receipts.')
        else { marked.set(row.id, receiptSelection(review)); setNotice('Receipt selected.') }
        draw()
      })
      if (canChangeWorktrees(owner) && !review.changes.length) add('c', 'Remove clean', () => confirm('Remove clean worktree?', [
        ...detailsOfWorktree(row), `Receipt ${review.receiptId}`, 'Only this clean, service-owned checkout can be removed. No forced cleanup.',
      ], () => {
        if (!allocationFor(allocation)) return missing
        const result = owner.cleanup(receiptSelection(review))
        refreshWorktrees(owner)
        if (result.status !== 'removed') return `Worktree retained (${result.reason}). ${manual}`
        captureFor(owner)?.marked.delete(row.id)
        return 'Worktree removed.'
      }, owner))
    }
    actions.push(...worktreeActions(allocation))
    if (canObserveWorktrees(owner)) add('r', 'Refresh', () => {
      setNotice(refreshWorktrees(owner))
      const fresh = allocationFor(allocation)
      if (fresh) loadReceipt({ owner, row: fresh })
    })
  }

  const moveField = (form: Form, shift: boolean) => {
    form.index = (form.index + (shift ? form.fields.length - 1 : 1)) % form.fields.length
    draw()
  }
  function formKey(form: Form, key: KeyEvent) {
    if (!active(form)) return false
    if (key.name === 'escape' || key.name === 'tab' || (key.ctrl && key.name === 'u')) {
      key.preventDefault()
      if (key.name === 'escape') back()
      else if (key.name === 'tab') moveField(form, key.shift)
      else if (!form.fields[form.index]?.options) { form.fields[form.index]!.value = inputValue(); draw() }
      return true
    }
    return false
  }
  useKeyboard((key) => {
    if (!active(page) || key.defaultPrevented || page.kind === 'reader') return
    if (page.kind === 'form') {
      const field = page.fields[page.index]!
      if (!field.options || formKey(page, key)) return  // Text fields own editing and submission.
      if (key.name === 'return') review(page)
      else if ((key.name === 'left' || key.name === 'right') && field.options.length) {
        const step = key.name === 'left' ? -1 : 1
        field.value = inputValue(field.options[(field.options.indexOf(field.value.text) + step + field.options.length) % field.options.length])
        draw()
      } else return
    } else if (key.ctrl || key.meta || key.option) return
    else if (key.name === 'escape') back()
    else if (page.kind === 'confirm' && key.name === 'y') finish(page)
    else if (listType && (key.name === 'up' || key.name === 'down')) {
      const at = items.findIndex(({ id }) => id === listSelection())
      const next = items[at < 0 ? 0 : Math.max(0, Math.min(items.length - 1, at + (key.name === 'down' ? 1 : -1)))]
      if (next) choose(listType, next.id)
    } else if (tab && key.name === 'w') switchTab('worktrees')
    else if ((tab === 'workers' || tab === 'grants') && key.name === 'tab') switchTab(tab === 'workers' ? 'grants' : 'workers')
    else if (scroll.current && ['up', 'down', 'pageup', 'pagedown'].includes(key.name)) {
      const size = key.name.startsWith('page') ? Math.max(1, scroll.current.viewport.height - 1) : 1
      scroll.current.scrollTop += (key.name === 'up' || key.name === 'pageup' ? -1 : 1) * size
    } else {
      const name = key.name === 'enter' ? 'return' : key.name === 'i' && listType ? 'return' : key.name
      // Resolve the row synchronously after an arrow key in the same input batch.
      const command = [...actions, ...selectedRowActions()].find((action) => action.key === name)
      if (command) command.run()
      else if (name === 'return' && page.kind !== 'confirm' && actions.some((a) => a.key === 'o')) actions.find((a) => a.key === 'o')?.run()
      else if (enabled() && name === 'r' && (tab === 'workers' || page.kind === 'worker')) setNotice('Reassign needs a confirmed terminal receipt or proof the worker never launched.')
      else if (enabled() && name === 'c' && page.kind === 'worktree' && receipt?.receipt?.changes.length) setNotice('Worktree retained (dirty). No cleanup was attempted.')
      else return
    }
    key.preventDefault()
  })

  useEffect(() => {
    if (!owner || props.suspended || !observedWorktrees || (tab !== 'worktrees' && page.kind !== 'worktree')) return
    const poll = setInterval(() => { refreshWorktrees(owner) }, 1500)
    return () => clearInterval(poll)
  }, [owner, props.suspended, tab, page, observedWorktrees])

  if (page.kind === 'reader') return <OutputReaderScreen key={page.document.id} initialDocument={page.document} messages={[]} suspended={props.suspended} onClose={() => { if (active(page)) back() }} />
  if (props.suspended) return null
  const button = (label: string, run: () => void, key = label) => <Button key={key} focusable={false} onClick={() => { if (active(page)) run() }}>
    <text fg={theme.primary} wrapMode="none">{label}</text>
  </Button>
  const text = (value: string, fg = theme.foreground, key?: string) => <text key={key} fg={fg} wrapMode="char" flexShrink={0}>{clean(value)}</text>
  const bar = (children: React.ReactNode) => <box flexDirection="row" flexWrap="wrap" gap={1} flexShrink={0}>{children}</box>
  const title = (value: string) => text(value, theme.primary)
  const body = (value: string) => <scrollbox ref={attachScroll} flexGrow={1} minHeight={0} scrollX={false}>{text(value)}</scrollbox>
  const actionLabel = ({ key, label }: Action) => `${({ return: 'Enter', space: 'Space' } as Record<string, string>)[key] ?? key.toUpperCase()} ${label}`
  const statusTone = (w: Worker) => w.terminal?.outcome === 'failed' ? theme.error : w.phase === 'cleanup-unconfirmed' || w.blockedOnApproval || w.stopping ? theme.warning : theme.foreground
  const workerSummary = (w: Worker) => {
    const events = progress(w)
    const phase = events.findLast((event) => event.kind === 'phase')
    const summary = w.terminal?.summary || w.output
    return [phase && `Current step: ${singleLine(phase.label)}`, ...events.filter((entry) => entry !== phase).slice(-4).map(progressLine),
      w.phase === 'settled' && w.terminal && w.cleanup !== 'unconfirmed' && 'Cleanup confirmed · validation outcome not reported.',
      w.taskAcceptance && `Task acceptance: ${w.taskAcceptance}`,
      w.omittedEvents && `${w.omittedEvents} older events omitted by the source.`,
      summary ? `Preview: ${sliceTextCells(singleLine(summary), 0, 140)}` : w.detailsOmitted ? 'Model text and tool payloads were not captured.' : 'No output captured.',
    ].filter(Boolean).join('\n')
  }
  const availability = props.availabilityNotice || (!props.available ? 'Worker controls unavailable. Authorized observations are read-only.' : '')
  const selectedField = page.kind === 'form' ? page.fields[page.index]! : undefined
  return <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.background}>
    {title('Managed workers · This Lead')}
    {tab && bar([
      button(tab === 'workers' ? '[Workers]' : 'Workers', () => switchTab('workers'), 'workers'),
      button(tab === 'grants' ? '[Grants]' : 'Grants', () => switchTab('grants'), 'grants'),
      button(tab === 'worktrees' ? '[Worktrees]' : 'W Worktrees', () => switchTab('worktrees'), 'worktrees'),
    ])}
    {availability && text(availability, theme.muted)}
    {listType ? <>
      {page.kind === 'choose-grant' && title('Choose a grant · Enter selects the exact row')}
      {tab === 'worktrees' && (!owner ? text(`A local Linux Lead is required. ${manual}`, theme.muted) :
        text(observedWorktrees?.issue || (observedWorktrees ? `${observedWorktrees.marked.size} marked · detached checkouts · no automatic merge` :
          props.available ? 'Press R to read existing allocations.' : 'No retained Worktree snapshot.'), theme.muted))}
      {!items.some((item) => item.id === listSelection()) && items.length > 0 && text('No exact row selected · use ↑↓ or click a row.', theme.muted)}
      <box flexGrow={1} minHeight={0}>
        <SelectableList items={items.map(({ id, label }) => ({ id, label: sliceTextCells(singleLine(label), 0, rowWidth) }))}
          focusedIndex={items.findIndex(({ id }) => id === listSelection())}
          onSelect={({ id }) => openRow(id)} emptyMessage={tab === 'workers' ? (props.available ? 'No managed assignments observed.' : 'No worker observations available.') : tab === 'worktrees' ? 'No Worktree observations available.' : 'No grants observed.'} />
      </box>
      {bar([...actions, ...selectedRowActions()].map((a) => button(actionLabel(a), a.run, a.key)))}
      {bar([button('Esc Back', back), text('↑↓ Select' + (tab === 'workers' || tab === 'grants' ? ' · Tab Workers/Grants' : ''), theme.muted, 'help')])}
    </> : page.kind === 'confirm' ? <>
      {title(page.title)}
      {body(page.details.join('\n'))}
      {bar([button('Y Confirm', () => finish(page)), button('Esc Back', back), text('↑↓ Details', theme.muted, 'help')])}
    </> : page.kind === 'form' && selectedField ? <>
      {title(page.target.kind === 'grant' ? 'New worker grant' : page.target.kind === 'allocate' ? 'Preview detached allocation' :
        page.target.kind === 'guide' ? `Guidance to ${workerName(page.target.worker)} · ${page.target.worker.agentId}` : page.target.retry ? 'Reassign worker' : 'Delegate worker')}
      {page.target.kind === 'allocate' && text('Write with approval · 1 at a time', theme.muted)}
      {page.target.kind === 'guide' && text(`Run ${page.target.worker.runId}`, theme.muted)}
      {page.target.kind === 'delegate' && text([`Grant ${page.target.grant.id}`, access(page.target.grant.mode),
        page.target.allocation ? `Checkout ${quoted(page.target.allocation.row.cwd)}` : '', page.target.retry ? `Replaces ${workerName(page.target.retry)}` : ''].filter(Boolean).join('\n'), theme.muted)}
      {page.fields.map((f, i) => button(`${i === page.index ? '›' : ' '} ${f.label}: ${sliceTextCells(
        f.key === 'budget' && dollars(f.value.text) ? money(dollars(f.value.text)!) : f.key === 'mode' ? (f.value.text === 'write' ? 'Write' : 'Read-only') : singleLine(f.value.text) || '—', 0, Math.max(8, width - f.label.length - 5))}`,
      () => { page.index = i; draw() }, f.key))}
      {!selectedField.options && <MultilineInput key={selectedField.key} value={selectedField.value.text} cursorPosition={selectedField.value.cursorPosition}
        onChange={(value) => { if (active(page) && page.fields[page.index] === selectedField) { selectedField.value = value; draw() } }}
        onSubmit={(value) => { if (active(page) && page.fields[page.index] === selectedField) { if (value) selectedField.value = value; review(page) } }}
        onPaste={(event) => {
          if (!active(page) || page.fields[page.index] !== selectedField) return
          const { text, cursorPosition } = selectedField.value
          createTextPasteHandler(text, cursorPosition, (value) => { selectedField.value = value; draw() })(event)
        }}
        isInputActive={() => active(page) && page.fields[page.index] === selectedField}
        onKeyIntercept={(key) => page.fields[page.index] === selectedField && !key.defaultPrevented && formKey(page, key)}
        placeholder={selectedField.placeholder ?? selectedField.label} wrapWidth={width} maxHeight={selectedField.multiline ? 3 : 1} />}
      {bar([...(enabled() ? [button('Enter Review', () => review(page))] : []), button('Esc Back', back), text(`Tab Field${selectedField.options ? ' · ←→ Choose' : ''}`, theme.muted, 'help')])}
    </> : <>
      {page.kind === 'worker' && worker ? <>
        {title(`${workerName(worker)} · ${worker.agentId}`)}
        {text(`${workerState(worker)} · ${freshnessLabel(worker)}`, statusTone(worker))}
        {body(workerSummary(worker))}
      </> : page.kind === 'grant' && grant ? <>
        {title(`Grant · ${grant.roster.join(', ')}`)}
        {body([`${grantStatus(grant)} · ${access(grant.mode)}`, money(grant.capUsdMicros), `${grant.maxConcurrent} at a time`,
          `Expires ${timestamp(grant.expiresAt)}`, ...detailsOfGrant(grant)].join('\n'))}
      </> : page.kind === 'worktree' && row ? <>
        {title(row.worker ? `${workerName(row.worker)} · ${row.worker.agentId} · Worktree` : 'Worktree · detached allocation')}
        {text(row.worker ? `${workerState(row.worker)} · ${freshnessLabel(row.worker)}` : row.phase, row.worker ? statusTone(row.worker) : theme.foreground)}
        {body([receipt?.receipt ? `${receipt.reason || observedWorktrees?.issue || !props.available || row.phase !== 'allocated' ? 'Last seen receipt' : 'Exact receipt'} · ${receipt.receipt.changes.length ? `${receipt.receipt.changes.length} changed paths` : 'No changes'}` :
          receipt?.reason ? `Receipt retained (${receipt.reason}). ${manual}` : 'No receipt observed.',
          ...(receipt?.receipt?.changes.slice(0, 2).map(({ path }) => quoted(path)) ?? []),
          `Ref ${quoted(row.source.ref)}`, `Detached base ${row.source.commit}`, row.phase === 'allocating' || !row.cwd ? 'Checkout not verified' : `Checkout ${quoted(row.cwd)}`,
          row.grant ? `${grantStatus(row.grant)} grant · ${access(row.grant.mode)}\n${money(row.grant.capUsdMicros)}` : 'No grant observed.',
          row.worker ? workerSummary(row.worker) : '', 'Manual integration only · no automatic merge or review credit.',
        ].filter(Boolean).join('\n'))}
      </> : text(missing, theme.muted)}
      {bar([...actions.map((a) => button(actionLabel(a), a.run, a.key)), button('Esc Back', back), text('↑↓ Scroll', theme.muted, 'help')])}
    </>}
    {notice && text(notice, theme.primary)}
  </box>
}
