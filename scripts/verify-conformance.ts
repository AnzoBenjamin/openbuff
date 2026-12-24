import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  VERIFICATION_SUPPORT_MATRIX,
  VERIFICATION_SUPPORT_MATRIX_VERSION,
} from '../common/src/util/verification-support-matrix'

import { parseArgs, helpText, runTestFiles, TEST_EVIDENCE_SCOPE, reportCliError } from './lib/verification-runner'

const CONFORMANCE_TEST_FILES = [
  'common/src/types/__tests__/toolchain-verification.test.ts',
  'common/src/util/__tests__/verification-targets.test.ts',
  'sdk/src/services/verification/__tests__/adapter-registry.test.ts',
  'sdk/src/services/verification/__tests__/sqlite-evidence-and-scheduler.test.ts',
  'sdk/src/services/verification/__tests__/verification-scheduler.test.ts',
  'sdk/src/services/verification/__tests__/two-revision-runner.test.ts',
  'sdk/src/services/verification/__tests__/cargo-compiler-output.test.ts',
  'sdk/src/services/verification/__tests__/cargo-recipe.test.ts',
  'sdk/src/services/verification/__tests__/candidate-claim.test.ts',
  'sdk/src/services/verification/__tests__/patch-proposal.test.ts',
  'sdk/src/services/verification/__tests__/investigation-engine.test.ts',
  'sdk/src/services/verification/__tests__/intelligence-learning-bridge.test.ts',
  'sdk/src/services/verification/__tests__/qualification-and-migration.test.ts',
  'sdk/src/services/verification/__tests__/core-release-gate.test.ts',
  'sdk/src/services/verification/__tests__/witness-regression.test.ts',
  'sdk/src/services/verification/__tests__/property-search.test.ts',
  'sdk/src/services/verification/__tests__/differential-timeline.test.ts',
  'sdk/src/services/verification/__tests__/temporal-model-checker.test.ts',
  'sdk/src/services/verification/__tests__/concurrency-scheduler.test.ts',
  'sdk/src/services/verification/__tests__/structural-model-checker.test.ts',
  'sdk/src/services/verification/__tests__/datalog-derivations.test.ts',
  'sdk/src/services/verification/pilots/__tests__/compatibility-guards.test.ts',
  'sdk/src/services/verification/pilots/__tests__/three-pilots.test.ts',
]

function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = path.resolve(import.meta.dir, '..')

  if (args.help) {
    process.stdout.write(helpText('conformance', []))
    return
  }
  // No profile-specific conformance mapping is defined. Do not pretend filtering occurred.
  if (args.profile) throw new Error(`Unsupported conformance profile: "${args.profile}"; omit --profile`)

  const startedAt = new Date().toISOString()
  const result = runTestFiles(repoRoot, CONFORMANCE_TEST_FILES)
  const { passed, output } = result

  const receiptBody = {
    kind: 'verify:conformance',
    matrixVersion: VERIFICATION_SUPPORT_MATRIX_VERSION,
    profile: args.profile ?? 'all',
    host: args.host,
    startedAt,
    completedAt: new Date().toISOString(),
    passed,
    evidenceScope: TEST_EVIDENCE_SCOPE,
    errors: result.errors,
    runs: result.runs,
    testFiles: CONFORMANCE_TEST_FILES,
    manifestProfiles: VERIFICATION_SUPPORT_MATRIX.map((r) => r.profileId),
  }
  const receiptSha256 = createHash('sha256')
    .update(JSON.stringify(receiptBody))
    .digest('hex')
  const receipt = { ...receiptBody, integritySha256: receiptSha256 }

  if (args.receiptOut) {
    const absOut = path.resolve(repoRoot, args.receiptOut)
    fs.mkdirSync(path.dirname(absOut), { recursive: true })
    fs.writeFileSync(absOut, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n')
  } else {
    process.stdout.write(
      `[verify:conformance] host=${args.host} profile=${args.profile ?? 'all'} status=${passed ? 'PASS' : 'FAIL'} sha256=${receiptSha256.slice(0, 12)}\n`,
    )
    process.stdout.write(TEST_EVIDENCE_SCOPE + '\n')
    if (!passed) process.stderr.write(output + '\n')
  }

  process.exit(passed ? 0 : 1)
}

if (import.meta.main) {
  try { main() } catch (error) { reportCliError(error) }
}
