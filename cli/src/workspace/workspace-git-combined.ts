import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { combinedPatch } from './workspace-git-combined-patch'
import { readGitIndexFile } from './workspace-git-index-io'
import {
  checkAbort, decodeGit, digest, fail, gitLine, MAX_ENTRIES, METADATA_BYTES, nulRecords, oidPattern, safeGitPath, stale,
} from './workspace-git-observe'
import { rowId } from './workspace-git-status'
import { observeWorktree } from './workspace-git-worktree'

import type { WorkspaceChangeEntry, WorkspaceChangesSnapshot, WorkspaceDiffSnapshot, WorkspaceGitObject } from './workspace-git'
import type { GitCheckout } from './workspace-git-observe'

const MAX_INDEX_BYTES = 16 * 1024 * 1024
const MAX_SCAN_BYTES = 256 * 1024 * 1024
const MAX_BLOB_BYTES = 16 * 1024 * 1024
const SCAN_BUDGET_EXCEEDED = 'Workspace files exceeded the exact Git observation budget.'
const own = <T extends object>(item: T) => Object.freeze(item)

async function captureRevision(git: GitCheckout, signal?: AbortSignal) {
  const [head, headFile, index, shared, formatLine] = await Promise.all([
    git.run(['rev-parse', '--quiet', '--verify', '--end-of-options', 'HEAD'], 1024, signal, 1),
    readGitIndexFile(join(git.gitDir, 'HEAD'), 4096),
    readGitIndexFile(join(git.gitDir, 'index'), MAX_INDEX_BYTES),
    git.run(['rev-parse', '--shared-index-path'], 64 * 1024, signal),
    git.run(['rev-parse', '--show-object-format'], 1024, signal),
  ])
  checkAbort(signal)
  if (!headFile) throw new Error('Combined Changes requires a readable Git HEAD.')
  if (shared.truncated || shared.bytes.length) throw new Error('Split indexes are unsupported in Combined Changes.')
  const formatName = gitLine(formatLine, 'object format')
  if (formatName !== 'sha1' && formatName !== 'sha256') throw new Error('Unsupported Git object format.')
  const format: 'sha1' | 'sha256' = formatName
  let oid: string | null = null
  if (head.bytes.length || head.truncated) {
    oid = gitLine(head, 'HEAD')
    if (!oidPattern.test(oid) || oid.length !== (format === 'sha1' ? 40 : 64) ||
        gitLine(await git.run(['cat-file', '-t', oid], 1024, signal), 'HEAD type') !== 'commit')
      throw new Error('Git HEAD is not an available commit.')
  } else {
    // A missing object/detached HEAD isn't an empty tree. Only a missing branch
    // referenced by a symbolic HEAD can provide the unborn baseline.
    const branch = gitLine(await git.run(['symbolic-ref', '--quiet', 'HEAD'], 4096, signal), 'HEAD branch')
    if (!branch.startsWith('refs/heads/')) throw new Error('Git HEAD is unavailable.')
  }
  return { head: oid, format, revision: digest(JSON.stringify([
    git.identity, git.configRevision, oid, format, headFile.generation, digest(headFile.bytes),
    index?.generation, index && digest(index.bytes),
  ])) }
}

type Revision = Awaited<ReturnType<typeof captureRevision>>
type PathState = { before: WorkspaceGitObject | null; indexed: boolean; untracked: boolean; notice?: string }

async function otherPaths(git: GitCheckout, signal?: AbortSignal, path?: string) {
  const output = await git.run(['ls-files', '--others', '--exclude-standard', '-z', '--', ...(path === undefined ? [] : [path])],
    METADATA_BYTES, signal)
  if (output.truncated) throw new Error('Combined untracked paths exceeded the observation limit.')
  return output.bytes
}

