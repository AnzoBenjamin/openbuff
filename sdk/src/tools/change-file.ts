import path from 'path'
import { RepositoryAuthorityRefusal, type NativeTransactionOutcome } from '../services/repository-authority-client'

import { captureNativeRepositoryWriter, NativeCommitUnconfirmed, usesNativeRepositoryWriter, type NativeTransactionFile } from '../services/native-repository-writer'
import {
  CHANGES,
  FileContentChangeSchema,
  MAX_TRANSACTION_FILE_BYTES,
  MAX_TRANSACTION_PREPARED_BYTES,
  MAX_TRANSACTION_ROLLBACK_BYTES,
  type FileChange,
  type FileContentChange,
} from '@codebuff/common/actions'
import { fileExists } from '@codebuff/common/util/file'
import { getScopedWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import {
  getContentHash,
  getExactContentHash,
  getObservationContentHash,
  type ReadCapabilityIssuer,
} from '@codebuff/common/util/content-hash'
import { captureTextDocument } from '@codebuff/common/util/byte-text'
import {
  buildFileMutationResultFromReceiptV1,
  fileMutationResultV1Schema,
  type FilesystemError,
  type CommitReceiptV1,
  type CommitActionReceiptV1,
} from '@codebuff/common/tools/results/filesystem'
import { applyPatch } from 'diff'

import {
  getDefaultFilesystemAuthority,
  hashFileContent,
  type AuthorizedFilesystemPath,
} from './filesystem-authority'
import { resolveFilePathForFileSystemOperation } from './path-utils'
import { buildFreshWholeFileMutationAuthority } from './mutation-capabilities'
import { captureHostMutationBroker } from '../services/host-filesystem'
import {
  transactionForward,
  type TransactionForwardOptions,
  type TransactionMutationEvidence,
  type TransactionStageProof,
} from '../services/transaction-mutation-proof'

import type { CodebuffToolOutput } from '@codebuff/common/tools/list'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { ResolvedOperationPath } from './path-utils'
import type { FileFilter } from './read-files'
import type { FilesystemAuthorityPolicy } from './filesystem-authority'
import {
  captureTransactionPath,
  observeTransactionPath,
  verifyTransactionParent,
} from './transaction-path-identity'
import {
  restoreOwnedTransactionPath,
  type IntentOutcome,
  type TransactionIntentEntry,
  type TransactionIntentLog,
} from './transaction-intent-log'

type ApplyChangeResult =
  | {
      status: 'created' | 'modified'
      file: string
      operationId: string
      beforeHash: string | null
      afterHash: string
      authorityTier: 'portable_path' | 'conditional_commit'
      authorityReceipt: CommitReceiptV1
      finalContent: string
      canonicalPath: string
    }
  | {
      status: 'patchFailed'
      file: string
      patch: string
      error: FilesystemError
      exists: boolean
    }
  | {
      status: 'invalid'
      unconfirmed?: true
      file: string
      error: FilesystemError
      /**
       * Target state used to report the attempted action: the in-lock
       * observation when the mutation was rejected inside the lock, and `false`
       * when path policy blocked the mutation before anything was observed.
       */
      exists: boolean
    }

/** Upper bound on any raw model-supplied value echoed into a diagnostic. */
const MAX_ECHOED_VALUE_LENGTH = 500

/**
 * Placeholder reported instead of a model-supplied value that cannot be echoed
 * back verbatim. Shared by `replace_range`'s path echo and
 * `write_audit_findings`' artifact-identifier echo so the placeholder wording
 * cannot drift between them.
 */
export const UNREPORTABLE_ECHO = '(unparsed)'

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Bounded, single-line echo of raw model input for an agent-facing diagnostic:
 * an oversized value cannot amplify the message, and a value carrying CR/LF or
 * other control characters cannot forge extra lines in it. Anything unusable is
 * reported as `UNREPORTABLE_ECHO` instead.
 */
export function boundedDiagnosticEcho(value: unknown): string {
  return typeof value === 'string' &&
    value.length <= MAX_ECHOED_VALUE_LENGTH &&
    !hasControlCharacter(value)
    ? value
    : UNREPORTABLE_ECHO
}

type ChangeFileParams = {
  parameters: unknown
  cwd: string
  fs: CodebuffFileSystem
  signal?: AbortSignal
  fileFilter?: FileFilter
  callId?: string
  filesystemPolicy?: FilesystemAuthorityPolicy
  capabilityIssuer?: ReadCapabilityIssuer
  /**
   * Optional byte-exact companion to `parameters.expectedHash`. `expectedHash`
   * is LF-normalized, so callers that derived their new content from raw bytes
   * read outside this function's lock (`replace_range`'s range splice) pass the
   * byte-exact hash of what they read as well, and the commit is refused when
   * only the line terminators changed underneath them.
   */
  expectedExactHash?: string | null
  logger?: Logger
}

export async function changeFile(params: ChangeFileParams): Promise<CodebuffToolOutput<'str_replace'>> {
  const broker = captureHostMutationBroker(params.fs)
  return broker ? broker.withRepositoryWriter(() => changeFileWithinAdmission(params)) : changeFileWithinAdmission(params)
}

async function changeFileWithinAdmission(params: ChangeFileParams): Promise<CodebuffToolOutput<'str_replace'>> {
  const {
    parameters,
    cwd,
    fs,
    signal,
    fileFilter,
    callId,
    filesystemPolicy,
    capabilityIssuer,
    expectedExactHash,
    logger,
  } = params

  const fileChange = FileContentChangeSchema.parse(parameters)
  const resolvedPath = await resolveFilePathForFileSystemOperation(
    cwd,
    fileChange.path,
    fs,
  )
  if (!resolvedPath) {
    throw new Error('file path is outside the project directory')
  }

  const result = await applyChange({
    change: fileChange,
    resolvedPath,
    fs,
    cwd,
    signal,
    fileFilter,
    callId,
    filesystemPolicy,
    expectedExactHash,
    logger,
  })

  if (result.status === 'created' || result.status === 'modified') {
    const action = result.status === 'created' ? 'create' : 'update'
    const postEditAuthority = buildFreshWholeFileMutationAuthority({
      canonicalPath: result.canonicalPath,
      path: result.file,
      content: result.finalContent,
      confirmedAfterHash: result.afterHash,
      capabilityIssuer,
    })
    return [
      {
        type: 'json',
        value: fileMutationResultV1Schema.parse({
          kind: 'file_mutation_result',
          version: 1,
          operationId: result.operationId,
          outcome: 'applied',
          actions: [
            {
              actionId: `${result.operationId}:0`,
              index: 0,
              action,
              path: result.file,
              outcome: 'applied',
              beforeHash: result.beforeHash,
              afterHash: result.afterHash,
              ...(postEditAuthority
                ? {
                    afterContent: postEditAuthority.afterContent,
                    editAnchor: postEditAuthority.editAnchor,
                  }
                : {}),
              ...(fileChange.type === 'patch'
                ? { patch: fileChange.content }
                : {}),
            },
          ],
          authorityTier: result.authorityTier,
          receiptId: result.authorityReceipt.receiptId,
          authorityReceipt: result.authorityReceipt,
          errors: [],
          freshCapabilities: postEditAuthority
            ? [postEditAuthority.capability]
            : [],
        }),
      },
    ]
  }

  const operationId = crypto.randomUUID()
  const error =
    'error' in result
      ? result.error
      : filesystemError('application_rejected', 'Mutation did not apply.')
  // An unguarded write (`expectedHash === undefined`) can target either an
  // existing or a missing path, so the reported action is derived from the
  // target state `applyChange` observed when it rejected the mutation rather
  // than defaulting to 'update'. Guarded changes keep the action implied by
  // the guard the caller asked for.
  const targetExisted = 'exists' in result ? result.exists : false
  const attemptedAction =
    fileChange.expectedHash === null
      ? 'create'
      : fileChange.expectedHash !== undefined
        ? 'update'
        : targetExisted
          ? 'update'
          : 'create'
  const outcome = result.status === 'invalid' && result.unconfirmed ? 'unconfirmed' : 'not_applied'
  return [
    {
      type: 'json',
      value: fileMutationResultV1Schema.parse({
        kind: 'file_mutation_result',
        version: 1,
        operationId,
        outcome,
        actions: [
          {
            actionId: `${operationId}:0`,
            index: 0,
            action: attemptedAction,
            path: resolvedPath.relativePath,
            outcome,
            beforeHash: null,
            afterHash: null,
            ...(result.status === 'patchFailed' ? { patch: result.patch } : {}),
            error,
          },
        ],
        authorityTier: null,
        errors: [error],
        freshCapabilities: [],
      }),
    },
  ]
}

type ChangeFilesParams = {
  parameters: unknown
  cwd: string
  fs: CodebuffFileSystem
  signal?: AbortSignal
  fileFilter?: FileFilter
  callId?: string
  filesystemPolicy?: FilesystemAuthorityPolicy
  capabilityIssuer?: ReadCapabilityIssuer
  /**
   * Supplying this log requires durable admission of multi-file groups.
   * Without it, the caller explicitly uses in-memory rollback only.
   */
  intentLog?: TransactionIntentLog
  logger?: Logger
}

export async function changeFiles(params: ChangeFilesParams): Promise<CodebuffToolOutput<'edit_transaction'>> {
  const broker = captureHostMutationBroker(params.fs)
  return broker ? broker.withRepositoryWriter(() => changeFilesWithinAdmission(params)) : changeFilesWithinAdmission(params)
}

async function changeFilesWithinAdmission(params: ChangeFilesParams): Promise<CodebuffToolOutput<'edit_transaction'>> {
  const {
    parameters,
    cwd,
    fs,
    signal,
    fileFilter,
    callId,
    filesystemPolicy,
    capabilityIssuer,
    intentLog,
    logger,
  } = params
  const parsedChanges = CHANGES.safeParse(parameters)
  if (!parsedChanges.success) {
    const resourceIssue = parsedChanges.error.issues.find((issue) =>
      /limit|at most|bounded|split/i.test(issue.message),
    )
    if (resourceIssue) {
      return standaloneTransactionFailureResult(
        filesystemError('resource_limit', resourceIssue.message, {
          retryable: true,
          recovery: 'split_transaction',
        }),
      )
    }
    throw parsedChanges.error
  }
  const changes = parsedChanges.data
  const nativeWriter = captureNativeRepositoryWriter(fs)
  const authority = getDefaultFilesystemAuthority(
    cwd,
    fs,
    fileFilter,
    filesystemPolicy,
  )
  const operationId = crypto.randomUUID()
  // P2-T5: the SAME transactionId is stamped on every receipt this operation
  // issues and recorded in the durable intent log, so a receipt can always be
  // correlated back to its intent record.
  const transactionId = transactionIdForOperation(operationId)
  const hasGuardedMutation = changes.some(
    (change) =>
      change.type === 'delete' ||
      change.type === 'move' ||
      change.expectedHash !== null,
  )
  const tier =
    nativeWriter || (hasGuardedMutation &&
    changes.every((change) =>
      change.type === 'delete'
        ? Boolean(fs.conditionalDelete)
        : change.type === 'move'
          ? Boolean(fs.conditionalMove)
          : change.expectedHash === null
            ? true
            : Boolean(fs.conditionalCommit),
    ))
      ? ('conditional_commit' as const)
      : ('portable_path' as const)
  const authorized: Array<{
    change: FileChange
    source: Extract<
      Awaited<ReturnType<typeof authority.authorizePath>>,
      { allowed: true }
    >['path']
    destination?: Extract<
      Awaited<ReturnType<typeof authority.authorizePath>>,
      { allowed: true }
    >['path']
  }> = []
  for (const change of changes) {
    const sourceOperation =
      change.type === 'delete'
        ? 'delete'
        : change.type === 'move'
          ? 'move'
          : change.expectedHash === null
            ? 'create'
            : 'overwrite'
    const source = await authority.authorizePath(change.path, sourceOperation)
    if (!source.allowed) {
      return transactionFailureResult({
        authority,
        callId: callId ?? operationId,
        operationId,
        changes,
        authorityTier: tier,
        failedIndex: authorized.length,
        error: filesystemError(
          'outside_project',
          source.code === 'filesystem_write_scope_denied'
            ? `${source.code}: transaction path lacks scoped writer authority or verified native custody.`
            : 'Transaction path is outside the project or blocked by policy.',
        ),
      })
    }
    let destination: (typeof authorized)[number]['destination']
    if (change.type === 'move') {
      const result = await authority.authorizePath(
        change.destinationPath,
        'create',
      )
      if (!result.allowed) {
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: authorized.length,
          error: filesystemError(
            'outside_project',
            result.code === 'filesystem_write_scope_denied'
              ? `${result.code}: move destination lacks scoped writer authority or verified native custody.`
              : 'Move destination is outside the project or blocked by policy.',
          ),
        })
      }
      const pair = authority.authorizeMovePair(source.path, result.path)
      if (!pair.allowed) {
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: authorized.length,
          error: filesystemError(
            'outside_project',
            'Move must not cross the project/owned-temp boundary.',
          ),
        })
      }
      destination = result.path
    }
    authorized.push({ change, source: source.path, destination })
  }

  const lockPaths = authorized.flatMap((entry) =>
    entry.destination ? [entry.source, entry.destination] : [entry.source],
  )
  authority.registerOperation({
    id: operationId,
    kind: changes.some((change) => change.type === 'move')
      ? 'move'
      : 'overwrite',
    paths: lockPaths,
  })

  return authority.withAuthorizedPathLocks(lockPaths, async () => {
    const preparedResults = await mapWithConcurrency(
      authorized,
      8,
      (entry, index) => prepareTransactionChange(entry, fs, index),
    )
    const prepared: PreparedTransactionChange[] = []
    for (const [index, result] of preparedResults.entries()) {
      if (!result.ok) {
        authority.cancel(operationId)
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: index,
          error: result.error,
        })
      }
      prepared.push(result.change)
    }
    const resourceFailure = validatePreparedTransactionResources(prepared)
    if (resourceFailure) {
      authority.cancel(operationId)
      return transactionFailureResult({
        authority,
        callId: callId ?? operationId,
        operationId,
        changes,
        authorityTier: tier,
        failedIndex: resourceFailure.index,
        error: resourceFailure.error,
      })
    }
    const unsupportedChange = !nativeWriter && prepared.find((change) =>
      change.action === 'create'
        ? !fs.createFileExclusive
        : change.action === 'delete'
          ? !fs.conditionalDelete
          : change.action === 'move'
            ? !fs.conditionalMove
            : !fs.conditionalCommit,
    )
    if (unsupportedChange) {
      authority.cancel(operationId)
      return transactionFailureResult({
        authority,
        callId: callId ?? operationId,
        operationId,
        changes,
        authorityTier: 'portable_path',
        failedIndex: unsupportedChange.index,
        error: filesystemError(
          'unsupported',
          `Guarded ${unsupportedChange.action} is unavailable because this filesystem adapter does not provide the required conditional primitive. No files were changed.`,
          { retryable: false },
        ),
      })
    }
    for (const [entryIndex, entry] of authorized.entries()) {
      const sourceOperation =
        entry.change.type === 'delete'
          ? 'delete'
          : entry.change.type === 'move'
            ? 'move'
            : entry.change.expectedHash === null
              ? 'create'
              : 'overwrite'
      if (
        !(await authority.authorizeCommit(entry.source, sourceOperation))
          .allowed
      ) {
        authority.cancel(operationId)
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: entryIndex,
          error: filesystemError(
            'blocked',
            'Transaction commit denied by policy.',
          ),
        })
      }
      if (
        entry.destination &&
        !(await authority.authorizeCommit(entry.destination, 'create')).allowed
      ) {
        authority.cancel(operationId)
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: entryIndex,
          error: filesystemError(
            'blocked',
            'Move destination commit denied by policy.',
          ),
        })
      }
    }
    if (signal?.aborted) {
      authority.cancel(operationId)
      return transactionFailureResult({
        authority,
        callId: callId ?? operationId,
        operationId,
        changes,
        authorityTier: tier,
        failedIndex: 0,
        error: filesystemError(
          'cancelled',
          'Transaction cancelled before commit.',
        ),
      })
    }
    for (const change of prepared) {
      const currentSource = await readOptionalText(
        fs,
        change.source.operationPath,
      )
      const sourceMatches = currentSource === change.beforeContent
      const destinationMatches = change.destination
        ? (await readOptionalText(fs, change.destination.operationPath)) ===
          null
        : true
      if (!sourceMatches || !destinationMatches) {
        authority.cancel(operationId)
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: change.index,
          error: filesystemError(
            'stale_state',
            'Transaction state changed after preparation and before commit.',
          ),
        })
      }
    }
    const begun = authority.beginCommit(operationId)
    if (!begun.begun) {
      return transactionFailureResult({
        authority,
        callId: callId ?? operationId,
        operationId,
        changes,
        authorityTier: tier,
        failedIndex: 0,
        error: filesystemError(
          'application_rejected',
          'Transaction could not begin.',
        ),
      })
    }

    // A supplied log is the admission boundary, not asynchronous telemetry.
    const durableIntentLog = !nativeWriter && prepared.length > 1 ? intentLog : undefined
    const broker = durableIntentLog ? captureHostMutationBroker(fs) : undefined
    const durableEntries: TransactionIntentEntry[] = []
    const byChange = new Map<
      number,
      { entry: TransactionIntentEntry; index: number }[]
    >()
    let durableTransactionId: string | undefined
    if (durableIntentLog) {
      let admitted: IntentOutcome
      let admissionThrown: unknown
      try {
        if (!broker) {
          throw new Error(
            'Durable transactions require verified broker-backed filesystem operations.',
          )
        }
        await broker.preflightTransactionActions(prepared.length)
        // Durable admission records the identity of every target's parent
        // directory, so a missing parent must exist before capture. Creates
        // and move destinations are allowed to establish their parents (the
        // single-file path and the commit step already do), so a batch that
        // creates `lib/new-dir/a.ts` must not be rejected for lacking
        // `lib/new-dir`. Skipped under a scoped writer constraint, which
        // forbids creating directories outside its granted scope.
        if (!getScopedWriterMutationConstraint()) {
          const parents = new Set<string>()
          for (const change of prepared) {
            const target =
              change.action === 'move'
                ? change.destination
                : change.action === 'create'
                  ? change.source
                  : undefined
            if (target) parents.add(path.dirname(target.operationPath))
          }
          for (const parent of parents) {
            await fs.mkdir(parent, { recursive: true })
          }
        }
        for (const change of prepared) {
          const entries = await captureDurableChange(change, cwd, fs)
          const staged = entries.map((entry) => {
            const index = durableEntries.length
            durableEntries.push(entry)
            return { entry, index }
          })
          byChange.set(change.index, staged)
        }
        admitted = await durableIntentLog.beginTransaction({
          transactionId,
          operationId,
          callId: callId ?? operationId,
          entries: durableEntries,
          inFlight: true,
        })
      } catch (error) {
        admissionThrown = error
        admitted = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
      if (!admitted.ok) {
        durableIntentLog.releaseTransaction?.(transactionId)
        authority.finishCommit(begun.lease, {
          succeeded: false,
          errorCode: 'INTENT_ADMISSION_FAILED',
        })
        // A failure thrown while capturing targets (as opposed to one reported
        // by the intent log) is usually a property of the request itself, so
        // an identical retry cannot succeed. Say so instead of inviting it.
        const capture =
          admissionThrown === undefined
            ? undefined
            : classifyFilesystemFailure(admissionThrown)
        return transactionFailureResult({
          authority,
          callId: callId ?? operationId,
          operationId,
          changes,
          authorityTier: tier,
          failedIndex: 0,
          error: filesystemError(
            admitted.code === 'capacity'
              ? 'resource_limit'
              : admitted.code === 'recovery_required'
                ? 'recovery_required'
                : (capture?.code ?? 'io_error'),
            `Transaction was not admitted to the durable intent log; no files were changed: ${admitted.error}`,
            capture
              ? {
                  retryable: capture.retryable,
                  recovery: capture.recovery,
                  ...(capture.requiresFreshRead
                    ? { requiresFreshRead: true }
                    : {}),
                }
              : {
                  retryable: true,
                  recovery:
                    admitted.code === 'capacity'
                      ? 'split_transaction'
                      : admitted.code === 'recovery_required'
                        ? 'inspect_rollback'
                        : 'retry',
                },
          ),
        })
      }
      durableTransactionId = transactionId
    }

    const attempted: PreparedTransactionChange[] = []
    const correlations = new Map<number, TransactionMutationEvidence>()
    const proofs: TransactionStageProof[] = []
    let preserveForwardForRecovery = false
    let acknowledgementPending = false
    const forwardEvidence = new Map<
      number,
      NonNullable<CommitActionReceiptV1['forward']>
    >()
    let nativeCommitted = false
    const nativeFailure = (result: NativeTransactionOutcome | undefined, error: FilesystemError): CodebuffToolOutput<'edit_transaction'> => {
      const unconfirmed = result === undefined || result.status === 'recovery-required'
      const restored = new Set(result?.restored ?? [])
      const outcome = unconfirmed ? 'unconfirmed' : restored.size ? 'rolled_back' : 'not_applied'
      authority.finishCommit(begun.lease, { succeeded: false, errorCode: error.code.toUpperCase() })
      return [{
        type: 'json',
        value: fileMutationResultV1Schema.parse({
          kind: 'file_mutation_result',
          version: 1,
          operationId,
          outcome,
          actions: prepared.map((change) => ({
            actionId: change.actionId,
            index: change.index,
            action: change.action,
            path: change.path,
            destinationPath: change.destinationPath,
            outcome: unconfirmed ? 'unconfirmed' :
              restored.has(change.path) || restored.has(change.destinationPath ?? '') ? 'rolled_back' : 'not_applied',
            beforeHash: null,
            afterHash: null,
            error,
          })),
          authorityTier: tier,
          errors: [error],
          freshCapabilities: [],
        }),
      }]
    }
    try {
      if (nativeWriter) {
        try {
          const result = await nativeWriter.commitTransaction(transactionId, nativeTransactionFiles(prepared))
          if (result.status !== 'committed') {
            const requiresRecovery = result.status === 'recovery-required'
            return nativeFailure(result, filesystemError(
              requiresRecovery ? 'recovery_required' : result.reason === 'basis-conflict' ? 'stale_state' : 'application_rejected',
              requiresRecovery
                ? `Native transaction ${transactionId} requires reconciliation for ${result.unresolved?.map(item => item.scope).join(', ') ?? 'unconfirmed paths'}.`
                : `Native transaction ${transactionId} stopped before completing${result.scope ? ` at ${result.scope}` : ''}.`,
              { retryable: !requiresRecovery, recovery: requiresRecovery ? 'inspect_rollback' : 'read_again' },
            ))
          }
          nativeCommitted = true
          durableTransactionId = transactionId
          for (const change of prepared) {
            forwardEvidence.set(change.index, { outcome: 'applied', afterHashes: expectedTransactionChangeHashes(change) })
          }
        } catch (error) {
          if (error instanceof NativeCommitUnconfirmed) {
            return nativeFailure(undefined, filesystemError('recovery_required',
              `Native transaction ${transactionId} is unconfirmed. Inspect the daemon journal before retrying.`,
              { retryable: false, recovery: 'inspect_rollback' }))
          }
          const refusal = error instanceof RepositoryAuthorityRefusal ? error.code : undefined
          const code = refusal === 'basis-conflict' ? 'stale_state' :
            refusal === 'content-too-large' ? 'resource_limit' :
            refusal === 'transaction-recovery-required' ? 'recovery_required' : 'application_rejected'
          return nativeFailure({ status: 'aborted', transactionId, restored: [] },
            filesystemError(code, error instanceof Error ? error.message : String(error), {
              retryable: code === 'stale_state' || code === 'resource_limit',
              ...(code === 'resource_limit' ? { recovery: 'split_transaction' as const } : {}),
            }))
        }
      }
      for (const change of nativeWriter ? [] : prepared) {
        // Recheck the abort signal before EACH per-change commit: the
        // pre-commit check above ran before any file was touched, so a
        // caller that aborted after the first commit landed would
        // otherwise keep applying the remaining changes. On abort, stop
        // committing and let the catch below run the shared rollback path
        // (in-memory rollback, failure receipt, durable tx_abort marker).
        if (signal?.aborted) {
          throw new TransactionAbortedError(
            filesystemError(
              'cancelled',
              'Transaction aborted mid-commit; applied changes were rolled back.',
            ),
          )
        }
        // Track the in-progress action before invoking the adapter. A failed
        // adapter call may have partially mutated state (notably a portable
        // move creates the destination before unlinking the source), so the
        // rollback set must include the current action as well as prior ones.
        // Check the captured parent again before this action acquires any
        // forward ownership. An unattempted path must not be compensated.
        const stages = byChange.get(change.index)
        const actionProofs: TransactionStageProof[] = []
        let transactionOptions: TransactionForwardOptions | undefined
        if (durableIntentLog && stages?.length) {
          const correlation = {
            transactionId,
            actionId: crypto.randomUUID(),
            from: stages[0]!.index,
            through: stages.at(-1)!.index,
          }
          const authorization = await durableIntentLog.authorizeDispatch?.(
            transactionId,
            correlation.through,
            correlation,
          )
          if (!authorization?.ok)
            throw new Error(
              `Transaction dispatch was not durable: ${authorization?.error ?? 'unavailable'}`,
            )
          const evidence = {
            correlation,
            stages: stages.map(({ entry }) => entry),
          }
          for (const { entry, index } of stages) {
            const fullPath = await verifyTransactionParent(
              cwd,
              fs,
              entry.path,
              entry.parent!,
            )
            actionProofs.push({ evidence, index, fullPath })
          }
          if (signal?.aborted) {
            throw new TransactionAbortedError(
              filesystemError(
                'cancelled',
                'Transaction cancelled before the next file commit.',
              ),
            )
          }
          correlations.set(change.index, evidence)
          transactionOptions = { [transactionForward]: evidence }
        }
        attempted.push(change)
        // Per-change try/catch: a failing adapter call is attributed to the
        // offending change before it propagates to the shared rollback path
        // below, so the failure log names the change that broke.
        try {
          const applied = await commitPreparedTransactionChange(
            change,
            fs,
            authority,
            transactionOptions,
          )
          if (applied && broker) {
            // A successful adapter reply or matching bytes are not proof of a
            // durable action. Join its receipt before advancing to the next path.
            for (const proof of actionProofs)
              await broker.verifyTransactionStage(proof)
            proofs.push(...actionProofs)
          }
          forwardEvidence.set(change.index, {
            outcome: applied ? 'applied' : 'not_applied',
            afterHashes: applied
              ? expectedTransactionChangeHashes(change)
              : await observeTransactionChangeHashes(change, authority),
          })
          if (!applied) {
            throw new TransactionRejectedError(
              filesystemError(
                change.action === 'create' ? 'already_exists' : 'stale_state',
                `STALE_STATE: ${change.path} changed immediately before ${change.action}.`,
              ),
            )
          }
        } catch (changeError) {
          if (!forwardEvidence.has(change.index)) {
            forwardEvidence.set(change.index, {
              outcome: 'unconfirmed',
              afterHashes: await observeTransactionChangeHashes(
                change,
                authority,
              ),
            })
          }
          logger?.error(
            {
              operationId,
              path: change.path,
              action: change.action,
              error:
                changeError instanceof Error
                  ? changeError.message
                  : String(changeError),
            },
            'Transaction change commit failed',
          )
          throw changeError
        }
      }
      const expectedFinalHashes = Object.fromEntries(
        prepared.flatMap((change) =>
          change.action === 'move'
            ? [
                [change.path, null],
                [
                  change.destinationPath!,
                  hashFileContent(change.afterContent!),
                ],
              ]
            : [
                [
                  change.path,
                  change.afterContent === null
                    ? null
                    : hashFileContent(change.afterContent),
                ],
              ],
        ),
      )
      if (broker && durableIntentLog) {
        if (proofs.length !== durableEntries.length) {
          throw new Error('Durable transaction has incomplete forward proof.')
        }
        await broker.withVerifiedTransactionCommit(proofs, async () => {
          // Only enter this state after the broker verifies every staged action.
          // A fresh owner must reconcile an ambiguous marker; do not compensate.
          preserveForwardForRecovery = true
          acknowledgementPending = true
          const committed =
            await durableIntentLog.commitTransaction(transactionId)
          if (!committed.ok) throw new Error(committed.error)
          acknowledgementPending = false
          return committed
        })
      }
      const receipt = await authority.issueCommittedReceipt({
        operationId,
        callId: callId ?? operationId,
        transactionId: durableTransactionId,
        authorityTier: tier,
        actions: prepared.map((change) => ({
          actionId: change.actionId,
          index: change.index,
          action: change.action,
          path: change.path,
          ...(change.destinationPath
            ? { destinationPath: change.destinationPath }
            : {}),
          beforeHash:
            change.beforeContent === null
              ? null
              : hashFileContent(change.beforeContent),
          forward: forwardEvidence.get(change.index),
        })),
        expectedFinalHashes,
      })
      authority.finishCommit(begun.lease, { succeeded: true })
      const postEditAuthorities = new Map(
        prepared.flatMap((change) => {
          if (change.afterContent === null) return []
          const committedAction = receipt.actions.find(
            (action) => action.index === change.index,
          )
          if (committedAction?.status !== 'committed') return []
          const postEditAuthority = buildFreshWholeFileMutationAuthority({
            canonicalPath:
              change.destination?.canonicalPath ?? change.source.canonicalPath,
            path: change.destinationPath ?? change.path,
            content: change.afterContent,
            confirmedAfterHash: committedAction.afterHash,
            capabilityIssuer,
          })
          return postEditAuthority
            ? ([[change.index, postEditAuthority] as const] as const)
            : []
        }),
      )
      return [
        {
          type: 'json',
          value: buildFileMutationResultFromReceiptV1(
            receipt,
            [],
            [...postEditAuthorities.values()].map(
              (authority) => authority.capability,
            ),
            new Map<number | string, string>(
              [...postEditAuthorities].map(([index, authority]) => [
                index,
                authority.afterContent,
              ]),
            ),
            new Map(
              [...postEditAuthorities].map(([index, authority]) => [
                index,
                authority.editAnchor,
              ]),
            ),
          ),
        },
      ]
    } catch (error) {
      // A mid-commit abort is not an I/O failure: it carries its own
      // 'cancelled' FilesystemError so the structured outcome stays honest,
      // while still reusing this rollback path verbatim.
      const message = error instanceof Error ? error.message : String(error)
      const commitError = acknowledgementPending
        ? filesystemError(
            'recovery_required',
            `Files were written, but the durable transaction acknowledgement must be reconciled: ${message}`,
            { retryable: false, recovery: 'inspect_rollback' },
          )
        : error instanceof TransactionAbortedError ||
            error instanceof TransactionRejectedError
          ? error.filesystemError
          : filesystemError('io_error', message)
      const rollbackFailures = new Map<number, FilesystemError>()
      const rollbackRestored = new Set<number>()
      const attemptedIndexes = new Set(attempted.map((change) => change.index))
      let rollbackAdmissionError: string | undefined
      if (durableIntentLog && attempted.length && !preserveForwardForRecovery) {
        const unowned = [...byChange.entries()].flatMap(([index, entries]) =>
          !attemptedIndexes.has(index) ||
          forwardEvidence.get(index)?.outcome === 'not_applied'
            ? entries.map((value) => value.index)
            : [],
        )
        try {
          const marker = await durableIntentLog.markRecoveryRequired?.(
            transactionId,
            durableEntries
              .map((_, index) => index)
              .filter((index) => !unowned.includes(index)),
            unowned,
          )
          if (!marker?.ok)
            rollbackAdmissionError =
              marker?.error ?? 'Recovery markers are unavailable.'
        } catch (markerError) {
          rollbackAdmissionError =
            markerError instanceof Error
              ? markerError.message
              : String(markerError)
        }
      }
      for (const change of preserveForwardForRecovery
        ? []
        : attempted.toReversed()) {
        // A refused adapter call did not acquire mutation ownership. Even an
        // identical foreign postimage must not authorize compensation.
        if (forwardEvidence.get(change.index)?.outcome === 'not_applied')
          continue
        try {
          if (rollbackAdmissionError)
            throw new Error(
              `Could not durably begin rollback: ${rollbackAdmissionError}`,
            )
          const staged = byChange.get(change.index)
          if (staged) {
            let restored = false
            let failure: unknown
            for (const { entry, index } of staged.toReversed()) {
              try {
                if (
                  (await restoreOwnedTransactionPath(
                    cwd,
                    fs,
                    entry,
                    correlations.get(change.index),
                    index,
                  )) > 0
                )
                  restored = true
              } catch (restoreError) {
                failure ??= restoreError
              }
            }
            if (failure !== undefined) throw failure
            if (restored) rollbackRestored.add(change.index)
          } else if (
            await rollbackPreparedTransactionChange(change, fs, authority)
          ) {
            rollbackRestored.add(change.index)
          }
        } catch (rollbackError) {
          rollbackFailures.set(
            change.index,
            filesystemError(
              'rollback_incomplete',
              rollbackError instanceof Error
                ? rollbackError.message
                : String(rollbackError),
              { retryable: false, recovery: 'inspect_rollback' },
            ),
          )
        }
      }
      authority.finishCommit(begun.lease, {
        succeeded: false,
        errorCode: acknowledgementPending
          ? 'RECOVERY_REQUIRED'
          : rollbackFailures.size > 0
            ? 'ROLLBACK_INCOMPLETE'
            : 'WRITE_FAILED',
      })
      // Cancel-on-exit: release the still-open operation registration on
      // every failure exit so `pruneTerminalOperations` can reclaim it.
      // `cancel` only transitions an 'open' operation, so it is a no-op once
      // the commit lease above finished.
      authority.cancel(operationId)
      const receipt = await authority.issueObservedFailureReceipt({
        operationId,
        callId: callId ?? operationId,
        transactionId: durableTransactionId,
        authorityTier: tier,
        status: acknowledgementPending
          ? 'acknowledgement_pending'
          : rollbackFailures.size > 0
            ? 'rollback_incomplete'
            : rollbackRestored.size > 0
              ? 'rolled_back'
              : 'failed',
        actions: prepared.map((change) => ({
          actionId: change.actionId,
          index: change.index,
          action: change.action,
          path: change.path,
          ...(change.destinationPath
            ? { destinationPath: change.destinationPath }
            : {}),
          status: acknowledgementPending
            ? 'forward_verified'
            : !attemptedIndexes.has(change.index)
              ? 'not_started'
              : rollbackFailures.has(change.index)
                ? 'rollback_failed'
                : rollbackRestored.has(change.index)
                  ? 'rolled_back'
                  : 'failed',
          beforeHash:
            change.beforeContent === null
              ? null
              : hashFileContent(change.beforeContent),
          ...(forwardEvidence.has(change.index)
            ? { forward: forwardEvidence.get(change.index) }
            : {}),
          ...(rollbackFailures.has(change.index)
            ? {
                error: rollbackFailures.get(change.index),
              }
            : {}),
        })),
      })
      // Confirm all preimages before acknowledging compensation, including
      // rejected and undispatched stages that no action acquired ownership of.
      let recoveryError: FilesystemError | undefined
      if (
        broker &&
        durableIntentLog &&
        !preserveForwardForRecovery &&
        rollbackFailures.size === 0
      ) {
        try {
          const aborted = await broker.withVerifiedTransactionAbort(
            transactionId,
            durableEntries,
            () =>
              durableIntentLog.abortTransaction(
                transactionId,
                `compensated ${commitError.code}`,
              ),
          )
          if (!aborted.ok) throw new Error(aborted.error)
        } catch (abortError) {
          const message =
            abortError instanceof Error
              ? abortError.message
              : String(abortError)
          recoveryError = filesystemError('recovery_required', message, {
            retryable: false,
            recovery: 'inspect_rollback',
          })
          logger?.warn(
            { operationId, transactionId, error: abortError },
            'Transaction abort remains unresolved',
          )
        }
      }
      logger?.error(
        {
          operationId,
          receiptId: receipt.receiptId,
          status: receipt.status,
          code: commitError.code,
          paths: prepared.map((change) => change.path),
          attemptedCount: attempted.length,
          confirmedForwardCount: [...forwardEvidence.values()].filter(
            (evidence) => evidence.outcome === 'applied',
          ).length,
          rollbackFailureCount: rollbackFailures.size,
          rollbackRestoredCount: rollbackRestored.size,
        },
        acknowledgementPending
          ? 'File transaction acknowledgement pending'
          : 'File transaction commit failed',
      )
      return [
        {
          type: 'json',
          value: buildFileMutationResultFromReceiptV1(
            receipt,
            recoveryError ? [commitError, recoveryError] : [commitError],
          ),
        },
      ]
    } finally {
      if (durableTransactionId)
        durableIntentLog?.releaseTransaction?.(durableTransactionId)
    }
  })
}

