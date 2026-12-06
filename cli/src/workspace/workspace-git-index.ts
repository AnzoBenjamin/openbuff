import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, open, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { workspaceGitExactPatch } from './workspace-git-exact-patch'
import { parseWorkspaceGitIndex, verifyWorkspaceGitIndex } from './workspace-git-index-format'
import {
  captureGitWorktree, checkGitIndexCancellation, fdPath, GIT_FILE_LIMIT, GIT_INDEX_LIMIT,
  gitIndexCommand, holdGitDirectory, identity, publishGitIndexBlob, readGitIndexFile,
  statOrMissing, unlinkGitIndexOwned,
} from './workspace-git-index-io'

import type { WorkspaceChangeEntry } from './workspace-git'
import type { WorkspaceGitExactHunk } from './workspace-git-exact-patch'
import type { WorkspaceGitFileMode, WorkspaceGitObjectFormat } from './workspace-git-index-format'
import type { FileHandle } from 'node:fs/promises'

export type WorkspaceGitIndexSelection =
  | { kind: 'file' }
  | { kind: 'hunk'; version: string; hunkId: string }
  | { kind: 'lines'; version: string; lineIds: readonly string[] }

export interface WorkspaceGitIndexContent {
  mode: '100644' | '100755'
  bytes: Uint8Array
}

export type WorkspaceGitIndexPreview = {
  kind: 'ready'
  token: string
  version: string
  path: string
  action: 'stage' | 'unstage'
  selection: WorkspaceGitIndexSelection['kind']
  /** Raw bytes; null denotes an absent path. */
  head: WorkspaceGitIndexContent | null
  staged: WorkspaceGitIndexContent | null
  worktree: WorkspaceGitIndexContent | null
  nextStaged: WorkspaceGitIndexContent | null
  /** Operations always transform the staged side into the selected result. */
  hunks: readonly WorkspaceGitExactHunk[]
  capabilities: { file: true; hunk: boolean; lines: boolean; precisionReason?: string }
} | { kind: 'unavailable'; notice: string }

export type WorkspaceGitIndexApplyResult =
  | { kind: 'applied'; oid: string | null }
  | { kind: 'refused'; notice: string }

export interface WorkspaceGitIndexPort {
  /** For precise selections, supply the version and IDs from a file preview. */
  preview(entry: WorkspaceChangeEntry, selection: WorkspaceGitIndexSelection,
    signal?: AbortSignal): Promise<WorkspaceGitIndexPreview>
  /** A token is service-local, valid for one confirmation, and is superseded by a new preview. */
  apply(token: string, signal?: AbortSignal): Promise<WorkspaceGitIndexApplyResult>
}

type Content = { mode: WorkspaceGitFileMode; bytes: Buffer }
type Checkout = { root: string; rootDir: FileHandle; gitDir: FileHandle; identity: string; verify(): Promise<void> }
type Action = 'stage' | 'unstage'
const message = (error: unknown) => error instanceof Error ? error.message : 'Git index operation unavailable.'
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const blobOid = (bytes: Buffer, format: WorkspaceGitObjectFormat) =>
  createHash(format).update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
const same = (a: Content | null, b: Content | null) => a && b ? a.mode === b.mode && a.bytes.equals(b.bytes) : a === b
const payload = (content: Content | null) => content && { mode: content.mode, bytes: Uint8Array.from(content.bytes) }
const fileMode = (mode: string): WorkspaceGitFileMode => {
  if (mode !== '100644' && mode !== '100755') throw new Error('Only regular Git files are supported.')
  return mode
}

function candidate(entry: WorkspaceChangeEntry, root: string): { path: string; action: Action } {
  const path = entry.path
  const parts = typeof path === 'string' ? path.split('/') : []
  if (!path || !parts.length || path.length > 4096 || parts.length > 128 || path.includes('\0') ||
    parts.some(part => ['', '.', '..', '.git'].includes(part.toLowerCase())) ||
    Buffer.from(path).toString('utf8') !== path)
    throw new Error('Invalid or outside-project Git index path.')
  if (isMandatorySensitiveReadPath(path) || isMandatorySensitiveReadPath(resolve(root, path)))
    throw new Error('Sensitive Git index paths are unsupported.')
  if (entry.previousPath || ['R', 'C', 'T'].includes(entry.status)) throw new Error('Rename, copy and type changes are unsupported.')
  if (entry.group === 'conflict') throw new Error('Git conflicts are unsupported.')
  if (entry.group !== 'staged' && entry.group !== 'unstaged' && entry.group !== 'untracked')
    throw new Error('Git index operations require a live change entry.')
  return { path, action: entry.group === 'staged' ? 'unstage' : 'stage' }
}

