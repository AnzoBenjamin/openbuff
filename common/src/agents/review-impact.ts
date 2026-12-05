import { isMandatorySensitiveReadPath } from '../util/sensitive-paths'

import type { SpecialistReviewerAgent } from './specialist-risk-router'

/** Risk categories describe effects, not languages, paths or agent-selected tool names. */
export const REVIEW_IMPACT_AGENTS = {
  dependencies: 'dependency-reviewer',
  migration: 'migration-reviewer',
  compatibility: 'compatibility-reviewer',
  reliability: 'reliability-reviewer',
  performance: 'performance-specialist',
  accessibility: 'accessibility-reviewer',
  visual: 'ux-visual-reviewer',
  product: 'product-reviewer',
  acceptance: 'evaluator',
} as const satisfies Record<string, SpecialistReviewerAgent>

export const MAX_REVIEW_IMPACT_CHANGES = 24
export const MAX_REVIEW_IMPACT_REASON_LENGTH = 320

/** Shared by the native tool's input and the triage receipt validator. */
export const reviewImpactAssessmentSchema = {
  type: 'object' as const,
  properties: {
    assessed: {
      type: 'array' as const,
      maxItems: MAX_REVIEW_IMPACT_CHANGES,
      items: { type: 'string' as const },
    },
    recommendations: {
      type: 'array' as const,
      maxItems: MAX_REVIEW_IMPACT_CHANGES,
      items: {
        type: 'object' as const,
        additionalProperties: false,
        properties: {
          risk: { type: 'string' as const, enum: Object.keys(REVIEW_IMPACT_AGENTS) },
          evidenceId: { type: 'string' as const },
          reason: { type: 'string' as const, minLength: 1, maxLength: MAX_REVIEW_IMPACT_REASON_LENGTH },
        },
        required: ['risk', 'evidenceId', 'reason'],
      },
    },
  },
  required: ['assessed', 'recommendations'],
}
const MAX_HUNK_TEXT = 1_600
const MAX_DIFF_TEXT = 200_000

type Hunk = { path: string; oldLine: number; newLine: number; patch: string }
export type ReviewImpactPacket = {
  schemaVersion: 1
  changes: Array<Hunk & { id: string }>
  omittedPaths: string[]
  truncated: boolean
}
export type ReviewImpactRoute = {
  agent: SpecialistReviewerAgent
  path: string
  evidenceId: string
  reason: string
}
export type ReviewImpact = {
  status: 'complete' | 'partial' | 'invalid'
  routes: ReviewImpactRoute[]
}

function isScopedPath(path: string): boolean {
  return (
    !!path &&
    path.length <= 1_000 &&
    !/[\\\x00-\x1f\x7f]/.test(path) &&
    !path.includes(':') &&
    !path
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          part === '.git' ||
          part === '.openbuff',
      ) &&
    !path.startsWith('.agents/sessions/') &&
    !isMandatorySensitiveReadPath(path)
  )
}

/** Git quotes some paths. Unsupported escapes fail closed rather than guessing membership. */
function headerPath(line: string, prefix: 'a/' | 'b/'): string | undefined {
  const raw = line.slice(4).replace(/\t$/, '')
  if (raw === '/dev/null') return ''
  let decoded: unknown = raw
  if (raw.startsWith('"')) {
    try {
      decoded = JSON.parse(raw)
    } catch {
      return undefined
    }
  }
  if (typeof decoded !== 'string' || !decoded.startsWith(prefix))
    return undefined
  const pathname = decoded.slice(2)
  return isScopedPath(pathname) ? pathname : undefined
}

