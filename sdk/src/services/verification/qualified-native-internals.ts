import type { ProfileRequest } from '@codebuff/common/types/contracts/execution-context'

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
