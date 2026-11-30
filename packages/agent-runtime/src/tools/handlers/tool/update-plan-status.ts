import { createHash } from 'node:crypto'
import { posix } from 'node:path'

import { getSandboxProjectRoot } from '@codebuff/common/util/filesystem-sandbox'
import { planExecutionClaimSchema, planExecutionProofSchema } from '@codebuff/common/types/plan-execution-proof'
import { base2GateVerificationSchema } from '@codebuff/common/types/run-outcome'
import type { GateWorkspace } from '@codebuff/common/util/gate-workspace'
import {
  EVENTS_FILENAME,
  STATE_FILENAME,
  getSessionSlugForArtifact,
  isValidPlanSlug,
  nextPlanState,
  normalizePlanPath,
  parsePlanTasks,
  PLAN_TASK_STATUSES,
  PLAN_SESSION_STATUSES,
  TASK_STATUS_MARK,
  TRI_STATE_CHECKBOX_LINE_RE,
  readCurrentTaskAnnotation,
  setCurrentTaskAnnotationLines,
  validatePlanStatusPath as sharedValidatePlanStatusPath,
  type PlanEvent,
  type PlanSessionState,
  type PlanSessionStatus,
  type PlanTaskStatus,
  type UpdatablePlanArtifactName,
} from '@codebuff/common/util/plan-artifacts'
import {
  capturedPlanRoot,
  PlanMutationError,
  withPlanSessionMutation,
  type LockedPlanSession,
} from '@codebuff/common/util/plan-session-mutation'
import { jsonToolResult } from '@codebuff/common/util/messages'
import { validatePlanTransition } from '../../../util/plan-execution-state'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { AgentRuntimeDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { AgentState } from '@codebuff/common/types/session-state'

type ToolName = 'update_plan_status'

// TRI_STATE_CHECKBOX_LINE_RE is imported from @codebuff/common/util/plan-artifacts
// so the runtime handler shares the canonical tri-state regex with the CLI.
const CHECKBOX_LINE_RE = TRI_STATE_CHECKBOX_LINE_RE

const PLAN_SESSION_STATUS_SET: ReadonlySet<PlanSessionStatus> = new Set([
  ...PLAN_SESSION_STATUSES,
])

/**
 * Validate an update_plan_status path. Delegates to the centralized durable
 * plan artifact policy in @codebuff/common.
 */
export function validatePlanStatusPath(input: string): string | null {
  return sharedValidatePlanStatusPath(input)
}

type TaskUpdate = {
  taskId?: string
  task?: string
  completed?: boolean
  status?: PlanTaskStatus
  note?: string
}

type AppendEntry = {
  heading: string
  body: string
}

/** Map a tri-state `status` (or legacy `completed` boolean) to a checkbox mark. */
function resolveTaskMark(update: TaskUpdate): string | null {
  if (update.status !== undefined) {
    if (!PLAN_TASK_STATUSES.includes(update.status)) return null
    return TASK_STATUS_MARK[update.status]
  }
  if (update.completed === undefined) return null
  return update.completed ? 'x' : ' '
}

/**
 * Apply a single task update to the file's lines. Returns the new lines array
 * and a boolean indicating whether a matching line was found.
 */
export function applyTaskUpdate(
  lines: string[],
  update: TaskUpdate,
): { lines: string[]; matched: boolean } {
  const needle = update.task?.toLowerCase()
  const taskId = update.taskId?.trim().toLowerCase()
  const newMark = resolveTaskMark(update)
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(CHECKBOX_LINE_RE)
    if (!m) continue
    const [, prefix, mark, gap, rest] = m
    const normalizedRest = rest.trimStart().toLowerCase()
    const matchesId = taskId
      ? normalizedRest === taskId ||
        normalizedRest.startsWith(`${taskId} `) ||
        normalizedRest.startsWith(`${taskId}:`) ||
        normalizedRest.startsWith(`${taskId} —`)
      : false
    const matchesText = needle ? normalizedRest.includes(needle) : false
    if (!matchesId && !matchesText) continue

    const resolvedMark = newMark ?? mark
    let newRest = rest
    if (update.note && update.note.trim()) {
      const trimmedNote = update.note.trim()
      const noteSuffix = ` (${trimmedNote})`
      if (!newRest.trimEnd().endsWith(noteSuffix)) {
        newRest = `${newRest.trimEnd()}${noteSuffix}`
      }
    }
    // Only allocate a new array once we know we are about to write — on miss,
    // return the original `lines` reference so the caller can distinguish
    // "no write happened" from "wrote a new copy".
    const next = lines.slice()
    next[i] = `${prefix}${resolvedMark}${gap}${newRest}`
    return { lines: next, matched: true }
  }
  return { lines, matched: false }
}

