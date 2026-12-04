import fs from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import React from 'react'

import { ExtensionsScreen } from '../extensions-screen'
import { initializeThemeStore } from '../../hooks/use-theme'

initializeThemeStore()

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const tick = () => new Promise((r) => setTimeout(r, 20))

let tmp: string, home: string, cwd: string
const spies: { mockRestore: () => void }[] = []

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ext-screen-')))
  home = path.join(tmp, 'home')
  cwd = path.join(tmp, 'proj')
  const agents = path.join(cwd, '.agents')
  for (const name of ['meta', 'old']) {
    fs.mkdirSync(path.join(agents, 'skills', name), { recursive: true })
    fs.writeFileSync(path.join(agents, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n`)
  }
  fs.writeFileSync(path.join(agents, 'mcp.json'), JSON.stringify({ mcpServers: { gh: { command: 'gh-mcp' } } }))
  fs.writeFileSync(path.join(agents, 'extensions.json'), JSON.stringify({ skills: { old: { enabled: false } } }))
  spies.push(spyOn(os, 'homedir').mockReturnValue(home))
  spies.push(spyOn(process, 'cwd').mockReturnValue(cwd))
})

afterEach(() => {
  spies.splice(0).forEach((s) => s.mockRestore())
  fs.rmSync(tmp, { recursive: true, force: true })
})

const probe = async () => ({
  kind: 'mcp_tool_catalog' as const, schemaVersion: 1 as const, generation: 1,
  complete: true, incompleteReasons: [],
  tools: [
    { name: 'create_issue', description: 'Create an issue', inputSchema: {} },
    { name: 'list_issues', description: 'List issues', inputSchema: {} },
  ],
})

renderTest('grant warning, skills tab, and tool checklist with save preview', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await testRender(
    <ExtensionsScreen cwd={cwd} homeDir={home} trustProject probe={probe} onClose={() => {}} />,
    { width: 120, height: 24 },
  )
  const frame = async () => { await React.act(tick); await setup.renderOnce(); return setup.captureCharFrame() }
  try {
    let f = await frame()
    expect(f).toContain('[MCP servers]')
    expect(f).toContain('gh')
    expect(f).toContain('grant needed')
    expect(f).toContain('1 MCP server(s) attached with 0 tools exposed')

    await React.act(async () => setup.mockInput.pressTab())
    f = await frame()
    expect(f).toContain('[Skills]')
    expect(f).toContain('● meta')
    expect(f).toContain('○ old')

    await React.act(async () => setup.mockInput.pressTab())
    await frame()
    await React.act(async () => setup.mockInput.pressEnter())
    f = await frame()
    expect(f).toContain('MCP server: gh')
    expect(f).toContain('2 tools')
    expect(f).toContain('[ ] create_issue')
    expect(f).toContain('[ ] list_issues')

    await React.act(async () => setup.mockInput.pressKey(' '))
    f = await frame()
    expect(f).toContain('[x] create_issue')
    expect(f).toContain('grant needed → 1 tools')

    await React.act(async () => setup.mockInput.pressEnter())
    await frame()
    const saved = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'extensions.json'), 'utf8'))
    expect(saved.mcpServers.gh.tools).toEqual(['create_issue'])
    expect(saved.skills.old.enabled).toBe(false)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})
