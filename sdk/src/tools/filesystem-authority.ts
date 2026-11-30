import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  commitReceiptV1Schema,
  type CommitActionReceiptV1,
  type CommitReceiptV1,
} from '@codebuff/common/tools/results/filesystem'

import { getWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import {
  verifyWriterMutationPath,
  WRITER_SCOPE_ERROR,
} from '@codebuff/agent-runtime/util/writer-scope'
import { captureHostMutationBroker } from '../services/host-filesystem'
import type {
  CodebuffConditionalCommitResult,
  CodebuffConditionalDeleteResult,
  CodebuffConditionalMoveResult,
  CodebuffFileContent,
  CodebuffFileSystem,
} from '@codebuff/common/types/filesystem'
import {
  getFilesystemSandbox,
  isSandboxSensitivePath,
} from '@codebuff/common/util/filesystem-sandbox'

import {
  isSafeProjectRelativePath,
  resolveFilePathForFileSystemOperation,
  type ResolvedOperationPath,
} from './path-utils'
import type { FileFilter } from './read-files'
import type { TransactionForwardOptions } from '../services/transaction-mutation-proof'

export const MAX_COMMIT_RECEIPTS_PER_RUN = 1000
const MAX_REGISTERED_OPERATIONS_PER_RUN = 1000

/**
 * Exact file shape produced by `getBackgroundJobFilePath` in
 * `./background-jobs` (`openbuff-<jobId>.log` / `.json` in the OS temp dir),
 * mirroring `BACKGROUND_JOB_FILE_PATTERN` in `./read-logs`.
 */
const BACKGROUND_JOB_FILE_PATTERN = /^openbuff-(.+)\.(?:log|json)$/

/**
 * Exact directory shape created by `agents/tmux-cli.ts`
 * (`/tmp/tmux-captures-<session>/`). Captures are verification evidence the
 * PARENT agent reads back, so they stay read-only for the same reason live job
 * artifacts do.
 */
const TMUX_CAPTURE_DIR_PATTERN = /^tmux-captures-.+$/

/**
 * Win32 aliasing guard for the owned-temp refusals below: the OS strips
 * trailing dots/spaces from EVERY path segment, so the lexical alias
 * `<tmp>/payload.sh ` creates the real `payload.sh` while
 * `path.extname('payload.sh ')` is `.sh ` and misses
 * `OWNED_TEMP_REFUSED_EXTENSIONS` — and an aliased
 * `<tmp>/openbuff-job-1.log ` basename or `<tmp>/tmux-captures-x /` segment
 * would dodge `BACKGROUND_JOB_FILE_PATTERN` / `TMUX_CAPTURE_DIR_PATTERN` the
 * same way. Splits on BOTH separators (win32 `path.sep` is a backslash),
 * strips trailing dots/spaces from every segment, and joins with '/'. Mirrors
 * `refusesWin32AliasedSensitivePath` in
 * `common/src/util/project-path-containment.ts` so the two cannot drift in
 * approach; a no-op when no segment carries a trailing dot/space (the common
 * case, and the universal case on POSIX).
 */
function win32NormalizeSegments(value: string): string {
  return value
    .split(/[\\/]+/)
    .map((segment) => segment.replace(/[ .]+$/, ''))
    .join('/')
}

/**
 * Owned temp space is exempt from the terminal command policy's outside-path
 * check (every `/tmp/...` token is allowed there), so a tool-side write of an
 * executable-extension basename would turn a plain file write into arbitrary
 * command execution. Refuse those basenames instead of relying on the terminal
 * policy to catch them later.
 *
 * This is now the ONLY defense against a file-changing tool staging a script
 * or natively-executable binary anywhere under an OS temp root for a later
 * command to execute. Containment
 * in `common/src/util/project-path-containment.ts` admits the whole temp root
 * and no longer excludes any name — including the chmod +x'd tmux helper
 * script `tmux-helper-<session>.sh`, which run_terminal_command executes.
 * Interpreter scripts are covered for the same reason: read-only terminal
 * profiles refuse interpreter one-liners (`node -e`, `python3 -c`) but permit
 * `node /tmp/x.js` / `python3 /tmp/x.py`, and the same `/tmp/...` token
 * exemption carries that command — so a staged `.js`/`.py` file would be
 * executed one step later. Removing or narrowing this set therefore re-opens
 * a terminal-policy bypass; do not weaken it, and keep the refusal applied to
 * create/overwrite/move.
 */
const OWNED_TEMP_REFUSED_EXTENSIONS = new Set([
  '.sh',
  '.bash',
  '.zsh',
  '.ksh',
  '.command',
  '.bat',
  '.cmd',
  '.ps1',
  // Interpreter-executed extensions (`node <file>`, `python3 <file>`, ...).
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.py',
  '.pyw',
  '.pl',
  '.rb',
  '.lua',
  '.php',
  '.r',
  '.jl',
  '.tcl',
  // Natively-executable binaries and loadable images need no interpreter
  // invocation step for a policy to catch: direct exec, `java -jar`,
  // `dlopen`, and wasm runtimes all execute a staged file of one of these
  // shapes.
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.com',
  '.msi',
  '.jar',
  '.wasm',
  '.appimage',
])

/**
 * Single append+trim path for a bounded receipt log, shared by
 * `recordCanonicalReceipt` and `retainReceipt`. The splice form drops however
 * many entries are over the cap (a lone `shift()` drops exactly one and can
 * leave the array over cap), so the log stays bounded by whatever cap the
 * caller passes.
 */
function appendBounded<T>(list: T[], item: T, cap: number): void {
  list.push(item)
  if (list.length > cap) {
    list.splice(0, list.length - cap)
  }
}

export type FilesystemCapability =
  | 'baseline'
  | 'range_read'
  | 'text_range_read'
  | 'conditional_commit'
  | 'conditional_delete'
  | 'conditional_move'
  | 'exclusive_create'

export type FilesystemCapabilitySnapshot = Readonly<{
  tier: 'baseline' | 'enhanced' | 'cooperative' | 'atomic'
  capabilities: ReadonlySet<FilesystemCapability>
}>

export type FilesystemOperationKind =
  | 'read'
  | 'create'
  | 'overwrite'
  | 'delete'
  | 'move'

export type FilesystemPolicyPhase = 'resolve' | 'commit'

export type FilesystemPolicyContext = Readonly<{
  operation: FilesystemOperationKind
  phase: FilesystemPolicyPhase
  portablePath: string
  canonicalPath: string
  canonicalParentPath: string
}>

export type FilesystemPolicyDecision = Readonly<{
  allowed: boolean
  code?: string
  redactPath?: boolean
}>

export type FilesystemAuthorityPolicy = Readonly<{
  name: string
  evaluate: (
    context: FilesystemPolicyContext,
  ) => FilesystemPolicyDecision | Promise<FilesystemPolicyDecision>
}>

export function composeFilesystemPolicies(
  ...policies: readonly FilesystemAuthorityPolicy[]
): FilesystemAuthorityPolicy {
  if (policies.length === 0) {
    throw new Error('FilesystemAuthority requires at least one policy')
  }
  return {
    name: policies.map((policy) => policy.name).join('+'),
    async evaluate(context) {
      let redactPath = false
      for (const policy of policies) {
        const decision = await policy.evaluate(context)
        redactPath ||= decision.redactPath === true
        if (!decision.allowed) return { ...decision, redactPath }
      }
      return { allowed: true, redactPath }
    },
  }
}

export const allowAllFilesystemPolicy: FilesystemAuthorityPolicy = {
  name: 'allow-all',
  evaluate: () => ({ allowed: true }),
}

export type AuthorizedFilesystemPath = Readonly<{
  lexicalPath: string
  canonicalPath: string
  canonicalParentPath: string
  portablePath: string
  operationPath: string
  redactPath: boolean
  scope: 'project' | 'owned-temp' | 'host'
}>

export type PathAuthorizationResult =
  | { allowed: true; path: AuthorizedFilesystemPath }
  | { allowed: false; code: string }

export type OptionalCapabilityResult<T> =
  | { supported: true; result: T }
  | { supported: false; reason: 'unsupported' }

export type FileSnapshot =
  | Readonly<{ state: 'absent' }>
  | Readonly<{ state: 'present'; hash: string; byteLength: number }>
  | Readonly<{ state: 'unavailable'; code: string }>

export type ExpectedFileState =
  | Readonly<{ state: 'absent' }>
  | Readonly<{ state: 'present'; hash: string }>

export type ExpectedStateValidation = Readonly<{
  matches: boolean
  actual: FileSnapshot
}>

export type CommitLeaseState =
  | 'open'
  | 'committing'
  | 'committed'
  | 'failed'
  | 'cancelled'

export type RegisteredFilesystemOperation = Readonly<{
  id: string
  kind: FilesystemOperationKind
  state: CommitLeaseState
  portablePaths: readonly string[]
}>

export type CommitLease = Readonly<{
  operationId: string
  token: number
}>

export type CommitReceipt = Readonly<{
  operationId: string
  outcome: 'committed' | 'failed' | 'cancelled'
  paths: readonly Readonly<{
    label: string
    fingerprint: string
  }>[]
  error?: Readonly<{ code: string }>
}>

type MutableOperation = {
  id: string
  kind: FilesystemOperationKind
  state: CommitLeaseState
  paths: readonly AuthorizedFilesystemPath[]
  leaseToken?: number
}

type LockEntry = {
  tail: Promise<void>
  users: number
}

// Only this module's default authority wrapper can inherit a registered
// broker from its exact input adapter. Prototype copies are not registered.
const authorityBrokerBindings = new WeakMap<
  CodebuffFileSystem,
  NonNullable<ReturnType<typeof captureHostMutationBroker>>
>()

export class FilesystemAuthority {
  readonly capabilities: FilesystemCapabilitySnapshot

  private readonly operations = new Map<string, MutableOperation>()
  private readonly receipts: CommitReceipt[] = []
  private readonly canonicalReceipts: CommitReceiptV1[] = []
  private readonly locks = new Map<string, LockEntry>()
  private nextLeaseToken = 1

  constructor(
    readonly projectRoot: string,
    readonly fileSystem: CodebuffFileSystem,
    readonly policy: FilesystemAuthorityPolicy,
  ) {
    if (!policy) throw new Error('FilesystemAuthority requires a policy')
    this.capabilities = detectFilesystemCapabilities(fileSystem)
  }

  async authorizePath(
    input: string,
    operation: FilesystemOperationKind,
    phase: FilesystemPolicyPhase = 'resolve',
  ): Promise<PathAuthorizationResult> {
    if (!isSafeProjectRelativePath(input, this.fileSystem.hostReadPolicy)) {
      return { allowed: false, code: 'path_outside_project' }
    }
    const followFinalSymlink = operation !== 'create' && operation !== 'delete'
    const resolved = await resolveFilePathForFileSystemOperation(
      this.projectRoot,
      input,
      this.fileSystem,
      { followFinalSymlink },
    )
    if (!resolved) return { allowed: false, code: 'path_outside_project' }
    if (getWriterMutationConstraint() && !(await this.permitsWriterPath({
      portablePath: toPortablePath(resolved.relativePath),
      canonicalPath: resolved.realFullPath,
      operationPath: resolved.operationPath,
      scope: resolved.scope,
    }))) {
      return { allowed: false, code: WRITER_SCOPE_ERROR }
    }

    // The owned-temp scope covers ANY path strictly inside an OS temp root, and
    // it is mutable so tools can manage their own scratch artifacts (mkdtemp
    // dirs and their contents, plus ordinary temp files): create, overwrite,
    // delete and move are permitted there. The exceptions refused below are
    // live background-job log/metadata files, tmux capture evidence, and
    // executable-extension basenames.
    // /tmp is world-writable, so owned-temp mutations rely on (i) STRICTLY
    // INSIDE temp-root containment with a SINGLE realpath dereference, both
    // validated in `common/src/util/project-path-containment.ts` (there is no
    // longer any owned-name pattern doing part of this work), (ii) the
    // fail-closed mandatory-sensitive refusal in that same resolver, which is
    // what keeps `<tmp>/.env` and `<tmp>/credentials.json` unwritable, (iii)
    // the refusals in `ownedTempMutationRefusal` below, and (iv) the same
    // conditional-commit / expected-state revalidation every project write
    // goes through.
    const ownedTempRefusal = this.ownedTempMutationRefusal(resolved, operation)
    if (ownedTempRefusal) return ownedTempRefusal

    return this.toAuthorizedPath(resolved, operation, phase)
  }

  /**
   * A move must stay within one scope. Crossing the project/owned-temp boundary
   * would either import unreviewed temp content into the project tree (escaping
   * the gate/review path that project files go through) or export project
   * content into a world-writable temp namespace.
   */
  authorizeMovePair(
    source: AuthorizedFilesystemPath,
    destination: AuthorizedFilesystemPath,
  ): { allowed: true } | { allowed: false; code: string } {
    if (
      getFilesystemSandbox(this.fileSystem.hostReadPolicy).mode === 'project' &&
      source.scope !== destination.scope
    ) {
      return { allowed: false, code: 'move_crosses_scope_boundary' }
    }
    return { allowed: true }
  }

  registerOperation(input: {
    id: string
    kind: FilesystemOperationKind
    paths: readonly AuthorizedFilesystemPath[]
  }): RegisteredFilesystemOperation {
    if (this.operations.has(input.id)) {
      throw new Error(`Filesystem operation already registered: ${input.id}`)
    }
    const operation: MutableOperation = {
      id: input.id,
      kind: input.kind,
      state: 'open',
      paths: [...input.paths],
    }
    this.operations.set(input.id, operation)
    this.pruneTerminalOperations()
    return this.publicOperation(operation)
  }

  async authorizeCommit(
    authorizedPath: AuthorizedFilesystemPath,
    operation: FilesystemOperationKind,
  ): Promise<PathAuthorizationResult> {
    const decision = await this.policy.evaluate({
      operation,
      phase: 'commit',
      portablePath: authorizedPath.portablePath,
      canonicalPath: authorizedPath.canonicalPath,
      canonicalParentPath: authorizedPath.canonicalParentPath,
    })
    if (!decision.allowed) {
      return { allowed: false, code: decision.code ?? 'policy_denied' }
    }
    if (getWriterMutationConstraint() && !(await this.permitsWriterPath(authorizedPath))) {
      return { allowed: false, code: WRITER_SCOPE_ERROR }
    }
    return {
      allowed: true,
      path: {
        ...authorizedPath,
        redactPath: authorizedPath.redactPath || decision.redactPath === true,
      },
    }
  }

  private async permitsWriterPath(target: {
    portablePath: string
    canonicalPath: string
    operationPath: string
    scope: string
  }): Promise<boolean> {
    const writer = getWriterMutationConstraint()
    if (!writer) return true
    const identity = { projectRoot: this.projectRoot, ...target }
    if (!writer.allows(identity)) return false
    // Other exact-path consumers (e.g. plan-session artifact publication)
    // retain their own containment and lock contracts.
    if (writer.leaseOwnerDepths === undefined) return true
    const broker = authorityBrokerBindings.get(this.fileSystem) ??
      captureHostMutationBroker(this.fileSystem)
    if (!broker) return false
    try {
      const root = String(await this.fileSystem.realpath(this.projectRoot))
      if (broker.workspaceRoot !== root) return false
      const parent = path.dirname(target.operationPath)
      // Scoped mutations do not use an unguarded recursive mkdir. Creating a
      // file is supported under an existing physical directory.
      return target.operationPath === path.join(root, target.portablePath) &&
        (await this.fileSystem.lstat?.(parent))?.isDirectory() === true &&
        await verifyWriterMutationPath(this.fileSystem, root, target.portablePath) &&
        writer.allows(identity)
    } catch {
      return false
    }
  }

  /** Recheck after staging and just before invoking the registered adapter. */
  async assertWriterPaths(...paths: readonly AuthorizedFilesystemPath[]): Promise<void> {
    if (!getWriterMutationConstraint()) return
    for (const target of paths) {
      if (!(await this.permitsWriterPath(target))) throw new Error(WRITER_SCOPE_ERROR)
    }
  }

  getOperation(id: string): RegisteredFilesystemOperation | undefined {
    const operation = this.operations.get(id)
    return operation ? this.publicOperation(operation) : undefined
  }

  beginCommit(
    id: string,
  ):
    | { begun: true; lease: CommitLease }
    | { begun: false; state: CommitLeaseState | 'missing' } {
    const operation = this.operations.get(id)
    if (!operation) return { begun: false, state: 'missing' }
    if (operation.state !== 'open') {
      return { begun: false, state: operation.state }
    }
    const token = this.nextLeaseToken++
    operation.state = 'committing'
    operation.leaseToken = token
    return { begun: true, lease: { operationId: id, token } }
  }

  cancel(
    id: string,
  ):
    | { cancelled: true }
    | { cancelled: false; state: CommitLeaseState | 'missing' } {
    const operation = this.operations.get(id)
    if (!operation) return { cancelled: false, state: 'missing' }
    if (operation.state !== 'open') {
      return { cancelled: false, state: operation.state }
    }
    operation.state = 'cancelled'
    this.retainReceipt(this.makeReceipt(operation, 'cancelled'))
    return { cancelled: true }
  }

  finishCommit(
    lease: CommitLease,
    result: { succeeded: true } | { succeeded: false; errorCode: string },
  ):
    | { finished: true; state: 'committed' | 'failed' }
    | { finished: false; state: CommitLeaseState | 'missing' } {
    const operation = this.operations.get(lease.operationId)
    if (!operation) return { finished: false, state: 'missing' }
    if (
      operation.state !== 'committing' ||
      operation.leaseToken !== lease.token
    ) {
      return { finished: false, state: operation.state }
    }
    operation.state = result.succeeded ? 'committed' : 'failed'
    const outcome = operation.state
    this.retainReceipt(
      this.makeReceipt(
        operation,
        outcome,
        result.succeeded ? undefined : result.errorCode,
      ),
    )
    return { finished: true, state: outcome }
  }

  listReceipts(): readonly CommitReceipt[] {
    return [...this.receipts]
  }

  async issueCommittedReceipt(input: {
    operationId: string
    callId: string
    /** P2-T5: durable transaction-intent id stamped on the receipt when set. */
    transactionId?: string
    authorityTier: CommitReceiptV1['authorityTier']
    actions: readonly Omit<CommitActionReceiptV1, 'status' | 'afterHash'>[]
    expectedFinalHashes: Readonly<Record<string, string | null>>
  }): Promise<CommitReceiptV1> {
    const operation = this.operations.get(input.operationId)
    if (
      !operation ||
      (operation.state !== 'committing' && operation.state !== 'committed')
    ) {
      throw new Error(
        'Cannot verify a committed receipt for an inactive operation',
      )
    }
    const finalHashes: Record<string, string | null> = {}
    for (const [portablePath, expectedHash] of Object.entries(
      input.expectedFinalHashes,
    )) {
      const authorized = operation.paths.find(
        (candidate) => candidate.portablePath === portablePath,
      )
      if (!authorized) throw new Error('Receipt path was not authorized')
      const snapshot = await this.snapshot(authorized)
      const actualHash = snapshot.state === 'present' ? snapshot.hash : null
      if (actualHash !== expectedHash) {
        throw new Error('Post-commit authority verification failed')
      }
      finalHashes[portablePath] = actualHash
    }
    const receipt = commitReceiptV1Schema.parse({
      kind: 'commit_receipt',
      version: 1,
      receiptId: crypto.randomUUID(),
      operationId: input.operationId,
      callId: input.callId,
      ...(input.transactionId !== undefined
        ? { transactionId: input.transactionId }
        : {}),
      authorityTier: input.authorityTier,
      status: 'committed',
      actions: input.actions.map((action) => ({
        ...action,
        status: 'committed' as const,
        afterHash:
          action.action === 'delete'
            ? null
            : action.action === 'move'
              ? (finalHashes[action.destinationPath ?? action.path] ?? null)
              : (finalHashes[action.path] ?? null),
      })),
      finalHashes,
    })
    this.recordCanonicalReceipt(receipt)
    return receipt
  }

  issueNotStartedReceipt(input: {
    operationId: string
    callId: string
    /** P2-T5: durable transaction-intent id stamped on the receipt when set. */
    transactionId?: string
    authorityTier: CommitReceiptV1['authorityTier']
    actions: readonly Omit<CommitActionReceiptV1, 'status' | 'afterHash'>[]
  }): CommitReceiptV1 {
    const receipt = commitReceiptV1Schema.parse({
      kind: 'commit_receipt',
      version: 1,
      receiptId: crypto.randomUUID(),
      operationId: input.operationId,
      callId: input.callId,
      ...(input.transactionId !== undefined
        ? { transactionId: input.transactionId }
        : {}),
      authorityTier: input.authorityTier,
      status: 'not_started',
      actions: input.actions.map((action) => ({
        ...action,
        status: 'failed' as const,
        afterHash: null,
      })),
      finalHashes: {},
    })
    this.recordCanonicalReceipt(receipt)
    return receipt
  }

  async issueObservedFailureReceipt(input: {
    operationId: string
    callId: string
    /** P2-T5: durable transaction-intent id stamped on the receipt when set. */
    transactionId?: string
    authorityTier: CommitReceiptV1['authorityTier']
    status:
      | 'rolled_back'
      | 'rollback_incomplete'
      | 'failed'
      | 'acknowledgement_pending'
    actions: readonly Omit<CommitActionReceiptV1, 'afterHash'>[]
  }): Promise<CommitReceiptV1> {
    const operation = this.operations.get(input.operationId)
    if (!operation || operation.state !== 'failed') {
      throw new Error('Cannot issue a failure receipt for an active operation')
    }
    const finalHashes: Record<string, string | null> = {}
    for (const authorized of operation.paths) {
      const snapshot = await this.snapshot(authorized)
      // An unreadable postimage is not evidence of absence for a verified
      // delete or move. Keep legacy failure receipts unchanged.
      if (
        input.status === 'acknowledgement_pending' &&
        snapshot.state === 'unavailable'
      ) {
        continue
      }
      finalHashes[authorized.portablePath] =
        snapshot.state === 'present' ? snapshot.hash : null
    }
    const receipt = commitReceiptV1Schema.parse({
      kind: 'commit_receipt',
      version: 1,
      receiptId: crypto.randomUUID(),
      operationId: input.operationId,
      callId: input.callId,
      ...(input.transactionId !== undefined
        ? { transactionId: input.transactionId }
        : {}),
      authorityTier: input.authorityTier,
      status: input.status,
      actions: input.actions.map((action) => ({
        ...action,
        afterHash:
          action.action === 'move'
            ? (finalHashes[action.destinationPath ?? action.path] ?? null)
            : (finalHashes[action.path] ?? null),
      })),
      finalHashes,
    })
    this.recordCanonicalReceipt(receipt)
    return receipt
  }

  getCanonicalReceipt(
    operationId: string,
    callId: string,
  ): CommitReceiptV1 | undefined {
    return this.canonicalReceipts.findLast(
      (receipt) =>
        receipt.operationId === operationId && receipt.callId === callId,
    )
  }

  async withPathLocks<T>(
    canonicalPaths: readonly string[],
    action: () => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(canonicalPaths)].sort(compareCanonicalPaths)
    const releases: Array<() => void> = []
    try {
      for (const key of keys) releases.push(await this.acquireLock(key))
      return await action()
    } finally {
      for (const release of releases.reverse()) release()
    }
  }

  async withAuthorizedPathLocks<T>(
    paths: readonly AuthorizedFilesystemPath[],
    action: () => Promise<T>,
  ): Promise<T> {
    return this.withPathLocks(
      paths.map((item) => item.operationPath),
      action,
    )
  }

  async snapshot(
    authorizedPath: AuthorizedFilesystemPath,
  ): Promise<FileSnapshot> {
    try {
      const data = await this.fileSystem.readFile(authorizedPath.operationPath)
      const bytes = toBytes(data)
      return {
        state: 'present',
        hash: hashFileContent(bytes),
        byteLength: bytes.byteLength,
      }
    } catch (error) {
      const code = errorCode(error)
      return code === 'ENOENT'
        ? { state: 'absent' }
        : { state: 'unavailable', code }
    }
  }

  async revalidateExpectedState(
    authorizedPath: AuthorizedFilesystemPath,
    expected: ExpectedFileState,
  ): Promise<ExpectedStateValidation> {
    // This closes stale-read mistakes inside an authority flow. It does not
    // close an external check/write race; adapters must expose a native or
    // cooperative conditionalCommit authority for guarded writes.
    const actual = await this.snapshot(authorizedPath)
    return { matches: expectedStateMatches(expected, actual), actual }
  }

  async createExclusive(
    authorizedPath: AuthorizedFilesystemPath,
    data: CodebuffFileContent,
    transactionOptions?: TransactionForwardOptions,
  ): Promise<
    { supported: true } | { supported: false; reason: 'unsupported' }
  > {
    const create = this.fileSystem.createFileExclusive
    if (!create) return { supported: false, reason: 'unsupported' }
    await this.assertWriterPaths(authorizedPath)
    if (transactionOptions) {
      // The extra symbol-keyed options are understood by the private Node
      // adapter; ordinary embedders retain the public two-argument contract.
      const createWithOptions = create as (
        path: AuthorizedFilesystemPath['operationPath'],
        content: CodebuffFileContent,
        options: TransactionForwardOptions,
      ) => Promise<void>
      await createWithOptions.call(
        this.fileSystem,
        authorizedPath.operationPath,
        data,
        transactionOptions,
      )
    } else {
      await create.call(this.fileSystem, authorizedPath.operationPath, data)
    }
    return { supported: true }
  }

  async readRange(
    authorizedPath: AuthorizedFilesystemPath,
    start: number,
    endExclusive: number,
  ): Promise<OptionalCapabilityResult<Uint8Array>> {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(endExclusive) ||
      start < 0 ||
      endExclusive < start
    ) {
      throw new RangeError('Invalid byte range')
    }
    const read = this.fileSystem.readRange
    if (!read) return { supported: false, reason: 'unsupported' }
    const value = await read.call(
      this.fileSystem,
      authorizedPath.operationPath,
      start,
      endExclusive,
    )
    return { supported: true, result: value.data }
  }

  async conditionalCommit(
    authorizedPath: AuthorizedFilesystemPath,
    data: CodebuffFileContent,
    expected: ExpectedFileState,
    transactionOptions?: TransactionForwardOptions,
  ): Promise<OptionalCapabilityResult<CodebuffConditionalCommitResult>> {
    const options = {
      expectedHash: expected.state === 'absent' ? null : expected.hash,
      ...transactionOptions,
    }
    const commit = this.fileSystem.conditionalCommit
    if (!commit) return { supported: false, reason: 'unsupported' }
    await this.assertWriterPaths(authorizedPath)
    const result = await commit.call(
      this.fileSystem,
      authorizedPath.operationPath,
      data,
      options,
    )
    return { supported: true, result }
  }

  async conditionalDelete(
    authorizedPath: AuthorizedFilesystemPath,
    expectedHash: string,
    transactionOptions?: TransactionForwardOptions,
  ): Promise<OptionalCapabilityResult<CodebuffConditionalDeleteResult>> {
    const options = { expectedHash, ...transactionOptions }
    const remove = this.fileSystem.conditionalDelete
    if (!remove) return { supported: false, reason: 'unsupported' }
    await this.assertWriterPaths(authorizedPath)
    const result = await remove.call(
      this.fileSystem,
      authorizedPath.operationPath,
      options,
    )
    return { supported: true, result }
  }

  async conditionalMove(
    source: AuthorizedFilesystemPath,
    destination: AuthorizedFilesystemPath,
    expectedSourceHash: string,
    transactionOptions?: TransactionForwardOptions,
  ): Promise<OptionalCapabilityResult<CodebuffConditionalMoveResult>> {
    const options = {
      expectedSourceHash,
      expectedDestinationHash: null,
      ...transactionOptions,
    } as const
    const move = this.fileSystem.conditionalMove
    if (!move) return { supported: false, reason: 'unsupported' }
    await this.assertWriterPaths(source, destination)
    const result = await move.call(
      this.fileSystem,
      source.operationPath,
      destination.operationPath,
      options,
    )
    return { supported: true, result }
  }

  /**
   * Live background-job artifacts and tmux captures stay read-only, and
   * executable-extension basenames are never writable in owned temp space.
   *
   * Job artifacts are owned by `./background-jobs`, which creates them with
   * `O_CREAT|O_EXCL|O_WRONLY|O_APPEND|O_NOFOLLOW` at mode 0o600 and streams a
   * live child process's output into them: a tool-side overwrite/delete/move
   * would corrupt or truncate an in-flight job log, and the metadata `.json`
   * carries the ownership record that `read_logs`/`check_job`/`kill_job`
   * authorize against.
   *
   * `tmux-captures-<session>/...` files are the verification evidence that
   * `agents/tmux-cli.ts` tells the parent agent to read back, so a mutable
   * capture would let a subagent forge its own evidence. They get the same
   * read-only treatment as job artifacts.
   *
   * Every other owned-temp path (openbuff mkdtemp directories, ordinary temp
   * files, and any nested contents) permits create, overwrite, delete and move,
   * except that an executable-extension basename cannot be created,
   * overwritten or moved — including `tmux-helper-<session>.sh`, which
   * containment no longer excludes. Deleting such a file remains allowed so
   * tools can clean up.
   *
   * The basename/segment checks run on the RESOLVED path AND its
   * Win32-normalized form (`win32NormalizeSegments` strips trailing
   * dots/spaces from EVERY segment, as the OS does on win32), so alias forms
   * cannot dodge them: a lexical `payload.sh ` creates the real `payload.sh`
   * while `path.extname('payload.sh ')` is `.sh `, and the same alias would
   * slip `openbuff-job-1.log ` and `tmux-captures-x ` past the read-only
   * artifact patterns.
   */
  private ownedTempMutationRefusal(
    resolved: ResolvedOperationPath,
    operation: FilesystemOperationKind,
  ): { allowed: false; code: string } | undefined {
    if (resolved.scope !== 'owned-temp' || operation === 'read')
      return undefined
    const operationPath = resolved.operationPath
    const basename = path.basename(operationPath)
    const normalizedPath = win32NormalizeSegments(operationPath)
    const normalizedBasename = path.basename(normalizedPath)
    if (
      BACKGROUND_JOB_FILE_PATTERN.test(basename) ||
      BACKGROUND_JOB_FILE_PATTERN.test(normalizedBasename)
    ) {
      return { allowed: false, code: 'owned_temp_job_artifact_read_only' }
    }
    if (
      operationPath
        .split(path.sep)
        .some((segment) => TMUX_CAPTURE_DIR_PATTERN.test(segment)) ||
      normalizedPath
        .split('/')
        .some((segment) => TMUX_CAPTURE_DIR_PATTERN.test(segment))
    ) {
      return { allowed: false, code: 'owned_temp_capture_read_only' }
    }
    if (
      operation !== 'delete' &&
      (OWNED_TEMP_REFUSED_EXTENSIONS.has(
        path.extname(basename).toLowerCase(),
      ) ||
        OWNED_TEMP_REFUSED_EXTENSIONS.has(
          path.extname(normalizedBasename).toLowerCase(),
        ))
    ) {
      return {
        allowed: false,
        code: 'owned_temp_executable_extension_refused',
      }
    }
    return undefined
  }

  private async toAuthorizedPath(
    resolved: ResolvedOperationPath,
    operation: FilesystemOperationKind,
    phase: FilesystemPolicyPhase,
  ): Promise<PathAuthorizationResult> {
    // Fail closed on the read-only `external-read` scope: this authority only
    // covers the project tree and the OS-temp scope, which are the only scopes
    // the operation resolvers (`resolveFilePathFor*Operation`) can produce. The
    // check keeps `AuthorizedFilesystemPath.scope` narrow instead of widening a
    // mutation-side type with a read-only scope.
    if (resolved.scope === 'external-read') {
      return { allowed: false, code: 'external_read_scope_unsupported' }
    }
    const scope = resolved.scope
    const portablePath = toPortablePath(resolved.relativePath)
    const canonicalParentPath = path.dirname(resolved.operationPath)
    const decision = await this.policy.evaluate({
      operation,
      phase,
      portablePath,
      canonicalPath: resolved.operationPath,
      canonicalParentPath,
    })
    if (!decision.allowed) {
      return { allowed: false, code: decision.code ?? 'policy_denied' }
    }
    return {
      allowed: true,
      path: {
        lexicalPath: resolved.fullPath,
        canonicalPath: resolved.realFullPath,
        canonicalParentPath,
        portablePath,
        operationPath: resolved.operationPath,
        redactPath: decision.redactPath === true,
        scope,
      },
    }
  }

  private publicOperation(
    operation: MutableOperation,
  ): RegisteredFilesystemOperation {
    return {
      id: operation.id,
      kind: operation.kind,
      state: operation.state,
      portablePaths: operation.paths.map((item) =>
        item.redactPath ? '[redacted]' : item.portablePath,
      ),
    }
  }

  private makeReceipt(
    operation: MutableOperation,
    outcome: CommitReceipt['outcome'],
    error?: string,
  ): CommitReceipt {
    return {
      operationId: operation.id,
      outcome,
      paths: operation.paths.map((item) => ({
        label: item.redactPath ? '[redacted]' : item.portablePath,
        fingerprint: fingerprintPath(item.portablePath),
      })),
      ...(error ? { error: { code: sanitizeCode(error) } } : {}),
    }
  }

  /**
   * Single append+trim path for the canonical receipt log, shared by every
   * issue* method. The splice form drops however many entries are over the cap
   * (a lone `shift()` drops exactly one and can leave the array over cap), so
   * the log stays bounded by MAX_COMMIT_RECEIPTS_PER_RUN whatever the caller.
   */
  private recordCanonicalReceipt(receipt: CommitReceiptV1): void {
    appendBounded(this.canonicalReceipts, receipt, MAX_COMMIT_RECEIPTS_PER_RUN)
  }

  private retainReceipt(receipt: CommitReceipt): void {
    appendBounded(this.receipts, receipt, MAX_COMMIT_RECEIPTS_PER_RUN)
  }

  private pruneTerminalOperations(): void {
    if (this.operations.size <= MAX_REGISTERED_OPERATIONS_PER_RUN) return
    for (const [id, operation] of this.operations) {
      if (operation.state === 'open' || operation.state === 'committing') {
        continue
      }
      this.operations.delete(id)
      if (this.operations.size <= MAX_REGISTERED_OPERATIONS_PER_RUN) return
    }
  }

  private async acquireLock(key: string): Promise<() => void> {
    let entry = this.locks.get(key)
    if (!entry) {
      entry = { tail: Promise.resolve(), users: 0 }
      this.locks.set(key, entry)
    }
    const previous = entry.tail
    let releaseCurrent!: () => void
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    entry.users += 1
    entry.tail = previous.then(() => current)
    await previous

    let released = false
    return () => {
      if (released) return
      released = true
      releaseCurrent()
      entry.users -= 1
      if (entry.users === 0 && this.locks.get(key) === entry) {
        this.locks.delete(key)
      }
    }
  }
}

