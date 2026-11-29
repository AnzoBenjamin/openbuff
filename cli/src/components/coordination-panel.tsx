import { MAX_COORDINATION_TEXT } from '@codebuff/common/types/agent-coordination'
import { useKeyboard } from '@opentui/react'
import React, { useRef, useState } from 'react'

import { MultilineInput } from './multiline-input'
import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import { activityLine, cleanActivityText } from '../utils/agent-activity'
import { createTextPasteHandler } from '../utils/strings'
import { sliceTextCells } from '../utils/text-boundaries'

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
import type { ScrollBoxRenderable } from '@opentui/core'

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
type FormAction = PeerAction | 'link' | 'filter'
type Scope =
  | { type: 'form'; action: 'link' | 'filter' }
  | { type: 'form'; action: PeerAction; peer: string; requestId?: string }
  | { type: 'invite'; grants: readonly CoordinationGrant[] }
  | { type: 'code'; grants: readonly CoordinationGrant[]; code: string }
  | { type: 'unlink'; peer: string }
  | { type: 'mail'; item: CoordinationItem }
  | { type: 'task'; taskId: string; action: 'inspect' | 'start' | 'cancel' }
  | { type: 'new-worker' }

const INVITE_SCOPES = [
  {
    key: '1',
    grant: 'observe',
    description: 'Observe · share active/idle status',
  },
  {
    key: '2',
    grant: 'message',
    description: 'Message · handoff, blocker, nudge',
  },
  {
    key: '3',
    grant: 'steer',
    description: 'Steer · operator guidance to live runs',
  },
  {
    key: '4',
    grant: 'assign',
    description: 'Assign · tracked work and bounded result sharing',
  },
] as const
const MAIL_KEYS = new Map<string, PeerAction>([
  ['h', 'handoff'],
  ['b', 'blocker'],
  ['n', 'nudge'],
  ['s', 'steer'],
])
const ACTION_LABELS: Record<PeerAction, string> = {
  handoff: 'Handoff',
  blocker: 'Blocker',
  nudge: 'Nudge',
  steer: 'Operator steer',
  assign: 'Offer task',
}
const STATUS_LABELS: Record<CoordinationControlReply['status'], string> = {
  ok: 'Done.',
  unavailable: 'Coordination unavailable.',
  denied: 'Action denied. Check the invite or grants.',
  full: 'Coordination capacity reached.',
  queued: 'Message queued.',
  'not-delivered': 'Not delivered. The peer may not have a live run.',
  applied: 'Steering applied.',
}
const inputValue = (text = ''): InputValue => ({
  text,
  cursorPosition: text.length,
  lastEditDueToNav: false,
})

function isSharedMail(snapshot: CoordinationSnapshot, item: CoordinationItem) {
  return (
    item.from.startsWith('agent:') ||
    item.from === `session:${snapshot.id}` ||
    snapshot.peers.some(
      (peer) =>
        item.from === `session:${peer.id}` && peer.grants.includes('message'),
    )
  )
}

function needsAttention(item: CoordinationItem) {
  return (
    item.kind === 'handoff' ||
    item.kind === 'blocker' ||
    (item.completion !== undefined && item.completion.status !== 'completed')
  )
}

function hasGrant(peer: CoordinationPeer | undefined, action: PeerAction) {
  return (
    peer?.grants.includes(action === 'steer' ? 'steer' : action === 'assign' ? 'assign' : 'message') ?? false
  )
}

function workerSummary(rows: readonly AgentActivityRow[]) {
  const counts = new Map<AgentActivityRow['status'], number>()
  for (const { status } of rows.slice(1))
    counts.set(status, (counts.get(status) ?? 0) + 1)
  const attention =
    (counts.get('Failed') ?? 0) +
    (counts.get('Partial') ?? 0) +
    (counts.get('Cancelled') ?? 0) +
    (counts.get('Last seen running') ?? 0) +
    (counts.get('Cleanup unconfirmed') ?? 0)
  return (
    [
      counts.get('Running') && `${counts.get('Running')} running`,
      counts.get('Starting') && `${counts.get('Starting')} starting`,
      attention > 0 && `${attention} need attention`,
      counts.get('Complete') && `${counts.get('Complete')} complete`,
    ]
      .filter(Boolean)
      .join(' · ') || 'none captured'
  )
}

