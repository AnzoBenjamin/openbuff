import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildScopedExecutionEnvironment } from '../qualified-environment'
import {
  buildDarwinConfinementCommand,
  buildLinuxConfinementCommand,
  buildScrubbedVerificationEnv,
  buildWindowsConfinementCommand,
  captureQualifiedSupportingFiles,
  detectHostIsolationProfiles,
  digestQualifiedSupportingFiles,
  executeQualifiedVerification,
} from '../qualified-executor'

import type {
  QualifiedCargoResources,
  QualifiedExecutionRequest,
  QualifiedNativeExecutionHost,
} from '../qualified-types'

const temporaryRoots: string[] = []

afterEach(() => {
  mock.restore()
  for (const root of temporaryRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function request(
  overrides: Partial<QualifiedExecutionRequest> = {},
): QualifiedExecutionRequest {
  return {
    executable: process.execPath,
    args: [],
    cwd: '/host-selected-input-not-read-by-preflight',
    scratchDir: '/host-selected-scratch-not-read-by-preflight',
    effectClass: 'isolated-local',
    requiredProfile: 'native-sandbox',
    supportedProfiles: ['native-sandbox'],
    timeoutMs: 5_000,
    maxOutputBytes: 4096,
    ...overrides,
  }
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

function resourceFixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'openbuff-cargo-resources-')))
  temporaryRoots.push(root)
  const source = path.join(root, 'source')
  const scratch = path.join(root, 'scratch')
  fs.mkdirSync(source)
  fs.mkdirSync(scratch, { mode: 0o700 })
  fs.writeFileSync(path.join(source, 'safe.txt'), 'input')
  const rustc = path.join(root, 'rustc')
  fs.writeFileSync(rustc, 'host-selected-compiler')
  const support = path.join(root, 'librustc-driver.so')
  fs.writeFileSync(support, 'host-selected-runtime')
  const resources: QualifiedCargoResources = {
    rustc,
    rustcSha256: sha256(fs.readFileSync(rustc)),
    supportingFiles: [{ path: support, sha256: sha256(fs.readFileSync(support)) }],
  }
  return { root, source, scratch, rustc, support, resources }
}

