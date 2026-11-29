// Inspection may navigate, scroll, switch tabs and manage the caller's session.
// It does not grant input, script evaluation, or other browser interactions.
const READ_ONLY_LEAF_ACTIONS: ReadonlySet<string> = new Set([
  'start',
  'navigate',
  'snapshot',
  'screenshot',
  'design_tokens',
  'wait_for',
  'scroll',
  'pdf',
  'pixel_diff',
  'stop',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isReadOnlyBrowserAction(root: unknown): boolean {
  // Check the entire diagnose tree before dispatch, not just steps selected by
  // maxSteps. Iteration avoids stack overflow for untyped callers; active
  // ancestors catch cycles without rejecting a legitimately reused step.
  const pending: Array<{ action: unknown; leave?: true }> = [{ action: root }]
  const activeDiagnoses = new WeakSet<object>()
  while (pending.length > 0) {
    const { action, leave } = pending.pop()!
    if (!isRecord(action)) return false
    if (leave) {
      activeDiagnoses.delete(action)
      continue
    }

    if (action.type === 'tab') {
      if (action.operation !== 'list' && action.operation !== 'switch')
        return false
    } else if (action.type === 'diagnose') {
      if (!Array.isArray(action.steps) || activeDiagnoses.has(action))
        return false
      activeDiagnoses.add(action)
      pending.push({ action, leave: true })
      for (const step of action.steps) {
        if (!isRecord(step)) return false
        pending.push({ action: step.action })
      }
    } else if (
      typeof action.type !== 'string' ||
      !READ_ONLY_LEAF_ACTIONS.has(action.type)
    ) {
      return false
    }
  }
  return true
}

/**
 * Return a refusal for a browser_logs dispatch, or undefined if permitted.
 * Policy comes from the caller's spawn params and runtime-stamped lineage,
 * never the browser action or any terminal permission. Only the exact opt-in
 * allows interactions with otherwise valid browser actions outside plan mode.
 */
export function checkBrowserActionPolicy(
  action: unknown,
  {
    interactionPolicy,
    planOnly,
  }: { interactionPolicy?: unknown; planOnly?: boolean },
): string | undefined {
  if (planOnly !== true && interactionPolicy === 'allow-interactions')
    return undefined
  if (isReadOnlyBrowserAction(action)) return undefined
  return planOnly === true
    ? 'Browser interaction denied because plan-only ancestry enforces read-only browser inspection.'
    : 'Browser interaction denied by the read-only interactionPolicy. Set params.interactionPolicy="allow-interactions" only after user authorization.'
}
