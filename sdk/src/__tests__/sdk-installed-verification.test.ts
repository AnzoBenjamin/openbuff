import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  assertDeclaredSdkTypeImports, assertInstalledSdkGraph, prefetchLockedNpmCache, seedLockedNpmCache, validateSdkInstallLock,
} from '../../scripts/sdk-install-lock'
import { docs, sdkPackFilename, sdkProbeEnvironment, sdkProbeRunner } from '../../scripts/sdk-candidate-probes'
import { lockedNpmCiArgs, sdkNodeInCleanNamespace } from '../../scripts/verify-installed'

import type { InstallLockInput } from '../../scripts/sdk-install-lock'

test('SDK packaging agrees on both README files and one npm 11 or 12 archive', () => {
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8'))
  for (const file of ['README.md', 'README.zh-CN.md']) {
    expect(manifest.files).toContain(file)
    expect(docs).toContain(file)
  }
  const entry = { name: '@openbuff/sdk', filename: 'openbuff-sdk-0.11.0.tgz' }
  expect(sdkPackFilename([entry])).toBe(entry.filename)
  expect(sdkPackFilename({ '@openbuff/sdk': entry })).toBe(entry.filename)
  for (const invalid of [
    [], [entry, entry], null, { other: entry }, { '@openbuff/sdk': entry, other: entry },
    [{ ...entry, name: 'other' }], [{ ...entry, filename: '../openbuff-sdk-0.11.0.tgz' }],
  ]) expect(() => sdkPackFilename(invalid)).toThrow()
})

const registry = 'https://registry.npmjs.org'
const sri = (bytes: Buffer) => 'sha512-' + createHash('sha512').update(bytes).digest('base64')
const lockSdk = 'node_modules/@openbuff/sdk'
const lockDependency = 'node_modules/synthetic-dependency'
const lockTransitive = 'node_modules/synthetic-transitive'
const verifier = resolve(import.meta.dirname, '../../scripts/verify-installed.ts')

function setup(run: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'openbuff-install-test-'))
  try { run(root) } finally { rmSync(root, { recursive: true, force: true }) }
}

function graph(integrity = sri(Buffer.from('fixture only')), candidateIntegrity = integrity) {
  const sdk = { name: '@openbuff/sdk', private: false, version: '1.2.3', dependencies: { 'synthetic-dependency': '^1.0.0' } }
  const root = { name: 'sdk-test', version: '1.0.0', dependencies: { '@openbuff/sdk': 'file:candidate.tgz' }, devDependencies: { '@types/node': '1.0.0' } }
  const pinned = (name: string) => ({ version: '1.0.0', resolved: `${registry}/${name}/-/${name.split('/').at(-1)}-1.0.0.tgz`, integrity })
  const packages = {
    '': root,
    [lockSdk]: { version: sdk.version, dependencies: sdk.dependencies, resolved: 'file:candidate.tgz', integrity: candidateIntegrity },
    [lockDependency]: { ...pinned('synthetic-dependency'), dependencies: { 'synthetic-transitive': '^1.0.0' } },
    [lockTransitive]: pinned('synthetic-transitive'),
    'node_modules/@types/node': { ...pinned('@types/node'), dev: true },
  }
  const bunPackages: InstallLockInput['bunPackages'] = {
    'synthetic-dependency': ['synthetic-dependency@1.0.0', '', { dependencies: packages[lockDependency].dependencies }, integrity],
    'synthetic-transitive': ['synthetic-transitive@1.0.0', '', {}, integrity],
    '@types/node': ['@types/node@1.0.0', '', {}, integrity],
  }
  const provenance = { source: registry, packages: { 'synthetic-dependency@1.0.0': { integrity, tarball: packages[lockDependency].resolved } } }
  const lock = { name: root.name, version: root.version, lockfileVersion: 3, requires: true, packages }
  return { lock, manifest: { ...root, private: true }, sdk, candidateIntegrity, bunPackages, provenance }
}

