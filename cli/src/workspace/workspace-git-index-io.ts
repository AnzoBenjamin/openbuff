import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, renameSync, unlinkSync } from 'node:fs'
import { link, lstat, mkdir, open, realpath } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { deflateSync, inflateSync } from 'node:zlib'

import { getGitCliEnvironment } from '../utils/env'

import { fdPath, gitCanonicalDirectoryPath, gitDirectoryDescriptor, gitWindowsDirectory, holdGitDirectory, verifyGitDirectory } from './workspace-git-directory'
import { macGitRelativeIO } from './workspace-git-macos'
import { requireGitPath } from './workspace-git-observe'
import { holdWindowsGitPath } from './workspace-git-windows'

import type { BigIntStats } from 'node:fs'
import type { GitHeldDirectory } from './workspace-git-directory'
import type { WorkspaceReadStat } from './workspace-files-windows'

export { fdPath, gitChildDirectoryPath, holdGitDirectory, verifyGitDirectory } from './workspace-git-directory'
export type { GitHeldDirectory } from './workspace-git-directory'

const TIMEOUT_MS = 5000
export const GIT_FILE_LIMIT = 2 * 1024 * 1024
export const GIT_INDEX_LIMIT = 16 * 1024 * 1024
export const gitNullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null'
export const checkGitIndexCancellation = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error('Git index operation cancelled.')
}
const code = (error: unknown) => (error as NodeJS.ErrnoException).code

async function windowsGitExecutable(root: string, hostPath: string | undefined): Promise<string> {
  const outside = (path: string) => {
    const fromRoot = relative(root, path)
    return isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith(`..${sep}`)
  }
  // Invoke an explicit application, avoiding Windows' current-directory search.
  for (const entry of (hostPath ?? '').split(delimiter)) {
    const directory = entry.replace(/^"([^"]*)"$/, '$1')
    if (!/^[a-z]:[\\/]/i.test(directory)) continue
    const candidate = join(directory, 'git.exe')
    if (!outside(candidate)) continue
    try {
      const executable = await realpath(candidate)
      if (/^[a-z]:[\\/].*\.exe$/i.test(executable) && outside(executable) && (await statOrMissing(executable))?.isFile())
        return executable
    } catch (error) { if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(code(error) ?? '')) throw error }
  }
  throw new Error('No trusted Git executable was found outside the checkout.')
}

