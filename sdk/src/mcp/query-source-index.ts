import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import { statProjectFiles } from '@codebuff/indexer/file-walker'
import { sanitizeIndexCacheDir } from '@codebuff/indexer/index-store'

import { projectQueryIndexRow, publicIndexCoverage } from '../tools/query-index'

import type {
  McpQueryIndexOptions,
  McpServerClient,
  McpSessionData,
} from './server'

/** Keep the status and snapshot from the same query, even during a refresh. */
export async function queryMcpSourceIndex(
  source: NonNullable<McpSessionData['sourceIndex']>,
  indexing: McpSessionData['indexing'],
  fileFilter: McpServerClient['fileFilter'],
  input: { query: string; options: McpQueryIndexOptions; timeoutMs: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const root = await realpath(source.root)
  const before = await lstat(root, { bigint: true })
  if (!before.isDirectory()) throw new Error('Invalid index workspace.')
  const answer = await source.query(input.query, {
    ...input.options,
    timeoutMs: input.timeoutMs,
    signal,
  })
  signal.throwIfAborted()
  const { status, snapshot, indexAge, indexMutationEpoch } = answer
  const withheld =
    status.backend === 'embedded' && status.freshness === 'unverified'
  const rows = withheld ? [] : answer.results

  // Recheck each hit and graph neighbor against today's ignore rules. lstat on
  // the leaf alone cannot rule out a redirected ancestor directory.
  const candidates = new Set(
    rows.flatMap((row) => [
      row.path,
      ...(row.relatedFiles ?? []).slice(0, 5).map((link) => link.path),
    ]),
  )
  const canonical: string[] = []
  for (const file of candidates) {
    if (
      file.length > 1_024 ||
      /[:\\\0]/.test(file) ||
      file.split('/').some((part) => !part || part === '.' || part === '..') ||
      isMandatorySensitiveReadPath(file) ||
      fileFilter?.(file).status === 'blocked'
    )
      continue
    const absolute = path.join(root, file)
    if ((await realpath(absolute).catch(() => undefined)) === absolute)
      canonical.push(file)
  }
  const cache = sanitizeIndexCacheDir(indexing?.cacheDir)
  const files = await statProjectFiles(root, canonical, [
    ...(indexing?.exclude ?? []),
    cache,
    `${cache}/`,
  ])
  const allowed = new Set(files.map((file) => file.relativePath))
  const after = await lstat(root, { bigint: true })
  if (
    before.dev !== after.dev ||
    before.ino !== after.ino ||
    (await realpath(source.root)) !== root
  ) {
    throw new Error('Workspace changed during index query.')
  }
  signal.throwIfAborted()

  const livePathOmitted =
    answer.livePathOmitted === true ||
    candidates.size !== allowed.size ||
    rows.some((row) =>
      row.relatedFiles?.some((link) => !allowed.has(link.path)),
    )
  const stale =
    status.stale ||
    status.freshness === 'unverified' ||
    status.freshness === 'dirty'
  const uncertainty =
    !answer.ready ||
    stale ||
    livePathOmitted ||
    !!status.coverage?.truncated ||
    status.state === 'building' ||
    status.state === 'degraded' ||
    status.state === 'failed' ||
    status.refreshing ||
    status.activity === 'pending' ||
    status.activity === 'reconciling' ||
    status.availability === 'building' ||
    status.availability === 'unavailable' ||
    ('uncertainty' in answer && answer.uncertainty === true) ||
    rows.some((row) => 'uncertainty' in row && row.uncertainty === true)
  const omitExplanation =
    uncertainty ||
    (input.options.mode === 'path' &&
      (!allowed.has(input.options.from ?? '') ||
        !allowed.has(input.options.to ?? '')))
  const results = rows
    .filter((row) => allowed.has(row.path))
    .map((row) => ({
      ...projectQueryIndexRow(row, allowed, omitExplanation),
      ...('uncertainty' in row && typeof row.uncertainty === 'boolean'
        ? { uncertainty: row.uncertainty }
        : {}),
    }))
  const ready = answer.ready && !withheld
  const totalIndexed = withheld ? 0 : answer.totalIndexed
  const state = withheld
    ? 'stale'
    : uncertainty && status.state === 'ready'
      ? 'degraded'
      : status.state
  const message = withheld
    ? 'Cached hits withheld pending source reconciliation.'
    : `Index ${state}. ${results.length} discovery hints. ${answer.unknownClosure ? 'Graph coverage is incomplete; unresolved dependencies can hide callers or routes. ' : ''}Verify with read_files.`
  return {
    kind: 'query_index_result',
    schemaVersion: 1,
    results,
    ready,
    totalIndexed,
    indexAge,
    indexMutationEpoch,
    ...(answer.unknownClosure === undefined
      ? {}
      : { unknownClosure: answer.unknownClosure }),
    livePathOmitted,
    uncertainty,
    ...(!withheld && snapshot ? { snapshot } : {}),
    // Raw diagnostic text, watcher gaps and cache paths can name hidden files.
    status: {
      state,
      ready,
      stale,
      totalIndexed,
      indexAge,
      message,
      backend: status.backend,
      freshness: status.freshness,
      activity: status.activity,
      availability: status.availability,
      refreshing: status.refreshing,
      semantic: status.semantic,
      diagnostics: status.diagnostics
        .filter((item) => allowed.has(item.filePath))
        .slice(0, 5)
        .map(({ filePath, stage }) => ({
          filePath,
          stage,
          message: 'Indexed parser diagnostic.',
        })),
      ...publicIndexCoverage(withheld ? undefined : status.coverage),
    },
    message,
  }
}
