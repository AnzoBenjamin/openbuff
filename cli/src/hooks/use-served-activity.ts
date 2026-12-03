import { MAX_COORDINATION_TEXT } from '@codebuff/common/types/agent-coordination'
import { useEffect, useMemo, useRef, useState } from 'react'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import {
  activityTargetKey,
  activityTurnLabel,
  orderActivityRows,
  type ActivityRosterRow,
  type ActivitySteeringReceipt,
} from '../utils/agent-activity'
import { getCodebuffClient } from '../utils/codebuff-client'

import type {
  ServedActivity,
  ServedActivityReply,
  ServedActivityRequest,
} from '@codebuff/common/types/served-activity'

type Turn = NonNullable<ServedActivity['turn']>
type ActivityRequest = (command: ServedActivityRequest, signal?: AbortSignal) => Promise<ServedActivityReply> | undefined

export type ActivityConnection =
  | { status: 'connecting' }
  | { status: 'live'; lastSeen: number }
  | { status: 'disconnected'; lastSeen?: number; retrying: boolean }

const BACKOFF_MS = [200, 400, 800, 1_600, 3_200] as const
const states = {
  running: 'Running', completed: 'Complete', partial: 'Partial',
  failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Ended',
  'cleanup-unconfirmed': 'Cleanup unconfirmed',
} as const

function projectTurn(turn: Turn, live: boolean): ActivityRosterRow[] {
  const actors = new Map(turn.actors.map((actor) => [actor.id, actor]))
  const label = (actor: Turn['actors'][number]) => actor.id === 'root'
    ? actor.label : `${actor.label} #${actor.id.slice(-6)}`
  const turnLabel = activityTurnLabel(turn.id, turn.ordinal)
  return orderActivityRows(turn.actors.map((actor) => {
    const parent = actor.id === 'root' ? undefined : actors.get(actor.parent ?? 'root')
    return {
      turnId: turn.id,
      turnLabel,
      agentId: actor.id === 'root' ? undefined : actor.id,
      background: !turn.running && actor.id !== 'root' && actor.status === 'running',
      label: label(actor),
      parent: parent ? label(parent) : actor.id !== 'root' ? 'Not captured' : undefined,
      parentKey: parent ? activityTargetKey(turn.id, parent.id === 'root' ? undefined : parent.id) : undefined,
      status: !live && actor.status === 'running' ? 'Last seen running' : states[actor.status],
      steerable: live && actor.steerable,
      task: actor.task,
      taskTruncated: actor.taskTruncated,
      thinking: actor.thinking,
      thinkingTruncated: actor.thinkingTruncated,
      tools: actor.tools,
      toolsOmitted: actor.toolsOmitted,
      text: actor.text,
      blocks: [],
      truncated: actor.truncated,
    }
  }))
}

export function projectServedActivity(activity: ServedActivity | undefined, live: boolean) {
  const rows = activity?.turn ? projectTurn(activity.turn, live) : []
  for (const retained of activity?.retainedTurns ?? [])
    if (retained.id !== activity?.turn?.id) rows.push(...projectTurn(retained, live))
  return rows
}

function retryDelay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

