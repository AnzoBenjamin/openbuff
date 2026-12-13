import { lstat, realpath } from 'node:fs/promises'
import { resolve } from 'node:path'

import { readBlameCapture, readHistoryPage, readRevisionFile, type WorkspaceGitLocation, type WorkspaceHistoryCursor, type WorkspaceHistoryPage, type WorkspaceBlameCapture, type WorkspaceRevisionFile } from './workspace-git-navigation'
import { previewCombined, readCombined } from './workspace-git-combined'
import {
  gitComparisonEndpoints, isShallow, readBlame, readCommitBaseline, readHistory, resolveCommit, resolveCommitPreview,
} from './workspace-git-history'
import {
  checkAbort, createGitCheckout, decodeGit, diffFlags, digest, fail, gitDeadline, gitLine, MAX_ENTRIES,
  METADATA_BYTES, nulRecords, oidPattern, PREVIEW_BYTES, requireGitPath, safeGitPath, stale,
} from './workspace-git-observe'
import { readStashes, resolveRange, resolveStash } from './workspace-git-revisions'
import { parseIndexEntry, parseRawDiff, parseStatus, rowId } from './workspace-git-status'
import { observeWorktree, WORKTREE_CAPTURE_BYTES } from './workspace-git-worktree'

import type { GitCheckout, GitOutput } from './workspace-git-observe'
import type { LiveRow } from './workspace-git-status'
import type { WorkspaceGitWorktreeBasis } from './workspace-git-worktree'

export type { WorkspaceGitWorktreeBasis } from './workspace-git-worktree'

export interface WorkspaceGitObject { readonly mode: string; readonly oid: string }
export interface WorkspaceGitIndexEntry extends WorkspaceGitObject { readonly stage: 0 | 1 | 2 | 3 }

/** Immutable diff endpoints. Branch comparison uses a merge base; roots use the canonical empty tree. */
export interface WorkspaceGitComparison {
  readonly kind?: 'commit' | 'range' | 'stash'
  readonly stashComponent?: 'worktree' | 'index' | 'untracked'
  readonly ref: string
  readonly refRevision: string
  /** Commit OID, or 'empty-tree' for a root commit. */
  readonly base: string
  readonly target: string
  /** Explicit 1-based direct parent selection; required for a merge commit. */
  readonly parent?: number
}

export type WorkspaceChangeBasis = {
  readonly kind: 'live'
  readonly revision: string
  readonly checkout: string
  readonly head: string | null
  /** HEAD blob or gitlink, at previousPath on renames. Null for conflict rows. */
  readonly headEntry: WorkspaceGitObject | null
  /** Actual index stages for path (the destination on renames). */
  readonly index: readonly WorkspaceGitIndexEntry[]
  readonly intentToAdd?: boolean
  /** Raw bytes SHA-256 and filesystem identity, when the worktree is a diff side. */
  readonly worktree?: WorkspaceGitWorktreeBasis
} | {
  readonly kind: 'comparison'
  readonly revision: string
  readonly checkout: string
  readonly comparison: WorkspaceGitComparison
  readonly before: WorkspaceGitObject | null
  readonly after: WorkspaceGitObject | null
} | {
  readonly kind: 'combined'
  readonly revision: string
  readonly checkout: string
  readonly head: string | null
  readonly before: WorkspaceGitObject | null
  readonly worktree: WorkspaceGitWorktreeBasis
}

