import { describe, expect, test } from 'bun:test'

import { createStratifiedDatalogEngine } from '../datalog-derivations'

describe('TV-29 incremental stratified Datalog derivation engine', () => {
  test('matches independent batch evaluation across add, cycle, alternate-path removal, edge reversal, and retraction', () => {
    const engine = createStratifiedDatalogEngine({ initialGeneration: 1 })

    // Diamond + cycle:
    // app -> svcA -> core
    // app -> svcB -> core
    // svcA <-> svcB (cycle)
    engine.addFact({ factId: 'e1', predicate: 'depends', from: 'app', to: 'svcA', span: 'app.ts:1' }, 1)
    engine.addFact({ factId: 'e2', predicate: 'depends', from: 'app', to: 'svcB', span: 'app.ts:2' }, 1)
    engine.addFact({ factId: 'e3', predicate: 'depends', from: 'svcA', to: 'core', span: 'svcA.ts:1' }, 1)
    engine.addFact({ factId: 'e4', predicate: 'depends', from: 'svcB', to: 'core', span: 'svcB.ts:1' }, 1)
    engine.addFact({ factId: 'e5', predicate: 'depends', from: 'svcA', to: 'svcB', span: 'svcA.ts:2' }, 1)
    engine.addFact({ factId: 'e6', predicate: 'depends', from: 'svcB', to: 'svcA', span: 'svcB.ts:2' }, 1)
    engine.addFact({ factId: 't1', predicate: 'tests', from: 'test:app', to: 'app', span: 'app.test.ts:1' }, 1)
    engine.addFact({ factId: 'p1', predicate: 'produces_contract', from: 'core', to: 'order-v2' }, 1)
    engine.addFact({ factId: 'c1', predicate: 'consumes_contract', from: 'ts-client', to: 'order-v2' }, 1)

    const q1 = engine.queryImpacted({ changedEntity: 'core', expectedGeneration: 1 })
    expect(q1.status).toBe('complete')
    const deps1 = q1.items.filter((i) => i.kind === 'dependency-closure').map((i) => i.entity).sort()
    expect(deps1).toEqual([...engine.evaluateBatchReference('core')])
    expect(deps1).toEqual(['app', 'svcA', 'svcB'])
    expect(q1.items.some((i) => i.kind === 'affected-test' && i.entity === 'test:app')).toBe(true)
    expect(q1.items.some((i) => i.kind === 'contract-consumer' && i.entity === 'ts-client')).toBe(true)

    // Alternate-path removal: retract svcA -> core; svcA still depends on core via svcA -> svcB -> core!
    engine.retractFact('e3', 2)
    const q2 = engine.queryImpacted({ changedEntity: 'core', expectedGeneration: 2 })
    const deps2 = q2.items.filter((i) => i.kind === 'dependency-closure').map((i) => i.entity).sort()
    expect(deps2).toEqual([...engine.evaluateBatchReference('core')])
    expect(deps2).toEqual(['app', 'svcA', 'svcB'])

    // Retract remaining support svcB -> core: closure becomes empty!
    engine.retractFact('e4', 3)
    const q3 = engine.queryImpacted({ changedEntity: 'core', expectedGeneration: 3 })
    const deps3 = q3.items.filter((i) => i.kind === 'dependency-closure').map((i) => i.entity)
    expect(deps3).toEqual([...engine.evaluateBatchReference('core')])
    expect(deps3).toEqual([])

    // Edge reversal: core -> svcB instead of svcB -> core
    engine.addFact({ factId: 'e4-rev', predicate: 'depends', from: 'core', to: 'svcB' }, 4)
    const q4 = engine.queryImpacted({ changedEntity: 'svcB', expectedGeneration: 4 })
    const deps4 = q4.items.filter((i) => i.kind === 'dependency-closure').map((i) => i.entity).sort()
    expect(deps4).toEqual([...engine.evaluateBatchReference('svcB')])
    expect(deps4).toContain('core')
  })

  test('enforces stale-generation rejection, stratified negation domain completeness, and pagination truncation', () => {
    const engine = createStratifiedDatalogEngine({ initialGeneration: 5, domainComplete: true })
    engine.addFact({ factId: 'k1', predicate: 'known_entity', from: 'modA', to: 'modA' }, 5)
    engine.addFact({ factId: 'k2', predicate: 'known_entity', from: 'modB', to: 'modB' }, 5)
    engine.addFact({ factId: 'k3', predicate: 'known_entity', from: 'modOrphan', to: 'modOrphan' }, 5)
    engine.addFact({ factId: 'd1', predicate: 'depends', from: 'modA', to: 'modB' }, 5)
    engine.addFact({ factId: 't1', predicate: 'tests', from: 'testA', to: 'modA' }, 5)

    // modA is directly tested, modB is transitively covered via modA -> modB, modOrphan is untested
    const negOk = engine.queryUntestedEntities({ expectedGeneration: 5 })
    expect(negOk.status).toBe('complete')
    expect(negOk.items.map((i) => i.entity)).toEqual(['modOrphan'])

    // Stale generation returns unknown-stale-generation
    const stale = engine.queryImpacted({ changedEntity: 'modB', expectedGeneration: 4 })
    expect(stale.status).toBe('unknown-stale-generation')

    // Adding an unresolved dynamic edge makes negative conclusions unknown-incomplete-domain
    engine.addUnresolvedDynamicEdge('modA -> dynamic_require(x)')
    const negIncomplete = engine.queryUntestedEntities({ expectedGeneration: 5 })
    expect(negIncomplete.status).toBe('unknown-incomplete-domain')

    // Querying does not advance or dirty the generation
    expect(engine.getGeneration()).toBe(5)

    // Pagination surfaces truncation explicitly
    const paged = engine.queryImpacted({ changedEntity: 'modB', expectedGeneration: 5, limit: 1 })
    expect(paged.items).toHaveLength(1)
    expect(paged.truncated).toBe(true)
  })
})
