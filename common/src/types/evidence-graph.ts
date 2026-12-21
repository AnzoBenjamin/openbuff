import { z } from 'zod'

export const EVIDENCE_GRAPH_SCHEMA_VERSION = 1
export const CLAIM_POLICY_VERSION = 1 as const

export const evidenceEntityKinds = [
  'subject',
  'basis',
  'plan',
  'node',
  'attempt',
  'artifact',
  'property',
  'claim',
  'witness',
  'comparison',
  'decision',
  'live-receipt',
] as const
export const evidenceLinkKinds = [
  'generated-from',
  'actually-consumed',
  'evaluated-on',
  'supports',
  'contradicts',
  'reduced-from',
  'replayed-as',
  'selected-over',
  'applied-as',
  'validated-by',
  'invalidated-by',
] as const
export const evidenceKinds = [
  'compiler',
  'static-analysis',
  'runtime',
  'example',
  'property-generation',
  'fuzzing',
  'kernel-proof',
  'discharged-vcs',
  'bounded-search',
  'compatibility',
  'measurement',
  'observation',
  'preview',
  'reconstruction',
] as const

export type EvidenceEntityKind = (typeof evidenceEntityKinds)[number]
export type EvidenceLinkKind = (typeof evidenceLinkKinds)[number]
export type EvidenceKind = (typeof evidenceKinds)[number]
export type EvidenceId<K extends EvidenceEntityKind = EvidenceEntityKind> =
  string & { readonly __evidenceKind: K }
export type EvidencePurpose = 'inspect' | 'verify' | 'compare'
export type ExecutionStatus =
  | 'completed'
  | 'completed-with-findings'
  | 'partial'
  | 'skipped'
  | 'unavailable'
  | 'cancelled'
  | 'failed'
export type PropertyVerdict = 'pass' | 'fail' | 'unknown'
export type EvidenceOrigin =
  'native-host' | 'external-observation' | 'model-assertion' | 'preview'
export type ClaimScopeUnit =
  | 'file'
  | 'directory'
  | 'package'
  | 'test-case'
  | 'proof-obligation'
  | 'bounded-state'
  | 'artifact'
  | 'experiment'

const sha = z.string().regex(/^[a-f0-9]{64}$/)
const text = z.string().trim().min(1).max(4096)
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,191}$/)
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const positive = integer.min(1)
const count = (maximum: number) => integer.max(maximum)
const id = <K extends EvidenceEntityKind>(kind: K) =>
  z.custom<EvidenceId<K>>(
    (value) =>
      typeof value === 'string' &&
      new RegExp(`^${kind}:[a-f0-9]{64}$`).test(value),
  )
const anyId = z.custom<EvidenceId>(
  (value) =>
    typeof value === 'string' &&
    /^(?:subject|basis|plan|node|attempt|artifact|property|claim|witness|comparison|decision|live-receipt):[a-f0-9]{64}$/.test(
      value,
    ),
)
const uniqueList = <T extends z.ZodTypeAny>(item: T, maximum = 4096) =>
  z
    .array(item)
    .max(maximum)
    .refine(
      (values) => new Set(values).size === values.length,
      'IDs must be unique',
    )
const object = <T extends z.ZodRawShape>(shape: T) =>
  z.object(shape).strict().readonly()
const kindRecord = <K extends EvidenceEntityKind, T extends z.ZodTypeAny>(
  kind: K,
  data: T,
) =>
  object({
    schemaVersion: z.literal(EVIDENCE_GRAPH_SCHEMA_VERSION),
    kind: z.literal(kind),
    id: id(kind),
    sequence: positive,
    causalParents: uniqueList(anyId, 64),
    data,
  })

const evidenceScopeUnitSchema = z.enum([
  'file',
  'directory',
  'package',
  'test-case',
  'proof-obligation',
  'bounded-state',
  'artifact',
  'experiment',
])
export const evidenceScopeSchema = object({
  root: text,
  unit: evidenceScopeUnitSchema,
  selectors: uniqueList(text, 8192),
})
export const evidenceCoverageSchema = object({
  unit: evidenceScopeUnitSchema,
  required: uniqueList(text, 8192),
  observed: uniqueList(text, 8192),
  excluded: z.array(object({ id: text, reason: text })).max(8192),
  complete: z.boolean(),
  interrupted: z.boolean(),
  outputTruncated: z.boolean(),
})
export type EvidenceScope = z.infer<typeof evidenceScopeSchema>
export type EvidenceCoverage = z.infer<typeof evidenceCoverageSchema>

export type EvidenceRecord = z.infer<typeof evidenceRecordSchema>
export type EvidenceRecordOf<K extends EvidenceEntityKind> = Extract<
  EvidenceRecord,
  { kind: K }
>
export type EvidenceRecordData<K extends EvidenceEntityKind> =
  EvidenceRecordOf<K>['data']
export type EvidenceRecordInput<
  K extends EvidenceEntityKind = EvidenceEntityKind,
