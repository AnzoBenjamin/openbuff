import { randomUUID } from 'node:crypto'
import path from 'node:path'

import { createTransactionIntentLogForWorkspace } from '../tools/transaction-intent-log'
import {
  admit,
  checkedText,
  exactText,
  jsonObject,
  matches,
  noOtherLocks,
  privateState,
  readDependencyFile as read,
  sameSnapshot,
  scopedManifest,
  scopedNpmLock,
  TARGETS,
} from './staged-dependency-artifacts'
import { WorkspaceMutationBroker } from './workspace-mutation-broker'
import { exactHash, holdMutationDirectory } from './workspace-mutation-recovery'

import type { TransactionIntentEntry } from '../tools/transaction-intent-log'
import type {
  Command,
  Image,
  Request,
  Snapshot,
  Target,
} from './staged-dependency-artifacts'
import type { TransactionStageProof } from './transaction-mutation-proof'
import type { WorkspaceMutationReceiptReference } from './workspace-mutation-broker'
import type { MutationDirectory } from './workspace-mutation-recovery'

type Images = Readonly<{ manifest: string; lockfile: string }>
type FilePlan = {
  path: Target
  before: Snapshot | null
  after: Image
  text: string
}
type Step = FilePlan & {
  entry: TransactionIntentEntry
  proof: TransactionStageProof
  attempted: boolean
  observed?: Snapshot
  receipt?: WorkspaceMutationReceiptReference
}
type Approval = Command &
  Readonly<{
    invocationId: string
    repositoryId: string
    workspaceId: string
    workspaceRoot: string
    artifacts: readonly Readonly<{
      path: Target
      before: Image | null
      after: Image
      /** Show the exact locally proposed image, not just the command label. */
      beforeText: string | null
      afterText: string
    }>[]
  }>
type Host = Readonly<{
  broker: WorkspaceMutationBroker
  /** Same canonical, private state directory used by the broker and the workspace intent log. */
  stateDir: string
  /** Trusted host code only. Receives an in-memory staging sink, not a path, process port or broker. */
  produce(
    input: Readonly<{
      command: Command
      before: Readonly<{ manifest: string; lockfile: string | null }>
      signal?: AbortSignal
      stage(images: Images): void
    }>,
  ): unknown
  /** An explicit host decision on these exact bytes, action, and invocation; never a tool result. */
  approve(approval: Approval, signal?: AbortSignal): boolean | Promise<boolean>
}>
type RollbackPath = { path: Target } & (
  | { status: 'restored'; action: 'restore' | 'delete' }
  | { status: 'missing' | 'conflicting' | 'unknown' | 'unchanged' }
)
type Result = {
  schemaVersion: 1
  lane: 'host-staged-dependency-publication'
  status:
    | 'success'
    | 'failed'
    | 'partial'
    | 'indeterminate'
    | 'refused'
    | 'unsupported'
  reason?: string
  transactionId?: string
  /** Receipt references are reporting, never reusable rollback authority. */
  forwardReceipts: { path: Target; receiptId: string; brokerRevision: number }[]
  rollback: {
    status: 'not_needed' | 'complete' | 'incomplete'
    paths: RollbackPath[]
  }
}

function report(status: Result['status'], reason?: string): Result {
  return {
    schemaVersion: 1,
    lane: 'host-staged-dependency-publication',
    status,
    ...(reason && { reason }),
    forwardReceipts: [],
    rollback: { status: 'not_needed', paths: [] },
  }
}

