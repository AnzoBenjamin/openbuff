import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  VERIFICATION_SUPPORT_MATRIX,
  VERIFICATION_SUPPORT_MATRIX_VERSION,
} from '../common/src/util/verification-support-matrix'

import { parseArgs, helpText, metadataOnlyBench, BENCH_EVIDENCE_SCOPE, reportCliError } from './lib/verification-runner'

function main() {
  const args = parseArgs(process.argv.slice(2))
  const repoRoot = path.resolve(import.meta.dir, '..')
  if (args.help) {
    process.stdout.write(helpText('bench', VERIFICATION_SUPPORT_MATRIX.map((r) => r.profileId)))
    return
  }
  const startMs = Date.now()

  const rows = args.profile
    ? VERIFICATION_SUPPORT_MATRIX.filter((r) => r.profileId === args.profile)
    : [...VERIFICATION_SUPPORT_MATRIX]

  if (rows.length === 0) {
    console.error(`Unknown verification benchmark profile: "${args.profile}".`)
    process.exit(2)
  }

  const violations: string[] = []
  for (const row of rows) {
    if (!row.languageSelection.toolchainAndOracle) violations.push(`${row.profileId}: missing toolchainAndOracle`)
    if (!row.languageSelection.failureSurface) violations.push(`${row.profileId}: missing failureSurface`)
    if (!row.languageSelection.isolationAndSafety) violations.push(`${row.profileId}: missing isolationAndSafety`)
    if (!row.languageSelection.whyThisProfile) violations.push(`${row.profileId}: missing whyThisProfile`)
    if (!row.rollbackCommand) violations.push(`${row.profileId}: missing rollbackCommand`)
    if (row.requiredPredicates.length === 0) violations.push(`${row.profileId}: empty requiredPredicates`)
  }

  const elapsedMs = Date.now() - startMs
  const benchmark = metadataOnlyBench(violations)
  const passed = benchmark.passed

  const receiptBody = {
    kind: 'verify:bench',
    ...benchmark,
    matrixVersion: VERIFICATION_SUPPORT_MATRIX_VERSION,
    profile: args.profile ?? 'all',
    host: args.host,
    elapsedMs,
    passed,
    profilesAudited: rows.map((r) => ({
      profileId: r.profileId,
      pilotId: r.pilotId,
      effectClass: r.effectClass,
      wallClockBudgetMs: r.resourceBudgets.wallClockMs,
    })),
    violations,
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
      `[verify:bench] host=${args.host} profiles=${rows.length} elapsedMs=${elapsedMs} status=UNAVAILABLE sha256=${integritySha256.slice(0, 12)}\n`,
    )
    process.stdout.write(BENCH_EVIDENCE_SCOPE + '\n' + benchmark.reason + '\n')
    if (!passed) {
      for (const v of violations) console.error(`  - ${v}`)
    }
  }

  process.exit(passed ? 0 : 1)
}

if (import.meta.main) {
  try { main() } catch (error) { reportCliError(error) }
}
