import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import {
  diagnoseIndexLock,
  getTagQueryStatus,
  recoverIndexLock,
  type IndexingConfig,
  type MetadataIndex,
  type TagQueryStatus,
  type runScipIngest,
} from '@codebuff/indexer'
import { deliverNativeScip, type NativeScipClient } from '@codebuff/indexer/native-scip'
import type { RepositoryIntelligenceV2Client } from '@codebuff/indexer/repository-service-client'
import { loadProviderConfigSync } from '@openbuff/sdk'

import { recoverNativeIndex } from './index-native-recovery'
import { ingestEmbeddedScip, withScipRunner } from './index-scip'
import { getCurrentChatId, getProjectRoot } from '../project-files'
import type { IndexStatusContentBlock } from '../types/chat'
import { formatAge } from '../utils/format-helpers'
import { getProjectSourceIndex } from '../utils/project-source-index'

type IndexQueryResult = {
  results: Array<{
    path: string
    score: number
    explanation?: string
    matchedOn?: string[]
  }>
  ready: boolean
  totalIndexed: number
  indexAge: number
  status: IndexStatusView
  snapshot?: { snapshotId: string; retrievalGenerationId?: string }
}

type IndexStatusView = {
  state:
    | 'disabled'
    | 'building'
    | 'ready'
    | 'stale'
    | 'degraded'
    | 'failed'
    | 'empty'
  backend?: string
  ready: boolean
  stale: boolean
  refreshing: boolean
  semantic: 'disabled' | 'building' | 'ready' | 'unavailable' | 'failed'
  totalIndexed: number
  indexAge: number
  diagnostics: Array<{ filePath: string; stage: string; message: string }>
  coverage?: {
    truncated: boolean
    maxFiles: number
    skippedFiles: number
    skippedPrefixes: string[]
    watch?: { complete: boolean; uncoveredRoots: string[] }
  }
  unverifiedPaths?: string[]
  activity?: string
  pendingCount?: number
  suggestedAction?: string
  message: string
}

type IndexManagerLike = {
  retryBuild?(): void
  waitUntilReconciled?(timeoutMs?: number): Promise<boolean>
  markStale(): void
  ensureBuilt(): void
  waitUntilReady(timeoutMs?: number): Promise<void | boolean>
  getStatus?: () => IndexStatusView
  query(query: string, options?: { limit?: number }): IndexQueryResult
  queryBlended(
    query: string,
    options?: { limit?: number; mode?: 'explain' },
  ): Promise<IndexQueryResult>
  isSemanticReady(): boolean
  getSnapshot(): MetadataIndex | null
  adoptMergedIndex(
    merged: MetadataIndex,
    expectedSnapshotId: string,
  ): Promise<boolean>
}

export type IndexCommandDeps = {
  executionContext?: ExecutionAdapterContext
  getExecutionContext?: () => Promise<ExecutionAdapterContext>
  getSessionId?: () => string
  getManager: () => {
    cacheDir?: string
    enabled: boolean
    semanticEnabled: boolean
    manager: IndexManagerLike | null
  }
  runScipIngest?: typeof runScipIngest
  getRoot?: () => string
  getTagQueryStatus?: () => TagQueryStatus
}

// Preserve the required getManager signature for existing injected callers.
// Production resolves a single shared source, including on error paths.
type CommandDeps = Partial<IndexCommandDeps> & {
  getSourceIndex?: typeof getProjectSourceIndex
  indexing?: IndexingConfig
  getNativeClient?: (root: string) => Promise<NativeScipClient & Pick<RepositoryIntelligenceV2Client, 'handle' | 'recover'>>
}

/** Only the embedded parser relies on the CLI's tree-sitter query assets. */
export function applyTagQueryStatus(
  result: IndexQueryResult,
  queryStatus: TagQueryStatus | undefined,
): IndexQueryResult {
  if (!queryStatus || queryStatus.missing.length === 0) return result
  if (result.status.state === 'disabled' || result.status.backend === 'rust-sqlite') return result
  const allMissing = queryStatus.missing.length === queryStatus.total
  const shown = queryStatus.missing.slice(0, 3).join(', ')
  const more =
    queryStatus.missing.length > 3
      ? ` and ${queryStatus.missing.length - 3} more`
      : ''
  const message =
    `degraded: no queries — ${allMissing ? 'all' : queryStatus.missing.length} of ${queryStatus.total} tree-sitter tag queries missing (${shown}${more}); ` +
    'symbols, calls and imports are unavailable for those languages. Reinstall openbuff or place tree-sitter-queries/ next to the binary.'
  return {
    ...result,
    status: {
      ...result.status,
      state: 'degraded',
      message: `${message}\n${result.status.message}`,
    },
  }
}

