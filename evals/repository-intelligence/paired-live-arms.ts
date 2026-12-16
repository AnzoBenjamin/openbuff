import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import {
  buildBandedActorMemoryPacket,
  evaluateStrategyPolicyCell,
  sanitizeUntrustedMemoryText,
  SixLayerMemoryRecordSchema,
} from '../../common/src/types/memory-six-layer'
import { taskMemoryDraftV1Schema } from '../../common/src/types/task-memory'
import {
  commitTaskMemory,
  compileTaskMemoryContext,
} from '../../packages/agent-runtime/src/util/task-memory'
import { buildMetadataIndex } from '../../packages/indexer/src/metadata-indexer'
import type { LinearRankerWeights } from '../../packages/indexer/src/ranker-model'
import { queryIndex } from '../../packages/indexer/src/query'
import { openRepositoryIntelligenceV2Client } from '../../packages/indexer/src/repository-service-client'
import { sourceDigest } from './bench-queries'
import {
  digest,
  sha256,
  hashSchema,
  type FrozenTask,
} from './paired-live-corpus'
import { PairedAttemptResultSchema, type PairedArm } from './schemas'

// A policy comes from the independently pinned development run. Recompute
// eligibility instead of accepting an adjustment or promotion bit from a task.
const count = z.number().int().nonnegative()
export const policySchema = z
  .object({
    strategyId: z.literal('path-affinity'),
    strategyVersion: z.literal('v1'),
    taskClass: PairedAttemptResultSchema.shape.taskFamily,
    matchedTasks: count,
    distinctRepos: count,
    verifiedSuccesses: count,
    verifiedFailures: count,
    additionalRegressions: count,
    ciLower95: z.number().min(-1).max(1),
    revoked: z.boolean().optional(),
    driftDetected: z.boolean().optional(),
  })
  .strict()
  .refine(
    (p) =>
      p.distinctRepos <= p.matchedTasks &&
      p.verifiedSuccesses + p.verifiedFailures === p.matchedTasks,
  )
export type Policy = z.infer<typeof policySchema>
export type NativePin = { executable: string; sha256: string }

const old = { memory: 'task-v1', strategy: 'legacy', history: true } as const
const current = {
  index: 'rust-native-v2',
  memory: 'six-layer',
  strategy: 'adaptive',
} as const
export const arms = {
  'old-full-system': { index: 'ts-embedded', ...old },
  'new-index-memory-off': {
    index: 'rust-native-v2',
    memory: 'off',
    strategy: 'off',
    history: false,
  },
  'new-index-old-memory': { index: 'rust-native-v2', ...old },
  'new-index-new-memory-fixed-strategy': {
    ...current,
    strategy: 'fixed',
    history: true,
  },
  'full-system': { ...current, history: true },
  'no-history-control': { ...current, history: false },
} as const satisfies Record<PairedArm, object>

const nativePinCache = new Map<
  string,
  {
    dev: bigint
    ino: bigint
    size: bigint
    mtimeNs: bigint
    ctimeNs: bigint
    sha256: string
  }
>()

export function checkNativePin(native: NativePin) {
  const expected = hashSchema.parse(native.sha256)
  if (!path.isAbsolute(native.executable)) {
    throw new Error('Unverified native build')
  }
  const stat = fs.lstatSync(native.executable, { bigint: true })
  if (!stat.isFile()) throw new Error('Unverified native build')
  const cached = nativePinCache.get(native.executable)
  if (
    cached &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeNs === stat.mtimeNs &&
    cached.ctimeNs === stat.ctimeNs &&
    cached.sha256 === expected
  )
    return
  const actual = sha256(fs.readFileSync(native.executable))
  if (actual !== expected) throw new Error('Unverified native build')
  nativePinCache.set(native.executable, {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
    sha256: actual,
  })
}

