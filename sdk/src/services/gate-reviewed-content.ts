import { structuredPatch } from 'diff'

import type { GateLineRange } from '@codebuff/common/util/gate-line-spans'
import type {
  GateChangeDelta,
  GateReviewedText,
} from '@codebuff/common/util/gate-workspace'

/**
 * A changed line that declares, exports or imports something can change the
 * meaning of code outside the changed lines (callers, overrides, the module's
 * public surface), so a re-review of such a change must cover the whole file.
 * Deliberately broad across languages: a false positive only costs a full
 * re-read.
 */
const DECLARATION_LINE =
  /^\s*(?:export\b|import\b|from\s+\S+\s+import\b|module\.exports\b|exports\.|require\s*\(|#\s*include\b|using\s|package\s|pub(?:\s|\()|public\s|protected\s|private\s|internal\s|static\s|abstract\s|override\s|(?:async\s+)?function\b|def\s|fn\s|func\s|class\s|interface\s|struct\s|enum\s|trait\s|impl\b|type\s+\w|@\w)/

const NARROW_PATCH_CONTEXT = 3

type Limits = { maxFileBytes: number; maxTotalBytes: number; maxEntries: number }

const DEFAULT_LIMITS: Limits = {
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
  maxEntries: 512,
}

const markerOf = (observed: { digest: string; byteLength: number }) =>
  `sha256:${observed.digest}:${observed.byteLength}`

/** Lines as the diff numbers them: a trailing terminator adds no line. */
function countLines(text: string): number {
  if (text.length === 0) return 0
  const lines = text.split('\n').length
  return text.endsWith('\n') ? lines - 1 : lines
}

function mergeRanges(ranges: GateLineRange[]): GateLineRange[] {
  const merged: Array<[number, number]> = []
  for (const [start, end] of [...ranges].sort(([a], [b]) => a - b)) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1] + 1) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  return merged
}

/**
 * Ephemeral per-run store of the exact text specialists approved, keyed by
 * path and content marker. Contents never leave the host and are never
 * persisted; the store is bounded and evicts its oldest entries.
 */
export function createGateReviewedContent(limits: Partial<Limits> = {}) {
  const { maxFileBytes, maxTotalBytes, maxEntries } = { ...DEFAULT_LIMITS, ...limits }
  const entries = new Map<string, { text: string; bytes: number }>()
  let totalBytes = 0
  const keyOf = (path: string, marker: string) => `${path}\u0000${marker}`

  return {
    /** Retain `path` only when its current bytes are exactly `marker`. */
    retain(path: string, marker: string, read: () => GateReviewedText): boolean {
      const key = keyOf(path, marker)
      const existing = entries.get(key)
      if (existing) {
        entries.delete(key)
        entries.set(key, existing)
        return true
      }
      const observed = read()
      if (observed.kind !== 'file' || !('text' in observed)) return false
      if (markerOf(observed) !== marker || observed.byteLength > maxFileBytes) return false
      while (entries.size > 0 && (entries.size >= maxEntries || totalBytes + observed.byteLength > maxTotalBytes)) {
        const [oldestKey, oldest] = entries.entries().next().value!
        entries.delete(oldestKey)
        totalBytes -= oldest.bytes
      }
      if (totalBytes + observed.byteLength > maxTotalBytes) return false
      entries.set(key, { text: observed.text, bytes: observed.byteLength })
      totalBytes += observed.byteLength
      return true
    },

    describe(
      input: { path: string; priorMarker: string; contextLines: number; maxPatchChars: number },
      read: () => GateReviewedText,
    ): GateChangeDelta {
      const prior = entries.get(keyOf(input.path, input.priorMarker))
      if (!prior) return { status: 'unavailable', reason: 'not-retained' }
      const current = read()
      if (current.kind !== 'file' || !('text' in current)) {
        return {
          status: 'unavailable',
          reason: current.kind === 'unavailable' ? current.reason : current.kind,
        }
      }
      const marker = markerOf(current)
      if (marker === input.priorMarker) return { status: 'unchanged', reason: 'same-bytes' }
      const totalLines = countLines(current.text)
      const contextLines = Math.max(0, Math.floor(input.contextLines))
      const wide = structuredPatch('reviewed', 'current', prior.text, current.text, '', '', {
        context: contextLines,
      })
      const lastLine = Math.max(1, totalLines)
      const regions = mergeRanges(wide.hunks.map((hunk): GateLineRange => {
        if (hunk.newLines > 0) {
          const start = Math.min(lastLine, Math.max(1, hunk.newStart))
          return [start, Math.max(start, Math.min(lastLine, hunk.newStart + hunk.newLines - 1))]
        }
        // A pure deletion has no new-side lines. jsdiff numbers it by the
        // line that now follows the removal point, so anchor the lines on
        // both sides of it.
        const after = Math.min(lastLine, Math.max(1, hunk.newStart))
        const before = Math.max(1, Math.min(lastLine, hunk.newStart - 1))
        return [Math.min(before, after), Math.max(before, after)]
      }))
      const narrow = structuredPatch('reviewed', 'current', prior.text, current.text, '', '', {
        context: NARROW_PATCH_CONTEXT,
      })
      let changedLines = 0
      let declarationChanged = false
      const patchParts: string[] = []
      for (const hunk of narrow.hunks) {
        // Unified-diff convention (as jsdiff's formatter applies): an empty
        // range is numbered by the line before it.
        const oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart
        const newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart
        patchParts.push(`@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`)
        for (const line of hunk.lines) {
          patchParts.push(line)
          if (line.startsWith('+') || line.startsWith('-')) {
            changedLines++
            if (!declarationChanged && DECLARATION_LINE.test(line.slice(1))) declarationChanged = true
          }
        }
      }
      const patchText = patchParts.join('\n')
      const maxPatchChars = Math.max(0, Math.floor(input.maxPatchChars))
      const patchTruncated = patchText.length > maxPatchChars
      return {
        status: 'changed',
        marker,
        totalLines,
        changedLines,
        declarationChanged,
        regions,
        patch: patchTruncated ? patchText.slice(0, maxPatchChars) : patchText,
        patchTruncated,
      }
    },
  }
}
