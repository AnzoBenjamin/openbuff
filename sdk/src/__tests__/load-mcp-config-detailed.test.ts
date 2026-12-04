import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { originOf } from '@codebuff/common/mcp/client'
import { toLegacyRecord } from '@codebuff/common/extensions/resolve'

import { loadMCPConfig, loadMCPConfigDetailed } from '../agents/load-mcp-config'

const writeCfg = (dir: string, body: unknown) => {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'mcp.json'),
    typeof body === 'string' ? body : JSON.stringify(body),
  )
}

describe('loadMCPConfigDetailed', () => {
  let tmp: string
  let home: string
  let cwd: string
  const spies: { mockRestore: () => void }[] = []

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-detailed-')))
    home = path.join(tmp, 'home')
    cwd = path.join(tmp, 'work', 'proj')
    fs.mkdirSync(cwd, { recursive: true })
    spies.push(spyOn(os, 'homedir').mockReturnValue(home))
    spies.push(spyOn(process, 'cwd').mockReturnValue(cwd))
    writeCfg(path.join(home, '.agents'), {
      mcpServers: { shared: { command: 'home' }, globalOnly: { command: 'g' } },
    })
    writeCfg(path.join(tmp, 'work', '.agents'), {
      mcpServers: { shared: { command: 'parent' } },
    })
    writeCfg(path.join(cwd, '.agents'), {
      mcpServers: { shared: { command: 'proj' }, remote: { url: 'https://x/mcp' } },
    })
  })

  afterEach(() => {
    spies.splice(0).forEach((s) => s.mockRestore())
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  for (const includeProjectConfig of [false, true]) {
    test(`legacy parity includeProjectConfig=${includeProjectConfig}`, async () => {
      const legacy = await loadMCPConfig({ includeProjectConfig })
      const snap = await loadMCPConfigDetailed({ includeProjectConfig })
      const next = toLegacyRecord(snap)
      expect(next).toEqual(legacy.mcpServers)
      expect(Object.keys(next)).toEqual(Object.keys(legacy.mcpServers))
      for (const [name, cfg] of Object.entries(next)) {
        expect(originOf(cfg)).toBe(originOf(legacy.mcpServers[name]))
      }
    })
  }

  test('scopes and shadows', async () => {
    const snap = await loadMCPConfigDetailed({ includeProjectConfig: true })
    const shared = snap.entries.find((e) => e.id === 'shared')!
    expect(shared.scope).toBe('project')
    expect(shared.shadows.map((s) => s.scope)).toEqual(['parent', 'global'])
    expect(snap.entries.find((e) => e.id === 'globalOnly')?.scope).toBe('global')
  })

  test('invalid JSON and schema produce diagnostics', async () => {
    writeCfg(path.join(tmp, 'work', '.agents'), '{ not json')
    writeCfg(path.join(cwd, '.agents'), { mcpServers: { bad: { nope: 1 } } })
    const snap = await loadMCPConfigDetailed({ includeProjectConfig: true })
    expect(snap.diagnostics.map((d) => d.code).sort()).toEqual([
      'invalid_json',
      'invalid_schema',
    ])
    expect(toLegacyRecord(snap)).toEqual(
      (await loadMCPConfig({ includeProjectConfig: true })).mcpServers,
    )
  })
})
