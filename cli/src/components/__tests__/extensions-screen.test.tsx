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
  const waitForFrame = async (text: string) => {
    let last = ''
    for (let i = 0; i < 100; i++) {
      last = await frame()
      if (last.includes(text)) return last
    }
    return last
  }
  try {
    let f = await waitForFrame('[MCP servers]')
    expect(f).toContain('[MCP servers]')
    expect(f).toContain('gh')
    expect(f).toContain('grant needed')
    expect(f).toContain('1 MCP server(s) attached with 0 tools exposed')

    await React.act(async () => setup.mockInput.pressTab())
    f = await waitForFrame('[Skills]')
    expect(f).toContain('[Skills]')
    expect(f).toContain('● meta')
    expect(f).toContain('○ old')

    await React.act(async () => setup.mockInput.pressTab())
    await waitForFrame('[MCP servers]')
    await React.act(async () => setup.mockInput.pressEnter())
    f = await waitForFrame('2 tools')
    expect(f).toContain('MCP server: gh')
    expect(f).toContain('2 tools')
    expect(f).toContain('[ ] create_issue')
    expect(f).toContain('[ ] list_issues')

    await React.act(async () => setup.mockInput.pressKey(' '))
    f = await waitForFrame('[x] create_issue')
    expect(f).toContain('[x] create_issue')
    expect(f).toContain('grant needed → 1 tools')

    await React.act(async () => setup.mockInput.pressEnter())
    await waitForFrame('Saved gh')
    const saved = JSON.parse(fs.readFileSync(path.join(cwd, '.agents', 'extensions.json'), 'utf8'))
    expect(saved.mcpServers.gh.tools).toEqual(['create_issue'])
    expect(saved.skills.old.enabled).toBe(false)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest(
  'Workspace view exposes only granted captures, commands and Problems, then returns to MCP',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const { WorkspaceProblems } = await import('../../workspace/workspace-problems')
    const problems = new WorkspaceProblems(cwd)
    const inspected: string[] = []
    let active = true
    fs.writeFileSync(
      path.join(tmp, 'fixture.extension.json'),
      JSON.stringify({
        name: 'Example',
        id: 'demo',
        minApiVersion: 1,
        maxApiVersion: 1,
        requestedCapabilities: ['panel', 'command', 'document-provider', 'diagnostics', 'review-source'],
        panel: { title: 'Panel', lines: ['line'] },
        command: { id: 'summary', action: 'show-review' },
        document: { title: 'Document', text: 'text' },
        review: { title: 'Review', text: 'feedback' },
        diagnostics: [{ path: '../secret', line: 1, severity: 'info', message: 'Out of scope' }],
      }),
    )
    const setup = await React.act(async () =>
      testRender(
        <ExtensionsScreen
          cwd={cwd}
          homeDir={home}
          trustProject
          probe={probe}
          workspace={{
            directory: tmp,
            asciiFallback: true,
            isActive: () => active,
            onInspect: (d) => inspected.push(d.title),
            onDiagnostics: (id, items) => problems.observeExtension(id, items),
          }}
          onClose={() => {}}
        />,
        { width: 80, height: 24 },
      ),
    )
    const frame = async () => {
      await React.act(tick)
      await setup.renderOnce()
      return setup.captureCharFrame()
    }
    const waitForFrame = async (text: string) => {
      let last = ''
      for (let i = 0; i < 100; i++) {
        last = await frame()
        if (last.includes(text)) return last
      }
      return last
    }
    const press = async (key: string) => {
      await React.act(async () => {
        setup.mockInput.pressKey(key)
        await tick()
      })
      await setup.renderOnce()
      return setup.captureCharFrame()
    }
    try {
      await waitForFrame('[MCP servers]')
      expect(await press('w')).toContain('C summary')
      await press('c')
      await press('r')
      await press('d')
      await press('\r')
      active = false
      await press('p')
      expect(problems.getSnapshot().batches).toHaveLength(0)
      active = true
      await press('p')
      expect(problems.getSnapshot().batches[0]).toMatchObject({
        source: 'extension',
        freshness: 'captured',
        receipt: 'demo',
      })
      expect(problems.getSnapshot().batches[0]?.diagnostics[0]?.path).toBeUndefined()
      expect(inspected).toEqual(['demo / Review', 'demo / Review', 'demo / Document', 'demo / Panel'])
      await press('\x1b')
      expect(await waitForFrame('[MCP servers]')).toContain('[MCP servers]')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)
