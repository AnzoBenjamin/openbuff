import { describe, expect, mock, test } from 'bun:test'

import { getMCPToolData } from '../mcp'

import type { MCPConfig } from '@codebuff/common/types/mcp'

// Regression baseline for mcp.json servers merged into base* agents: they are
// attached without mcpAllTools, run.ts defaults that to [], and base2's
// toolNames carry no server selectors, so the server is never contacted.
const gh: MCPConfig = { type: 'stdio', command: 'gh-mcp', args: [], env: {} }

const run = (toolNames: string[], mcpAllTools: string[] | undefined) => {
  const requestMcpToolData = mock(async () => [])
  const result = getMCPToolData({
    toolNames,
    mcpServers: { gh },
    mcpAllTools,
    requestMcpToolData: requestMcpToolData as any,
  })
  return { result, requestMcpToolData }
}

describe('MCP grant baseline', () => {
  test('attached server with no grant is never discovered (current mcp.json behavior)', async () => {
    const { result, requestMcpToolData } = run(['read_files', 'code_search'], [])
    expect(Object.keys(await result)).toEqual([])
    expect(requestMcpToolData).not.toHaveBeenCalled()
  })

  test("mcpAllTools grant ('*') requests the full catalog", async () => {
    const { result, requestMcpToolData } = run(['read_files'], ['gh'])
    await result
    expect(requestMcpToolData).toHaveBeenCalledTimes(1)
    expect((requestMcpToolData.mock.calls[0] as any)[0].toolNames).toBeNull()
  })

  test('server/tool selectors request exactly the allowlist', async () => {
    const { result, requestMcpToolData } = run(
      ['read_files', 'gh/create_issue', 'gh/list_issues'],
      [],
    )
    await result
    expect((requestMcpToolData.mock.calls[0] as any)[0].toolNames).toEqual([
      'create_issue',
      'list_issues',
    ])
  })
})
