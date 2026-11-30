import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join } from 'node:path'

import ts from 'typescript'

import { sdkCandidateArchive, sdkPackageName } from './sdk-candidate'

export const installRegistry = 'https://registry.npmjs.org'
export const sdkInstallSlot = `node_modules/${sdkPackageName}`
const archiveSpec = `file:${sdkCandidateArchive}`
const namePattern = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/
const exactVersion = /^\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/

type Specifiers = Record<string, string>
type Edges = {
  dependencies?: Specifiers
  optionalDependencies?: Specifiers
  peerDependencies?: Specifiers
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}
type LockEntry = Edges & {
  version: string
  resolved: string
  integrity: string
  name?: string
  optional?: boolean
  os?: string[]
  cpu?: string[]
  libc?: string[]
}
type Root = { name: string; version: string; dependencies: Specifiers; devDependencies: Specifiers }
export type SdkDependencyManifest = Edges & { name: string; version: string; dependencies: Specifiers; devDependencies?: Specifiers }
export type InstalledLock = Map<string, LockEntry & { name: string }>
type Pins = Record<string, [string, string, Edges & { optionalPeers?: string[] }, string]>
export type InstallLockInput = {
  lock: { name: string; version: string; lockfileVersion: number; requires: boolean; packages: Record<string, LockEntry | Root> }
  manifest: Root & { private: boolean }
  sdk: SdkDependencyManifest
  candidateIntegrity: string
  bunPackages: Pins
  provenance: { source: string; packages: Record<string, { integrity: string; tarball: string }> }
}
export type InstallHost = { platform: string; arch: string; libc: string }

export const sha512Integrity = (bytes: Buffer) => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const parentSlot = (slot: string) => slot.replace(/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+$/, '')
const packageName = (specifier: string) => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/')
const safeRegistryName = (name: string) => namePattern.test(name) && !/^@(?:codebuff|openbuff)\//.test(name)
const tarballUrl = (name: string, version: string) => `${installRegistry}/${name}/-/${name.split('/').at(-1)}-${version}.tgz`
const edgeFields = ['dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta'] as const
const lockFields = new Set([
  ...edgeFields, 'version', 'resolved', 'integrity', 'license', 'bin', 'engines', 'os', 'cpu', 'libc',
  'dev', 'optional', 'hasInstallScript',
])

function assertEdges(expected: Edges, actual: Edges, context: string) {
  for (const field of edgeFields) {
    assert.deepEqual(actual[field] ?? {}, expected[field] ?? {}, `${context}: ${field} differs`)
  }
}

function platformMatches(allowed: string[] | undefined, actual: string) {
  if (!allowed?.length) return true
  return !allowed.includes(`!${actual}`) &&
    (allowed.includes(actual) || allowed.includes('any') || allowed.every(value => value.startsWith('!')))
}