function readTagQueryStatus(deps: CommandDeps): TagQueryStatus | undefined {
  try {
    return (deps.getTagQueryStatus ?? getTagQueryStatus)()
  } catch {
    return undefined
  }
}

export function buildIndexStatusContentBlock(
  result: IndexQueryResult,
  semanticReady: boolean,
  semanticEnabled: boolean,
): IndexStatusContentBlock {
  const status = result.status
  const statusLine = `Index status: ${status.state}${status.refreshing ? ' · refreshing' : ''}.`
  const messageLine = status.backend
    ? `${status.message}\nBackend: ${status.backend}${status.activity ? ` · ${status.activity}` : ''}.`
    : status.message
  const corpusLine = `${status.totalIndexed} indexed file${status.totalIndexed === 1 ? '' : 's'}.`
  const ageLine =
    status.indexAge > 0 ? formatAge(status.indexAge) : 'not available'
  const vectorLine = !semanticEnabled
    ? 'disabled'
    : semanticReady
      ? 'ready'
      : `${status.semantic} (metadata-only fallback)`
  const hintLine = status.suggestedAction
    ? status.suggestedAction
    : status.ready
      ? 'Use /index explain <query> to inspect ranking provenance.'
      : 'Retry shortly, run /index rebuild, or use read_subtree/glob/code_search.'
  const gaps = new Set([...(status.unverifiedPaths ?? []), ...(status.coverage?.watch?.uncoveredRoots ?? [])])
  const coverageLine = [
    status.coverage?.truncated
      ? `Coverage: partial at ${status.coverage.maxFiles} files; skipped ${status.coverage.skippedFiles} under ${status.coverage.skippedPrefixes.join(', ') || 'unknown prefixes'}.`
      : undefined,
    gaps.size || status.coverage?.watch?.complete === false
      ? `Unresolved gaps: ${[...gaps].join(', ') || 'unknown'}.`
      : undefined,
  ].filter(Boolean).join(' ') || undefined
  const diagnosticsLines =
    status.diagnostics.length > 0
      ? [
          `Diagnostics: ${status.diagnostics.length} parser issue${status.diagnostics.length === 1 ? '' : 's'}; ${Math.min(status.diagnostics.length, 1000)} captured${status.diagnostics.length > 1000 ? `; ${status.diagnostics.length - 1000} details omitted by capture limit` : ''}. Inspect captured output for retained file/stage details.`,
          ...status.diagnostics
            .slice(0, 1000)
            .map(
              (diagnostic) =>
                `- ${diagnostic.filePath} (${diagnostic.stage}): ${diagnostic.message}`,
            ),
        ]
      : undefined
  const lines = [
    statusLine,
    messageLine,
    `Corpus: ${corpusLine}`,
    `Age: ${ageLine}`,
    `Vector embeddings: ${vectorLine}`,
    hintLine,
    ...(coverageLine ? [coverageLine] : []),
    ...(diagnosticsLines ? diagnosticsLines : []),
  ]
  return {
    type: 'index-status',
    statusLine,
    messageLine,
    corpusLine,
    ageLine,
    vectorLine,
    hintLine,
    coverageLine,
    diagnosticsLines,
    lines,
  }
}

export function formatIndexStatus(
  result: IndexQueryResult,
  semanticReady: boolean,
  semanticEnabled: boolean,
): string {
  const block = buildIndexStatusContentBlock(result, semanticReady, semanticEnabled)
  const count = result.status.diagnostics.length
  return [
    block.statusLine,
    block.messageLine,
    `Corpus: ${block.corpusLine}`,
    `Age: ${block.ageLine}.`,
    `Vector embeddings: ${block.vectorLine}.`,
    block.hintLine,
    ...(block.coverageLine ? [block.coverageLine] : []),
    ...(block.diagnosticsLines ? [
      `Diagnostics: ${count} parser issue${count === 1 ? '' : 's'}.`,
      ...block.diagnosticsLines.slice(1, 6),
    ] : []),
  ].join('\n')
}

async function rebuildIndex(manager: IndexManagerLike): Promise<boolean> {
  if (manager.retryBuild) manager.retryBuild()
  else {
    manager.markStale()
    manager.ensureBuilt()
  }
  if (manager.waitUntilReconciled) return manager.waitUntilReconciled(30_000)
  return (await manager.waitUntilReady(30_000)) !== false
}

