import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { closeCommitHost, commitAcknowledged, commitCommandOutput, openCommitHost } from './workspace-git-commit-process'
import {
  captureCommitBasis, checkCommitSignal, commitSignal, gitCommitError, gitPathArgument, observeCommitBranch,
  prepareCommitReview, readCommitHead, safeGitOptions, verifyCommitObject, withCommitCheckout, withCommitScratch,
} from './workspace-git-commit-repository'
import { fdPath, identity, statOrMissing, unlinkGitIndexOwned } from './workspace-git-index-io'

import type { CommitHost, ConfigureCommitHost } from './workspace-git-commit-process'
import type { CommitBasis, CommitCheckout } from './workspace-git-commit-repository'
import type { WorkspaceGitValidation, WorkspaceGitValidationEvidence } from './workspace-git-validation'

export const WORKSPACE_GIT_COMMIT_MESSAGE_BYTES = 4096

export type WorkspaceGitCommitPreview = {
  kind: 'ready'
  token: string
  /** Full local ref, e.g. refs/heads/main. */
  branch: string
  head: string | null
  tree: string
  /** Scoped evidence for this frozen preview only. Absent on older ports. */
  validation?: WorkspaceGitValidation
  /** All paths changed by this tree against HEAD (not just the selected Changes row). */
  paths: readonly string[]
  /** Complete bounded Git binary patch against HEAD; no token is issued for a clipped patch. */
  diff: string
  version: string
} | { kind: 'unavailable'; notice: string }

export type WorkspaceGitCommitApplyResult = {
  kind: 'applied'
  oid: string
  branch: string
  tree: string
  notice?: string
} | { kind: 'refused'; notice: string }
  | { kind: 'unknown'; oid: string; branch: string; notice: string }

export interface WorkspaceGitCommitPort {
  preview(signal?: AbortSignal, evidence?: WorkspaceGitValidationEvidence): Promise<WorkspaceGitCommitPreview>
  /** A token is service-local, single-use and superseded by another preview. Never auto-retry. */
  apply(token: string, message: string, signal?: AbortSignal, stillOwned?: () => boolean): Promise<WorkspaceGitCommitApplyResult>
}

type Ready = Extract<WorkspaceGitCommitPreview, { kind: 'ready' }>
type Prepared = Pick<Ready, 'token' | 'version' | 'tree' | 'branch' | 'head'> & { indexBytes: Buffer }
const stale = () => new Error('The staged commit preview is stale; HEAD, Git policy, or the exact index changed. Refresh before committing.')

function validateMessage(message: string) {
  if (typeof message !== 'string' || message.length > WORKSPACE_GIT_COMMIT_MESSAGE_BYTES || !message.trim() ||
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(message) || Buffer.from(message).toString('utf8') !== message ||
    Buffer.byteLength(message) > WORKSPACE_GIT_COMMIT_MESSAGE_BYTES)
    throw new Error(`Enter an explicit UTF-8 commit message (1–${WORKSPACE_GIT_COMMIT_MESSAGE_BYTES} bytes, without control characters other than tabs and line breaks).`)
  return Buffer.from(message)
}

async function acquireGuard(checkout: CommitCheckout, name: string) {
  await checkout.verifyDirectories()
  const path = join(fdPath(checkout.git), name)
  const handle = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error(`Git ${name === 'index.lock' ? 'index' : 'configuration'} is locked by another operation; refresh before committing.`)
    throw error
  })
  try {
    const owned = await handle.stat({ bigint: true })
    return {
      check() {
        const state = lstatSync(path, { bigint: true, throwIfNoEntry: false })
        if (!state?.isFile() || state.nlink !== 1n || identity(state) !== identity(owned))
          throw new Error(`Git ${name} was replaced; refresh before committing.`)
      },
      async close() {
        try {
          if (process.platform !== 'linux') await checkout.verifyDirectories()
          const state = await statOrMissing(path)
          if (!state?.isFile() || state.nlink !== 1n || identity(state) !== identity(owned)) throw new Error(`Ownership of Git ${name} was lost.`)
          await unlinkGitIndexOwned(path, owned, checkout.git)
        } finally { await handle.close() }
      },
    }
  } catch (error) {
    await handle.close()
    throw error
  }
}

