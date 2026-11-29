import { resolve } from 'node:path'

import { worktreeScope, type WorkspaceAgentJobsAccess } from '@openbuff/sdk'

import { getConfigDir } from './auth'
import { openWorkspaceServiceApprovals } from './approved-workspace-services'
import {
  connectLocalWorktreeJobs,
  hasStandaloneCoordination,
} from './local-coordination-relay'
import { localRelayPaths } from './local-relay-endpoint'

/** Capture local worktree/profile authority, not model-supplied paths or commands. */
export function localAgentWorkspaceJobs(
  cwd: string,
): WorkspaceAgentJobsAccess | undefined {
  if (!hasStandaloneCoordination()) return undefined
  let scope: string
  let config: string
  try {
    scope = worktreeScope(cwd)
    config = resolve(getConfigDir())
  } catch {
    return undefined
  }
  const matches = (path: string) =>
    resolve(getConfigDir()) === config && worktreeScope(path) === scope
  return {
    connect(path, operator) {
      if (!matches(path))
        return Promise.reject(new Error('The worktree or profile changed.'))
      return connectLocalWorktreeJobs(path, operator)
    },
    approvals() {
      if (!matches(cwd)) return []
      return openWorkspaceServiceApprovals(
        localRelayPaths(config).directory,
        scope,
      )
        .list()
        .filter(({ spec }) => spec.allowAgentBorrow === true)
        .slice(0, 32)
        .map(({ spec, approvalId }) => ({ name: spec.name, approvalId }))
    },
    // CLI agents have no shared-stop grant. The existing exact-run tools and
    // explicitly confirmed operator Jobs controls keep their own authority.
  }
}
