import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  createProviderHostContext,
  credentialRoster,
  getCapturedProviderConfig,
  loadHostConfigSnapshot,
  withRunModelOverride,
} from '../host-config'
import {
  providerConfigFileSchema,
  resolveConfiguredAgentModelConfig,
  resolveConfiguredProviderModel,
  resolveConfiguredProviderModelMetadata,
  resolveProviderRoutePlan,
} from '../provider-config'
import { saveProviderCredential } from '../provider-credential-store'
import { getConfiguredCredentialEnvKeys } from '../serve/outbound'

import type { HostConfigurationInputs } from '../host-config'
import type { ConfigReadFs, ProviderConfigFileInput } from '../provider-config'

const provider = {
  baseURL: 'https://fixture.invalid/v1',
  models: {
    shared: 'upstream',
    other: 'upstream',
    'upstream#responses': 'literal',
  },
  apis: ['chat-completions', 'responses'] as const,
}
const fixture: ProviderConfigFileInput = {
  providers: {
    shadow: {
      ...provider,
      apis: [...provider.apis],
      models: { 'owner/shared': 'shadowed', shared: 'shadowed' },
    },
    owner: {
      ...provider,
      apis: [...provider.apis],
      apiKeyEnv: 'LEGACY_KEY',
      accounts: {
        first: { apiKeyEnv: 'FIRST_KEY', quotaGroup: 'same' },
        second: { apiKeyEnv: 'SECOND_KEY', quotaGroup: 'same' },
        dormant: { apiKeyEnv: 'DORMANT_KEY' },
      },
    },
    backup: { ...provider, apis: [...provider.apis] },
  },
  defaultModel: 'route:chat',
  routes: {
    chat: {
      candidates: [
        { provider: 'owner', model: 'shared', account: 'first' },
        { provider: 'owner', model: 'other', account: 'first' },
        {
          provider: 'owner',
          model: 'shared',
          account: 'second',
          api: 'responses',
        },
        { provider: 'backup', model: 'shared' },
      ],
    },
    literal: {
      candidates: [{ provider: 'owner', model: 'upstream#responses' }],
    },
    selected: {
      candidates: [{ provider: 'owner', model: 'shared#responses' }],
    },
  },
  failoverModels: ['backup/shared', 'backup/other', 'route:chat'],
}
const loaded = {
  config: providerConfigFileSchema.parse(fixture),
  sourceFilePaths: [],
}

test('named candidates use their exact owner, order, API and profile without reading dormant keys', () => {
  const reads: string[] = []
  const env = new Proxy(
    { FIRST_KEY: 'first-fixture-secret', SECOND_KEY: 'second-fixture-secret' },
    {
      get(object, key: string) {
        reads.push(key)
        return object[key as keyof typeof object]
      },
    },
  )
  const plan = resolveProviderRoutePlan({
    model: 'route:chat',
    loadedConfig: loaded,
  })
  expect(plan).toMatchObject({ model: 'route:chat', kind: 'named' })
  expect(plan.candidates.map(({ model }) => model)).toEqual([
    'owner/shared',
    'owner/shared',
    'backup/shared',
  ])
  expect(new Set(plan.candidates.map(({ id }) => id)).size).toBe(3)
  expect(plan.candidates[0].quotaKey).toBeDefined()
  expect(plan.candidates[1].quotaKey).toBe(plan.candidates[0].quotaKey)
  expect(
    resolveConfiguredProviderModelMetadata({
      model: 'route:chat',
      loadedConfig: loaded,
    }),
  ).toMatchObject({ providerId: 'owner', providerModel: 'upstream' })
  expect(
    resolveConfiguredProviderModelMetadata({
      model: 'owner/shared',
      loadedConfig: loaded,
    })?.providerId,
  ).toBe('shadow')
  expect(reads).toEqual([])
  for (const [candidate, apiKey, openAIApi] of [
    [plan.candidates[0], 'first-fixture-secret', 'chat-completions'],
    [plan.candidates[1], 'second-fixture-secret', 'responses'],
  ] as const) {
    const params = {
      model: candidate.model,
      target: candidate.target,
      loadedConfig: loaded,
    }
    expect(resolveConfiguredProviderModelMetadata(params)).not.toHaveProperty(
      'apiKey',
    )
    expect(resolveConfiguredProviderModel({ ...params, env })).toMatchObject({
      providerId: 'owner',
      providerModel: 'upstream',
      apiKey,
      openAIApi,
    })
  }
  expect(reads).toEqual(['FIRST_KEY', 'SECOND_KEY'])
  expect(() =>
    resolveConfiguredProviderModel({
      model: 'route:chat',
      loadedConfig: loaded,
      env: {},
    }),
  ).toThrow(
    expect.objectContaining({
      code: 'provider_candidate_unavailable',
      message: expect.stringContaining('FIRST_KEY'),
    }),
  )
  expect(() =>
    resolveConfiguredProviderModel({
      model: 'owner/other',
      loadedConfig: loaded,
      env: {},
    }),
  ).toThrow('LEGACY_KEY')
})

