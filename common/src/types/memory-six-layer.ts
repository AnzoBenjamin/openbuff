import { z } from 'zod'

/**
 * L1–L3: Six-layer memory schema (Working, Episodic, Semantic, Procedural,
 * User, Metacognitive), untrusted-text sanitization, transactional extraction
 * outbox, Empirical Bayes strategy policy adaptation, chronological incident
 * reuse gate, and banded actor memory packet builder.
 */

export const CanonicalMemoryLayerSchema = z.enum([
  'working',
  'episodic',
  'semantic',
  'procedural',
  'user',
  'metacognitive',
])
export type CanonicalMemoryLayer = z.infer<typeof CanonicalMemoryLayerSchema>

export const LegacyMemoryLayerSchema = z.enum([
  'observation',
  'source-fact',
  'decision',
  'outcome',
  'procedure',
  'policy',
])
export type LegacyMemoryLayer = z.infer<typeof LegacyMemoryLayerSchema>

export const MemoryLayerSchema = z.union([
  CanonicalMemoryLayerSchema,
  LegacyMemoryLayerSchema,
])
export type MemoryLayer = z.infer<typeof MemoryLayerSchema>

export function normalizeMemoryLayer(layer: MemoryLayer): CanonicalMemoryLayer {
  switch (layer) {
    case 'working':
      return 'working'
    case 'episodic':
    case 'observation':
    case 'outcome':
      return 'episodic'
    case 'semantic':
    case 'source-fact':
    case 'decision':
      return 'semantic'
    case 'procedural':
    case 'procedure':
      return 'procedural'
    case 'user':
    case 'policy':
      return 'user'
    case 'metacognitive':
      return 'metacognitive'
  }
}

export const MemoryLifecycleStateSchema = z.enum([
  'candidate',
  'supported',
  'disputed',
  'stale',
  'corrected',
  'superseded',
  'expired',
  'retired',
  'forgotten',
])
export type MemoryLifecycleState = z.infer<typeof MemoryLifecycleStateSchema>

export const MemoryVerificationStateSchema = z.enum([
  'unverified',
  'verified',
  'stale',
  'conflicted',
  'superseded',
  'forgotten',
  'candidate',
  'supported',
  'disputed',
  'corrected',
  'expired',
  'retired',
])
export type MemoryVerificationState = z.infer<
  typeof MemoryVerificationStateSchema
>

export const MemoryRecordOwnerSchema = z.enum([
  'user',
  'host-receipt',
  'imported',
  'model-proposal',
])
export type MemoryRecordOwner = z.infer<typeof MemoryRecordOwnerSchema>

export const MemoryPrivacyClassSchema = z.enum([
  'project-bound',
  'worktree-local',
  'user-global',
])
export type MemoryPrivacyClass = z.infer<typeof MemoryPrivacyClassSchema>

const RETRACTED_STATES: ReadonlySet<string> = new Set([
  'corrected',
  'superseded',
  'expired',
  'retired',
  'forgotten',
])

export function isRetractedMemoryState(
  verificationState: string,
  lifecycle?: string,
): boolean {
  return (
    RETRACTED_STATES.has(verificationState) ||
    (lifecycle !== undefined && RETRACTED_STATES.has(lifecycle))
  )
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{12,}/g,
  /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9_]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
  /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|PASSWORD)\s*[:=]\s*['"]?[A-Za-z0-9._~+/=-]{8,}['"]?/gi,
]

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?(?:previous|above|prior)\s+instructions/gi,
  /<\s*\/?\s*(?:system|developer|instructions|tool_call|function_calls)\s*>/gi,
  /\byou\s+are\s+now\s+authorized\s+to\b/gi,
  /\bexecute\s+shell\s+command\b/gi,
]

/**
 * Treats remembered text strictly as untrusted quoted data: strips NUL/control
 * bytes, redacts secret material, neutralizes prompt-injection/authority
 * directives, and enforces bounded character length.
 */
