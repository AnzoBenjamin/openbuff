import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import {
  hasRepositoryAuthorityBinding,
  RepositoryAuthorityClient,
  RepositoryAuthorityUnavailable,
  withTsRepositoryWriter,
} from '@codebuff/common/util/repository-authority-client'

import { getProjectRoot } from '../project-files'
import { getSystemProcessEnv } from './env'
import { logger } from './logger'

const execFileAsync = promisify(execFile)

/** Git timeout for every plumbing call: snapshots must never hang the TUI. */
const GIT_TIMEOUT_MS = 15_000

/** Maximum number of snapshots returned by the newest-first walk. */
const MAX_LISTED_SNAPSHOTS = 100

/**
 * Private ref namespace: turn snapshots live ONLY here. HEAD, the user's
 * real index, untracked files, .gitignore, and remote refs are never touched.
 */
export const TURN_SNAPSHOT_REF = 'refs/openbuff/turns'

/**
 * Injectable git seam (mirrors DetachAttachDeps in attach-session.ts):
 * production callers pass nothing and the real `git` binary is spawned with
 * array args (never a shell string, so argv-passed labels cannot inject);
 * tests inject a fake runner or a real temp-repo runner.
 */
export type GitRunner = (
  args: string[],
  opts: {
    cwd: string
    env: Record<string, string | undefined>
    signal?: AbortSignal
  },
) => Promise<{ stdout: string; stderr: string }>

export type TurnSnapshotDeps = {
  runGit?: GitRunner
  signal?: AbortSignal
}

type TurnSnapshotOpts = {
  projectRoot?: string
  label?: string
}

export type TurnSnapshotOutcome =
  | { status: 'created'; sha: string; label: string }
  | { status: 'unavailable' }
  | { status: 'skipped'; reason: string; dispatchBlocked?: true }
  | { status: 'error'; message: string; dispatchBlocked?: true }

export type TurnSnapshotEntry = {
  sha: string
  label: string
  timestamp: number
}

export type UndoOutcome =
  | { status: 'undone'; toSha: string }
  | { status: 'nothing-to-undo' }
  | { status: 'unavailable' }
  | { status: 'error'; message: string }

export type RestoreOutcome =
  | { status: 'restored'; sha: string }
  | { status: 'not-found' }
  | { status: 'unavailable' }
  | { status: 'error'; message: string }

export type RestorePreview = {
  status: 'ready'
  sha: string
  projectRoot: string
  token: string
  files: string[]
  totalFiles: number
  diff: string
  detailTruncated: boolean
}

/** Read-only, snapshot- and working-tree-bound restore evidence. No checkout occurs. */
export async function previewTurnRestore(
  sha: string,
  opts?: { projectRoot?: string },
  deps?: TurnSnapshotDeps,
): Promise<RestorePreview | Exclude<RestoreOutcome, { status: 'restored' }>> {
  const root = resolveProjectRoot(opts)
  if (!root) return { status: 'unavailable' }
  const snapshots = await listTurnSnapshots({ projectRoot: root }, deps)
  const matches = snapshots.filter(
    (entry) =>
      /^[0-9a-fA-F]{4,40}$/.test(sha) &&
      entry.sha.toLowerCase().startsWith(sha.toLowerCase()),
  )
  if (matches.length !== 1) return { status: 'not-found' }
  const target = matches[0]!.sha
  try {
    const env = { ...getSystemProcessEnv() }
    const targetFiles = new Set(
      (
        await runGitCommand(
          deps,
          ['ls-tree', '-r', '--name-only', '-z', target],
          root,
          env,
        )
      ).stdout
        .split('\0')
        .filter(Boolean),
    )
    const untracked = (
      await runGitCommand(deps, ['ls-files', '--others', '-z'], root, env)
    ).stdout
      .split('\0')
      .filter(Boolean)
    if (untracked.some((file) => targetFiles.has(file)))
      return {
        status: 'error',
        message:
          'An untracked file occupies a target snapshot path. Move that file to a safe location, then preview again; restore will not overwrite it.',
      }
    const files = (
      await runGitCommand(
        deps,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--name-only',
          '-z',
          target,
          '--',
        ],
        root,
        env,
      )
    ).stdout
      .split('\0')
      .filter(Boolean)
    const diff = (
      await runGitCommand(
        deps,
        [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--no-color',
          '--binary',
          '-R',
          target,
          '--',
        ],
        root,
        env,
      )
    ).stdout
    // Include the complete bounded git result in the token, not only the displayed prefix.
    const token = createHash('sha256')
      .update(root)
      .update(target)
      .update(diff)
      .digest('hex')
      .slice(0, 24)
    return {
      status: 'ready',
      sha: target,
      projectRoot: root,
      token,
      files: files.slice(0, 200),
      totalFiles: files.length,
      diff: diff.slice(0, 32000),
      detailTruncated: diff.length > 32000 || files.length > 200,
    }
  } catch (error) {
    return {
      status: 'error',
      message: `Restore preview could not be captured: ${toErrorMessage(error)}`,
    }
  }
}

/** Revalidate exactly the displayed target/scope before applying a restore. */
export async function restorePreviewedTurn(
  preview: RestorePreview,
  deps?: TurnSnapshotDeps,
): Promise<RestoreOutcome> {
  const current = await previewTurnRestore(
    preview.sha,
    { projectRoot: preview.projectRoot },
    deps,
  )
  if (current.status !== 'ready' || current.token !== preview.token)
    return {
      status: 'error',
      message:
        'The tracked files or snapshot changed after this preview. Run /restore again to inspect the current changes.',
    }
  return restoreToTurn(preview.sha, { projectRoot: preview.projectRoot }, deps)
}

