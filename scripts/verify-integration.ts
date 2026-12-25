import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  VERIFICATION_SUPPORT_MATRIX,
  VERIFICATION_SUPPORT_MATRIX_VERSION,
} from '../common/src/util/verification-support-matrix'

import {
  parseArgs,
  helpText,
  runTestFiles,
  TEST_EVIDENCE_SCOPE,
  reportCliError,
  type VerificationTestSelection,
} from './lib/verification-runner'

const PROFILE_TESTS: Record<string, readonly string[]> = {
  'rust-borrow-pilot': [
    'sdk/src/services/verification/pilots/__tests__/rust-borrow-pilot.integration.test.ts',
  ],
  'ts-public-api-pilot': [
    'sdk/src/services/verification/pilots/__tests__/ts-api-pilot.integration.test.ts',
  ],
  'hdl-vcd-pilot': [
    'sdk/src/services/verification/pilots/__tests__/hdl-vcd-pilot.test.ts',
  ],
  'polyglot-contract-pilot': [
    'sdk/src/services/verification/pilots/__tests__/polyglot-contract-pilot.integration.test.ts',
  ],
  'ghc-typed-hole': [
    'sdk/src/services/verification/pilots/__tests__/compiler-guided-adapters.integration.test.ts',
  ],
  'jvm-binary-compat': [
    'sdk/src/services/verification/pilots/__tests__/jvm-binary-compat-runner.integration.test.ts',
  ],
  'runtime-sanitizers': [
    'sdk/src/services/verification/pilots/__tests__/runtime-sanitizers.integration.test.ts',
  ],
  'measurement-harness': [
    'sdk/src/services/verification/__tests__/measurement-harness.test.ts',
  ],
}

// Explicit opt-in only: never turn skipped native acceptance into a default
// integration pass, or silently launch a sandbox while running the pilot lane.
const QUALIFIED_PROFILE_TESTS: Record<string, readonly string[]> = {
  'qualified-cargo-compiler': [
    'sdk/src/services/verification/__tests__/qualified-native.integration.test.ts',
    'sdk/src/services/verification/__tests__/qualified-cargo.integration.test.ts',
  ],
  'qualified-rust-vertical-slice': [
    'sdk/src/services/verification/__tests__/qualified-rust-vertical-slice.integration.test.ts',
  ],
  'formal-lean': [
    'sdk/src/services/verification/__tests__/lean-kernel.integration.test.ts',
  ],
  'formal-engines': [
    'sdk/src/services/verification/__tests__/native-datalog-souffle-parity.integration.test.ts',
    'sdk/src/services/verification/__tests__/formal-engines.integration.test.ts',
  ],
}

/**
 * TV-05a acceptance lane. Test-name filters keep this receipt tied to the
 * structured diagnostic handoff instead of allowing unrelated tests in the
 * large Base2 and hook suites to hide a missing acceptance case.
 */
const TV_05A_TESTS: readonly VerificationTestSelection[] = [
  {
    file: 'sdk/src/__tests__/file-change-hooks.test.ts',
    testNamePattern: 'retains a producer-shaped diagnostic after its raw line is truncated|does not infer the source origin of a relative span',
  },
  {
    file: 'sdk/src/__tests__/cargo-diagnostic-origin.integration.test.ts',
    testNamePattern: 'host inferred Cargo diagnostic origin',
  },
  {
    file: 'sdk/src/__tests__/nested-cargo-hooks.test.ts',
    testNamePattern: 'changed-source nested Cargo ownership',
  },
  {
    file: 'agents/__tests__/base2.test.ts',
    testNamePattern: 'base2 structured validation diagnostic handoff',
  },
  {
    file: 'agents/__tests__/gate-repair-parity.test.ts',
  },
]

const PROFILE_TEST_SELECTIONS: Record<string, readonly VerificationTestSelection[]> = {
  'tv-05a': TV_05A_TESTS,
}

const TV_05A_LIMITATIONS = ['source test lane only', 'not a packed release receipt or release qualification'] as const
const TV_05A_CONTROLS = [
  'real structured producer output survives hook clipping',
  'root and nested Cargo ownership with nested-only writable scope',
  'stable IDs and canonical/serialized helper parity',
  'malformed, warning, conflict, unavailable, stale, escape, no-op and unrelated-mutation refusals',
  'exact rerun count and surviving sibling finding preservation',
] as const

