import path from 'node:path'
import { setImmediate as yieldToHost } from 'node:timers/promises'

import type { BigIntStats } from 'node:fs'

export type WorkspaceReadStat = Pick<BigIntStats,
  'dev' | 'ino' | 'size' | 'mode' | 'mtimeNs' | 'ctimeNs' | 'nlink' |
  'isDirectory' | 'isFile' | 'isSymbolicLink'>
export interface WorkspaceReadHandle {
  stat(options?: { bigint: true }): Promise<WorkspaceReadStat>
  read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
  close(): Promise<void>
  fd?: number
}
export interface WorkspaceReadDirectory {
  read(): Promise<{ name: string; isSymbolicLink(): boolean; isDirectory(): boolean; isFile(): boolean } | null>
  close(): Promise<void>
}
export interface WorkspaceHeldPath {
  handle: WorkspaceReadHandle
  entry: string
  absolute: string
  stat: WorkspaceReadStat
  /** Only NTFS is eligible for the Node broker's 64-bit Windows file index. */
  windowsNtfs?: boolean
  openDirectory?(): Promise<WorkspaceReadDirectory>
}

const REPARSE = 0x400
const DIRECTORY = 0x10
const DEVICE = 0x40
const MAX_PATH_UNITS = 32760
const MAX_DEPTH = 256
const comparablePath = (value: string) => path.win32.normalize(/^[a-z]:$/i.test(value) ? `${value}\\` : value).replace(/\\+$/, '').toLowerCase()
const samePath = (a: string, b: string) => comparablePath(a) === comparablePath(b)
const identity = (s: WorkspaceReadStat) => `${s.dev}:${s.ino}`
const generation = (s: WorkspaceReadStat) =>
  `${identity(s)}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}:${s.nlink}`
const changed = (): never => { throw new Error('Workspace path changed during read') }

