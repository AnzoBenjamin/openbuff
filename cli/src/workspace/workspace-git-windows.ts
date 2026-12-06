import { dlopen } from 'bun:ffi'
import { lstatSync } from 'node:fs'
import { win32 as path } from 'node:path'

import { loadWindowsWorkspaceNative, validateWindowsWorkspaceRelative } from './workspace-files-windows'

import type { WindowsWorkspaceNative, WorkspaceReadStat } from './workspace-files-windows'
import type { BigIntStats } from 'node:fs'

let native: Promise<WindowsWorkspaceNative> | undefined
const driveSpelling = (name: string) => name[0]!.toUpperCase() + name.slice(1) + (/^[a-z]:$/i.test(name) ? '\\' : '')
const samePath = (actual: string, expected: string) => driveSpelling(actual) === driveSpelling(expected)
const identity = (s: Pick<WorkspaceReadStat, 'dev' | 'ino'>) => `${s.dev}:${s.ino}`
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code

function windowsPublicationError(operation: string, win32Code: number, ntStatus?: number) {
  const code = win32Code === 2 || win32Code === 3 ? 'ENOENT' : win32Code === 80 || win32Code === 183 ? 'EEXIST'
    : win32Code === 32 || win32Code === 33 ? 'EBUSY' : win32Code === 17 ? 'EXDEV'
    : win32Code === 5 ? 'EACCES' : win32Code === 50 ? 'ENOTSUP' : 'EIO'
  return Object.assign(new Error(`${code}: Windows Git ${operation} failed (Win32 ${win32Code})`), { code, win32Code, ntStatus })
}

