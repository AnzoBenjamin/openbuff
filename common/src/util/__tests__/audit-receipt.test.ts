import { describe, expect, it } from 'bun:test'

import { containsStructuralAuditReceipt, hasScopedAuditToolReceipt, retainScopedAuditToolReceipt } from '../audit-receipt'

it('recognizes only a canonical native artifact tied to the exact shard and session', () => {
  const scope = { sessionSlug: 'audit', shardId: 'services', snapshotId: 'snapshot-1' }
  const contentHash = `sha256:${'a'.repeat(64)}`
  const artifact = {
    artifactPath: '.agents/sessions/audit/findings/services.md', contentHash,
    structuralReceipt: { schema_version: 1, snapshot_id: 'snapshot-1', shard_id: 'services',
      files: [], subsystem_ids: [], domains: ['runtime'],
      artifact: { session_slug: 'audit', content_hash: contentHash } },
  }
  const output = [{ type: 'json', value: artifact }]
  const observed = [{ role: 'tool', toolName: 'write_audit_findings', toolCallId: 'native-1', content: output }]
  expect(hasScopedAuditToolReceipt(observed, scope)).toBe(true)
  expect(hasScopedAuditToolReceipt(observed, { ...scope, shardId: 'foreign' })).toBe(false)
  expect(hasScopedAuditToolReceipt(observed, { ...scope, sessionSlug: 'foreign' })).toBe(false)
  expect(hasScopedAuditToolReceipt([{ ...observed[0], toolName: 'set_output' }], scope)).toBe(false)
  expect(hasScopedAuditToolReceipt([{ ...observed[0], content: [{ type: 'json', value: { alreadyPersisted: { snapshot_id: scope.snapshotId } } }] }], scope)).toBe(false)
  expect(hasScopedAuditToolReceipt([{ ...observed[0], content: [{ type: 'json', value: { ...artifact, contentHash: `sha256:${'b'.repeat(64)}` } }] }], scope)).toBe(false)
  const owner = {}
  retainScopedAuditToolReceipt(owner, output)
  expect(hasScopedAuditToolReceipt([], scope, owner)).toBe(true)
  expect(hasScopedAuditToolReceipt([], scope, {})).toBe(false)
})

