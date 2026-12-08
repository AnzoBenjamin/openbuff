import { createHash } from 'node:crypto'

import { isShallow, resolveCommit } from './workspace-git-history'
import {
  checkAbort, decodeGit, diffFlags, fail, gitDeadline, gitLine, nulRecords, oidPattern, requireGitPath,
} from './workspace-git-observe'

import type { GitCheckout } from './workspace-git-observe'

export interface WorkspaceGitLocation { commit: string; path: string; line?: number }
export interface WorkspaceHistoryEntry {
  commit: string
  date: string
  subject: string
  /** The path at this commit, including at a rename's destination or a deletion. */
  path: string
  previousPath?: string
  parents: string[]
}
export interface WorkspaceHistoryCursor { tip: string; path: string; offset: number }
export interface WorkspaceHistoryPage {
  tip: string
  path: string
  entries: WorkspaceHistoryEntry[]
  next?: WorkspaceHistoryCursor
  notice?: string
}
export interface WorkspaceBlameCapture {
  location: WorkspaceGitLocation
  lines: { line: number; text: string; origin: WorkspaceGitLocation; boundary: boolean }[]
  notice?: string
}
export interface WorkspaceRevisionFile {
  location: WorkspaceGitLocation
  blob: string
  text: string
  truncated: boolean
  notice?: string
}

const PAGE_SIZE = 40
const MAX_HISTORY = 1000
const HISTORY_BYTES = 2 * 1024 * 1024
const REVISION_BYTES = 256 * 1024
const BLAME_BYTES = 2 * 1024 * 1024
const BLAME_LINES = 2000
const freeze = <T extends object>(value: T): T => { Object.freeze(value); return value }
const notices = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' ') || undefined
const requireOid = (commit: string) => {
  if (!oidPattern.test(commit)) throw new Error('Historical navigation requires a full Git commit ID.')
}

/** Bound the whole operation, including config checks, even when called outside GitPort. */
async function observe<T>(git: GitCheckout, signal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>) {
  const bounded = gitDeadline(signal)
  checkAbort(bounded)
  await git.verify(bounded)
  const result = await read(bounded)
  await git.verify(bounded)
  checkAbort(bounded)
  return result
}

async function localCommit(git: GitCheckout, ref: string, signal: AbortSignal) {
  try { return await resolveCommit(git, ref, signal) }
  catch (error) {
    checkAbort(signal)
    if (!fail(error).startsWith('Git observation failed')) throw error
    throw new Error(ref === 'HEAD' ? 'Historical navigation is unavailable: HEAD is unborn or unavailable locally.' :
      'Historical navigation commit is unavailable locally.')
  }
}

async function exactCommit(git: GitCheckout, commit: string, signal: AbortSignal) {
  requireOid(commit)
  if (await localCommit(git, commit, signal) !== commit)
    throw new Error('Historical navigation target must be a commit available locally.')
  return commit
}

function captureLocation(git: GitCheckout, location: WorkspaceGitLocation) {
  // Copy before awaiting: callers cannot change the identity of an in-flight read.
  const copy = { commit: location.commit, path: location.path,
    ...(location.line !== undefined ? { line: location.line } : {}) }
  requireOid(copy.commit)
  requireGitPath(git.cwd, copy.path)
  if (copy.line !== undefined && (!Number.isSafeInteger(copy.line) || copy.line < 1))
    throw new Error('Historical navigation line must be a positive 1-based integer.')
  return freeze(copy)
}