/**
 * Gate-issued per-task validation receipts published by base2 into
 * `agentState.base2ActiveWork.planTaskGateReceipts`.
 *
 * Returns `undefined` ONLY when there is no gate-issued ledger at all — no
 * `base2ActiveWork`, or a genuinely absent `planTaskGateReceipts` — so
 * `validatePlanTransition` keeps its legacy "any non-empty receiptIds" rule for
 * non-base2 agents and for a base2 run with the validation gate disabled. A
 * PRESENT ledger (including an empty one) turns verification on, so the
 * absent-vs-present distinction is load-bearing and must not be collapsed to
 * `[]` — nor, in the other direction, may a malformed ledger silently reopen the
 * legacy rule: a present key whose value is not an array is verification ACTIVE
 * with no usable evidence, and returns `[]` so the completion fails closed.
 *
 * `base2ActiveWork` is typed `Record<string, unknown>`, so each entry is
 * narrowed field by field rather than cast: only entries whose `receiptId` and
 * `taskId` are both non-empty strings can match a checkpoint, and any other
 * entry is dropped (an all-malformed ledger therefore also rejects).
 */
function readGateIssuedPlanTaskReceipts(
  base2ActiveWork: Record<string, unknown> | undefined,
): Array<{ receiptId: string; taskId: string }> | undefined {
  if (!base2ActiveWork) return undefined
  const receipts = base2ActiveWork.planTaskGateReceipts
  // Absent ledger: base2 DELETES the key on a gate-disabled turn, and a JSON
  // round-trip drops an `undefined` value, so both read back as "no ledger".
  if (receipts === undefined) return undefined
  // Present but unusable => fail closed rather than fall back to the legacy rule.
  if (!Array.isArray(receipts)) return []
  return receipts.flatMap((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
    const record = entry as Record<string, unknown>
    const { receiptId, taskId } = record
    if (typeof receiptId !== 'string' || receiptId.trim().length === 0) {
      return []
    }
    if (typeof taskId !== 'string' || taskId.trim().length === 0) return []
    return [{ receiptId, taskId }]
  })
}

function buildAppendBlock(entry: AppendEntry, nowIso: string): string {
  const heading = entry.heading.trim().replace(/\s+/g, ' ')
  const body = entry.body.replace(/\s+$/g, '')
  return [
    '',
    '<!-- update_plan_status:appended -->',
    `## ${heading} — ${nowIso}`,
    '',
    body,
    '',
  ].join('\n')
}

type Input = CodebuffToolCall<ToolName>['input']
type Result = { output: CodebuffToolOutput<ToolName> }

const executeSessionStatuses: ReadonlySet<PlanSessionStatus> = new Set([
  'active',
  'executing',
  'blocked',
  'paused',
])