> = Readonly<{
  id: EvidenceId<K>
  kind: K
  data: EvidenceRecordData<K>
  causalParents: readonly EvidenceId[]
}>

const subject = kindRecord(
  'subject',
  object({
    projectRoot: text,
    workspace: identifier,
    target: text,
  }),
)
const basis = kindRecord(
  'basis',
  object({
    subjectId: id('subject'),
    sourceDigest: sha,
    dependencyDigest: sha,
    configurationDigest: sha,
    environmentDigest: sha,
    toolDigests: z
      .record(z.string().regex(/^[a-z][a-z0-9._:-]{0,191}$/), sha)
      .readonly(),
    /** Exact input manifest, including selected config/tests/generated inputs. */
    inputManifest: object({
      manifestDigest: sha,
      entries: uniqueList(
        object({
          selector: text,
          sha256: sha,
          byteLength: integer,
          kind: z.enum([
            'source',
            'config',
            'spec',
            'lockfile',
            'generated',
            'dependency',
          ]),
        }),
        8192,
      ),
    }),
  }),
)
const plan = kindRecord(
  'plan',
  object({
    basisId: id('basis'),
    operation: z.enum([
      'check',
      'compare',
      'rank-candidates',
      'inspect-artifact',
    ]),
    selectedChecks: uniqueList(text, 256),
    budgets: object({
      wallClockMs: positive,
      outputBytes: positive,
      maxConcurrency: positive,
    }),
  }),
)
const node = kindRecord(
  'node',
  object({
    planId: id('plan'),
    nodeKey: identifier,
    adapterId: identifier,
    adapterVersion: text,
    toolDigest: sha,
  }),
)
const attempt = kindRecord(
  'attempt',
  object({
    nodeId: id('node'),
    role: z.enum(['producer', 'consumer', 'independent-check', 'observation']),
    invocationDigest: sha,
    observedBasisId: id('basis'),
    status: z.enum([
      'completed',
      'failed',
      'cancelled',
      'incomplete',
      'unavailable',
      'skipped',
    ]),
  }),
)
const artifact = kindRecord(
  'artifact',
  object({
    role: z.enum([
      'diagnostic',
      'report',
      'compiled-artifact',
      'counterexample',
      'measurement',
      'trace',
      'proof',
      'observation',
    ]),
    byteLength: integer,
    sha256: sha,
    producerAttemptId: id('attempt').optional(),
    imported: z.boolean(),
  }),
)
const property = kindRecord(
  'property',
  object({
    subjectId: id('subject'),
    basisId: id('basis'),
    predicate: text,
    quantifier: z.enum([
      'forall-in-scope',
      'exists',
      'bounded',
      'estimate',
      'narrative',
    ]),
    scope: evidenceScopeSchema,
  }),
)
const claim = kindRecord(
  'claim',
  object({
    propertyId: id('property'),
    required: z.boolean(),
    expectedVerdict: z.enum(['pass', 'fail']),
    expectedCoverage: object({
      unit: evidenceScopeUnitSchema,
      required: uniqueList(text, 8192),
      excluded: z.array(object({ id: text, reason: text })).max(8192),
    }),
    requiredKind: z.enum(evidenceKinds),
    issuer: identifier,
    purposes: uniqueList(z.enum(['inspect', 'verify', 'compare']), 3),
    receiptId: id('live-receipt').optional(),
    obligations: z
      .array(object({ id: identifier, dischargedBy: id('claim').optional() }))
      .max(256),
    revocation: object({
      state: z.enum(['revoked', 'superseded']),
      receiptId: id('live-receipt').optional(),
    }).optional(),
    resolutionComparisonId: id('comparison').optional(),
  }),
)
const execution = object({
  status: z.enum([
    'completed',
    'completed-with-findings',
    'partial',
    'skipped',
    'unavailable',
    'cancelled',
    'failed',
  ]),
  origin: z.enum([
    'native-host',
    'external-observation',
    'model-assertion',
    'preview',
  ]),
  expectedBasisId: id('basis'),
  observedBasisId: id('basis'),
  environmentDigest: sha,
  replay: object({
    recipe: z.enum([
      'command',
      'loader',
      'sandbox',
      'proof',
      'artifact-analysis',
    ]),
    recipeDigest: sha,
    seed: z.union([z.string().max(256), integer]).optional(),
  }),
})
const runtime = object({
  cases: object({
    executed: uniqueList(text, 8192),
    skipped: uniqueList(text, 8192),
    discarded: uniqueList(text, 8192),
    failing: uniqueList(text, 8192),
  }),
})
const formal = object({
  kernel: identifier,
  kernelDigest: sha,
  requiredObligations: uniqueList(text, 256),
  dischargedObligations: uniqueList(text, 256),
  auditedAxioms: uniqueList(text, 256),
  solverAssumptions: uniqueList(text, 256),
})
const search = object({
  bounds: object({ states: positive, depth: integer, breadth: positive }),
  exploredStates: integer,
  traversal: z.enum(['exhaustive', 'sampled', 'partial']),
  hasWitness: z.boolean(),
  counterexampleArtifactId: id('artifact').optional(),
})
const compatibility = object({
  direction: z.enum(['forward', 'backward', 'bidirectional']),
  sourceFormat: text,
  targetFormat: text,
  artifactId: id('artifact'),
  expectedConsumer: text,
  corpus: uniqueList(text, 8192),
})
const measurement = object({
  metric: text,
  unit: text,
  estimate: z.number().finite(),
  uncertainty: z.number().finite().nonnegative(),
  sampleCount: positive,
  comparisonId: id('comparison'),
  outputEquivalent: z.boolean(),
})
const observation = object({
  perspective: z.enum(['captured', 'proposed', 'reconstructed']),
  missing: uniqueList(text, 256),
})
const witness = kindRecord(
  'witness',
  object({
    claimId: id('claim'),
    evidenceKind: z.enum(evidenceKinds),
    verdict: z.enum(['pass', 'fail', 'unknown']),
    execution,
    coverage: evidenceCoverageSchema,
    attemptIds: uniqueList(id('attempt'), 256),
    artifactIds: uniqueList(id('artifact'), 256),
    receiptId: id('live-receipt').optional(),
    runtime: runtime.optional(),
    formal: formal.optional(),
    search: search.optional(),
    compatibility: compatibility.optional(),
    measurement: measurement.optional(),
    observation: observation.optional(),
  }),
)
const comparison = kindRecord(
  'comparison',
  object({
    claimId: id('claim'),
    otherClaimId: id('claim'),
    scopeCompatible: z.boolean(),
    outputEquivalent: z.boolean(),
    outcome: z.enum(['selected', 'other', 'equivalent', 'incompatible']),
    reason: text,
  }),
)
const liveReceipt = kindRecord(
  'live-receipt',
  object({
    claimId: id('claim'),
    evidenceHeadDigest: sha,
    issuer: identifier,
    purpose: z.enum(['inspect', 'verify', 'compare', 'invalidate']),
    issuedAtMs: integer,
    expiresAtMs: integer,
    signature: object({
      algorithm: z.literal('hmac-sha256'),
      keyId: identifier,
      value: sha,
    }),
  }),
)
const decision = kindRecord(
  'decision',
  object({
    claimId: id('claim'),
    purpose: z.enum(['inspect', 'verify', 'compare']),
    eligibility: z.enum([
      'admissible',
      'inconclusive',
      'ineligible',
      'observed',
    ]),
    propertyVerdict: z.enum(['pass', 'fail', 'inconclusive']),
    executionStatus: z.enum([
      'completed',
      'completed-with-findings',
      'partial',
      'skipped',
      'unavailable',
      'cancelled',
      'failed',
    ]),
    evidenceKind: z.enum(evidenceKinds),
    policyVersion: z.literal(CLAIM_POLICY_VERSION),
    evaluatedAtMs: integer,
    reasons: uniqueList(text, 64),
    witnessIds: uniqueList(id('witness'), 256),
    receiptIds: uniqueList(id('live-receipt'), 64),
    evidenceTrail: uniqueList(anyId, 8192),
  }),
)

