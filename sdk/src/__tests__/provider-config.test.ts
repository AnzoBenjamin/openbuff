import fs from 'fs'
import os from 'os'
import path from 'path'

import { describe, expect, test, beforeEach, afterEach } from 'bun:test'

import type { SpendingPolicy } from '@codebuff/common/types/request-admission'

import {
  PROVIDER_CONFIG_ENV_VAR,
  clearProviderConfigCacheForTest,
  loadProviderConfigSync,
  providerConfigFileSchema,
  resolveContextWindowTokens,
  resolveConfiguredProviderModel,
  writeProviderConfigFile,
} from '../provider-config'

const originalEnv = { ...process.env }

test('reasoning replay defaults for IFM and can be configured for other endpoints', () => {
  function resolve(baseURL: string, reasoningReplay?: 'required' | 'none') {
    const config = providerConfigFileSchema.parse({
      providers: {
        example: {
          baseURL,
          models: ['model'],
          ...(reasoningReplay && { compatibility: { reasoningReplay } }),
        },
      },
    })
    return resolveConfiguredProviderModel({
      model: 'example/model',
      loadedConfig: { config, sourceFilePaths: [] },
      env: {},
    })?.compatibility.reasoningReplay
  }
  expect(resolve('https://api.ifm.ai/v1')).toBe('required')
  expect(resolve('https://api.ifm.ai/v1', 'none')).toBe('none')
  expect(resolve('https://example.com/v1')).toBeUndefined()
  expect(resolve('https://example.com/v1', 'required')).toBe('required')
  expect(resolve('https://api.ifm.ai.example.com/v1')).toBeUndefined()
})
test('preserves compatible usage negotiation and cache pricing fields', () => {
  const config = providerConfigFileSchema.parse({
    providers: {
      example: {
        type: 'openai-compatible',
        baseURL: 'https://example.com/v1',
        models: ['model'],
        compatibility: { includeUsage: true },
        defaultCapabilities: {
          pricing: {
            inputPerMillionTokens: 3,
            outputPerMillionTokens: 15,
            cachedInputPerMillionTokens: 0.3,
            cacheWriteInputPerMillionTokens: 3.75,
            currency: 'USD',
          },
        },
      },
    },
  })
  const provider = config.providers.example
  if (provider.type !== 'openai-compatible')
    throw new Error('Expected an OpenAI-compatible fixture provider')
  expect(provider.compatibility.includeUsage).toBe(true)
  expect(provider.defaultCapabilities?.pricing).toEqual({
    inputPerMillionTokens: 3,
    outputPerMillionTokens: 15,
    cachedInputPerMillionTokens: 0.3,
    cacheWriteInputPerMillionTokens: 3.75,
    currency: 'USD',
  })
})

test('validates strict, estimated, and uncapped request spending policies', () => {
  const valid = [
    { mode: 'uncapped' },
    { mode: 'strict-capped', capCents: 25, currency: 'USD' },
    {
      mode: 'estimated-capped',
      capCents: 25,
      currency: 'USD',
      estimator: {
        id: 'conservative-v1',
        reservationCents: 2.5,
        maxConcurrentAttempts: 2,
      },
    },
  ] satisfies SpendingPolicy[]
  for (const spending of valid) {
    const parsed = providerConfigFileSchema.parse({ spending })
    expect(parsed.spending).toEqual(spending)
  }
  for (const spending of [
    { mode: 'strict-capped', capCents: 1, currency: 'EUR' },
    { mode: 'strict-capped', capCents: -1, currency: 'USD' },
    { mode: 'estimated-capped', capCents: 1, currency: 'USD' },
    {
      mode: 'estimated-capped',
      capCents: 1,
      currency: 'USD',
      estimator: {
        id: 'bad',
        reservationCents: 0,
        maxConcurrentAttempts: 0,
      },
    },
  ])
    expect(providerConfigFileSchema.safeParse({ spending }).success).toBe(false)
})

const originalCwd = process.cwd()

function resetEnv() {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) {
      delete process.env[key]
    }
  }
  Object.assign(process.env, originalEnv)
}

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  resetEnv()
  delete process.env[PROVIDER_CONFIG_ENV_VAR]
  clearProviderConfigCacheForTest()
})

