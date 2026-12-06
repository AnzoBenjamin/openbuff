import type { WorkspaceFilesPort } from './workspace-files'

type Subscription = { listener: () => void; active: boolean }
export type WorkspaceObservation = ReturnType<typeof createWorkspaceObservation>
type Watch = {
  path: string
  subscribers: Set<Subscription>
  controller?: AbortController
  previous?: string
}

/** Shared, demand-driven metadata polling. No fallback to unsafe filesystem reads. */
export function createWorkspaceObservation(
  files: WorkspaceFilesPort,
  opts?: { intervalMs?: number },
): {
  subscribe(paths: readonly string[], listener: () => void): () => void
  dispose(): void
} {
  const intervalMs = Math.max(100, Number.isFinite(opts?.intervalMs) ? opts!.intervalMs! : 1000)
  const watches = new Map<string, Watch>()
  const pending = new Set<Subscription>()
  let timer: ReturnType<typeof setInterval> | undefined
  let disposed = false
  let queued = false

  function notify(watch: Watch): void {
    for (const subscriber of watch.subscribers) pending.add(subscriber)
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      const batch = [...pending]
      pending.clear()
      for (const subscriber of batch) {
        if (!disposed && subscriber.active) subscriber.listener()
      }
    })
  }

  async function poll(watch: Watch): Promise<void> {
    if (watch.controller || disposed || watches.get(watch.path) !== watch) return
    const controller = new AbortController()
    watch.controller = controller
    let observation: string
    try {
      if (watch.path === '' || watch.path.endsWith('/')) {
        const result = await files.listDirectory(watch.path, controller.signal)
        // Legacy injected ports may omit metadata revisions.
        observation = `ok:dir:${result.revision ?? JSON.stringify([result.entries, result.truncated])}`
      } else {
        if (!files.readRange) throw new Error('Workspace ranged observation is unavailable')
        const result = await files.readRange(watch.path, { offset: 0, length: 1 }, controller.signal)
        observation = `ok:file:${result.version}`
      }
    } catch {
      observation = 'error'
    }
    if (disposed || controller.signal.aborted || watches.get(watch.path) !== watch) return
    watch.controller = undefined
    // Establish a successful baseline quietly; surface initial failures once.
    if (watch.previous !== observation && (watch.previous !== undefined || observation === 'error')) {
      notify(watch)
    }
    watch.previous = observation
  }

  function stopUnused(): void {
    if (!watches.size && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  return {
    subscribe(paths, listener) {
      if (disposed) return () => {}
      const unique = [...new Set(paths)]
      const additions = unique.filter(path => !watches.has(path))
      if (watches.size + additions.length > 64) throw new Error('Workspace observation is limited to 64 paths')
      const subscriber: Subscription = { listener, active: true }
      for (const path of unique) {
        let watch = watches.get(path)
        if (!watch) {
          watch = { path, subscribers: new Set() }
          watches.set(path, watch)
        }
        watch.subscribers.add(subscriber)
        void poll(watch)
      }
      if (watches.size && !timer) {
        timer = setInterval(() => {
          for (const watch of watches.values()) void poll(watch)
        }, intervalMs)
        timer.unref?.()
      }
      return () => {
        if (!subscriber.active) return
        subscriber.active = false
        pending.delete(subscriber)
        for (const path of unique) {
          const watch = watches.get(path)
          if (!watch) continue
          watch.subscribers.delete(subscriber)
          if (!watch.subscribers.size) {
            watches.delete(path)
            watch.controller?.abort()
          }
        }
        stopUnused()
      }
    },
    dispose() {
      disposed = true
      for (const watch of watches.values()) watch.controller?.abort()
      watches.clear()
      pending.clear()
      stopUnused()
    },
  }
}
