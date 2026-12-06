import { win32 as path } from 'node:path'

import { loadWindowsWorkspaceNative, validateWindowsWorkspaceRelative } from './workspace-files-windows'

import type { WindowsWorkspaceNative, WorkspaceReadStat } from './workspace-files-windows'

let native: Promise<WindowsWorkspaceNative> | undefined
const driveSpelling = (name: string) => name[0]!.toUpperCase() + name.slice(1) + (/^[a-z]:$/i.test(name) ? '\\' : '')
const samePath = (actual: string, expected: string) => driveSpelling(actual) === driveSpelling(expected)
const identity = (s: WorkspaceReadStat) => `${s.dev}:${s.ino}`

export interface WindowsGitPath {
  canonical: string
  stat(): WorkspaceReadStat
  verify(): void
  read(buffer: Buffer, offset: number): number
  requireUnnamedDataStream(length: bigint): void
  close(): void
}

/** Keep the physical DOS volume and all components pinned with no delete sharing.
 * No aliases from the checkout (including DOS short names), device namespaces,
 * reparse points, or network paths enter this walk. It is not NT relative I/O.
 */
export async function holdWindowsGitPath(absolute: string, directory: boolean): Promise<WindowsGitPath> {
  if (!/^[a-z]:[\\/]/i.test(absolute) || absolute.length > 32760)
    throw new Error('Guarded Git requires an ordinary local Windows drive path.')
  const spelling = absolute.replaceAll('/', '\\')
  const volume = spelling.slice(0, 3)
  const parts = spelling.length === 3 ? [] : spelling.slice(3).split('\\')
  if (parts.some(part => !part || part === '.')) throw new Error('Unsupported Windows Git path spelling.')
  validateWindowsWorkspaceRelative(parts.join('/'))
  if (!directory && !parts.length) throw new Error('Guarded Git requires a regular single-link file.')

  native ??= loadWindowsWorkspaceNative({ physicalVolumeOnly: true }).catch(error => { native = undefined; throw error })
  const api = await native
  if (!api.localVolume(volume)) throw new Error('Guarded Git requires a physical local NTFS or ReFS drive.')
  const held: { raw: unknown; path: string; directory: boolean; id: string }[] = []
  const check = (item: typeof held[number], stat: WorkspaceReadStat) => {
    if (stat.isSymbolicLink() || (item.directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n))
      throw new Error('Guarded Git requires real directories and regular single-link files; reparse traversal is refused.')
    if (!samePath(api.finalPath(item.raw), item.path) || identity(stat) !== item.id)
      throw new Error('Guarded Git refuses Windows path aliases and changed paths.')
  }
  const verify = () => {
    if (!held.length) throw new Error('Git path is not held.')
    for (const item of held) check(item, api.stat(item.raw))
  }
  const close = () => {
    let failure: unknown
    while (held.length) {
      try { api.close(held.pop()!.raw) } catch (error) { failure ??= error }
    }
    if (failure) throw failure
  }
  try {
    let canonical = volume
    for (let index = -1; index < parts.length; index++) {
      if (index >= 0) canonical = path.join(canonical, parts[index]!)
      const isDirectory = index < parts.length - 1 || directory
      const raw = api.open(canonical, isDirectory)
      const item = { raw, path: canonical, directory: isDirectory, id: '' }
      held.push(item)
      const stat = api.stat(raw)
      item.id = identity(stat)
      check(item, stat)
      const final = api.finalPath(raw)
      canonical = /^[a-z]:$/i.test(final) ? `${final}\\` : final
    }
    verify()
    const raw = held.at(-1)!.raw
    return { canonical, stat: () => api.stat(raw), verify, read: (buffer, offset) => api.read(raw, buffer, offset),
      requireUnnamedDataStream(length) {
        if (directory || !api.requireUnnamedDataStream) throw new Error('Windows stream verification is unavailable.')
        api.requireUnnamedDataStream(raw, length)
      }, close }
  } catch (error) { close(); throw error }
}