/** Validate the reviewed fixture, including inactive optional pins, before npm can use it. */
export function validateSdkInstallLock(input: InstallLockInput, host: InstallHost): InstalledLock {
  const { lock, manifest, sdk, candidateIntegrity, bunPackages, provenance } = input
  const { name, version, devDependencies, private: isPrivate } = manifest
  const root = { name, version, dependencies: { [sdkPackageName]: archiveSpec }, devDependencies }
  assert.equal(isPrivate, true, 'Install fixture must be private')
  assert.deepEqual(manifest, { ...root, private: true }, 'Install fixture must only declare the archive and probe typings')
  assert.deepEqual(Object.keys(lock).sort(), ['lockfileVersion', 'name', 'packages', 'requires', 'version'])
  assert(lock.name === name && lock.version === version && lock.lockfileVersion === 3 && lock.requires === true, 'Expected npm v3 fixture lock')
  assert.deepEqual(lock.packages[''], root, 'npm lock root differs from fixture manifest')
  assert.equal(provenance.source, installRegistry, 'Unexpected dependency-provenance origin')

  const probeTypes = { ...Object.fromEntries(Object.entries(sdk.devDependencies ?? {}).filter(([key]) => key.startsWith('@types/'))), '@types/node': '*' }
  assert.deepEqual(Object.keys(devDependencies).sort(), Object.keys(probeTypes).sort(), 'Unexpected compatibility fixture typings')
  for (const [key, range] of Object.entries(probeTypes)) {
    const exact = devDependencies[key]
    assert(exactVersion.test(exact) && Bun.semver.satisfies(exact, range), `Probe typing is not pinned to a compatible ${key}@${range}`)
    assert.equal(bunPackages[key]?.[0], `${key}@${exact}`, `Probe typing does not match bun.lock: ${key}`)
  }

  const pins = new Map(Object.values(bunPackages).filter(([, origin]) => origin === '').map(pin => [pin[0], pin]))
  const slots: InstalledLock = new Map()
  for (const [slot, value] of Object.entries(lock.packages)) {
    if (!slot) continue
    const entry = value as LockEntry
    const parent = parentSlot(slot)
    const pkgName = slot.slice(parent.length + (parent ? '/node_modules/' : 'node_modules/').length)
    assert((!parent || Object.hasOwn(lock.packages, parent)) &&
      slot === `${parent ? `${parent}/` : ''}node_modules/${pkgName}` &&
      (slot === sdkInstallSlot || safeRegistryName(pkgName)), `Unexpected lock slot: ${slot}`)
    assert(Object.keys(entry).every(field => lockFields.has(field)), `Unsupported lock metadata at ${slot}`)
    assert(exactVersion.test(entry.version) && sha512.test(entry.integrity), `Missing exact version or SHA-512 for ${slot}`)
    slots.set(slot, { ...entry, name: pkgName })
    if (slot === sdkInstallSlot) {
      assert.equal(entry.resolved, archiveSpec, 'SDK fixture must install the copied archive, not a directory or release')
      assert.equal(entry.version, sdk.version, 'SDK lock version differs from candidate')
      assert.equal(entry.integrity, candidateIntegrity, 'SDK candidate integrity differs from install lock')
      assertEdges(sdk, entry, 'SDK lock entry and archive')
      continue
    }
    const id = `${pkgName}@${entry.version}`
    const pin = pins.get(id)
    assert(pin && entry.integrity === pin[3], `Registry pin does not match bun.lock: ${id}`)
    assert.equal(entry.resolved, tarballUrl(pkgName, entry.version), `Expected canonical registry tarball for ${id}`)
    const metadata = pin[2]
    assert.deepEqual(entry.dependencies ?? {}, metadata.dependencies ?? {}, `${id} dependencies differ from bun.lock`)
    assert.deepEqual(entry.optionalDependencies ?? {}, metadata.optionalDependencies ?? {}, `${id} optional dependencies differ from bun.lock`)
    for (const [dep, range] of Object.entries(entry.peerDependencies ?? {})) {
      // Bun stores a peer also listed in dependencies only once.
      assert.equal(range, metadata.peerDependencies?.[dep] ?? metadata.dependencies?.[dep], `${id} peer differs from bun.lock: ${dep}`)
    }
    for (const [dep, range] of Object.entries(metadata.peerDependencies ?? {})) {
      assert.equal(entry.peerDependencies?.[dep], range, `${id} has a missing or changed bun.lock peer: ${dep}`)
      assert.equal(Boolean(entry.peerDependenciesMeta?.[dep]?.optional), Boolean(metadata.optionalPeers?.includes(dep)),
        `${id} peer optionality differs from bun.lock: ${dep}`)
    }
    const reviewed = provenance.packages[id]
    if (reviewed) {
      assert(reviewed.integrity === entry.integrity && reviewed.tarball === entry.resolved,
        `Registry pin does not match dependency-provenance: ${id}`)
    }
  }
  assert(slots.has(sdkInstallSlot), 'Missing SDK archive entry in lock')

  const resolveEdge = (from: string, dep: string) => {
    for (let cursor = from;; cursor = parentSlot(cursor)) {
      const slot = `${cursor ? `${cursor}/` : ''}node_modules/${dep}`
      if (slots.has(slot)) return slot
      if (!cursor) return undefined
    }
  }
  for (const [dep, range] of Object.entries(sdk.dependencies)) {
    const pin = bunPackages[`${sdkPackageName}/${dep}`] ?? bunPackages[dep]
    const slot = resolveEdge(sdkInstallSlot, dep)
    assert(slot && pin?.[0] === `${dep}@${slots.get(slot)!.version}` && Bun.semver.satisfies(slots.get(slot)!.version, range),
      `SDK dependency does not match its bun.lock resolution: ${dep}@${range}`)
    assert(Object.hasOwn(provenance.packages, pin[0]), `Missing dependency-provenance for SDK dependency ${pin[0]}`)
  }

  function walk(hostCell?: InstallHost) {
    const seen: InstalledLock = new Map()
    const visit = (from: string, dep: string, range: string, kind: 'required' | 'optional' | 'peer' | 'optional-peer') => {
      assert((dep === sdkPackageName && !from) || safeRegistryName(dep), `Unexpected dependency name ${dep}`)
      const peer = kind === 'peer' || kind === 'optional-peer'
      const slot = resolveEdge(peer ? parentSlot(from) : from, dep)
      if (!slot && kind === 'optional-peer') return
      const entry = slot && slots.get(slot)
      assert(slot && entry && (range === archiveSpec ? slot === sdkInstallSlot : Bun.semver.satisfies(entry.version, range)),
        `Missing or incompatible lock edge ${from || 'fixture'} -> ${dep}@${range}`)
      if (hostCell && (!platformMatches(entry.os, hostCell.platform) || !platformMatches(entry.cpu, hostCell.arch) || !platformMatches(entry.libc, hostCell.libc))) {
        assert(kind === 'optional' || kind === 'optional-peer', `Required ${dep} is incompatible with the host`)
        return
      }
      if (seen.has(slot)) return
      seen.set(slot, entry)
      for (const [key, req] of Object.entries(entry.dependencies ?? {})) visit(slot, key, req, 'required')
      for (const [key, req] of Object.entries(entry.optionalDependencies ?? {})) visit(slot, key, req, 'optional')
      for (const [key, req] of Object.entries(entry.peerDependencies ?? {})) {
        visit(slot, key, req, entry.peerDependenciesMeta?.[key]?.optional ? 'optional-peer' : 'peer')
      }
    }
    visit('', sdkPackageName, archiveSpec, 'required')
    for (const [key, req] of Object.entries(devDependencies)) visit('', key, req, 'required')
    return seen
  }
  const closure = walk()
  assert.deepEqual([...slots.keys()].filter(slot => !closure.has(slot)), [], 'Unreachable npm lock slots')
  return walk(host)
}

