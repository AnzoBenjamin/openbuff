import { discoverAffectedTestRoutes } from '../services/harness-intelligence'

import type { TestImpactOptions } from '../services/harness-intelligence'
import type { CodebuffToolOutput } from '../../../common/src/tools/list'

export async function getAffectedTests(
  cwd: string,
  files: string[],
  signal?: AbortSignal,
  options: TestImpactOptions & { references?: ReadonlyArray<{ source: string; path: string }> } = {},
): Promise<CodebuffToolOutput<'get_affected_tests'>> {
  // Caller references supplement host discovery. The routing service rechecks
  // each candidate on disk and keeps the result advisory.
  const bySource = new Map<string, string[]>()
  for (const { source, path } of options.references?.slice(0, 500) ?? []) {
    const paths = bySource.get(source) ?? []
    paths.push(path)
    bySource.set(source, paths)
  }
  const reverseDeps = options.reverseDeps || bySource.size
    ? (file: string) => [...new Set([...(options.reverseDeps?.(file) ?? []), ...(bySource.get(file) ?? [])])]
    : undefined
  const value = await discoverAffectedTestRoutes(cwd, files, {
    reverseDeps,
    referencesTruncated: options.referencesTruncated || (options.references?.length ?? 0) > 500,
    referencesUnavailable: options.referencesUnavailable,
  }, signal)
  return [{ type: 'json', value }]
}