function fileGeneration(path: string) {
  const state = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!state?.isFile() || state.nlink !== 1n) return undefined
  return `${identity(state)}:${state.size}:${state.mode}:${state.mtimeNs}:${state.ctimeNs}:${state.nlink}`
}

function verifyBasisNow(gitDir: string, basis: CommitBasis) {
  if (fileGeneration(join(gitDir, 'index')) !== basis.index.generation ||
    fileGeneration(join(gitDir, 'HEAD')) !== basis.headGeneration ||
    fileGeneration(join(gitDir, 'config')) !== basis.configGeneration) throw stale()
}

async function publish(checkout: CommitCheckout, preview: Prepared, message: Buffer, signal: AbortSignal,
  stillOwned: () => void, note: (value: string) => void, configure?: ConfigureCommitHost): Promise<WorkspaceGitCommitApplyResult> {
  const gitDir = fdPath(checkout.git)
  const locks: Awaited<ReturnType<typeof acquireGuard>>[] = []
  let host: CommitHost | undefined
  let publicationStarted = false
  let acknowledged = false
  let oid = ''
  let failure = ''
  try {
    stillOwned()
    locks.push(await acquireGuard(checkout, 'index.lock'))
    stillOwned()
    locks.push(await acquireGuard(checkout, 'config.lock'))
    const revalidate = async () => {
      stillOwned()
      const current = await captureCommitBasis(checkout, signal)
      if (current.version !== preview.version) throw stale()
      for (const lock of locks) lock.check()
      stillOwned()
      return current
    }
    const basis = await revalidate()
    const session = host = await openCommitHost(checkout.root, signal, async () => { await revalidate() }, configure)
    await withCommitScratch(checkout.root, async scratch => {
      const temp = join(scratch, 'frozen-index')
      const messagePath = join(scratch, 'message')
      await Promise.all([writeFile(temp, preview.indexBytes, { mode: 0o600 }), writeFile(messagePath, message, { mode: 0o600 })])
      const options = safeGitOptions(scratch)
      const effect = (args: string[], index?: string) => checkout.command([...options, ...args],
        { GIT_INDEX_FILE: index && gitPathArgument(index), GIT_OBJECT_DIRECTORY: checkout.objectsPath })
      const treeJob = await session.launch(effect(['write-tree'], temp), 'tree', stillOwned)
      const tree = commitCommandOutput(await treeJob.finish(), 'materialize the staged tree').trim()
      if (tree !== preview.tree) throw new Error('Git did not materialize the previewed tree.')
      const commitJob = await session.launch(effect(['commit-tree', tree, ...(preview.head ? ['-p', preview.head] : []),
        '--no-gpg-sign', '-F', gitPathArgument(messagePath)]), 'object', stillOwned)
      oid = commitCommandOutput(await commitJob.finish(), 'write the exact commit object').trim()
      await verifyCommitObject(checkout, basis, oid, tree, message, signal)
      const transaction = await session.launch(effect(['update-ref', '-m', 'commit: Openbuff staged commit', '--stdin']), 'ref', stillOwned)
      try {
        // update HEAD (not the branch by name) lets the files backend lock both
        // HEAD and its resolved branch during prepare. The final check below
        // confirms those are the exact locks/target for this preview.
        await transaction.prepare(oid, preview.head ?? '0'.repeat(oid.length))
        const refLocks = ['HEAD.lock', `${preview.branch}.lock`].map(path => join(gitDir, path))
        const generations = refLocks.map(fileGeneration)
        await revalidate()
        stillOwned() // No await before checking the lock basis and sending the decision.
        if (refLocks.some((path, i) => !generations[i] || fileGeneration(path) !== generations[i]))
          throw new Error('Git could not guard both the previewed HEAD and branch ref.')
        for (const lock of locks) lock.check()
        verifyBasisNow(gitDir, basis)
        const result = await transaction.commit(() => { publicationStarted = true })
        acknowledged = commitAcknowledged(result)
        if (!acknowledged || result.failure) failure = result.failure ?? 'Git did not acknowledge publication.'
        if (fileGeneration(join(gitDir, 'index')) !== basis.index.generation)
          note('The Git index changed externally during the final publication step; refresh Changes.')
      } finally {
        transaction.stop()
        await transaction.done
      }
    }, () => note('Could not remove private staged commit scratch files.'))
  } catch (error) { failure = gitCommitError(error) }
  finally {
    if (host) await closeCommitHost(host, note)
    for (const lock of locks.reverse()) {
      try { await lock.close() } catch { note('Could not release an owned Git lock; inspect the repository before retrying.') }
    }
  }

  if (!publicationStarted) return { kind: 'refused', notice: failure || 'Git commit was not dispatched.' }
  // Never use the cancelled signal here. Ref/log changes by an external Git
  // client can happen immediately after publication; retain the acknowledgement
  // when available and report uncertain outcomes without offering replay.
  let branchAtCommit = false
  try {
    branchAtCommit = (await observeCommitBranch(checkout, preview.branch)) === oid
    const head = await readCommitHead(checkout, oid.length === 40 ? 'sha1' : 'sha256')
    if (head.branch !== preview.branch || head.head !== oid)
      note('Current HEAD is no longer at the requested commit.')
  } catch { note('Could not fully re-observe Git after the publication attempt.') }
  if (acknowledged || branchAtCommit) {
    if (failure) note(`${failure} Git confirmed the commit by acknowledgement or branch observation.`)
    return { kind: 'applied', oid, branch: preview.branch, tree: preview.tree }
  }
  return { kind: 'unknown', oid, branch: preview.branch,
    notice: `${failure || 'Git did not confirm publication.'} Inspect the branch and reflog for ${oid}; do not retry automatically.` }
}