async function restore(
  broker: WorkspaceMutationBroker,
  directory: MutationDirectory,
  step: Step,
): Promise<RollbackPath> {
  const { path, before, after, proof } = step
  try {
    const live = await read(directory, path)
    if (live === null) return { path, status: 'missing' }
    if (matches(live, before?.image ?? null))
      return { path, status: 'unchanged' }
    const conflicts = (snapshot: Snapshot) =>
      !step.attempted ||
      !matches(snapshot, after) ||
      (step.observed !== undefined && !sameSnapshot(snapshot, step.observed))
    if (conflicts(live)) return { path, status: 'conflicting' }
    try {
      // Under its lock, the broker joins the durable action receipt and rechecks exact hash,
      // parent, mode and physical postimage identity at the inverse operation, not just here.
      if ((await broker.restoreTransactionStage(proof)) === 1) {
        const restored = await read(directory, path)
        if (matches(restored, before?.image ?? null)) {
          return {
            path,
            status: 'restored',
            action: before ? 'restore' : 'delete',
          }
        }
        return { path, status: restored ? 'conflicting' : 'missing' }
      }
    } catch (error) {
      // An I/O failure (including a lost inverse acknowledgement) is not evidence of restoration.
      const code = (error as NodeJS.ErrnoException)?.code
      if (
        code !== 'RECOVERY_NO_BROKER_PROOF' &&
        code !== 'RECOVERY_ENTRY_CHANGED'
      )
        return { path, status: 'unknown' }
    }
    const current = await read(directory, path)
    if (!current) return { path, status: 'missing' }
    return { path, status: conflicts(current) ? 'conflicting' : 'unknown' }
  } catch {
    return { path, status: 'unknown' }
  }
}