function resolveIndex(deps: CommandDeps) {
  if (deps.getManager) {
    const setup = deps.getManager()
    const manager = setup.manager
    if (!setup.enabled || !manager) return undefined
    return {
      manager,
      cacheDir: setup.cacheDir,
      status: async () => manager.getStatus?.() ?? manager.query('', { limit: 1 }).status,
      semanticReady: () => manager.isSemanticReady(),
      semanticEnabled: setup.semanticEnabled,
      rebuild: () => rebuildIndex(manager),
      explain: async (query: string) => {
        await manager.waitUntilReady(5_000)
        return manager.queryBlended(query, { mode: 'explain', limit: 10 })
      },
    }
  }
  const source = (deps.getSourceIndex ?? getProjectSourceIndex)(deps.getRoot?.())
  if (!source) return undefined
  return {
    source,
    status: () => source.status(),
    rebuild: () => source.reconcile(true),
    explain: (query: string) => source.query(query, { mode: 'explain', limit: 10, timeoutMs: 5_000 }),
  }
}

export async function handleIndexCommandBlocks(
  rawArgs: string,
  deps: CommandDeps = {},
): Promise<IndexStatusContentBlock | string> {
  return executeIndexCommand(rawArgs, deps, true)
}

export async function handleIndexCommand(
  rawArgs: string,
  deps: CommandDeps = {},
): Promise<string> {
  const result = await executeIndexCommand(rawArgs, deps, false)
  return typeof result === 'string' ? result : result.lines.join('\n')
}