test('locked prefetch requests just canonical releases and only writes verified bytes', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'openbuff-install-cache-test-'))
  try {
    const proof = Buffer.from('fixture only')
    const slots = validateSdkInstallLock(graph(sri(proof)), host)
    // Keep one independently named release in the artificial digest slot.
    slots.delete(lockTransitive)
    slots.delete('node_modules/@types/node')
    const requests: string[] = []
    const transport = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(input))
      expect(init).toMatchObject({ credentials: 'omit', redirect: 'error' })
      return new Response(proof)
    }, { preconnect() { throw new Error('Unexpected connection in lock test') } })
    const cache = join(temp, 'verified')
    const staged = await prefetchLockedNpmCache(slots, cache, transport)
    expect(staged).toEqual({ releases: 1, bytes: proof.length })
    expect(requests).toEqual([`${registry}/synthetic-dependency/-/synthetic-dependency-1.0.0.tgz`])
    expect(seedLockedNpmCache(slots, cache, join(temp, 'copy'))).toEqual([])
    const invalid = join(temp, 'bad')
    await expect(prefetchLockedNpmCache(slots, invalid, Object.assign(async () => new Response('corrupt'), { preconnect: transport.preconnect })))
      .rejects.toThrow('Registry archive integrity differs')
    expect(existsSync(invalid)).toBe(false)
  } finally { rmSync(temp, { recursive: true, force: true }) }
})

const host = { platform: 'linux', arch: 'x64', libc: 'glibc' }
const onLinuxX64 = test.skipIf(process.platform !== 'linux' || process.arch !== 'x64')

test('admits the exact local SDK and registry SRI closure, then rejects lock drift', () => {
  const input = graph()
  expect([...validateSdkInstallLock(input, host).keys()].sort()).toEqual([lockSdk, 'node_modules/@types/node', lockDependency, lockTransitive].sort())
  expect(() => validateSdkInstallLock({ ...input, candidateIntegrity: sri(Buffer.from('different archive')) }, host)).toThrow('candidate integrity')
  input.lock.packages[lockDependency].integrity = sri(Buffer.from('different registry release'))
  expect(() => validateSdkInstallLock(input, host)).toThrow('bun.lock')
})

test('refuses link substitution, missing edges, registry drift and extra hoists', () => {
  for (const [mutate, expected] of [
    [(input: ReturnType<typeof graph>) => Object.assign(input.lock.packages[lockDependency], { link: true }), 'Unsupported lock metadata'],
    [(input: ReturnType<typeof graph>) => delete (input.lock.packages as Record<string, unknown>)[lockTransitive], 'Missing or incompatible'],
    [(input: ReturnType<typeof graph>) => { input.lock.packages[lockTransitive].resolved = 'https://example.invalid/package.tgz' }, 'canonical registry'],
    [(input: ReturnType<typeof graph>) => { input.lock.packages[lockDependency].dependencies = {} as typeof input.lock.packages[typeof lockDependency]['dependencies'] }, 'bun.lock'],
    [(input: ReturnType<typeof graph>) => { Object.assign(input.lock.packages, { [`${lockSdk}/${lockTransitive}`]: { ...input.lock.packages[lockTransitive] } }) }, 'Unreachable'],
    [(input: ReturnType<typeof graph>) => { input.provenance.packages['synthetic-dependency@1.0.0'].integrity = sri(Buffer.from('different reviewed pin')) }, 'dependency-provenance'],
  ] as const) {
    const input = graph()
    mutate(input)
    expect(() => validateSdkInstallLock(input, host)).toThrow(expected)
  }
})

test('rejects an undeclared inline import in a public declaration even when npm could hoist it', () => {
  const decl = 'import { x } from "synthetic-dependency"; export type X = import("synthetic-transitive").X;'
  expect(() => assertDeclaredSdkTypeImports(decl, { 'synthetic-dependency': '^1.0.0' })).toThrow('synthetic-transitive')
  expect(() => assertDeclaredSdkTypeImports(decl, { 'synthetic-dependency': '^1.0.0', 'synthetic-transitive': '1.0.0' })).not.toThrow()
})