async function publish(
  broker: WorkspaceMutationBroker,
  stateDir: string,
  directory: MutationDirectory,
  transactionId: string,
  files: readonly FilePlan[],
  signal?: AbortSignal,
): Promise<Result> {
  const cwd = broker.workspaceRoot
  const intents = createTransactionIntentLogForWorkspace({ cwd, stateDir })
  const steps = files
    .filter((file) => !matches(file.before, file.after))
    .map((file, index): Step => {
      const entry = {
        path: file.path,
        parent: directory.identity,
        beforeHash: file.before?.image.rawHash ?? null,
        beforeBytes: file.before ? exactText(file.before.bytes) : undefined,
        beforeMode: file.before?.image.mode,
        afterHash: file.after.rawHash,
        afterMode: file.after.mode,
      }
      const correlation = {
        transactionId,
        actionId: randomUUID(),
        from: index,
        through: index,
      }
      return {
        ...file,
        entry,
        attempted: false,
        proof: {
          evidence: { correlation, stages: [entry] },
          index,
          fullPath: path.join(cwd, file.path),
        },
      }
    })
  if (!steps.length) return report('success')
  const entries = steps.map(({ entry }) => entry)
  let admitted = false
  let acknowledging = false
  const withReceipts = (value: Result): Result => ({
    ...value,
    transactionId,
    forwardReceipts: steps.flatMap(({ path, receipt }) =>
      receipt
        ? [
            {
              path,
              receiptId: receipt.receiptId,
              brokerRevision: receipt.brokerRevision,
            },
          ]
        : [],
    ),
  })
  try {
    signal?.throwIfAborted()
    await broker.preflightTransactionActions(steps.length)
    const started = await intents.beginTransaction({
      transactionId,
      operationId: 'host-staged-npm-publication',
      callId: transactionId,
      entries,
      inFlight: true,
    })
    if (!started.ok) return report('refused', 'intent-unavailable')
    admitted = true
    for (const { proof } of steps) {
      const dispatched = await intents.authorizeDispatch!(
        transactionId,
        proof.index,
        proof.evidence.correlation,
      )
      if (!dispatched.ok)
        throw new Error('Durable publication admission failed')
    }
    // A crashed host must not infer acceptance from both postimages being present.
    // Start in the recover-by-compensation state before either action may write.
    if (
      !(
        await intents.markRecoveryRequired!(
          transactionId,
          steps.map(({ proof }) => proof.index),
        )
      ).ok
    )
      throw new Error('Could not durably reserve compensation')
    for (const step of steps) {
      if (
        !sameSnapshot(await read(directory, step.path), step.before) ||
        !(await noOtherLocks(directory))
      )
        throw new Error('Preapproved dependency scope changed')
      signal?.throwIfAborted()
      step.attempted = true
      const result = await broker.conditionalCommit(
        step.proof.fullPath,
        step.text,
        step.entry.beforeHash,
        {
          parent: directory.identity,
          expectedMode: step.entry.beforeMode,
          mode: step.entry.afterMode,
        },
        step.proof.evidence,
      )
      if (!result.applied) {
        step.attempted = false
        throw new Error('Dependency CAS rejected')
      }
      const snapshot = await read(directory, step.path)
      if (!snapshot || !matches(snapshot, step.after))
        throw new Error('Dependency postimage changed')
      await broker.verifyTransactionStage(step.proof)
      step.observed = snapshot
      step.receipt = result.receipt
    }
    for (const file of files) {
      if (
        matches(file.before, file.after) &&
        !sameSnapshot(await read(directory, file.path), file.before)
      )
        throw new Error('Unchanged companion file drifted')
    }
    if (!(await noOtherLocks(directory)))
      throw new Error('Dependency scope changed before acknowledgement')
    const committed = await broker.withVerifiedTransactionCommit(
      steps.map(({ proof }) => proof),
      async () => {
        signal?.throwIfAborted()
        acknowledging = true
        return intents.commitTransaction(transactionId)
      },
    )
    if (!committed.ok) throw new Error('Commit acknowledgement is unconfirmed')
    return withReceipts(report('success'))
  } catch {
    if (!admitted)
      return report(
        'refused',
        signal?.aborted ? 'cancelled' : 'intent-unavailable',
      )
    if (acknowledging) {
      // An acknowledgement can be durable despite an error on return. Leave the ledger to reconcile.
      return withReceipts({
        ...report('indeterminate', 'acknowledgement-unconfirmed'),
        rollback: {
          status: 'incomplete',
          paths: steps.map(({ path }) => ({ path, status: 'unknown' })),
        },
      })
    }
    const paths: RollbackPath[] = []
    for (const step of steps.toReversed())
      paths.unshift(await restore(broker, directory, step))
    let complete = false
    if (
      paths.every(
        (result, index) =>
          result.status === 'restored' ||
          result.status === 'unchanged' ||
          (result.status === 'missing' && steps[index]!.before === null),
      )
    ) {
      // Only durably acknowledge verified preimages. A lost or racing acknowledgement stays incomplete.
      complete = await broker
        .withVerifiedTransactionAbort(transactionId, entries, () =>
          intents.abortTransaction(
            transactionId,
            'staged dependency publication failed',
          ),
        )
        .then(
          (outcome) => outcome.ok,
          () => false,
        )
    }
    return withReceipts({
      ...report(
        complete ? 'failed' : 'partial',
        signal?.aborted ? 'cancelled' : 'publication-failed',
      ),
      rollback: {
        status: complete ? 'complete' : 'incomplete',
        paths,
      },
    })
  } finally {
    intents.releaseTransaction?.(transactionId)
  }
}

/**
 * Internal composition for an explicitly approved, inert npm-root producer.
 * No public tool, installed-package action, fallback, or terminal adapter uses this seam.
 * Only the coordinator can submit the single-use correlated broker actions or consume inverses.
 */