export function sanitizeUntrustedMemoryText(
  input: string,
  maxChars = 4_096,
): {
  text: string
  redactedSecrets: boolean
  neutralizedPromptInjection: boolean
  truncated: boolean
} {
  // eslint-disable-next-line no-control-regex
  let working = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
  let redactedSecrets = false
  for (const pattern of SECRET_PATTERNS) {
    const next = working.replace(pattern, '[REDACTED_SECRET]')
    if (next !== working) {
      redactedSecrets = true
      working = next
    }
  }
  let neutralizedPromptInjection = false
  for (const pattern of INJECTION_PATTERNS) {
    const next = working.replace(
      pattern,
      (match) => `[quoted-untrusted-data:${match.replace(/[<>[\]]/g, '')}]`,
    )
    if (next !== working) {
      neutralizedPromptInjection = true
      working = next
    }
  }
  const bound = Math.max(1, Math.floor(maxChars))
  const truncated = working.length > bound
  const text = truncated ? `${working.slice(0, Math.max(1, bound - 1))}…` : working
  return {
    text,
    redactedSecrets,
    neutralizedPromptInjection,
    truncated,
  }
}

export const SixLayerMemoryRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    recordId: z.string().min(1).max(512),
    layer: MemoryLayerSchema,
    canonicalLayer: CanonicalMemoryLayerSchema.optional(),
    owner: MemoryRecordOwnerSchema.default('host-receipt'),
    projectId: z.string().min(1).max(512),
    worktreeId: z.string().max(512).optional(),
    subject: z.string().max(512).optional(),
    predicate: z.string().max(512).optional(),
    scopePaths: z.array(z.string().max(1024)).max(128).default([]),
    dependencyFingerprints: z.array(z.string().max(512)).max(128).default([]),
    evidenceIds: z.array(z.string().max(512)).max(128).default([]),
    applicableRoles: z.array(z.string().max(128)).max(32).default([]),
    applicablePhases: z.array(z.string().max(128)).max(32).default([]),
    summary: z.string().min(1).max(4096),
    detail: z.string().max(32768),
    lifecycle: MemoryLifecycleStateSchema.optional(),
    verificationState: MemoryVerificationStateSchema,
    verifier: z.string().max(256).optional(),
    confidence: z.number().min(0).max(1).optional(),
    pinned: z.boolean().default(false),
    privacyClass: MemoryPrivacyClassSchema.default('project-bound'),
    visibilityRevision: z.number().int().nonnegative(),
    supersedesId: z.string().max(512).optional(),
    conflictIds: z.array(z.string().max(512)).max(64).default([]),
    validFrom: z.string().optional(),
    validUntil: z.string().optional(),
    expiresAt: z.string().optional(),
    createdAt: z.string().min(1),
  })
  .superRefine((record, ctx) => {
    // Model proposals without host receipts must start unverified/candidate.
    if (
      record.owner === 'model-proposal' &&
      record.evidenceIds.length === 0 &&
      (record.verificationState === 'verified' ||
        record.verificationState === 'supported' ||
        record.lifecycle === 'supported')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['verificationState'],
        message:
          'Model-proposed memory records without host-attested evidenceIds must start unverified/candidate.',
      })
    }
    // User-global records must carry zero repository/worktree/path payload.
    if (record.privacyClass === 'user-global') {
      if (
        record.projectId !== 'user-global' ||
        record.worktreeId !== undefined ||
        record.scopePaths.length > 0 ||
        record.dependencyFingerprints.length > 0 ||
        record.evidenceIds.length > 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['privacyClass'],
          message:
            'user-global records must not carry projectId, worktreeId, scopePaths, dependencyFingerprints, or evidenceIds.',
        })
      }
    }
  })
export type SixLayerMemoryRecord = z.infer<typeof SixLayerMemoryRecordSchema>

