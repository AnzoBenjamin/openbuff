import { createHash } from 'node:crypto'

import {
  EVIDENCE_GRAPH_SCHEMA_VERSION,
  evidenceGraphSchema,
  evidenceRecordSchema,
  type AuthorityVerifier,
  type EvidenceCoverage,
  type EvidenceEntityKind,
  type EvidenceGraph,
  type EvidenceGraphIssue,
  type EvidenceGraphParseResult,
  type EvidenceId,
  type EvidenceLink,
  type EvidenceLinkKind,
  type EvidenceRecord,
  type EvidenceRecordData,
  type EvidenceRecordInput,
  type EvidenceRecordOf,
  type LiveReceiptData,
} from '@codebuff/common/types/evidence-graph'

export type CanonicalEvidenceRecord<K extends EvidenceEntityKind> = Omit<
  EvidenceRecordOf<K>,
  'sequence'
>
type Draft<K extends EvidenceEntityKind> = Readonly<{
  data: EvidenceRecordData<K>
  parents?: readonly EvidenceId[]
  causalParents?: readonly EvidenceId[]
}>
type GraphContext = {
  graph: EvidenceGraph
  index: ReadonlyMap<string, EvidenceRecord>
}

const pairKinds: Record<
  EvidenceLinkKind,
  readonly [EvidenceEntityKind, EvidenceEntityKind]
> = {
  'generated-from': ['attempt', 'artifact'],
  'actually-consumed': ['attempt', 'artifact'],
  'evaluated-on': ['claim', 'witness'],
  supports: ['witness', 'claim'],
  contradicts: ['witness', 'claim'],
  'reduced-from': ['witness', 'artifact'],
  'replayed-as': ['witness', 'attempt'],
  'selected-over': ['claim', 'comparison'],
  'applied-as': ['decision', 'live-receipt'],
  'validated-by': ['witness', 'live-receipt'],
  'invalidated-by': ['claim', 'live-receipt'],
}
const linkUniqueness = (link: EvidenceLink) =>
  `${link.relation}\0${link.from}\0${link.to}`
const sortedIds = (ids: readonly EvidenceId[]) => [...ids].sort()
const sameIds = (left: readonly EvidenceId[], right: readonly EvidenceId[]) =>
  left.length === right.length &&
  left.every((value, index) => value === right[index])
export const sameTextSet = (
  left: readonly string[],
  right: readonly string[],
) => sameIds(left as EvidenceId[], right as EvidenceId[])
const sameSet = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((entry) => right.includes(entry))
const issue = (issues: EvidenceGraphIssue[], code: string, detail: string) => {
  if (issues.length < 32) issues.push({ code, detail })
}

