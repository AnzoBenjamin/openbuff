import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

// Leave room for NUL and the platform ABI on BSD/macOS (104) and Linux (108).
const SOCKET_LIMIT = 100
const SOCKET_NAME = 's'

export type LocalRelayPaths = ReturnType<typeof localRelayPaths>

function checkPrivateDirectory(directory: string) {
  const info = lstatSync(directory)
  if (
    !info.isDirectory() ||
    info.uid !== process.geteuid?.() ||
    info.mode & 0o077 ||
    realpathSync(directory) !== directory
  )
    throw new Error('Local coordination needs a private, unaliased directory.')
}

export function localRelayPaths(config: string, create = true) {
  if (create) mkdirSync(config, { recursive: true, mode: 0o700 })
  const profile = realpathSync(config)
  const directory = path.join(profile, 'state', 'coordination', 'standalone')
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  checkPrivateDirectory(directory)
  const namespace =
    'obc-' + createHash('sha256').update(profile).digest('hex').slice(0, 20)
  return {
    profile,
    directory,
    namespace,
    descriptor: path.join(directory, 'endpoint'),
    tokenPath: path.join(directory, 'relay-token'),
  }
}

function validateSocket(paths: LocalRelayPaths, socket: string) {
  const directory = path.dirname(socket)
  if (
    !path.isAbsolute(socket) ||
    path.resolve(socket) !== socket ||
    socket.includes('\0') ||
    path.basename(socket) !== SOCKET_NAME ||
    Buffer.byteLength(socket) > SOCKET_LIMIT ||
    (directory !== paths.directory &&
      path.basename(directory) !== paths.namespace)
  ) {
    throw new Error('Invalid local coordination endpoint.')
  }
  checkPrivateDirectory(directory)
  for (let parent = directory; path.dirname(parent) !== parent; ) {
    parent = path.dirname(parent)
    const stat = lstatSync(parent)
    if (
      !stat.isDirectory() ||
      (stat.uid !== 0 && stat.uid !== process.geteuid?.()) ||
      (stat.mode & 0o022 && !(stat.mode & 0o1000))
    )
      throw new Error('Unsafe local coordination runtime ancestors.')
  }
  return socket
}

/** Only the locked server selects a path. Clients use the published address. */
export function chooseLocalRelaySocket(
  paths: LocalRelayPaths,
  runtimeDirs: readonly (string | undefined)[],
): string {
  const direct = path.join(paths.directory, SOCKET_NAME)
  if (Buffer.byteLength(direct) <= SOCKET_LIMIT) {
    try {
      return validateSocket(paths, direct)
    } catch {
      /* Try a safe runtime dir. */
    }
  }
  for (const candidate of runtimeDirs) {
    if (!candidate || !path.isAbsolute(candidate)) continue
    try {
      const base = realpathSync(candidate)
      const directory = path.join(base, paths.namespace)
      const socket = path.join(directory, SOCKET_NAME)
      if (Buffer.byteLength(socket) > SOCKET_LIMIT) continue
      // The candidate is an OS-provided base, not a directory to create.
      const info = lstatSync(base)
      if (
        !info.isDirectory() ||
        (info.uid !== 0 && info.uid !== process.geteuid?.()) ||
        (info.mode & 0o022 && !(info.mode & 0o1000))
      )
        continue
      try {
        mkdirSync(directory, { mode: 0o700 })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      return validateSocket(paths, socket)
    } catch {
      /* No unsafe or overlong candidate becomes the endpoint. */
    }
  }
  throw new Error(
    'No private Unix socket path fits. Choose a shorter configuration or OS runtime directory.',
  )
}

export function readLocalRelaySocket(paths: LocalRelayPaths): string {
  const fd = openSync(
    paths.descriptor,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid?.() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.size > 1024
    )
      throw new Error('Invalid local coordination endpoint descriptor.')
    const bytes = Buffer.alloc(1025)
    const count = readSync(fd, bytes, 0, bytes.length, null)
    if (count !== stat.size)
      throw new Error('Local coordination endpoint descriptor changed.')
    const value = JSON.parse(bytes.subarray(0, count).toString('utf8')) as {
      version?: unknown
      socket?: unknown
    } | null
    if (value?.version !== 1 || typeof value.socket !== 'string')
      throw new Error('Invalid local coordination endpoint descriptor.')
    return validateSocket(paths, value.socket)
  } finally {
    closeSync(fd)
  }
}

export function publishLocalRelaySocket(
  paths: LocalRelayPaths,
  socket: string,
) {
  validateSocket(paths, socket)
  const staging = path.join(paths.directory, `.endpoint-${randomUUID()}`)
  try {
    writeFileSync(staging, JSON.stringify({ version: 1, socket }), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    renameSync(staging, paths.descriptor)
  } finally {
    rmSync(staging, { force: true })
  }
}
