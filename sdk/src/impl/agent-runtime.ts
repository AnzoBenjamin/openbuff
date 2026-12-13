import { resolvePlaybookGateMode } from '@codebuff/agent-runtime/memory/playbook-gate'
import { nativeToolObservationInputHash } from '@codebuff/agent-runtime/tools/tool-executor'
import { getSpecialistReviewAssignment } from '@codebuff/agent-runtime/util/reviewer-output'
import { registerJoinedSupervisedSpawn } from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-utils'
import { bindLibrarianClonePreflight } from '@codebuff/agent-runtime/tools/handlers/tool/spawn-agent-librarian-custody'
import { toolParams } from '@codebuff/common/tools/list'
import {
  LOCAL_MODE_USER_EMAIL,
  LOCAL_MODE_USER_ID,
} from '@codebuff/common/constants/local-mode'
import { env as clientEnvDefault } from '@codebuff/common/env'
import { getCiEnv } from '@codebuff/common/env-ci'
import { clientEnvSchema } from '@codebuff/common/env-schema'
import { success } from '@codebuff/common/util/error'
import { hashActionInput } from '@codebuff/common/util/action-outcomes'
import type {
  ExecutionActor,
  ExecutionHostOperationOrigin,
  OnExecutionActionStart,
  RequestMcpToolDataFn,
  RequestToolCallFn,
  ToolExecutionIdentity,
} from '@codebuff/common/types/contracts/client'
import { isContextPrunerAgentId } from '@codebuff/agent-runtime/util/context-pruner-identity'
import { CONSOLIDATOR_AGENT_ID } from '@codebuff/agent-runtime/util/context-consolidation'

import { promptAiSdk, promptAiSdkStream, promptAiSdkStructured } from './llm'
import { resolveModelContextWindow } from './model-provider'
import { getCapturedProviderConfig } from '../host-config'
import type { RunHostServices } from '../host-execution'
import { createLibrarianClonePreflight, type LibrarianCheckoutHost } from '../services/librarian-checkout'
import type { ExecutionAdapterContext } from '@codebuff/common/types/contracts/execution-context'
import type { SupervisedSpawnRequest } from '@codebuff/common/types/contracts/agent-runtime'
import type {
  RequestAdmissionStore,
  SpendingPolicy,
} from '@codebuff/common/types/request-admission'
import {
  getByokOpenrouterApiKeyFromEnv,
  getChatGptOAuthTokenFromEnv,
  getOpenbuffApiKeyFromEnv,
  getSystemProcessEnv,
} from '../env'

// The key list comes from a leaf module so this seam can enumerate it
// WITHOUT evaluating the supervisor module: supervised-spawn keeps the
// supervisor (and the receipt-schema imports it pulls) lazy behind its
// dynamic import, so the flag-off hot path never touches them.
import { SUPERVISED_CHILD_RUNTIME_ENV_KEYS } from '@codebuff/agent-runtime/supervision/supervised-child-env-keys'
import {
  buildDefaultSpawnSupervised,
  isSupervisedSpawnSupported,
} from '@codebuff/agent-runtime/supervision/supervised-spawn'

import type { SupervisedChildEnvSeed } from '@codebuff/agent-runtime/supervision/process-supervisor'