/** Only slash-separated relative names cross the UI port; no DOS aliases/ADS/devices. */
export function validateWindowsWorkspaceRelative(relative: string): void {
  if (relative.length > MAX_PATH_UNITS || relative.split('/').length > MAX_DEPTH ||
    /[\\<>:"|?*\x00-\x1f]/.test(relative) || relative.startsWith('/') ||
    relative.split('/').some(part => part === '..' || /[ .]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error('Workspace path must be relative and cannot use Windows aliases, devices or streams')
  }
}

/** Narrow policy seam. Tests inject handle facts, never fake process.platform or fs modules. */
export interface WindowsWorkspaceNative {
  localVolume(root: string): 'NTFS' | 'ReFS' | false
  open(absolute: string, directory: boolean): unknown
  stat(handle: unknown): WorkspaceReadStat
  finalPath(handle: unknown): string
  read(handle: unknown, buffer: Buffer, position: number): number
  requireUnnamedDataStream?(handle: unknown, length: bigint): void
  directory(handle: unknown): WorkspaceReadDirectory
  close(handle: unknown): void
}

/**
 * Local Windows read observations, not edit authority or an OS sandbox.
 * Every component from the volume root is opened with OPEN_REPARSE_POINT and
 * without FILE_SHARE_WRITE/DELETE. Sharing violations fail closed, including
 * pre-existing ordinary writable/delete handles. Sharing denies ordinary
 * rename/delete and data-write opens. This is a guarded observation, not NT
 * descriptor-relative traversal or atomic path containment: reparse metadata,
 * identities and final paths are checked again before and after body I/O.
 * Body I/O/enumeration uses the admitted handle, never a lexical reopen;
 * changed observations are discarded.
 * These checks do not promise immutable bytes against pre-existing writable
 * mappings, kernel writers or a filesystem that does not honor Windows sharing.
 * UNC/network/device roots are refused; only local fixed/removable NTFS/ReFS enter.
 */
export function createWindowsWorkspaceReader(configuredRoot: string,
  load: () => Promise<WindowsWorkspaceNative> = loadWindowsWorkspaceNative) {
  let native: Promise<WindowsWorkspaceNative> | undefined
  let rootBasis: string[] | undefined
  return async function withPath<T>(relative: string, directory: boolean, signal: AbortSignal | undefined,
    observe: (target: WorkspaceHeldPath, verify: () => Promise<void>) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    validateWindowsWorkspaceRelative(relative)
    // Refuse namespaces before normalization can turn them into ordinary paths.
    if (!/^[a-z]:[\\/]/i.test(configuredRoot) || configuredRoot.length > MAX_PATH_UNITS) {
      throw new Error('Windows workspace reads require a local drive root; UNC and device paths are refused')
    }
    const root = path.win32.normalize(configuredRoot)
    const volume = root.slice(0, 3)
    const rootParts = root.slice(3).split('\\').filter(Boolean)
    validateWindowsWorkspaceRelative(rootParts.join('/'))
    const parts = [...rootParts, ...relative.split('/').filter(Boolean)]
    if (parts.length > MAX_DEPTH || path.win32.join(root, relative).length > MAX_PATH_UNITS) {
      throw new Error('Windows workspace path exceeds safe read bounds')
    }
    native ??= load().catch(error => { native = undefined; throw error })
    const api = await native
    signal?.throwIfAborted()
    const fileSystem = api.localVolume(volume)
    if (!fileSystem) throw new Error('Windows workspace reads require a local fixed or removable NTFS/ReFS drive')
    const held: { raw: unknown; target: WorkspaceHeldPath; final: string }[] = []
    const verify = async () => {
      for (let index = 0; index < held.length; index++) {
        const item = held[index]!
        signal?.throwIfAborted()
        const current = api.stat(item.raw)
        // Outside-project ancestors pin identity/type, not sibling activity.
        const same = index < rootParts.length ? identity(current) === identity(item.target.stat) :
          generation(current) === generation(item.target.stat)
        if (current.isSymbolicLink() || (item.target.stat.isDirectory() ? !current.isDirectory() :
          !current.isFile() || current.nlink !== 1n) || !same ||
          api.finalPath(item.raw) !== item.final) changed()
      }
      signal?.throwIfAborted()
    }
    try {
      let absolute = volume
      // Include the volume itself, then pin every ancestor of the configured root.
      for (let i = -1; i < parts.length; i++) {
        signal?.throwIfAborted()
        if (i >= 0) absolute = path.win32.join(absolute, parts[i]!)
        const isDirectory = i < parts.length - 1 || directory || i < rootParts.length
        const raw = api.open(absolute, isDirectory)
        // Register immediately so metadata/path/cancellation failures close it.
        const record = { raw, target: undefined as unknown as WorkspaceHeldPath, final: '' }
        held.push(record)
        const stat = api.stat(raw)
        if (stat.isSymbolicLink()) throw new Error('Symlink/junction/reparse traversal is refused')
        if (isDirectory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) {
          throw new Error('Only directories and regular single-link files may be opened')
        }
        if (stat.size < 0n || !Number.isSafeInteger(Number(stat.size))) {
          throw new Error('Invalid workspace file size')
        }
        const final = api.finalPath(raw)
        // Configured roots may contain 8.3 names supplied by Windows TEMP. The
        // checked native handle proves their long spelling without traversing a
        // reparse point. Only trusted root ancestry gets this allowance; every
        // project-relative component must still match its requested spelling.
        const trustedAncestor = i >= 0 && i < rootParts.length
        const sameParent = trustedAncestor && samePath(path.win32.dirname(final), held[held.length - 2]!.final)
        if (trustedAncestor ? !sameParent : !samePath(final, absolute)) {
          throw new Error(`Workspace path changed during read: requested ${JSON.stringify(absolute)}, handle resolved ${JSON.stringify(final)}`)
        }
        record.final = final
        absolute = final
        const handle: WorkspaceReadHandle = {
          async stat() { signal?.throwIfAborted(); return api.stat(raw) },
          async read(buffer, offset, length, position) {
            await verify()
            const bytesRead = api.read(raw, buffer.subarray(offset, offset + length), position)
            signal?.throwIfAborted()
            return { bytesRead }
          },
          async close() { /* withPath owns all handles */ },
        }
        record.target = { handle, entry: absolute, absolute: final, stat, windowsNtfs: fileSystem === 'NTFS',
          ...(isDirectory ? { openDirectory: async () => api.directory(raw) } : {}) }
      }
      const chain = held.slice(0, rootParts.length + 1).map(item => identity(item.target.stat))
      if (rootBasis && chain.some((id, index) => id !== rootBasis![index])) {
        throw new Error('Workspace root changed')
      }
      await verify()
      rootBasis ??= chain
      if (!relative && !directory) throw new Error('Cannot preview a directory')
      const result = await observe(held.at(-1)!.target, verify)
      await verify()
      return result
    } finally {
      // Attempt every close even if an OS close reports failure.
      let failure: unknown
      for (const item of held.reverse()) {
        try { api.close(item.raw) } catch (error) { failure ??= error }
      }
      if (failure) throw failure
    }
  }
}

/** Lazy import keeps non-Windows builds/tests independent of DLL/FFI initialization. */
export async function loadWindowsWorkspaceNative(options: { physicalVolumeOnly?: boolean; gitDirectoryPins?: boolean } = {}): Promise<WindowsWorkspaceNative> {
  if (process.platform !== 'win32') throw new Error('Windows handle reads are unavailable on this host')
  const { dlopen } = await import('bun:ffi')
  const { symbols: win } = dlopen('kernel32.dll', {
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    CloseHandle: { args: ['ptr'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
    GetDriveTypeW: { args: ['ptr'], returns: 'u32' },
    QueryDosDeviceW: { args: ['ptr', 'ptr', 'u32'], returns: 'u32' },
    GetVolumeInformationW: { args: ['ptr', 'ptr', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'i32' },
    GetFileType: { args: ['ptr'], returns: 'u32' },
    GetFileInformationByHandleEx: { args: ['ptr', 'u32', 'ptr', 'u32'], returns: 'i32' },
    GetFinalPathNameByHandleW: { args: ['ptr', 'ptr', 'u32', 'u32'], returns: 'u32' },
    SetFilePointerEx: { args: ['ptr', 'i64', 'ptr', 'u32'], returns: 'i32' },
    ReadFile: { args: ['ptr', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
  })
  type Handle = Parameters<typeof win.CloseHandle>[0]
  const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le')
  const error = (operation: string): never => {
    const code = win.GetLastError()
    const name = code === 2 || code === 3 ? 'ENOENT' : 'EACCES'
    throw Object.assign(new Error(`${name}: Windows workspace ${operation} refused (Win32 ${code})`),
      { code: name, win32Code: code })
  }
  const info = (handle: Handle, kind: number, size: number) => {
    const buffer = Buffer.alloc(size)
    if (!win.GetFileInformationByHandleEx(handle, kind, buffer, size)) error('metadata')
    return buffer
  }
  return {
    localVolume(root) {
      if (![2, 3].includes(win.GetDriveTypeW(wide(root)))) return false
      if (options.physicalVolumeOnly) {
        const target = Buffer.alloc(32768 * 2)
        if (!win.QueryDosDeviceW(wide(root.slice(0, 2)), target, target.length / 2)) error('volume mapping')
        const device = target.toString('utf16le').split('\0', 1)[0]!
        // A SUBST drive also reports DRIVE_FIXED and the underlying NTFS.
        if (!/^\\Device\\HarddiskVolume\d+$/i.test(device)) return false
      }
      // Generations/identities on legacy FAT filesystems are too weak for this port.
      const filesystem = Buffer.alloc(64)
      if (!win.GetVolumeInformationW(wide(root), null, 0, null, null, null, filesystem, 32)) error('volume')
      const name = filesystem.toString('utf16le').split('\0', 1)[0]
      return name === 'NTFS' || name === 'ReFS' ? name : false
    },
    open(absolute, directory) {
      // Extended DOS spelling avoids MAX_PATH and Win32 name rewriting. All
      // caller names were validated before adding this trusted namespace prefix.
      // Match the native authority's directory pin for Git publication: allow
      // updates to children, but deny deletion/rename of the pinned directory.
      // The read-only workspace and every held file keep their stronger sharing.
      const gitPin = directory && options.gitDirectoryPins
      const handle = win.CreateFileW(wide(`\\\\?\\${absolute}`),
        gitPin ? 0x20080 : directory ? 0x81 : 0x80000000, // READ_CONTROL|READ_ATTRIBUTES / LIST_DIRECTORY|READ_ATTRIBUTES / GENERIC_READ
        gitPin ? 3 : 1, null, 3, 0x00200000 | 0x02000000, null) // SHARE_READ[|WRITE], never SHARE_DELETE
      if (handle === 0n || handle === 0xffffffffffffffffn) error('open')
      return handle
    },
    stat(raw) {
      const handle = raw as Handle
      const id = info(handle, 18, 24) // FILE_ID_INFO: 64-bit volume, 128-bit file ID (ReFS-safe)
      const basic = info(handle, 0, 40) // FILE_BASIC_INFO (includes ChangeTime)
      const standard = info(handle, 1, 24) // FILE_STANDARD_INFO
      const attrs = basic.readUInt32LE(32)
      const disk = win.GetFileType(handle) === 1
      const ino = (id.readBigUInt64LE(16) << 64n) | id.readBigUInt64LE(8)
      if (ino === 0n || standard[20]) throw new Error('Windows workspace identity is unavailable or pending deletion')
      return {
        dev: id.readBigUInt64LE(0),
        ino,
        size: standard.readBigInt64LE(8), mode: BigInt(attrs),
        mtimeNs: (basic.readBigInt64LE(16) - 116444736000000000n) * 100n,
        ctimeNs: (basic.readBigInt64LE(24) - 116444736000000000n) * 100n,
        nlink: BigInt(standard.readUInt32LE(16)),
        isDirectory: () => disk && !!(attrs & DIRECTORY) && !(attrs & (REPARSE | DEVICE)),
        isFile: () => disk && !(attrs & (DIRECTORY | REPARSE | DEVICE)) && standard[20] === 0,
        isSymbolicLink: () => !!(attrs & REPARSE),
      }
    },
    finalPath(raw) {
      const output = Buffer.alloc(32768 * 2)
      const count = win.GetFinalPathNameByHandleW(raw as Handle, output, 32768, 0)
      if (!count || count >= 32768) error('final path')
      const final = output.toString('utf16le', 0, count * 2)
      if (!/^\\\\\?\\[a-z]:\\/i.test(final)) throw new Error('Windows workspace handle is not on a local DOS volume')
      return final.slice(4)
    },
    read(raw, buffer, position) {
      if (!Number.isSafeInteger(position) || position < 0 || buffer.length > 256 * 1024) {
        throw new Error('Invalid Windows workspace read bounds')
      }
      const handle = raw as Handle
      if (!win.SetFilePointerEx(handle, BigInt(position), null, 0)) error('seek')
      const count = Buffer.alloc(4)
      if (!win.ReadFile(handle, buffer, buffer.length, count, null)) error('read')
      return count.readUInt32LE(0)
    },
    requireUnnamedDataStream(raw, length) {
      // FILE_STREAM_INFO is a chain with 8-byte-aligned length fields and a
      // variable UTF-16 name. A single ordinary stream fits in this buffer;
      // errors (including overflow) never authorize a partial observation.
      const streams = Buffer.alloc(1024, 0xff)
      if (!win.GetFileInformationByHandleEx(raw as Handle, 7, streams, streams.length))
        error('verify unnamed stream (discard cannot preserve alternate streams)')
      const nameBytes = streams.readUInt32LE(4)
      if (streams.readUInt32LE(0) !== 0 || (nameBytes !== 0 &&
        (nameBytes !== 14 || streams.toString('utf16le', 24, 38) !== '::$DATA')))
        throw new Error('Git discard cannot preserve named Windows data streams.')
      if (streams.readBigInt64LE(8) !== length || streams.readBigInt64LE(16) < 0n)
        throw new Error('Git discard could not verify the Windows unnamed data stream size.')
    },
    directory(raw) {
      // FILE_ID_BOTH_DIR_INFO; fixed bounded buffer, cursor stays on this handle.
      const buffer = Buffer.alloc(64 * 1024)
      let offset = -1
      let done = false
      let emitted = 0
      return {
        async read() {
          // Native calls are synchronous; yield every bounded batch so timer/UI
          // cancellation can run even while a huge directory remains cached.
          if (emitted++ % 32 === 0) await yieldToHost()
          for (;;) {
            if (done) return null
            if (offset === -1) {
              if (!win.GetFileInformationByHandleEx(raw as Handle, 10, buffer, buffer.length)) {
                const code = win.GetLastError()
                if (code === 18) { done = true; return null } // ERROR_NO_MORE_FILES
                error('enumeration')
              }
              offset = 0
            }
            const current = offset
            const next = buffer.readUInt32LE(current)
            const attrs = buffer.readUInt32LE(current + 56)
            const length = buffer.readUInt32LE(current + 60)
            if (length % 2 || current + 104 + length > buffer.length ||
              (next && (next % 8 !== 0 || next < 104 + length || current + next + 104 > buffer.length))) {
              throw new Error('Invalid Windows directory record')
            }
            const name = buffer.toString('utf16le', current + 104, current + 104 + length)
            offset = next ? current + next : -1
            if (name === '.' || name === '..') continue
            return { name, isSymbolicLink: () => !!(attrs & REPARSE),
              isDirectory: () => !!(attrs & DIRECTORY) && !(attrs & REPARSE),
              isFile: () => !(attrs & (DIRECTORY | REPARSE | DEVICE)) }
          }
        },
        async close() { done = true },
      }
    },
    close(raw) { if (!win.CloseHandle(raw as Handle)) error('close') },
  }
}