function validateExecuteBookkeeping(
  input: Input,
  artifact: UpdatablePlanArtifactName,
  allowCheckpoint: boolean,
): { claimId?: string; finishId?: string } {
  const {
    updates,
    currentTask,
    append,
    checkpoint,
    sessionStatus,
    requestCommittedSurfaceReview,
  } = input
  const completion = updates?.[0]
  if (allowCheckpoint && artifact === 'PLAN.md' && updates?.length === 1 &&
      completion?.status === 'done' && typeof completion.taskId === 'string' &&
      completion.task === undefined && completion.note === undefined && completion.completed === undefined &&
      checkpoint?.taskId === completion.taskId && checkpoint.passed && checkpoint.phase === 'validation' &&
      checkpoint.receiptIds?.length === 1 && !currentTask && append === undefined &&
      !requestCommittedSurfaceReview && sessionStatus === undefined) {
    return { finishId: completion.taskId }
  }
  if (
    checkpoint !== undefined ||
    requestCommittedSurfaceReview === true ||
    sessionStatus === 'completed' ||
    sessionStatus === 'archived' ||
    updates?.some(
      (update) => update.status === 'done' || update.completed === true,
    )
  ) {
    throw new PlanMutationError(
      'plan_completion_disabled',
      'Execute Plan requires a supported, receipt-bound completion operation. Unscoped completion, review requests and session finalization remain disabled.',
    )
  }
  const claim = updates?.[0]
  const validClaim =
    artifact === 'PLAN.md' &&
    updates?.length === 1 &&
    claim?.status === 'in_progress' &&
    typeof claim.taskId === 'string' &&
    claim.task === undefined &&
    claim.note === undefined &&
    claim.completed === undefined &&
    (currentTask === undefined || currentTask === claim.taskId)
  if (
    (sessionStatus !== undefined &&
      !executeSessionStatuses.has(sessionStatus)) ||
    (artifact === 'PLAN.md' && append !== undefined) ||
    ((currentTask !== undefined || updates?.length) && !validClaim)
  ) {
    throw new PlanMutationError(
      'plan_bookkeeping_only',
      'Execute Plan permits a single pending-task claim by exact ID, companion notes, or active/blocked/paused bookkeeping; it does not rewrite plan contents or advance tasks.',
    )
  }
  return validClaim ? { claimId: claim.taskId } : {}
}

const planDigest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

function verifyPlanCompletion(params: {
  operation: { finishId: string; slug: string; runId?: string; receiptId?: string }
  session: LockedPlanSession
  original: Buffer
  revision: number
  agentState?: AgentState
  workspace?: GateWorkspace | null
}): void {
  const { operation, session, original, revision, agentState, workspace } = params
  const claim = planExecutionClaimSchema.safeParse(agentState?.planExecutionClaim)
  const proof = planExecutionProofSchema.safeParse(agentState?.planExecutionProof)
  const gate = base2GateVerificationSchema.safeParse(agentState?.base2GateVerification)
  const refuse = (reason: string): never => { throw new PlanMutationError('plan_checkpoint_unverified', reason) }
  if (!claim.success || !proof.success || !gate.success || !workspace || !operation.runId) {
    return refuse('A fresh bound claim and passed validation/review receipt are required.')
  }
  const bound = claim.data
  const record = proof.data
  const verdict = gate.data
  if (bound.runId !== operation.runId || bound.session !== operation.slug || bound.taskId !== operation.finishId ||
      bound.planDigest !== planDigest(original) ||
      record.claim.runId !== bound.runId || record.claim.session !== bound.session ||
      record.claim.taskId !== bound.taskId || record.claim.planDigest !== bound.planDigest ||
      record.receiptId !== operation.receiptId || record.workspaceIdentity !== workspace.identity ||
      verdict.runId !== bound.runId || verdict.snapshotFingerprint !== record.fingerprint ||
      verdict.validation !== 'passed' || verdict.review !== 'passed' || verdict.workRemaining) {
    return refuse('The cited receipt does not own this exact live claim, plan, run and reviewed snapshot.')
  }
  const scope = new Set<string>()
  const state = session.readState()
  if (state?.currentTask !== bound.taskId || state.revision !== revision ||
      readCurrentTaskAnnotation(original.toString('utf8')) !== bound.taskId ||
      !session.read('PLAN.md')?.equals(original) ||
      workspace.observeComparisonBasis?.() !== record.comparisonBasis) {
    return refuse('The current claim, plan revision or Git comparison basis changed.')
  }
  for (const item of record.files) {
    if (scope.has(item.path)) return refuse('The receipt contains a duplicate file scope.')
    scope.add(item.path)
    const current = workspace.observe(item.path)
    if (current.kind !== 'file' || `sha256:${current.digest}:${current.byteLength}` !== item.marker) {
      return refuse('At least one validated file changed or is no longer attestable.')
    }
  }
  if (workspace.observeComparisonBasis?.() !== record.comparisonBasis) {
    return refuse('The Git comparison basis changed during verification.')
  }
}

