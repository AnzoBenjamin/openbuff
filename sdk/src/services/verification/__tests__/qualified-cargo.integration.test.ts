import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createVerificationAdapterRegistry } from '../adapter-registry'
import { prepareQualifiedCargoRecipe } from '../cargo-recipe'
import { createToolchainVerificationService } from '../verification-service'
import { createQualifiedRealHost, qualifiedFixtureBinaries } from './fixtures/qualified-real-host'

const enabled = process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
const roots: string[] = []
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const bad = 'pub fn broken() -> usize { let data = vec![1]; drop(data); data.len() }\n'
const good = 'pub fn broken() -> usize { 0 }\n'

function selectedFile(file: string) {
  const selected = fs.realpathSync(file)
  return { path: selected, sha256: sha(fs.readFileSync(selected)) }
}

async function fixture() {
  if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('Selected fixture requires Linux x64.')
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'qualified-cargo-')))
  roots.push(root)
  const project = path.join(root, 'not-the-package-name')
  const scratch = path.join(root, 'scratch')
  fs.mkdirSync(project)
  fs.mkdirSync(scratch, { mode: 0o700 })
  fs.mkdirSync(path.join(project, 'src'))
  fs.mkdirSync(path.join(project, 'tests'))
  fs.writeFileSync(path.join(project, 'Cargo.toml'), '[package]\nname="compiler_fixture"\nversion="0.1.0"\nedition="2021"\n[features]\ndefault=["chosen"]\nchosen=[]\nalternate=[]\n')
  fs.writeFileSync(path.join(project, 'Cargo.lock'), 'version = 4\n\n[[package]]\nname = "compiler_fixture"\nversion = "0.1.0"\n')
  fs.writeFileSync(path.join(project, 'src/lib.rs'), bad)
  // This would fail if executed. A compiler claim must never become runtime credit.
  fs.writeFileSync(path.join(project, 'tests/protected.rs'), '#[test]\nfn behavior_is_not_checked() { panic!("never execute this test in the compiler recipe"); }\n')
  fs.writeFileSync(path.join(project, 'asset.txt'), 'captured-and-protected-package-asset\n')
  const cargo = selectedFile('/usr/bin/cargo')
  const rustc = selectedFile('/usr/bin/rustc')
  // Host fixture selection only, not production discovery. These trusted system
  // binaries and their linked runtime are observed locally; nothing is installed.
  const probe = (executable: string, args: string[]) => {
    const result = spawnSync(executable, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LANG: 'C' }, timeout: 5000 })
    if (result.status !== 0) throw new Error(result.stderr || String(result.error))
    return result.stdout.trim()
  }
  const sysroot = probe(rustc.path, ['--print', 'sysroot'])
  const hostTriple = /^host: (.+)$/m.exec(probe(rustc.path, ['--version', '--verbose']))?.[1]
  if (!hostTriple) throw new Error('Actual rustc host missing.')
  const linked = probe('/usr/bin/ldd', [cargo.path, rustc.path])
  const runtimePaths = [...new Set([...linked.matchAll(/(?:=>\s+|^\s*)(\/[^\s]+)\s+\(/gm)].map(match => fs.realpathSync(match[1]!)))]
  if (!runtimePaths.length) throw new Error('Actual linked runtime selection missing.')
  const runtimeFiles = runtimePaths.map(selectedFile)
  const native = await createQualifiedRealHost({ projectRoot: project, artifact: qualifiedFixtureBinaries.native,
    bwrap: '/usr/bin/bwrap', runtimePaths: [cargo.path, rustc.path, sysroot === '/usr' ? '/usr/lib/rustlib' : sysroot] })
  cleanups.push(native.dispose)
  const prepare = (overrides: Partial<Parameters<typeof prepareQualifiedCargoRecipe>[0]> = {}) => prepareQualifiedCargoRecipe({
    projectRoot: project, scratchRoot: scratch, host: native.host, cargo: cargo.path, cargoSha256: cargo.sha256,
    rustc: rustc.path, rustcSha256: rustc.sha256, sysroot, hostTriple, runtimeFiles, editablePaths: ['src/lib.rs'], timeoutMs: 60_000, ...overrides,
  })
  const serviceFor = (prepared: Awaited<ReturnType<typeof prepare>>) => {
    if (!prepared.ok) throw new Error(prepared.reason)
    const registry = createVerificationAdapterRegistry()
    expect(registry.register(prepared.adapter)).toEqual({ ok: true })
    const evidenceDir = path.join(root, `evidence-${crypto.randomUUID()}`)
    const service = createToolchainVerificationService({ registry, evidenceDir,
      scratchRoot: scratch, supportedProfiles: ['native-sandbox'], qualifiedHost: native.host, candidateCompilerRecipe: prepared.recipe })
    return { service, evidenceDir, request: {
      plan: { schemaVersion: 1 as const, planId: 'qualified-cargo', operation: 'rank-candidates' as const,
        adapterId: prepared.recipe.adapterId, adapterVersion: prepared.recipe.adapterVersion, projectRoot: project,
        targets: [prepared.recipe.target], selectedChecks: [prepared.recipe.check], effectClass: 'isolated-local' as const,
        budgets: { wallClockMs: 60_000, maxOutputBytes: 1024 * 1024 } },
      worktreeScope: 'cargo-fixture', sessionId: 'compiler-only', requiredProfile: 'native-sandbox' as const,
      declaredInputs: prepared.recipe.inputs, candidates: [{ candidateId: 'fixed', patches: [{ relativePath: 'src/lib.rs', content: good }] }],
    } }
  }
  return { project, scratch, prepare, native, serviceFor }
}

