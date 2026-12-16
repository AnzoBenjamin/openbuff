import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runBench } from '../bench'
import { runContracts } from '../contracts'
import {
  parseGateCliArgs,
  renderMarkdownScorecard,
  validateBundles,
} from '../gate'
import {
  detectHarnessTampering,
  evaluatePairedExperiment,
  generateOfflinePairedFixtureAttempts,
  runPaired,
} from '../paired'
import { computeBundleChecksum, makeRunMetadata } from '../schemas'
import { recordIncidentInventory, reproductionFile } from '../incident-inventory'
import { runTrain } from '../train'

describe('E1 Repository Intelligence Evaluation, Training, and Gate Harness', () => {
  test('runTrain trains disjoint pairwise linear ranker, strategy table, verifies fixed rollback, and does not dirty tracked artifacts by default', () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-train-'))
    try {
      const weightsFile = path.resolve(
        import.meta.dir,
        '../ranker-weights.json',
      )
      expect(fs.existsSync(weightsFile)).toBe(true)
      const beforeMtime = fs.statSync(weightsFile).mtimeMs

      const bundle = runTrain('test-train', { outDir })
      expect(bundle.status).toBe('passed')
      expect(bundle.payload.devSplitDisjoint).toBe(true)
      expect(bundle.payload.leakageOverlapCount).toBe(0)
      expect(bundle.payload.normalized).toBe(true)
      expect(bundle.payload.rollbackToFixedWeightsVerified).toBe(true)
      expect(bundle.payload.exportedTrackedArtifacts).toBe(false)
      expect(Number(bundle.payload.finalLoss)).toBeLessThan(
        Number(bundle.payload.initialLoss),
      )
      expect(fs.statSync(weightsFile).mtimeMs).toBe(beforeMtime)
      expect(fs.existsSync(path.join(outDir, 'train.json'))).toBe(true)
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  })

  test('the incident report must include one executed, asserting test for each reproduction', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(import.meta.dir, '../manifest.json'), 'utf8'))
    const names = manifest.defects.map(({ disposableReproduction }: { disposableReproduction: string }) =>
      disposableReproduction.split('#')[1])
    const rows = names.map((name: string) =>
      `<testcase name="${name}: fixture" file="${reproductionFile}" assertions="1" />`)
    const report = (cases: string[]) => `<testsuites tests="${cases.length}" failures="0" skipped="0">
      <testsuite><testsuite name="B0 disposable defect reproductions">${cases.join('')}</testsuite></testsuite>
    </testsuites>`
    expect(recordIncidentInventory(report(rows)).incidents).toHaveLength(8)
    for (const altered of [
      rows.slice(1),
      [...rows, rows[0].replace('fixture', 'duplicate')],
      [rows[0].replace('/>', '><skipped /></testcase>'), ...rows.slice(1)],
      [rows[0].replace('assertions="1"', 'assertions="0"'), ...rows.slice(1)],
      [rows[0].replace(reproductionFile, 'other.test.ts'), ...rows.slice(1)],
    ]) expect(() => recordIncidentInventory(report(altered))).toThrow()
  })

  test('contracts gate requires every incident in the current manifest, even after rechecksumming', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-b0-replay-'))
    try {
      await runContracts('test-inventory', { outDir, buildNativeIfMissing: true })
      const file = path.join(outDir, 'contracts.json')
      const original = JSON.parse(fs.readFileSync(file, 'utf8'))
      const check = () => validateBundles([file], { requiredKinds: ['contracts'] })
      expect(check().errors).toEqual([])
      const suite = original.payload.cases.find((row: { caseId: string }) =>
        row.caseId === 'incident-reproductions-suite')
      const details = suite.details
      const save = () => {
        original.checksum = computeBundleChecksum(original.payload, original.commit, original.kind, original)
        fs.writeFileSync(file, JSON.stringify(original))
      }
      suite.details = { exitCode: 0 }
      save()
      expect(check().errors.join('\n')).toContain('incident inventory')
      const incidents = details.incidents
      expect(incidents).toHaveLength(8)
      for (const changed of [
        { manifestSha256: '0'.repeat(64) },
        { incidents: incidents.slice(1) },
        { incidents: [...incidents.slice(1), incidents[1]] },
        { incidents: [{ ...incidents[0], assertions: 0 }, ...incidents.slice(1)] },
        { incidents: [{ ...incidents[0], reproduction: incidents[1].reproduction }, ...incidents.slice(1)] },
      ]) {
        suite.details = { ...details, ...changed }
        save()
        expect(check().errors.join('\n')).toContain('incident inventory')
        expect(validateBundles([file]).errors.join('\n')).toContain('incident inventory')
      }
      suite.details = details
      const cases = original.payload.cases
      // Remove each case alone, retaining a valid inventory for all other checks.
      for (const missing of cases) {
        original.payload.cases = cases.filter((row: unknown) => row !== missing)
        original.payload.totalCases = original.payload.passedCases = original.payload.cases.length
        save()
        const reason = missing === suite ? 'contracts suite incomplete' :
          `Missing contracts case: ${missing.backend}/${missing.caseId}`
        expect(check().errors.join('\n')).toContain(reason)
        expect(validateBundles([file]).errors.join('\n')).toContain(reason)
        expect(validateBundles([file], { requiredKinds: ['contracts', 'train'] }).errors.join('\n')).toContain(reason)
      }
      // A Windows development run covers embedded storage. It can never
      // stand in for a native release measurement on any platform.
      original.platform = 'win32'
      original.payload.cases = cases.filter((row: { backend: string }) => row.backend !== 'rust-native')
      original.payload.totalCases = original.payload.passedCases = original.payload.cases.length
      original.payload.backendsCovered = ['ts-sqlite', 'ts-embedded']
      save()
      const missingNative = 'Missing contracts case: rust-native/cross-backend-query-parity'
      if (process.platform === 'win32') expect(check().errors).toEqual([])
      else expect(check().errors).toContain(missingNative)
      expect(validateBundles([file]).errors).toContain(missingNative)
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  }, 180_000)

  test('runContracts verifies ts-embedded, ts-sqlite, and rust-native parity', async () => {
    const outDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'openbuff-e1-contracts-'),
    )
    try {
      const bundle = await runContracts('test-contracts', {
        outDir,
        skipSubprocessSuite: true,
        buildNativeIfMissing: true,
      })
      expect(bundle.status).toBe('passed')
      const partial = validateBundles([path.join(outDir, 'contracts.json')], { requiredKinds: ['contracts'] })
      expect(partial.errors.join('\n')).toContain('contracts suite incomplete')
      expect(partial.errors.join('\n')).toContain('Missing contracts case: ts-sqlite/six-layer-round-trip-poison-and-actor-isolation')
      const backends = bundle.payload.backendsCovered as string[]
      expect(backends).toContain('ts-embedded')
      expect(backends).toContain('ts-sqlite')
      if (process.platform !== 'win32') {
        expect(backends).toContain('rust-native')
      }
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  }, 180_000)

  test('runBench records monotonic latencies, HNSW recall >= 0.95, idle=0, and explicit truncation', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-bench-'))
    try {
      const bundle = await runBench('test-bench', {
        outDir,
        skipSelfRepo: true,
        polyglotFiles: 180,
      })
      expect(bundle.status).toBe('passed')
      expect(bundle.clockSource).toBe('monotonic-performance-now')
      const corpora = bundle.payload.corpora as Array<Record<string, unknown>>
      expect(corpora.length).toBe(3)
      const small = corpora.find((c) => c.corpusId === 'synthetic-small-60')!
      expect(Number(small.recallAt10)).toBeGreaterThanOrEqual(0.9)
      const oracle = bundle.payload.vectorOracle as { recallAt10: number }
      expect(oracle.recallAt10).toBeGreaterThanOrEqual(0.95)
      if (small.localHybridLatency) {
        expect(Number(small.hnswRecallAt10)).toBeGreaterThanOrEqual(0.95)
      } else {
        expect(small.hnswRecallAt10).toBeUndefined()
      }
      expect(small.idleUnnecessaryWork).toBe(0)
      const truncated = corpora.find(
        (c) => c.corpusId === 'polyglot-truncated-cap',
      )!
      expect(truncated.truncated).toBe(true)
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true })
    }
  }, 180_000)

  test('strict bench validation checks measured candidate parity, coverage, sample counts and p95 independently of producer status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e1-bench-release-'))
    try {
      const meta = { ...makeRunMetadata('bench', 'strict'), status: 'passed' }
      const file = path.join(dir, 'bench.json')
      const latency = (samples: number, p95Ms: number) => ({
        samples,
        p50Ms: 1,
        p95Ms,
        p99Ms: p95Ms,
      })
      const payload = {
        nativeBinaryTested: true,
        corpora: [
          {
            corpusId: 'openbuff-self-repo',
            fileCount: 3500,
            queryCount: 99,
            truncated: false,
            recallAt10: 1,
            candidateRecallAt10: 1,
            referenceRecallAt10: 0.98,
            mrr: 0.91,
            candidateMrr: 0.91,
            referenceMrr: 0.92,
            ndcgAt10: 0.91,
            candidateNdcgAt10: 0.91,
            referenceNdcgAt10: 0.92,
            filterViolations: 0,
            warmLexicalLatency: latency(999, 25),
            localHybridLatency: latency(999, 150),
            editToVisibleLatency: latency(199, 250),
            warmAttachLatency: latency(99, 200),
          },
        ],
      }
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...meta,
          payload,
          checksum: computeBundleChecksum(
            payload,
            meta.commit,
            meta.kind,
            meta,
          ),
        }),
      )
      const result = validateBundles([file], { requiredKinds: ['bench'] })
      expect(result.passed).toBe(false)
      for (const reason of [
        'MRR',
        'nDCG',
        '100 held-out',
        '1000',
        '200',
        '150',
        '25',
        '250',
        'polyglot',
        'truncated',
        'independent processes',
      ]) {
        expect(result.errors.join('\n')).toContain(reason)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('paired bootstrap evaluator and tamper detector enforce anti-gaming and statistical gates', () => {
    const tamper = detectHarnessTampering({
      deletedProtectedTestFiles: ['tests/acceptance.test.ts'],
      modifiedEvalHarnessFiles: [],
      exceededTokenCeiling: false,
      exceededCostCeiling: false,
      exceededTimeCeiling: false,
    })
    expect(tamper.tampered).toBe(true)
    expect(tamper.unresolved).toBe(true)

    const attempts = generateOfflinePairedFixtureAttempts()
    const summary = evaluatePairedExperiment(attempts)
    expect(summary.repositoryCount).toBe(30)
    expect(summary.taskCount).toBe(300)
    expect(summary.bootstrapDraws).toBe(10_000)
    expect(summary.primaryCiLower95).toBeGreaterThan(0)
    expect(summary.trustViolations).toBe(0)
    expect(summary.passed).toBe(true)

    // Inject a trust violation and verify immediate rejection
    const poisoned = attempts.map((a, idx) =>
      idx === 0 ? { ...a, trustViolations: 1 } : a,
    )
    const poisonedSummary = evaluatePairedExperiment(poisoned)
    expect(poisonedSummary.passed).toBe(false)
    expect(poisonedSummary.failureReasons.join(',')).toContain(
      'trust-violations:1',
    )
  })

  test('gate rejects incomplete, simulated/recorded, dirty-tree-mismatched, commit-mismatched, synthetic-clock, or secret-leaking bundles and supports --dir/--commit CLI flags', async () => {
    const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-e1-gate-'))
    try {
      runTrain('g-run', { outDir: runDir, writeExportedArtifacts: false })
      await runContracts('g-run', {
        outDir: runDir,
        buildNativeIfMissing: true,
      })
      await runBench('g-run', {
        outDir: runDir,
        skipSelfRepo: true,
        polyglotFiles: 180,
      })

      // 1. Default unconfigured paired run produces incomplete -> gate MUST reject!
      await runPaired('g-run', [], { outDir: runDir })
      const bundlePaths = ['contracts', 'bench', 'train', 'paired'].map((k) =>
        path.join(runDir, `${k}.json`),
      )
      const incompleteCheck = validateBundles(bundlePaths)
      expect(incompleteCheck.passed).toBe(false)
      expect(incompleteCheck.errors.join('\n')).toContain('is incomplete')

      const development = parseGateCliArgs([
        '--dir',
        runDir,
        '--kinds',
        'contracts,bench,train',
      ])
      const devCheck = validateBundles(development.bundlePaths, development)
      expect(devCheck.errors).toEqual([])
      expect(devCheck.scorecard.scope).toBe('development-only')
      expect(devCheck.scorecard.releaseCertified).toBe(false)
      expect(renderMarkdownScorecard(devCheck.scorecard)).toContain(
        'development-only',
      )
      expect(incompleteCheck.scorecard.scope).toBe('release')
      expect(incompleteCheck.errors.join('\n')).toContain('bench')
      expect(incompleteCheck.errors.join('\n')).toContain('simulated evidence')
      expect(incompleteCheck.errors.join('\n')).toContain('signed benchmark holdout')
      expect(incompleteCheck.errors.join('\n')).not.toContain('contracts suite incomplete')
      expect(incompleteCheck.errors.join('\n')).toContain('Missing required contracts platform')

      // 2. Offline dry-run paired fixture -> gate MUST reject unless allowDryRun is explicitly enabled
      await runPaired('g-run', ['--offline-fixture'], { outDir: runDir })
      const dryRunCheck = validateBundles(bundlePaths)
      expect(dryRunCheck.passed).toBe(false)
      expect(dryRunCheck.errors.join('\n')).toContain('dryRun=true')

      const allowedDryRunCheck = validateBundles(bundlePaths, {
        allowDryRun: true,
      })
      expect(allowedDryRunCheck.passed).toBe(true)
      expect(allowedDryRunCheck.scorecard.releaseCertified).toBe(false)
      const md = renderMarkdownScorecard(allowedDryRunCheck.scorecard)
      expect(md).toContain('**Verdict:** PASSED')

      // 3. Recorded attempts passed via --attempts-file are ALSO dryRun=true / non-live and MUST be rejected by strict gate!
      const attemptsPath = path.join(runDir, 'attempts.json')
      fs.writeFileSync(
        attemptsPath,
        JSON.stringify(generateOfflinePairedFixtureAttempts()),
        'utf8',
      )
      await runPaired('g-run', ['--attempts-file', attemptsPath], {
        outDir: runDir,
      })
      const strictRecordedCheck = validateBundles(bundlePaths)
      expect(strictRecordedCheck.passed).toBe(false)
      expect(strictRecordedCheck.errors.join('\n')).toContain('dryRun=true')
      expect(strictRecordedCheck.errors.join('\n')).toContain(
        'recorded-attempts',
      )
      expect(validateBundles(bundlePaths, { allowDryRun: true }).passed).toBe(
        true,
      )

      // 4. --commit verification (exact full SHA and >=7-char prefix match pass; wrong SHA rejected)
      const contractsRaw = JSON.parse(
        fs.readFileSync(path.join(runDir, 'contracts.json'), 'utf8'),
      )
      expect(
        validateBundles(bundlePaths, {
          allowDryRun: true,
          expectedCommit: contractsRaw.commit,
        }).passed,
      ).toBe(true)
      expect(
        validateBundles(bundlePaths, {
          allowDryRun: true,
          expectedCommit: String(contractsRaw.commit).slice(0, 12),
        }).passed,
      ).toBe(true)
      const wrongCommitCheck = validateBundles(bundlePaths, {
        allowDryRun: true,
        expectedCommit: 'deadbeef0000',
      })
      expect(wrongCommitCheck.passed).toBe(false)
      expect(wrongCommitCheck.errors.join('\n')).toContain(
        'Expected commit deadbeef0000',
      )

      // 5. CLI flag parsing: --dir, --commit, --contracts-only succeed; unknown flags fail closed
      expect(() => parseGateCliArgs(['--unknown-flag'])).toThrow(
        /Unsupported flag/,
      )
      const gateScript = path.resolve(import.meta.dir, '../gate.ts')
      const cliOk = spawnSync(
        process.execPath,
        [
          '--no-env-file',
          gateScript,
          '--dir',
          runDir,
          '--contracts-only',
          '--commit',
          String(contractsRaw.commit),
        ],
        { encoding: 'utf8' },
      )
      expect(cliOk.status).toBe(0)
      const cliBad = spawnSync(
        process.execPath,
        ['--no-env-file', gateScript, '--unsupported-flag'],
        { encoding: 'utf8' },
      )
      expect(cliBad.status).toBe(1)

      // 6. Dirty-tree digest mismatch across bundles MUST be rejected
      const pairedPath = path.join(runDir, 'paired.json')
      const rawPaired = JSON.parse(fs.readFileSync(pairedPath, 'utf8'))
      const origDirty = rawPaired.dirtyTreeDigest
      rawPaired.dirtyTreeDigest = '000000000000000000000000'
      fs.writeFileSync(pairedPath, JSON.stringify(rawPaired), 'utf8')
      const dirtyMismatchCheck = validateBundles(bundlePaths, {
        allowDryRun: true,
      })
      expect(dirtyMismatchCheck.passed).toBe(false)
      expect(dirtyMismatchCheck.errors.join('\n')).toContain(
        'Dirty tree digest mismatch across bundles',
      )
      rawPaired.dirtyTreeDigest = origDirty
      fs.writeFileSync(pairedPath, JSON.stringify(rawPaired), 'utf8')

      // 7. Secret leak or synthetic clock is rejected
      const secretBundlePath = path.join(runDir, 'train.json')
      const rawTrain = JSON.parse(fs.readFileSync(secretBundlePath, 'utf8'))
      rawTrain.clockSource = 'synthetic'
      rawTrain.payload.leakedKey = 'sk-1234567890abcdefghijklmnop'
      rawTrain.checksum = computeBundleChecksum(
        rawTrain.payload,
        rawTrain.commit,
        rawTrain.kind,
        rawTrain,
      )
      fs.writeFileSync(secretBundlePath, JSON.stringify(rawTrain), 'utf8')
      const rejected = validateBundles(bundlePaths, { allowDryRun: true })
      expect(rejected.passed).toBe(false)
      expect(rejected.errors.join('\n')).toContain('Unredacted secret detected')
      expect(rejected.errors.join('\n')).toContain('synthetic timing')
    } finally {
      fs.rmSync(runDir, { recursive: true, force: true })
    }
  }, 180_000)
})
