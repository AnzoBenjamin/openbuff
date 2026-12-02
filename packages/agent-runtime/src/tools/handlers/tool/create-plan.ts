import { posix } from 'node:path'

import { withWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'
import { getSandboxProjectRoot } from '@codebuff/common/util/filesystem-sandbox'
import {
  getSessionDirForArtifact,
  getSessionSlugForArtifact,
  isSessionPlanPath,
  nextPlanState,
  normalizePlanPath,
  STATE_FILENAME,
  validatePlanArtifactPath as sharedValidatePlanArtifactPath,
  type PlanArtifactName,
} from '@codebuff/common/util/plan-artifacts'
import {
  capturedPlanRoot,
  PlanMutationError,
  withPlanSessionMutation,
} from '@codebuff/common/util/plan-session-mutation'

import { postStreamProcessing } from './write-file'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type { FileProcessingState } from './write-file'
import type {
  ClientToolCall,
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { Logger } from '@codebuff/common/types/contracts/logger'

const TASK_MARKER_RE = /^\s*[-*]\s*\[[ xX]\]/gm
const NONTRIVIAL_CONTENT_LENGTH = 500

/**
 * Validate a create_plan path. Delegates to the centralized durable plan
 * artifact policy in @codebuff/common.
 */
export function validatePlanArtifactPath(path: string): string | null {
  return sharedValidatePlanArtifactPath(path)
}

/**
 * Decide whether a create_plan write to a durable session PLAN.md is
 * "non-trivial" enough that missing companion artifacts should be flagged.
 *
 * Heuristic: multiple task/status checkbox markers OR long enough content.
 */
export function isNonTrivialSessionPlan(
  path: string,
  content: string,
): boolean {
  if (!isSessionPlanPath(path)) return false
  const matches = content.match(TASK_MARKER_RE)
  if (matches && matches.length >= 2) return true
  return content.length >= NONTRIVIAL_CONTENT_LENGTH
}

/**
 * Build a warning string when a non-trivial session PLAN.md is being written
 * without companion STATUS.md / LESSONS.md changes queued in the same batch.
 * Returns null when no warning is needed.
 */
export function buildMissingCompanionWarning(params: {
  planPath: string
  planContent: string
  queuedPaths: string[]
}): string | null {
  const sessionDir = getSessionDirForArtifact(params.planPath)
  if (!sessionDir) return null
  if (!isNonTrivialSessionPlan(params.planPath, params.planContent)) return null

  const queued = new Set(params.queuedPaths.map((p) => normalizePlanPath(p)))
  const missing: string[] = []
  if (!queued.has(`${sessionDir}/STATUS.md`)) missing.push('STATUS.md')
  if (!queued.has(`${sessionDir}/LESSONS.md`)) missing.push('LESSONS.md')
  if (missing.length === 0) return null

  return `Warning: wrote a non-trivial ${sessionDir}/PLAN.md but did not also create/update ${missing
    .map((m) => `${sessionDir}/${m}`)
    .join(
      ' and ',
    )}. Durable plan sessions are most useful when STATUS.md and LESSONS.md are kept in sync. Update them with create_plan so STATUS.md/LESSONS.md stay in lockstep with PLAN.md.`
}

export const handleCreatePlan = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<'create_plan'>

  fileProcessingState: FileProcessingState
  logger: Logger
  fileContext?: { projectRoot?: string; fileTreeSource?: 'live' | 'virtual' }
  fileSystem?: { hostProcessView?: boolean }
  agentTemplate?: { programmaticConfig?: { planOnly?: boolean } }
  signal?: AbortSignal

  requestClientToolCall: (
    toolCall: ClientToolCall<'create_plan'>,
  ) => Promise<CodebuffToolOutput<'create_plan'>>
  writeToClient: (chunk: string) => void
}): Promise<{
  output: CodebuffToolOutput<'create_plan'>
}> => {
  const {
    fileProcessingState,
    logger,
    previousToolCallFinished,
    toolCall,
    requestClientToolCall,
    writeToClient,
  } = params
  const { path, plan } = toolCall.input
  const refuse = (errorCode: string, errorMessage: string) => ({
    output: [
      { type: 'json', value: { file: path, errorCode, errorMessage } },
    ] as CodebuffToolOutput<'create_plan'>,
  })
  const pathError = validatePlanArtifactPath(path)
  if (pathError) return refuse('plan_unsafe_path', pathError)
  if (params.agentTemplate?.programmaticConfig?.planOnly !== true) {
    return refuse(
      'plan_rewrite_disabled',
      'create_plan rewrites are disabled outside PLAN. Execute Plan cannot bypass task completion or revision authority.',
    )
  }
  if (
    params.fileContext?.fileTreeSource === 'virtual' ||
    (params.fileSystem && params.fileSystem.hostProcessView !== true)
  ) {
    return refuse(
      'plan_scope_unavailable',
      'create_plan requires a host-backed project filesystem.',
    )
  }

  const normalized = normalizePlanPath(path.trim()).replace(/^\.\//, '')
  const slug = getSessionSlugForArtifact(normalized)!
  const artifact = posix.basename(normalized) as PlanArtifactName
  try {
    const root = capturedPlanRoot(
      params.fileContext?.projectRoot,
      getSandboxProjectRoot(),
    )
    await previousToolCallFinished
    return await withPlanSessionMutation(
      root,
      slug,
      { create: true, signal: params.signal },
      async (session) => {
        const target = session.absolutePath(artifact)
        const before = session.read(artifact)
        const state = session.readState()
        const next = nextPlanState(
          slug,
          state,
          state ? {} : { status: 'draft' },
        )
        const warning = buildMissingCompanionWarning({
          planPath: normalized,
          planContent: plan,
          queuedPaths: Object.keys(fileProcessingState.promisesByPath),
        })
        const change = {
          tool: 'create_plan' as const,
          path: normalized,
          content: plan,
          messages: warning ? [warning] : [],
          toolCallId: toolCall.toolCallId,
        }
        const changePromise = Promise.resolve(change)
        ;(fileProcessingState.promisesByPath[normalized] ??= []).push(
          changePromise,
        )
        fileProcessingState.allPromises.push(changePromise)

        // Keep the normal host write result, file policy and receipt pipeline.
        // Fence host authorization to the exact physical artifact while holding
        // the same session lock used by update_plan_status.
        try {
          const output = await withWriterMutationConstraint(
            {
              allows: (candidate) => {
                try {
                  return (
                    candidate.portablePath === normalized &&
                    candidate.canonicalPath === target &&
                    session.absolutePath(artifact) === target
                  )
                } catch {
                  return false
                }
              },
            },
            () =>
              postStreamProcessing<'create_plan'>(
                change,
                fileProcessingState,
                writeToClient,
                requestClientToolCall,
              ),
          )
          const after = session.read(artifact)
          if (after && (!before || !before.equals(after))) {
            session.commit([
              [STATE_FILENAME, JSON.stringify(next, null, 2) + '\n'],
            ])
          } else if (before && !after) {
            throw new Error(
              'The delegated plan artifact disappeared during publication',
            )
          }
          return { output }
        } catch (error) {
          session.hold()
          throw error
        }
      },
    )
  } catch (error) {
    params.signal?.throwIfAborted()
    if (error instanceof PlanMutationError)
      return refuse(error.code, error.message)
    logger.warn({ error, path }, 'Could not confirm create_plan publication')
    return refuse(
      'plan_mutation_unconfirmed',
      'Could not confirm plan publication. Re-read the session before retrying.',
    )
  }
}) satisfies CodebuffToolHandlerFunction<'create_plan'>