type AuthorizedPath = AuthorizedFilesystemPath

type PreparedTransactionChange = {
  index: number
  actionId: string
  action: 'create' | 'update' | 'delete' | 'move'
  path: string
  destinationPath?: string
  source: AuthorizedPath
  destination?: AuthorizedPath
  beforeContent: string | null
  destinationBeforeContent?: string | null
  afterContent: string | null
  patch?: string
  beforeMode?: number
}

async function captureDurableChange(
  change: PreparedTransactionChange,
  cwd: string,
  fs: CodebuffFileSystem,
): Promise<TransactionIntentEntry[]> {
  // Windows has no portable POSIX permission-bit recovery contract.
  const mode =
    process.platform === 'win32' || change.beforeMode === undefined
      ? undefined
      : change.beforeMode & 0o777
  const capture = async (
    target: AuthorizedPath,
    before: string | null,
    after: string | null,
    afterMode?: number,
  ) => {
    const { parent, fullPath } = await captureTransactionPath(
      cwd,
      fs,
      target.portablePath,
    )
    if (path.normalize(fullPath) !== path.normalize(target.canonicalPath)) {
      throw new Error(
        `Cannot bind durable transaction path to its authorized project target: ${target.portablePath}.`,
      )
    }
    const snapshot = await observeTransactionPath(
      cwd,
      fs,
      target.portablePath,
      parent,
    )
    const beforeHash = before === null ? null : hashFileContent(before)
    if (
      snapshot.hash !== beforeHash ||
      (before !== null && mode !== undefined && snapshot.mode !== mode)
    ) {
      throw new Error(
        `Transaction basis changed before durable admission: ${target.portablePath}.`,
      )
    }
    return {
      path: target.portablePath,
      parent,
      beforeHash,
      ...(before === null
        ? {}
        : {
            beforeBytes: before,
            ...(mode === undefined ? {} : { beforeMode: mode }),
          }),
      afterHash: after === null ? null : hashFileContent(after),
      ...(afterMode === undefined ? {} : { afterMode }),
    }
  }
  if (change.action === 'move') {
    // Reverse recovery recreates the source BEFORE removing the destination,
    // so either crash boundary retains at least one copy of the moved bytes.
    return [
      await capture(change.destination!, null, change.afterContent, mode),
      await capture(change.source, change.beforeContent, null),
    ]
  }
  return [
    await capture(
      change.source,
      change.beforeContent,
      change.afterContent,
      change.afterContent === null
        ? undefined
        : (mode ??
            (process.platform !== 'win32' &&
            fs.mutationAuthority === 'cooperative_cas'
              ? 0o600
              : undefined)),
    ),
  ]
}