/** Deterministic JSON only: no prototypes, functions, BigInts, cycles or undefined values. */
export function canonicalEvidenceJson(value: unknown): string {
  const parents = new Set<object>()
  const visit = (item: unknown, depth: number): string => {
    if (depth > 64) throw new Error('Evidence JSON is nested too deeply.')
    if (item === null || typeof item === 'string' || typeof item === 'boolean')
      return JSON.stringify(item)
    if (typeof item === 'number') {
      if (!Number.isFinite(item))
        throw new Error('Evidence numbers must be finite.')
      return JSON.stringify(item)
    }
    if (Array.isArray(item)) {
      if (parents.has(item)) throw new Error('Evidence JSON contains a cycle.')
      parents.add(item)
      const encoded = `[${item.map((entry) => visit(entry, depth + 1)).join(',')}]`
      parents.delete(item)
      return encoded
    }
    if (item && typeof item === 'object') {
      const prototype = Object.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error('Evidence JSON must contain plain JSON values only.')
      }
      const object = item as Record<string, unknown>
      if (parents.has(object))
        throw new Error('Evidence JSON contains a cycle.')
      parents.add(object)
      const encoded = `{${Object.keys(object)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${visit(object[key], depth + 1)}`)
        .join(',')}}`
      parents.delete(object)
      return encoded
    }
    throw new Error(`Evidence JSON contains unsupported ${typeof item} values.`)
  }
  return visit(value, 0)
}

function digest(value: unknown): string {
  return createHash('sha256')
    .update(canonicalEvidenceJson(value), 'utf8')
    .digest('hex')
}
function normalizedAuthorityBindings<K extends EvidenceEntityKind>(
  kind: K,
  data: EvidenceRecordData<K>,
): EvidenceRecordData<K> {
  if (kind !== 'claim' && kind !== 'witness') return data
  const semantic = data as EvidenceRecordData<K> & {
    receiptId?: EvidenceId<'live-receipt'>
    revocation?: { state: 'revoked' | 'superseded' }
    resolutionComparisonId?: EvidenceId<'comparison'>
  }
  const {
    receiptId: _receiptId,
    revocation,
    resolutionComparisonId: _resolutionComparisonId,
    ...rest
  } = semantic
  return {
    ...rest,
    ...(revocation ? { revocation: { state: revocation.state } } : {}),
  } as unknown as EvidenceRecordData<K>
}

export function evidenceId<K extends EvidenceEntityKind>(
  kind: K,
  data: EvidenceRecordData<K>,
): EvidenceId<K> {
  return `${kind}:${digest({
    schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
    kind,
    data: normalizedAuthorityBindings(kind, data),
  })}` as EvidenceId<K>
}
export function makeEvidenceRecord<K extends EvidenceEntityKind>({
  kind,
  data,
  parents,
  causalParents,
}: Draft<K> & { kind: K }): EvidenceRecordInput<K> {
  if (parents && causalParents)
    throw new Error('Use one causal-parent field per evidence record.')
  const lineage = causalParents ?? parents ?? []
  return Object.freeze({
    kind,
    id: evidenceId(kind, data),
    data,
    causalParents: Object.freeze(sortedIds(lineage)),
  }) as EvidenceRecordInput<K>
}
export function makeEvidenceGraph(input: {
  records: readonly EvidenceRecordInput[]
  links?: readonly EvidenceLink[]
}): EvidenceGraphParseResult {
  return parseEvidenceGraph({
    schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
    records: input.records.map((entry, index) => ({
      schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
      kind: entry.kind,
      id: evidenceId(entry.kind, entry.data as never),
      sequence: index + 1,
      causalParents: entry.causalParents,
      data: entry.data,
    })),
    links: input.links ?? [],
  })
}

/** The signed evidence head includes claim state, but not dependent receipts or decisions. */
export function evidenceHeadDigest(graph: EvidenceGraph): string {
  return digest({
    schemaVersion: EVIDENCE_GRAPH_SCHEMA_VERSION,
    records: graph.records
      .filter(
        (record) =>
          record.kind !== 'live-receipt' && record.kind !== 'decision',
      )
      .map((record) => ({
        ...record,
        data: normalizedAuthorityBindings(record.kind, record.data as never),
      })),
    links: graph.links
      .filter(
        (link) =>
          link.relation !== 'validated-by' &&
          link.relation !== 'invalidated-by' &&
          link.relation !== 'applied-as',
      )
      .sort((left, right) =>
        linkUniqueness(left).localeCompare(linkUniqueness(right)),
      ),
  })
}
export function evidenceReceiptSignatureMaterial(
  receipt: LiveReceiptData,
): string {
  const { value: _signature, ...signature } = receipt.signature
  return canonicalEvidenceJson({ ...receipt, signature })
}
export function verifyEvidenceReceipt(
  receipt: LiveReceiptData,
  verify: AuthorityVerifier,
): boolean {
  try {
    return verify(receipt, evidenceReceiptSignatureMaterial(receipt)) === true
  } catch {
    return false
  }
}

function lookup<K extends EvidenceEntityKind>(
  context: GraphContext,
  kind: K,
  id: string,
): EvidenceRecordOf<K> | undefined {
  const record = context.index.get(id)
  return record?.kind === kind ? (record as EvidenceRecordOf<K>) : undefined
}
function parentLinks(
  context: GraphContext,
  record: EvidenceRecord,
  ids: readonly EvidenceId[],
  relation: string,
  issues: EvidenceGraphIssue[],
) {
  for (const id of ids) {
    if (!record.causalParents.includes(id)) {
      issue(
        issues,
        'missing-causal-parent',
        `${record.kind} ${record.id} does not cite its ${relation} ${id}.`,
      )
    }
  }
}
function linkExists(
  graph: EvidenceGraph,
  relation: EvidenceLinkKind,
  from: string,
  to: string,
) {
  return graph.links.some(
    (link) =>
      link.relation === relation && link.from === from && link.to === to,
  )
}
function hasExecutionArtifact(
  graph: EvidenceGraph,
  attemptId: string,
  artifactId: string,
) {
  return graph.links.some(
    (link) =>
      (link.relation === 'generated-from' ||
        link.relation === 'actually-consumed') &&
      link.from === attemptId &&
      link.to === artifactId,
  )
}
function validCoverage(coverage: EvidenceCoverage): boolean {
  if (coverage.complete && (coverage.interrupted || coverage.outputTruncated))
    return false
  const observed = new Set(coverage.observed)
  const excluded = new Set(coverage.excluded.map((entry) => entry.id))
  if (excluded.size !== coverage.excluded.length) return false
  for (const entry of coverage.observed) {
    if (!coverage.required.includes(entry)) return false
  }
  if (
    !coverage.excluded.every(
      (entry) =>
        coverage.required.includes(entry.id) && entry.reason.length > 0,
    )
  )
    return false
  if (coverage.complete) {
    for (const entry of coverage.required) {
      if (!observed.has(entry) && !excluded.has(entry)) return false
    }
  }
  return true
}

function validateRecord(
  context: GraphContext,
  record: EvidenceRecord,
  issues: EvidenceGraphIssue[],
) {
  const { graph } = context
  for (const parent of record.causalParents) {
    const ancestor = context.index.get(parent)
    if (!ancestor)
      issue(
        issues,
        'unknown-causal-parent',
        `${record.id} references missing parent ${parent}.`,
      )
    else if (ancestor.sequence >= record.sequence) {
      issue(
        issues,
        'derivation-cycle',
        `${record.id} does not follow its parent ${parent}.`,
      )
    }
  }
  const data = record.data as Record<string, unknown>
  for (const [field, kind] of [
    ['subjectId', 'subject'],
    ['basisId', 'basis'],
    ['expectedBasisId', 'basis'],
    ['observedBasisId', 'basis'],
    ['planId', 'plan'],
    ['nodeId', 'node'],
    ['propertyId', 'property'],
    ['claimId', 'claim'],
    ['otherClaimId', 'claim'],
    ['resolutionComparisonId', 'comparison'],
    ['artifactId', 'artifact'],
    ['counterexampleArtifactId', 'artifact'],
    ['comparisonId', 'comparison'],
    ['producerAttemptId', 'attempt'],
    ['dischargedBy', 'claim'],
  ] as const) {
    const value = data[field]
    if (
      typeof value === 'string' &&
      !lookup(context, kind as EvidenceEntityKind, value)
    ) {
      issue(
        issues,
        'missing-link',
        `${record.kind} references missing or wrong-kind ${field}: ${value}.`,
      )
    }
  }
  for (const [field, kind] of [
    ['attemptIds', 'attempt'],
    ['artifactIds', 'artifact'],
  ] as const) {
    for (const id of (data[field] as readonly string[] | undefined) ?? []) {
      if (!lookup(context, kind, id))
        issue(
          issues,
          'missing-link',
          `${record.kind} references missing ${kind}: ${id}.`,
        )
    }
  }
  if (record.kind === 'basis') {
    const subject = lookup(context, 'subject', record.data.subjectId)
    if (!subject) return
    if (subject)
      parentLinks(context, record, [record.data.subjectId], 'subject', issues)
  } else if (record.kind === 'plan') {
    const basis = lookup(context, 'basis', record.data.basisId)
    if (!basis) return
    parentLinks(context, record, [record.data.basisId], 'basis', issues)
  } else if (record.kind === 'node') {
    const plan = lookup(context, 'plan', record.data.planId)
    const basis = plan && lookup(context, 'basis', plan.data.basisId)
    if (!plan || !basis) return
    parentLinks(context, record, [record.data.planId], 'plan', issues)
    if (
      basis.data.toolDigests[record.data.adapterId] !== record.data.toolDigest
    ) {
      issue(
        issues,
        'foreign-toolchain',
        `${record.id} is not pinned by its declared basis.`,
      )
    }
  } else if (record.kind === 'attempt') {
    const node = lookup(context, 'node', record.data.nodeId)
    if (!node) return
    parentLinks(context, record, [record.data.nodeId], 'node', issues)
    if (
      ['failed', 'cancelled', 'unavailable', 'incomplete'].includes(
        record.data.status,
      ) &&
      record.data.role === 'producer'
    ) {
      // Retained as visible history; generation links cannot promote it into a passing product.
      issue(
        issues,
        'unsuccessful-producer',
        `${record.id} did not successfully complete its producer role.`,
      )
    }
  } else if (record.kind === 'artifact') {
    if (record.data.producerAttemptId) {
      parentLinks(
        context,
        record,
        [record.data.producerAttemptId],
        'producer attempt',
        issues,
      )
      if (
        !linkExists(
          graph,
          'generated-from',
          record.data.producerAttemptId,
          record.id,
        )
      ) {
        issue(
          issues,
          'missing-link',
          `${record.id} lacks its generated-from relationship.`,
        )
      }
    } else if (
      !record.data.imported &&
      (record.data.role === 'observation' || record.data.role === 'report')
    ) {
      issue(
        issues,
        'missing-provenance',
        `${record.id} is neither imported nor attributed to a producer attempt.`,
      )
    }
    if (record.data.imported && record.data.producerAttemptId) {
      issue(
        issues,
        'authority-conflict',
        `${record.id} claims to be both imported and natively produced.`,
      )
    }
  } else if (record.kind === 'property') {
    const subject = lookup(context, 'subject', record.data.subjectId)
    const basis = lookup(context, 'basis', record.data.basisId)
    if (!subject || !basis) return
    parentLinks(
      context,
      record,
      [record.data.subjectId, record.data.basisId],
      'subject or basis',
      issues,
    )
    if (basis.data.subjectId !== subject.id || subject.data.projectRoot !== record.data.scope.root) {
      issue(
        issues,
        'foreign-scope',
        `${record.id}'s root is not the cited subject root.`,
      )
    }
  } else if (record.kind === 'claim') {
    const property = lookup(context, 'property', record.data.propertyId)
    if (!property) return
    parentLinks(
      context,
      record,
      [
        record.data.propertyId,
        ...record.data.obligations.flatMap((entry) =>
          entry.dischargedBy ? [entry.dischargedBy] : [],
        ),
      ],
      'property or obligation discharger',
      issues,
    )
    if (record.data.expectedCoverage.unit !== property.data.scope.unit) {
      issue(
        issues,
        'scope-mismatch',
        `${record.id} has the wrong coverage unit.`,
      )
    }
  } else if (record.kind === 'witness') {
    const claim = lookup(context, 'claim', record.data.claimId)
    const property = claim && lookup(context, 'property', claim.data.propertyId)
    if (!claim || !property) return
    parentLinks(context, record, [record.data.claimId], 'claim', issues)
    const supported = record.data.verdict === claim.data.expectedVerdict
    const expectedRelation = supported ? 'supports' : 'contradicts'
    if (!linkExists(graph, expectedRelation, record.id, claim.id)) {
      issue(
        issues,
        'unsupported-verdict',
        `${record.id} lacks the correct ${expectedRelation} link.`,
      )
    }
    if (
      linkExists(
        graph,
        supported ? 'contradicts' : 'supports',
        record.id,
        claim.id,
      )
    ) {
      issue(
        issues,
        'authority-conflict',
        `${record.id} has an inconsistent verdict link.`,
      )
    }
    if (record.data.evidenceKind !== claim.data.requiredKind) {
      issue(
        issues,
        'wrong-kind-promotion',
        `${record.id} cannot establish the claim's required kind.`,
      )
    }
    if (!linkExists(graph, 'evaluated-on', claim.id, record.id)) {
      issue(
        issues,
        'missing-evaluation-link',
        `${record.id} lacks evaluated-on from its claim.`,
      )
    }
    if (
      !sameTextSet(
        record.data.coverage.required,
        claim.data.expectedCoverage.required,
      )
    ) {
      issue(
        issues,
        'incomplete-scope',
        `${record.id} has a different required corpus.`,
      )
    }
    if (!validCoverage(record.data.coverage)) {
      issue(
        issues,
        'incomplete-coverage',
        `${record.id} has incomplete or unresolved coverage.`,
      )
    }
    for (const attemptId of record.data.attemptIds) {
      const attempt = lookup(context, 'attempt', attemptId)
      if (!attempt) continue
      parentLinks(context, record, [attemptId], 'attempt', issues)
      const node = lookup(context, 'node', attempt.data.nodeId)
      const plan = node && lookup(context, 'plan', node.data.planId)
      const basis = plan && lookup(context, 'basis', plan.data.basisId)
      if (
        attempt.data.observedBasisId !== property.data.basisId ||
        plan?.data.basisId !== property.data.basisId
      ) {
        issue(
          issues,
          'stale-observation',
          `${record.id} was not evaluated on the exact declared basis.`,
        )
      }
      if (
        !basis ||
        basis.data.environmentDigest !== record.data.execution.environmentDigest
      ) {
        issue(
          issues,
          'foreign-environment',
          `${record.id} has an environment not pinned by the basis.`,
        )
      }
      if (
        record.data.artifactIds.length === 0 ||
        !record.data.artifactIds.some((artifactId) =>
          hasExecutionArtifact(graph, attemptId, artifactId),
        )
      ) {
        issue(
          issues,
          'missing-execution-evidence',
          `${record.id} has no generated or actually consumed artifact from an evaluated attempt.`,
        )
      }
    }
    if (record.data.execution.expectedBasisId !== property.data.basisId ||
        record.data.execution.observedBasisId !== property.data.basisId) {
      issue(issues, 'stale-observation', `${record.id} does not identify the claim's exact basis.`)
    }
    const linkedArtifacts = new Set(record.data.artifactIds.filter((artifactId) =>
      record.data.attemptIds.some((attemptId) => hasExecutionArtifact(graph, attemptId, artifactId)),
    ))
    if (record.data.attemptIds.length && linkedArtifacts.size !== record.data.artifactIds.length) {
      issue(issues, 'missing-execution-evidence', `${record.id} cites artifacts not linked to any evaluated attempt.`)
    }
    if (record.data.receiptId !== claim.data.receiptId) {
      issue(
        issues,
        'authority-mismatch',
        `${record.id} does not bind the claim's exact receipt.`,
      )
    }
    if (record.data.compatibility) {
      const compatibility = record.data.compatibility
      if (!record.data.artifactIds.includes(compatibility.artifactId)) {
        issue(
          issues,
          'foreign-artifact',
          `${record.id} cites a compatibility artifact outside its witness.`,
        )
      }
      if (
        !record.data.attemptIds.some(
          (attemptId) =>
            lookup(context, 'attempt', attemptId)?.data.role === 'consumer' &&
            linkExists(
              graph,
              'actually-consumed',
              attemptId,
              compatibility.artifactId,
            ),
        )
      ) {
        issue(
          issues,
          'unconsumed-artifact',
          `${record.id} has no actual-consumed edge to its consumer.`,
        )
      }
    }
    if (record.data.runtime) {
      const cases = record.data.runtime.cases
      const coverageObserved = new Set(record.data.coverage.observed)
      const executed = new Set(cases.executed)
      const skipped = new Set(cases.skipped)
      if (
        coverageObserved.size !== executed.size ||
        cases.executed.some((id) => !coverageObserved.has(id))
      ) {
        issue(
          issues,
          'runtime-coverage-mismatch',
          `${record.id} must observe exactly the cases that executed.`,
        )
      }
      const declared = (values: readonly string[]) =>
        values.every((value) => record.data.coverage.required.includes(value))
      if (
        !declared(cases.executed) ||
        !declared(cases.skipped) ||
        !declared(cases.discarded) ||
        !declared(cases.failing)
      ) {
        issue(
          issues,
          'unknown-case',
          `${record.id} reports a case outside its declared corpus.`,
        )
      }
      if (!cases.failing.every((id) => cases.executed.includes(id))) {
        issue(
          issues,
          'unobserved-failure',
          `${record.id} counts a failure that was never executed.`,
        )
      }
      const exclusions = new Set(
        record.data.coverage.excluded.map((entry) => entry.id),
      )
      if (exclusions.size !== record.data.coverage.excluded.length) {
        issue(
          issues,
          'duplicate-exclusion',
          `${record.id} repeats an exclusion.`,
        )
      }
      if (!cases.skipped.every((id) => exclusions.has(id))) {
        issue(
          issues,
          'unjustified-skip',
          `${record.id} contains a skip without an explicit scoped exclusion.`,
        )
      }
      if (
        cases.skipped.some((id) => executed.has(id)) ||
        cases.discarded.some((id) => executed.has(id) || skipped.has(id))
      ) {
        issue(
          issues,
          'duplicate-case-classification',
          `${record.id} classifies a case as more than one of executed, skipped or discarded.`,
        )
      }
      if (
        cases.failing.length > 0 &&
        record.data.verdict === 'pass' &&
        claim.data.expectedVerdict === 'pass'
      ) {
        issue(
          issues,
          'contradictory-verdict',
          `${record.id} contains failures but reports a healthy suite.`,
        )
      }
      if (
        claim.data.expectedVerdict === 'fail' &&
        cases.failing.length === 0 &&
        record.data.verdict === 'fail'
      ) {
        issue(
          issues,
          'missing-counterexample',
          `${record.id} claims a failure without a named failing case.`,
        )
      }
    }
    if (record.data.formal) {
      const formal = record.data.formal
      if (
        formal.dischargedObligations.some(
          (id) => !formal.requiredObligations.includes(id),
        )
      ) {
        issue(
          issues,
          'unrelated-discharge',
          `${record.id} discharges an obligation outside its proof scope.`,
        )
      }
      if (
        !formal.requiredObligations.every((id) =>
          formal.dischargedObligations.includes(id),
        )
      ) {
        issue(
          issues,
          'unresolved-obligation',
          `${record.id} has undischarged required proof obligations.`,
        )
      }
    }
    if (record.data.search) {
      const search = record.data.search
      const complete =
        search.traversal === 'exhaustive' &&
        search.exploredStates === search.bounds.states &&
        search.bounds.states > 0 &&
        !record.data.coverage.interrupted
      if (
        search.traversal !== 'sampled' &&
        search.exploredStates > search.bounds.states
      ) {
        issue(
          issues,
          'invalid-bound',
          `${record.id} explores beyond its finite bound.`,
        )
      }
      if (!complete && claim.data.expectedVerdict === 'pass') {
        issue(
          issues,
          'incomplete-search',
          `${record.id} cannot certify absence within this finite model.`,
        )
      }
      if (search.hasWitness && !search.counterexampleArtifactId) {
        issue(
          issues,
          'missing-witness',
          `${record.id} has no counterexample artifact.`,
        )
      }
      if (
        search.hasWitness &&
        !record.data.artifactIds.includes(search.counterexampleArtifactId!)
      ) {
        issue(
          issues,
          'foreign-witness',
          `${record.id} does not bind its counterexample artifact.`,
        )
      }
    }
    const owned = [
      record.data.runtime && 'runtime',
      record.data.formal && 'formal',
      record.data.search && 'search',
      record.data.compatibility && 'compatibility',
      record.data.measurement && 'measurement',
      record.data.observation && 'observation',
    ].filter((entry): entry is string => Boolean(entry))
    const detailsKind =
      record.data.evidenceKind === 'runtime' ||
      record.data.evidenceKind === 'example' ||
      record.data.evidenceKind === 'property-generation' ||
      record.data.evidenceKind === 'fuzzing'
        ? 'runtime'
        : record.data.evidenceKind
    if (
      record.data.evidenceKind === 'observation' ||
      record.data.evidenceKind === 'preview' ||
      record.data.evidenceKind === 'reconstruction'
    ) {
      if (!record.data.observation || owned.length !== 1)
        issue(
          issues,
          'wrong-kind-details',
          `${record.id} mixes observation and runtime details.`,
        )
    } else if (
      record.data.evidenceKind === 'compiler' ||
      record.data.evidenceKind === 'static-analysis'
    ) {
      if (owned.length !== 0)
        issue(
          issues,
          'wrong-kind-details',
          `${record.id} mixes static and runtime-specific details.`,
        )
    } else if (
      owned.length !== 1 ||
      !owned[0] ||
      owned[0] !==
        detailsKind
          .replace('discharged-vcs', 'formal')
          .replace('kernel-proof', 'formal')
          .replace('bounded-search', 'search')
    ) {
      issue(
        issues,
        'wrong-kind-details',
        `${record.id} supplies details for the wrong evidence kind.`,
      )
    }
  } else if (record.kind === 'live-receipt') {
    const claim = lookup(context, 'claim', record.data.claimId)
    if (!claim) return
    parentLinks(context, record, [record.data.claimId], 'claim', issues)
    if (record.data.evidenceHeadDigest !== evidenceHeadDigest(graph)) {
      issue(
        issues,
        'stale-receipt',
        `${record.id} covers a different evidence graph.`,
      )
    }
    if (
      record.data.issuer !== claim.data.issuer ||
      record.data.signature.keyId !== record.data.issuer ||
      record.data.expiresAtMs <= record.data.issuedAtMs
    ) {
      issue(
        issues,
        'invalid-authority',
        `${record.id} has inconsistent issuer or temporal bounds.`,
      )
    }
    if (record.data.purpose === 'invalidate') {
      if (claim.data.revocation?.receiptId !== record.id) {
        issue(
          issues,
          'unbound-invalidation',
          `${record.id} is not the claim's declared invalidation receipt.`,
        )
      }
      if (!linkExists(graph, 'invalidated-by', claim.id, record.id)) {
        issue(
          issues,
          'missing-link',
          `${record.id} is missing its invalidated-by edge.`,
        )
      }
    } else if (claim.data.receiptId !== record.id) {
      issue(
        issues,
        'unbound-authority',
        `${record.id} is not linked to its claimed authority.`,
      )
    }
    for (const witness of graph.records.filter(
      (entry): entry is EvidenceRecordOf<'witness'> =>
        entry.kind === 'witness' &&
        entry.data.claimId === claim.id &&
        entry.data.receiptId === record.id,
    )) {
      if (!linkExists(graph, 'validated-by', witness.id, record.id)) {
        issue(
          issues,
          'missing-authority-link',
          `${record.id} is not linked to ${witness.id}.`,
        )
      }
    }
  } else if (record.kind === 'comparison') {
    parentLinks(
      context,
      record,
      [record.data.claimId, record.data.otherClaimId],
      'comparison claim',
      issues,
    )
    const claim = lookup(context, 'claim', record.data.claimId)
    const other = lookup(context, 'claim', record.data.otherClaimId)
    if (!claim || !other) return
    if (
      claim.data.propertyId !== other.data.propertyId &&
      record.data.scopeCompatible
    ) {
      const left = lookup(context, 'property', claim.data.propertyId)
      const right = lookup(context, 'property', other.data.propertyId)
      if (
        !left ||
        !right ||
        left.data.predicate !== right.data.predicate ||
        left.data.quantifier !== right.data.quantifier ||
        left.data.scope.root !== right.data.scope.root ||
        left.data.scope.unit !== right.data.scope.unit ||
        !sameTextSet(left.data.scope.selectors, right.data.scope.selectors)
      ) {
        issue(
          issues,
          'incompatible-comparison',
          `${record.id} compares unrelated properties as if they shared scope.`,
        )
      }
    }
  }
}

