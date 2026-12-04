import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { ExtensionsManager } from '@openbuff/sdk'

import { parseCliArgs, isRendererCommand } from '../../cli-args'
import { parseExtArgs } from '../ext-command-args'
import { runExtCommand } from '../ext-command'

describe('parseExtArgs', () => {
  test('grant forms', () => {
    expect(parseExtArgs(['grant', 'gh', '--all']).args).toEqual({ action: 'grant', server: 'gh', tools: '*' })
    expect(parseExtArgs(['grant', 'gh', 'a', 'b']).args).toEqual({ action: 'grant', server: 'gh', tools: ['a', 'b'] })
    expect(parseExtArgs(['grant', 'gh']).args).toMatchObject({ action: 'help', error: expect.stringContaining('missing') })
  })
  test('flags, unknown command, kind', () => {
    const p = parseExtArgs(['disable', 'meta', '--skill', '--global'])
    expect(p.args).toEqual({ action: 'disable', name: 'meta', kind: 'skill' })
    expect(p.global).toBe(true)
    expect(parseExtArgs(['frob']).args).toMatchObject({ action: 'help', error: expect.stringContaining('Unknown') })
    expect(parseExtArgs([]).args).toEqual({ action: 'help' })
  })
  test('cli-args routes ext without the renderer', () => {
    const parsed = parseCliArgs(['bun', 'openbuff', 'ext', 'list', '--json', '--trust-project-agents'], { version: '0.0.0-test' })
    expect(parsed.ext).toEqual({ args: { action: 'list', json: true }, global: false })
    expect(parsed.trustProjectAgents).toBe(true)
    expect(isRendererCommand(parsed)).toBe(false)
  })
})

describe('runExtCommand', () => {
  let tmp: string, home: string, cwd: string
  const spies: { mockRestore: () => void }[] = []
  let out: string[], err: string[]

  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-cmd-')))
    home = path.join(tmp, 'home')
    cwd = path.join(tmp, 'proj')
    const agents = path.join(cwd, '.agents')
    for (const name of ['meta', 'gh']) {
      fs.mkdirSync(path.join(agents, 'skills', name), { recursive: true })
      fs.writeFileSync(path.join(agents, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`)
    }
    fs.writeFileSync(path.join(agents, 'mcp.json'), JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp' }, db: { command: 'db-mcp' } } }))
    spies.push(spyOn(os, 'homedir').mockReturnValue(home))
    spies.push(spyOn(process, 'cwd').mockReturnValue(cwd))
    out = []
    err = []
  })
  afterEach(() => {
    spies.splice(0).forEach((s) => s.mockRestore())
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const run = (args: Parameters<typeof runExtCommand>[0], extra: Partial<Parameters<typeof runExtCommand>[1]> = {}) =>
    runExtCommand(args, { cwd, homeDir: home, trustProject: true, global: false, out: (l) => out.push(l), err: (l) => err.push(l), ...extra })
  const settings = () => JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'extensions.json'), 'utf8'))

  test('list --json reports servers without grants', async () => {
    expect(await run({ action: 'list', json: true })).toBe(0)
    const data = JSON.parse(out.join('\n'))
    expect(data.mcpServers.map((s: any) => [s.name, s.tools])).toEqual([['gh', null], ['db', null]])
    expect(data.diagnostics.some((d: any) => d.code === 'grant_needed')).toBe(false)
  })

  test('grant then revoke round-trips', async () => {
    expect(await run({ action: 'grant', server: 'db', tools: ['query', 'schema'] })).toBe(0)
    expect(settings().mcpServers.db.tools).toEqual(['query', 'schema'])
    expect(await run({ action: 'revoke', server: 'db', tools: ['schema'] })).toBe(0)
    expect(settings().mcpServers.db.tools).toEqual(['query'])
    expect(await run({ action: 'grant', server: 'nope', tools: '*' })).toBe(1)
    expect(err.join('\n')).toContain("No MCP server named 'nope'")
  })

  test('ambiguous name needs --skill or --mcp', async () => {
    expect(await run({ action: 'disable', name: 'gh' })).toBe(1)
    expect(err.join('\n')).toContain('pass --skill or --mcp')
    expect(await run({ action: 'disable', name: 'gh', kind: 'mcp' })).toBe(0)
    expect(settings().mcpServers.gh.enabled).toBe(false)
    expect(settings().skills.gh).toBeUndefined()
  })

  test('untrusted project refuses project writes; --global works', async () => {
    expect(await run({ action: 'grant', server: 'db', tools: '*' }, { trustProject: false })).toBe(1)
    expect(err.join('\n')).toContain('not trusted')
    expect(await run({ action: 'disable', name: 'meta' }, { trustProject: false, global: true })).toBe(1)
    expect(err.join('\n')).toContain("No skill or MCP server named 'meta'")
    expect(await run({ action: 'disable', name: 'meta', kind: 'skill' }, { trustProject: false, global: true })).toBe(0)
    expect(fs.existsSync(path.join(home, '.agents', 'extensions.json'))).toBe(true)
  })

  test('probe exit codes', async () => {
    const healthy = new ExtensionsManager({ cwd, homeDir: home, trustProject: true, probe: async () => ({
      kind: 'mcp_tool_catalog', schemaVersion: 1, generation: 1, complete: true, incompleteReasons: [],
      tools: [{ name: 'query', description: 'Run SQL', inputSchema: {} }],
    }) })
    expect(await run({ action: 'probe', server: 'db', json: false }, { manager: healthy })).toBe(0)
    expect(out.join('\n')).toContain('query — Run SQL')
    const broken = new ExtensionsManager({ cwd, homeDir: home, trustProject: true, probe: async () => { throw new Error('spawn ENOENT') } })
    expect(await run({ action: 'probe', server: 'db', json: false }, { manager: broken })).toBe(1)
    expect(err.join('\n')).toContain('spawn ENOENT')
  })

  test('usage errors exit 2', async () => {
    expect(await run({ action: 'help', error: 'bad' })).toBe(2)
    expect(err.join('\n')).toContain('Usage: openbuff ext')
  })
})
