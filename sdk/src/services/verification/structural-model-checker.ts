import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
  type WitnessSourceLink,
} from '@codebuff/common/types/verification-witness'

export type StructuralEntityKind = 'package' | 'document' | 'table' | 'owner' | 'setting'

export type StructuralEntity = Readonly<{
  id: string
  kind: StructuralEntityKind
  sourcePath?: string
}>

export type StructuralRelationKind =
  | 'import'
  | 'owns'
  | 'fk-ref'
  | 'setting-enabled'

export type StructuralRelationFact = Readonly<{
  factId: string
  kind: StructuralRelationKind
  from: string
  to: string
  sourcePath?: string
  line?: number
}>

export type StructuralConstraint =
  | Readonly<{
      constraintId: string
      kind: 'forbidden-boundary'
      fromEntity: string
      toEntity: string
      description: string
    }>
  | Readonly<{
      constraintId: string
      kind: 'exclusive-owner'
      targetKind: StructuralEntityKind
      description: string
    }>
  | Readonly<{
      constraintId: string
      kind: 'valid-foreign-key'
      description: string
    }>
  | Readonly<{
      constraintId: string
      kind: 'mutually-exclusive-settings'
      settingA: string
      settingB: string
      description: string
    }>
  | Readonly<{
      constraintId: string
      kind: 'required-setting'
      setting: string
      description: string
    }>

export type StructuralSliceModel = Readonly<{
  modelId: string
  generation: number
  entities: readonly StructuralEntity[]
  facts: readonly StructuralRelationFact[]
  constraints: readonly StructuralConstraint[]
  unresolvedEdges: readonly Readonly<{ from: string; rawTarget: string; reason: string }>[]
  signatureScopes: Readonly<Record<StructuralEntityKind, number>>
  integerBitWidth?: number
  assumptions: readonly string[]
}>

export type StructuralViolation = Readonly<{
  constraintId: string
  classification: 'actual-repository-violation' | 'inconsistent-model'
  detail: string
  subgraphFacts: readonly StructuralRelationFact[]
  sourcePaths: readonly string[]
}>

export type StructuralCheckReport = Readonly<{
  modelId: string
  generation: number
  status: 'satisfied-within-scope' | 'violated' | 'inconsistent-model' | 'inconclusive'
  /** Explicitly never turns bounded scope absence into an unrestricted architectural guarantee. */
  boundedWithinScope: true
  violations: readonly StructuralViolation[]
  unresolvedEdgeCount: number
  scopeExceededSignatures: readonly StructuralEntityKind[]
  witness?: PortableWitness
  notice: string
}>

/**
 * Probe optional external Alloy CLI availability without auto-installing.
 */