async function search(
  cwd: string,
  task: FrozenTask,
  arm: PairedArm,
  native?: NativePin,
  ranker?: LinearRankerWeights,
) {
  const expected = `sha256:${task.sourceSha256}`
  const limit = 10
  if (arms[arm].index === 'ts-embedded') {
    const index = await buildMetadataIndex(cwd, { maxFiles: task.files.length })
    if (
      index.coverage?.truncated ||
      index.fileCount !== task.files.length ||
      sourceDigest(index) !== expected
    ) {
      throw new Error('Incomplete embedded index')
    }
    return queryIndex(index, task.prompt, { limit }).map((r) => r.path)
  }
  if (!native) throw new Error('Native index required')
  checkNativePin(native)
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'paired-idx-'))
  try {
    const client = await openRepositoryIntelligenceV2Client({
      canonicalRoot: cwd,
      directory,
      executable: native.executable,
      repositoryId: sha256(task.repoId),
      worktreeId: 'paired',
    })
    try {
      if ((await client.reconcile()).committed !== true)
        throw new Error('Native reconciliation failed')
      const result = await client.query({
        query: task.prompt,
        mode: ranker ? 'explain' : 'search',
        ...(ranker && { linearRanker: ranker, rankDiagnostics: true }),
        limit,
      })
      if (
        result.totalIndexed !== task.files.length ||
        result.sourceDigest !== expected ||
        (await client.getStatus()).pending
      )
        throw new Error('Incomplete native index')
      const paths = z
        .array(z.object({ path: z.string() }))
        .max(limit)
        .parse(result.results)
        .map((r) => r.path)
      if (ranker) {
        const diagnostic = z.object({
          rankerChecksum: z.literal(ranker.checksumSha256),
          reranked: z.string().array(),
        }).safeParse(result.rankDiagnostics)
        if (!diagnostic.success || !isDeepStrictEqual(diagnostic.data.reranked, paths))
          throw new Error('Unverified native ranker or result order')
      }
      return paths
    } finally {
      try {
        await client.shutdown()
      } finally {
        await client.close()
      }
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function recall(
  task: FrozenTask,
  arm: PairedArm,
  paths: string[],
  policies: readonly Policy[],
) {
  const selection = arms[arm]
  const history = selection.history ? task.history : []
  const fingerprints = new Set(
    task.files.map((f) => digest([f.path, f.sha256])),
  )
  const anchored = history.filter((t) =>
    fingerprints.has(digest([t.path, t.sha256])),
  )
  const basis = {
    historyTurns: history.length,
    historySha256: digest(history),
    excludedStale: history.length - anchored.length,
    rankAdjustment: 0,
  }
  if (selection.memory === 'off') return { ...basis, memory: '' }
  if (selection.memory === 'task-v1') {
    const draft = taskMemoryDraftV1Schema.parse({
      schemaVersion: 1,
      decisions: anchored
        .slice(-64)
        .map((t) => sanitizeUntrustedMemoryText(t.decision, 2000).text),
    })
    const memory = commitTaskMemory({
      draft,
      now: Date.parse(task.historyBoundary),
    })
    return {
      ...basis,
      memory: compileTaskMemoryContext({
        memory,
        currentRequest: task.prompt,
        focusPaths: paths,
        rootAgent: true,
      }),
    }
  }

  let rankAdjustment = 0
  if (selection.strategy === 'adaptive') {
    const cell = policies.find((p) => p.taskClass === task.taskFamily)
    if (cell) {
      const evaluated = evaluateStrategyPolicyCell(policySchema.parse(cell))
      if (evaluated.eligibleForOfflinePromotion && !evaluated.demoted)
        rankAdjustment = evaluated.rankAdjustment
    }
  }
  // Fixed retrieval is newest first. A promoted policy breaks ties in
  // relevance in favor of decisions about files retrieved for this prompt.
  const score = (file: string) =>
    paths.includes(file) ? 1 + rankAdjustment : 1
  const records = [...anchored]
    .reverse()
    .sort((a, b) => score(b.path) - score(a.path))
    .map((turn) =>
      SixLayerMemoryRecordSchema.parse({
        schemaVersion: 1,
        projectId: task.repoId,
        recordId: turn.id,
        layer: 'decision',
        owner: 'imported',
        scopePaths: [turn.path],
        dependencyFingerprints: [digest([turn.path, turn.sha256])],
        evidenceIds: [turn.id],
        summary: turn.decision,
        detail: '',
        createdAt: turn.at,
        verificationState: 'supported',
        visibilityRevision: history.length,
      }),
    )
  const packet = buildBandedActorMemoryPacket({
    actorId: 'base2',
    taskId: task.taskId,
    records,
    visibilityRevision: history.length,
    currentFingerprints: fingerprints,
    nowIso: task.historyBoundary,
  })
  const decisions = packet.bands.claim.map(({ summary, scopePaths }) => ({
    summary,
    scopePaths,
  }))
  return {
    ...basis,
    rankAdjustment,
    memory: JSON.stringify({ priorDecisions: decisions }),
  }
}

export async function prepareArm(
  cwd: string,
  task: FrozenTask,
  arm: PairedArm,
  policies: readonly Policy[],
  native?: NativePin,
  ranker?: LinearRankerWeights,
) {
  const paths = await search(cwd, task, arm, native, ranker)
  const sources = new Set(task.files.map((f) => f.path))
  if (paths.some((p) => !sources.has(p)))
    throw new Error('Out-of-scope index result')
  const { memory, ...work } = recall(task, arm, paths, policies)
  const context = { paths, memory }
  const receipt = {
    schemaVersion: 1,
    arm,
    ...arms[arm],
    ...work,
    sourceSha256: task.sourceSha256,
    promptSha256: task.promptSha256,
    historyBoundary: task.historyBoundary,
    matchedHistorySha256: task.historySha256,
    nativeSha256: arms[arm].index === 'ts-embedded' ? null : native!.sha256,
    ...(ranker && { rankerChecksum: arms[arm].index === 'ts-embedded' ? null : ranker.checksumSha256 }),
    contextSha256: digest(context),
    resultCount: paths.length,
  }
  return { context, receipt }
}
export type PreparedArm = Awaited<ReturnType<typeof prepareArm>>

// Check the worker's signed observations against the independently computed
// context and the frozen task, including the intentionally empty controls.
export function verifyArmReceipt(
  arm: PairedArm,
  task: FrozenTask,
  prepared: PreparedArm,
  observed: unknown,
) {
  const history = arms[arm].history ? task.history : []
  const expected = {
    ...prepared.receipt,
    arm,
    ...arms[arm],
    sourceSha256: task.sourceSha256,
    promptSha256: task.promptSha256,
    contextSha256: digest(prepared.context),
    matchedHistorySha256: digest(task.history),
    historyBoundary: task.historyBoundary,
    historyTurns: history.length,
    historySha256: digest(history),
  }
  if (
    !isDeepStrictEqual(expected, observed) ||
    !isDeepStrictEqual(expected, prepared.receipt)
  ) {
    throw new Error('Mismatched arm receipt')
  }
}
