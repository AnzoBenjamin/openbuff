import {
  closeMCPClient,
  getMCPClient,
  listMCPToolCatalog,
  refreshMCPToolCatalog,
} from '@codebuff/common/mcp/client'

import type { MCPConfig, McpToolCatalog } from '@codebuff/common/types/mcp'

/**
 * Health probe for the Extensions UI: connect with the config's own origin,
 * force full discovery, and always release the connection. Only runs when
 * explicitly invoked (user action), never in the background.
 */
export function createMcpProbe(options: { timeoutMs?: number } = {}) {
  const timeoutMs = options.timeoutMs ?? 10_000
  return async (_name: string, config: MCPConfig): Promise<McpToolCatalog> => {
    const id = await getMCPClient(config)
    try {
      refreshMCPToolCatalog(id)
      return await listMCPToolCatalog(id, { timeoutMs })
    } finally {
      await closeMCPClient(id).catch(() => {})
    }
  }
}