describe('TV-02 host-selected Cargo resource observations', () => {
  test('selects sorted frozen descriptors with the same manifest commitment as expected-hash verification', () => {
    const { root, support, resources } = resourceFixture()
    const second = path.join(root, 'libstd.rmeta')
    fs.writeFileSync(second, 'metadata')
    const paths = [second, support]
    const selected = captureQualifiedSupportingFiles(paths)
    expect(selected.files).toEqual([
      resources.supportingFiles[0]!,
      { path: second, sha256: sha256('metadata') },
    ].sort((left, right) => left.path < right.path ? -1 : 1))
    expect(selected.digest).toBe(digestQualifiedSupportingFiles(selected.files))
    expect(Object.isFrozen(selected)).toBe(true)
    expect(Object.isFrozen(selected.files)).toBe(true)
    expect(selected.files.every(Object.isFrozen)).toBe(true)
    paths[0] = '/mutated-after-capture'
    expect(selected.files.some(file => file.path === '/mutated-after-capture')).toBe(false)
    expect(captureQualifiedSupportingFiles([])).toEqual({ files: [], digest: sha256('[]') })
    const read = spyOn(fs, 'readSync')
    const alias = path.join(root, 'alias')
    fs.symlinkSync(support, alias)
    for (const invalid of [undefined, {}, [null], ['relative'], [support, support], Array(513).fill(support), [alias], [root], [`${root}/./libstd.rmeta`]]) {
      expect(() => captureQualifiedSupportingFiles(invalid as readonly string[])).toThrow()
    }
    expect(read).not.toHaveBeenCalled()
  })

  test('checks assertActive during preflight and each chunk, propagates aborts, and closes opened descriptors', () => {
    const { support } = resourceFixture()
    fs.writeFileSync(support, Buffer.alloc(3 * 1024 ** 2, 17))
    const preflight = new AbortController()
    const originalStat = fs.lstatSync
    const stat = spyOn(fs, 'lstatSync').mockImplementation(((...args: unknown[]) => {
      const observed = Reflect.apply(originalStat, fs, args)
      if (args[0] === support) preflight.abort(new Error('stopped during preflight'))
      return observed
    }) as typeof fs.lstatSync)
    const read = spyOn(fs, 'readSync')
    expect(() => captureQualifiedSupportingFiles([support], { assertActive: () => preflight.signal.throwIfAborted() })).toThrow('stopped during preflight')
    expect(read).not.toHaveBeenCalled()
    stat.mockRestore()
    read.mockRestore()

    const duringRead = new AbortController()
    const originalRead = fs.readSync
    const close = spyOn(fs, 'closeSync')
    const chunks = spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
      const count = Reflect.apply(originalRead, fs, args)
      duringRead.abort(new Error('stopped after first chunk'))
      return count
    }) as typeof fs.readSync)
    expect(() => captureQualifiedSupportingFiles([support], { assertActive: () => duringRead.signal.throwIfAborted() })).toThrow('stopped after first chunk')
    expect(chunks).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(chunks.mock.calls[0]![0])
    expect((chunks.mock.calls[0]![1] as Buffer).length).toBe(1024 ** 2)
  })

  test.skipIf(process.platform === 'win32')('refuses FIFOs before open and uses nonblocking nofollow opens if a regular path is swapped to a FIFO', () => {
    const { root, support } = resourceFixture()
    const fifo = path.join(root, 'runtime.fifo')
    const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8' })
    expect(made.status, made.stderr).toBe(0)
    const originalOpen = fs.openSync
    const open = spyOn(fs, 'openSync')
    const read = spyOn(fs, 'readSync')
    expect(() => captureQualifiedSupportingFiles([fifo])).toThrow(/bounded regular file/)
    expect(() => digestQualifiedSupportingFiles([{ path: fifo, sha256: sha256('') }])).toThrow(/bounded regular file/)
    expect(open).not.toHaveBeenCalled()
    open.mockImplementation(((...args: unknown[]) => {
      if (args[0] === support) fs.renameSync(fifo, support)
      return Reflect.apply(originalOpen, fs, args)
    }) as typeof fs.openSync)
    expect(() => captureQualifiedSupportingFiles([support])).toThrow(/not a regular file/)
    const flags = open.mock.calls[0]![1] as number
    expect(flags & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW)
    expect(flags & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK)
    expect(read).not.toHaveBeenCalled()
  })

  test('honors cancellation and the absolute deadline during initial resource capture without allocating scratch', async () => {
    const { source, scratch, resources } = resourceFixture()
    const originalRead = fs.readSync
    const host = { kind: 'verified-native-sandbox', backend: 'native-exec', context: {} } as QualifiedNativeExecutionHost
    for (const stop of ['cancelled', 'deadline']) {
      let now = 0
      const clock = spyOn(performance, 'now').mockImplementation(() => now)
      const controller = new AbortController()
      const read = spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
        const count = Reflect.apply(originalRead, fs, args)
        if (stop === 'cancelled') controller.abort(new Error('fixture cancellation'))
        else now = 100
        return count
      }) as typeof fs.readSync)
      try {
        const result = await executeQualifiedVerification(request({
          cwd: source, scratchDir: scratch, host, cargoResources: resources,
          signal: controller.signal, timeoutMs: 100,
        }))
        expect(result).toMatchObject({ status: 'refused', code: 'NATIVE_ENFORCEMENT_UNAVAILABLE', cleanupConfirmed: true })
        if (result.status !== 'refused') throw new Error(JSON.stringify(result))
        expect(result.reason).toContain(stop === 'cancelled' ? 'cancelled' : 'deadline')
        expect(read).toHaveBeenCalledTimes(1)
        expect(fs.readdirSync(scratch)).toEqual([])
      } finally {
        read.mockRestore()
        clock.mockRestore()
      }
    }
  })

  test('hashes canonical sorted path/hash pairs, accepts empty plumbing manifests, and observes actual bytes', () => {
    const { root, resources } = resourceFixture()
    const second = { path: path.join(root, 'libstd.rmeta'), sha256: sha256('std metadata') }
    fs.writeFileSync(second.path, 'std metadata')
    const files = [...resources.supportingFiles, second]
    const pairs = files.map(file => [file.path, file.sha256]).sort(([left], [right]) => left! < right! ? -1 : 1)
    expect(digestQualifiedSupportingFiles(files)).toBe(sha256(JSON.stringify(pairs)))
    expect(digestQualifiedSupportingFiles([...files].reverse())).toBe(digestQualifiedSupportingFiles(files))
    expect(digestQualifiedSupportingFiles([])).toBe(sha256('[]'))
    fs.writeFileSync(second.path, 'bad metadata')
    expect(() => digestQualifiedSupportingFiles(files)).toThrow(/SHA-256/)
  })

  test('rejects malformed resource requests before allocation or target effects', async () => {
    const { root, source, scratch, rustc, support, resources } = resourceFixture()
    const alias = path.join(root, 'alias')
    const parentAlias = path.join(root, 'parent-alias')
    fs.symlinkSync(support, alias)
    fs.symlinkSync(root, parentAlias)
    const malformed: unknown[] = [
      null, [], 'runtime', {},
      { ...resources, rustc: 'relative/rustc' },
      { ...resources, rustc: `${rustc}\0` },
      { ...resources, rustc: '/'.repeat(4097) },
      { ...resources, rustcSha256: 'A'.repeat(64) },
      { ...resources, rustcSha256: '0'.repeat(63) },
      { ...resources, rustc: source },
      { ...resources, rustc: path.join(root, 'missing') },
      { ...resources, rustcSha256: '0'.repeat(64) },
      { ...resources, supportingFiles: undefined },
      { ...resources, supportingFiles: {} },
      { ...resources, supportingFiles: [null] },
      { ...resources, supportingFiles: [resources.supportingFiles[0], resources.supportingFiles[0]] },
      { ...resources, supportingFiles: Array(513).fill(resources.supportingFiles[0]) },
      { ...resources, supportingFiles: [{ path: support, sha256: 'A'.repeat(64) }] },
      { ...resources, supportingFiles: [{ path: support, sha256: '0'.repeat(64) }] },
      { ...resources, supportingFiles: [{ path: alias, sha256: resources.supportingFiles[0]!.sha256 }] },
      { ...resources, supportingFiles: [{ path: path.join(parentAlias, path.basename(support)), sha256: resources.supportingFiles[0]!.sha256 }] },
      { ...resources, supportingFiles: [{ path: `${root}/./${path.basename(support)}`, sha256: resources.supportingFiles[0]!.sha256 }] },
      { ...resources, supportingFiles: [{ path: source, sha256: '0'.repeat(64) }] },
      { ...resources, supportingFiles: [{ path: rustc, sha256: resources.rustcSha256 }] },
      { ...resources, args: ['--unreviewed'] },
      { ...resources, supportingFiles: [{ ...resources.supportingFiles[0], read: () => 'callback' }] },
    ]
    const host = { kind: 'verified-native-sandbox', backend: 'native-exec', context: {} } as QualifiedNativeExecutionHost
    for (const cargoResources of malformed) {
      const result = await executeQualifiedVerification(request({
        cwd: source, scratchDir: scratch, host,
        cargoResources: cargoResources as QualifiedCargoResources,
      }))
      expect(result).toMatchObject({ status: 'refused', code: 'INVALID_CARGO_RESOURCES', cleanupConfirmed: true })
      expect(fs.readdirSync(scratch)).toEqual([])
    }
  })

  test('allows exactly 512 unique files but rejects oversized files and aggregate sizes before streaming', () => {
    const { root } = resourceFixture()
    const files = Array.from({ length: 512 }, (_, index) => {
      const selected = path.join(root, `file-${index}`)
      fs.writeFileSync(selected, '')
      return { path: selected, sha256: sha256('') }
    })
    const selected = captureQualifiedSupportingFiles(files.map(file => file.path))
    expect(selected.digest).toBe(digestQualifiedSupportingFiles(files))
    expect(() => digestQualifiedSupportingFiles([...files, files[0]!])).toThrow(/512/)
    const big = (index: number, bytes: number) => {
      const selected = path.join(root, `large-${index}`)
      fs.closeSync(fs.openSync(selected, 'wx'))
      fs.truncateSync(selected, bytes)
      return { path: selected, sha256: '0'.repeat(64) }
    }
    const read = spyOn(fs, 'readSync')
    const oversized = big(0, 512 * 1024 ** 2 + 1)
    const aggregate = Array.from({ length: 5 }, (_, index) => big(index + 1, 512 * 1024 ** 2))
    expect(() => digestQualifiedSupportingFiles([oversized])).toThrow(/bounded regular file/)
    expect(() => captureQualifiedSupportingFiles([oversized.path])).toThrow(/bounded regular file/)
    expect(() => digestQualifiedSupportingFiles(aggregate)).toThrow(/2 GiB/)
    expect(() => captureQualifiedSupportingFiles(aggregate.map(file => file.path))).toThrow(/2 GiB/)
    expect(read).not.toHaveBeenCalled()
  })

  test('streams large resources in bounded chunks and rejects path replacement during hashing', () => {
    const { support } = resourceFixture()
    const bytes = Buffer.alloc(3 * 1024 ** 2 + 17, 42)
    fs.writeFileSync(support, bytes)
    const file = { path: support, sha256: sha256(bytes) }
    const original = fs.readSync
    const read = spyOn(fs, 'readSync')
    expect(digestQualifiedSupportingFiles([file])).toMatch(/^[a-f0-9]{64}$/)
    expect(read.mock.calls.length).toBe(4)
    for (const call of read.mock.calls) {
      expect((call[1] as Buffer).byteLength).toBeLessThanOrEqual(1024 ** 2)
    }
    read.mockRestore()
    let replaced = false
    spyOn(fs, 'readSync').mockImplementation(((...args: unknown[]) => {
      const count = Reflect.apply(original, fs, args)
      if (!replaced) {
        replaced = true
        const replacement = `${support}.replacement`
        fs.writeFileSync(replacement, bytes)
        fs.renameSync(replacement, support)
      }
      return count
    }) as typeof fs.readSync)
    expect(() => digestQualifiedSupportingFiles([file])).toThrow(/generation changed/)
  })
})