/** Strict, bounded unified-patch evidence. No command execution or language recognition. */
export function buildReviewImpactPacket(
  files: readonly string[],
  bundle?: {
    diff?: string
    diffBasis?: string
    truncated?: boolean
    addedText?: ReadonlyArray<{ path: string; text: string }>
  },
): ReviewImpactPacket {
  const scope = new Set(files.filter(isScopedPath))
  const byPath = new Map<string, Hunk[]>()
  let truncated =
    bundle?.truncated === true || files.some((file) => !scope.has(file))
  if (bundle?.diffBasis === 'worktree-vs-head' && bundle.diff) {
    const clipMarker = bundle.diff.indexOf('\n[...truncated ')
    const raw =
      clipMarker >= 0
        ? bundle.diff.slice(
            0,
            Math.max(0, bundle.diff.lastIndexOf('\n', clipMarker - 1)) + 1,
          )
        : bundle.diff
    const lines = raw.slice(0, MAX_DIFF_TEXT).split('\n')
    if (clipMarker >= 0 || raw.length > MAX_DIFF_TEXT) truncated = true
    let oldPath: string | undefined
    let newPath: string | undefined
    let headers = false
    let capturing = false
    let totalHunks = 0
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!
      if (line.startsWith('diff --git ')) {
        headers = true
        capturing = false
        oldPath = newPath = undefined
        continue
      }
      if (
        headers &&
        /^(?:old mode |new mode |new file mode |deleted file mode |index .+ )120000$/.test(
          line,
        )
      ) {
        // Git represents a symlink target as text; it is not source text.
        headers = capturing = false
        continue
      }
      if (headers && line.startsWith('--- ')) {
        oldPath = headerPath(line, 'a/')
        continue
      }
      if (headers && line.startsWith('+++ ')) {
        newPath = headerPath(line, 'b/')
        headers = false
        capturing = true
        continue
      }
      if (!capturing || oldPath === undefined || newPath === undefined) continue
      if (oldPath && newPath && oldPath !== newPath) continue
      const path = newPath || oldPath
      if (!scope.has(path)) continue
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!match) continue
      const oldLine = Number(match[1])
      const newLine = Number(match[3])
      let oldLeft = Number(match[2] ?? 1)
      let newLeft = Number(match[4] ?? 1)
      let oversize = false
      let size = 0
      const patch: string[] = []
      let j = i + 1
      for (; j < lines.length && (oldLeft > 0 || newLeft > 0); j++) {
        const row = lines[j]!
        const marker = row[0]
        if (row === '\\ No newline at end of file') continue
        if (marker === ' ' || marker === '-') oldLeft--
        if (marker === ' ' || marker === '+') newLeft--
        if (!marker || !' +-'.includes(marker) || oldLeft < 0 || newLeft < 0)
          break
        size += row.length + 1
        if (size <= MAX_HUNK_TEXT) patch.push(row)
        else oversize = true
      }
      i = j - 1 // Revisit a malformed body's next file/header; never parse body rows as headers.
      if (
        oldLeft !== 0 ||
        newLeft !== 0 ||
        oversize ||
        totalHunks >= MAX_REVIEW_IMPACT_CHANGES * 4
      ) {
        truncated = true
        continue
      }
      if (!patch.some((row) => row.startsWith('+') || row.startsWith('-')))
        continue
      const hunks = byPath.get(path) ?? []
      hunks.push({ path, oldLine, newLine, patch: patch.join('\n') })
      byPath.set(path, hunks)
      totalHunks++
    }
  }
  for (const { path, text } of bundle?.addedText ?? []) {
    if (!scope.has(path) || byPath.has(path) || !text || text.includes('\0')) continue
    const clipped = text.slice(0, MAX_HUNK_TEXT)
    const patch = clipped.split('\n').map((line) => `+${line}`).join('\n')
    if (text !== clipped || patch.length > MAX_HUNK_TEXT) truncated = true
    byPath.set(path, [{ path, oldLine: 0, newLine: 1, patch: patch.slice(0, MAX_HUNK_TEXT) }])
  }
  // Cover distinct files before sampling a second hunk from any file.
  const changes: ReviewImpactPacket['changes'] = []
  for (let index = 0; changes.length < MAX_REVIEW_IMPACT_CHANGES; index++) {
    const count = changes.length
    for (const hunks of byPath.values()) {
      const hunk = hunks[index]
      if (hunk) changes.push({ ...hunk, id: `C${changes.length + 1}` })
      if (changes.length === MAX_REVIEW_IMPACT_CHANGES) break
    }
    if (changes.length === count) break
  }
  const represented = new Set(changes.map((change) => change.path))
  return {
    schemaVersion: 1,
    changes,
    omittedPaths: [...scope].filter((file) => !represented.has(file)),
    truncated:
      truncated ||
      [...byPath.values()].reduce((sum, hunks) => sum + hunks.length, 0) >
        changes.length,
  }
}

function findReports(value: unknown, depth = 0): Record<string, unknown>[] {
  if (!value || typeof value !== 'object' || depth > 4) return []
  if (Array.isArray(value))
    return value.slice(0, 12).flatMap((item) => findReports(item, depth + 1))
  const record = value as Record<string, unknown>
  if (record.family === 'review-impact') return [record]
  if (record.type === 'json' || record.type === 'structuredOutput') {
    return findReports(record.value, depth + 1)
  }
  if ('output' in record) return findReports(record.output, depth + 1)
  return []
}

/** Accept only scoped, assessed evidence IDs. Triage can never attest review or authorize execution. */
export function resolveReviewImpact(
  packet: ReviewImpactPacket,
  output: unknown,
): ReviewImpact {
  const invalid: ReviewImpact = { status: 'invalid', routes: [] }
  const reports = findReports(output)
  if (reports.length !== 1) return invalid
  const { assessed, recommendations, schemaVersion } = reports[0]!
  if (
    schemaVersion !== 1 ||
    !Array.isArray(assessed) ||
    !Array.isArray(recommendations) ||
    assessed.length > MAX_REVIEW_IMPACT_CHANGES ||
    recommendations.length > MAX_REVIEW_IMPACT_CHANGES
  )
    return invalid
  const changes = new Map(packet.changes.map((change) => [change.id, change]))
  if (changes.size === 0) return invalid
  const seen = new Set<string>()
  for (const id of assessed) {
    if (typeof id !== 'string' || !changes.has(id) || seen.has(id))
      return invalid
    seen.add(id)
  }
  const routes: ReviewImpactRoute[] = []
  for (const recommendation of recommendations) {
    if (!recommendation || typeof recommendation !== 'object') return invalid
    const { risk, evidenceId, reason } = recommendation as Record<
      string,
      unknown
    >
    if (
      typeof risk !== 'string' ||
      !Object.hasOwn(REVIEW_IMPACT_AGENTS, risk) ||
      typeof evidenceId !== 'string' ||
      !seen.has(evidenceId) ||
      typeof reason !== 'string' ||
      !reason.trim() ||
      reason.length > MAX_REVIEW_IMPACT_REASON_LENGTH
    )
      return invalid
    const path = changes.get(evidenceId)!.path
    const agent =
      REVIEW_IMPACT_AGENTS[risk as keyof typeof REVIEW_IMPACT_AGENTS]
    if (!routes.some((route) => route.agent === agent && route.path === path))
      routes.push({ agent, path, evidenceId, reason })
  }
  return {
    status:
      packet.truncated ||
      packet.omittedPaths.length ||
      seen.size !== changes.size
        ? 'partial'
        : 'complete',
    routes,
  }
}
