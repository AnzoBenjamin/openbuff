import path from 'path'

import { describe, expect, test } from 'bun:test'

import { markMCPConfigOrigin } from '@codebuff/common/mcp/client'

import { createMcpProbe } from '../extensions/mcp-probe'

import type { MCPConfig } from '@codebuff/common/types/mcp'

const fixture = path.join(import.meta.dir, 'fixtures/mcp-external-tool-server.mjs')

describe('createMcpProbe', () => {
  test('discovers the fixture catalog and closes the client', async () => {
    const config: MCPConfig = {
      type: 'stdio', command: process.execPath,
      args: [fixture, '["echo","sibling"]'], env: {},
    }
    markMCPConfigOrigin(config, 'project')
    const catalog = await createMcpProbe({ timeoutMs: 15_000 })('fx', config)
    expect(catalog.complete).toBe(true)
    expect(catalog.tools.map((t) => t.name).sort()).toEqual(['echo', 'sibling'])
  }, 30_000)

  test('bad command rejects instead of hanging', async () => {
    const config: MCPConfig = { type: 'stdio', command: '/nonexistent/mcp', args: [], env: {} }
    markMCPConfigOrigin(config, 'project')
    await expect(createMcpProbe({ timeoutMs: 3_000 })('bad', config)).rejects.toBeDefined()
  }, 15_000)
})
