import { spawnSync } from 'node:child_process'
import { chmodSync, constants } from 'node:fs'
import { lstat, mkdir, open, realpath, type FileHandle } from 'node:fs/promises'
import path from 'node:path'

import { getCliEnv } from '../utils/env'

export interface WindowsPrivateAcl {
  verifyNoReparse(pathname: string): void
  provisionDirectory(directory: string): void
  verifyDirectory(directory: string): void
  verifyFile(file: string): void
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

const windowsAclScript = String.raw`
$ErrorActionPreference = 'Stop'
$p = $env:OPENBUFF_PRIVATE_ACL_PATH
$operation = $env:OPENBUFF_PRIVATE_ACL_OPERATION
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$item = Get-Item -LiteralPath $p -Force
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point refused' }
if ($operation -eq 'sync') {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class OpenbuffDirectoryFlush {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool FlushFileBuffers(SafeFileHandle handle);
}
'@
  $handle = [OpenbuffDirectoryFlush]::CreateFile($p, 0x40000000, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
  if ($handle.IsInvalid) { throw 'Could not open recovery directory for flush' }
  try { if (-not [OpenbuffDirectoryFlush]::FlushFileBuffers($handle)) { throw 'Could not flush recovery directory metadata' } }
  finally { $handle.Dispose() }
}
$acl = Get-Acl -LiteralPath $p
$ownerSid = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value
if ($operation -eq 'provision') {
  if ($ownerSid -ne $sid) { throw 'Private directory has a different owner' }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleAll($rule) }
  $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
  $propagation = [Security.AccessControl.PropagationFlags]::None
  $allow = [Security.AccessControl.AccessControlType]::Allow
  $full = [Security.AccessControl.FileSystemRights]::FullControl
  $acl.AddAccessRule((New-Object -TypeName Security.AccessControl.FileSystemAccessRule -ArgumentList @($sid, $full, $inherit, $propagation, $allow)))
  $acl.AddAccessRule((New-Object -TypeName Security.AccessControl.FileSystemAccessRule -ArgumentList @('S-1-5-18', $full, $inherit, $propagation, $allow)))
  $acl.SetOwner([Security.Principal.SecurityIdentifier]$sid)
  Set-Acl -LiteralPath $p -AclObject $acl
  $acl = Get-Acl -LiteralPath $p
  $ownerSid = ([Security.Principal.NTAccount]$acl.Owner).Translate([Security.Principal.SecurityIdentifier]).Value
}
$directory = $item.PSIsContainer
$protected = $acl.AreAccessRulesProtected
$rules = @()
foreach ($rule in @($acl.Access)) {
  $ruleSid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
  $rules += [pscustomobject]@{ sid = $ruleSid; allow = ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow); full = ($rule.FileSystemRights -eq [Security.AccessControl.FileSystemRights]::FullControl) }
}
[pscustomobject]@{ sid = $sid; owner = $ownerSid; directory = $directory; protected = $protected; rules = $rules } | ConvertTo-Json -Compress -Depth 4
`

function powershellAcl(pathname: string, operation: 'provision' | 'verify' | 'sync'): {
  sid: string; owner: string; directory: boolean; protected: boolean
  rules: Array<{ sid: string; allow: boolean; full: boolean }>
} {
  const env = getCliEnv()
  const systemRoot = env.SystemRoot ?? env.WINDIR
  if (!systemRoot) throw new Error('Windows private ACL capability is unavailable')
  const executable = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const childEnv: NodeJS.ProcessEnv = {}
  for (const name of ['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP', 'USERPROFILE'] as const) {
    const value = env[name]
    if (value !== undefined) childEnv[name] = value
  }
  childEnv.OPENBUFF_PRIVATE_ACL_PATH = pathname
  childEnv.OPENBUFF_PRIVATE_ACL_OPERATION = operation
  const result = spawnSync(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsAclScript], {
    encoding: 'utf8', env: childEnv, timeout: 5_000, windowsHide: true,
  })
  if (result.error || result.status !== 0 || !result.stdout?.trim()) {
    throw new Error(`Owner-private Windows ACL verification failed: ${result.error?.message ?? result.stderr?.trim() ?? 'PowerShell ACL operation failed'}`)
  }
  try { return JSON.parse(result.stdout.trim()) } catch { throw new Error('Windows ACL verifier returned malformed output') }
}

export const nativeWindowsPrivateAcl: WindowsPrivateAcl = {
  verifyNoReparse(directory) {
    const result = powershellAcl(directory, 'verify')
    if (!result.directory) throw new Error('Recovery path component is not a Windows directory')
  },
  provisionDirectory(directory) {
    verifyWindowsAcl(powershellAcl(directory, 'provision'), true, true)
  },
  verifyDirectory(directory) {
    verifyWindowsAcl(powershellAcl(directory, 'verify'), true, true)
  },
  verifyFile(file) {
    verifyWindowsAcl(powershellAcl(file, 'verify'), false, false)
  },
  syncDirectory(directory) {
    powershellAcl(directory, 'sync')
  },
}

