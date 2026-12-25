import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'

import { getPackagedCliAssetDir } from '@codebuff/code-map/utils'
import { queryIndexParams } from '@codebuff/common/tools/params/tool/query-index'
import {
  getHostReadProjectRoot,
  isProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import {
  createSourceIndex,
  type SourceIndexReader,
} from '@codebuff/indexer/source-index'
import { statProjectFiles } from '@codebuff/indexer/file-walker'
import { sanitizeIndexCacheDir } from '@codebuff/indexer/index-store'

import { getSystemProcessEnv } from '../env'
import {
  expandIndexedTestReferences,
  type IndexedReferences,
  type VerificationDatalog,
} from './query-index-datalog'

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
  sourceIndex?: SourceIndexReader
  customView: boolean
  workspace?: string
  /**
   * Explicit host opt-in for semantic routing in runNativeQueryIndex.
   * Defaults to false so bare SDK invocations never emit external egress.
   */
  semanticOptIn?: boolean
  embedder?: EmbedFn
  /** Host-only opt-in for bounded TV-29 index-to-planning expansion. */
  verificationDatalog?: VerificationDatalog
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

/** Read only bounded, unaliased metadata. Never execute Git or follow its
 * configuration while admitting a host source. */
async function readGitMetadata(file: string): Promise<string> {
  const before = await lstat(file, { bigint: true })
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > 16_384n ||
    (await realpath(file)) !== file
  )
    throw new Error('Unsafe Git metadata')
  const handle = await open(
    file,
    constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
  )
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.ctimeNs !== before.ctimeNs
    )
      throw new Error('Git metadata changed')
    const bytes = Buffer.alloc(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (
      offset !== bytes.length ||
      after.size !== before.size ||
      after.ctimeNs !== before.ctimeNs
    )
      throw new Error('Git metadata changed')
    return bytes.toString('utf8')
  } finally {
    await handle.close()
  }
}

async function unaliasedDirectory(directory: string): Promise<boolean> {
  return (
    (await lstat(directory)).isDirectory() &&
    (await realpath(directory)) === directory
  )
}

/** Default discovery may create durable identity files only in this root.
 * A host source may read a linked worktree after reciprocal Git registration
 * proves the gitdir belongs to this exact root. It owns any external writer
 * authority; this tool does not create a source for redirected metadata. */
async function hasLocalGitMetadata(
  root: string,
  hostSource = false,
): Promise<boolean> {
  try {
    return await verifyGitMetadata(root, hostSource)
  } catch {
    return false
  }
}

