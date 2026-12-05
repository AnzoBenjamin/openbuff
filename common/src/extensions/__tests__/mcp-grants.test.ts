import { describe, expect, test } from 'bun:test'

import { applyMcpServerGrants } from '../mcp-grants'
import { emptyExtensionsSettings } from '../settings'

import type { MCPConfig } from '../../types/mcp'

const gh: MCPConfig = { type: 'stdio', command: 'gh', args: [], env: {} }
const defs = () => [
  { id: 'base2', toolNames: ['read_files'] as string[] },
  { id: 'reviewer', toolNames: [] as string[] },
] as { id: string; toolNames?: string[]; mcpServers?: Record<string, MCPConfig>; mcpAllTools?: string[] }[]
const withGh = (s: object) => ({ ...emptyExtensionsSettings(), mcpServers: { gh: s } })

describe('applyMcpServerGrants', () => {
  test('no settings: attached to base* only, no grant, warning', () => {
    const { definitions, diagnostics } = applyMcpServerGrants(defs(), { gh }, emptyExtensionsSettings())
    expect(definitions[0].mcpServers).toEqual({ gh })
    expect(definitions[0].mcpAllTools).toBeUndefined()
    expect(definitions[0].toolNames).toEqual(['read_files'])
    expect(definitions[1].mcpServers).toBeUndefined()
    expect(diagnostics.map((d) => d.code)).toEqual(['grant_needed'])
  })

  test("tools '*' grants mcpAllTools", () => {
    const { definitions, diagnostics } = applyMcpServerGrants(defs(), { gh }, withGh({ tools: '*' }))
    expect(definitions[0].mcpAllTools).toEqual(['gh'])
    expect(diagnostics).toEqual([])
  })

  test('tools list becomes server/tool selectors', () => {
    const { definitions } = applyMcpServerGrants(defs(), { gh }, withGh({ tools: ['create_issue', 'list_issues'] }))
    expect(definitions[0].toolNames).toEqual(['read_files', 'gh/create_issue', 'gh/list_issues'])
    expect(definitions[0].mcpAllTools).toBeUndefined()
  })

  test('enabled:false attaches nothing', () => {
    const { definitions, diagnostics } = applyMcpServerGrants(defs(), { gh }, withGh({ enabled: false, tools: '*' }))
    expect(definitions.every((d) => d.mcpServers === undefined)).toBe(true)
    expect(diagnostics).toEqual([])
  })

  test('agents targeting overrides base* default and warns on unknown ids', () => {
    const { definitions, diagnostics } = applyMcpServerGrants(defs(), { gh }, withGh({ agents: ['reviewer', 'ghost'], tools: '*' }))
    expect(definitions[0].mcpServers).toBeUndefined()
    expect(definitions[1].mcpAllTools).toEqual(['gh'])
    expect(diagnostics.map((d) => d.code)).toEqual(['invalid_name'])
  })
})