let publicationNative: ReturnType<typeof loadPublicationNative> | undefined
function loadPublicationNative() {
  if (process.platform !== 'win32' || !['x64', 'arm64'].includes(process.arch))
    throw new Error('Windows Git relative publication is unavailable on this host.')
  const { symbols: win } = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    CloseHandle: { args: ['ptr'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
  })
  const { symbols: nt } = dlopen('ntdll.dll', {
    NtSetInformationFile: { args: ['ptr', 'ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
    RtlNtStatusToDosError: { args: ['i32'], returns: 'u32' },
  })
  type Handle = Parameters<typeof win.CloseHandle>[0]
  return {
    openSource(absolute: string) {
      const wide = Buffer.from(`\\\\?\\${absolute}\0`, 'utf16le')
      // DELETE | READ_ATTRIBUTES, SHARE_READ, OPEN_EXISTING, OPEN_REPARSE_POINT
      // | BACKUP_SEMANTICS. The synchronous source handle denies changes to its
      // contents/name while we verify its identity and publish it.
      const raw = win.CreateFileW(wide, 0x10080, 1, null, 3, 0x02200000, null)
      if (raw === 0n || raw === 0xffffffffffffffffn) throw windowsPublicationError('open publication source', win.GetLastError())
      return raw
    },
    closeSource(raw: bigint) { win.CloseHandle(raw as Handle) },
    rename(raw: bigint, parent: unknown, leaf: string, replace: boolean) {
      if (typeof parent !== 'bigint') throw new Error('Windows Git directory handle is unavailable.')
      // 64-bit FILE_RENAME_INFORMATION, as in the Rust authority: BOOLEAN,
      // aligned HANDLE, byte-counted UTF-16 (no NUL), including minimum padding.
      const name = Buffer.from(leaf, 'utf16le')
      const info = Buffer.alloc(Math.max(24, 20 + name.length))
      info[0] = Number(replace)
      info.writeBigUInt64LE(parent, 8)
      info.writeUInt32LE(name.length, 16)
      name.copy(info, 20)
      const status = nt.NtSetInformationFile(raw as Handle, Buffer.alloc(16), info, info.length, 10)
      if (status < 0) throw windowsPublicationError('relative rename', nt.RtlNtStatusToDosError(status), status)
    },
  }
}

function requireLeaf(leaf: string) {
  if (!leaf || leaf === '.' || /[\\/]/.test(leaf)) throw new Error('Invalid relative Windows Git name.')
  validateWindowsWorkspaceRelative(leaf)
}

export interface WindowsGitPath {
  canonical: string
  stat(): WorkspaceReadStat
  verify(): void
  read(buffer: Buffer, offset: number): number
  requireUnnamedDataStream(length: bigint): void
  renameOwnedFile(from: string, to: string, owned: BigIntStats,
    options: { replaceIndex?: boolean; size?: bigint; check: () => void }): void
  close(): void
}

/** Keep the physical DOS volume and all components pinned with no delete sharing.
 * No aliases from the checkout (including DOS short names), device namespaces,
 * reparse points, or network paths enter this walk. The walk uses checked
 * absolute opens; publication renames the source handle relative to this pin.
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

  native ??= loadWindowsWorkspaceNative({ physicalVolumeOnly: true, gitDirectoryPins: true }).catch(error => { native = undefined; throw error })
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
      },
      renameOwnedFile(from, to, owned, { replaceIndex, size, check: consent }) {
        if (!directory) throw new Error('Windows Git publication requires a held directory.')
        requireLeaf(from)
        requireLeaf(to)
        if (replaceIndex && (from !== 'index.lock' || to !== 'index'))
          throw new Error('Windows Git can replace only the index from an owned index lock.')
        const source = path.join(canonical, from)
        const changed = () => new Error(replaceIndex ? 'Ownership of the Git index lock was lost.' :
          'Git blob publication source changed.')
        const checkOwnedName = () => {
          const current = lstatSync(source, { bigint: true, throwIfNoEntry: false })
          if (!current?.isFile() || current.nlink !== 1n || !owned.isFile() || owned.ino === 0n ||
              identity(current) !== identity(owned) || (size !== undefined && current.size !== size)) throw changed()
        }
        const inspectSource = (handle: unknown) => {
          const current = api.stat(handle)
          if (!current.isFile() || current.nlink !== 1n || current.isSymbolicLink() ||
              !samePath(api.finalPath(handle), source) || (size !== undefined && current.size !== size)) throw changed()
          return current
        }
        verify()
        consent()
        // Bind the caller's Node file identity to a full native ID while its
        // name is pinned. Then reacquire with DELETE access and match the ID;
        // the read witness itself cannot share DELETE with a rename handle.
        const witness = api.open(source, false)
        let original: WorkspaceReadStat
        try {
          original = inspectSource(witness)
          checkOwnedName()
        } finally { api.close(witness) }
        const native = publicationNative ??= loadPublicationNative()
        const sourceHandle = native.openSource(source)
        try {
          const current = inspectSource(sourceHandle)
          if (identity(current) !== identity(original) || current.size !== original.size ||
              current.mtimeNs !== original.mtimeNs || current.ctimeNs !== original.ctimeNs || current.mode !== original.mode)
            throw changed()
          let replace = false
          if (replaceIndex) {
            const target = path.join(canonical, to)
            let existing: unknown
            try { existing = api.open(target, false) }
            catch (error) { if (errorCode(error) !== 'ENOENT') throw error }
            if (existing !== undefined) {
              try {
                const prior = api.stat(existing)
                if (!prior.isFile() || prior.isSymbolicLink() || prior.nlink !== 1n || !samePath(api.finalPath(existing), target))
                  throw new Error('Git index replacement requires a regular single-link destination; reparse points are refused.')
                replace = true
              } finally { api.close(existing) }
            }
          }
          // The index lock excludes cooperating Git writers. For an absent
          // index or a blob, an atomic no-replace rename also refuses a foreign
          // create. There is no external-writer CAS for an existing index.
          verify()
          native.rename(sourceHandle, raw, to, replace)
        } finally { native.closeSource(sourceHandle) }
      }, close }
  } catch (error) { close(); throw error }
}