export function createStagedDependencyRunner({
  broker,
  stateDir,
  produce,
  approve,
}: Host) {
  if (!WorkspaceMutationBroker.isRegistered(broker))
    throw new Error('A registered host mutation broker is required')
  return Object.freeze({
    async run(request: Request, signal?: AbortSignal): Promise<Result> {
      const command = admit(request)
      if (!command || process.platform !== 'linux')
        return report('unsupported', 'scope-unavailable')
      if (signal?.aborted) return report('refused', 'cancelled')
      let directory: MutationDirectory | undefined
      try {
        if (!(await privateState(broker, stateDir)))
          return report('refused', 'private-state-unavailable')
        directory = await holdMutationDirectory(broker.workspaceRoot)
        if (
          !directory.handle ||
          directory.identity.canonicalPath !== broker.workspaceRoot ||
          !(await noOtherLocks(directory))
        )
          return report('unsupported', 'scope-unavailable')
        const [manifest, lockfile] = await Promise.all(
          TARGETS.map((target) => read(directory!, target)),
        )
        if (!manifest) return report('refused', 'manifest-missing')
        if (
          manifest.image.mode & 0o7000 ||
          (lockfile && lockfile.image.mode & 0o7000)
        )
          return report('refused', 'unsafe-mode')
        const before = Object.freeze({
          manifest: exactText(manifest.bytes),
          lockfile: lockfile ? exactText(lockfile.bytes) : null,
        })
        const root = jsonObject(before.manifest)
        if (
          Object.hasOwn(root, 'workspaces') ||
          (root.packageManager !== undefined &&
            (typeof root.packageManager !== 'string' ||
              !/^npm@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(
                root.packageManager,
              )))
        )
          return report('unsupported', 'scope-unavailable')
        if (before.lockfile !== null) jsonObject(before.lockfile)
        const invocationId = randomUUID()
        let open = true
        let invalid = false
        let draft: Images | undefined
        const stage = (images: Images): void => {
          if (!open) throw new Error('Staging scope has closed')
          if (draft || invalid) {
            invalid = true
            throw new Error('Staging scope is single-use')
          }
          try {
            const manifest = checkedText(images.manifest)
            const lockfile = checkedText(images.lockfile)
            const proposed = jsonObject(manifest)
            if (!scopedManifest(root, proposed, command) || !scopedNpmLock(proposed, jsonObject(lockfile), command))
              throw new Error('Staged manifest or lock did not match the exact dependency request')
            draft = Object.freeze({ manifest, lockfile })
          } catch (error) {
            invalid = true
            throw error
          }
        }
        try {
          // Only calls to the live staging sink carry draft bytes. Ignore all returned data.
          await produce(Object.freeze({ command, before, stage, signal }))
        } catch {
          return report(
            'refused',
            invalid ? 'invalid-stage' : 'producer-failed',
          )
        } finally {
          open = false
        }
        if (!draft || invalid) return report('refused', 'invalid-stage')
        const snapshots = [manifest, lockfile ?? null] as const
        const after = [draft.manifest, draft.lockfile] as const
        const files = TARGETS.map((path, i): FilePlan => {
          const text = after[i]!
          const bytes = Buffer.from(text)
          const before = snapshots[i]!
          return {
            path,
            before,
            text,
            after: Object.freeze({
              rawHash: exactHash(bytes),
              size: bytes.length,
              mode: before?.image.mode ?? 0o600,
            }),
          }
        })
        if (signal?.aborted) return report('refused', 'cancelled')
        const approval: Approval = Object.freeze({
          ...command,
          invocationId,
          repositoryId: broker.repositoryId,
          workspaceId: broker.workspaceId,
          workspaceRoot: broker.workspaceRoot,
          artifacts: Object.freeze(
            files.map(({ path, before, after, text }) => Object.freeze({
              path, before: before?.image ?? null, after,
              beforeText: before ? exactText(before.bytes) : null, afterText: text,
            })),
          ),
        })
        if ((await approve(approval, signal)) !== true)
          return report('refused', 'approval-denied')
        if (signal?.aborted) return report('refused', 'cancelled')
        for (const file of files)
          if (!sameSnapshot(await read(directory, file.path), file.before))
            return report('refused', 'stale-approval')
        if (
          !(await noOtherLocks(directory)) ||
          !(await privateState(broker, stateDir))
        )
          return report('refused', 'stale-approval')
        return await publish(
          broker,
          stateDir,
          directory,
          invocationId,
          files,
          signal,
        )
      } catch {
        return report('indeterminate', 'workspace-state-unavailable')
      } finally {
        await directory?.close().catch(() => undefined)
      }
    },
  })
}