export function checkAlloyAvailability(
  alloyJar?: string,
  javaBin = 'java',
): { available: true; version: string } | { available: false; reason: string } {
  if (!alloyJar) {
    return {
      available: false,
      reason: 'No Alloy jar configured; external Alloy solver is unavailable.',
    }
  }
  try {
    const out = execFileSync(javaBin, ['-jar', alloyJar, 'version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { available: true, version: out.trim() || 'alloy' }
  } catch {
    return {
      available: false,
      reason: `External Alloy (${javaBin} -jar ${alloyJar}) is unavailable on this host.`,
    }
  }
}

/**
 * TV-28 bounded structural/relational model checker.
 * 1) Checks signature scope bounds & partial-extraction unresolved edges.
 * 2) Checks constraint consistency (satisfiability) first — detects contradictory constraints.
 * 3) Evaluates repository slice facts against forbidden boundaries, exclusive ownership,
 *    foreign-key integrity, and mutually exclusive settings, returning minimal violating
 *    subgraphs, source paths, and a TV-32 PortableWitness.
 */
export function checkStructuralModel(model: StructuralSliceModel): StructuralCheckReport {
  // 1. Check signature scopes
  const countsByKind = new Map<StructuralEntityKind, number>()
  const entityMap = new Map<string, StructuralEntity>()
  for (const e of model.entities) {
    entityMap.set(e.id, e)
    countsByKind.set(e.kind, (countsByKind.get(e.kind) ?? 0) + 1)
  }

  const scopeExceededSignatures: StructuralEntityKind[] = []
  for (const [kind, count] of countsByKind.entries()) {
    const bound = model.signatureScopes[kind]
    if (bound !== undefined && count > bound) {
      scopeExceededSignatures.push(kind)
    }
  }

  // 2. Check model consistency (satisfiability of constraints themselves)
  const requiredSettings = new Set(
    model.constraints
      .filter((c): c is Extract<StructuralConstraint, { kind: 'required-setting' }> => c.kind === 'required-setting')
      .map((c) => c.setting),
  )
  for (const c of model.constraints) {
    if (
      c.kind === 'mutually-exclusive-settings' &&
      requiredSettings.has(c.settingA) &&
      requiredSettings.has(c.settingB)
    ) {
      const violation: StructuralViolation = Object.freeze({
        constraintId: c.constraintId,
        classification: 'inconsistent-model',
        detail: `Unsatisfiable constraints: settings "${c.settingA}" and "${c.settingB}" are both required and mutually exclusive.`,
        subgraphFacts: Object.freeze([]),
        sourcePaths: Object.freeze([]),
      })
      return Object.freeze({
        modelId: model.modelId,
        generation: model.generation,
        status: 'inconsistent-model',
        boundedWithinScope: true,
        violations: Object.freeze([violation]),
        unresolvedEdgeCount: model.unresolvedEdges.length,
        scopeExceededSignatures: Object.freeze(scopeExceededSignatures),
        notice: violation.detail,
      })
    }
  }

  // 3. Check actual repository slice assertions
  const violations: StructuralViolation[] = []

  const collectPaths = (facts: readonly StructuralRelationFact[]) => {
    const paths = new Set<string>()
    for (const f of facts) {
      if (f.sourcePath) paths.add(f.sourcePath)
      const fromE = entityMap.get(f.from)
      const toE = entityMap.get(f.to)
      if (fromE?.sourcePath) paths.add(fromE.sourcePath)
      if (toE?.sourcePath) paths.add(toE.sourcePath)
    }
    return Object.freeze([...paths].sort())
  }

  for (const c of model.constraints) {
    if (c.kind === 'forbidden-boundary') {
      const offending = model.facts.filter(
        (f) => f.kind === 'import' && f.from === c.fromEntity && f.to === c.toEntity,
      )
      if (offending.length > 0) {
        violations.push(
          Object.freeze({
            constraintId: c.constraintId,
            classification: 'actual-repository-violation',
            detail: `Forbidden import edge ${c.fromEntity} -> ${c.toEntity}: ${c.description}`,
            subgraphFacts: Object.freeze(offending),
            sourcePaths: collectPaths(offending),
          }),
        )
      }
    } else if (c.kind === 'exclusive-owner') {
      const ownersByTarget = new Map<string, StructuralRelationFact[]>()
      for (const f of model.facts) {
        if (f.kind !== 'owns') continue
        const target = entityMap.get(f.to)
        if (target?.kind !== c.targetKind) continue
        const list = ownersByTarget.get(f.to) ?? []
        list.push(f)
        ownersByTarget.set(f.to, list)
      }
      for (const [targetId, facts] of ownersByTarget.entries()) {
        const distinctOwners = new Set(facts.map((f) => f.from))
        if (distinctOwners.size > 1) {
          violations.push(
            Object.freeze({
              constraintId: c.constraintId,
              classification: 'actual-repository-violation',
              detail: `Dual/multiple owners (${[...distinctOwners].join(', ')}) for ${c.targetKind} "${targetId}": ${c.description}`,
              subgraphFacts: Object.freeze(facts),
              sourcePaths: collectPaths(facts),
            }),
          )
        }
      }
    } else if (c.kind === 'valid-foreign-key') {
      const validTables = new Set(
        model.entities.filter((e) => e.kind === 'table').map((e) => e.id),
      )
      const brokenFks = model.facts.filter(
        (f) => f.kind === 'fk-ref' && (!validTables.has(f.from) || !validTables.has(f.to)),
      )
      if (brokenFks.length > 0) {
        violations.push(
          Object.freeze({
            constraintId: c.constraintId,
            classification: 'actual-repository-violation',
            detail: `Inconsistent foreign-key reference(s): ${brokenFks.map((f) => `${f.from}->${f.to}`).join(', ')}`,
            subgraphFacts: Object.freeze(brokenFks),
            sourcePaths: collectPaths(brokenFks),
          }),
        )
      }
    } else if (c.kind === 'mutually-exclusive-settings') {
      const enabledA = model.facts.filter((f) => f.kind === 'setting-enabled' && f.to === c.settingA)
      const enabledB = model.facts.filter((f) => f.kind === 'setting-enabled' && f.to === c.settingB)
      if (enabledA.length > 0 && enabledB.length > 0) {
        const pair = [...enabledA, ...enabledB]
        violations.push(
          Object.freeze({
            constraintId: c.constraintId,
            classification: 'actual-repository-violation',
            detail: `Mutually exclusive settings "${c.settingA}" and "${c.settingB}" are both enabled.`,
            subgraphFacts: Object.freeze(pair),
            sourcePaths: collectPaths(pair),
          }),
        )
      }
    }
  }

  if (violations.length > 0) {
    const first = violations[0]!
    const links: WitnessSourceLink[] = first.sourcePaths.map((p) => Object.freeze({ file: p }))
    const witness: PortableWitness = Object.freeze({
      schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
      witnessId: `rel-${randomUUID().slice(0, 8)}`,
      producerKind: 'relational-model',
      propertyId: first.constraintId,
      sourceLinks: Object.freeze(links),
      initialState: Object.freeze({ modelId: model.modelId, generation: model.generation }),
      actions: Object.freeze(
        first.subgraphFacts.map((f, idx) =>
          Object.freeze({
            stepIndex: idx,
            op: `fact:${f.kind}`,
            args: Object.freeze({ factId: f.factId, from: f.from, to: f.to }),
          }),
        ),
      ),
      bounds: Object.freeze({ ...model.signatureScopes }),
      environment: Object.freeze({ modelId: model.modelId }),
      oracleSource: 'reviewed-spec',
      expectedBehavior: first.detail,
      failureSignature: `STRUCTURAL:${first.constraintId}`,
      recordedAt: new Date().toISOString(),
    })

    return Object.freeze({
      modelId: model.modelId,
      generation: model.generation,
      status: 'violated',
      boundedWithinScope: true,
      violations: Object.freeze(violations),
      unresolvedEdgeCount: model.unresolvedEdges.length,
      scopeExceededSignatures: Object.freeze(scopeExceededSignatures),
      witness,
      notice: `Detected ${violations.length} structural violation(s) in repository slice "${model.modelId}".`,
    })
  }

  if (scopeExceededSignatures.length > 0 || model.unresolvedEdges.length > 0) {
    return Object.freeze({
      modelId: model.modelId,
      generation: model.generation,
      status: 'inconclusive',
      boundedWithinScope: true,
      violations: Object.freeze([]),
      unresolvedEdgeCount: model.unresolvedEdges.length,
      scopeExceededSignatures: Object.freeze(scopeExceededSignatures),
      notice: `Incomplete structural check: scopeExceeded=[${scopeExceededSignatures.join(', ')}], unresolvedEdges=${model.unresolvedEdges.length}.`,
    })
  }

  return Object.freeze({
    modelId: model.modelId,
    generation: model.generation,
    status: 'satisfied-within-scope',
    boundedWithinScope: true,
    violations: Object.freeze([]),
    unresolvedEdgeCount: 0,
    scopeExceededSignatures: Object.freeze([]),
    notice: `All ${model.constraints.length} structural constraint(s) satisfied within declared signature scopes (not an unrestricted architectural proof).`,
  })
}
