import { readFile, lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

import { getPackagedCliAssetDir } from '@codebuff/code-map/utils'
import { queryIndexParams } from '@codebuff/common/tools/params/tool/query-index'
import {
  getHostReadProjectRoot,
  isProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import {
  IndexManager,
  RepositoryServiceError,
  queryRepositoryIntelligenceV2,
  validateLinearRankerWeights,
} from '@codebuff/indexer'
import { statProjectFiles } from '@codebuff/indexer/file-walker'
import { sanitizeIndexCacheDir } from '@codebuff/indexer/index-store'

import { getSystemProcessEnv } from '../env'

import type { ClientToolCall } from '@codebuff/common/tools/list'
import type { NativeToolResultErrorOutputV1 } from '@codebuff/common/tools/results/filesystem'
import type { HostReadPolicy } from '@codebuff/common/util/project-path-containment'
import type { ToolResultOutput } from '@codebuff/common/types/messages/content-part'
import type {
  EmbedFn,
  IndexingConfig,
  IndexStatus,
  QueryIndexResult,
} from '@codebuff/indexer'

/** Transport can narrow this tool to its admitted cwd, never select a wider root. */
export const queryIndexWorkspace = Symbol('openbuff.queryIndexWorkspace')

export type NativeQueryIndexBinding = Readonly<{
  config: IndexingConfig
  intelligence?: {
    backend?: 'auto' | 'embedded' | 'rust-sqlite'
    watchBudget?: { maxWatches?: number; coalesceWindowMs?: number }
    reranker?: { enabled?: boolean; weightsPath?: string }
  }
  customView: boolean
  workspace?: string
  /**
   * Explicit host opt-in for semantic routing in runNativeQueryIndex.
   * Defaults to false so bare SDK invocations never emit external egress.
   */
  semanticOptIn?: boolean
  embedder?: EmbedFn
}>

type QueryInput = ClientToolCall<'query_index'>['input']
const WAIT_MS = 2_000
const MAX_RELATED = 5
const MAX_PATH = 1_024
const MAX_RESULTS_BYTES = 32_000
const FALLBACK =
  'Use read_files, glob, or list_directory in the admitted workspace instead.'

type NativeStatus = Pick<
  IndexStatus,
  | 'state'
  | 'ready'
  | 'stale'
  | 'refreshing'
  | 'semantic'
  | 'totalIndexed'
  | 'indexAge'
>
const disabledStatus: NativeStatus = {
  state: 'disabled',
  ready: false,
  stale: false,
  refreshing: false,
  semantic: 'disabled',
  totalIndexed: 0,
  indexAge: 0,
}

function failed(
  callId: string,
  message: string,
  code: 'unsupported' | 'invalid_request' | 'io_error' = 'unsupported',
): NativeToolResultErrorOutputV1 {
  return [
    {
      type: 'json',
      value: {
        kind: 'native_tool_result_error',
        version: 1,
        toolName: 'query_index',
        lifecycle: {
          kind: 'tool_lifecycle',
          version: 1,
          callId,
          sequence: 0,
          state: 'failed',
        },
        error: {
          code,
          retryable: code === 'io_error',
          message: `query_index_unavailable: ${message} ${FALLBACK}`,
        },
        issueCount: 0,
      },
    },
  ]
}

async function directoryIdentity(root: string): Promise<string | undefined> {
  const info = await lstat(root, { bigint: true })
  return info.isDirectory() ? `${info.dev}:${info.ino}` : undefined
}

async function lstatIfPresent(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

/** The durable index writes repository identity files. Do not follow a
 * worktree gitdir, commondir or identity-file link outside this authority. */
async function hasLocalGitMetadata(root: string): Promise<boolean> {
  const git = path.join(root, '.git')
  const entry = await lstatIfPresent(git)
  if (!entry) return true
  if (
    !entry.isDirectory() ||
    (await lstatIfPresent(path.join(git, 'commondir')))
  )
    return false
  for (const name of ['openbuff-repository-id', 'openbuff-worktree-id']) {
    const identity = await lstatIfPresent(path.join(git, name))
    if (identity && (!identity.isFile() || identity.nlink !== 1)) return false
  }
  return true
}

function isQueryablePath(value: string): boolean {
  return (
    value.length <= MAX_PATH &&
    !/[:\\\0]/.test(value) &&
    value
      .split('/')
      .every((part) => part !== '' && part !== '.' && part !== '..')
  )
}

export async function findIndexedTestReferences(
  files: readonly string[],
  context: Omit<Parameters<typeof runNativeQueryIndex>[0], 'input'>,
) {
  const maxSeeds = 10
  const limit = 50
  const seeds = [...new Set(files.filter(isQueryablePath))]
  const references = await Promise.all(seeds.slice(0, maxSeeds).map(async (source) => {
    const result = queryIndexParams.outputSchema.safeParse(await runNativeQueryIndex({
      ...context,
      input: { query: '', mode: 'references', from: source, limit },
    }))
    const value = result.success ? result.data[0]?.value : undefined
    if (!value?.status?.ready || value.status.stale || value.status.refreshing || !value.snapshot)
      return undefined
    return {
      source,
      generation: value.snapshot.retrievalGenerationId ?? value.snapshot.snapshotId,
      partial: value.status.state !== 'ready',
      capped: value.results.length === limit,
      paths: value.results.filter(row =>
        row.matchedOn.includes('graph') &&
        row.relatedFiles?.some(related => related.path === source),
      ).map(row => row.path),
    }
  }))
  const observed = references.filter(row => row !== undefined)
  const mixedGenerations = new Set(observed.map(row => row.generation)).size > 1
  const bySource = new Map(mixedGenerations ? [] : observed.map(row => [row.source, row.paths] as const))
  return {
    reverseDeps: bySource.size ? (file: string) => bySource.get(file) ?? [] : undefined,
    referencesTruncated: seeds.length > maxSeeds || observed.some(row => row.capped),
    referencesUnavailable: mixedGenerations || observed.some(row => row.partial) ||
      observed.length < references.length,
  }
}

/** The in-process index is lexical only. Never attach/reuse an embedder and
 * never start the old compiled CLI's automatic grammar repair download. */
export async function runNativeQueryIndex({
  callId,
  input,
  cwd,
  readPolicy,
  binding,
  signal,
}: {
  callId: string
  input: QueryInput
  cwd?: string
  readPolicy?: HostReadPolicy
  binding?: NativeQueryIndexBinding
  signal?: AbortSignal
}): Promise<ToolResultOutput[]> {
  signal?.throwIfAborted()
  if (!binding || !cwd || !readPolicy || isProjectOnlyReadPolicy(readPolicy)) {
    return failed(callId, 'No supported local host workspace is admitted.')
  }
  const { config } = binding
  if (binding.customView) {
    return failed(
      callId,
      'The native index cannot enforce a supplied filesystem, file snapshot, or read policy. Provide a query_index override for that view.',
    )
  }
  const admitted = getHostReadProjectRoot(readPolicy)
  if (
    path.resolve(cwd) !== admitted.projectRoot ||
    (binding.workspace !== undefined &&
      path.resolve(binding.workspace) !== admitted.realProjectRoot)
  ) {
    return failed(
      callId,
      'The transport and index do not have the same admitted workspace.',
    )
  }
  if (config.enabled === false) {
    const message = `Indexing is disabled by the captured project configuration. ${FALLBACK}`
    return [
      {
        type: 'json',
        value: {
          kind: 'query_index_result',
          schemaVersion: 1,
          results: [],
          totalIndexed: 0,
          indexAge: 0,
          status: { ...disabledStatus, diagnostics: [], message },
          message,
        },
      },
    ]
  }
  if (
    (input.query?.length ?? 0) > 8_192 ||
    [input.from, input.to, ...(input.pathPrefixes ?? [])].some(
      (value) => (value?.length ?? 0) > MAX_PATH,
    ) ||
    input.fileTypes?.some((value) => value.length > 64)
  ) {
    return failed(
      callId,
      'The query or path selectors exceed the tool limits.',
      'invalid_request',
    )
  }
  const env = getSystemProcessEnv()
  if (
    env.CODEBUFF_IS_BINARY === 'true' &&
    env.CODEBUFF_WASM_DIR &&
    !getPackagedCliAssetDir()
  ) {
    return failed(
      callId,
      'No packaged parser asset set is bound to this legacy binary. Automatic asset repair is not available for native index calls.',
    )
  }

  const root = admitted.realProjectRoot
  try {
    const rootIdentity = await directoryIdentity(root)
    if (!rootIdentity || (await realpath(cwd)) !== root) {
      return failed(callId, 'The workspace changed since host admission.')
    }
    if (!(await hasLocalGitMetadata(root))) {
      return failed(
        callId,
        'Redirected Git metadata is not supported by the native index. Provide a workspace-bound host override for this checkout.',
      )
    }
    signal?.throwIfAborted()
    // The singleton key includes the canonical workspace and config. Default to
    // no external egress (`semanticOptIn: false`) unless the host explicitly
    // opted in with a configured embedder.
    const semanticOptedIn =
      binding.semanticOptIn === true &&
      Boolean(config.semantic?.enabled) &&
      binding.embedder !== undefined
    const cacheDir = sanitizeIndexCacheDir(config.cacheDir)
    const configuredBackend =
      binding.intelligence?.backend && binding.intelligence.backend !== 'auto'
        ? binding.intelligence.backend
        : config.backend && config.backend !== 'auto'
          ? config.backend
          : 'auto'
    const requireNative =
      configuredBackend === 'rust-sqlite' ||
      env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE === '1'

    let rows: QueryIndexResult[] = []
    let stale = false
    let withheldColdCache = false
    let totalIndexed = 0
    let indexAge = 0
    let indexMutationEpoch = 0
    let snapshot:
      | {
          schemaVersion: 1
          snapshotId: string
          retrievalGenerationId?: string
          indexVersion: '2'
          builtAt: number
          workspaceRevision?: string | number
        }
      | undefined
    let resultReady = false
    let resultState: NativeStatus['state'] = 'empty'
    let resultRefreshing = false
    let resultSemantic: NativeStatus['semantic'] = 'disabled'
    let resultCoverageTruncated = false
    let resultDiagnostics: Array<{ filePath: string; stage: 'language' | 'read' | 'parse' }> = []
    let nativeLivePathOmitted = false

    let handledByNativeV2 = false
    if (
      configuredBackend !== 'embedded' &&
      !semanticOptedIn &&
      process.platform !== 'win32'
    ) {
      let linearRanker: unknown = 'fixed'
      const rerankerCfg = binding.intelligence?.reranker ?? config.reranker
      if (rerankerCfg?.enabled && rerankerCfg.weightsPath) {
        const candidateWeightsPath = path.isAbsolute(rerankerCfg.weightsPath)
          ? rerankerCfg.weightsPath
          : path.join(root, rerankerCfg.weightsPath)
        try {
          const parsedWeights = JSON.parse(
            await readFile(candidateWeightsPath, 'utf8'),
          )
          if (validateLinearRankerWeights(parsedWeights)) {
            linearRanker = parsedWeights
          }
        } catch {
          linearRanker = 'fixed'
        }
      }
      try {
        const v2 = await queryRepositoryIntelligenceV2({
          root,
          query: input.query ?? '',
          mode: input.mode,
          limit: input.limit,
          pathPrefixes: input.pathPrefixes,
          fileTypes: input.fileTypes,
          exclude: [...(config.exclude ?? []), cacheDir, `${cacheDir}/`],
          from: input.from,
          to: input.to,
          maxWatches:
            binding.intelligence?.watchBudget?.maxWatches ??
            config.watchBudget?.maxWatches,
          linearRanker,
          env,
        })
        rows = v2.results
        stale = v2.stale
        totalIndexed = v2.totalIndexed
        indexAge = v2.indexAge
        indexMutationEpoch = v2.indexMutationEpoch
        snapshot = v2.snapshot
        resultReady = true
        resultState = v2.stale
          ? 'stale'
          : v2.totalIndexed === 0
            ? 'empty'
            : 'ready'
        resultRefreshing = false
        resultSemantic = config.semantic?.enabled ? 'unavailable' : 'disabled'
        resultCoverageTruncated = false
        resultDiagnostics = []
        nativeLivePathOmitted = v2.livePathOmitted
        handledByNativeV2 = true
      } catch (err) {
        const integrityFailure =
          err instanceof RepositoryServiceError &&
          err.message.includes('integrity verification')
        if (requireNative || integrityFailure) {
          throw err
        }
        // In `auto` mode, fall back cleanly to embedded IndexManager when native binary or AF_UNIX bind is unavailable
      }
    } else if (configuredBackend === 'rust-sqlite' && process.platform === 'win32') {
      throw new Error(
        'Native rust-sqlite v2 daemon is not supported on Windows without embedded storage fallback',
      )
    }

    if (!handledByNativeV2) {
      const manager = IndexManager.getInstance(
        root,
        semanticOptedIn
          ? config
          : {
              ...config,
              semantic: { enabled: false },
            },
        semanticOptedIn ? binding.embedder : undefined,
      )
      await manager.waitUntilReconciled(WAIT_MS)
      signal?.throwIfAborted()
      const queryOptions = {
        limit: input.limit,
        mode: input.mode,
        pathPrefixes: input.pathPrefixes,
        fileTypes: input.fileTypes,
        from: input.from,
        to: input.to,
      }
      const result = semanticOptedIn
        ? await manager.queryBlended(input.query ?? '', queryOptions)
        : manager.query(input.query ?? '', queryOptions)
      stale =
        result.status.stale || result.status.freshness === 'unverified'
      withheldColdCache = result.status.freshness === 'unverified'
      // An unreconciled cold cache may reflect different excludes or ignore
      // files. Do not expose its content. Warm hits still need live path checks.
      rows = withheldColdCache ? [] : result.results
      totalIndexed = result.totalIndexed
      indexAge = result.indexAge
      indexMutationEpoch = manager.indexMutationEpoch
      snapshot = result.snapshot
      resultReady = result.ready
      resultState = result.status.state
      resultRefreshing = result.status.refreshing
      resultSemantic = semanticOptedIn
        ? result.status.semantic
        : config.semantic?.enabled
          ? 'unavailable'
          : 'disabled'
      resultCoverageTruncated = Boolean(result.status.coverage?.truncated)
      resultDiagnostics = result.status.diagnostics
    }
    signal?.throwIfAborted()

    const candidates = [
      ...new Set(
        rows.flatMap((row) => [
          row.path,
          ...(row.relatedFiles ?? [])
            .slice(0, MAX_RELATED)
            .map((related) => related.path),
        ]),
      ),
    ].filter(isQueryablePath)
    const canonical = (
      await Promise.all(
        candidates.map(async (candidate) => {
          const fullPath = path.join(root, candidate)
          return (await realpath(fullPath).catch(() => undefined)) === fullPath
            ? candidate
            : undefined
        }),
      )
    ).filter((candidate): candidate is string => candidate !== undefined)
    signal?.throwIfAborted()
    const allowed = new Set(
      (
        await statProjectFiles(root, canonical, [
          ...(config.exclude ?? []),
          cacheDir,
          `${cacheDir}/`,
        ])
      ).map((file) => file.relativePath),
    )
    if (
      (await realpath(cwd)) !== root ||
      (await directoryIdentity(root)) !== rootIdentity
    ) {
      return failed(callId, 'The workspace changed during the index query.')
    }
    signal?.throwIfAborted()

    const pathOmitted =
      nativeLivePathOmitted ||
      candidates.some((candidate) => !allowed.has(candidate)) ||
      rows.some(
        (row) =>
          !allowed.has(row.path) ||
          row.relatedFiles?.some((related) => !allowed.has(related.path)),
      )
    const results: ReturnType<typeof projectQueryIndexRow>[] = []
    let bytes = 0
    let limited = false
    for (const row of rows) {
      if (!allowed.has(row.path)) continue
      const item = projectQueryIndexRow(
        row,
        allowed,
        pathOmitted ||
          stale ||
          (input.mode === 'path' &&
            (!input.from ||
              !input.to ||
              !allowed.has(input.from) ||
              !allowed.has(input.to))),
      )
      bytes += Buffer.byteLength(JSON.stringify(item))
      if (bytes > MAX_RESULTS_BYTES) {
        limited = true
        break
      }
      results.push(item)
    }
    const partial =
      pathOmitted ||
      limited ||
      resultCoverageTruncated ||
      resultState === 'degraded'
    const state = withheldColdCache
      ? 'stale'
      : partial
        ? 'degraded'
        : resultState
    const ready = resultReady && !withheldColdCache
    const semantic = resultSemantic
    const message = [
      `Local index ${state}; ${results.length} ranked discovery hint(s).`,
      withheldColdCache
        ? 'Cached hits were withheld pending source reconciliation.'
        : '',
      pathOmitted
        ? 'Paths outside the current live index view were omitted.'
        : '',
      limited ? 'Result payload reached its size limit.' : '',
      resultCoverageTruncated ? 'Index coverage is partial.' : '',
      semantic === 'unavailable'
        ? 'Native SDK retrieval is lexical only; no embedding service was used.'
        : '',
      !ready || stale || partial
        ? FALLBACK
        : 'Verify candidate files before relying on them.',
    ]
      .filter(Boolean)
      .join(' ')
    return [
      {
        type: 'json',
        value: {
          kind: 'query_index_result',
          schemaVersion: 1,
          results,
          totalIndexed: withheldColdCache ? 0 : totalIndexed,
          indexAge,
          indexMutationEpoch,
          ...(!withheldColdCache && snapshot
            ? { snapshot: { ...snapshot } }
            : {}),
          status: {
            state,
            ready,
            stale,
            refreshing: resultRefreshing,
            semantic,
            totalIndexed: withheldColdCache ? 0 : totalIndexed,
            indexAge,
            diagnostics: resultDiagnostics
              .filter((item) => allowed.has(item.filePath))
              .slice(0, 5)
              .map((item) => ({
                filePath: item.filePath,
                stage: item.stage,
                message: 'Indexed parser diagnostic.',
              })),
            message,
          },
          message,
        },
      },
    ]
  } catch {
    signal?.throwIfAborted()
    return failed(
      callId,
      'The workspace or its index cache could not be verified.',
      'io_error',
    )
  }
}

export function projectQueryIndexRow(
  row: QueryIndexResult,
  allowed: ReadonlySet<string>,
  omitExplanation: boolean,
) {
  const relatedFiles = row.relatedFiles
    ?.filter((entry) => allowed.has(entry.path))
    .slice(0, MAX_RELATED)
  return {
    path: row.path,
    score: row.score,
    matchedOn: row.matchedOn,
    ...(row.indexedHash ? { indexedHash: row.indexedHash } : {}),
    ...(row.symbols
      ? { symbols: row.symbols.slice(0, 10).map((text) => text.slice(0, 256)) }
      : {}),
    ...(row.headings
      ? { headings: row.headings.slice(0, 5).map((text) => text.slice(0, 256)) }
      : {}),
    ...(row.matchedSnippets
      ? {
          matchedSnippets: row.matchedSnippets
            .slice(0, 5)
            .map((text) => text.slice(0, 512)),
        }
      : {}),
    ...(row.matchedSnippets?.some((text) => text.length > 512)
      ? { matchedSnippetsOmittedForLength: true }
      : {}),
    ...(relatedFiles
      ? {
          relatedFiles: relatedFiles.map((entry) => ({
            path: entry.path,
            score: entry.score,
            reason: entry.reason.slice(0, 256),
            ...(entry.via ? { via: entry.via.slice(0, 256) } : {}),
          })),
        }
      : {}),
    ...(row.relatedFiles?.length !== relatedFiles?.length
      ? { relatedFilesOmittedForLength: true }
      : {}),
    ...(!omitExplanation && row.explanation
      ? { explanation: row.explanation.slice(0, 1_024) }
      : {}),
    ...(!omitExplanation && row.provenance
      ? {
          provenance: {
            range: {
              startLine: row.provenance.range.startLine,
              endLine: row.provenance.range.endLine,
            },
            match: [...row.provenance.match],
            producer: [...row.provenance.producer],
            rawScore: row.provenance.rawScore,
            fusedScore: row.provenance.fusedScore,
            ...(row.provenance.linearScore !== undefined
              ? { linearScore: row.provenance.linearScore }
              : {}),
            fusionMode: row.provenance.fusionMode,
            eligibility: row.provenance.eligibility,
            omissions: {
              channels: [...row.provenance.omissions.channels],
              filteredCandidates: row.provenance.omissions.filteredCandidates,
            },
          },
        }
      : {}),
  }
}