export interface WorkspaceChangeEntry {
  /** Selection key only. It deliberately survives changes to the underlying bytes. */
  id: string
  path: string
  previousPath?: string
  group: 'staged' | 'unstaged' | 'untracked' | 'conflict' | 'comparison' | 'combined'
  status: string
  /** Optional for alternate ports. The local port never previews a row without a basis. */
  basis?: WorkspaceChangeBasis
  notice?: string
}
export interface WorkspaceChangesSnapshot {
  entries: WorkspaceChangeEntry[]
  /** True if any change records could be missing, even when a visible row is exact. */
  incomplete?: boolean
  notice?: string
  observedAt: number
  comparison?: WorkspaceGitComparison
  /** A null HEAD means an unborn branch and an empty-tree baseline. */
  combined?: { readonly head: string | null }
}
export interface WorkspaceGitTextSnapshot {
  text: string
  truncated: boolean
  notice?: string
  revision?: string
}
export interface WorkspaceDiffSnapshot extends WorkspaceGitTextSnapshot {
  basis?: WorkspaceChangeBasis
  base?: string
  target?: string
}
export interface WorkspaceGitPort {
  status(signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  diff(entry: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceDiffSnapshot>
  combined?(signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  commit?(ref: string, signal?: AbortSignal, parent?: number): Promise<WorkspaceChangesSnapshot>
  compare?(ref: string, signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  range?(baseRef: string, targetRef: string, mode: 'direct' | 'merge-base', signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  stashes?(signal?: AbortSignal): Promise<{ entries: { oid: string; label: string; date: string }[]; notice?: string }>
  stash?(oid: string, component: 'worktree' | 'index' | 'untracked', signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  historyPage?(path: string, signal?: AbortSignal, cursor?: WorkspaceHistoryCursor): Promise<WorkspaceHistoryPage>
  blameLines?(path: string, signal?: AbortSignal, commit?: string): Promise<WorkspaceBlameCapture>
  revisionFile?(location: WorkspaceGitLocation, signal?: AbortSignal): Promise<WorkspaceRevisionFile>
  history?(path: string, signal?: AbortSignal): Promise<WorkspaceGitTextSnapshot>
  blame?(path: string, signal?: AbortSignal): Promise<WorkspaceGitTextSnapshot>
}

const statusArgs = [
  '-c', 'status.renameLimit=1000', '-c', 'diff.renameLimit=1000', 'status', '--porcelain=v2', '-z',
  '--branch', '--no-ahead-behind', '--find-renames=50%', '--untracked-files=all', '--ignore-submodules=dirty',
] as const

async function readPorcelain(git: GitCheckout, signal?: AbortSignal) {
  const output = await git.run(statusArgs, METADATA_BYTES, signal)
  if (output.truncated) throw new Error('Git status exceeded the output limit; changes are unavailable.')
  return { ...parseStatus(output.bytes), bytes: output.bytes }
}

type Porcelain = Awaited<ReturnType<typeof readPorcelain>>

async function readLiveRow(git: GitCheckout, status: Porcelain, row: LiveRow, signal?: AbortSignal,
  options: { capture?: boolean; budget?: { remaining: number } } = {}) {
  let notice: string | undefined
  let observed: Awaited<ReturnType<typeof observeWorktree>> | undefined
  if (row.submodule) notice = 'Submodule diff previews are unsupported.'
  else if (row.group !== 'staged') {
    try {
      observed = await observeWorktree(git.cwd, row.path, signal, { ...options, rejectSymlink: row.group === 'untracked' })
      if (row.group === 'untracked' && observed.basis.kind === 'missing') throw stale()
    } catch (error) {
      checkAbort(signal)
      if (fail(error) === stale().message) throw error
      notice = fail(error)
      observed = { basis: { kind: 'unavailable' } }
    }
  }
  const { head, headRef } = status
  const { headEntry, index: porcelainIndex, submodule: _, intentToAdd, ...entry } = row
  let index = porcelainIndex
  if (intentToAdd) {
    const output = await git.run(['ls-files', '--stage', '-z', '--', row.path], 64 * 1024, signal)
    if (output.truncated) throw new Error('Git index metadata exceeded the output limit.')
    index = [parseIndexEntry(output.bytes, row.path)]
  }
  Object.freeze(headEntry)
  for (const item of index) Object.freeze(item)
  Object.freeze(index)
  const worktree = observed && Object.freeze(observed.basis)
  const basis = Object.freeze({ kind: 'live' as const, checkout: git.identity, head, headEntry, index,
    ...(worktree ? { worktree } : {}), ...(intentToAdd ? { intentToAdd } : {}),
    revision: digest(JSON.stringify([
      git.identity, entry.id, entry.status, entry.previousPath ?? null, head, headRef, headEntry, index, intentToAdd, worktree, notice,
    ])),
  })
  return { entry: { ...entry, basis, ...(notice ? { notice } : {}) }, observed }
}

/** Superproject status must not launch a submodule Git with an unchecked config. */
async function dirtySubmodules(git: GitCheckout, entries: LiveRow[], signal?: AbortSignal) {
  try { await lstat(resolve(git.cwd, '.gitmodules')) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const listing = await git.run(['ls-files', '--stage', '-z'], METADATA_BYTES, signal)
  if (listing.truncated) return true
  let probes = 0
  let incomplete = false
  for (const record of nulRecords(listing.bytes, 'submodule index')) {
    const tab = record.indexOf(9)
    if (tab < 0) throw new Error('Incomplete Git index status.')
    const header = /^160000 ([0-9a-f]+) 0$/.exec(record.subarray(0, tab).toString('latin1'))
    if (!header) continue
    const path = decodeGit(record.subarray(tab + 1))
    if (!path || !safeGitPath(path) || entries.some(row => row.path === path && row.group !== 'staged')) continue
    if (++probes > 16) { incomplete = true; break }
    const root = resolve(git.cwd, path)
    try {
      requireGitPath(git.cwd, path)
      if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) continue
      // Uninitialized modules do not have a .git pointer, and aren't dirty.
      await lstat(resolve(root, '.git'))
      const module = await createGitCheckout(root)(signal)
      const status = await module.run(['status', '--porcelain=v2', '-z', '--untracked-files=normal', '--ignore-submodules=all'],
        64 * 1024, signal)
      await module.verify(signal)
      if (status.truncated) { incomplete = true; continue }
      if (status.bytes.length) entries.push({
        id: rowId('unstaged', path), path, group: 'unstaged', status: 'M', submodule: true, headEntry: null,
        index: [{ stage: 0, mode: '160000', oid: header[1]! }],
      })
    } catch (error) {
      checkAbort(signal)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete = true
    }
  }
  return incomplete
}

const rowNotices = (count: number, skipped: number, submodules: boolean, incompleteSubmodules = false) => [
  count > MAX_ENTRIES ? `Showing ${MAX_ENTRIES} of ${count} changes.` : '',
  skipped ? `Skipped ${skipped} change record(s) with unsupported pathname bytes or spelling.` : '',
  submodules ? 'Submodule changes are listed; submodule diff previews are unsupported.' : '',
  incompleteSubmodules ? 'Some submodule dirtiness could not be checked within the observation limits.' : '',
].filter(Boolean).join(' ')

const sameRow = (a: WorkspaceChangeEntry, b: WorkspaceChangeEntry) => a.id === b.id && a.path === b.path &&
  a.previousPath === b.previousPath && a.group === b.group && a.status === b.status

async function verifyLiveRow(git: GitCheckout, candidate: WorkspaceChangeEntry, signal?: AbortSignal, capture = false) {
  const status = await readPorcelain(git, signal)
  const row = status.entries.find(item => sameRow(item, candidate))
  if (!row) throw stale()
  const current = await readLiveRow(git, status, row, signal, { capture })
  if (current.entry.basis.revision !== candidate.basis?.revision) throw stale()
  if (current.entry.notice) throw new Error(current.entry.notice)
  return current
}

const previewDecode = (bytes: Buffer, truncated: boolean, fatal = false) =>
  new TextDecoder('utf-8', { fatal, ignoreBOM: true }).decode(bytes, { stream: truncated })

function patchPreview({ bytes, truncated }: GitOutput): WorkspaceDiffSnapshot {
  let text = previewDecode(bytes, truncated)
  const encoded = Buffer.from(text)
  if (encoded.length > PREVIEW_BYTES) {
    truncated = true
    text = previewDecode(encoded.subarray(0, PREVIEW_BYTES), true)
  }
  return { text, truncated, ...(truncated ? { notice: 'Diff truncated at 128 KiB.' } : {}) }
}

const rawPatchFlags = ['--raw', '-z', '--patch', '--no-abbrev', '--full-index'] as const
const sameObject = (a: WorkspaceGitObject | null, b: WorkspaceGitObject | null) => a?.oid === b?.oid && a?.mode === b?.mode

function splitPatch(output: GitOutput) {
  const separator = output.bytes.indexOf('\0\0')
  if (separator < 0) throw stale()
  return { metadata: output.bytes.subarray(0, separator + 1), patch: { ...output, bytes: output.bytes.subarray(separator + 2) } }
}

/** Verify the raw object IDs Git emitted in the *same command* as the patch,
 * not just the separately sampled index. This catches a transient index swap. */
function stagedPatch(output: GitOutput, entry: WorkspaceChangeEntry, basis: Extract<WorkspaceChangeBasis, { kind: 'live' }>) {
  const { metadata, patch } = splitPatch(output)
  const raw = parseRawDiff(metadata)
  const target = basis.index.find(item => item.stage === 0) ?? null
  const expected = entry.previousPath === undefined ? [{ path: entry.path, before: basis.headEntry, after: target }] : [
    { path: entry.previousPath, before: basis.headEntry, after: null },
    { path: entry.path, before: null, after: target },
  ]
  if (raw.skipped || raw.rows.length !== expected.length || expected.some(item => !raw.rows.some(actual =>
    actual.path === item.path && sameObject(actual.before, item.before) && sameObject(actual.after, item.after)))) throw stale()
  return patchPreview(patch)
}

function unstagedPatch(output: GitOutput, entry: WorkspaceChangeEntry, basis: Extract<WorkspaceChangeBasis, { kind: 'live' }>) {
  const { metadata, patch } = splitPatch(output)
  const { rows, skipped } = parseRawDiff(metadata, true)
  const delta = rows[0]
  const indexed = basis.intentToAdd ? null : basis.index.find(item => item.stage === 0) ?? null
  if (skipped || rows.length !== 1 || !delta || delta.path !== entry.path || !sameObject(delta.before, indexed)) throw stale()
  return patchPreview(patch)
}

async function previewLive(git: GitCheckout, entry: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceDiffSnapshot> {
  if (entry.basis?.kind !== 'live') throw stale()
  // Dirtiness-only submodule rows came from a separate bounded probe. Never diff them.
  if (entry.basis.index.some(item => item.mode === '160000') || entry.basis.headEntry?.mode === '160000')
    throw new Error('Submodule diff previews are unsupported.')
  const { entry: { basis }, observed } = await verifyLiveRow(git, entry, signal, entry.group === 'untracked')
  let preview: WorkspaceDiffSnapshot
  if (entry.group === 'untracked') {
    const bytes = observed?.bytes
    if (!bytes) throw stale()
    const truncated = observed?.truncated ?? false
    if (bytes.includes(0)) preview = { text: '', truncated: false, notice: 'Binary untracked file; preview unavailable.' }
    else {
      let text: string
      try { text = previewDecode(bytes, truncated, true) }
      catch { throw new Error('Untracked file is not valid UTF-8; preview unavailable.') }
      preview = { text, truncated, notice: truncated ? 'Untracked file preview truncated at 128 KiB.' : 'Untracked file preview.' }
    }
  } else {
    const staged = entry.group === 'staged'
    const output = await git.run([
      'diff', ...diffFlags, '--no-renames', '--ignore-submodules=all', '--ita-invisible-in-index',
      ...(staged ? [...rawPatchFlags, '--cached', ...(basis.head ? [basis.head] : [])] :
        entry.group === 'conflict' ? ['--cc', '--diff-filter=U'] : rawPatchFlags),
      '--', entry.path, ...(entry.previousPath ? [entry.previousPath] : []),
    ], PREVIEW_BYTES, signal)
    preview = staged ? stagedPatch(output, entry, basis) :
      entry.group === 'unstaged' ? unstagedPatch(output, entry, basis) : patchPreview(output)
  }
  // Git reads live paths itself; surrounding exact captures detect changes but
  // are not an atomic lock against external editors and other Git clients.
  await verifyLiveRow(git, entry, signal)
  await git.verify(signal)
  const index = `index:${digest(JSON.stringify(basis.index))}`
  const worktree = basis.worktree && 'sha256' in basis.worktree ? `sha256:${basis.worktree.sha256}` : 'missing'
  return { ...preview, basis, revision: basis.revision,
    base: entry.group === 'staged' ? basis.head ?? 'empty-tree' : entry.group === 'untracked' ? 'missing' : index,
    target: entry.group === 'staged' ? index : worktree,
  }
}

async function compareRows(git: GitCheckout, comparison: WorkspaceGitComparison, signal?: AbortSignal) {
  const output = await git.run([
    'diff-tree', '-r', '--raw', '-z', '--no-abbrev', '--no-commit-id', ...diffFlags,
    '--find-renames=50%', '-l1000', '--ignore-submodules=none', ...gitComparisonEndpoints(comparison), '--',
  ], METADATA_BYTES, signal)
  if (output.truncated) throw new Error('Git comparison exceeded the output limit; changes are unavailable.')
  const { rows, skipped } = parseRawDiff(output.bytes)
  let submodules = false
  const entries: WorkspaceChangeEntry[] = rows.map(({ before, after, ...row }) => {
    const id = rowId('comparison', row.path)
    const submodule = before?.mode === '160000' || after?.mode === '160000'
    submodules ||= submodule
    Object.freeze(before)
    Object.freeze(after)
    return { ...row, id, group: 'comparison', ...(submodule ? { notice: 'Submodule diff previews are unsupported.' } : {}),
      basis: Object.freeze({ kind: 'comparison', comparison, checkout: git.identity, before, after,
        revision: digest(JSON.stringify([git.identity, comparison, row, before, after,
          ...(comparison.kind ? [git.configRevision] : []),
        ])),
      }),
    }
  })
  return { entries, skipped, submodules }
}

async function previewComparison(git: GitCheckout, candidate: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceDiffSnapshot> {
  const captured = candidate.basis
  if (captured?.kind !== 'comparison' || captured.checkout !== git.identity) throw stale()
  const comparison = captured.comparison
  if (![comparison?.target, comparison?.refRevision].every(oid => typeof oid === 'string' && oidPattern.test(oid))) throw stale()
  if (comparison.kind === 'commit') {
    if (comparison.stashComponent !== undefined || comparison.refRevision !== comparison.target ||
        await readCommitBaseline(git, comparison.target, comparison.parent, signal) !== comparison.base) throw stale()
  } else if (comparison.kind === 'stash') {
    if (comparison.parent !== undefined || comparison.ref !== comparison.refRevision || !comparison.stashComponent) throw stale()
    const expected = await resolveStash(git, comparison.refRevision, comparison.stashComponent, signal)
    if (expected.base !== comparison.base || expected.target !== comparison.target) throw stale()
  } else if ((comparison.kind !== undefined && comparison.kind !== 'range') ||
      typeof comparison.base !== 'string' || !oidPattern.test(comparison.base) || comparison.parent !== undefined ||
      comparison.stashComponent !== undefined) throw stale()
  const { entries } = await compareRows(git, comparison, signal)
  const row = entries.slice(0, MAX_ENTRIES).find(item => sameRow(item, candidate))
  if (!row?.basis || row.basis.revision !== captured.revision) throw stale()
  if (row.notice) throw new Error(row.notice)
  if (row.basis.kind !== 'comparison') throw stale()
  const output = await git.run([
    'diff-tree', '-r', ...rawPatchFlags, '--no-commit-id', ...diffFlags, '--find-renames=50%', '-l1000', '--ignore-submodules=all',
    ...gitComparisonEndpoints(comparison), '--', row.path, ...(row.previousPath ? [row.previousPath] : []),
  ], PREVIEW_BYTES, signal)
  const { metadata, patch } = splitPatch(output)
  const { rows, skipped } = parseRawDiff(metadata)
  const delta = rows[0]
  if (skipped || rows.length !== 1 || !delta || delta.path !== row.path || delta.previousPath !== row.previousPath ||
    !sameObject(delta.before, row.basis.before) || !sameObject(delta.after, row.basis.after)) throw stale()
  await git.verify(signal)
  return { ...patchPreview(patch), basis: row.basis, revision: row.basis.revision, base: comparison.base, target: comparison.target }
}

function errorText(error: unknown): WorkspaceGitTextSnapshot {
  return { text: '', truncated: false, notice: fail(error) }
}
function changes(entries: WorkspaceChangeEntry[], notice: string, incomplete = true, comparison?: WorkspaceGitComparison): WorkspaceChangesSnapshot {
  return { entries: entries.slice(0, MAX_ENTRIES), incomplete, observedAt: Date.now(), ...(notice ? { notice } : {}),
    ...(comparison ? { comparison } : {}),
  }
}

export function createLocalWorkspaceGit(root: string): WorkspaceGitPort {
  const openCheckout = createGitCheckout(root)
  const fetchedStashes = new Set<string>()
  const comparisonSnapshot = async (git: GitCheckout, comparison: WorkspaceGitComparison, signal: AbortSignal) => {
    const { entries, skipped, submodules } = await compareRows(git, comparison, signal)
    await git.verify(signal)
    return changes(entries, rowNotices(entries.length, skipped, submodules), entries.length > MAX_ENTRIES || skipped > 0, comparison)
  }
  return {
    async status(cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        const git = await openCheckout(signal)
        const status = await readPorcelain(git, signal)
        const incompleteSubmodules = await dirtySubmodules(git, status.entries, signal)
        const budget = { remaining: WORKTREE_CAPTURE_BYTES }
        const entries: WorkspaceChangeEntry[] = []
        for (let i = 0; i < Math.min(status.entries.length, MAX_ENTRIES); i += 16) {
          const rows = await Promise.all(status.entries.slice(i, Math.min(i + 16, MAX_ENTRIES)).map(
            row => readLiveRow(git, status, row, signal, { budget }),
          ))
          entries.push(...rows.map(row => row.entry))
        }
        const after = await readPorcelain(git, signal)
        if (!status.bytes.equals(after.bytes)) throw new Error('Changes moved during observation; refresh Changes.')
        await git.verify(signal)
        return changes(entries, rowNotices(status.entries.length, status.skipped,
          status.entries.some(row => row.submodule), incompleteSubmodules),
          status.entries.length > MAX_ENTRIES || status.skipped > 0 || incompleteSubmodules)
      } catch (error) { return changes([], fail(error)) }
    },
    async diff(entry, cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        checkAbort(signal)
        // Snapshot caller data before awaiting; regenerate the basis independently.
        const candidate = structuredClone(entry)
        requireGitPath(root, candidate.path)
        if (candidate.previousPath !== undefined) requireGitPath(root, candidate.previousPath)
        const git = await openCheckout(signal)
        requireGitPath(git.cwd, candidate.path)
        if (candidate.previousPath !== undefined) requireGitPath(git.cwd, candidate.previousPath)
        if (candidate.group === 'comparison') return await previewComparison(git, candidate, signal)
        if (candidate.group === 'combined') return await previewCombined(git, candidate, signal)
        return await previewLive(git, candidate, signal)
      } catch (error) { return errorText(error) }
    },
    async combined(cancellation) {
      const signal = gitDeadline(cancellation)
      try { return await readCombined(await openCheckout(signal), signal) }
      catch (error) { return changes([], fail(error)) }
    },
    async commit(ref, cancellation, parent) {
      const signal = gitDeadline(cancellation)
      try {
        const git = await openCheckout(signal)
        const comparison = await resolveCommitPreview(git, ref, signal, parent)
        return await comparisonSnapshot(git, comparison, signal)
      } catch (error) { return changes([], fail(error)) }
    },
    async compare(ref, cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        checkAbort(signal)
        if (!ref || ref.startsWith('-') || Buffer.byteLength(ref) > 1024 || /[\x00-\x20\x7f]/.test(ref))
          throw new Error('Git comparison requires an explicit Git ref name.')
        const git = await openCheckout(signal)
        await git.run(['check-ref-format', '--allow-onelevel', ref], 1024, signal)
        const [target, symbolicRef, shallow] = await Promise.all([
          resolveCommit(git, 'HEAD', signal),
          git.run(['rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', ref], 4096, signal),
          isShallow(git, signal),
        ])
        if (shallow) throw new Error('Git branch comparison requires a complete merge base; shallow checkouts are unsupported.')
        const actualRef = gitLine(symbolicRef, 'comparison ref')
        if (!actualRef.startsWith('refs/')) throw new Error('Git comparison requires an unambiguous explicit Git ref name.')
        const refRevision = await resolveCommit(git, actualRef, signal)
        const bases = await git.run(['merge-base', '--all', refRevision, target], 16 * 1024, signal, 1)
        const base = gitLine(bases, 'merge base')
        if (!oidPattern.test(base)) throw new Error('Git branch comparison requires exactly one resolved merge base.')
        const comparison = Object.freeze({ ref, refRevision, base, target })
        return await comparisonSnapshot(git, comparison, signal)
      } catch (error) { return changes([], fail(error)) }
    },
    async range(baseRef, targetRef, mode, cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        const git = await openCheckout(signal)
        return await comparisonSnapshot(git, await resolveRange(git, baseRef, targetRef, mode, signal), signal)
      } catch (error) { return changes([], fail(error)) }
    },
    async stashes(cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        const git = await openCheckout(signal)
        const snapshot = await readStashes(git, signal)
        await git.verify(signal)
        for (const entry of snapshot.entries) fetchedStashes.add(entry.oid)
        return snapshot
      } catch (error) { return { entries: [], notice: fail(error) } }
    },
    async stash(oid, component, cancellation) {
      const signal = gitDeadline(cancellation)
      try {
        checkAbort(signal)
        if (!oidPattern.test(oid) || !fetchedStashes.has(oid))
          throw new Error('Stash preview requires a full commit ID previously fetched from the stash list.')
        const git = await openCheckout(signal)
        return await comparisonSnapshot(git, await resolveStash(git, oid, component, signal), signal)
      } catch (error) { return changes([], fail(error)) }
    },
    async historyPage(path, cancellation, cursor) {
      const signal = gitDeadline(cancellation)
      return readHistoryPage(await openCheckout(signal), path, signal, cursor)
    },
    async blameLines(path, cancellation, commit) {
      const signal = gitDeadline(cancellation)
      return readBlameCapture(await openCheckout(signal), path, signal, commit)
    },
    async revisionFile(location, cancellation) {
      const signal = gitDeadline(cancellation)
      return readRevisionFile(await openCheckout(signal), location, signal)
    },
    async history(path, cancellation) {
      const signal = gitDeadline(cancellation)
      try { return await readHistory(await openCheckout(signal), path, signal) }
      catch (error) { return errorText(error) }
    },
    async blame(path, cancellation) {
      const signal = gitDeadline(cancellation)
      try { return await readBlame(await openCheckout(signal), path, signal) }
      catch (error) { return errorText(error) }
    },
  }
}
