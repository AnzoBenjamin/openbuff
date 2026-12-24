import nodeFs from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { throwIfAborted, withFilesystemSlot } from './concurrency'
import { hasHostProcessFileSystem } from '../services/host-filesystem'
import type { BigIntStats } from 'node:fs'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'

const LIMITS = { files: 64, depth: 32, directories: 256, roots: 16, manifestBytes: 512_000 } as const

const sameGeneration = (left: BigIntStats, right: BigIntStats) =>
  left.isFile() && right.isFile() && left.dev === right.dev && left.ino === right.ino &&
  left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs

async function readNativeCargoManifest(manifestPath: string, expected: BigIntStats, signal?: AbortSignal): Promise<Buffer> {
  throwIfAborted(signal)
  const handle = await fs.open(manifestPath,
    nodeFs.constants.O_RDONLY | nodeFs.constants.O_NOFOLLOW | nodeFs.constants.O_NONBLOCK)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!sameGeneration(opened, expected) || opened.size > BigInt(LIMITS.manifestBytes))
      throw new Error('Cargo manifest changed or is not a bounded regular file.')
    const bytes = Buffer.alloc(Number(opened.size))
    let offset = 0
    while (offset < bytes.length) {
      throwIfAborted(signal)
      const result = await handle.read(bytes, offset, Math.min(65_536, bytes.length - offset), offset)
      if (result.bytesRead === 0) throw new Error('Cargo manifest ended during bounded read.')
      offset += result.bytesRead
    }
    throwIfAborted(signal)
    if (!sameGeneration(await handle.stat({ bigint: true }), opened))
      throw new Error('Cargo manifest changed during bounded read.')
    return bytes
  } finally { await handle.close() }
}

type Identity = Readonly<{ dev: string; ino: string }>
export type CargoHookOwner = Readonly<{
  root: string
  canonicalRoot: string
  rootIdentity: Identity
  manifestIdentity: Identity
  manifest: string
  /** Sorted project-relative changed paths for which this is the nearest manifest. */
  files: readonly string[]
  absentManifests: readonly string[]
  assertCurrent(): Promise<void>
}>