afterEach(() => {
  process.chdir(originalCwd)
  resetEnv()
  clearProviderConfigCacheForTest()
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// Regression (provider-config-list-cache-stale / RF-6-579cb6a4): the resolved
// dependency-path LIST must NOT be memoized on configPaths identity alone.
// A file added or removed inside a fragment directory (openbuff.d) is absent
// from a cached list, so its mtime never reaches the provider-config cache
// key and the process would serve stale provider config until restart.
describe('provider-config fragment reactivity', () => {
  // The fragment DIRECTORY mtime is pinned to a fixed timestamp so a naive
  // fix that only stats fragment directories would still fail these tests:
  // only re-discovering the directory contents per call makes the new/removed
  // file's own mtime reach the cache key.
  const pinnedDirTime = new Date(1_700_000_000_000)

  function setupFragmentConfig(): {
    configPath: string
    fragmentDir: string
  } {
    const tempDir = makeTempDir('openbuff-provider-config-')
    const configPath = path.join(tempDir, 'openbuff.json')
    const fragmentDir = path.join(tempDir, 'openbuff.d')
    fs.mkdirSync(fragmentDir, { recursive: true })
    fs.writeFileSync(configPath, JSON.stringify({}))
    // Pin the fragment directory mtime: adding/removing files inside a
    // directory does not reliably change the directory's own mtime in a
    // way tests can observe, and we want the cache key to change via the
    // file's mtime regardless.
    fs.utimesSync(fragmentDir, pinnedDirTime, pinnedDirTime)
    process.env[PROVIDER_CONFIG_ENV_VAR] = configPath
    return { configPath, fragmentDir }
  }

  test('re-resolves provider config when a fragment file is added at runtime', () => {
    setupFragmentConfig()

    const first = loadProviderConfigSync()
    expect(first.config.defaultModel).toBeUndefined()
    expect(first.sourceFilePaths.some((p) => p.endsWith('late.json'))).toBe(
      false,
    )

    // Add a new fragment file after the first resolve.
    const latePath = path.join(
      path.dirname(process.env[PROVIDER_CONFIG_ENV_VAR]!),
      'openbuff.d',
      'late.json',
    )
    fs.writeFileSync(latePath, JSON.stringify({ defaultModel: 'local/late' }))

    const second = loadProviderConfigSync()
    expect(second.config.defaultModel).toBe('local/late')
    expect(second.sourceFilePaths).toContain(latePath)
  })

  test('re-resolves provider config when a fragment file is removed at runtime', () => {
    const { fragmentDir } = setupFragmentConfig()
    const removablePath = path.join(fragmentDir, 'removable.json')
    fs.writeFileSync(
      removablePath,
      JSON.stringify({ defaultModel: 'local/initial' }),
    )

    const first = loadProviderConfigSync()
    expect(first.config.defaultModel).toBe('local/initial')

    // Remove the fragment file after the first resolve.
    fs.unlinkSync(removablePath)

    const second = loadProviderConfigSync()
    expect(second.config.defaultModel).toBeUndefined()
    expect(second.sourceFilePaths).not.toContain(removablePath)
  })

  test('keeps semantic indexing from its fragment when later files omit indexing', () => {
    const { configPath, fragmentDir } = setupFragmentConfig()
    fs.writeFileSync(
      path.join(fragmentDir, 'indexing.json'),
      JSON.stringify({
        indexing: { semantic: { enabled: true, model: 'local/embedding' } },
      }),
    )
    fs.writeFileSync(
      path.join(fragmentDir, 'later.json'),
      JSON.stringify({ defaultModel: 'local/chat' }),
    )
    const loaded = loadProviderConfigSync()
    expect(loaded.config.indexing.semantic).toMatchObject({
      enabled: true,
      model: 'local/embedding',
    })
    expect(loaded.sourceFiles?.indexing).toBe(
      path.join(fragmentDir, 'indexing.json'),
    )
    // A deliberate declaration in the parent still wins.
    fs.writeFileSync(
      configPath,
      JSON.stringify({ indexing: { semantic: { enabled: false } } }),
    )
    expect(loadProviderConfigSync().config.indexing.semantic.enabled).toBe(
      false,
    )
  })
})

// Regression (compatibility-reviewer:lexical-chunk-weight-missing-from-config-
// schema): packages/indexer LexicalWeights documents `chunk` as tunable via
// openbuff.json, so the SDK schema must declare it or zod silently strips the
// user's setting before it reaches the indexer.
describe('provider config schema contracts', () => {
  test('preserves indexing.weights.lexical.chunk through schema parsing', () => {
    const config = providerConfigFileSchema.parse({
      indexing: {
        weights: {
          lexical: { chunk: 3.5 },
        },
      },
    })

    expect(config.indexing.weights?.lexical?.chunk).toBe(3.5)
  })

  test('preserves fileChangeHooks.runPerFile through schema parsing', () => {
    const config = providerConfigFileSchema.parse({
      fileChangeHooks: [
        {
          name: 'php syntax',
          command: 'php -l',
          filePattern: '**/*.php',
          runPerFile: true,
        },
      ],
    })

    expect(config.fileChangeHooks).toEqual([
      {
        name: 'php syntax',
        command: 'php -l',
        filePattern: '**/*.php',
        runPerFile: true,
      },
    ])
  })
})

// Regression (compatibility-reviewer:legacy-context-window-fields-dead-without-
// migration): resolveContextWindowTokens honors the deprecated provider-level
// contextWindowTokens / modelContextWindowTokens fields as a fallback so
// existing configs do not silently lose context-window resolution. Explicit
// capability metadata still wins.
describe('resolveContextWindowTokens legacy field mapping', () => {
  function makeConfig(provider: Record<string, unknown>) {
    return providerConfigFileSchema.parse({
      providers: { custom: provider },
    })
  }

  const baseProvider = {
    type: 'openai-compatible',
    baseURL: 'https://api.example.com/v1',
    models: ['my-model'],
  }

  test('falls back to legacy provider-level contextWindowTokens', () => {
    const config = makeConfig({
      ...baseProvider,
      contextWindowTokens: 32_000,
    })

    expect(
      resolveContextWindowTokens({
        model: 'my-model',
        loadedConfig: { sourceFilePaths: [], config },
      }),
    ).toBe(32_000)
  })

  test('honors per-model legacy modelContextWindowTokens over the provider default', () => {
    const config = makeConfig({
      ...baseProvider,
      contextWindowTokens: 32_000,
      modelContextWindowTokens: { 'my-model': 64_000 },
    })

    expect(
      resolveContextWindowTokens({
        model: 'my-model',
        loadedConfig: { sourceFilePaths: [], config },
      }),
    ).toBe(64_000)
  })

  test('explicit modelCapabilities.context.windowTokens wins over legacy fields', () => {
    const config = makeConfig({
      ...baseProvider,
      contextWindowTokens: 32_000,
      modelContextWindowTokens: { 'my-model': 64_000 },
      modelCapabilities: {
        'my-model': { context: { windowTokens: 128_000 } },
      },
    })

    expect(
      resolveContextWindowTokens({
        model: 'my-model',
        loadedConfig: { sourceFilePaths: [], config },
      }),
    ).toBe(128_000)
  })

  test('returns undefined when neither explicit nor legacy fields are set', () => {
    const config = makeConfig({ ...baseProvider })

    expect(
      resolveContextWindowTokens({
        model: 'my-model',
        loadedConfig: { sourceFilePaths: [], config },
      }),
    ).toBeUndefined()
  })
})

// Atomic replacement no longer moves the original out of the way or writes to
// fragments. A failed rename must leave the old config and fragment unchanged.
describe('provider config atomic write crash safety', () => {
  const makeErrnoError = (code: string): NodeJS.ErrnoException => {
    const error: NodeJS.ErrnoException = new Error(`simulated ${code}`)
    error.code = code
    return error
  }

  // Fail specific 1-indexed fs.renameSync call numbers so tests can
  // deterministically exercise each commit/rollback branch.
  const stubRenameFailures = (failingCalls: number[], code = 'EEXIST') => {
    const originalRenameSync = fs.renameSync
    const failing = new Set(failingCalls)
    let call = 0
    ;(fs as any).renameSync = (...args: unknown[]) => {
      call++
      if (failing.has(call)) {
        throw makeErrnoError(code)
      }
      return (originalRenameSync as (...renameArgs: unknown[]) => void)(
        ...(args as [string, string]),
      )
    }
    return () => {
      fs.renameSync = originalRenameSync
    }
  }

  const testProvider = {
    type: 'openai-compatible' as const,
    baseURL: 'https://api.example.com/v1',
    models: ['my-model'],
  }

  test(
    'a failed atomic replacement leaves the old config present and cleans up staging',
    () => {
      const dir = makeTempDir('openbuff-atomic-eexist-')
      const configPath = path.join(dir, 'openbuff.json')
      const old = JSON.stringify({})
      fs.writeFileSync(configPath, old)

      const restoreRename = stubRenameFailures([1])
      try {
        expect(() => writeProviderConfigFile({
          cwd: dir,
          config: { providers: {}, defaultModel: 'local/new' },
          force: true,
        })).toThrow('simulated EEXIST')
        expect(fs.readFileSync(configPath, 'utf8')).toBe(old)
        expect(fs.readdirSync(dir)).toEqual(['openbuff.json'])
      } finally {
        restoreRename()
      }
    },
  )

  test(
    'a failed root write never changes a discovered fragment',
    () => {
      const dir = makeTempDir('openbuff-txn-rollback-')
      const configPath = path.join(dir, 'openbuff.json')
      const fragmentDir = path.join(dir, 'openbuff.d')
      fs.mkdirSync(fragmentDir)
      const originalRoot = JSON.stringify({ extends: 'openbuff.d' })
      fs.writeFileSync(configPath, originalRoot)
      const originalFragment = JSON.stringify({
        providers: { custom: testProvider },
      })
      const fragmentPath = path.join(fragmentDir, 'providers.json')
      fs.writeFileSync(fragmentPath, originalFragment)

      const restoreRename = stubRenameFailures([1], 'EPERM')
      try {
        expect(() =>
          writeProviderConfigFile({
            cwd: dir,
            config: { providers: { extra: testProvider } },
            force: true,
          }),
        ).toThrow('simulated EPERM')
        expect(fs.readFileSync(fragmentPath, 'utf8')).toBe(originalFragment)
        expect(fs.readFileSync(configPath, 'utf8')).toBe(originalRoot)
        expect(fs.readdirSync(dir).sort()).toEqual(['openbuff.d', 'openbuff.json'])
      } finally {
        restoreRename()
      }
    },
  )

  test(
    'fragmented config writes use only the root overlay and leave no temp files',
    () => {
      const dir = makeTempDir('openbuff-txn-success-')
      const configPath = path.join(dir, 'openbuff.json')
      const fragmentDir = path.join(dir, 'openbuff.d')
      fs.mkdirSync(fragmentDir)
      fs.writeFileSync(configPath, JSON.stringify({ extends: 'openbuff.d' }))
      const fragmentPath = path.join(fragmentDir, 'providers.json')
      fs.writeFileSync(
        fragmentPath,
        JSON.stringify({ providers: { custom: testProvider } }),
      )

      writeProviderConfigFile({
        cwd: dir,
        config: { providers: { extra: testProvider } },
        force: true,
      })

      const parsedFragment = JSON.parse(fs.readFileSync(fragmentPath, 'utf8'))
      expect(Object.keys(parsedFragment.providers)).toEqual(['custom'])
      const root = JSON.parse(fs.readFileSync(configPath, 'utf8'))
      expect(root.extends).toBe('openbuff.d')
      expect(Object.keys(root.providers)).toEqual(['extra'])

      const leftovers = fs
        .readdirSync(dir, { recursive: true })
        .filter(
          (name) =>
            /\.bak\.|\.tmp\./.test(name as string) &&
            !fs.statSync(path.join(dir, name as string)).isDirectory(),
        )
      expect(leftovers).toEqual([])
    },
  )
})
