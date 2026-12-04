import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { loadExtensionsSettings } from '../extensions/load-settings'

describe('loadExtensionsSettings', () => {
  let tmp: string, home: string, cwd: string
  const write = (dir: string, body: string) => {
    fs.mkdirSync(path.join(dir, '.agents'), { recursive: true })
    fs.writeFileSync(path.join(dir, '.agents', 'extensions.json'), body)
  }
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-settings-'))
    home = path.join(tmp, 'home')
    cwd = path.join(tmp, 'proj')
  })
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }))

  test('no files: empty settings, no diagnostics', async () => {
    const r = await loadExtensionsSettings({ cwd, homeDir: home, includeProjectSettings: true })
    expect(r.settings).toEqual({ skills: {}, mcpServers: {} })
    expect(r.diagnostics).toEqual([])
  })

  test('project overrides home only when trusted', async () => {
    write(home, JSON.stringify({ skills: { meta: { enabled: false } } }))
    write(cwd, JSON.stringify({ skills: { meta: { enabled: true } } }))
    const untrusted = await loadExtensionsSettings({ cwd, homeDir: home })
    expect(untrusted.settings.skills.meta.enabled).toBe(false)
    const trusted = await loadExtensionsSettings({ cwd, homeDir: home, includeProjectSettings: true })
    expect(trusted.settings.skills.meta.enabled).toBe(true)
    expect(trusted.sources).toHaveLength(2)
  })

  test('invalid project file is ignored with a diagnostic', async () => {
    write(home, JSON.stringify({ mcpServers: { gh: { enabled: false } } }))
    write(cwd, '{ broken')
    const r = await loadExtensionsSettings({ cwd, homeDir: home, includeProjectSettings: true })
    expect(r.settings.mcpServers.gh.enabled).toBe(false)
    expect(r.diagnostics.map((d) => d.code)).toEqual(['invalid_json'])
  })
})
