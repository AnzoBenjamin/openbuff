import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { updateMetadataIndex } from '../../packages/indexer/src/metadata-indexer'
import { queryIndex } from '../../packages/indexer/src/query'
import {
  openRepositoryIntelligenceV2Client,
  type RepositoryIntelligenceV2Client,
} from '../../packages/indexer/src/repository-service-client'
import type { MetadataIndex } from '../../packages/indexer/src/types'
import { matchesAttach, observeAttach, type AttachEvidence } from './bench-exact'
import { nativeIdle } from './bench-idle'

export type Connection = Parameters<
  typeof openRepositoryIntelligenceV2Client
>[0]
export type NativeSession = {
  client: RepositoryIntelligenceV2Client
  connection: Connection
  maxFiles?: number
}
export type Attempt = { elapsedMs: number; outcome: 'hit' | 'miss' | 'timeout' }
export const interactionDeadlineMs = 2_000

// The deadline is separate from the p95 target. Keep measured elapsed time,
// including failed calls, and count every unsuccessful attempt independently.
export async function measureAttempt(
  deadlineMs: number,
  probe: () => Promise<boolean>,
): Promise<Attempt> {
  const start = performance.now()
  try {
    const hit = await probe()
    const elapsedMs = performance.now() - start
    return {
      elapsedMs,
      outcome: elapsedMs >= deadlineMs ? 'timeout' : hit ? 'hit' : 'miss',
    }
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/timed out|timeout|deadline exceeded/i.test(error.message)
    ) {
      throw error
    }
    return { elapsedMs: performance.now() - start, outcome: 'timeout' }
  }
}

async function embeddedIdle(index: MetadataIndex, query: string) {
  const start = performance.now()
  queryIndex(index, query, { limit: 5 })
  const updated = await updateMetadataIndex(
    index,
    index.projectRoot,
    {},
    { complete: true },
  )
  const stats = updated.updateStats
  if (!stats) throw new Error('Missing embedded idle work counters')
  const deltas = {
    hashes: stats.hashedFiles,
    parses: stats.parsedFiles,
    graphFiles: stats.graphFilesUpdated,
  }
  const work = Object.values(deltas).reduce((sum, n) => sum + n, 0)
  return {
    elapsedMs: performance.now() - start,
    deltas,
    work,
    noOp: work === 0,
  }
}

const results = z.array(
  z.object({ path: z.string(), indexedHash: z.string().optional() }),
)

export async function measureInteractions(
  index: MetadataIndex,
  session: NativeSession | undefined,
  workload: { edits: number; attaches: number; idleMs: number },
  probe: { query: string; target: string; sourceDigest: string },
) {
  const root = index.projectRoot
  const idle = session
    ? await nativeIdle(
        session.client,
        root,
        {
          ...probe,
          indexedHash: `sha256:${index.files[probe.target]!.hash}`,
        },
        session.maxFiles,
        workload.idleMs,
      )
    : await embeddedIdle(index, probe.query)
  const attaches: (Attempt & Partial<AttachEvidence>)[] = []
  if (session && 'snapshot' in idle) {
    const { snapshot } = idle
    for (let i = 0; i < workload.attaches; i++) {
      let attached: RepositoryIntelligenceV2Client | undefined
      let evidence: AttachEvidence | undefined
      try {
        const timing = await measureAttempt(interactionDeadlineMs, async () => {
          attached = await openRepositoryIntelligenceV2Client({
            ...session.connection,
            timeoutMs: interactionDeadlineMs,
            clientId: `bench-attach-${i}`,
          })
          const response = await attached.query({
            mode: 'search',
            query: probe.query,
            limit: 10,
            pathPrefixes: [path.posix.dirname(probe.target)],
          })
          evidence = observeAttach(response, probe.target)
          return matchesAttach(snapshot, evidence, probe.sourceDigest)
        })
        attaches.push({ ...timing, ...evidence })
      } finally {
        await attached?.close()
      }
    }
  }

  // All quality/latency pairs run before this phase. Only the disposable
  // snapshot is modified. Verify the returned version even on repeated saves
  // to the same path, where a stale path alone would appear correct.
  const edits: Attempt[] = []
  const relative = path.posix.join(
    path.posix.dirname(probe.target),
    'e1_visibility_probe.ts',
  )
  const destination = path.join(root, relative)
  if (fs.existsSync(destination))
    throw new Error('Edit probe would replace a corpus file')
  for (let i = 0; i < workload.edits; i++) {
    const query = `VisibilityProbeK${String(i).padStart(4, '0')}X`
    const content = `export function ${query}() { return ${i} }\n`
    const digest = createHash('sha256').update(content).digest('hex')
    edits.push(
      await measureAttempt(interactionDeadlineMs, async () => {
        fs.writeFileSync(destination, content)
        if (session) {
          const { client } = session
          await client.applyMutations({
            operationId: `bench-edit-${i}`,
            changes: [{ path: relative, kind: 'modified' }],
          })
          const reconciled = await client.reconcile({
            maxFiles: session.maxFiles,
          })
          if (!reconciled.committed) return false
          const response = await client.query({
            mode: 'search',
            query,
            limit: 5,
          })
          return results
            .parse(response.results)
            .some(
              (r) =>
                r.path === relative && r.indexedHash === `sha256:${digest}`,
            )
        }
        index = await updateMetadataIndex(
          index,
          root,
          { maxFiles: index.fileCount + 1 },
          {
            complete: true,
            changedPaths: [relative],
          },
        )
        return (
          index.files[relative]?.hash === digest &&
          queryIndex(index, query, { limit: 5 }).some(
            (r) => r.path === relative,
          )
        )
      }),
    )
  }
  fs.rmSync(destination, { force: true })
  return { edits, attaches, idle }
}