function runMacAclTool(executable: string, args: string[], label: string): string {
  const result = spawnSync(executable, args, { encoding: 'utf8', timeout: 5_000, env: { LC_ALL: 'C' } })
  if (result.error || result.status !== 0) {
    throw new Error(`${label}: ${result.error?.message ?? result.stderr?.trim() ?? 'host command failed'}`)
  }
  return result.stdout ?? ''
}

export const nativeMacPrivateAcl: MacPrivateAcl = {
  provisionDirectory(directory) {
    runMacAclTool('/bin/chmod', ['-N', directory], 'Could not remove inherited recovery ACLs')
    chmodSync(directory, 0o700)
    this.verifyDirectory(directory)
  },
  verifyDirectory(directory) {
    verifyNoMacAcl(directory)
  },
  verifyFile(file) {
    verifyNoMacAcl(file)
  },
}

function verifyNoMacAcl(item: string): void {
  const output = runMacAclTool('/bin/ls', ['-lde', item], 'Could not inspect recovery ACLs')
  const firstLine = output.split(/\r?\n/, 1)[0] ?? ''
  if (/^[-dlcbps][rwxStTs-]{9}\+/.test(firstLine) || /^\s+\d+:\s/m.test(output)) {
    throw new Error('Recovery item has an extended ACL and is not owner-private')
  }
}

function verifyWindowsAcl(result: ReturnType<typeof powershellAcl>, directory: boolean, protectedDacl: boolean): void {
  const allowedSids = new Set([result.sid, 'S-1-5-18'])
  if (result.owner !== result.sid || result.directory !== directory ||
    (protectedDacl && !result.protected) || !Array.isArray(result.rules) ||
    !result.rules.some(rule => rule.sid === result.sid) ||
    result.rules.some(rule => !allowedSids.has(rule.sid) || !rule.allow || !rule.full)) {
    throw new Error('Recovery path does not have an owner-private Windows ACL')
  }
}

function sameHeldNode(held: HeldDirectory, stat: Awaited<ReturnType<FileHandle['stat']>>): boolean {
  return stat.isDirectory() && BigInt(stat.dev) === held.dev && BigInt(stat.ino) === held.ino
}

function normalizedWindowsPath(value: string): string {
  return path.resolve(value).replace(/^\\\\\?\\/, '').replaceAll('/', '\\').replace(/[\\]+$/, '').toLowerCase()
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

  async function openRecoveryDirectory(rootIdentity: string, create: boolean, signal?: AbortSignal): Promise<EditorPrivateDirectory> {
    if (!['linux', 'darwin', 'win32'].includes(platform)) throw new Error('Private editor recovery is unavailable on this host')
    if ((platform === 'linux' || platform === 'darwin') && (process.getuid?.() === undefined || !constants.O_NOFOLLOW || !constants.O_DIRECTORY))
      throw new Error('Safe no-follow private recovery capability is unavailable')
    const root = await realpath(workspaceRoot)
    if (within(root, configuredState) || within(workspaceRoot, configuredState)) throw new Error('Editor state must be outside the workspace')

    const handles: HeldDirectory[] = []
    const filesystemRoot = path.parse(configuredState).root
    if (!filesystemRoot || !path.isAbsolute(configuredState)) throw new Error('Editor state path must be absolute')
    let current = filesystemRoot
    let fd: FileHandle | undefined
    if (platform === 'linux' || platform === 'darwin') {
      fd = await open(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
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
    const parts = path.relative(filesystemRoot, configuredState).split(path.sep).filter(Boolean)
    parts.push('editor-recovery', rootIdentity)
    try {
      for (let index = 0; index < parts.length; index++) {
        signal?.throwIfAborted()
        await verifyHeldPaths()
        const candidate = path.join(current, parts[index]!)
        const privatePart = index >= parts.length - 3
        let created = false
        if (create) {
          try { await mkdir(candidate, { mode: 0o700 }); created = true }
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
          handles.push({ path: canonical, dev: BigInt(stat.dev), ino: BigInt(stat.ino) })
          current = canonical
        } else {
          if (!fd) throw new Error('Missing recovery directory descriptor')
          const entry = platform === 'linux' ? `/proc/self/fd/${fd.fd}/${parts[index]!}` : candidate
          await verifyHeldPaths()
          const next = await open(entry, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
          const stat = await next.stat()
          const canonical = await realpath(platform === 'linux' ? `/proc/self/fd/${next.fd}` : candidate)
          if (!stat.isDirectory() || (platform === 'darwin' && !canonicalEqual(candidate, canonical)) ||
            within(root, canonical) || (privatePart && (stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700))) {
            await next.close(); throw new Error('Recovery directories must be owner-private and outside the workspace')
          }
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
        async close() {
          for (const held of handles.reverse()) await held.handle?.close()
        },
      }
    } catch (error) {
      for (const held of handles.reverse()) await held.handle?.close()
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

  return { platform, openRecoveryDirectory, verifyPrivateFile }
}
