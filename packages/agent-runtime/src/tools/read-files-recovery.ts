import { readFilesResultV1Schema } from '@codebuff/common/tools/results/filesystem'
import type { JournalEventRow, JournalReader } from '@codebuff/common/types/contracts/agent-runtime'
import type { PromptAiSdkStreamFn } from '@codebuff/common/types/contracts/llm'
import type { ActionOutcome } from '@codebuff/common/types/run-outcome'
import { hashActionInput } from '@codebuff/common/util/action-outcomes'
import type { ToolMessage } from '@codebuff/common/types/messages/codebuff-message'

/** One bounded native follow-up per live agent run. Never restored from chat. */
export type ReadFilesRecoveryState = {
  pendingPath?: string
  attempted: boolean
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype ? value as Record<string, unknown> : undefined
}

/** A placeholder names nothing. A malformed explicit selector must not be replaced. */
export function isSelectorlessRead(input: unknown): boolean {
  const args = record(input)
  if (!args) return false
  const keys = Object.keys(args)
  return keys.length === 0 || (
    keys.length === 1 && keys[0] === 'paths' && Array.isArray(args.paths) && args.paths.length === 0
  )
}

const SELECTOR_EXAMPLES = {
  paths: { paths: ['src/file.ts'] },
  ranges: { ranges: [{ path: 'src/file.ts', startLine: 20, endLine: 45 }] },
  windows: { windows: [{ path: 'src/file.ts', window: 1 }] },
  around: { around: [{ path: 'src/file.ts', match: 'export function run' }] },
  symbol: { symbol: [{ path: 'src/file.ts', name: 'run', occurrence: 1 }] },
  symbols: { symbols: [{ path: 'src/file.ts', names: ['run'] }] },
}

/** Canonical shapes only. Never echo untrusted arguments or choose a target. */
export function buildReadFilesArgumentRecovery(
  input: unknown,
  issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey> }> = [],
) {
  const args = record(input)
  const missingSelector = isSelectorlessRead(input)
  const examples = Object.entries(SELECTOR_EXAMPLES).flatMap(([field, example]) =>
    issues.some(issue => issue.path?.[0] === field) || (args && Object.hasOwn(args, field))
      ? [example] : [],
  )
  return {
    reason: missingSelector ? 'missing_selector' : 'invalid_selector',
    guidance: 'No files were read. Retry with a native object containing a non-empty selector array; omit unused selectors. Keep the intended paths and bounds. Each scoped selector needs its exact path; line, window and occurrence numbers are 1-indexed integers, not strings. Use the following shapes only as examples.',
    examples: examples.length > 0 ? examples : [SELECTOR_EXAMPLES.paths, SELECTOR_EXAMPLES.ranges],
  }
}

export function takeReadFilesRecoveryWindow(
  state: ReadFilesRecoveryState | undefined,
  input: unknown,
): { windows: [{ path: string }] } | undefined {
  if (!state?.pendingPath || state.attempted || !isSelectorlessRead(input)) return undefined
  const path = state.pendingPath
  state.pendingPath = undefined
  state.attempted = true
  return { windows: [{ path }] }
}

const isCanonicalProjectPath = (path: unknown): path is string =>
  typeof path === 'string' && path.length > 0 && path.length <= 4096 &&
  !/[\\:\x00-\x1f\x7f]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')

/** Only the preceding settled native read can identify an unresolved file. */
export function getUnresolvedLiteralReadPath(
  calls: readonly { toolName: string; toolCallId: string; input: unknown }[],
  results: readonly ToolMessage[],
): string | undefined {
  if (calls.length !== 1 || results.length !== 1) return undefined
  const [call] = calls
  const [reply] = results
  if (call.toolName !== 'read_files' || reply.toolName !== 'read_files' || reply.toolCallId !== call.toolCallId) {
    return undefined
  }
  const args = record(call.input)
  const selectors = args?.around
  if (!Array.isArray(selectors) || selectors.length === 0) return undefined
  // Native request indexes are shared across all selector kinds.
  const aroundOffset = [args?.paths, args?.ranges, args?.windows].reduce<number>(
    (count, entries) => count + (Array.isArray(entries) ? entries.length : 0),
    0,
  )
  const part = reply.content.find(item => item.type === 'json')
  if (record(part?.value)?.status === 'ok') return undefined
  const read = readFilesResultV1Schema.safeParse(part?.value)
  if (!read.success) return undefined

  let target: string | undefined
  for (const item of read.data.results) {
    if (item.status === 'ok') continue
    if (item.status !== 'error' || item.selector !== 'around' ||
        item.error.code !== 'no_match' || item.error.retryable !== true ||
        item.error.recovery !== 'read_again' ||
        record(selectors[item.requestIndex - aroundOffset])?.path !== item.path) return undefined
    if (target !== undefined && item.path !== target) return undefined
    target = item.path
  }
  // Dispatch still applies physical containment and its own read policy.
  return isCanonicalProjectPath(target) ? target : undefined
}

