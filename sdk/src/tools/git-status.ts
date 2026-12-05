import { createHash } from 'node:crypto'
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { SIGTERM_GRACE_MS } from '../services/semgrep-baseline'
import { prepareHarnessGitReadArgv } from '../services/harness-enforcement'
import {
  admitNodeLaunch,
  deriveExecutionContext,
  dispatchNodeLaunch,
  executionLimitMs,
  executionRefusal,
  prepareNodeLaunch,
  refusalForSignal,
  scheduleNodeDeadline,
  trustedNodeSpawn,
} from '../services/execution-launch'

import { resolveFilePathWithinProject } from './path-utils'

import type { CodebuffToolOutput } from '../../../common/src/tools/list'
import type { GitStatusWorkspaceBasis } from '@codebuff/common/tools/params/tool/git-status'
import type { ExecutionAdapterContext, Refusal } from '@codebuff/common/types/contracts/execution-context'
import type { NodeLaunchPreparer } from '../services/execution-launch'

const DEFAULT_MAX_CHARS = 40_000
const MAX_STATUS_BYTES = 8 * 1024 * 1024
const gitOid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export type GitStatusOutput = CodebuffToolOutput<'git_status'>

/**
 * Hashes every raw byte while retaining only a bounded presentation prefix.
 */
class BoundedOutputCollector {
  private chunks: Buffer[] = []
  private retained = 0
  total = 0
  private hash = createHash('sha256')

  constructor(private readonly cap: number, private readonly offset = 0) {}

  push(chunk: Buffer): void {
    const skip = Math.max(0, this.offset - this.total)
    this.total += chunk.length
    this.hash.update(chunk)
    const remaining = this.cap - this.retained
    if (remaining <= 0 || skip >= chunk.length) return
    const take = Math.min(remaining, chunk.length - skip)
    // Copy a partial chunk so its unseen tail cannot stay retained by a view.
    this.chunks.push(Buffer.from(chunk.subarray(skip, skip + take)))
    this.retained += take
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8')
  }

  page(): { text: string; end: number } {
    const bytes = Buffer.concat(this.chunks)
    let end = bytes.length
    if (this.total > this.offset + this.retained) {
      for (let index = end - 1; index >= Math.max(0, end - 4); index--) {
        const byte = bytes[index]!
        if ((byte & 0xc0) === 0x80) continue
        const width = byte < 0xc0 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4
        if (index + width > end) end = index
        break
      }
    }
    return { text: bytes.subarray(0, end).toString('utf8'), end: this.offset + end }
  }

  digest(): string {
    return this.hash.digest('hex')
  }
}

export type GitExecutionOptions = {
  executionContext?: ExecutionAdapterContext
  branchId?: string
  /** Trusted phase keeps retries memoized without conflating before/after. */
  phase?: string
  environmentOverlay?: Readonly<Record<string, string | undefined>>
  timeoutMs?: number
  sigtermGraceMs?: number
  /** Effectful callers wait for snapshot-process cleanup before returning. */
  joinCancellation?: boolean
  prepareLaunch?: NodeLaunchPreparer
  stdoutOffset?: number
}

export type GitBoundedResult = {
  stdout: string
  stderr: string
  exitCode: number
  stdoutTotalBytes: number
  stdoutSha256: string
  stdoutComplete: boolean
  stdoutTruncated: boolean
  stdoutWindowEnd?: number
  executionRefusal?: Refusal
}

function refusedGit(refusal: Refusal): GitBoundedResult {
  return {
    stdout: '', stderr: refusal.cause, exitCode: -1,
    stdoutTotalBytes: 0,
    stdoutSha256: createHash('sha256').digest('hex'),
    stdoutComplete: false, stdoutTruncated: false,
    executionRefusal: refusal,
  }
}