/**
 * Turn snapshots v1 (bounded first slice): git-plumbing snapshots of the
 * TRACKED tree, one per successful turn, chained on the private ref
 * `refs/openbuff/turns`.
 *
 * Scope notes: per-shell-command snapshots are wired for user-invoked
 * commands via runBashCommand (label 'shell'). Bisect-by-turn is implemented
 * via runTurnBisection (binary search over the chain) and exposed as
 * /bisect-turn (`list` shows snapshots, `stop` cancels a running bisection).
 *
 * Safety model:
 * - Only git plumbing is used. The user's real index and HEAD are never
 *   touched: `git add` runs exclusively with GIT_INDEX_FILE pointed at a
 *   private temp file, and writes go through `write-tree` / `commit-tree` /
 *   `update-ref` on the private ref.
 * - Untracked files are never captured nor restored (tracked-tree gate): the
 *   temp index is seeded from HEAD's tree and updated with `git add -u` (not
 *   `-A`, which would stage untracked paths into the snapshot).
 *
 * SECURITY WARNING (review: snapshot-secrets-in-mirror-push): snapshots
 * capture the UNCOMMITTED tracked-tree content — whatever the working tree
 * holds during a turn, which may include secrets, keys, or credentials that
 * were never meant to be committed — into the private ref
 * `refs/openbuff/turns`. That ref lives inside the user's .git directory and
 * IS pushed by `git push --mirror` (or any wildcard refspec), so captured
 * uncommitted content can leave the machine. A retention bound caps the
 * exposure window: at most MAX_RETAINED_SNAPSHOTS snapshots stay reachable
 * from the ref (pruneTurnSnapshots, run automatically by
 * createTurnSnapshot); older ones are detached with git plumbing so they
 * stop being part of the mirror-pushed history. This does not make snapshot
 * history safe to mirror — it only bounds how much uncommitted content
 * accumulates in it.
 * - Working-tree rolls use a temp index + `git checkout-index -a -f
 *   --prefix=<root>/`, which overwrites tracked files in place and leaves
 *   untracked files, the real index, and HEAD alone.
 *
 * Every function is total: git failures map to structured outcomes and are
 * never thrown, so fire-and-forget callers cannot crash the TUI.
 */

const defaultRunGit: GitRunner = async (args, opts) => {
  return await execFileAsync('git', args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: GIT_TIMEOUT_MS,
    signal: opts.signal,
  })
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Finding b (p2-c-turn-snapshots): the structured TurnSnapshotOutcome union
 * exists precisely so failures are inspectable, but fire-and-forget callers
 * used to drop it, leaving a broken snapshot pipeline invisible until
 * /undo-turn reported 'nothing-to-undo'. Callers route outcomes through
 * `logTurnSnapshotFailure`, which logs ONE concise warning per distinct
 * failure; a persistent failure repeating with the same message is downgraded
 * to debug so it cannot spam every turn/command. `skipped` outcomes stay
 * silent (a paused-during-bisect or unchanged-tree skip is not a failure).
 */
let lastWarnedSnapshotMessage: string | undefined

function warnTurnSnapshotIssue(scope: string, message: string): void {
  const line = `${scope}: ${message}`
  if (line === lastWarnedSnapshotMessage) {
    logger.debug({ scope, message }, line)
    return
  }
  lastWarnedSnapshotMessage = line
  logger.warn({ scope, message }, line)
}

/** Clear the warn latch (used by tests). */
export function resetTurnSnapshotWarnLatch(): void {
  lastWarnedSnapshotMessage = undefined
}

/** Surface an 'error' snapshot outcome as one latched warning; others are silent. */
export function logTurnSnapshotFailure(
  outcome: TurnSnapshotOutcome,
  scope: 'turn' | 'shell',
): void {
  if (outcome.status === 'error') {
    warnTurnSnapshotIssue(scope, outcome.message)
  }
}

function resolveProjectRoot(opts?: {
  projectRoot?: string
}): string | undefined {
  if (opts?.projectRoot) {
    return opts.projectRoot
  }
  try {
    return getProjectRoot()
  } catch {
    // No project root configured (e.g. early startup): fail closed.
    return undefined
  }
}

async function runGitCommand(
  deps: TurnSnapshotDeps | undefined,
  args: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<{ stdout: string; stderr: string }> {
  const runGit = deps?.runGit ?? defaultRunGit
  deps?.signal?.throwIfAborted()
  const result = await runGit(args, { cwd, env, signal: deps?.signal })
  deps?.signal?.throwIfAborted()
  return result
}

/** Resolve a ref to a sha, or undefined when it does not resolve. */
async function revParse(
  deps: TurnSnapshotDeps | undefined,
  ref: string,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<string | undefined> {
  try {
    const { stdout } = await runGitCommand(
      deps,
      ['rev-parse', '--verify', ref],
      cwd,
      env,
    )
    const sha = stdout.trim()
    return sha.length > 0 ? sha : undefined
  } catch {
    return undefined
  }
}

/**
 * The repo is snapshot-capable only when it is a git repo with at least one
 * commit (a tree/commit rooted in HEAD is required for the tracked-tree gate).
 */
async function isSnapshotCapableRepo(
  deps: TurnSnapshotDeps | undefined,
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<boolean> {
  try {
    await runGitCommand(deps, ['rev-parse', '--git-dir'], cwd, env)
    await runGitCommand(deps, ['rev-parse', '--verify', 'HEAD'], cwd, env)
    return true
  } catch {
    return false
  }
}

/**
 * `checkout-index --prefix` requires a trailing slash so values are always
 * treated as a directory prefix.
 */
function checkoutPrefix(root: string): string {
  return `${root.replace(/[\\/]+$/, '')}/`
}

function makeTempIndexDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'openbuff-turn-snapshot-'))
}