const MAX_READ_PLAN_CHARS = 4096
const MAX_READ_PLAN_TARGETS = 8
const MAX_READ_PLAN_RANGE_LINES = 400
export const MAX_RETAINED_READ_RUNS = 6

export type ReadPlan = { paths: string[] } | { ranges: Array<{ path: string; startLine: number; endLine: number }> }

type TargetedJournalReader = JournalReader & {
  eventsOfType?(runId: string, kind: 'tool_call'): JournalEventRow[]
}

/** A new, bounded read of the previously confirmed regions, never reuse of their old contents or authority. */
export function getRetainedReadRefresh(params: {
  reader: JournalReader | undefined
  previousRunId: string | undefined
  retainedRunIds: readonly string[]
  actions: readonly ActionOutcome[]
  pendingFiles: readonly unknown[]
}): ReadPlan | undefined {
  const { previousRunId, retainedRunIds, actions, pendingFiles } = params
  const reader = params.reader as TargetedJournalReader | undefined
  if (!reader?.eventsOfType || !previousRunId || pendingFiles.length === 0) return undefined
  const isPaused = (id: string) => {
    const last = reader.lastEvent(id)
    const body = record(last?.payload)
    const outcome = record(body?.runOutcome)
    return last?.eventType === 'step_boundary' && body?.terminal === true &&
      outcome?.termination === 'paused' && record(outcome.cause)?.code === 'invalid_tool_calls_repeated'
  }
  const recentRuns: string[] = []
  const candidates = [...new Set([...retainedRunIds.filter(id => id !== previousRunId), previousRunId])]
    .slice(-MAX_RETAINED_READ_RUNS).reverse()
  for (const candidate of candidates) {
    if (!isPaused(candidate)) break // never jump across completed or unrelated work
    recentRuns.push(candidate)
  }
  if (!recentRuns.length) return undefined
  const action = actions.findLast(item => item.toolName === 'read_files' && item.outcome === 'succeeded' && recentRuns.includes(item.runId))
  if (!action) return undefined
  const call = reader.eventsOfType(action.runId, 'tool_call').findLast(event => event.correlation === action.actionId)
  const request = record(call?.payload)
  const result = record(reader.toolResultFor(action.runId, action.actionId))
  if (request?.toolName !== 'read_files' || result?.toolName !== 'read_files' ||
      request.attemptId !== action.attemptId || result.attemptId !== action.attemptId || result.outcome !== 'succeeded' ||
      record(request.basis)?.inputHash !== action.basis.inputHash || record(result.basis)?.inputHash !== action.basis.inputHash ||
      hashActionInput('read_files', request.input) !== action.basis.inputHash) return undefined

  const args = record(request.input)
  const selectorKinds = { paths: 'file', ranges: 'range', windows: 'window', around: 'around', symbol: 'symbol', symbols: 'symbols' } as const
  if (!args || Object.keys(args).some(key => !Object.hasOwn(selectorKinds, key))) return undefined
  const scope = new Set(pendingFiles)
  const selectors: { path: string; kind: string }[] = []
  for (const [field, kind] of Object.entries(selectorKinds)) {
    const entries = args[field]
    if (entries === undefined) continue
    if (!Array.isArray(entries) || selectors.length + entries.length > MAX_READ_PLAN_TARGETS) return undefined
    for (const entry of entries) {
      const path = kind === 'file' ? entry : record(entry)?.path
      if (!isCanonicalProjectPath(path) || !scope.has(path)) return undefined
      selectors.push({ path, kind })
    }
  }
  if (selectors.length === 0 || !Array.isArray(result.result) || result.result.length !== 1) return undefined
  const part = record(result.result[0])
  if (part?.type !== 'json') return undefined
  const checked = readFilesResultV1Schema.safeParse(part.value)
  if (!checked.success || checked.data.status !== 'ok' || checked.data.results.length !== selectors.length) return undefined
  const ranges = []
  for (const item of checked.data.results) {
    const selector = selectors[item.requestIndex]
    if (!selector || selector.kind !== item.selector || selector.path !== item.path || item.status !== 'ok' ||
        !('complete' in item) || !item.complete || !('startLine' in item) || !('endLine' in item)) return undefined
    ranges.push({ path: item.path, startLine: item.startLine, endLine: item.endLine })
  }
  return parseReadFilesRecoveryPlan(JSON.stringify({ ranges }))
}

