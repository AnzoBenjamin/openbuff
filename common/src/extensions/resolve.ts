import type {
  ExtensionCandidate,
  ExtensionDiagnostic,
  ExtensionEntry,
  ExtensionKind,
  ExtensionRegistrySnapshot,
} from './types'

/**
 * Merge candidates by precedence (higher `order` wins), matching the
 * existing `Object.assign` semantics of loadSkills / loadMCPConfig, but
 * keeping the losers in `shadows` instead of discarding them.
 */
export function resolveExtensions<TValue>(
  kind: ExtensionKind,
  candidates: ExtensionCandidate<TValue>[],
  diagnostics: ExtensionDiagnostic[] = [],
): ExtensionRegistrySnapshot<TValue> {
  const byId = new Map<string, ExtensionCandidate<TValue>[]>()
  for (const candidate of candidates) {
    if (candidate.kind !== kind) continue
    const list = byId.get(candidate.id) ?? []
    list.push(candidate)
    byId.set(candidate.id, list)
  }

  const entries: ExtensionEntry<TValue>[] = []
  for (const [id, list] of byId) {
    // Stable: equal order keeps insertion order, last inserted wins.
    const sorted = list
      .map((c, i) => ({ c, i }))
      .sort((a, b) => b.c.order - a.c.order || b.i - a.i)
      .map(({ c }) => c)
    const [winner, ...shadows] = sorted
    entries.push({
      ...winner,
      enabled: true,
      status: 'loaded',
      shadows,
      diagnostics: shadows.map((s) => ({
        code: 'shadowed',
        severity: 'info',
        id,
        sourcePath: s.sourcePath,
        message: `${s.scope} ${kind} '${id}' at ${s.sourcePath} is overridden by ${winner.scope} ${winner.sourcePath}`,
      })),
    })
  }

  // Preserve first-seen insertion order of ids, like the original record merge.
  const firstSeen = new Map<string, number>()
  candidates.forEach((c, i) => {
    if (!firstSeen.has(c.id)) firstSeen.set(c.id, i)
  })
  entries.sort((a, b) => firstSeen.get(a.id)! - firstSeen.get(b.id)!)

  return { kind, entries, diagnostics }
}

/** Project a snapshot back to the legacy `Record<id, value>` shape. */
export function toLegacyRecord<TValue>(
  snapshot: ExtensionRegistrySnapshot<TValue>,
): Record<string, TValue> {
  const out: Record<string, TValue> = {}
  for (const entry of snapshot.entries) {
    if (entry.status === 'loaded' && entry.enabled) out[entry.id] = entry.value
  }
  return out
}
