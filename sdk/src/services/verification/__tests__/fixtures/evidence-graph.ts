import { createHash } from 'node:crypto'

import { EVIDENCE_GRAPH_SCHEMA_VERSION } from '@codebuff/common/types/evidence-graph'
import type {
  EvidenceEntityKind,
  EvidenceId,
  EvidenceKind,
  EvidenceRecordData,
  EvidenceRecordInput,
} from '@codebuff/common/types/evidence-graph'
import {
  evidenceHeadDigest,
  evidenceId,
  makeEvidenceGraph,
  makeEvidenceRecord,
} from '@codebuff/common/util/evidence-graph'
import { createEvidenceAuthority } from '../../evidence-authority'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const runtimeKinds = new Set<EvidenceKind>([
  'runtime',
  'example',
  'property-generation',
  'fuzzing',
])
export type FixtureOptions = Readonly<{
  expected?: 'pass' | 'fail'
  observed?: 'pass' | 'fail'
  requiredCases?: readonly string[]
  executions?: readonly string[]
  runtimeCases?: Readonly<Partial<
    Record<keyof NonNullable<EvidenceRecordData<'witness'>['runtime']>['cases'], readonly string[]>
  >>
  failures?: readonly string[]
  complete?: boolean
  seed?: string | number
  noArtifact?: boolean
  revoked?: boolean
  foreignOrigin?: boolean
  cancelled?: boolean
  skippedCases?: readonly string[]
  partialSearch?: boolean
  unresolvedObligation?: boolean
  weakComparison?: boolean
  peerCancelled?: boolean
  namespace?: string
}>

function primitive<K extends EvidenceEntityKind>(
  kind: K,
  data: EvidenceRecordData<K>,
  parents: readonly EvidenceId[] = [],
): EvidenceRecordInput<K> {
  return makeEvidenceRecord({ kind, data, parents })
}