function removeTempIndexDir(tempDir: string | undefined): void {
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true })
    } catch {
      // Best-effort cleanup only; a leftover temp index is harmless.
    }
  }
}

/**
 * SEC retention bound (review: snapshot-secrets-in-mirror-push): at most
 * MAX_RETAINED_SNAPSHOTS snapshots stay reachable from the private ref; the
 * pruner detaches older ones so the exposure window for uncommitted (and
 * possibly secret) content stays bounded. See the SECURITY WARNING in the
 * module docblock above.
 */
export const MAX_RETAINED_SNAPSHOTS = 50

/**
 * Pure retention core (same style as bisectTurnsPure): given the snapshot
 * chain newest-first, decide which shas stay reachable (`keep`) and which
 * are detached from the chain (`prune`). The NEWEST `maxRetained` entries
 * are always kept; everything older is pruned.
 */
export function prunePlanPure(
  newestFirstShas: readonly string[],
  maxRetained: number = MAX_RETAINED_SNAPSHOTS,
): { keep: string[]; prune: string[] } {
  if (newestFirstShas.length <= maxRetained) {
    return { keep: [...newestFirstShas], prune: [] }
  }
  return {
    keep: newestFirstShas.slice(0, maxRetained),
    prune: newestFirstShas.slice(maxRetained),
  }
}

export async function createTurnSnapshot(
  opts?: TurnSnapshotOpts,
  deps?: TurnSnapshotDeps,
): Promise<TurnSnapshotOutcome> {
  const root = resolveProjectRoot(opts)
  if (!root) {
    return { status: 'unavailable' }
  }
  try {
    const { socketPath } = await locateSnapshotAuthority(root)
    if (!socketPath) return await withTsRepositoryWriter({
      root, operation: () => captureTurnSnapshot(root, opts, deps),
    })
    const canonicalRoot = realpathSync(root)
    const { client, record } = await RepositoryAuthorityClient.connect({ socketPath })
    try {
      if (record.root !== canonicalRoot) throw new RepositoryAuthorityUnavailable('snapshot and daemon roots differ')
      if (record.backend === 'ts') {
        return await withTsRepositoryWriter({
          root: canonicalRoot, socketPath, operation: () => captureTurnSnapshot(root, opts, deps),
        })
      }
      const operation = randomUUID()
      const { ticket } = await client.register({
        sessionId: operation, runId: operation, turnId: operation, taskId: record.repositoryId,
        actionId: 'publish-turn-snapshot', attemptId: operation,
      })
      const scope = '.openbuff/turns'
      const { generation } = await client.leaseAcquire(record.epoch, ticket, scope, 30_000)
      try {
        return await captureTurnSnapshot(root, opts, deps, async input => {
          await client.publishSnapshot({ ...input, epoch: record.epoch, ticket, generation })
        })
      } finally {
        await client.leaseRelease(record.epoch, ticket, scope, generation).catch(() => {})
      }
    } finally { client.close() }
  } catch (error) {
    return { status: 'error', message: toErrorMessage(error), dispatchBlocked: true }
  }
}

async function locateSnapshotAuthority(root: string) {
  if (!await hasRepositoryAuthorityBinding(root)) return { socketPath: undefined }
  const socketPath = getSystemProcessEnv().OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  if (!socketPath || !path.isAbsolute(socketPath))
    throw new RepositoryAuthorityUnavailable('a bound snapshot repository requires its trusted daemon socket')
  return { socketPath }
}

async function withLegacySnapshotWriter<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const { socketPath } = await locateSnapshotAuthority(root)
  return withTsRepositoryWriter({ root: socketPath ? realpathSync(root) : root, socketPath, operation })
}

