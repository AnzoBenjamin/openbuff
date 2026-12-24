import type { InvestigationTerminalEvent } from './verification-investigation'

export const VERIFICATION_LEARNING_SCHEMA_VERSION = 1 as const

export type VerificationRelationScope = 'scratch' | 'live'

export type VerificationRelationKind =
  | 'produces-artifact'
  | 'consumes-contract'
  | 'emits-diagnostic'
  | 'executes-case'
  | 'witnesses-failure'
  | 'proposes-candidate'
  | 'settled-outcome'

export type VerificationRelationEdge = Readonly<{
  edgeId: string
  worktreeScope: string
  relationScope: VerificationRelationScope
  sourceKind: 'source' | 'symbol' | 'contract' | 'test'
  sourceId: string
  targetKind: 'artifact' | 'diagnostic' | 'case' | 'witness' | 'candidate' | 'outcome' | 'consumer'
  targetId: string
  relation: VerificationRelationKind
  generationId: string
  dependencyHashes: Readonly<Record<string, string>>
  policyHash: string
  revoked: boolean
  invalidatedReason?: string
  recordedAtMs: number
}>

export type VerificationEpisodeCategory =
  | 'borrow-conflict'
  | 'consumer-break'
  | 'optimization'
  | 'formal-counterexample'
  | 'migration'
  | 'concurrency'
  | 'general'

export type VerificationLearningEpisode = Readonly<{
  schemaVersion: typeof VERIFICATION_LEARNING_SCHEMA_VERSION
  episodeId: string
  worktreeScope: string
  taskId: string
  terminalEventId: string
  extractorVersion: string
  category: VerificationEpisodeCategory
  status: InvestigationTerminalEvent['status']
  /** Only true when live validation + independent review passed with host-attested evidence. */
  promoted: boolean
  /** Redacted, concise strategy summary; inferred explanations stay marked unverified. */
  strategySummary: string
  inferredExplanationUnverified: boolean
  failedAlternatives: readonly string[]
  rootCauseCodes: readonly string[]
  conditions: readonly string[]
  dependencyHashes: Readonly<Record<string, string>>
  liveReceiptId?: string
  reviewApproved?: boolean
  uncertainty: number
  costUsd: number
  pinned: boolean
  forgotten: boolean
  revoked: boolean
  supersededByEpisodeId?: string
  contradictsEpisodeIds: readonly string[]
  recordedAtMs: number
  expiresAtMs?: number
}>

export type VerificationOutboxEntry = Readonly<{
  outboxKey: string
  taskId: string
  terminalEventId: string
  extractorVersion: string
  worktreeScope: string
  status: 'pending' | 'delivered' | 'failed'
  deliveryAttempts: number
  lastError?: string
  createdAtMs: number
  deliveredAtMs?: number
}>

export type VerificationPlanningPacket = Readonly<{
  schemaVersion: typeof VERIFICATION_LEARNING_SCHEMA_VERSION
  actor: string
  worktreeScope: string
  generationId: string
  mode: 'indexed' | 'degraded'
  coverageComplete: boolean
  verifiedSelectors: readonly string[]
  staleSelectorsNeedingReread: readonly string[]
  impactedTests: readonly string[]
  knownConsumers: readonly string[]
  recalledStrategies: readonly Readonly<{
    episodeId: string
    category: VerificationEpisodeCategory
    strategySummary: string
    confidence: number
    promoted: boolean
    conditions: readonly string[]
  }>[]
  /** True when memory was disabled, sparse, stale, conflicting, or revoked -> use fixed defaults. */
  abstainedFromMemory: boolean
  abstentionReasons: readonly string[]
  /** Recall can prioritize hypotheses within budget; it never satisfies a check or grants permission. */
  advisoryOnly: true
  truncationCount: number
}>
