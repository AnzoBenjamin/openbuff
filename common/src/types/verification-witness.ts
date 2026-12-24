export const VERIFICATION_WITNESS_SCHEMA_VERSION = 1 as const

export type WitnessProducerKind =
  | 'recorded-input'
  | 'property-search'
  | 'temporal-model'
  | 'relational-model'
  | 'concurrency-schedule'
  | 'formal-solver'
  | 'differential'

export type WitnessOracleSource =
  | 'original-requirement'
  | 'independent-reference'
  | 'reviewed-spec'
  | 'candidate-output' // Explicitly rejected by TV-32 (self-fulfilling oracle)

export type WitnessAction = Readonly<{
  stepIndex: number
  op: string
  args: Readonly<Record<string, unknown>>
  /** Optional prerequisite step indices that must remain if this step is kept during reduction. */
  dependsOnSteps?: readonly number[]
}>

export type WitnessSourceLink = Readonly<{
  file: string
  line?: number
  symbol?: string
  traceArtifactId?: string
}>

export type PortableWitness = Readonly<{
  schemaVersion: typeof VERIFICATION_WITNESS_SCHEMA_VERSION
  witnessId: string
  producerKind: WitnessProducerKind
  propertyId: string
  sourceLinks: readonly WitnessSourceLink[]
  initialState: Readonly<Record<string, unknown>>
  inputBytesBase64?: string
  actions: readonly WitnessAction[]
  seed?: number | string
  bounds: Readonly<Record<string, number | string>>
  environment: Readonly<Record<string, string>>
  oracleSource: WitnessOracleSource
  expectedBehavior: string
  failureSignature: string
  recordedAt: string
}>

export type WitnessReductionReport = Readonly<{
  originalActionCount: number
  reducedActionCount: number
  attemptsUsed: number
  maxAttempts: number
  preservedFailureSignature: boolean
  reducedWitness: PortableWitness
  /** Note: reduction is budgeted/local — never claims global minimality. */
  note: string
}>

export type WitnessReplayStatus =
  | 'reproduced'
  | 'not-reproduced'
  | 'different-failure'
  | 'model-only'
  | 'unrelated-exception'
  | 'timeout'
  | 'unstable'
  | 'invalid-oracle'

export type WitnessReplayResult = Readonly<{
  status: WitnessReplayStatus
  observedSignature?: string
  detail: string
  attempts: number
  consistentAcrossRepeats: boolean
}>

export type FrozenRegressionTest = Readonly<{
  schemaVersion: typeof VERIFICATION_WITNESS_SCHEMA_VERSION
  regressionId: string
  witnessId: string
  propertyId: string
  language: 'typescript' | 'python' | 'rust'
  testName: string
  testFilePath: string
  testContent: string
  testContentSha256: string
  /** Source links back to the original counterexample trace. */
  sourceLinks: readonly WitnessSourceLink[]
  frozenOutsideCandidateWriteScope: true
  baselineRedVerified: boolean
  repairGreenVerified?: boolean
  faultReintroductionRedVerified?: boolean
}>