test('uses a copy of cache bytes by digest, rejects corrupt bytes, and names a cache miss', () => setup(root => {
  const bytes = Buffer.from('fixture only')
  const registryPackages = validateSdkInstallLock(graph(sri(bytes)), host)
  const sourceCache = join(root, 'source')
  const cache = join(root, 'cache')
  const hex = createHash('sha512').update(bytes).digest('hex')
  const blob = join('_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4))
  expect(seedLockedNpmCache(registryPackages, sourceCache, cache)).toEqual(['@types/node@1.0.0', 'synthetic-dependency@1.0.0', 'synthetic-transitive@1.0.0'])
  mkdirSync(join(sourceCache, blob, '..'), { recursive: true })
  writeFileSync(join(sourceCache, blob), 'corrupt bytes')
  expect(() => seedLockedNpmCache(registryPackages, sourceCache, cache)).toThrow('npm cache integrity')
  writeFileSync(join(sourceCache, blob), bytes)
  expect(seedLockedNpmCache(registryPackages, sourceCache, cache)).toEqual([])
  expect(readFileSync(join(cache, blob))).toEqual(bytes)
  writeFileSync(join(cache, blob), 'owned copy can change')
  expect(readFileSync(join(sourceCache, blob))).toEqual(bytes)
}))

test('rejects out-of-graph packages and package directory links after install', () => setup(root => {
  const input = graph()
  const locked = validateSdkInstallLock(input, host)
  for (const [slot, entry] of locked) {
    const absolute = join(root, slot)
    mkdirSync(absolute, { recursive: true })
    writeFileSync(join(absolute, 'package.json'), JSON.stringify({ name: entry.name, version: entry.version, dependencies: entry.dependencies }))
  }
  expect(() => assertInstalledSdkGraph(root, locked)).not.toThrow()
  mkdirSync(join(root, 'node_modules/unlocked'))
  expect(() => assertInstalledSdkGraph(root, locked)).toThrow('unlocked')
  rmSync(join(root, 'node_modules/unlocked'), { recursive: true })
  rmSync(join(root, lockTransitive), { recursive: true })
  symlinkSync(join(root, lockDependency), join(root, lockTransitive), 'junction')
  expect(() => assertInstalledSdkGraph(root, locked)).toThrow('link')
}))

onLinuxX64('installs only the local tarball and digest-seeded packages, offline and without scripts', () => setup(root => {
  const npm = Bun.which('npm')
  if (!npm) throw new Error('This test requires npm')
  const { lock, manifest, sdk, bunPackages, provenance } = graph()
  const source = join(root, 'source')
  const packageDir = join(root, 'package')
  const consumer = join(root, 'consumer')
  mkdirSync(packageDir)
  mkdirSync(consumer)
  const scripts = { postinstall: 'node -e "process.exit(42)"' }
  function pack(pkg: { name: string; version: string }, destination: string) {
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ ...pkg, scripts }))
    execFileSync('tar', ['-czf', destination, '-C', root, 'package/package.json'])
    return readFileSync(destination)
  }
  const candidate = pack(sdk, join(consumer, 'candidate.tgz'))
  lock.packages[lockSdk].integrity = sri(candidate)
  for (const [name, pin] of Object.entries(bunPackages)) {
    const slot = `node_modules/${name}` as keyof typeof lock.packages
    if (slot === '') throw new Error('Unexpected root pin')
    const entry = lock.packages[slot]
    const bytes = pack({ name, version: entry.version, ...pin[2] }, join(root, 'registry-blob.tgz'))
    const hex = createHash('sha512').update(bytes).digest('hex')
    const directory = join(source, '_cacache/content-v2/sha512', hex.slice(0, 2), hex.slice(2, 4))
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, hex.slice(4)), bytes)
    entry.integrity = pin[3] = sri(bytes)
    Object.assign(entry, { hasInstallScript: true })
    if (name === 'synthetic-dependency') provenance.packages['synthetic-dependency@1.0.0'].integrity = pin[3]
  }
  Object.assign(lock.packages[lockSdk], { hasInstallScript: true })
  const slots = validateSdkInstallLock({ lock, manifest, sdk, bunPackages, provenance, candidateIntegrity: sri(candidate) }, host)
  expect(seedLockedNpmCache(slots, source, join(root, 'npm-cache'))).toEqual([])
  const snapshot = JSON.stringify(lock)
  writeFileSync(join(consumer, 'package.json'), JSON.stringify(manifest))
  writeFileSync(join(consumer, 'package-lock.json'), snapshot)
  for (const file of ['user.npmrc', 'global.npmrc']) writeFileSync(join(root, file), '')
  const run = sdkProbeRunner(sdkProbeEnvironment(root))
  run(npm, lockedNpmCiArgs(root), consumer, true)
  assertInstalledSdkGraph(consumer, slots)
  expect(readFileSync(join(consumer, lockSdk, 'package.json'), 'utf8')).toBe(JSON.stringify({ ...sdk, scripts }))
  expect(readFileSync(join(consumer, 'package-lock.json'), 'utf8')).toBe(snapshot)
  expect(existsSync(join(consumer, 'node_modules/.bin'))).toBe(false)
}))

