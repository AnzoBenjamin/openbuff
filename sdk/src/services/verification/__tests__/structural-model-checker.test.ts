import { describe, expect, test } from 'bun:test'

import {
  checkAlloyAvailability,
  checkStructuralModel,
  type StructuralSliceModel,
} from '../structural-model-checker'

const BASE_SCOPES = {
  package: 10,
  document: 10,
  table: 10,
  owner: 10,
  setting: 10,
} as const

describe('TV-28 structural relational model checker', () => {
  test('detects dual document owners, illegal package dependency, inconsistent FK, and mutually exclusive settings with subgraph & TV-32 witness', () => {
    const model: StructuralSliceModel = {
      modelId: 'repo-slice-violations',
      generation: 1,
      entities: [
        { id: 'pkg:common', kind: 'package', sourcePath: 'common/package.json' },
        { id: 'pkg:cli', kind: 'package', sourcePath: 'cli/package.json' },
        { id: 'doc:schema', kind: 'document', sourcePath: 'docs/schema.md' },
        { id: 'owner:a', kind: 'owner' },
        { id: 'owner:b', kind: 'owner' },
        { id: 'tbl:orders', kind: 'table', sourcePath: 'db/orders.sql' },
        { id: 'cfg:readonly', kind: 'setting', sourcePath: 'config/app.json' },
        { id: 'cfg:autowrite', kind: 'setting', sourcePath: 'config/app.json' },
      ],
      facts: [
        { factId: 'f1', kind: 'import', from: 'pkg:common', to: 'pkg:cli', sourcePath: 'common/src/bad.ts', line: 3 },
        { factId: 'f2', kind: 'owns', from: 'owner:a', to: 'doc:schema', sourcePath: 'OWNERS' },
        { factId: 'f3', kind: 'owns', from: 'owner:b', to: 'doc:schema', sourcePath: 'docs/OWNERS' },
        { factId: 'f4', kind: 'fk-ref', from: 'tbl:orders', to: 'tbl:missing_customers', sourcePath: 'db/orders.sql' },
        { factId: 'f5', kind: 'setting-enabled', from: 'env', to: 'cfg:readonly', sourcePath: 'config/app.json' },
        { factId: 'f6', kind: 'setting-enabled', from: 'env', to: 'cfg:autowrite', sourcePath: 'config/app.json' },
      ],
      constraints: [
        {
          constraintId: 'no-common-to-cli',
          kind: 'forbidden-boundary',
          fromEntity: 'pkg:common',
          toEntity: 'pkg:cli',
          description: 'common must not depend on cli',
        },
        {
          constraintId: 'single-doc-owner',
          kind: 'exclusive-owner',
          targetKind: 'document',
          description: 'each document has at most one owner',
        },
        {
          constraintId: 'fk-target-exists',
          kind: 'valid-foreign-key',
          description: 'all foreign keys must target an existing table',
        },
        {
          constraintId: 'exclusive-write-mode',
          kind: 'mutually-exclusive-settings',
          settingA: 'cfg:readonly',
          settingB: 'cfg:autowrite',
          description: 'readonly and autowrite cannot both be enabled',
        },
      ],
      unresolvedEdges: [],
      signatureScopes: BASE_SCOPES,
      assumptions: ['Static import graph only'],
    }

    const report = checkStructuralModel(model)
    expect(report.status).toBe('violated')
    expect(report.boundedWithinScope).toBe(true)
    expect(report.violations).toHaveLength(4)
    expect(report.violations.map((v) => v.constraintId)).toEqual([
      'no-common-to-cli',
      'single-doc-owner',
      'fk-target-exists',
      'exclusive-write-mode',
    ])
    expect(report.violations[0]?.sourcePaths).toContain('common/src/bad.ts')
    expect(report.witness?.producerKind).toBe('relational-model')
  })

  test('detects unsatisfiable/inconsistent constraints, partial extraction, too-small bounds, and clean within-scope pass', () => {
    // 1. Inconsistent model (contradictory required + mutually-exclusive constraints)
    const inconsistent = checkStructuralModel({
      modelId: 'inconsistent',
      generation: 1,
      entities: [
        { id: 'cfg:a', kind: 'setting' },
        { id: 'cfg:b', kind: 'setting' },
      ],
      facts: [],
      constraints: [
        { constraintId: 'req-a', kind: 'required-setting', setting: 'cfg:a', description: 'a required' },
        { constraintId: 'req-b', kind: 'required-setting', setting: 'cfg:b', description: 'b required' },
        { constraintId: 'mutex-ab', kind: 'mutually-exclusive-settings', settingA: 'cfg:a', settingB: 'cfg:b', description: 'a xor b' },
      ],
      unresolvedEdges: [],
      signatureScopes: BASE_SCOPES,
      assumptions: [],
    })
    expect(inconsistent.status).toBe('inconsistent-model')

    // 2. Partial extraction (unresolved dynamic edges) -> inconclusive
    const partial = checkStructuralModel({
      modelId: 'partial',
      generation: 1,
      entities: [{ id: 'pkg:sdk', kind: 'package' }],
      facts: [],
      constraints: [],
      unresolvedEdges: [{ from: 'pkg:sdk', rawTarget: 'dynamic(x)', reason: 'dynamic import' }],
      signatureScopes: BASE_SCOPES,
      assumptions: [],
    })
    expect(partial.status).toBe('inconclusive')
    expect(partial.unresolvedEdgeCount).toBe(1)

    // 3. Too-small signature scope -> inconclusive
    const tooSmall = checkStructuralModel({
      modelId: 'small-scope',
      generation: 1,
      entities: [
        { id: 'pkg:a', kind: 'package' },
        { id: 'pkg:b', kind: 'package' },
      ],
      facts: [],
      constraints: [],
      unresolvedEdges: [],
      signatureScopes: { ...BASE_SCOPES, package: 1 },
      assumptions: [],
    })
    expect(tooSmall.status).toBe('inconclusive')
    expect(tooSmall.scopeExceededSignatures).toEqual(['package'])

    // 4. Clean within-scope satisfaction
    const clean = checkStructuralModel({
      modelId: 'clean',
      generation: 1,
      entities: [
        { id: 'pkg:common', kind: 'package' },
        { id: 'pkg:cli', kind: 'package' },
      ],
      facts: [{ factId: 'f-ok', kind: 'import', from: 'pkg:cli', to: 'pkg:common' }],
      constraints: [
        {
          constraintId: 'no-common-to-cli',
          kind: 'forbidden-boundary',
          fromEntity: 'pkg:common',
          toEntity: 'pkg:cli',
          description: 'common must not depend on cli',
        },
      ],
      unresolvedEdges: [],
      signatureScopes: BASE_SCOPES,
      assumptions: [],
    })
    expect(clean.status).toBe('satisfied-within-scope')
    expect(clean.boundedWithinScope).toBe(true)
  })

  test('external Alloy probe reports unavailable when unconfigured', () => {
    expect(checkAlloyAvailability(undefined).available).toBe(false)
  })
})
