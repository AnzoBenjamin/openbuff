import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { clearProviderConfigCacheForTest, providerConfigFileSchema } from '@openbuff/sdk'

import {
  createLocalAgentRouteInspector,
  formatAgentRouteReadiness,
  getOpenbuffProviderReadiness,
  inspectAgentRouteReadiness,
} from '../../utils/openbuff-provider'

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
    // Local role labels do not upgrade an absent primary credential just
    // because a legacy backup is configured. Named chains can skip a typed
    // unavailable account on the actual SDK attempt path.
    expect(inspectAgentRouteReadiness({ id: 'base2' }, loaded, dependencies)).toEqual({ status: 'unavailable', reason: 'credential-unavailable' })
    for (const model of ['unmapped/missing', 'route:missing', 'route:account']) {
      expect(getOpenbuffProviderReadiness({ ...params, model }, dependencies)).toMatchObject({ ok: false, message: expect.stringContaining('unmapped or denied') })
    }
  })

  test('CLI route labels use the effective mode, per-role, named and run routes without exposing their data', () => {
    const loaded = {
      sourceFilePaths: ['/private/provider/config.json'],
      config: providerConfigFileSchema.parse({
        providers: {
          fixture: {
            baseURL: 'https://private-fixture.invalid/v1',
            models: ['root', 'child', 'backup'],
            accounts: { discreet: { apiKeyEnv: 'FIXTURE_CHILD_KEY' } },
          },
        },
        modes: { default: 'fixture/root' },
        defaultModel: 'fixture/root',
        agents: {
          'specialist-ready': 'route:child',
          'specialist-backup': 'route:backup',
          'specialist-denied': 'unmapped-private/child',
        },
        routes: {
          child: { candidates: [{ provider: 'fixture', model: 'child', account: 'discreet' }] },
          backup: { candidates: [
            { provider: 'fixture', model: 'child', account: 'discreet' },
            { provider: 'fixture', model: 'backup' },
          ] },
        },
        failoverModels: ['fixture/backup'],
      }),
    }
    const root = { id: 'base2', model: 'unmapped/root' }
    const child = { id: 'specialist-ready', model: 'unmapped/child' }
    const denied = { id: 'specialist-denied', model: 'fixture/child' }
    const env = { FIXTURE_CHILD_KEY: 'private-key-bytes-not-for-help' }
    const ready = { status: 'ready', reason: 'configured-primary' } as const
    const noMapping = { status: 'unavailable', reason: 'unmapped-or-denied' } as const
    expect(inspectAgentRouteReadiness(root, loaded, { env: {} })).toEqual(ready)
    expect(inspectAgentRouteReadiness(child, loaded, { env })).toEqual(ready)
    expect(inspectAgentRouteReadiness(child, loaded, { env: {} })).toEqual({ status: 'unavailable', reason: 'credential-unavailable' })
    expect(inspectAgentRouteReadiness({ id: 'specialist-backup' }, loaded, { env: {} })).toEqual({ status: 'ready', reason: 'configured-fallback' })
    expect(inspectAgentRouteReadiness(denied, loaded, { env })).toEqual(noMapping)
    expect(inspectAgentRouteReadiness(denied, { ...loaded, runModel: 'fixture/child' }, { env })).toEqual(ready)
    expect(inspectAgentRouteReadiness(child, { ...loaded, untrustedRouteProviders: ['fixture'] }, { env })).toEqual(noMapping)
    expect(formatAgentRouteReadiness(noMapping)).toContain('unavailable')
    const menu = [root, child, denied].map((agent) => inspectAgentRouteReadiness(agent, loaded, { env }))
    const projection = JSON.stringify([menu, menu.map(formatAgentRouteReadiness)])
    for (const secret of ['private-fixture', 'unmapped-private', 'discreet', 'FIXTURE_CHILD_KEY', env.FIXTURE_CHILD_KEY, '/private/provider']) {
      expect(projection).not.toContain(secret)
    }
  })

  test('local mention inspector uses the worktree’s SDK host configuration and does not contact a provider', () => {
    const selectedConfig = path.join(tempDir, 'openbuff.json')
    fs.writeFileSync(selectedConfig, JSON.stringify({
      providers: { fixture: { baseURL: 'https://fixture.invalid/v1', models: ['root', 'child'] } },
      modes: { default: 'fixture/root' },
      agents: { 'missing-child': 'invalid/child' },
    }))
    process.env.OPENBUFF_PROVIDER_CONFIG = selectedConfig
    let probes = 0
    const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => {
      probes++
      throw new Error('Mention help must not probe inference')
    }, { preconnect: () => { probes++; throw new Error('Mention help must not preconnect') } }))
    try {
      const inspect = createLocalAgentRouteInspector(tempDir)
      expect(inspect({ id: 'base2' })).toEqual({ status: 'ready', reason: 'configured-primary' })
      expect(inspect({ id: 'mapped-child', model: 'fixture/child' })).toEqual({ status: 'ready', reason: 'configured-primary' })
      expect(inspect({ id: 'missing-child', model: 'fixture/child' })).toEqual({ status: 'unavailable', reason: 'unmapped-or-denied' })
      expect(inspect({ id: 'no-model-child' })).toEqual({ status: 'unavailable', reason: 'no-model' })
      expect(inspect({ id: 'implicit-oauth-child', model: 'openai/gpt-5.5' })).toEqual({ status: 'unknown', reason: 'compatibility-route' })
      expect(inspect(undefined)).toEqual({ status: 'unknown', reason: 'definition-unavailable' })
      expect(probes).toBe(0)
    } finally {
      network.mockRestore()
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