/** Synthetic native request — no inference, no reused provider call or capabilities. */
export async function* retainedReadRefreshStream(
  plan: ReadPlan,
  toolCallId: string,
): ReturnType<PromptAiSdkStreamFn> {
  yield { type: 'tool-call', toolName: 'read_files', toolCallId, input: plan }
  return { aborted: false, value: null }
}

export const READ_PLAN_RECOVERY_INSTRUCTION =
  'READ_PLAN_RECOVERY: The preceding native read_files requests named no files. ' +
  'For this generation only, reply with one plain JSON object specifying the project-relative files actually needed next. ' +
  'Use {"paths":["src/file.ts"]}, or {"ranges":[{"path":"src/file.ts","startLine":20,"endLine":40}]} for known bounds. ' +
  'Use real exact paths from this task, at most 8 targets, at most 400 lines per range. ' +
  'Do not call tools, suggest edits, reuse an already settled write, or guess a path. If you cannot identify a target, return {}.'

/** Strict data-only fallback for providers stuck in the native arguments channel. */
export function parseReadFilesRecoveryPlan(text: string): ReadPlan | undefined {
  if (text.length > MAX_READ_PLAN_CHARS) return undefined
  const trimmed = text.trim()
  const json = /^```(?:json)?\s*\r?\n([\s\S]+)\r?\n```$/i.exec(trimmed)?.[1] ?? trimmed
  let input: Record<string, unknown> | undefined
  try { input = record(JSON.parse(json)) } catch { return undefined }
  if (!input || Object.keys(input).length !== 1) return undefined
  if (Array.isArray(input.paths) && input.paths.length > 0 && input.paths.length <= MAX_READ_PLAN_TARGETS &&
      input.paths.every(isCanonicalProjectPath) && new Set(input.paths).size === input.paths.length) {
    return { paths: input.paths }
  }
  if (!Array.isArray(input.ranges) || input.ranges.length === 0 || input.ranges.length > MAX_READ_PLAN_TARGETS) return undefined
  const ranges: Extract<ReadPlan, { ranges: unknown }>['ranges'] = []
  for (const item of input.ranges) {
    const selector = record(item)
    if (!selector || Object.keys(selector).length !== 3) return undefined
    const { path, startLine, endLine } = selector
    if (!isCanonicalProjectPath(path) || typeof startLine !== 'number' || typeof endLine !== 'number' ||
        !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
        startLine < 1 || endLine < startLine || endLine - startLine >= MAX_READ_PLAN_RANGE_LINES) return undefined
    if (ranges.some(range => range.path === path && range.startLine === startLine && range.endLine === endLine)) return undefined
    ranges.push({ path, startLine, endLine })
  }
  return { ranges }
}

/** Do not forward any provider tool calls, XML, or partial plans to dispatch. */
export async function* readFilesRecoveryStream(
  source: ReturnType<PromptAiSdkStreamFn>,
  toolCallId: string,
  onRejected?: (reason: string) => void,
): ReturnType<PromptAiSdkStreamFn> {
  let text = ''
  let rejection: string | undefined
  let settled = false
  try {
    for (;;) {
      const next = await source.next()
      if (next.done) {
        settled = true
        const plan = !next.value.aborted && !rejection ? parseReadFilesRecoveryPlan(text) : undefined
        if (plan) yield { type: 'tool-call', toolName: 'read_files', toolCallId, input: plan }
        else onRejected?.(rejection ?? (next.value.aborted ? 'the provider aborted the recovery request'
          : text.trim() ? 'the returned text was not a valid bounded read plan' : 'the provider returned no read plan text'))
        return next.value
      }
      const chunk = next.value
      if (chunk.type === 'error') rejection ??= 'the provider returned a recovery stream error'
      if (chunk.type === 'tool-call') rejection ??= 'the provider sent a tool call when recovery required text only'
      if (chunk.type === 'finish' && chunk.finishReason !== 'stop') rejection ??= 'the provider did not complete the recovery response normally'
      if (!rejection && chunk.type === 'text') {
        if (text.length + chunk.text.length > MAX_READ_PLAN_CHARS) rejection = 'the returned read plan exceeded its text limit'
        else text += chunk.text
      }
    }
  } finally {
    if (!settled) await source.return({ aborted: true }).catch(() => {})
  }
}