type FilesystemFailureClass = {
  code: FilesystemError['code']
  retryable: boolean
  recovery: NonNullable<FilesystemError['recovery']>
  requiresFreshRead?: boolean
}

const DETERMINISTIC_BLOCKED_ERRNO = new Set(['EACCES', 'EPERM', 'EROFS'])
const DETERMINISTIC_PATH_ERRNO = new Set([
  'ENOTDIR',
  'EEXIST',
  'EISDIR',
  'ELOOP',
  'ENAMETOOLONG',
  'EINVAL',
])

/**
 * Decide whether an unexpected filesystem failure can succeed on an identical
 * retry. Marking a deterministic failure (missing path, permission, a file in
 * place of a directory, a protected or out-of-workspace target, a binary or
 * oversized file) as retryable makes an agent resend the same request forever,
 * so only genuinely transient or stale-state failures stay retryable.
 */
function classifyFilesystemFailure(error: unknown): FilesystemFailureClass {
  const errno =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined
  const message = error instanceof Error ? error.message : String(error)
  if (errno === 'ENOENT') {
    return { code: 'not_found', retryable: false, recovery: 'discover_path' }
  }
  if (errno && DETERMINISTIC_BLOCKED_ERRNO.has(errno)) {
    return { code: 'blocked', retryable: false, recovery: 'choose_new_path' }
  }
  if (errno && DETERMINISTIC_PATH_ERRNO.has(errno)) {
    return { code: 'io_error', retryable: false, recovery: 'choose_new_path' }
  }
  if (
    /not contained in the workspace|protected path|unverified parent|Cannot bind durable|require verified broker/i.test(
      message,
    )
  ) {
    return { code: 'blocked', retryable: false, recovery: 'choose_new_path' }
  }
  if (/UNSUPPORTED_BINARY/.test(message)) {
    return {
      code: 'binary',
      retryable: false,
      recovery: 'change_edit_strategy',
    }
  }
  if (/unsafe or oversized|exceeds the byte limit/i.test(message)) {
    return {
      code: 'resource_limit',
      retryable: false,
      recovery: 'change_edit_strategy',
    }
  }
  if (/basis changed|changed while reading|replaced parent/i.test(message)) {
    return {
      code: 'stale_state',
      retryable: true,
      recovery: 'read_again',
      requiresFreshRead: true,
    }
  }
  return { code: 'io_error', retryable: true, recovery: 'retry' }
}

