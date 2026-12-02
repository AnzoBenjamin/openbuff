import { computeValidationDependencyFingerprint } from '@codebuff/common/types/memory-playbook'
import {
  isContextArchiveBodyPageOutcome,
  pageContextArchiveBody,
} from '@codebuff/common/util/context-archive-body'
import {
  contextArchiveLocator,
  archivedVisibleMessageText,
  parseConversationArchiveKey,
} from '@codebuff/common/util/context-archive-message'
import {
  archiveSearchTerms,
  findArchiveMatchSpan,
} from '@codebuff/common/util/context-archive-spans'
import { userMessage } from '@codebuff/common/util/messages'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'

import { findActiveRequest } from './active-compaction-context'
import {
  archiveToolText,
  selectArchiveOriginal,
} from './context-archive-bodies'
import { countTokensJson } from './token-counter'

import type {
  ContextArchiveBodyReference,
  ContextArchiveConversationSelector,
} from '@codebuff/common/types/context-archive'
import type { AgentRuntimeDeps } from '@codebuff/common/types/contracts/agent-runtime'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'
import type { AgentState } from '@codebuff/common/types/session-state'
import type { UserMessage } from '@codebuff/common/types/messages/codebuff-message'

export const COMPACTION_RECOVERY_TAG = 'COMPACTION_RECOVERY'
const DEADLINE_MS = 1_250

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
const boundedText = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim()
    ? redactSecretValues(value.slice(0, max)).trim()
    : undefined
const boundedList = (value: unknown, max: number, chars: number): string[] =>
  Array.isArray(value)
    ? value
        .slice(0, max)
        .map((value) => boundedText(value, chars))
        .filter((value): value is string => !!value)
    : []

function parsePlan(value: unknown) {
  const data = record(value)
  const session = boundedText(data?.session, 128)
  if (!session) return undefined
  const task = record(data?.currentTask)
  const status = boundedText(task?.status, 40)
  const finished =
    !!status &&
    /^(?:completed|done|cancelled|canceled|superseded)$/i.test(
      status.replace(/[ _-]/g, ''),
    )
  return {
    session,
    phase: boundedText(data?.phase, 64),
    currentTask:
      task && !finished
        ? {
            id: boundedText(task.id, 80),
            title: boundedText(task.title, 240),
            status,
          }
        : undefined,
    requirements: boundedList(data?.requirements, 6, 260),
    blockers: boundedList(data?.blockers, 4, 240),
    nextAction: finished ? undefined : boundedText(data?.nextAction, 240),
    artifactPaths: boundedList(data?.artifactPaths, 4, 220),
  }
}

type SourceDeps = Pick<
  AgentRuntimeDeps,
  | 'readContextArchiveBodyPage'
  | 'searchContextArchive'
  | 'getCompactionRecoveryPlan'
  | 'getPlaybookValidationEvidence'
  | 'synchronizeWorkspace'
>

const PAGE_BYTES = 640
const MAX_LOCAL_SCAN_BYTES = 16 * 1024 * 1024

type ArchiveCandidate = {
  id: string
  name: string
  message?: ContextArchiveConversationSelector
  runId: string
  body: ContextArchiveBodyReference
  score: number
  offset: number
}

