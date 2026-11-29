import { useCallback, useEffect, useRef, useState } from 'react'

import type {
  ClientBackend,
  ServedJobsReply,
  ServedJobsRequest,
  ServedJobsSnapshot,
} from '@openbuff/sdk'

export type ServedWorkspaceJobsSource = Readonly<{
  cwd: string
  existingOnly?: boolean
  isCurrent(): boolean
  getBackend(): Promise<Pick<ClientBackend, 'jobs'>>
}>

type View = {
  status: 'connecting' | 'live' | 'last-seen' | 'unsupported'
  snapshot?: ServedJobsSnapshot
}
type Lease = {
  source: ServedWorkspaceJobsSource
  generation: string
  request: (request: ServedJobsRequest) => Promise<ServedJobsReply>
  signal: AbortSignal
}

function delay(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

export function useServedWorkspaceJobs(source?: ServedWorkspaceJobsSource) {
  const [view, setView] = useState<View>({ status: 'connecting' })
  const [retry, setRetry] = useState(0)
  const live = useRef<Lease | undefined>(undefined)
  const lifetime = useRef<AbortController | undefined>(undefined)
  const saved = useRef<ServedWorkspaceJobsSource | undefined>(undefined)

  useEffect(() => {
    if (!source) return
    const controller = new AbortController()
    const { signal } = controller
    lifetime.current = controller
    const current = () => !signal.aborted && source.isCurrent()
    if (saved.current !== source) {
      saved.current = source
      setView({ status: 'connecting' })
    }
    const unsupported = () => {
      live.current = undefined
      setView((old) => ({ ...old, status: 'unsupported' }))
    }
    const disconnected = () =>
      setView((old) => ({ ...old, status: 'last-seen' }))
    const watch = async () => {
      let backoff = 125
      while (current()) {
        try {
          const backend = await source.getBackend()
          if (!current()) return
          if (!backend.jobs) {
            unsupported()
            return
          }
          const request = (op: ServedJobsRequest) =>
            backend.jobs!(op, { cwd: source.cwd, signal, ...(source.existingOnly ? { existingOnly: true } : {}) })
          let reply = await request({ op: 'snapshot' })
          while (current() && reply.status === 'ok') {
            backoff = 125
            const { snapshot } = reply
            if (
              live.current?.source !== source ||
              live.current.signal !== signal ||
              live.current.generation !== snapshot.generation
            )
              live.current = {
                source,
                generation: snapshot.generation,
                request,
                signal,
              }
            setView({ status: 'live', snapshot })
            reply = await request({
              op: 'wait',
              generation: snapshot.generation,
              revision: snapshot.revision,
              waitId: crypto.randomUUID(),
            })
          }
          if (!current()) return
          if (reply.status === 'unsupported') {
            unsupported()
            return
          }
        } catch {
          if (!current()) return
        }
        live.current = undefined
        disconnected()
        await delay(backoff, signal)
        backoff = Math.min(2_000, backoff * 2)
      }
    }
    void watch()
    return () => {
      controller.abort()
      if (lifetime.current === controller) lifetime.current = undefined
      if (live.current?.signal === signal) live.current = undefined
    }
  }, [source, retry])

  const request = useCallback(
    async (op: ServedJobsRequest): Promise<ServedJobsReply | undefined> => {
      const lease = live.current
      if (
        !lease ||
        lease.source !== source ||
        !lease.source.isCurrent() ||
        lease.signal.aborted ||
        ('generation' in op && op.generation !== lease.generation)
      )
        return undefined
      try {
        const reply = await lease.request(op)
        return live.current === lease &&
          lease.source.isCurrent() &&
          !lease.signal.aborted
          ? reply
          : undefined
      } catch {
        return undefined
      }
    },
    [source],
  )
  return {
    ...(saved.current === source ? view : { status: 'connecting' as const }),
    request,
    retry() {
      lifetime.current?.abort()
      live.current = undefined
      setView((old) => ({ ...old, status: 'last-seen' }))
      setRetry((old) => old + 1)
    },
  }
}
