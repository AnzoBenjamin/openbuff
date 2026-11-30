import { discoverBuildTargetRoutes } from '../services/build-graph'

import type { ToolchainExecutionContext } from '../services/toolchain-execution'
import type { CodebuffToolOutput } from '../../../common/src/tools/list'

export async function getBuildTargets(
  cwd: string,
  files: string[],
  signal?: AbortSignal,
  executionContext?: ToolchainExecutionContext,
): Promise<CodebuffToolOutput<'get_build_targets'>> {
  const value = await discoverBuildTargetRoutes({ cwd, files, signal, executionContext })
  return [{ type: 'json', value }]
}
