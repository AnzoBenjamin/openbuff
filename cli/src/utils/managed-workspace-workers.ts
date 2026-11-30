import { mkdirSync, existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { createWorkspaceWorkerHost, openWorkspaceWorkerAuthority, openWorktreeAllocationAuthority } from '@openbuff/sdk'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { getConfigDir } from './auth'
import { getAttachTarget } from './codebuff-client'
import { loadAgentDefinitions } from './local-agent-registry'
import { logger } from './logger'

import type { CoordinationPort, ManagedWorkerLeadPort, WorkspaceWorkerAuthority, WorkspaceWorkerHost, WorkspaceWorkerEditReview } from '@openbuff/sdk'

let authority: WorkspaceWorkerAuthority | undefined
let directory: string | undefined
let closing = false
const hosts = new Map<string, WorkspaceWorkerHost>()

function reviewEdit(review: WorkspaceWorkerEditReview) {
  return requestEditApproval(review, () => getProjectRoot() === review.cwd)
}

async function requestEditApproval(review: WorkspaceWorkerEditReview, isCurrent: () => boolean) {
  const exact = () => !review.signal.aborted && !getAttachTarget() && isCurrent()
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

type AllocationAuthority = ReturnType<typeof openWorktreeAllocationAuthority>
export type ManagedWorktreeOperator = ReturnType<typeof captureManagedWorktreeOperator>
export type ManagedWorktreeRow = ReturnType<AllocationAuthority['list']>[number]
export type ManagedWorktreeReceipt = Extract<ReturnType<AllocationAuthority['receipt']>, { status: 'observed' }>['receipt']
export type ManagedWorktreeSelection = Parameters<AllocationAuthority['cleanup']>[0]
export type ManagedWorktreeDecision = Parameters<AllocationAuthority['decide']>[0]

let allocationAuthority: AllocationAuthority | undefined
let allocationDirectory: string | undefined
const allocationHosts = new Map<string, WorkspaceWorkerHost>()
const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason, alternative: 'Use a manually prepared local worktree.' })
const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

/** Local panel port only. Allocation grants do not enter the same-worktree Lead dispatch. */
export function captureManagedWorktreeOperator(cwd: string, lead: string, agentIds: readonly string[], isCurrent: () => boolean) {
  const source = resolve(cwd)
  const chatId = getCurrentChatId()
  const directory = resolve(getConfigDir(), 'state', 'worktree-allocations')
  const sourceIsCurrent = () => !closing && !getAttachTarget() && getCurrentChatId() === chatId &&
    getProjectRoot() === cwd && realpathSync(cwd) === source && resolve(getConfigDir(), 'state', 'worktree-allocations') === directory
  const act = <T>(perform: (service: AllocationAuthority) => T) => {
    try {
      if (process.platform !== 'linux' || !isCurrent() || !sourceIsCurrent()) return unavailable('local Linux Lead required')
      if (contains(source, directory) || contains(directory, source) || (allocationDirectory && allocationDirectory !== directory))
        return unavailable('allocation state is outside the admitted scope')
      if (!allocationAuthority) {
        // The ordinary managed-worker host has already admitted the private
        // profile. Do not create checkout state through a redirected parent.
        if (realpathSync(dirname(directory)) !== dirname(directory)) return unavailable('allocation state is not canonical')
        mkdirSync(directory, { mode: 0o700, recursive: true })
        allocationAuthority = openWorktreeAllocationAuthority(directory, { gitExecutable: '/usr/bin/git' })
        allocationDirectory = directory
      }
      return perform(allocationAuthority)
    } catch { return unavailable('Git or owned allocation state could not be verified') }
  }
  const rowFor = (service: AllocationAuthority, id: string) => service.list(source, lead).find((row) => row.id === id)
  return {
    list: () => act((service) => ({ status: 'listed' as const, rows: service.list(source, lead) })),
    preview({ ref, agentId, capUsdMicros, ttlMinutes }: { ref: string; agentId: string; capUsdMicros: number; ttlMinutes: number }) {
      return act((service) => {
        if (!agentIds.includes(agentId) || !Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 480)
          return unavailable('the selected roster or expiry is no longer available')
        const preview = service.preview({ source: { cwd: source, ref }, worker: {
          leadSessionId: lead, roster: [agentId], capUsdMicros, expiresAt: Date.now() + ttlMinutes * 60_000,
        } })
        if (preview.status !== 'previewed') return preview
        return { ...preview, approve: () => act((current) => current === service ? preview.approve() : unavailable('preview owner changed')) }
      })
    },
    receipt: (id: string) => act((service) => rowFor(service, id) ? service.receipt(id) : unavailable('allocation is not in this workspace')),
    decide: (input: ManagedWorktreeDecision) => act((service) => {
      const ids = new Set(service.list(source, lead).map(({ id }) => id))
      return input.receipts.every(({ allocationId }) => ids.has(allocationId)) ? service.decide(input) : unavailable('selection is outside this workspace')
    }),
    cleanup: (input: ManagedWorktreeSelection) => act((service) => rowFor(service, input.allocationId)
      ? service.cleanup(input) : unavailable('allocation is not in this workspace')),
    delegate({ allocationId, grantId, agentId, budgetUsdMicros, prompt }: {
      allocationId: string; grantId: string; agentId: string; budgetUsdMicros: number; prompt: string
    }) {
      return act((service) => {
        const row = rowFor(service, allocationId)
        if (row?.grant?.id !== grantId || !agentIds.includes(agentId) || !row.grant.roster.includes(agentId))
          return unavailable('the isolated grant is not active for this Lead')
        let host = allocationHosts.get(allocationId)
        if (!host) {
          const opened = service.openWorker(allocationId, { agentDefinitions: loadAgentDefinitions(), logger,
            reviewEdit: (review) => requestEditApproval(review, () => review.cwd === row.cwd && sourceIsCurrent()),
          })
          if (opened.status !== 'opened') return opened
          host = opened.host
          allocationHosts.set(allocationId, host)
        }
        const requestId = crypto.randomUUID()
        return host.delegate({ grantId, leadSessionId: lead, requestId, taskId: `isolated:${requestId}`, agentId, budgetUsdMicros, prompt })
      })
    },
    cancel: (allocationId: string, sessionId: string) => act((service) => {
      const row = rowFor(service, allocationId)
      const requested = row?.worker?.sessionId === sessionId && allocationHosts.get(allocationId)?.cancel(lead, sessionId)
      return { status: requested ? 'requested' as const : 'refused' as const }
    }),
  }
}

export async function closeLocalWorkspaceWorkers() {
  closing = true
  await Promise.allSettled([...hosts.values()].map((host) => host.close()).concat(allocationAuthority?.close() ?? []))
  allocationHosts.clear()
  hosts.clear()
  authority?.close()
  authority = undefined
  allocationAuthority = undefined
}
