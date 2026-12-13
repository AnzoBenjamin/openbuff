import { lstatSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { isGeneratedOperationalArtifact } from '@codebuff/indexer'
import { directoryWatchWorkerSource, isDirAtOrUnderPrefix } from './index-dir-watch-worker'

import type { Dirent } from 'node:fs'
import type {
  DirectoryWatchWorkerInbound,
  DirectoryWatchWorkerOutbound,
} from './index-dir-watch-worker'
import { logger } from './logger'

// Mirrors IGNORED_TOP_LEVEL in index-workspace-watcher.ts. Re-declared locally
// instead of imported to avoid a circular module dependency: the watcher
// imports this pool for the Linux+Bun wiring. The scan applies these names at
// the TOP LEVEL only, matching the recursive watcher's classifier (nested
// directories with the same names stay watched).
const IGNORED_TOP_LEVEL = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.output',
  '.turbo',
  'coverage',
])

/**
 * Cap on concurrently open fs.watch descriptors inside the worker. Every
 * watched directory costs one fd; subtrees beyond this cap (or beyond
 * `maxDepth`) are simply unwatched and rely on the index manager's age-based
 * integrity sweep.
 */
export const MAX_DIR_WATCHERS = 128

const DEFAULT_MAX_DEPTH = 8
const DEFAULT_CACHE_DIR = '.codebuff-index'

export type DirectoryWatchRawEvent = { dir: string; fileName: string }

export type DirectoryWatchCoverage = {
  watchedDirectories: number
  uncoveredRoots: string[]
  complete: boolean
}

export type DirectoryIndexWatchHandle = {
  /** Stop the worker and release every descriptor it holds. */
  close: () => void
  /** Watch one more directory; dropped with a bounded warning at the fd cap. */
  addDir: (dir: string) => void
  /** Close the watcher at `prefix` and every watcher underneath it. */
  removePrefix: (prefix: string) => void
  /** Whether `dir` (or a subdirectory under `dir`) was tracked as a directory. */
  hasDir?: (dir: string) => boolean
  /** Current directory watch coverage and explicit uncovered directory gaps. */
  getCoverage: () => DirectoryWatchCoverage
}

export function collectWatchableDirectoriesWithGaps(
  projectRoot: string,
  options: {
    maxWatchers?: number
    maxDepth?: number
    cacheDir?: string
  } = {},
): { watchedDirs: string[]; uncoveredRoots: string[]; complete: boolean } {
  const maxWatchers = options.maxWatchers ?? MAX_DIR_WATCHERS
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const cacheDir = (options.cacheDir ?? DEFAULT_CACHE_DIR)
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/$/, '')
  const root = path.resolve(projectRoot)
  if (maxWatchers < 1) {
    return { watchedDirs: [], uncoveredRoots: ['.'], complete: false }
  }
  const dirs = [root]
  const uncovered = new Set<string>()
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
  let cursor = 0
  while (cursor < queue.length) {
    const { dir, depth } = queue[cursor++]!
    const dirRel = path.relative(root, dir).replace(/\\/g, '/') || '.'
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      uncovered.add(dirRel)
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (depth === 0 && IGNORED_TOP_LEVEL.has(entry.name)) continue
      const child = path.join(dir, entry.name)
      try {
        if (lstatSync(child).isSymbolicLink()) continue
      } catch {
        uncovered.add(path.relative(root, child).replace(/\\/g, '/'))
        continue
      }
      const childRelative = path.relative(root, child).replace(/\\/g, '/')
      if (
        isGeneratedOperationalArtifact(childRelative) ||
        childRelative === cacheDir ||
        childRelative.startsWith(`${cacheDir}/`)
      ) {
        continue
      }
      if (depth >= maxDepth || dirs.length >= maxWatchers) {
        uncovered.add(childRelative)
        continue
      }
      dirs.push(child)
      queue.push({ dir: child, depth: depth + 1 })
    }
  }
  const uncoveredRoots = [...uncovered].sort()
  return {
    watchedDirs: dirs,
    uncoveredRoots,
    complete: uncoveredRoots.length === 0,
  }
}

