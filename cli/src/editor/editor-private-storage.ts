import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync } from 'node:fs'
import { dlopen, read as ffiRead, toArrayBuffer, type Pointer } from 'bun:ffi'
import { lstat, mkdir, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

export interface WindowsPrivateAcl {
  verifyNoReparse(pathname: string): void
  /** Exclusive creation with current-user ownership at publication; EEXIST never repairs. */
  createDirectory(directory: string): void
  createFile(file: string): void
  provisionDirectory(directory: string): void
  verifyDirectory(directory: string): void
  verifyFile(file: string): void
  /** Windows has no supported directory fsync; this revalidates permissions only. */
  syncDirectory(directory: string): void
}

interface HeldDirectory {
  path: string
  handle?: FileHandle
  dev: bigint
  ino: bigint
}

export interface EditorPrivateDirectory {
  readonly location: string
  readonly rootIdentity: string
  /** Revalidates every held directory against its absolute name on non-Linux hosts. */
  verify(): Promise<void>
  /** POSIX directory fsync; Windows permission barrier only. Durable Windows
   * acknowledgements require SQLite FULL rollback-journal/file flushes. */
  sync(): Promise<void>
  close(): Promise<void>
}

export interface MacPrivateAcl {
  provisionDirectory(directory: string): void
  verifyDirectory(directory: string): void
  verifyFile(file: string): void
}

export interface EditorPrivateStorageOptions {
  /** Explicit seams permit deterministic contract tests; production uses the actual host. */
  platform?: NodeJS.Platform
  windowsAcl?: WindowsPrivateAcl
  macAcl?: MacPrivateAcl
}

/** Load DLLs only on the native host. No subprocess or cached permission verdict
 * participates in verification; every call reads current attributes/owner/DACL.
 * Provisioning changes only the DACL, preserving existing SACL/audit metadata. */
function windowsVerifier() {
  if (process.platform !== 'win32') throw new Error('Windows ACL capability is unavailable on this host')
  const { symbols: kernel } = dlopen('kernel32.dll', {
    // Preserve the all-bits-set pseudo handle without a lossy JS Number roundtrip.
    GetCurrentProcess: { args: [], returns: 'u64' },
    CloseHandle: { args: ['ptr'], returns: 'i32' },
    LocalFree: { args: ['ptr'], returns: 'ptr' },
    GetFileAttributesW: { args: ['ptr'], returns: 'u32' },
    CreateDirectoryW: { args: ['ptr', 'ptr'], returns: 'i32' },
    CreateFileW: { args: ['ptr', 'u32', 'u32', 'ptr', 'u32', 'u32', 'ptr'], returns: 'u64' },
    GetFileInformationByHandleEx: { args: ['ptr', 'u32', 'ptr', 'u32'], returns: 'i32' },
    GetFileType: { args: ['ptr'], returns: 'u32' },
    GetFinalPathNameByHandleW: { args: ['ptr', 'ptr', 'u32', 'u32'], returns: 'u32' },
    GetLastError: { args: [], returns: 'u32' },
  })
  const { symbols: security } = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['ptr', 'u32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    GetNamedSecurityInfoW: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    GetSecurityInfo: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    SetSecurityInfo: { args: ['ptr', 'u32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    GetSecurityDescriptorDacl: { args: ['ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    ConvertSidToStringSidW: { args: ['ptr', 'ptr'], returns: 'i32' },
    GetSecurityDescriptorControl: { args: ['ptr', 'ptr', 'ptr'], returns: 'i32' },
    GetAclInformation: { args: ['ptr', 'ptr', 'u32', 'u32'], returns: 'i32' },
    GetAce: { args: ['ptr', 'u32', 'ptr'], returns: 'i32' },
  })
  const fail = (): never => { throw new Error('Recovery path does not have an owner-private Windows ACL') }
  const pointer = (buffer: Buffer) => Number(buffer.readBigUInt64LE()) as Pointer
  const sidString = (sid: Pointer) => {
    const output = Buffer.alloc(8)
    if (!security.ConvertSidToStringSidW(sid, output)) return fail()
    const address = pointer(output)
    try {
      let units = 0
      while (units < 256 && ffiRead.u16(address, units * 2)) units++
      if (units === 256) return fail()
      return Buffer.from(toArrayBuffer(address, 0, units * 2)).toString('utf16le')
    } finally { kernel.LocalFree(address) }
  }
  const token = Buffer.alloc(8), length = Buffer.alloc(4)
  if (!security.OpenProcessToken(kernel.GetCurrentProcess(), 8, token)) fail() // TOKEN_QUERY
  let userSid: string
  try {
    security.GetTokenInformation(pointer(token), 1, null, 0, length) // TokenUser
    const size = length.readUInt32LE()
    if (!size || size > 65536) fail()
    const user = Buffer.alloc(size)
    if (!security.GetTokenInformation(pointer(token), 1, user, user.length, length)) fail()
    userSid = sidString(pointer(user))
  } finally { kernel.CloseHandle(pointer(token)) }
  const wide = (value: string) => Buffer.from(`${value}\0`, 'utf16le')
  const nativeError = (operation: string, code = kernel.GetLastError()): never => {
    const errno = code === 80 || code === 183 ? 'EEXIST' : code === 2 || code === 3 ? 'ENOENT' : 'EACCES'
    throw Object.assign(new Error(`Windows private ACL ${operation} failed (Win32 ${code})`), { code: errno, win32Code: code })
  }
  const attributes = (pathname: string) => {
    const value = kernel.GetFileAttributesW(Buffer.from(`${path.toNamespacedPath(pathname)}\0`, 'utf16le'))
    if (value === 0xffffffff || (value & 0x440)) fail() // invalid, reparse or device
    return value
  }
  function withDirectories<T>(pathname: string, targetAccess: number, action: (handle: Pointer) => T): T {
    // Hold the physical chain without delete sharing. No reparse/short-name
    // aliases enter this walk; only trusted ancestry was canonicalized earlier.
    if (!/^[a-z]:[\\/]/i.test(pathname)) fail()
    const absolute = path.win32.normalize(pathname), volume = path.win32.parse(absolute).root
    const parts = path.win32.relative(volume, absolute).split('\\').filter(Boolean)
    const held: Pointer[] = []
    try {
      let current = volume
      for (let index = 0; index <= parts.length; index++) {
        if (index) current = path.win32.join(current, parts[index - 1]!)
        const raw = kernel.CreateFileW(wide(path.toNamespacedPath(current)),
          index === parts.length ? targetAccess : 0x80, 3, null, 3, 0x02200000, null)
        if (raw === 0n || raw === 0xffffffffffffffffn) nativeError('open directory', kernel.GetLastError())
        const handle = Number(raw) as Pointer
        held.push(handle)
        const info = Buffer.alloc(8) // FileAttributeTagInfo
        if (!kernel.GetFileInformationByHandleEx(handle, 9, info, info.length)) nativeError('read directory attributes', kernel.GetLastError())
        if (kernel.GetFileType(handle) !== 1 || !(info.readUInt32LE() & 0x10) || (info.readUInt32LE() & 0x440)) fail()
        const output = Buffer.alloc(32768 * 2)
        const count = kernel.GetFinalPathNameByHandleW(handle, output, 32768, 0)
        if (!count || count >= 32768) nativeError('read directory final path', kernel.GetLastError())
        if (normalizedWindowsPath(output.toString('utf16le', 0, count * 2)) !== normalizedWindowsPath(current)) fail()
      }
      return action(held.at(-1)!)
    } finally {
      let closeError: Error | undefined
      for (const handle of held.reverse()) {
        if (!kernel.CloseHandle(handle)) closeError ??= new Error(`Windows private ACL close failed (Win32 ${kernel.GetLastError()})`)
      }
      if (closeError) throw closeError
    }
  }
  function withCreationSecurity<T>(directory: boolean, action: (attributes: Buffer) => T): T {
    const descriptor = Buffer.alloc(8)
    // Elevated tokens may default new object ownership to Administrators. Set
    // O: at exclusive creation, never repair ownership on an existing pathname.
    const inherit = directory ? 'OICI' : ''
    if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      wide(`O:${userSid}D:P(A;${inherit};FA;;;${userSid})(A;${inherit};FA;;;SY)`), 1, descriptor, null)) nativeError('build creation security', kernel.GetLastError())
    try {
      const attributes = Buffer.alloc(24) // x64 SECURITY_ATTRIBUTES, non-inheritable handle
      attributes.writeUInt32LE(24)
      attributes.writeBigUInt64LE(BigInt(pointer(descriptor)), 8)
      return action(attributes)
    } finally { kernel.LocalFree(pointer(descriptor)) }
  }
  return {
    noReparse(pathname: string) { if (!(attributes(pathname) & 0x10)) fail() },
    create(pathname: string, directory: boolean) {
      const name = path.win32.basename(pathname)
      if (!name || /[ .]$/.test(name) || /[<>:"|?*\x00-\x1f]/.test(name)) fail()
      return withDirectories(path.win32.dirname(pathname), 0x80, () => withCreationSecurity(directory, attributes => {
        const namespaced = wide(path.toNamespacedPath(pathname))
        if (directory) {
          if (!kernel.CreateDirectoryW(namespaced, attributes)) {
            const code = kernel.GetLastError()
            nativeError('create private directory', code === 0 && kernel.GetFileAttributesW(namespaced) !== 0xffffffff ? 183 : code)
          }
          withDirectories(pathname, 0x20080, handle => this.verify(pathname, true, handle))
        } else {
          const raw = kernel.CreateFileW(namespaced,
            0xc0020080, 3, attributes, 1, 0x00200000, null) // READ|WRITE|READ_CONTROL, CREATE_NEW
          if (raw === 0n || raw === 0xffffffffffffffffn) {
            const code = kernel.GetLastError()
            nativeError('create private file', code === 0 && kernel.GetFileAttributesW(namespaced) !== 0xffffffff ? 80 : code)
          }
          const handle = Number(raw) as Pointer
          try { this.verify(pathname, false, handle) }
          finally { if (!kernel.CloseHandle(handle)) nativeError('close new private file', kernel.GetLastError()) }
        }
      }))
    },
    provision(pathname: string) {
      if (path.win32.dirname(pathname) === pathname) fail()
      // READ_CONTROL|WRITE_DAC, never WRITE_OWNER or SACL access.
      return withDirectories(pathname, 0x60080, handle => {
        const owner = Buffer.alloc(8), original = Buffer.alloc(8)
        const ownerResult = security.GetSecurityInfo(handle, 1, 1, owner, null, null, null, original)
        if (ownerResult !== 0) nativeError('read directory owner', ownerResult)
        try {
          if (sidString(pointer(owner)) !== userSid) throw new Error('Private directory has a different owner')
        } finally { kernel.LocalFree(pointer(original)) }
        const descriptor = Buffer.alloc(8), dacl = Buffer.alloc(8)
        const present = Buffer.alloc(4), defaulted = Buffer.alloc(4)
        if (!security.ConvertStringSecurityDescriptorToSecurityDescriptorW(
          wide(`D:P(A;OICI;FA;;;${userSid})(A;OICI;FA;;;SY)`), 1, descriptor, null)) nativeError('build directory DACL', kernel.GetLastError())
        try {
          if (!security.GetSecurityDescriptorDacl(pointer(descriptor), present, dacl, defaulted) ||
            !present.readUInt32LE() || !pointer(dacl)) nativeError('read provisioned DACL', kernel.GetLastError())
          const result = security.SetSecurityInfo(handle, 1, 0x80000004, null, null, pointer(dacl), null)
          if (result !== 0) nativeError('set protected directory DACL', result)
          this.verify(pathname, true, handle)
        } finally { kernel.LocalFree(pointer(descriptor)) }
      })
    },
    verify(pathname: string, directory: boolean, handle?: Pointer) {
      if (!!(attributes(pathname) & 0x10) !== directory) fail()
      const owner = Buffer.alloc(8), dacl = Buffer.alloc(8), descriptor = Buffer.alloc(8)
      // SE_FILE_OBJECT, OWNER|DACL; never request/alter SACL. Provisioning
      // rechecks security on its exact held object rather than reopening a name.
      const result = handle === undefined
        ? security.GetNamedSecurityInfoW(wide(path.toNamespacedPath(pathname)), 1, 5, owner, null, dacl, null, descriptor)
        : security.GetSecurityInfo(handle, 1, 5, owner, null, dacl, null, descriptor)
      if (result !== 0) fail()
      try {
        if (sidString(pointer(owner)) !== userSid || !pointer(dacl)) fail()
        const control = Buffer.alloc(2), revision = Buffer.alloc(4), info = Buffer.alloc(12)
        if (!security.GetSecurityDescriptorControl(pointer(descriptor), control, revision) ||
          (directory && !(control.readUInt16LE() & 0x1000)) || // SE_DACL_PROTECTED
          !security.GetAclInformation(pointer(dacl), info, info.length, 2)) fail()
        let userAllowed = false
        for (let index = 0; index < info.readUInt32LE(); index++) {
          const ace = Buffer.alloc(8)
          if (!security.GetAce(pointer(dacl), index, ace)) fail()
          const address = pointer(ace)
          // Only ordinary full-control allow ACEs for this user and SYSTEM.
          // Reject inherit-only ACEs: they do not grant this object access.
          if (ffiRead.u8(address) !== 0 || (ffiRead.u8(address, 1) & 8) ||
            ffiRead.u16(address, 2) < 20 || ffiRead.u32(address, 4) !== 0x1f01ff) fail()
          const sid = sidString((address + 8) as Pointer)
          if (sid !== userSid && sid !== 'S-1-5-18') fail()
          if (sid === userSid) userAllowed = true
        }
        if (!userAllowed) fail()
      } finally { kernel.LocalFree(pointer(descriptor)) }
    },
  }
}
let nativeVerifier: ReturnType<typeof windowsVerifier> | undefined
const winVerifier = () => nativeVerifier ??= windowsVerifier()

export const nativeWindowsPrivateAcl: WindowsPrivateAcl = {
  verifyNoReparse(directory) { winVerifier().noReparse(directory) },
  createDirectory(directory) { winVerifier().create(directory, true) },
  createFile(file) { winVerifier().create(file, false) },
  provisionDirectory(directory) { winVerifier().provision(directory) },
  verifyDirectory(directory) { winVerifier().verify(directory, true) },
  verifyFile(file) { winVerifier().verify(file, false) },
  syncDirectory(directory) {
    // FlushFileBuffers on directories is unsupported. SQLite FULL commits flush
    // the journal and database file; persistence separately checks that contract.
    // This is a permission barrier, not a power-loss namespace durability claim.
    this.verifyDirectory(directory)
  },
}

function runMacAclTool(executable: string, args: string[], label: string): string {
  const result = spawnSync(executable, args, { encoding: 'utf8', timeout: 5_000, env: { LC_ALL: 'C' } })
  if (result.error || result.status !== 0) {
    throw new Error(`${label}: ${result.error?.message ?? result.stderr?.trim() ?? 'host command failed'}`)
  }
  return result.stdout ?? ''
}

/** Darwin Libc contract seam, independent of Linux libacl's different return values. */
export interface MacPrivateAclNative {
  getFd(fd: number, type: number): number | null
  valid(acl: number): number
  getEntry(acl: number, entry: number, output: Buffer): number
  free(acl: number): number
  errno(): number
}

function loadMacPrivateAclNative(): MacPrivateAclNative {
  if (process.platform !== 'darwin') throw new Error('macOS ACL capability is unavailable on this host')
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    acl_get_fd_np: { args: ['i32', 'i32'], returns: 'ptr' },
    acl_valid: { args: ['ptr'], returns: 'i32' },
    acl_get_entry: { args: ['ptr', 'i32', 'ptr'], returns: 'i32' },
    acl_free: { args: ['ptr'], returns: 'i32' },
    __error: { args: [], returns: 'ptr' },
  })
  return {
    getFd(fd, type) {
      const acl = symbols.acl_get_fd_np(fd, type)
      return acl === null ? null : Number(acl)
    },
    valid: acl => symbols.acl_valid(acl as Pointer),
    getEntry: (acl, entry, output) => symbols.acl_get_entry(acl as Pointer, entry, output),
    free: acl => symbols.acl_free(acl as Pointer),
    errno: () => ffiRead.i32(symbols.__error()!),
  }
}