export function detectFilesystemCapabilities(
  fileSystem: CodebuffFileSystem,
): FilesystemCapabilitySnapshot {
  const capabilities = new Set<FilesystemCapability>(['baseline'])
  if (typeof fileSystem.readRange === 'function') capabilities.add('range_read')
  if (typeof fileSystem.readTextRange === 'function') {
    capabilities.add('text_range_read')
  }
  if (typeof fileSystem.conditionalCommit === 'function') {
    capabilities.add('conditional_commit')
  }
  if (typeof fileSystem.conditionalDelete === 'function') {
    capabilities.add('conditional_delete')
  }
  if (typeof fileSystem.conditionalMove === 'function') {
    capabilities.add('conditional_move')
  }
  if (typeof fileSystem.createFileExclusive === 'function') {
    capabilities.add('exclusive_create')
  }
  return {
    tier:
      capabilities.has('conditional_commit') &&
      capabilities.has('conditional_delete') &&
      capabilities.has('conditional_move') &&
      capabilities.has('exclusive_create')
        ? fileSystem.mutationAuthority === 'native_atomic'
          ? 'atomic'
          : fileSystem.mutationAuthority === 'cooperative_cas'
            ? 'cooperative'
            : 'enhanced'
        : capabilities.size > 1
          ? 'enhanced'
          : 'baseline',
    capabilities,
  }
}