const cachePath = (integrity: string) => {
  assert(sha512.test(integrity), 'Invalid SHA-512 cache identity')
  const hex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex')
  return join('_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4))
}

/** Optional setup of an owned cache, never resolution or an installation.
 * Every URL and digest must already be in the reviewed npm and Bun locks. */
export async function prefetchLockedNpmCache(slots: InstalledLock, destination: string, fetcher = globalThis.fetch) {
  const pending = [...new Map([...slots].filter(([slot]) => slot !== sdkInstallSlot)
    .map(([, entry]) => [entry.integrity, entry])).values()]
  const maxReleaseBytes = 64 * 1024 * 1024
  let total = 0
  for (let index = 0; index < pending.length; index += 6) {
    const settled = await Promise.allSettled(pending.slice(index, index + 6).map(async (entry) => {
      assert(safeRegistryName(entry.name) && exactVersion.test(entry.version) &&
        entry.resolved === tarballUrl(entry.name, entry.version), 'Expected a canonical locked release URL')
      const file = join(destination, cachePath(entry.integrity))
      const response = await fetcher(entry.resolved, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(60_000) })
      assert(response.ok && !response.redirected && response.body, `Locked archive unavailable: ${entry.name}@${entry.version}`)
      const reader = response.body.getReader()
      let bytes = 0
      const parts: Uint8Array[] = []
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          bytes += value.byteLength
          total += value.byteLength
          assert(bytes <= maxReleaseBytes && total <= 384 * 1024 * 1024, 'Locked archive cache exceeded its byte budget')
          parts.push(value)
        }
      } finally { await reader.cancel().catch(() => {}) }
      const body = Buffer.concat(parts, bytes)
      assert.equal(sha512Integrity(body), entry.integrity, `Registry archive integrity differs from the reviewed lock: ${entry.name}@${entry.version}`)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body, { flag: 'wx', mode: 0o600 })
    }))
    const failed = settled.find((entry) => entry.status === 'rejected')
    if (failed) throw failed.reason
  }
  return { releases: pending.length, bytes: total }
}

