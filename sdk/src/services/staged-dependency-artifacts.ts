import { constants, promises as fs } from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import {
  buildDependencyCommand,
} from '@codebuff/common/tools/dependency-commands'

import { exactHash, permissions } from './workspace-mutation-recovery'

import type { BigIntStats } from 'node:fs'
import type { WorkspaceMutationBroker } from './workspace-mutation-broker'
import type { MutationDirectory } from './workspace-mutation-recovery'

export const TARGETS = ['package.json', 'package-lock.json'] as const
const OTHER_LOCKS = [
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]
const MAX_FILE_BYTES = 512 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export type Target = (typeof TARGETS)[number]
export type Request = Readonly<{
  manager: string
  operation: string
  packages: readonly string[]
  cwd?: string
  workspace?: string
}>
export type Command = Readonly<{
  manager: 'npm'
  operation: 'add' | 'remove'
  packages: readonly string[]
  cwd: '.'
  /** Approved selector and label, not an executable or a claim of native exit. */
  command: string
}>
export type Image = Readonly<{ rawHash: string; size: number; mode: number }>
export type Snapshot = Readonly<{
  bytes: Buffer
  image: Image
  stat: BigIntStats
}>

const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9a-zA-Z.-]+)?(?:\+[0-9a-zA-Z.-]+)?$/
function versionedSpec(spec: string) {
  const index = spec.lastIndexOf('@')
  return index > 0 ? { name: spec.slice(0, index), version: spec.slice(index + 1) } : { name: spec, version: undefined }
}

export function admit(request: Request): Command | undefined {
  if (
    request.manager !== 'npm' ||
    (request.operation !== 'add' && request.operation !== 'remove') ||
    (request.cwd !== undefined && request.cwd !== '.') ||
    request.workspace !== undefined ||
    !Array.isArray(request.packages) ||
    request.packages.length > 64
  )
    return
  const packages = Object.freeze([...request.packages])
  if (new Set(packages.map((spec) => versionedSpec(spec).name)).size !== packages.length ||
    (request.operation === 'add' && packages.some((spec) => !exactVersion.test(versionedSpec(spec).version ?? ''))))
    return undefined
  const command = buildDependencyCommand('npm', request.operation, packages)
  if (command)
    return Object.freeze({
      manager: 'npm',
      operation: request.operation,
      cwd: '.',
      packages,
      command,
    })
  return undefined
}

export const exactText = (bytes: Uint8Array): string => decoder.decode(bytes)

export function jsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('Dependency JSON is not an object')
  return parsed as Record<string, unknown>
}

export function scopedManifest(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  command: Command,
) {
  const { dependencies: beforeDeps, ...beforeOther } = before
  const { dependencies: afterDeps, ...afterOther } = after
  if (!isDeepStrictEqual(beforeOther, afterOther)) return false
  const deps = (value: unknown) => {
    if (value === undefined) return new Map<string, unknown>()
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid dependencies map')
    return new Map(Object.entries(value))
  }
  const left = deps(beforeDeps)
  const right = deps(afterDeps)
  const requested = new Map(command.packages.map((spec) => {
    const { name, version } = versionedSpec(spec)
    return [name, version] as const
  }))
  for (const name of new Set([...left.keys(), ...right.keys()]))
    if (!requested.has(name) && !isDeepStrictEqual(left.get(name), right.get(name)))
      return false
  return [...requested].every(([name, version]) => {
    if (command.operation === 'remove') return !right.has(name)
    const value = right.get(name)
    return version !== undefined && (value === version || value === `^${version}` || value === `~${version}`)
  })
}

export function scopedNpmLock(manifest: Record<string, unknown>, lock: Record<string, unknown>, command: Command) {
  const record = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined
  const packages = record(lock.packages)
  const root = record(packages?.[''])
  if (!root || lock.lockfileVersion !== 3 || lock.name !== manifest.name || lock.version !== manifest.version) return false
  for (const key of ['name', 'version', 'dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies'])
    if (!isDeepStrictEqual(root[key], manifest[key])) return false
  // A removal may leave that package transitively locked. An explicit add,
  // however, must resolve the exact selected public version in the root slot.
  return command.operation !== 'add' || command.packages.every((spec) => {
    const { name, version } = versionedSpec(spec)
    const entry = record(packages?.[`node_modules/${name}`])
    const registry = `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
    return version !== undefined && entry?.version === version && entry.link !== true && entry.resolved === registry &&
      typeof entry.integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)
  })
}

export function checkedText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_FILE_BYTES)
    throw new Error('Invalid staged bytes')
  const bytes = Buffer.from(value)
  if (bytes.length > MAX_FILE_BYTES || exactText(bytes) !== value)
    throw new Error('Unbounded or non-lossless staged bytes')
  return value
}

const sameGeneration = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.birthtimeNs === b.birthtimeNs &&
  a.ctimeNs === b.ctimeNs &&
  a.mtimeNs === b.mtimeNs &&
  a.size === b.size &&
  a.mode === b.mode
export const matches = (a: Snapshot | null, b: Image | null) =>
  a?.image.rawHash === b?.rawHash &&
  a?.image.size === b?.size &&
  a?.image.mode === b?.mode
export const sameSnapshot = (a: Snapshot | null, b: Snapshot | null) =>
  matches(a, b?.image ?? null) &&
  (a === null || (b !== null && sameGeneration(a.stat, b.stat)))

/** No-follow, bounded, exact bytes from the admitted directory. Absence is a separate observation. */
export async function readDependencyFile(
  directory: MutationDirectory,
  target: Target,
): Promise<Snapshot | null> {
  const entry = directory.entry(target)
  const before = await entry.stat()
  await entry.validate(before)
  if (!before) return null
  if (
    !before.isFile() ||
    before.nlink !== 1n ||
    before.size > BigInt(MAX_FILE_BYTES)
  )
    throw new Error('Unsafe dependency file')
  const file = await fs.open(
    entry.ioPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const opened = await file.stat({ bigint: true })
    if (
      !opened.isFile() ||
      opened.nlink !== 1n ||
      !sameGeneration(before, opened)
    )
      throw new Error('Dependency entry changed')
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (!bytesRead) throw new Error('Dependency entry truncated')
      offset += bytesRead
    }
    if (!sameGeneration(before, await file.stat({ bigint: true })))
      throw new Error('Dependency entry changed')
    await entry.validate(before)
    return {
      bytes,
      stat: before,
      image: Object.freeze({
        rawHash: exactHash(bytes),
        size: bytes.length,
        mode: permissions(before),
      }),
    }
  } finally {
    await file.close()
  }
}

export async function privateState(
  broker: WorkspaceMutationBroker,
  stateDir: string,
) {
  if (
    broker.brokerDir !==
      path.join(
        stateDir,
        broker.repositoryId,
        'mutation-brokers',
        broker.workspaceId,
      ) ||
    !path.isAbsolute(stateDir) ||
    (await fs.realpath(stateDir)) !== stateDir ||
    (await fs.realpath(broker.brokerDir)) !== broker.brokerDir
  )
    return false
  const state = await fs.lstat(stateDir)
  return (
    state.isDirectory() &&
    (state.mode & 0o077) === 0 &&
    state.uid === process.getuid?.()
  )
}

export async function noOtherLocks(directory: MutationDirectory) {
  for (const name of OTHER_LOCKS) {
    const entry = directory.entry(name)
    const state = await entry.stat()
    await entry.validate(state)
    if (state) return false
  }
  return true
}
