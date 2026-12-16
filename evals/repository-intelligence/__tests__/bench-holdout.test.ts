import { expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildBenchmarkIndex, generatePolyglot, generateSmall } from '../bench-fixtures'
import { holdoutReview, readHoldout, reviewedCorpus, verifyHoldout } from '../bench-holdout'
import { sourceDigest } from '../bench-queries'
import { digest, sha256 } from '../paired-live-corpus'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const revision = { commit: sha256('revision').slice(0, 40), dirtyTreeDigest: sha256('tree').slice(0, 24) }
const workload = { includeSelf: false, polyglotFiles: 180 }
const split = { repositories: new Set<string>(), sources: new Set<string>(), queries: new Set<string>() }

async function fixture(root: string) {
  const small = generateSmall(path.join(root, 'small'))
  const poly = generatePolyglot(path.join(root, 'poly'), 180)
  const indexes = await Promise.all([
    buildBenchmarkIndex(path.join(root, 'small'), { maxFiles: 60 }),
    buildBenchmarkIndex(path.join(root, 'poly'), { maxFiles: 180 }),
    buildBenchmarkIndex(path.join(root, 'poly'), { maxFiles: 120 }),
  ])
  const corpora = [small, poly].map(({ corpusId, questions }, n) => ({
    corpusId,
    sourceDigest: sourceDigest(indexes[n]!),
    questions: Array.from({ length: 100 }, (_, i) => {
      const original = questions[i % questions.length]!
      return {
        query: `private ${n} question ${i}`,
        ext: original.ext,
        relevant: [{ path: original.relevant[0]!.path, relevance: 3, startLine: 1, endLine: 1 }],
      }
    }),
  }))
  const file = path.join(root, 'holdout.json')
  function save() {
    const body = holdoutReview(revision, corpora)
    const signature = sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64')
    fs.writeFileSync(file, JSON.stringify({ corpora, signature }))
  }
  const load = () => readHoldout(file, pem, revision, workload, split)
  save()
  return { file, indexes, corpora, save, load }
}

test('signed holdout binds grades, line ranges, source and the complete capped denominator', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-'))
  try {
    const { indexes, corpora, load } = await fixture(root)
    const holdout = load()
    const rows = indexes.map((index, n) => {
      const source = corpora[Math.min(n, 1)]!
      const spec = reviewedCorpus(holdout, source.corpusId, indexes[Math.min(n, 1)]!)
      expect(spec.questions).toHaveLength(100)
      const labels = spec.questions.map(q => ({
        queryId: q.id, queryHash: sha256(q.query), extension: q.ext ?? null,
        grades: q.relevant.map(r => [sha256(r.path), r.relevance]),
      }))
      return {
        corpusId: n === 2 ? 'polyglot-truncated-cap' : spec.corpusId,
        queryCount: labels.length,
        queries: { sourceDigest: sourceDigest(index), ablations: { rows: labels } },
      }
    })
    const report = {
      workload: { ...workload, holdoutSha256: digest(holdout.review) },
      review: holdout.review,
      corpora: rows,
    }
    expect(JSON.stringify(report)).not.toContain('private ')
    expect(JSON.stringify(report)).not.toContain('service_0.ts')
    const check = () => verifyHoldout(report, pem, revision)
    expect(check).not.toThrow()
    expect(() => verifyHoldout(report, '', revision)).toThrow()
    const labels = rows[0]!.queries.ablations.rows
    labels[0]!.grades[0]![1] = 1
    expect(check).toThrow()
    labels[0]!.grades[0]![1] = 3
    expect(check).not.toThrow()
    rows[2]!.queries.ablations.rows.pop()
    expect(check).toThrow()
    rows[2]!.queries.ablations.rows = rows[1]!.queries.ablations.rows
    expect(check).not.toThrow()
    report.review.body.corpora[0]!.labels[0]!.ranges[0]![1]++
    report.workload.holdoutSha256 = digest(report.review)
    expect(check).toThrow()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

test('refuses mismatched, duplicate, short, out-of-range and training questions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'holdout-'))
  try {
    const { file, indexes, corpora, save, load } = await fixture(root)
    const first = corpora[0]!
    const q = first.questions[0]!
    const read = (query: string) => readHoldout(file, pem, revision, workload, { ...split, queries: new Set([sha256(query)]) })
    expect(() => read(q.query)).toThrow()
    expect(() => readHoldout(file, pem, { ...revision, commit: sha256('changed') }, workload, split)).toThrow()
    expect(() => reviewedCorpus(load(), first.corpusId, indexes[1]!)).toThrow()
    const changed = JSON.parse(fs.readFileSync(file, 'utf8'))
    changed.corpora[0].questions[0].query = 'different'
    fs.writeFileSync(file, JSON.stringify(changed))
    expect(load).toThrow()
    q.relevant[0]!.endLine = 1000
    save()
    expect(() => reviewedCorpus(load(), first.corpusId, indexes[0]!)).toThrow()
    q.relevant[0]!.endLine = 1
    q.query = corpora[1]!.questions[0]!.query
    expect(() => { save(); load() }).toThrow()
    q.query = 'different'
    first.questions.pop()
    expect(() => { save(); load() }).toThrow()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 30_000)
