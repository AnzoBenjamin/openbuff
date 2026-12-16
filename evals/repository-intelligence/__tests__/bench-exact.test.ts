import { expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  openRepositoryIntelligenceV2Client,
  type RepositoryV2QueryRequest,
} from '../../../packages/indexer/src/repository-service-client'
import { measureExact, verifyExact } from '../bench-exact'
import {
  buildBenchmarkIndex,
  generatePolyglot,
  generateSmall,
} from '../bench-fixtures'
import type { NativeSession } from '../bench-interactions'
import { sourceDigest } from '../bench-queries'

const digest = `sha256:${'a'.repeat(64)}`
const otherDigest = `sha256:${'b'.repeat(64)}`
const small = 'synthetic-small-60'
const caller = 'src/mod_9/service_59.ts'
const target = 'src/mod_8/service_58.ts'

// Keep this table independent of the implementation, including the expected
// wire requests and the difference between a blocked path and no callers.
const filters = [
  {},
  { fileTypes: ['ts'] },
  { pathPrefixes: ['src/mod_9'] },
  { exclude: [caller] },
  { exclude: [target] },
  { fileTypes: ['py'] },
]
const cases = filters.flatMap((filter, i) => [
  {
    request: { mode: 'path' as const, from: caller, to: target, ...filter },
    sourceDigest: digest,
    paths: i < 2 ? [caller, target] : null,
  },
  {
    request: { mode: 'references' as const, from: target, ...filter },
    sourceDigest: digest,
    paths: i < 3 ? [caller] : [],
  },
])
const evidence = { corpusId: small, sourceDigest: digest, cases }

function session(
  query: (
    request: RepositoryV2QueryRequest,
  ) => Promise<Record<string, unknown>>,
  repositoryId = small,
) {
  return { client: { query }, connection: { repositoryId } } as NativeSession
}

function reply(index: number): Record<string, unknown> {
  const { request, paths } = cases[index]!
  const basis = {
    state: 'completed',
    mode: request.mode,
    sourceDigest: digest,
    generation: 1,
    cursor: 0,
    overlayRevision: 0,
    uncertainty: false,
    unresolvedGaps: [],
    livePathOmitted: false,
    coverage: { truncated: false, skippedFiles: 0 },
  }
  if (request.mode === 'path') return { ...basis, path: paths }
  return {
    ...basis,
    fusionMode: 'graph-references',
    activeChannels: ['graph'],
    omittedChannels: [],
    results: paths!.map((path) => ({
      path,
      fromOverlay: false,
      uncertainty: false,
      matchedOn: ['graph'],
      ...(!request.pathPrefixes && {
        relatedFiles: [{ path: target, reason: 'references' }],
      }),
    })),
  }
}

test('uses the interaction client for every case and preserves the observed results', async () => {
  const requests: RepositoryV2QueryRequest[] = []
  const measured = await measureExact(
    session(async (request) => {
      requests.push(request)
      return reply(requests.length - 1)
    }),
    digest,
  )
  expect(requests).toEqual(cases.map((c) => c.request))
  expect(measured).toEqual(evidence)
  expect(verifyExact(JSON.parse(JSON.stringify(measured)), digest)).toBe(true)
})

test('replay rederives every result and filter from the corpus, including negative controls', () => {
  expect(verifyExact(evidence, digest)).toBe(true)
  expect(verifyExact(evidence, otherDigest)).toBe(false)
  for (const bad of [
    null,
    undefined,
    true,
    {},
    { ...evidence, passed: true },
    { ...evidence, sourceDigest: otherDigest },
    { ...evidence, corpusId: 'openbuff-self-repo' },
    { ...evidence, cases: [] },
    { ...evidence, cases: cases.slice(1) },
    { ...evidence, cases: [...cases, cases[0]] },
    { ...evidence, cases: [...cases].reverse() },
  ])
    expect(verifyExact(bad, digest)).toBe(false)
  for (const [i, c] of cases.entries()) {
    for (const wrong of [
      { ...c, paths: c.paths?.length ? [] : [caller] },
      { ...c, paths: undefined },
      { ...c, sourceDigest: otherDigest },
      { ...c, paths: c.paths === null ? [] : null },
      { ...c, request: { ...c.request, from: 'elsewhere.ts' } },
      { ...c, request: { ...c.request, exclude: ['elsewhere.ts'] } },
      { ...c, expected: c.paths },
    ]) {
      const changed = [...cases]
      changed[i] = wrong as typeof c
      expect(verifyExact({ ...evidence, cases: changed }, digest)).toBe(false)
    }
  }
  const invalid = 'not-a-digest'
  expect(
    verifyExact(
      {
        ...evidence,
        sourceDigest: invalid,
        cases: cases.map((c) => ({ ...c, sourceDigest: invalid })),
      },
      invalid,
    ),
  ).toBe(false)
})

test('unknown, truncated and malformed corpus IDs fail before any query', async () => {
  let calls = 0
  for (const id of [
    'unknown',
    'polyglot-truncated-cap',
    'polyglot-monorepo-120',
    'polyglot-monorepo-0121',
    'polyglot-monorepo-121-extra',
    'polyglot-monorepo-9007199254740992',
  ]) {
    await expect(
      measureExact(
        session(async () => {
          calls++
          return {}
        }, id),
        digest,
      ),
    ).rejects.toThrow(/corpus/i)
    expect(verifyExact({ ...evidence, corpusId: id }, digest)).toBe(false)
  }
  expect(calls).toBe(0)
})

