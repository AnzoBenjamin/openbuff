import { createWorkspaceDocument } from './workspace-document'

import type { WorkspaceDocument } from './workspace-document'
import type { WorkspaceFilesPort } from './workspace-files'

const documents = new WeakMap<WorkspaceFilesPort, Map<string, WorkspaceDocument>>()

/** A bounded reusable sparse index per files-port/path. A stale document is
 * removed, but this request rejects rather than silently mixing generations.
 * Retrying explicitly opens the new version. */
export async function readWorkspaceLineWindow(files: WorkspaceFilesPort, path: string, line: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (!files.readRange) throw new Error('Ranged reads are unavailable on this host')
  if (!Number.isSafeInteger(line) || line < 1) throw new Error('Enter a positive source line')
  let cache = documents.get(files)
  if (!cache) { cache = new Map(); documents.set(files, cache) }
  let document = cache.get(path)
  if (!document) {
    // 32 retained indexes, at most 4 MiB of clean text across this adapter.
    document = createWorkspaceDocument(files, path, { cleanChunkBudgetBytes: 128 * 1024 })
    cache.set(path, document)
    if (cache.size > 32) {
      const oldest = cache.keys().next().value!
      cache.get(oldest)!.dispose(); cache.delete(oldest)
    }
  } else { cache.delete(path); cache.set(path, document) }
  try { return await document.readWindow({ startLine: line }, signal) }
  catch (error) {
    if (!signal?.aborted) { document.dispose(); cache.delete(path) }
    throw error
  }
}
