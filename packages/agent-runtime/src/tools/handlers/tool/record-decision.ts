import { createHash } from 'node:crypto'

import { realClock } from '@codebuff/common/deps/real-runtime-deps'
import { normalizeRecordDecisionEvidencePath } from '@codebuff/common/tools/params/tool/record-decision'
import { taskMemoryDraftV1Schema } from '@codebuff/common/types/task-memory'
import { hasDecisionRationale } from '@codebuff/common/util/decision-rationale'
import { jsonToolResult } from '@codebuff/common/util/messages'

import { recordMemoryDecision } from '../../../orchestration/discovery-coordinator'
import { commitTaskMemory } from '../../../util/task-memory'

import type { CodebuffToolHandlerFunction } from '../handler-function-type'
import type {
  CodebuffToolCall,
  CodebuffToolOutput,
} from '@codebuff/common/tools/list'
import type { Clock } from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { AgentState } from '@codebuff/common/types/session-state'

type ToolName = 'record_decision'

function errorOutput(message: string): {
  output: CodebuffToolOutput<ToolName>
} {
  return { output: jsonToolResult({ errorMessage: message }) }
}

const SUPERSEDES_ERROR =
  'record_decision: supersedes must contain 1..16 observation id strings of at most 128 characters.'
const normalizeText = (text: string) =>
  text.toLowerCase().replace(/\s+/g, ' ').trim()

