import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

const at = (path: string) =>
  lstatSync(path, { bigint: true, throwIfNoEntry: false })
const sameIdentity = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.uid === b.uid
const sameFile = (a?: BigIntStats, b?: BigIntStats): boolean =>
  !a || !b
    ? a === b
    : sameIdentity(a, b) &&
      a.ctimeNs === b.ctimeNs &&
      a.mtimeNs === b.mtimeNs &&
      a.mode === b.mode &&
      a.size === b.size &&
      a.nlink === b.nlink

/** Linux lifetime writer fence. The inode is never unlinked when releasing the kernel lock. */
export function holdPrivateStateWriter(lockPath: string, label: string) {
  const unavailable = () => new Error(`${label} is unavailable.`)
  const parent = dirname(lockPath)
  const uid = process.geteuid?.()
  if (process.platform !== 'linux' || uid === undefined || !isAbsolute(lockPath) || resolve(lockPath) !== lockPath)
    throw unavailable()
  const directory = at(parent)
  if (!directory?.isDirectory() || directory.uid !== BigInt(uid) || directory.mode & 0o077n || realpathSync(parent) !== parent)
    throw unavailable()
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NONBLOCK | constants.O_NOFOLLOW, 0o600)
  let closed = false
  const assertHeld = () => {
    if (closed) throw unavailable()
    const current = at(parent)
    const entry = at(lockPath)
    const held = fstatSync(fd, { bigint: true })
    if (!current?.isDirectory() || !sameIdentity(current, directory) || current.mode & 0o077n || realpathSync(parent) !== parent ||
      !held.isFile() || held.uid !== BigInt(uid) || held.nlink !== 1n || (held.mode & 0o7777n) !== 0o600n ||
      !sameFile(entry, held)) throw unavailable()
  }
  try {
    assertHeld()
    // Like the served socket lease, the helper and this process share one open file description.
    // The kernel releases it on close/crash; no PID-based recovery is used.
    const result = spawnSync('/usr/bin/flock', ['-xn', '-E', '75', '3'], {
      stdio: ['ignore', 'ignore', 'ignore', fd], env: {}, timeout: 2_000, killSignal: 'SIGKILL',
    })
    if (result.status === 75) throw new Error(`${label} already has an owner.`)
    if (result.status !== 0) throw unavailable()
    assertHeld()
    return { assertHeld, close() { if (!closed) { closed = true; closeSync(fd) } } }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

/** A bounded, canonical document. The caller must hold the path's exclusive lifetime lease. */
export function openPrivateStateFile<T>(
  filePath: string,
  options: {
    parse(input: unknown): T
    initial: T
    maxBytes: number
    unavailable: string
  },
): { read(): T; replace(value: T): 'ok' | 'full' } {
  const error = () => new Error(options.unavailable)
  try {
    if (
      !isAbsolute(filePath) ||
      resolve(filePath) !== filePath ||
      typeof process.geteuid !== 'function'
    )
      throw error()
    const owner = BigInt(process.geteuid())
    const parent = dirname(filePath)
    const directory = at(parent)
    if (
      !directory?.isDirectory() ||
      directory.uid !== owner ||
      directory.mode & 0o077n ||
      realpathSync(parent) !== parent
    )
      throw error()
    const guardDirectory = () => {
      const current = at(parent)
      if (
        !current?.isDirectory() ||
        !sameIdentity(directory, current) ||
        current.mode & 0o077n ||
        realpathSync(parent) !== parent
      )
        throw error()
    }
    const safe = (stat: BigIntStats) =>
      stat.isFile() &&
      stat.uid === owner &&
      (stat.mode & 0o7777n) === 0o600n &&
      stat.nlink === 1n &&
      stat.size <= BigInt(options.maxBytes)
    let observed = at(filePath)
    let value = options.parse(options.initial)
    let invalid = false
    const guard = () => {
      if (invalid) throw error()
      try {
        guardDirectory()
        const current = at(filePath)
        if ((current && !safe(current)) || !sameFile(observed, current))
          throw error()
      } catch {
        invalid = true
        throw error()
      }
    }
    if (observed) {
      guard()
      const fd = openSync(
        filePath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      )
      try {
        if (!sameFile(observed, fstatSync(fd, { bigint: true }))) throw error()
        const bytes = Buffer.alloc(Number(observed.size))
        let offset = 0
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, null)
          if (!count) throw error()
          offset += count
        }
        if (!sameFile(observed, fstatSync(fd, { bigint: true }))) throw error()
        guard()
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        value = options.parse(JSON.parse(text))
        if (JSON.stringify(value) !== text) throw error()
      } finally {
        closeSync(fd)
      }
    }
    return {
      read() {
        guard()
        return structuredClone(value)
      },
      replace(input) {
        guard()
        const next = options.parse(input)
        const text = JSON.stringify(next)
        if (Buffer.byteLength(text) > options.maxBytes) return 'full'
        if (text === JSON.stringify(value)) return 'ok'
        const temp = join(parent, `.${randomUUID()}.openbuff-state.tmp`)
        let created = false
        try {
          const fd = openSync(
            temp,
            constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW,
            0o600,
          )
          created = true
          try {
            fchmodSync(fd, 0o600)
            writeFileSync(fd, text)
            fsyncSync(fd)
          } finally {
            closeSync(fd)
          }
          const expected = at(temp)
          if (!expected || !safe(expected)) throw error()
          const parentFd = openSync(
            parent,
            constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
          )
          try {
            if (!sameIdentity(directory, fstatSync(parentFd, { bigint: true })))
              throw error()
            guard()
            renameSync(temp, filePath)
            created = false
            const committed = at(filePath)
            if (
              !committed ||
              !safe(committed) ||
              !sameIdentity(expected, committed)
            )
              throw error()
            fsyncSync(parentFd)
            guardDirectory()
            if (!sameFile(committed, at(filePath))) throw error()
            observed = committed
          } finally {
            closeSync(parentFd)
          }
          value = next
          return 'ok'
        } catch {
          invalid = true
          throw error()
        } finally {
          if (created) {
            try {
              guardDirectory()
              unlinkSync(temp)
            } catch {
              /* Never remove through a replaced directory. */
            }
          }
        }
      },
    }
  } catch {
    throw error()
  }
}
