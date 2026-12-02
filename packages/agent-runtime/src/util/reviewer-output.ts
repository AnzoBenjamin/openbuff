/** Canonical, gate-style specialist assignment. Never substitute paths from the receipt. */
export function getSpecialistReviewAssignment(params: Record<string, unknown> | undefined) {
  const snapshotId = params?.snapshot_id
  const paths = params?.files
  if (typeof snapshotId !== 'string' || !/^v3:[0-9a-f]{64}$/.test(snapshotId) ||
      !Array.isArray(paths) || paths.length === 0 || paths.length > 256 ||
      !paths.every((path: unknown): path is string => typeof path === 'string' &&
        path.length <= 4096 && !/[\\\\:\u0000-\u001f\u007f]/u.test(path) &&
        path.split('/').every(part => part && part !== '.' && part !== '..'))) return undefined
  return { snapshotId, files: [...new Set<string>(paths)] }
}

/** Detect reviewer-family receipts that cannot carry a gate verdict. */
export function reviewerVerdictIssue(
  agentType: string | null | undefined,
  value: unknown,
): string | undefined {
  const record =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined
  const id = agentType ?? ''
  const isGateReviewer = /(?:^|\/)(?:code|security)-reviewer(?:@|$)/i.test(id)
  const isReviewer = isGateReviewer || record?.family === 'reviewer'
  if (!isReviewer) return undefined
  if (
    !['LOOKS_GOOD', 'NON_BLOCKING', 'BLOCKING'].includes(
      String(record?.verdict),
    )
  ) {
    return 'The reviewer receipt is missing a valid verdict. Set verdict to LOOKS_GOOD, NON_BLOCKING, or BLOCKING based on your completed review.'
  }
  return undefined
}
