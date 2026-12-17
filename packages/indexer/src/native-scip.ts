import { statProjectFiles } from './file-walker'
import { sanitizeIndexCacheDir } from './index-store'
import { hasPendingChanges } from './repository-service-v2-basis'
import { SCIP_MAX_MERGED_EDGES } from './scip-ingest'
import {
  MAX_SCIP_INDEXERS_PER_CALL,
  SCIP_INDEXER_COMMANDS,
  type runScipIngest,
} from './scip-runner'
import type { RepositoryIntelligenceV2Client } from './repository-service-client'
import type { SourceIndexController } from './source-index'
import type { IndexEdge, IndexingConfig } from './types'

export type NativeScipClient = Pick<
  RepositoryIntelligenceV2Client,
  'getStatus' | 'lookupFiles' | 'supportedCapabilities'
> &
  Partial<Pick<RepositoryIntelligenceV2Client, 'submitPrecise'>>

type Basis = { generation: number; sourceDigest: string }

/** A symbol pair may occur many times. Native stores only the file relation. */
export async function collectNativePreciseEdges(
  root: string,
  client: NativeScipClient,
  basis: Basis,
  input: IndexEdge[],
  exclude: string[],
) {
  const pairs = new Map<string, { from: string; to: string }>()
  const paths = new Set<string>()
  for (const edge of input) {
    if (edge.confidence !== 'precise' || edge.type !== 'references') continue
    const from = edge.from.startsWith('file:') ? edge.from.slice(5) : edge.from
    const to = edge.to.startsWith('file:') ? edge.to.slice(5) : edge.to
    if (from === to || from.includes('\0') || to.includes('\0')) continue
    pairs.set(`${from}\0${to}`, { from, to })
    paths.add(from)
    paths.add(to)
  }

  // Check local ignores, sensitive paths, symlinks and size limits before IPC.
  // A local file may still be absent from this particular native generation.
  const files = await statProjectFiles(root, [...paths], exclude)
  const eligible = new Set<string>()
  for (let offset = 0; offset < files.length; offset += 64) {
    const page = files
      .slice(offset, offset + 64)
      .map((file) => file.relativePath)
    const reply = await client.lookupFiles({ paths: page, exclude })
    if (
      reply.generation !== basis.generation ||
      reply.sourceDigest !== basis.sourceDigest ||
      hasPendingChanges(reply) ||
      reply.uncertainty ||
      reply.livePathOmitted ||
      !Array.isArray(reply.results)
    )
      throw Error(
        'Index changed or is unverified during scan. Rerun /index scip.',
      )
    for (const row of reply.results) {
      if (row && !row.uncertainty && page.includes(row.path))
        eligible.add(row.path)
    }
  }
  const missing = [...paths].filter((path) => !eligible.has(path))
  const edges = [...pairs.values()].filter(
    ({ from, to }) => eligible.has(from) && eligible.has(to),
  )
  return { edges, missing }
}

/** Advance only on our own acknowledged publication. Never rebase or replay writes. */
export async function deliverNativeScip(
  source: Pick<SourceIndexController, 'root' | 'reconcile'>,
  client: NativeScipClient,
  config: IndexingConfig,
  indexers: string[] | undefined,
  ingest: typeof runScipIngest,
): Promise<string> {
  if (
    !client.supportedCapabilities.includes('submit_precise') ||
    !client.submitPrecise
  ) {
    return 'Native index does not support generation-bound SCIP delivery. Upgrade the repository service.'
  }
  const notReady = 'Native index is not reconciled. Run /index rebuild first.'
  if (!(await source.reconcile(false))) return notReady
  const status = await client.getStatus()
  const { generation, sourceDigest } = status
  if (
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation <= 0 ||
    typeof sourceDigest !== 'string' ||
    !sourceDigest.trim() ||
    status.pending ||
    status.uncertainty
  )
    return notReady
  const basis = { generation, sourceDigest }
  const cache = sanitizeIndexCacheDir(config.cacheDir)
  const exclude = [...(config.exclude ?? []), cache, `${cache}/`]
  const producers = SCIP_INDEXER_COMMANDS.filter(
    (entry) => !indexers || indexers.includes(entry.id),
  ).slice(0, MAX_SCIP_INDEXERS_PER_CALL)
  if (!producers.length) return 'No matching SCIP indexers.'
  const lines: string[] = []
  let total = 0
  let budget = SCIP_MAX_MERGED_EDGES
  for (const { id, bin } of producers) {
    // The runner exposes edges only through its merged graph. Use a fresh,
    // empty collector per producer so labels and source contents stay local.
    const result = await ingest(source.root, {
      indexers: [id],
      index: {
        version: '2',
        projectRoot: source.root,
        builtAt: 0,
        fileCount: 0,
        files: {},
        graph: { nodes: {}, edges: [] },
      },
    })
    const item = result.results.find((row) => row.indexer === id)
    if (!item || item.status !== 'ok' || !result.mergedIndex) {
      lines.push(
        `${id}: ${item?.status ?? 'error'}${item?.error ? ` — ${item.error}` : ''}`,
      )
      continue
    }
    const input = result.mergedIndex.graph.edges
    if (input.length > budget) {
      lines.push(
        `${id}: SCIP edge limit exceeded. Run this producer separately.`,
      )
      continue
    }
    budget -= input.length
    try {
      const { edges, missing } = await collectNativePreciseEdges(
        source.root,
        client,
        basis,
        input,
        exclude,
      )
      if (missing.length) {
        const sample = missing
          .slice(0, 5)
          .map((path) => JSON.stringify(path.slice(0, 200)))
        lines.push(
          `${id}: ${missing.length} missing or excluded paths: ${sample.join(', ')}${missing.length > sample.length ? '…' : ''}`,
        )
      }
      if (!edges.length && missing.length) {
        lines.push(`${id}: no eligible precise edges.`)
        continue
      }
      // A successful empty dump clears the producer's previous contribution.
      const {
        accepted,
        generation: published,
        retrievalDigest,
      } = await client.submitPrecise({
        ...basis,
        producer: bin,
        edges,
        exclude,
      })
      if (
        !Number.isSafeInteger(accepted) ||
        accepted < 0 ||
        accepted > edges.length ||
        !Number.isSafeInteger(published) ||
        published <= basis.generation ||
        typeof retrievalDigest !== 'string' ||
        !retrievalDigest
      ) {
        throw Error('Invalid native SCIP acknowledgement. Check /index status.')
      }
      basis.generation = published
      total += accepted
      lines.push(
        `${id}: ${accepted} of ${edges.length} precise edges accepted.`,
      )
    } catch (error) {
      lines.push(
        `${id}: native SCIP delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      break
    }
  }
  lines.push(
    `SCIP ingestion: ${total} precise edges accepted by rust-sqlite for generation ${basis.generation}.`,
  )
  return lines.join('\n')
}
