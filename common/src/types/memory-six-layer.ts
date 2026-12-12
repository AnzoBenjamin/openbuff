import { z } from 'zod'

/**
 * L1–L3: Six-layer memory schema, verified strategy attribution, and unified
 * actor packet builder with active-only visibility and dependency invalidation.
 */

export const MemoryLayerSchema = z.enum([
  'observation',
  'source-fact',
  'decision',
  'outcome',
  'procedure',
  'policy',
])
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>

export const MemoryVerificationStateSchema = z.enum([
  'unverified',
  'verified',
  'stale',
  'conflicted',
  'superseded',
  'forgotten',
])
export type MemoryVerificationState = z.infer<
  typeof MemoryVerificationStateSchema
>

export const SixLayerMemoryRecordSchema = z.object({
  schemaVersion: z.literal(1),
  recordId: z.string().min(1),
  layer: MemoryLayerSchema,
  projectId: z.string().min(1),
  worktreeId: z.string().optional(),
  scopePaths: z.array(z.string()).default([]),
  dependencyFingerprints: z.array(z.string()).default([]),
  summary: z.string().min(1),
  detail: z.string(),
  verificationState: MemoryVerificationStateSchema,
  visibilityRevision: z.number().int().nonnegative(),
  supersedesId: z.string().optional(),
  conflictIds: z.array(z.string()).default([]),
  createdAt: z.string().min(1),
})
export type SixLayerMemoryRecord = z.infer<typeof SixLayerMemoryRecordSchema>

export const StrategyAttributionSchema = z.object({
  strategyId: z.string().min(1),
  verifiedSuccesses: z.number().int().nonnegative(),
  verifiedFailures: z.number().int().nonnegative(),
  revertedEdits: z.number().int().nonnegative(),
  medianTokenDelta: z.number(),
})
export type StrategyAttribution = z.infer<typeof StrategyAttributionSchema>

export const ActorMemoryPacketSchema = z.object({
  schemaVersion: z.literal(1),
  actorId: z.string().min(1),
  visibilityRevision: z.number().int().nonnegative(),
  activeRecords: z.array(SixLayerMemoryRecordSchema),
  invalidatedRecordIds: z.array(z.string()),
  excludedForgottenCount: z.number().int().nonnegative(),
})
export type ActorMemoryPacket = z.infer<typeof ActorMemoryPacketSchema>

/**
 * Builds an active-only actor memory packet: excludes forgotten and superseded
 * records, invalidates records whose dependency fingerprints no longer match
 * `currentFingerprints`, and preserves deterministic ordering.
 */
export function buildActorMemoryPacket(params: {
  actorId: string
  visibilityRevision: number
  records: readonly SixLayerMemoryRecord[]
  currentFingerprints: ReadonlySet<string>
}): ActorMemoryPacket {
  const activeRecords: SixLayerMemoryRecord[] = []
  const invalidatedRecordIds: string[] = []
  let excludedForgottenCount = 0

  for (const record of params.records) {
    if (
      record.verificationState === 'forgotten' ||
      record.verificationState === 'superseded'
    ) {
      excludedForgottenCount += 1
      continue
    }
    const hasStaleDependency =
      record.dependencyFingerprints.length > 0 &&
      record.dependencyFingerprints.some(
        (fp) => !params.currentFingerprints.has(fp),
      )
    if (hasStaleDependency) {
      invalidatedRecordIds.push(record.recordId)
      continue
    }
    activeRecords.push(record)
  }

  return ActorMemoryPacketSchema.parse({
    schemaVersion: 1,
    actorId: params.actorId,
    visibilityRevision: params.visibilityRevision,
    activeRecords,
    invalidatedRecordIds,
    excludedForgottenCount,
  })
}

/**
 * Updates strategy value only from verified task outcomes (never model
 * self-report alone).
 */
export function updateStrategyAttribution(
  current: StrategyAttribution,
  outcome: {
    verifiedPass: boolean
    revertedEdit: boolean
    tokenDelta: number
  },
): StrategyAttribution {
  return StrategyAttributionSchema.parse({
    strategyId: current.strategyId,
    verifiedSuccesses: current.verifiedSuccesses + (outcome.verifiedPass ? 1 : 0),
    verifiedFailures: current.verifiedFailures + (outcome.verifiedPass ? 0 : 1),
    revertedEdits: current.revertedEdits + (outcome.revertedEdit ? 1 : 0),
    medianTokenDelta: Number(
      ((current.medianTokenDelta + outcome.tokenDelta) / 2).toFixed(2),
    ),
  })
}