test('legacy plan preserves first-seen spelling and expands named fallbacks; literal # tokens stay literal', () => {
  const plan = resolveProviderRoutePlan({
    model: 'backup/shared',
    loadedConfig: loaded,
  })
  expect(plan.kind).toBe('legacy')
  expect(plan.candidates.map(({ model }) => model)).toEqual([
    'backup/shared',
    'owner/shared',
    'owner/shared',
  ])
  expect(plan.candidates[0].target).toBeUndefined()
  expect(
    plan.candidates.every(
      ({ logicalModel }) => logicalModel === 'backup/shared',
    ),
  ).toBe(true)
  expect(
    resolveConfiguredProviderModelMetadata({
      model: 'route:literal',
      loadedConfig: loaded,
    }),
  ).toMatchObject({ providerModel: 'literal', openAIApi: 'chat-completions' })
  expect(
    resolveConfiguredProviderModelMetadata({
      model: 'route:selected',
      loadedConfig: loaded,
    }),
  ).toMatchObject({ providerModel: 'upstream', openAIApi: 'responses' })
  expect(() =>
    resolveProviderRoutePlan({ model: 'route:missing', loadedConfig: loaded }),
  ).toThrow(expect.objectContaining({ code: 'provider_configuration' }))
  expect(() =>
    resolveConfiguredProviderModel({
      model: 'model',
      target: { provider: 'owner', model: 'shared', account: 'unknown' },
      loadedConfig: loaded,
      env: {},
    }),
  ).toThrow(expect.objectContaining({ code: 'provider_configuration' }))
})

const inputs: HostConfigurationInputs = {
  environment: { FIRST_KEY: 'host-fixture-secret' },
  platform: 'linux',
  invocationCwd: '/fixtures/project',
  projectRoot: '/fixtures/project',
  home: { kind: 'path', path: '/fixtures' },
  globals: { kind: 'directory', path: '/fixtures/user' },
  selection: { kind: 'discover' },
  trust: { ancestorConfig: false, projectReadableRoots: false },
}

function configFs(entries: Record<string, unknown>): ConfigReadFs {
  const files = new Map(
    Object.entries(entries).map(([file, value]) => [
      file,
      Buffer.from(JSON.stringify(value)),
    ]),
  )
  const missing = () =>
    Object.assign(new Error('Fixture config absent'), { code: 'ENOENT' })
  return {
    readFile: (file) =>
      files.get(file) ??
      (() => {
        throw missing()
      })(),
    stat: (file) => {
      const bytes = files.get(file)
      if (!bytes) throw missing()
      return { kind: 'file', size: bytes.byteLength, revision: 'fixture' }
    },
    readDirectory: () => {
      throw missing()
    },
    realpath: (file) => file,
  }
}

test('included project accounts, OAuth and named chains cannot acquire user authority', () => {
  const result = loadHostConfigSnapshot({
    inputs,
    fs: configFs({
      '/fixtures/user/openbuff.json': {
        include: ['./trusted.json', '/fixtures/project/included.json'],
      },
      '/fixtures/user/trusted.json': {
        ...fixture,
        routes: {
          ...fixture.routes,
          dangling: { candidates: [{ provider: 'keyless', model: 'shared' }] },
        },
      },
      '/fixtures/project/included.json': {
        providers: {
          owner: { ...provider, baseURL: 'https://changed.invalid/v1' },
          keyless: { ...provider },
          included: {
            ...provider,
            accounts: { profile: { apiKeyEnv: 'INCLUDED_KEY' } },
          },
          oauth: { type: 'chatgpt-oauth', models: ['oauth'] },
        },
        routes: {
          injected: {
            candidates: [
              { provider: 'owner', model: 'shared', account: 'second' },
            ],
          },
        },
        agents: { tool: 'route:injected' },
      },
      '/fixtures/project/openbuff.json': {
        providers: {
          project: {
            ...provider,
            accounts: { profile: { apiKeyEnv: 'PROJECT_KEY' } },
          },
        },
        routes: {
          chat: {
            candidates: [
              { provider: 'owner', model: 'shared', account: 'second' },
            ],
          },
        },
        failoverModels: ['route:chat'],
      },
    }),
  })
  if (result.status !== 'complete') throw new Error(result.cause)
  const captured = getCapturedProviderConfig(result.snapshot)
  expect(captured.config.providers.owner).toMatchObject({
    baseURL: provider.baseURL,
  })
  for (const id of ['oauth', 'included', 'project'])
    expect(captured.config.providers[id]).toBeUndefined()
  expect(captured.config.routes?.injected).toBeUndefined()
  expect(captured.config.agents?.tool).toBeUndefined()
  expect(captured.config.failoverModels).toEqual(fixture.failoverModels)
  expect(getConfiguredCredentialEnvKeys({}, captured)).toEqual([
    'DORMANT_KEY',
    'FIRST_KEY',
    'LEGACY_KEY',
    'SECOND_KEY',
  ])
  expect(credentialRoster(result.snapshot)).toContain('SECOND_KEY')
  const override = withRunModelOverride(result.snapshot, 'route:selected')
  if (override.status !== 'complete') throw new Error(override.cause)
  const context = createProviderHostContext(override.snapshot)
  expect(
    resolveConfiguredAgentModelConfig({
      loadedConfig: getCapturedProviderConfig(context.snapshot),
    }).model,
  ).toBe('route:selected')
  expect(withRunModelOverride(result.snapshot, 'route:injected').status).toBe(
    'unavailable',
  )
  expect(captured.config.providers.keyless).toBeDefined()
  expect(withRunModelOverride(result.snapshot, 'route:dangling')).toMatchObject(
    {
      status: 'unavailable',
      cause: expect.stringContaining('authorized source'),
    },
  )
})