test('measurement rejects missing edges, stale or unverified responses, and filter leaks', async () => {
  const failures: [number, Record<string, unknown>][] = [
    [0, { path: null }],
    [0, { path: [target, caller] }],
    [1, { results: [] }],
    [1, { activeChannels: ['lexical'] }],
    [2, { sourceDigest: otherDigest }],
    [3, { uncertainty: true }],
    [4, { path: undefined }],
    [4, { path: [caller, target] }],
    [5, { results: [] }],
    [6, { coverage: { truncated: true, skippedFiles: 1 } }],
    [7, { results: reply(1).results }],
    [8, { livePathOmitted: true }],
    [9, { unresolvedGaps: ['src'] }],
    [10, { generation: 2 }],
    [11, { results: undefined }],
    [11, { mode: 'search' }],
  ]
  for (const [badIndex, patch] of failures) {
    let next = 0
    const native = session(async () => {
      const i = next++
      return { ...reply(i), ...(i === badIndex && patch) }
    })
    await expect(measureExact(native, digest)).rejects.toThrow()
  }
})

const repoRoot = path.resolve(import.meta.dir, '../../..')
const executable = ['release', 'debug']
  .map((build) =>
    path.join(repoRoot, 'rust/target', build, 'openbuff-intelligence'),
  )
  .find((file) => fs.existsSync(file))
const native = test.skipIf(
  process.platform === 'win32' ||
    (!executable && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'),
)

const selfCallers = [
  'agents/reviewer/code-reviewer.ts',
  'agents/security-reviewer/security-reviewer.ts',
  'agents/specialists/create-specialist.ts',
]
const selfTarget = 'agents/reviewer/static-review-method.ts'

async function withSource(
  prepare: (root: string) => string,
  check: (session: NativeSession, digest: string) => Promise<void>,
) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e1x-')))
  try {
    const root = path.join(temp, 'src')
    const repositoryId = prepare(root)
    const maxFiles = 150
    const index = await buildBenchmarkIndex(root, { maxFiles })
    const digest = sourceDigest(index)
    const connection = {
      directory: path.join(temp, 'svc'),
      canonicalRoot: root,
      executable: executable!,
      repositoryId,
      worktreeId: 'wt-main',
    }
    const client = await openRepositoryIntelligenceV2Client(connection)
    try {
      expect((await client.reconcile({ maxFiles })).committed).toBe(true)
      await check({ client, connection, maxFiles }, digest)
      expect(sourceDigest(await buildBenchmarkIndex(root, { maxFiles }))).toBe(
        digest,
      )
    } finally {
      try {
        await client.shutdown()
      } finally {
        await client.close()
      }
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

native(
  'native path and references use the unmodified generated source',
  async () => {
    for (const prepare of [
      (root: string) => generateSmall(root).corpusId,
      (root: string) => {
        const corpus = generatePolyglot(root, 121)
        expect(corpus.questions).toHaveLength(100)
        expect(
          corpus.questions.flatMap((q) => q.relevant.map((r) => r.path)),
        ).not.toContain('ts/pkg_6/unit_006.ts')
        return corpus.corpusId
      },
    ]) {
      await withSource(prepare, async (session, digest) => {
        const result = await measureExact(session, digest)
        expect(verifyExact(result, digest)).toBe(true)
        expect(result.cases[0]!.paths).toEqual(
          result.corpusId === small
            ? [caller, target]
            : ['ts/pkg_6/unit_006.ts', 'ts/pkg_0/unit_000.ts'],
        )
        await expect(measureExact(session, otherDigest)).rejects.toThrow()
      })
    }
  },
  30_000,
)

native(
  'both self corpora resolve the tracked callers and restrict the caller subtree',
  async () => {
    for (const corpusId of ['openbuff-self-repo', 'openbuff-heldout-54']) {
      await withSource(
        (root) => {
          for (const file of [...selfCallers, selfTarget]) {
            fs.mkdirSync(path.dirname(path.join(root, file)), {
              recursive: true,
            })
            fs.copyFileSync(path.join(repoRoot, file), path.join(root, file))
          }
          return corpusId
        },
        async (session, digest) => {
          const result = await measureExact(session, digest)
          expect(verifyExact(result, digest)).toBe(true)
          expect(result.cases[1]!.paths).toEqual(selfCallers)
          expect(result.cases[5]!.paths).toEqual([selfCallers[2]!])
          expect(result.cases[7]!.paths).toEqual(selfCallers.slice(0, 2))
          result.cases[5]!.paths = selfCallers
          expect(verifyExact(result, digest)).toBe(false)
        },
      )
    }
  },
  30_000,
)

native(
  'a matching source digest cannot compensate for a missing import',
  async () => {
    await withSource(
      (root) => {
        const { corpusId } = generateSmall(root)
        fs.writeFileSync(
          path.join(root, caller),
          'export const disconnected = 1\n',
        )
        return corpusId
      },
      async (session, digest) => {
        await expect(measureExact(session, digest)).rejects.toThrow(
          /path|edge/i,
        )
      },
    )
  },
  30_000,
)
