import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, rm, rmdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { realIdGen } from '@codebuff/common/deps/real-runtime-deps'
import { terminalExecutionStatusSchema } from '@codebuff/common/tools/params/tool/run-terminal-command'

import type { FileHandle } from 'node:fs/promises'
import type { IdGen } from '@codebuff/common/types/contracts/agent-runtime'
import type { ExecutionActor, ToolExecutionIdentity } from '@codebuff/common/types/contracts/client'
import type { StartAgentRunFn } from '@codebuff/common/types/contracts/database'

const TEMP_ROOT = '/tmp'
const CLONE_TIMEOUT_MS = 600_000
const SETTLEMENT_TIMEOUT_MS = 5_000
const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

export function normalizeLibrarianRepoUrl(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 170 || /\s/.test(input)) return
  const match = /^https:\/\/github\.com\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?)\/([a-zA-Z0-9._-]{1,104})\/?$/.exec(input)
  if (!match) return
  const owner = match[1].toLowerCase()
  const repo = match[2].toLowerCase().replace(/\.git$/, '')
  if (owner.includes('--') || !repo || repo.length > 100 || repo === '.' || repo === '..' || repo.endsWith('.git')) return
  return `https://github.com/${owner}/${repo}`
}

export type LibrarianCloneRequest = Readonly<{
  schemaVersion: 1
  custodyId: string
  agentId: string
  repoUrl: string
  cloneDir: string
}>

/** Implemented only by a trusted host with an authorized, bounded process scope.
 * Execute the exact canonical public HTTPS checkout into the preallocated empty
 * directory; no caller credentials, Git URL rewrites, arbitrary argv, shell,
 * submodules or redirects to a different identity. Return the request fields,
 * settlement: 'confirmed' only after all effects have stopped, typed host
 * executionStatus, and checkout: 'confirmed' only for the exact checkout.
 * A missing/mismatched receipt never authorizes access or recursive removal.
 */
export type LibrarianCloneOrigin = Readonly<{ parentActor?: ExecutionActor; spawn?: ToolExecutionIdentity }>

/** Access to the current holder identity, not to mutable file handles. */
export type LibrarianCheckoutWitness = Readonly<{
  dev: string
  ino: string
  matches(requireEmpty?: boolean): Promise<boolean>
  hasCheckedOutIndex(): Promise<boolean>
}>

export type LibrarianCloneAdapter = (
  request: LibrarianCloneRequest,
  signal: AbortSignal,
  origin: LibrarianCloneOrigin,
  checkout: LibrarianCheckoutWitness,
) => Promise<unknown>

export type LibrarianClonePreflight = (
  source: Readonly<Pick<LibrarianCloneRequest, 'agentId' | 'repoUrl'>>,
  signal: AbortSignal,
  origin: LibrarianCloneOrigin,
) => LibrarianCloneAdapter | undefined

// Authority belongs to a run-local host callback; prompts, templates, replay,
// and serialized child bridges cannot install it. No legacy terminal fallback.
const adapters = new WeakMap<StartAgentRunFn, LibrarianClonePreflight>()
export function bindLibrarianClonePreflight(startAgentRun: StartAgentRunFn, preflight: LibrarianClonePreflight): void {
  if (adapters.has(startAgentRun)) throw new Error('A librarian adapter is already bound to this host run.')
  adapters.set(startAgentRun, preflight)
}

export function bindLibrarianCloneAdapter(startAgentRun: StartAgentRunFn, adapter: LibrarianCloneAdapter): void {
  bindLibrarianClonePreflight(startAgentRun, () => adapter)
}

type Custody = 'not-created' | 'cleaned' | 'retained' | 'unconfirmed'
type Settlement = { custody: Custody; recoveryPath?: string }
type CloneFailure = Settlement & {
  status: 'invalid-source' | 'unavailable' | 'refused' | 'failed' | 'cancelled' | 'timed-out' | 'unconfirmed'
  error: string
}
type Ready = {
  status: 'ready'
  receipt: LibrarianCloneRequest & { requestedRepoUrl: string }
  settle(retain: boolean, signal?: AbortSignal): Promise<Settlement>
}
type Preparation = Ready | CloneFailure

type OwnedCheckout = {
  root: FileHandle
  owner: FileHandle
  checkout: FileHandle
  ownerPath: string
  anchoredOwnerPath: string
  anchoredCheckoutPath: string
  cloneDir: string
}