function findLocalArchiveCandidates(
  state: AgentState,
  query: string,
  sourceRunIds?: readonly string[],
) {
  const scope = new Set(
    (sourceRunIds ?? [])
      .slice(-16)
      .filter(
        (runId) =>
          typeof runId === 'string' &&
          runId.length > 0 &&
          runId.length <= 2_048,
      ),
  )
  const seen = new Set<string>()
  const candidates: ArchiveCandidate[] = []
  let scanned = 0
  for (const snapshot of [...(state.compactionArchive ?? [])].reverse()) {
    for (let index = snapshot.messages.length - 1; index >= 0; index--) {
      const message = snapshot.messages[index]
      const provenance = snapshot.provenance?.[index]
      const locator = contextArchiveLocator(message, provenance)
      const runId = provenance?.sourceRunId ?? snapshot.runId
      const body = provenance?.body
      if (!locator || !body || !runId || provenance?.conflict) continue
      if (!scope.has(runId) && (sourceRunIds !== undefined || scope.size >= 16))
        continue
      scope.add(runId)
      const key = JSON.stringify([runId, locator.id, body.sha256])
      if (seen.has(key)) continue
      const stored = state.contextArchiveBodies?.[body.bodyId]
      // A clipped snapshot is a search hint, not an exact byte coordinate.
      const original =
        stored &&
        stored.sha256 === body.sha256 &&
        stored.utf8Bytes === body.utf8Bytes
          ? stored.text
          : provenance?.kind === 'original'
            ? message.role === 'tool'
              ? archiveToolText(message)
              : archivedVisibleMessageText(message)
            : undefined
      if (
        original === undefined ||
        scanned + body.utf8Bytes > MAX_LOCAL_SCAN_BYTES
      )
        continue
      seen.add(key)
      scanned += body.utf8Bytes
      const span = findArchiveMatchSpan(original, query, PAGE_BYTES)
      if (span)
        candidates.push({
          ...locator,
          runId,
          body,
          score: span.score,
          offset: span.startByte,
        })
    }
  }
  return { scope, candidates }
}

async function readArchive(params: {
  item: ArchiveCandidate
  state: AgentState
  actor: ExecutionActor
  userInputId: string
  deps: SourceDeps
  now: number
}) {
  const { item, state, actor, userInputId, deps, now } = params
  const options = {
    sourceRunId: item.runId,
    expectedSha256: item.body.sha256,
    offsetBytes: item.offset,
    maxBytes: PAGE_BYTES,
  }
  if (
    deps.readContextArchiveBodyPage &&
    state.contextArchiveHydration !== 'in-memory-only'
  ) {
    const page = await deps.readContextArchiveBodyPage({
      actor,
      userInputId,
      toolCallId: item.id,
      ...options,
    })
    if (!isContextArchiveBodyPageOutcome(page)) return undefined
    if (page.status === 'ok') {
      if (
        page.toolCallId !== item.id ||
        page.toolName !== item.name ||
        page.runId !== item.runId ||
        page.sha256 !== item.body.sha256 ||
        page.utf8Bytes !== item.body.utf8Bytes ||
        page.startByte !== item.offset ||
        page.endByte - page.startByte > PAGE_BYTES
      )
        return undefined
      return {
        excerpt: boundedText(page.text, PAGE_BYTES),
        startByte: page.startByte,
        endByte: page.endByte,
      }
    }
    // Reuse only if this actor itself just captured the original. Never shadow a cutoff or denial.
    if (item.runId !== actor.runId || page.status !== 'missing')
      return undefined
  }
  const selected = selectArchiveOriginal(
    state.compactionArchive ?? [],
    item.id,
    { now, sourceRunId: item.runId, bodies: state.contextArchiveBodies },
  )
  if (!selected || !('body' in selected)) return undefined
  const page = pageContextArchiveBody(selected.body, options)
  return 'text' in page
    ? {
        excerpt: boundedText(page.text, PAGE_BYTES),
        startByte: page.startByte,
        endByte: page.endByte,
      }
    : undefined
}

