import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const MAX_SETTINGS_BYTES = 1024 * 1024
const changed = () =>
  new Error('Settings changed on disk. Reload and review again.')
const noFollow = fs.constants.O_NOFOLLOW ?? 0
const nonBlock = fs.constants.O_NONBLOCK ?? 0

type Identity = Pick<fs.BigIntStats, 'dev' | 'ino'>
type SettingsDirectory = { physicalPath: string; stat: Identity }
export type SettingsFile = {
  filename: string
  directory?: SettingsDirectory
  file?: fs.BigIntStats
  raw: string
  values: Record<string, unknown>
}

const identityMatches = (a: Identity, b: Identity) =>
  a.dev === b.dev && a.ino === b.ino
const directoryMatches = (a?: SettingsDirectory, b?: SettingsDirectory) =>
  !a || !b
    ? a === b
    : a.physicalPath === b.physicalPath && identityMatches(a.stat, b.stat)
const fileMatches = (a?: fs.BigIntStats, b?: fs.BigIntStats) =>
  !a || !b
    ? a === b
    : identityMatches(a, b) &&
      a.ctimeNs === b.ctimeNs &&
      a.mtimeNs === b.mtimeNs &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.nlink === b.nlink
const lstat = (filename: string) =>
  fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false })

function readDirectory(directory: string): SettingsDirectory | undefined {
  const stat = lstat(directory)
  if (!stat) return undefined
  if (!stat.isDirectory())
    throw new Error('Settings directory is invalid (symbolic links refused).')
  const physicalPath = fs.realpathSync(directory)
  const resolved = lstat(physicalPath)
  if (!resolved?.isDirectory() || !identityMatches(stat, resolved))
    throw changed()
  return { physicalPath, stat }
}

/** Read only a bounded, stable regular file. A missing profile is not created by reading. */
export function readSettingsFile(
  filename: string,
  { allowHardLinks = false } = {},
): SettingsFile {
  const directory = readDirectory(path.dirname(filename))
  const destination =
    directory && path.join(directory.physicalPath, path.basename(filename))
  const file = destination ? lstat(destination) : undefined
  if (!file) return { filename, directory, raw: '{}', values: {} }
  if (file.isSymbolicLink())
    throw new Error('Settings are read-only through a symbolic link.')
  if (!file.isFile() || (!allowHardLinks && file.nlink !== 1n))
    throw new Error('Settings must be a regular file without links.')
  if (file.size > MAX_SETTINGS_BYTES)
    throw new Error('Settings exceed the 1 MiB size limit.')
  const fd = fs.openSync(
    destination!,
    fs.constants.O_RDONLY | noFollow | nonBlock,
  )
  let raw: string
  try {
    if (!fileMatches(file, fs.fstatSync(fd, { bigint: true }))) throw changed()
    const bytes = Buffer.alloc(Number(file.size) + 1)
    let size = 0
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, size)
      if (!count) break
      size += count
    }
    if (
      size !== Number(file.size) ||
      !fileMatches(file, fs.fstatSync(fd, { bigint: true })) ||
      !fileMatches(file, lstat(destination!)) ||
      !directoryMatches(directory, readDirectory(path.dirname(filename)))
    )
      throw changed()
    try {
      raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, size),
      )
    } catch {
      throw new Error('Settings are not valid UTF-8.')
    }
  } finally {
    fs.closeSync(fd)
  }
  let values: unknown
  try {
    values = JSON.parse(raw)
  } catch {
    throw new Error('Settings contain malformed JSON.')
  }
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new Error('Settings must be a JSON object.')
  return {
    filename,
    directory,
    file,
    raw,
    values: values as Record<string, unknown>,
  }
}

