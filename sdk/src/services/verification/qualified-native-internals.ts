import type { ProfileRequest } from '@codebuff/common/types/contracts/execution-context'

import type { createNativeHostRegistry } from '../native-host-execution'
import type { ToolchainExecutionContext } from '../toolchain-execution'

export const strictQualifiedNativeProfile: ProfileRequest = Object.freeze({
  policy: 'workspace-write',
  preferredBackend: 'native-exec',
  required: Object.freeze([
    'exact-env',
    'cooperative-cancellation',
    'filesystem-isolation',
    'network-isolation',
    'process-tree-containment',
    'deadline-termination',
  ] as const),
  allowBackendFallback: false,
})

export type QualifiedNativeProfileInternal = Readonly<{
  context: ToolchainExecutionContext
  resolve: ReturnType<typeof createNativeHostRegistry>['resolve']
  cache?: Readonly<{ directory: string; identity: string; verify(): boolean }>
}>