/**
 * Bounded BFS from projectRoot collecting directories eligible for a
 * non-recursive watcher: real directories only (no symlinks), skipping the
 * index cache dir at any depth and the top-level ignore names ONLY at the
 * top level (mirroring the recursive watcher's classifier, so nested
 * directories named like a top-level ignore — e.g. src/dist — stay watched).
 * projectRoot itself is always first.
 */
export function collectWatchableDirectories(
  projectRoot: string,
  options: {
    maxWatchers?: number
    maxDepth?: number
    cacheDir?: string
  } = {},
): string[] {
  return collectWatchableDirectoriesWithGaps(projectRoot, options).watchedDirs
}

/**
 * Bounded warning sink for the watch pool. Defaults to the shared CLI
 * logger; tests inject a recorder. Context travels in the data payload
 * (root, dir, counts) rather than interpolated into the message string.
 */
export type IndexWatchWarn = (
  data: Record<string, unknown>,
  msg: string,
) => void

/**
 * Structural subset of node:worker_threads.Worker that the pool needs. Kept
 * narrow so the failure/restart policy is unit-testable with fake workers.
 */
export type DirectoryWatchWorkerLike = {
  on(event: string, listener: (...args: unknown[]) => void): unknown
  postMessage(message: DirectoryWatchWorkerInbound): void
  terminate(): Promise<number>
  unref(): void
}

const DEFAULT_MAX_WARN_KEYS = 32

/**
 * Warn at most once per distinct key (and at most `maxKeys` keys total) so
 * per-event failures — one of hundreds of directories failing watch() —
 * cannot spam the log. Keys beyond the bound stay silent; the age-based
 * integrity sweep still covers them.
 */
export function createBoundedWarnLatch(
  warn: IndexWatchWarn,
  maxKeys: number = DEFAULT_MAX_WARN_KEYS,
): (key: string, data: Record<string, unknown>, msg: string) => void {
  const seen = new Set<string>()
  return (key, data, msg) => {
    if (seen.has(key) || seen.size >= maxKeys) return
    seen.add(key)
    warn(data, msg)
  }
}

/** Restart policy: one bounded retry after a short delay, then degrade. */
const MAX_WORKER_RESTARTS = 1
const WORKER_RESTART_DELAY_MS = 2_000

export type WorkerRestartScheduler = (
  callback: () => void,
  delayMs: number,
) => { cancel: () => void }

const defaultRestartScheduler: WorkerRestartScheduler = (
  callback,
  delayMs,
) => {
  const timer = setTimeout(callback, delayMs)
  // A pending restart must never hold the CLI process open.
  timer.unref?.()
  return { cancel: () => clearTimeout(timer) }
}

export type WorkerSupervisorParams = {
  projectRoot: string
  spawn: () => DirectoryWatchWorkerLike
  onMessage: (message: DirectoryWatchWorkerOutbound) => void
  onGap?: () => void
  onDegrade: () => void
  warn: IndexWatchWarn
  /** Restart attempts before degrading permanently. Default: one. */
  maxRestarts?: number
  restartDelayMs?: number
  scheduleRestart?: WorkerRestartScheduler
  /** Called after a fresh worker spawns so the parent can re-seed state. */
  onRestart?: (post: (message: DirectoryWatchWorkerInbound) => void) => void
}

export type WorkerSupervisor = {
  /** Post unless closed or degraded (silent no-op when gated). */
  post: (message: DirectoryWatchWorkerInbound) => void
  /** Post even while a restart is pending (best-effort, never throws). */
  postRaw: (message: DirectoryWatchWorkerInbound) => void
  close: () => void
  isDegraded: () => boolean
}

/**
 * Owns the pool worker's lifecycle: message dispatch, one bounded restart
 * after a crash, and a permanent degrade (onDegrade → markStale) once the
 * restarts are exhausted. A crashed worker must never crash the main
 * process, and unref/terminate semantics never hold the process open.
 */