async function verifyGitMetadata(
  root: string,
  hostSource: boolean,
): Promise<boolean> {
  const git = path.join(root, '.git')
  const entry = await lstatIfPresent(git)
  if (!entry) return true
  let gitDir = git
  let commonDir = git
  if (entry.isFile() && hostSource) {
    const pointer = /^gitdir: ([^\0\r\n]+)\r?\n?$/.exec(
      await readGitMetadata(git),
    )
    if (!pointer) return false
    gitDir = path.resolve(root, pointer[1]!)
    if (!(await unaliasedDirectory(gitDir))) return false
    const common = await readGitMetadata(path.join(gitDir, 'commondir'))
    if (!/^[^\0\r\n]+\r?\n?$/.test(common)) return false
    commonDir = path.resolve(gitDir, common.trimEnd())
    // Linked worktrees register beneath the common repository, with a backlink
    // to their own .git file. A pointer to another checkout cannot borrow it.
    if (
      path.dirname(gitDir) !== path.join(commonDir, 'worktrees') ||
      !(await unaliasedDirectory(commonDir)) ||
      !(await unaliasedDirectory(path.join(commonDir, 'objects')))
    )
      return false
    const backlink = await readGitMetadata(path.join(gitDir, 'gitdir'))
    if (
      !/^[^\0\r\n]+\r?\n?$/.test(backlink) ||
      path.resolve(gitDir, backlink.trimEnd()) !== git
    )
      return false
    const head = await readGitMetadata(path.join(gitDir, 'HEAD'))
    if (
      !/^(?:ref: refs\/[^\0\r\n ]+|[a-f0-9]{40}|[a-f0-9]{64})\r?\n?$/.test(head)
    )
      return false
  } else if (
    !entry.isDirectory() ||
    (await realpath(git)) !== git ||
    (await lstatIfPresent(path.join(git, 'commondir')))
  )
    return false
  for (const directory of new Set([commonDir, gitDir])) {
    for (const name of ['openbuff-repository-id', 'openbuff-worktree-id']) {
      const identity = await lstatIfPresent(path.join(directory, name))
      if (identity && (!identity.isFile() || identity.nlink !== 1)) return false
    }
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
  const seeds = new Set<string>()
  const maxInputs = 500
  for (const file of files.slice(0, maxInputs)) {
    if (isQueryablePath(file)) seeds.add(file)
    if (seeds.size > maxSeeds) break
  }
  const datalog = context.binding?.verificationDatalog
  const queryReferences = async (source: string, queryLimit: number, signal = context.signal) => {
    let basis: string | undefined
    let payloadLimited = false
    const result = queryIndexParams.outputSchema.safeParse(
      await runNativeQueryIndex({
        ...context,
        signal,
        input: { query: '', mode: 'references', from: source, limit: queryLimit },
      }, datalog ? (value, limited) => { basis = value; payloadLimited = limited } : undefined),
    )
    const value = result.success ? result.data[0]?.value : undefined
    if (
      !value?.status?.ready ||
      value.status.stale ||
      value.status.state === 'stale' ||
      value.status.freshness === 'dirty' ||
      value.status.refreshing ||
      !value.snapshot
    )
      return undefined
    return {
      source,
      generation:
        value.snapshot.retrievalGenerationId ?? value.snapshot.snapshotId,
      basis,
      unknownClosure: value.unknownClosure,
      partial: value.status.state !== 'ready',
      capped: payloadLimited || value.results.length >= queryLimit || value.status.coverage?.truncated === true ||
        value.results.some(row => row.relatedFilesOmittedForLength),
      paths: value.results.slice(0, queryLimit)
        .filter(
          (row) =>
            row.path !== source &&
            row.provenance?.eligibility !== 'filtered' &&
            row.matchedOn.includes('graph') &&
            row.relatedFiles?.some((related) => related.path === source),
        )
        .map((row) => row.path),
    } satisfies IndexedReferences & { generation: string }
  }
  const references = await Promise.all(
    [...seeds].slice(0, maxSeeds).map((source) => queryReferences(source, limit)),
  )
  const observed = references.filter((row) => row !== undefined)
  const mixedGenerations =
    new Set(observed.map((row) => row.generation)).size > 1
  const bySource = new Map(
    mixedGenerations
      ? []
      : observed.map((row) => [row.source, row.paths] as const),
  )
  let referencesTruncated = files.length > maxInputs || seeds.size > maxSeeds ||
    observed.some((row) => row.capped)
  let referencesUnavailable = mixedGenerations || observed.some((row) => row.partial) ||
    observed.length < references.length

  // Only admitted native reads can produce a basis. Do not consult overrides
  // or the separate advisory references supplied to get_affected_tests.
  if (datalog && !referencesUnavailable) {
    const expansion = referencesTruncated
      ? { unavailable: true, truncated: true, additions: undefined }
      : await expandIndexedTestReferences(observed, datalog, queryReferences, context.signal)
    referencesTruncated ||= expansion.truncated
    referencesUnavailable ||= expansion.unavailable
    for (const [source, tests] of expansion.additions ?? []) {
      bySource.set(source, [...new Set([...(bySource.get(source) ?? []), ...tests])])
    }
  }
  referencesUnavailable ||= observed.some(row => row.unknownClosure)
  return {
    reverseDeps: bySource.size
      ? (file: string) => bySource.get(file) ?? []
      : undefined,
    referencesTruncated,
    referencesUnavailable,
  }
}

/** The host can supply a consented embedder. Bare SDK calls stay local. */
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
}, captureReferenceBasis?: (basis: string | undefined, limited: boolean) => void): Promise<ToolResultOutput[]> {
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
  let ownedSource: ReturnType<typeof createSourceIndex> | undefined
  try {
    const rootIdentity = await directoryIdentity(root)
    if (!rootIdentity || (await realpath(cwd)) !== root) {
      return failed(callId, 'The workspace changed since host admission.')
    }
    if (
      binding.sourceIndex &&
      (await realpath(binding.sourceIndex.root)) !== root
    ) {
      return failed(
        callId,
        'The source index belongs to a different workspace.',
      )
    }
    if (!(await hasLocalGitMetadata(root, binding.sourceIndex !== undefined))) {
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
    if (!binding.sourceIndex) ownedSource = createSourceIndex({
      root, config, intelligence: binding.intelligence, env,
      embedder: semanticOptedIn ? binding.embedder : undefined,
    })
    const source = binding.sourceIndex ?? ownedSource!
    if ((await realpath(source.root)) !== root) {
      return failed(
        callId,
        'The source index belongs to a different workspace.',
      )
    }
    const result = await source.query(input.query ?? '', {
      limit: input.limit, mode: input.mode, pathPrefixes: input.pathPrefixes,
      fileTypes: input.fileTypes, from: input.from, to: input.to,
      timeoutMs: WAIT_MS, signal,
    })
    const {
      totalIndexed,
      indexAge,
      indexMutationEpoch,
      snapshot,
      ready: resultReady,
    } = result
    const {
      state: resultState,
      refreshing: resultRefreshing,
      semantic: resultSemantic,
      diagnostics: resultDiagnostics,
    } = result.status
    const stale =
      result.status.stale || result.status.freshness === 'unverified'
    const withheldColdCache =
      result.status.backend === 'embedded' &&
      result.status.freshness === 'unverified'
    const rows = withheldColdCache ? [] : captureReferenceBasis
      ? result.results.slice(0, input.limit)
      : result.results
    const resultCoverageTruncated = Boolean(result.status.coverage?.truncated)
    const nativeLivePathOmitted = result.livePathOmitted === true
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
    // Native results can be delayed or replayed by an adapter. Always check
    // the current workspace and host policy at the point of delivery.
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
      (await realpath(source.root)) !== root ||
      (await directoryIdentity(root)) !== rootIdentity ||
      !(await hasLocalGitMetadata(root, binding.sourceIndex !== undefined))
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
    // Keep native-only identity fields out of the public schema. Capture the
    // entire admitted basis, including graph-only and worktree changes, before
    // the tool schema strips the embedded index's private snapshot fields.
    if (captureReferenceBasis && ready && !stale && !partial && !resultRefreshing &&
        result.status.freshness === 'verified' && (!result.status.activity || result.status.activity === 'idle') &&
        (!snapshot?.freshness || snapshot.freshness === 'verified') &&
        snapshot?.snapshotId && snapshot.retrievalGenerationId && Number.isSafeInteger(indexMutationEpoch)) {
      captureReferenceBasis(JSON.stringify([
        root, rootIdentity, result.status.backend, result.sourceDigest,
        snapshot.repositoryId, snapshot.worktreeId, snapshot.generationId,
        snapshot.indexedJournalCursor, snapshot.indexVersion, snapshot.snapshotId,
        snapshot.retrievalGenerationId, snapshot.workspaceRevision, snapshot.builtAt,
        indexMutationEpoch,
      ]), false)
    } else if (limited) {
      captureReferenceBasis?.(undefined, true)
    }
    const semantic = resultSemantic
    const message = [
      `Local index ${state}; ${results.length} ranked discovery hint(s).`,
      result.unknownClosure
        ? 'Graph coverage is incomplete; unresolved dependencies can hide callers or routes.'
        : '',
      withheldColdCache
        ? 'Cached hits were withheld pending source reconciliation.'
        : '',
      pathOmitted
        ? 'Paths outside the current live index view were omitted.'
        : '',
      limited ? 'Result payload reached its size limit.' : '',
      resultCoverageTruncated ? 'Index coverage is partial.' : '',
      semantic === 'unavailable'
        ? 'Semantic retrieval unavailable. Results use local lexical and graph channels.'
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
          ...(result.unknownClosure === undefined
            ? {}
            : { unknownClosure: result.unknownClosure }),
          ...(!withheldColdCache && snapshot
            ? { snapshot: { ...snapshot } }
            : {}),
          status: {
            state,
            ...(result.status.backend ? {backend: result.status.backend} : {}),
            ...(result.status.freshness ? {freshness: result.status.freshness} : {}),
            ...(result.status.activity ? {activity: result.status.activity} : {}),
            ready,
            stale,
            refreshing: resultRefreshing,
            semantic,
            totalIndexed: withheldColdCache ? 0 : totalIndexed,
            indexAge,
            ...publicIndexCoverage(
              withheldColdCache ? undefined : result.status.coverage,
            ),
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
  } finally {
    await ownedSource?.close().catch(() => {})
  }
}

/** Counts are safe to share. Omitted paths may be outside the caller's view. */
export function publicIndexCoverage(
  coverage: IndexStatus['coverage'],
): import('@codebuff/common/types/json').JSONObject {
  if (!coverage) return {}
  const { truncated, maxFiles, skippedFiles, watch } = coverage
  return {
    coverage: {
      truncated,
      maxFiles,
      skippedFiles,
      skippedPrefixes: [],
      ...(watch
        ? {
            watch: {
              active: watch.active,
              complete: watch.complete,
              watchedDirectories: watch.watchedDirectories,
              uncoveredRootCount: watch.uncoveredRoots.length,
            },
          }
        : {}),
    },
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