describe('qualified Cargo compiler-only recipe (actual installed tools)', () => {
  test.skipIf(!enabled)('compiles library/test targets and feeds only an exact compiler claim to canonical ranking', async () => {
    const f = await fixture()
    const prepared = await f.prepare({ features: ['alternate'], noDefaultFeatures: true })
    expect(prepared.ok, JSON.stringify(prepared)).toBe(true)
    if (!prepared.ok) return
    const { service, evidenceDir, request } = f.serviceFor(prepared)
    const result = await service.verifyCandidates({ ...request, candidates: [
      { candidateId: 'still-broken', patches: [] }, ...request.candidates,
      { candidateId: 'protected-edit', patches: [{ relativePath: 'tests/protected.rs', content: '#[test] fn replaced() {}' }] },
    ] })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    const records = fs.readdirSync(evidenceDir).map(name => JSON.parse(fs.readFileSync(path.join(evidenceDir, name), 'utf8')))
    expect(result.ranking.winner?.candidateId, JSON.stringify({ ranking: result.ranking, decisions: result.claimDecisions, records })).toBe('fixed')
    const winner = result.ranking.winner!
    expect(result.claimDecisions[winner.resultId]).toMatchObject({ eligibility: 'admissible', propertyVerdict: 'pass' })
    const stored = service.readVerificationResult({ resultId: winner.resultId, worktreeScope: 'cargo-fixture', sessionId: 'compiler-only' })
    expect(stored.ok).toBe(true)
    if (stored.ok) {
      expect(stored.record.result).toMatchObject({ outcome: 'pass', claimKind: 'check', freshness: 'fresh', parserComplete: true,
        payload: { kind: 'diagnostics' }, coverage: { requiredClaims: 3, satisfiedClaims: 3, incompleteBranches: [] } })
      expect(stored.record.result.payload).not.toHaveProperty('executedCases')
    }
    expect(result.ranking.rejected.map(row => row.candidateId)).toEqual(expect.arrayContaining(['still-broken', 'protected-edit']))
    expect(records.some(record => record.result.outcome === 'fail' && record.result.payload.kind === 'diagnostics' &&
      record.result.payload.items.some((diagnostic: any) => diagnostic.code === 'E0382' && diagnostic.file === 'src/lib.rs'))).toBe(true)
    expect(records.every(record => record.result.payload.kind === 'diagnostics')).toBe(true)
    expect(fs.readFileSync(path.join(f.project, 'src/lib.rs'), 'utf8')).toBe(bad)
    expect(result.publication).toBeUndefined()
    expect(result.applyWinner({ candidateId: 'fixed', manifestHash: result.manifestHash, evidenceId: winner.resultId }).ok).toBe(false)
    expect(f.native.retainedScopes()).toBe(0)
    expect(fs.readdirSync(f.scratch)).toEqual([])
    const defaults = await f.prepare()
    if (!defaults.ok) throw new Error(defaults.reason)
    const defaultService = f.serviceFor(defaults)
    const defaultFeatures = await defaultService.service.verifyCandidates(defaultService.request)
    expect(defaultFeatures.ok && defaultFeatures.ranking.winner?.candidateId, JSON.stringify(defaultFeatures)).toBe('fixed')
  }, 120_000)

  test.skipIf(!enabled)('refuses closure/config drift, a copied recipe and a copied host', async () => {
    const f = await fixture()
    const prepared = await f.prepare()
    if (!prepared.ok) throw new Error(prepared.reason)
    const copied = f.serviceFor({ ...prepared, recipe: { ...prepared.recipe } })
    expect(await copied.service.verifyCandidates(copied.request)).toMatchObject({ ok: false, reason: expect.stringContaining('original prepared') })
    const real = f.serviceFor(prepared)
    const sourceRefusal = await real.service.verifyCandidates({ ...real.request, candidates: [
      { candidateId: 'external-read', patches: [{ relativePath: 'src/lib.rs', content: 'pub const X: &str = include_str!("/usr/share/os-release");\n' }] },
      { candidateId: 'visualizer', patches: [{ relativePath: 'src/lib.rs', content: '#![debugger_visualizer(natvis_file="/usr/share/external.natvis")]\npub fn answer() {}\n' }] },
    ] })
    if (!sourceRefusal.ok) throw new Error(sourceRefusal.reason)
    expect(sourceRefusal.ranking.winner).toBeUndefined()
    expect(sourceRefusal.ranking.rejected).toHaveLength(2)
    expect(sourceRefusal.ranking.rejected.every(row => row.reason.includes('external input selector'))).toBe(true)
    fs.writeFileSync(path.join(f.project, 'new-asset.txt'), 'not part of the admitted closure')
    expect(await real.service.verifyCandidates(real.request)).toMatchObject({ ok: false, reason: expect.stringContaining('closure changed') })
    fs.rmSync(path.join(f.project, 'new-asset.txt'))
    const forgedHost = await f.prepare({ host: { ...f.native.host } })
    expect(forgedHost.ok).toBe(false)
    fs.mkdirSync(path.join(f.project, '.cargo'))
    fs.writeFileSync(path.join(f.project, '.cargo/config.toml'), '[build]\nrustflags=["--cfg", "hidden"]\n')
    const config = await f.prepare()
    expect(config).toMatchObject({ ok: false, reason: expect.stringContaining('config overrides') })
    fs.rmSync(path.join(f.project, '.cargo'), { recursive: true })
    const controller = new AbortController()
    controller.abort()
    expect((await f.prepare({ signal: controller.signal })).ok).toBe(false)
    fs.writeFileSync(path.join(path.dirname(f.project), 'Cargo.toml'), '[workspace]\nmembers=["not-the-package-name"]\n')
    expect(await f.prepare()).toMatchObject({ ok: false, reason: expect.stringContaining('Ancestor Cargo') })
  }, 120_000)

  test.skipIf(!enabled)('prepares metadata with URL-sensitive scratch paths without raw-path package-ID guesses', async () => {
    const f = await fixture()
    const specialScratch = path.join(f.scratch, 'space # percent% café')
    fs.mkdirSync(specialScratch, { mode: 0o700 })
    const prepared = await f.prepare({ scratchRoot: specialScratch })
    expect(prepared.ok, JSON.stringify(prepared)).toBe(true)
    expect(fs.readdirSync(specialScratch)).toEqual([])
    expect(f.native.retainedScopes()).toBe(0)
  }, 120_000)

  test.skipIf(!enabled)('refuses dependencies and package/workspace ambiguity rather than using a partial profile', async () => {
    const f = await fixture()
    fs.appendFileSync(path.join(f.project, 'Cargo.toml'), '[workspace]\nmembers=["other"]\n')
    fs.mkdirSync(path.join(f.project, 'other'))
    fs.writeFileSync(path.join(f.project, 'other/Cargo.toml'), '[package]\nname="other"\nversion="0.1.0"\n')
    const workspace = await f.prepare()
    expect(workspace.ok).toBe(false)
    fs.rmSync(path.join(f.project, 'other'), { recursive: true })
    fs.writeFileSync(path.join(f.project, 'Cargo.toml'), '[package]\nname="compiler_fixture"\nversion="0.1.0"\nedition="2021"\n[dependencies]\nabsent_dependency="=0.0.1"\n')
    const dependencies = await f.prepare()
    expect(dependencies.ok).toBe(false)
    expect(fs.readFileSync(path.join(f.project, 'src/lib.rs'), 'utf8')).toBe(bad)
    expect(f.native.retainedScopes()).toBe(0)
    fs.writeFileSync(path.join(f.project, 'Cargo.toml'), '[package]\nname="compiler_fixture"\nversion="0.1.0"\nedition="2021"\n')
    for (const source of [
      'pub const EXTERNAL: &str = include_str!("/usr/share/os-release");\n',
      '#![debugger_visualizer(natvis_file="/usr/share/external.natvis")]\npub fn public() {}\n',
      '#![feature(something_experimental)]\npub fn public() {}\n',
    ]) {
      fs.writeFileSync(path.join(f.project, 'src/lib.rs'), source)
      expect(await f.prepare()).toMatchObject({ ok: false, reason: expect.stringContaining('external input selector') })
    }
    fs.writeFileSync(path.join(f.project, 'src/lib.rs'), bad)
    fs.writeFileSync(path.join(f.project, 'Cargo.toml'), '[package]\nname="compiler_fixture"\nversion="0.1.0"\n[lib]\n"harness"=false\n')
    expect(await f.prepare()).toMatchObject({ ok: false, reason: expect.stringContaining('Unsupported Cargo manifest') })
  }, 120_000)
})