export function createWorkerSupervisor(
  params: WorkerSupervisorParams,
): WorkerSupervisor {
  const maxRestarts = params.maxRestarts ?? MAX_WORKER_RESTARTS
  const restartDelayMs = params.restartDelayMs ?? WORKER_RESTART_DELAY_MS
  const scheduleRestart = params.scheduleRestart ?? defaultRestartScheduler

  const spawnWorker = () => {
    const worker = params.spawn()
    // Never hold the CLI process open at exit (mirrors persistent: false).
    worker.unref()
    return worker
  }

  let worker = spawnWorker()
  let closed = false
  let degraded = false
  let restarts = 0
  let failureHandled = false
  let restartHandle: { cancel: () => void } | undefined

  const degrade = () => {
    if (degraded) return
    degraded = true
    params.warn(
      { projectRoot: params.projectRoot, restartAttempts: restarts },
      '[index-watch] worker crashed; degrading to the age-based integrity sweep',
    )
    params.onDegrade()
  }

  const handleFailure = () => {
    if (closed || degraded || failureHandled) return
    failureHandled = true
    params.onGap?.()
    if (restarts >= maxRestarts) {
      degrade()
      return
    }
    restarts += 1
    params.warn(
      { projectRoot: params.projectRoot, attempt: restarts },
      '[index-watch] worker crashed; retrying once',
    )
    restartHandle = scheduleRestart(() => {
      restartHandle = undefined
      if (closed || degraded) return
      try {
        worker = spawnWorker()
        failureHandled = false
        attach(worker)
        params.onRestart?.((message) => postRaw(message))
      } catch {
        degrade()
      }
    }, restartDelayMs)
  }

  const attach = (target: DirectoryWatchWorkerLike) => {
    target.on('message', (raw: unknown) => {
      if (closed || degraded || failureHandled || target !== worker) return
      const message = raw as DirectoryWatchWorkerOutbound
      if (!message || typeof message !== 'object') return
      params.onMessage(message)
    })
    const lost = () => {
      if (worker === target) handleFailure()
    }
    target.on('error', lost)
    target.on('exit', lost)
  }
  attach(worker)

  const postRaw = (message: DirectoryWatchWorkerInbound) => {
    try {
      worker.postMessage(message)
    } catch {
      handleFailure()
    }
  }

  return {
    post: (message) => {
      if (closed || degraded) return
      postRaw(message)
    },
    postRaw,
    close: () => {
      if (closed) return
      closed = true
      restartHandle?.cancel()
      postRaw({ type: 'close' })
      void worker.terminate()
    },
    isDegraded: () => degraded,
  }
}

/**
 * Start a worker-thread pool of non-recursive per-directory watchers for
 * platforms without recursive watching support (Linux + Bun). The worker owns
 * every fs.watch handle so platform watcher bugs cannot crash the main
 * thread, and unref/terminate semantics guarantee the watchers never hold the
 * process open. A crash triggers one bounded restart attempt; once that is
 * exhausted the pool degrades permanently to the age-based integrity sweep,
 * with cap drops, failed directory watches, and the degrade itself surfaced
 * through bounded, deduplicated warnings.
 */
