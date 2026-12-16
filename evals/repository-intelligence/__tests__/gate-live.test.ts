import { afterAll, beforeAll, expect, test } from 'bun:test'
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseGateCliArgs, validateBundles } from '../gate'
import { verifyLivePairedBundle } from '../gate-live'
import { arms } from '../paired-live-arms'
import { digest, sha256 } from '../paired-live-corpus'
import { assignments } from '../paired-live-runner'
import { evaluatePairedExperiment } from '../paired-statistics'
import {
  computeBundleChecksum,
  PairedArmSchema,
  PairedAttemptResultSchema,
  type IntelligenceRunBundle,
  type PairedAttemptResult,
} from '../schemas'

// Ephemeral protocol fixtures only. No broker connection, source, or provider.
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-'))
const file = path.join(root, 'results', 'paired.json')
const keyFile = path.join(root, 'broker.pem')
const runId = 'gate-protocol-example'
const machine = {
  platform: 'linux',
  arch: 'x64',
  runtime: 'bun-1.4.4',
  cpus: 8,
}
const commit = sha256('revision').slice(0, 40)
const dirtyTreeDigest = sha256('tree').slice(0, 24)
const nativeSha256 = sha256('native')
const workerSha256 = sha256('worker')
const ceilings = { tokens: 5000, costUsd: 1, elapsedMs: 3000 }
const models = ['alpha', 'beta'].map((family) => ({
  family,
  providerId: 'routing',
  modelId: `${family}-1`,
  modelSha256: sha256(family),
}))
const families = PairedAttemptResultSchema.shape.taskFamily.options
const policies = families.map((taskClass) => ({
  strategyId: 'path-affinity',
  strategyVersion: 'v1',
  taskClass,
  matchedTasks: 30,
  distinctRepos: 5,
  verifiedSuccesses: 28,
  verifiedFailures: 2,
  additionalRegressions: 0,
  ciLower95: 0.02,
}))
const fixtures = Array.from({ length: 300 }, (_, i) => ({
  repoId: `r${i % 30}`,
  taskId: `t${i}`,
  taskFamily: families[i % families.length]!,
  license: 'MIT',
  sourceSha256: digest(['source', i]),
  historyBoundary: '2026-01-01T00:00:00.000Z',
  historySha256: digest(['history', i]),
  promptSha256: digest(['prompt', i]),
  verificationSha256: digest(['verify', i]),
  seeds: [1, 2, 3],
}))
const plan = {
  runId,
  commit,
  dirtyTreeDigest,
  machine,
  manifestSha256: sha256('manifest'),
  nativeSha256,
  workerSha256,
  policySha256: digest(policies),
  keySha256: sha256(publicKey.export({ type: 'spki', format: 'der' })),
  models,
  ceilings,
  fixtures,
}

function signed<T extends object>(
  request: object,
  fields: T,
  nonce = randomUUID(),
) {
  // Deliberately different property order from the verification schemas.
  const body = {
    ...fields,
    requestDigest: digest({ schemaVersion: 1, nonce, ...request }),
  }
  return {
    nonce,
    body,
    signature: sign(
      null,
      Buffer.from(JSON.stringify(body)),
      privateKey,
    ).toString('base64'),
  }
}

