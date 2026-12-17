import path from 'node:path'
import { statProjectFiles, walkProject } from './file-walker'
import { collectNativePreciseEdges, type NativeScipClient } from './native-scip'
import { hasPendingChanges } from './repository-service-v2-basis'
import {
  ALL_CODE_MAP_LANGUAGES,
  DEFAULT_PRODUCER_DESCRIPTORS,
  ProducerRegistry,
  type ProjectProducerCapability,
  type SupportedCodeMapLanguage,
} from './producer-registry'
import type { LspWorkerRequest, LspWorkerResult } from './lsp-worker'
import type { IndexEdge } from './types'

/** These callbacks are captured by the host, never loaded from project code.
 * Discovery must not execute a project binary. run owns execution admission,
 * containment and process cleanup, using the same gate as interactive LSP.
 */
export interface LiveProducerHost {
  discover(
    language: SupportedCodeMapLanguage,
    root: string,
    signal: AbortSignal,
  ): Promise<{
    available: boolean
    producerId?: string
    reason?: string
  }>
  run(request: LspWorkerRequest): Promise<LspWorkerResult>
}
export interface LiveProducerBasis {
  generation: number
  sourceDigest: string
  /** Full inventory initially; subsequent calls may contain changed paths only. */
  paths?: readonly string[]
  /** Native invalidatedClosure, including changed/deleted files and callers. */
  invalidatedPaths?: readonly string[]
}
export interface LiveProducerReport {
  language: SupportedCodeMapLanguage
  status: LspWorkerResult['status'] | 'stale'
  accepted: number
  reason?: string
}
export interface LiveProducerController {
  /** Cancel obsolete work immediately; only a subsequent verified basis restarts it. */
  invalidate(paths: readonly string[]): void
  update(basis: LiveProducerBasis): void
  /** Immediately run a pending debounce and join current work. */
  flush(): Promise<readonly LiveProducerReport[]>
  capabilities(): ProjectProducerCapability[]
  dispose(): Promise<void>
}

const languageExtensions: Readonly<Record<string, SupportedCodeMapLanguage>> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.rs': 'rust',
  '.go': 'go',
  '.py': 'python',
  '.pyi': 'python',
  '.java': 'java',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.cs': 'csharp',
  '.rb': 'ruby',
  '.php': 'php',
  '.swift': 'swift',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.gd': 'gdscript',
}
function validBasis(value: LiveProducerBasis) {
  return (
    Number.isSafeInteger(value.generation) &&
    value.generation > 0 &&
    Boolean(value.sourceDigest.trim())
  )
}
function sameBasis(left: LiveProducerBasis, right: LiveProducerBasis) {
  return (
    left.generation === right.generation &&
    left.sourceDigest === right.sourceDigest
  )
}
function withCancellation<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cancel = () => {
      signal.removeEventListener('abort', cancel)
      reject(signal.reason ?? Error('Producer cancelled'))
    }
    if (signal.aborted) {
      cancel()
      void work.catch(() => {})
      return
    }
    signal.addEventListener('abort', cancel, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener('abort', cancel)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', cancel)
        reject(error)
      },
    )
  })
}
function cleanPath(value: string): string | undefined {
  if (
    !value ||
    value.includes('\0') ||
    value.includes('\\') ||
    path.posix.isAbsolute(value)
  )
    return
  const normalized = path.posix.normalize(value)
  if (normalized === '..' || normalized.startsWith('../') || normalized === '.')
    return
  return normalized
}

/** Real lifecycle orchestration; source-index owns one instance per controller.
 * Work starts only after a reconciled native generation is supplied. An absent
 * trusted host is an explicit structural capability, never implicit PATH spawn.
 */