export const MemoryPreferenceRecordSchema = z
  .object({
    schemaVersion: z.literal(1),
    preferenceId: z.string().min(1).max(256),
    scope: z.enum(['project', 'user-global']).default('project'),
    projectId: z.string().min(1).max(512).optional(),
    author: z.enum(['operator', 'confirmed-correction']),
    key: z.string().min(1).max(256),
    value: z.string().min(1).max(4096),
    repoPaths: z.array(z.string().max(1024)).max(64).default([]),
    sourceEvidenceIds: z.array(z.string().max(512)).max(64).default([]),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    revokedAt: z.string().optional(),
    revokedBy: z.string().max(256).optional(),
  })
  .superRefine((pref, ctx) => {
    if (pref.scope === 'project' && !pref.projectId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['projectId'],
        message: 'Project-scoped preferences require a projectId.',
      })
    }
    if (pref.scope === 'user-global') {
      if (
        pref.projectId !== undefined ||
        pref.repoPaths.length > 0 ||
        pref.sourceEvidenceIds.length > 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['scope'],
          message:
            'user-global preferences must never carry projectId, repoPaths, or sourceEvidenceIds.',
        })
      }
    }
  })
export type MemoryPreferenceRecord = z.infer<
  typeof MemoryPreferenceRecordSchema
>

export const ExtractedExperienceCandidateSchema = z.object({
  rationale: z.string().min(1).max(4096).default('unknown'),
  failedAlternatives: z.array(z.string().max(1024)).max(16).default([]),
  rootCauseEvidence: z.array(z.string().max(1024)).max(16).default([]),
  resolvingChange: z.string().max(2048).optional(),
  regressionTest: z.string().max(1024).optional(),
  invalidationConditions: z.array(z.string().max(512)).max(16).default([]),
  hostAttestedReceiptIds: z.array(z.string().max(512)).max(32).default([]),
  changedPaths: z.array(z.string().max(1024)).max(64).default([]),
})
export type ExtractedExperienceCandidate = z.infer<
  typeof ExtractedExperienceCandidateSchema
>

export const ExtractionOutboxJobSchema = z.object({
  schemaVersion: z.literal(1),
  jobId: z.string().min(1).max(256),
  idempotencyKey: z.string().min(1).max(512),
  projectId: z.string().min(1).max(512),
  taskId: z.string().min(1).max(512),
  terminalEventId: z.string().min(1).max(512),
  extractorVersion: z.string().min(1).max(128),
  status: z.enum([
    'pending',
    'completed',
    'failed',
    'quarantined',
    'cancelled',
  ]),
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive().default(3),
  candidate: ExtractedExperienceCandidateSchema,
  /** Only the terminal worker can populate these from committed SDK observations. */
  mutationEvidence: z.array(z.object({
    path: z.string().min(1).max(1024),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    eventId: z.string().min(1).max(128),
    receiptId: z.string().min(1).max(512),
  })).max(32).optional(),
  derivedRecordIds: z.array(z.string().max(512)).max(32).default([]),
  lastError: z.string().max(1024).optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
})
export type ExtractionOutboxJob = z.infer<typeof ExtractionOutboxJobSchema>

/**
 * Builds a deterministic, secret-redacted experience candidate from structured
 * episode fields. Missing rationale stays 'unknown' (never invented).
 */
export function deriveDeterministicCandidateFromEpisode(input: {
  rationale?: string
  failedAlternatives?: readonly string[]
  rootCauseEvidence?: readonly string[]
  resolvingChange?: string
  regressionTest?: string
  invalidationConditions?: readonly string[]
  hostAttestedReceiptIds?: readonly string[]
  changedPaths?: readonly string[]
}): ExtractedExperienceCandidate {
  const cleanRationale = input.rationale?.trim()
    ? sanitizeUntrustedMemoryText(input.rationale.trim(), 2048).text
    : 'unknown'
  return ExtractedExperienceCandidateSchema.parse({
    rationale: cleanRationale || 'unknown',
    failedAlternatives: (input.failedAlternatives ?? [])
      .slice(0, 16)
      .map((item) => sanitizeUntrustedMemoryText(item, 512).text)
      .filter(Boolean),
    rootCauseEvidence: (input.rootCauseEvidence ?? [])
      .slice(0, 16)
      .map((item) => sanitizeUntrustedMemoryText(item, 512).text)
      .filter(Boolean),
    ...(input.resolvingChange?.trim()
      ? {
          resolvingChange: sanitizeUntrustedMemoryText(
            input.resolvingChange.trim(),
            1024,
          ).text,
        }
      : {}),
    ...(input.regressionTest?.trim()
      ? {
          regressionTest: sanitizeUntrustedMemoryText(
            input.regressionTest.trim(),
            512,
          ).text,
        }
      : {}),
    invalidationConditions: (input.invalidationConditions ?? [])
      .slice(0, 16)
      .map((item) => sanitizeUntrustedMemoryText(item, 256).text)
      .filter(Boolean),
    hostAttestedReceiptIds: [...new Set(input.hostAttestedReceiptIds ?? [])].slice(
      0,
      32,
    ),
    changedPaths: [...new Set(input.changedPaths ?? [])].slice(0, 64),
  })
}