async function capture(checkout: Checkout, path: string, action: Action, signal?: AbortSignal) {
  const { root, rootDir, gitDir, verify } = checkout
  await verify()
  if (isMandatorySensitiveReadPath(resolve(root, path))) throw new Error('Sensitive Git index paths are unsupported.')
  const git = (args: string[], options?: Parameters<typeof gitIndexCommand>[2]) => gitIndexCommand(root, args, { ...options, signal })
  const config = (await git(['config', '--null', '--list', '--no-includes'])).output
  let filemode = true
  for (const record of config.toString('utf8').split('\0').filter(Boolean)) {
    const newline = record.indexOf('\n')
    const key = (newline < 0 ? record : record.slice(0, newline)).toLowerCase()
    const value = newline < 0 ? 'true' : record.slice(newline + 1).toLowerCase()
    const enabled = !['', 'false', 'no', 'off', '0'].includes(value)
    if (/^include(?:if)?\./.test(key)) throw new Error('Included Git configuration is unsupported.')
    if (/^(?:extensions\.partialclone|remote\..*\.promisor)$/.test(key))
      throw new Error('Partial-clone Git configuration is unsupported.')
    if (key === 'core.bare' && enabled) throw new Error('Git index operations require a non-bare checkout.')
    if ((key === 'core.sparsecheckout' || key === 'index.sparse') && enabled)
      throw new Error('Sparse Git indexes are unsupported.')
    if (key === 'core.splitindex' && enabled) throw new Error('Split Git indexes are unsupported.')
    if (key === 'core.autocrlf' && enabled) throw new Error('Git line-ending conversion is unsupported.')
    if (key === 'core.filemode') filemode = enabled
  }
  const format = (await git(['rev-parse', '--show-object-format'])).output.toString('utf8').trim()
  if (format !== 'sha1' && format !== 'sha256') throw new Error('Unsupported Git object format.')
  const fullOid = new RegExp(`^[a-f0-9]{${format === 'sha1' ? 40 : 64}}$`)
  const realIndex = await readGitIndexFile(join(fdPath(gitDir), 'index'), GIT_INDEX_LIMIT)
  const entries = parseWorkspaceGitIndex(realIndex?.bytes ?? null, format)
  const key = Buffer.from(path).toString('hex')
  const stageRecord = entries.get(key)
  if (stageRecord && ((stageRecord.flags & 0x8000) || stageRecord.ext))
    throw new Error('Assume-unchanged and intent-to-add paths are unsupported.')

  const headRef = await git(['symbolic-ref', '--quiet', 'HEAD'], { acceptOne: true })
  const headOid = (await git(['rev-parse', '--quiet', '--verify', 'HEAD'], { acceptOne: true })).output.toString('utf8').trim()
  if ((headOid && !fullOid.test(headOid)) || (!headOid && headRef.absent)) throw new Error('Invalid Git HEAD.')
  const blob = async (mode: string, oid: string): Promise<Content> => {
    const actualMode = fileMode(mode)
    if (!fullOid.test(oid)) throw new Error('Invalid Git blob identity.')
    const { output } = await git(['cat-file', 'blob', oid], { max: GIT_FILE_LIMIT })
    if (blobOid(output, format) !== oid) throw new Error('Git blob does not match its identity.')
    return { mode: actualMode, bytes: output }
  }
  let head: Content | null = null
  if (headOid) {
    const { output } = await git(['ls-tree', '-z', headOid, '--', path])
    if (output.length) {
      const tab = output.indexOf(9)
      if (tab < 0 || !output.subarray(tab + 1).equals(Buffer.from(`${path}\0`)))
        throw new Error('Git returned an unsupported tree path.')
      const [mode, type, oid] = output.subarray(0, tab).toString('ascii').split(' ')
      if (type !== 'blob' || !mode || !oid) throw new Error('Only regular Git files are supported.')
      head = await blob(mode, oid)
    }
  }
  const staged = stageRecord ? await blob(stageRecord.mode, stageRecord.oid) : null
  // Neither live nor cached attributes may introduce a meaning different from raw bytes.
  for (const flags of [[], ['--cached']]) {
    const { output } = await git(['check-attr', ...flags, '--all', '-z', '--stdin'], { input: `${path}\0` })
    if (output.length) throw new Error('Git attributes and filters are unsupported for this path.')
  }
  if (action === 'stage' && !staged) {
    // check-ignore rejects Git's literal pathspec mode. A ./ prefix prevents
    // pathspec magic, and the command checks the literal candidate pathname.
    const ignored = await git(['check-ignore', '--stdin', '-z'], {
      input: `./${path}\0`, acceptOne: true, literalPaths: false,
    })
    if (!ignored.absent || ignored.output.length) throw new Error('Ignored paths cannot be staged from this view.')
  }
  const disk = await captureGitWorktree(rootDir, path, signal)
  const worktree: Content | null = disk ? { mode: disk.mode & 0o100 ? '100755' : '100644', bytes: disk.bytes } : null
  const stageTarget: Content | null = worktree && (filemode ? worktree : { ...worktree, mode: staged?.mode ?? '100644' })
  const basis = action === 'stage' ? stageTarget : head
  const version = digest(Buffer.from(JSON.stringify([
    action, path, format, digest(config), headRef.output.toString('hex'), headOid,
    realIndex?.generation, realIndex && digest(realIndex.bytes),
    disk?.generation, worktree && digest(worktree.bytes),
  ])))
  await verify()
  checkGitIndexCancellation(signal)
  return { version, realIndex, entries, key, format: format as WorkspaceGitObjectFormat, head, staged, worktree, basis,
    checkoutIdentity: checkout.identity, headCommit: headOid || null, diskGeneration: disk?.generation,
    headOid: head && blobOid(head.bytes, format) }
}