export const handleRecordDecision = (async (params: {
  previousToolCallFinished: Promise<void>
  toolCall: CodebuffToolCall<ToolName>
  agentState: AgentState
  agentTemplate?: { programmaticConfig?: Record<string, unknown> }
  fileProcessingState?: Pick<AgentState, 'readAuthorizationsByPath' | 'readAuthorizationHashesByPath'>
  logger?: Logger
  clock?: Clock
}): Promise<{ output: CodebuffToolOutput<ToolName> }> => {
  const { previousToolCallFinished, toolCall, agentState, logger } = params
  await previousToolCallFinished
  const observedAt = (params.clock ?? realClock).now()
  try {
    const input = toolCall.input
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    const kind = input.kind ?? 'decision'
    if (kind !== 'decision' && kind !== 'fact' && kind !== 'constraint') {
      return errorOutput('record_decision: invalid record kind.')
    }
    if (text.length === 0 || text.length > 1024) {
      return errorOutput('record_decision: text must be 1..1024 characters.')
    }
    if (kind !== 'fact' && !hasDecisionRationale(text)) {
      return errorOutput(
        'record_decision: a decision/constraint must state a rationale (>=24 chars and include reasoning such as: because, since, so that, in order to, to avoid, rather than, instead of, chosen over, due to, rejected).',
      )
    }
    if (input.excerpt !== undefined && typeof input.excerpt !== 'string') {
      return errorOutput('record_decision: excerpt must be text.')
    }
    const excerpt = input.excerpt?.trim() || undefined
    if (excerpt && excerpt.length > 1024) {
      return errorOutput(
        'record_decision: excerpt must be at most 1024 characters.',
      )
    }
    if (
      !Array.isArray(input.evidenceSelectors) ||
      input.evidenceSelectors.length < 1 ||
      input.evidenceSelectors.length > 32
    ) {
      return errorOutput(
        'record_decision: evidenceSelectors must contain 1..32 entries.',
      )
    }
    const paths = new Set<string>()
    for (const selector of input.evidenceSelectors) {
      const path =
        typeof selector === 'string'
          ? normalizeRecordDecisionEvidencePath(selector)
          : undefined
      if (!path) {
        return errorOutput(
          'record_decision: evidence selectors must be allowed project-relative paths without traversal or globs.',
        )
      }
      paths.add(path)
    }
    const evidenceSelectors = [...paths]
    if (params.agentTemplate?.programmaticConfig?.requireObservedDecisionCitations === true) {
      // The live tool call owns read evidence before it is mirrored into the
      // serializable actor state at the end of a step.
      const readEvidence = params.fileProcessingState ?? agentState
      const allowedReads = readEvidence.readAuthorizationsByPath ?? {}
      const readHashes = readEvidence.readAuthorizationHashesByPath ?? {}
      if (evidenceSelectors.some((path) => !Object.hasOwn(allowedReads, path) ||
          allowedReads[path] !== true || !Object.hasOwn(readHashes, path) || !readHashes[path])) {
        return errorOutput('record_decision: read every cited path using read_files.paths before recording this unverified observation.')
      }
    }
    let supersedes: string[] | undefined
    if (input.supersedes !== undefined) {
      if (
        !Array.isArray(input.supersedes) ||
        input.supersedes.length < 1 ||
        input.supersedes.length > 16
      ) {
        return errorOutput(SUPERSEDES_ERROR)
      }
      const targets = input.supersedes.map((id) =>
        typeof id === 'string' ? id.trim() : '',
      )
      if (targets.some((id) => id.length === 0 || id.length > 128)) {
        return errorOutput(SUPERSEDES_ERROR)
      }
      supersedes = [...new Set(targets)]
    }

    // In-process siblings can start from the exact same frozen (or unfrozen)
    // inherited node. Read the live revision and publish synchronously: no
    // await or in-place changes between taking this basis and assigning it.
    const current = agentState.taskMemory
    const draft = current ?? taskMemoryDraftV1Schema.parse({ schemaVersion: 1 })
    const prefix = `[${kind}] `
    const record = prefix + text
    const normalized = normalizeText(text)
    const duplicate = draft.decisions.some(
      (item) =>
        item.startsWith(prefix) &&
        normalizeText(item.slice(prefix.length)) === normalized,
    )
    let evidenceId: string | undefined
    if (!duplicate || supersedes !== undefined) {
      // Actor + call identity avoids sibling collisions at the same clock tick;
      // revision distinguishes multiple local commits of the same call ID.
      evidenceId =
        'decision:' +
        createHash('sha256')
          .update(
            JSON.stringify([
              agentState.runId,
              agentState.agentId,
              toolCall.toolCallId,
              current?.revision ?? -1,
              observedAt,
            ]),
          )
          .digest('hex')
      const firstPath = evidenceSelectors[0]
      agentState.taskMemory = commitTaskMemory({
        current,
        expectedRevision: current?.revision ?? -1,
        now: observedAt,
        draft: {
          ...draft,
          decisions: duplicate ? draft.decisions : [...draft.decisions, record],
          evidence: [
            ...draft.evidence,
            {
              id: evidenceId,
              kind:
                kind === 'constraint'
                  ? 'requirement'
                  : kind === 'fact'
                    ? 'note'
                    : 'decision',
              summary: [
                record,
                `Citations (unverified): ${evidenceSelectors.join(', ')}`,
                ...(excerpt ? [`Excerpt: ${excerpt}`] : []),
              ]
                .join('\n')
                .slice(0, 2000),
              // This legacy field orders entries; no freshness hash or V2
              // verification is minted from model-selected paths or text.
              verifiedAt: observedAt,
              ...(firstPath && firstPath.length <= 1000
                ? { path: firstPath, source: firstPath }
                : {}),
              ...(supersedes ? { supersedes } : {}),
            },
          ],
        },
      })
      if (
        !agentState.taskMemory.evidence.some((item) => item.id === evidenceId)
      )
        evidenceId = undefined
    }
    if (!duplicate && kind === 'decision') recordMemoryDecision(agentState)
    if (!duplicate) {
      try {
        logger?.debug(
          { kind, evidenceCount: evidenceSelectors.length },
          'Recorded decision',
        )
      } catch {
        /* Logging cannot undo the local revision. */
      }
    }
    return {
      output: jsonToolResult({
        message: duplicate
          ? 'Session already contains this record; duplicate text skipped.'
          : `Recorded ${kind} in session memory with ${evidenceSelectors.length} unverified citation(s).`,
        kind,
        evidenceCount: duplicate ? 0 : evidenceSelectors.length,
        text,
        evidenceSelectors,
        ...(excerpt ? { excerpt } : {}),
        ...(supersedes ? { supersedes } : {}),
        session: {
          status: duplicate ? 'duplicate' : 'recorded',
          revision: agentState.taskMemory!.revision,
          ...(evidenceId ? { evidenceId } : {}),
          evidenceStatus: 'unverified_citations',
        },
        // The native executor alone can upgrade this with an authenticated host receipt.
        durability: { status: 'unavailable' },
      }),
    }
  } catch (error) {
    logger?.debug({ error }, 'record_decision failed to publish local memory')
    return errorOutput('record_decision: failed to record decision.')
  }
}) satisfies CodebuffToolHandlerFunction<ToolName>
