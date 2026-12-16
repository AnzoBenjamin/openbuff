import { verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

import type { MetadataIndex } from '../../packages/indexer/src/types'
import type { Corpus } from './bench-fixtures'
import { sourceDigest } from './bench-queries'
import { trustedKey } from './broker-key'
import { digest, hashSchema, sha256, unique } from './paired-live-corpus'
import { containsUnredactedSecret } from './schemas'
import type { Revision } from './train-development'
import type { MeasuredTraining } from './training-replay'

type Split = Pick<MeasuredTraining, 'repositories' | 'sources' | 'queries'>
const workloadSchema = z.object({
  includeSelf: z.boolean(),
  polyglotFiles: z.number().int().gt(120),
})
type Workload = z.infer<typeof workloadSchema>
const source = z.string().regex(/^sha256:[a-f0-9]{64}$/)
const extension = z.string().regex(/^[a-z0-9][a-z0-9_+-]{0,31}$/i)
const line = z.number().int().positive()
const grade = z.number().int().min(0).max(31)
const target = z.object({
  path: z.string().min(1).max(4096).refine(p =>
    !/[\\:\x00-\x1f]/.test(p) && p.split('/').every(part => part && part !== '.' && part !== '..'),
  ),
  relevance: grade,
  startLine: line,
  endLine: line,
}).strict().refine(r => r.startLine <= r.endLine)
const question = z.object({
  query: z.string().min(1).max(4096).refine(s => s.trim() === s && !s.includes('\0')),
  ext: extension.optional(),
  relevant: target.array().min(1).max(100),
}).strict().refine(q => q.relevant.some(r => r.relevance > 0) &&
  unique(q.relevant.map(r => r.path)) &&
  q.relevant.every(r => !q.ext || r.path.endsWith(`.${q.ext}`)))
const privateCorpora = z.array(z.object({
  corpusId: z.string(),
  sourceDigest: source,
  questions: question.array().min(100).max(10_000),
}).strict()).min(2).max(4)
const signature = z.string().regex(/^[A-Za-z0-9+/]{86}==$/)
const privateInput = z.object({ corpora: privateCorpora, signature }).strict()

// These four fields occur verbatim in every ablation row. The query hash
// doubles as its public ID so no reviewer-supplied text is copied to reports.
const label = z.object({
  queryId: hashSchema,
  queryHash: hashSchema,
  extension: extension.nullable(),
  grades: z.array(z.tuple([hashSchema, grade])).min(1).max(100),
})
const reviewed = label.extend({
  ranges: z.array(z.tuple([hashSchema, line, line])),
}).strict().refine(r => r.queryId === r.queryHash &&
  r.grades.some(([, value]) => value > 0) &&
  unique(r.grades.map(([file]) => file)) &&
  r.ranges.length === r.grades.length &&
  r.ranges.every(([file, start, end], i) => file === r.grades[i]![0] && start <= end))
const reviewSchema = z.object({
  body: z.object({
    schemaVersion: z.literal(1),
    operation: z.literal('retrieval-holdout-v1'),
    commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    dirtyTreeDigest: z.string().regex(/^[a-f0-9]{24}$/),
    corpora: z.array(z.object({
      corpusId: z.string(),
      sourceDigest: source,
      labels: reviewed.array().min(100).max(10_000),
    }).strict()).min(2).max(4),
  }).strict(),
  signature,
}).strict()
type Review = z.infer<typeof reviewSchema>

/** The reviewer signs the compact JSON of this public projection. */
export function holdoutReview(revision: Revision, input: unknown) {
  const corpora = privateCorpora.parse(input)
  return {
    schemaVersion: 1,
    operation: 'retrieval-holdout-v1',
    commit: revision.commit,
    dirtyTreeDigest: revision.dirtyTreeDigest,
    corpora: corpora.map(({ corpusId, sourceDigest, questions }) => ({
      corpusId,
      sourceDigest,
      labels: questions.map(q => ({
        queryId: sha256(q.query),
        queryHash: sha256(q.query),
        extension: q.ext ?? null,
        grades: q.relevant.map(r => [sha256(r.path), r.relevance]),
        ranges: q.relevant.map(r => [sha256(r.path), r.startLine, r.endLine]),
      })),
    })),
  }
}

function checkReview(review: Review, pem: string, revision: Revision, workload: Workload, split?: Split) {
  const { body } = review
  const ids = ['synthetic-small-60', ...(workload.includeSelf ? ['openbuff-self-repo', 'openbuff-heldout-54'] : []), `polyglot-monorepo-${workload.polyglotFiles}`]
  const sig = Buffer.from(review.signature, 'base64')
  if (body.commit !== revision.commit || body.dirtyTreeDigest !== revision.dirtyTreeDigest ||
      !isDeepStrictEqual(body.corpora.map(c => c.corpusId), ids) ||
      (workload.includeSelf && body.corpora[1]!.sourceDigest !== body.corpora[2]!.sourceDigest) ||
      sig.toString('base64') !== review.signature ||
      !verify(null, Buffer.from(JSON.stringify(body)), trustedKey(pem), sig))
    throw new Error('Invalid holdout review')
  const seen = new Set<string>()
  for (const c of body.corpora) {
    if (split?.repositories.has(c.corpusId.toLowerCase()) || split?.sources.has(c.sourceDigest.slice(7)))
      throw new Error('Holdout overlaps development sources')
    for (const { queryHash } of c.labels) {
      if (seen.has(queryHash) || split?.queries.has(queryHash))
        throw new Error('Repeated holdout or development question')
      seen.add(queryHash)
    }
  }
}

export function readHoldout(file: string, pem: string, revision: Revision, workload: Workload, split: Split) {
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error()
    const { corpora, signature } = privateInput.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    if (containsUnredactedSecret(corpora)) throw new Error()
    const review = reviewSchema.parse({ body: holdoutReview(revision, corpora), signature })
    checkReview(review, pem, revision, workload, split)
    return { review, corpora }
  } catch {
    // Never put private input text, paths or schema errors into worker output.
    throw new Error('Invalid, overlapping or unverified retrieval holdout')
  }
}
export type Holdout = ReturnType<typeof readHoldout>