/** Each call rereads the held object's ACL; only DLL symbols are retained.
 * Apple Libc posix1e/acl_entry.c: FIRST_ENTRY=0 returns 0 for an entry,
 * -1/EINVAL for no entry. Validate first: invalid ACLs also yield EINVAL.
 * posix1e/acl_file.c + gen/filesec.c: absent FILESEC_ACL yields NULL/ENOENT.
 * A held, fstat-checked descriptor makes this absence distinct from a missing path.
 * Sources: Apple Libc-1752.100.10 (71bbe350ab79eef58113991d817ccc6165061a64),
 * posix1e/{acl.c,acl_entry.c,acl_file.c}, gen/filesec.c, include/sys/acl.h.
 * https://github.com/apple-oss-distributions/Libc/tree/Libc-1752.100.10
 */
export function createMacPrivateAcl(load: () => MacPrivateAclNative = loadMacPrivateAclNative): MacPrivateAcl {
  let native: MacPrivateAclNative | undefined
  const verify = (item: string) => {
    native ??= load()
    const fd = openSync(item, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd)
      if (!stat.isDirectory() && !stat.isFile()) throw new Error('Unsafe recovery ACL object')
      const acl = native.getFd(fd, 0x100) // ACL_TYPE_EXTENDED
      if (acl === null || acl === 0) {
        const errno = native.errno()
        if (errno === 2) return // ENOENT means absent ACL on this valid descriptor.
        throw new Error(`Could not inspect recovery ACLs (Darwin errno ${errno})`)
      }
      try {
        if (native.valid(acl) !== 0) throw new Error(`Invalid recovery ACL (Darwin errno ${native.errno()})`)
        const status = native.getEntry(acl, 0, Buffer.alloc(8)) // ACL_FIRST_ENTRY
        if (status === 0) throw new Error('Recovery item has an extended ACL and is not owner-private')
        const errno = native.errno()
        if (status !== -1 || errno !== 22) throw new Error(`Could not inspect recovery ACL entry (Darwin errno ${errno})`)
      } finally {
        if (native.free(acl) !== 0) throw new Error(`Could not release recovery ACL (Darwin errno ${native.errno()})`)
      }
    } finally { closeSync(fd) }
  }
  return {
    provisionDirectory(directory) {
      // Darwin acl_delete_file_np is ENOTSUP; only newly created directories
      // enter this path. Repeated verification never starts a subprocess.
      runMacAclTool('/bin/chmod', ['-N', directory], 'Could not remove inherited recovery ACLs')
      chmodSync(directory, 0o700)
      verify(directory)
    },
    verifyDirectory: verify,
    verifyFile: verify,
  }
}

