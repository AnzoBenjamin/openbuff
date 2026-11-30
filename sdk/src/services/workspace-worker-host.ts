import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { z } from 'zod/v4'

import { captureAmbientHostInputs } from '../host-config'
import { run } from '../run'
import { createRunSteering, sendGuardedRunSteering } from '../run-steering'
import { redactWireErrorText } from '../serve/event-bridge'
import { managedWorkspaceWorker } from './workspace-worker-run-policy'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { HostConfigurationInputs } from '../host-config'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { RunState } from '../run-state'
import type { WorkspaceWorkerAuthority, WorkspaceWorkerRequest, WorkspaceWorkerReservation, WorkspaceWorkerTerminal } from './workspace-worker-authority'
import type { WorkspaceWorkerEditReview } from './workspace-worker-run-policy'

const MAX_OUTPUT = 16 * 1024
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
const readTools = ['read_files', 'list_directory', 'glob', 'end_turn', 'task_completed']
export type WorkspaceWorkerView = WorkspaceWorkerReservation & {
  live: boolean
  stopping: boolean
  output?: string
}
export type WorkspaceWorkerHostOptions = {
  authority: WorkspaceWorkerAuthority
  cwd: string
  stateDirectory: string
  agentDefinitions: readonly AgentDefinition[]
  hostConfiguration?: HostConfigurationInputs
  logger?: Logger
  reviewEdit?: (request: WorkspaceWorkerEditReview) => Promise<boolean>
  runTimeoutMs?: number
}
type WorkerRequest = Omit<WorkspaceWorkerRequest, 'taskBasis'> & { prompt: string }
type WorkerEntry = {
  reservation: WorkspaceWorkerReservation
  controller: AbortController
  steering: ReturnType<typeof createRunSteering>
  owns(): boolean
  output: string
  completion: Promise<void>
}
function terminal(state: RunState, output: string, credentials: string[]): WorkspaceWorkerTerminal {
  const status = state.runOutcome?.termination
  const outcome = status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled'
    : status === 'budget_exhausted' || status === 'step_exhausted' || status === 'deadline_exhausted' ? 'partial' : 'failed'
  const message = outcome === 'completed' && output.trim()
    ? output : state.runOutcome?.cause?.message ?? `Worker ${outcome}${status ? ` (${status})` : ''}.`
  return { outcome, summary: redactWireErrorText(message, credentials).trim().slice(0, 1024) }
}

/** Owns local execution. Neither a relay message nor a linked Assign reaches this host. */
export function createWorkspaceWorkerHost(options: WorkspaceWorkerHostOptions) {
  return createHost(options, run)
}

type WorktreeBinding = Readonly<{ grantId: string; ownsWorktree(): boolean }>

/** Internal: the operator allocation service supplies custody, not a worker request. */
export function createWorktreeBoundWorkerHost(options: WorkspaceWorkerHostOptions, binding: WorktreeBinding, executeRun: typeof run = run) {
  return createHost(options, executeRun, binding)
}

