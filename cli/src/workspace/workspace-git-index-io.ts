import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { deflateSync, inflateSync } from 'node:zlib'

import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

const TIMEOUT_MS = 5000
export const GIT_FILE_LIMIT = 2 * 1024 * 1024
export const GIT_INDEX_LIMIT = 16 * 1024 * 1024
export const checkGitIndexCancellation = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error('Git index operation cancelled.')
}
const code = (error: unknown) => (error as NodeJS.ErrnoException).code

export async function gitIndexCommand(root: string, args: string[], options: {
  index?: string; input?: string; max?: number; acceptOne?: boolean; literalPaths?: boolean; signal?: AbortSignal
} = {}): Promise<{ output: Buffer; absent: boolean }> {
  const { index, input, max = 128 * 1024, acceptOne, literalPaths = true, signal } = options
  checkGitIndexCancellation(signal)
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.toUpperCase().startsWith('GIT_')) delete env[key]
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0',
    GIT_LITERAL_PATHSPECS: literalPaths ? '1' : '0', LC_ALL: 'C' })
  if (index !== undefined) env.GIT_INDEX_FILE = index
  return new Promise((resolve, reject) => {
    const child = execFile('git', [
      '--no-pager', '--no-optional-locks', `--git-dir=${join(root, '.git')}`, `--work-tree=${root}`,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never',
      '-c', 'gc.auto=0', ...args,
    ], { cwd: root, env, maxBuffer: max, shell: false, signal, timeout: TIMEOUT_MS, killSignal: 'SIGKILL',
      encoding: 'buffer' }, (error, output, stderr) => {
      if (signal?.aborted) return reject(new Error('Git index operation cancelled.'))
      if (error && !(acceptOne && error.code === 1 && !output.length && !stderr.length)) return reject(new Error(
        error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'Git index observation exceeded the output limit.' :
          error.killed ? 'Git index operation timed out.' : 'Git index plumbing failed or Git is unavailable.',
      ))
      resolve({ output, absent: !!error })
    })
    child.stdin?.on('error', () => { /* Git's exit status reports a failed command. */ })
    child.stdin?.end(input)
  })
}

export const statOrMissing = async (path: string): Promise<BigIntStats | null> => {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (code(error) === 'ENOENT') return null; throw error }
}
export const identity = (s: BigIntStats) => `${s.dev}:${s.ino}`
const generation = (s: BigIntStats) => `${identity(s)}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`
export const fdPath = (handle: FileHandle) => `/proc/self/fd/${handle.fd}`
const readonly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

export async function holdGitDirectory(path: string): Promise<FileHandle> {
  const before = await statOrMissing(path)
  if (!before?.isDirectory()) throw new Error('Git index operations require real directories and refuse symlink traversal.')
  const handle = await open(path, readonly | constants.O_DIRECTORY)
  try {
    if (identity(await handle.stat({ bigint: true })) !== identity(before))
      throw new Error('Git directory changed during open.')
    return handle
  } catch (error) { await handle.close(); throw error }
}

export async function readGitIndexFile(path: string, limit: number) {
  const before = await statOrMissing(path)
  if (!before) return null
  if (!before.isFile() || before.nlink !== 1n)
    throw new Error('Git index operations require regular single-link files and refuse symlinks.')
  if (before.size > BigInt(limit)) throw new Error('Git index capture exceeds the byte limit.')
  const fd = await open(path, readonly)
  try {
    const verify = async () => {
      const current = await statOrMissing(path)
      if (!current || generation(before) !== generation(current) ||
        generation(before) !== generation(await fd.stat({ bigint: true })))
        throw new Error('Git index or worktree file changed during capture.')
    }
    await verify()
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    await verify()
    if (offset !== Number(before.size)) throw new Error('Git index or worktree file changed during capture.')
    return { bytes: bytes.subarray(0, offset), mode: Number(before.mode & 0o777n), generation: generation(before) }
  } finally { await fd.close() }
}

/** Open each path relative to a held parent rather than following mutable ancestor spellings. */
export async function captureGitWorktree(root: FileHandle, path: string, signal?: AbortSignal) {
  const segments = path.split('/')
  const held: { path: string; dir: FileHandle }[] = []
  let parent = root
  try {
    for (const part of segments.slice(0, -1)) {
      checkGitIndexCancellation(signal)
      const path = join(fdPath(parent), part)
      if (!await statOrMissing(path)) return null
      const dir = await holdGitDirectory(path)
      held.push({ path, dir })
      if (await statOrMissing(join(fdPath(dir), '.git'))) throw new Error('Nested Git checkouts are unsupported.')
      parent = dir
    }
    const result = await readGitIndexFile(join(fdPath(parent), segments.at(-1)!), GIT_FILE_LIMIT)
    for (const { path, dir } of held) {
      const current = await statOrMissing(path)
      if (!current?.isDirectory() || identity(current) !== identity(await dir.stat({ bigint: true })))
        throw new Error('Worktree path changed during capture.')
    }
    return result
  } finally { for (const { dir } of held.reverse()) await dir.close() }
}

export async function unlinkGitIndexOwned(path: string, owned: BigIntStats) {
  const current = await statOrMissing(path)
  if (current && identity(current) === identity(owned)) await unlink(path)
}

/** Publish only an inert content-addressed blob; no Git process opens a writable object path. */
export async function publishGitIndexBlob(gitDir: FileHandle, oid: string, bytes: Buffer) {
  const objects = await holdGitDirectory(join(fdPath(gitDir), 'objects'))
  try {
    const prefix = join(fdPath(objects), oid.slice(0, 2))
    try { await mkdir(prefix, { mode: 0o755 }) } catch (error) { if (code(error) !== 'EEXIST') throw error }
    const bucket = await holdGitDirectory(prefix)
    try {
      const encoded = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])
      const target = join(fdPath(bucket), oid.slice(2))
      const pending = join(fdPath(bucket), `openbuff-${randomUUID()}`)
      const handle = await open(pending, 'wx', 0o444)
      const owned = await handle.stat({ bigint: true })
      try {
        await handle.writeFile(deflateSync(encoded))
        await handle.sync()
        try { await link(pending, target) }
        catch (error) {
          if (code(error) !== 'EEXIST') throw error
          const existing = await readGitIndexFile(target, GIT_FILE_LIMIT + 65_536)
          if (!existing || !inflateSync(existing.bytes, { maxOutputLength: GIT_FILE_LIMIT + 32 }).equals(encoded))
            throw new Error('Existing Git blob does not match the preview.')
        }
      } finally {
        try { await unlinkGitIndexOwned(pending, owned) }
        finally { await handle.close() }
      }
    } finally { await bucket.close() }
  } finally { await objects.close() }
}
