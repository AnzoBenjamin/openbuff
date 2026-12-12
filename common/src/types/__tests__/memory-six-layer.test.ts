import { describe, expect, test } from 'bun:test'

import {
  buildActorMemoryPacket,
  SixLayerMemoryRecordSchema,
  updateStrategyAttribution,
} from '../memory-six-layer'

describe('L1-L3 six-layer memory, attribution, and actor packet', () => {
  test('buildActorMemoryPacket excludes forgotten/superseded and invalidates stale dependencies', () => {
    const base = {
      schemaVersion: 1 as const,
      projectId: 'proj-1',
      scopePaths: ['src/auth.ts'],
      detail: 'details',
      visibilityRevision: 3,
      conflictIds: [],
      createdAt: '2026-12-12T00:00:00.000Z',
    }
    const records = [
      SixLayerMemoryRecordSchema.parse({
        ...base,
        recordId: 'rec-active',
        layer: 'decision',
        summary: 'Use SQLite immediate tx',
        dependencyFingerprints: ['fp-current'],
        verificationState: 'verified',
      }),
      SixLayerMemoryRecordSchema.parse({
        ...base,
        recordId: 'rec-forgotten',
        layer: 'decision',
        summary: 'Old forgotten claim',
        dependencyFingerprints: ['fp-current'],
        verificationState: 'forgotten',
      }),
      SixLayerMemoryRecordSchema.parse({
        ...base,
        recordId: 'rec-stale-dep',
        layer: 'source-fact',
        summary: 'Stale file fact',
        dependencyFingerprints: ['fp-old'],
        verificationState: 'verified',
      }),
    ]

    const packet = buildActorMemoryPacket({
      actorId: 'actor-1',
      visibilityRevision: 3,
      records,
      currentFingerprints: new Set(['fp-current']),
    })

    expect(packet.activeRecords.map((r) => r.recordId)).toEqual(['rec-active'])
    expect(packet.invalidatedRecordIds).toEqual(['rec-stale-dep'])
    expect(packet.excludedForgottenCount).toBe(1)
  })

  test('updateStrategyAttribution updates counters only from verified outcomes', () => {
    const updated = updateStrategyAttribution(
      {
        strategyId: 'hybrid-rrf',
        verifiedSuccesses: 2,
        verifiedFailures: 0,
        revertedEdits: 0,
        medianTokenDelta: -100,
      },
      { verifiedPass: true, revertedEdit: false, tokenDelta: -200 },
    )
    expect(updated.verifiedSuccesses).toBe(3)
    expect(updated.verifiedFailures).toBe(0)
    expect(updated.medianTokenDelta).toBe(-150)
  })
})
