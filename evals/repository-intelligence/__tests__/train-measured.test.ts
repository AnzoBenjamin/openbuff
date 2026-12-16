import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync, sign } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

import { generatePolyglot, generateSmall } from '../bench-fixtures'
import { holdoutReview, verifyHoldout } from '../bench-holdout'
import { loadTraining, verifyTrialTraining, verifyBenchmarkTraining } from '../training-replay'
import { validateBundles } from '../gate'
import { sha256 } from '../paired-live-corpus'
import { runLivePairedCorpus } from '../paired'
import { runTrain } from '../train'
import { computeBundleChecksum, makeRunMetadata, PairedArmSchema, PairedAttemptResultSchema } from '../schemas'

// Ephemeral broker protocol fixture. These observations never qualify a release.
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()

function developmentSet() {
  const { commit, dirtyTreeDigest } = makeRunMetadata('train', 'test')
  const rows = Array.from({ length: 30 }, (_, i) => {
    const positive = {
      rrf_score: 0.012, lexical_rrf: 0.011, symbol_rrf: 0.001, graph_rrf: 0,
      vector_rrf: 0, path_exact_bonus: 1, overlay_fresh_bonus: 0, evidence_confidence: 0.9,
    }
    return {
      repoId: `development-${i % 5}`,
      sourceSha256: sha256(`source-${i % 5}`),
      taskId: `task-${i}`,
      taskClass: 'bug-fix',
      querySha256: sha256(`query-${i}`),
      positive,
      negative: { ...positive, path_exact_bonus: 0, rrf_score: 0.005 },
      fixed: { success: i % 2 === 0, calls: 7, evidenceSha256: sha256(`fixed-${i}`) },
      candidate: { success: true, calls: 5, evidenceSha256: sha256(`candidate-${i}`) },
      regression: false,
    }
  })
  return {
    schemaVersion: 1, operation: 'measured-development-v1', commit, dirtyTreeDigest,
    nativeSha256: sha256('native'), workerSha256: sha256('worker'),
    strategyId: 'path-affinity', strategyVersion: 'v1', rows,
  }
}

function signed(body: ReturnType<typeof developmentSet>) {
  return { body, signature: sign(null, Buffer.from(JSON.stringify(body)), privateKey).toString('base64') }
}

