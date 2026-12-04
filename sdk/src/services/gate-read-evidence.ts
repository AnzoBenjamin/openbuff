import { readFilesResultV1Schema } from '@codebuff/common/tools/results/filesystem'

import type { ReadFilesItemV1 } from '@codebuff/common/tools/results/filesystem'
import type { GateByteSpan } from '@codebuff/common/util/gate-line-spans'

type Interval = [start: number, end: number]
type Observation = { marker: string; intervals: Interval[]; bytes: number }

const maxPathsPerActor = 512
const maxActors = 128
const maxObservedPaths = 4_096
const maxIntervals = 64

function projectItem(item: ReadFilesItemV1): Observation | undefined {
  if (item.status === 'error') {
    // This is a read observation only. A gate still needs a separate trusted
    // comparison basis to attribute this absence as a deletion.
    return item.error.code === 'not_found'
      ? { marker: 'missing', intervals: [[0, 0]], bytes: 0 }
      : undefined
  }
  if (item.status !== 'ok' || !('complete' in item) || !item.complete ||
      !('content' in item) || typeof item.content !== 'string' ||
      ('template' in item && item.template !== false)) return undefined
  const basis = 'editAnchor' in item ? item.editAnchor?.rawBasis : undefined
  if (!basis || basis.view !== 'descriptor' || basis.coherence !== 'checked') return undefined
  return {
    marker: `${basis.documentRawHash}:${basis.documentBytes}`,
    intervals: [[basis.startByte, basis.endByteExclusive]],
    bytes: basis.documentBytes,
  }
}

function addInterval(intervals: Interval[], next: Interval): Interval[] {
  const merged: Interval[] = []
  for (const [start, end] of [...intervals, next].sort(([a], [b]) => a - b)) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  // Refuse incomplete excess fragments instead of claiming coverage of a gap.
  return merged.length <= maxIntervals ? merged : [next]
}

/** Ephemeral per-run ledger. The SDK correlates native dispatch and result
 * publication before calling record; neither text nor restored state enters.
 * Only compact byte ranges/hashes are retained, never file contents. */
export function createGateReadEvidence() {
  const byActor = new Map<string, Map<string, Observation>>()
  const incomplete = new Set<string>()
  let totalPaths = 0
  return {
    record(actor: string, value: unknown) {
      const result = readFilesResultV1Schema.safeParse(value)
      if (!result.success) { incomplete.add(actor); return }
      let paths = byActor.get(actor)
      for (const item of result.data.results) {
        const path = item.path
        if (path.length > 4_096 || /[\\:\x00-\x1f\x7f]/.test(path) ||
            path.split('/').some((part) => !part || part === '.' || part === '..')) {
          incomplete.add(actor)
          continue
        }
        const observed = projectItem(item)
        if (!observed) { incomplete.add(actor); continue }
        if (!paths) {
          if (byActor.size >= maxActors) { incomplete.add(actor); return }
          paths = new Map()
          byActor.set(actor, paths)
        }
        const prior = paths.get(path)
        if (!prior) {
          if (paths.size >= maxPathsPerActor || totalPaths >= maxObservedPaths) {
            incomplete.add(actor)
            continue
          }
          totalPaths++
        } else if (prior.marker !== observed.marker) {
          // The reviewer saw two versions; the later read is still usable for
          // in-run attestation, but cannot describe the inputs to a saved verdict.
          incomplete.add(actor)
        }
        paths.set(path, prior?.marker === observed.marker
          ? { ...observed, intervals: addInterval(prior.intervals, observed.intervals[0]!) }
          : observed)
      }
    },
    dependencies(actor: string): Readonly<Record<string, string>> | undefined {
      const observed = byActor.get(actor)
      if (!observed?.size || incomplete.has(actor)) return undefined
      return Object.freeze(Object.fromEntries([...observed].map(([path, value]) => [path, value.marker])))
    },
    covers(actor: string, path: string, marker: string): boolean {
      const observed = byActor.get(actor)?.get(path)
      const first = observed?.intervals[0]
      return observed?.marker === marker && first?.[0] === 0 && first[1] === observed.bytes
    },
    /**
     * True when completed reads of exactly `marker` contain every span. Each
     * span (one line's content bytes) must sit inside a single recorded
     * interval, so a gap between separate reads is never treated as read.
     */
    coversSpans(actor: string, path: string, marker: string, spans: readonly GateByteSpan[]): boolean {
      const observed = byActor.get(actor)?.get(path)
      if (!observed || observed.marker !== marker || spans.length === 0) return false
      return spans.every(([start, end]) =>
        observed.intervals.some(([from, to]) => from <= start && end <= to))
    },
  }
}