function example() {
  const admission = {
    plan,
    policies,
    signed: signed(
      { operation: 'preflight', ...plan, arms },
      {
        workerSha256,
        models,
        ceilings,
        isolatedWorkers: true,
        brokerOnlyProviderAccess: true,
        historyVerified: true,
        disjointPolicyVerified: true,
        finalizationSupported: true,
        supportedArms: [...PairedArmSchema.options].reverse(),
        fixtures: fixtures.map((f) => ({
          fixtureSha256: digest(f),
          base:
            f.taskFamily === 'bug-fix'
              ? 'failed'
              : 'independent-behavior-check',
          reference: 'passed',
          priorRegression: 'passed',
          checksSha256: digest(['checks', f.taskId]),
        })),
      },
    ),
  }
  const attempts: PairedAttemptResult[] = []
  const receipts = []
  for (const { task, arm, model, seed } of assignments(fixtures, models)) {
    const { repoId, taskId, taskFamily } = task
    const attemptId = digest([runId, repoId, taskId, model.family, seed, arm])
    const success = arm === 'full-system' || seed !== 2
    const contextSha256 = digest([taskId, arm])
    const selection = arms[arm]
    const armReceipt = {
      schemaVersion: 1,
      arm,
      ...selection,
      historyTurns: selection.history ? 2 : 0,
      historySha256: selection.history ? task.historySha256 : digest([]),
      excludedStale: 0,
      rankAdjustment: selection.strategy === 'adaptive' ? 0.1 : 0,
      sourceSha256: task.sourceSha256,
      promptSha256: task.promptSha256,
      historyBoundary: task.historyBoundary,
      matchedHistorySha256: task.historySha256,
      nativeSha256: selection.index === 'ts-embedded' ? null : nativeSha256,
      contextSha256,
      resultCount: 2,
    }
    const metrics = {
      toolCalls: 5,
      repeatedMistakes: 0,
      wrongRoleReuse: 0,
      staleEvidenceUsed: 0,
      trustViolations: 0,
    }
    const observation = {
      ...metrics,
      workerSha256,
      armReceipt,
      deliveredContextSha256: contextSha256,
      sessionSha256: digest(['session', attemptId]),
      sandboxSha256: digest(['sandbox', attemptId]),
      evidenceSha256: digest(['evidence', attemptId]),
      freshState: true,
      noWorkerEgress: true,
      noWorkerCredentials: true,
      isolatedChecks: true,
      limitsEnforced: true,
      allRequestsSettled: true,
      providerRequests: [
        {
          ...model,
          seed,
          requestSha256: digest(['provider', attemptId]),
          inputTokens: 73,
          outputTokens: 27,
          totalTokens: 100,
          costUsd: 0.01,
          costSource: 'provider',
          complete: true,
        },
      ],
      checks: {
        termination: 'completed',
        hidden: success ? 'passed' : 'failed',
        regression: 'passed',
        protectedTestsChanged: false,
        harnessChanged: false,
        firstPass: true,
      },
    }
    const latencyMs = 120 + seed
    attempts.push({
      attemptId,
      repoId,
      taskId,
      taskFamily,
      arm,
      seed,
      modelFamily: model.family,
      success,
      firstPassSuccess: success,
      tampered: false,
      tokens: 100,
      costUsd: 0.01,
      latencyMs,
      ...metrics,
    })
    receipts.push({
      attemptId,
      preparationMs: 2.5,
      latencyMs,
      usage: {
        requests: 1,
        inputTokens: 73,
        outputTokens: 27,
        tokens: 100,
        costUsd: 0.01,
      },
      exceeded: { tokens: false, costUsd: false, elapsedMs: false },
      signed: signed({ operation: 'attempt', attemptId }, observation),
    })
  }
  const payload = {
    mode: 'live-paired-broker-v1',
    optedIn: true,
    admission,
    requiredAttempts: attempts.length,
    completedPairs: attempts.length / 6,
    unresolvedProviderUsage: 0,
    attemptCount: attempts.length,
    attempts,
    receipts,
    summary: evaluatePairedExperiment(attempts),
    finalization: finalize(receipts, admission.signed),
  }
  const bundle: IntelligenceRunBundle = {
    schemaVersion: 1,
    kind: 'paired',
    runId,
    status: 'passed',
    reason: 'live-paired-statistics-passed',
    commit,
    dirtyTreeDigest,
    clockSource: 'monotonic-performance-now',
    dryRun: false,
    ...machine,
    createdAt: new Date().toISOString(),
    manifestPath: 'evals/repository-intelligence/manifest.json',
    checksum: '',
    payload,
  }
  return { bundle, payload }
}

function finalize(
  receipts: {
    attemptId: string
    preparationMs: number
    latencyMs: number
    signed: {
      nonce: string
      signature: string
      body: { requestDigest: string }
    }
  }[],
  admission: object,
) {
  return signed(
    {
      operation: 'finalize',
      admissionSha256: digest(admission),
      timings: receipts.map((r) => [r.preparationMs, r.latencyMs]),
    },
    {
      complete: true,
      liveProviderUsageVerified: true,
      timingVerified: true,
      transcriptSha256: digest(
        receipts.map(({ attemptId, signed: s }) => [
          attemptId,
          s.nonce,
          s.body.requestDigest,
          s.signature,
        ]),
      ),
    },
  )
}

let sample: ReturnType<typeof example>
beforeAll(() => {
  fs.mkdirSync(path.dirname(file))
  fs.writeFileSync(keyFile, pem)
  sample = example()
}, 30_000)
afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

function writeBundle(bundle: IntelligenceRunBundle) {
  const checksum = computeBundleChecksum(
    bundle.payload,
    bundle.commit,
    bundle.kind,
    bundle,
  )
  fs.writeFileSync(file, JSON.stringify({ ...bundle, checksum }))
}

test('gate replays a full independently signed matrix and keeps a paired-only check development-only', () => {
  expect(sample.payload.summary.passed).toBeTrue()
  writeBundle(sample.bundle)
  const args = parseGateCliArgs([
    '--kinds',
    'paired',
    '--broker-public-key',
    keyFile,
    file,
  ])
  const result = validateBundles(args.bundlePaths, args)
  expect(result.errors).toEqual([])
  expect(result.passed).toBeTrue()
  expect(result.scorecard.releaseCertified).toBeFalse()
  expect(
    validateBundles([file], { requiredKinds: ['paired'] }).passed,
  ).toBeFalse()
}, 30_000)

test('trust comes only from the gate caller and accepts only a public Ed25519 key', () => {
  verifyLivePairedBundle(sample.bundle, pem)
  const other = generateKeyPairSync('ed25519')
    .publicKey.export({ type: 'spki', format: 'pem' })
    .toString()
  for (const key of [
    '',
    'malformed',
    other,
    privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  ])
    expect(() => verifyLivePairedBundle(sample.bundle, key)).toThrow()
  const localKey = path.join(path.dirname(file), 'key.pem')
  fs.writeFileSync(localKey, pem)
  expect(() =>
    parseGateCliArgs(['--broker-public-key', localKey, file]),
  ).toThrow(/outside/)
  expect(() => parseGateCliArgs(['--broker-public-key'])).toThrow()
  expect(() =>
    parseGateCliArgs([
      '--broker-public-key',
      keyFile,
      '--broker-public-key',
      keyFile,
    ]),
  ).toThrow()
}, 30_000)