function filesystemError(
  code: FilesystemError['code'],
  message: string,
  options: Pick<
    FilesystemError,
    'retryable' | 'requiresFreshRead' | 'recovery'
  > = { retryable: false },
): FilesystemError {
  return { code, message, ...options }
}

async function readOptionalText(
  fs: CodebuffFileSystem,
  filePath: string,
): Promise<string | null> {
  if (!(await fileExists({ filePath, fs }))) return null
  const raw = await fs.readFile(filePath)
  return decodeTransactionText(raw, filePath)
}

function decodeTransactionText(
  raw: string | NodeJS.ArrayBufferView,
  filePath: string,
): string {
  try {
    return captureTextDocument(
      typeof raw === 'string'
        ? raw
        : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    ).rawText
  } catch {
    throw new Error(
      `UNSUPPORTED_BINARY: ${filePath} is not valid UTF-8 text and cannot participate in a text transaction.`,
    )
  }
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  mapper: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (next < values.length) {
        const index = next++
        results[index] = await mapper(values[index]!, index)
      }
    }),
  )
  return results
}

async function prepareTransactionChange(
  entry: {
    change: FileChange
    source: AuthorizedPath
    destination?: AuthorizedPath
  },
  fs: CodebuffFileSystem,
  index: number,
): Promise<
  | { ok: true; change: PreparedTransactionChange }
  | { ok: false; error: FilesystemError }
