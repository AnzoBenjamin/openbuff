import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import {
  captureWorkspaceWorkerWorktree, createWorkspaceWorkerHost, exactWorkspaceWorkerWorktree,
  openWorkspaceWorkerAuthority, openWorktreeAllocationAuthority, readWorkspaceWorkerAllocations,
  parseWorktreeValidationContract,
  readWorkspaceWorkerAllocationReceipt, readWorkspaceWorkerObservation, workspaceWorkerWorktreeMatches,
} from '@openbuff/sdk'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { getConfigDir } from './auth'
import { getAttachTarget } from './codebuff-client'
import { getSystemProcessEnv } from './env'
import { loadAgentDefinitions } from './local-agent-registry'
import { logger } from './logger'

import type {
  CoordinationPort, WorkspaceWorkerAllocationIntent, WorkspaceWorkerAuthority, WorkspaceWorkerEditReview, WorkspaceWorkerHost,
  WorkspaceWorkerLeadDispatchPort, WorkspaceWorkerObservation, WorkspaceWorkerWorktree,
} from '@openbuff/sdk'

type StateDirectory = { path: string; identity: string }
let authority: WorkspaceWorkerAuthority | undefined
let directory: StateDirectory | undefined
let closing = false
const hosts = new Map<string, { host: WorkspaceWorkerHost; reviewChats: Map<string, string> }>()
const statePath = (name: string) => resolve(getConfigDir(), 'state', name)
const unavailableWorkers = (): WorkspaceWorkerObservation => ({ freshness: 'unavailable', grants: [], workers: [] })
const keyFor = ({ cwd, dev, ino }: WorkspaceWorkerWorktree) => JSON.stringify([cwd, dev, ino])
export type ManagedWorkerControlTarget = { sessionId: string; runId?: string } | { grantId: string }

function privateDirectoryIdentity(path: string) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return undefined
  const uid = process.geteuid?.()
  if (uid === undefined || !info.isDirectory() || info.uid !== BigInt(uid) || info.mode & 0o7077n || realpathSync(path) !== path)
    throw new Error('Managed worker state is not private.')
  return `${info.dev}:${info.ino}`
}

function createPrivateDirectory(path: string): StateDirectory {
  // Don't create state through a redirected profile/ancestor. Cold reads never
  // call this helper; it is confined to explicit control/typed preview.
  if (privateDirectoryIdentity(path) === undefined) {
    let parent = dirname(path)
    while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent)
    if (realpathSync(parent) !== parent) throw new Error('Managed worker state path is not canonical.')
    mkdirSync(path, { mode: 0o700, recursive: true })
  }
  const identity = privateDirectoryIdentity(path)
  if (!identity) throw new Error('Managed worker state was not created.')
  return { path, identity }
}

function captureLocalBinding(cwd: string, leadSessionId: string, state: string) {
  let worktree: WorkspaceWorkerWorktree | undefined
  try { worktree = captureWorkspaceWorkerWorktree(cwd) } catch { /* Read unavailable. */ }
  const path = statePath(state)
  const chatId = getCurrentChatId()
  let identity: string | undefined
  const exact = () => {
    try {
      if (!worktree || closing || process.platform !== 'linux' || getAttachTarget() || path !== statePath(state) ||
          chatId !== getCurrentChatId() || getProjectRoot() !== cwd || !workspaceWorkerWorktreeMatches(worktree)) return false
      const current = privateDirectoryIdentity(path)
      if (identity !== undefined && identity !== current) return false
      identity = current
      return true
    } catch { return false }
  }
  // Pin an existing directory during capture, without creating it.
  exact()
  return { path, worktree, chatId, leadSessionId, exact }
}

export const managedWorkerAgentIds = () => [...new Set(loadAgentDefinitions().map(({ id }) => id))]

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

