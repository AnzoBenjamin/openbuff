import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { ExtensionsManager } from '../extensions/manager'

describe('ExtensionsManager', () => {
  let tmp: string, home: string, cwd: string
  const spies: { mockRestore: () => void }[] = []
  const readSettings = () =>
    JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'extensions.json'), 'utf8'))

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-mgr-')))
    home = path.join(tmp, 'home')
    cwd = path.join(tmp, 'proj')
    fs.mkdirSync(path.join(cwd, '.agents', 'skills', 'meta'), { recursive: true })
    fs.writeFileSync(
      path.join(cwd, '.agents', 'skills', 'meta', 'SKILL.md'),
      '---\nname: meta\ndescription: meta skill\n---\n',
    )
    fs.writeFileSync(
      path.join(cwd, '.agents', 'mcp.json'),
      JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp' } } }),
    )
    spies.push(spyOn(os, 'homedir').mockReturnValue(home))
    spies.push(spyOn(process, 'cwd').mockReturnValue(cwd))
  })
  afterEach(() => {
    spies.splice(0).forEach((s) => s.mockRestore())
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const mgr = (extra = {}) =>
    new ExtensionsManager({ cwd, homeDir: home, trustProject: true, ...extra })

  test('list shows skills and servers, enabled by default', async () => {
    const s = await mgr().list()
    expect(s.skills.entries.map((e) => [e.id, e.enabled])).toEqual([['meta', true]])
    expect(s.mcp.entries.map((e) => [e.id, e.enabled])).toEqual([['gh', true]])
  })

  test('disable skill + grant/revoke tools persist and emit change', async () => {
    const m = mgr()
    let changes = 0
    m.on('change', () => changes++)
    const after = await m.setSkillEnabled('meta', false)
    expect(after.skills.entries[0].enabled).toBe(false)
    await m.grant('gh', ['create_issue', 'list_issues', 'create_issue'])
    expect(readSettings().mcpServers.gh.tools).toEqual(['create_issue', 'list_issues'])
    await m.revoke('gh', ['list_issues'])
    expect(readSettings().mcpServers.gh.tools).toEqual(['create_issue'])
    await m.grant('gh', '*')
    await m.revoke('gh')
    expect(readSettings().mcpServers.gh.tools).toBeUndefined()
    expect(changes).toBe(5)
  })

  test('refuses to overwrite an invalid settings file', async () => {
    fs.writeFileSync(path.join(cwd, '.agents', 'extensions.json'), '{ broken')
    await expect(mgr().grant('gh', '*')).rejects.toThrow('Refusing to overwrite')
    expect(fs.readFileSync(path.join(cwd, '.agents', 'extensions.json'), 'utf8')).toBe('{ broken')
  })

  test('untrusted project cannot write project settings', async () => {
    const m = new ExtensionsManager({ cwd, homeDir: home, trustProject: false })
    await expect(m.grant('gh', '*', 'project')).rejects.toThrow('not trusted')
    await m.setSkillEnabled('meta', false, 'global')
    expect(fs.existsSync(path.join(home, '.agents', 'extensions.json'))).toBe(true)
  })

  test('probe records catalog, incomplete reasons and errors', async () => {
    let t = 0
    const ok = mgr({
      now: () => (t += 5),
      probe: async () => ({
        kind: 'mcp_tool_catalog', schemaVersion: 1, generation: 1,
        complete: true, incompleteReasons: [], tools: [{ name: 'x', inputSchema: {} }],
      }),
    })
    const r = await ok.probe('gh')
    expect(r.ok).toBe(true)
    expect(r.latencyMs).toBe(5)
    expect((await ok.list()).probes.gh.catalog?.tools).toHaveLength(1)

    const bad = mgr({ probe: async () => { throw new Error('spawn ENOENT') } })
    expect((await bad.probe('gh')).error).toBe('spawn ENOENT')
    expect((await bad.probe('nope')).error).toContain('Unknown')
  })
})
