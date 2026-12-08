import { createHash } from 'node:crypto'

import { isShallow, resolveCommit } from './workspace-git-history'
import { decodeGit, fail, gitLine, nulRecords, oidPattern, PREVIEW_BYTES } from './workspace-git-observe'

import type { WorkspaceGitComparison } from './workspace-git'
import type { GitCheckout } from './workspace-git-observe'

export type StashComponent = 'worktree' | 'index' | 'untracked'
const MAX_STASHES = 100

/** Resolve names once, rejecting revision expressions, abbreviated IDs and ambiguous names.
 * Unlike commit preview, range endpoints may be merge commits without a parent selection. */
async function resolveRangeEndpoint(git: GitCheckout, ref: string, signal?: AbortSignal) {
  if (!ref || ref.startsWith('-') || Buffer.byteLength(ref) > 1024 || /[\x00-\x20\x7f]/.test(ref))
    throw new Error('Git range requires an explicit Git ref or full commit ID.')
  let name = ref
  if (!oidPattern.test(ref) && ref !== 'HEAD') {
    try {
      await git.run(['check-ref-format', '--allow-onelevel', ref], 1024, signal)
      const symbolic = await git.run([
        '-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', ref,
      ], 4096, signal)
      name = !symbolic.truncated && !symbolic.bytes.length ? '' : gitLine(symbolic, 'range ref')
    } catch (error) {
      if (!fail(error).startsWith('Git observation failed')) throw error
      throw new Error('Git range ref is invalid or unavailable locally.')
    }
    if (!name.startsWith('refs/')) throw new Error('Git range requires an unambiguous Git ref or full commit ID.')
  }
  try {
    const oid = await resolveCommit(git, name, signal)
    if (oidPattern.test(ref) && oid !== ref) throw new Error('Git range requires a full commit ID, not a tag object ID.')
    return oid
  } catch (error) {
    if (!fail(error).startsWith('Git observation failed')) throw error
    throw new Error('Git range endpoint is unavailable locally.')
  }
}

export async function resolveRange(git: GitCheckout, baseRef: string, targetRef: string,
  mode: 'direct' | 'merge-base', signal?: AbortSignal): Promise<WorkspaceGitComparison> {
  if (mode !== 'direct' && mode !== 'merge-base') throw new Error('Git range mode must be direct or merge-base.')
  const [refRevision, target] = await Promise.all([
    resolveRangeEndpoint(git, baseRef, signal), resolveRangeEndpoint(git, targetRef, signal),
  ])
  let base = refRevision
  if (mode === 'merge-base') {
    if (await isShallow(git, signal))
      throw new Error('Git range comparison requires a complete merge base; shallow checkouts are unsupported.')
    const bases = await git.run(['merge-base', '--all', refRevision, target], 16 * 1024, signal, 1)
    const resolved = !bases.truncated && decodeGit(bases.bytes)
    if (!resolved || !resolved.endsWith('\n') || !oidPattern.test(resolved.slice(0, -1)))
      throw new Error('Git range comparison requires exactly one resolved merge base available locally.')
    base = resolved.slice(0, -1)
  }
  return Object.freeze({ kind: 'range', ref: `${baseRef}${mode === 'direct' ? '..' : '...'}${targetRef}`, refRevision, base, target })
}

/** Read-only reflog observation: never accept the mutable stash@{n} selector as an endpoint. */
export async function readStashes(git: GitCheckout, signal?: AbortSignal) {
  const ref = await git.run(['rev-parse', '--quiet', '--verify', '--end-of-options', 'refs/stash'], 1024, signal, 1)
  if (!ref.bytes.length && !ref.truncated) return { entries: [] }
  if (!oidPattern.test(gitLine(ref, 'stash ref'))) throw new Error('Git stash ref is unavailable.')
  const output = await git.run([
    'reflog', 'show', '-z', '--no-show-signature', '--no-notes', '--no-decorate', '--no-use-mailmap', '--encoding=UTF-8',
    `--max-count=${MAX_STASHES + 1}`, '--format=%H%x00%gs%x00%as', 'refs/stash', '--',
  ], PREVIEW_BYTES, signal)
  if (output.truncated) throw new Error('Git stash list exceeded the output limit; incomplete records are not shown.')
  const records = nulRecords(output.bytes, 'stash list')
  if (records.length % 3) throw new Error('Incomplete Git stash record.')
  const entries: { oid: string; label: string; date: string }[] = []
  for (let i = 0; i < records.length; i += 3) {
    const oid = records[i]!.toString('latin1')
    const label = decodeGit(records[i + 1]!)
    const date = records[i + 2]!.toString('latin1')
    if (!oidPattern.test(oid) || label === undefined || !/^\d{4}-\d\d-\d\d$/.test(date))
      throw new Error('Invalid Git stash record.')
    entries.push({ oid, label, date })
  }
  return { entries: entries.slice(0, MAX_STASHES),
    ...(entries.length > MAX_STASHES ? { notice: `Showing the first ${MAX_STASHES} stashes.` } : {}),
  }
}

/** Hash the actual stored bytes, so replace refs, grafts and shallow walks cannot invent topology. */
async function storedParents(git: GitCheckout, oid: string, signal?: AbortSignal) {
  if (!oidPattern.test(oid)) throw new Error('Stash preview requires a full commit ID.')
  let output
  try { output = await git.run(['cat-file', 'commit', oid], PREVIEW_BYTES, signal) }
  catch (error) {
    if (!fail(error).startsWith('Git observation failed')) throw error
    throw new Error('Stash commit or component is unavailable locally.')
  }
  if (output.truncated) throw new Error('Stash commit metadata exceeded the observation limit.')
  const end = output.bytes.indexOf('\n\n')
  const hash = createHash(oid.length === 40 ? 'sha1' : 'sha256')
    .update(`commit ${output.bytes.length}\0`).update(output.bytes).digest('hex')
  const headers = output.bytes.subarray(0, end).toString('latin1').split('\n')
  const tree = /^tree ([0-9a-f]+)$/.exec(headers[0] ?? '')?.[1]
  if (end < 0 || hash !== oid || !tree || !oidPattern.test(tree) || tree.length !== oid.length)
    throw new Error('Stash stored commit metadata is invalid.')
  const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7))
  if (parents.some(parent => !oidPattern.test(parent) || parent.length !== oid.length))
    throw new Error('Stash stored parent metadata is invalid.')
  return parents
}

export async function resolveStash(git: GitCheckout, oid: string, component: StashComponent,
  signal?: AbortSignal): Promise<WorkspaceGitComparison> {
  if (component !== 'worktree' && component !== 'index' && component !== 'untracked')
    throw new Error('Stash component must be worktree, index or untracked.')
  const parents = await storedParents(git, oid, signal)
  if (parents.length !== 2 && parents.length !== 3)
    throw new Error('Stash preview requires a stored stash commit with two or three parents.')
  const [first, second, third] = parents as [string, string, string?]
  const [, indexed, untracked] = await Promise.all([
    storedParents(git, first, signal), storedParents(git, second, signal),
    third ? storedParents(git, third, signal) : undefined,
  ])
  if (indexed.length !== 1 || indexed[0] !== first || (untracked && untracked.length !== 0))
    throw new Error('Stash stored parent topology is invalid; index must descend directly from the first parent and untracked must be a root.')
  if (component === 'untracked' && !third)
    throw new Error('This stash has no untracked component.')
  return Object.freeze({ kind: 'stash', stashComponent: component, ref: oid, refRevision: oid,
    base: component === 'untracked' ? 'empty-tree' : first,
    target: component === 'worktree' ? oid : component === 'index' ? second : third!,
  })
}
