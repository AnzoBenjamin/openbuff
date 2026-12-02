import type { RunOptions } from '@openbuff/sdk'

/** Build a slash command, not model instructions; the router admits review explicitly. */
export function buildReviewCommand(scope: 'conversation' | 'uncommitted' | 'branch'): string {
  return `/review --${scope}`
}

/** Only called for an admitted review command, including edited queued reviews. */
export function parseReviewCommand(content: string): NonNullable<RunOptions['advisoryReview']> {
  const input = content.trim().replace(/^\/review(?:\s+|$)/i, '')
  if (input === '--branch') return { kind: 'commits', base: 'main', head: 'HEAD' }
  if (input === '--conversation') return { kind: 'conversation' }
  if (input === '--uncommitted') return { kind: 'uncommitted' }
  const supportedRef = (ref: string | undefined): ref is string =>
    !!ref && ref.length <= 160 && !ref.includes('..') && /^[a-zA-Z0-9][a-zA-Z0-9._/~-]*$/.test(ref)
  const explicit = /^--base\s+(\S+)(?:\s+--head\s+(\S+))?(?:\s+--\s+([\s\S]+))?$/.exec(input)
  if (explicit && supportedRef(explicit[1]) && supportedRef(explicit[2] ?? 'HEAD')) {
    return { kind: 'commits', base: explicit[1], head: explicit[2] ?? 'HEAD', ...(explicit[3] && { focus: explicit[3] }) }
  }
  // Do not turn Git's three-dot merge-base syntax into an endpoint comparison.
  const endpoints = input.split('..')
  if (endpoints.length === 2 && !input.includes('...') && supportedRef(endpoints[0]) && supportedRef(endpoints[1])) {
    return { kind: 'commits', base: endpoints[0], head: endpoints[1] }
  }
  const compare = /^compare\s+(\S+)\s+to\s+(\S+)$/i.exec(input)
  if (compare && supportedRef(compare[1]) && supportedRef(compare[2])) {
    return { kind: 'commits', base: compare[2], head: compare[1] }
  }
  return { kind: 'custom', request: input }
}

const normalizePlanSessionTarget = (target: string): string => {
  const trimmed = target.trim()
  if (!trimmed) return trimmed
  // Strip a trailing artifact filename (e.g. PLAN.md) for display normalization.
  const sansFile = trimmed.endsWith('.md')
    ? trimmed.replace(/\/[^/]+\.md$/i, '')
    : trimmed
  if (sansFile.startsWith('.agents/sessions/') || sansFile.includes('/')) {
    return sansFile
  }
  return `.agents/sessions/${sansFile}`
}

export type PlanCommandArgs = {
  target: string
  note: string
}

/**
 * Split a durable-plan command's raw argument string into a normalized
 * session target plus an optional trailing note. Returns null when no
 * target slug/path was supplied.
 */
export function splitPlanCommandArgs(input: string): PlanCommandArgs | null {
  const trimmedInput = input.trim()
  if (!trimmedInput) return null

  const [target = '', ...noteParts] = trimmedInput.split(/\s+/)
  if (!target) return null
  return {
    target: normalizePlanSessionTarget(target),
    note: noteParts.join(' ').trim(),
  }
}

type ResumePlanInput = { target: string; artifactsText: string }
export function buildResumePlanPrompt(input: ResumePlanInput): string {
  return [
    `Resume the durable plan session at ${input.target}. Treat the artifact contents below as the initial authoritative source of truth — do not assume stale chat context is complete. Use the injected STATUS.md and PLAN.md contents to find the next actionable task. Read artifacts directly only when the injected contents are missing, truncated, stale, or have changed. In Execute Plan, use update_plan_status with expectedRevision from STATE.json (0 if absent) to claim one task by exact ID and record progress, evidence, blockers, or lessons. Completion checkpoints require a fresh, issued validation/review receipt for that exact task and current comparison basis. Without a receipt, leave the task in progress. Create-plan rewrites are disabled in Execute Plan. Do not bypass those limits with edits or shell. Report the task ID, actual validation/review evidence, and what remains.`,
    '',
    'Existing artifacts:',
    input.artifactsText,
  ].join('\n')
}

type UpdatePlanInput = { target: string; artifactsText: string; note: string }
export function buildUpdatePlanPrompt(input: UpdatePlanInput): string {
  const note = input.note ? `\n\nUser note/context: ${input.note}` : ''
  return [
    `Inspect the durable plan artifacts at ${input.target} and revise them based on discovered reality. Use the create_plan tool for SPEC.md and PLAN.md edits, and for any substantial rewrite or for creating a missing artifact. For incremental STATUS.md and LESSONS.md updates (progress, blockers, checkpoints, newly discovered lessons), prefer the update_plan_status tool so the durable artifacts stay current without rewriting them whole. Include a concise rationale for every substantive change, keep task statuses/dependencies/validation gates current, and preserve resumability.${note}`,
    '',
    'Existing artifacts:',
    input.artifactsText,
  ].join('\n')
}

type LessonsInput = { target: string; artifactsText: string; note: string }
export function buildLessonsPrompt(input: LessonsInput): string {
  const note = input.note
    ? `\n\nUser note/context to incorporate: ${input.note}`
    : ''
  return [
    `Update LESSONS.md for the durable plan/session at ${input.target}. Prefer the update_plan_status tool for incremental LESSONS.md updates so the artifact stays current without rewriting it whole. Use create_plan only if LESSONS.md does not yet exist or needs a substantial rewrite. Capture reusable lessons, gotchas, decisions, and follow-up notes, and keep the entry concise and useful for future resume/update work.${note}`,
    '',
    'Existing artifacts:',
    input.artifactsText,
  ].join('\n')
}

// Base prompt for interview command - asks clarifying questions before acting
export const INTERVIEW_BASE_PROMPT =
  'Interview me to better understand my request and then create a spec file. First, gather any relevant context (read files, do research, etc.). Then, use several rounds of the ask_user tool to ask non-obvious clarifying questions — things you cannot easily infer from the codebase or my initial message. Ask about edge cases, preferences, constraints, and design decisions. All questions should be directed through the ask_user tool -- not written out as text. Keep coming up with new questions that get at unique aspects of the request. Aim for at least **3 rounds** with multiple questions each round. When satisfied, write a [INSERT_REQUEST_SHORT_NAME]-spec.md file with all the information you have gathered about the request. Aim for as much detail as possible. You should NOT make any code changes yet. Stop after creating the spec file. End by using the suggest_followups tool with ways to flesh out the spec file. Here is my request:'

/**
 * Build an interview prompt from user input.
 * @param input - The user's request to be interviewed about
 * @returns The full prompt to send to the agent
 */
export function buildInterviewPrompt(input: string): string {
  const trimmedInput = input.trim()
  if (!trimmedInput) {
    return INTERVIEW_BASE_PROMPT
  }
  return `${INTERVIEW_BASE_PROMPT}\n\n${trimmedInput}`
}
