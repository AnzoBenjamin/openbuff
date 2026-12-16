import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import { z } from 'zod'

import type { RepositoryV2QueryRequest } from '../../packages/indexer/src/repository-service-client'
import type { NativeSession } from './bench-interactions'

function fixture(corpusId: string): [string, string[]] {
  if (corpusId === 'synthetic-small-60')
    return ['src/mod_8/service_58.ts', ['src/mod_9/service_59.ts']]
  if (['openbuff-self-repo', 'openbuff-heldout-54'].includes(corpusId))
    return [
      'agents/reviewer/static-review-method.ts',
      [
        'agents/reviewer/code-reviewer.ts',
        'agents/security-reviewer/security-reviewer.ts',
        'agents/specialists/create-specialist.ts',
      ],
    ]
  const n = Number(/^polyglot-monorepo-([1-9]\d*)$/.exec(corpusId)?.[1])
  if (Number.isSafeInteger(n) && n > 120)
    return ['ts/pkg_0/unit_000.ts', ['ts/pkg_6/unit_006.ts']]
  throw new Error(`Unknown exact graph corpus ${corpusId}`)
}

interface ObservedCase {
  request: RepositoryV2QueryRequest
  sourceDigest: string
  paths: string[] | null
}

// Expected answers are derived from the fixture imports, never from the graph.
export function expectedExact(corpusId: string, sourceDigest: string) {
  const [target, callers] = fixture(corpusId)
  const caller = callers.at(-1)!
  const filters = [
    {},
    { fileTypes: ['ts'] },
    { pathPrefixes: [path.posix.dirname(caller)] },
    { exclude: [caller] },
    { exclude: [target] },
    { fileTypes: ['py'] },
  ]
  const cases = filters.flatMap<ObservedCase>((filter, i) => [
    {
      request: { mode: 'path', from: caller, to: target, ...filter },
      sourceDigest,
      paths: i < 2 ? [caller, target] : null,
    },
    {
      request: { mode: 'references', from: target, ...filter },
      sourceDigest,
      paths:
        i < 2
          ? callers
          : i === 2
            ? [caller]
            : i === 3
              ? callers.slice(0, -1)
              : [],
    },
  ])
  return { corpusId, sourceDigest, cases }
}

export function verifyExact(
  evidence: unknown,
  sourceDigest: string,
  corpusId?: string,
): boolean {
  try {
    const parsed = z.object({ corpusId: z.string() }).parse(evidence)
    return (
      (!corpusId || corpusId === parsed.corpusId) &&
      /^sha256:[a-f0-9]{64}$/.test(sourceDigest) &&
      isDeepStrictEqual(evidence, expectedExact(parsed.corpusId, sourceDigest))
    )
  } catch {
    return false
  }
}

const basis = z.object({
  state: z.literal('completed'),
  generation: z.number().int().positive(),
  cursor: z.number().int().nonnegative(),
  overlayRevision: z.number().int().nonnegative(),
  uncertainty: z.literal(false),
  unresolvedGaps: z.array(z.never()).length(0),
  livePathOmitted: z.literal(false),
  sourceDigest: z.string(),
  coverage: z.object({
    truncated: z.literal(false),
    skippedFiles: z.literal(0),
  }),
})

const hash = z.string().regex(/^sha256:[a-f0-9]{64}$/)
export const attachSnapshot = basis.pick({ generation: true, cursor: true }).extend({
  sourceDigest: hash,
  pathHash: z.string().regex(/^[a-f0-9]{64}$/),
  indexedHash: hash,
}).strict()

const publishedSearch = basis.extend({
  mode: z.literal('search'),
  sourceDigest: hash,
  watchCoverage: z.object({ active: z.literal(true), complete: z.literal(true) }),
})
const publishedHit = z.object({
  path: z.string(),
  indexedHash: hash,
  fromOverlay: z.literal(false),
  uncertainty: z.literal(false),
})
const attachResponse = publishedSearch.extend({ results: publishedHit.array().max(10) })
const attachEvidence = publishedSearch.extend({
  pathHash: attachSnapshot.shape.pathHash,
  indexedHash: hash,
  fromOverlay: z.literal(false),
})
export type AttachEvidence = z.infer<typeof attachEvidence>

// Project only the published basis and hashes. Keep query text, paths, and
// other result metadata out of worker reports, including on failed probes.
export function observeAttach(response: unknown, target: string): AttachEvidence | undefined {
  const parsed = attachResponse.safeParse(response)
  if (!parsed.success) return undefined
  const { results, ...snapshot } = parsed.data
  const hit = results.find((r) => r.path === target)
  if (!hit) return undefined
  return {
    ...snapshot,
    pathHash: createHash('sha256').update(hit.path).digest('hex'),
    indexedHash: hit.indexedHash,
    fromOverlay: hit.fromOverlay,
  }
}

export function matchesAttach(snapshot: unknown, sample: unknown, sourceDigest: string) {
  const expected = attachSnapshot.safeParse(snapshot)
  const observed = attachEvidence.safeParse(sample)
  if (!expected.success || !observed.success) return false
  const data = observed.data
  return data.sourceDigest === sourceDigest &&
    data.sourceDigest === expected.data.sourceDigest &&
    data.generation === expected.data.generation &&
    data.cursor === expected.data.cursor &&
    data.overlayRevision === data.cursor &&
    data.pathHash === expected.data.pathHash &&
    data.indexedHash === expected.data.indexedHash
}

const references = z.object({
  fusionMode: z.literal('graph-references'),
  activeChannels: z.tuple([z.literal('graph')]),
  omittedChannels: z.array(z.never()).length(0),
  results: z.array(
    z.object({
      path: z.string(),
      fromOverlay: z.literal(false),
      uncertainty: z.literal(false),
      matchedOn: z.tuple([z.literal('graph')]),
      relatedFiles: z
        .array(z.object({ path: z.string(), reason: z.literal('references') }))
        .optional(),
    }),
  ),
})

export async function measureExact(
  session: NativeSession,
  sourceDigest: string,
) {
  const { repositoryId: corpusId } = session.connection
  const cases: ObservedCase[] = []
  let initial: z.infer<typeof basis> | undefined
  for (const { request } of expectedExact(corpusId, sourceDigest).cases) {
    const raw = await session.client.query(request)
    const snapshot = basis.parse(raw)
    initial ??= snapshot
    if (
      raw.mode !== request.mode ||
      snapshot.sourceDigest !== sourceDigest ||
      snapshot.cursor !== snapshot.overlayRevision ||
      !isDeepStrictEqual(initial, snapshot)
    )
      throw new Error('Exact graph query basis changed')
    let paths: string[] | null
    if (request.mode === 'path')
      paths = z.array(z.string()).nullable().parse(raw.path)
    else
      paths = references.parse(raw).results.map((row) => {
        const related = row.relatedFiles ?? []
        if (
          request.pathPrefixes
            ? related.length
            : related.length !== 1 || related[0]?.path !== request.from
        )
          throw new Error('Incorrect reference target or filter leak')
        return row.path
      })
    cases.push({ request, sourceDigest: snapshot.sourceDigest, paths })
  }
  const evidence = { corpusId, sourceDigest, cases }
  if (!verifyExact(evidence, sourceDigest, corpusId))
    throw new Error(`Incorrect path or reference edge on ${corpusId}`)
  return evidence
}