async function executeGit(
  args: readonly string[],
  cwd: string,
  signal: AbortSignal | undefined,
  options: GitExecutionOptions & { maxOutputBytes: number },
): Promise<GitBoundedResult> {
  const argv = prepareHarnessGitReadArgv(args)
  const captured = {
    ...options,
    environmentOverlay: options.environmentOverlay ? { ...options.environmentOverlay } : undefined,
  }
  if (signal?.aborted) return refusedGit(refusalForSignal(signal))
  const limit = executionLimitMs(captured.timeoutMs)
  if (!limit.ok) return refusedGit(limit)
  if (!Number.isSafeInteger(captured.maxOutputBytes) || captured.maxOutputBytes < 0) {
    return refusedGit(executionRefusal('invalid-context', 'Git output bound is invalid'))
  }
  if (captured.stdoutOffset !== undefined && (!Number.isSafeInteger(captured.stdoutOffset) || captured.stdoutOffset < 0)) {
    return refusedGit(executionRefusal('invalid-context', 'Git output offset is invalid'))
  }
  const graceMs = captured.sigtermGraceMs ?? SIGTERM_GRACE_MS
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) {
    return refusedGit(executionRefusal('invalid-context', 'Git termination grace is invalid'))
  }
  const context = deriveExecutionContext(captured.executionContext, `git:${captured.branchId ?? ''}:${captured.phase ?? 'direct'}`, limit.value)
  if (!context.ok) return refusedGit(context)
  const launch = prepareNodeLaunch({
    executionContext: context.value,
    executable: 'git', argv, cwd,
    branchId: captured.branchId ?? '',
    environmentOverlay: captured.environmentOverlay,
    adapterOptions: {
      stdio: 'ignore-pipe-pipe', shell: false, detached: false,
      windowsHide: false, sigtermGraceMs: graceMs,
      phase: captured.phase ?? 'direct',
    },
  }, captured.prepareLaunch)
  if (!launch.ok) return refusedGit(launch)
  const hostSignal = context.value.signal
  const admission = admitNodeLaunch(launch.value, hostSignal ?? signal)
  const admitted = await (captured.joinCancellation && signal && signal !== hostSignal
    ? new Promise<Awaited<typeof admission>>(resolve => {
        const onAbort = () => resolve(refusalForSignal(hostSignal?.aborted ? hostSignal : signal))
        signal.addEventListener('abort', onAbort, { once: true })
        void admission.then(result => {
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        })
        if (signal.aborted) onAbort()
      })
    : admission)
  if (!admitted.ok) return refusedGit(admitted)
  if (captured.joinCancellation && signal?.aborted) return refusedGit(refusalForSignal(hostSignal?.aborted ? hostSignal : signal))
  const spawn = trustedNodeSpawn(context.value)
  const dispatched = dispatchNodeLaunch(admitted.value, (input) => spawn(
    input.executable, input.argv, {
      cwd: input.cwd, env: input.env, signal: input.resourceSignal,
      stdio: ['ignore', 'pipe', 'pipe'], shell: false,
      detached: false, windowsHide: false,
    },
  ), { sigtermGraceMs: graceMs })
  if (!dispatched.ok) return refusedGit(dispatched)
  const node = dispatched.value
  const child = node.child
  const resourceSignal = node.input.resourceSignal
  return await new Promise((resolve) => {
    const stdoutCollector = new BoundedOutputCollector(captured.maxOutputBytes, captured.stdoutOffset)
    const stderrCollector = new BoundedOutputCollector(captured.maxOutputBytes)
    let settled = false
    let stopping = false
    let cancelDeadline: (() => void) | undefined
    const settle = (result: { exitCode: number; stderrNote?: string; refusal?: Refusal }) => {
      if (settled) return
      settled = true
      cancelDeadline?.()
      resourceSignal.removeEventListener('abort', onAbort)
      signal?.removeEventListener('abort', onCallerAbort)
      const observed = node.observation()
      const refusal = result.refusal ?? node.resourceRefusal() ?? (!observed.ok ? observed : undefined)
      const exitCode = refusal ? -1 : result.exitCode
      const page = captured.stdoutOffset !== undefined ? stdoutCollector.page() : undefined
      resolve({
        stdout: page?.text ?? stdoutCollector.text(),
        stderr: stderrCollector.text() + (refusal?.cause ?? result.stderrNote ?? ''),
        exitCode,
        stdoutTotalBytes: stdoutCollector.total,
        stdoutSha256: stdoutCollector.digest(),
        stdoutComplete: !refusal && (exitCode === 0 || exitCode === 1),
        stdoutTruncated: stdoutCollector.total > (captured.stdoutOffset ?? 0) + captured.maxOutputBytes,
        ...(page && { stdoutWindowEnd: page.end }),
        ...(refusal ? { executionRefusal: refusal } : {}),
      })
    }
    const stop = (refusal: Refusal) => {
      if (settled || stopping) return
      if (!captured.joinCancellation) {
        // Ordinary Git reads report cancellation promptly; the bound scope
        // still owns termination and escalation. Validation explicitly joins.
        settle({ exitCode: -1, refusal })
        return
      }
      stopping = true
      const deadline = refusal.reason === 'deadline-exhausted'
      void node.scope.requestStop(deadline ? 'deadline' : 'owner-cancel', deadline)
        .then(() => settle({ exitCode: -1, refusal }))
    }
    const onAbort = () => stop(refusalForSignal(resourceSignal))
    const onCallerAbort = () => {
      if (captured.joinCancellation && signal) stop(refusalForSignal(hostSignal?.aborted ? hostSignal : signal))
    }
    if (node.input.resourceRemainingMs !== null) {
      cancelDeadline = scheduleNodeDeadline(node.remainingResourceMs, () => {
        stop(node.resourceRefusal() ?? (resourceSignal.aborted
          ? refusalForSignal(resourceSignal) : executionRefusal('deadline-exhausted', 'Git resource deadline exhausted')))
      })
    }
    child.stdout?.on('data', (chunk: Buffer) => { if (!settled) stdoutCollector.push(chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { if (!settled) stderrCollector.push(chunk) })
    child.on('error', (error) => {
      if (resourceSignal.aborted) return onAbort()
      if (captured.joinCancellation && signal?.aborted) return onCallerAbort()
      const observed = node.observation()
      settle({ exitCode: -1, stderrNote: error.message, refusal: !observed.ok ? observed : undefined })
    })
    child.on('close', (code) => {
      if (resourceSignal.aborted) return onAbort()
      if (captured.joinCancellation && signal?.aborted) return onCallerAbort()
      if (!stopping) settle({ exitCode: code ?? -1 })
    })
    resourceSignal.addEventListener('abort', onAbort, { once: true })
    if (captured.joinCancellation) signal?.addEventListener('abort', onCallerAbort, { once: true })
    if (resourceSignal.aborted) onAbort()
    else if (signal?.aborted) onCallerAbort()
  })
}

/** Complete byte hashing with bounded retained output and captured lifetime. */
export async function runGitBounded(
  args: readonly string[],
  cwd: string,
  signal: AbortSignal | undefined,
  options: GitExecutionOptions & { timeoutMs: number; maxOutputBytes: number },
): Promise<GitBoundedResult> {
  return executeGit(args, cwd, signal, options)
}

/** Compatibility result shape; an omitted local limit retains the parent cap. */
export async function runGit(
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
  options: GitExecutionOptions = {},
): Promise<{ stdout: string; stderr: string; exitCode: number; executionRefusal?: Refusal }> {
  const result = await executeGit(args, cwd, signal, { ...options, maxOutputBytes: Number.MAX_SAFE_INTEGER })
  return {
    stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode,
    ...(result.executionRefusal ? { executionRefusal: result.executionRefusal } : {}),
  }
}

/** NUL records avoid porcelain-v1 pathname quoting and ambiguous rename arrows. */
function parseGateStatus(output: string) {
  if (!output.endsWith('\0') || Buffer.byteLength(output) > MAX_STATUS_BYTES) return undefined
  const records = output.slice(0, -1).split('\0')
  const changes = new Map<string, { xy: string; headDeletion: boolean }>()
  let comparisonBasis: string | undefined
  let branch: string | undefined
  const add = (file: string, xy: string, headDeletion = false) => {
    if (!file || /[\x00-\x1f\x7f\ufffd]/.test(file) || !/^[. MADRCUT?!]{2}$/.test(xy)) throw new Error('Invalid Git membership record')
    changes.set(file, { xy: xy.replaceAll('.', ' '), headDeletion })
  }
  try {
    for (let i = 0; i < records.length; i++) {
      const record = records[i]!
      if (record.startsWith('# branch.oid ')) {
        const oid = record.slice(13)
        if (comparisonBasis || (oid !== '(initial)' && !gitOid.test(oid))) return undefined
        comparisonBasis = oid === '(initial)' ? 'unborn' : oid
      } else if (record.startsWith('# branch.head ')) branch = record.slice(14)
      else if (record.startsWith('# ')) continue
      else if (record.startsWith('? ') || record.startsWith('! ')) {
        add(record.slice(2), record[0]!.repeat(2))
      } else {
        const columns = record[0] === '1' ? 8 : record[0] === '2' ? 9 : record[0] === 'u' ? 10 : 0
        if (!columns) return undefined
        const fields = record.split(' ', columns)
        if (fields.length !== columns) return undefined
        const file = record.slice(fields.join(' ').length + 1)
        const xy = fields[1]!
        // In ordinary/rename records mH and hH describe the HEAD entry.
        // A staged addition removed from disk is AD with no HEAD entry;
        // unmerged records have stage entries instead of HEAD metadata.
        const inHead = record[0] !== 'u' && /^(100644|100755|120000|160000)$/.test(fields[3]!) &&
          gitOid.test(fields[6]!) && /[^0]/.test(fields[6]!)
        add(file, xy, record[0] === '1' && xy.includes('D') && inHead)
        if (record[0] === '2') {
          const previous = records[++i]
          if (!previous || !/^[RC][0-9]+$/.test(fields[8]!)) return undefined
          // For a staged rename, the HEAD metadata belongs to the source,
          // not to the destination (even if the latter was also removed).
          if (fields[8]!.startsWith('R')) add(previous, 'D ', xy[0] === 'R' && inHead)
        }
      }
      if (changes.size > 100_000) return undefined
    }
  } catch {
    return undefined
  }
  return comparisonBasis ? {
    comparisonBasis, branch,
    changes: Array.from(changes, ([path, { xy }]) => ({ path, xy })),
    confirmedDeletions: Array.from(changes).filter(([, row]) => row.headDeletion).map(([file]) => file),
  } : undefined
}

// Do not pair the requested physical checkout with a different repository,
// index or object view injected by the captured process environment.
export const gateGitEnvironment = Object.freeze({
  GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_COMMON_DIR: undefined,
  GIT_IMPLICIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_NAMESPACE: undefined,
  GIT_OBJECT_DIRECTORY: undefined, GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_CONFIG_PARAMETERS: undefined, GIT_CONFIG_COUNT: undefined, GIT_NO_REPLACE_OBJECTS: '1',
})

type UnavailableWorkspaceBasis = Extract<GitStatusWorkspaceBasis, { kind: 'unavailable' }>
function unavailableBasis(reason: UnavailableWorkspaceBasis['reason']): UnavailableWorkspaceBasis {
  return { kind: 'unavailable', reason }
}

type GateStatusCapture =
  | { gateStatus: NonNullable<ReturnType<typeof parseGateStatus>>; workspaceBasis: GitStatusWorkspaceBasis }
  | { errorMessage: string; workspaceBasis: UnavailableWorkspaceBasis; executionRefusal?: Refusal }

async function captureGateStatus(params: {
  cwd: string; signal?: AbortSignal; executionContext?: ExecutionAdapterContext; phase?: string; timeoutMs?: number
}, statusArgs: readonly string[]): Promise<GateStatusCapture> {
  const checkout = async () => {
    try {
      if (!path.isAbsolute(params.cwd)) return undefined
      const root = await realpath(params.cwd)
      const metadata = await stat(root, { bigint: true })
      if (metadata.isDirectory()) return { root, dev: metadata.dev, ino: metadata.ino }
    } catch { /* Unable to observe this checkout. */ }
    return undefined
  }
  const fail = (reason: UnavailableWorkspaceBasis['reason'], errorMessage: string, result?: GitBoundedResult) => ({
    workspaceBasis: unavailableBasis(reason), errorMessage,
    ...(result?.executionRefusal ? { executionRefusal: result.executionRefusal } : {}),
  })
  const before = await checkout()
  if (!before) return fail('checkout-unavailable', 'Could not resolve the requested Git checkout.')
  const git = (argv: readonly string[], branch: string, maxOutputBytes = 4096) =>
    executeGit(argv, before.root, params.signal, {
      executionContext: params.executionContext, phase: params.phase, timeoutMs: params.timeoutMs,
      branchId: `git-status.workspace-basis.${branch}`, environmentOverlay: gateGitEnvironment, maxOutputBytes,
    })
  const complete = (result: GitBoundedResult) =>
    result.exitCode === 0 && result.stdoutComplete && !result.stdoutTruncated
  const readRoot = ['rev-parse', '--show-toplevel'] as const
  const readHead = ['rev-parse', '--verify', 'HEAD'] as const
  const matchesRoot = (result: GitBoundedResult) => {
    const reported = result.stdout.replace(/\r?\n$/, '')
    return path.isAbsolute(reported) && path.resolve(reported) === before.root
  }
  const parseHead = (result: GitBoundedResult) => {
    // Only porcelain can distinguish an unborn branch from an unresolved
    // ref. Treat exit 128 as a candidate, never as an observed OID.
    if (!result.executionRefusal && result.exitCode === 128) return 'unborn'
    const oid = result.stdout.trim()
    return complete(result) && gitOid.test(oid) ? oid : undefined
  }

  const gitRoot = await git(readRoot, 'root-before')
  if (!complete(gitRoot)) return fail('checkout-unavailable', 'Git checkout root could not be observed.', gitRoot)
  if (!matchesRoot(gitRoot)) return fail('checkout-root-mismatch', 'Git discovered a different root than the requested checkout.')
  const firstHead = await git(readHead, 'head-before')
  const head = parseHead(firstHead)
  if (!head) return fail('head-unavailable', 'Git HEAD could not be observed before status.', firstHead)
  const status = await git(statusArgs, 'status', MAX_STATUS_BYTES)
  const gateStatus = complete(status) ? parseGateStatus(status.stdout) : undefined
  if (!gateStatus) return fail('status-unavailable', 'Git comparison basis or complete pathname membership could not be observed.', status)
  const finalRoot = await git(readRoot, 'root-after')
  if (!complete(finalRoot)) return fail('checkout-unavailable', 'Git checkout root could not be rechecked after status.', finalRoot)
  if (!matchesRoot(finalRoot)) return fail('checkout-changed', 'Git checkout changed while observing status.')
  const lastHead = await git(readHead, 'head-after')
  const finalHead = parseHead(lastHead)
  if (!finalHead) return fail('head-unavailable', 'Git HEAD could not be observed after status.', lastHead)
  if (head !== finalHead || head !== gateStatus.comparisonBasis) return fail('head-changed', 'Git HEAD changed while observing status.')
  const after = await checkout()
  if (!after || after.root !== before.root || after.dev !== before.dev || after.ino !== before.ino)
    return fail('checkout-changed', 'Git checkout changed while observing status.')

  const workspaceBasis: GitStatusWorkspaceBasis = head === 'unborn'
    ? { kind: 'missing', reason: 'unborn-head', checkoutRoot: before.root }
    : { kind: 'observed', checkoutRoot: before.root, headCommit: head, confirmedDeletions: gateStatus.confirmedDeletions }
  return { gateStatus, workspaceBasis }
}

export async function gitStatus(params: {
  cwd: string
  capture_basis?: boolean
  include_diff?: boolean
  staged?: boolean
  path?: string
  max_chars?: number
  signal?: AbortSignal
  executionContext?: ExecutionAdapterContext
  phase?: string
  /**
   * Optional wall-clock deadline for both the status and (when requested)
   * diff spawns (and basis probes in capture_basis mode). An omitted local
   * cap still respects the captured parent budget.
   */
  timeoutMs?: number
}): Promise<GitStatusOutput> {
  params = { ...params }
  const maxChars = Math.min(
    200_000,
    Math.max(500, params.max_chars ?? DEFAULT_MAX_CHARS),
  )
  const statusArgs = params.capture_basis
    ? ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']
    : ['status', '--short', '--branch']
  if (params.path) {
    const resolvedPath = resolveFilePathWithinProject(params.cwd, params.path)
    if (!resolvedPath) {
      return [
        {
          type: 'json',
          value: {
            errorMessage: `git_status path traversal blocked: "${params.path}" resolves outside the project root.`,
            ...(params.capture_basis ? { workspaceBasis: unavailableBasis('status-unavailable') } : {}),
          },
        },
      ]
    }
    statusArgs.push('--', resolvedPath.relativePath)
  }

  // Deadline-threaded spawn (reliability: bundle-rev-parse-head-unbounded):
  // the generous retention cap keeps status parsing intact — the deadline is
  // the bound.
  const boundedOptions =
    params.timeoutMs !== undefined
      ? { timeoutMs: params.timeoutMs, maxOutputBytes: MAX_STATUS_BYTES }
      : undefined
  const membership = params.path ? 'filtered' : 'all'
  const statusBranchId = `git-status.${boundedOptions ? 'bounded' : 'legacy'}.status.${membership}`
  const gateCapture = params.capture_basis ? await captureGateStatus(params, statusArgs) : undefined
  if (gateCapture && 'errorMessage' in gateCapture) return [{ type: 'json', value: gateCapture }]
  const status = gateCapture
    ? undefined
    : boundedOptions !== undefined
      ? await runGitBounded(
          statusArgs,
          params.cwd,
          params.signal,
          { ...boundedOptions, executionContext: params.executionContext, branchId: statusBranchId, phase: params.phase },
        )
      : await runGit(statusArgs, params.cwd, params.signal, {
          executionContext: params.executionContext,
          branchId: statusBranchId,
          phase: params.phase,
        })
  if (status && status.exitCode !== 0) {
    return [
      {
        type: 'json',
        value: {
          errorMessage:
            status.stderr.trim() ||
            `git status exited with code ${status.exitCode}.`,
          ...(status.executionRefusal ? { executionRefusal: status.executionRefusal } : {}),
        },
      },
    ]
  }
  if (status && 'stdoutTruncated' in status && status.stdoutTruncated) {
    return [
      {
        type: 'json',
        value: {
          errorMessage:
            'Git status exceeds output limit; complete path membership is unavailable.',
        },
      },
    ]
  }

  const gateStatus = gateCapture?.gateStatus
  const lines = status?.stdout.split('\n') ?? []
  const branchLine = lines.find((line) => line.startsWith('## '))
  const branch = gateStatus?.branch ?? (branchLine ? branchLine.replace(/^## /, '').trim() : undefined)
  const statusBody = gateStatus ? gateStatus.changes.map(({ path, xy }) => `${xy} ${path}`).join('\n') : lines
    .filter((line) => !line.startsWith('## '))
    .join('\n')
    // Porcelain status uses the first two columns for index/worktree state;
    // trimming the leading space corrupts the first changed path.
    .trimEnd()

  let diff: string | undefined
  let truncated = false
  if (params.include_diff) {
    const diffArgs = ['diff', '--no-color']
    if (params.staged) diffArgs.splice(1, 0, '--staged')
    if (params.path) {
      const resolvedDiffPath = resolveFilePathWithinProject(
        params.cwd,
        params.path,
      )
      if (!resolvedDiffPath) {
        return [
          {
            type: 'json',
            value: {
              errorMessage: `git_status path traversal blocked: "${params.path}" resolves outside the project root.`,
              ...(params.capture_basis ? { workspaceBasis: unavailableBasis('status-unavailable') } : {}),
            },
          },
        ]
      }
      diffArgs.push('--', resolvedDiffPath.relativePath)
    }
    const diffResult =
      boundedOptions !== undefined
        ? await runGitBounded(
            diffArgs,
            params.cwd,
            params.signal,
            {
              ...boundedOptions,
              executionContext: params.executionContext,
              branchId: `git-status.bounded.diff-${params.staged ? 'staged' : 'unstaged'}.${membership}`,
              phase: params.phase,
            },
          )
        : await runGit(diffArgs, params.cwd, params.signal, {
            executionContext: params.executionContext,
            branchId: `git-status.legacy.diff-${params.staged ? 'staged' : 'unstaged'}.${membership}`,
            phase: params.phase,
          })
    if (diffResult.exitCode !== 0 && diffResult.exitCode !== 1) {
      return [
        {
          type: 'json',
          value: {
            errorMessage:
              diffResult.stderr.trim() ||
              `git diff exited with code ${diffResult.exitCode}.`,
            ...(diffResult.executionRefusal ? { executionRefusal: diffResult.executionRefusal } : {}),
            ...(params.capture_basis ? { workspaceBasis: unavailableBasis('status-unavailable') } : {}),
          },
        },
      ]
    }
    diff = diffResult.stdout
    if (diff.length > maxChars) {
      // Self-describing elision (truncation-recovery): the marker used to say
      // only HOW MUCH was dropped, so an orchestrator had no way to ask for
      // the remainder and reviewers silently reviewed a fragment. State the
      // resume offset and the untruncated total, plus the two concrete
      // recovery paths (a larger max_chars, or reading the individual files).
      // The leading `[...truncated ` prefix is preserved so existing substring
      // assertions and consumers keep matching it.
      const omitted = diff.length - maxChars
      const total = diff.length
      diff =
        diff.slice(0, maxChars) +
        `\n[...truncated ${omitted} chars at offset ${maxChars} of ${total}; re-call with a larger max_chars or read individual files with read_files]`
      truncated = true
    }
  }

  return [
    {
      type: 'json',
      value: {
        ...(branch ? { branch } : {}),
        status: statusBody,
        ...(gateCapture ? {
          comparisonBasis: gateCapture.gateStatus.comparisonBasis,
          changes: gateCapture.gateStatus.changes,
          workspaceBasis: gateCapture.workspaceBasis,
        } : {}),
        ...(diff !== undefined ? { diff } : {}),
        ...(truncated ? { truncated: true } : {}),
      },
    },
  ]
}