/** Observe an independently authenticated Lead; only a separate operator guard can dispatch. */
export function captureManagedWorkspaceWorkerAccess(cwd: string, leadSessionId: string, isCurrentOperator: () => boolean, isAuthenticatedReader: () => boolean) {
  const binding = captureLocalBinding(cwd, leadSessionId, 'workspace-workers')
  const { path, worktree, chatId } = binding
  const exact = () => binding.exact() && isAuthenticatedReader()
  const local = () => exact() && worktree && directory?.path === path && directory.identity === privateDirectoryIdentity(path)
    ? hosts.get(keyFor(worktree)) : undefined
  const read = (): WorkspaceWorkerObservation => {
    if (process.platform !== 'linux') return { ...unavailableWorkers(), freshness: 'unsupported' }
    try {
      if (!exact()) return unavailableWorkers()
      return local()?.host.observe(leadSessionId) ?? readWorkspaceWorkerObservation(path, { cwd, leadSessionId, worktree })
    } catch { return unavailableWorkers() }
  }
  const controlScope = (target?: ManagedWorkerControlTarget): { host: WorkspaceWorkerHost; authority: WorkspaceWorkerAuthority } | undefined => {
    try {
      if (!worktree || !exact() || !isCurrentOperator() || contains(worktree.cwd, path) || contains(path, worktree.cwd)) return undefined
      let entry = local()
      if (target && 'sessionId' in target) {
        return entry && authority && entry.host.canControl(leadSessionId, target.sessionId, target.runId) ? { host: entry.host, authority } : undefined
      }
      if (target && !read().grants.some(({ id }) => id === target.grantId)) return undefined
      if (!authority) {
        const opened = createPrivateDirectory(path)
        if (!exact() || !isCurrentOperator() || privateDirectoryIdentity(path) !== opened.identity) return undefined
        authority = openWorkspaceWorkerAuthority(path)
        directory = opened
      }
      if (!exact() || !isCurrentOperator() || directory?.path !== path || directory.identity !== privateDirectoryIdentity(path)) return undefined
      if (!entry) {
        const reviewChats = new Map<string, string>()
        const host = createWorkspaceWorkerHost({ authority, cwd: worktree.cwd, stateDirectory: path, agentDefinitions: loadAgentDefinitions(), logger,
          reviewEdit: (review) => requestEditApproval(review, () => {
            const expectedChat = reviewChats.get(review.leadSessionId)
            return !closing && expectedChat !== undefined && expectedChat === getCurrentChatId() && statePath('workspace-workers') === path &&
              review.cwd === worktree.cwd && workspaceWorkerWorktreeMatches(worktree) &&
              exactWorkspaceWorkerWorktree(worktree, captureWorkspaceWorkerWorktree(getProjectRoot()))
          }),
        })
        entry = { host, reviewChats }
        hosts.set(keyFor(worktree), entry)
      }
      if (target && !entry.host.list(leadSessionId).grants.some(({ id }) => id === target.grantId)) return undefined
      entry.reviewChats.set(leadSessionId, chatId)
      if (entry.reviewChats.size > 64) entry.reviewChats.delete(entry.reviewChats.keys().next().value!)
      return { host: entry.host, authority }
    } catch { return undefined }
  }
  return { read, exact, controlScope, localHost: () => { try { return local()?.host } catch { return undefined } } }
}