const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`
const safeDocs = 'Use researcher-docs or researcher-web for public documentation instead.'

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function sameDirectory(path: string, handle: FileHandle): Promise<boolean> {
  const [current, owned] = await Promise.all([lstat(path, { bigint: true }), handle.stat({ bigint: true })])
  return current.isDirectory() && current.dev === owned.dev && current.ino === owned.ino
}

async function checkoutMatches(owned: OwnedCheckout): Promise<boolean> {
  return await sameDirectory(TEMP_ROOT, owned.root) &&
    await sameDirectory(owned.anchoredOwnerPath, owned.owner) &&
    await sameDirectory(owned.anchoredCheckoutPath, owned.checkout)
}

async function hasGitHead(owned: OwnedCheckout): Promise<boolean> {
  const gitDir = await open(join(fdPath(owned.checkout), '.git'), DIRECTORY_FLAGS)
  try {
    return (await lstat(join(fdPath(gitDir), 'HEAD'))).isFile()
  } finally {
    await gitDir.close()
  }
}

async function checkoutWitness(owned: OwnedCheckout): Promise<LibrarianCheckoutWitness> {
  const { dev, ino } = await owned.checkout.stat({ bigint: true })
  return Object.freeze({
    dev: String(dev), ino: String(ino),
    async matches(requireEmpty = false) {
      try {
        return await checkoutMatches(owned) &&
          (!requireEmpty || (await readdir(fdPath(owned.checkout))).length === 0)
      } catch { return false }
    },
    async hasCheckedOutIndex() {
      try {
        const gitDir = await open(join(fdPath(owned.checkout), '.git'), DIRECTORY_FLAGS)
        try {
          const index = await lstat(join(fdPath(gitDir), 'index'))
          // An empty remote can exit 0 with HEAD but no checkout or index.
          return index.isFile() && index.nlink === 1 && index.size > 12
        } finally { await gitDir.close() }
      } catch { return false }
    },
  })
}

function close(...handles: (FileHandle | undefined)[]): void {
  for (const handle of handles) void handle?.close().catch(() => {})
}

async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined
  let onAbort: () => void = () => {}
  const stopped = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([work, stopped])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function uncertainty(owned: OwnedCheckout): Settlement {
  return { custody: 'unconfirmed', recoveryPath: owned.ownerPath }
}

function settleCheckout(owned: OwnedCheckout, retain: boolean, signal?: AbortSignal): Promise<Settlement> {
  const deadline = AbortSignal.timeout(SETTLEMENT_TIMEOUT_MS)
  const cleanup = (async (): Promise<Settlement> => {
    try {
      if (!(await checkoutMatches(owned)) || deadline.aborted) return uncertainty(owned)
      if (retain && !signal?.aborted) {
        if (!(await hasGitHead(owned)) || !(await checkoutMatches(owned)) || deadline.aborted) return uncertainty(owned)
        if (!signal?.aborted) return { custody: 'retained' }
      }
      // Recursive deletion is restricted to our private holder and rechecked
      // checkout. Never recurse via a user path, and never retry on replacement.
      await rm(owned.anchoredCheckoutPath, { recursive: true, force: false, maxRetries: 0 })
      if (deadline.aborted || !(await sameDirectory(owned.anchoredOwnerPath, owned.owner)) || deadline.aborted) return uncertainty(owned)
      await rmdir(owned.anchoredOwnerPath)
      return { custody: 'cleaned' }
    } catch {
      return uncertainty(owned)
    } finally {
      close(owned.checkout, owned.owner, owned.root)
    }
  })()
  // Node fs removal is not cancellable once requested. No further operations
  // are started after the deadline, and an in-flight one is never declared clean.
  return untilAborted(cleanup, deadline).then((value) => value ?? uncertainty(owned))
}

export async function prepareOwnedLibrarianClone(input: {
  startAgentRun: StartAgentRunFn
  agentId: string
  idGen?: Pick<IdGen, 'uuid'>
  parentActor?: ExecutionActor
  executionIdentity?: ToolExecutionIdentity
  repoUrl: unknown
  planOnly: boolean
  joinedInProcess: boolean
  signal: AbortSignal
}): Promise<Preparation> {
  const { planOnly, joinedInProcess, signal, startAgentRun } = input
  const fail = (status: CloneFailure['status'], error: string, settlement: Settlement = { custody: 'not-created' }): CloneFailure => ({ status, error, ...settlement })
  if (planOnly) return fail('refused', `plan_mode_read_only: Librarian checkout is unavailable in PLAN. ${safeDocs}`)
  const repoUrl = normalizeLibrarianRepoUrl(input.repoUrl)
  if (!repoUrl) return fail('invalid-source', 'params.repoUrl must be a public HTTPS URL of the form https://github.com/<owner>/<repo>.')
  if (signal.aborted) return fail('cancelled', 'Librarian checkout was cancelled before allocation.')
  const preflight = adapters.get(startAgentRun)
  if (!joinedInProcess || process.platform !== 'linux' || !preflight) {
    return fail('unavailable', `Librarian requires a bound host checkout adapter, local Linux custody, and an in-process joined spawn. ${safeDocs}`)
  }
  const source = Object.freeze({ agentId: input.agentId, repoUrl })
  const origin = Object.freeze({ parentActor: input.parentActor, spawn: input.executionIdentity })
  let adapter: LibrarianCloneAdapter | undefined
  try { adapter = preflight(source, signal, origin) } catch { /* No authority to allocate. */ }
  if (!adapter) return fail('unavailable', `Librarian has no authorized checkout scope for this spawn. ${safeDocs}`)

  let custodyId: string
  try { custodyId = (input.idGen ?? realIdGen).uuid() }
  catch { return fail('unavailable', 'Librarian could not allocate a custody identity.') }

  let root: FileHandle | undefined
  let owner: FileHandle | undefined
  let checkout: FileHandle | undefined
  let ownerPath: string | undefined
  let owned: OwnedCheckout
  try {
    root = await open(TEMP_ROOT, DIRECTORY_FLAGS)
    // Require a trusted temp namespace. In a shared temp root the sticky bit
    // protects entries against rename by other unprivileged UIDs.
    const rootStat = await root.stat()
    const uid = process.getuid?.()
    if ((rootStat.uid !== 0 && rootStat.uid !== uid) || ((rootStat.mode & 0o022) && !(rootStat.mode & 0o1000))) {
      close(root)
      return fail('unavailable', 'Librarian cannot verify the host temp directory.')
    }
    signal.throwIfAborted()
    const anchoredOwnerPath = await mkdtemp(join(fdPath(root), 'openbuff-librarian-'))
    ownerPath = join(TEMP_ROOT, basename(anchoredOwnerPath))
    owner = await open(anchoredOwnerPath, DIRECTORY_FLAGS)
    const ownerStat = await owner.stat()
    if (ownerStat.uid !== uid || (ownerStat.mode & 0o077) !== 0) throw new Error('Private holder not verified')
    const anchoredCheckoutPath = join(fdPath(owner), 'checkout')
    await mkdir(anchoredCheckoutPath, { mode: 0o700 })
    checkout = await open(anchoredCheckoutPath, DIRECTORY_FLAGS)
    owned = { root, owner, checkout, ownerPath, anchoredOwnerPath, anchoredCheckoutPath, cloneDir: join(ownerPath, 'checkout') }
  } catch {
    close(checkout, owner, root)
    return fail(signal.aborted ? 'cancelled' : 'unavailable', 'Librarian could not acquire an exclusive host checkout.', ownerPath ? { custody: 'unconfirmed', recoveryPath: ownerPath } : undefined)
  }

  const settle = (retain: boolean, signal?: AbortSignal) => settleCheckout(owned, retain, signal)
  if (signal.aborted) return fail('cancelled', 'Librarian checkout was cancelled before dispatch.', await settle(false))
  const request: LibrarianCloneRequest = Object.freeze({
    schemaVersion: 1, custodyId, agentId: input.agentId, repoUrl, cloneDir: owned.cloneDir,
  })
  const deadline = AbortSignal.timeout(CLONE_TIMEOUT_MS)
  const cloneSignal = AbortSignal.any([signal, deadline])
  const launched = Promise.resolve()
    .then(async () => adapter(request, cloneSignal, origin, await checkoutWitness(owned)))
    .then(record, () => undefined)
  let evidence = await untilAborted(launched, cloneSignal)
  if (cloneSignal.aborted && evidence === undefined) {
    evidence = await untilAborted(launched, AbortSignal.timeout(SETTLEMENT_TIMEOUT_MS))
  }
  const matches = evidence && Object.entries(request).every(([key, value]) => evidence[key] === value)
  const execution = terminalExecutionStatusSchema.safeParse(evidence?.executionStatus)
  const settled = matches && evidence?.settlement === 'confirmed' && execution.success &&
    !['background-started', 'cleanup-uncertain', 'missing', 'malformed', 'legacy-unclassified'].includes(execution.data.kind)
  if (!settled) {
    // The adapter might still own a running process. Do not race it with rm.
    close(owned.checkout, owned.owner, owned.root)
    return fail(signal.aborted ? 'cancelled' : deadline.aborted ? 'timed-out' : 'unconfirmed', 'Librarian has no matching, settled host evidence for this checkout; cleanup was not confirmed.', uncertainty(owned))
  }

  const status = execution.data
  if (signal.aborted || status.kind === 'cancelled') return fail('cancelled', 'Librarian checkout was cancelled.', await settle(false))
  if (deadline.aborted || status.kind === 'timed-out') return fail('timed-out', 'Librarian checkout timed out.', await settle(false))
  if (status.kind === 'refused') return fail('refused', `The host refused Librarian checkout. ${safeDocs}`, await settle(false))
  if (status.kind === 'exited' && status.source === 'host' && status.exitCode !== 0 || status.kind === 'failed-to-start' || status.kind === 'signalled') {
    return fail('failed', 'The host checkout execution failed.', await settle(false))
  }
  const verified = status.kind === 'exited' && status.source === 'host' && status.exitCode === 0 && evidence?.checkout === 'confirmed' &&
    await untilAborted(checkoutMatches(owned).then(async (matches) => matches && await hasGitHead(owned)).catch(() => false), AbortSignal.timeout(SETTLEMENT_TIMEOUT_MS))
  if (signal.aborted) return fail('cancelled', 'Librarian checkout was cancelled.', await settle(false))
  if (!verified) return fail('unconfirmed', 'The host did not verify the checkout in its allocated directory.', await settle(false))

  let settlement: Promise<Settlement> | undefined
  return {
    status: 'ready',
    receipt: Object.freeze({ ...request, requestedRepoUrl: input.repoUrl as string }),
    settle: (retain, signal) => settlement ??= settle(retain, signal),
  }
}

/** Only the runtime session can decide retention; model fields are never copied. */
export async function finalizeOwnedLibrarianClone(
  preparation: Preparation,
  output: unknown,
  options: { retain: boolean; signal?: AbortSignal; incomplete?: boolean },
) {
  const proposed = record(output)
  const value = proposed?.type === 'structuredOutput' ? record(proposed.value) : undefined
  const answer = typeof value?.answer === 'string' ? value.answer.trim() : ''
  const usable = preparation.status === 'ready' && value?.status === 'answered' && !!answer && !options.incomplete && !options.signal?.aborted
  const settlement = preparation.status === 'ready'
    ? await preparation.settle(usable && options.retain, options.signal)
    : preparation
  const success = usable && (settlement.custody === 'cleaned' || settlement.custody === 'retained') && !options.signal?.aborted
  const retained = success && settlement.custody === 'retained'
  const cloneDir = preparation.status === 'ready' ? preparation.receipt.cloneDir : ''
  const relevantFiles = preparation.status === 'ready' && Array.isArray(value?.relevantFiles)
    ? [...new Set(value.relevantFiles.filter((path): path is string => {
        if (typeof path !== 'string' || !path.startsWith(`${cloneDir}/`) || /[\\\u0000-\u001f\u007f]/.test(path)) return false
        return path.slice(cloneDir.length + 1).split('/').every((segment) => segment && segment !== '.' && segment !== '..')
      }))].slice(0, 50)
    : []
  return {
    type: 'structuredOutput' as const,
    value: {
      status: success ? 'answered' : 'failed',
      answer: usable ? answer : '',
      relevantFiles,
      cloneDir: retained ? cloneDir : '',
      cloneRetained: retained,
      cloneCustody: success || settlement.custody !== 'retained' ? settlement.custody : 'unconfirmed',
      cloneStatus: preparation.status !== 'ready' ? preparation.status : options.signal?.aborted ? 'cancelled' : success ? 'completed' : settlement.custody === 'unconfirmed' ? 'unconfirmed' : 'failed',
      ...(settlement.recoveryPath ? { cloneRecoveryPath: settlement.recoveryPath } : {}),
      ...(usable && value?.agentHarvestedFallback === true ? { agentHarvestedFallback: true } : {}),
      ...(!success ? {
        error: preparation.status !== 'ready' ? preparation.error
          : options.signal?.aborted ? 'Librarian was cancelled.'
          : settlement.custody === 'unconfirmed' ? 'Librarian could not confirm safe checkout cleanup or retention.'
          : 'Librarian finished without a usable answer.',
      } : {}),
    },
  }
}