export async function gitIndexCommand(root: string, args: string[], options: {
  index?: string; gitDir?: string; input?: string; max?: number; acceptOne?: boolean; literalPaths?: boolean; signal?: AbortSignal
} = {}): Promise<{ output: Buffer; absent: boolean }> {
  const { index, gitDir = join(root, '.git'), input, max = 128 * 1024, acceptOne, literalPaths = true, signal } = options
  checkGitIndexCancellation(signal)
  const env: NodeJS.ProcessEnv = { ...getGitCliEnvironment().childEnv }
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0',
    GIT_LITERAL_PATHSPECS: literalPaths ? '1' : '0', LC_ALL: 'C' })
  if (index !== undefined) env.GIT_INDEX_FILE = index
  const executable = process.platform === 'win32' ? await windowsGitExecutable(root, env.PATH) : 'git'
  checkGitIndexCancellation(signal)
  return new Promise((resolve, reject) => {
    const child = execFile(executable, [
      '--no-pager', '--no-optional-locks', `--git-dir=${gitDir}`, `--work-tree=${root}`,
      '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${gitNullDevice}`, '-c', 'protocol.allow=never',
      '-c', 'gc.auto=0', ...args,
    ], { cwd: root, env, maxBuffer: max, shell: false, signal, timeout: TIMEOUT_MS, killSignal: 'SIGKILL',
      encoding: 'buffer', windowsHide: true }, (error, output, stderr) => {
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
export const identity = (s: Pick<BigIntStats, 'dev' | 'ino'>) => `${s.dev}:${s.ino}`
const generation = (s: WorkspaceReadStat) => `${identity(s)}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`
const readonly = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const fileChanged = () => new Error('Git index or worktree file changed during capture.')
const regularFile = () => new Error('Git index operations require regular single-link files and refuse symlinks and reparse points.')

async function captureIndexFile(path: string, limit: number, signal?: AbortSignal, worktree = false, parent?: GitHeldDirectory) {
  checkGitIndexCancellation(signal)
  if (process.platform === 'win32') {
    // Open each component without reparse traversal. Body reads use the native
    // handle; Node's path stats are only for its existing mode/generation API.
    const held = await holdWindowsGitPath(path, false).catch(error => {
      if (code(error) === 'ENOENT') return null
      throw error
    })
    if (!held) return null
    try {
      const native = held.stat()
      const before = await lstat(held.canonical, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size !== native.size) throw regularFile()
      if (native.size > BigInt(limit)) throw new Error('Git index capture exceeds the byte limit.')
      const bytes = Buffer.alloc(Number(native.size))
      let offset = 0
      while (offset < bytes.length) {
        checkGitIndexCancellation(signal)
        const count = held.read(bytes.subarray(offset, offset + 256 * 1024), offset)
        if (!count) throw fileChanged()
        offset += count
        if (offset < bytes.length) await yieldToHost()
      }
      const after = await lstat(held.canonical, { bigint: true })
      held.verify()
      if (generation(before) !== generation(after) || generation(native) !== generation(held.stat())) throw fileChanged()
      checkGitIndexCancellation(signal)
      return { bytes, mode: Number(before.mode & 0o777n), generation: generation(worktree ? native : before) }
    } finally { held.close() }
  }
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw new Error('Safe Git file capture is unavailable on this platform.')
  const before = await statOrMissing(path)
  if (!before) return null
  if (!before.isFile() || before.nlink !== 1n) throw regularFile()
  if (before.size > BigInt(limit)) throw new Error('Git index capture exceeds the byte limit.')
  const fd = process.platform === 'darwin' && parent
    ? macGitRelativeIO().readHandle(gitDirectoryDescriptor(parent), basename(path))
    : await open(path, readonly)
  try {
    const verify = async () => {
      const current = await statOrMissing(path)
      if (!current || generation(before) !== generation(current) ||
        generation(before) !== generation(await fd.stat({ bigint: true }))) throw fileChanged()
    }
    await verify()
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let offset = 0
    while (offset < bytes.length) {
      checkGitIndexCancellation(signal)
      const { bytesRead } = await fd.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    await verify()
    checkGitIndexCancellation(signal)
    if (offset !== Number(before.size)) throw fileChanged()
    return { bytes: bytes.subarray(0, offset), mode: Number(before.mode & 0o777n), generation: generation(before) }
  } finally { await fd.close() }
}

export const readGitIndexFile = (path: string, limit: number) => captureIndexFile(path, limit)

/** Descriptor-relative on Linux; checked directory pins on the portable paths. */
export async function captureGitWorktree(root: GitHeldDirectory, path: string, signal?: AbortSignal) {
  checkGitIndexCancellation(signal)
  requireGitPath(gitCanonicalDirectoryPath(root), path)
  const segments = path.split('/')
  const held: GitHeldDirectory[] = [root]
  let parent = root
  const verify = async () => {
    for (const dir of held) await verifyGitDirectory(dir)
    checkGitIndexCancellation(signal)
  }
  try {
    for (const part of segments.slice(0, -1)) {
      await verifyGitDirectory(parent)
      checkGitIndexCancellation(signal)
      const dir = await holdGitDirectory(join(fdPath(parent), part)).catch(error => {
        if (code(error) === 'ENOENT') return null
        throw error
      })
      if (!dir) { await verify(); return null }
      held.push(dir)
      if (await statOrMissing(join(fdPath(dir), '.git'))) throw new Error('Nested Git checkouts are unsupported.')
      parent = dir
    }
    await verify()
    const result = await captureIndexFile(join(fdPath(parent), segments.at(-1)!), GIT_FILE_LIMIT, signal, true, parent)
    await verify()
    return result
  } finally {
    let failure: unknown
    for (const dir of held.slice(1).reverse()) {
      try { await dir.close() } catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
}

const isOwned = (candidate: BigIntStats | undefined, owned: BigIntStats) =>
  candidate?.isFile() && owned.isFile() && owned.ino !== 0n && identity(candidate) === identity(owned)

function localStat(path: string, directory?: GitHeldDirectory) {
  if (directory && process.platform === 'darwin') {
    try { return macGitRelativeIO().stat(gitDirectoryDescriptor(directory), basename(path)) }
    catch (error) { if (code(error) === 'ENOENT') return undefined; throw error }
  }
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}

/** Cleanup is conditional on a fresh identity check. It does not make a claim
 * about leaf-name exchanges by non-cooperating writers between syscalls. */
export async function unlinkGitIndexOwned(path: string, owned: BigIntStats, directory?: GitHeldDirectory) {
  if (directory) {
    if (dirname(path) !== fdPath(directory)) throw new Error('Git cleanup path is outside the held directory.')
    if (process.platform !== 'linux' && process.platform !== 'darwin') await verifyGitDirectory(directory)
  } else if (process.platform === 'win32') {
    const held = await holdGitDirectory(dirname(path))
    try { return await unlinkGitIndexOwned(join(fdPath(held), basename(path)), owned, held) }
    finally { await held.close() }
  }
  let current: BigIntStats | undefined
  try { current = localStat(path, directory) }
  catch (error) { if (code(error) === 'ELOOP') return; throw error }
  if (!isOwned(current, owned)) return
  if (directory && process.platform === 'darwin') macGitRelativeIO().unlink(gitDirectoryDescriptor(directory), basename(path))
  else unlinkSync(path)
}

/** Install an already-prepared index only from the caller's exclusively acquired
 * lock. The synchronous consent check runs after the awaited directory check. */
export async function publishGitIndexLock(directory: GitHeldDirectory, owned: BigIntStats, check: () => void) {
  await verifyGitDirectory(directory)
  if (process.platform === 'win32') {
    gitWindowsDirectory(directory).renameOwnedFile('index.lock', 'index', owned, { replaceIndex: true, check })
    return
  }
  check()
  const lock = join(fdPath(directory), 'index.lock')
  const index = join(fdPath(directory), 'index')
  const current = localStat(lock, directory)
  if (!isOwned(current, owned) || current?.nlink !== 1n) throw new Error('Ownership of the Git index lock was lost.')
  const previous = localStat(index, directory)
  if (previous && (!previous.isFile() || previous.nlink !== 1n)) throw regularFile()
  if (process.platform === 'darwin') macGitRelativeIO().rename(gitDirectoryDescriptor(directory), 'index.lock', 'index')
  else renameSync(lock, index)
}

/** Publish only an inert content-addressed blob; no Git process opens a writable object path. */
export async function publishGitIndexBlob(gitDir: GitHeldDirectory, oid: string, bytes: Buffer, signal?: AbortSignal) {
  checkGitIndexCancellation(signal)
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(oid) || bytes.length > GIT_FILE_LIMIT)
    throw new Error('Invalid Git blob object or size.')
  const encoded = Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])
  if (createHash(oid.length === 40 ? 'sha1' : 'sha256').update(encoded).digest('hex') !== oid)
    throw new Error('Git blob bytes do not match their object ID.')
  await verifyGitDirectory(gitDir)
  const objects = await holdGitDirectory(join(fdPath(gitDir), 'objects'))
  try {
    const first = oid.slice(0, 2), rest = oid.slice(2)
    const prefix = join(fdPath(objects), first)
    await verifyGitDirectory(objects)
    checkGitIndexCancellation(signal)
    try {
      if (process.platform === 'darwin') macGitRelativeIO().mkdir(gitDirectoryDescriptor(objects), first, 0o755)
      else await mkdir(prefix, { mode: 0o755 })
    } catch (error) { if (code(error) !== 'EEXIST') throw error }
    const bucket = await holdGitDirectory(prefix)
    try {
      const verify = async () => {
        for (const dir of [gitDir, objects, bucket]) await verifyGitDirectory(dir)
        checkGitIndexCancellation(signal)
      }
      const target = join(fdPath(bucket), rest)
      const temp = `openbuff-${randomUUID()}`
      const pending = join(fdPath(bucket), temp)
      await verify()
      const handle = await open(pending, 'wx', process.platform === 'win32' ? 0o600 : 0o444)
      try {
        const owned = await handle.stat({ bigint: true })
        try {
          await verify()
          // The portable create uses the canonical spelling; prove the new
          // file also resolves from the held bucket before writing any bytes.
          const created = localStat(pending, bucket)
          if (!isOwned(created, owned) || created?.nlink !== 1n) throw fileChanged()
          await handle.writeFile(deflateSync(encoded))
          await handle.sync()
          const written = await handle.stat({ bigint: true })
          // A Windows data handle may deny namespace operations on its file.
          // Keep the exclusive, randomly named entry and recheck its identity.
          if (process.platform === 'win32') await handle.close()
          await verify()
          const current = localStat(pending, bucket)
          if (!current || !isOwned(current, owned) || current.nlink !== 1n || current.size !== written.size ||
              (process.platform !== 'win32' && generation(current) !== generation(written))) throw fileChanged()
          try {
            if (process.platform === 'win32') {
              gitWindowsDirectory(bucket).renameOwnedFile(temp, rest, owned, {
                size: written.size, check: () => checkGitIndexCancellation(signal),
              })
            } else if (process.platform === 'darwin') macGitRelativeIO().link(gitDirectoryDescriptor(bucket), temp, rest)
            else await link(pending, target)
          } catch (error) {
            if (code(error) !== 'EEXIST') throw error
            const existing = await captureIndexFile(target, GIT_FILE_LIMIT + 65_536, signal, false, bucket)
            if (!existing || !inflateSync(existing.bytes, { maxOutputLength: GIT_FILE_LIMIT + 32 }).equals(encoded))
              throw new Error('Existing Git blob does not match the preview.')
          }
          await verify()
        } finally {
          if (process.platform === 'win32') await handle.close()
          await unlinkGitIndexOwned(pending, owned, bucket)
        }
      } finally { await handle.close() }
    } finally { await bucket.close() }
  } finally { await objects.close() }
}