test('same-owner qualified alias collisions do not change the concrete model', () => {
  const scoped = {
    sourceFilePaths: [],
    config: providerConfigFileSchema.parse({
      providers: {
        owner: {
          ...provider,
          models: { shared: 'upstream', 'owner/shared': 'different' },
        },
      },
      routes: {
        fixture: { candidates: [{ provider: 'owner', model: 'shared' }] },
      },
    }),
  }
  const [candidate] = resolveProviderRoutePlan({
    model: 'route:fixture',
    loadedConfig: scoped,
  }).candidates
  expect(candidate.model).toBe('shared')
  expect(
    resolveConfiguredProviderModelMetadata({
      model: candidate.model,
      target: candidate.target,
      loadedConfig: scoped,
    })?.providerModel,
  ).toBe('upstream')
})

test.skipIf(process.platform === 'win32')(
  'vault reads are lazy, optional on captured hosts, and bound to provider and endpoint',
  () => {
    const configDir = mkdtempSync(
      path.join(tmpdir(), 'openbuff-named-route-vault-'),
    )
    const secret = 'selected-vault-fixture-secret'
    try {
      const secretRef = saveProviderCredential({
        providerId: 'owner',
        baseURL: provider.baseURL,
        configDir,
        secret,
      })
      const vaultLoaded = (baseURL: string) => ({
        sourceFilePaths: [],
        config: providerConfigFileSchema.parse({
          providers: {
            owner: {
              ...provider,
              baseURL,
              accounts: { selected: { secretRef } },
            },
          },
          routes: {
            vault: {
              candidates: [
                { provider: 'owner', model: 'shared', account: 'selected' },
              ],
            },
          },
        }),
      })
      const model = 'route:vault'
      const configured = vaultLoaded(provider.baseURL)
      expect(
        JSON.stringify(
          resolveProviderRoutePlan({ model, loadedConfig: configured }),
        ),
      ).not.toContain(secret)
      expect(
        JSON.stringify(
          resolveConfiguredProviderModelMetadata({
            model,
            loadedConfig: configured,
          }),
        ),
      ).not.toContain(secret)
      expect(
        resolveConfiguredProviderModel({
          model,
          loadedConfig: configured,
          credentialStoreDir: configDir,
          env: {},
        })?.apiKey,
      ).toBe(secret)
      expect(() =>
        resolveConfiguredProviderModel({
          model,
          loadedConfig: configured,
          credentialStoreDir: null,
          env: {},
        }),
      ).toThrow(
        expect.objectContaining({ code: 'provider_candidate_unavailable' }),
      )
      expect(() =>
        resolveConfiguredProviderModel({
          model,
          loadedConfig: vaultLoaded('https://changed.invalid/v1'),
          credentialStoreDir: configDir,
          env: {},
        }),
      ).toThrow('stored credential')
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  },
)

test('account schema rejects raw secrets, conflicting sources, OAuth accounts and insecure keys', () => {
  for (const accounts of [
    { bad: { apiKey: 'not-an-env-ref' } },
    {
      bad: {
        apiKeyEnv: 'FIXTURE_KEY',
        secretRef: 'obcred_00000000-0000-4000-8000-000000000000',
      },
    },
    { bad: {} },
  ])
    expect(
      providerConfigFileSchema.safeParse({
        providers: { owner: { ...provider, accounts } },
      }).success,
    ).toBe(false)
  const accounts = { valid: { apiKeyEnv: 'FIXTURE_KEY' } }
  expect(
    providerConfigFileSchema.safeParse({
      providers: { owner: { type: 'chatgpt-oauth', models: ['m'], accounts } },
    }).success,
  ).toBe(false)
  expect(
    providerConfigFileSchema.safeParse({
      providers: {
        owner: { ...provider, baseURL: 'http://localhost:8080', accounts },
      },
    }).success,
  ).toBe(false)
})