function withFixture(run: (dir: string, invoke: (receipt: unknown, ...args: string[]) => number | null) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'train-protocol-'))
  const dir = path.join(root, 'results')
  const key = path.join(root, 'broker.pem')
  const file = path.join(root, 'inputs.json')
  try {
    fs.writeFileSync(key, pem)
    run(dir, (receipt, ...args) => {
      fs.writeFileSync(file, JSON.stringify(receipt))
      return spawnSync(process.execPath, ['--no-env-file', '--no-install', path.resolve(import.meta.dir, '../train.ts'), '--dir', dir, '--development-data', file, '--broker-public-key', key, ...args], { encoding: 'utf8' }).status
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('the trainer and gate independently verify signed development rows and replay the policy', () => {
  withFixture((dir, invoke) => {
    const data = developmentSet()
    expect(invoke(signed(data))).toBe(0)
    const file = path.join(dir, 'train.json')
    const check = (brokerPublicKeyPem?: string) => validateBundles([file], { requiredKinds: ['train'], brokerPublicKeyPem })
    expect(check(pem).errors).toEqual([])
    expect(check().passed).toBeFalse()
    const other = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString()
    expect(check(other).passed).toBeFalse()
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(bundle.payload.strategyEvidence).toBe('measured-development-pairs')
    expect(bundle.payload.policies[0]).toMatchObject({ matchedTasks: 30, distinctRepos: 5, verifiedSuccesses: 30 })
    expect(bundle.payload.exportedTrackedArtifacts).toBeFalse()
    for (const patch of [
      { policies: [] }, { trainedAccuracy: 0 },
      { development: { ...bundle.payload.development, body: { ...data, workerSha256: sha256('different') } } },
    ]) {
      const payload = { ...bundle.payload, ...patch }
      const checksum = computeBundleChecksum(payload, bundle.commit, 'train', bundle)
      fs.writeFileSync(file, JSON.stringify({ ...bundle, payload, checksum }))
      expect(check(pem).passed).toBeFalse()
    }
  })
}, 30_000)

test('measured evaluation binds the signed build, model, policy and disjoint source and query sets', () => {
  withFixture((dir, invoke) => {
    const data = developmentSet()
    expect(invoke(signed(data))).toBe(0)
    const file = path.join(dir, 'train.json')
    const training = loadTraining(file, pem, data, data.nativeSha256)
    expect(() => loadTraining(file, pem, data, sha256('wrong'))).toThrow()
    const first = data.rows[0]!
    const fixture = { repoId: 'unseen', sourceSha256: sha256('unseen'), promptSha256: sha256('holdout') }
    const trial = {
      nativeSha256: data.nativeSha256, workerSha256: data.workerSha256,
      trainingChecksum: training.checksum, rankerChecksum: training.ranker.checksumSha256,
      fixtures: [fixture],
    }
    const check = (change = {}, policies = training.policies) =>
      verifyTrialTraining(training, { ...trial, ...change }, policies)
    expect(() => check()).not.toThrow()
    expect(() => check({}, [])).toThrow()
    for (const field of ['workerSha256', 'nativeSha256', 'rankerChecksum', 'trainingChecksum'])
      expect(() => check({ [field]: sha256('changed') })).toThrow()
    for (const change of [{ repoId: first.repoId.toUpperCase() }, { sourceSha256: first.sourceSha256 }, { promptSha256: first.querySha256 }])
      expect(() => check({ fixtures: [{ ...fixture, ...change }] })).toThrow()
    const bench = (source = fixture.sourceSha256, query = fixture.promptSha256, ranker = trial.rankerChecksum) =>
      verifyBenchmarkTraining(training, {
        nativeBinarySha256: data.nativeSha256,
        workload: { trainingChecksum: training.checksum, rankerChecksum: trial.rankerChecksum },
        corpora: [{ corpusId: fixture.repoId, queries: { sourceDigest: `sha256:${source}`, ablations: { rankerChecksum: ranker, rows: [{ queryHash: query }] } } }],
      })
    expect(() => bench()).not.toThrow()
    expect(() => bench(first.sourceSha256)).toThrow()
    expect(() => bench(undefined, first.querySha256)).toThrow()
    expect(() => bench(undefined, undefined, sha256('other'))).toThrow()
  })
}, 30_000)

const executable = path.resolve(import.meta.dir, '../../../rust/target/release/openbuff-intelligence')
test.skipIf(process.platform === 'win32' || (!fs.existsSync(executable) && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'))(
  'a real benchmark worker applies the signed ranker, and the gate rejects a different valid training run', () => {
    withFixture((dir, invoke) => {
      const data = developmentSet()
      data.nativeSha256 = sha256(fs.readFileSync(executable))
      expect(invoke(signed(data))).toBe(0)
      const train = path.join(dir, 'train.json')
      const bench = path.join(dir, 'bench.json')
      const key = path.join(dir, '../broker.pem')
      const training = loadTraining(train, pem, data, data.nativeSha256)
      const measure = (...extra: string[]) => spawnSync(process.execPath, [
        '--no-env-file', '--no-install', path.resolve(import.meta.dir, '../bench.ts'),
        '--measurement-worker', 'signed-worker', '--dir', dir, '--profile', 'dev',
        '--skip-self-repo', '--polyglot-files', '180', '--training-bundle', train, '--broker-public-key', key, ...extra,
      ], { encoding: 'utf8' })
      const run = measure()
      expect(run.status, run.stderr).toBe(0)
      const report = JSON.parse(fs.readFileSync(bench, 'utf8'))
      expect(report.payload.corpora).toHaveLength(3)
      verifyBenchmarkTraining(training, report.payload)
      const check = () => validateBundles([bench, train], { requiredKinds: ['bench', 'train'], allowDryRun: true, brokerPublicKeyPem: pem })
      expect(check().errors).toEqual([])
      const corpora = [generateSmall(path.join(dir, 'small')), generatePolyglot(path.join(dir, 'poly'), 180)].map(({ corpusId, questions }, n) => ({
        corpusId,
        sourceDigest: report.payload.corpora[n].queries.sourceDigest,
        questions: Array.from({ length: 100 }, (_, i) => {
          const q = questions[i % questions.length]!
          return {
            query: `private probe ${i} ${q.query}`, ext: q.ext,
            relevant: [{ ...q.relevant[0]!, startLine: 1, endLine: 1 }],
          }
        }),
      }))
      const review = holdoutReview(data, corpora)
      const signature = sign(null, Buffer.from(JSON.stringify(review)), privateKey).toString('base64')
      const holdout = path.join(dir, '../holdout.json')
      fs.writeFileSync(holdout, JSON.stringify({ corpora, signature }))
      const reviewed = measure('--holdout', holdout)
      expect(reviewed.status, reviewed.stderr).toBe(0)
      const text = fs.readFileSync(bench, 'utf8')
      expect(text).not.toContain('private probe')
      expect(text).not.toContain(holdout)
      const result = JSON.parse(text)
      expect(result.status, result.reason).toBe('passed')
      verifyHoldout(result.payload, pem, data, training)
      expect(result.payload.corpora[2].queryCount).toBe(100)
      expect(result.payload.corpora[2].missingTargets).toBeGreaterThan(0)
      expect(result.payload.corpora[2].queries.queryDigest).toBe(result.payload.corpora[1].queries.queryDigest)
      expect(check().errors).toEqual([])
      result.payload.corpora[2].queries.ablations.rows[0].grades[0][1] = 2
      result.checksum = computeBundleChecksum(result.payload, result.commit, 'bench', result)
      fs.writeFileSync(bench, JSON.stringify(result))
      expect(check().errors.join(' ')).toContain('holdout')
      for (const mutate of [
        (c: typeof result) => { c.recallAt10 = c.candidateRecallAt10 = 1 },
        (c: typeof result) => { c.queries.candidate.observations.pop() },
        (c: typeof result) => { c.queries.reference.observations[0].ndcg = 0.123 },
        (c: typeof result) => { c.queries.ablations.scores.sdk.mrr = 0.123 },
        (c: typeof result) => { c.ndcgPairs.pop() },
      ]) {
        const changed = JSON.parse(text)
        mutate(changed.payload.corpora[2])
        changed.checksum = computeBundleChecksum(changed.payload, changed.commit, 'bench', changed)
        fs.writeFileSync(bench, JSON.stringify(changed))
        expect(check().errors.join(' ')).toContain('polyglot-truncated-cap')
      }
      fs.writeFileSync(bench, text)
      data.rows[0]!.fixed.calls++
      expect(invoke(signed(data))).toBe(0)
      expect(check().errors.join(' ')).toContain('benchmark training')
    })
  }, 180_000,
)

test.skipIf(!process.getuid || (!fs.existsSync(executable) && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1'))(
  'trial preflight checks training before contacting the broker and binds the approved model', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'e1-admit-')))
    const corpus = path.join(root, 'corpus')
    const socket = path.join(root, 'test.sock')
    const requests: unknown[] = []
    const server = net.createServer((channel) => {
      let message = ''
      channel.setEncoding('utf8')
      channel.on('data', (chunk) => {
        message += chunk
        if (!message.includes('\n')) return
        requests.push(JSON.parse(message))
        // Deliberately stop before authorizing any attempts.
        channel.end('{}\n')
      })
    })
    try {
      fs.chmodSync(root, 0o700)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(socket, resolve)
      })
      const data = developmentSet()
      data.nativeSha256 = sha256(fs.readFileSync(executable))
      const developmentData = path.join(root, 'inputs.json')
      const brokerPublicKey = path.join(root, 'broker.pem')
      const outDir = path.join(root, 'results')
      fs.writeFileSync(developmentData, JSON.stringify(signed(data)))
      fs.writeFileSync(brokerPublicKey, pem)
      const trained = runTrain('preflight-training', { developmentData, brokerPublicKey, outDir })
      const trainingBundle = path.join(outDir, 'train.json')
      const training = loadTraining(trainingBundle, pem, data, data.nativeSha256)
      const models = ['alpha', 'beta'].map(family => ({ family, providerId: 'local', modelId: `${family}-1`, modelSha256: sha256(family) }))
      const families = PairedAttemptResultSchema.shape.taskFamily.options
      const tasks = Array.from({ length: 300 }, (_, i) => {
        const repoId = `unseen-${i % 30}`
        const text = `export const item = ${i % 30}`
        const file = { path: 'index.ts', sha256: sha256(text) }
        const dir = path.join(corpus, repoId)
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, file.path), text)
        return {
          repoId, repoPath: repoId, taskId: `held-${i}`, taskFamily: families[i % families.length],
          prompt: `query for item ${i}`, verifyCommand: 'never-execute', license: 'MIT',
          files: [file], historyBoundary: '2026-03-01T00:00:00Z',
          history: [{...file, repoId, taskId: 'past', id: 'event', at: '2026-01-01T00:00:00Z', permitted: true, decision: 'past choice'}],
          seeds: [1,2,3], arms: PairedArmSchema.options,
        }
      })
      const manifest = JSON.stringify({ models, tasks, ceilings: { tokens: 500, costUsd: 1, elapsedMs: 5000 } })
      fs.writeFileSync(path.join(corpus, 'tasks.json'), manifest)
      const brokerConfig = path.join(root, 'broker.json')
      const invoke = async (policies: unknown) => {
        fs.writeFileSync(brokerConfig, JSON.stringify({
          schemaVersion: 1, publicKeyPem: pem, socket, manifestSha256: sha256(manifest),
          trainingBundle, workerSha256: data.workerSha256, native: { executable, sha256: data.nativeSha256 },
          models, providerIds: ['local'], policies,
        }))
        const result = await runLivePairedCorpus('admission', corpus, outDir, ['local'], { optIn: true, brokerConfig })
        expect(result.reason).toBe('unverified-live-admission')
        expect(result.payload.attemptCount).toBe(0)
      }
      await invoke([{ ...training.policies[0], ciLower95: 0.01 }])
      expect(requests).toHaveLength(0)
      await invoke(training.policies)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ operation: 'preflight', trainingChecksum: trained.checksum, rankerChecksum: trained.payload.weightsHash })
    } finally {
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 30_000,
)

test('training refuses a stale revision, duplicate evidence, reserved repositories and tracked exports', () => {
  withFixture((dir, invoke) => {
    const data = developmentSet()
    expect(invoke(signed(data), '--export-weights')).toBe(1)
    expect(invoke(signed({ ...data, commit: sha256('wrong').slice(0, 40) }))).toBe(1)
    const first = data.rows[0]!
    for (const patch of [
      { repoId: 'openbuff-heldout-54' }, { repoId: 'polyglot-monorepo-50000' },
      { candidate: first.fixed }, { querySha256: data.rows[5]!.querySha256 },
    ]) {
      expect(invoke(signed({ ...data, rows: [{ ...first, ...patch }, ...data.rows.slice(1)] }))).toBe(1)
    }
    expect(fs.existsSync(path.join(dir, 'train.json'))).toBeFalse()
  })
}, 30_000)