> {
  const beforeContent = await readOptionalText(fs, entry.source.operationPath)
  const beforeMode =
    beforeContent === null
      ? undefined
      : (await fs.stat(entry.source.operationPath)).mode
  const freshnessHash =
    beforeContent === null ? null : getObservationContentHash(beforeContent)
  const expectedHash = entry.change.expectedHash
  if (expectedHash !== undefined && expectedHash !== freshnessHash) {
    return {
      ok: false,
      error: filesystemError(
        expectedHash === null ? 'already_exists' : 'stale_state',
        expectedHash === null
          ? `Create rejected for ${entry.source.portablePath}: the file already exists.`
          : `Mutation rejected for ${entry.source.portablePath}: the file changed after it was read.`,
      ),
    }
  }
  const expectedRawHash =
    'expectedRawHash' in entry.change ? entry.change.expectedRawHash : undefined
  const actualRawHash =
    beforeContent === null ? null : getExactContentHash(beforeContent)
  if (expectedRawHash !== undefined && expectedRawHash !== actualRawHash) {
    return {
      ok: false,
      error: filesystemError(
        expectedRawHash === null ? 'already_exists' : 'stale_state',
        expectedRawHash === null
          ? `Create rejected for ${entry.source.portablePath}: the file already exists.`
          : `Mutation rejected for ${entry.source.portablePath}: the exact bytes changed after it was read.`,
      ),
    }
  }

  if (entry.change.type === 'delete') {
    if (beforeContent === null) {
      return {
        ok: false,
        error: filesystemError('not_found', 'Delete source does not exist.'),
      }
    }
    return {
      ok: true,
      change: {
        index,
        actionId: crypto.randomUUID(),
        action: 'delete',
        path: entry.source.portablePath,
        source: entry.source,
        beforeContent,
        ...(beforeMode !== undefined ? { beforeMode } : {}),
        afterContent: null,
      },
    }
  }

  if (entry.change.type === 'move') {
    if (beforeContent === null || !entry.destination) {
      return {
        ok: false,
        error: filesystemError('not_found', 'Move source does not exist.'),
      }
    }
    const destinationBeforeContent = await readOptionalText(
      fs,
      entry.destination.operationPath,
    )
    if (destinationBeforeContent !== null) {
      return {
        ok: false,
        error: filesystemError(
          'already_exists',
          'Move destination already exists.',
        ),
      }
    }
    return {
      ok: true,
      change: {
        index,
        actionId: crypto.randomUUID(),
        action: 'move',
        path: entry.source.portablePath,
        destinationPath: entry.destination.portablePath,
        source: entry.source,
        destination: entry.destination,
        beforeContent,
        ...(beforeMode !== undefined ? { beforeMode } : {}),
        destinationBeforeContent,
        afterContent: beforeContent,
      },
    }
  }

  if (entry.change.type === 'patch' && beforeContent === null) {
    return {
      ok: false,
      error: filesystemError('not_found', 'Patch target does not exist.'),
    }
  }
  const afterContent =
    entry.change.type === 'file'
      ? entry.change.content
      : applyPatch(beforeContent ?? '', entry.change.content)
  if (afterContent === false) {
    return {
      ok: false,
      error: filesystemError('application_rejected', 'Patch did not apply.'),
    }
  }
  decodeTransactionText(afterContent, entry.source.operationPath)
  return {
    ok: true,
    change: {
      index,
      actionId: crypto.randomUUID(),
      action: beforeContent === null ? 'create' : 'update',
      path: entry.source.portablePath,
      source: entry.source,
      beforeContent,
      ...(beforeMode !== undefined ? { beforeMode } : {}),
      afterContent,
      ...(entry.change.type === 'patch' ? { patch: entry.change.content } : {}),
    },
  }
}