async function readPaths(git: GitCheckout, revision: Revision, signal?: AbortSignal, path?: string) {
  const pattern = path === undefined ? [] : [path]
  const [tree, index, others] = await Promise.all([
    revision.head ? git.run(['ls-tree', '-r', '-z', '--full-tree', revision.head, '--', ...pattern], METADATA_BYTES, signal) : undefined,
    git.run(['ls-files', '--stage', '-t', '-z', '--', ...pattern], METADATA_BYTES, signal),
    otherPaths(git, signal, path),
  ])
  if (tree?.truncated || index.truncated) throw new Error('Combined path metadata exceeded the observation limit.')
  const paths = new Map<string, PathState>()
  const exclusions = new Map<string, number>()
  const exclude = (reason: string) => exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1)
  const wanted = path === undefined ? undefined : Buffer.from(path)
  const lookup = (bytes: Buffer) => {
    if (wanted && !bytes.equals(wanted)) return
    const name = decodeGit(bytes)
    if (!name || !safeGitPath(name)) { exclude('unsupported pathname or nested repository'); return }
    let item = paths.get(name)
    if (!item) {
      item = { before: null, indexed: false, untracked: false }
      paths.set(name, item)
    }
    return item
  }
  for (const record of nulRecords(tree?.bytes ?? Buffer.alloc(0), 'HEAD tree')) {
    const tab = record.indexOf(9)
    const match = tab > 0 && /^(100644|100755|120000|160000) (blob|commit) ([0-9a-f]+)$/.exec(record.subarray(0, tab).toString('latin1'))
    if (!match || !oidPattern.test(match[3]!)) throw new Error('Invalid Combined HEAD path metadata.')
    const item = lookup(record.subarray(tab + 1))
    if (item) item.before = own({ mode: match[1]!, oid: match[3]! })
  }
  for (const record of nulRecords(index.bytes, 'index paths')) {
    const tab = record.indexOf(9)
    const match = tab > 0 && /^([HSM]) (100644|100755|120000|160000) ([0-9a-f]+) ([0-3])$/.exec(record.subarray(0, tab).toString('latin1'))
    if (!match || !oidPattern.test(match[3]!)) throw new Error('Invalid Combined index path metadata.')
    const item = lookup(record.subarray(tab + 1))
    if (item) {
      item.indexed = true
      if (match[4] !== '0') item.notice = 'Unmerged paths are unsupported in Combined Changes.'
      else if (match[1] === 'S') item.notice = 'Skip-worktree paths are unsupported in Combined Changes.'
      else if (match[2] === '160000') item.notice = 'Submodule paths are unsupported in Combined Changes.'
    }
  }
  for (const record of nulRecords(others, 'untracked paths')) {
    const item = lookup(record)
    if (item) item.untracked = true
  }
  return { paths, others, exclusions, exclude }
}

async function captureRow(git: GitCheckout, revision: Revision, path: string, item: PathState, signal?: AbortSignal,
  options: { capture?: 'full'; budget?: { remaining: number } } = {}) {
  if (item.notice) throw new Error(item.notice)
  const { before } = item
  if (before?.mode === '160000') throw new Error('Submodule paths are unsupported in Combined Changes.')
  const onlyUntracked = !before && !item.indexed
  const observed = await observeWorktree(git.cwd, path, signal, {
    ...options, combined: true, objectFormat: revision.format, rejectSymlink: onlyUntracked, rejectNestedCheckout: onlyUntracked,
  })
  const worktree = own(observed.basis)
  if (worktree.kind === 'unavailable') throw new Error('Combined worktree bytes are unavailable.')
  if (worktree.kind === 'missing' && item.untracked && !item.indexed && !before) throw stale()
  if (worktree.kind === 'missing' ? !before : 'mode' in worktree &&
      worktree.mode === before?.mode && observed.oid === before.oid) return
  const status = !before ? 'A' : worktree.kind === 'missing' ? 'D' :
    ('mode' in worktree && worktree.mode === '120000') !== (before.mode === '120000') ? 'T' : 'M'
  const id = rowId('combined', path)
  const basis = own({ kind: 'combined' as const, checkout: git.identity, head: revision.head, before, worktree,
    revision: digest(JSON.stringify([revision.revision, id, status, before, item.indexed, item.untracked, worktree])),
  })
  return { entry: { id, path, status, group: 'combined' as const, basis }, bytes: observed.bytes }
}