type Basis = Awaited<ReturnType<typeof capture>>
type Prepared = { token: string; path: string; action: Action; version: string; basis: Basis; next: Content | null }

function verifyEntry(entry: WorkspaceChangeEntry, action: Action, exact: Basis) {
  const { staged, basis } = exact
  const group = action === 'stage' ? (staged ? 'unstaged' : 'untracked') : 'staged'
  const status = group === 'untracked' ? '?' : !staged ? 'D' : !basis ? (action === 'stage' ? 'D' : 'A') : 'M'
  const stale = () => new Error('Change is stale or no longer available for this index action.')
  if (same(staged, basis) || group !== entry.group || status !== entry.status || entry.notice) throw stale()
  const observed = entry.basis
  if (!observed) return // Alternate ports may not have a row basis; exact preview is still required.
  if (observed.kind !== 'live' || observed.checkout !== exact.checkoutIdentity || observed.head !== exact.headCommit)
    throw stale()
  const record = exact.entries.get(exact.key)
  if (record ? observed.index.length !== 1 || observed.index[0]?.stage !== 0 ||
    observed.index[0].mode !== record.mode || observed.index[0].oid !== record.oid : observed.index.length !== 0)
    throw stale()
  if (group !== 'untracked' && (exact.head ? observed.headEntry?.mode !== exact.head.mode ||
    observed.headEntry?.oid !== exact.headOid : observed.headEntry !== null)) throw stale()
  if (action === 'stage') {
    const disk = observed.worktree
    if (exact.worktree ? disk?.kind !== 'file' || disk.mode !== exact.worktree.mode ||
      disk.generation !== exact.diskGeneration || disk.sha256 !== digest(exact.worktree.bytes) : disk?.kind !== 'missing')
      throw stale()
  }
}