function nativeTransactionFiles(changes: readonly PreparedTransactionChange[]): NativeTransactionFile[] {
  const requireParent = Boolean(getScopedWriterMutationConstraint())
  return changes.flatMap((change): NativeTransactionFile[] => {
    const source = {
      path: change.source.operationPath,
      requireParent,
      basis: change.beforeContent === null ? null : hashFileContent(change.beforeContent),
      content: change.afterContent,
    }
    if (change.action !== 'move') return [source]
    return [
      { path: change.destination!.operationPath, basis: null, content: change.afterContent, requireParent, mode: change.beforeMode },
      { ...source, content: null },
    ]
  })
}

async function commitPreparedTransactionChange(
  change: PreparedTransactionChange,
  fs: CodebuffFileSystem,
  authority: ReturnType<typeof getDefaultFilesystemAuthority>,
  transactionOptions?: TransactionForwardOptions,
): Promise<boolean> {
  if (change.action === 'delete') {
    const expectedHash = hashFileContent(change.beforeContent!)
    const deleted = await authority.conditionalDelete(
      change.source,
      expectedHash,
      transactionOptions,
    )
    if (deleted.supported) {
      return deleted.result.applied
    } else throw new Error('Conditional delete is unsupported')
  }
  if (change.action === 'move') {
    if (!getScopedWriterMutationConstraint()) {
      await fs.mkdir(path.dirname(change.destination!.operationPath), {
        recursive: true,
      })
    }
    const moved = await authority.conditionalMove(
      change.source,
      change.destination!,
      hashFileContent(change.beforeContent!),
      transactionOptions,
    )
    if (!moved.supported) throw new Error('Conditional move is unsupported')
    return moved.result.applied
  }
  if (!getScopedWriterMutationConstraint()) {
    await fs.mkdir(path.dirname(change.source.operationPath), { recursive: true })
  }
  if (change.action === 'create') {
    try {
      const created = await authority.createExclusive(
        change.source,
        change.afterContent!,
        transactionOptions,
      )
      if (!created.supported) throw new Error('Exclusive create is unsupported')
      return true
    } catch (error) {
      // Exclusive-create adapters report a no-write conflict with EEXIST.
      // The destination may now contain an identical foreign postimage.
      if (
        error &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'EEXIST'
      )
        return false
      throw error
    }
  }
  const expectedHash = hashFileContent(change.beforeContent!)
  const committed = await authority.conditionalCommit(
    change.source,
    change.afterContent!,
    { state: 'present', hash: expectedHash },
    transactionOptions,
  )
  if (committed.supported) {
    return committed.result.applied
  }
  throw new Error('Conditional commit is unsupported')
}

function expectedTransactionChangeHashes(
  change: PreparedTransactionChange,
): Record<string, string | null> {
  return change.action === 'move'
    ? {
        [change.path]: null,
        [change.destinationPath!]: hashFileContent(change.afterContent!),
      }
    : {
        [change.path]:
          change.afterContent === null
            ? null
            : hashFileContent(change.afterContent),
      }
}

async function observeTransactionChangeHashes(
  change: PreparedTransactionChange,
  authority: ReturnType<typeof getDefaultFilesystemAuthority>,
): Promise<Record<string, string | null>> {
  const hashes: Record<string, string | null> = {}
  for (const authorized of [
    change.source,
    ...(change.destination ? [change.destination] : []),
  ]) {
    try {
      const snapshot = await authority.snapshot(authorized)
      hashes[authorized.portablePath] =
        snapshot.state === 'present' ? snapshot.hash : null
    } catch {
      // An unavailable observation is neither an absent file nor owned work.
    }
  }
  return hashes
}