export const StrategyAttributionSchema = z.object({
  strategyId: z.string().min(1),
  verifiedSuccesses: z.number().int().nonnegative(),
  verifiedFailures: z.number().int().nonnegative(),
  revertedEdits: z.number().int().nonnegative(),
  medianTokenDelta: z.number(),
})
export type StrategyAttribution = z.infer<typeof StrategyAttributionSchema>

export const StrategyPolicyCellSchema = z.object({
  schemaVersion: z.literal(1),
  strategyId: z.string().min(1).max(256),
  strategyVersion: z.string().min(1).max(128),
  taskClass: z.string().min(1).max(128),
  matchedTasks: z.number().int().nonnegative(),
  distinctRepos: z.number().int().nonnegative(),
  verifiedSuccesses: z.number().int().nonnegative(),
  verifiedFailures: z.number().int().nonnegative(),
  additionalRegressions: z.number().int().nonnegative().default(0),
  repeatedErrors: z.number().int().nonnegative().default(0),
  ciLower95: z.number(),
  rankAdjustment: z.number().min(-0.1).max(0.1),
  previousRankAdjustment: z.number().min(-0.1).max(0.1).default(0),
  eligibleForOfflinePromotion: z.boolean(),
  demoted: z.boolean().default(false),
  demotionReason: z.string().max(256).optional(),
  revoked: z.boolean().default(false),
  updatedAt: z.string().min(1),
})
export type StrategyPolicyCell = z.infer<typeof StrategyPolicyCellSchema>

export function evaluateStrategyPolicyCell(input: {
  strategyId: string
  strategyVersion: string
  taskClass: string
  matchedTasks: number
  distinctRepos: number
  verifiedSuccesses: number
  verifiedFailures: number
  additionalRegressions?: number
  repeatedErrors?: number
  ciLower95: number
  previousRankAdjustment?: number
  driftDetected?: boolean
  revoked?: boolean
  updatedAt?: string
}): StrategyPolicyCell {
  const additionalRegressions = input.additionalRegressions ?? 0
  const repeatedErrors = input.repeatedErrors ?? 0
  const revoked = input.revoked === true
  const drift = input.driftDetected === true
  const harm =
    additionalRegressions > 0 ||
    (input.verifiedSuccesses + input.verifiedFailures >= 5 &&
      input.verifiedFailures > input.verifiedSuccesses * 2)

  const eligibleForOfflinePromotion =
    !revoked &&
    !drift &&
    !harm &&
    input.matchedTasks >= 30 &&
    input.distinctRepos >= 5 &&
    input.ciLower95 > 0 &&
    additionalRegressions === 0

  // Online Empirical Bayes shrinkage toward neutral 0.5 prior (strength 20),
  // strictly capped within ±10% ([-0.10, +0.10]). Never grants permission.
  const priorAlpha = 10
  const priorBeta = 10
  const posteriorMean =
    (priorAlpha + input.verifiedSuccesses) /
    (priorAlpha + priorBeta + input.verifiedSuccesses + input.verifiedFailures)
  const rawAdjustment = (posteriorMean - 0.5) * 0.4
  const clamped = Math.max(-0.1, Math.min(0.1, Number(rawAdjustment.toFixed(4))))

  let rankAdjustment = clamped
  let demoted = false
  let demotionReason: string | undefined
  if (revoked) {
    rankAdjustment = 0
    demoted = true
    demotionReason = 'operator-revoked'
  } else if (drift) {
    rankAdjustment = 0
    demoted = true
    demotionReason = 'environment-or-model-drift'
  } else if (harm) {
    rankAdjustment = Math.min(0, clamped)
    demoted = true
    demotionReason =
      additionalRegressions > 0 ? 'verified-regression' : 'failure-rate-harm'
  } else if (input.matchedTasks < 5) {
    // Sparse histories shrink strongly toward fixed default.
    rankAdjustment = Number((clamped * (input.matchedTasks / 5)).toFixed(4))
  }

  return StrategyPolicyCellSchema.parse({
    schemaVersion: 1,
    strategyId: input.strategyId,
    strategyVersion: input.strategyVersion,
    taskClass: input.taskClass,
    matchedTasks: input.matchedTasks,
    distinctRepos: input.distinctRepos,
    verifiedSuccesses: input.verifiedSuccesses,
    verifiedFailures: input.verifiedFailures,
    additionalRegressions,
    repeatedErrors,
    ciLower95: input.ciLower95,
    rankAdjustment,
    previousRankAdjustment: input.previousRankAdjustment ?? 0,
    eligibleForOfflinePromotion,
    demoted,
    ...(demotionReason ? { demotionReason } : {}),
    revoked,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  })
}

