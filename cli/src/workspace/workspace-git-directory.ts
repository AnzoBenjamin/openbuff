import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'

import { holdWindowsGitPath } from './workspace-git-windows'

import type { BigIntStats } from 'node:fs'
import type { WindowsGitPath } from './workspace-git-windows'

export interface GitHeldDirectory {
  stat(options: { bigint: true }): Promise<BigIntStats>
  close(): Promise<void>
}

type Pin = { canonical: string; fd?: number; windows?: WindowsGitPath; verify(): Promise<void> }
const pins = new WeakMap<GitHeldDirectory, Pin>()
const linuxDescriptors = new Map<number, Pin>()
const identity = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`
const changed = () => new Error('Git directory changed during the operation.')
const nonordinary = () => new Error('Git index operations require real directories and refuse symlink or reparse traversal.')

function pinFor(held: GitHeldDirectory): Pin {
  const pin = pins.get(held)
  if (!pin) throw new Error('Git directory is not held.')
  return pin
}

export function fdPath(held: GitHeldDirectory): string {
  const { fd, canonical } = pinFor(held)
  return process.platform === 'linux' ? `/proc/self/fd/${fd}` : canonical
}

export const gitCanonicalDirectoryPath = (held: GitHeldDirectory): string => pinFor(held).canonical

export function gitDirectoryDescriptor(held: GitHeldDirectory): number {
  const { fd } = pinFor(held)
  if (fd === undefined) throw new Error('Git directory has no POSIX descriptor.')
  return fd
}

export function gitWindowsDirectory(held: GitHeldDirectory): WindowsGitPath {
  const { windows } = pinFor(held)
  if (!windows) throw new Error('Git directory has no Windows handle.')
  return windows
}

export async function verifyGitDirectory(held: GitHeldDirectory): Promise<void> {
  await pinFor(held).verify()
}

export async function gitChildDirectoryPath(held: GitHeldDirectory): Promise<string> {
  await verifyGitDirectory(held)
  const { fd, canonical } = pinFor(held)
  // /proc/self would identify the Git process, not the process holding the pin.
  return process.platform === 'linux' ? `/proc/${process.pid}/fd/${fd}` : canonical
}

export async function holdGitDirectory(path: string): Promise<GitHeldDirectory> {
  if (process.platform === 'win32') {
    const win = await holdWindowsGitPath(path, true)
    try {
      const readStat = () => lstat(win.canonical, { bigint: true })
      const before = await readStat()
      const stat = async () => {
        win.verify()
        const current = await readStat()
        win.verify()
        if (!current.isDirectory() || identity(current) !== identity(before)) throw changed()
        return current
      }
      const held: GitHeldDirectory = { stat, async close() { if (pins.delete(held)) win.close() } }
      pins.set(held, { canonical: win.canonical, windows: win, verify: async () => { await stat() } })
      await stat()
      return held
    } catch (error) { win.close(); throw error }
  }
  if (!['linux', 'darwin'].includes(process.platform) ||
      !constants.O_DIRECTORY || !constants.O_NOFOLLOW || !constants.O_NONBLOCK)
    throw new Error('Guarded Git directory I/O is unavailable on this host.')
  const descriptor = process.platform === 'linux' && /^\/proc\/self\/fd\/(\d+)\/([^/]+)$/.exec(path)
  const parent = descriptor ? linuxDescriptors.get(Number(descriptor[1])) : undefined
  if (descriptor && (!parent || descriptor[2] === '.' || descriptor[2] === '..')) throw nonordinary()
  if (!isAbsolute(path) || normalize(path) !== path || path.includes('\0')) throw nonordinary()
  const canonical = descriptor && parent ? join(parent.canonical, descriptor[2]!) : path
  const before = await lstat(path, { bigint: true })
  if (!before.isDirectory() || await realpath(path) !== canonical) throw nonordinary()
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const verify = async () => {
    const [own, actual, spelling] = await Promise.all([
      handle.stat({ bigint: true }), lstat(canonical, { bigint: true }), realpath(canonical),
    ])
    if (!own.isDirectory() || !actual.isDirectory() || identity(own) !== identity(before) ||
        identity(actual) !== identity(own) || spelling !== canonical) throw changed()
  }
  try {
    await verify()
    const fd = handle.fd
    const held: GitHeldDirectory = {
      stat: () => handle.stat({ bigint: true }),
      async close() {
        if (!pins.delete(held)) return
        if (process.platform === 'linux') linuxDescriptors.delete(fd)
        await handle.close()
      },
    }
    const pin = { canonical, fd, verify }
    pins.set(held, pin)
    if (process.platform === 'linux') linuxDescriptors.set(fd, pin)
    return held
  } catch (error) { await handle.close(); throw error }
}