async function install(checkout: Checkout, prepared: Prepared, signal?: AbortSignal): Promise<string | null> {
  const { basis, action, path, next, version } = prepared
  const folder = await mkdtemp(join(tmpdir(), 'openbuff-index-'))
  try {
    const temp = join(folder, 'index')
    if (basis.realIndex) await writeFile(temp, basis.realIndex.bytes, { mode: 0o600 })
    const expected = next && { oid: blobOid(next.bytes, basis.format), mode: next.mode }
    const input = expected ? `${expected.mode} ${expected.oid}\t${path}\0` :
      `0 ${'0'.repeat(basis.format === 'sha1' ? 40 : 64)}\t${path}\0`
    await gitIndexCommand(checkout.root, [
      '-c', 'index.version=2', '-c', 'index.skipHash=false', '-c', 'core.splitIndex=false',
      '-c', 'core.untrackedCache=false', 'update-index', '-z', '--index-info',
    ], { index: temp, input, signal })
    const output = (await readGitIndexFile(temp, GIT_INDEX_LIMIT))?.bytes
    if (!output) throw new Error('Git did not produce a prepared index.')
    verifyWorkspaceGitIndex(basis.entries, parseWorkspaceGitIndex(output, basis.format), basis.key, expected)

    checkGitIndexCancellation(signal)
    await checkout.verify()
    const gitPath = fdPath(checkout.gitDir)
    const lockPath = join(gitPath, 'index.lock')
    const lock = await open(lockPath, 'wx', basis.realIndex?.mode ?? 0o644).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') throw new Error('Git index is locked by another operation; refresh and retry.')
      throw error
    })
    const owned = await lock.stat({ bigint: true })
    let installed = false
    try {
      if (basis.realIndex) await lock.chmod(basis.realIndex.mode)
      await lock.writeFile(output)
      await lock.sync()
      const revalidate = async () => {
        if ((await capture(checkout, path, action, signal)).version !== version)
          throw new Error('Git index preview is stale; refresh before retrying.')
      }
      await revalidate()
      if (expected && next && expected.oid !== basis.headOid && expected.oid !== basis.entries.get(basis.key)?.oid) {
        // A cancelled or stale operation may leave an unreachable immutable blob;
        // the real index still points to its exact prior content.
        await publishGitIndexBlob(checkout.gitDir, expected.oid, next.bytes)
        const verified = await gitIndexCommand(checkout.root, ['cat-file', 'blob', expected.oid], { max: GIT_FILE_LIMIT, signal })
        if (!verified.output.equals(next.bytes)) throw new Error('Published Git blob does not match the preview.')
        await revalidate()
      }
      const current = await statOrMissing(lockPath)
      if (!current?.isFile() || current.nlink !== 1n || identity(current) !== identity(owned))
        throw new Error('Git index lock was replaced; refresh before retrying.')
      checkGitIndexCancellation(signal)
      // Only the rename publishes. Do not observe cancellation after it or report a
      // refusal when the replacement has already become visible to other clients.
      await rename(lockPath, join(gitPath, 'index'))
      installed = true
      return expected?.oid ?? null
    } finally {
      try { if (!installed) await unlinkGitIndexOwned(lockPath, owned) }
      finally { await lock.close().catch(() => {}) }
    }
  } finally { await rm(folder, { recursive: true, force: true }).catch(() => {}) }
}