import type { RunResumeReport } from '@codebuff/agent-runtime/util/run-journal'
import type {
  AgentRuntimeDeps,
  AgentRuntimeScopedDeps,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { DatabaseAgentCache } from '@codebuff/common/types/contracts/database'
import type { ConsumeCreditsWithFallbackFn } from '@codebuff/common/types/contracts/billing'
import type { ClientEnv } from '@codebuff/common/types/contracts/env'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { TrackEventFn } from '@codebuff/common/types/contracts/analytics'
import type {
  AddAgentStepFn,
  FetchAgentFromDatabaseFn,
  FinishAgentRunFn,
  GetUserInfoFromApiKeyInput,
  GetUserInfoFromApiKeyFn,
  StartAgentRunFn,
  UserColumn,
} from '@codebuff/common/types/contracts/database'

const databaseAgentCache: DatabaseAgentCache = new Map()

const buildJoinedSpawnSupervised: typeof buildDefaultSpawnSupervised = (...args) =>
  registerJoinedSupervisedSpawn(buildDefaultSpawnSupervised(...args))

const PROCESS_SUPERVISION_ON = /^(1|true|yes|on)$/i
const PROCESS_SUPERVISION_OFF = /^(0|false|no|off)$/i

/** Apply the established local client defaults without consulting ambient env. */
const capturedClientEnv = (
  environment: Readonly<Record<string, string | undefined>>,
): ClientEnv =>
  Object.assign(
    clientEnvSchema.parse({
      NEXT_PUBLIC_CB_ENVIRONMENT:
        environment.NEXT_PUBLIC_CB_ENVIRONMENT ?? 'dev',
      NEXT_PUBLIC_CODEBUFF_APP_URL:
        environment.NEXT_PUBLIC_CODEBUFF_APP_URL ?? 'http://localhost:3000',
      NEXT_PUBLIC_OPENBUFF_APP_URL: environment.NEXT_PUBLIC_OPENBUFF_APP_URL,
      NEXT_PUBLIC_SUPPORT_EMAIL:
        environment.NEXT_PUBLIC_SUPPORT_EMAIL ?? 'support@openbuff.local',
      NEXT_PUBLIC_POSTHOG_API_KEY:
        environment.NEXT_PUBLIC_POSTHOG_API_KEY ?? 'openbuff-local',
      NEXT_PUBLIC_POSTHOG_HOST_URL:
        environment.NEXT_PUBLIC_POSTHOG_HOST_URL ?? 'https://app.posthog.com',
      NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION_ID:
        environment.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION_ID,
    }),
    { OPENBUFF_PLAYBOOK_GATE: environment.OPENBUFF_PLAYBOOK_GATE },
  )

/** Legacy env values (including unset/unknown) are preference; only `require` is strict. */
export const isProcessSupervisionEnabled = (
  env: Record<string, string | undefined>,
): boolean => !PROCESS_SUPERVISION_OFF.test(env.OPENBUFF_PROCESS_SUPERVISION?.trim() ?? '')

/**
 * P2-T8: the supervised-child env allowlist seed, sourced EXPLICITLY at this
 * SDK seam (the only place ambient `process.env` may be read for this
 * feature — agent-runtime production files never read ambient env).
 *
 * PATH/HOME are deliberately NOT seeded here: the default seam invokes the
 * child through the absolute `process.execPath`, so no PATH inheritance is
 * needed for the Bun runtime itself, and the P2-T8b bridged child runs the
 * agent loop over the sandbox RPC socket rather than native tools. A later
 * slice that enables native-tool children must seed them explicitly and
 * document that choice on `SupervisedChildEnvSeed`.
 */
const buildSupervisedChildEnvSeedFromSystemEnv = (
  env = getSystemProcessEnv(),
  parentMediated = false,
): SupervisedChildEnvSeed => {
  // Runtime pass-through keys (provider-config endpoint override, proxy,
  // TMPDIR/locale, ripgrep override) are picked ONE named key at a time
  // from the closed SUPERVISED_CHILD_RUNTIME_ENV_KEYS universe — ambient
  // env is never forwarded wholesale.
  const passthroughEnv: SupervisedChildEnvSeed['passthroughEnv'] = {}
  for (const key of SUPERVISED_CHILD_RUNTIME_ENV_KEYS) {
    const value = env[key]
    if (typeof value === 'string' && value.length > 0) {
      passthroughEnv[key] = value
    }
  }
  return {
    ...(!parentMediated && getOpenbuffApiKeyFromEnv(env)
      ? { openbuffApiKey: getOpenbuffApiKeyFromEnv(env) }
      : {}),
    ...(!parentMediated && getByokOpenrouterApiKeyFromEnv(env)
      ? { byokOpenrouterApiKey: getByokOpenrouterApiKeyFromEnv(env) }
      : {}),
    ...(!parentMediated && getChatGptOAuthTokenFromEnv(env)
      ? { chatGptOauthToken: getChatGptOAuthTokenFromEnv(env) }
      : {}),
    ...(env.NODE_ENV ? { nodeEnv: env.NODE_ENV } : {}),
    ...(Object.keys(passthroughEnv).length > 0 ? { passthroughEnv } : {}),
  }
}

/**
 * P2-audit-fix-8: the concrete deps superset this seam returns — the contract
 * deps plus the additive-optional production `resumeDriver`
 * (sdk/src/services/run-resume-driver.ts). The key is present ONLY when the
 * caller wired one, so a run without a journal carries no resumeDriver field
 * and stays byte-identical.
 */
export type AgentRuntimeImplDeps = AgentRuntimeDeps &
  AgentRuntimeScopedDeps & {
    resumeDriver?: (report: RunResumeReport) => Promise<unknown>
  }

export type RegisterExecutionActor = (
  registration: Readonly<{
    actor: ExecutionActor
    agentType?: string
    userInputId?: string
    parentActor?: ExecutionActor
    executionContext?: ExecutionAdapterContext
    ancestorRunIds: readonly string[]
  }>,
) => void

const nonemptyExecutionId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !value.includes('\0')
const actorKey = (actor: ExecutionActor) =>
  JSON.stringify([actor.rootRunId, actor.runId, actor.agentId])
const actionKey = (identity: ToolExecutionIdentity) =>
  JSON.stringify([actorKey(identity), identity.actionId, identity.attemptId])
const matchesHostOperation = (
  origin: ExecutionHostOperationOrigin,
  actor: ExecutionActor,
  templateId: string,
) =>
  origin.actor &&
  actorKey(origin.actor) === actorKey(actor) &&
  (origin.purpose === 'semantic-compaction'
    ? isContextPrunerAgentId(templateId)
    : origin.purpose === 'snapshot-consolidation' &&
      templateId === CONSOLIDATOR_AGENT_ID)
const sameIdentity = (
  left: ToolExecutionIdentity,
  right: ToolExecutionIdentity,
) =>
  actorKey(left) === actorKey(right) &&
  left.actionId === right.actionId &&
  left.attemptId === right.attemptId &&
  left.basisId === right.basisId &&
  left.basis.inputHash === right.basis?.inputHash &&
  left.basis.workspaceRevision === right.basis?.workspaceRevision &&
  left.workspaceSnapshotId === right.workspaceSnapshotId

/** Parent-owned bridge registry. Wire descriptions cannot choose an existing sibling/root owner. */
export function createSupervisedExecutionScope(p: {
  request: SupervisedSpawnRequest
  executionContext: ExecutionAdapterContext
  registerExecutionActor: RegisterExecutionActor
  onExecutionActionStart: OnExecutionActionStart
  onNativeToolObservation?: AgentRuntimeDeps['onNativeToolObservation']
  resolveRunOutcome?: AgentRuntimeDeps['resolveRunOutcome']
  checkSpecialistReadGaps?: AgentRuntimeDeps['checkSpecialistReadGaps']
  synchronizeWorkspace?: AgentRuntimeDeps['synchronizeWorkspace']
  receiveRunSteering?: AgentRuntimeDeps['receiveRunSteering']
  agentMailbox?: AgentRuntimeDeps['agentMailbox']
  prepareRepositoryContext?: AgentRuntimeDeps['prepareRepositoryContext']
  resolveMemoryAuthority?: AgentRuntimeDeps['resolveMemoryAuthority']
  readContextArchiveBodyPage?: AgentRuntimeDeps['readContextArchiveBodyPage']
  searchContextArchive?: AgentRuntimeDeps['searchContextArchive']
  classifyPlaybookTerminalActions?: AgentRuntimeDeps['classifyPlaybookTerminalActions']
  getPlaybookValidationEvidence?: AgentRuntimeDeps['getPlaybookValidationEvidence']
  startAgentRun: StartAgentRunFn
  requestToolCall: RequestToolCallFn
  requestFiles?: AgentRuntimeScopedDeps['requestFiles']
  requestOptionalFile?: AgentRuntimeScopedDeps['requestOptionalFile']
  authorizeToolRead?: AgentRuntimeDeps['authorizeToolRead']
  requestMcpToolData: RequestMcpToolDataFn
  executionForAction?: (
    identity: ToolExecutionIdentity,
  ) => ExecutionAdapterContext
  executionForActorOperation?: (
    actor: ExecutionActor,
  ) => ExecutionAdapterContext
}) {
  const parentIdentity = p.request.executionIdentity
  const hostOperation = p.request.executionHostOperation
  const parentOrigin = parentIdentity ?? hostOperation?.actor
  const childId = p.request.child?.agentId
  const childTemplateId = p.request.agentType
  const ancestors = p.request.ancestorRunIds
  if (
    !parentOrigin ||
    (parentIdentity && hostOperation) ||
    !nonemptyExecutionId(childId) ||
    !nonemptyExecutionId(childTemplateId) ||
    !ancestors?.length ||
    (hostOperation &&
      !matchesHostOperation(hostOperation, parentOrigin, childTemplateId)) ||
    ancestors[0] !== parentOrigin.rootRunId ||
    ancestors.at(-1) !== parentOrigin.runId ||
    ancestors.some((value) => !nonemptyExecutionId(value))
  )
    throw new Error('Supervised execution lineage is unavailable')
  const parentActor: ExecutionActor = Object.freeze({
    runId: parentOrigin.runId,
    rootRunId: parentOrigin.rootRunId,
    agentId: parentOrigin.agentId,
  })
  const rootAncestors = Object.freeze([...ancestors])
  const reviewAssignment = parentIdentity && rootAncestors.length === 1
    ? getSpecialistReviewAssignment(p.request.spawnParams)
    : undefined
  let initialActor: ExecutionActor | undefined
  const actors = new Map<
    string,
    {
      actor: ExecutionActor
      agentType: string
      userInputId?: string
      ancestors: readonly string[]
      context: ExecutionAdapterContext
    }
  >()
  const actions = new Map<string, ToolExecutionIdentity>()
  const nativeObservationInputs = new Map<string, string>()
  const actionContexts = new Map<string, ExecutionAdapterContext>()
  const operationContexts = new Map<string, ExecutionAdapterContext>()
  const pendingAgentIds = new Set<string>()
  let initialRegistrationStarted = false
  const signal = p.executionContext.execution.signal
  if (!signal) throw new Error('Supervised execution lifetime is unavailable')
  const checkSignal = (candidate?: AbortSignal) => {
    signal.throwIfAborted()
    if (candidate?.aborted) candidate.throwIfAborted()
  }
  const checkContext = (context: ExecutionAdapterContext) => {
    const requestSignal = context.execution.signal
    if (!requestSignal)
      throw new Error('Supervised child spawning context signal is unavailable')
    checkSignal(requestSignal)
    context.signal?.throwIfAborted()
  }
  const requireActor = (
    candidate: ExecutionActor | undefined,
  ): ExecutionActor => {
    checkSignal()
    const registered = candidate && actors.get(candidate.runId)
    if (!registered || actorKey(registered.actor) !== actorKey(candidate!))
      throw new Error('Unregistered supervised execution actor')
    checkContext(registered.context)
    return registered.actor
  }
  // Completed metadata authenticates ownership without cancellation-sensitive
  // action/context registration. It grants no permission for further dispatch.
  const requireCompletedActor = (
    candidate: ExecutionActor | undefined,
  ): ExecutionActor => {
    const registered = candidate && actors.get(candidate.runId)
    if (!registered || actorKey(registered.actor) !== actorKey(candidate!))
      throw new Error('Unregistered supervised execution actor')
    return registered.actor
  }
  const startAgentRun: StartAgentRunFn = async (input) => {
    checkSignal()
    const lineage = input.ancestorRunIds
    const runtimeInput = input as typeof input & {
      agentState?: { agentId?: unknown }
      userInputId?: string
      executionIdentity?: ToolExecutionIdentity
      executionHostOperation?: ExecutionHostOperationOrigin
    }
    const agentId = runtimeInput.agentState?.agentId
    if (!Array.isArray(lineage) || !nonemptyExecutionId(agentId))
      throw new Error('Supervised actor registration requires runtime state')
    const isInitial = !initialRegistrationStarted
    const parent = isInitial ? undefined : actors.get(lineage.at(-1) ?? '')
    const expected = isInitial
      ? rootAncestors
      : parent
        ? [...parent.ancestors, parent.actor.runId]
        : undefined
    if (
      !expected ||
      JSON.stringify(lineage) !== JSON.stringify(expected) ||
      (isInitial &&
        (agentId !== childId || input.agentId !== childTemplateId)) ||
      agentId === parentActor.agentId ||
      pendingAgentIds.has(agentId) ||
      [...actors.values()].some((value) => value.actor.agentId === agentId)
    )
      throw new Error(
        'Supervised actor ancestry does not match its parent scope',
      )
    let executionContext = p.executionContext
    if (!isInitial) {
      const origin = runtimeInput.executionHostOperation,
        identity = runtimeInput.executionIdentity
      if (origin) {
        if (
          identity ||
          !matchesHostOperation(origin, parent!.actor, input.agentId)
        )
          throw new Error(
            'Supervised host-operation origin does not match its registered parent',
          )
        const key = actorKey(parent!.actor)
        const context =
          operationContexts.get(key) ??
          p.executionForActorOperation?.(parent!.actor)
        if (!context)
          throw new Error(
            'Supervised child host-operation context is unavailable',
          )
        operationContexts.set(key, context)
        executionContext = context
      } else {
        const registered = identity && actions.get(actionKey(identity))
        if (
          !registered ||
          !sameIdentity(registered, identity!) ||
          actorKey(identity!) !== actorKey(parent!.actor)
        )
          throw new Error(
            'Supervised child lacks its acknowledged spawning action',
          )
        const key = actionKey(registered)
        const context =
          actionContexts.get(key) ?? p.executionForAction?.(registered)
        if (!context)
          throw new Error(
            'Supervised child spawning action context is unavailable',
          )
        actionContexts.set(key, context)
        executionContext = context
      }
    }
    if (parent) checkContext(parent.context)
    checkContext(executionContext)
    initialRegistrationStarted = true
    pendingAgentIds.add(agentId)
    let runId: string | null
    try {
      runId = await p.startAgentRun({ ...input, ancestorRunIds: [...expected] })
    } finally {
      pendingAgentIds.delete(agentId)
    }
    checkContext(executionContext)
    if (
      !nonemptyExecutionId(runId) ||
      rootAncestors.includes(runId) ||
      actors.has(runId)
    )
      throw new Error('Invalid host-issued supervised run ID')
    const actor: ExecutionActor = Object.freeze({
      runId,
      rootRunId: parentActor.rootRunId,
      agentId,
    })
    p.registerExecutionActor({
      actor,
      agentType: input.agentId,
      userInputId: isInitial ? p.request.userInputId : runtimeInput.userInputId,
      parentActor: parent?.actor ?? parentActor,
      executionContext,
      ancestorRunIds: expected,
    })
    actors.set(runId, {
      actor,
      agentType: input.agentId,
      userInputId: isInitial ? p.request.userInputId : runtimeInput.userInputId,
      ancestors: Object.freeze([...expected]),
      context: executionContext,
    })
    if (isInitial) initialActor = actor
    return runId
  }
  const onExecutionActionStart: OnExecutionActionStart = async (start) => {
    checkSignal(start.signal)
    const actor = requireActor(start.identity)
    const value = start.identity
    if (
      !nonemptyExecutionId(value.actionId) ||
      !nonemptyExecutionId(value.attemptId) ||
      !nonemptyExecutionId(start.toolName) ||
      !value.basis ||
      value.basis.inputHash !== hashActionInput(start.toolName, start.input) ||
      Object.keys(value.basis).some(
        (key) => !['inputHash', 'workspaceRevision'].includes(key),
      ) ||
      (value.basis.workspaceRevision !== undefined &&
        (!Number.isSafeInteger(value.basis.workspaceRevision) ||
          value.basis.workspaceRevision < 0)) ||
      (value.workspaceSnapshotId !== undefined &&
        !nonemptyExecutionId(value.workspaceSnapshotId)) ||
      value.basisId !==
        hashActionInput('openbuff.execution-b02-basis.v1', {
          basis: value.basis,
          workspaceSnapshotId: value.workspaceSnapshotId ?? null,
        })
    )
      throw new Error(
        'Supervised action basis does not match its original input',
      )
    const identity: ToolExecutionIdentity = Object.freeze({
      ...actor,
      actionId: value.actionId,
      attemptId: value.attemptId,
      basisId: value.basisId,
      basis: Object.freeze({ ...value.basis }),
      ...(value.workspaceSnapshotId
        ? { workspaceSnapshotId: value.workspaceSnapshotId }
        : {}),
    })
    const key = actionKey(identity),
      existing = actions.get(key)
    if (existing) {
      if (!sameIdentity(existing, identity))
        throw new Error('Supervised action identity changed after registration')
      return
    }
    await p.onExecutionActionStart({
      ...start,
      identity,
      signal: actors.get(actor.runId)!.context.execution.signal!,
    })
    requireActor(actor)
    actions.set(key, identity)
    if (start.toolName === 'record_decision' && p.onNativeToolObservation) {
      const inputHash = nativeToolObservationInputHash({
        input: start.input,
        callId: identity.actionId,
        logger: noopLogger,
      })
      if (inputHash) nativeObservationInputs.set(key, inputHash)
    }
  }
  const onNativeToolObservation: AgentRuntimeDeps['onNativeToolObservation'] =
    p.onNativeToolObservation
      ? async (observation) => {
          const actor = requireCompletedActor(observation.actor)
          const identity = actions.get(actionKey(observation.executionIdentity))
          const input = toolParams.record_decision.inputSchema.safeParse(
            observation.input,
          )
          const output = toolParams.record_decision.outputSchema.safeParse(
            observation.output,
          )
          const registered = actors.get(actor.runId)!
          if (
            !identity ||
            !sameIdentity(identity, observation.executionIdentity) ||
            actorKey(identity) !== actorKey(actor) ||
            hashActionInput(
              'openbuff.native-observation-identity.v1',
              identity,
            ) !==
              hashActionInput(
                'openbuff.native-observation-identity.v1',
                observation.executionIdentity,
              ) ||
            observation.toolName !== 'record_decision' ||
            observation.callId !== identity.actionId ||
            !registered.userInputId ||
            observation.userInputId !== registered.userInputId ||
            nativeObservationInputs.get(actionKey(identity)) !==
              hashActionInput('record_decision', observation.input) ||
            !input.success ||
            !output.success ||
            observation.output.some((part) => 'errorMessage' in part.value)
          )
            throw new Error(
              'Supervised native tool observation does not match its registered completion',
            )
          const signal = registered.context.execution.signal
          if (!signal)
            throw new Error(
              'Supervised completed observation lifetime is unavailable',
            )
          return p.onNativeToolObservation!({
            ...observation,
            actor,
            executionIdentity: identity,
            input: input.data,
            output: output.data,
            signal,
          })
        }
      : undefined
  const requestToolCall: RequestToolCallFn = (input) => {
    checkSignal(input.signal)
    requireActor(input.executionIdentity)
    const identity =
      input.executionIdentity && actions.get(actionKey(input.executionIdentity))
    if (
      !identity ||
      !sameIdentity(identity, input.executionIdentity!) ||
      input.executionRequestHash !==
        hashActionInput(input.toolName, input.input)
    )
      throw new Error(
        'Supervised tool request lacks its registered action or exact forwarded input',
      )
    return p.requestToolCall({ ...input, executionIdentity: identity, signal })
  }
  const requireReadIdentity = (input: {
    executionActor?: ExecutionActor
    executionIdentity?: ToolExecutionIdentity
    signal?: AbortSignal
  }) => {
    checkSignal(input.signal)
    const actor = requireActor(input.executionActor)
    const identity =
      input.executionIdentity && actions.get(actionKey(input.executionIdentity))
    if (
      !identity ||
      !sameIdentity(identity, input.executionIdentity!) ||
      actorKey(actor) !== actorKey(identity)
    )
      throw new Error(
        'Supervised read lacks its registered actor/action attribution',
      )
    return { actor, identity }
  }
  const requestFiles: AgentRuntimeScopedDeps['requestFiles'] = (input) => {
    const { actor, identity } = requireReadIdentity(input)
    if (input.capabilityIssuer && input.capabilityIssuer.runId !== actor.runId)
      throw new Error(
        'Supervised read issuer does not match its registered actor',
      )
    if (!p.requestFiles) throw new Error('Supervised reads are unavailable')
    return p.requestFiles({
      ...input,
      executionActor: actor,
      executionIdentity: identity,
      signal,
    })
  }
  const requestOptionalFile: AgentRuntimeScopedDeps['requestOptionalFile'] = (
    input,
  ) => {
    const { actor, identity } = requireReadIdentity(input)
    if (!p.requestOptionalFile)
      throw new Error('Supervised reads are unavailable')
    return p.requestOptionalFile({
      ...input,
      executionActor: actor,
      executionIdentity: identity,
      signal,
    })
  }
  const authorizeToolRead: NonNullable<
    AgentRuntimeDeps['authorizeToolRead']
  > = (input) => {
    requireActor(input.identity)
    const identity = actions.get(actionKey(input.identity))
    if (!identity || !sameIdentity(identity, input.identity))
      throw new Error('Supervised read dispatch lacks its registered action')
    return p.authorizeToolRead?.({ ...input, identity }) ?? { allowed: true }
  }
  const requestMcpToolData: RequestMcpToolDataFn = (input) => {
    checkSignal(input.signal)
    return p.requestMcpToolData({
      ...input,
      executionActor: requireActor(input.executionActor),
      signal,
    })
  }
  const handleMailbox = p.agentMailbox
  const agentMailbox: AgentRuntimeDeps['agentMailbox'] = handleMailbox
    ? (request) => {
        const actor = request.op === 'closed' ? requireCompletedActor(request.actor) : requireActor(request.actor)
        if (request.op === 'ack' && (!Array.isArray(request.ids) || request.ids.length > 12 || request.ids.some((id) => typeof id !== 'string' || id.length > 160)))
          throw new Error('Invalid mailbox acknowledgement')
        if (request.op === 'tool') {
          if (typeof request.actionId !== 'string' || !request.actionId || request.actionId.length > 256) throw new Error('Invalid mailbox action identity')
          return handleMailbox({ ...request, actor, signal: actors.get(actor.runId)?.context.execution.signal })
        }
        if (request.op === 'await-owned') {
          return handleMailbox({ ...request, actor, signal: actors.get(actor.runId)?.context.execution.signal })
        }
        return handleMailbox({ ...request, actor })
      }
    : undefined
  const handleSteering = p.receiveRunSteering
  const receiveRunSteering: AgentRuntimeDeps['receiveRunSteering'] = handleSteering
    ? (request) => {
        if (request.kind === 'closed') {
          return handleSteering({
            kind: 'closed',
            actor: requireCompletedActor(request.actor),
          })
        }
        const actor = requireActor(request.actor)
        if (request.kind === 'take') return handleSteering({ kind: 'take', actor })
        if (
          (request.kind !== 'authorize' && request.kind !== 'applied') ||
          !Array.isArray(request.ids) ||
          request.ids.length > 8 ||
          request.ids.some((id) => typeof id !== 'string' || id.length !== 36)
        ) {
          throw new Error('Invalid supervised steering acknowledgement')
        }
        return handleSteering({ kind: request.kind, actor, ids: request.ids })
      }
    : undefined
  const synchronizeWorkspace: AgentRuntimeDeps['synchronizeWorkspace'] = (
    actor,
  ) => p.synchronizeWorkspace?.(requireActor(actor))
  const prepareRepositoryContext: AgentRuntimeDeps['prepareRepositoryContext'] =
    async (input) => {
      const actor = requireActor(input.actor)
      return p.prepareRepositoryContext?.({
        ...input,
        actor,
        agentType: actors.get(actor.runId)!.agentType,
        userInputId: actors.get(actor.runId)!.userInputId ?? input.userInputId,
      })
    }
  const resolveMemoryAuthority: AgentRuntimeDeps['resolveMemoryAuthority'] =
    p.resolveMemoryAuthority
      ? async (input) => {
          const actor = requireActor(input.actor)
          const registered = actors.get(actor.runId)!
          if (
            !registered.userInputId ||
            input.userInputId !== registered.userInputId
          )
            throw new Error(
              'Supervised memory source selection does not match its registered actor/task',
            )
          return p.resolveMemoryAuthority!({
            actor,
            userInputId: registered.userInputId,
          })
        }
      : undefined
  const readContextArchiveBodyPage: AgentRuntimeDeps['readContextArchiveBodyPage'] =
    p.readContextArchiveBodyPage
      ? async (input) => {
          const actor = requireActor(input.actor)
          const registered = actors.get(actor.runId)!
          if (
            !registered.userInputId ||
            input.userInputId !== registered.userInputId
          )
            throw new Error(
              'Supervised archive recall does not match its registered actor/task',
            )
          return p.readContextArchiveBodyPage!({
            ...input,
            actor,
            userInputId: registered.userInputId,
          })
        }
      : undefined
  const searchContextArchive: AgentRuntimeDeps['searchContextArchive'] =
    p.searchContextArchive
      ? async (input) => {
          const actor = requireActor(input.actor),
            registered = actors.get(actor.runId)!
          if (
            !registered.userInputId ||
            input.userInputId !== registered.userInputId
          )
            throw new Error(
              'Supervised archive search does not match its registered actor/task',
            )
          return p.searchContextArchive!({
            actor,
            userInputId: registered.userInputId,
            query: input.query,
            limit: input.limit,
            sourceRunIds: input.sourceRunIds,
          })
        }
      : undefined
  const getPlaybookValidationEvidence: AgentRuntimeDeps['getPlaybookValidationEvidence'] =
    (actor) =>
      p.getPlaybookValidationEvidence?.(requireActor(actor)) ??
      Promise.resolve(undefined)
  const resolveRunOutcome: AgentRuntimeDeps['resolveRunOutcome'] =
    p.resolveRunOutcome
      ? (input) => {
          const owned = actors.get(input.runId)
          if (!owned) throw new Error('Unregistered supervised outcome actor')
          return p.resolveRunOutcome!({ ...input, ancestorRunIds: owned.ancestors })
        }
      : undefined
  // The socket peer can request a check but cannot supply a path, actor,
  // snapshot or alternate owner. The original registered child is required.
  const checkSpecialistReadGaps = reviewAssignment && p.checkSpecialistReadGaps
    ? () => p.checkSpecialistReadGaps!({
        actor: requireActor(initialActor),
        files: reviewAssignment.files,
        ...(reviewAssignment.lines ? { lines: reviewAssignment.lines } : {}),
      })
    : undefined
  return {
    startAgentRun,
    resolveRunOutcome,
    checkSpecialistReadGaps,
    onExecutionActionStart,
    synchronizeWorkspace,
    receiveRunSteering,
    agentMailbox,
    requestToolCall,
    requestMcpToolData,
    requestFiles,
    requestOptionalFile,
    authorizeToolRead,
    ...(onNativeToolObservation ? { onNativeToolObservation } : {}),
    prepareRepositoryContext,
    resolveMemoryAuthority,
    readContextArchiveBodyPage,
    searchContextArchive,
    getPlaybookValidationEvidence,
    classifyPlaybookTerminalActions: p.classifyPlaybookTerminalActions,
  }
}

export function getAgentRuntimeImpl(
  params: {
    logger?: Logger
    apiKey: string
    hostServices?: RunHostServices
    /** Run-local native/FS composition inputs; never read from agent or tool config. */
    librarianCheckoutHost?: LibrarianCheckoutHost
    requestAdmissionStore?: RequestAdmissionStore
    promptCacheSessionId?: string
    spendingPolicy?: SpendingPolicy
    requestAdmissionAuthorityId?: string
    supervisedExecutionForRequest?: (
      request: SupervisedSpawnRequest,
    ) => ExecutionAdapterContext
    /** Root-only lookup of the already registered original spawning action. */
    executionForAction?: (
      identity: ToolExecutionIdentity,
    ) => ExecutionAdapterContext
    /** Root-owned infrastructure operation under the registered actor lifetime. */
    executionForActorOperation?: (
      actor: ExecutionActor,
    ) => ExecutionAdapterContext
    registerExecutionActor?: RegisterExecutionActor
    // SDK host-only binding for an already selected replayable-read recipe.
    pinnedWorkerRoot?: Readonly<{ runId: string; owns(): boolean }>
    bindReadPlanRoot?: (input: { agentId: string; userInputId: string | undefined; allocateRunId(): Promise<string | undefined> }) => Promise<string>
    onExecutionActionStart?: OnExecutionActionStart
    clientEnv?: ClientEnv
    /** P2-audit-fix-8: production crash-resume driver (additive-optional). */
    resumeDriver?: (report: RunResumeReport) => Promise<unknown>
  } & Pick<
    AgentRuntimeDeps,
    | 'journalWriter'
    | 'journalReader'
    | 'retainDetachedAgent'
    | 'onPlaybookGateOutcome'
    | 'onPlaybookShadowObservation'
    | 'onNativeToolObservation'
    | 'processSupervision'
    | 'spawnSupervised'
    | 'resolveRunOutcome'
    | 'readPlanStepOffset'
    | 'synchronizeWorkspace'
    | 'receiveRunSteering'
    | 'agentMailbox'
    | 'backgroundAgentLifecycle'
    | 'authorizeToolRead'
    | 'resolveGateWorkspace'
    | 'checkSpecialistReadGaps'
    | 'playbookGateMode'
    | 'prepareRepositoryContext'
    | 'getCompactionRecoveryPlan'
    | 'resolveMemoryAuthority'
    | 'readContextArchiveBodyPage'
    | 'searchContextArchive'
    | 'classifyPlaybookTerminalActions'
    | 'getPlaybookValidationEvidence'
  > &
    Pick<
      AgentRuntimeScopedDeps,
      | 'handleStepsLogChunk'
      | 'requestToolCall'
      | 'requestMcpToolData'
      | 'requestFiles'
      | 'requestOptionalFile'
      | 'fileSystem'
      | 'getFileSystemForActor'
      | 'fileFilter'
      | 'sendAction'
      | 'sendSubagentChunk'
    >,
): AgentRuntimeImplDeps {
  const {
    logger,
    apiKey,
    clientEnv = params.hostServices
      ? capturedClientEnv(params.hostServices.provider.credentialEnvironment)
      : clientEnvDefault,
    journalWriter,
    journalReader,
    onPlaybookGateOutcome,
    onPlaybookShadowObservation,
    onNativeToolObservation,
    resumeDriver,
    processSupervision,
    spawnSupervised,
    handleStepsLogChunk,
    requestToolCall,
    requestMcpToolData,
    requestFiles,
    requestOptionalFile,
    fileSystem,
    fileFilter,
    sendAction,
    sendSubagentChunk,
  } = params

  const trackSdkRuntimeEvent: TrackEventFn = () => {
    return
  }
  const baseLlmDeps = params.hostServices?.llm
  const llmDeps = baseLlmDeps
    ? {
        ...baseLlmDeps,
        requestAdmission: params.requestAdmissionStore ?? baseLlmDeps.requestAdmission,
        promptCacheSessionId: params.promptCacheSessionId,
      }
    : baseLlmDeps
  const withAdmission = <T extends Record<string, unknown>>(p: T): T => {
    if (params.pinnedWorkerRoot && !params.pinnedWorkerRoot.owns())
      throw new Error('Workspace worker no longer owns its admission.')
    return {
      ...p,
      ...(params.spendingPolicy
        ? { spendingPolicy: params.spendingPolicy }
        : {}),
      ...(params.requestAdmissionAuthorityId
        ? {
            requestAdmissionAuthorityId: params.requestAdmissionAuthorityId,
          }
        : {}),
    } as T
  }
  const boundStream: typeof promptAiSdkStream = (p) =>
    promptAiSdkStream(withAdmission(p), llmDeps)
  const boundPlain: typeof promptAiSdk = (p) =>
    promptAiSdk(withAdmission(p), llmDeps)
  const boundStructured: typeof promptAiSdkStructured = (p) =>
    promptAiSdkStructured(withAdmission(p), llmDeps)
  const boundContextWindow: typeof resolveModelContextWindow = (p) =>
    resolveModelContextWindow({
      ...p,
      ...(params.hostServices
        ? {
            loadedConfig: getCapturedProviderConfig(
              params.hostServices.provider.snapshot,
            ),
          }
        : {}),
    })
  const localActors = new Map<
    string,
    { actor: ExecutionActor; ancestorRunIds: readonly string[] }
  >()
  const localSpawnContexts = new Map<
    string,
    { identity: ToolExecutionIdentity; context: ExecutionAdapterContext }
  >()
  const localOperationContexts = new Map<string, ExecutionAdapterContext>()
  const boundStartAgentRun: StartAgentRunFn = async (input) => {
    if (!params.registerExecutionActor) return localStartAgentRun(input)
    // loopAgentSteps receives this identity through the runtime-owned spawn
    // context, before it replaces the parent actor with the child's new run.
    const runtimeInput = input as typeof input & {
      agentState?: { agentId?: unknown }
      userInputId?: string
      executionIdentity?: ToolExecutionIdentity
      executionHostOperation?: ExecutionHostOperationOrigin
    }
    const agentId = runtimeInput.agentState?.agentId
    if (
      !nonemptyExecutionId(agentId) ||
      !Array.isArray(input.ancestorRunIds) ||
      input.ancestorRunIds.some((value) => !nonemptyExecutionId(value))
    )
      throw new Error(
        'Runtime actor registration requires actual state and ancestry',
      )
    const ancestorRunIds = Object.freeze([...input.ancestorRunIds])
    const parent = localActors.get(ancestorRunIds.at(-1) ?? '')
    let executionContext: ExecutionAdapterContext | undefined
    let executionSignal: AbortSignal | undefined
    if (ancestorRunIds.length) {
      const identity = runtimeInput.executionIdentity,
        origin = runtimeInput.executionHostOperation
      if (
        !parent ||
        JSON.stringify(ancestorRunIds) !==
          JSON.stringify([...parent.ancestorRunIds, parent.actor.runId])
      )
        throw new Error(
          'In-process child lacks its registered spawning actor and ancestry',
        )
      if (origin) {
        if (
          identity ||
          !matchesHostOperation(origin, parent.actor, input.agentId)
        )
          throw new Error(
            'In-process host-operation origin does not match its registered parent',
          )
        const key = actorKey(parent.actor)
        executionContext =
          localOperationContexts.get(key) ??
          params.executionForActorOperation?.(parent.actor)
        if (executionContext) localOperationContexts.set(key, executionContext)
      } else {
        if (!identity || actorKey(identity) !== actorKey(parent.actor))
          throw new Error(
            'In-process child lacks its registered spawning actor and ancestry',
          )
        const key = actionKey(identity)
        const existing = localSpawnContexts.get(key)
        if (existing && !sameIdentity(existing.identity, identity))
          throw new Error(
            'Original spawning action identity changed after registration',
          )
        executionContext =
          existing?.context ?? params.executionForAction?.(identity)
        if (executionContext && !existing)
          localSpawnContexts.set(key, {
            identity: Object.freeze({
              ...identity,
              basis: Object.freeze({ ...identity.basis }),
            }),
            context: executionContext,
          })
      }
      if (!executionContext)
        throw new Error(
          'In-process child spawning action context is unavailable',
        )
      executionSignal = executionContext.execution.signal
      if (!executionSignal)
        throw new Error(
          'In-process child spawning action signal is unavailable',
        )
      executionSignal.throwIfAborted()
      executionContext.signal?.throwIfAborted()
    } else if (
      runtimeInput.executionIdentity ||
      runtimeInput.executionHostOperation
    ) {
      throw new Error('Root actor cannot adopt a child spawning identity')
    }
    if (params.pinnedWorkerRoot && (ancestorRunIds.length !== 0 || !params.pinnedWorkerRoot.owns()))
      throw new Error('Workspace worker ownership is unavailable.')
    const runId = params.pinnedWorkerRoot?.runId ?? (ancestorRunIds.length === 0 && params.bindReadPlanRoot
      ? await params.bindReadPlanRoot({ agentId, userInputId: runtimeInput.userInputId, allocateRunId: async () => (await localStartAgentRun(input)) ?? undefined })
      : await localStartAgentRun(input))
    if (runId) {
      executionSignal?.throwIfAborted()
      executionContext?.signal?.throwIfAborted()
      const actor = Object.freeze({
        runId,
        rootRunId: ancestorRunIds[0] ?? runId,
        agentId,
      })
      params.registerExecutionActor({
        actor,
        agentType: input.agentId,
        userInputId: runtimeInput.userInputId,
        parentActor: parent?.actor,
        executionContext,
        ancestorRunIds,
      })
      localActors.set(runId, { actor, ancestorRunIds })
    }
    return runId
  }
  const supervisedContexts = new WeakMap<
    SupervisedSpawnRequest,
    ExecutionAdapterContext
  >()
  const supervisedExecutionForRequest = (request: SupervisedSpawnRequest) => {
    const existing = supervisedContexts.get(request)
    if (existing) return existing
    const context = params.supervisedExecutionForRequest?.(request)
    if (!context) {
      if (params.hostServices)
        throw new Error(
          'Supervised execution requires a registered parent action',
        )
      return undefined
    }
    const derived = context.execution.derive({
      memoKey: 'supervised.action',
      limit:
        request.timeoutMs === undefined
          ? { kind: 'unbounded' }
          : { kind: 'finite', durationMs: request.timeoutMs },
    })
    if (!derived.ok) throw new Error(derived.cause)
    const bounded = Object.freeze({
      ...context,
      execution: derived.value,
      signal: derived.value.signal,
    })
    supervisedContexts.set(request, bounded)
    return bounded
  }

  const resolveRunOutcome = params.resolveRunOutcome
  const supervisionEnv = params.hostServices?.provider.credentialEnvironment ?? getSystemProcessEnv()
  const requestedSupervision = supervisionEnv.OPENBUFF_PROCESS_SUPERVISION?.trim().toLowerCase() ?? ''
  const supervision = processSupervision ?? (
    requestedSupervision === 'require' ? 'require'
      : isProcessSupervisionEnabled(supervisionEnv) ? 'prefer' : 'off'
  )
  const supervisionEnabled = supervision !== false && supervision !== 'off'
  // Without an explicit option, injected adapters still depend on the SDK's
  // launchability check, preserving the legacy implicit-injection behavior.
  const hasExplicitAdapter = !!spawnSupervised && processSupervision !== undefined
  const canLaunch = supervisionEnabled && (hasExplicitAdapter || isSupervisedSpawnSupported())
  if (supervisionEnabled && !canLaunch && (processSupervision !== undefined ||
    PROCESS_SUPERVISION_ON.test(requestedSupervision) || requestedSupervision === 'prefer' || supervision === 'require')) {
    const supervisionLogger = logger ?? noopLogger
    supervisionLogger.warn({ mode: supervision === 'require' ? 'require' : 'prefer' },
      supervision === 'require' ? 'Required process supervision is unavailable; subagent launches will be refused.'
        : 'Process supervision was requested but is unavailable; preferred subagents will run in-process.')
  }
  // Librarian has no supervised or preference-based in-process fallback. Its
  // authority is bound only to the exact run-local callback, not bridge deps.
  const librarianSpawnActions = new WeakSet<ToolExecutionIdentity>()
  const librarian = params.hostServices && params.librarianCheckoutHost &&
    params.executionForAction && params.registerExecutionActor && params.onExecutionActionStart &&
    params.getFileSystemForActor && !params.pinnedWorkerRoot && !params.bindReadPlanRoot && !fileFilter &&
    !supervisionEnabled
    ? createLibrarianClonePreflight({
        host: params.hostServices,
        checkoutHost: params.librarianCheckoutHost,
        registeredSpawn(identity) {
          const actor = localActors.get(identity.runId)?.actor
          return actor && actorKey(actor) === actorKey(identity) && librarianSpawnActions.has(identity)
            ? params.executionForAction!(identity) : undefined
        },
        fileSystemForActor: params.getFileSystemForActor,
      })
    : undefined
  if (librarian) bindLibrarianClonePreflight(boundStartAgentRun, librarian)
  const onExecutionActionStart: OnExecutionActionStart | undefined = librarian
    ? async (start) => {
        await params.onExecutionActionStart!(start)
        if (start.toolName === 'spawn_agents' || start.toolName === 'spawn_agent_inline')
          librarianSpawnActions.add(start.identity)
      }
    : params.onExecutionActionStart
  return {
    readPlanStepOffset: params.readPlanStepOffset,
    onExecutionActionStart,
    synchronizeWorkspace: params.synchronizeWorkspace,
    authorizeToolRead: params.authorizeToolRead,
    ...(resolveRunOutcome
      ? {
          resolveRunOutcome: (input) => {
            const registered = localActors.get(input.runId)
            return registered
              ? resolveRunOutcome({
                  ...input,
                  ancestorRunIds: registered.ancestorRunIds,
                })
              : input.outcome
          },
        }
      : {}),
    // Environment
    clientEnv,
    ciEnv: getCiEnv(params.hostServices?.provider.credentialEnvironment),

    // Database
    getUserInfoFromApiKey: localGetUserInfoFromApiKey,
    fetchAgentFromDatabase: localFetchAgentFromDatabase,
    startAgentRun: boundStartAgentRun,
    finishAgentRun: localFinishAgentRun,
    addAgentStep: localAddAgentStep,

    // Billing
    consumeCreditsWithFallback: localConsumeCreditsWithFallback,

    // LLM
    promptAiSdkStream: boundStream,
    promptAiSdk: boundPlain,
    promptAiSdkStructured: boundStructured,
    resolveModelContextWindow: boundContextWindow,

    // Mutable State
    databaseAgentCache,

    // Analytics
    trackEvent: trackSdkRuntimeEvent,

    // Other
    logger: logger ?? noopLogger,
    fetch: globalThis.fetch,

    // Durable run journal (P2-T2). Additive-optional: the keys are present
    // ONLY when a journal is actually wired (conditional spreads), so a run
    // without a journal carries no journal fields at all and stays
    // byte-identical to today.
    ...(journalWriter ? { journalWriter } : {}),
    ...(journalReader ? { journalReader } : {}),
    ...(params.retainDetachedAgent ? { retainDetachedAgent: params.retainDetachedAgent } : {}),

    // Fire-and-forget playbook counter persistence; absent = no reporting.
    ...(onPlaybookGateOutcome ? { onPlaybookGateOutcome } : {}),
    ...(onPlaybookShadowObservation ? { onPlaybookShadowObservation } : {}),
    ...(onNativeToolObservation ? { onNativeToolObservation } : {}),

    // P2-audit-fix-8: production resume driver. Additive-optional exactly
    // like the journal deps above: the key exists ONLY when the caller wired
    // one, so the default run's deps carry no resumeDriver field at all.
    ...(resumeDriver ? { resumeDriver } : {}),

    // Keep the legacy enabled-deps shape while carrying declined policies to dispatch.
    ...(supervisionEnabled && !canLaunch ? {
      processSupervision: supervision === 'require' ? 'require' as const : 'prefer' as const,
      supervisionUnavailableReason: 'launcher-unavailable' as const,
    } : {}),
    ...(canLaunch
      ? {
          processSupervision: supervision === 'require' ? 'require' as const : true,
          spawnSupervised:
            spawnSupervised ??
            // P2-T8b: the default seam now carries the parent-side RPC handler
            // table built from the deps available in THIS scope, so the
            // supervised child runs the REAL agent loop over the sandbox Unix
            // socket instead of degrading to 'unsupported-deps'. The handler
            // table is constructed only on this flag-on branch (the flag-off
            // path never evaluates it and stays byte-identical). The parent's
            // own apiKey/logger/trackEvent/database stubs are stamped into
            // every bridged request; scoped client deps (sendAction,
            // requestToolCall, ...) flow through unchanged.
            buildJoinedSpawnSupervised(
              buildSupervisedChildEnvSeedFromSystemEnv(
                params.hostServices?.provider.credentialEnvironment,
                params.hostServices !== undefined,
              ),
              // P2-T8b lazy-load discipline: the handler table is supplied as
              // a THUNK, so this composition root never statically imports
              // parent-bridge-server.ts (node:net + zod-from-json-schema);
              // both the bridge module and the table construction are
              // evaluated only on the flag-on spawn path (see
              // supervised-spawn.ts ParentBridgeHandlersSource).
              async (request) => {
                const executionContext = supervisedExecutionForRequest(request)
                if (
                  executionContext &&
                  (!params.onExecutionActionStart ||
                    !params.registerExecutionActor)
                )
                  throw new Error(
                    'Supervised execution actor registration is unavailable',
                  )
                const executionScope = executionContext
                  ? createSupervisedExecutionScope({
                      request,
                      executionContext,
                      onExecutionActionStart: params.onExecutionActionStart!,
                      registerExecutionActor: params.registerExecutionActor!,
                      onNativeToolObservation: params.onNativeToolObservation,
                      resolveRunOutcome: params.resolveRunOutcome,
                      checkSpecialistReadGaps: params.checkSpecialistReadGaps,
                      synchronizeWorkspace: params.synchronizeWorkspace,
                      receiveRunSteering: params.receiveRunSteering,
                      agentMailbox: params.agentMailbox,
                      prepareRepositoryContext: params.prepareRepositoryContext,
                      resolveMemoryAuthority: params.resolveMemoryAuthority,
                      readContextArchiveBodyPage:
                        params.readContextArchiveBodyPage,
                      searchContextArchive: params.searchContextArchive,
                      classifyPlaybookTerminalActions:
                        params.classifyPlaybookTerminalActions,
                      getPlaybookValidationEvidence:
                        params.getPlaybookValidationEvidence,
                      executionForAction: params.executionForAction,
                      executionForActorOperation:
                        params.executionForActorOperation,
                      startAgentRun: localStartAgentRun,
                      requestToolCall,
                      requestMcpToolData,
                      requestFiles,
                      requestOptionalFile,
                      authorizeToolRead: params.authorizeToolRead,
                    })
                  : undefined
                if (params.resolveMemoryAuthority && !executionScope)
                  throw new Error(
                    'Supervised memory source selection requires registered actor lineage',
                  )
                const { buildSupervisedBridgeHandlers } =
                  await import('@codebuff/agent-runtime/supervision/parent-bridge-server')
                const { createMcpBridgeScope } =
                  await import('@codebuff/common/mcp/provenance')
                return buildSupervisedBridgeHandlers(
                  {
                    promptAiSdkStream: boundStream,
                    promptAiSdk: boundPlain,
                    promptAiSdkStructured: boundStructured,
                    sendAction,
                    requestToolCall:
                      executionScope?.requestToolCall ?? requestToolCall,
                    onExecutionActionStart:
                      executionScope?.onExecutionActionStart,
                    onNativeToolObservation:
                      executionScope?.onNativeToolObservation,
                    synchronizeWorkspace: executionScope?.synchronizeWorkspace,
                    receiveRunSteering: executionScope?.receiveRunSteering,
                    agentMailbox: executionScope?.agentMailbox,
                    authorizeToolRead:
                      executionScope?.authorizeToolRead ??
                      params.authorizeToolRead,
                    prepareRepositoryContext:
                      executionScope?.prepareRepositoryContext,
                    resolveMemoryAuthority:
                      executionScope?.resolveMemoryAuthority,
                    readContextArchiveBodyPage:
                      executionScope?.readContextArchiveBodyPage,
                    searchContextArchive: executionScope?.searchContextArchive,
                    classifyPlaybookTerminalActions:
                      executionScope?.classifyPlaybookTerminalActions,
                    getPlaybookValidationEvidence:
                      executionScope?.getPlaybookValidationEvidence,
                    requestFiles: executionScope?.requestFiles ?? requestFiles,
                    requestOptionalFile:
                      executionScope?.requestOptionalFile ??
                      requestOptionalFile,
                    requestMcpToolData:
                      executionScope?.requestMcpToolData ?? requestMcpToolData,
                    handleStepsLogChunk,
                    sendSubagentChunk,
                    trackEvent: trackSdkRuntimeEvent,
                    fetch: globalThis.fetch,
                    startAgentRun:
                      executionScope?.startAgentRun ?? localStartAgentRun,
                    ...(executionScope && journalWriter?.appendDurable && request.child && request.ancestorRunIds?.at(-1) ? {
                      journalWriter,
                      journalOwner: {
                        id: `supervised:${request.child.agentId}`,
                        parentRunId: request.ancestorRunIds.at(-1)!,
                      },
                    } : {}),
                    finishAgentRun: localFinishAgentRun,
                    resolveRunOutcome: executionScope?.resolveRunOutcome,
                    checkSpecialistReadGaps: executionScope?.checkSpecialistReadGaps,
                    addAgentStep: localAddAgentStep,
                    fetchAgentFromDatabase: localFetchAgentFromDatabase,
                    consumeCreditsWithFallback: localConsumeCreditsWithFallback,
                    apiKey,
                    logger: logger ?? noopLogger,
                  },
                  {
                    mcpScope: createMcpBridgeScope(request),
                    readCapabilityProjectId: (
                      request.fileContext as
                        | { projectRoot?: string }
                        | undefined
                    )?.projectRoot,
                  },
                )
              },
              {
                // P2-T8c: a BOUNDED restart policy so production callers get
                // automatic bounded retries on transport-level child crashes.
                // maxAttempts is passed EXPLICITLY (never a default that could
                // silently become unbounded); on a deterministic crash the
                // loop stops after this many restarts and returns the last
                // settled result. This option rides INSIDE the flag-on branch
                // only — the flag-off seam never calls buildDefaultSpawnSupervised
                // and stays byte-identical.
                restart: { maxAttempts: 3 },
                prepareSelfExecTarget:
                  params.hostServices?.prepareSupervisedSelfExec,
                executionForRequest:
                  params.hostServices || params.supervisedExecutionForRequest
                    ? (request) => {
                        const context = supervisedExecutionForRequest(request)
                        if (!context)
                          throw new Error(
                            'Supervised execution requires a registered parent action',
                          )
                        return context
                      }
                    : undefined,
              },
            ),
        }
      : {}),

    playbookGateMode:
      params.playbookGateMode ??
      resolvePlaybookGateMode(
        params.hostServices?.provider.snapshot.inputs.environment ?? clientEnv,
      ),
    resolveGateWorkspace: params.resolveGateWorkspace,
    checkSpecialistReadGaps: params.checkSpecialistReadGaps,
    prepareRepositoryContext: params.prepareRepositoryContext,
    getCompactionRecoveryPlan: params.getCompactionRecoveryPlan,
    receiveRunSteering: params.receiveRunSteering,
    agentMailbox: params.agentMailbox,
    backgroundAgentLifecycle: params.backgroundAgentLifecycle,
    resolveMemoryAuthority: params.resolveMemoryAuthority,
    readContextArchiveBodyPage: params.readContextArchiveBodyPage,
    searchContextArchive: params.searchContextArchive,
    classifyPlaybookTerminalActions: params.classifyPlaybookTerminalActions,
    getPlaybookValidationEvidence: params.getPlaybookValidationEvidence,

    // Client (WebSocket)
    handleStepsLogChunk,
    requestToolCall,
    requestMcpToolData,
    requestFiles,
    requestOptionalFile,
    fileSystem,
    getFileSystemForActor: params.getFileSystemForActor,
    fileFilter,
    sendAction,
    sendSubagentChunk,

    apiKey,
  }
}

const localUser = {
  id: LOCAL_MODE_USER_ID,
  email: LOCAL_MODE_USER_EMAIL,
  discord_id: null,
  stripe_customer_id: null,
  banned: false,
  created_at: new Date(0),
}

const localGetUserInfoFromApiKey: GetUserInfoFromApiKeyFn = async <
  T extends UserColumn,
>({
  fields,
}: GetUserInfoFromApiKeyInput<T>) => {
  return Object.fromEntries(
    fields.map((field) => [field, localUser[field]]),
  ) as { [K in T]: (typeof localUser)[K] }
}

const localFetchAgentFromDatabase: FetchAgentFromDatabaseFn = async ({
  parsedAgentId,
  logger,
}) => {
  logger.debug(
    { parsedAgentId },
    'Local mode: skipping remote agent registry lookup',
  )
  return null
}

const localStartAgentRun: StartAgentRunFn = async () =>
  `local-run-${crypto.randomUUID()}`

const localFinishAgentRun: FinishAgentRunFn = async () => {}

// P2-T8b: hoisted from the inline seam arrow so the supervised-bridge handler
// table references the SAME billing stub the deps object exposes.
const localConsumeCreditsWithFallback: ConsumeCreditsWithFallbackFn =
  async () =>
    success({
      chargedToOrganization: false,
    })

const localAddAgentStep: AddAgentStepFn = async () =>
  `local-step-${crypto.randomUUID()}`

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