/** Replay from the original tip/path on each page; --skip would lose rename state. */
export async function readHistoryPage(git: GitCheckout, path: string, signal?: AbortSignal,
  cursor?: WorkspaceHistoryCursor): Promise<WorkspaceHistoryPage> {
  requireGitPath(git.cwd, path)
  const saved = cursor && { ...cursor }
  if (saved) {
    requireOid(saved.tip)
    if (saved.path !== path || !Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset >= MAX_HISTORY)
      throw new Error('Invalid history cursor; offsets must be below 1000 and retain the captured path.')
  }
  return observe(git, signal, async signal => {
    const tip = saved ? await exactCommit(git, saved.tip, signal) : await localCommit(git, 'HEAD', signal)
    const offset = saved?.offset ?? 0
    const shallow = await isShallow(git, signal)
    const output = await git.run([
      'log', '--follow', '--find-renames=50%', '-l1000', ...diffFlags,
      '--no-show-signature', '--no-notes', '--no-decorate', '--no-use-mailmap', '--encoding=UTF-8',
      `--max-count=${Math.min(offset + PAGE_SIZE + 1, MAX_HISTORY + 1)}`,
      '--name-status', '-z', '--format=%x00%H%x00%as%x00%s%x00%P', tip, '--', path,
    ], HISTORY_BYTES, signal)
    if (output.truncated) return freeze({ tip, path, entries: freeze([] as WorkspaceHistoryEntry[]),
      notice: notices('History exceeded the 2 MiB output limit; incomplete records are unavailable.',
        shallow ? 'History is limited to the available shallow checkout.' : undefined) })
    const records = nulRecords(output.bytes, 'structured history')
    const entries: WorkspaceHistoryEntry[] = []
    let historicalPath = path
    for (let i = 0; i < records.length;) {
      checkAbort(signal)
      if (records[i++]!.length) throw new Error('Invalid Git history separator.')
      const commit = records[i++]?.toString('latin1')
      const date = records[i++]?.toString('latin1')
      const subjectBytes = records[i++]
      const subject = subjectBytes && decodeGit(subjectBytes)
      const parentText = records[i++]?.toString('latin1')
      if (!commit || !oidPattern.test(commit) || commit.length !== tip.length ||
          !date || !/^\d{4}-\d\d-\d\d$/.test(date) || subject === undefined || parentText === undefined)
        throw new Error('Incomplete Git history record.')
      const parents = parentText ? parentText.split(' ') : []
      if (parents.some(parent => !oidPattern.test(parent) || parent.length !== tip.length))
        throw new Error('Invalid Git history parents.')
      let previousPath: string | undefined
      while (records[i]?.length) {
        const status = records[i++]!.toString('latin1').replace(/^\n/, '')
        if (!/^(?:[ADMTU]|[RCM]\d+)$/.test(status)) throw new Error('Invalid Git history change record.')
        const first = records[i] && decodeGit(records[i++]!)
        if (!first) throw new Error('Unsupported pathname in Git history.')
        requireGitPath(git.cwd, first)
        if (/^[RC]/.test(status)) {
          const next = records[i] && decodeGit(records[i++]!)
          if (!next) throw new Error('Incomplete Git history rename record.')
          requireGitPath(git.cwd, next)
          if (status.startsWith('R') && next === historicalPath) previousPath = first
        }
      }
      entries.push(freeze({ commit, date, subject, path: historicalPath,
        ...(previousPath ? { previousPath } : {}), parents: freeze(parents) }))
      if (previousPath) historicalPath = previousPath
    }
    const end = Math.min(offset + PAGE_SIZE, MAX_HISTORY)
    const selected = entries.slice(offset, end)
    // Revision walking hides parents at shallow boundaries. Keep the stored OIDs
    // so a boundary never masquerades as a real root commit.
    if (shallow) for (let i = 0; i < selected.length; i++) {
      const entry = selected[i]!
      selected[i] = freeze({ ...entry, parents: freeze(await storedParents(git, entry.commit, signal)) })
    }
    const page = freeze(selected)
    const next = entries.length > end && end < MAX_HISTORY ? freeze({ tip, path, offset: end }) : undefined
    const notice = notices(shallow ? 'History is limited to the available shallow checkout.' : undefined,
      entries.length > MAX_HISTORY ? 'History is limited to the first 1000 matching commits.' : undefined,
      !page.length ? 'No matching commits at the captured tip and offset.' : undefined)
    return freeze({ tip, path, entries: page, ...(next ? { next } : {}), ...(notice ? { notice } : {}) })
  })
}

async function storedParents(git: GitCheckout, commit: string, signal: AbortSignal) {
  const output = await git.run(['cat-file', 'commit', commit], HISTORY_BYTES, signal)
  if (output.truncated) throw new Error('Historical commit metadata exceeded the output limit.')
  const end = output.bytes.indexOf('\n\n')
  const actual = createHash(commit.length === 40 ? 'sha1' : 'sha256')
    .update(`commit ${output.bytes.length}\0`).update(output.bytes).digest('hex')
  if (end < 0 || actual !== commit) throw new Error('Historical commit metadata is unavailable.')
  const parents = output.bytes.subarray(0, end).toString('latin1').split('\n')
    .filter(line => line.startsWith('parent ')).map(line => line.slice(7))
  if (parents.some(parent => !oidPattern.test(parent) || parent.length !== commit.length))
    throw new Error('Historical commit parents are unavailable.')
  return parents
}

