import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import {
  clearProviderConfigCacheForTest,
  resolveConfiguredProviderModelMetadata,
  setModelDiscoveryCachePathForTest,
  writeModelDiscoveryCache,
} from '@openbuff/sdk'

import { setProjectRoot } from '../../project-files'
import {
  buildCustomProviderSetupDraft,
  buildDiscoveredModelEdit,
  buildProviderSetupEdit,
  configureOpenbuffModelFromArgs,
  getKnownModelOptions,
  handleOpenbuffProviderCommand,
  resolveConfiguredComposerModel,
  subscribeToModelRouting,
  type CustomOpenbuffProvider,
} from '../openbuff-provider'
import { describeProviderEditOutcome, runScopedProviderEdit } from '../provider-setup'
import type { ProviderConfigFileInput } from '@openbuff/sdk'

const originalProjectRoot = process.cwd()
const originalCwd = process.cwd()
let tempDir: string | undefined
let originalProviderConfig: string | undefined

function writeFixture(config: ProviderConfigFileInput) {
  fs.writeFileSync(path.join(tempDir!, 'openbuff.json'), JSON.stringify(config))
  clearProviderConfigCacheForTest()
}

// Simulate an explicit destination review and apply, not a legacy merge.
function addCustomOpenbuffProvider(provider: CustomOpenbuffProvider) {
  const draft = buildCustomProviderSetupDraft(provider)
  return describeProviderEditOutcome(runScopedProviderEdit(buildProviderSetupEdit(draft), 'explicit'))
}

function readOpenbuffConfig() {
  return JSON.parse(
    fs.readFileSync(path.join(tempDir!, 'openbuff.json'), 'utf8'),
  )
}

