import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { gateGitEnvironment, runGitBounded } from '../tools/git-status'

import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import {
  captureGateWorkspace,
  type CapturedGateWorkspace,
  type GateDeliveryFile,
  type GateDeliverySnapshot,
  type GateWorkspace,
} from '@codebuff/common/util/gate-workspace'
import type { NodeLaunchPreparer } from './execution-launch'

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

export type ReviewedGitCommit = {
  workspace: GateWorkspace
  snapshot: GateDeliverySnapshot
  readDeliveryBytes: CapturedGateWorkspace['readDeliveryBytes']
}
export type ReviewedGitPublication = { commit: string; ref?: string }

export function observeDeliveryFile(
  workspace: GateWorkspace,
  file: string,
): GateDeliveryFile | undefined {
  const entry = workspace.observeDeliveryFile?.(file)
  if (entry?.kind === 'absent') return { path: file, marker: 'missing' }
  if (entry?.kind === 'file' && entry.mode) {
    return {
      path: file,
      marker: `sha256:${entry.digest}:${entry.byteLength}`,
      mode: entry.mode,
    }
  }
  return undefined
}

function safePath(file: string): boolean {
  return (
    Boolean(file) &&
    !/[\\:\x00-\x1f\x7f]/.test(file) &&
    file
      .split('/')
      .every(
        (part) => part && !['.', '..', '.git', '.openbuff'].includes(part),
      ) &&
    !file.startsWith('.agents/sessions/')
  )
}

/** Called after admission of the committer's normal `git commit` action. */
export async function commitReviewedGitTree(input: {
  cwd: string
  binding: ReviewedGitCommit
  ownedPaths: string[]
  messages: string[]
  signal?: AbortSignal
  executionContext: ExecutionAdapterContext
  prepareLaunch?: NodeLaunchPreparer
  checkIndex: (
    overlay: Record<string, string | undefined>,
  ) => Promise<string | undefined>
}): Promise<
  ReviewedGitPublication & { tree: string; paths: string[]; warning?: string }