/** Copy exact cache content by digest. Never open an npm index or run npm against the source cache. */
export function seedLockedNpmCache(slots: InstalledLock, source: string, destination: string) {
  const missing = new Set<string>()
  const copied = new Set<string>()
  for (const [slot, entry] of slots) {
    if (slot === sdkInstallSlot || copied.has(entry.integrity)) continue
    const path = cachePath(entry.integrity)
    const input = join(source, path)
    const stat = lstatSync(input, { throwIfNoEntry: false })
    if (!stat) {
      missing.add(`${entry.name}@${entry.version}`)
      continue
    }
    assert(stat.isFile(), `Expected regular npm cache content for ${entry.name}@${entry.version}`)
    const bytes = readFileSync(input)
    assert.equal(sha512Integrity(bytes), entry.integrity, `Invalid npm cache integrity for ${entry.name}@${entry.version}`)
    const output = join(destination, path)
    mkdirSync(dirname(output), { recursive: true })
    writeFileSync(output, bytes, { flag: 'wx', mode: 0o600 })
    copied.add(entry.integrity)
  }
  return [...missing].sort()
}

/** Check what npm actually installed, including silently dropped optional packages. */
export function assertInstalledSdkGraph(consumer: string, slots: InstalledLock) {
  const seen = new Set<string>()
  const visitPackage = (slot: string) => {
    const entry = slots.get(slot)
    assert(entry, `Unpinned installed package: ${slot}`)
    const dir = join(consumer, slot)
    assert(lstatSync(dir).isDirectory(), `Installed package is a link or not a directory: ${slot}`)
    // Check file kinds before opening package.json: no link may stand in for
    // an installed dependency or for a member within it.
    const checkFiles = (path: string) => {
      for (const file of readdirSync(join(consumer, path), { withFileTypes: true })) {
        const child = `${path}/${file.name}`
        if (file.name === 'node_modules') {
          assert(path === slot && file.isDirectory(), `Unexpected nested node_modules or link: ${child}`)
          visitModules(child)
        } else if (file.isDirectory()) checkFiles(child)
        else assert(file.isFile(), `Unexpected installed link or special file: ${child}`)
      }
    }
    seen.add(slot)
    checkFiles(slot)
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    assert.equal(pkg.name, entry.name, `Installed package name mismatch: ${slot}`)
    assert.equal(pkg.version, entry.version, `Installed package version mismatch: ${slot}`)
    assertEdges(entry, pkg, `Installed package differs from the lock: ${slot}`)
  }
  const visitModules = (modules: string) => {
    for (const file of readdirSync(join(consumer, modules), { withFileTypes: true })) {
      const slot = `${modules}/${file.name}`
      if (slot === 'node_modules/.package-lock.json' && file.isFile()) continue
      assert(file.isDirectory(), `Installed node_modules contains a link or unexpected file: ${slot}`)
      if (file.name.startsWith('@')) {
        for (const name of readdirSync(join(consumer, slot))) visitPackage(`${slot}/${name}`)
      } else visitPackage(slot)
    }
  }
  assert(lstatSync(join(consumer, 'node_modules')).isDirectory(), 'Installed node_modules is a link or missing')
  visitModules('node_modules')
  assert.deepEqual([...seen].sort(), [...slots.keys()].sort(), 'npm did not install all and only the locked host packages')
}

/** TypeScript's syntax scan sees inline import("pkg").T nodes; it performs no resolution. */
export function assertDeclaredSdkTypeImports(declaration: string, dependencies: Specifiers) {
  const { importedFiles, typeReferenceDirectives, referencedFiles } = ts.preProcessFile(declaration, true)
  assert.equal(referencedFiles.length, 0, 'Packed SDK declaration must not reference other source files')
  const direct = [
    ...importedFiles.map(imp => imp.fileName).filter(name => !isBuiltin(name)),
    ...typeReferenceDirectives.map(imp => imp.fileName).filter(name => name !== 'node'),
  ]
  const undeclared = [...new Set(direct.filter(name => !Object.hasOwn(dependencies, packageName(name))))]
  assert(undeclared.length === 0, `Undeclared public SDK type imports: ${undeclared.join(', ')}`)
}