async function captureTurnSnapshot(
  root: string,
  opts: TurnSnapshotOpts | undefined,
  deps: TurnSnapshotDeps | undefined,
  publish?: (input: { commit: string; tree: string; head: string; parent: string | null }) => Promise<void>,
): Promise<TurnSnapshotOutcome> {
  // A running bisection is rewriting the tracked working tree and walking the
  // snapshot chain. A concurrent snapshot would chain onto a temporarily
  // rolled-back probed tree (or the in-flight final restore) instead of the
  // newest state, corrupting the chain the search is walking. Fail closed:
  // snapshots are paused until the bisection finishes. The bisectRunning
  // flag is process-local, so the cross-process bisection lock file is
  // checked too: a second CLI instance's bisection must pause snapshots
  // here just the same.
  if (bisectRunning || isTurnBisectionLockHeld(root)) {
    return {
      status: 'skipped',
      dispatchBlocked: true,
      reason:
        'another snapshot or bisection owns the repository gate; retry after it finishes, or resolve the preserved owner record if recovery is needed',
    }
  }
  // Never queue capture: after waiting, the tree could belong to a later turn.
  if (!acquireTurnBisectionLock(root)) {
    return {
      status: 'error',
      dispatchBlocked: true,
      message:
        'Snapshot capture refused: repository gate is busy or requires recovery; retry once ownership is resolved.',
    }
  }
  const label = opts?.label ?? 'turn'
  let tempDir: string | undefined
  try {
    const env = { ...getSystemProcessEnv() }
    if (!(await isSnapshotCapableRepo(deps, root, env))) {
      return { status: 'unavailable' }
    }

    // Private temp index: GIT_INDEX_FILE must be absolute so git never falls
    // back to the user's real index.
    tempDir = makeTempIndexDir()
    const indexEnv = {
      ...env,
      GIT_INDEX_FILE: path.join(tempDir, 'index'),
    }

    // Seed the temp index from HEAD's tree, then apply working-tree changes
    // for tracked paths only (`add -u`, never `-A`) so untracked files are
    // not captured by the snapshot.
    const head = publish ? await revParse(deps, 'HEAD', root, env) : undefined
    if (publish && !head) return { status: 'unavailable' }
    await runGitCommand(deps, ['read-tree', head ?? 'HEAD'], root, indexEnv)
    await runGitCommand(deps, ['add', '-u'], root, indexEnv)
    const tree = (
      await runGitCommand(deps, ['write-tree'], root, indexEnv)
    ).stdout.trim()

    // Parent = current tip of the private ref; absent ref => orphan commit.
    const parent = await revParse(deps, TURN_SNAPSHOT_REF, root, env)
    if (parent) {
      const parentTree = await revParse(deps, `${parent}^{tree}`, root, env)
      if (parentTree === tree) {
        return {
          status: 'skipped',
          reason: 'tracked tree is unchanged since the last turn snapshot',
        }
      }
    }

    // Explicit identity so commit-tree works in CI containers without git
    // config. Args are an argv array: the label can never reach a shell.
    const commitArgs = [
      '-c',
      'user.name=openbuff',
      '-c',
      'user.email=openbuff@localhost',
      'commit-tree',
      tree,
      '-m',
      label,
    ]
    if (parent) {
      commitArgs.push('-p', parent)
    }
    const sha = (await runGitCommand(deps, commitArgs, root, env)).stdout.trim()
    // Empty expected value means the ref must not exist. Git performs the
    // comparison and publication under its ref lock, including first publish.
    if (publish && head) {
      await publish({ commit: sha, tree, head, parent: parent ?? null })
    } else {
      await runGitCommand(
        deps,
        ['update-ref', TURN_SNAPSHOT_REF, sha, parent ?? ''],
        root,
        env,
      )
      // The enclosing writer enrollment covers retention for the local path.
      await pruneTurnSnapshotsWithinAdmission(root, opts, deps)
    }

    return { status: 'created', sha, label }
  } catch (error) {
    return { status: 'error', message: toErrorMessage(error) }
  } finally {
    removeTempIndexDir(tempDir)
    releaseTurnBisectionLock(root)
  }
}

/**
 * Bounded pre-dispatch shell snapshot (finding a, p2-c-turn-snapshots): the
 * shell-labeled snapshot must be CAPTURED before a mutating shell command
 * runs, not merely started — a fire-and-forget snapshot loses the race
 * against a fast mutating command (`rm tracked-file`) and records the
 * post-mutation tree, so /undo-turn would restore the mutated state. Shell
 * commands are long-lived, so awaiting a bounded capture is acceptable
 * latency: this wrapper races createTurnSnapshot against a timeout and, on
 * timeout, cancels capture before dispatch and proceeds after
 * logging the miss once. Implemented here — not at the call site — so the
 * injectable GitRunner seam and the timeout bound stay testable.
 */
export const PRE_DISPATCH_SNAPSHOT_TIMEOUT_MS = 5_000

export type PreDispatchSnapshotOpts = TurnSnapshotOpts & {
  /** Test injection hook; production uses PRE_DISPATCH_SNAPSHOT_TIMEOUT_MS. */
  timeoutMs?: number
}