describe('containsStructuralAuditReceipt', () => {
  it('returns true when a nested structuralReceipt.snapshot_id matches the expected id', () => {
    const value = {
      messageHistory: [
        { role: 'user', content: 'noise' },
        {
          role: 'tool',
          content: [
            { type: 'text', text: 'more noise' },
            {
              type: 'json',
              value: {
                structuralReceipt: { snapshot_id: 'snapshot-1' },
              },
            },
          ],
        },
      ],
    }

    expect(containsStructuralAuditReceipt(value, 'snapshot-1')).toBe(true)
  })

  it('returns true for any structuralReceipt with a string snapshot_id when expected id is undefined or empty', () => {
    const value = [{ structuralReceipt: { snapshot_id: 'whatever' } }]

    expect(containsStructuralAuditReceipt(value)).toBe(true)
    expect(containsStructuralAuditReceipt(value, '')).toBe(true)
  })

  it('returns false when the expected id does not match any present receipt', () => {
    const value = {
      nested: {
        deep: { structuralReceipt: { snapshot_id: 'snapshot-1' } },
      },
    }

    expect(containsStructuralAuditReceipt(value, 'snapshot-2')).toBe(false)
  })

  it('returns false when there is no structuralReceipt anywhere', () => {
    expect(
      containsStructuralAuditReceipt(
        { foo: { bar: [{ baz: 1 }] } },
        'snapshot-1',
      ),
    ).toBe(false)
  })

  it('terminates and returns false for a cyclic object graph without a receipt', () => {
    const value: Record<string, unknown> = { nested: {} }
    value.self = value
    ;(value.nested as Record<string, unknown>).parent = value

    expect(containsStructuralAuditReceipt(value, 'snapshot-1')).toBe(false)
  })

  it('returns true for a receipt nested deeper than the old depth limit', () => {
    let value: Record<string, unknown> = {
      structuralReceipt: { snapshot_id: 'snapshot-deep' },
    }
    for (let depth = 0; depth < 13; depth += 1) {
      value = { nested: value }
    }

    expect(containsStructuralAuditReceipt(value, 'snapshot-deep')).toBe(true)
  })

  it('returns false for non-object inputs', () => {
    expect(containsStructuralAuditReceipt(null, 'snapshot-1')).toBe(false)
    expect(containsStructuralAuditReceipt('snapshot-1', 'snapshot-1')).toBe(
      false,
    )
    expect(containsStructuralAuditReceipt(42, 'snapshot-1')).toBe(false)
    expect(containsStructuralAuditReceipt(undefined, 'snapshot-1')).toBe(false)
  })

  it('finds a receipt via a shorter path even after the shared node was first reached deeper', () => {
    // Shared node holds the receipt a few levels below it.
    const shared: Record<string, unknown> = {
      level1: { level2: { structuralReceipt: { snapshot_id: 'deep-shared' } } },
    }

    // Build a deep wrapper chain (well over MAX_TRAVERSAL_DEPTH = 32 levels)
    // whose innermost node points at `shared`. From this side the receipt sits
    // beyond the depth budget, so this path alone cannot reach it.
    let deepChain: Record<string, unknown> = { shared }
    for (let depth = 0; depth < 40; depth += 1) {
      deepChain = { nested: deepChain }
    }

    // Deep chain is the FIRST key so Object.values visits it first, recording
    // `shared` at a deep depth; the short path is a LATER key that re-reaches
    // `shared` with a much shallower depth and enough budget to find it.
    const root: Record<string, unknown> = {
      deep: deepChain,
      short: shared,
    }

    expect(containsStructuralAuditReceipt(root, 'deep-shared')).toBe(true)
  })

  it('returns false when structuralReceipt exists but snapshot_id is missing or non-string', () => {
    expect(containsStructuralAuditReceipt({ structuralReceipt: {} })).toBe(
      false,
    )
    expect(
      containsStructuralAuditReceipt({
        structuralReceipt: { snapshot_id: 123 },
      }),
    ).toBe(false)
    expect(
      containsStructuralAuditReceipt(
        { structuralReceipt: { snapshot_id: 123 } },
        'snapshot-1',
      ),
    ).toBe(false)
  })

  it('accepts an already-persisted collision marker bound to the expected snapshot', () => {
    // write_audit_findings creates the artifact exclusively, so an
    // already-exists rejection means THIS shard's findings are already durably
    // at that path. The rejection carries no structuralReceipt, so the marker
    // is what keeps the shard from burning its completion retries.
    const artifactPath = '.agents/sessions/readiness/findings/services.md'
    const collision = {
      messageHistory: [
        {
          role: 'tool',
          content: [
            {
              type: 'json',
              value: {
                artifactPath,
                errorMessage: `Failed to create file: the file already exists. Shard id "services": this shard's findings are already persisted at ${artifactPath}.`,
                alreadyPersisted: {
                  schema_version: 1,
                  shardId: 'services',
                  artifactPath,
                  snapshot_id: 'snapshot-1',
                },
              },
            },
          ],
        },
      ],
    }

    expect(containsStructuralAuditReceipt(collision, 'snapshot-1')).toBe(true)
    // Same expectedSnapshotId rule as structuralReceipt: with no expected id,
    // any string snapshot_id counts.
    expect(containsStructuralAuditReceipt(collision)).toBe(true)
    expect(containsStructuralAuditReceipt(collision, '')).toBe(true)
  })

  it('rejects an already-persisted marker bound to a different snapshot', () => {
    // Keeping the snapshot binding on the marker is what stops any colliding
    // write from forging coverage for a snapshot it never evaluated.
    const collision = {
      alreadyPersisted: {
        schema_version: 1,
        shardId: 'services',
        artifactPath: '.agents/sessions/readiness/findings/services.md',
        snapshot_id: 'snapshot-1',
      },
    }

    expect(containsStructuralAuditReceipt(collision, 'snapshot-2')).toBe(false)
  })

  it('rejects an already-persisted marker with no snapshot binding when one is expected', () => {
    // A legacy call without snapshotId gets an unbound marker, so it must not
    // satisfy a snapshot-bound gate.
    const unbound = {
      alreadyPersisted: {
        schema_version: 1,
        shardId: 'services',
        artifactPath: '.agents/sessions/readiness/findings/services.md',
      },
    }

    expect(containsStructuralAuditReceipt(unbound, 'snapshot-1')).toBe(false)
    expect(containsStructuralAuditReceipt(unbound)).toBe(false)
  })

  it('rejects an ordinary rejection that carries no already-persisted marker', () => {
    // Only the durably-persisted case satisfies the gate; a plain failed write
    // must never clear it.
    expect(
      containsStructuralAuditReceipt(
        {
          messageHistory: [
            {
              role: 'tool',
              content: [
                {
                  type: 'json',
                  value: {
                    artifactPath:
                      '.agents/sessions/readiness/findings/services.md',
                    errorMessage:
                      'Audit findings artifact was not confirmed as written.',
                  },
                },
              ],
            },
          ],
        },
        'snapshot-1',
      ),
    ).toBe(false)
  })
})