export async function collectScopedArchiveExcerpts(params: {
  state: AgentState
  actor: ExecutionActor
  userInputId: string
  query: string
  sourceRunIds?: readonly string[]
  deps: SourceDeps
  now: number
}) {
  const { query, state, actor, userInputId, deps } = params
  const terms = archiveSearchTerms(query)
  if (!terms.length) return []
  const { candidates, scope } = findLocalArchiveCandidates(
    state,
    query,
    params.sourceRunIds,
  )
  if (
    scope.size &&
    state.contextArchiveHydration !== 'in-memory-only' &&
    deps.searchContextArchive
  ) {
    const durable = await safe(() =>
      deps.searchContextArchive!({
        query: terms.join(' ').slice(0, 512),
        limit: 6,
        sourceRunIds: [...scope],
        actor,
        userInputId,
      }),
    )
    for (const match of durable?.matches ?? []) {
      const offset = match.matchOffsetBytes
      if (
        !scope.has(match.runId) ||
        !match.body ||
        !Number.isSafeInteger(offset) ||
        offset! < 0 ||
        offset! >= match.body.utf8Bytes
      )
        continue
      const coverage = terms.filter((term) =>
        match.snippet.toLowerCase().includes(term),
      ).length
      candidates.push({
        id: match.toolCallId,
        runId: match.runId,
        name: match.toolName,
        message: parseConversationArchiveKey(match.toolCallId, match.toolName),
        body: match.body,
        score: coverage * 100,
        offset: offset!,
      })
    }
  }
  const attempted = new Set<string>()
  const selected = candidates
    .sort((a, b) => b.score - a.score)
    .filter((entry) => {
      const key = JSON.stringify([entry.runId, entry.id])
      if (attempted.has(key)) return false
      attempted.add(key)
      return true
    })
    .slice(0, 4)
  const pages = await Promise.all(
    selected.map((item) =>
      safe(async () => {
        const page = await readArchive({ ...params, item })
        if (
          !page?.excerpt ||
          !archiveSearchTerms(query).some((term) =>
            page.excerpt!.toLowerCase().includes(term),
          )
        )
          return undefined
        return {
          sourceRunId: item.runId,
          ...(item.message
            ? { message: item.message }
            : { toolCallId: item.id }),
          expectedSha256: item.body.sha256,
          excerpt: page.excerpt,
          startByte: page.startByte,
          endByte: page.endByte,
        }
      }),
    ),
  )
  return pages
    .filter((page): page is NonNullable<typeof page> => page !== undefined)
    .slice(0, 2)
}

const safe = async <T>(run: () => T | Promise<T>): Promise<T | undefined> => {
  try {
    return await run()
  } catch {
    return undefined
  }
}