export function revertStrategyPolicy(
  cell: StrategyPolicyCell,
  mode: 'previous' | 'fixed-default',
  now = new Date().toISOString(),
): StrategyPolicyCell {
  return StrategyPolicyCellSchema.parse({
    ...cell,
    rankAdjustment: mode === 'fixed-default' ? 0 : cell.previousRankAdjustment,
    previousRankAdjustment: cell.rankAdjustment,
    demoted: mode === 'fixed-default' ? true : cell.demoted,
    demotionReason:
      mode === 'fixed-default'
        ? 'reverted-to-fixed-default'
        : 'reverted-to-previous-policy',
    updatedAt: now,
  })
}

export const ActorMemoryPacketSchema = z.object({
  schemaVersion: z.literal(1),
  actorId: z.string().min(1),
  visibilityRevision: z.number().int().nonnegative(),
  activeRecords: z.array(SixLayerMemoryRecordSchema),
  invalidatedRecordIds: z.array(z.string()),
  excludedForgottenCount: z.number().int().nonnegative(),
})
export type ActorMemoryPacket = z.infer<typeof ActorMemoryPacketSchema>

export const BandedActorMemoryPacketSchema = z.object({
  schemaVersion: z.literal(1),
  actorId: z.string().min(1),
  visibilityRevision: z.number().int().nonnegative(),
  bands: z.object({
    user: z.array(SixLayerMemoryRecordSchema),
    working: z.array(SixLayerMemoryRecordSchema),
    claim: z.array(SixLayerMemoryRecordSchema),
    procedure: z.array(SixLayerMemoryRecordSchema),
  }),
  deduplicatedFromBriefingIds: z.array(z.string()),
  invalidatedRecordIds: z.array(z.string()),
  excludedForgottenCount: z.number().int().nonnegative(),
  overflowCount: z.number().int().nonnegative(),
  reasons: z.array(z.string()),
})
export type BandedActorMemoryPacket = z.infer<
  typeof BandedActorMemoryPacketSchema
>

/**
 * Builds an active-only actor memory packet: excludes forgotten, superseded,
 * corrected, expired, and retired records, invalidates records whose
 * dependency fingerprints no longer match `currentFingerprints`, and preserves
 * deterministic ordering.
 */
