import { decodeGit, diffFlags, gitLine, nulRecords, oidPattern, PREVIEW_BYTES, requireGitPath } from './workspace-git-observe'

import type { GitCheckout } from './workspace-git-observe'
import type { WorkspaceGitTextSnapshot } from './workspace-git'

const MAX_HISTORY = 100
const MAX_BLAME_LINES = 2000
const MAX_BLAME_BLOB = 2 * 1024 * 1024

export async function resolveCommit(git: GitCheckout, ref: string, signal?: AbortSignal) {
  const oid = gitLine(await git.run(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], 1024, signal), 'commit')
  if (!oidPattern.test(oid)) throw new Error('Resolved Git commit is unavailable.')
  return oid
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