/** Invocation-local discovery hints, never compiler provenance or execution authority. */
export async function discoverCargoHookOwners(options: {
  cwd: string
  files: readonly string[]
  fileSystem?: CodebuffFileSystem
  signal?: AbortSignal
}): Promise<readonly CargoHookOwner[]> {
  const files = [...new Set(options.files.filter(file => file.endsWith('.rs')))].sort()
  if (!files.length) return []
  if (files.length > LIMITS.files) throw new Error('Cargo ownership changed-file budget exceeded.')
  const io = options.fileSystem ?? fs
  if (options.fileSystem && !hasHostProcessFileSystem(options.fileSystem))
    throw new Error('Bounded Cargo ownership reads are unavailable for this custom filesystem view.')
  if (!io.lstat) throw new Error('Cargo ownership requires a no-follow filesystem observation capability.')
  const read = <T>(operation: () => Promise<T>) => withFilesystemSlot(operation, options.signal)
  const active = () => throwIfAborted(options.signal)
  const identity = (stat: { dev: bigint; ino: bigint }): Identity => ({ dev: String(stat.dev), ino: String(stat.ino) })
  const sameIdentity = (a: Identity, b: Identity) => a.dev === b.dev && a.ino === b.ino
  active()
  const checkout = String(await read(() => io.realpath(options.cwd)))
  const checkoutIdentity = identity(await read(() => io.stat(checkout, { bigint: true })))
  const owners = new Map<string, { owner: CargoHookOwner; files: string[]; absent: Set<string> }>()
  const probes = new Map<string, CargoHookOwner | undefined>()
  for (const file of files) {
    active()
    if (path.isAbsolute(file) || /[\\:\x00-\x1f\x7f]/.test(file) ||
        file.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Cargo ownership requires normalized repository-relative changed paths.')
    }
    const parts = file.split('/')
    if (parts.length - 1 > LIMITS.depth) throw new Error('Cargo ownership ancestry depth exceeded.')
    let directory = path.dirname(file)
    const absent: string[] = []
    for (;;) {
      active()
      const root = directory === '.' ? '' : directory
      if (!probes.has(root)) {
        if (probes.size >= LIMITS.directories) throw new Error('Cargo ownership directory budget exceeded.')
        // Reserve before issuing I/O, including confirmed-absent ancestors.
        probes.set(root, undefined)
        const canonicalRoot = path.join(checkout, root)
        const manifestPath = path.join(canonicalRoot, 'Cargo.toml')
        let before: BigIntStats
        try {
          const directoryInfo = await read(() => io.lstat!(canonicalRoot, { bigint: true }))
          if (!directoryInfo.isDirectory() || String(await read(() => io.realpath(canonicalRoot))) !== canonicalRoot) {
            throw new Error('Cargo ownership must not traverse symbolic links or non-directories.')
          }
          before = await read(() => io.lstat!(manifestPath, { bigint: true }))
        } catch (error) {
          active()
          const code = (error as NodeJS.ErrnoException).code
          if (code !== 'ENOENT') throw new Error('Nearest Cargo manifest or directory could not be observed without aliases.')
          if (!root) throw new Error('No owning Cargo manifest was observed for a changed Rust source.')
          absent.push(manifestPath)
          directory = path.dirname(directory)
          continue
        }
        if (!before.isFile() || before.size > BigInt(LIMITS.manifestBytes)) {
          throw new Error('Nearest Cargo manifest is not a bounded regular file.')
        }
        if (String(await read(() => io.realpath(canonicalRoot))) !== canonicalRoot ||
            String(await read(() => io.realpath(manifestPath))) !== manifestPath) {
          throw new Error('Cargo ownership must not traverse symbolic links.')
        }
        const rootIdentity = identity(await read(() => io.stat(canonicalRoot, { bigint: true })))
        const manifestBytes = await read(() => readNativeCargoManifest(manifestPath, before, options.signal))
        const manifest = new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)
        if (manifestBytes.byteLength !== Number(before.size)) throw new Error('Cargo manifest changed during discovery.')
        const assertCurrent = async () => {
          active()
          if (String(await read(() => io.realpath(options.cwd))) !== checkout ||
              !sameIdentity(identity(await read(() => io.stat(checkout, { bigint: true }))), checkoutIdentity) ||
              String(await read(() => io.realpath(canonicalRoot))) !== canonicalRoot ||
              !sameIdentity(identity(await read(() => io.stat(canonicalRoot, { bigint: true }))), rootIdentity) ||
              String(await read(() => io.realpath(manifestPath))) !== manifestPath) {
            throw new Error('Cargo ownership root changed after discovery.')
          }
          const after = await read(() => io.stat(manifestPath, { bigint: true }))
          if (!after.isFile() || !sameIdentity(identity(after), identity(before)) || after.size !== before.size ||
              after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
            throw new Error('Cargo manifest generation changed after discovery.')
          }
          active()
        }
        await assertCurrent()
        probes.set(root, Object.freeze({ root, canonicalRoot, rootIdentity: Object.freeze(rootIdentity),
          manifestIdentity: Object.freeze(identity(before)), manifest, files: [], absentManifests: [], assertCurrent }))
      }
      const owner = probes.get(root)
      if (owner) {
        const selection = owners.get(root) ?? { owner, files: [], absent: new Set<string>() }
        selection.files.push(file)
        for (const missing of absent) selection.absent.add(missing)
        owners.set(root, selection)
        if (owners.size > LIMITS.roots) throw new Error('Cargo ownership package budget exceeded.')
        break
      }
      if (!root) throw new Error('No owning Cargo manifest was observed for a changed Rust source.')
      absent.push(path.join(checkout, root, 'Cargo.toml'))
      directory = path.dirname(directory)
    }
  }
  active()
  const result = [...owners.keys()].sort().map(root => {
    const { owner, files, absent } = owners.get(root)!
    const absentManifests = Object.freeze([...absent].sort())
    return Object.freeze({ ...owner, files: Object.freeze(files), absentManifests, async assertCurrent() {
      await owner.assertCurrent()
      for (const manifest of absentManifests) {
        active()
        try { await read(() => io.lstat!(manifest)); }
        catch (error) {
          active()
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw new Error('Cargo ownership absence could not be reobserved.')
        }
        throw new Error('A nearer Cargo manifest appeared after ownership discovery.')
      }
    } })
  })
  for (const owner of result) await owner.assertCurrent()
  return Object.freeze(result)
}