export async function readCombined(git: GitCheckout, signal?: AbortSignal): Promise<WorkspaceChangesSnapshot> {
  const revision = await captureRevision(git, signal)
  const { paths, others, exclusions, exclude } = await readPaths(git, revision, signal)
  const entries: WorkspaceChangeEntry[] = []
  const budget = { remaining: MAX_SCAN_BYTES }
  // Enumerate the union of HEAD, index and eligible untracked paths. Neither
  // porcelain flags nor worktree stat-cache matches prove equality of raw bytes.
  const candidates = [...paths].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  for (let i = 0; i < candidates.length; i += 16) {
    const batch = await Promise.all(candidates.slice(i, i + 16).map(async ([path, item]) => {
      try { return await captureRow(git, revision, path, item, signal, { budget }) }
      catch (error) {
        checkAbort(signal)
        if (fail(error) === stale().message || fail(error) === SCAN_BUDGET_EXCEEDED) throw error
        exclude('code' in Object(error) ? 'unreadable worktree path' : fail(error))
        return undefined
      }
    }))
    for (const result of batch) if (result) entries.push(result.entry)
  }
  const visible = entries.slice(0, MAX_ENTRIES)
  for (let i = 0; i < visible.length; i += 16) await Promise.all(visible.slice(i, i + 16).map(async row => {
    const current = await captureRow(git, revision, row.path, paths.get(row.path)!, signal, { budget })
    if (current?.entry.basis.revision !== row.basis?.revision) throw stale()
  }))
  const [after, untracked] = await Promise.all([captureRevision(git, signal), otherPaths(git, signal)])
  if (after.revision !== revision.revision || !untracked.equals(others)) throw stale()
  await git.verify(signal)
  const notice = [
    entries.length > MAX_ENTRIES ? `Showing ${MAX_ENTRIES} of ${entries.length} Combined changes.` : '',
    exclusions.size ? `Combined is unavailable for some paths: ${[...exclusions].map(([reason, count]) =>
      `${count} × ${reason.replace(/\.$/, '')}`).join('; ')}.` : '',
  ].filter(Boolean).join(' ')
  return { entries: visible, observedAt: Date.now(), combined: own({ head: revision.head }),
    incomplete: entries.length > MAX_ENTRIES || exclusions.size > 0,
    ...(notice ? { notice } : {}),
  }
}

export async function previewCombined(git: GitCheckout, candidate: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceDiffSnapshot> {
  if (candidate.basis?.kind !== 'combined' || candidate.basis.checkout !== git.identity || candidate.previousPath !== undefined)
    throw stale()
  const { path } = candidate
  const refresh = async (capture?: 'full') => {
    const revision = await captureRevision(git, signal)
    const { paths } = await readPaths(git, revision, signal, path)
    const item = paths.get(path)
    if (!item) throw stale()
    const row = await captureRow(git, revision, path, item, signal, { capture })
    if (!row || candidate.id !== row.entry.id || candidate.status !== row.entry.status ||
        candidate.basis?.revision !== row.entry.basis.revision) throw stale()
    return { ...row, revision }
  }
  const { entry: { basis }, bytes, revision } = await refresh('full')
  let oldBytes: Buffer | undefined
  if (basis.before) {
    const { oid } = basis.before
    const blob = await git.run(['cat-file', 'blob', oid], MAX_BLOB_BYTES, signal)
    if (blob.truncated) throw new Error('HEAD file exceeded the 16 MiB Combined preview limit.')
    if (createHash(revision.format).update(`blob ${blob.bytes.length}\0`).update(blob.bytes).digest('hex') !== oid) throw stale()
    oldBytes = blob.bytes
  }
  const patch = combinedPatch(path, basis.before, oldBytes, basis.worktree, bytes)
  await refresh()
  if ((await captureRevision(git, signal)).revision !== revision.revision) throw stale()
  await git.verify(signal)
  return { ...patch, basis, revision: basis.revision, base: basis.head ?? 'empty-tree',
    target: 'sha256' in basis.worktree ? `sha256:${basis.worktree.sha256}` : 'missing',
  }
}
