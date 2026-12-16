import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import type { RepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import { RepositoryIntelligenceService } from '../../sdk/src/services/repository-intelligence'
import { createNodeFileSystem } from '../../sdk/src/tools/node-filesystem'

const count = z.number().int().nonnegative()
const basis = z.object({
  generation: count,
  cursor: count,
  sourceDigest: z.string().min(1),
  uncertainty: z.boolean(),
  unresolvedGaps: z.array(z.string()),
})
const statusSchema = basis.extend({
  pending: z.boolean(),
  pendingOverlayPaths: count,
  metrics: z.object({
    parseAttemptsTotal: count,
    hashedFilesTotal: count,
    walksTotal: count,
    fullGraphHydrations: count,
    vectorRequestsTotal: count,
  }),
})
const watchSchema = z.object({
  watch: z.object({
    complete: z.boolean(),
    timerSweepsPerformed: count,
    sessionId: z.string().min(1),
  }),
})
const discoverySchema = basis.extend({
  livePathOmitted: z.boolean(),
  results: z.array(
    z.object({ path: z.string(), indexedHash: z.string().optional() }),
  ),
})

// The standalone socket expires after 60s without traffic. Schedule bounded
// sleeps and take a final observation at or beyond the actual deadline.
export async function runIdleTraffic(
  durationMs: number,
  tick: (index: number) => Promise<void>,
  clock = {
    now: () => performance.now(),
    sleep: (ms: number) => Bun.sleep(ms),
  },
) {
  const start = clock.now()
  let ticks = 0
  let previous = start
  let maxGapMs = 0
  while (true) {
    const now = clock.now()
    maxGapMs = Math.max(maxGapMs, now - previous)
    previous = now
    await tick(ticks++)
    if (durationMs === 0 ? ticks >= 3 : now - start >= durationMs) break
    const remaining = durationMs - (clock.now() - start)
    if (remaining > 0) await clock.sleep(Math.min(30_000, Math.ceil(remaining)))
  }
  return { ticks, elapsedMs: clock.now() - start, maxGapMs }
}

export async function nativeIdle(
  client: RepositoryIntelligenceV2Client,
  root: string,
  probe: { query: string; target: string; indexedHash?: string; sourceDigest?: string },
  maxFiles: number | undefined,
  durationMs: number,
) {
  // The v2 transport renews expired handles on reads. Watch identity, not
  // connection identity, must stay continuous throughout the observed window.
  const before = statusSchema.parse(await client.getStatus())
  const initial = watchSchema.parse(await client.watchHealth()).watch
  const current = (row: z.infer<typeof basis>) =>
    row.generation > 0 &&
    row.generation === before.generation &&
    row.sourceDigest === before.sourceDigest &&
    (probe.sourceDigest === undefined || row.sourceDigest === probe.sourceDigest) &&
    row.cursor === before.cursor &&
    !row.uncertainty &&
    !row.unresolvedGaps.length
  const healthyStatus = (row: z.infer<typeof statusSchema>) =>
    current(row) && !row.pending && row.pendingOverlayPaths === 0
  const service = new RepositoryIntelligenceService({
    cwd: root,
    fs: createNodeFileSystem(),
    source: {
      locality: 'local',
      async query({ query, limit }) {
        const response = discoverySchema.parse(
          await client.query({
            mode: 'search',
            query,
            limit,
            pathPrefixes: [path.posix.dirname(probe.target)],
          }),
        )
        return {
          snapshotId: response.sourceDigest,
          freshness:
            current(response) && !response.livePathOmitted
              ? 'current'
              : 'unverified',
          candidates: response.results,
        }
      },
    },
  })
  let healthy = initial.complete && healthyStatus(before)
  let usefulContexts = 0
  let statusReads = 0
  let logWrites = 0
  let actorStarts = 0
  const traffic = await runIdleTraffic(durationMs, async (i) => {
    const runId = `bench-idle-${i}`
    fs.appendFileSync(
      path.join(root, 'debug/cli.jsonl'),
      JSON.stringify({ runId }) + '\n',
    )
    logWrites++
    const status = statusSchema.parse(await client.getStatus())
    statusReads++
    const watch = watchSchema.parse(await client.watchHealth()).watch
    if (
      !healthyStatus(status) ||
      !watch.complete ||
      watch.sessionId !== initial.sessionId
    )
      healthy = false
    actorStarts++
    const packet = await service.prepare({
      actor: { runId, rootRunId: runId, agentId: 'bench' },
      agentType: 'file-explorer',
      userInputId: runId,
      query: probe.query,
    })
    if (
      packet.freshness === 'current' &&
      packet.metrics.indexedCandidates > 0 &&
      packet.sourceBriefing
        ?.split('\n')
        .some(
          (line) =>
            line.startsWith(`${probe.target};`) &&
            (!probe.indexedHash ||
              line.includes(`indexed dependency: ${probe.indexedHash}`)),
        )
    )
      usefulContexts++
  })
  const barrier = await client.reconcile({ maxFiles })
  const after = statusSchema.parse(await client.getStatus())
  const final = watchSchema.parse(await client.watchHealth()).watch
  const deltas = {
    walks: count.parse(after.metrics.walksTotal - before.metrics.walksTotal),
    fullGraphHydrations: count.parse(
      after.metrics.fullGraphHydrations - before.metrics.fullGraphHydrations,
    ),
    vectorRequests: count.parse(
      after.metrics.vectorRequestsTotal - before.metrics.vectorRequestsTotal,
    ),
    hashes: count.parse(
      after.metrics.hashedFilesTotal - before.metrics.hashedFilesTotal,
    ),
    parses: count.parse(
      after.metrics.parseAttemptsTotal - before.metrics.parseAttemptsTotal,
    ),
    publications: count.parse(after.generation - before.generation),
    timerSweeps: count.parse(
      final.timerSweepsPerformed - initial.timerSweepsPerformed,
    ),
    journalEvents: count.parse(after.cursor - before.cursor),
  }
  return {
    ...traffic,
    snapshot: {
      sourceDigest: before.sourceDigest,
      generation: before.generation,
      cursor: before.cursor,
      pathHash: createHash('sha256').update(probe.target).digest('hex'),
      indexedHash: probe.indexedHash,
    },
    statusReads,
    logWrites,
    actorStarts,
    usefulContexts,
    healthy:
      healthy &&
      healthyStatus(after) &&
      final.complete &&
      final.sessionId === initial.sessionId &&
      usefulContexts === actorStarts &&
      traffic.maxGapMs < 60_000,
    deltas,
    noOp:
      barrier.noOp === true &&
      barrier.filesParsed === 0 &&
      barrier.filesHashed === 0,
    work: Object.values(deltas).reduce((sum, n) => sum + n, 0),
  }
}
