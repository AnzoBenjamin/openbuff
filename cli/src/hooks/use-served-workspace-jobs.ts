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

type Lease = {
  source: ServedWorkspaceJobsSource
  snapshot: ServedJobsSnapshot
  request: (request: ServedJobsRequest) => Promise<ServedJobsReply>
  signal: AbortSignal
}
type View = {
  source?: ServedWorkspaceJobsSource
  status: 'connecting' | 'live' | 'last-seen' | 'retrying' | 'unavailable' | 'unsupported'
  snapshot?: ServedJobsSnapshot
  observedAt?: number
  /** Opaque fence for one authenticated connection and server generation. */
  connection?: object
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

function isCurrent(source: ServedWorkspaceJobsSource) {
  try { return source.isCurrent() } catch { return false }
}

export function useServedWorkspaceJobs(source?: ServedWorkspaceJobsSource, existingOnly = false) {
  const [view, setView] = useState<View>({ status: 'connecting', source })
  const [retry, setRetry] = useState(0)
  const live = useRef<Lease | undefined>(undefined)
  const lifetime = useRef<AbortController | undefined>(undefined)

  useEffect(() => {
    if (!source) return
    const controller = new AbortController()
    const { signal } = controller
    lifetime.current = controller
    const current = () => !signal.aborted && isCurrent(source)
    const offline = (status: 'unsupported' | 'unavailable') => {
      if (signal.aborted) return
      live.current = undefined
      setView((old) => ({
        ...(old.source === source ? old : { source }),
        status: status === 'unavailable' && old.source === source && old.snapshot
          ? 'last-seen'
          : status,
        connection: undefined,
      }))
    }
    const watch = async () => {
      let backoff = 125
      while (current()) {
        try {
          const backend = await source.getBackend()
          if (!current()) break
          const jobs = backend.jobs?.bind(backend)
          if (!jobs) {
            offline('unsupported')
            return
          }
          const request = (op: ServedJobsRequest) => jobs(op, {
            cwd: source.cwd,
            signal,
            ...(existingOnly || source.existingOnly ? { existingOnly: true } : {}),
          })
          let reply = await request({ op: 'snapshot' })
          while (current() && reply.status === 'ok') {
            backoff = 125
            const { snapshot } = reply
            let lease = live.current
            if (lease?.signal !== signal || lease.snapshot.generation !== snapshot.generation) {
              lease = { source, snapshot, request, signal }
              live.current = lease
            } else lease.snapshot = snapshot
            setView({ source, status: 'live', snapshot, observedAt: Date.now(), connection: lease })
            reply = await request({
              op: 'wait',
              generation: snapshot.generation,
              revision: snapshot.revision,
              waitId: crypto.randomUUID(),
            })
          }
          if (!current()) break
          if (reply.status === 'unsupported') {
            offline('unsupported')
            return
          }
        } catch {
          if (!current()) break
        }
        offline('unavailable')
        await delay(backoff, signal)
        backoff = Math.min(2_000, backoff * 2)
      }
      offline('unavailable')
    }
    void watch()
    return () => {
      controller.abort()
      if (lifetime.current === controller) lifetime.current = undefined
      if (live.current?.signal === signal) live.current = undefined
    }
  }, [source, retry, existingOnly])

  const currentLease = useCallback(() => {
    const lease = live.current
    return lease && lease.source === source && !lease.signal.aborted && isCurrent(lease.source)
      ? lease
      : undefined
  }, [source])

  const currentSnapshot = useCallback((connection?: object) => {
    const lease = currentLease()
    return connection === undefined || lease === connection ? lease?.snapshot : undefined
  }, [currentLease])
  const request = useCallback(async (op: ServedJobsRequest): Promise<ServedJobsReply | undefined> => {
    const lease = currentLease()
    if (!lease || ('generation' in op && op.generation !== lease.snapshot.generation))
      return undefined
    try {
      const reply = await lease.request(op)
      return currentLease() === lease ? reply : undefined
    } catch {
      return undefined
    }
  }, [currentLease])

  const shown = view.source === source ? view : { status: 'connecting' as const }
  return {
    ...shown,
    request,
    currentSnapshot,
    retry() {
      lifetime.current?.abort()
      live.current = undefined
      setView((old) => ({
        ...(old.source === source ? old : { source }),
        status: old.source === source && old.snapshot ? 'last-seen' : 'retrying',
        connection: undefined,
      }))
      setRetry((old) => old + 1)
    },
  }
}