describe('TV-02 scoped verification environment', () => {
  test('drops ambient credentials and loaders, records names, and admits only explicit benign overrides', () => {
    const build = () =>
      buildScopedExecutionEnvironment({
        ambient: {
          PATH: '/ambient/never-selected',
          HOME: '/ambient/home-never-selected',
          TMPDIR: '/ambient/tmp-never-selected',
          TEMP: '/ambient/temp-never-selected',
          TMP: '/ambient/tmp-never-selected',
          ANTHROPIC_API_KEY: 'fixture-anthropic-key',
          OPENAI_API_KEY: 'fixture-openai-key',
          GH_TOKEN: 'fixture-github-token',
          LD_PRELOAD: '/fixture/loader.so',
          NODE_OPTIONS: '--require=/fixture/loader.js',
          SAFE_FLAG: 'ambient flag is not admitted',
          LANG: 'C.UTF-8',
          TZ: 'UTC',
        },
        explicit: {
          PATH: '/opt/openbuff-fixture/bin:/usr/bin',
          BENIGN_FLAG: 'enabled-for-fixture',
          OUTPUT: 'ordinary fixture output is data',
          HOME: '/request/cannot-override-home',
          GIT_CONFIG_GLOBAL: '/request/cannot-select-git-config',
          PYTHONPATH: '/fixture/python-loader',
          FIXTURE_TOKEN: 'fixture-token-value',
        },
        scratchDirectory: '/scratch/private-attempt',
        readOnlyCacheDirectory: '/cache/host-selected',
      })
    const filtered = build()
    const env = filtered.env
    expect(env.PATH).toBe('/opt/openbuff-fixture/bin:/usr/bin')
    expect(env.BENIGN_FLAG).toBe('enabled-for-fixture')
    expect(env.OUTPUT).toBe('ordinary fixture output is data')
    expect(env.SAFE_FLAG).toBeUndefined()
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
    expect(env.OPENAI_API_KEY).toBeUndefined()
    expect(env.GH_TOKEN).toBeUndefined()
    expect(env.LD_PRELOAD).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.PYTHONPATH).toBeUndefined()
    expect(env.FIXTURE_TOKEN).toBeUndefined()
    expect(env.LANG).toBe('C.UTF-8')
    expect(env.TZ).toBe('UTC')
    expect(env.HOME).toBe('/scratch/private-attempt/home')
    expect(env.TMPDIR).toBe('/scratch/private-attempt/tmp')
    expect(env.TEMP).toBe('/scratch/private-attempt/tmp')
    expect(env.TMP).toBe('/scratch/private-attempt/tmp')
    expect(env.OPENBUFF_VERIFICATION_SCRATCH).toBe('/scratch/private-attempt')
    expect(env.OPENBUFF_VERIFICATION_RO_CACHE).toBe('/cache/host-selected')
    expect(env.GIT_CONFIG_GLOBAL).toBe('/dev/null')
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(filtered.ambientExcluded).toEqual(
      expect.arrayContaining([
        'PATH',
        'HOME',
        'TMPDIR',
        'TEMP',
        'TMP',
        'ANTHROPIC_API_KEY',
        'OPENAI_API_KEY',
        'GH_TOKEN',
        'LD_PRELOAD',
        'NODE_OPTIONS',
        'SAFE_FLAG',
      ]),
    )
    expect(filtered.explicitExcluded).toEqual(
      expect.arrayContaining([
        'HOME',
        'GIT_CONFIG_GLOBAL',
        'PYTHONPATH',
        'FIXTURE_TOKEN',
      ]),
    )
    expect(new Set(filtered.ambientExcluded).size).toBe(
      filtered.ambientExcluded.length,
    )
    expect(new Set(filtered.explicitExcluded).size).toBe(
      filtered.explicitExcluded.length,
    )
    expect(
      filtered.ambientExcluded.every((name) => /^[A-Z][A-Z0-9_]*$/.test(name)),
    ).toBe(true)
    expect(Object.values(env).join('\n')).not.toContain('fixture-token-value')
    expect(build().digest).toBe(filtered.digest)
    expect(filtered.digest).toMatch(/^[a-f0-9]{64}$/)
  })

  test('hashes sorted key/value pairs and accepts only coherent absolute runtime PATH selections', () => {
    const common = {
      ambient: {},
      scratchDirectory: '/scratch/deterministic-attempt',
    } as const
    const first = buildScopedExecutionEnvironment({
      ...common,
      explicit: {
        Z_FLAG: 'last',
        A_FLAG: 'first',
        PATH: '/opt/fixture-runtime:/usr/bin',
      },
    })
    const reordered = buildScopedExecutionEnvironment({
      ...common,
      explicit: {
        PATH: '/opt/fixture-runtime:/usr/bin',
        A_FLAG: 'first',
        Z_FLAG: 'last',
      },
    })
    expect(reordered.digest).toBe(first.digest)
    expect(Object.keys(first.env)).toEqual([...Object.keys(first.env)].sort())
    const changed = buildScopedExecutionEnvironment({
      ...common,
      explicit: {
        Z_FLAG: 'changed',
        A_FLAG: 'first',
        PATH: '/opt/fixture-runtime:/usr/bin',
      },
    })
    expect(changed.digest).not.toBe(first.digest)
    for (const selectedPath of [
      'relative/bin',
      '/usr/bin::/bin',
      '/usr/bin:relative/bin',
    ]) {
      expect(() =>
        buildScopedExecutionEnvironment({
          ...common,
          explicit: { PATH: selectedPath },
        }),
      ).toThrow(/absolute locations only/)
    }
    expect(() =>
      buildScopedExecutionEnvironment({
        ...common,
        path: '/opt/host-selected',
        explicit: { PATH: '/opt/different-selection' },
      }),
    ).toThrow(/selections must be coherent/)

    const wrapped = buildScrubbedVerificationEnv(
      { PATH: '/ambient/not-used', HOME: '/ambient/not-used' },
      '/scratch/wrapped-attempt',
      undefined,
      { PATH: '/opt/explicit-runtime', SAFE_FLAG: 'explicit fixture flag' },
    )
    expect(wrapped.PATH).toBe('/opt/explicit-runtime')
    expect(wrapped.SAFE_FLAG).toBe('explicit fixture flag')
    expect(wrapped.HOME).toBe('/scratch/wrapped-attempt/home')
    expect(wrapped.OPENBUFF_VERIFICATION_RO_CACHE).toBeUndefined()
  })
})