export function useServedActivity(enabled: boolean, existingOnly = false) {
  const chatId = getCurrentChatId()
  const cwd = enabled ? getProjectRoot() : undefined
  const [reconnect, setReconnect] = useState(0)
  const [current, setCurrent] = useState<{
    chatId: string
    cwd: string
    activity?: ServedActivity
    connection: ActivityConnection
  }>()
  const live = useRef<{
    chatId: string
    cwd: string
    activity: ServedActivity
    request: ActivityRequest
  } | null>(null)

  useEffect(() => {
    if (!enabled || cwd === undefined) return
    const abort = new AbortController()
    const isCurrent = () => !abort.signal.aborted && chatId === getCurrentChatId() && cwd === getProjectRoot()
    const publish = (activity: ServedActivity, request: ActivityRequest) => {
      live.current = { chatId, cwd, activity, request }
      setCurrent({ chatId, cwd, activity, connection: { status: 'live', lastSeen: Date.now() } })
    }
    const disconnect = (retrying: boolean) => {
      live.current = null
      setCurrent((old) => {
        const same = old?.chatId === chatId && old.cwd === cwd ? old : undefined
        return {
          chatId, cwd, activity: same?.activity,
          connection: {
            status: 'disconnected', retrying,
            lastSeen: same && 'lastSeen' in same.connection ? same.connection.lastSeen : undefined,
          },
        }
      })
    }
    void (async () => {
      let failures = 0
      while (isCurrent()) {
        try {
          const backend = (await getCodebuffClient()).backend
          if (!isCurrent()) break
          const request: ActivityRequest = (command, signal) => backend?.activity?.(command, { cwd, signal, ...(existingOnly ? { existingOnly: true } : {}) })
          let response = await request({ op: 'snapshot' }, abort.signal)
          while (isCurrent() && response?.status === 'ok' && response.activity) {
            const activity = response.activity
            publish(activity, request)
            response = await request({ op: 'wait', revision: activity.revision, waitId: crypto.randomUUID() }, abort.signal)
            // A connection that repeatedly snapshots but cannot watch still
            // consumes the bounded retry budget. Only a real update resets it.
            if (response?.status === 'ok' && response.activity && response.activity.revision !== activity.revision)
              failures = 0
            else break
          }
        } catch {
          // Preserve the last capture, never a stale steering capability.
        }
        if (!isCurrent()) break
        const delay = BACKOFF_MS[failures++]
        disconnect(delay !== undefined)
        if (delay === undefined) break
        await retryDelay(delay, abort.signal)
      }
    })()
    return () => {
      live.current = null
      abort.abort()
    }
  }, [chatId, cwd, enabled, existingOnly, reconnect])

  const view = enabled && current?.chatId === chatId && current.cwd === cwd ? current : undefined
  const connected = view?.connection.status === 'live' && live.current?.activity === view.activity && !!live.current
  const activity = view?.activity
  const rows = useMemo(() => projectServedActivity(activity, connected), [activity, connected])
  const connection: ActivityConnection = connected ? view.connection : view?.connection.status === 'disconnected'
    ? view.connection : view?.connection.status === 'live'
      ? { status: 'disconnected', lastSeen: view.connection.lastSeen, retrying: true }
      : { status: 'connecting' }

  const steeringRequest = (turnId: string, actorId?: string) => {
    const scope = live.current
    if (!enabled || scope?.chatId !== chatId || scope.cwd !== cwd ||
        chatId !== getCurrentChatId() || cwd !== getProjectRoot() || actorId === 'root') return undefined
    const { activity } = scope
    const turn = activity.turn?.id === turnId ? activity.turn
      : actorId === undefined ? undefined : activity.retainedTurns?.find((entry) => entry.id === turnId)
    return turn?.actors.some((actor) => actor.id === (actorId ?? 'root') && actor.steerable)
      ? scope.request : undefined
  }
  return {
    rows,
    connection,
    retry() {
      live.current = null
      setReconnect((attempt) => attempt + 1)
    },
    omittedActors: Boolean(activity?.turn?.omittedActors || activity?.omittedRetainedTurns ||
      activity?.retainedTurns?.some((turn) => turn.omittedActors)),
    canSteer(turnId: string, actorId?: string) {
      return steeringRequest(turnId, actorId) !== undefined
    },
    steer(turnId: string, actorId: string | undefined, text: string): ActivitySteeringReceipt {
      if (text.length > MAX_COORDINATION_TEXT || !text.trim()) return { status: 'rejected', reason: 'invalid-text' }
      const request = steeringRequest(turnId, actorId)
      if (!request) return { status: 'rejected', reason: 'unavailable' }
      const settled = (async () => {
        try {
          const response = await request({ op: 'steer', turnId, agentId: actorId, text })
          switch (response?.status) {
            case 'applied': case 'full': case 'unavailable': return response.status
            case undefined: return 'unavailable'
            default: return 'not-delivered'
          }
        } catch { return 'unavailable' }
      })()
      return { status: 'queued', id: crypto.randomUUID(), settled }
    },
  }
}