/** Explicit local authority. No status, diff, add, reset, checkout, discard or commit subprocesses. */
export function createLocalWorkspaceGitIndex(root: string): WorkspaceGitIndexPort {
  const requested = resolve(root)
  let boundCheckout: string | undefined
  let pending: Prepared | undefined
  let generation = 0
  const withCheckout = async <T>(signal: AbortSignal | undefined, run: (checkout: Checkout) => Promise<T>): Promise<T> => {
    checkGitIndexCancellation(signal)
    if (process.platform !== 'linux') throw new Error('Guarded Git index writes are unavailable on this platform.')
    const root = await realpath(requested)
    const rootDir = await holdGitDirectory(root)
    try {
      const rootStat = await rootDir.stat({ bigint: true })
      const rootIdentity = identity(rootStat)
      const metadata = join(fdPath(rootDir), '.git')
      if (!(await statOrMissing(metadata))?.isDirectory())
        throw new Error('Git index writes require a repository root with an ordinary .git directory.')
      const gitDir = await holdGitDirectory(metadata)
      try {
        const gitStat = await gitDir.stat({ bigint: true })
        const gitIdentity = identity(gitStat)
        const checkoutIdentity = JSON.stringify([root, rootIdentity, gitIdentity])
        // The read port uses the same root/index/common-directory identity.
        const key = (path: string, stat: typeof rootStat) => `${path}\0${stat.dev}\0${stat.ino}`
        const gitKey = key(join(root, '.git'), gitStat)
        const observedIdentity = `sha256:${digest(Buffer.from(JSON.stringify([key(root, rootStat), gitKey, gitKey])))}`
        const verify = async () => {
          const actualRoot = await statOrMissing(root)
          const actualGitDir = await statOrMissing(metadata)
          if (await realpath(requested) !== root || !actualRoot?.isDirectory() || identity(actualRoot) !== rootIdentity ||
            !actualGitDir?.isDirectory() || identity(actualGitDir) !== gitIdentity ||
            (boundCheckout !== undefined && boundCheckout !== checkoutIdentity))
            throw new Error('Git checkout changed during index operation.')
          if (await statOrMissing(join(fdPath(gitDir), 'commondir')))
            throw new Error('Separate and linked Git directories are unsupported for index writes.')
        }
        await verify()
        boundCheckout ??= checkoutIdentity
        return await run({ root, rootDir, gitDir, identity: observedIdentity, verify })
      } finally { await gitDir.close().catch(() => {}) }
    } finally { await rootDir.close().catch(() => {}) }
  }
  return {
    async preview(entry, selection, signal) {
      const request = ++generation
      pending = undefined
      try {
        const row = { ...entry, ...(entry.basis ? { basis: structuredClone(entry.basis) } : {}) }
        const scope = candidate(row, requested)
        const pick = selection.kind === 'lines' ? { ...selection, lineIds: [...selection.lineIds] } : { ...selection }
        const basis = await withCheckout(signal, async checkout => {
          const basis = await capture(checkout, scope.path, scope.action, signal)
          if ((await capture(checkout, scope.path, scope.action, signal)).version !== basis.version)
            throw new Error('Git index preview changed during capture; refresh and retry.')
          return basis
        })
        verifyEntry(row, scope.action, basis)
        let patch: ReturnType<typeof workspaceGitExactPatch> | undefined
        let precisionReason: string | undefined
        if (!basis.staged || !basis.basis || basis.staged.mode !== basis.basis.mode)
          precisionReason = 'Precise operations require existing files of the same mode on both sides.'
        else {
          try { patch = workspaceGitExactPatch(basis.staged.bytes, basis.basis.bytes) }
          catch (error) { precisionReason = message(error) }
        }
        let next = basis.basis
        if (pick.kind !== 'file') {
          if (pick.version !== basis.version) throw new Error('Exact patch version is stale; refresh and retry.')
          if (!patch || !basis.staged) throw new Error(precisionReason ?? 'Precise operation unavailable.')
          next = { mode: basis.staged.mode, bytes: patch.select(pick) }
        }
        if (request !== generation) throw new Error('Git index preview was superseded.')
        checkGitIndexCancellation(signal)
        const token = randomUUID()
        pending = { ...scope, token, basis, version: basis.version, next }
        return { kind: 'ready', ...scope, token, version: basis.version, selection: pick.kind,
          head: payload(basis.head), staged: payload(basis.staged), worktree: payload(basis.worktree),
          nextStaged: payload(next), hunks: patch?.hunks ?? [],
          capabilities: { file: true, hunk: !!patch, lines: !!patch, ...(precisionReason ? { precisionReason } : {}) } }
      } catch (error) { return { kind: 'unavailable', notice: message(error) } }
    },
    async apply(token, signal) {
      if (!pending || pending.token !== token) return { kind: 'refused', notice: 'Git index preview token is stale or unavailable.' }
      const prepared = pending
      pending = undefined
      try {
        const oid = await withCheckout(signal, checkout => install(checkout, prepared, signal))
        return { kind: 'applied', oid }
      } catch (error) { return { kind: 'refused', notice: message(error) } }
    },
  }
}