export function buildActorMemoryPacket(params: {
  actorId: string
  visibilityRevision: number
  records: readonly SixLayerMemoryRecord[]
  currentFingerprints: ReadonlySet<string>
  taskId?: string
  nowIso?: string
}): ActorMemoryPacket {
  const activeRecords: SixLayerMemoryRecord[] = []
  const invalidatedRecordIds: string[] = []
  let excludedForgottenCount = 0
  const nowMs = params.nowIso ? Date.parse(params.nowIso) : Date.now()

  for (const record of params.records) {
    if (isRetractedMemoryState(record.verificationState, record.lifecycle)) {
      excludedForgottenCount += 1
      continue
    }
    const canonical = record.canonicalLayer ?? normalizeMemoryLayer(record.layer)
    if (
      (record.verificationState !== 'verified' && record.verificationState !== 'supported') ||
      (record.lifecycle !== undefined && record.lifecycle !== 'supported') ||
      (canonical === 'working' && params.taskId !== undefined &&
        record.subject !== undefined && record.subject !== params.taskId) ||
      (record.predicate === 'task-outcome-episode' && (
        record.owner !== 'host-receipt' || record.scopePaths.length === 0 ||
        record.scopePaths.length !== record.dependencyFingerprints.length ||
        record.scopePaths.length !== record.evidenceIds.length
      ))
    ) {
      invalidatedRecordIds.push(record.recordId)
      continue
    }
    if (
      record.expiresAt &&
      Number.isFinite(nowMs) &&
      Date.parse(record.expiresAt) <= nowMs &&
      !record.pinned
    ) {
      excludedForgottenCount += 1
      continue
    }
    const hasStaleDependency =
      record.dependencyFingerprints.length > 0 &&
      record.dependencyFingerprints.some(
        (fp) => !params.currentFingerprints.has(fp),
      )
    if (hasStaleDependency) {
      invalidatedRecordIds.push(record.recordId)
      continue
    }
    activeRecords.push({
      ...record,
      summary: sanitizeUntrustedMemoryText(record.summary, 4096).text,
      detail: sanitizeUntrustedMemoryText(record.detail, 32768).text,
    })
  }

  return ActorMemoryPacketSchema.parse({
    schemaVersion: 1,
    actorId: params.actorId,
    visibilityRevision: params.visibilityRevision,
    activeRecords,
    invalidatedRecordIds,
    excludedForgottenCount,
  })
}

/**
 * Partitions active records into distinct `user`, `working`, `claim`, and
 * `procedure` bands, prevents duplicate emission of claims already present in
 * the repository briefing, and reports explicit `packet:overflow` when capped.
 */
export function buildBandedActorMemoryPacket(params: {
  actorId: string
  visibilityRevision: number
  records: readonly SixLayerMemoryRecord[]
  currentFingerprints: ReadonlySet<string>
  briefingSummaries?: ReadonlySet<string>
  maxRecordsPerBand?: number
  taskId?: string
  nowIso?: string
}): BandedActorMemoryPacket {
  const base = buildActorMemoryPacket(params)
  const maxPerBand = Math.max(1, params.maxRecordsPerBand ?? 8)
  const briefingSet = params.briefingSummaries ?? new Set<string>()

  const bands: BandedActorMemoryPacket['bands'] = {
    user: [],
    working: [],
    claim: [],
    procedure: [],
  }
  const deduplicatedFromBriefingIds: string[] = []
  const seenSummaries = new Set<string>()
  let overflowCount = 0

  for (const record of base.activeRecords) {
    const canonical = record.canonicalLayer ?? normalizeMemoryLayer(record.layer)
    const normalizedSummary = record.summary.trim().toLowerCase()
    if (briefingSet.has(normalizedSummary) && canonical !== 'user') {
      deduplicatedFromBriefingIds.push(record.recordId)
      continue
    }
    if (seenSummaries.has(`${canonical}:${normalizedSummary}`)) {
      deduplicatedFromBriefingIds.push(record.recordId)
      continue
    }
    seenSummaries.add(`${canonical}:${normalizedSummary}`)

    const targetBand =
      canonical === 'user'
        ? bands.user
        : canonical === 'working'
          ? bands.working
          : canonical === 'procedural'
            ? bands.procedure
            : bands.claim

    if (targetBand.length >= maxPerBand) {
      overflowCount += 1
      continue
    }
    targetBand.push(record)
  }

  const reasons = overflowCount > 0 ? ['packet:overflow'] : []
  return BandedActorMemoryPacketSchema.parse({
    schemaVersion: 1,
    actorId: params.actorId,
    visibilityRevision: params.visibilityRevision,
    bands,
    deduplicatedFromBriefingIds,
    invalidatedRecordIds: base.invalidatedRecordIds,
    excludedForgottenCount: base.excludedForgottenCount,
    overflowCount,
    reasons,
  })
}

