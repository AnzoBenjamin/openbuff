/** Canonical, gate-style specialist assignment. Never substitute paths from the receipt. */
const MAX_CHANGED_REGIONS_PER_FILE = 64

/**
 * Optional gate-assigned delta scope: for each listed file, the changed line
 * regions (1-indexed, inclusive, with context) the specialist must read instead
 * of the whole file. Malformed input yields no delta scope, which keeps the
 * stricter whole-file read requirement.
 */
function parseChangedRegions(
  value: unknown,
  files: readonly string[],
): Record<string, Array<readonly [number, number]>> | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length === 0 || value.length > files.length) return undefined
  const assigned = new Set(files)
  const lines: Record<string, Array<readonly [number, number]>> = {}
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
    const { path, lines: ranges } = entry as { path?: unknown; lines?: unknown }
    if (typeof path !== 'string' || !assigned.has(path) || Object.hasOwn(lines, path) ||
        !Array.isArray(ranges) || ranges.length === 0 || ranges.length > MAX_CHANGED_REGIONS_PER_FILE) {
      return undefined
    }
    const parsed: Array<readonly [number, number]> = []
    for (const range of ranges) {
      if (!Array.isArray(range) || range.length !== 2) return undefined
      const [start, end] = range as [unknown, unknown]
      if (typeof start !== 'number' || typeof end !== 'number' ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        return undefined
      }
      parsed.push([start, end])
    }
    lines[path] = parsed
  }
  return lines
}

export function getSpecialistReviewAssignment(params: Record<string, unknown> | undefined) {
  const snapshotId = params?.snapshot_id
  const paths = params?.files
  if (typeof snapshotId !== 'string' || !/^v3:[0-9a-f]{64}$/.test(snapshotId) ||
      !Array.isArray(paths) || paths.length === 0 || paths.length > 256 ||
      !paths.every((path: unknown): path is string => typeof path === 'string' &&
        path.length <= 4096 && !/[\\\\:\u0000-\u001f\u007f]/u.test(path) &&
        path.split('/').every(part => part && part !== '.' && part !== '..'))) return undefined
  const files = [...new Set<string>(paths)]
  const lines = parseChangedRegions(params?.changed_regions, files)
  return { snapshotId, files, ...(lines ? { lines } : {}) }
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
