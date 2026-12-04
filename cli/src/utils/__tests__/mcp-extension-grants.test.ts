import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import os from 'os'
import path from 'path'

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { getProjectRoot, setProjectRoot } from '../../project-files'
import {
  __resetLocalAgentRegistryForTests,
  getMcpExtensionDiagnostics,
  initializeAgentRegistry,
  loadAgentDefinitions,
  setAgentRegistryLoggerForTests,
} from '../../utils/local-agent-registry'

const noopLogger = {
  debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
} as typeof import('../../utils/logger').logger

describe('mcp.json + extensions.json grants (option A)', () => {
  let tmp: string
  let proj: string
  let originalCwd: string
  let originalRoot: string | undefined
  let homeSpy: { mockRestore: () => void }

  const writeAgentsFile = (name: string, body: unknown) =>
    writeFileSync(path.join(proj, '.agents', name), JSON.stringify(body))

  const base2 = async () => {
    await initializeAgentRegistry({ trustProjectAgents: true })
    const def = loadAgentDefinitions().find((d) => d.id === 'base2')
    expect(def).toBeDefined()
    return def!
  }

  beforeEach(() => {
    tmp = mkdtempSync(path.join(os.tmpdir(), 'mcp-grants-e2e-'))
    proj = path.join(tmp, 'proj')
    mkdirSync(path.join(proj, '.agents'), { recursive: true })
    homeSpy = spyOn(os, 'homedir').mockReturnValue(path.join(tmp, 'home'))
    originalCwd = process.cwd()
    setProjectRoot(process.cwd())
    originalRoot = getProjectRoot()
    process.chdir(proj)
    setProjectRoot(proj)
    __resetLocalAgentRegistryForTests()
    setAgentRegistryLoggerForTests(noopLogger)
    writeAgentsFile('mcp.json', { mcpServers: { gh: { command: 'gh-mcp' } } })
  })

  afterEach(() => {
    process.chdir(originalCwd)
    setProjectRoot(originalRoot ?? originalCwd)
    __resetLocalAgentRegistryForTests()
    homeSpy.mockRestore()
    rmSync(tmp, { recursive: true, force: true })
  })

  test('no extensions.json: attached, no grant, grant_needed warning', async () => {
    const def = await base2()
    expect(Object.keys(def.mcpServers ?? {})).toContain('gh')
    expect(def.mcpAllTools ?? []).not.toContain('gh')
    expect((def.toolNames ?? []).some((n) => String(n).startsWith('gh/'))).toBe(false)
    expect(getMcpExtensionDiagnostics().map((d) => d.code)).toContain('grant_needed')
  })

  test('tools list becomes gh/<tool> selectors on base2', async () => {
    writeAgentsFile('extensions.json', { mcpServers: { gh: { tools: ['create_issue'] } } })
    const def = await base2()
    expect(def.toolNames).toContain('gh/create_issue')
    expect(getMcpExtensionDiagnostics()).toEqual([])
  })

  test("tools '*' adds gh to mcpAllTools", async () => {
    writeAgentsFile('extensions.json', { mcpServers: { gh: { tools: '*' } } })
    expect((await base2()).mcpAllTools).toContain('gh')
  })

  test('enabled:false detaches the server', async () => {
    writeAgentsFile('extensions.json', { mcpServers: { gh: { enabled: false } } })
    expect(Object.keys((await base2()).mcpServers ?? {})).not.toContain('gh')
  })

  test('invalid extensions.json is reported and grants nothing', async () => {
    writeFileSync(path.join(proj, '.agents', 'extensions.json'), '{ broken')
    const def = await base2()
    expect(def.mcpAllTools ?? []).not.toContain('gh')
    expect(getMcpExtensionDiagnostics().map((d) => d.code)).toEqual(
      expect.arrayContaining(['invalid_json', 'grant_needed']),
    )
  })
})
