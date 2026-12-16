import {
  MemoryQueryOutcomeSchema,
  type MemoryQueryOutcome,
  type MemoryRetrievalRequest,
  type MemoryRetrievalResult,
  type MemorySelector,
} from '@codebuff/common/types/memory-v2'
import {
  sanitizeUntrustedMemoryText,
  SixLayerMemoryRecordSchema,
} from '@codebuff/common/types/memory-six-layer'
import { memorySelectorKey } from '@codebuff/common/util/memory-selector-key'
import type { MemoryRepositoryV2 } from './types'

type Attest = (selector: MemorySelector) => Promise<string | null>
export type ActiveQuery = {
  request: MemoryRetrievalRequest
  outcome: MemoryQueryOutcome
  visibilityRevision?: number
}

export async function readVisibility(
  repository: MemoryRepositoryV2,
  projectId: string,
) {
  if (!repository.querySixLayerRecords) return undefined
  const { visibilityRevision } = await repository.querySixLayerRecords({
    projectId,
    layers: ['working'],
    subject: '__visibility__',
    limit: 1,
  })
  if (!Number.isSafeInteger(visibilityRevision) || visibilityRevision < 0)
    throw Error('Invalid visibility revision')
  return visibilityRevision
}

/** Attest only the selected candidates, never the entire projection. */
export async function queryActorMemory(
  repository: MemoryRepositoryV2,
  request: MemoryRetrievalRequest,
  attest: Attest,
): Promise<MemoryQueryOutcome> {
  const attestCandidates = async (candidates: MemoryRetrievalResult) => {
    if (
      candidates.projectId !== request.projectId ||
      candidates.queryId !== request.queryId
    )
      throw Error('Memory query mismatch')
    const selectors = [
      ...candidates.verifiedKnowledge.flatMap((k) =>
        k.verifiedEvidence.map((e) => e.selector),
      ),
      ...candidates.reusableDiscovery.flatMap((k) =>
        k.observation.evidence.map((e) => e.selector),
      ),
      ...candidates.rereadRequired.map((k) => k.selector),
    ]
    const unique = new Map(
      selectors.map((selector) => [memorySelectorKey(selector), selector]),
    )
    const dependencyDigests: Record<string, string | null> = Object.create(null)
    const entries = [...unique.entries()]
    for (const [key] of entries.slice(32)) dependencyDigests[key] = null
    for (let i = 0; i < Math.min(32, entries.length); i += 4) {
      await Promise.all(
        entries.slice(i, i + 4).map(async ([key, selector]) => {
          dependencyDigests[key] = await attest(selector)
        }),
      )
    }
    return dependencyDigests
  }
  const query = (input: MemoryRetrievalRequest) =>
    repository.queryActive
      ? repository.queryActive(input)
      : repository.query({ ...input, includeHistorical: false })
  if (repository.supportsCandidateAttestation && repository.queryActive) {
    return MemoryQueryOutcomeSchema.parse(
      await repository.queryActive(request, attestCandidates),
    )
  }
  // Compatibility for injected repositories which apply dependency digests in query().
  const initial = MemoryQueryOutcomeSchema.parse(await query(request))
  if (initial.outcome !== 'result') return initial
  const dependencyDigests = await attestCandidates(initial.result)
  if (!Object.keys(dependencyDigests).length) return initial
  return MemoryQueryOutcomeSchema.parse(
    await query({ ...request, dependencyDigests }),
  )
}

/** Episodes are prior experience, never current task or validation evidence. */
export async function recallEpisodes(
  repository: MemoryRepositoryV2,
  request: MemoryRetrievalRequest,
  role: string,
  now: number,
  attest: Attest,
) {
  if (!repository.querySixLayerRecords) return []
  const { records } = await repository.querySixLayerRecords({
    projectId: request.projectId,
    layers: ['episodic'],
    excludeStale: true,
    includeRetracted: false,
    limit: 64,
  })
  const terms = new Set(
    request.query.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [],
  )
  const ranked = records
    .flatMap((raw) => {
      const parsed = SixLayerMemoryRecordSchema.safeParse(raw)
      if (!parsed.success) return []
      const r = parsed.data
      if (
        r.projectId !== request.projectId ||
        r.worktreeId ||
        r.privacyClass !== 'project-bound' ||
        (r.canonicalLayer ?? r.layer) !== 'episodic' ||
        r.lifecycle !== 'supported' ||
        r.verificationState !== 'verified' ||
        r.owner !== 'host-receipt' ||
        !r.evidenceIds.length ||
        r.conflictIds.length ||
        r.applicablePhases.length ||
        (r.applicableRoles.length && !r.applicableRoles.includes(role)) ||
        (r.validFrom && !(Date.parse(r.validFrom) <= now)) ||
        (r.validUntil && !(Date.parse(r.validUntil) > now)) ||
        (r.expiresAt && !(Date.parse(r.expiresAt) > now)) ||
        (!r.pinned && !(Date.parse(r.createdAt) + 30 * 86400000 > now)) ||
        !r.scopePaths.length ||
        r.scopePaths.length > 8 ||
        r.dependencyFingerprints.length !== r.scopePaths.length
      )
        return []
      const text = [r.summary, ...r.scopePaths].join(' ').toLowerCase()
      const score = [...terms].filter((t) => text.includes(t)).length
      return score ? [{ r, score }] : []
    })
    .sort(
      (a, b) =>
        b.score - a.score || b.r.visibilityRevision - a.r.visibilityRevision,
    )
  const lines: string[] = []
  for (const { r } of ranked.slice(0, 4)) {
    const matches = await Promise.all(
      r.scopePaths.map(
        async (path, i) =>
          (await attest({ kind: 'file', path })) ===
          r.dependencyFingerprints[i],
      ),
    )
    if (matches.every(Boolean))
      lines.push(
        `Prior episode (recheck applicability): ${JSON.stringify(sanitizeUntrustedMemoryText(r.summary, 320).text)} [${JSON.stringify(sanitizeUntrustedMemoryText(r.recordId, 128).text)}]`,
      )
  }
  return lines
}
