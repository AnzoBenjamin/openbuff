import path from 'node:path'
import { worktreeScope } from '@openbuff/sdk'
import { activeWorkspaceHost } from '../commands/workspace-session'
import { getConfigDir } from '../utils/auth'
import { createWorkspaceLifecycleStore } from './workspace-lifecycle'
import { WorkspaceTaskTerminals } from './task-terminals'

const owners = new Map<string, WorkspaceTaskTerminals>()
const MAX_WORKTREES = 4
let closing: Promise<void> | undefined

/** Process-local. Changing the visible conversation never adopts or starts a process. */
export function openTaskTerminalHost(root: string): WorkspaceTaskTerminals {
  if (closing) throw new Error('The CLI is closing.')
  const existing = owners.get(root)
  if (existing) return existing
  // Drop only worktrees with no retained or live session. Never evict a running owner.
  if (owners.size >= MAX_WORKTREES) for (const [key, owner] of owners) {
    if (owner.getSnapshot().length === 0) { owners.delete(key); void owner.close(); break }
  }
  if (owners.size >= MAX_WORKTREES) throw new Error('Task terminals are retained in four worktrees. Forget a settled terminal to make room.')
  const owner = new WorkspaceTaskTerminals(root)
  const host = activeWorkspaceHost()
  if (host) {
    const store = createWorkspaceLifecycleStore(path.join(getConfigDir(), 'state', 'workspace-sessions'))
    const scope = worktreeScope(root)
    const previous = new Map<string, string>()
    owner.subscribe(() => {
      for (const row of owner.getSnapshot()) {
        const cleanup = row.cleanup ?? 'running'
        if (previous.get(row.generation) === cleanup) continue
        if (store.observeHostTerminal(host.name, host.generation, {
          jobId: `terminal:${scope}:${row.id}`, generation: row.generation, label: row.title, cleanup,
        })) previous.set(row.generation, cleanup)
      }
    })
  }
  owners.set(root, owner)
  return owner
}

/** Only the process exit owns global teardown. Pane Back and Chat switches do not. */
export function closeTaskTerminalHosts(): Promise<void> {
  return closing ??= Promise.allSettled([...owners.values()].map(owner => owner.close())).then(() => { owners.clear() })
}