function createHost(options: WorkspaceWorkerHostOptions, executeRun: typeof run, binding?: WorktreeBinding) {
  const cwd = realpathSync(options.cwd)
  const authority = options.authority
  const ownsWorktree = () => !binding || binding.ownsWorktree()
  const roster = new Map(options.agentDefinitions.map(({ id, displayName, model }) => [id, { id, displayName, model }]))
  const host = structuredClone(options.hostConfiguration ?? captureAmbientHostInputs({ cwd, projectRoot: cwd, projectTrust: 'untrusted' as const }))
  const hostConfiguration: HostConfigurationInputs = {
    ...host, invocationCwd: cwd, projectRoot: cwd,
    trust: { ancestorConfig: false, projectReadableRoots: false, projectConfig: 'untrusted' },
  }
  const credentials = Object.entries(hostConfiguration.environment).flatMap(([key, value]) =>
    value && /(?:^|_)(?:KEY|SECRET|TOKEN|PASSWORD)(?:$|_)/i.test(key) ? [value] : [])
  const live = new Map<string, WorkerEntry>()
  const observers = new Set<() => void>()
  let closed = false
  const notify = () => { for (const observer of observers) { try { observer() } catch { /* An observer is not an owner. */ } } }
  const inScope = (grant: { id: string; worktree: { cwd: string } }) =>
    grant.worktree.cwd === cwd && (!binding || grant.id === binding.grantId)
  const snapshots = (leadSessionId: string) => {
    const state = authority.snapshot()
    const grants = state.grants.filter((grant) => inScope(grant) && grant.leadSessionId === leadSessionId)
    return { grants, reservations: state.reservations.filter((row) => grants.some(({ id }) => id === row.grantId)) }
  }
  const inspect = (leadSessionId: string, sessionId: string): WorkspaceWorkerView | undefined => {
    const row = snapshots(leadSessionId).reservations.find((item) => item.sessionId === sessionId)
    if (!row) return undefined
    const owner = live.get(sessionId)
    return { ...row, live: !!owner, stopping: owner?.controller.signal.aborted === true, ...(owner?.output ? { output: redactWireErrorText(owner.output, credentials) } : {}) }
  }
  const delegate = (input: WorkerRequest) => {
    if (closed || !ownsWorktree() || !text.safeParse(input.prompt).success || !roster.has(input.agentId)) return { status: 'denied' as const }
    const grant = snapshots(input.leadSessionId).grants.find(({ id }) => id === input.grantId)
    if (!grant || (grant.mode === 'write' && !options.reviewEdit)) return { status: 'denied' as const }
    const { prompt, ...rest } = input
    const result = authority.reserve({ ...rest, taskBasis: hash(prompt) })
    if (result.status !== 'reserved') return result
    const reservation = result.reservation
    const admitted = authority.admitLaunch({ reservationId: reservation.sessionId, leadSessionId: reservation.leadSessionId })
    if (admitted.status !== 'admitted') return { status: 'denied' as const }
    const { sessionId, runId, agentId } = reservation
    const claim = { reservationId: sessionId, runId, proof: admitted.proof }
    const controller = new AbortController()
    const steering = createRunSteering()
    const owns = () => { try { return !controller.signal.aborted && ownsWorktree() && authority.ownsLaunch(claim) } catch { return false } }
    const canWrite = admitted.grant.mode === 'write'
    const tools = canWrite ? ['read_files', 'end_turn', 'task_completed', 'edit_transaction'] : readTools
    const worker: AgentDefinition = {
      ...roster.get(agentId)!, spawnableAgents: [], toolNames: tools,
      systemPrompt: 'Carry out the supplied workspace task. You cannot spawn other agents, use a shell, or change run authority.',
      ...(!canWrite && { programmaticConfig: { strictProjectReads: true } }),
    }
    const entry: WorkerEntry = { reservation, controller, steering, owns, output: '', completion: Promise.resolve() }
    const execute = async () => {
      try {
        if (controller.signal.aborted) {
          authority.recordCleanup({ ...claim, cleanup: 'confirmed', terminal: { outcome: 'cancelled', summary: 'Cancelled before dispatch.' } })
          return
        }
        if (!owns()) throw new Error('Workspace reservation is no longer owned.')
        const result = await executeRun({
          apiKey: '', fingerprintId: `workspace-worker-${sessionId}`,
          agent: worker, agentDefinitions: [worker], prompt, cwd, hostConfiguration,
          projectContextMode: 'paths', projectFiles: {}, repositoryIntelligence: false,
          harnessStateDir: options.stateDirectory, approvalMode: 'strict', inheritEnv: false,
          signal: controller.signal, steering, agentCoordination: false, workspaceSessionId: sessionId,
          logger: options.logger, runTimeoutMs: options.runTimeoutMs ?? 120_000, maxAgentSteps: 24,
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
          handleStreamChunk(chunk) {
            if (typeof chunk !== 'string' || !owns()) return
            entry.output = (entry.output + chunk).slice(-MAX_OUTPUT)
            notify()
          },
          [managedWorkspaceWorker]: {
            runId, owns, allowedTools: new Set(tools),
            ...(canWrite && options.reviewEdit && { reviewEdit: (actionId: string, changes: unknown, signal: AbortSignal) =>
              options.reviewEdit!({ sessionId, runId, actionId, cwd, changes, signal }) }),
          },
        })
        const settled = result.runOutcome?.termination !== 'cleanup_failure'
        authority.recordCleanup({ ...claim, cleanup: settled ? 'confirmed' : 'unconfirmed',
          ...(settled && { terminal: terminal(result, entry.output, credentials) }) })
      } catch {
        try { authority.recordCleanup({ ...claim, cleanup: 'unconfirmed' }) } catch { /* The durable slot stays occupied. */ }
      } finally {
        live.delete(sessionId)
        notify()
      }
    }
    live.set(sessionId, entry)
    entry.completion = Promise.resolve().then(execute)
    notify()
    return { status: 'started' as const, reservation: admitted.reservation }
  }
  return {
    agentIds: Object.freeze([...roster.keys()]),
    delegate,
    list: snapshots,
    inspect,
    cancel(leadSessionId: string, sessionId: string) {
      const owner = live.get(sessionId)
      if (!owner || owner.reservation.leadSessionId !== leadSessionId || !owner.owns()) return false
      owner.controller.abort()
      notify()
      return true
    },
    steer(leadSessionId: string, sessionId: string, message: string) {
      const owner = live.get(sessionId)
      if (!owner || owner.reservation.leadSessionId !== leadSessionId || !owner.owns())
        return { status: 'rejected' as const, reason: 'unavailable' as const }
      return sendGuardedRunSteering(owner.steering, message, undefined, owner.owns)
    },
    /** Park only on this exact admitted worker. No polling or delivery on ordinary mail. */
    async wait(leadSessionId: string, sessionId: string, waitMs: number, signal?: AbortSignal) {
      const owner = live.get(sessionId)
      if (!owner || owner.reservation.leadSessionId !== leadSessionId || signal?.aborted)
        return inspect(leadSessionId, sessionId)
      await new Promise<void>((resolve) => {
        const done = () => { clearTimeout(timeout); signal?.removeEventListener('abort', done); resolve() }
        const timeout = setTimeout(done, Math.max(1, Math.min(30_000, Number.isFinite(waitMs) ? waitMs : 1)))
        signal?.addEventListener('abort', done, { once: true })
        void owner.completion.then(done, done)
      })
      return inspect(leadSessionId, sessionId)
    },
    subscribe(observer: () => void) { observers.add(observer); return () => { observers.delete(observer) } },
    async close() {
      closed = true
      for (const owner of live.values()) owner.controller.abort()
      await Promise.allSettled([...live.values()].map(({ completion }) => completion))
    },
  }
}

export type WorkspaceWorkerHost = ReturnType<typeof createWorkspaceWorkerHost>
export type { WorkspaceWorkerEditReview } from './workspace-worker-run-policy'
