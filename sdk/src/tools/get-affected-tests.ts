import { discoverAffectedTestRoutes } from '../services/harness-intelligence'

import type { TestImpactOptions } from '../services/harness-intelligence'
import type { CodebuffToolOutput } from '../../../common/src/tools/list'

export async function getAffectedTests(
  cwd: string,
  files: string[],
  signal?: AbortSignal,
  options: TestImpactOptions & { references?: ReadonlyArray<{ source: string; path: string }> } = {},
): Promise<CodebuffToolOutput<'get_affected_tests'>> {
  // These are already-retrieved relationships, not a request to start or
  // refresh an index. The routing service rechecks each test path on disk.
  const bySource = new Map<string, string[]>()
  for (const { source, path } of options.references?.slice(0, 500) ?? []) {
    const paths = bySource.get(source) ?? []
    paths.push(path)
    bySource.set(source, paths)
  }
  const reverseDeps = options.reverseDeps ?? (options.references?.length ? (file: string) => bySource.get(file) ?? [] : undefined)
  const value = await discoverAffectedTestRoutes(cwd, files, {
    reverseDeps, referencesTruncated: (options.references?.length ?? 0) > 500,
  }, signal)
  return [{ type: 'json', value }]
}