/** Local-only human action. Creating or previewing the port grants no effectful execution. */
export function createLocalWorkspaceGitCommit(root: string, configure?: ConfigureCommitHost): WorkspaceGitCommitPort {
  const requested = resolve(root)
  let pending: Prepared | undefined
  let generation = 0
  let applying = false
  return {
    async preview(signal, evidence) {
      const request = ++generation
      pending = undefined
      const bounded = commitSignal(signal)
      const notes: string[] = []
      try {
        if (applying) throw new Error('A staged commit is still settling. Refresh after its outcome is shown.')
        const payload = await withCommitCheckout(requested, bounded, async checkout => {
          const basis = await captureCommitBasis(checkout, bounded)
          const review = await withCommitScratch(checkout.root, scratch => prepareCommitReview(checkout, basis, scratch, bounded, evidence),
            () => notes.push('Could not remove private staged commit scratch files.'))
          if ((await captureCommitBasis(checkout, bounded)).version !== basis.version) throw stale()
          return { ...review, version: basis.version, branch: basis.branch, head: basis.head }
        })
        checkCommitSignal(bounded)
        if (request !== generation) throw stale()
        if (notes.length) throw new Error(notes.join(' '))
        const { indexBytes, ...presented } = payload
        const token = randomUUID()
        pending = { indexBytes, token, version: presented.version, tree: presented.tree, branch: presented.branch, head: presented.head }
        return { kind: 'ready', token, ...presented }
      } catch (error) { return { kind: 'unavailable', notice: gitCommitError(error) } }
    },
    async apply(token, message, signal, stillOwned) {
      if (!pending || pending.token !== token || applying)
        return { kind: 'refused', notice: 'Staged commit preview is stale or already used; refresh before committing.' }
      const preview = pending
      pending = undefined
      const request = generation
      applying = true
      const bounded = commitSignal(signal)
      const notes: string[] = []
      let outcome: WorkspaceGitCommitApplyResult | undefined
      const verifyOwnership = () => {
        checkCommitSignal(bounded)
        if (request !== generation || (stillOwned && stillOwned() !== true))
          throw new Error('Staged commit confirmation no longer owns this checkout action.')
      }
      try {
        verifyOwnership()
        const bytes = validateMessage(message)
        await withCommitCheckout(requested, bounded, async checkout => {
          outcome = await publish(checkout, preview, bytes, bounded, verifyOwnership, value => notes.push(value), configure)
        })
      } catch (error) {
        if (outcome) notes.push(gitCommitError(error))
        else outcome = { kind: 'refused', notice: gitCommitError(error) }
      } finally { applying = false }
      const result = outcome ?? { kind: 'refused', notice: 'Staged commit did not start.' }
      if (!notes.length) return result
      const notice = result.kind === 'applied'
        ? `Committed ${result.oid} on ${result.branch}. Nothing was pushed.`
        : result.notice
      return { ...result, notice: [notice, ...new Set(notes)].join(' ') }
    },
  }
}