export const nativeMacPrivateAcl: MacPrivateAcl = createMacPrivateAcl()

function sameHeldNode(held: HeldDirectory, stat: Awaited<ReturnType<FileHandle['stat']>>): boolean {
  return stat.isDirectory() && BigInt(stat.dev) === held.dev && BigInt(stat.ino) === held.ino
}

function normalizedWindowsPath(value: string): string {
  const dos = value.replace(/^\\\\\?\\/, '')
  const rooted = /^[a-z]:$/i.test(dos) ? `${dos}\\` : dos
  return path.resolve(rooted).replaceAll('/', '\\').replace(/[\\]+$/, '').toLowerCase()
}

/**
 * Private recovery storage adapter. Linux keeps descriptor-relative /proc paths;
 * macOS uses held no-follow directory handles plus canonical absolute-path checks;
 * Windows additionally provisions and re-reads an explicit owner-private DACL.
 */
export function createEditorPrivateStorage(
  workspaceRoot: string,
  configuredState: string,
  options: EditorPrivateStorageOptions = {},
) {
  const platform = options.platform ?? process.platform
  const acl = options.windowsAcl ?? nativeWindowsPrivateAcl
  const macAcl = options.macAcl ?? nativeMacPrivateAcl
  const within = (root: string, target: string) => {
    const relative = path.relative(root, target)
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  }
  const canonicalEqual = (a: string, b: string) => platform === 'win32'
    ? normalizedWindowsPath(a) === normalizedWindowsPath(b)
    : a === b

  // Only the existing ancestor ABOVE configuredState is trusted to contain OS
  // aliases (/var on macOS, short temp names on Windows). Resolve it once;
  // configuredState and every private descendant still enter no-follow checks.
  let ancestor: Promise<{ spelling: string; physical: string; state: string; dev: bigint; ino: bigint }> | undefined
  const pinned = new Map<string, string>()
  const pin = (pathname: string, dev: bigint, ino: bigint) => {
    const key = platform === 'win32' ? normalizedWindowsPath(pathname) : pathname
    const identity = `${dev}:${ino}`
    if (pinned.has(key) && pinned.get(key) !== identity) throw new Error('Recovery directory path was replaced')
    pinned.set(key, identity)
  }
  async function trustedAncestor() {
    ancestor ??= (async () => {
      if (!path.isAbsolute(configuredState) || path.dirname(configuredState) === configuredState)
        throw new Error('Editor state path must name an absolute private directory')
      let spelling = path.dirname(configuredState)
      for (;;) {
        try {
          const physical = await realpath(spelling)
          const stat = await lstat(physical, { bigint: true })
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe recovery ancestor')
          return { spelling, physical, state: path.join(physical, path.relative(spelling, configuredState)),
            dev: stat.dev, ino: stat.ino }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          // A dangling alias is not a missing trusted ancestor.
          try { await lstat(spelling); throw new Error('Unsafe recovery ancestor alias') }
          catch (statError) { if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError }
          const parent = path.dirname(spelling)
          if (parent === spelling) throw error
          spelling = parent
        }
      }
    })()
    const result = await ancestor
    // Windows short names are spelling aliases, not reparse points. Check the
    // lexical trusted ancestry as well as the physical walk, so canonicalizing
    // RUNNER~1 cannot accidentally admit a junction in that ancestry.
    if (platform === 'win32') {
      for (let entry = result.spelling; ; entry = path.dirname(entry)) {
        acl.verifyNoReparse(entry)
        if (path.dirname(entry) === entry) break
      }
    }
    const stat = await lstat(result.physical, { bigint: true })
    if (!canonicalEqual(await realpath(result.spelling), result.physical) || stat.isSymbolicLink() ||
      !stat.isDirectory() || stat.dev !== result.dev || stat.ino !== result.ino)
      throw new Error('Trusted recovery ancestor changed')
    return result
  }

  async function openRecoveryDirectory(rootIdentity: string, create: boolean, signal?: AbortSignal): Promise<EditorPrivateDirectory> {
    if (!['linux', 'darwin', 'win32'].includes(platform)) throw new Error('Private editor recovery is unavailable on this host')
    if ((platform === 'linux' || platform === 'darwin') && (process.getuid?.() === undefined || !constants.O_NOFOLLOW || !constants.O_DIRECTORY))
      throw new Error('Safe no-follow private recovery capability is unavailable')
    const root = await realpath(workspaceRoot)
    const trusted = await trustedAncestor()
    if (within(root, trusted.state) || within(root, trusted.physical) || within(root, configuredState) || within(workspaceRoot, configuredState))
      throw new Error('Editor state must be outside the workspace')

    const handles: HeldDirectory[] = []
    const acquired: FileHandle[] = []
    let closed = false
    const acquire = async (entry: string) => {
      const handle = await open(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      acquired.push(handle) // Own it before stat/realpath/ACL checks can throw.
      return handle
    }
    const closeAll = async () => {
      closed = true
      const results = await Promise.allSettled(acquired.splice(0).reverse().map(handle => handle.close()))
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Could not close recovery directories')
    }
    const filesystemRoot = path.parse(trusted.state).root
    if (!filesystemRoot || !path.isAbsolute(configuredState)) throw new Error('Editor state path must be absolute')
    let current = filesystemRoot
    let fd: FileHandle | undefined
    try {
      if (platform === 'linux' || platform === 'darwin') {
        fd = await acquire(current)
        const first = await fd.stat()
        handles.push({ path: current, handle: fd, dev: BigInt(first.dev), ino: BigInt(first.ino) })
      } else {
        const first = await lstat(current, { bigint: true })
        if (!first.isDirectory() || first.isSymbolicLink()) throw new Error('Recovery filesystem root is unsafe')
        const canonical = await realpath(current)
        if (!canonicalEqual(current, canonical)) throw new Error('Recovery filesystem root is not canonical')
        acl.verifyNoReparse(canonical)
        current = canonical
        handles.push({ path: current, dev: first.dev, ino: first.ino })
      }
      const verifyHeldPaths = async () => {
        if (closed) throw new Error('Recovery directory is closed')
        await trustedAncestor()
        for (const held of handles) {
          if (held.handle) {
            const descriptor = await held.handle.stat()
            if (!sameHeldNode(held, descriptor)) throw new Error('Held recovery directory changed')
          }
          if (platform !== 'linux') {
            const stat = await lstat(held.path, { bigint: true })
            const canonical = await realpath(held.path)
            if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== held.dev || stat.ino !== held.ino ||
              !canonicalEqual(held.path, canonical)) throw new Error('Recovery directory path was replaced')
            if (platform === 'win32') acl.verifyNoReparse(held.path)
          }
        }
      }
      const parts = path.relative(filesystemRoot, trusted.state).split(path.sep).filter(Boolean)
      parts.push('editor-recovery', rootIdentity)
      for (let index = 0; index < parts.length; index++) {
        signal?.throwIfAborted()
        await verifyHeldPaths()
        const candidate = path.join(current, parts[index]!)
        const privatePart = index >= parts.length - 3
        let created = false
        if (create) {
          try {
            if (platform === 'win32') acl.createDirectory(candidate)
            else await mkdir(candidate, { mode: 0o700 })
            created = true
          }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }

        if (platform === 'win32') {
          const stat = await lstat(candidate, { bigint: true })
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Recovery path contains a reparse point or non-directory')
          const canonical = await realpath(candidate)
          if (!canonicalEqual(candidate, canonical) || within(root, canonical)) throw new Error('Recovery path is not canonical or is inside the workspace')
          if (privatePart) {
            if (created) acl.provisionDirectory(canonical)
            else acl.verifyDirectory(canonical)
          }
          pin(canonical, stat.dev, stat.ino)
          handles.push({ path: canonical, dev: BigInt(stat.dev), ino: BigInt(stat.ino) })
          current = canonical
        } else {
          if (!fd) throw new Error('Missing recovery directory descriptor')
          const entry = platform === 'linux' ? `/proc/self/fd/${fd.fd}/${parts[index]!}` : candidate
          await verifyHeldPaths()
          const next = await acquire(entry)
          const stat = await next.stat()
          const canonical = await realpath(platform === 'linux' ? `/proc/self/fd/${next.fd}` : candidate)
          if (!stat.isDirectory() || (platform === 'darwin' && !canonicalEqual(candidate, canonical)) ||
            within(root, canonical) || (privatePart && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700))) {
            throw new Error('Recovery directories must be owner-private and outside the workspace')
          }
          pin(canonical, BigInt(stat.dev), BigInt(stat.ino))
          handles.push({ path: canonical, handle: next, dev: BigInt(stat.dev), ino: BigInt(stat.ino) })
          if (platform === 'darwin' && privatePart) {
            if (created) macAcl.provisionDirectory(canonical)
            else macAcl.verifyDirectory(canonical)
          }
          fd = next
          current = canonical
        }
      }

      const location = platform === 'linux' ? `/proc/self/fd/${handles.at(-1)!.handle!.fd}` : current
      const verify = async () => {
        await verifyHeldPaths()
        if (platform !== 'linux') {
          for (let i = Math.max(0, handles.length - 3); i < handles.length; i++) {
            const held = handles[i]!
            if (platform === 'win32') acl.verifyDirectory(held.path)
            if (platform === 'darwin') {
              macAcl.verifyDirectory(held.path)
              const currentStat = await lstat(held.path, { bigint: true })
              if (currentStat.uid !== BigInt(process.getuid!()) || (currentStat.mode & 0o777n) !== 0o700n) {
                throw new Error('Recovery directory is not owner-private')
              }
            }
          }
        }
      }
      await verify()
      return {
        location, rootIdentity,
        verify,
        async sync() {
          await verify()
          if (platform === 'win32') acl.syncDirectory(current)
          else await handles.at(-1)!.handle!.sync()
          await verify()
        },
        close: closeAll,
      }
    } catch (error) {
      try { await closeAll() } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Recovery directory operation and cleanup failed')
      }
      throw error
    }
  }

  async function verifyPrivateFile(filename: string): Promise<void> {
    const stat = await lstat(filename, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('Unsafe recovery file')
    if (platform === 'win32') {
      acl.verifyFile(filename)
      return
    }
    if (platform === 'darwin') macAcl.verifyFile(filename)
    const uid = process.getuid?.()
    if (uid === undefined || stat.uid !== BigInt(uid) || (stat.mode & 0o777n) !== 0o600n) {
      throw new Error('Recovery files must be owner-private')
    }
  }

  async function createPrivateFile(filename: string): Promise<FileHandle> {
    if (platform !== 'win32') return open(filename, 'wx', 0o600)
    acl.createFile(filename)
    // Native CREATE_NEW installed owner/DACL before publication. Reopen without
    // truncation, bind to the admitted inode, and retain fresh file validation.
    await verifyPrivateFile(filename)
    const before = await lstat(filename, { bigint: true })
    const handle = await open(filename, constants.O_RDWR)
    try {
      const stat = await handle.stat({ bigint: true })
      if (stat.dev !== before.dev || stat.ino !== before.ino || !stat.isFile() || stat.nlink !== 1n)
        throw new Error('Private file changed during open')
      await verifyPrivateFile(filename)
      return handle
    } catch (error) { await handle.close(); throw error }
  }

  function prepareSqliteJournal(filename: string): void {
    if (platform !== 'win32') return
    const journal = `${filename}-journal`
    try { acl.createFile(journal) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    const stat = lstatSync(journal, { bigint: true })
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n) throw new Error('Unsafe recovery journal')
    acl.verifyFile(journal)
  }

  return { platform, openRecoveryDirectory, verifyPrivateFile, createPrivateFile, prepareSqliteJournal }
}
