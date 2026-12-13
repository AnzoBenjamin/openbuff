import { describe, expect, test } from 'bun:test'

import {
  intelligenceConfigSchema,
  providerConfigFileSchema,
  restrictUntrustedProjectFragment,
} from '../provider-config'

describe('G3 shared repository intelligence configuration schema', () => {
  test('preserves existing indexing defaults and semantic-off behavior when intelligence is omitted', () => {
    const parsed = providerConfigFileSchema.parse({})
    expect(parsed.indexing).toEqual({
      enabled: true,
      cacheDir: '.codebuff-index',
      exclude: [],
      semantic: {
        enabled: false,
        model: undefined,
      },
    })
    expect(parsed.intelligence).toBeUndefined()
  })

  test('applies documented retention, watchBudget, reranker, strategyAdaptation, and diagnostics defaults', () => {
    const intel = intelligenceConfigSchema.parse({})
    expect(intel.backend).toBe('auto')
    expect(intel.authorizedMigration).toBe(false)
    expect(intel.watchBudget).toEqual({ maxWatches: 8192, coalesceWindowMs: 50 })
    expect(intel.reranker).toEqual({ enabled: false })
    expect(intel.memory).toEqual({
      enabled: true,
      retention: {
        archiveDays: 30,
        maxSnapshots: 500,
        maxLogicalBytes: 33_554_432,
      },
      strategyAdaptation: {
        enabled: false,
        maxRankDelta: 0.1,
      },
    })
    expect(intel.diagnostics).toEqual({ telemetryOptIn: false })
  })

  test('requires explicit authorizedMigration when switching backend away from auto', () => {
    expect(() =>
      intelligenceConfigSchema.parse({ backend: 'rust-sqlite' }),
    ).toThrow(/authorizedMigration/)
    expect(() =>
      providerConfigFileSchema.parse({
        indexing: { backend: 'embedded' },
      }),
    ).toThrow(/authorizedBackendMigration/)

    const authorized = providerConfigFileSchema.parse({
      indexing: { backend: 'rust-sqlite', authorizedBackendMigration: true },
      intelligence: { backend: 'rust-sqlite', authorizedMigration: true },
    })
    expect(authorized.indexing.backend).toBe('rust-sqlite')
    expect(authorized.intelligence?.backend).toBe('rust-sqlite')
  })

  test('supports disabled indexing with enabled memory, disabled memory with indexing, and both disabled', () => {
    const memOnly = providerConfigFileSchema.parse({
      indexing: { enabled: false },
      intelligence: { memory: { enabled: true } },
    })
    expect(memOnly.indexing.enabled).toBe(false)
    expect(memOnly.intelligence?.memory.enabled).toBe(true)

    const idxOnly = providerConfigFileSchema.parse({
      indexing: { enabled: true },
      intelligence: { memory: { enabled: false } },
    })
    expect(idxOnly.indexing.enabled).toBe(true)
    expect(idxOnly.intelligence?.memory.enabled).toBe(false)

    const bothOff = providerConfigFileSchema.parse({
      indexing: { enabled: false },
      intelligence: { memory: { enabled: false } },
    })
    expect(bothOff.indexing.enabled).toBe(false)
    expect(bothOff.intelligence?.memory.enabled).toBe(false)
  })

  test('restrictUntrustedProjectFragment strips telemetryOptIn, backend switch, and external reranker weights', () => {
    const base = providerConfigFileSchema.parse({})
    const untrusted = providerConfigFileSchema.parse({
      intelligence: {
        backend: 'rust-sqlite',
        authorizedMigration: true,
        reranker: { enabled: true, weightsPath: '/tmp/evil-weights.json' },
        diagnostics: { telemetryOptIn: true },
      },
    })
    const gated: never[] = []
    const restricted = restrictUntrustedProjectFragment({
      current: base,
      fragment: {
        config: untrusted,
        sourceFilePaths: ['/tmp/repo/openbuff.json'],
      },
      selectedPath: '/tmp/repo/openbuff.json',
      hasIndexingOverride: false,
      gated,
    })
    expect(restricted.intelligence?.backend).toBe('auto')
    expect(restricted.intelligence?.authorizedMigration).toBe(false)
    expect(restricted.intelligence?.reranker.enabled).toBe(false)
    expect(restricted.intelligence?.reranker.weightsPath).toBeUndefined()
    expect(restricted.intelligence?.diagnostics.telemetryOptIn).toBe(false)
  })
})
