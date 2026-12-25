import type { PatchProposal } from './patch-proposal'
import type { VerificationDiagnostic, VerificationResult } from './toolchain-verification'

export const INVESTIGATION_SCHEMA_VERSION = 1 as const

export type InvestigationStopReason =
  | 'success'
  | 'no-new-information'
  | 'cancelled'
  | 'budget-exhausted'
  | 'stale-basis'
  | 'missing-authority'
  | 'unavailable-oracle'
  | 'baseline-not-reproduced'

export type InvestigationTerminalStatus =
  | 'succeeded'
  | 'rejected-by-user'
  | 'live-validation-failed'
  | 'review-rejected'
  | 'abstained'
  | 'stopped'

export type InvestigationObjective = Readonly<{
  primary: 'pass-required-checks' | 'minimize-scope' | 'optimize-metric'
  /** Tie-break ordering for eligible survivors (evaluated left-to-right). */
  tieBreakers?: readonly ('lowest-uncertainty' | 'lowest-risk' | 'smallest-diff')[]
  /** If true, equal top candidates produce an explicit tie rather than arbitrary selection. */
  surfaceTies?: boolean
}>

export type InvestigationBudgets = Readonly<{
  maxRounds: number
  maxCandidates: number
  maxDelegations: number
  maxProcesses: number
  wallClockMs: number
  maxTokens?: number
  maxCostUsd?: number
  maxStorageBytes?: number
  repeatConfirmations?: number
}>

export type InvestigationBudgetUsage = Readonly<{
  rounds: number
  candidatesEvaluated: number
  delegations: number
  processes: number
  elapsedMs: number
  tokens: number
  costUsd: number
  storageBytes: number
}>

export type FrozenInvestigationBasis = Readonly<{
  taskId: string
  projectRoot: string
  basisId: string
  manifestHash: string
  requiredChecks: readonly string[]
  protectedOraclePaths: readonly string[]
  authorizedPaths: readonly string[]
  objective: InvestigationObjective
  assumptions: readonly string[]
  baselineFailureSignature?: string
}>

export type HypothesisProposal = Readonly<{
  hypothesisId: string
  parentHypothesisIds?: readonly string[]
  strategySource:
    | 'compiler-constraint'
    | 'witness'
    | 'affected-consumer'
    | 'recalled-strategy'
    | 'scripted'
  rationale: string
  predictedObservation: string
  diagnosticIds: readonly string[]
  proposal: PatchProposal
  /** Optional model/delegation accounting for this proposal. */
  tokensUsed?: number
  costUsd?: number
  /** Optional risk/uncertainty metadata (0..1, lower is better). */
  riskScore?: number
  uncertaintyScore?: number
}>

export type InvestigationAttemptRecord = Readonly<{
  attemptId: string
  round: number
  hypothesisId: string
  parentHypothesisIds: readonly string[]
  rationale: string
  predictedObservation: string
  canonicalPostimageHash: string
  basisId: string
  comparisonRevision: number
  status:
    | 'passed'
    | 'failed-cheap'
    | 'failed-expensive'
    | 'rejected-validation'
    | 'rejected-oracle-tamper'
    | 'rejected-flaky'
    | 'refused'
    | 'deduplicated'
    | 'stale-revision'
  /** When deduplicated, points to the canonical attempt that ran for the same postimage. */
  duplicateOfAttemptId?: string
  deduplicatedRationales?: readonly string[]
  changedBytes: number
  riskScore: number
  uncertaintyScore: number
  failurePredicate?: string
  newDiagnostics: readonly VerificationDiagnostic[]
  cheapResult?: VerificationResult
  expensiveResult?: VerificationResult
  passedConfirmations: number
  failedConfirmations: number
  flakyDisagreement: boolean
  rejectedReason?: string
}>

export type FailureGroup = Readonly<{
  predicate: string
  attemptIds: readonly string[]
  newDiagnostics: readonly VerificationDiagnostic[]
  summary: string
}>

export type InvestigationSelection = Readonly<{
  status: 'selected' | 'tie' | 'abstained' | 'none'
  comparisonRevision: number
  winnerAttemptId?: string
  tiedAttemptIds: readonly string[]
  rankedAttemptIds: readonly string[]
  reason: string
  limitations: readonly string[]
}>

export type InvestigationTerminalEvent = Readonly<{
  schemaVersion: typeof INVESTIGATION_SCHEMA_VERSION
  eventId: string
  taskId: string
  basisId: string
  status: InvestigationTerminalStatus
  stopReason: InvestigationStopReason
  comparisonRevision: number
  selectedAttemptId?: string
  rejectedAttemptIds: readonly string[]
  liveValidationPassed?: boolean
  independentReviewApproved?: boolean
  budgetUsage: InvestigationBudgetUsage
  assumptions: readonly string[]
  limitations: readonly string[]
  recordedAt: string
}>

export type InvestigationSnapshot = Readonly<{
  schemaVersion: typeof INVESTIGATION_SCHEMA_VERSION
  investigationId: string
  basis: FrozenInvestigationBasis
  budgets: InvestigationBudgets
  usage: InvestigationBudgetUsage
  comparisonRevision: number
  baselineReproduced: boolean
  baselineResult?: VerificationResult
  unknownPremises: readonly string[]
  attempts: readonly InvestigationAttemptRecord[]
  failureGroups: readonly FailureGroup[]
  selection: InvestigationSelection
  stopReason: InvestigationStopReason
  terminalEvent?: InvestigationTerminalEvent
  updatedAt: string
}>