function applyStatus(params: {
  session: LockedPlanSession
  slug: string
  artifact: UpdatablePlanArtifactName
  input: Input
  executeOnly: boolean
  claimId?: string
  finishId?: string
  runId?: string
  workspace?: GateWorkspace | null
  agentState?: AgentState
}): Result {
  const { session, slug, artifact, input, executeOnly, claimId, finishId, runId, workspace, agentState } = params
  const {
    path: file,
    updates,
    append,
    sessionStatus,
    currentTask,
    expectedRevision,
    checkpoint,
  } = input
  const existingState = session.readState()
  const revision = existingState?.revision ?? 0
  if (expectedRevision !== undefined && revision !== expectedRevision) {
    throw new PlanMutationError(
      'plan_revision_conflict',
      `Stale STATE.json revision (expected ${expectedRevision}, current ${revision}). Re-read the session before retrying.`,
    )
  }
  if (
    sessionStatus !== undefined &&
    !PLAN_SESSION_STATUS_SET.has(sessionStatus)
  ) {
    throw new PlanMutationError(
      'plan_status_invalid',
      `unknown sessionStatus "${sessionStatus}".`,
    )
  }
  if (
    executeOnly &&
    (existingState?.status === 'completed' ||
      existingState?.status === 'archived')
  ) {
    throw new PlanMutationError(
      'plan_bookkeeping_only',
      'Execute Plan cannot reopen a finalized session.',
    )
  }
  const originalBytes = session.read(artifact)
  if (!originalBytes) {
    throw new PlanMutationError(
      'plan_artifact_missing',
      `${file} does not exist. Create it with create_plan first.`,
    )
  }
  const original = originalBytes.toString('utf8')
  let rebinding = false
  if (claimId !== undefined) {
    const tasks = parsePlanTasks(original)
    const started = tasks.filter(task => task.status === 'in_progress')
    rebinding = !!runId && agentState?.planExecutionClaim?.runId !== runId &&
      existingState?.currentTask === claimId && readCurrentTaskAnnotation(original) === claimId &&
      started.length === 1 && started[0]!.id === claimId
    if (!rebinding && (
      existingState?.currentTask ||
      readCurrentTaskAnnotation(original) ||
      started.length > 0 ||
      !tasks.some((task) => task.id === claimId && task.status === 'pending')
    )) {
      throw new PlanMutationError(
        'plan_claim_conflict',
        'Claim requires an exact pending task ID and no live claim in PLAN.md or STATE.json.',
      )
    }
  }

  const trailingNewline = original.endsWith('\n')
  let lines = original.split('\n')
  if (trailingNewline) lines.pop()
  const matchedTasks: string[] = []
  const unmatchedTasks: string[] = []
  let firstStartedTask: string | undefined
  for (const update of updates ?? []) {
    const task = update.taskId ?? update.task ?? 'unknown task'
    const result = applyTaskUpdate(lines, update)
    lines = result.lines
    if (result.matched) {
      matchedTasks.push(task)
      if (update.status === 'in_progress') firstStartedTask ??= task
    } else {
      unmatchedTasks.push(task)
    }
  }

  let currentTaskApplied: string | null | undefined
  if (artifact === 'PLAN.md') {
    currentTaskApplied = finishId ? null :
      currentTask !== undefined ? currentTask.trim() || null : firstStartedTask
    if (currentTaskApplied !== undefined)
      lines = setCurrentTaskAnnotationLines(lines, currentTaskApplied)
  }
  if (append)
    lines.push(
      ...buildAppendBlock(append, new Date().toISOString()).split('\n'),
    )
  const nextContent = lines.join('\n') + (trailingNewline ? '\n' : '')
  if (artifact === 'PLAN.md') {
    const transition = validatePlanTransition({
      originalContent: original,
      nextContent,
      updates: updates ?? [],
      unmatchedTasks,
      currentTask:
        currentTaskApplied === undefined
          ? readCurrentTaskAnnotation(original)
          : currentTaskApplied,
      existingState,
      checkpoint,
      gateIssuedReceipts: finishId && checkpoint?.receiptIds?.[0]
        ? [{ receiptId: checkpoint.receiptIds[0], taskId: finishId }]
        : readGateIssuedPlanTaskReceipts(agentState?.base2ActiveWork),
    })
    if (!transition.ok)
      throw new PlanMutationError(
        'plan_transition_invalid',
        transition.errors.join(' '),
      )
    if (
      executeOnly &&
      (finishId
        ? transition.completedTaskIds.length !== 1 || transition.completedTaskIds[0] !== finishId || transition.claimedTaskId !== undefined
        : transition.completedTaskIds.length > 0 || transition.claimedTaskId !== (rebinding ? undefined : claimId))
    ) {
      throw new PlanMutationError(
        'plan_bookkeeping_only',
        'The plan postimage does not match the admitted claim and bookkeeping operation.',
      )
    }
  }

  const patch: Partial<
    Pick<PlanSessionState, 'status' | 'currentTask' | 'checkpoint'>
  > = {}
  if (sessionStatus !== undefined) patch.status = sessionStatus
  if (currentTaskApplied !== undefined) patch.currentTask = currentTaskApplied
  if (checkpoint !== undefined)
    patch.checkpoint = { ...checkpoint, recordedAt: new Date().toISOString() }
  if (claimId !== undefined) patch.checkpoint = null

  const files: Parameters<LockedPlanSession['commit']>[0][number][] = []
  if (nextContent !== original) files.push([artifact, nextContent])
  if (files.length === 0 && Object.keys(patch).length === 0) {
    return {
      output: jsonToolResult({
        file,
        revision,
        message: unmatchedTasks.length
          ? `No changes applied. No checklist lines matched: ${unmatchedTasks.map((t) => `"${t}"`).join(', ')}.`
          : 'No changes applied.',
      }),
    }
  }

  const next = nextPlanState(slug, existingState, patch)
  const events: Omit<PlanEvent, 'ts'>[] = []
  const messages: string[] = []
  if (matchedTasks.length) {
    events.push({
      kind: 'task_update',
      summary: `Updated ${matchedTasks.length} task line(s): ${matchedTasks.join(', ')}`,
      payload: {
        matched: matchedTasks,
        unmatched: unmatchedTasks.length ? unmatchedTasks : undefined,
      },
    })
    messages.push(`Updated ${matchedTasks.length} task line(s).`)
  }
  if (unmatchedTasks.length)
    messages.push(
      `No match for: ${unmatchedTasks.map((t) => `"${t}"`).join(', ')}.`,
    )
  if (append) {
    events.push({
      kind: 'append_lesson',
      summary: `Appended entry "${append.heading}" to ${artifact}`,
      payload: { heading: append.heading, artifact },
    })
    messages.push(`Appended entry "${append.heading}".`)
  }
  if (sessionStatus !== undefined) {
    const summary = `Session status -> ${sessionStatus}`
    events.push({
      kind: 'session_status',
      summary,
      payload: { status: sessionStatus },
    })
    messages.push(`${summary}.`)
  }
  if (currentTaskApplied !== undefined) {
    const summary = currentTaskApplied
      ? `Current task -> "${currentTaskApplied}"`
      : 'Current task pointer cleared'
    events.push({
      kind: 'current_task',
      summary,
      payload: { currentTask: currentTaskApplied },
    })
    messages.push(`${summary}.`)
  }

  files.push([STATE_FILENAME, JSON.stringify(next, null, 2) + '\n'])
  if (events.length) {
    const history = session.read(EVENTS_FILENAME) ?? Buffer.alloc(0)
    const newEvents =
      events
        .map((event) => JSON.stringify({ ts: next.updatedAt, ...event }))
        .join('\n') + '\n'
    files.push([
      EVENTS_FILENAME,
      Buffer.concat([history, Buffer.from(newEvents)]),
    ])
  }
  if (finishId) verifyPlanCompletion({
    operation: { finishId, slug, runId, receiptId: checkpoint?.receiptIds?.[0] },
    session, original: originalBytes, revision, agentState, workspace,
  })
  session.commit(files)
  if (agentState && claimId && runId) {
    agentState.planExecutionClaim = { runId, session: slug, taskId: claimId, planDigest: planDigest(nextContent) }
    agentState.planExecutionProof = undefined
  } else if (agentState && finishId) {
    agentState.planExecutionClaim = undefined
    agentState.planExecutionProof = undefined
  }
  return {
    output: jsonToolResult({
      file,
      revision: next.revision,
      message: messages.join(' ') || 'Updated.',
    }),
  }
}