const defaultAuthorities = new WeakMap<
  CodebuffFileSystem,
  Map<
    string,
    Array<{
      fileFilter?: FileFilter
      filesystemPolicy?: FilesystemAuthorityPolicy
      authority: FilesystemAuthority
    }>
  >
>()

export function getDefaultFilesystemAuthority(
  cwd: string,
  fs: CodebuffFileSystem,
  fileFilter?: FileFilter,
  filesystemPolicy?: FilesystemAuthorityPolicy,
): FilesystemAuthority {
  let byRoot = defaultAuthorities.get(fs)
  if (!byRoot) {
    byRoot = new Map()
    defaultAuthorities.set(fs, byRoot)
  }
  const normalizedRoot = path.resolve(cwd)
  const entries = byRoot.get(normalizedRoot) ?? []
  const existing = entries.find(
    (entry) =>
      entry.fileFilter === fileFilter &&
      entry.filesystemPolicy === filesystemPolicy,
  )
  if (existing) return existing.authority

  // A frozen host adapter may expose a nonwritable inherited method.
  const authorityFileSystem = Object.create(fs, {
    createFileExclusive: {
      value:
        fs.createFileExclusive ??
        ((
          filePath: Parameters<CodebuffFileSystem['writeFile']>[0],
          data: Parameters<CodebuffFileSystem['writeFile']>[1],
        ) => fs.writeFile(filePath, data, { flag: 'wx' })),
      enumerable: true,
      writable: true,
      configurable: true,
    },
  }) as CodebuffFileSystem
  const broker = captureHostMutationBroker(fs)
  if (broker) authorityBrokerBindings.set(authorityFileSystem, broker)
  const mandatoryMutationPolicy: FilesystemAuthorityPolicy = {
    name: 'mandatory-mutation-policy',
    async evaluate(context) {
      const canonicalRelative = path.relative(
        normalizedRoot,
        context.canonicalPath,
      )
      const aliases = [
        context.portablePath,
        canonicalRelative.split(path.sep).join('/'),
      ].flatMap((alias) => [alias, alias.toLowerCase()])
      if (
        aliases.some((alias) =>
          isSandboxSensitivePath(alias, fs.hostReadPolicy),
        )
      ) {
        return { allowed: false, code: 'sensitive_path', redactPath: true }
      }
      if (
        fileFilter &&
        aliases.some((alias) => fileFilter(alias).status === 'blocked')
      ) {
        return { allowed: false, code: 'custom_filter' }
      }
      return { allowed: true }
    },
  }
  const authority = new FilesystemAuthority(
    normalizedRoot,
    authorityFileSystem,
    filesystemPolicy
      ? composeFilesystemPolicies(mandatoryMutationPolicy, filesystemPolicy)
      : mandatoryMutationPolicy,
  )
  entries.push({ fileFilter, filesystemPolicy, authority })
  byRoot.set(normalizedRoot, entries)
  return authority
}

export function hashFileContent(content: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`
}

export function expectedStateMatches(
  expected: ExpectedFileState,
  actual: FileSnapshot,
): boolean {
  if (actual.state === 'unavailable') return false
  if (expected.state === 'absent') return actual.state === 'absent'
  return actual.state === 'present' && actual.hash === expected.hash
}

function toPortablePath(relativePath: string): string {
  if (relativePath === '') return '.'
  return relativePath.split(path.sep).join('/')
}

function toBytes(content: string | NodeJS.ArrayBufferView): Uint8Array {
  if (typeof content === 'string') return Buffer.from(content)
  return new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
}

function fingerprintPath(portablePath: string): string {
  return createHash('sha256').update(portablePath).digest('hex').slice(0, 16)
}

function sanitizeCode(code: string): string {
  return /^[A-Z][A-Z0-9_.-]{0,63}$/.test(code) ? code : 'OPERATION_FAILED'
}

function errorCode(error: unknown): string {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    return sanitizeCode(error.code)
  }
  return 'UNAVAILABLE'
}

function compareCanonicalPaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}