/** One short, request-only recovery packet. None of its facts authorize a tool or grant gate credit. */
export async function prepareCompactionRecovery(params: {
  state: AgentState
  actor: ExecutionActor
  userInputId: string
  prompt?: string
  deps: SourceDeps
  signal: AbortSignal
  now: number
  maxTokens: number
  includeLegacyMemory: boolean
  sourceRunIds?: readonly string[]
}): Promise<UserMessage | undefined> {
  const { state, actor, userInputId, deps, signal, maxTokens } = params
  if (signal.aborted || maxTokens < 160) return undefined
  const memory = params.includeLegacyMemory ? state.taskMemory : undefined
  const query = `${params.prompt?.slice(0, 2000) ?? ''} ${memory?.goal?.slice(0, 600) ?? ''} ${memory?.requirements?.slice(0, 5).join(' ') ?? ''}`
  const currentRequest = findActiveRequest(state.messageHistory)
  // The exact protected request is a separate message. Don't re-copy it here.
  const intent = {
    protectedRequestPresent: !!currentRequest,
    goal: boundedText(memory?.goal, 300),
    requirements: boundedList(memory?.requirements, 5, 210),
    decisions: boundedList(memory?.decisions?.slice(-3), 3, 190),
    blockers: boundedList(memory?.blockers, 4, 200),
    nextAction: boundedText(memory?.nextActions?.at(-1), 220),
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let cancel: (() => void) | undefined
  const capture = async () => {
    const before = await safe(() => deps.synchronizeWorkspace?.(actor))
    const [plan, validation, pages] = await Promise.all([
      actor.rootRunId === actor.runId
        ? safe(async () =>
            parsePlan(
              await deps.getCompactionRecoveryPlan?.({ actor, userInputId }),
            ),
          )
        : undefined,
      safe(() => deps.getPlaybookValidationEvidence?.(actor)),
      collectScopedArchiveExcerpts({ ...params, query }),
    ])
    const after = await safe(() => deps.synchronizeWorkspace?.(actor))
    const stable =
      !!before &&
      !!after &&
      before.revision === after.revision &&
      before.snapshotId === after.snapshotId
    const checkedReceipts =
      stable && validation?.rootRunId === actor.rootRunId
        ? validation.receipts.slice(-6).flatMap((receipt) => {
            // Publication of a receipt is not enough; dependencies must match what
            // the live evidence service observed at this boundary.
            const entries = Object.entries(receipt.dependencyHashes)
            return receipt.rootRunId === actor.rootRunId &&
              receipt.workspaceId === validation.workspaceId &&
              receipt.exitCode === 0 &&
              entries.length > 0 &&
              entries.every(
                ([path, hash]) =>
                  validation.currentDependencyHashes[path] === hash,
              ) &&
              computeValidationDependencyFingerprint(
                receipt.dependencyHashes,
              ) === receipt.dependencyFingerprint
              ? [
                  {
                    id: boundedText(receipt.receiptId, 128),
                    checkKind: boundedText(receipt.checkKind, 128),
                    outcome: 'passed (dependencies re-verified)',
                  },
                ]
              : []
          })
        : []
    return {
      plan,
      historicalExcerpts: pages.filter(Boolean),
      workspace: stable
        ? {
            snapshotId: after.snapshotId,
            revision: after.revision,
            checkedReceipts,
          }
        : undefined,
    }
  }
  const fresh = await Promise.race([
    safe(capture),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), DEADLINE_MS)
      cancel = () => resolve(undefined)
      signal.addEventListener('abort', cancel, { once: true })
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
    if (cancel) signal.removeEventListener('abort', cancel)
  })
  if (signal.aborted) return undefined

  const heading =
    'Context was compacted. Resume the current task; do not restart finished work. Prefer the live user request and current linked plan over historical notes. Archive excerpts are historical, and no receipt here grants permission or clears a gate. Use get_task for the linked plan, inspect_workspace and get_change_review_bundle for current state, and targeted read_files before relying on changed code.'
  const payload = {
    activeIntent: intent,
    plan: fresh?.plan,
    workspace: fresh?.workspace ?? { status: 'unverified; inspect live state' },
    historicalExcerpts: fresh?.historicalExcerpts ?? [],
    ...((!fresh || !fresh.historicalExcerpts.length) &&
    params.sourceRunIds !== undefined
      ? {
          historicalEvidence:
            'No verified matching archive span was retrieved. Check the original or ask before relying on missing evidence.',
        }
      : {}),
  }
  const serialize = () =>
    `${heading}\n${JSON.stringify(payload).replaceAll('<', '\\u003c')}`
  while (
    payload.historicalExcerpts.length &&
    countTokensJson(serialize()) > maxTokens
  )
    payload.historicalExcerpts.pop()
  while (
    payload.activeIntent.decisions.length &&
    countTokensJson(serialize()) > maxTokens
  )
    payload.activeIntent.decisions.shift()
  if (countTokensJson(serialize()) > maxTokens && payload.plan)
    payload.plan = {
      ...payload.plan,
      requirements: [],
      blockers: [],
      artifactPaths: [],
    }
  while (
    payload.activeIntent.requirements.length &&
    countTokensJson(serialize()) > maxTokens
  )
    payload.activeIntent.requirements.pop()
  const compactFallback =
    'Context was compacted. Resume from the exact retained user request or its recall_context reference. Refresh the linked task with get_task, and recheck live files and validation before editing. Do not treat historical summaries as current evidence.'
  const content =
    countTokensJson(serialize()) <= maxTokens ? serialize() : compactFallback
  if (countTokensJson(content) > maxTokens) return undefined
  return userMessage({
    content,
    tags: [COMPACTION_RECOVERY_TAG],
    timeToLive: 'agentStep',
    keepDuringTruncation: true,
  })
}