async function rollbackPreparedTransactionChange(
  change: PreparedTransactionChange,
  fs: CodebuffFileSystem,
  authority: ReturnType<typeof getDefaultFilesystemAuthority>,
): Promise<boolean> {
  if (change.action === 'delete') {
    const current = await authority.snapshot(change.source)
    if (
      current.state === 'present' &&
      current.hash === hashFileContent(change.beforeContent!)
    ) {
      return false
    }
    if (!getScopedWriterMutationConstraint()) {
      await fs.mkdir(path.dirname(change.source.operationPath), {
        recursive: true,
      })
    }
    const restored = await authority.createExclusive(
      change.source,
      change.beforeContent!,
    )
    if (!restored.supported) {
      throw new Error('Exclusive rollback recreation is unsupported')
    }
    if (change.beforeMode !== undefined && fs.setMode) {
      await fs.setMode(change.source.operationPath, change.beforeMode)
    }
    return true
  }
  if (change.action === 'move') {
    const [sourceState, destinationState] = await Promise.all([
      authority.snapshot(change.source),
      authority.snapshot(change.destination!),
    ])
    if (
      sourceState.state === 'present' &&
      sourceState.hash === hashFileContent(change.beforeContent!) &&
      destinationState.state === 'absent'
    ) {
      return false
    }
    const restored = await authority.conditionalMove(
      change.destination!,
      change.source,
      hashFileContent(change.afterContent!),
    )
    if (!restored.supported) {
      throw new Error('Conditional rollback move is unsupported')
    }
    if (!restored.result.applied) {
      throw new Error(
        'Rollback conflict: moved paths no longer match transaction-owned state',
      )
    }
    return true
  }
  if (change.beforeContent === null) {
    const current = await authority.snapshot(change.source)
    if (current.state === 'absent') return false
    const removed = await authority.conditionalDelete(
      change.source,
      hashFileContent(change.afterContent!),
    )
    if (!removed.supported) {
      throw new Error('Conditional rollback delete is unsupported')
    }
    if (!removed.result.applied) {
      throw new Error(
        'Rollback conflict: created file no longer matches transaction-owned state',
      )
    }
    return true
  } else {
    const current = await authority.snapshot(change.source)
    if (
      current.state === 'present' &&
      current.hash === hashFileContent(change.beforeContent)
    ) {
      return false
    }
    const restored = await authority.conditionalCommit(
      change.source,
      change.beforeContent,
      { state: 'present', hash: hashFileContent(change.afterContent!) },
    )
    if (!restored.supported) {
      throw new Error('Conditional rollback commit is unsupported')
    }
    if (!restored.result.applied) {
      throw new Error(
        'Rollback conflict: updated file no longer matches transaction-owned state',
      )
    }
    return true
  }
}

function validatePreparedTransactionResources(
  prepared: readonly PreparedTransactionChange[],
): { index: number; error: FilesystemError } | null {
  let preparedBytes = 0
  let rollbackBytes = 0
  for (const change of prepared) {
    const beforeBytes =
      change.beforeContent === null
        ? 0
        : Buffer.byteLength(change.beforeContent)
    const afterBytes =
      change.afterContent === null ? 0 : Buffer.byteLength(change.afterContent)
    if (
      beforeBytes > MAX_TRANSACTION_FILE_BYTES ||
      afterBytes > MAX_TRANSACTION_FILE_BYTES
    ) {
      return {
        index: change.index,
        error: filesystemError(
          'resource_limit',
          `Transaction file ${change.path} exceeds the ${MAX_TRANSACTION_FILE_BYTES}-byte per-file limit. Split the work or use a bounded range edit.`,
          { retryable: true, recovery: 'split_transaction' },
        ),
      }
    }
    preparedBytes += beforeBytes + afterBytes
    rollbackBytes += beforeBytes
    if (preparedBytes > MAX_TRANSACTION_PREPARED_BYTES) {
      return {
        index: change.index,
        error: filesystemError(
          'resource_limit',
          `Prepared transaction state exceeds the ${MAX_TRANSACTION_PREPARED_BYTES}-byte limit. Split the transaction into bounded groups.`,
          { retryable: true, recovery: 'split_transaction' },
        ),
      }
    }
    if (rollbackBytes > MAX_TRANSACTION_ROLLBACK_BYTES) {
      return {
        index: change.index,
        error: filesystemError(
          'resource_limit',
          `Transaction rollback state exceeds the ${MAX_TRANSACTION_ROLLBACK_BYTES}-byte limit. Split the transaction into bounded groups.`,
          { retryable: true, recovery: 'split_transaction' },
        ),
      }
    }
  }
  return null
}

function standaloneTransactionFailureResult(
  error: FilesystemError,
): CodebuffToolOutput<'edit_transaction'> {
  return [
    {
      type: 'json',
      value: fileMutationResultV1Schema.parse({
        kind: 'file_mutation_result',
        version: 1,
        operationId: crypto.randomUUID(),
        outcome: 'not_applied',
        actions: [],
        authorityTier: null,
        errors: [error],
        freshCapabilities: [],
      }),
    },
  ]
}

/**
 * P2-T5: the durable transaction-intent id is derived deterministically from
 * the operation id so the intent log and every receipt issued while a durable
 * record exists stamp the SAME id without threading it through every call
 * site. Receipts issued with NO durable record behind them (not_started
 * receipts, single-file commits, commits whose tx_begin failed) stamp no
 * transactionId: the CommitReceiptV1 field documents a durable
 * transaction-intent id, not an operation-scoped alias.
 */
function transactionIdForOperation(operationId: string): string {
  return `tx-${operationId}`
}

function transactionFailureResult(params: {
  authority: ReturnType<typeof getDefaultFilesystemAuthority>
  callId: string
  operationId: string
  changes: FileChange[]
  authorityTier: 'portable_path' | 'conditional_commit'
  failedIndex: number
  error: FilesystemError
}): CodebuffToolOutput<'edit_transaction'> {
  // No transactionId: every transactionFailureResult path runs BEFORE the
  // durable intent record exists, and the CommitReceiptV1 transactionId
  // documents a durable transaction-intent id — a not_started receipt must
  // not carry a dangling id no intent record can answer for.
  const receipt = params.authority.issueNotStartedReceipt({
    operationId: params.operationId,
    callId: params.callId,
    authorityTier: params.authorityTier,
    actions: params.changes.map((change, index) => ({
      actionId: `${params.operationId}:${index}`,
      index,
      action:
        change.type === 'delete' || change.type === 'move'
          ? change.type
          : change.expectedHash === null
            ? 'create'
            : 'update',
      path: change.path,
      ...(change.type === 'move'
        ? { destinationPath: change.destinationPath }
        : {}),
      beforeHash: null,
      ...(index === params.failedIndex ? { error: params.error } : {}),
    })),
  })
  return [
    {
      type: 'json',
      value: fileMutationResultV1Schema.parse({
        kind: 'file_mutation_result',
        version: 1,
        operationId: params.operationId,
        outcome: 'not_applied',
        actions: params.changes.map((change, index) => ({
          actionId: `${params.operationId}:${index}`,
          index,
          action:
            change.type === 'delete' || change.type === 'move'
              ? change.type
              : change.expectedHash === null
                ? 'create'
                : 'update',
          path: change.path,
          ...(change.type === 'move'
            ? { destinationPath: change.destinationPath }
            : {}),
          outcome: 'not_applied',
          beforeHash: null,
          afterHash: null,
          ...(index === params.failedIndex ? { error: params.error } : {}),
        })),
        authorityTier: params.authorityTier,
        receiptId: receipt.receiptId,
        authorityReceipt: receipt,
        errors: [params.error],
        freshCapabilities: [],
      }),
    },
  ]
}