export function createEvidenceFixture(
  evidenceKind: EvidenceKind = 'runtime',
  options: FixtureOptions = {},
) {
  const domain = options.namespace ?? 'fixture'
  const observationsOnly = [
    'observation',
    'preview',
    'reconstruction',
  ].includes(evidenceKind)
  const expected = options.expected ?? 'pass'
  const observed = options.observed ?? expected
  const subject = primitive('subject', {
    projectRoot: '/fixture',
    workspace: domain,
    target: domain,
  })
  const sourceEntry = {
    selector: 'src/fixture.ts',
    sha256: hash(`${domain}-source`),
    byteLength: 12,
    kind: 'source' as const,
  }
  const basis = primitive(
    'basis',
    {
      subjectId: subject.id,
      sourceDigest: hash(`${domain}-basis`),
      dependencyDigest: hash('dependencies'),
      configurationDigest: hash('configuration'),
      environmentDigest: hash('environment'),
      toolDigests: {
        runner: hash('runner'),
        ...(evidenceKind === 'compatibility'
          ? { 'c-consumer': hash('c-consumer') }
          : {}),
      },
      inputManifest: {
        manifestDigest: hash('manifest'),
        entries: [sourceEntry],
      },
    },
    [subject.id],
  )
  const plan = primitive(
    'plan',
    {
      basisId: basis.id,
      operation: 'check',
      selectedChecks: ['suite'],
      budgets: { wallClockMs: 10_000, outputBytes: 4096, maxConcurrency: 1 },
    },
    [basis.id],
  )
  const node = primitive(
    'node',
    {
      planId: plan.id,
      nodeKey: 'runner',
      adapterId: 'runner',
      adapterVersion: '1.0.0',
      toolDigest: hash('runner'),
    },
    [plan.id],
  )
  const attempt = primitive(
    'attempt',
    {
      nodeId: node.id,
      role:
        evidenceKind === 'compatibility'
          ? 'independent-check'
          : observationsOnly
            ? 'observation'
            : 'independent-check',
      invocationDigest: hash('invocation'),
      observedBasisId: basis.id,
      status: 'completed',
    },
    [node.id],
  )
  const consumerNode =
    evidenceKind === 'compatibility'
      ? primitive(
          'node',
          {
            planId: plan.id,
            nodeKey: 'consumer',
            adapterId: 'c-consumer',
            adapterVersion: '1.0.0',
            toolDigest: hash('c-consumer'),
          },
          [plan.id],
        )
      : undefined
  const consumerAttempt =
    evidenceKind === 'compatibility' && consumerNode
      ? primitive(
          'attempt',
          {
            nodeId: consumerNode.id,
            role: 'consumer',
            invocationDigest: hash('consumer-invocation'),
            observedBasisId: basis.id,
            status: 'completed',
          },
          [consumerNode.id],
        )
      : undefined
  const artifactRole =
    evidenceKind === 'bounded-search'
      ? 'counterexample'
      : expected === 'fail' && !observationsOnly
        ? 'diagnostic'
        : observationsOnly
          ? 'observation'
          : evidenceKind === 'compatibility'
            ? 'compiled-artifact'
            : 'report'
  const artifact = primitive(
    'artifact',
    {
      role: artifactRole,
      byteLength: 12,
      sha256: hash('result'),
      ...(observationsOnly
        ? { imported: true }
        : { imported: false, producerAttemptId: attempt.id }),
    },
    [attempt.id],
  )
  const unit = ['kernel-proof', 'discharged-vcs'].includes(evidenceKind)
    ? 'proof-obligation'
    : evidenceKind === 'bounded-search'
      ? 'bounded-state'
      : ['compiler', 'static-analysis'].includes(evidenceKind)
        ? 'file'
        : evidenceKind === 'measurement'
          ? 'experiment'
          : observationsOnly || evidenceKind === 'compatibility'
            ? 'artifact'
            : 'test-case'
  const requestedCases = [
    ...new Set([
      ...(options.requiredCases ?? ['case-1']),
      ...(options.skippedCases ?? []),
    ]),
  ]
  const executed = options.executions
    ? [...options.executions]
    : [
        ...requestedCases.filter(
          (id) => !(options.skippedCases ?? []).includes(id),
        ),
      ]
  const property = primitive(
    'property',
    {
      subjectId: subject.id,
      basisId: basis.id,
      predicate: `Expected outcome for ${evidenceKind}`,
      quantifier: ['kernel-proof', 'discharged-vcs'].includes(evidenceKind)
        ? 'forall-in-scope'
        : evidenceKind === 'bounded-search'
          ? 'bounded'
          : evidenceKind === 'measurement'
            ? 'estimate'
            : observationsOnly
              ? 'narrative'
              : 'forall-in-scope',
      scope: { root: '/fixture', unit, selectors: ['suite'] },
    },
    [subject.id, basis.id],
  )
  const claim = primitive(
    'claim',
    {
      propertyId: property.id,
      required: !observationsOnly,
      expectedVerdict: expected,
      expectedCoverage: {
        unit,
        required: requestedCases,
        excluded: (options.skippedCases ?? []).map((id) => ({
          id,
          reason: 'Documented fixture exclusion',
        })),
      },
      requiredKind: evidenceKind,
      issuer: 'host',
      purposes: observationsOnly ? ['inspect'] : ['verify', 'compare'],
      obligations: options.unresolvedObligation ? [{ id: 'prove-extra' }] : [],
      ...(options.revoked ? { revocation: { state: 'revoked' as const } } : {}),
    },
    [property.id],
  )
  const witnessData: EvidenceRecordData<'witness'> = {
    claimId: claim.id,
    evidenceKind,
    verdict: observed,
    execution: {
      status: options.cancelled ? 'cancelled' : 'completed',
      origin: options.foreignOrigin
        ? 'external-observation'
        : evidenceKind === 'reconstruction'
          ? 'model-assertion'
          : evidenceKind === 'preview'
            ? 'preview'
            : 'native-host',
      expectedBasisId: basis.id,
      observedBasisId: basis.id,
      environmentDigest: hash('environment'),
      replay: {
        recipe: 'command',
        recipeDigest: hash('invocation'),
        ...(['property-generation', 'fuzzing'].includes(evidenceKind)
          ? { seed: options.seed ?? 'fixture-seed' }
          : options.seed === undefined
            ? {}
            : { seed: options.seed }),
      },
    },
    coverage: {
      unit,
      required: requestedCases,
      observed: executed,
      excluded: (options.skippedCases ?? []).map((id) => ({
        id,
        reason: 'Documented fixture exclusion',
      })),
      complete: options.complete ?? true,
      interrupted: false,
      outputTruncated: false,
    },
    attemptIds: [attempt.id],
    artifactIds: options.noArtifact ? [] : [artifact.id],
    ...(runtimeKinds.has(evidenceKind)
      ? {
          runtime: {
            cases: {
              executed,
              skipped: [...(options.skippedCases ?? [])],
              discarded: [],
              failing: [
                ...(options.failures ??
                  (observed === 'fail' && runtimeKinds.has(evidenceKind)
                    ? ['case-1']
                    : [])),
              ],
              ...(options.runtimeCases?.executed && { executed: [...options.runtimeCases.executed] }),
              ...(options.runtimeCases?.skipped && { skipped: [...options.runtimeCases.skipped] }),
              ...(options.runtimeCases?.discarded && { discarded: [...options.runtimeCases.discarded] }),
              ...(options.runtimeCases?.failing && { failing: [...options.runtimeCases.failing] }),
            },
          },
        }
      : {}),
    ...(['kernel-proof', 'discharged-vcs'].includes(evidenceKind)
      ? {
          formal: {
            kernel: 'fixture-kernel',
            kernelDigest: hash('kernel'),
            requiredObligations: options.unresolvedObligation
              ? ['prove-extra']
              : ['prove-core'],
            dischargedObligations: options.unresolvedObligation
              ? []
              : ['prove-core'],
            auditedAxioms: ['constructor-total'],
            solverAssumptions: ['finite-inputs'],
          },
        }
      : {}),
    ...(evidenceKind === 'bounded-search'
      ? {
          search: {
            bounds: { states: 2, depth: 2, breadth: 1 },
            exploredStates: options.partialSearch ? 1 : 2,
            traversal: options.partialSearch ? 'partial' : 'exhaustive',
            hasWitness: observed === 'fail',
            ...(observed === 'fail'
              ? { counterexampleArtifactId: artifact.id }
              : {}),
          },
        }
      : {}),
    ...(evidenceKind === 'compatibility'
      ? {
          compatibility: {
            direction: 'forward',
            sourceFormat: 'rust-staticlib',
            targetFormat: 'c',
            artifactId: artifact.id,
            expectedConsumer: 'c-consumer',
            corpus: ['case-1'],
          },
        }
      : {}),
    ...(['observation', 'preview', 'reconstruction'].includes(evidenceKind)
      ? {
          observation: {
            perspective:
              evidenceKind === 'reconstruction'
                ? 'reconstructed'
                : evidenceKind === 'preview'
                  ? 'proposed'
                  : 'captured',
            missing: [],
          },
        }
      : {}),
  }

  return {
    subject,
    basis,
    plan,
    node,
    consumerNode,
    consumerAttempt,
    attempt,
    artifact,
    property,
    claim,
    witnessData,
  }
}