export function captureManagedWorkerLead(cwd: string, coordination: CoordinationPort, isCurrent: () => boolean): WorkspaceWorkerLeadDispatchPort | undefined {
  if (closing || process.platform !== 'linux' || getAttachTarget() || !coordination.durable) return undefined
  const leadSessionId = coordination.id
  // execute authenticates the exact Lead snapshot before any read or control.
  return {
    leadSessionId,
    async execute(command, signal, source) {
      const unavailable = { status: 'unavailable' }
      if (!isCurrent() || signal.aborted) return unavailable
      const authenticated = await coordination.control({ op: 'snapshot' }, signal)
      if (authenticated.status !== 'ok' || authenticated.snapshot?.id !== leadSessionId || authenticated.snapshot.role !== 'lead' ||
          !isCurrent() || signal.aborted) return unavailable
      const access = captureManagedWorkspaceWorkerAccess(cwd, leadSessionId, isCurrent, () => true)
      if (!access.exact()) return unavailable
      const observed = access.read()
      const result = (() => {
        switch (command.action) {
          case 'list': return { freshness: observed.freshness, grants: observed.grants.slice(-12).map(({ id, roster, mode, capUsdMicros, maxConcurrent, expiresAt, revokedAt, paused }) =>
            ({ id, roster, mode, capUsdMicros, maxConcurrent, expiresAt, revokedAt, paused })), workers: observed.workers.slice(-12) }
          case 'inspect': return observed.workers.find(({ sessionId }) => sessionId === command.sessionId) ?? unavailable
          case 'cancel': return { status: access.controlScope({ sessionId: command.sessionId })?.host.cancel(leadSessionId, command.sessionId) ? 'requested' : 'unavailable' }
          case 'wait': {
            const host = access.localHost()
            if (host) return host.wait(leadSessionId, command.sessionId, command.timeoutSeconds * 1000, signal)
            const row = observed.workers.find(({ sessionId }) => sessionId === command.sessionId)
            return row ? { ...row, waitStatus: row.freshness ? 'retained' : 'not-owned' } : unavailable
          }
          case 'reassign': case 'delegate': {
            const grant = observed.grants.find(({ id }) => id === command.grantId)
            const predecessor = command.action === 'reassign'
              ? observed.workers.find(({ sessionId, grantId }) => sessionId === command.sessionId && grantId === command.grantId)
              : undefined
            if (!grant || !grant.roster.includes(command.agentId) || (command.action === 'reassign' && predecessor?.phase !== 'released' && !(predecessor?.phase === 'settled' && predecessor.terminal))) return unavailable
            // An ended grant can still report an exact idempotent repeat from
            // the existing owner, but never warrants opening a writer.
            if ((grant.paused || grant.revokedAt !== undefined || grant.expiresAt <= Date.now()) && !access.localHost()) return { status: 'denied' }
            const host = access.controlScope({ grantId: command.grantId })?.host
            return host?.delegate({ leadSessionId, grantId: command.grantId, requestId: command.requestId, taskId: `managed:${command.requestId}`,
              agentId: command.agentId, budgetUsdMicros: command.budgetUsdMicros, prompt: command.prompt, source,
              ...(command.action === 'reassign' ? { replacesSessionId: command.sessionId } : {}),
            }) ?? unavailable
          }
        }
      })()
      const settled = await result
      if (signal.aborted || !isCurrent() || !access.exact()) return unavailable
      return JSON.parse(JSON.stringify(settled ?? unavailable))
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
let allocationDirectory: StateDirectory | undefined
const allocationHosts = new Map<string, WorkspaceWorkerHost>()
// Unconfirmed v1 records do not carry a Lead ID. Keep just the exact typed
// approval attribution from this owner process; it grants no checkout custody.
const allocationIntents = new Map<string, WorkspaceWorkerAllocationIntent>()
const unavailable = (reason: string) => ({ status: 'unavailable' as const, reason, alternative: 'Use a manually prepared local worktree.' })
const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`)
}

/** Local panel port only. Allocation grants do not enter the same-worktree Lead dispatch. */
export function captureManagedWorktreeOperator(cwd: string, lead: string, agentIds: readonly string[], isCurrent: () => boolean) {
  const environment = getSystemProcessEnv()
  const daemonSocket = environment.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  const validationContract = parseWorktreeValidationContract(environment.OPENBUFF_WORKTREE_VALIDATION_COMMAND)
  const binding = captureLocalBinding(cwd, lead, 'worktree-allocations')
  const { path: directory, exact: sourceIsCurrent, worktree } = binding
  const source = worktree?.cwd ?? resolve(cwd)
  const owned = () => allocationDirectory?.path === directory && allocationDirectory.identity === privateDirectoryIdentity(directory)
    ? allocationAuthority : undefined
  const scope = () => ({ cwd: source, worktree, leadSessionId: lead, localIntents: owned() ? [...allocationIntents.values()] : undefined })
  const readRows = () => {
    try { return sourceIsCurrent() ? readWorkspaceWorkerAllocations(directory, scope()) : undefined }
    catch { return undefined }
  }
  const act = <T>(perform: (service: AllocationAuthority) => T) => {
    try {
      if (!sourceIsCurrent() || !isCurrent()) return unavailable('local Linux Lead required')
      if (contains(source, directory) || contains(directory, source) || (allocationAuthority && !owned()))
        return unavailable('allocation state is outside the admitted scope')
      if (!allocationAuthority) {
        const opened = createPrivateDirectory(directory)
        if (!sourceIsCurrent() || !isCurrent() || privateDirectoryIdentity(directory) !== opened.identity) return unavailable('allocation scope changed')
        allocationAuthority = openWorktreeAllocationAuthority(directory, {
          gitExecutable: '/usr/bin/git', daemonSocket, validationContract,
        })
        allocationDirectory = opened
      }
      return perform(allocationAuthority)
    } catch { return unavailable('Git or owned allocation state could not be verified') }
  }
  const rowFor = (id: string) => readRows()?.find((row) => row.id === id)
  return {
    list() {
      const rows = readRows()
      if (!rows) return unavailable('allocation observation is unavailable')
      // Only the exact local checkout owner can contribute live progress.
      return { status: 'listed' as const, rows: rows.map((row): ManagedWorktreeRow => {
        const localWorker = row.grant && row.worker && allocationHosts.get(row.id)?.projectObservedAllocation(row.grant, row.worker)
        return localWorker?.runId === row.worker?.runId && localWorker ? { ...row, worker: localWorker } : row
      }) }
    },
    preview({ ref, agentId, capUsdMicros, ttlMinutes }: { ref: string; agentId: string; capUsdMicros: number; ttlMinutes: number }) {
      if (!/^refs\/heads\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,155}$/.test(ref) || !agentIds.includes(agentId) ||
          !Number.isSafeInteger(capUsdMicros) || capUsdMicros < 1 || capUsdMicros > 1_000_000_000_000 ||
          !Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 480)
        return unavailable('the selected ref, roster, budget, or expiry is invalid')
      return act((service) => {
        const preview = service.preview({ source: { cwd: source, ref }, worker: {
          leadSessionId: lead, roster: [agentId], capUsdMicros, expiresAt: Date.now() + ttlMinutes * 60_000,
        } })
        if (preview.status !== 'previewed') return preview
        return { ...preview, approve: () => act((current) => {
          if (current !== service) return unavailable('preview owner changed')
          const approved = preview.approve()
          if (approved.status === 'unconfirmed' && worktree) {
            allocationIntents.set(approved.allocationId, { allocationId: approved.allocationId, source: { ...preview.source }, worktree, leadSessionId: lead })
            if (allocationIntents.size > 32) allocationIntents.delete(allocationIntents.keys().next().value!)
          }
          return approved
        }) }
      })
    },
    receipt: (id: string) => {
      try {
        if (sourceIsCurrent()) return readWorkspaceWorkerAllocationReceipt(directory, scope(), id, '/usr/bin/git')
      } catch { /* Refuse a replaced state directory. */ }
      return unavailable('allocation is not in this workspace')
    },
    decide: (input: ManagedWorktreeDecision) => {
      const exact = () => {
        const ids = new Set(readRows()?.filter(({ grant, phase }) => grant && phase === 'allocated').map(({ id }) => id))
        return input.receipts.length >= 2 && input.receipts.every(({ allocationId }) => ids.has(allocationId))
      }
      return exact() ? act((service) => exact() ? service.decide(input) : unavailable('selection changed')) : unavailable('selection is outside this workspace')
    },
    landingAvailable: Boolean(daemonSocket && isAbsolute(daemonSocket) && validationContract),
    async land(input: Omit<Parameters<AllocationAuthority['land']>[0], 'socketPath' | 'leadSessionId'>) {
      if (!daemonSocket || !isAbsolute(daemonSocket)) return unavailable('native daemon socket is unavailable')
      const ids = new Set(readRows()?.filter(row => row.grant && row.phase === 'allocated').map(row => row.id))
      if (input.receipts.some(receipt => !ids.has(receipt.allocationId))) return unavailable('selection changed')
      return await act(service => service.land({ ...input, socketPath: daemonSocket, leadSessionId: lead }))
    },
    cleanup: (input: ManagedWorktreeSelection) => {
      const exact = () => {
        const row = rowFor(input.allocationId)
        return row?.phase === 'allocated' && !!row.grant
      }
      return exact() ? act((service) => exact() ? service.cleanup(input) : unavailable('allocation scope changed')) : unavailable('allocation is not in this workspace')
    },
    delegate({ allocationId, grantId, agentId, budgetUsdMicros, prompt, label }: {
      allocationId: string; grantId: string; agentId: string; budgetUsdMicros: number; prompt: string; label?: string
    }) {
      const canDelegate = (row: ManagedWorktreeRow | undefined) => row?.grant?.id === grantId &&
        !row.grant.paused && row.grant.revokedAt === undefined && row.grant.expiresAt > Date.now() &&
        agentIds.includes(agentId) && row.grant.roster.includes(agentId)
      if (!canDelegate(rowFor(allocationId))) return unavailable('the isolated grant is not active for this Lead')
      return act((service) => {
        const row = rowFor(allocationId)
        if (!row || !canDelegate(row)) return unavailable('the isolated grant is no longer active for this Lead')
        let host = allocationHosts.get(allocationId)
        if (!host) {
          const opened = service.openWorker(allocationId, { agentDefinitions: loadAgentDefinitions(), logger,
            reviewEdit: (review) => requestEditApproval(review, () => review.cwd === row.cwd && review.leadSessionId === lead && sourceIsCurrent()),
          })
          if (opened.status !== 'opened') return opened
          host = opened.host
          allocationHosts.set(allocationId, host)
        }
        const requestId = crypto.randomUUID()
        return host.delegate({ grantId, leadSessionId: lead, requestId, taskId: `isolated:${requestId}`, agentId, budgetUsdMicros, prompt, label })
      })
    },
    cancel: (allocationId: string, sessionId: string) => {
      const host = allocationHosts.get(allocationId)
      const row = rowFor(allocationId)
      if (!sourceIsCurrent() || !isCurrent()) return unavailable('local Linux Lead required')
      const requested = row?.worker?.sessionId === sessionId &&
        host?.canControl(lead, sessionId, row.worker.runId) && host.cancel(lead, sessionId)
      return { status: requested ? 'requested' as const : 'refused' as const }
    },
  }
}

export async function closeLocalWorkspaceWorkers() {
  closing = true
  await Promise.allSettled([...hosts.values()].map(({ host }) => host.close()).concat(allocationAuthority?.close() ?? []))
  allocationHosts.clear()
  allocationIntents.clear()
  hosts.clear()
  authority?.close()
  authority = undefined
  allocationAuthority = undefined
}