export const handleUpdatePlanStatus = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<ToolName>
  agentState?: AgentState
  agentTemplate?: { programmaticConfig?: { planOnly?: boolean; executePlan?: boolean } }
  fileContext?: { projectRoot?: string; fileTreeSource?: 'live' | 'virtual' }
  fileSystem?: { hostProcessView?: boolean }
  ancestorRunIds?: readonly string[]
  runId?: string
  userInputId?: string
  signal?: AbortSignal
  getCompactionRecoveryPlan?: AgentRuntimeDeps['getCompactionRecoveryPlan']
  resolveGateWorkspace?: AgentRuntimeDeps['resolveGateWorkspace']
  logger: Logger
}): Promise<Result> => {
  const input = params.toolCall.input
  const file = input.path
  const refuse = (errorCode: string, errorMessage: string): Result => ({
    output: jsonToolResult({ file, errorCode, errorMessage }),
  })
  const pathError = validatePlanStatusPath(file)
  if (pathError) return refuse('plan_unsafe_path', pathError)
  if (
    params.fileContext?.fileTreeSource === 'virtual' ||
    (params.fileSystem && params.fileSystem.hostProcessView !== true)
  ) {
    return refuse(
      'plan_scope_unavailable',
      'update_plan_status requires a host-backed project filesystem.',
    )
  }

  const normalized = normalizePlanPath(file.trim()).replace(/^\.\//, '')
  const slug = getSessionSlugForArtifact(normalized)!
  const artifact = posix.basename(normalized) as UpdatablePlanArtifactName
  const executeOnly =
    params.agentTemplate?.programmaticConfig?.planOnly !== true
  try {
    const root = capturedPlanRoot(
      params.fileContext?.projectRoot,
      getSandboxProjectRoot(),
    )
    await params.previousToolCallFinished
    params.signal?.throwIfAborted()
    let operation: { claimId?: string; finishId?: string } = {}
    let workspace: GateWorkspace | null | undefined
    if (executeOnly) {
      const {
        getCompactionRecoveryPlan,
        runId,
        userInputId,
        agentState,
        ancestorRunIds,
      } = params
      // The SDK's PlanLink reader only projects an explicitly selected plan to
      // the registered root actor and accepted user input. No prompt text, tool
      // input, ACTIVE_SESSION pointer, or descendant can grant that authority.
      const namedPlan =
        getCompactionRecoveryPlan &&
        runId &&
        userInputId &&
        agentState?.agentId &&
        ancestorRunIds?.length === 0
          ? await getCompactionRecoveryPlan({
              actor: { runId, rootRunId: runId, agentId: agentState.agentId },
              userInputId,
            })
          : undefined
      if (
        !namedPlan ||
        typeof namedPlan !== 'object' ||
        !('session' in namedPlan) ||
        typeof namedPlan.session !== 'string' ||
        !isValidPlanSlug(namedPlan.session)
      ) {
        return refuse(
          'plan_session_scope_required',
          'Execute Plan bookkeeping requires a host-selected plan session on this root run.',
        )
      }
      if (namedPlan.session !== slug)
        return refuse(
          'plan_session_scope_mismatch',
          'The artifact is not in the host-selected plan session.',
        )
      const expected = input.expectedRevision
      if (
        expected === undefined ||
        !Number.isSafeInteger(expected) ||
        expected < 0
      ) {
        return refuse(
          'plan_revision_required',
          'Execute Plan requires expectedRevision from STATE.json (0 if absent).',
        )
      }
      operation = validateExecuteBookkeeping(input, artifact, params.agentTemplate?.programmaticConfig?.executePlan === true)
      if (operation.finishId && runId && userInputId && agentState?.agentId) {
        workspace = params.resolveGateWorkspace?.({ actor: { runId, rootRunId: runId, agentId: agentState.agentId }, userInputId })
      }
    }
    return await withPlanSessionMutation(
      root,
      slug,
      { signal: params.signal },
      (session) =>
        applyStatus({
          session,
          slug,
          artifact,
          input,
          executeOnly,
          ...operation,
          runId: params.runId,
          workspace,
          agentState: params.agentState,
        }),
    )
  } catch (error) {
    params.signal?.throwIfAborted()
    if (error instanceof PlanMutationError)
      return refuse(error.code, `update_plan_status: ${error.message}`)
    params.logger.warn(
      { error, file },
      'Could not confirm update_plan_status publication',
    )
    return refuse(
      'plan_mutation_unconfirmed',
      'Could not confirm plan publication. Re-read the session before retrying.',
    )
  }
}) satisfies CodebuffToolHandlerFunction<ToolName>