function primitiveFixtureParts(parts: ReturnType<typeof createEvidenceFixture>) {
  const {
    subject,
    basis,
    plan,
    node,
    consumerNode,
    consumerAttempt,
    attempt,
    artifact,
    property,
    claim,
    witnessData,
  } = parts
  const witness = primitive(
    'witness',
    {
      ...witnessData,
      attemptIds: consumerAttempt
        ? [consumerAttempt.id]
        : witnessData.attemptIds,
    },
    [
      claim.id,
      ...(consumerAttempt ? [consumerAttempt.id] : [attempt.id]),
      artifact.id,
    ],
  )
  const links = [
    {
      relation: 'generated-from' as const,
      from: attempt.id,
      to: artifact.id,
    },
    ...(consumerAttempt
      ? [
          {
            relation: 'actually-consumed' as const,
            from: consumerAttempt.id,
            to: artifact.id,
          },
        ]
      : []),
    { relation: 'evaluated-on' as const, from: claim.id, to: witness.id },
    {
      relation:
        witnessData.verdict === claim.data.expectedVerdict
          ? ('supports' as const)
          : ('contradicts' as const),
      from: witness.id,
      to: claim.id,
    },
  ]
  const records = [
    subject,
    basis,
    plan,
    node,
    ...(consumerNode ? [consumerNode] : []),
    attempt,
    ...(consumerAttempt ? [consumerAttempt] : []),
    artifact,
    property,
    claim,
    witness,
  ]
  return { records, links, claim, witness }
}

export function createUnvalidatedRuntimeFixture(options: FixtureOptions) {
  const { records, links, claim } = primitiveFixtureParts(
    createEvidenceFixture('runtime', options),
  )
  // Let the reducer validate the payload; primitiveFixtureParts has already
  // constructed content IDs and links from the overridden case lists.
  return {
    graph: {
      schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
      records: records.map((record, index) => ({
        ...record,
        schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
        sequence: index + 1,
      })),
      links,
    },
    claimId: claim.id,
  }
}