async function executeIndexCommand(
  rawArgs: string,
  deps: CommandDeps,
  blocks: boolean,
): Promise<IndexStatusContentBlock | string> {
  const [subcommand = 'status', ...rest] = rawArgs.trim().split(/\s+/).filter(Boolean)
  const normalized = subcommand.toLowerCase()
  try {
    const index = resolveIndex(deps)
    if (!index) {
      const lines = [
        'Index status: disabled in openbuff.json.',
        'Use read_subtree, glob, or code_search for live discovery.',
      ]
      return {
        type: 'index-status', statusLine: lines[0], messageLine: lines[1],
        corpusLine: '', ageLine: '', vectorLine: '', hintLine: '', lines,
      }
    }

    const readStatus = async () => {
      const status = await index.status()
      const { ready, totalIndexed, indexAge, semantic } = status
      const base = { results: [], ready, totalIndexed, indexAge, status }
      const result = status.backend === 'rust-sqlite'
        ? base
        : applyTagQueryStatus(base, readTagQueryStatus(deps))
      return [
        result,
        index.semanticReady?.() ?? semantic === 'ready',
        index.semanticEnabled ?? semantic !== 'disabled',
      ] as const
    }
    if (normalized === 'status' || normalized === 'rebuild') {
      const refreshed = normalized === 'rebuild' ? await index.rebuild() : undefined
      const status = await readStatus()
      const prefix = refreshed === undefined ? undefined : refreshed
        ? 'Index refresh requested. Compatible caches are reconciled incrementally; incompatible caches rebuild.'
        : 'Index refresh requested. Reconciliation failed or is pending. Check /index status.'
      if (!blocks) return [prefix, formatIndexStatus(...status)].filter(Boolean).join('\n')
      const block = buildIndexStatusContentBlock(...status)
      if (!prefix) return block
      return {
        ...block,
        messageLine: `${prefix}\n${block.messageLine}`,
        lines: [prefix, ...block.lines],
      }
    }
    if (normalized === 'explain') {
      const query = rest.join(' ')
      if (!query) return 'Usage: /index explain <query>'
      return formatExplanation(query, await index.explain(query))
    }
    if (normalized === 'recover' || normalized === 'scip') {
      if (normalized === 'recover' && rest.length && (rest[0] !== '--apply' || rest.length !== 2)) {
        return 'Usage: /index recover --apply <receipt>\nRun /index recover first to inspect the index and obtain a recovery receipt.'
      }
      const root = index.source?.root ?? (deps.getRoot ?? getProjectRoot)()
      const config: IndexingConfig = index.source
        ? deps.indexing ?? loadProviderConfigSync().config.indexing
        : { cacheDir: index.cacheDir }
      const session = normalized === 'recover' ? (deps.getSessionId ?? getCurrentChatId)() : undefined
      const manager = index.manager ?? await index.source?.embedded()
      const indexers = rest.length ? rest.join(' ').split(/[\s,]+/).filter(Boolean) : undefined
      if (manager) {
        if (normalized === 'scip') {
          return await withScipRunner(deps, ingest => ingestEmbeddedScip(root, manager, indexers, ingest))
        }
        return await recoverEmbeddedIndex(root, manager, { cacheDir: config.cacheDir, sessionId: session },
          rest[1], index.rebuild, readStatus)
      }
      const source = index.source
      if (!source) throw Error('Index controller unavailable')
      const client = await (deps.getNativeClient?.(root) ?? source.nativeClient?.())
      if (!client) throw Error('Selected index has no maintenance client')
      if (normalized === 'scip') {
        return await withScipRunner(deps, ingest => deliverNativeScip(source, client, config, indexers, ingest))
      }
      return await recoverNativeIndex(source, client, session!, rest[1], async () => formatIndexStatus(...await readStatus()))
    }
    return 'Usage: /index [status|rebuild|recover [--apply <receipt>]|explain <query>|scip [typescript,python,...]]'
  } catch (error) {
    return `Index ${normalized} failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function recoverEmbeddedIndex(
  root: string,
  manager: IndexManagerLike,
  options: { cacheDir?: string; sessionId?: string },
  receipt: string | undefined,
  rebuild: () => Promise<boolean>,
  readStatus: () => Promise<readonly [IndexQueryResult, boolean, boolean]>,
): Promise<string> {
  if (receipt) {
    const result = await recoverIndexLock(root, receipt, options)
    if (!result.recovered) return `Index recovery refused: ${result.reason}`
    const reconciled = await rebuild()
    const status = await readStatus()
    return [
      reconciled && status[0].ready && !status[0].status.stale
        ? `Index lock recovered: ${result.reason}`
        : 'Lock quarantined, but index reconciliation failed or is pending. Run /index status.',
      ...(result.quarantinePath ? [`Quarantined lock: ${result.quarantinePath}`] : []),
      ...(result.recoveryRecordPath ? [`Recovery record: ${result.recoveryRecordPath}`] : []),
      formatIndexStatus(...status),
    ].join('\n')
  }
  const statusView = manager.getStatus?.()
  const diagnosis = await diagnoseIndexLock(root, options)
  const lines = [
    'Index recovery diagnosis (read-only)',
    `Worktree: ${diagnosis.canonicalWorktree}`,
    `Lock path: ${diagnosis.lockPath}`,
    `Exists: ${diagnosis.exists ? 'yes' : 'no'}`,
    `Owner status: ${diagnosis.ownerStatus}${diagnosis.pid ? ` (PID ${diagnosis.pid})` : ''}`,
    ...(diagnosis.ownerToken ? [`Owner token: ${diagnosis.ownerToken}`] : []),
    ...(statusView ? [
      `Indexed files: ${statusView.totalIndexed} (activity: ${statusView.activity ?? 'idle'}, pending: ${statusView.pendingCount ?? 0})`,
    ] : []),
    `Detail: ${diagnosis.reason}`,
  ]
  if (diagnosis.recoverable && diagnosis.receipt) {
    lines.push(`Recovery receipt: ${diagnosis.receipt}`)
    lines.push(`To apply quarantined recovery: /index recover --apply ${diagnosis.receipt}`)
  }
  return lines.join('\n')
}

function formatExplanation(query: string, result: IndexQueryResult): string {
  if (!result.ready) {
    return [
      `Index explain: index is still building (${result.totalIndexed} files known).`,
      'Retry shortly or use read_subtree, glob, or code_search now.',
    ].join('\n')
  }
  if (result.results.length === 0) {
    return `Index explain: no matches for "${query}" across ${result.totalIndexed} indexed files.`
  }
  return [
    `Index explain: "${query}" (${result.results.length} results; ${result.totalIndexed} indexed files; age ${formatAge(result.indexAge)}).`,
    ...result.results.map((item, index) => {
      const matched = item.matchedOn?.length ? `matched ${item.matchedOn.join(', ')}` : 'ranked match'
      const explanation = item.explanation ? ` — ${item.explanation}` : ''
      return `${index + 1}. ${item.path} (score ${round(item.score)}; ${matched})${explanation}`
    }),
  ].join('\n')
}

export { formatAge } from '../utils/format-helpers'

export function round(value: number): string {
  return (Math.round(value * 100) / 100).toString()
}
