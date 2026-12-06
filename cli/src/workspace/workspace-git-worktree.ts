import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readlink, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { createWindowsWorkspaceReader } from './workspace-files-windows'
import { checkAbort, PREVIEW_BYTES, requireGitPath, stale } from './workspace-git-observe'

import type { WorkspaceReadHandle, WorkspaceReadStat } from './workspace-files-windows'
import type { BigIntStats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'

const MAX_FILE_BYTES = 16 * 1024 * 1024
export const WORKTREE_CAPTURE_BYTES = 64 * 1024 * 1024
export type WorkspaceGitWorktreeBasis =
  | { readonly kind: 'file' | 'symlink'; readonly mode: string; readonly sha256: string; readonly generation: string }
  | { readonly kind: 'missing' | 'unavailable' }

const generation = (s: WorkspaceReadStat) => `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

type ObserveOptions = {
  capture?: boolean | 'full'
  rejectSymlink?: boolean
  budget?: { remaining: number }
  objectFormat?: 'sha1' | 'sha256'
  combined?: boolean
  rejectNestedCheckout?: boolean
}
interface ObservedWorktree {
  basis: WorkspaceGitWorktreeBasis
  bytes?: Buffer
  truncated?: boolean
  oid?: string
}

const blobHash = (format: ObserveOptions['objectFormat'], length: number) =>
  format && createHash(format).update(`blob ${length}\0`)

/** Git only reads a symlink leaf's link text; it must not read through an ancestor. */
async function inspect(cwd: string, path: string, { combined, rejectNestedCheckout }: ObserveOptions): Promise<BigIntStats | undefined> {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const absolute = resolve(cwd, ...parts.slice(0, i))
    const s = await lstat(absolute, { bigint: true }).catch(error => { if (!missing(error)) throw error })
    if (!s) return undefined
    if (i < parts.length) {
      if (combined && s.isFile()) return undefined
      if (!s.isDirectory() || await realpath(absolute) !== absolute)
        throw new Error('Symlink traversal is refused in Git previews.')
      if (rejectNestedCheckout && await lstat(join(absolute, '.git')).catch(error => { if (!missing(error)) throw error }))
        throw new Error('Nested checkouts are unsupported in Combined Changes.')
    } else {
      if (combined && s.isDirectory()) return undefined
      if (!s.isSymbolicLink() && (!s.isFile() || s.nlink !== 1n))
        throw new Error('Git previews require regular single-link files; submodule previews are unsupported.')
      return s
    }
  }
  return undefined
}

async function hashFile(file: WorkspaceReadHandle, before: WorkspaceReadStat, signal: AbortSignal | undefined,
  options: ObserveOptions, verify: () => Promise<void>,
): Promise<ObservedWorktree> {
  if (before.size > MAX_FILE_BYTES) throw new Error('File exceeded the 16 MiB exact Git observation limit.')
  const length = Number(before.size)
  if (options.budget && length > options.budget.remaining)
    throw new Error('Workspace files exceeded the exact Git observation budget.')
  if (options.budget) options.budget.remaining -= length
  await verify()
  const identity = generation(before)
  const hash = createHash('sha256')
  const objectId = blobHash(options.objectFormat, length)
  const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, length))
  const prefix = options.capture ? Buffer.allocUnsafe(options.capture === 'full' ? length : Math.min(PREVIEW_BYTES, length)) : undefined
  for (let offset = 0; offset < length;) {
    checkAbort(signal)
    const { bytesRead } = await file.read(scratch, 0, Math.min(scratch.length, length - offset), offset)
    if (!bytesRead) throw stale()
    const chunk = scratch.subarray(0, bytesRead)
    hash.update(chunk)
    objectId?.update(chunk)
    if (prefix && offset < prefix.length) scratch.copy(prefix, offset, 0, Math.min(bytesRead, prefix.length - offset))
    offset += bytesRead
  }
  if (generation(await file.stat({ bigint: true })) !== identity) throw stale()
  await verify()
  return {
    basis: { kind: 'file', mode: process.platform !== 'win32' && before.mode & 0o100n ? '100755' : '100644',
      sha256: hash.digest('hex'), generation: identity },
    ...(prefix ? { bytes: prefix, truncated: length > prefix.length } : {}),
    ...(objectId ? { oid: objectId.digest('hex') } : {}),
  }
}

// On Linux, anchor each open to its held parent; never follow a replaced
// ancestor when performing our own file body I/O.
async function withParent<T>(cwd: string, path: string, verify: () => Promise<void>,
  read: (leaf: string, verifyParent: () => Promise<void>) => Promise<T>) {
  if (process.platform !== 'linux') return read(resolve(cwd, path), verify)
  if (!constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK)
    throw new Error('Safe nofollow Git previews are unavailable on this platform.')
  const held: FileHandle[] = []
  const fdPath = (fd: FileHandle) => `/proc/self/fd/${fd.fd}`
  const dirs = path.split('/')
  const name = dirs.pop()!
  try {
    let parent = await open(cwd, readFlags | constants.O_DIRECTORY)
    held.push(parent)
    for (const part of dirs) {
      parent = await open(join(fdPath(parent), part), readFlags | constants.O_DIRECTORY)
      held.push(parent)
    }
    const expected = resolve(cwd, ...dirs)
    const verifyParent = async () => {
      if (await realpath(fdPath(parent)) !== expected) throw stale()
      await verify()
    }
    await verifyParent()
    return await read(join(fdPath(parent), name), verifyParent)
  } finally {
    for (const dir of held.reverse()) await dir.close()
  }
}

export async function observeWorktree(cwd: string, path: string, signal?: AbortSignal,
  options: ObserveOptions = {},
): Promise<ObservedWorktree> {
  checkAbort(signal)
  requireGitPath(cwd, path)
  const before = await inspect(cwd, path, options)
  if (!before) return { basis: { kind: 'missing' } }
  const identity = generation(before)
  const assertUnchanged = async () => {
    checkAbort(signal)
    const after = await inspect(cwd, path, options)
    if (!after || generation(after) !== identity) throw stale()
  }
  if (before.isSymbolicLink()) {
    if (options.rejectSymlink) throw new Error('Symlink file previews are refused.')
    return withParent(cwd, path, assertUnchanged, async (leaf, verify) => {
      const bytes = await readlink(leaf, { encoding: 'buffer' })
      await verify()
      const oid = blobHash(options.objectFormat, bytes.length)?.update(bytes).digest('hex')
      return { basis: { kind: 'symlink', mode: '120000', sha256: createHash('sha256').update(bytes).digest('hex'), generation: identity },
        ...(options.capture ? { bytes } : {}), ...(oid ? { oid } : {}),
      }
    })
  }
  if (process.platform === 'win32') {
    const read = createWindowsWorkspaceReader(cwd)
    return read(path, false, signal, (held, verify) => hashFile(held.handle, held.stat, signal, options, async () => {
      await verify()
      await assertUnchanged()
    }))
  }
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK)
    throw new Error('Safe nofollow Git previews are unavailable on this platform.')
  return withParent(cwd, path, assertUnchanged, async (leaf, verify) => {
    // O_NONBLOCK prevents a concurrently replaced FIFO from blocking the observer.
    const file = await open(leaf, readFlags)
    try {
      if (generation(await file.stat({ bigint: true })) !== identity) throw stale()
      return await hashFile(file, before, signal, options, verify)
    } finally { await file.close() }
  })
}
