import { describe, expect, test } from 'bun:test'

import { discoverVerificationTarget, type VerificationToolObservation } from '../target-discovery'

const identity = 'a'.repeat(64)
const metadata = (captured: Array<readonly [string, 'file' | 'directory', string?]>) =>
  captured.map(([path, kind, text]) => ({ path, kind, ...(text ? { text } : {}) }))

function observation(version = '1.85.0'): VerificationToolObservation {
  return { available: true, version, executableSha256: identity }
}

describe('TV-01 metadata-only target discovery', () => {
  test('selects a nested Cargo owner and its workspace lockfile without touching the repository root source', async () => {
    const result = await discoverVerificationTarget({
      projectRoot: '/repo',
      targetPath: 'crates/nested/src/lib.rs',
      inventory: metadata([
        ['src/lib.rs', 'file'],
        ['Cargo.toml', 'file'],
        ['Cargo.lock', 'file'],
        ['crates/nested/Cargo.toml', 'file'],
        ['crates/nested/src/lib.rs', 'file'],
      ]),
      descriptorId: 'language.rust',
      operation: 'build',
      probe: async () => observation(),
    })

    expect(result).toMatchObject({
      status: 'selected', root: 'crates/nested',
      manifest: 'crates/nested/Cargo.toml',
      lockfiles: ['Cargo.lock'],
      tools: [{ tool: 'cargo', status: 'available', version: '1.85.0', executableSha256: identity }],
    })
    expect(result.root).not.toBe('')
    expect(result.recipeId).toMatch(/^[a-f0-9]{64}$/)
  })

  test('separates nested workspace ownership, package metadata, declared checks, and tool probes', async () => {
    const probes: string[] = []
    const result = await discoverVerificationTarget({
      projectRoot: '/repo',
      targetPath: 'sdk/src/index.ts',
      inventory: metadata([
        ['package.json', 'file', '{"scripts":{"test":"auto-install-and-run"}}'],
        ['sdk/package.json', 'file', '{"exports":{".":"./src/index.ts"},"compilerOptions":{"strict":true},"scripts":{"test":"bun test"}}'],
        ['sdk/tsconfig.json', 'file', '{"compilerOptions":{"strict":true}}'],
        ['bun.lock', 'file'],
      ]),
      probe: async (tool) => { probes.push(tool.tool); return observation('2.0.0') },
    })
    expect(result.status).toBe('selected')
    expect(result.root).toBe('sdk')
    expect(result.manifest).toBe('sdk/package.json')
    expect(result.packageExports).toEqual({ '.': './src/index.ts' })
    expect(result.lockfiles).toEqual(['bun.lock'])
    expect(probes).toEqual([])
    expect(result.policy.status).toBe('unadmitted')
    expect(result.coverage.status).toBe('discovery-only')
  })

  test('requires explicit ownership for ambiguous HDL/Coq input and honors approved override', async () => {
    const ambiguous = await discoverVerificationTarget({
      projectRoot: '/repo',
      targetPath: 'proof/Typed.v',
      inventory: metadata([['proof/Typed.v', 'file']]),
    })
    expect(ambiguous.status).toBe('ambiguous-owner')
    expect(ambiguous.recipeId).toBeUndefined()

    const explicit = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'proof/Typed.v', descriptorId: 'model.coq', rootOverride: 'proof',
      inventory: metadata([['proof/Typed.v', 'file'], ['proof/_CoqProject', 'file']]),
    })
    expect(explicit).toMatchObject({ status: 'selected', descriptor: { id: 'model.coq' }, root: 'proof', manifest: 'proof/_CoqProject' })
  })

  test('allows artifact-only inspection without a source manifest or an installed tool', async () => {
    const result = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'dist/component.wasm',
      inventory: metadata([['dist/component.wasm', 'file']]), operation: 'inspect',
    })
    expect(result).toMatchObject({ status: 'selected', root: '', tools: [], coverage: { status: 'discovery-only' } })
    expect(result.recipeId).toMatch(/^[a-f0-9]{64}$/)
  })

  test('rejects unknown operations and never launches misleading manifest commands', async () => {
    let launches = 0
    const probe = async () => { launches++; return observation() }
    const unsupported = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'dist/component.unknown', operation: 'build',
      inventory: metadata([['dist/component.unknown', 'file']]), probe,
    })
    expect(unsupported.status).toBe('unclassified')

    const operation = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'dist/component.wasm', operation: 'refactor',
      inventory: metadata([['dist/component.wasm', 'file']]), probe,
    })
    expect(operation.status).toBe('unsupported-operation')
    expect(launches).toBe(0)
  })

  test('checks the operation on the discovered owner before probing', async () => {
    let probes = 0
    const result = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'proof/Typed.v', operation: 'replay',
      inventory: metadata([['proof/_CoqProject', 'file']]),
      probe: async () => { probes++; return observation() },
    })
    expect(result).toMatchObject({ status: 'unsupported-operation', descriptor: { id: 'model.coq' } })
    expect(result.recipeId).toBeUndefined()
    expect(probes).toBe(0)
  })

  test('keys the discovery recipe on target, manifest, compiler config and captured locks', async () => {
    const discover = (targetPath: string, config: string, lock: string, command: string) => discoverVerificationTarget({
      projectRoot: '/repo', targetPath, operation: 'test',
      inventory: metadata([
        ['sdk/package.json', 'file', JSON.stringify({ scripts: { test: command } })],
        ['sdk/tsconfig.json', 'file', JSON.stringify({ compilerOptions: { target: config } })],
        ['bun.lock', 'file', lock],
      ]),
    })
    const original = await discover('sdk/src/a.ts', 'ES2020', 'lock-1', 'fixture test')
    expect(original.compilerFlags).toEqual({ target: 'ES2020' })
    for (const request of [
      discover('sdk/src/b.ts', 'ES2020', 'lock-1', 'fixture test'),
      discover('sdk/src/a.ts', 'ES2022', 'lock-1', 'fixture test'),
      discover('sdk/src/a.ts', 'ES2020', 'lock-2', 'fixture test'),
      discover('sdk/src/a.ts', 'ES2020', 'lock-1', 'fixture check'),
    ]) expect((await request).recipeId).not.toBe(original.recipeId)
  })

  test('reports incompatible tool versions instead of silently accepting them', async () => {
    const result = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'native/src/main.zig', descriptorId: 'language.zig',
      inventory: metadata([['build.zig', 'file'], ['native/src/main.zig', 'file']]),
      probe: async () => observation('0.1.0'),
    })
    // Zig itself has no minimum version, so this fixture proves actual host reports remain separate.
    expect(result.status).toBe('selected')
    expect(result.tools[0]?.status).toBe('available')

    const stale = await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'native/src/main.zig', descriptorId: 'language.zig',
      inventory: metadata([['build.zig', 'file'], ['native/src/main.zig', 'file']]),
      probe: async () => ({ available: true, version: 'not-a-version', executableSha256: identity }),
    })
    expect(stale.tools[0]?.status).toBe('unavailable')
  })

  test('rejects missing roots, unknown descriptors, and path escapes before probing', async () => {
    let probed = false
    const probe = async () => { probed = true; return observation() }
    expect((await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'src/lib.rs', inventory: metadata([['src/lib.rs', 'file']]), probe,
    })).status).toBe('missing-root')
    expect((await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'src/lib.rs', descriptorId: 'unknown.adapter', inventory: [], probe,
    })).status).toBe('unknown-descriptor')
    expect((await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: '../outside.rs', inventory: [], probe,
    })).status).toBe('invalid-input')
    expect((await discoverVerificationTarget({
      projectRoot: '/repo', targetPath: 'src/lib.rs', inventory: [{ path: 'Cargo.toml', kind: 'file' }, { path: '../Cargo.toml', kind: 'file' }], probe,
    })).status).toBe('invalid-input')
    expect(probed).toBe(false)
  })
})
