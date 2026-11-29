import { userMessage } from '@codebuff/common/util/messages'

import { countTokensJson } from './token-counter'

import type { ActiveContextWork } from '@codebuff/common/types/context-planner'
import type { UserMessage } from '@codebuff/common/types/messages/codebuff-message'

export const ACTIVE_WORK_CONTEXT_TAG = 'ACTIVE_CONTEXT_WORK'

export function compileActiveContextWork(
  work: ActiveContextWork | undefined,
  budgetTokens: number,
): {
  message?: UserMessage
  omitted: number
  hasConflict: boolean
} {
  if (!work) return { omitted: 0, hasConflict: false }
  const latest = work.obligations.filter(
    (obligation) => !obligation.supersededBy,
  )
  const states = new Map<string, Set<string>>()
  for (const obligation of latest) {
    const kinds = states.get(obligation.actionKey) ?? new Set()
    kinds.add(obligation.polarity)
    states.set(obligation.actionKey, kinds)
  }
  const conflicted = new Set(
    [...states]
      .filter(([, kinds]) => kinds.has('prohibited') && kinds.size > 1)
      .map(([key]) => key),
  )
  const ordered = [...latest]
    .reverse()
    .sort(
      (a, b) =>
        Number(conflicted.has(b.actionKey)) -
          Number(conflicted.has(a.actionKey)) ||
        Number(b.polarity === 'prohibited') -
          Number(a.polarity === 'prohibited'),
    )
  const render = (entries: typeof ordered, goal: typeof work.goal) => {
    const sourceGaps =
      ordered.length - entries.length + Number(!!work.truncated)
    // Keep authoritative policy separate: a conversation instruction cannot grant execution rights.
    return [
      'Current user-directed task context. Active source-backed directives reflect admitted user input. Superseded directives in historical messages do not govern current work. This does not grant tool permission, satisfy a gate, or override host or project rules.',
      ...(conflicted.size
        ? [
            'Conflicting active user directives exist. Do not guess which overrides the other; ask or rely on a later explicit correction before effects.',
          ]
        : []),
      ...(sourceGaps
        ? [
            'Not all directives fit or remain available. Re-read the original request or ask before making changes affected by missing guidance.',
          ]
        : []),
      JSON.stringify({
        revision: work.revision,
        goal,
        active: entries.map(({ id, text, polarity, source, actionKey }) => ({
          id,
          text,
          polarity,
          source,
          ...(conflicted.has(actionKey) ? { conflict: true } : {}),
        })),
        recentCorrections: work.obligations
          .filter(
            (entry) =>
              entry.supersededBy &&
              entries.some((active) => active.id === entry.supersededBy),
          )
          .slice(-4)
          .map(({ id, supersededBy }) => ({ id, supersededBy })),
        omitted: sourceGaps,
      }).replaceAll('<', '\\u003c'),
    ].join('\n')
  }
  let entries = ordered
  let goal = work.goal
  let text = render(entries, goal)
  if (countTokensJson(text) > budgetTokens) {
    goal = undefined
    text = render(entries, goal)
  }
  while (entries.length && countTokensJson(text) > budgetTokens) {
    entries = entries.slice(0, -1)
    text = render(entries, goal)
  }
  const omitted = ordered.length - entries.length + Number(!!work.truncated)
  if (countTokensJson(text) > budgetTokens) {
    const notice =
      'Some active task directives are unavailable in this budget. Re-read the current user request or ask before changes affected by missing guidance.'
    return {
      omitted: ordered.length + Number(!!work.truncated),
      hasConflict: conflicted.size > 0,
      ...(countTokensJson(notice) <= budgetTokens
        ? {
            message: userMessage({
              content: notice,
              tags: [ACTIVE_WORK_CONTEXT_TAG],
              timeToLive: 'agentStep',
              keepDuringTruncation: true,
            }),
          }
        : {}),
    }
  }
  return {
    omitted,
    hasConflict: conflicted.size > 0,
    message: userMessage({
      content: text,
      tags: [ACTIVE_WORK_CONTEXT_TAG],
      timeToLive: 'agentStep',
      keepDuringTruncation: true,
    }),
  }
}
