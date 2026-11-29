import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
  type BigIntStats,
} from 'node:fs'

const prefix = 'openbuff-acp-listener-v1\n'
const idle = `${prefix}idle\n`
const privateFlags = constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false })
}

function sameFile(a: BigIntStats, b?: BigIntStats): boolean {
  return b !== undefined && a.dev === b.dev && a.ino === b.ino
}

function identity(socket: BigIntStats): string {
  return `${socket.dev}:${socket.ino}:${socket.ctimeNs}`
}

function writeRecord(fd: number, data: string): void {
  const bytes = Buffer.from(data)
  ftruncateSync(fd, 0)
  if (writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length)
    throw new Error('Incomplete served socket lease record.')
  fsyncSync(fd)
}

function openInitializedLinuxLock(path: string): { fd: number; held: boolean } {
  try {
    return { fd: openSync(path, privateFlags), held: false }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Publish a complete marker with no clobber. A competing opener sees the
  // same inode, never a blank record being mistaken for a legacy lock.
  const nonce = randomUUID()
  const staged = `${path}.init-${nonce}`
  const fd = openSync(staged, privateFlags | constants.O_CREAT | constants.O_EXCL, 0o600)
  let published = false
  try {
    writeRecord(fd, `${prefix}initializing ${nonce}\n`)
    // Hold this inode before publishing it. A contender cannot complete the
    // staging unlink while a live publisher is still finalizing the lease.
    acquireLinuxLock(fd)
    try {
      linkSync(staged, path)
      published = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  } finally {
    try {
      unlinkSync(staged)
    } catch (error) {
      published = false
      throw error
    } finally {
      if (!published) closeSync(fd)
    }
  }
  return published ? { fd, held: true } : { fd: openSync(path, privateFlags), held: false }
}

function acquireLinuxLock(fd: number): void {
  // util-linux flock uses the same open file description as our inherited
  // fd. The kernel releases it when WE close the fd or die, not when the
  // bounded helper exits. No project PATH, command, or environment is used.
  const result = spawnSync('/usr/bin/flock', ['-xn', '-E', '75', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', fd],
    env: {},
    timeout: 2_000,
    killSignal: 'SIGKILL',
  })
  if (result.status === 75) throw new Error('Another server owns this socket.')
  if (result.status !== 0)
    throw new Error('Unable to acquire the Linux served socket lease; /usr/bin/flock is required.',
      { cause: result.error })
}

function checkPrivateLock(path: string, fd: number, uid: bigint, allowInitAlias = false): BigIntStats {
  const held = fstatSync(fd, { bigint: true })
  if (!held.isFile() || (held.nlink !== 1n && !(allowInitAlias && held.nlink === 2n)) || held.uid !== uid ||
      (held.mode & 0o077n) !== 0n || !sameFile(held, stat(path)))
    throw new Error('Served socket lock is not a stable owner-private file.')
  return held
}

function previousIdentity(lockPath: string, fd: number, held: BigIntStats): string | undefined {
  if (held.size <= 0n || held.size > 256n)
    throw new Error('Existing served socket lock has no verified ownership record.')
  const buffer = Buffer.alloc(Number(held.size))
  if (readSync(fd, buffer, 0, buffer.length, 0) !== buffer.length)
    throw new Error('Existing served socket lock record is incomplete.')
  const marker = buffer.toString('utf8')
  const initializing = /^openbuff-acp-listener-v1\ninitializing ([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\n$/.exec(marker)
  if (initializing) {
    if (held.nlink === 2n) {
      const staged = `${lockPath}.init-${initializing[1]}`
      if (!sameFile(held, stat(staged)))
        throw new Error('Existing served socket lock has an unverified alias.')
      unlinkSync(staged)
    }
    return undefined
  }
  if (held.nlink !== 1n)
    throw new Error('Existing served socket lock has an unverified alias.')
  if (marker === idle) return undefined
  const bound = /^openbuff-acp-listener-v1\nsocket (\d+:\d+:-?\d+)\n$/.exec(marker)
  if (!bound) throw new Error('Existing served socket lock has no verified ownership record.')
  return bound[1]
}

/** Cooperating listener lifetime. Never use a dead PID or arbitrary socket as stale proof. */
export function acquireServeSocketLease(socketPath: string) {
  const lockPath = `${socketPath}.lock`
  const kernelLock = process.platform === 'linux'
  const uid = BigInt(process.geteuid!())
  const { fd, held } = kernelLock
    ? openInitializedLinuxLock(lockPath)
    : { fd: openSync(lockPath, 'wx', 0o600), held: false }
  let current: BigIntStats
  let previous: string | undefined
  try {
    current = checkPrivateLock(lockPath, fd, uid, kernelLock)
    if (kernelLock) {
      if (!held) acquireLinuxLock(fd)
      current = checkPrivateLock(lockPath, fd, uid, true)
      previous = previousIdentity(lockPath, fd, current)
      current = checkPrivateLock(lockPath, fd, uid)
    }
  } catch (error) {
    closeSync(fd)
    throw error
  }
  let bound: string | undefined
  let closed = false
  const isOwnedSocket = (candidate?: BigIntStats): candidate is BigIntStats =>
    !!candidate?.isSocket() && candidate.uid === uid
  return {
    prepareBind() {
      checkPrivateLock(lockPath, fd, uid)
      const old = stat(socketPath)
      if (old && (!isOwnedSocket(old) || identity(old) !== previous)) {
        throw new Error(!old.isSocket()
          ? `Refusing to serve: path exists and is not a socket: ${socketPath}`
          : `Refusing to serve: existing socket has no verified ownership: ${socketPath}`)
      }
      // Invalidate the previous binding before potentially creating a new
      // inode. Crashes before the new record commits fail closed.
      if (kernelLock) writeRecord(fd, idle)
      if (old) {
        const confirmed = stat(socketPath)
        if (!isOwnedSocket(confirmed) || identity(confirmed) !== identity(old))
          throw new Error('Existing socket ownership changed before rebind.')
        unlinkSync(socketPath)
      }
    },
    recordBoundSocket() {
      checkPrivateLock(lockPath, fd, uid)
      const socket = stat(socketPath)
      if (!isOwnedSocket(socket) || (socket.mode & 0o777n) !== 0o600n)
        throw new Error('Bound socket is not private to the current user.')
      bound = identity(socket)
      if (kernelLock) writeRecord(fd, `${prefix}socket ${bound}\n`)
    },
    close() {
      if (closed) return
      closed = true
      try {
        const socket = stat(socketPath)
        if (bound && isOwnedSocket(socket) && identity(socket) === bound)
          unlinkSync(socketPath)
        // Never unlink the kernel lock inode: another opener could otherwise
        // lock an unrelated replacement while this descriptor still exists.
        if (!kernelLock && sameFile(current, stat(lockPath))) unlinkSync(lockPath)
      } finally {
        closeSync(fd)
      }
    },
  }
}