export function assemblePrimitiveFixture(
  parts: ReturnType<typeof createEvidenceFixture>,
  options: { sign?: boolean } = {},
) {
  const { records, links, claim, witness } = primitiveFixtureParts(parts)
  const unsigned = makeEvidenceGraph({ records, links })
  if (!unsigned.ok) throw new Error(JSON.stringify(unsigned.issues))
  if (options.sign === false)
    return {
      graph: unsigned.graph,
      claimId: claim.id,
      witness,
      authority: undefined,
    }
  const authority = createEvidenceAuthority({
    issuer: 'host',
    secret: new Uint8Array(32).fill(9),
    clock: () => 100,
  })
  const purpose = claim.data.revocation ? 'invalidate' : claim.data.purposes[0]!
  const graph = authority.issue({
    graph: unsigned.graph,
    claimId: claim.id,
    purpose,
    issuedAtMs: 50,
    expiresAtMs: 350,
  })
  return { graph, claimId: claim.id, witness, authority }
}

export function createEvidenceDecisionFixture(
  kind: EvidenceKind = 'runtime',
  options: FixtureOptions = {},
) {
  if (kind === 'measurement') {
    const a = createEvidenceFixture('measurement', options)
    const b = createEvidenceFixture('measurement', {
      ...options,
      namespace: 'baseline',
    })
    const comparison = primitive(
      'comparison',
      {
        claimId: a.claim.id,
        otherClaimId: b.claim.id,
        scopeCompatible: !options.weakComparison,
        outputEquivalent: !options.weakComparison,
        outcome: 'selected',
        reason: 'Identical workload and output meaning',
      },
      [a.claim.id, b.claim.id],
    )
    const signed = createSignedComposite(a, b, comparison, options)
    return signed
  }
  const parts = createEvidenceFixture(kind, options)
  return assemblePrimitiveFixture(parts)
}

function createSignedComposite(
  a: ReturnType<typeof createEvidenceFixture>,
  b: ReturnType<typeof createEvidenceFixture>,
  comparison: ReturnType<typeof primitive<'comparison'>>,
  options: FixtureOptions,
) {
  const witnessA = primitive(
    'witness',
    {
      ...a.witnessData,
      measurement: {
        metric: 'latency',
        unit: 'milliseconds',
        estimate: 20,
        uncertainty: 2,
        sampleCount: 4,
        comparisonId: comparison.id,
        outputEquivalent: !options.weakComparison,
      },
    },
    [a.claim.id, a.attempt.id, a.artifact.id, comparison.id],
  )
  const witnessB = primitive(
    'witness',
    {
      ...b.witnessData,
      execution: {
        ...b.witnessData.execution,
        status: options.peerCancelled ? 'cancelled' : 'completed',
      },
      measurement: {
        metric: 'latency',
        unit: 'milliseconds',
        estimate: 25,
        uncertainty: 3,
        sampleCount: 4,
        comparisonId: comparison.id,
        outputEquivalent: !options.weakComparison,
      },
    },
    [b.claim.id, b.attempt.id, b.artifact.id, comparison.id],
  )
  const records = [
    a.subject,
    a.basis,
    a.plan,
    a.node,
    a.attempt,
    a.artifact,
    a.property,
    {
      ...a.claim,
      data: { ...a.claim.data, resolutionComparisonId: comparison.id },
    },
    b.subject,
    b.basis,
    b.plan,
    b.node,
    b.attempt,
    b.artifact,
    b.property,
    b.claim,
    comparison,
    witnessA,
    witnessB,
  ]
  const links = [
    {
      relation: 'generated-from' as const,
      from: a.attempt.id,
      to: a.artifact.id,
    },
    {
      relation: 'generated-from' as const,
      from: b.attempt.id,
      to: b.artifact.id,
    },
    { relation: 'evaluated-on' as const, from: a.claim.id, to: witnessA.id },
    { relation: 'evaluated-on' as const, from: b.claim.id, to: witnessB.id },
    { relation: 'supports' as const, from: witnessA.id, to: a.claim.id },
    { relation: 'supports' as const, from: witnessB.id, to: b.claim.id },
    { relation: 'selected-over' as const, from: a.claim.id, to: comparison.id },
  ]
  const unsigned = makeEvidenceGraph({ records, links })
  if (!unsigned.ok) throw new Error(JSON.stringify(unsigned.issues))
  const authority = createEvidenceAuthority({
    issuer: 'host',
    secret: new Uint8Array(32).fill(9),
    clock: () => 100,
  })
  const first = authority.issue({
    graph: unsigned.graph,
    claimId: a.claim.id,
    purpose: 'compare',
    issuedAtMs: 50,
    expiresAtMs: 350,
  })
  const graph = authority.issue({
    graph: first,
    claimId: b.claim.id,
    purpose: 'verify',
    issuedAtMs: 50,
    expiresAtMs: 350,
  })
  return {
    graph,
    claimId: a.claim.id,
    witness: witnessA,
    authority,
    comparison,
  }
}