export function startDirectoryIndexWatch(params: {
  projectRoot: string
  cacheDir?: string
  onRawEvent: (raw: DirectoryWatchRawEvent) => void
  onGap?: () => void
  onDegrade: () => void
  maxWatchers?: number
  maxDepth?: number
  /** Injectable warning sink; defaults to the shared CLI logger. */
  onWarn?: IndexWatchWarn
  onCoverageChange?: (coverage: DirectoryWatchCoverage) => void
}): DirectoryIndexWatchHandle {
  const initialScan = collectWatchableDirectoriesWithGaps(params.projectRoot, {
    maxWatchers: params.maxWatchers,
    maxDepth: params.maxDepth,
    cacheDir: params.cacheDir,
  })
  const dirs = initialScan.watchedDirs
  const maxWatchers = params.maxWatchers ?? MAX_DIR_WATCHERS
  const projectRoot = path.resolve(params.projectRoot)
  const warn: IndexWatchWarn =
    params.onWarn ?? ((data, msg) => logger.warn(data, msg))
  // Bounded, deduplicated warnings: one per root for fd-cap drops, one per
  // failed directory — never per event.
  const warnOnce = createBoundedWarnLatch(warn)
  const postedDirs = new Set(dirs)
  const confirmed = new Set<string>()
  const failed = new Set<string>()
  let unavailable = false
  let capDropped = false
  let gaps = initialScan.uncoveredRoots
  const relative = (dir: string) => path.relative(projectRoot, dir).replace(/\\/g, '/') || '.'
  const computeCoverage = (): DirectoryWatchCoverage => {
    const uncovered = new Set(gaps)
    if (unavailable || capDropped) uncovered.add('.')
    for (const dir of postedDirs) if (!confirmed.has(dir)) uncovered.add(relative(dir))
    return {
      watchedDirectories: confirmed.size,
      uncoveredRoots: [...uncovered].sort(),
      complete: uncovered.size === 0,
    }
  }
  const publish = () => params.onCoverageChange?.(computeCoverage())
  publish()

  // Re-list after each batch of subscriptions is acknowledged. This closes
  // both startup races and the arrival of an already populated directory.
  const resweep = () => {
    if (unavailable) return
    const scan = collectWatchableDirectoriesWithGaps(params.projectRoot, params)
    gaps = scan.uncoveredRoots
    for (const dir of scan.watchedDirs) {
      if (postedDirs.has(dir)) continue
      if (postedDirs.size >= maxWatchers) {
        gaps.push(relative(dir))
        continue
      }
      postedDirs.add(dir)
      supervisor.post({ type: 'add', dir })
    }
    publish()
  }
  const finishBatch = () => {
    if (confirmed.size + failed.size !== postedDirs.size) return
    resweep()
    // Files could change between the parent event and worker subscription.
    params.onGap?.()
  }
  const supervisor = createWorkerSupervisor({
    projectRoot,
    spawn: () =>
      new Worker(
        directoryWatchWorkerSource,
        // The actual fs.watch handles live in a worker thread: Bun's Linux
        // watcher can SIGILL-trap, so never call fs.watch on the main thread
        // here.
        { eval: true, workerData: { dirs: [...postedDirs], maxWatchers } },
      ),
    onMessage: (message) => {
      if (message.type === 'event') {
        params.onRawEvent({ dir: message.dir, fileName: message.fileName })
        return
      }
      if (message.type === 'watching') {
        if (!postedDirs.has(message.dir)) return
        confirmed.add(message.dir)
        finishBatch()
        return
      }
      if (message.type === 'cap-drop') {
        capDropped = true
        gaps.push('.')
        publish()
        warnOnce(
          'cap-drop',
          { projectRoot, activeWatchers: message.count },
          '[index-watch] directory watcher fd cap reached; extra subtrees rely on the age-based integrity sweep',
        )
        return
      }
      // 'watch-error' / 'watch-failed': the failed directory stays unwatched
      // with no retry spam; the age-based sweep covers its subtree.
      if (!postedDirs.has(message.dir)) return
      confirmed.delete(message.dir)
      failed.add(message.dir)
      publish()
      finishBatch()
      warnOnce(
        `dir:${message.dir}`,
        { projectRoot, dir: message.dir },
        '[index-watch] directory watch failed; its subtree relies on the age-based integrity sweep',
      )
    },
    onGap: () => {
      unavailable = true
      confirmed.clear()
      failed.clear()
      publish()
      params.onGap?.()
    },
    onDegrade: params.onDegrade,
    warn,
    onRestart: () => {
      unavailable = false
      capDropped = false
      resweep()
    },
  })

  let closed = false
  return {
    close: () => {
      if (closed) return
      closed = true
      supervisor.close()
    },
    addDir: (dir) => {
      if (closed || unavailable) return
      if (postedDirs.size >= maxWatchers && !postedDirs.has(dir)) {
        warnOnce('cap-drop', { projectRoot, activeWatchers: postedDirs.size },
          '[index-watch] directory watcher fd cap reached; extra subtrees rely on the age-based integrity sweep')
      }
      resweep()
    },
    removePrefix: (prefix) => {
      if (closed) return
      for (const dir of postedDirs) {
        if (!isDirAtOrUnderPrefix(dir, prefix)) continue
        postedDirs.delete(dir)
        confirmed.delete(dir)
        failed.delete(dir)
      }
      supervisor.post({ type: 'remove-prefix', prefix })
      publish()
    },
    hasDir: (dir) => {
      for (const tracked of postedDirs) {
        if (isDirAtOrUnderPrefix(tracked, dir)) return true
      }
      return false
    },
    getCoverage: computeCoverage,
  }
}