describe('TV-02 qualified preflight refusals', () => {
  test('refuses unsupported profiles and never self-issues nonlocal approval', async () => {
    expect(
      await executeQualifiedVerification(
        request({
          requiredProfile: 'wasm-sandbox',
          supportedProfiles: ['native-sandbox'],
        }),
      ),
    ).toMatchObject({
      status: 'refused',
      code: 'UNSUPPORTED_ISOLATION_PROFILE',
      cleanupConfirmed: true,
    })
    expect(
      await executeQualifiedVerification(
        request({
          effectClass: 'external-preview',
          requiredProfile: 'external-preview',
          supportedProfiles: ['external-preview'],
        }),
      ),
    ).toMatchObject({
      status: 'refused',
      code: 'MISSING_EXTERNAL_APPROVAL',
    })
    expect(
      await executeQualifiedVerification(
        request({
          effectClass: 'external-preview',
          requiredProfile: 'external-preview',
          supportedProfiles: ['external-preview'],
          approvedTarget: 'nonsecret-fixture-target',
        }),
      ),
    ).toMatchObject({
      status: 'refused',
      code: 'EXTERNAL_PROFILE_NOT_REGISTERED',
    })
  })

  test('refuses a missing host, disabled confinement, malformed argv, and invalid budgets before launch', async () => {
    expect(await executeQualifiedVerification(request())).toMatchObject({
      status: 'refused',
      code: 'NATIVE_PROFILE_REQUIRED',
    })
    expect(
      await executeQualifiedVerification(request({ useOsConfinement: false })),
    ).toMatchObject({
      status: 'refused',
      code: 'UNSUPPORTED_ISOLATION_PROFILE',
    })
    expect(
      await executeQualifiedVerification(
        request({ executable: 'relative/tool' }),
      ),
    ).toMatchObject({
      status: 'refused',
      code: 'INVALID_EXECUTABLE_OR_ARGS',
    })
    expect(
      await executeQualifiedVerification(request({ args: ['bad\0argument'] })),
    ).toMatchObject({
      status: 'refused',
      code: 'INVALID_EXECUTABLE_OR_ARGS',
    })
    expect(
      await executeQualifiedVerification(
        request({ args: Array.from({ length: 257 }, () => 'x') }),
      ),
    ).toMatchObject({
      status: 'refused',
      code: 'INVALID_EXECUTABLE_OR_ARGS',
    })
    for (const budget of [
      { timeoutMs: 0 },
      { timeoutMs: 1.5 },
      { maxOutputBytes: 0 },
      { maxOutputBytes: 1024 ** 3 + 1 },
    ]) {
      expect(await executeQualifiedVerification(request(budget))).toMatchObject(
        {
          status: 'refused',
          code: 'INVALID_BUDGET',
        },
      )
    }
  })

  test('rejects a forged plain host object without invoking its spawn capability', async () => {
    const container = fs.realpathSync(
      fs.mkdtempSync(
        path.join(fs.realpathSync(tmpdir()), 'openbuff-qualified-preflight-'),
      ),
    )
    temporaryRoots.push(container)
    const sourceRoot = path.join(container, 'source')
    const scratchParent = path.join(container, 'scratch')
    fs.mkdirSync(sourceRoot)
    fs.mkdirSync(scratchParent)
    fs.writeFileSync(
      path.join(sourceRoot, 'safe.txt'),
      'benign explicit fixture',
    )
    const spawn = mock(() => {
      throw new Error('A forged host must not spawn')
    })
    // This is intentionally unregistered test data, not native authority.
    const forgedContext = {
      spawn,
    } as unknown as QualifiedNativeExecutionHost['context']
    const forgedHost: QualifiedNativeExecutionHost = Object.freeze({
      kind: 'verified-native-sandbox',
      backend: 'native-exec',
      context: forgedContext,
    })
    const result = await executeQualifiedVerification(
      request({
        cwd: sourceRoot,
        scratchDir: scratchParent,
        includeFiles: ['safe.txt'],
        host: forgedHost,
      }),
    )
    expect(result.status).toBe('refused')
    expect(result.cleanupConfirmed).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(0)
    expect(fs.readdirSync(scratchParent)).toEqual([])
  })

  test('keeps platform helpers at candidate or explicit-unavailable status with no execution receipt', () => {
    const darwin = buildDarwinConfinementCommand({
      executable: '/opt/fixture/bin/tool',
      args: ['--version'],
      scratchDir: '/scratch/darwin-candidate',
      inputRoot: '/scratch/darwin-candidate-input',
    })
    expect(darwin.executable).toBe('sandbox-exec')
    expect(darwin.args[0]).toBe('-p')
    expect(darwin.args[1]).toContain('(deny default)')
    expect(darwin.args[1]).toContain('/scratch/darwin-candidate')
    expect(darwin.args[1]).not.toContain('allow network')
    expect(() =>
      buildLinuxConfinementCommand({ executable: '/opt/fixture/bin/tool' }),
    ).toThrow(/registered verified native host/)
    expect(() =>
      buildWindowsConfinementCommand({ executable: 'C:\\fixture\\tool.exe' }),
    ).toThrow(/refusing a PowerShell substitute/)
    expect(detectHostIsolationProfiles('fixture-os')).toEqual([])
  })
})