const scopedLabel = (label: string) =>
  sliceTextCells(activityLine(label, 80), 0, 34)

export function CoordinationPanel({
  coordination: { snapshot: supplied, error, canLink, control, startTask, newWorker, openManagedWorkers },
  rows,
  onClose,
  initialPeerId,
}: {
  coordination: ActivityCoordination
  rows: readonly AgentActivityRow[]
  onClose(): void
  initialPeerId?: string
}) {
  const theme = useTheme()
  const { terminalWidth, terminalHeight } = useTerminalLayout()
  const columns = Math.max(1, terminalWidth - 2)
  const listSize = Math.max(1, Math.min(8, terminalHeight - 10))
  const [refreshed, setRefreshed] = useState<CoordinationSnapshot>()
  const snapshot =
    supplied &&
    refreshed?.id === supplied.id &&
    refreshed.revision > supplied.revision
      ? refreshed
      : supplied
  const [tab, setTab] = useState<'sessions' | 'inbox' | 'tasks'>('sessions')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [taskDetail, setTaskDetail] = useState<{ id: string; prompt: string }>()
  const [peerId, updatePeerId] = useState<string | null>(initialPeerId ?? null)
  const peerRef = useRef<string | null>(initialPeerId ?? null)
  const setPeerId = (value: string | null) => {
    peerRef.current = value
    updatePeerId(value)
  }
  const [filter, setFilter] = useState('')
  const [mailId, setMailId] = useState<string | null>(null)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [attentionOnly, setAttentionOnly] = useState(false)
  const [scope, updateScope] = useState<Scope | null>(null)
  const scopeRef = useRef<Scope | null>(null)
  // Terminal input can dispatch several keys before React renders again.
  const setScope = (update: React.SetStateAction<Scope | null>) => {
    const next =
      typeof update === 'function' ? update(scopeRef.current) : update
    scopeRef.current = next
    updateScope(next)
  }
  const [input, setInput] = useState(inputValue)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const busyRef = useRef(false)
  const mailScroll = useRef<ScrollBoxRenderable>(null)
  const peers =
    snapshot?.peers.filter(
      (peer) =>
        peer.id !== snapshot.id &&
        INVITE_SCOPES.some(({ grant }) => peer.grants.includes(grant)),
    ) ?? []
  const filteredPeers = peers.filter((peer) =>
    cleanActivityText(peer.label).toLowerCase().includes(filter.toLowerCase()),
  )
  const sessionIds = [null, ...filteredPeers.map(({ id }) => id)]
  const sessionIndex = sessionIds.indexOf(peerId)
  const peer = filteredPeers[sessionIndex - 1]
  const peerLabel = (target: CoordinationPeer) => {
    const label = scopedLabel(target.label)
    return peers.some(
      (other) => other.id !== target.id && scopedLabel(other.label) === label,
    )
      ? `${label} #${activityLine(target.id.slice(-6), 6)}`
      : label
  }
  const mailbox =
    snapshot?.inbox.filter((item) => isSharedMail(snapshot, item)) ?? []
  const unread = mailbox.filter((item) => !item.read).length
  const items = mailbox.filter(
    (item) =>
      (!peer || item.from === `session:${peer.id}`) &&
      (!unreadOnly || !item.read) &&
      (!attentionOnly || needsAttention(item)),
  )
  const itemIndex = Math.max(
    0,
    items.findIndex(({ id }) => id === mailId),
  )
  const item = items[itemIndex]
  const tasks = snapshot?.tasks ?? []
  const taskIndex = Math.max(0, tasks.findIndex(({ id }) => id === taskId))
  const task = tasks[taskIndex]
  const scopedTask = scope?.type === 'task' ? tasks.find(({ id }) => id === scope.taskId) : undefined
  const opened =
    scope?.type === 'mail' && snapshot && isSharedMail(snapshot, scope.item)
      ? (mailbox.find(({ id }) => id === scope.item.id) ?? scope.item)
      : undefined

  const finish = (next: Scope | null = null, expected = scope) =>
    setScope((current) => (current === expected ? next : current))
  const open = (next: Scope) => {
    setNotice('')
    setScope(next)
  }
  const run = async (
    request: CoordinationControl,
    onSuccess?: (reply: CoordinationControlReply) => void,
  ) => {
    if (error) { setNotice('Last seen only. Reconnect before sending an inbox action.'); return }
    if (!snapshot || busyRef.current || (!canLink && request.op !== 'read'))
      return
    busyRef.current = true
    setBusy(true)
    setNotice('')
    const accept = (next: CoordinationSnapshot) => {
      if (next.id === snapshot.id)
        setRefreshed((previous) =>
          previous?.id === next.id && previous.revision > next.revision
            ? previous
            : next,
        )
    }
    try {
      const reply = await control(request)
      if (reply.snapshot) accept(reply.snapshot)
      setNotice(reply.message ? cleanActivityText(reply.message) : STATUS_LABELS[reply.status])
      if (
        reply.status !== 'ok' &&
        reply.status !== 'queued' &&
        reply.status !== 'applied'
      )
        return
      onSuccess?.(reply)
      if (
        !reply.snapshot &&
        ['read', 'link', 'unlink', 'role', 'task'].includes(request.op)
      ) {
        try {
          const refresh = await control({ op: 'snapshot' })
          if (refresh.snapshot) accept(refresh.snapshot)
        } catch {
          setNotice('Action succeeded; session list could not refresh.')
        }
      }
    } catch {
      setNotice('Coordination request failed. Try again.')
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }
  const openTask = (task: CoordinationTaskView, action: 'inspect' | 'start' | 'cancel') => {
    setTaskDetail(undefined)
    open({ type: 'task', taskId: task.id, action })
    if (action !== 'cancel') void run({ op: 'task', command: { action: 'detail', id: task.id } }, (reply) => {
      if (reply.task?.id === task.id && reply.taskPrompt)
        setTaskDetail({ id: task.id, prompt: reply.taskPrompt })
    })
  }
  const markRead = (target: CoordinationItem) => {
    if (!snapshot || target.read || !isSharedMail(snapshot, target)) return
    void run({ op: 'read', ids: [target.id] }, () => {
      setScope((current) =>
        current?.type === 'mail' && current.item.id === target.id
          ? { ...current, item: { ...current.item, read: true } }
          : current,
      )
    })
  }
  const submit = (latest?: InputValue) => {
    if (scope?.type !== 'form' || busyRef.current) return
    const text = (latest ?? input).text
    if (scope.action === 'filter') {
      setFilter(cleanActivityText(text).trim())
      setPeerId(null)
      setMailId(null)
      finish()
      return
    }
    if (!text.trim() || text.length > MAX_COORDINATION_TEXT) {
      setNotice(`Enter 1–${MAX_COORDINATION_TEXT} characters.`)
      return
    }
    if (scope.action === 'link') {
      void run({ op: 'link', code: text.trim() }, () => finish())
    } else if ('peer' in scope) {
      if (
        !hasGrant(
          peers.find(({ id }) => id === scope.peer),
          scope.action,
        )
      ) {
        setNotice('The selected peer no longer grants this action.')
        return
      }
      if (scope.action === 'assign') {
        if (snapshot?.role !== 'lead' || !scope.requestId) return
        void run({ op: 'task', command: { action: 'offer', peer: scope.peer, text, requestId: scope.requestId } }, () => {
          setTab('tasks')
          finish()
        })
      } else {
        void run(
          scope.action === 'steer'
            ? { op: 'steer', peer: scope.peer, text }
            : { op: 'send', peer: scope.peer, kind: scope.action, text },
          () => finish(),
        )
      }
    }
  }
  const selectPeer = (id: string | null) => {
    setPeerId(id)
    setMailId(null)
  }

  useKeyboard((key) => {
    const scope = scopeRef.current
    const sessionIndex = sessionIds.indexOf(peerRef.current)
    const peer = filteredPeers[sessionIndex - 1]
    if (
      key.defaultPrevented ||
      key.ctrl ||
      key.meta ||
      key.option ||
      scope?.type === 'form'
    )
      return
    const name = key.name
    if (name === 'm' && scope === null && openManagedWorkers && !busyRef.current) {
      key.preventDefault()
      openManagedWorkers()
      return
    }
    if (name === 'escape') {
      key.preventDefault()
      if (scope) {
        setScope(null)
        setNotice('')
      } else onClose()
      return
    }
    if (scope) {
      if (scope.type === 'task' || scope.type === 'new-worker') {
        if (name === 'return' && !busyRef.current) {
          if (scope.type === 'task' && scopedTask && scope.action === 'cancel') {
            void run({ op: 'task', command: { action: 'cancel', id: scopedTask.id } }, () => finish(null, scope))
          } else if (!error && canLink && ((scope.type === 'new-worker' && newWorker) ||
                     (scope.type === 'task' && scope.action === 'start' && scopedTask?.worker === snapshot?.id && scopedTask?.status === 'accepted' && taskDetail?.id === scopedTask.id && startTask))) {
            busyRef.current = true
            setBusy(true)
            void (async () => {
              try {
                const started = scope.type === 'new-worker' ? await newWorker!() : await startTask!(scopedTask!)
                setNotice(started ? '' : 'This chat is busy or not ready. Try again when idle.')
                if (started) finish(null, scope)
              } catch {
                setNotice('Could not open the worker turn. Check the session and try again.')
              } finally {
                busyRef.current = false
                setBusy(false)
              }
            })()
          }
        }
      } else if (scope.type === 'mail') {
        if (name === 'r' && opened) markRead(opened)
        if (mailScroll.current) {
          const amount =
            name === 'up'
              ? -1
              : name === 'down'
                ? 1
                : name === 'pageup'
                  ? -Math.max(1, terminalHeight - 5)
                  : name === 'pagedown'
                    ? Math.max(1, terminalHeight - 5)
                    : 0
          mailScroll.current.scrollTop += amount
        }
      } else if (scope.type === 'code') {
        if (name === 'return') finish(null, scope)
      } else if (canLink && !busyRef.current) {
        if (scope.type === 'invite') {
          const entry = INVITE_SCOPES.find((choice) => choice.key === name)
          if (entry) {
            const grants = scope.grants.includes(entry.grant)
              ? scope.grants.filter((grant) => grant !== entry.grant)
              : [...scope.grants, entry.grant]
            setScope({ type: 'invite', grants })
          } else if (name === 'return') {
            if (scope.grants.length === 0)
              setNotice('Choose at least one scope.')
            else
              void run({ op: 'invite', grants: scope.grants }, ({ code }) => {
                if (code)
                  finish({ type: 'code', grants: scope.grants, code }, scope)
                else setNotice('No invite code was returned.')
              })
          }
        } else if (
          name === 'return' &&
          peers.some(({ id }) => id === scope.peer)
        ) {
          void run({ op: 'unlink', peer: scope.peer }, () => {
            selectPeer(null)
            finish(null, scope)
          })
        }
      }
      key.preventDefault()
      return
    }
    if (name === 'c' || name === 'f8') onClose()
    else if (!snapshot) return
    else if (name === 'tab') setTab(tab === 'sessions' ? 'inbox' : tab === 'inbox' ? 'tasks' : 'sessions')
    else if (name === 'up' || name === 'down') {
      const offset = name === 'up' ? -1 : 1
      if (tab === 'sessions') {
        selectPeer(
          sessionIds[
            Math.max(0, Math.min(sessionIds.length - 1, sessionIndex + offset))
          ] ?? null,
        )
      } else if (tab === 'tasks') {
        setTaskId(tasks[Math.max(0, Math.min(tasks.length - 1, taskIndex + offset))]?.id ?? null)
      } else {
        setMailId(
          items[Math.max(0, Math.min(items.length - 1, itemIndex + offset))]
            ?.id ?? null,
        )
      }
    } else if (tab === 'tasks') {
      if (task && (name === 'return' || name === 'i')) openTask(task, 'inspect')
      else if (task?.worker === snapshot.id && task.status === 'offered' && name === 'a')
        void run({ op: 'task', command: { action: 'accept', id: task.id } })
      else if (task?.worker === snapshot.id && task.status === 'accepted' && name === 's' && startTask)
        openTask(task, 'start')
      else if (task && ['offered', 'accepted', 'running'].includes(task.status) && name === 'x')
        openTask(task, 'cancel')
      else if (task?.lead === snapshot.id && ['completed', 'partial', 'failed', 'cancelled', 'interrupted'].includes(task.status) && name === 'r')
        void run({ op: 'task', command: { action: 'archive', id: task.id } })
      else return
    } else if (tab === 'inbox') {
      if (name === 'u' || name === 't') {
        if (name === 'u') setUnreadOnly(!unreadOnly)
        else setAttentionOnly(!attentionOnly)
        setMailId(null)
      } else if (item && name === 'return') {
        open({ type: 'mail', item })
        markRead(item)
      } else if (item && name === 'r') markRead(item)
      else return
    } else if (!busyRef.current && name === 'f') {
      setInput(inputValue(filter))
      open({ type: 'form', action: 'filter' })
    } else if (canLink && !busyRef.current) {
      const action = MAIL_KEYS.get(name)
      if (name === 'k') {
        setInput(inputValue())
        open({ type: 'form', action: 'link' })
      } else if (name === 'g') open({ type: 'invite', grants: [] })
      else if (name === 'x' && peer) open({ type: 'unlink', peer: peer.id })
      else if (name === 'l' && sessionIndex === 0) {
        void run({
          op: 'role',
          role: snapshot.role === 'lead' ? 'orchestrator' : 'lead',
        })
      } else if (name === 'w' && sessionIndex === 0 && newWorker) {
        open({ type: 'new-worker' })
      } else if (name === 'a' && snapshot.role === 'lead' && peer && hasGrant(peer, 'assign')) {
        setInput(inputValue())
        open({ type: 'form', action: 'assign', peer: peer.id, requestId: crypto.randomUUID() })
      } else if (peer && action && hasGrant(peer, action)) {
        setInput(inputValue())
        open({ type: 'form', action, peer: peer.id })
      } else return
    } else return
    key.preventDefault()
  })

  const line = (
    text: string,
    primary = false,
    select?: () => void,
    id?: string,
  ) => (
    <text
      key={id}
      fg={primary ? theme.primary : theme.foreground}
      wrapMode="none"
      flexShrink={0}
      onMouseDown={select}
    >
      {sliceTextCells(text, 0, columns)}
    </text>
  )
  const sessionStart = Math.max(
    0,
    Math.min(
      sessionIndex - Math.floor(listSize / 2),
      sessionIds.length - listSize,
    ),
  )
  const taskStart = Math.max(0, Math.min(taskIndex - Math.floor(listSize / 2), tasks.length - listSize))
  const itemStart = Math.max(
    0,
    Math.min(itemIndex - Math.floor(listSize / 2), items.length - listSize),
  )
  const target =
    scope && 'peer' in scope
      ? peers.find(({ id }) => id === scope.peer)
      : undefined
  const closeForm = () => {
    setScope(null)
    setNotice('')
  }
  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      paddingLeft={1}
      paddingRight={1}
      backgroundColor={theme.background ?? 'transparent'}
    >
      {line(`Sessions + inbox${snapshot ? ` · ${unread} unread` : ''}`, true)}
      {scope?.type === 'form' ? (
        <>
          {line(
            scope.action === 'filter'
              ? 'Filter linked sessions by label'
              : scope.action === 'link'
                ? 'Enter invite code from a trusted session'
                : `${ACTION_LABELS[scope.action]} → ${target ? peerLabel(target) : 'Unavailable peer'}`,
            true,
          )}
          {line(
            scope.action === 'link'
              ? 'Links use the scopes chosen by the inviter.'
              : scope.action === 'filter'
                ? 'An empty filter shows all linked sessions.'
                : scope.action === 'assign'
                  ? 'This only offers work. The worker must accept and start it.'
                  : 'Shift+Enter new line · No new turn is started here',
          )}
          {line('Enter confirm · Esc cancel')}
          <MultilineInput
            value={input.text}
            cursorPosition={input.cursorPosition}
            onChange={setInput}
            onSubmit={submit}
            onPaste={createTextPasteHandler(
              input.text,
              input.cursorPosition,
              setInput,
            )}
            placeholder={
              scope.action === 'link' ? 'Paste invite code…' : 'Type here…'
            }
            maxHeight={Math.max(1, Math.min(6, terminalHeight - 7))}
            wrapWidth={columns}
            onKeyIntercept={(key) => {
              if (key.name === 'escape') {
                key.preventDefault()
                closeForm()
                return true
              }
              if (!busyRef.current) return false
              key.preventDefault()
              return true
            }}
          />
        </>
      ) : scope?.type === 'invite' ? (
        <>
          {line('Generate invite · choose the shared scopes', true)}
          {INVITE_SCOPES.map(({ key, grant, description }) =>
            line(
              `[${scope.grants.includes(grant) ? 'x' : ' '}] ${key} ${description}`,
              false,
              undefined,
              grant,
            ),
          )}
          {line('Enter confirm invite · Esc cancel')}
        </>
      ) : scope?.type === 'code' ? (
        <>
          {line('Invite code · share only with the intended peer', true)}
          {line(cleanActivityText(scope.code), true)}
          {line(`Granted scopes: ${scope.grants.join(', ')}`)}
          {line('Enter or Esc done')}
        </>
      ) : scope?.type === 'unlink' ? (
        <>
          {line(
            `Unlink ${target ? peerLabel(target) : 'Unavailable peer'}?`,
            true,
          )}
          {line('Revokes access and removes mail shared by this link.')}
          {line('Enter confirm unlink · Esc cancel')}
        </>
      ) : scope?.type === 'new-worker' ? (
        <>
          {line('Open a separate worker chat in this workspace?', true)}
          {line('The current chat is retained. No model request starts.')}
          {line('Enter create worker · Esc cancel')}
        </>
      ) : scope?.type === 'task' ? (
        <>
          {line(scopedTask ? `Task · ${scopedTask.status} · ${scopedTask.id.slice(-8)}` : 'Task is unavailable.', true)}
          {scopedTask && <scrollbox flexGrow={1} minHeight={0} scrollX={false}>
            <text fg={theme.foreground} wrapMode="char">
              {cleanActivityText([
                taskDetail?.id === scopedTask.id ? taskDetail.prompt : scopedTask.title,
                scopedTask.summary,
              ].filter(Boolean).join('\n\n'))}
            </text>
          </scrollbox>}
          {scope.action === 'start' && line(scopedTask && taskDetail?.id === scopedTask.id
            ? 'Enter start in this worker with its existing approvals · Esc cancel'
            : 'Waiting for verified task instructions. Start is unavailable.') }
          {scope.action === 'cancel' && line('Enter request cancellation · Esc back')}
          {scope.action === 'inspect' && line('Esc back to tasks')}
        </>
      ) : scope?.type === 'mail' ? (
        <>
          {line(
            opened
              ? `${opened.kind} · ${activityLine(opened.label, 35)} · ${opened.read ? 'Read' : 'Unread'}`
              : 'This item is no longer shared.',
            true,
          )}
          {line('↑↓ scroll · R mark read · Esc inbox')}
          {opened && (
            <scrollbox
              ref={mailScroll}
              flexGrow={1}
              minHeight={0}
              scrollX={false}
            >
              <text fg={theme.foreground} wrapMode="char">
                {cleanActivityText(opened.text)}
              </text>
            </scrollbox>
          )}
        </>
      ) : !snapshot ? (
        <>
          {line('C/Esc activity')}
          {!error && line('Waiting for a session snapshot…')}
        </>
      ) : tab === 'sessions' ? (
        <>
          {line('↑↓ select · Tab inbox · C/Esc activity')}
          {line(
            `F filter linked${canLink ? ' · K link · G invite' : ''}${filter ? ` · Filter: ${activityLine(filter, 24)}` : ''}`,
          )}
          {line(`Local workers: ${workerSummary(rows)}`)}
          {sessionIds
            .slice(sessionStart, sessionStart + listSize)
            .map((id, index) => {
              const selected = sessionStart + index === sessionIndex
              const linked =
                id === null
                  ? undefined
                  : filteredPeers[sessionStart + index - 1]
              return line(
                `${selected ? '› ' : '  '}${linked ? `Linked · ${peerLabel(linked)}` : `Own · ${scopedLabel(snapshot.label)}`}`,
                selected,
                () => selectPeer(id),
                linked ? `peer:${id}` : 'own',
              )
            })}
          {filter &&
            filteredPeers.length === 0 &&
            line('No linked sessions match the filter.')}
          {peer &&
            line(
              `Peer status: ${!peer.grants.includes('observe') || peer.active === undefined ? 'Not shared' : peer.active ? 'Active' : 'Idle'}`,
            )}
          {line(
            `Role: ${(peer?.role ?? snapshot.role) === 'lead' ? 'Lead' : 'Orchestrator'}${peer ? ` · Scopes: ${peer.grants.join(', ')}` : ` · This turn: ${rows[0]?.status ?? 'Idle'}`}`,
          )}
          {canLink &&
            (peer
              ? line(
                  [
                    hasGrant(peer, 'handoff') &&
                      'H handoff · B blocker · N nudge',
                    hasGrant(peer, 'steer') && 'S steer',
                    snapshot.role === 'lead' && hasGrant(peer, 'assign') && 'A offer task',
                    'X unlink',
                  ]
                    .filter(Boolean)
                    .join(' · '),
                )
              : line(
                  `L ${snapshot.role === 'lead' ? 'clear' : 'set'} Lead${newWorker ? ' · W new worker' : ''}`,
                ))}
          {sessionIds.length > listSize &&
            line(`${sessionIndex + 1} of ${sessionIds.length} sessions`)}
        </>
      ) : tab === 'tasks' ? (
        <>
          {line('↑↓ select · Tab sessions · Enter inspect · C/Esc activity')}
          {line('A accept · S start · X cancel · R acknowledge result')}
          {!tasks.length && line('No tracked assignments for this session.')}
          {tasks.slice(taskStart, taskStart + listSize).map((entry, index) => line(
            `${taskStart + index === taskIndex ? '› ' : '  '}${entry.worker === snapshot.id ? 'Incoming' : 'Assigned'} · ${entry.status} · ${activityLine(entry.title, 72)}`,
            taskStart + index === taskIndex,
            () => setTaskId(entry.id),
            entry.id,
          ))}
          {tasks.length > listSize && line(`${taskIndex + 1} of ${tasks.length} tasks`)}
        </>
      ) : (
        <>
          {line('↑↓ select · Tab tasks · C/Esc activity')}
          {line(
            `U unread${unreadOnly ? ' [on]' : ''} · T needs attention${attentionOnly ? ' [on]' : ''}`,
          )}
          {line('Enter view · R mark read')}
          {line(
            peer
              ? `Local inbox · From ${peerLabel(peer)}`
              : 'Local inbox · All senders',
            true,
          )}
          {items.slice(itemStart, itemStart + listSize).map((entry, index) => {
            const selected = itemStart + index === itemIndex
            const kind = entry.completion?.status ?? entry.kind
            return line(
              `${selected ? '›' : ' '}${entry.read ? ' ' : '*'} ${kind} · ${activityLine(entry.label, 16)}: ${activityLine(entry.text, 75)}`,
              selected,
              () => setMailId(entry.id),
              entry.id,
            )
          })}
          {items.length === 0 && line('No inbox items match.')}
          {items.length > listSize &&
            line(`${itemIndex + 1} of ${items.length} items`)}
        </>
      )}
      {error && line(activityLine(error, 150))}
      {(busy || notice) && line(busy ? 'Working…' : notice)}
    </box>
  )
}