onLinuxX64('CJS and ESM probes reject caught undeclared hoist lookups', () => setup(root => {
  const node = Bun.which('node')
  if (!node) throw new Error('This test requires Node')
  const guard = resolve(import.meta.dirname, '../../test/clean-install/locked-imports.mjs')
  const dist = join(root, lockSdk, 'dist')
  mkdirSync(dist, { recursive: true })
  mkdirSync(join(root, lockTransitive), { recursive: true })
  writeFileSync(join(root, lockTransitive, 'package.json'), JSON.stringify({ exports: './index.js' }))
  writeFileSync(join(root, lockTransitive, 'index.js'), 'module.exports = true')
  const expectDeclaredOrRefused = (load: string) => `
    try { if (!(${load})) throw new Error('Package did not load') }
    catch (error) { if (!String(error).includes('Undeclared SDK runtime import')) throw error }
  `
  writeFileSync(join(dist, 'index.cjs'), expectDeclaredOrRefused('require("synthetic-transitive")'))
  writeFileSync(join(dist, 'index.mjs'), expectDeclaredOrRefused('await import("synthetic-transitive")'))
  cpSync(guard, join(root, 'locked-imports.mjs'))

  const env = sdkProbeEnvironment(root)
  const namespacedNode = process.env.OPENBUFF_TEST_SDK_NAMESPACE === '1'
    ? sdkNodeInCleanNamespace(root, root, realpathSync(node), env) : undefined
  for (const dependencies of [{ 'synthetic-transitive': '1.0.0' }, {}]) {
    writeFileSync(join(root, lockSdk, 'package.json'), JSON.stringify({ dependencies }))
    for (const ext of ['cjs', 'mjs']) {
      const entry = [`${lockSdk}/dist/index.${ext}`]
      const probe = spawnSync(node, ['--no-global-search-paths', '--import', './locked-imports.mjs', ...entry], {
        cwd: root, env, encoding: 'utf8', timeout: 10_000,
      })
      expect(probe.error).toBeUndefined()
      if (Object.keys(dependencies).length) {
        expect(probe.status).toBe(0)
        if (namespacedNode) expect(() => namespacedNode(entry)).not.toThrow()
      } else {
        expect(probe.status).toBe(1)
        expect(probe.stderr).toContain('Undeclared SDK runtime import: synthetic-transitive')
      }
    }
  }
}))

test('installed verifier help does not build or install', () => setup(root => {
  const result = spawnSync(process.execPath, ['--no-env-file', '--no-install', verifier, '--help'], { cwd: root, env: { HOME: root, PATH: '' }, encoding: 'utf8' })
  expect(result.error).toBeUndefined()
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('--npm-cache')
  expect(result.stdout).toContain('--require-packed-cargo-lifecycle')
  expect(result.stdout).toContain('--host-only')
  expect(existsSync(join(root, 'node_modules'))).toBe(false)
}))
