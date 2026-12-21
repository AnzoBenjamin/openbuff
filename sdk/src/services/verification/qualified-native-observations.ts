import type { CleanupResult } from '@codebuff/common/types/contracts/process-scope'

import type { NativeFinalResult, NativeToolOutput } from '../native-exec'
import type {
  QualifiedExecutionCapability,
  QualifiedOutput,
} from './qualified-types'

export type QualifiedNativeObservations = Readonly<{
  exitCode: number | null
  cleanupComplete: boolean
  outputComplete: boolean
  truncated: boolean
  stdout: QualifiedOutput
  stderr: QualifiedOutput
  capabilities: readonly QualifiedExecutionCapability[]
  resourceUsage: NativeFinalResult['usage']
  refusedReason?: string
}>

function outputDetails(
  observation: NativeToolOutput | undefined,
): QualifiedOutput {
  if (!observation)
    return {
      text: '',
      retainedBytes: 0,
      seenBytes: 0,
      truncated: true,
      complete: false,
    }
  return Object.freeze({
    text: observation.bytes.toString('utf8'),
    bytes: Uint8Array.from(observation.bytes),
    sha256: observation.sha256,
    retainedBytes: observation.retainedBytes,
    seenBytes: observation.seenBytes,
    truncated: observation.truncated,
    complete: observation.complete,
  })
}

function validCleanup(result: CleanupResult | null): boolean {
  if (!result) return false
  return (
    result.status === 'complete' &&
    result.satisfiesSelectedTier &&
    result.selectedTier === 'linux-pid-namespace' &&
    result.finalObservation.membershipComplete &&
    result.finalObservation.identity === 'verified' &&
    result.finalObservation.scopePresence === 'absent' &&
    !result.cleanupAuthorityRetained
  )
}

/** Host-observed exit/property separation. A failing tool may be complete evidence. */
export function inspectQualifiedNativeObservations(input: {
  native: NativeFinalResult
  cleanup: CleanupResult | null
  outputLimitEnforced: boolean
}): QualifiedNativeObservations {
  const stdout = input.native.outputs?.find(
    (output) => output.stream === 'stdout',
  )
  const stderr = input.native.outputs?.find(
    (output) => output.stream === 'stderr',
  )
  const outputComplete = stdout?.complete === true && stderr?.complete === true
  const required: readonly QualifiedExecutionCapability[] = [
    'exact-env',
    'cooperative-cancellation',
    'filesystem-isolation',
    'network-isolation',
    'process-tree-containment',
    'deadline-termination',
  ]
  const capabilities = required.filter((capability) =>
    input.native.enforced.some(
      (entry) => entry.capability === capability && entry.status === 'enforced',
    ),
  ) as QualifiedExecutionCapability[]
  if (outputComplete && input.outputLimitEnforced)
    capabilities.push('bounded-output')
  const completeInternal =
    input.native.cleanup.complete &&
    input.native.cleanup.scopeTier === 'linux-pid-namespace' &&
    input.native.cleanup.pidNamespace !== null &&
    input.native.cleanup.namespaceAbsent === true &&
    input.native.cleanup.initAbsent === true &&
    input.native.cleanup.outerChildReaped &&
    input.native.cleanup.allChildrenReaped &&
    !input.native.cleanup.observationsTruncated &&
    input.native.targetEntry === 'entered'
  return Object.freeze({
    exitCode: input.native.exitCode,
    cleanupComplete: completeInternal && validCleanup(input.cleanup),
    outputComplete,
    truncated: stdout?.truncated === true || stderr?.truncated === true,
    stdout: outputDetails(stdout),
    stderr: outputDetails(stderr),
    capabilities,
    resourceUsage: input.native.targetUsage ?? input.native.usage,
    ...(input.native.cause !== null
      ? { refusedReason: input.native.cause }
      : {}),
  })
}