/** Preserve runtime reads for profiles intentionally linked to a separate settings file. */
export function readRuntimeSettingsFile(filename: string): SettingsFile {
  try {
    return readSettingsFile(fs.realpathSync(filename), { allowHardLinks: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { filename, raw: '{}', values: {} }
    throw error
  }
}

/** Only replace patched top-level values; unknown values, including precise numbers, remain byte-for-byte intact. */
function patchJson(
  basis: SettingsFile,
  patch: Record<string, unknown>,
): string {
  if (!basis.file) return `${JSON.stringify(patch, null, 2)}\n`
  const pending = new Set(Object.keys(patch))
  const { raw } = basis
  let depth = 0,
    from = 0,
    offset = 0,
    closing = 0,
    output = ''
  let key: string | undefined
  let readingKey = false
  const replace = (end: number) => {
    if (key === undefined || !Object.hasOwn(patch, key)) return
    const value = raw.slice(from, end)
    output +=
      raw.slice(offset, from) +
      value.replace(
        /^([\t\n\r ]*)[\s\S]*?([\t\n\r ]*)$/,
        (_, leading, trailing) =>
          leading + JSON.stringify(patch[key!]) + trailing,
      )
    offset = end
    pending.delete(key)
  }
  // The whole non-array JSON document has already been validated above.
  for (const match of raw.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]/g)) {
    const token = match[0],
      index = match.index
    if (token === '{' || token === '[') {
      if (++depth === 1) readingKey = true
    } else if (token === '}' || token === ']') {
      if (--depth === 0) {
        replace(index)
        closing = index
        break
      }
    } else if (depth === 1) {
      if (token === ',') {
        replace(index)
        readingKey = true
      } else if (token === ':') from = index + 1
      else if (readingKey) {
        key = JSON.parse(token)
        readingKey = false
      }
    }
  }
  if (!pending.size) return output + raw.slice(offset)
  const extra = [...pending]
    .map((name) => `  ${JSON.stringify(name)}: ${JSON.stringify(patch[name])}`)
    .join(',\n')
  return (
    (output + raw.slice(offset, closing)).trimEnd() +
    (Object.keys(basis.values).length ? ',' : '') +
    `\n${extra}\n` +
    raw.slice(closing)
  )
}

function recheck(basis: SettingsFile) {
  const current = readSettingsFile(basis.filename)
  if (
    !directoryMatches(basis.directory, current.directory) ||
    !fileMatches(basis.file, current.file) ||
    basis.raw !== current.raw
  )
    throw changed()
}

/** Serialize Openbuff writers and recheck the exact review basis immediately before atomic publication. */
export function patchSettingsFile(
  basis: SettingsFile,
  patch: Record<string, unknown>,
): SettingsFile {
  if (Object.keys(patch).length === 0) return basis
  recheck(basis)
  if (!basis.directory) {
    fs.mkdirSync(path.dirname(basis.filename), { recursive: true, mode: 0o700 })
    const created = readSettingsFile(basis.filename)
    if (!created.directory || created.file) throw changed()
    basis = created
  }
  const directory = basis.directory!
  const destination = path.join(
    directory.physicalPath,
    path.basename(basis.filename),
  )
  const lock = `${destination}.lock`
  let lockFd: number
  try {
    lockFd = fs.openSync(lock, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error('Settings are busy. Retry, or check settings.json.lock.')
    throw error
  }
  const lockIdentity = fs.fstatSync(lockFd, { bigint: true })
  const temp = `${destination}.${randomUUID()}.tmp`
  let staged = false
  try {
    recheck(basis)
    const next = patchJson(basis, patch)
    if (Buffer.byteLength(next) > MAX_SETTINGS_BYTES)
      throw new Error('Settings would exceed the 1 MiB size limit.')
    const mode = basis.file ? Number(basis.file.mode & 0o777n) : 0o600
    const fd = fs.openSync(temp, 'wx', mode)
    staged = true
    try {
      if (basis.file && process.platform !== 'win32') fs.fchmodSync(fd, mode)
      fs.writeFileSync(fd, next, { flush: true })
    } finally {
      fs.closeSync(fd)
    }
    recheck(basis)
    const currentLock = lstat(lock)
    if (
      !currentLock?.isFile() ||
      !identityMatches(lockIdentity, currentLock) ||
      !fileMatches(basis.file, lstat(destination))
    )
      throw changed()
    // A first save must not clobber a file that appeared even after the check.
    if (basis.file) {
      fs.renameSync(temp, destination)
      staged = false
    } else {
      fs.linkSync(temp, destination)
      fs.unlinkSync(temp)
      staged = false
    }
    return readSettingsFile(basis.filename)
  } finally {
    if (staged)
      try {
        fs.unlinkSync(temp)
      } catch {
        /* No partial temp is published. */
      }
    fs.closeSync(lockFd)
    try {
      const currentLock = lstat(lock)
      if (currentLock && identityMatches(lockIdentity, currentLock))
        fs.unlinkSync(lock)
    } catch {
      /* Do not remove a lock belonging to another writer. */
    }
  }
}