// Validate against the full index once. The capped run deliberately retains
// judgments for files that its smaller index cannot retrieve.
export function reviewedCorpus(holdout: Holdout, corpusId: string, index: MetadataIndex): Corpus {
  const spec = holdout.corpora.find(c => c.corpusId === corpusId)
  if (!spec || index.coverage?.truncated || spec.sourceDigest !== sourceDigest(index))
    throw new Error('Holdout source mismatch')
  const counts = new Map<string, number>()
  for (const q of spec.questions) {
    for (const r of q.relevant) {
      if (!Object.hasOwn(index.files, r.path)) throw new Error('Missing holdout target')
      if (!counts.has(r.path)) {
        const file = path.join(index.projectRoot, r.path)
        if (fs.realpathSync(file) !== file) throw new Error('Invalid holdout file')
        const bytes = fs.readFileSync(file)
        if (sha256(bytes) !== index.files[r.path]!.hash) throw new Error('Changed holdout file')
        const text = bytes.toString('utf8')
        const lines = text.split(/\r\n|\r|\n/)
        counts.set(r.path, lines.length - Number(lines.at(-1) === ''))
      }
      if (r.endLine > counts.get(r.path)!) throw new Error('Invalid holdout range')
    }
  }
  return { corpusId, questions: spec.questions.map(q => ({ ...q, id: sha256(q.query) })) }
}

const reportSchema = z.object({
  workload: workloadSchema.extend({ holdoutSha256: hashSchema }),
  review: reviewSchema,
  corpora: z.array(z.object({
    corpusId: z.string(),
    queryCount: z.number().int(),
    queries: z.object({ sourceDigest: source, ablations: z.object({ rows: label.array() }) }),
  })),
})

export function verifyHoldout(payload: unknown, pem: string, revision: Revision, split?: Split) {
  const { workload, review, corpora } = reportSchema.parse(payload)
  checkReview(review, pem, revision, workload, split)
  const full = review.body.corpora
  if (workload.holdoutSha256 !== digest(review) || corpora.length !== full.length + 1)
    throw new Error('Missing or changed holdout review')
  for (const [i, c] of corpora.entries()) {
    const capped = i === full.length
    const expected = capped ? full.at(-1)! : full[i]!
    if (c.corpusId !== (capped ? 'polyglot-truncated-cap' : expected.corpusId) ||
        (!capped && c.queries.sourceDigest !== expected.sourceDigest) ||
        c.queryCount !== expected.labels.length ||
        !isDeepStrictEqual(c.queries.ablations.rows, expected.labels.map(({ ranges, ...fields }) => fields)))
      throw new Error('Benchmark disagrees with reviewed holdout')
  }
}