describe('openbuff-provider custom setup', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-provider-cli-'))
    originalProviderConfig = process.env.OPENBUFF_PROVIDER_CONFIG
    process.env.OPENBUFF_PROVIDER_CONFIG = path.join(tempDir, 'openbuff.json')
    setProjectRoot(tempDir)
    // Select the fixture config even when the runner supplies an explicit path.
    process.chdir(tempDir)
    setModelDiscoveryCachePathForTest(
      path.join(tempDir, 'model-discovery-cache.json'),
    )
    clearProviderConfigCacheForTest()
  })

  afterEach(() => {
    setModelDiscoveryCachePathForTest(undefined)
    setProjectRoot(originalProjectRoot)
    process.chdir(originalCwd)
    if (originalProviderConfig === undefined)
      delete process.env.OPENBUFF_PROVIDER_CONFIG
    else process.env.OPENBUFF_PROVIDER_CONFIG = originalProviderConfig
    clearProviderConfigCacheForTest()
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true })
      tempDir = undefined
    }
  })

  test('resolves composer model/provider and configured effort without needing a key', () => {
    const config = {
      providers: {
        local: {
          type: 'openai-compatible' as const,
          baseURL: 'https://fixture.example.invalid/v1',
          apiKeyEnv: 'OPENBUFF_MISSING_COMPOSER_FIXTURE_AUTH',
          models: ['org/model'],
        },
      },
      defaultModel: 'local/org/model',
      defaultReasoningEffort: 'high' as const,
    }
    let changes = 0
    const unsubscribe = subscribeToModelRouting(() => {
      changes++
    })
    try {
      writeFixture({})
      runScopedProviderEdit({ title: 'fixture', patch: [
        { op: 'set', path: ['providers', 'local'], value: config.providers.local },
        { op: 'set', path: ['defaultModel'], value: config.defaultModel },
        { op: 'set', path: ['defaultReasoningEffort'], value: config.defaultReasoningEffort },
      ] }, 'explicit')
      expect(resolveConfiguredComposerModel('base2')).toEqual({
        route: 'local/org/model',
        model: 'org/model',
        provider: 'local',
        effort: 'High',
      })
      runScopedProviderEdit({ title: 'fixture', patch: [{ op: 'unset', path: ['defaultReasoningEffort'] }] }, 'explicit')
      expect(resolveConfiguredComposerModel('base2')?.effort).toBe('Auto')
      expect(changes).toBe(2)
    } finally {
      unsubscribe()
    }
  })

  test('adds a custom OpenAI-compatible provider', () => {
    const message = addCustomOpenbuffProvider({
      id: 'local',
      type: 'openai-compatible',
      baseURL: 'http://localhost:11434/v1',
      models: ['qwen-coder', 'glm-4.6'],
    })

    expect(message).toContain('Effective configuration verified locally.')
    expect(readOpenbuffConfig()).toMatchObject({
      providers: {
        local: {
          type: 'openai-compatible',
          baseURL: 'http://localhost:11434/v1',
          models: ['qwen-coder', 'glm-4.6'],
        },
      },
    })
    expect(readOpenbuffConfig().providers.local).not.toHaveProperty('apis')
    expect(readOpenbuffConfig().providers.local).not.toHaveProperty(
      'defaultApi',
    )
    expect(getKnownModelOptions().map(({ model }) => model)).toEqual([
      'local/glm-4.6',
      'local/qwen-coder',
    ])
  })

  test('persists Responses-only and dual API profiles', () => {
    const provider = {
      type: 'openai-compatible' as const,
      baseURL: 'https://fixture.example.invalid/v1',
      apiKeyEnv: 'OPENBUFF_FIXTURE_AUTH',
      models: ['model'],
    }
    addCustomOpenbuffProvider({
      ...provider,
      id: 'responses-only',
      apis: ['responses'],
      defaultApi: 'responses',
    })
    addCustomOpenbuffProvider({
      ...provider,
      id: 'dual',
      apis: ['chat-completions', 'responses'],
      defaultApi: 'chat-completions',
    })

    expect(readOpenbuffConfig().providers).toMatchObject({
      'responses-only': {
        apis: ['responses'],
        defaultApi: 'responses',
        apiKeyEnv: 'OPENBUFF_FIXTURE_AUTH',
      },
      dual: {
        apis: ['chat-completions', 'responses'],
        defaultApi: 'chat-completions',
        apiKeyEnv: 'OPENBUFF_FIXTURE_AUTH',
      },
    })
    expect(getKnownModelOptions().map(({ model }) => model)).toEqual([
      'dual/model',
      'dual/model#chat-completions',
      'dual/model#responses',
      'responses-only/model',
    ])
  })

  test('rejects a default API not advertised by the custom provider before writing', () => {
    expect(() =>
      addCustomOpenbuffProvider({
        id: 'invalid-api',
        type: 'openai-compatible',
        baseURL: 'https://fixture.example.invalid/v1',
        models: ['model'],
        apis: ['chat-completions'],
        defaultApi: 'responses',
      }),
    ).toThrow(/defaultApi/)
    expect(fs.existsSync(path.join(tempDir!, 'openbuff.json'))).toBe(false)
  })

  test('adds a custom Anthropic-compatible provider', () => {
    const message = addCustomOpenbuffProvider({
      id: 'claude-gateway',
      type: 'anthropic-compatible',
      baseURL: 'https://cc.freemodel.dev',
      apiKeyEnv: 'FREEMODEL_API_KEY',
      models: ['claude-sonnet-4-5'],
    })

    expect(message).toContain('Effective configuration verified locally.')
    expect(readOpenbuffConfig()).toMatchObject({
      providers: {
        'claude-gateway': {
          type: 'anthropic-compatible',
          baseURL: 'https://cc.freemodel.dev',
          apiKeyEnv: 'FREEMODEL_API_KEY',
          models: ['claude-sonnet-4-5'],
        },
      },
    })
  })

  test('provider status command displays loaded config', async () => {
    addCustomOpenbuffProvider({
      id: 'local',
      type: 'openai-compatible',
      baseURL: 'http://localhost:11434/v1',
      models: ['qwen-coder'],
    })

    const result = await handleOpenbuffProviderCommand('status')

    expect(result.message).toContain('Openbuff provider status')
    expect(result.message).toContain('\nProvider presets:\n')
    expect(result.message).toContain('local')
    expect(result.message).not.toContain('\\n')
  })

  test('model route edits preserve unrelated configuration', () => {
    fs.writeFileSync(
      path.join(tempDir!, 'openbuff.json'),
      JSON.stringify(
        {
          providers: {
            local: {
              type: 'openai-compatible',
              baseURL: 'http://localhost:11434/v1',
              models: ['qwen-coder'],
            },
          },
          defaultModel: 'local/old-model',
          visionModel: 'local/vision-model',
          failoverModels: ['local/fallback-model'],
          maxAgentSteps: 42,
          indexing: { enabled: false },
        },
        null,
        2,
      ),
    )
    clearProviderConfigCacheForTest()

    configureOpenbuffModelFromArgs('set default local/qwen-coder --scope explicit')

    expect(readOpenbuffConfig()).toMatchObject({
      defaultModel: 'local/qwen-coder',
      visionModel: 'local/vision-model',
      failoverModels: ['local/fallback-model'],
      maxAgentSteps: 42,
      indexing: { enabled: false },
    })
  })

  test('keeps OpenRouter seller-qualified discovery ids bound to the OpenRouter route', () => {
    fs.writeFileSync(
      path.join(tempDir!, 'openbuff.json'),
      JSON.stringify({
        providers: {
          openrouter: {
            type: 'openai-compatible',
            baseURL: 'https://openrouter.ai/api/v1',
            models: [],
          },
          anthropic: {
            type: 'anthropic-compatible',
            baseURL: 'https://api.anthropic.com',
            models: [],
          },
        },
      }),
    )
    clearProviderConfigCacheForTest()
    writeModelDiscoveryCache({
      providerId: 'openrouter',
      fetchedAt: '2026-11-25T00:00:00.000Z',
      schemaVersion: 1,
      strategy: 'openrouter',
      endpoint: 'https://openrouter.ai/api/v1/models',
      responseSha256: 'a'.repeat(64),
      models: [{ id: 'anthropic/claude-sonnet-4.5' }],
      partial: false,
      cacheUpdated: true,
    })

    const option = getKnownModelOptions().find(
      (candidate) => candidate.discovered,
    )
    expect(option).toMatchObject({
      model: 'openrouter/anthropic/claude-sonnet-4.5',
      providerId: 'openrouter',
      providerModelId: 'anthropic/claude-sonnet-4.5',
      discovered: true,
    })
  })

  test('lists explicit APIs for a mapped model without changing its upstream id', async () => {
    writeFixture({
      providers: {
        gateway: {
          type: 'openai-compatible',
          baseURL: 'https://fixture.example.invalid/v1',
          apiKeyEnv: 'OPENBUFF_FIXTURE_AUTH',
          models: { 'client/alias': 'catalog/upstream-id' },
          apis: ['chat-completions', 'responses'],
          defaultApi: 'responses',
        },
      },
    })

    const options = getKnownModelOptions()
    expect(options.map(({ model, api }) => [model, api])).toEqual([
      ['gateway/client/alias', undefined],
      ['gateway/client/alias#chat-completions', 'chat-completions'],
      ['gateway/client/alias#responses', 'responses'],
    ])
    for (const option of options) {
      expect(option.providerId).toBe('gateway')
      expect(option.providerModelId).toBe('catalog/upstream-id')
      expect(
        resolveConfiguredProviderModelMetadata({ model: option.model }),
      ).toMatchObject({
        providerId: 'gateway',
        providerModel: 'catalog/upstream-id',
      })
    }

    await handleOpenbuffProviderCommand(
      'models gateway add gateway/client/alias#chat-completions',
    )
    configureOpenbuffModelFromArgs(
      'set default gateway/client/alias#responses --scope explicit',
    )
    expect(readOpenbuffConfig()).toMatchObject({
      defaultModel: 'gateway/client/alias#responses',
      providers: {
        gateway: {
          models: { 'client/alias': 'catalog/upstream-id' },
          defaultApi: 'responses',
        },
      },
    })
  })

  test('persists only the raw discovered id, including when a route is pasted', async () => {
    const baseURL = 'https://fixture.example.invalid/v1'
    writeFixture({
      providers: {
        gateway: {
          type: 'openai-compatible',
          baseURL,
          models: [],
          apis: ['chat-completions', 'responses'],
        },
      },
    })
    writeModelDiscoveryCache({
      providerId: 'gateway',
      fetchedAt: '2026-11-25T00:00:00.000Z',
      schemaVersion: 1,
      strategy: 'openai-compatible',
      endpoint: `${baseURL}/models`,
      responseSha256: 'b'.repeat(64),
      models: [
        { id: 'catalog/discovered' },
        { id: 'catalog/other' },
        { id: 'catalog/other#responses' },
      ],
      partial: false,
      cacheUpdated: true,
    })

    const options = getKnownModelOptions()
    const option = options.find(
      ({ model }) => model === 'gateway/catalog/discovered#responses',
    )!
    expect(
      options.filter(({ model }) => model === 'gateway/catalog/other#responses'),
    ).toEqual([
      expect.objectContaining({ providerModelId: 'catalog/other#responses' }),
    ])
    expect(option).toMatchObject({
      providerId: 'gateway',
      providerModelId: 'catalog/discovered',
      discovered: true,
    })
    runScopedProviderEdit(buildDiscoveredModelEdit(option), 'explicit')
    const { edit } = await handleOpenbuffProviderCommand(
      'models gateway add gateway/catalog/other#chat-completions --scope explicit',
    )
    expect(edit?.scope).toBe('explicit')
    expect(readOpenbuffConfig().providers.gateway.models).toEqual(['catalog/discovered'])
    runScopedProviderEdit(edit!.intent, edit!.scope!)
    expect(readOpenbuffConfig().providers.gateway.models).toEqual([
      'catalog/discovered',
      'catalog/other',
    ])
  })

  test('recommends only empirically measured models by language and task', () => {
    fs.writeFileSync(
      path.join(tempDir!, 'openbuff.json'),
      JSON.stringify({
        providers: {
          local: {
            type: 'openai-compatible',
            baseURL: 'http://localhost:11434/v1',
            models: ['rust-specialist', 'unmeasured'],
            modelCapabilities: {
              'rust-specialist': {
                quality: {
                  coding: [
                    {
                      language: 'rust',
                      taskType: 'bugfix',
                      agentRole: 'editor',
                      score: 91,
                      sampleSize: 24,
                      benchmark: 'buffbench-rust-v1',
                    },
                  ],
                },
              },
            },
          },
        },
      }),
    )
    clearProviderConfigCacheForTest()

    const message = configureOpenbuffModelFromArgs(
      'recommend rust bugfix editor',
    )
    expect(message).toContain('Recommended model: local/rust-specialist')
    expect(message).toContain('91/100 across 24 samples')
    expect(message).toContain('buffbench-rust-v1')
  })

  test('addCustomOpenbuffProvider validates URL and API key env before writing', () => {
    // The typed wizard that used to wrap this API was retired; the
    // validation contract (reject invalid URLs and invalid env-var names
    // BEFORE any config write) lives here.
    const base = {
      id: 'claude-gateway',
      type: 'anthropic-compatible' as const,
      models: ['claude-sonnet-4-5'] as string[],
    }

    expect(() =>
      addCustomOpenbuffProvider({ ...base, baseURL: 'not-a-url' }),
    ).toThrow(/valid provider base URL/)
    expect(fs.existsSync(path.join(tempDir!, 'openbuff.json'))).toBe(false)

    expect(() =>
      addCustomOpenbuffProvider({
        ...base,
        baseURL: 'https://cc.freemodel.dev',
        apiKeyEnv: 'bad-key',
      }),
    ).toThrow(/environment variable name/)
    expect(fs.existsSync(path.join(tempDir!, 'openbuff.json'))).toBe(false)

    const message = addCustomOpenbuffProvider({
      ...base,
      baseURL: 'https://cc.freemodel.dev',
      apiKeyEnv: 'FREEMODEL_API_KEY',
      models: ['claude-sonnet-4-5'],
    })
    expect(message).toContain('Effective configuration verified locally.')
    expect(readOpenbuffConfig()).toMatchObject({
      providers: {
        'claude-gateway': {
          type: 'anthropic-compatible',
          baseURL: 'https://cc.freemodel.dev',
          apiKeyEnv: 'FREEMODEL_API_KEY',
          models: ['claude-sonnet-4-5'],
        },
      },
    })
  })
})