function canonicalObject<T>(value: T): T {
  const seen = new WeakSet<object>()
  const freeze = (item: unknown): void => {
    if (!item || typeof item !== 'object') return
    const current = item as object
    if (seen.has(current)) return
    seen.add(current)
    for (const nested of Object.values(current)) freeze(nested)
    Object.freeze(current)
  }
  freeze(value)
  return value
}

export function parseEvidenceGraph(input: unknown): EvidenceGraphParseResult {
  const structural = evidenceGraphSchema.safeParse(input)
  if (!structural.success) {
    return {
      ok: false,
      issues: structural.error.issues.slice(0, 32).map((entry) => ({
        code: 'invalid-schema',
        detail: `${entry.path.join('.')}: ${entry.message}`,
      })),
    }
  }
  const graph = canonicalObject(structural.data) as EvidenceGraph
  const issues: EvidenceGraphIssue[] = []
  const index = new Map<string, EvidenceRecord>()
  for (const [offset, record] of graph.records.entries()) {
    if (record.sequence !== offset + 1)
      issue(
        issues,
        'unordered-event',
        `${record.id} does not preserve ordered event sequence.`,
      )
    if (!sameIds(record.causalParents, sortedIds(record.causalParents))) {
      issue(
        issues,
        'noncanonical-parents',
        `${record.id} has unsorted causal parents.`,
      )
    }
    const expectedId = evidenceId(record.kind, record.data as never)
    if (expectedId !== record.id)
      issue(
        issues,
        'invalid-identity',
        `${record.id} does not match its immutable payload.`,
      )
    if (index.has(record.id))
      issue(issues, 'duplicate-entity', `${record.id} occurs more than once.`)
    index.set(record.id, record)
  }
  const links = new Set<string>()
  for (const link of graph.links) {
    const key = linkUniqueness(link)
    if (links.has(key))
      issue(issues, 'duplicate-link', `Duplicate ${link.relation} link.`)
    links.add(key)
    const from = index.get(link.from)
    const to = index.get(link.to)
    if (!from || !to) {
      issue(issues, 'unknown-link', `${link.relation} has an unknown endpoint.`)
      continue
    }
    const expected = pairKinds[link.relation]
    if (from.kind !== expected[0] || to.kind !== expected[1]) {
      issue(
        issues,
        'wrong-link-kind',
        `${link.relation} cannot connect ${from.kind} to ${to.kind}.`,
      )
    }
    if (
      from.sequence >= to.sequence &&
      link.relation !== 'supports' &&
      link.relation !== 'contradicts'
    ) {
      issue(
        issues,
        'derivation-cycle',
        `${link.relation} is not a forward append-only relation.`,
      )
    }
    if (
      link.relation === 'generated-from' &&
      from.kind === 'attempt' &&
      from.data.status !== 'completed'
    ) {
      issue(
        issues,
        'unverified-generation',
        `${link.from} did not successfully produce ${link.to}.`,
      )
    }
    if (
      link.relation === 'selected-over' &&
      from.kind === 'claim' &&
      to.kind === 'comparison' &&
      from.id !== to.data.claimId
    ) {
      issue(
        issues,
        'wrong-selection',
        `${link.from} does not own the compared selection.`,
      )
    }
    if (
      link.relation === 'invalidated-by' &&
      to.kind === 'live-receipt' &&
      to.data.purpose !== 'invalidate'
    ) {
      issue(
        issues,
        'wrong-receipt-purpose',
        `${link.to} is not an invalidation receipt.`,
      )
    }
  }
  const context: GraphContext = { graph, index }
  for (const record of graph.records) validateRecord(context, record, issues)
  return issues.length
    ? { ok: false, issues: Object.freeze(issues.slice()) }
    : { ok: true, graph }
}

/** Exposed side-effect-free validator for every SDK/Base2/JSON/TUI client. */
export function evaluateEvidenceAuthority(
  graph: EvidenceGraph,
  receiptId: EvidenceId<'live-receipt'>,
  verify: AuthorityVerifier,
  evaluatedAtMs: number,
  purpose: 'inspect' | 'verify' | 'compare' | 'invalidate',
  expected: Readonly<{ claimId: EvidenceId<'claim'>; issuer: string }>,
): boolean {
  const receipt = graph.records.find(
    (entry) => entry.kind === 'live-receipt' && entry.id === receiptId,
  )
  if (!receipt || receipt.kind !== 'live-receipt') return false
  return (
    receipt.data.purpose === purpose &&
    receipt.data.claimId === expected.claimId &&
    receipt.data.issuer === expected.issuer &&
    receipt.data.signature.keyId === expected.issuer &&
    evaluatedAtMs >= receipt.data.issuedAtMs &&
    evaluatedAtMs < receipt.data.expiresAtMs &&
    receipt.data.evidenceHeadDigest === evidenceHeadDigest(graph) &&
    verifyEvidenceReceipt(receipt.data, verify)
  )
}
