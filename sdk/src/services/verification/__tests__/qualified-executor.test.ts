import { afterEach, describe, expect, mock, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { buildScopedExecutionEnvironment } from '../qualified-environment'
import {
  buildDarwinConfinementCommand,
  buildLinuxConfinementCommand,
  buildScrubbedVerificationEnv,
  buildWindowsConfinementCommand,
  detectHostIsolationProfiles,
  executeQualifiedVerification,
} from '../qualified-executor'

import type {
  QualifiedExecutionRequest,
  QualifiedNativeExecutionHost,
} from '../qualified-types'

const temporaryRoots: string[] = []

afterEach(() => {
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
