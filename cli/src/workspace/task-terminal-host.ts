import { realpathSync } from 'node:fs'
import path from 'node:path'
import { worktreeScope } from '@openbuff/sdk'
import { activeWorkspaceHost } from '../commands/workspace-session'
import { getConfigDir } from '../utils/auth'
import { createWorkspaceLifecycleStore } from './workspace-lifecycle'
import { WorkspaceTaskTerminals } from './task-terminals'

const owners = new Map<string, { owner: WorkspaceTaskTerminals; sync?: () => void }>()
const MAX_WORKTREES = 4
let closing: Promise<void> | undefined

function canonicalRoot(root: string): string {
  try { return realpathSync.native(root) } catch { return path.resolve(root) }
}

/** Process-local. Changing the visible conversation never adopts or starts a process. */
export function openTaskTerminalHost(root: string): WorkspaceTaskTerminals {
  if (closing) throw new Error('The CLI is closing.')
  const key = canonicalRoot(root)
  const existing = owners.get(key)
  if (existing) {
    if (existing.owner.isCurrent() || existing.owner.getSnapshot().length > 0) return existing.owner
    owners.delete(key)
    void existing.owner.close()
  }
  // Drop only worktrees with no retained or live session. Never evict a running owner.
  if (owners.size >= MAX_WORKTREES) for (const [candidate, entry] of owners) {
    if (entry.owner.getSnapshot().length === 0) { owners.delete(candidate); void entry.owner.close(); break }
  }
  if (owners.size >= MAX_WORKTREES) throw new Error('Task terminals are retained in four worktrees. Forget a settled terminal to make room.')
  const owner = new WorkspaceTaskTerminals(key)
  const host = activeWorkspaceHost()
  let sync: (() => void) | undefined
  if (host) {
    const store = createWorkspaceLifecycleStore(path.join(getConfigDir(), 'state', 'workspace-sessions'))
    const scope = worktreeScope(key)
    const previous = new Map<string, string>()
    sync = () => {
      for (const row of owner.getSnapshot()) {
        const cleanup = row.cleanup ?? 'running'
        if (previous.get(row.generation) === cleanup) continue
        try {
          if (store.observeHostTerminal(host.name, host.generation, {
            jobId: `terminal:${scope}:${row.id}`, generation: row.generation, label: row.title, cleanup,
          })) previous.set(row.generation, cleanup)
        } catch { /* retry on next transition or host close */ }
      }
    }
    owner.subscribe(sync)
  }
  owners.set(key, { owner, sync })
  return owner
}

/** Only the process exit owns global teardown. Pane Back and Chat switches do not. */
export function closeTaskTerminalHosts(): Promise<void> {
  return closing ??= Promise.allSettled([...owners.values()].map(entry => entry.owner.close())).then(() => {
    for (const entry of owners.values()) entry.sync?.()
    owners.clear()
  })
}