/** Exact ls-tree lookup: never borrow a parent blob for a deletion or follow symlinks. */
async function storedFile(git: GitCheckout, location: WorkspaceGitLocation, cap: number, signal: AbortSignal) {
  const listing = await git.run(['ls-tree', '-z', '--full-tree', location.commit, '--', location.path], 64 * 1024, signal)
  if (listing.truncated) throw new Error('Historical file metadata exceeded the output limit.')
  const records = nulRecords(listing.bytes, 'historical file metadata')
  const record = records[0]
  const tab = record?.indexOf(9) ?? -1
  const match = tab > 0 && /^(?:100644|100755) blob ([0-9a-f]+)$/.exec(record!.subarray(0, tab).toString('latin1'))
  if (records.length !== 1 || !match || !oidPattern.test(match[1]!) || match[1]!.length !== location.commit.length ||
      decodeGit(record!.subarray(tab + 1)) !== location.path)
    throw new Error('Historical navigation requires a regular file present at the captured commit; deleted or missing files are unavailable.')
  const blob = match[1]!
  const sizeText = gitLine(await git.run(['cat-file', '-s', blob], 1024, signal), 'historical blob size')
  const size = Number(sizeText)
  if (!/^\d+$/.test(sizeText) || !Number.isSafeInteger(size)) throw new Error('Historical blob size is unavailable.')
  if (size > cap) return { blob, bytes: Buffer.alloc(0), truncated: true }
  const content = await git.run(['cat-file', 'blob', blob], cap, signal)
  if (content.truncated) throw new Error('Historical blob exceeded its captured size.')
  const actual = createHash(blob.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${content.bytes.length}\0`).update(content.bytes).digest('hex')
  if (content.bytes.length !== size || actual !== blob) throw new Error('Historical blob identity is unavailable.')
  return { blob, bytes: content.bytes, truncated: false }
}

export async function readRevisionFile(git: GitCheckout, location: WorkspaceGitLocation,
  signal?: AbortSignal): Promise<WorkspaceRevisionFile> {
  const captured = captureLocation(git, location)
  return observe(git, signal, async signal => {
    await exactCommit(git, captured.commit, signal)
    const file = await storedFile(git, captured, REVISION_BYTES, signal)
    if (file.truncated) return freeze({ location: captured, blob: file.blob, text: '', truncated: true,
      notice: 'Historical file exceeds 256 KiB; text preview is unavailable.' })
    const text = file.bytes.includes(0) ? undefined : decodeGit(file.bytes)
    return freeze({ location: captured, blob: file.blob, text: text ?? '', truncated: false,
      ...(text === undefined ? { notice: 'Historical file is binary or non-UTF-8; text preview is unavailable.' } : {}) })
  })
}

/** Git's quote.c C spelling uses octal *bytes*, not JavaScript/JSON escapes. */
function blameFilename(value: string) {
  if (!value.startsWith('"')) return value
  const encoded = Buffer.from(value)
  if (encoded.length < 2 || encoded.at(-1) !== 34) throw new Error('Invalid quoted Git blame filename.')
  const bytes: number[] = []
  const escapes: Record<number, number> = { 97: 7, 98: 8, 116: 9, 110: 10, 118: 11, 102: 12, 114: 13, 92: 92, 34: 34 }
  for (let i = 1; i < encoded.length - 1; i++) {
    const byte = encoded[i]!
    if (byte === 34) throw new Error('Invalid quoted Git blame filename.')
    if (byte !== 92) { bytes.push(byte); continue }
    const escaped = encoded[++i]
    if (escaped === undefined || i >= encoded.length - 1) throw new Error('Incomplete Git blame filename escape.')
    if (escaped >= 48 && escaped <= 55) {
      let octal = escaped - 48
      for (let count = 1; count < 3 && encoded[i + 1]! >= 48 && encoded[i + 1]! <= 55; count++)
        octal = octal * 8 + encoded[++i]! - 48
      if (octal > 255) throw new Error('Invalid Git blame filename byte.')
      bytes.push(octal)
    } else {
      if (escapes[escaped] === undefined) throw new Error('Unsupported Git blame filename escape.')
      bytes.push(escapes[escaped]!)
    }
  }
  const path = decodeGit(Buffer.from(bytes))
  if (path === undefined) throw new Error('Unsupported pathname bytes in Git blame.')
  return path
}

export async function readBlameCapture(git: GitCheckout, path: string, signal?: AbortSignal,
  commit?: string): Promise<WorkspaceBlameCapture> {
  requireGitPath(git.cwd, path)
  if (commit !== undefined) requireOid(commit)
  return observe(git, signal, async signal => {
    const tip = commit !== undefined ? await exactCommit(git, commit, signal) : await localCommit(git, 'HEAD', signal)
    const location = freeze({ commit: tip, path })
    const shallow = await isShallow(git, signal)
    const file = await storedFile(git, location, BLAME_BYTES, signal)
    const limited = shallow ? 'Blame attribution is limited to the available shallow checkout.' : undefined
    const empty = (notice: string): WorkspaceBlameCapture => freeze({ location, lines: freeze([]), notice: notices(notice, limited) })
    if (file.truncated) return empty('Git blame requires a file of at most 2 MiB.')
    const text = file.bytes.includes(0) ? undefined : decodeGit(file.bytes)
    if (text === undefined) return empty('Git blame is unavailable for binary or non-UTF-8 files.')
    if (!text.length) return empty('The file at the captured commit is empty.')
    let lineCount = file.bytes.at(-1) === 10 ? 0 : 1
    for (const byte of file.bytes) if (byte === 10) lineCount++
    const count = Math.min(lineCount, BLAME_LINES)
    const sourceLines = text.split('\n', count)
    const output = await git.run([
      '-c', 'core.quotePath=false', '-c', 'mailmap.file=', '-c', 'mailmap.blob=', '-c', 'blame.showRoot=false',
      'blame', '--line-porcelain', '--no-textconv', '--no-progress', '--ignore-revs-file', '', '--encoding=UTF-8',
      '-L', `1,${count}`, tip, '--', path,
    ], BLAME_BYTES, signal)
    if (output.truncated) return empty('Blame exceeded the 2 MiB output limit; incomplete attribution is unavailable.')
    const porcelain = decodeGit(output.bytes)
    if (porcelain === undefined || !porcelain.endsWith('\n')) throw new Error('Incomplete Git blame capture.')
    const records = porcelain.split('\n')
    records.pop()
    const lines: WorkspaceBlameCapture['lines'] = []
    for (let i = 0; i < records.length;) {
      checkAbort(signal)
      const header = /^([0-9a-f]+) (\d+) (\d+)(?: (\d+))?$/.exec(records[i++]!)
      if (!header || !oidPattern.test(header[1]!) || header[1]!.length !== tip.length)
        throw new Error('Invalid Git blame line header.')
      const original = Number(header[2])
      const line = Number(header[3])
      if (!Number.isSafeInteger(original) || original < 1 || line !== lines.length + 1 || line > count)
        throw new Error('Invalid Git blame line location.')
      let originPath: string | undefined
      let boundary = false
      while (i < records.length && !records[i]!.startsWith('\t')) {
        const metadata = records[i++]!
        if (metadata.startsWith('filename ')) originPath = blameFilename(metadata.slice(9))
        else if (metadata === 'boundary') boundary = true
        // Author identity, email, summary and previous metadata are intentionally not retained.
      }
      const content = records[i++]
      if (originPath === undefined || content === undefined || !content.startsWith('\t') || content.slice(1) !== sourceLines[line - 1])
        throw new Error('Git blame attribution does not match the captured blob.')
      requireGitPath(git.cwd, originPath)
      lines.push(freeze({ line, text: sourceLines[line - 1]!,
        origin: freeze({ commit: header[1]!, path: originPath, line: original }), boundary }))
    }
    if (lines.length !== count) throw new Error('Incomplete Git blame attribution.')
    const notice = notices(lineCount > BLAME_LINES ? 'Blame is limited to the first 2000 lines.' : undefined, limited)
    return freeze({ location, lines: freeze(lines), ...(notice ? { notice } : {}) })
  })
}