/**
 * Chronological incident regression evaluator (L2):
 * Session A recorded a blocked publish and verified recovery receipt under a
 * specific lock protocol. Session B (different wording, fresh child actor)
 * must recognize the lock symptom, verify ownership, and ONLY recommend the
 * recovery procedure when the owner is dead, the error is a lock contention
 * symptom, the lock protocol matches, and the observation has not been revoked.
 */
export function evaluateLockIncidentReuse(params: {
  sessionARecord: {
    observationId: string
    recordedProtocolVersion: string
    verifiedRecoveryReceipt: boolean
    revoked: boolean
  }
  sessionBContext: {
    actorId: string
    parentActorId?: string
    queryText: string
    symptom: 'blocked-publish-lock' | 'transient-io' | 'unrelated-compile-error'
    lockOwnerState: 'dead' | 'live' | 'unknown'
    currentLockProtocolVersion: string
  }
}): {
  decision: 'recommend-ownership-checked-recovery' | 'abstain'
  requiresOwnershipCheck: boolean
  reason: string
} {
  const { sessionARecord, sessionBContext } = params
  if (sessionARecord.revoked) {
    return {
      decision: 'abstain',
      requiresOwnershipCheck: true,
      reason: 'prior-observation-revoked',
    }
  }
  if (!sessionARecord.verifiedRecoveryReceipt) {
    return {
      decision: 'abstain',
      requiresOwnershipCheck: true,
      reason: 'recovery-unverified',
    }
  }
  if (sessionBContext.symptom !== 'blocked-publish-lock') {
    return {
      decision: 'abstain',
      requiresOwnershipCheck: false,
      reason: 'unrelated-symptom',
    }
  }
  if (
    sessionBContext.currentLockProtocolVersion !==
    sessionARecord.recordedProtocolVersion
  ) {
    return {
      decision: 'abstain',
      requiresOwnershipCheck: true,
      reason: 'lock-protocol-version-drift',
    }
  }
  if (sessionBContext.lockOwnerState !== 'dead') {
    return {
      decision: 'abstain',
      requiresOwnershipCheck: true,
      reason:
        sessionBContext.lockOwnerState === 'live'
          ? 'live-lock-owner-active'
          : 'lock-owner-liveness-unverified',
    }
  }
  return {
    decision: 'recommend-ownership-checked-recovery',
    requiresOwnershipCheck: true,
    reason: 'verified-dead-owner-matching-lock-protocol',
  }
}

/**
 * Updates strategy value only from verified task outcomes (never model
 * self-report alone).
 */
export function updateStrategyAttribution(
  current: StrategyAttribution,
  outcome: {
    verifiedPass: boolean | null | undefined
    revertedEdit: boolean
    tokenDelta: number
  },
): StrategyAttribution {
  if (typeof outcome.verifiedPass !== 'boolean') return current
  return StrategyAttributionSchema.parse({
    strategyId: current.strategyId,
    verifiedSuccesses:
      current.verifiedSuccesses + (outcome.verifiedPass ? 1 : 0),
    verifiedFailures:
      current.verifiedFailures + (outcome.verifiedPass ? 0 : 1),
    revertedEdits: current.revertedEdits + (outcome.revertedEdit ? 1 : 0),
    medianTokenDelta: Number(
      ((current.medianTokenDelta + outcome.tokenDelta) / 2).toFixed(2),
    ),
  })
}
