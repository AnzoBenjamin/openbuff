import path from 'node:path'

import { loadLocalAgents } from '@openbuff/sdk'

import entrypoints from '../../agents/agent-entrypoints.json'

export const shippedAgentsDir = path.join(import.meta.dir, '../../agents')

/** Use working-tree definitions without relying on the generated CLI artifact. */
export async function loadShippedAgents() {
  const expected = new Set(entrypoints)
  if (expected.size === 0 || expected.size !== entrypoints.length) {
    throw new Error('Shipped agent entrypoints must be nonempty and unique')
  }
  const agents = await loadLocalAgents({ agentsPath: shippedAgentsDir })
  const actual = new Set(
    Object.values(agents).map(({ _sourceFilePath }) =>
      path
        .relative(shippedAgentsDir, _sourceFilePath)
        .split(path.sep)
        .join('/'),
    ),
  )
  const missing = [...expected].filter((file) => !actual.has(file))
  const unexpected = [...actual].filter((file) => !expected.has(file))
  if (missing.length || unexpected.length) {
    throw new Error(
      `Shipped agent roster differs from agent-entrypoints.json (missing: ${missing.join(', ') || 'none'}; unexpected: ${unexpected.join(', ') || 'none'})`,
    )
  }
  return agents
}