export const evidenceRecordSchema = z.discriminatedUnion('kind', [
  subject,
  basis,
  plan,
  node,
  attempt,
  artifact,
  property,
  claim,
  witness,
  comparison,
  decision,
  liveReceipt,
])
export const evidenceLinkSchema = object({
  relation: z.enum(evidenceLinkKinds),
  from: anyId,
  to: anyId,
})
export type EvidenceLink = z.infer<typeof evidenceLinkSchema>
export const evidenceGraphSchema = object({
  schemaVersion: z.literal(EVIDENCE_GRAPH_SCHEMA_VERSION),
  records: z.array(evidenceRecordSchema).min(1).max(4096),
  links: z.array(evidenceLinkSchema).max(32768),
})
export type EvidenceGraph = z.infer<typeof evidenceGraphSchema>
export type LiveReceiptData = EvidenceRecordOf<'live-receipt'>['data']
export type AuthorityVerifier = (
  receipt: LiveReceiptData,
  signatureMaterial: string,
) => boolean

export type ClaimDecisionInput = Readonly<{
  graph: unknown
  claimId: EvidenceId<'claim'>
  purpose: EvidencePurpose
  evaluatedAtMs: number
  /** Host-observed live basis. Omission is for isolated historical reducer use, not authorization. */
  currentBasisIds?: readonly EvidenceId<'basis'>[]
  authority?: AuthorityVerifier
}>

export type EvidenceGraphIssue = Readonly<{ code: string; detail: string }>
export type EvidenceGraphParseResult =
  | { ok: true; graph: EvidenceGraph }
  | { ok: false; issues: readonly EvidenceGraphIssue[] }
