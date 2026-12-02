import { useEffect, useMemo, useRef, useState } from 'react'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { getAttachTarget, getCodebuffClient } from '../utils/codebuff-client'
import { getLocalCoordination, hasStandaloneCoordination, observeLocalCoordination } from '../utils/coordination'

import type { ActivityCoordination } from '../components/coordination-panel'
import type {
  CoordinationControl,
  CoordinationControlReply,
  CoordinationSnapshot,
} from '@openbuff/sdk'

/** Follow one owned inbox. Each wait blocks for a revision, not a timer. */
export function useCoordinationActivity(options: {
  interested: boolean
  restoring: boolean
  attached: boolean
  existingOnly?: boolean
}): ActivityCoordination & { canObserve: boolean; readOnly: boolean } {
  const { attached, restoring, interested, existingOnly = false } = options
  const chatId = getCurrentChatId()
  const cwd = getProjectRoot()
  const attachTarget = getAttachTarget()
  const owner = useMemo(() => ({ chatId, cwd, attachTarget, attached }), [chatId, cwd, attachTarget, attached])
  const [following, setFollowing] = useState(false)
  const [view, setView] = useState<{
    owner: typeof owner
    snapshot?: CoordinationSnapshot
    error?: string
  }>()
  const live = useRef<{ owner: typeof owner; mailboxId: string } | null>(null)
  const localReadOnly = useRef(true)
  const request = useMemo(() => {
    const isCurrent = () => getCurrentChatId() === owner.chatId && getProjectRoot() === owner.cwd && getAttachTarget() === owner.attachTarget
    return async (control: CoordinationControl, signal?: AbortSignal, bound = existingOnly): Promise<CoordinationControlReply> => {
      signal?.throwIfAborted()
      if (!isCurrent()) return { status: 'unavailable' }
      if (owner.attached) {
        const backend = (await getCodebuffClient()).backend
        signal?.throwIfAborted()
        if (!isCurrent()) return { status: 'unavailable' }
        return (await backend.coordinate?.(control, { cwd: owner.cwd, signal, ...(bound ? { existingOnly: true } : {}) })) ?? { status: 'unavailable' }
      }
      const observation = bound ? await observeLocalCoordination(owner.chatId)
        : { port: await getLocalCoordination(owner.chatId), readOnly: false }
      signal?.throwIfAborted()
      if (!isCurrent() || !observation) return { status: 'unavailable' }
      localReadOnly.current = observation.readOnly
      if (observation.readOnly && control.op !== 'snapshot' && control.op !== 'wait') return { status: 'unavailable' }
      return observation.port.control(control, signal)
    }
  }, [owner, existingOnly])

  useEffect(() => {
    if (interested) setFollowing(true)
  }, [interested])
  useEffect(() => {
    if (!following || restoring) return
    const abort = new AbortController()
    const { signal } = abort
    void (async () => {
      for (let retryMs = 125; !signal.aborted;) {
        let failure = 'The coordination inbox is unavailable.'
        try {
          let reply = await request({ op: 'snapshot' }, signal)
          while (!signal.aborted && reply.status === 'ok' && reply.snapshot) {
            live.current = { owner, mailboxId: reply.snapshot.id }
            setView({ owner, snapshot: reply.snapshot })
            retryMs = 125
            reply = await request({ op: 'wait', revision: reply.snapshot.revision }, signal)
          }
        } catch {
          failure = 'Cannot open the private coordination inbox. Reconnecting…'
        }
        if (signal.aborted) return
        live.current = null
        setView((previous) => ({
          ...(previous?.owner === owner ? previous : { owner }),
          error: failure,
        }))
        // Back off only on transport failure; healthy activity stays push-based.
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
          }
          const timer = setTimeout(done, retryMs)
          signal.addEventListener('abort', done, { once: true })
        })
        retryMs = Math.min(4_000, retryMs * 2)
      }
    })()
    return () => {
      live.current = null
      abort.abort()
    }
  }, [following, owner, request, restoring])

  const current = !restoring && view?.owner === owner ? view : undefined
  const snapshot = current?.snapshot
  const isLive = () => !restoring && live.current?.owner === owner && live.current.mailboxId === snapshot?.id
  const readOnly = !attached && localReadOnly.current
  return {
    canObserve: isLive(),
    readOnly,
    canLink: isLive() && !readOnly && (attached || hasStandaloneCoordination()),
    snapshot,
    error: current?.error ?? (snapshot && !isLive() ? 'The inbox is reconnecting.' : undefined),
    async control(control) {
      try {
        return isLive() ? await request(control, undefined, true) : { status: 'unavailable' }
      } catch {
        return { status: 'unavailable' }
      }
    },
  }
}