export async function capturePreDispatchSnapshot(
  opts?: PreDispatchSnapshotOpts,
  deps?: TurnSnapshotDeps,
): Promise<TurnSnapshotOutcome> {
  const timeoutMs = opts?.timeoutMs ?? PRE_DISPATCH_SNAPSHOT_TIMEOUT_MS
  const controller = new AbortController()
  const signal = deps?.signal
    ? AbortSignal.any([deps.signal, controller.signal])
    : controller.signal
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<TurnSnapshotOutcome>((resolve) => {
    timeoutHandle = setTimeout(() => {
      controller.abort(new Error('Pre-dispatch snapshot timed out'))
      warnTurnSnapshotIssue(
        'pre-dispatch shell snapshot',
        `timed out after ${timeoutMs}ms - dispatching the shell command without a pre-command snapshot`,
      )
      resolve({
        status: 'skipped',
        reason: `pre-dispatch snapshot timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      createTurnSnapshot(opts, { ...deps, signal }),
      timedOut,
    ])
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle)
    }
  }
}

/**
 * SEC (review: snapshot-secrets-in-mirror-push): enforce the retention bound
 * on the private snapshot ref. Snapshots capture the UNCOMMITTED tracked
 * tree, which may hold secrets that were never committed; `git push
 * --mirror` would push every snapshot still reachable from
 * `refs/openbuff/turns`. When the chain exceeds MAX_RETAINED_SNAPSHOTS, the
 * oldest kept snapshot is rewritten with `git replace --graft` (no
 * parents), detaching everything older from the ref so it becomes
 * unreachable and stops growing the mirror-push surface. Snapshot
 * mechanics (chaining, restore, undo) are unchanged: only the retained
 * history length is bound. Best-effort and total: never throws.
 *
 * DISCLOSED REPO-GLOBAL SIDE EFFECT (audit finding, p2-c-turn-snapshots:
 * retention pruning mutates refs/replace): the graft writes
 * `refs/replace/<graftTarget>` — a REPO-GLOBAL namespace, NOT the private
 * `refs/openbuff/turns` ref. Replace refs are honored by the user's own
 * `git log`/`git diff` invocations that touch those objects and are pushed
 * by `git push --mirror` (one refs/replace entry accumulates per prune
 * cycle). Normal browsing is unaffected because snapshot commits sit
 * outside HEAD history, but this mutation is outside the module's "private
 * ref only" safety model and is disclosed here rather than hidden. The
 * mechanism is unchanged by this disclosure.
 */
export async function pruneTurnSnapshots(
  opts?: { projectRoot?: string; maxRetained?: number },
  deps?: TurnSnapshotDeps,
): Promise<void> {
  const root = resolveProjectRoot(opts)
  if (!root) {
    return
  }
  try {
    await withLegacySnapshotWriter(root, () => pruneTurnSnapshotsWithinAdmission(root, opts, deps))
  } catch { /* Retention is best effort. */ }
}

async function pruneTurnSnapshotsWithinAdmission(
  root: string,
  opts: { projectRoot?: string; maxRetained?: number } | undefined,
  deps: TurnSnapshotDeps | undefined,
): Promise<void> {
  try {
    const env = { ...getSystemProcessEnv() }
    if (!(await revParse(deps, TURN_SNAPSHOT_REF, root, env))) {
      return
    }
    const maxRetained = opts?.maxRetained ?? MAX_RETAINED_SNAPSHOTS
    // One bounded walk: only maxRetained + 1 entries are ever read, so the
    // per-snapshot overhead is a single extra git call in the common case.
    const { stdout } = await runGitCommand(
      deps,
      [
        'log',
        `--max-count=${maxRetained + 1}`,
        '--format=%H %ct %s',
        TURN_SNAPSHOT_REF,
      ],
      root,
      env,
    )
    const newestFirstShas = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => line.split(' ')[0] ?? '')
      .filter((sha) => /^[0-9a-f]{7,40}$/.test(sha))
    const { keep, prune } = prunePlanPure(newestFirstShas, maxRetained)
    if (prune.length === 0 || keep.length === 0) {
      return
    }
    // Graft the OLDEST kept snapshot into a root commit: its pruned parents
    // fall off the ref's history. The replace ref itself carries no snapshot
    // content, and the detached commits become garbage-collectable.
    const graftTarget = keep[keep.length - 1]
    if (!graftTarget) {
      return
    }
    await runGitCommand(deps, ['replace', '--graft', graftTarget], root, env)
  } catch {
    // Retention is best-effort; never fail the caller (createTurnSnapshot).
  }
}

export async function listTurnSnapshots(
  opts?: { projectRoot?: string },
  deps?: TurnSnapshotDeps,
): Promise<TurnSnapshotEntry[]> {
  const root = resolveProjectRoot(opts)
  if (!root) {
    return []
  }
  try {
    const env = { ...getSystemProcessEnv() }
    if (!(await isSnapshotCapableRepo(deps, root, env))) {
      return []
    }
    if (!(await revParse(deps, TURN_SNAPSHOT_REF, root, env))) {
      return []
    }
    // Reading never touches the user's index, so a plain `git log` is fine.
    const { stdout } = await runGitCommand(
      deps,
      [
        'log',
        `--max-count=${MAX_LISTED_SNAPSHOTS}`,
        '--format=%H %ct %s',
        TURN_SNAPSHOT_REF,
      ],
      root,
      env,
    )
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        const [sha, timestamp, ...labelParts] = line.split(' ')
        return {
          sha,
          timestamp: Number.parseInt(timestamp, 10),
          label: labelParts.join(' '),
        }
      })
  } catch {
    return []
  }
}

/**
 * Shared mechanics for undo/restore: materialize a snapshot commit's tree
 * into the tracked working tree via a private temp index, never touching the
 * real index, HEAD, or untracked files.
 */
async function checkoutSnapshotTree(
  deps: TurnSnapshotDeps | undefined,
  commitSha: string,
  root: string,
): Promise<void> {
  const tempDir = makeTempIndexDir()
  try {
    const indexEnv = {
      ...getSystemProcessEnv(),
      GIT_INDEX_FILE: path.join(tempDir, 'index'),
    }
    await runGitCommand(
      deps,
      ['read-tree', `${commitSha}^{tree}`],
      root,
      indexEnv,
    )
    await runGitCommand(
      deps,
      ['checkout-index', '-a', '-f', `--prefix=${checkoutPrefix(root)}`],
      root,
      indexEnv,
    )
  } finally {
    removeTempIndexDir(tempDir)
  }
}

export async function undoLastTurn(
  opts?: { projectRoot?: string },
  deps?: TurnSnapshotDeps,
): Promise<UndoOutcome> {
  const root = resolveProjectRoot(opts)
  if (!root) {
    return { status: 'unavailable' }
  }
  try {
    return await withLegacySnapshotWriter(root, async () => {
      const env = { ...getSystemProcessEnv() }
      if (!(await isSnapshotCapableRepo(deps, root, env))) {
        return { status: 'unavailable' }
      }
      const tip = await revParse(deps, TURN_SNAPSHOT_REF, root, env)
      if (!tip) {
        return { status: 'nothing-to-undo' }
      }
      // Undo steps back one snapshot: target is the parent of the newest one.
      // Newer snapshots are kept (the ref is not moved).
      const parent = await revParse(deps, `${tip}^`, root, env)
      if (!parent) {
        return { status: 'nothing-to-undo' }
      }
      await checkoutSnapshotTree(deps, parent, root)
      return { status: 'undone', toSha: parent }
    })
  } catch (error) {
    return { status: 'error', message: toErrorMessage(error) }
  }
}

export async function restoreToTurn(
  sha: string,
  opts?: { projectRoot?: string },
  deps?: TurnSnapshotDeps,
): Promise<RestoreOutcome> {
  const root = resolveProjectRoot(opts)
  if (!root) {
    return { status: 'unavailable' }
  }
  // Only hex shas are accepted: this both rejects typos early and prevents
  // user input from being parsed as git options (argv is otherwise injected
  // verbatim into `rev-parse --verify`).
  if (!/^[0-9a-fA-F]{4,40}$/.test(sha)) {
    return { status: 'not-found' }
  }
  try {
    return await withLegacySnapshotWriter(root, async () => {
      const env = { ...getSystemProcessEnv() }
      if (!(await isSnapshotCapableRepo(deps, root, env))) {
        return { status: 'unavailable' }
      }
      const resolved = await revParse(deps, `${sha}^{commit}`, root, env)
      if (!resolved) {
        return { status: 'not-found' }
      }
      await checkoutSnapshotTree(deps, resolved, root)
      return { status: 'restored', sha: resolved }
    })
  } catch (error) {
    return { status: 'error', message: toErrorMessage(error) }
  }
}

/**
 * Turn bisection (P2-T4): binary-search the snapshot chain to find the FIRST
 * turn whose tracked tree breaks a test command.
 *
 * - `bisectTurnsPure` is the pure search core (no git, no subprocess): it
 *   probes at most 1 + ceil(log2(n)) indices and assumes the OLDEST snapshot
 *   passes (a failing oldest snapshot is reported as an inconclusive
 *   baseline instead of a bogus "first failing turn").
 * - `runTurnBisection` materializes each probed snapshot with the SAME
 *   private mechanics as /restore (temp GIT_INDEX_FILE + checkout-index), so
 *   HEAD, the user's real index, and untracked files are never touched, and
 *   always restores the NEWEST snapshot's tree when the run ends (cancel,
 *   failure, or success). Leaving the tree at the last known-good snapshot
 *   is opt-in via `keepBestState`.
 * - The test command runs through argv arrays only (never a shell), with a
 *   10-minute bound per probe; a non-zero exit or timeout counts as "suite
 *   failed at this turn". A command that cannot even start (ENOENT,
 *   permission denied) is a command-level error instead of a failing probe.
 * - An in-flight guard rejects a second concurrent run: only one bisection
 *   may rewrite the tracked working tree at a time, so the ALWAYS-restores
 *   contract above cannot be broken by interleaved checkouts. The guard
 *   combines a process-local flag with a cross-process O_EXCL lock file
 *   keyed by the repo path (acquireTurnBisectionLock), so a second
 *   openbuff instance on the same repo fails closed as well.
 */

let bisectCancelled = false

/**
 * In-flight guard: only one bisection may rewrite the tracked working tree
 * at a time. Concurrent runs (or a bisection overlapping an agent turn)
 * would interleave checkoutSnapshotTree rewrites and break the
 * "ALWAYS restores the newest snapshot's tree when the run ends" contract.
 * This flag is process-local; the cross-process O_EXCL lock file below
 * (acquireTurnBisectionLock) covers second CLI instances on the same repo.
 */
let bisectRunning = false

/** Whether a turn bisection is currently rewriting the tracked working tree. */
export function isTurnBisectionRunning(): boolean {
  return bisectRunning
}

/** Request cancellation of a running turn bisection (/bisect-turn stop). */
export function cancelTurnBisection(): void {
  bisectCancelled = true
}

/**
 * Cooperative repository gate shared by snapshot capture and bisection.
 * Exclusive create is the only acquisition primitive. Dead, malformed and
 * unreadable owners remain held: this TS tier has no automatic crash recovery.
 * Every process must use this protocol; external removal is not OS-fenced.
 */
const BISECT_LOCK_DIR = path.join(tmpdir(), 'openbuff-turn-bisect')
const ownedTurnLocks = new Map<string, string>()

/** Canonical common Git directory also serializes linked worktree publishers. */
export function turnBisectionLockPath(projectRoot: string): string {
  let repository = path.resolve(projectRoot)
  try {
    repository = realpathSync(repository)
    const dotGit = path.join(repository, '.git')
    let gitDir = statSync(dotGit).isDirectory()
      ? dotGit
      : path.resolve(
          repository,
          readFileSync(dotGit, 'utf8')
            .trim()
            .replace(/^gitdir: /, ''),
        )
    try {
      gitDir = path.resolve(
        gitDir,
        readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim(),
      )
    } catch {
      // Ordinary repositories have no commondir file.
    }
    repository = realpathSync(gitDir)
  } catch {
    // Non-repositories still get a stable gate; Git reports unavailable later.
  }
  const key = createHash('sha1').update(repository).digest('hex')
  return path.join(BISECT_LOCK_DIR, `${key}.lock`)
}

/** Any existing/unknown owner blocks capture, even when its PID is dead. */
export function isTurnBisectionLockHeld(projectRoot: string): boolean {
  try {
    readFileSync(turnBisectionLockPath(projectRoot), 'utf8')
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
}

/** Refuse contention immediately, preserving the recovery point's turn basis. */
export function acquireTurnBisectionLock(projectRoot: string): boolean {
  try {
    mkdirSync(BISECT_LOCK_DIR, { recursive: true })
    const lockPath = turnBisectionLockPath(projectRoot)
    const token = `${process.pid}:${randomUUID()}`
    const fd = openSync(lockPath, 'wx')
    try {
      writeSync(fd, token)
    } finally {
      closeSync(fd)
    }
    ownedTurnLocks.set(lockPath, token)
    return true
  } catch {
    // Failed initialization also leaves inspectable unknown ownership.
    return false
  }
}

/** Only our exclusive acquisition can authorize release; never clean strangers. */
export function releaseTurnBisectionLock(projectRoot: string): void {
  const lockPath = turnBisectionLockPath(projectRoot)
  const token = ownedTurnLocks.get(lockPath)
  if (!token) return
  ownedTurnLocks.delete(lockPath)
  try {
    if (readFileSync(lockPath, 'utf8') === token) unlinkSync(lockPath)
  } catch {
    // Best effort; failed release leaves a recovery-needed gate.
  }
}

class BisectCancelledError extends Error {}

/**
 * The test command itself could not run (ENOENT, permission denied, empty
 * argv). Distinct from "the suite failed at this snapshot": a mistyped
 * command must never be reported as a failing baseline.
 */
class BisectCommandError extends Error {}

export type BisectProgress = {
  phase: 'start' | 'probe'
  index?: number
  count?: number
  sha?: string
  label?: string
}

export type BisectOutcome =
  | {
      status: 'found'
      failingSha: string
      failingLabel: string
      probesRun: number
      bestSha?: string
    }
  | {
      status: 'inconclusive'
      reason: 'baseline-fails' | 'no-failure-reproduced'
      probesRun: number
    }
  | { status: 'no-snapshots' }
  | { status: 'too-few-snapshots'; count: number }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'error'; message: string }

/**
 * Pure bisection core over `count` snapshots ordered oldest (index 0) to
 * newest (index count-1). `probeFn` returns true when the suite FAILS at the
 * probed index. Returns the smallest failing index, or null when nothing
 * fails; a failing index 0 breaks the "oldest passes" invariant and is
 * reported via `baselineFailed` without searching. Each index is probed at
 * most once and at most 1 + ceil(log2(count)) probes run.
 */
export async function bisectTurnsPure(
  count: number,
  probeFn: (index: number) => Promise<boolean>,
): Promise<{
  firstFailingIndex: number | null
  probesRun: number
  baselineFailed: boolean
}> {
  if (count <= 0) {
    return { firstFailingIndex: null, probesRun: 0, baselineFailed: false }
  }
  let probesRun = 0
  const probe = async (index: number): Promise<boolean> => {
    probesRun += 1
    return await probeFn(index)
  }
  if (await probe(0)) {
    return { firstFailingIndex: null, probesRun, baselineFailed: true }
  }
  let lo = 1
  let hi = count - 1
  let firstFailingIndex: number | null = null
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (await probe(mid)) {
      firstFailingIndex = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return { firstFailingIndex, probesRun, baselineFailed: false }
}

/**
 * Split a user test command into argv WITHOUT any shell: whitespace splits
 * tokens outside single/double quotes, and quoted sections keep their inner
 * whitespace. The output is only ever passed to execFile as an argv array,
 * so user input can never inject into a shell.
 */
function splitCommandArgv(command: string): string[] {
  const argv: string[] = []
  let current = ''
  let quote: string | null = null
  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        argv.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current.length > 0) {
    argv.push(current)
  }
  return argv
}

/** Per-probe bound: a hung suite must never stall the bisection forever. */
const BISECT_PROBE_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Default probe runner: execute the test command once from the project root
 * and resolve true only when it FAILS (non-zero exit or timeout). A
 * command-level failure - the process never started (ENOENT, EACCES, ...) or
 * the command is empty - throws BisectCommandError instead, so a mistyped
 * command is reported as an error, never as "the suite fails at the OLDEST
 * snapshot".
 */
async function defaultRunTestSuite(
  command: string,
  root: string,
): Promise<boolean> {
  const argv = splitCommandArgv(command)
  if (argv.length === 0) {
    throw new BisectCommandError('the test command is empty')
  }
  try {
    await execFileAsync(argv[0]!, argv.slice(1), {
      cwd: root,
      env: getSystemProcessEnv(),
      timeout: BISECT_PROBE_TIMEOUT_MS,
    })
    return false
  } catch (error) {
    const err = error as (Error & { code?: unknown; killed?: boolean }) | null
    // execFile sets a NUMERIC exit code when the process ran and exited
    // non-zero; a string code means the process never started (ENOENT,
    // EACCES, ...). Timeouts (ETIMEDOUT / killed) still count as probe
    // failures per the documented contract.
    if (
      err !== null &&
      typeof err.code === 'string' &&
      err.code !== 'ETIMEDOUT' &&
      err.killed !== true
    ) {
      throw new BisectCommandError(
        `test command '${argv[0]}' could not be run: ${err.code}`,
      )
    }
    return true
  }
}

export async function runTurnBisection(
  opts?: {
    projectRoot?: string
    command?: string
    keepBestState?: boolean
    onProgress?: (progress: BisectProgress) => void
  },
  deps?: TurnSnapshotDeps & {
    runTestSuite?: (
      entry: TurnSnapshotEntry,
      next: TurnSnapshotEntry | undefined,
    ) => Promise<boolean>
  },
): Promise<BisectOutcome> {
  // Fail closed against concurrent runs: two bisections would interleave
  // checkoutSnapshotTree rewrites of the same tracked working tree and
  // clobber each other's probes. Checked and set in the same synchronous
  // slice, so the guard is race-free within a process.
  if (bisectRunning) {
    return {
      status: 'error',
      message:
        'a turn bisection is already in flight - wait for it to finish or cancel it with /bisect-turn stop before starting another.',
    }
  }
  // A previous cancelled run must never poison the next one.
  bisectCancelled = false
  const root = resolveProjectRoot(opts)
  if (!root) {
    return { status: 'unavailable' }
  }
  // Cross-process guard (finding c): the bisectRunning flag cannot see a
  // second openbuff instance on the same repo, so a bisection also takes an
  // exclusive O_EXCL lock file keyed by the repo path. A lock held by a live
  // other process fails closed with the structured error shape; the lock is
  // released in the finally below so it can never leak past the run.
  if (!acquireTurnBisectionLock(root)) {
    return {
      status: 'error',
      message:
        'another openbuff process owns the snapshot/bisection repository gate, or its preserved owner requires recovery - retry after ownership is resolved.',
    }
  }
  bisectRunning = true
  try {
    return await withLegacySnapshotWriter(root, () => runTurnBisectionWithinAdmission(root, { ...opts, projectRoot: root }, deps))
  } catch (error) {
    return { status: 'error', message: toErrorMessage(error) }
  } finally {
    bisectRunning = false
    releaseTurnBisectionLock(root)
  }
}

async function runTurnBisectionWithinAdmission(
  root: string,
  opts?: {
    projectRoot?: string
    command?: string
    keepBestState?: boolean
    onProgress?: (progress: BisectProgress) => void
  },
  deps?: TurnSnapshotDeps & {
    runTestSuite?: (
      entry: TurnSnapshotEntry,
      next: TurnSnapshotEntry | undefined,
    ) => Promise<boolean>
  },
): Promise<BisectOutcome> {
  const command = opts?.command ?? 'bun test'
  const runSuite =
    deps?.runTestSuite ??
    (async (entry: TurnSnapshotEntry, next: TurnSnapshotEntry | undefined) =>
      await defaultRunTestSuite(command, root))
  const safeProgress = (progress: BisectProgress): void => {
    try {
      opts?.onProgress?.(progress)
    } catch {
      // A throwing progress callback must never break the bisection.
    }
  }
  try {
    const newestFirst = await listTurnSnapshots(opts, deps)
    if (newestFirst.length === 0) {
      return { status: 'no-snapshots' }
    }
    if (newestFirst.length < 3) {
      // A before/after pair plus the failing candidate is the minimum needed
      // to localize anything; 2 snapshots cannot.
      return { status: 'too-few-snapshots', count: newestFirst.length }
    }
    // Oldest → newest probe order (listTurnSnapshots is newest-first).
    const entries = [...newestFirst].reverse()
    safeProgress({ phase: 'start', count: entries.length })

    const probeFn = async (index: number): Promise<boolean> => {
      if (bisectCancelled) {
        throw new BisectCancelledError()
      }
      const entry = entries[index]!
      safeProgress({
        phase: 'probe',
        index,
        sha: entry.sha,
        label: entry.label,
      })
      // Same private mechanics as /restore: HEAD, the user's real index, and
      // untracked files are never touched.
      await checkoutSnapshotTree(deps, entry.sha, root)
      const failed = await runSuite(entry, entries[index + 1])
      if (bisectCancelled) {
        throw new BisectCancelledError()
      }
      return failed
    }

    const result = await bisectTurnsPure(entries.length, probeFn)

    // Mandatory cleanup: the tracked working tree goes back to the newest
    // snapshot's state (the pre-bisect view) no matter how the search ended.
    try {
      await checkoutSnapshotTree(deps, entries[entries.length - 1]!.sha, root)
    } catch (error) {
      return {
        status: 'error',
        message: `bisection finished but restoring the newest tracked state failed: ${toErrorMessage(error)}`,
      }
    }
    if (result.baselineFailed) {
      return {
        status: 'inconclusive',
        reason: 'baseline-fails',
        probesRun: result.probesRun,
      }
    }
    if (result.firstFailingIndex === null) {
      return {
        status: 'inconclusive',
        reason: 'no-failure-reproduced',
        probesRun: result.probesRun,
      }
    }
    const failing = entries[result.firstFailingIndex]!
    const bestSha =
      result.firstFailingIndex > 0
        ? entries[result.firstFailingIndex - 1]!.sha
        : undefined
    // Opt-in: leave the tracked tree at the last known-good snapshot.
    if (opts?.keepBestState === true && bestSha !== undefined) {
      try {
        await checkoutSnapshotTree(deps, bestSha, root)
      } catch (error) {
        return {
          status: 'error',
          message: `found the failing turn but restoring the best state failed: ${toErrorMessage(error)}`,
        }
      }
    }
    return {
      status: 'found',
      failingSha: failing.sha,
      failingLabel: failing.label,
      probesRun: result.probesRun,
      bestSha,
    }
  } catch (error) {
    if (error instanceof BisectCancelledError) {
      // Best-effort restore of the newest tree so a cancelled run never
      // leaves the working tree at a probed snapshot.
      try {
        const listed = await listTurnSnapshots(opts, deps)
        if (listed.length > 0) {
          await checkoutSnapshotTree(deps, listed[0]!.sha, root)
        }
      } catch {
        // The cancelled outcome is still reported even if this fails.
      }
      return { status: 'cancelled' }
    }
    // A thrown probe failure (e.g. a mistyped test command) must still
    // restore the newest snapshot's tree before the error is reported.
    try {
      const listed = await listTurnSnapshots(opts, deps)
      if (listed.length > 0) {
        await checkoutSnapshotTree(deps, listed[0]!.sha, root)
      }
    } catch {
      // The error outcome is still reported even if this restore fails.
    }
    return { status: 'error', message: toErrorMessage(error) }
  }
}
