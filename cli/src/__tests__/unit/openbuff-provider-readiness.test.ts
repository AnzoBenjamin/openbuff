import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { clearProviderConfigCacheForTest, providerConfigFileSchema } from '@openbuff/sdk'

import { getOpenbuffProviderReadiness } from '../../utils/openbuff-provider'

describe('getOpenbuffProviderReadiness', () => {
  let originalCwd: string
  let tempDir: string
  let originalConfigDir: string | undefined
  let originalProviderConfig: string | undefined

  beforeEach(() => {
    originalCwd = process.cwd()
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-readiness-'))
    originalConfigDir = process.env.OPENBUFF_CONFIG_DIR
    originalProviderConfig = process.env.OPENBUFF_PROVIDER_CONFIG
    process.env.OPENBUFF_CONFIG_DIR = path.join(tempDir, 'global-config')
    // Exercise project discovery, which reports malformed config as diagnostics.
    delete process.env.OPENBUFF_PROVIDER_CONFIG
    clearProviderConfigCacheForTest()
  })

  afterEach(() => {
    process.chdir(originalCwd)
    if (originalConfigDir === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = originalConfigDir
    if (originalProviderConfig === undefined)
      delete process.env.OPENBUFF_PROVIDER_CONFIG
    else process.env.OPENBUFF_PROVIDER_CONFIG = originalProviderConfig
    clearProviderConfigCacheForTest()
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  test('allows a locally ready backup for a mapped primary with missing credentials', () => {
    const loaded = {
      sourceFilePaths: [],
      config: providerConfigFileSchema.parse({
        providers: {
          primary: { baseURL: 'https://primary.invalid/v1', models: ['main'], apiKeyEnv: 'MISSING_PRIMARY' },
          backup: { baseURL: 'http://localhost:11434/v1', models: ['local'] },
        },
        defaultModel: 'primary/main',
        failoverModels: ['backup/local'],
        routes: { account: { candidates: [{ provider: 'primary', model: 'main', account: 'denied' }] } },
      }),
    }
    const params = { agent: 'base2', agentMode: 'DEFAULT' as const }
    const dependencies = { env: {}, load: () => loaded }
    expect(getOpenbuffProviderReadiness(params, dependencies)).toEqual({ ok: true })
    for (const model of ['unmapped/missing', 'route:missing', 'route:account']) {
      expect(getOpenbuffProviderReadiness({ ...params, model }, dependencies)).toMatchObject({ ok: false, message: expect.stringContaining('unmapped or denied') })
    }
  })

  test('fails closed when the project provider config is malformed', () => {
    const configPath = path.join(tempDir, 'openbuff.json')
    fs.writeFileSync(configPath, '{ invalid json')
    process.chdir(tempDir)
    clearProviderConfigCacheForTest()

    const result = getOpenbuffProviderReadiness({
      agent: 'base2',
      agentMode: 'DEFAULT',
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.message).toContain('configuration is invalid')
      expect(result.message).toContain(configPath)
    }
  })
})
