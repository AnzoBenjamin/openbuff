import { raceAbort } from './concurrency'

/** Serialize document navigations to one host across the research actors of a run. */
export function createResearchNavigationGate() {
  const queues = new Map<string, { tail: Promise<void>; pending: number }>()
  return async function withHost<T>(
    url: string,
    signal: AbortSignal,
    use: () => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    const host = new URL(url).hostname
    let queue = queues.get(host)
    if (!queue) {
      if (queues.size >= 64)
        throw new Error(
          'Too many active research hosts; wait for current requests.',
        )
      queue = { tail: Promise.resolve(), pending: 0 }
      queues.set(host, queue)
    }
    if (queue.pending >= 16)
      throw new Error('Too many queued requests for this research host.')
    const current = queue
    const previous = queue.tail
    let release!: () => void
    const hold = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => hold)
    queue.tail = tail
    queue.pending++
    try {
      await raceAbort(previous, signal)
      signal.throwIfAborted()
      return await use()
    } finally {
      release()
      current.pending--
      // A cancelled waiter must not erase an earlier, in-flight holder.
      void tail.then(() => {
        if (
          queues.get(host) === current &&
          current.tail === tail &&
          !current.pending
        )
          queues.delete(host)
      })
    }
  }
}