export function createLiveProducerController(options: {
  root: string
  client: NativeScipClient
  exclude?: readonly string[]
  host?: LiveProducerHost
  debounceMs?: number
}): LiveProducerController {
  const root = path.resolve(options.root)
  const exclude = [...(options.exclude ?? [])]
  const registry = new ProducerRegistry()
  const capabilities = new Map<
    SupportedCodeMapLanguage,
    ProjectProducerCapability
  >()
  const edgesByLanguage = new Map<SupportedCodeMapLanguage, IndexEdge[]>()
  const inventory = new Set<string>()
  const dirty = new Set<string>()
  const inFlightPaths = new Set<string>()
  let activePass = false
  let retryPending = false
  let inventoryLoaded = false
  let disposed = false
  let revision = 0
  let basis: LiveProducerBasis | undefined
  let signal: AbortSignal | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let queued = false
  let running: Promise<void> = Promise.resolve()
  let reports: LiveProducerReport[] = []

  function capability(
    language: SupportedCodeMapLanguage,
    report: LiveProducerReport,
    producerId?: string,
  ) {
    capabilities.set(language, {
      language,
      activeTier: report.status === 'ok' ? 'precise' : 'structural',
      producerId: producerId ?? DEFAULT_PRODUCER_DESCRIPTORS[language].id,
      ...(report.reason ? { reason: report.reason } : {}),
    })
  }
  function current(
    token: number,
    expected: LiveProducerBasis,
    abort: AbortSignal,
  ) {
    return (
      !disposed &&
      token === revision &&
      !abort.aborted &&
      basis &&
      sameBasis(basis, expected)
    )
  }
  async function run() {
    if (!basis || !signal || disposed) return
    const token = revision
    const expected = { ...basis }
    const abort = signal
    const changed = new Set(dirty)
    dirty.clear()
    inFlightPaths.clear()
    for (const p of changed) inFlightPaths.add(p)
    const output: LiveProducerReport[] = []
    if (!options.host) {
      reports = ALL_CODE_MAP_LANGUAGES.map((language) => ({
        language,
        status: 'unavailable',
        accepted: 0,
        reason: 'trusted-lsp-host-unavailable',
      }))
      for (const report of reports) capability(report.language, report)
      return
    }
    if (
      !options.client.supportedCapabilities.includes('submit_precise') ||
      !options.client.submitPrecise
    ) {
      reports = ALL_CODE_MAP_LANGUAGES.map((language) => ({
        language,
        status: 'unavailable',
        accepted: 0,
        reason: 'native-submit-precise-unavailable',
      }))
      for (const report of reports) capability(report.language, report)
      return
    }
    if (!inventoryLoaded) {
      for (const file of await walkProject(root, exclude))
        inventory.add(file.relativePath)
      inventoryLoaded = true
      for (const p of inventory) changed.add(p)
    }
    const candidates = await statProjectFiles(
      root,
      [...new Set([...inventory, ...changed])],
      exclude,
    )
    const eligible = new Set(candidates.map((f) => f.relativePath))
    for (const p of inventory) if (!eligible.has(p)) inventory.delete(p)
    for (const p of eligible) inventory.add(p)
    if (!current(token, expected, abort)) return
    const languages = new Map<SupportedCodeMapLanguage, string[]>()
    for (const p of inventory) {
      const language = languageExtensions[path.posix.extname(p).toLowerCase()]
      if (language) {
        const paths = languages.get(language) ?? []
        paths.push(p)
        languages.set(language, paths)
      }
    }
    // A producer contribution is a full replacement in Rust. Retain edges from
    // untouched files, but re-run every invalidated caller and dependency.
    for (const [language, paths] of languages) {
      if (!current(token, expected, abort)) break
      const previous = edgesByLanguage.get(language)
      const analyze = previous ? paths.filter((p) => changed.has(p)) : paths
      if (
        previous &&
        analyze.length === 0 &&
        !previous.some((e) => changed.has(e.from) || changed.has(e.to))
      )
        continue
      let report: LiveProducerReport
      let producerId: string | undefined
      try {
        const discovery = await withCancellation(
          options.host.discover(language, root, abort),
          abort,
        )
        producerId = discovery.producerId
        if (!discovery.available) {
          report = {
            language,
            status: 'unavailable',
            accepted: 0,
            reason: discovery.reason ?? 'external-compiler-unavailable',
          }
        } else {
          const result = await withCancellation(
            options.host.run({
              projectRoot: root,
              language,
              relativePaths: analyze,
              closedPaths: [...changed].filter((p) => !eligible.has(p)),
              signal: abort,
            }),
            abort,
          )
          if (!current(token, expected, abort)) break
          if (result.status !== 'ok') {
            report = {
              language,
              status: result.status,
              accepted: 0,
              reason: result.reason,
            }
          } else {
            const retained = (previous ?? []).filter(
              (e) =>
                !changed.has(e.from) &&
                !changed.has(e.to) &&
                eligible.has(e.from) &&
                eligible.has(e.to),
            )
            const merged = [...retained, ...result.edges]
            const { edges, missing } = await collectNativePreciseEdges(
              root,
              options.client,
              expected,
              merged,
              exclude,
            )
            if (missing.length)
              throw Error(
                'LSP returned paths outside the admitted source generation',
              )
            if (!current(token, expected, abort)) break
            const status = await options.client.getStatus()
            if (
              status.generation !== expected.generation ||
              status.sourceDigest !== expected.sourceDigest ||
              hasPendingChanges(status) ||
              status.uncertainty
            ) {
              report = {
                language,
                status: 'stale',
                accepted: 0,
                reason: 'source-generation-changed-before-precise-submission',
              }
            } else {
              const acknowledgement = await options.client.submitPrecise({
                ...expected,
                producer: `lsp:${language}`,
                edges,
                exclude,
              })
              if (!current(token, expected, abort)) break
              if (
                !Number.isSafeInteger(acknowledgement.accepted) ||
                acknowledgement.accepted !== edges.length ||
                !Number.isSafeInteger(acknowledgement.generation) ||
                acknowledgement.generation <= expected.generation ||
                !acknowledgement.retrievalDigest
              ) {
                throw Error('Invalid native precise acknowledgement')
              }
              expected.generation = acknowledgement.generation
              basis = { ...basis, generation: acknowledgement.generation }
              // Own acknowledged publications advance retrieval generation only;
              // they must not cancel this source-bound producer pass.
              registry.acknowledgeProjectGeneration(root, expected)
              const adopted = registry.adoptPreciseEdges({
                projectRoot: root,
                ...expected,
                language,
                edges: merged,
              })
              if (!adopted.accepted) throw Error(adopted.reason)
              edgesByLanguage.set(language, merged)
              report = {
                language,
                status: 'ok',
                accepted: acknowledgement.accepted,
              }
            }
          }
        }
      } catch (error) {
        report = {
          language,
          status: abort.aborted ? 'aborted' : 'failed',
          accepted: 0,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
      output.push(report)
      if (['failed', 'refused', 'stale'].includes(report.status))
        retryPending = true
      capability(language, report, producerId)
      if (report.status === 'stale' || abort.aborted) break
    }
    if (token === revision) reports = output
  }
  function launch() {
    if (!queued || disposed) return
    queued = false
    if (timer) clearTimeout(timer)
    timer = undefined
    running = running
      .catch(() => {})
      .then(async () => {
        activePass = true
        try {
          await run()
        } finally {
          activePass = false
          inFlightPaths.clear()
        }
      })
      .catch((error) => {
        reports = [
          {
            language: 'typescript',
            status: 'failed',
            accepted: 0,
            reason: error instanceof Error ? error.message : String(error),
          },
        ]
      })
  }
  function invalidate(paths: readonly string[]) {
    if (disposed) return
    revision++
    if (timer) clearTimeout(timer)
    timer = undefined
    queued = false
    for (const p of inFlightPaths) dirty.add(p)
    for (const p of paths) {
      const normalized = cleanPath(p)
      if (normalized) {
        dirty.add(normalized)
        inventory.add(normalized)
      }
    }
    if (basis)
      registry.advanceProjectBasis({
        projectRoot: root,
        ...basis,
        invalidatedPaths: [...dirty],
      })
    for (const [language, cap] of capabilities)
      capabilities.set(language, {
        ...cap,
        activeTier: 'structural',
        reason: 'source-invalidated-awaiting-reconciliation',
      })
  }
  return {
    invalidate,
    update(next) {
      if (disposed || !validBasis(next)) return
      if (
        basis &&
        basis.sourceDigest === next.sourceDigest &&
        !retryPending &&
        !dirty.size &&
        !next.paths?.length &&
        !next.invalidatedPaths?.length
      ) {
        // Retrieval-only publications do not restart an unchanged source pass.
        // Ignore older query responses that predate our own acknowledgement.
        if (next.generation > basis.generation && !activePass) {
          registry.acknowledgeProjectGeneration(root, next)
          basis = { ...basis, generation: next.generation }
        }
        return
      }
      for (const p of inFlightPaths) dirty.add(p)
      if (retryPending) {
        for (const p of inventory) dirty.add(p)
        retryPending = false
      }
      revision++
      for (const p of [
        ...(next.paths ?? []),
        ...(next.invalidatedPaths ?? []),
      ]) {
        const normalized = cleanPath(p)
        if (normalized) {
          dirty.add(normalized)
          inventory.add(normalized)
        }
      }
      // A changed source digest without a caller closure invalidates all old
      // contributions; querying stale precise edges is never a fallback.
      if (
        basis &&
        basis.sourceDigest !== next.sourceDigest &&
        !next.invalidatedPaths?.length
      ) {
        for (const p of inventory) dirty.add(p)
        inventoryLoaded = false
        edgesByLanguage.clear()
      }
      basis = { ...next }
      signal = registry.advanceProjectBasis({
        projectRoot: root,
        ...next,
        invalidatedPaths: [...dirty],
      })
      for (const [language, cap] of capabilities)
        capabilities.set(language, {
          ...cap,
          activeTier: 'structural',
          reason: 'producer-update-pending',
        })
      queued = true
      if (timer) clearTimeout(timer)
      timer = setTimeout(launch, Math.max(0, options.debounceMs ?? 50))
    },
    async flush() {
      launch()
      await running
      return reports
    },
    capabilities() {
      return ALL_CODE_MAP_LANGUAGES.map(
        (language) =>
          capabilities.get(language) ?? {
            language,
            activeTier: 'structural',
            producerId: DEFAULT_PRODUCER_DESCRIPTORS[language].id,
            reason: options.host
              ? 'producer-not-run'
              : 'trusted-lsp-host-unavailable',
          },
      )
    },
    async dispose() {
      if (disposed) return
      disposed = true
      if (timer) clearTimeout(timer)
      registry.dispose()
      await running
    },
  }
}
