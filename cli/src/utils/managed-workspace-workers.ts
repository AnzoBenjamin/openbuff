import { mkdirSync, existsSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'

import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { createWorkspaceWorkerHost, openWorkspaceWorkerAuthority } from '@openbuff/sdk'

import { getProjectRoot } from '../project-files'
import { getConfigDir } from './auth'
import { getAttachTarget } from './codebuff-client'
import { loadAgentDefinitions } from './local-agent-registry'
import { logger } from './logger'

import type { CoordinationPort, ManagedWorkerLeadPort, WorkspaceWorkerAuthority, WorkspaceWorkerHost, WorkspaceWorkerEditReview } from '@openbuff/sdk'

let authority: WorkspaceWorkerAuthority | undefined
let directory: string | undefined
let closing = false
const hosts = new Map<string, WorkspaceWorkerHost>()

async function reviewEdit(review: WorkspaceWorkerEditReview) {
  const exact = () => !review.signal.aborted && !getAttachTarget() && getProjectRoot() === review.cwd
  if (!exact() || AskUserBridge.getPendingRequest()) return false
  const changes = JSON.stringify(review.changes, null, 2)
  if (changes.length > 16_384) return false
  const answer = await AskUserBridge.request(`worker:${review.runId}:${review.actionId}`, [{
    header: 'Worker edit', question: `Allow the exact edit for worker ${review.sessionId}? Open the inspection view to review the full batch.`,
    inspectionText: changes, multiSelect: false,
    options: [{ label: 'Allow once' }, { label: 'Deny' }],
  }], review.signal, {
    action: 'Managed worker edit', target: `${review.cwd} · ${review.sessionId}`,
    reason: 'An exact worker-scoped approval is required. This does not authorize any future edit.', risk: 'high',
  }) as { answers?: Array<{ selectedOption?: string }> }
  return exact() && answer.answers?.[0]?.selectedOption === 'Allow once'
}

/** Open only when an operator enters the Lead panel or a prior grant ledger exists. */
export function getLocalWorkspaceWorkerHost(cwd: string, operatorOpen = false) {
  if (closing || process.platform !== 'linux' || getAttachTarget()) return undefined
  try {
    const root = realpathSync(cwd)
    const existing = hosts.get(root)
    if (existing && authority) return { host: existing, authority }
    const privateDirectory = resolve(getConfigDir(), 'state', 'workspace-workers')
    if (directory && directory !== privateDirectory) return undefined
    if (!operatorOpen && !authority && !existsSync(resolve(privateDirectory, 'workspace-workers.json'))) return undefined
    if (!authority) {
      mkdirSync(privateDirectory, { mode: 0o700, recursive: true })
      authority = openWorkspaceWorkerAuthority(privateDirectory)
      directory = privateDirectory
    }
    const host = createWorkspaceWorkerHost({ authority, cwd: root, stateDirectory: privateDirectory,
      agentDefinitions: loadAgentDefinitions(), logger, reviewEdit })
    hosts.set(root, host)
    return { host, authority }
  } catch {
    // A foreign writer, unsafe profile, or unsupported host is not a fallback.
    return undefined
  }
}

export function captureManagedWorkerLead(cwd: string, coordination: CoordinationPort, isCurrent: () => boolean): ManagedWorkerLeadPort | undefined {
  const scope = getLocalWorkspaceWorkerHost(cwd)
  if (!scope?.host.list(coordination.id).grants.length) return undefined
  const { host } = scope
  const leadSessionId = coordination.id
  return {
    leadSessionId,
    async execute(command, signal) {
      if (!isCurrent() || signal.aborted) return { status: 'unavailable' }
      const result = (() => {
        switch (command.action) {
          case 'list': {
            const { grants, reservations } = host.list(leadSessionId)
            return { grants: grants.slice(-12).map(({ id, roster, mode, capUsdMicros, maxConcurrent, expiresAt, revokedAt, paused }) =>
              ({ id, roster, mode, capUsdMicros, maxConcurrent, expiresAt, revokedAt, paused })), workers: reservations.slice(-12) }
          }
          case 'inspect': return host.inspect(leadSessionId, command.sessionId) ?? { status: 'unavailable' }
          case 'cancel': return { status: host.cancel(leadSessionId, command.sessionId) ? 'requested' : 'unavailable' }
          case 'wait': return host.wait(leadSessionId, command.sessionId, command.timeoutSeconds * 1000, signal)
          case 'reassign': case 'delegate': return host.delegate({
            leadSessionId, grantId: command.grantId, requestId: command.requestId, taskId: `managed:${command.requestId}`,
            agentId: command.agentId, budgetUsdMicros: command.budgetUsdMicros, prompt: command.prompt,
            ...(command.action === 'reassign' ? { replacesSessionId: command.sessionId } : {}),
          })
        }
      })()
      return JSON.parse(JSON.stringify((await result) ?? { status: 'unavailable' }))
    },
  }
}

export async function closeLocalWorkspaceWorkers() {
  closing = true
  await Promise.allSettled([...hosts.values()].map((host) => host.close()))
  hosts.clear()
  authority?.close()
  authority = undefined
}
