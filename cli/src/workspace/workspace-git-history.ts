import { createHash } from 'node:crypto'

import { decodeGit, diffFlags, fail, gitLine, nulRecords, oidPattern, PREVIEW_BYTES, requireGitPath } from './workspace-git-observe'

import type { GitCheckout } from './workspace-git-observe'
import type { WorkspaceGitComparison, WorkspaceGitTextSnapshot } from './workspace-git'

const MAX_HISTORY = 100
const MAX_BLAME_LINES = 2000
const MAX_BLAME_BLOB = 2 * 1024 * 1024

export async function resolveCommit(git: GitCheckout, ref: string, signal?: AbortSignal) {
  const oid = gitLine(await git.run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], 1024, signal), 'commit')
  if (!oidPattern.test(oid)) throw new Error('Resolved Git commit is unavailable.')
  return oid
}

export async function resolveCommitPreview(git: GitCheckout, ref: string, signal?: AbortSignal, parent?: number): Promise<WorkspaceGitComparison> {
  if (!ref || ref.startsWith('-') || Buffer.byteLength(ref) > 1024 || /[\x00-\x20\x7f]/.test(ref))
    throw new Error('Commit preview requires an explicit Git ref or full commit ID.')
  let name = ref
  if (!oidPattern.test(ref) && ref !== 'HEAD') {
    try {
      await git.run(['check-ref-format', '--allow-onelevel', ref], 1024, signal)
      // With ambiguity checks enabled, Git emits no symbolic name for a branch/tag collision.
      const symbolic = await git.run([
        '-c', 'core.warnAmbiguousRefs=true', 'rev-parse', '--symbolic-full-name', '--verify', '--end-of-options', ref,
      ], 4096, signal)
      name = !symbolic.truncated && !symbolic.bytes.length ? '' : gitLine(symbolic, 'commit ref')
    } catch (error) {
      if (!fail(error).startsWith('Git observation failed')) throw error
      throw new Error('Commit preview ref is invalid or unavailable locally.')
    }
    if (!name.startsWith('refs/')) throw new Error('Commit preview requires an unambiguous Git ref or full commit ID.')
  }
  let target: string
  try { target = await resolveCommit(git, name, signal) }
  catch (error) {
    if (name === 'HEAD' && fail(error).startsWith('Git observation failed')) {
      const head = await git.run(['rev-parse', '--quiet', '--verify', '--end-of-options', 'HEAD'], 1024, signal, 1)
      const symbolic = await git.run(['symbolic-ref', '--quiet', 'HEAD'], 4096, signal, 1)
      if (!head.bytes.length && !head.truncated && !symbolic.truncated && symbolic.bytes.toString('latin1').startsWith('refs/heads/'))
        throw new Error('Commit preview is unavailable: HEAD is unborn.')
    }
    if (!fail(error).startsWith('Git observation failed')) throw error
    throw new Error('Commit preview target is unavailable locally.')
  }
  const base = await readCommitBaseline(git, target, parent, signal)
  return Object.freeze({ kind: 'commit', ref, refRevision: target, base, target,
    ...(parent !== undefined ? { parent } : {}),
  })
}

const objectHash = (oid: string) => createHash(oid.length === 40 ? 'sha1' : 'sha256')

/** Git resolves the canonical empty tree even when it was never written to the object store. */
export function gitComparisonEndpoints({ base, target }: WorkspaceGitComparison) {
  return [base === 'empty-tree' ? objectHash(target).update('tree 0\0').digest('hex') : base, target] as const
}

/** Read stored parents, not a revision walk which can hide shallow or grafted parents. */
export async function readCommitBaseline(git: GitCheckout, target: string, parent?: number, signal?: AbortSignal) {
  if (parent !== undefined && (!Number.isSafeInteger(parent) || parent < 1))
    throw new Error('Commit preview parent number must be a positive 1-based integer.')
  if (!oidPattern.test(target)) throw new Error('Commit preview target is unavailable.')
  const complete = await git.run(['cat-file', 'commit', target], PREVIEW_BYTES, signal)
  if (complete.truncated) throw new Error('Commit preview metadata exceeded the observation limit.')
  const sha = objectHash(target).update(`commit ${complete.bytes.length}\0`).update(complete.bytes)
  const end = complete.bytes.indexOf('\n\n')
  const headers = complete.bytes.subarray(0, end).toString('latin1').split('\n')
  const tree = /^tree ([0-9a-f]+)$/.exec(headers[0] ?? '')?.[1]
  if (end < 0 || sha.digest('hex') !== target || tree?.length !== target.length)
    throw new Error('Commit preview metadata is unavailable.')
  const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7))
  if (parents.some(parent => !oidPattern.test(parent) || parent.length !== target.length))
    throw new Error('Commit preview parent metadata is invalid.')
  if (!parents.length) {
    if (parent !== undefined) throw new Error('A root commit has no parent; omit the parent number.')
    return 'empty-tree'
  }
  const range = parents.length === 1 ? '1' : `1–${parents.length}`
  if (parents.length > 1 && parent === undefined)
    throw new Error(`Commit preview requires an explicit parent number (${range}) for a merge commit.`)
  const base = parents[(parent ?? 1) - 1]
  if (!base) throw new Error(`Commit preview parent number is out of range; choose ${range}.`)
  try {
    const type = gitLine(await git.run(['cat-file', '-t', base], 1024, signal), 'commit parent type')
    if (type !== 'commit') throw new Error('Commit preview parent is not a commit.')
  } catch (error) {
    if (!fail(error).startsWith('Git observation failed')) throw error
    throw new Error('Commit preview parent is unavailable locally.')
  }
  return base
}

