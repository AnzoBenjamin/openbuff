import { expect, test } from 'bun:test'

import { discoverProviderModels } from '../model-discovery'
import { providerConfigFileSchema } from '../provider-config'

const secret = 'fixture-key-never-leaves-binding'
const providerBase = 'https://gateway.invalid/v1'

function config(endpoint: string) {
  return { sourceFilePaths: [], config: providerConfigFileSchema.parse({ providers: {
    primary: { type: 'openai-compatible', baseURL: providerBase, apiKeyEnv: 'FIXTURE_DEFAULT_KEY', models: ['model'],
      accounts: { work: { apiKeyEnv: 'FIXTURE_WORK_KEY' } },
      discovery: { strategy: 'openai-compatible', endpoint, auth: 'provider' },
    },
  } }) }
}

test('discovery refuses authenticated plaintext or endpoint userinfo before calling Fetch', async () => {
  const params = {
    providerId: 'primary', env: { FIXTURE_DEFAULT_KEY: secret }, cache: false,
    fetch: async () => { throw new Error('must not call fetch') },
  }
  await expect(discoverProviderModels({ ...params, loadedConfig: config('http://localhost:11434/models') })).rejects.toThrow(/HTTPS/)
  await expect(discoverProviderModels({ ...params, loadedConfig: config('https://user:password@gateway.invalid/models') })).rejects.toThrow(/userinfo/)
})

test('named accounts are not forwarded across discovery origins even with legacy auth override', async () => {
  await expect(discoverProviderModels({
    providerId: 'primary', account: 'work', env: { FIXTURE_WORK_KEY: secret },
    loadedConfig: config('https://catalog.invalid/models'),
    fetch: async () => { throw new Error('must not call fetch') },
  })).rejects.toThrow(/same origin/)
})

test('authenticated discovery rejects HTTP redirects and does not cache an account-scoped catalog', async () => {
  const result = await discoverProviderModels({
    providerId: 'primary', account: 'work', env: { FIXTURE_WORK_KEY: secret },
    loadedConfig: config(`${providerBase}/models`),
    fetch: async (input, init) => {
      expect(String(input)).toBe(`${providerBase}/models`)
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${secret}`)
      return Response.json({ data: [{ id: 'account-model' }] })
    },
  })
  expect(result.models.map(model => model.id)).toEqual(['account-model'])
  expect(result.cacheUpdated).toBe(false)
  expect(JSON.stringify(result)).not.toContain(secret)
})
