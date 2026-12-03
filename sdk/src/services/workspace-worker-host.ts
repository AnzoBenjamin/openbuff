import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod/v4'

import { captureAmbientHostInputs } from '../host-config'
import { run } from '../run'
import { createRunSteering, sendGuardedRunSteering } from '../run-steering'
import { captureWorkspaceWorkerWorktree, workspaceWorkerWorktreeMatches } from './workspace-worker-authority'
import { safeWorkspaceWorkerReservation, scopeWorkspaceWorkerAuthority, workerLeadSourceSchema, workspaceWorkerPublisher } from './workspace-worker-observation'
import { createWorkspaceWorkerProgress, safeWorkspaceWorkerLabel, workerReadTools, workerRunReceipt, workerTerminationSchema, workerWriteTools, workspaceWorkerRootActorId } from './workspace-worker-progress'
import { managedWorkspaceWorker } from './workspace-worker-run-policy'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { HostConfigurationInputs } from '../host-config'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { RunState } from '../run-state'
import type { WorkspaceWorkerAuthority, WorkspaceWorkerGrant, WorkspaceWorkerRequest, WorkspaceWorkerReservation, WorkspaceWorkerLaunchResult } from './workspace-worker-authority'
import type { WorkspaceWorkerView } from './workspace-worker-observation'
import type { RepositoryChildHandle } from './repository-child-custody'
import type { WorkspaceWorkerEditReview, WorkspaceWorkerLeadSource } from './workspace-worker-run-policy'
const text = z.string().min(1).max(4096).refine((value) => !!value.trim())
const hash = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
const relativeWithin = (root: string, target: string) => {
  const name = relative(root, target)
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`) ? name : undefined
}
function isIsolatedPath(cwd: string, path: string) {
  const name = relativeWithin(cwd, path)
  return name !== undefined && !name.split(sep).some((part) => part.toLowerCase() === '.git')
}
function isolatedEntryAllowed(cwd: string, path: string, allowMissing: boolean) {
  if (!isIsolatedPath(cwd, path)) return false
  const entry = lstatSync(path, { throwIfNoEntry: false })
  // Canonical containment alone does not detect a cross-worktree hard link.
  return entry ? entry.isDirectory() || (entry.isFile() && entry.nlink === 1) : allowMissing
}
export type WorkspaceWorkerHostOptions = {
  authority: WorkspaceWorkerAuthority
  cwd: string
  stateDirectory: string
  agentDefinitions: readonly AgentDefinition[]
  hostConfiguration?: HostConfigurationInputs
  logger?: Logger
  reviewEdit?: (request: WorkspaceWorkerEditReview) => Promise<boolean>
  /** Optional wall-clock limit for each worker run. */
  runTimeoutMs?: number
}
export type WorkspaceWorkerDelegation = Omit<WorkspaceWorkerRequest, 'taskBasis'> & {
  prompt: string
  /** Display-only metadata. Never inferred from the prompt or used as request identity. */
  label?: string
  source?: WorkspaceWorkerLeadSource
}
type WorkerEntry = {
  reservation: WorkspaceWorkerReservation
  controller: AbortController
  steering: ReturnType<typeof createRunSteering>
  owns(): boolean
  progress: ReturnType<typeof createWorkspaceWorkerProgress>
  completion: Promise<void>
  waiters: Set<() => void>
}
type WaitStatus = 'joined' | 'timeout' | 'aborted' | 'retained' | 'not-owned'
export type WorkspaceWorkerWait = WorkspaceWorkerView & { waitStatus: WaitStatus }

/** Owns local execution. Neither a relay message nor a linked Assign reaches this host. */
export function createWorkspaceWorkerHost(options: WorkspaceWorkerHostOptions) {
  return createHost(options, run)
}

type WorktreeBinding = Readonly<{
  grantId: string
  ownsWorktree(): boolean
  admit?(job: WorkspaceWorkerReservation, cancel: () => void): Promise<RepositoryChildHandle>
}>

/** Internal: the operator allocation service supplies custody, not a worker request. */
export function createWorktreeBoundWorkerHost(options: WorkspaceWorkerHostOptions, binding: WorktreeBinding, executeRun: typeof run = run) {
  return createHost(options, executeRun, binding)
}

function createHost(options: WorkspaceWorkerHostOptions, executeRun: typeof run, binding?: WorktreeBinding) {
  const worktree = captureWorkspaceWorkerWorktree(options.cwd)
  const { cwd } = worktree
  const { authority } = options
  const publisher = workspaceWorkerPublisher(authority)
  const hostOwner = {}
  const ownsWorktree = () => workspaceWorkerWorktreeMatches(worktree) && (!binding || binding.ownsWorktree())
  const roster = new Map(options.agentDefinitions.map(({ id, displayName, model }) => [id, { id, displayName, model }]))
  const host = structuredClone(options.hostConfiguration ?? captureAmbientHostInputs({ cwd, projectRoot: cwd, projectTrust: 'untrusted' as const }))
  const hostConfiguration: HostConfigurationInputs = {
    ...host, invocationCwd: cwd, projectRoot: cwd,
    trust: { ancestorConfig: false, projectReadableRoots: false, projectConfig: 'untrusted' },
  }
  const credentials = Object.entries(hostConfiguration.environment).flatMap(([key, value]) =>
    value && /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD)(?:$|_)/i.test(key) ? [value] : [])
  const live = new Map<string, WorkerEntry>()
  let closed = false
  const snapshots = (leadSessionId: string) => {
    if (!workspaceWorkerWorktreeMatches(worktree)) return { grants: [], reservations: [] }
    const { grants, reservations } = scopeWorkspaceWorkerAuthority(authority.snapshot(), worktree, leadSessionId, binding?.grantId)
    return { grants, reservations: reservations.map(safeWorkspaceWorkerReservation) }
  }
  const observe = (leadSessionId: string) => publisher.observe(worktree, leadSessionId, binding?.grantId, hostOwner)
  const inspect = (leadSessionId: string, sessionId: string) => observe(leadSessionId).workers.find((row) => row.sessionId === sessionId)
  const liveOwner = (leadSessionId: string, sessionId: string) => {
    const owner = live.get(sessionId)
    return owner?.reservation.leadSessionId === leadSessionId && owner.owns() ? owner : undefined
  }
  const delegate = (input: WorkspaceWorkerDelegation) => {
    if (closed || !ownsWorktree() || !text.safeParse(input.prompt).success || !roster.has(input.agentId)) return { status: 'denied' as const }
    const grant = snapshots(input.leadSessionId).grants.find(({ id }) => id === input.grantId)
    if (!grant || (grant.mode === 'write' && !options.reviewEdit)) return { status: 'denied' as const }
    const { prompt, label: inputLabel, source: inputSource, ...rest } = input
    const label = safeWorkspaceWorkerLabel(inputLabel, credentials)
    const source = workerLeadSourceSchema.safeParse(inputSource)
    const result = authority.reserve({ ...rest, taskBasis: hash(prompt) })
    if (result.status === 'existing') return { ...result, reservation: safeWorkspaceWorkerReservation(result.reservation) }
    if (result.status !== 'reserved') return result
    const target = { reservationId: result.reservation.sessionId, leadSessionId: result.reservation.leadSessionId }
    let admitted: WorkspaceWorkerLaunchResult | undefined
    try { admitted = authority.admitLaunch(target) } catch { /* Prove the reservation is still unused before releasing it. */ }
    if (admitted?.status !== 'admitted') {
      try { if (authority.releaseReservation(target)) return { status: 'denied' as const } } catch { /* Hold the slot. */ }
      return { status: 'unconfirmed' as const }
    }
    const reservation = admitted.reservation
    const { sessionId, runId, agentId } = reservation
    const claim = { reservationId: sessionId, runId, proof: admitted.proof }
    const controller = new AbortController()
    const steering = createRunSteering()
    const owns = () => { try { return !controller.signal.aborted && ownsWorktree() && authority.ownsLaunch(claim) } catch { return false } }
    const canWrite = admitted.grant.mode === 'write'
    const tools = [...canWrite ? workerWriteTools : workerReadTools]
    const allowedTools = new Set<string>(tools)
    const progress = createWorkspaceWorkerProgress(runId, allowedTools, publisher.schedule)
    const worker: AgentDefinition = {
      ...roster.get(agentId)!, spawnableAgents: [], toolNames: tools,
      systemPrompt: 'Carry out the supplied workspace task. You cannot spawn other agents, use a shell, or change run authority.',
      ...(!canWrite && { programmaticConfig: { strictProjectReads: true } }),
    }
    const entry: WorkerEntry = { reservation, controller, steering, owns, progress, completion: Promise.resolve(), waiters: new Set() }
    publisher.register(hostOwner, {
      grantId: reservation.grantId, leadSessionId: reservation.leadSessionId, taskId: reservation.taskId, requestId: reservation.requestId,
      sessionId, runId, agentId, worktree: admitted.grant.worktree,
      ...(label && { label }), ...(source.success && { source: source.data }),
    }, progress, admitted.grant, reservation)
    const execute = async () => {
      let dispatched = false
      let confirmed = false
      let daemonChild: RepositoryChildHandle | undefined
      let termination: z.infer<typeof workerTerminationSchema> | undefined
      let taskAcceptance: 'accepted' | 'rejected' | 'unknown' | undefined
      try {
        if (!owns()) {
          confirmed = authority.releaseUndispatchedLaunch(claim)
          return
        }
        if (binding?.admit) {
          daemonChild = await binding.admit(reservation, () => controller.abort())
          if (!owns()) {
            confirmed = authority.releaseUndispatchedLaunch(claim)
            return
          }
        }
        dispatched = true
        progress.start()
        const result: RunState = await executeRun({
          apiKey: '', fingerprintId: `workspace-worker-${sessionId}`,
          agent: worker, agentDefinitions: [worker], prompt, cwd, hostConfiguration,
          projectContextMode: 'paths', projectFiles: {}, repositoryIntelligence: false,
          harnessStateDir: options.stateDirectory, approvalMode: 'strict', inheritEnv: false,
          signal: controller.signal, steering, agentCoordination: false, workspaceSessionId: sessionId,
          logger: options.logger, runTimeoutMs: options.runTimeoutMs, maxAgentSteps: 24,
          spending: { mode: 'strict-capped', currency: 'USD', capCents: reservation.budgetUsdMicros / 10_000 },
          // read_files resolves its own path aliases and uses fileFilter, not
          // the mutation authority's filesystemPolicy.
          ...(binding && { fileFilter(alias: string) {
            try {
              const target = resolve(cwd, alias)
              if (owns() && isIsolatedPath(cwd, target)) {
                // Missing aliases may be case-folded policy keys or proposed creates.
                const entry = lstatSync(target, { throwIfNoEntry: false })
                if (!entry || isolatedEntryAllowed(cwd, realpathSync(target), false)) return { status: 'allow' as const }
              }
            } catch { /* Uncertain aliases are blocked. */ }
            return { status: 'blocked' as const }
          } }),
          filesystemPolicy: {
            name: 'managed-worktree', evaluate(context) {
              const name = relativeWithin(cwd, context.canonicalPath)
              let allowed = owns() && name !== undefined && relativeWithin(cwd, context.canonicalParentPath) !== undefined &&
                (context.operation === 'read' || (canWrite && name !== '' && !/^(?:\.git|\.agents|\.openbuff|openbuff\.d|openbuff\.json)(?:\/|$)/.test(name)))
              if (allowed && binding) {
                try { allowed = isolatedEntryAllowed(cwd, context.canonicalPath, context.operation === 'create') }
                catch { allowed = false }
              }
              return { allowed, code: 'worker_filesystem_denied', redactPath: !allowed }
            },
          },
          // This callback belongs to exactly one pinned root. No raw stream is
          // captured, so split provider chunks cannot leak via the projection.
          handleEvent(event) {
            if (live.get(sessionId) === entry && !controller.signal.aborted) progress.event(event)
          },
          [managedWorkspaceWorker]: {
            runId, owns, allowedTools,
            ...(canWrite && options.reviewEdit && { async reviewEdit(actionId: string, changes: unknown, signal: AbortSignal) {
              if (live.get(sessionId) !== entry || signal.aborted || !owns()) return false
              const activity = progress.openApproval()
              try {
                const allowed = await options.reviewEdit!({ sessionId, leadSessionId: reservation.leadSessionId, runId, actionId, cwd, changes, signal })
                const exact = live.get(sessionId) === entry && !signal.aborted && owns()
                if (activity !== undefined) progress.answerApproval(activity, exact ? (allowed === true ? 'allowed' : 'denied') : 'interrupted')
                return exact && allowed === true
              } catch {
                if (activity !== undefined) progress.answerApproval(activity, 'interrupted')
                return false
              }
            } }),
          },
        })
        const outcome = workerTerminationSchema.safeParse(result.runOutcome?.termination)
        termination = outcome.success ? outcome.data : undefined
        const acceptance = result.taskAcceptance?.status
        taskAcceptance = acceptance === 'accepted' || acceptance === 'rejected' ? acceptance : 'unknown'
        const joined = termination !== undefined && termination !== 'cleanup_failure' &&
          !result.executionCleanup?.some(({ status, satisfiesSelectedTier }) => status !== 'complete' || !satisfiesSelectedTier)
        if (joined && termination) confirmed = authority.recordCleanup({ ...claim, cleanup: 'confirmed', terminal: workerRunReceipt(termination) })
      } catch {
        if (!dispatched) {
          try { confirmed = authority.releaseUndispatchedLaunch(claim) } catch { /* Retain the original reservation. */ }
        }
      } finally {
        if (daemonChild) {
          await daemonChild.settle({ status: termination ?? (dispatched ? 'unknown' : 'undispatched'),
            taskAcceptance, lane: binding?.grantId }, confirmed).catch(() => {})
        }
        if (!confirmed) {
          try { authority.recordCleanup({ ...claim, cleanup: 'unconfirmed' }) } catch { /* The occupied slot stays fenced. */ }
        }
        progress.settle({ dispatched, confirmed, termination, taskAcceptance })
        live.delete(sessionId)
        for (const waiter of entry.waiters) waiter()
        entry.waiters.clear()
      }
    }
    live.set(sessionId, entry)
    entry.completion = Promise.resolve().then(execute)
    return { status: 'started' as const, dispatch: 'scheduled' as const, reservation: safeWorkspaceWorkerReservation(reservation) }
  }
  return {
    agentIds: Object.freeze([...roster.keys()]),
    delegate,
    list: snapshots,
    observe,
    inspect,
    /** Internal CLI: reuse the exact, freshly verified read-side allocation row. Never used for dispatch. */
    projectObservedAllocation(grant: WorkspaceWorkerGrant, row: WorkspaceWorkerReservation) {
      return binding?.grantId === grant.id ? publisher.projectAllocation(worktree, grant, row, hostOwner) : undefined
    },
    canControl(leadSessionId: string, sessionId: string, runId?: string) {
      const owner = liveOwner(leadSessionId, sessionId)
      return !!owner && (runId === undefined || runId === owner.reservation.runId)
    },
    cancel(leadSessionId: string, sessionId: string) {
      const owner = liveOwner(leadSessionId, sessionId)
      if (!owner) return false
      owner.progress.stop()
      owner.controller.abort()
      return true
    },
    steer(leadSessionId: string, sessionId: string, message: string) {
      const owner = liveOwner(leadSessionId, sessionId)
      if (!owner) return { status: 'rejected' as const, reason: 'unavailable' as const }
      const receipt = sendGuardedRunSteering(owner.steering, message, workspaceWorkerRootActorId, owner.owns)
      if (receipt.status === 'queued') {
        const id = owner.progress.queueGuidance()
        void receipt.settled.then((result) => owner.progress.answerGuidance(id, result === 'applied'))
      }
      return receipt
    },
    /** A park result is not itself a terminal receipt, and never creates an owner. */
    async wait(leadSessionId: string, sessionId: string, waitMs: number, signal?: AbortSignal): Promise<WorkspaceWorkerWait | undefined> {
      const owner = live.get(sessionId)
      const exact = owner?.reservation.leadSessionId === leadSessionId && workspaceWorkerWorktreeMatches(worktree)
      let waitStatus: WaitStatus | undefined
      if (signal?.aborted) waitStatus = 'aborted'
      else if (exact && owner) {
        if (owner.waiters.size >= 64) waitStatus = 'not-owned'
        else waitStatus = await new Promise<WaitStatus>((resolve) => {
          const finish = (status: WaitStatus) => {
            clearTimeout(timeout)
            owner.waiters.delete(onJoin)
            signal?.removeEventListener('abort', onAbort)
            resolve(status)
          }
          const onJoin = () => finish('joined')
          const onAbort = () => finish('aborted')
          const timeout = setTimeout(() => finish('timeout'), Math.max(1, Math.min(30_000, Number.isFinite(waitMs) ? waitMs : 1)))
          owner.waiters.add(onJoin)
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      const row = inspect(leadSessionId, sessionId)
      if (!row) return undefined
      const joined = (row.execution === 'joined' || row.execution === 'never-dispatched') && publisher.ownsRecord(hostOwner, sessionId)
      return { ...row, waitStatus: waitStatus ?? (joined ? 'joined' : row.freshness ? 'retained' : 'not-owned') }
    },
    subscribe: publisher.subscribe,
    async close() {
      closed = true
      for (const owner of live.values()) {
        if (!owner.controller.signal.aborted) owner.progress.stop()
        owner.controller.abort()
      }
      await Promise.allSettled([...live.values()].map(({ completion }) => completion))
      publisher.flush()
    },
  }
}

export type WorkspaceWorkerHost = ReturnType<typeof createWorkspaceWorkerHost>
export type { WorkspaceWorkerView } from './workspace-worker-observation'
export type { WorkspaceWorkerEditReview } from './workspace-worker-run-policy'
