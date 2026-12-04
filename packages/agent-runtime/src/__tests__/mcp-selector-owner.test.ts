import { describe, expect, mock, test } from 'bun:test'

import { getMCPToolData, isMcpToolSelector, mcpSelectorOwner } from '../mcp'

import type { MCPConfig } from '@codebuff/common/types/mcp'

const cfg = (command: string): MCPConfig => ({ type: 'stdio', command, args: [], env: {} })

describe('MCP selector ownership (10-F9)', () => {
  test('longest server name wins', () => {
    const servers = ['team', 'team__api']
    expect(mcpSelectorOwner('team__api__read', servers)).toBe('team__api')
    expect(mcpSelectorOwner('team__write', servers)).toBe('team')
    expect(mcpSelectorOwner('team/read', servers)).toBe('team')
    expect(mcpSelectorOwner('other__x', servers)).toBeUndefined()
    expect(isMcpToolSelector('team__api__read', servers)).toBe(true)
  })

  test('only the owning server is discovered for an alias selector', async () => {
    const requestMcpToolData = mock(async () => [])
    await getMCPToolData({
      toolNames: ['team__api__read'],
      mcpServers: { team: cfg('team'), team__api: cfg('team-api') },
      mcpAllTools: [],
      requestMcpToolData: requestMcpToolData as any,
    })
    const contacted = requestMcpToolData.mock.calls.map((c: any) => c[0].mcpServerName)
    expect(contacted).toEqual(['team__api'])
    expect((requestMcpToolData.mock.calls[0] as any)[0].mcpAliasSelectors).toEqual(['team__api__read'])
  })
})