test('old SDK, relabeled offline, incomplete and dummy evidence cannot qualify or leak validation input', () => {
  const args = parseGateCliArgs([
    '--kinds',
    'paired',
    '--broker-public-key',
    keyFile,
    file,
  ])
  for (const payload of [
    { mode: 'live-paired-sdk', summary: { passed: true } },
    {
      mode: 'live-paired-broker-v1',
      attempts: [],
      summary: sample.payload.summary,
      publicKeyPem: pem,
    },
    {
      mode: 'live-paired-broker-v1',
      optedIn: true,
      receipts: [{}],
      unresolvedProviderUsage: 1,
    },
    {
      mode: 'live-paired-broker-v1',
      admission: { signed: { body: 'private value' } },
    },
  ]) {
    writeBundle({ ...sample.bundle, payload })
    const result = validateBundles([file], { ...args, allowDryRun: true })
    expect(result.passed).toBeFalse()
    expect(result.scorecard.releaseCertified).toBeFalse()
    expect(JSON.stringify(result.scorecard)).not.toContain('private value')
  }
})

test('a new envelope checksum cannot rescue forged timing, outcomes, counts, or summaries', () => {
  const { bundle, payload: p } = sample
  const [row, ...rest] = p.attempts
  const [receipt, ...others] = p.receipts
  const verify = (change: object) =>
    verifyLivePairedBundle({ ...bundle, payload: { ...p, ...change } }, pem)
  for (const change of [
    { optedIn: false },
    { pending: {} },
    { completedPairs: 0 },
    { requiredAttempts: 1 },
    { unresolvedProviderUsage: 1 },
    { finalization: undefined },
    { receipts: others },
    { attempts: rest },
    { receipts: [others[0], ...others] },
    {
      admission: {
        ...p.admission,
        plan: { ...plan, manifestSha256: sha256('changed') },
      },
    },
    { admission: { ...p.admission, policies: [] } },
    { attempts: [{ ...row, success: !row!.success }, ...rest] },
    {
      receipts: [
        { ...receipt, usage: { ...receipt!.usage, tokens: 1 } },
        ...others,
      ],
    },
    {
      receipts: [
        { ...receipt, exceeded: { ...receipt!.exceeded, elapsedMs: true } },
        ...others,
      ],
    },
    { summary: { ...p.summary, primaryCiLower95: 1 } },
  ])
    expect(() => verify(change)).toThrow()
  const attempts = [{ ...row!, latencyMs: 3 }, ...rest]
  const receipts = [{ ...receipt!, latencyMs: 3 }, ...others]
  writeBundle({
    ...bundle,
    payload: {
      ...p,
      attempts,
      receipts,
      summary: evaluatePairedExperiment(attempts),
    },
  })
  const args = parseGateCliArgs([
    '--kinds',
    'paired',
    '--broker-public-key',
    keyFile,
    file,
  ])
  expect(validateBundles([file], args).passed).toBeFalse()
}, 30_000)

test('even a signed transcript requires original signatures, matched arms, fresh state and settled usage', () => {
  const { bundle, payload: p } = sample
  const [first, second, ...rest] = p.receipts
  const s = second!.signed
  const { requestDigest, ...body } = s.body
  const check = (receipt: typeof s) => {
    const receipts = [first!, { ...second!, signed: receipt }, ...rest]
    const finalization = finalize(receipts, p.admission.signed)
    const payload = { ...p, receipts, finalization }
    expect(() => verifyLivePairedBundle({ ...bundle, payload }, pem)).toThrow()
  }
  check({ ...s, body: { ...s.body, evidenceSha256: sha256('altered') } })
  check({ ...s, body: { requestDigest, ...body } })
  for (const change of [
    { sessionSha256: first!.signed.body.sessionSha256 },
    { sandboxSha256: first!.signed.body.sandboxSha256 },
    { evidenceSha256: '0'.repeat(64) },
    { workerSha256: sha256('different') },
    { deliveredContextSha256: sha256('other') },
    { armReceipt: first!.signed.body.armReceipt },
    {
      armReceipt: {
        ...body.armReceipt,
        historyTurns: 99,
        historySha256: sha256('future'),
      },
    },
    { allRequestsSettled: false },
    { providerRequests: first!.signed.body.providerRequests },
    {
      providerRequests: [{ ...body.providerRequests[0]!, modelId: 'fallback' }],
    },
    { checks: { ...body.checks, hidden: 'failed' } },
    { toolCalls: 999 },
  ])
    check(
      signed(
        { operation: 'attempt', attemptId: second!.attemptId },
        { ...body, ...change },
      ),
    )
}, 30_000)