function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = path.resolve(import.meta.dir, '..')

  if (args.help) {
    process.stdout.write(helpText('integration', [
      ...Object.keys(PROFILE_TESTS),
      ...Object.keys(QUALIFIED_PROFILE_TESTS),
      ...Object.keys(PROFILE_TEST_SELECTIONS),
    ]))
    return
  }
  let selectedTests: VerificationTestSelection[]
  if (args.profile) {
    const tests = Object.hasOwn(PROFILE_TESTS, args.profile) ? PROFILE_TESTS[args.profile]
      : Object.hasOwn(QUALIFIED_PROFILE_TESTS, args.profile) ? QUALIFIED_PROFILE_TESTS[args.profile]
        : PROFILE_TEST_SELECTIONS[args.profile]
    if (!tests) {
      console.error(`Unknown or unsupported integration profile: "${args.profile}". Valid profiles: ${[
        ...Object.keys(PROFILE_TESTS),
        ...Object.keys(QUALIFIED_PROFILE_TESTS),
        ...Object.keys(PROFILE_TEST_SELECTIONS),
      ].join(', ')}`)
      process.exit(2)
    }
    selectedTests = [...tests]
  } else {
    selectedTests = [
      ...Object.values(PROFILE_TESTS).flat(),
      'cli/src/commands/__tests__/verify-command.test.ts',
      'cli/src/commands/__tests__/verify-discover-command.test.ts',
      // Actual admitted Cargo producer -> schema -> Base2 repair handoff.
      // A missing required tool/skip makes this selected local lane incomplete.
      'sdk/src/__tests__/cargo-diagnostic-origin.integration.test.ts',
      'sdk/src/__tests__/nested-cargo-hooks.test.ts',
      'agents/__tests__/base2.test.ts',
      'agents/__tests__/gate-repair-parity.test.ts',
    ]
  }

  const startedAt = new Date().toISOString()
  const sourceFiles = selectedTests.map((selection) => {
    const file = typeof selection === 'string' ? selection : selection.file
    const absoluteFile = path.resolve(repoRoot, file)
    return {
      file,
      ...(fs.existsSync(absoluteFile)
        ? { sha256: createHash('sha256').update(fs.readFileSync(absoluteFile)).digest('hex') }
        : { unavailable: true }),
    }
  })
  const result = runTestFiles(repoRoot, selectedTests)
  const { passed, output } = result

  const receiptBody = {
    kind: 'verify:integration',
    matrixVersion: VERIFICATION_SUPPORT_MATRIX_VERSION,
    profile: args.profile ?? 'all',
    host: args.host,
    startedAt,
    completedAt: new Date().toISOString(),
    passed,
    evidenceScope: TEST_EVIDENCE_SCOPE,
    errors: result.errors,
    runs: result.runs,
    testFiles: selectedTests,
    sourceFiles,
    runtime: {
      bun: typeof Bun === 'undefined' ? undefined : Bun.version,
      platform: process.platform,
      arch: process.arch,
    },
    ...(args.profile === 'tv-05a' ? {
      qualification: {
        lane: 'TV-05a structured diagnostic handoff',
        maturity: 'working-integration',
        host: args.host,
        controls: TV_05A_CONTROLS,
        limitations: TV_05A_LIMITATIONS,
      },
    } : {}),
    supportMatrixCount: VERIFICATION_SUPPORT_MATRIX.length,
  }
  const integritySha256 = createHash('sha256')
    .update(JSON.stringify(receiptBody))
    .digest('hex')
  const receipt = { ...receiptBody, integritySha256 }

  if (args.receiptOut) {
    const absOut = path.resolve(repoRoot, args.receiptOut)
    fs.mkdirSync(path.dirname(absOut), { recursive: true })
    fs.writeFileSync(absOut, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(receipt, null, 2) + '\n')
  } else {
    process.stdout.write(
      `[verify:integration] host=${args.host} profile=${args.profile ?? 'all'} status=${passed ? 'PASS' : 'FAIL'} sha256=${integritySha256.slice(0, 12)}\n`,
    )
    process.stdout.write(TEST_EVIDENCE_SCOPE + '\n')
    if (!passed) process.stderr.write(output + '\n')
  }

  process.exit(passed ? 0 : 1)
}

if (import.meta.main) {
  try { main() } catch (error) { reportCliError(error) }
}
