import { MAX_COORDINATION_TEXT } from '@codebuff/common/types/agent-coordination'
import { useKeyboard, useRenderer } from '@opentui/react'
import React, { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { Button } from './button'
import { MultilineInput } from './multiline-input'
import { SelectableList } from './selectable-list'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import {
  ACTIVITY_SNAPSHOT_LABEL,
  activityLine,
  activitySnapshotState,
  activityWorkerSummary,
  cleanActivityText,
} from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

import type { ActivityConnection } from '../hooks/use-served-activity'
import type { InputValue } from '../types/store'
import type { AgentActivityRow } from '../utils/agent-activity'
import type {
  AgentMailKind,
  CoordinationControl,
  CoordinationControlReply,
  CoordinationGrant,
  CoordinationItem,
  CoordinationPeer,
  CoordinationSnapshot,
} from '@codebuff/common/types/agent-coordination'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'
import type { BoxRenderable, ScrollBoxRenderable } from '@opentui/core'

export type ActivityCoordination = {
  snapshot?: CoordinationSnapshot
  error?: string
  canLink: boolean
  control(request: CoordinationControl): Promise<CoordinationControlReply>
  startTask?(task: CoordinationTaskView): Promise<boolean>
  newWorker?(): Promise<boolean> | boolean
  openManagedWorkers?(): void
}

type PeerAction = AgentMailKind | 'steer' | 'assign'
type Scope =
  | { type: 'form'; action: 'link' }
  | { type: 'form'; action: 'filter' }
  | { type: 'form'; action: PeerAction; peer: string; label: string; requestId?: string }
  | { type: 'invite'; grants: readonly CoordinationGrant[] }
  | { type: 'code'; grants: readonly CoordinationGrant[]; code: string }
  | { type: 'unlink'; peer: string; label: string }
  | { type: 'mail'; itemId: string }
  | { type: 'task'; taskId: string; action: 'review' | 'start' | 'cancel' }
  | { type: 'new-worker' }

type Tab = 'sessions' | 'inbox' | 'tasks'
const NEXT_TAB: Record<Tab, Tab> = { sessions: 'inbox', inbox: 'tasks', tasks: 'sessions' }
const INVITE_SCOPES = [
  { key: '1', grant: 'observe', description: 'Observe · share active/idle status' },
  { key: '2', grant: 'message', description: 'Message · handoff, blocker, nudge' },
  { key: '3', grant: 'steer', description: 'Steer · operator guidance to live runs' },
  { key: '4', grant: 'assign', description: 'Assign · tracked work and bounded results' },
] as const
const MAIL_KEYS = new Map<string, PeerAction>([
  ['h', 'handoff'], ['b', 'blocker'], ['n', 'nudge'], ['s', 'steer'], ['a', 'assign'],
])
const ACTION_LABELS: Record<PeerAction, string> = {
  handoff: 'Handoff', blocker: 'Blocker', nudge: 'Nudge', steer: 'Operator steer', assign: 'Offer task',
}
const STATUS_LABELS: Record<CoordinationControlReply['status'], string> = {
  ok: 'Done.', unavailable: 'Coordination unavailable.', denied: 'Action denied. Check the invite or grants.',
  full: 'Coordination capacity reached.', queued: 'Message queued.',
  'not-delivered': 'Not delivered. The peer may not have a live run.', applied: 'Steering applied.',
}
const inputValue = (text = ''): InputValue => ({ text, cursorPosition: text.length, lastEditDueToNav: false })
const scopedLabel = (label: string) => sliceTextCells(activityLine(label, 80), 0, 34)

function sharedMail(snapshot: CoordinationSnapshot, item: CoordinationItem) {
  return item.from.startsWith('agent:') || item.from === `session:${snapshot.id}` ||
    snapshot.peers.some((peer) => item.from === `session:${peer.id}` && peer.grants.includes('message'))
}

function needsAttention(item: CoordinationItem) {
  return item.kind === 'handoff' || item.kind === 'blocker' ||
    (item.completion !== undefined && item.completion.status !== 'completed')
}

const canCancelTask = ({ status }: CoordinationTaskView) => ['offered', 'accepted', 'running'].includes(status)
const canArchiveTask = ({ status }: CoordinationTaskView) => ['completed', 'partial', 'failed', 'cancelled', 'interrupted'].includes(status)

/** Render state and terminal event state share one setter. Keys may arrive before React commits. */
function useImmediateState<T>(initial: T) {
  const [value, setValue] = useState(initial)
  const ref = useRef(value)
  const set = useCallback((next: T) => { ref.current = next; setValue(next) }, [])
  return [value, set, ref] as const
}

function moveIndex(index: number, step: number, length: number) {
  return index < 0 ? 0 : Math.max(0, Math.min(length - 1, index + step))
}

type CoordinationPanelProps = {
  coordination: ActivityCoordination
  rows: readonly AgentActivityRow[]
  onClose(): void
  initialPeerId?: string
  suspended?: boolean
  /** Freshness of the chat activity rows, independent of mailbox connectivity. */
  connection?: ActivityConnection
  activityAvailable?: boolean
}

export function CoordinationPanel(props: CoordinationPanelProps) {
  const id = props.coordination.snapshot?.id
  const [owner, setOwner] = useState(id)
  // A missing observation is not a new owner. Never carry state into a different inbox.
  if (id !== undefined && id !== owner) setOwner(id)
  return <CoordinationPane key={owner} {...props} />
}

function CoordinationPane({
  coordination: { snapshot: supplied, error, canLink, control, startTask, newWorker, openManagedWorkers },
  rows, onClose, initialPeerId, suspended = false, connection, activityAvailable,
}: CoordinationPanelProps) {
  const theme = useTheme()
  const renderer = useRenderer()
  const pane = useRef<BoxRenderable>(null)
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const columns = Math.max(1, terminalWidth - 2)
  const listSize = Math.max(1, Math.min(8, terminalHeight - 10))
  const [tab, setTab, tabRef] = useImmediateState<Tab>('sessions')
  const [peerId, setPeerId, peerRef] = useImmediateState<string | null>(initialPeerId ?? null)
  const [mailId, setMailId, mailRef] = useImmediateState<string | null>(null)
  const [taskId, setTaskId, taskRef] = useImmediateState<string | null>(null)
  const [unreadOnly, setUnreadOnly, unreadRef] = useImmediateState(false)
  const [attentionOnly, setAttentionOnly, attentionRef] = useImmediateState(false)
  const [filter, setFilter, filterRef] = useImmediateState('')
  const [scope, setScope, scopeRef] = useImmediateState<Scope | null>(null)
  const [input, setInput] = useState(inputValue)
  const [taskDetail, setTaskDetail] = useState<{ id: string; lead: string; worker: string; prompt: string }>()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const busyRef = useRef(false)
  const detailScroll = useRef<ScrollBoxRenderable>(null)
  const [, setRefreshed, refreshed] = useImmediateState<CoordinationSnapshot | undefined>(undefined)
  const suppliedRef = useRef(supplied)
  suppliedRef.current = supplied
  const currentSnapshot = () => {
    const source = suppliedRef.current
    const cached = refreshed.current
    return source && cached?.id === source.id && cached.revision > source.revision ? cached : source
  }
  const canControl = canLink && !error && !suspended
  const snapshot = currentSnapshot()
  const visiblePeers = (source?: CoordinationSnapshot) => source?.peers.filter((peer) =>
    peer.id !== source.id && INVITE_SCOPES.some(({ grant }) => peer.grants.includes(grant))) ?? []
  const filterPeers = (peers: readonly CoordinationPeer[], query: string) => peers.filter(({ label }) =>
    cleanActivityText(label).toLowerCase().includes(query.toLowerCase()))
  const peers = visiblePeers(snapshot)
  const sessionIds = [null, ...filterPeers(peers, filter).map(({ id }) => id)]
  const sessionIndex = sessionIds.indexOf(peerId)
  const peer = peers.find(({ id }) => id === peerId)
  const peerLabel = (target: CoordinationPeer) => {
    const label = scopedLabel(target.label)
    return peers.some((other) => other.id !== target.id && scopedLabel(other.label) === label)
      ? `${label} #${activityLine(target.id.slice(-6), 6)}` : label
  }
  const mailbox = (source?: CoordinationSnapshot) => source?.inbox.filter((item) => sharedMail(source, item)) ?? []
  const fromPeer = (item: CoordinationItem, sender: string | null) => sender === null || item.from === `session:${sender}`
  const inbox = (items: readonly CoordinationItem[], sender: string | null, unread: boolean, attention: boolean) =>
    items.filter((item) => fromPeer(item, sender) && (!unread || !item.read) && (!attention || needsAttention(item)))
  const messages = mailbox(snapshot)
  const items = inbox(messages, peerId, unreadOnly, attentionOnly)
  const taskList = (source?: CoordinationSnapshot) => source?.tasks?.filter((task) => task.lead === source.id || task.worker === source.id) ?? []
  const tasks = taskList(snapshot)
  const indexOf = (entries: readonly { id: string }[], id: string | null) => entries.findIndex((entry) => entry.id === id)
  const scopedTask = scope?.type === 'task' ? tasks.find(({ id }) => id === scope.taskId) : undefined
  const opened = scope?.type === 'mail'
    ? messages.find((item) => item.id === scope.itemId && fromPeer(item, peerId)) : undefined
  const promptFor = (task: CoordinationTaskView) => taskDetail?.id === task.id &&
    taskDetail.lead === task.lead && taskDetail.worker === task.worker ? taskDetail.prompt : undefined

  // Pin the default row once it is shown. An old non-null ID may be missing
  // because of a refresh or filter; never replace it with an incidental neighbor.
  const firstItem = items[0]?.id
  const firstTask = tasks[0]?.id
  useLayoutEffect(() => {
    if (suspended || scope) return
    if (tab === 'inbox' && mailId === null && mailRef.current === null && firstItem !== undefined) setMailId(firstItem)
    if (tab === 'tasks' && taskId === null && taskRef.current === null && firstTask !== undefined) setTaskId(firstTask)
  }, [suspended, scope, tab, firstItem, firstTask, mailId, mailRef, taskId, taskRef, setMailId, setTaskId])

  useLayoutEffect(() => {
    if (!suspended) return
    if (pane.current?.hasFocusedDescendant) renderer.currentFocusedRenderable?.blur()
    const current = scopeRef.current
    if (current?.type === 'task' && current.action === 'start') setScope({ ...current, action: 'review' })
    else if (current?.type === 'invite' || current?.type === 'code' || current?.type === 'unlink' ||
        current?.type === 'new-worker' || (current?.type === 'task' && current.action === 'cancel') ||
        (current?.type === 'form' && current.action === 'link')) {
      setInput(inputValue())
      setScope(null)
    }
  }, [renderer, suspended, scopeRef, setScope])

  const finish = (expected: Scope, next: Scope | null = null) => {
    if (scopeRef.current === expected) setScope(next)
  }
  const open = (next: Scope) => { setNotice(''); setScope(next) }
  const selectPeer = (id: string | null) => {
    if (suspended || peerRef.current === id) return
    setPeerId(id)
    setMailId(null)
  }
  const run = async (request: CoordinationControl, onSuccess?: (reply: CoordinationControlReply) => void) => {
    const source = currentSnapshot()
    if (suspended || !source || busyRef.current) return
    if (error) { setNotice('Last seen only. Reconnect to take action.'); return }
    if (!canLink && request.op !== 'read') return
    busyRef.current = true
    setBusy(true)
    setNotice('')
    const accept = (next: CoordinationSnapshot) => {
      const latest = currentSnapshot()
      if (source.id === latest?.id && next.id === latest.id && next.revision > latest.revision) setRefreshed(next)
    }
    try {
      const reply = await control(request)
      if (reply.snapshot) accept(reply.snapshot)
      const detail = request.op === 'task' && request.command.action === 'detail'
      if (!detail || reply.status !== 'ok')
        setNotice(reply.message ? cleanActivityText(reply.message) : STATUS_LABELS[reply.status])
      if (!['ok', 'queued', 'applied'].includes(reply.status)) return
      onSuccess?.(reply)
      if (!detail && !reply.snapshot && ['read', 'link', 'unlink', 'role', 'task'].includes(request.op)) {
        try {
          const refresh = await control({ op: 'snapshot' })
          if (refresh.snapshot) accept(refresh.snapshot)
        } catch { setNotice('Action succeeded; session list could not refresh.') }
      }
    } catch { setNotice('Coordination request failed. Try again.') }
    finally { busyRef.current = false; setBusy(false) }
  }

  const markRead = (id: string) => {
    const target = mailbox(currentSnapshot()).find((item) => item.id === id && fromPeer(item, peerRef.current))
    if (target && !target.read) void run({ op: 'read', ids: [target.id] })
  }
  const openTask = (task: CoordinationTaskView, action: 'review' | 'cancel') => {
    setTaskDetail(undefined)
    const next: Scope = { type: 'task', taskId: task.id, action }
    open(next)
    if (action !== 'review' || !canControl) return
    void run({ op: 'task', command: { action: 'detail', id: task.id } }, (reply) => {
      if (scopeRef.current === next && reply.task?.id === task.id && reply.task.lead === task.lead &&
          reply.task.worker === task.worker && reply.taskPrompt)
        setTaskDetail({ id: task.id, lead: task.lead, worker: task.worker, prompt: reply.taskPrompt })
    })
  }
  const closeForm = () => { setInput(inputValue()); setScope(null); setNotice('') }
  const submit = (latest?: InputValue) => {
    const current = scopeRef.current
    if (suspended || current?.type !== 'form' || busyRef.current) return
    const text = (latest ?? input).text
    if (current.action === 'filter') {
      setFilter(cleanActivityText(text).trim()); closeForm(); return
    }
    if (!text.trim() || text.length > MAX_COORDINATION_TEXT) {
      setNotice(`Enter 1–${MAX_COORDINATION_TEXT} characters.`); return
    }
    const source = currentSnapshot()
    if (current.action === 'link') {
      void run({ op: 'link', code: text.trim() }, () => {
        if (scopeRef.current === current) { setInput(inputValue()); finish(current) }
      })
    } else if ('peer' in current) {
      const target = visiblePeers(source).find(({ id }) => id === current.peer)
      if (!target || !target.grants.includes(current.action === 'steer' ? 'steer' : current.action === 'assign' ? 'assign' : 'message')) {
        setNotice('The selected peer no longer grants this action.'); return
      }
      if (current.action === 'assign') {
        if (source?.role !== 'lead' || !current.requestId) return
        void run({ op: 'task', command: { action: 'offer', peer: current.peer, text, requestId: current.requestId } }, () => {
          if (scopeRef.current === current) { setTab('tasks'); finish(current) }
        })
      } else {
        void run(current.action === 'steer' ? { op: 'steer', peer: current.peer, text } :
          { op: 'send', peer: current.peer, kind: current.action, text }, () => finish(current))
      }
    }
  }

  const canStart = (task: CoordinationTaskView | undefined, source?: CoordinationSnapshot) =>
    canControl && !!startTask && !!task && task.status === 'accepted' && task.worker === source?.id && !!promptFor(task)
  const armStart = () => {
    const current = scopeRef.current
    const source = currentSnapshot()
    if (current?.type !== 'task' || current.action !== 'review' || busyRef.current ||
        !canStart(taskList(source).find(({ id }) => id === current.taskId), source)) return
    open({ ...current, action: 'start' })
  }
  const launch = async (expected: Scope, start: () => Promise<boolean> | boolean) => {
    busyRef.current = true
    setBusy(true)
    try {
      const started = await start()
      setNotice(started ? '' : 'This chat is busy or not ready. Try again when idle.')
      if (started) finish(expected)
    } catch { setNotice('Could not open the worker turn. Check the session and try again.') }
    finally { busyRef.current = false; setBusy(false) }
  }
  const confirm = () => {
    const current = scopeRef.current
    // A confirmation must have actually rendered before it can dispatch.
    if (!current || current !== scope || !canControl || busyRef.current) return
    const source = currentSnapshot()
    if (!source) return
    if (current.type === 'task') {
      const exact = taskList(source).find(({ id }) => id === current.taskId)
      if (current.action === 'start' && exact && startTask && canStart(exact, source))
        void launch(current, () => startTask(exact))
      else if (current.action === 'cancel' && exact && canCancelTask(exact))
        void run({ op: 'task', command: { action: 'cancel', id: exact.id } }, () => finish(current))
      else if (current.action !== 'review') setNotice('The exact task is no longer eligible.')
    } else if (current.type === 'new-worker' && newWorker) void launch(current, newWorker)
    else if (current.type === 'unlink' && visiblePeers(source).some(({ id }) => id === current.peer))
      void run({ op: 'unlink', peer: current.peer }, () => finish(current))
  }
  const back = () => {
    if (suspended) return
    const current = scopeRef.current
    if (current?.type === 'task' && current.action === 'start') open({ ...current, action: 'review' })
    else if (current) closeForm()
    else onClose()
  }

  useKeyboard((key) => {
    const current = scopeRef.current
    if (suspended || key.defaultPrevented || key.ctrl || key.meta || key.option || current?.type === 'form') return
    const name = key.name
    const step = name === 'up' ? -1 : name === 'down' ? 1 : name === 'pageup' ? -listSize : name === 'pagedown' ? listSize : 0
    const source = currentSnapshot()
    if (name === 'escape' || (!current && (name === 'c' || name === 'f8'))) back()
    else if (current) {
      if (step && detailScroll.current) {
        const scroll = detailScroll.current
        scroll.scrollTop += name.startsWith('page') ? Math.sign(step) * Math.max(1, scroll.viewport.height - 1) : step
      } else if (current.type === 'task' && current.action === 'review' && name === 's') armStart()
      else if (current.type === 'mail' && name === 'r') markRead(current.itemId)
      else if (current.type === 'code' && name === 'return') back()
      else if (current.type === 'invite' && canControl && !busyRef.current) {
        const entry = INVITE_SCOPES.find((choice) => choice.key === name)
        if (entry) setScope({ type: 'invite', grants: current.grants.includes(entry.grant)
          ? current.grants.filter((grant) => grant !== entry.grant) : [...current.grants, entry.grant] })
        else if (name === 'return') {
          if (!current.grants.length) setNotice('Choose at least one scope.')
          else void run({ op: 'invite', grants: current.grants }, ({ code }) => {
            if (code) finish(current, { type: 'code', grants: current.grants, code })
            else setNotice('No invite code was returned.')
          })
        }
      } else if (name === 'return') confirm()
    } else if (name === 'm' && openManagedWorkers && !busyRef.current) openManagedWorkers()
    else if (name === 'tab') { setTab(NEXT_TAB[tabRef.current]); setNotice('') }
    else if (!source) return
    else if (tabRef.current === 'tasks') {
      const entries = taskList(source)
      const index = indexOf(entries, taskRef.current)
      const task = entries[index]
      if (step) { const next = entries[moveIndex(index, step, entries.length)]; if (next) setTaskId(next.id) }
      else if (['return', 'i', 's', 'a', 'x', 'r'].includes(name)) {
        if (!task) setNotice('Selected task is unavailable. Choose a task.')
        else if ((name === 'return' || name === 'i' || name === 's') && !busyRef.current) openTask(task, 'review')
        else if (name === 'a' && task.worker === source.id && task.status === 'offered')
          void run({ op: 'task', command: { action: 'accept', id: task.id } })
        else if (name === 'x' && canControl && !busyRef.current && canCancelTask(task)) openTask(task, 'cancel')
        else if (name === 'r' && task.lead === source.id && canArchiveTask(task))
          void run({ op: 'task', command: { action: 'archive', id: task.id } })
      } else return
    } else if (tabRef.current === 'inbox') {
      const entries = inbox(mailbox(source), peerRef.current, unreadRef.current, attentionRef.current)
      const index = indexOf(entries, mailRef.current)
      const item = entries[index]
      if (step) { const next = entries[moveIndex(index, step, entries.length)]; if (next) setMailId(next.id) }
      else if (name === 'u') setUnreadOnly(!unreadRef.current)
      else if (name === 't') setAttentionOnly(!attentionRef.current)
      else if (name === 'a') selectPeer(null)
      else if (name === 'return' || name === 'r') {
        if (!item) setNotice('Selected item is unavailable. Choose an inbox item.')
        else if (name === 'return') {
          open({ type: 'mail', itemId: item.id })
          if (!error) markRead(item.id)
        } else markRead(item.id)
      } else return
    } else {
      const linked = filterPeers(visiblePeers(source), filterRef.current)
      const ids = [null, ...linked.map(({ id }) => id)]
      const index = ids.indexOf(peerRef.current)
      const target = index > 0 ? linked[index - 1] : undefined
      const action = MAIL_KEYS.get(name)
      if (step) selectPeer(ids[moveIndex(index, step, ids.length)] ?? null)
      else if (name === 'f' && !busyRef.current) { setInput(inputValue(filterRef.current)); open({ type: 'form', action: 'filter' }) }
      else if (canControl && !busyRef.current) {
        if (name === 'k') { setInput(inputValue()); open({ type: 'form', action: 'link' }) }
        else if (name === 'g') open({ type: 'invite', grants: [] })
        else if (name === 'x' && target) open({ type: 'unlink', peer: target.id, label: peerLabel(target) })
        else if (name === 'l' && index === 0) void run({ op: 'role', role: source.role === 'lead' ? 'orchestrator' : 'lead' })
        else if (name === 'w' && index === 0 && newWorker) open({ type: 'new-worker' })
        else if (target && action && (action === 'assign' ? source.role === 'lead' && target.grants.includes('assign') :
          target.grants.includes(action === 'steer' ? 'steer' : 'message'))) {
          setInput(inputValue())
          open({ type: 'form', action, peer: target.id, label: peerLabel(target),
            ...(action === 'assign' && { requestId: crypto.randomUUID() }) })
        } else return
      } else return
    }
    key.preventDefault()
  })

  const fit = (text: string, width = columns) => sliceTextCells(text, 0, Math.max(1, width))
  const line = (text: string, primary = false, select?: () => void, id?: string) => (
    <text key={id} fg={primary ? theme.primary : theme.foreground} wrapMode="none" flexShrink={0}
      onMouseDown={suspended ? undefined : select}>{fit(text)}</text>
  )
  const actionButton = (label: string, click: () => void) => (
    <Button onClick={suspended ? undefined : click} focusable={false} flexShrink={0}>{line(label, true)}</Button>
  )
  const freshness = activitySnapshotState(connection, activityAvailable)
  const sessionStart = Math.max(0, Math.min(sessionIndex - Math.floor(listSize / 2), sessionIds.length - listSize))
  const newestRoot = rows.find(({ agentId }) => agentId === undefined)
  const inboxHint = `${unreadOnly ? 'U Unread [on]' : 'U Unread'} · ${attentionOnly ? 'T Attention [on]' : 'T Attention'}`
  const taskTitle = scopedTask && activityLine(scopedTask.title, 120)
  const prompt = scopedTask && promptFor(scopedTask)
  const taskPeer = scopedTask && peers.find(({ id }) => id === (scopedTask.worker === snapshot?.id ? scopedTask.lead : scopedTask.worker))
  const peerStatus = peer?.grants.includes('observe') && peer.active !== undefined
    ? error ? `Last seen ${peer.active ? 'active' : 'idle'}` : peer.active ? 'Active' : 'Idle' : 'Not shared'
  const target = scope && 'peer' in scope ? peers.find(({ id }) => id === scope.peer) : undefined

  return (
    <box ref={pane} flexDirection="column" flexGrow={1} minHeight={0} paddingLeft={1} paddingRight={1}
      visible={!suspended} backgroundColor={theme.background ?? 'transparent'}>
      {line(`Sessions + inbox${snapshot ? ` · ${messages.filter(({ read }) => !read).length} unread` : ''}${snapshot && error ? ' · Last seen' : ''}`, true)}
      {scope?.type === 'form' ? <>
        {line(scope.action === 'filter' ? 'Filter linked sessions by label' : scope.action === 'link' ?
          'Enter invite code from a trusted session' : `${ACTION_LABELS[scope.action]} → ${scope.label}`, true)}
        {line(scope.action === 'link' ? 'Links use the scopes chosen by the inviter.' : scope.action === 'filter' ?
          'An empty filter shows all linked sessions.' : !target ? 'Exact peer unavailable. Draft not sent.' :
          scope.action === 'steer' ? "Targets the peer's current live run, not a pinned run." :
          scope.action === 'assign' ? 'Offer only. The worker must accept and start.' : 'This does not start a new turn.')}
        {line('Enter confirm · Shift+Enter new line · Esc back')}
        <MultilineInput value={input.text} cursorPosition={input.cursorPosition} focused={!suspended}
          pasteEnabled={!suspended && !busy} isInputActive={() => !suspended && scopeRef.current === scope}
          onChange={setInput} onSubmit={submit} onPaste={createTextPasteHandler(input.text, input.cursorPosition, setInput)}
          placeholder={scope.action === 'link' ? 'Paste invite code…' : 'Type here…'}
          maxHeight={Math.max(1, Math.min(6, terminalHeight - 7))} wrapWidth={columns}
          onKeyIntercept={(key) => {
            if (key.name !== 'escape' && !busyRef.current) return false
            if (key.name === 'escape') closeForm()
            key.preventDefault(); return true
          }} />
      </> : scope?.type === 'invite' ? <>
        {line('Generate invite · choose the shared scopes', true)}
        {INVITE_SCOPES.map(({ key, grant, description }) => line(
          `[${scope.grants.includes(grant) ? 'x' : ' '}] ${key} ${description}`, false, undefined, grant))}
        {line('Enter confirm invite · Esc cancel')}
      </> : scope?.type === 'code' ? <>
        {line('Invite code · share only with the intended peer', true)}
        {line(cleanActivityText(scope.code), true)}
        {line(`Granted scopes: ${scope.grants.join(', ')}`)}
        {line('Enter or Esc done')}
      </> : scope?.type === 'unlink' || scope?.type === 'new-worker' ? <>
        {line(scope.type === 'unlink' ? `Unlink ${scope.label}?` : 'Open a separate worker chat?', true)}
        {line(scope.type === 'unlink' ? 'Revokes access and mail shared by this link.' : 'Keeps this chat. Does not start work.')}
        {canControl && (scope.type !== 'unlink' || target) && actionButton(scope.type === 'unlink' ? 'Enter unlink' : 'Enter create worker', confirm)}
        {line('Esc cancel')}
      </> : scope?.type === 'task' ? <>
        {line(scopedTask ? `${scope.action === 'start' ? 'Start' : scope.action === 'cancel' ? 'Cancel' : 'Task'} · ${scopedTask.status} · ${taskTitle}` : 'Task is unavailable.', true)}
        {scopedTask && line(`${scopedTask.worker === snapshot?.id ? 'From Lead' : 'To worker'}${taskPeer ? `: ${peerLabel(taskPeer)}` : ''} · Task ${activityLine(scopedTask.id.slice(-8), 8)}`)}
        {scopedTask && <scrollbox ref={detailScroll} flexGrow={1} minHeight={0} scrollX={false}>
          <text fg={theme.foreground} wrapMode="char">{cleanActivityText([prompt ?? scopedTask.title, scopedTask.summary].filter(Boolean).join('\n\n'))}</text>
        </scrollbox>}
        {scope.action === 'start' ? <>
          {canStart(scopedTask, snapshot) ? actionButton('Enter start', confirm) : line('The exact task can no longer start.')}
          {line('Uses this worker’s approvals · Esc review')}
        </> : scope.action === 'cancel' ? <>
          {scopedTask && canControl && canCancelTask(scopedTask) && actionButton('Enter request cancellation', confirm)}
          {line('Esc tasks')}
        </> : <>
          {canStart(scopedTask, snapshot) && actionButton('S Start…', armStart)}
          {scopedTask?.status === 'accepted' && !prompt && line(busy ? 'Fetching verified instructions…' : 'No verified instructions. Reopen Review to retry.')}
          {line('↑↓ Scroll · PgUp/PgDn Page · Esc tasks')}
        </>}
      </> : scope?.type === 'mail' ? <>
        {line(opened ? `${opened.kind} · ${activityLine(opened.label, 35)} · ${opened.read ? 'Read' : 'Unread'}` : 'This item is no longer shared.', true)}
        {line('↑↓ Scroll · PgUp/PgDn Page · R mark read · Esc inbox')}
        {opened && <scrollbox ref={detailScroll} flexGrow={1} minHeight={0} scrollX={false}>
          <text fg={theme.foreground} wrapMode="char">{cleanActivityText(opened.text)}</text>
        </scrollbox>}
      </> : !snapshot ? <>
        {line('No snapshot · Coordination inbox')}
        {line('C/Esc Back')}
      </> : tab === 'sessions' ? <>
        {line('↑↓ Select · Tab Inbox · C/Esc Back')}
        {line(`F Filter linked${canControl ? ' · K Link · G Invite' : ''}${filter ? ` · Filter: ${activityLine(filter, 24)}` : ''}`)}
        {freshness === 'live' ? line(`Live chat workers: ${activityWorkerSummary(rows)}`) : line(`Current chat activity: ${ACTIVITY_SNAPSHOT_LABEL[freshness]}`)}
        {sessionIds.slice(sessionStart, sessionStart + listSize).map((id) => {
          const linked = peers.find((target) => target.id === id)
          return line(`${id === peerId ? '› ' : '  '}${linked ? `Linked · ${peerLabel(linked)}` : `Own · ${scopedLabel(snapshot.label)} · All senders`}`,
            id === peerId, () => selectPeer(id), id === null ? 'own' : `peer:${id}`)
        })}
        {sessionIndex < 0 ? line('Selected linked session unavailable in this list.') : <>
          {peer && line(`Peer status: ${peerStatus}`)}
          {line(`Role: ${(peer?.role ?? snapshot.role) === 'lead' ? 'Lead' : 'Orchestrator'}${peer ? ` · Scopes: ${peer.grants.join(', ')}` : ''}`)}
          {!peer && freshness === 'live' && line(newestRoot && newestRoot.status !== 'Idle' ? `Latest captured turn: ${newestRoot.status}` :
            rows.some(({ agentId }) => agentId !== undefined) ? 'No captured root turn.' : 'Current chat activity: Idle')}
          {canControl && (peer ? line([
            peer.grants.includes('message') && 'H handoff · B blocker · N nudge', peer.grants.includes('steer') && 'S steer',
            snapshot.role === 'lead' && peer.grants.includes('assign') && 'A offer', 'X unlink',
          ].filter(Boolean).join(' · ')) : line(`L ${snapshot.role === 'lead' ? 'clear' : 'set'} Lead${newWorker ? ' · W new worker' : ''}`))}
        </>}
        {openManagedWorkers && actionButton("M This Lead's workers", () => { if (!busyRef.current) openManagedWorkers() })}
      </> : tab === 'tasks' ? <>
        {line('Tasks · ↑↓ Select · Tab Sessions · C/Esc Back', true)}
        {line('Enter Review · A Accept · X Cancel · R Acknowledge')}
        <SelectableList maxHeight={Math.max(1, Math.min(tasks.length, listSize))} focusedIndex={indexOf(tasks, taskId)}
          items={tasks.map((entry) => ({ id: entry.id, label: fit(`${entry.worker === snapshot.id ? 'Incoming' : 'Assigned'} · ${entry.status} · ${activityLine(entry.title, 72)}`, columns - 4) }))}
          emptyMessage="No tracked assignments for this session."
          onSelect={({ id }) => { if (!suspended) { setTaskId(id); setNotice('') } }} />
        {taskId !== null && indexOf(tasks, taskId) < 0 && line('Selected task is unavailable. Choose another.')}
      </> : <>
        {line('Inbox · ↑↓ Select · Tab Tasks · C/Esc Back', true)}
        {line('Enter View · R Mark read')}
        {line(inboxHint)}
        {line(peerId === null ? 'Local inbox · All senders' : `Local inbox · From ${peer ? peerLabel(peer) : 'unavailable linked sender'}`, true)}
        {peerId !== null && actionButton('A All senders', () => selectPeer(null))}
        <SelectableList maxHeight={Math.max(1, Math.min(items.length, listSize))} focusedIndex={indexOf(items, mailId)}
          items={items.map((entry) => ({ id: entry.id, label: fit(`${entry.read ? ' ' : '*'} ${entry.completion?.status ?? entry.kind} · ${activityLine(entry.label, 16)}: ${activityLine(entry.text, 75)}`, columns - 4) }))}
          emptyMessage="No inbox items match."
          onSelect={({ id }) => { if (!suspended) { setMailId(id); setNotice('') } }} />
        {mailId !== null && indexOf(items, mailId) < 0 && line('Selected item is unavailable. Choose another.')}
      </>}
      {error && line(activityLine(error, 150))}
      {(busy || notice) && line(busy ? 'Working…' : notice)}
    </box>
  )
}