> {
  const { workspace, snapshot } = input.binding
  const cwd = realpathSync(input.cwd)
  const owned = [
    ...new Set(
      input.ownedPaths.map((file) =>
        file.replace(/^\.\//, '').replace(/\/$/, ''),
      ),
    ),
  ]
  if (
    !owned.length ||
    owned.some((file) => !safePath(file)) ||
    !workspace.matchesCheckout(cwd)
  ) {
    throw new Error(
      'Commit requires exact owned paths in the approved checkout.',
    )
  }
  const files = snapshot.files.filter(({ path: file }) =>
    owned.some((scope) => file === scope || file.startsWith(`${scope}/`)),
  )
  if (
    files.length === 0 ||
    files.length > 1000 ||
    owned.some(
      (scope) =>
        !files.some(
          (file) => file.path === scope || file.path.startsWith(`${scope}/`),
        ),
    )
  ) {
    throw new Error('Every owned path needs current delivery approval.')
  }
  const fresh = () => {
    input.signal?.throwIfAborted()
    const gitHead = workspace.observeGitHead?.()
    if (
      !workspace.matchesCheckout(cwd) ||
      !gitHead ||
      gitHead.head !== snapshot.head ||
      gitHead.ref !== snapshot.ref ||
      files.some((file) => {
        const live = observeDeliveryFile(workspace, file.path)
        return !live || live.marker !== file.marker || live.mode !== file.mode
      })
    )
      throw new Error(
        'The approved branch, HEAD, file contents or executable mode changed before delivery.',
      )
  }
  fresh()
  const base: Record<string, string | undefined> = {
    ...gateGitEnvironment,
    GIT_OPTIONAL_LOCKS: '0',
  }
  let launchNumber = 0
  const git = async (
    args: string[],
    overlay = base,
    allowFailure = false,
    maxOutputBytes = 1024 * 1024,
  ) => {
    const result = await runGitBounded(args, cwd, input.signal, {
      timeoutMs: 30_000,
      maxOutputBytes,
      executionContext: input.executionContext,
      environmentOverlay: overlay,
      branchId: `terminal.reviewed-commit.${args[0]}.${++launchNumber}`,
      phase: 'terminal',
      prepareLaunch: input.prepareLaunch,
      joinCancellation: true,
    })
    if (result.executionRefusal || (!allowFailure && result.exitCode !== 0)) {
      throw new Error(
        result.executionRefusal?.cause ??
          (result.stderr.trim() || `git ${args[0]} failed.`),
      )
    }
    return result
  }
  const text = async (args: string[], overlay = base) => {
    const result = await git(args, overlay)
    if (result.stdoutTruncated)
      throw new Error(`git ${args[0]} output exceeded the delivery limit.`)
    return result.stdout
  }
  const ref = snapshot.ref
  if (ref && (!ref.startsWith('refs/heads/') || /[\0\r\n]/.test(ref)))
    throw new Error('Invalid approved branch.')
  // Git for Windows prints forward slashes; compare the equivalent native
  // spelling without relaxing the realpath check for aliases or indirections.
  const gitDir = (await text(['rev-parse', '--absolute-git-dir'])).trim().replaceAll('/', path.sep)
  if (!path.isAbsolute(gitDir) || realpathSync(gitDir) !== gitDir)
    throw new Error('Could not verify the repository Git directory.')
  for (const name of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'rebase-apply',
    'rebase-merge',
    'sequencer',
  ]) {
    if (lstatSync(path.join(gitDir, name), { throwIfNoEntry: false }))
      throw new Error(
        'Complete the in-progress Git operation before delivering.',
      )
  }
  const unborn = snapshot.head === 'unborn'
  const objectFormat = unborn
    ? (await text(['rev-parse', '--show-object-format'])).trim()
    : undefined
  const oldOid = unborn
    ? '0'.repeat(objectFormat === 'sha256' ? 64 : 40)
    : snapshot.head
  if (!oid.test(oldOid)) throw new Error('Invalid approved HEAD.')
  const index = path.join(gitDir, 'index')
  const indexLock = `${index}.lock`
  const scratch = realpathSync(mkdtempSync(path.join(tmpdir(), 'openbuff-reviewed-commit-')))
  let lockFd: number | undefined
  let published = false
  let commit = ''
  let tree = ''
  try {
    const privateIndex = path.join(scratch, 'commit-index')
    const reconciledIndex = path.join(scratch, 'worktree-index')
    const staging = { ...base, GIT_INDEX_FILE: privateIndex }
    const reconcile = { ...base, GIT_INDEX_FILE: reconciledIndex }
    const emptyOrHead = ['read-tree', unborn ? '--empty' : snapshot.head]
    await git(emptyOrHead, staging)
    const baseTree = (await text(['write-tree'], staging)).trim()
    const entries = new Map<string, string | undefined>()
    for (const file of files) {
      if (!safePath(file.path))
        throw new Error('Unsafe path in the approved delivery scope.')
      if (file.marker === 'missing') {
        entries.set(file.path, undefined)
        continue
      }
      if (!file.mode) throw new Error(`Missing approved mode for ${file.path}.`)
      const observed = input.binding.readDeliveryBytes(file.path)
      if (
        observed.kind !== 'file' ||
        !observed.bytes ||
        observed.mode !== file.mode ||
        `sha256:${observed.digest}:${observed.byteLength}` !== file.marker
      ) {
        throw new Error(
          `The approved bytes of ${file.path} changed before staging.`,
        )
      }
      const blobPath = path.join(scratch, 'blob')
      writeFileSync(blobPath, observed.bytes, { mode: 0o600 })
      const blob = (
        await text(['hash-object', '-w', '--no-filters', '--', blobPath])
      ).trim()
      if (!oid.test(blob))
        throw new Error(`Could not capture the approved blob for ${file.path}.`)
      const bytes = await git(['cat-file', 'blob', blob], base, false, 0)
      if (
        `sha256:${bytes.stdoutSha256}:${bytes.stdoutTotalBytes}` !== file.marker
      ) {
        throw new Error(
          `The captured Git blob for ${file.path} differs from the approved bytes.`,
        )
      }
      entries.set(file.path, `${file.mode},${blob},${file.path}`)
    }
    const writeEntries = async (overlay: typeof staging) => {
      for (const [file, entry] of entries) {
        await git(
          entry
            ? ['update-index', '--add', '--cacheinfo', entry]
            : ['update-index', '--force-remove', '--', file],
          overlay,
        )
      }
    }
    await writeEntries(staging)
    tree = (await text(['write-tree'], staging)).trim()
    if (!oid.test(tree))
      throw new Error('Unable to capture the prepared Git tree.')
    if (tree === baseTree)
      throw new Error('None of the approved paths have changes to commit.')
    const safetyIssue = await input.checkIndex(staging)
    if (safetyIssue) throw new Error(safetyIssue)

    // Follow the usual Git commit hook order with the private index visible to
    // preflight hooks, then verify that they left the approved tree intact.
    const messagePath = path.join(scratch, 'message')
    writeFileSync(messagePath, `${input.messages.join('\n\n').trim()}\n`, {
      mode: 0o600,
    })
    await git(['hook', 'run', '--ignore-missing', 'pre-commit'], staging)
    await git(
      [
        'hook',
        'run',
        '--ignore-missing',
        'prepare-commit-msg',
        '--',
        messagePath,
        'message',
      ],
      staging,
    )
    await git(
      ['hook', 'run', '--ignore-missing', 'commit-msg', '--', messagePath],
      staging,
    )
    if ((await text(['write-tree'], staging)).trim() !== tree) {
      throw new Error(
        'A commit hook changed the prepared index. Re-review the changed content before delivery.',
      )
    }

    lockFd = openSync(indexLock, 'wx', 0o600)
    const realIndex = lstatSync(index, { throwIfNoEntry: false })
    if (realIndex) {
      if (!realIndex.isFile() || realIndex.nlink !== 1)
        throw new Error('The worktree index is not a regular file.')
      copyFileSync(index, reconciledIndex)
    } else {
      await git(['read-tree', '--empty'], reconcile)
    }
    const baselineIndex = {
      ...base,
      GIT_INDEX_FILE: path.join(scratch, 'head-index'),
    }
    await git(emptyOrHead, baselineIndex)
    const listing = (overlay: typeof staging, file: string) =>
      text(['ls-files', '--stage', '-z', '--', `:(literal)${file}`], overlay)
    for (const file of files) {
      const before = await listing(reconcile, file.path)
      if (
        before !== (await listing(baselineIndex, file.path)) &&
        before !== (await listing(staging, file.path))
      ) {
        throw new Error(
          `Preserved existing partial staging for ${file.path}. Resolve it before delivering that file.`,
        )
      }
    }
    await writeEntries(reconcile)
    const signing = await git(
      ['config', '--bool', '--get', 'commit.gpgsign'],
      base,
      true,
    )
    if (signing.exitCode !== 0 && signing.exitCode !== 1)
      throw new Error('Could not read Git signing configuration.')
    commit = (
      await text([
        'commit-tree',
        tree,
        ...(!unborn ? ['-p', snapshot.head] : []),
        ...(signing.stdout.trim() === 'true' ? ['-S'] : []),
        '-F',
        messagePath,
      ])
    ).trim()
    if (!oid.test(commit))
      throw new Error('Git did not produce a commit object.')
    fresh()
    copyFileSync(reconciledIndex, indexLock)
    try {
      await git([
        'update-ref',
        ...(ref ? [] : ['--no-deref']),
        '-m',
        'commit: reviewed delivery',
        ref ?? 'HEAD',
        commit,
        oldOid,
      ])
    } catch (error) {
      // The joined child may have published just before noticing cancellation.
      const current = captureGateWorkspace(cwd, undefined, {
        standaloneDelivery: true,
      })?.observeGitHead?.()
      if (current?.head !== commit || current.ref !== ref) throw error
    }
    published = true
    renameSync(indexLock, index)
    closeSync(lockFd)
    lockFd = undefined
    const post = await git(
      ['hook', 'run', '--ignore-missing', 'post-commit'],
      base,
      true,
    )
    return {
      commit,
      ref,
      tree,
      paths: [...entries.keys()],
      ...(post.exitCode !== 0 && {
        warning:
          post.stderr.trim() || 'The post-commit hook returned an error.',
      }),
    }
  } catch (error) {
    if (!published) throw error
    return {
      commit,
      ref,
      tree,
      paths: files.map((file) => file.path),
      warning: `Commit published. Local follow-up failed: ${error instanceof Error ? error.message : String(error)}`,
    }
  } finally {
    if (lockFd !== undefined) {
      closeSync(lockFd)
      unlinkSync(indexLock)
    }
    rmSync(scratch, { recursive: true, force: true })
  }
}
