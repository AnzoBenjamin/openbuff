import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import { runScipIngest } from '@codebuff/indexer/scip-runner'
import { createConfiguredDirectHostExecution } from '@openbuff/sdk'

import type { IndexCommandDeps } from './index-command'

type Runner = typeof runScipIngest
type Manager = NonNullable<
  ReturnType<IndexCommandDeps['getManager']>['manager']
>

/** Acquire a configured host only when a producer is actually requested. */
export async function withScipRunner(
  deps: Partial<IndexCommandDeps>,
  run: (ingest: Runner) => Promise<string>,
): Promise<string> {
  let owner: { close(): Promise<readonly { status: string }[]> } | undefined
  let context: ExecutionAdapterContext | undefined
  let initialized = false
  const ingest: Runner = async (root, options) => {
    if (!initialized) {
      context = deps.executionContext ?? (await deps.getExecutionContext?.())
      if (!context && !deps.runScipIngest && !deps.getManager) {
        const host = await createConfiguredDirectHostExecution({
          cwd: root,
          projectRoot: root,
          mode: 'user',
        })
        if (!host.ok) throw Error(`execution-${host.reason}: ${host.cause}`)
        owner = host.value
        context = host.value.executionContext
      }
      initialized = true
    }
    return (deps.runScipIngest ?? runScipIngest)(root, {
      ...options,
      executionContext: context,
    })
  }
  let output: string
  try {
    output = await run(ingest)
  } catch (error) {
    output = `SCIP ingestion failed: ${error instanceof Error ? error.message : String(error)}`
  }
  if (owner) {
    try {
      const cleanup = await owner.close()
      if (cleanup.some((entry) => entry.status !== 'complete')) {
        output += '\nSCIP process cleanup remains unconfirmed.'
      }
    } catch (error) {
      output += `\nSCIP cleanup failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return output
}

export async function ingestEmbeddedScip(
  root: string,
  manager: Manager,
  indexers: string[] | undefined,
  ingest: Runner,
): Promise<string> {
  await manager.waitUntilReady(30_000)
  const snapshot = manager.getSnapshot()
  if (!snapshot) return 'Index not ready; run /index rebuild first.'
  const captured = manager.query('', { limit: 1 }).snapshot
  const expected = captured?.retrievalGenerationId ?? captured?.snapshotId
  if (!expected) return 'Index not ready; run /index rebuild first.'
  const result = await ingest(root, { index: snapshot, indexers })
  const lines = result.results.map((item) => {
    let line = `${item.indexer}: ${item.status}`
    if (item.error) line += ` — ${item.error}`
    if (item.edgesMerged !== undefined) {
      line += ` (${item.edgesMerged} precise edges merged)`
    }
    return line
  })
  lines.push(
    `SCIP ingestion: ${result.mergedTotal} precise edges merged across ${result.results.length} indexer(s).`,
  )
  if (
    result.mergedTotal === 0 &&
    result.results.length > 0 &&
    result.results.every(
      (item) => item.status === 'unavailable' && !item.executionRefusal,
    )
  ) {
    lines.push(
      'Hint: install the scip-* indexer binaries (e.g. scip-typescript, scip-python) on PATH to enable precise cross-reference edges.',
    )
  }
  if (result.mergedTotal > 0 && result.mergedIndex) {
    const adopted = await manager.adoptMergedIndex(result.mergedIndex, expected)
    lines.push(
      adopted
        ? 'Merged snapshot adopted; precise edges are live for queries until the next rebuild.'
        : 'Index rebuilt during scan; merged edges discarded — rerun /index scip.',
    )
  }
  return lines.join('\n')
}
