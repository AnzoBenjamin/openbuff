import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import type { BigIntStats } from 'node:fs'

const at = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.uid === b.uid
const sameFile = (a: BigIntStats, b?: BigIntStats) => b && same(a, b) && a.mode === b.mode && a.nlink === b.nlink &&
  a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
const unavailable = () => new Error('Private workspace worker observation is unavailable.')

/** Read-only access, scoped to one opened directory (even across a rename). */
export function readWorkerPrivateDirectory<T>(directory: string, read: (source: {
  identity: { path: string; dev: string; ino: string }
  document(name: string, maxBytes: number): string | undefined
}) => T): T | undefined {
  const uid = process.geteuid?.()
  if (process.platform !== 'linux' || uid === undefined || !isAbsolute(directory) || resolve(directory) !== directory) throw unavailable()
  const before = at(directory)
  if (!before) return undefined
  const privateDir = (entry: BigIntStats | undefined): entry is BigIntStats =>
    !!entry?.isDirectory() && entry.uid === BigInt(uid) && (entry.mode & 0o7077n) === 0n
  if (!privateDir(before) || realpathSync(directory) !== directory) throw unavailable()
  const parent = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const checkDirectory = () => {
      const current = at(directory)
      const opened = fstatSync(parent, { bigint: true })
      if (!privateDir(current) || !privateDir(opened) || !same(before, current) || !same(before, opened) ||
          realpathSync(directory) !== directory || realpathSync(`/proc/self/fd/${parent}`) !== directory) throw unavailable()
    }
    checkDirectory()
    const result = read({
      identity: { path: directory, dev: String(before.dev), ino: String(before.ino) },
      document(name, maxBytes) {
        if (!/^[a-z-]+\.json$/.test(name)) throw unavailable()
        checkDirectory()
        const path = join(`/proc/self/fd/${parent}`, name)
        const entry = at(path)
        if (!entry) return undefined
        if (!entry.isFile() || entry.uid !== BigInt(uid) || entry.nlink !== 1n || (entry.mode & 0o7777n) !== 0o600n ||
            entry.size > BigInt(maxBytes)) throw unavailable()
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          if (!sameFile(entry, fstatSync(fd, { bigint: true }))) throw unavailable()
          const bytes = Buffer.alloc(Number(entry.size))
          for (let offset = 0; offset < bytes.length;) {
            const count = readSync(fd, bytes, offset, bytes.length - offset, null)
            if (!count) throw unavailable()
            offset += count
          }
          if (!sameFile(entry, fstatSync(fd, { bigint: true })) || !sameFile(entry, at(path))) throw unavailable()
          checkDirectory()
          return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
        } finally { closeSync(fd) }
      },
    })
    checkDirectory()
    return result
  } finally { closeSync(parent) }
}
