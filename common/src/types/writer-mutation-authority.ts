import { AsyncLocalStorage } from 'node:async_hooks'

/** Host-side constraint on a native writer operation, not part of the tool wire. */
export type WriterMutationConstraint = Readonly<{
  /** Present only for shipped writer dispatch; [] means no standing lease. */
  leaseOwnerDepths?: readonly number[]
  allows: (path: {
    projectRoot: string
    portablePath: string
    canonicalPath: string
    operationPath: string
    scope: string
  }) => boolean
}>

const constraint = new AsyncLocalStorage<WriterMutationConstraint>()

export function withWriterMutationConstraint<T>(
  limit: WriterMutationConstraint,
  run: () => T,
): T {
  return constraint.run(limit, run)
}

export function getWriterMutationConstraint():
  WriterMutationConstraint | undefined {
  return constraint.getStore()
}

export function getScopedWriterMutationConstraint():
  (WriterMutationConstraint & { leaseOwnerDepths: readonly number[] }) | undefined {
  const active = getWriterMutationConstraint()
  return active?.leaseOwnerDepths === undefined
    ? undefined
    : { ...active, leaseOwnerDepths: active.leaseOwnerDepths }
}