export async function isShallow(git: GitCheckout, signal?: AbortSignal) {
  const value = gitLine(await git.run(['rev-parse', '--is-shallow-repository'], 1024, signal), 'shallow status')
  if (value !== 'true' && value !== 'false') throw new Error('Git history depth is unavailable.')
  return value === 'true'
}

const displayPath = (path: string) => /[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path

export async function readHistory(git: GitCheckout, path: string, signal?: AbortSignal): Promise<WorkspaceGitTextSnapshot> {
  requireGitPath(git.cwd, path)
  const revision = await resolveCommit(git, 'HEAD', signal)
  const shallow = await isShallow(git, signal)
  const output = await git.run([
    'log', '--follow', '--find-renames=50%', '-l1000', ...diffFlags,
    '--no-show-signature', '--no-notes', '--no-decorate', '--no-use-mailmap', '--encoding=UTF-8',
    `--max-count=${MAX_HISTORY + 1}`, '--name-status', '-z', '--format=%x00%H%x00%as%x00%s', revision, '--', path,
  ], PREVIEW_BYTES, signal)
  await git.verify(signal)
  if (output.truncated)
    return { text: '', truncated: true, revision, notice: 'History exceeded the output limit; incomplete records are not shown.' }
  const records = nulRecords(output.bytes, 'history')
  const lines: string[] = []
  for (let i = 0; i < records.length;) {
    if (records[i++]!.length) throw new Error('Invalid Git history separator.')
    const oid = records[i++]?.toString('latin1')
    const date = records[i++]?.toString('latin1')
    const subject = records[i++]?.toString('utf8')
    if (!oid || !oidPattern.test(oid) || !date || !/^\d{4}-\d\d-\d\d$/.test(date) || subject === undefined)
      throw new Error('Incomplete Git history record.')
    const changes: string[] = []
    while (records[i]?.length) {
      const status = records[i++]!.toString('latin1').replace(/^\n/, '')
      if (!/^(?:[ADMTU]|[RCM]\d+)$/.test(status) || !records[i]?.length)
        throw new Error('Invalid Git history change record.')
      const first = decodeGit(records[i++]!)
      if (!first) throw new Error('Unsupported pathname in Git history.')
      requireGitPath(git.cwd, first)
      if (/^[RC]/.test(status)) {
        const next = records[i] && decodeGit(records[i++]!)
        if (!next) throw new Error('Incomplete Git history rename record.')
        requireGitPath(git.cwd, next)
        changes.push(`${displayPath(first)} → ${displayPath(next)}`)
      }
    }
    lines.push(`${oid}  ${date}  ${subject}${changes.length ? `  (${changes.join(', ')})` : ''}`)
  }
  const notice = lines.length > MAX_HISTORY ? `Showing the first ${MAX_HISTORY} matching commits.` :
    shallow ? 'History is limited to the available shallow checkout.' : undefined
  return { text: lines.slice(0, MAX_HISTORY).join('\n'), revision,
    truncated: shallow || lines.length > MAX_HISTORY,
    ...(notice ? { notice } : lines.length ? {} : { notice: 'No matching commits at captured HEAD.' }),
  }
}

export async function readBlame(git: GitCheckout, path: string, signal?: AbortSignal): Promise<WorkspaceGitTextSnapshot> {
  requireGitPath(git.cwd, path)
  const revision = await resolveCommit(git, 'HEAD', signal)
  const shallow = await isShallow(git, signal)
  const listing = await git.run(['ls-tree', '-z', '--full-tree', revision, '--', path], 64 * 1024, signal)
  if (listing.truncated) throw new Error('Git blame path metadata exceeded the output limit.')
  const records = nulRecords(listing.bytes, 'blame path metadata')
  const record = records[0]
  const tab = record?.indexOf(9) ?? -1
  const match = tab > 0 && /^(?:100644|100755) blob ([0-9a-f]+)$/.exec(record!.subarray(0, tab).toString('latin1'))
  if (records.length !== 1 || !match || !oidPattern.test(match[1]!) || decodeGit(record!.subarray(tab + 1)) !== path)
    throw new Error('Git blame requires a regular file present at captured HEAD.')
  const blob = await git.run(['cat-file', 'blob', match[1]!], MAX_BLAME_BLOB, signal)
  if (blob.truncated) return { text: '', revision, truncated: true, notice: 'Git blame requires a file of at most 2 MiB.' }
  if (blob.bytes.includes(0) || decodeGit(blob.bytes) === undefined)
    return { text: '', revision, truncated: false, notice: 'Git blame is unavailable for binary or non-UTF-8 files.' }
  if (!blob.bytes.length) return { text: '', revision, truncated: false, notice: 'The file at captured HEAD is empty.' }
  let lines = blob.bytes[blob.bytes.length - 1] === 10 ? 0 : 1
  for (const byte of blob.bytes) if (byte === 10) lines++
  // Blame follows whole-file renames by default. Do not expose historical
  // pathnames or email addresses in the line preview.
  const output = await git.run([
    '-c', 'mailmap.file=', '-c', 'mailmap.blob=', 'blame', '--root', '--no-textconv', '--no-progress', '--no-show-name', '--no-show-email',
    '--ignore-revs-file', '', '--encoding=UTF-8', '--date=short', '--abbrev=12',
    '-L', `1,${MAX_BLAME_LINES}`, revision, '--', path,
  ], PREVIEW_BYTES, signal)
  await git.verify(signal)
  const truncated = output.truncated || lines > MAX_BLAME_LINES || shallow
  const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(output.bytes, { stream: output.truncated })
  return { text, revision, truncated,
    ...(truncated ? { notice: output.truncated || lines > MAX_BLAME_LINES ? 'Blame truncated at 128 KiB or 2000 lines.' :
      'Blame attribution is limited to the available shallow checkout.' } : {}),
  }
}
