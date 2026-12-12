import { describe, expect, test } from 'bun:test'
import { TOOLCHAIN_VERIFICATION_SCHEMA_VERSION } from '@codebuff/common/types/toolchain-verification'

import {
  createVerificationAdapterRegistry,
  runAdapterConformanceCheck,
  type VerificationAdapter,
} from '../adapter-registry'

const rustAdapter: VerificationAdapter = {
  id: 'rust-cargo',
  version: '1.0.0',
  tier: 'tier-1',
  supportedOperations: ['check', 'rank-candidates'],
  effectClass: 'isolated-local',
  ownsTarget: (rel) => rel.startsWith('rust/') || rel.endsWith('.rs'),
  checkPrerequisites: () => ({ available: true, toolchainVersion: 'rustc 1.85.0', missing: [] }),
  decodeOutput: ({ planId, projectRoot, scope, inputManifestHash, stdout, exitCode }) => {
    const incomplete = stdout.includes('TRUNCATED')
    return {
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: 'rust-res',
      planId,
      adapterId: 'rust-cargo',
      adapterVersion: '1.0.0',
      toolchainVersion: 'rustc 1.85.0',
      projectRoot,
      scope,
      inputManifestHash,
      outcome: incomplete ? 'inconclusive' : exitCode === 0 ? 'pass' : 'fail',
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete: !incomplete,
      payload: { kind: 'diagnostics', items: [], truncated: incomplete },
      evidenceRefs: [],
    }
  },
}

const tsAdapter: VerificationAdapter = {
  id: 'ts-api',
  version: '1.0.0',
  tier: 'tier-1',
  supportedOperations: ['check', 'compare'],
  effectClass: 'isolated-local',
  ownsTarget: (rel) => rel.startsWith('sdk/') && rel.endsWith('.ts'),
  checkPrerequisites: () => ({ available: false, missing: ['api-extractor'] }),
  decodeOutput: ({ planId, projectRoot, scope, inputManifestHash, exitCode }) => ({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: 'ts-res',
    planId,
    adapterId: 'ts-api',
    adapterVersion: '1.0.0',
    toolchainVersion: 'tsc 5.5.4',
    projectRoot,
    scope,
    inputManifestHash,
    outcome: exitCode === 0 ? 'pass' : 'fail',
    freshness: 'fresh',
    claimKind: 'check',
    parserComplete: true,
    payload: { kind: 'compatibility', breakingChanges: [], compatibleAdditions: 0 },
    evidenceRefs: [],
  }),
}

describe('TV-01 verification adapter registry and conformance kit', () => {
  test('resolves distinct owners in a mixed-language monorepo and advertises availability separately', async () => {
    const registry = createVerificationAdapterRegistry()
    expect(registry.register(rustAdapter)).toEqual({ ok: true })
    expect(registry.register(tsAdapter)).toEqual({ ok: true })
    expect(registry.register(rustAdapter).ok).toBe(false)

    const owners = registry.resolveOwners(['rust/authority/src/main.rs', 'sdk/src/index.ts'])
    expect(owners.get('rust-cargo')).toEqual(['rust/authority/src/main.rs'])
    expect(owners.get('ts-api')).toEqual(['sdk/src/index.ts'])

    const availability = await registry.listAvailability()
    expect(availability).toEqual([
      {
        id: 'rust-cargo',
        version: '1.0.0',
        tier: 'tier-1',
        effectClass: 'isolated-local',
        available: true,
        toolchainVersion: 'rustc 1.85.0',
        missingPrerequisites: [],
      },
      {
        id: 'ts-api',
        version: '1.0.0',
        tier: 'tier-1',
        effectClass: 'isolated-local',
        available: false,
        missingPrerequisites: ['api-extractor'],
      },
    ])
  })

  test('conformance kit verifies positive, seeded-negative, and incomplete controls', () => {
    const report = runAdapterConformanceCheck(rustAdapter, {
      positive: { stdout: 'ok', stderr: '', exitCode: 0 },
      seededNegative: { stdout: 'error[E0502]', stderr: '', exitCode: 1 },
      incomplete: { stdout: 'TRUNCATED', stderr: '', exitCode: 0 },
    })
    expect(report).toEqual({ adapterId: 'rust-cargo', passed: true, failures: [] })
  })
})