async function applyChange(params: {
  change: FileContentChange
  resolvedPath: ResolvedOperationPath
  fs: CodebuffFileSystem
  cwd: string
  signal?: AbortSignal
  fileFilter?: FileFilter
  callId?: string
  filesystemPolicy?: FilesystemAuthorityPolicy
  expectedExactHash?: string | null
  logger?: Logger
}): Promise<ApplyChangeResult> {
  const {
    change,
    resolvedPath,
    fs,
    cwd,
    signal,
    fileFilter,
    callId,
    filesystemPolicy,
    expectedExactHash,
    logger,
  } = params
  const { content, type } = change
  const { operationPath: fullPath, relativePath } = resolvedPath
  const authority = getDefaultFilesystemAuthority(
    cwd,
    fs,
    fileFilter,
    filesystemPolicy,
  )
  const authorizedOperation =
    change.expectedHash === null ? ('create' as const) : ('overwrite' as const)
  const authorization = await authority.authorizePath(
    change.path,
    authorizedOperation,
  )
  if (!authorization.allowed) {
    return {
      status: 'invalid',
      file: relativePath,
      // Path policy blocked the mutation before any lock, read, or snapshot, so
      // nothing about the target was observed. Report the unobserved state
      // instead of issuing a second filesystem probe on a path the policy just
      // refused: an unguarded write to a blocked path is reported as the
      // 'create' it is not known to overwrite, and a guarded change still keeps
      // the action implied by its own guard below.
      exists: false,
      error: filesystemError(
        'blocked',
        `Mutation denied for ${relativePath}: ${authorization.code}.`,
      ),
    }
  }
  const portablePath = authorization.path.portablePath
  const operationId = crypto.randomUUID()
  authority.registerOperation({
    id: operationId,
    kind: authorizedOperation,
    paths: [authorization.path],
  })

  // Carries the in-lock observation out to the failure paths below so no
  // caller has to re-stat the target after the lock is released.
  let observedExists = false
  try {
    return await authority.withAuthorizedPathLocks(
      [authorization.path],
      async () => {
        const initialSnapshot = await authority.snapshot(authorization.path)
        if (initialSnapshot.state === 'unavailable') {
          throw new MutationApplicationError(
            filesystemError(
              'io_error',
              `Could not read ${relativePath}: ${initialSnapshot.code}.`,
              { retryable: true, recovery: 'retry' },
            ),
          )
        }
        const exists = initialSnapshot.state === 'present'
        observedExists = exists
        const oldContent = exists
          ? decodeTransactionText(await fs.readFile(fullPath), fullPath)
          : null
        const beforeHash =
          initialSnapshot.state === 'present' ? initialSnapshot.hash : null
        const freshnessHash =
          oldContent === null ? null : getObservationContentHash(oldContent)
        if (
          change.expectedHash !== undefined &&
          change.expectedHash !== freshnessHash
        ) {
          throw new MutationApplicationError(
            filesystemError(
              change.expectedHash === null ? 'already_exists' : 'stale_state',
              change.expectedHash === null
                ? `Create rejected for ${relativePath}: the file already exists.`
                : `Update rejected for ${relativePath}: the file changed after it was read.`,
              change.expectedHash === null
                ? { retryable: false, recovery: 'choose_new_path' }
                : {
                    retryable: true,
                    requiresFreshRead: true,
                    recovery: 'read_again',
                  },
            ),
          )
        }
        const actualRawHash =
          oldContent === null ? null : getExactContentHash(oldContent)
        if (
          change.expectedRawHash !== undefined &&
          (change.expectedRawHash !== actualRawHash ||
            change.expectedRawHash !== beforeHash)
        ) {
          throw new MutationApplicationError(
            filesystemError(
              change.expectedRawHash === null
                ? 'already_exists'
                : 'stale_state',
              change.expectedRawHash === null
                ? `Create rejected for ${relativePath}: the file already exists.`
                : `Update rejected for ${relativePath}: the exact bytes changed after it was read.`,
              {
                retryable: true,
                requiresFreshRead: true,
                recovery: 'read_again',
              },
            ),
          )
        }
        // `expectedHash` above is LF-normalized, so a purely CRLF<->LF
        // external rewrite passes it. A caller that spliced raw bytes read
        // outside this lock also pins the byte-exact content it observed, so
        // such a rewrite cannot be silently overwritten with the terminators
        // that read saw.
        if (
          expectedExactHash !== undefined &&
          expectedExactHash !== actualRawHash
        ) {
          throw new MutationApplicationError(
            filesystemError(
              'stale_state',
              `Update rejected for ${relativePath}: the exact bytes changed after the file was read.`,
              {
                retryable: true,
                requiresFreshRead: true,
                recovery: 'read_again',
              },
            ),
          )
        }
        if (type === 'patch' && oldContent === null) {
          authority.cancel(operationId)
          return {
            status: 'patchFailed',
            file: relativePath,
            patch: content,
            exists,
            error: filesystemError(
              'not_found',
              `Patch target ${relativePath} does not exist.`,
              { retryable: true, recovery: 'discover_path' },
            ),
          }
        }

        const newContent =
          type === 'file' ? content : applyPatch(oldContent ?? '', content)
        if (newContent === false) {
          authority.cancel(operationId)
          return {
            status: 'patchFailed',
            file: relativePath,
            patch: content,
            exists,
            error: filesystemError(
              'application_rejected',
              `Patch context did not match ${relativePath}.`,
              {
                retryable: true,
                requiresFreshRead: true,
                recovery: 'read_again',
              },
            ),
          }
        }
        decodeTransactionText(newContent, fullPath)
        const commitAuthorization = await authority.authorizeCommit(
          authorization.path,
          exists ? 'overwrite' : 'create',
        )
        if (!commitAuthorization.allowed) {
          throw new Error(`Commit denied: ${commitAuthorization.code}`)
        }
        if (signal?.aborted) {
          throw signal.reason instanceof Error
            ? signal.reason
            : new Error('Mutation cancelled before commit')
        }
        const begun = authority.beginCommit(operationId)
        if (!begun.begun) {
          throw new Error(`Mutation could not begin: ${begun.state}`)
        }
        try {
          if (!exists) {
            if (!getScopedWriterMutationConstraint() && !usesNativeRepositoryWriter(fs)) {
              await fs.mkdir(path.dirname(fullPath), { recursive: true })
            }
            const created = await authority.createExclusive(
              commitAuthorization.path,
              newContent,
            )
            if (!created.supported) {
              throw new Error('Exclusive create is unsupported')
            }
          } else {
            const committed = await authority.conditionalCommit(
              commitAuthorization.path,
              newContent,
              { state: 'present', hash: beforeHash! },
            )
            if (committed.supported) {
              if (!committed.result.applied) {
                throw new MutationApplicationError(
                  filesystemError(
                    'stale_state',
                    `Update rejected for ${relativePath}: the file changed immediately before commit.`,
                    {
                      retryable: true,
                      requiresFreshRead: true,
                      recovery: 'read_again',
                    },
                  ),
                )
              }
            } else {
              throw new MutationApplicationError(
                filesystemError(
                  'unsupported',
                  `Update rejected for ${relativePath}: this filesystem adapter does not provide conditional commit. No files were changed.`,
                  { retryable: false },
                ),
              )
            }
          }
        } catch (error) {
          authority.finishCommit(begun.lease, {
            succeeded: false,
            errorCode:
              error instanceof Error
                ? error.name.toUpperCase()
                : 'WRITE_FAILED',
          })
          throw error
        }

        const expectedFinalHash = hashFileContent(newContent)
        const authorityTier =
          exists && fs.conditionalCommit
            ? ('conditional_commit' as const)
            : ('portable_path' as const)
        const authorityReceipt = await authority.issueCommittedReceipt({
          operationId,
          callId: callId ?? operationId,
          authorityTier,
          actions: [
            {
              actionId: `${operationId}:0`,
              index: 0,
              action: exists ? 'update' : 'create',
              path: portablePath,
              beforeHash,
            },
          ],
          expectedFinalHashes: { [portablePath]: expectedFinalHash },
        })
        authority.finishCommit(begun.lease, { succeeded: true })
        const afterHash = authorityReceipt.actions[0]!.afterHash!
        return {
          status: exists ? 'modified' : 'created',
          file: portablePath,
          operationId,
          beforeHash,
          afterHash,
          authorityTier,
          authorityReceipt,
          finalContent: newContent,
          canonicalPath: commitAuthorization.path.canonicalPath,
        }
      },
    )
  } catch (error) {
    // Release the still-open registration on every pre-commit failure path
    // (unavailable snapshot, stale/already-exists guard, denied commit, failed
    // lease start, cancellation). `cancel` only transitions an 'open'
    // operation, so it is a no-op once a commit lease was begun and finished,
    // and `pruneTerminalOperations` can then reclaim the entry.
    authority.cancel(operationId)
    const unconfirmed = error instanceof NativeCommitUnconfirmed
    const filesystemFailure =
      error instanceof MutationApplicationError
        ? error.filesystemError
        : unconfirmed
          ? filesystemError('recovery_required', error.message, { retryable: false })
          : signal?.aborted
          ? filesystemError(
              'cancelled',
              `Mutation cancelled for ${relativePath}.`,
              { retryable: true, recovery: 'retry' },
            )
          : (() => {
              const failure = classifyFilesystemFailure(error)
              return filesystemError(
                failure.code,
                `Mutation failed for ${relativePath}: ${error instanceof Error ? error.message : String(error)}`,
                {
                  retryable: failure.retryable,
                  recovery: failure.recovery,
                  ...(failure.requiresFreshRead
                    ? { requiresFreshRead: true }
                    : {}),
                },
              )
            })()
    logger?.error(
      {
        path: relativePath,
        type,
        byteLength: Buffer.byteLength(content),
        code: filesystemFailure.code,
      },
      'File mutation failed',
    )
    return {
      status: 'invalid',
      ...(unconfirmed ? { unconfirmed: true as const } : {}),
      file: relativePath,
      exists: observedExists,
      error: filesystemFailure,
    }
  }
}

class MutationApplicationError extends Error {
  constructor(readonly filesystemError: FilesystemError) {
    super(filesystemError.message)
    this.name = 'MutationApplicationError'
  }
}

/**
 * A mid-commit AbortSignal abort, thrown from the per-change commit loop so
 * the existing catch block runs the shared rollback path (in-memory rollback,
 * failure receipt, durable tx_abort marker) instead of duplicating it.
 * Carries the structured 'cancelled' FilesystemError the rolled-back outcome
 * reports, so the result is not misattributed to an io_error.
 */
class TransactionAbortedError extends Error {
  constructor(readonly filesystemError: FilesystemError) {
    super(filesystemError.message)
    this.name = 'TransactionAbortedError'
  }
}

class TransactionRejectedError extends Error {
  constructor(readonly filesystemError: FilesystemError) {
    super(filesystemError.message)
    this.name = 'TransactionRejectedError'
  }
}
