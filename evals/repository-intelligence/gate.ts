import fs from 'node:fs'
import path from 'node:path'

import {
  computeBundleChecksum,
  IntelligenceRunBundleSchema,
  type IntelligenceRunBundle,
} from './schemas'

export function validateBundles(bundlePaths: string[]): {
  passed: boolean
  errors: string[]
  bundles: IntelligenceRunBundle[]
} {
  const errors: string[] = []
  const bundles: IntelligenceRunBundle[] = []

  if (bundlePaths.length === 0) {
    errors.push('No result bundles supplied to intelligence:gate.')
    return { passed: false, errors, bundles }
  }

  for (const filePath of bundlePaths) {
    if (!fs.existsSync(filePath)) {
      errors.push(`Missing bundle file: ${filePath}`)
      continue
    }
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      const parsed = IntelligenceRunBundleSchema.parse(raw)
      const expectedChecksum = computeBundleChecksum(
        parsed.payload,
        parsed.commit,
        parsed.kind,
      )
      if (parsed.checksum !== expectedChecksum) {
        errors.push(`Checksum mismatch in ${filePath}`)
      }
      if (parsed.status !== 'passed') {
        errors.push(
          `Bundle ${parsed.kind} (${parsed.runId}) is ${parsed.status}${parsed.reason ? `: ${parsed.reason}` : ''}`,
        )
      }
      bundles.push(parsed)
    } catch (err) {
      errors.push(
        `Invalid bundle ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const commits = new Set(bundles.map((b) => b.commit))
  if (commits.size > 1) {
    errors.push(`Revision mismatch across bundles: ${[...commits].join(', ')}`)
  }

  return { passed: errors.length === 0, errors, bundles }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const result = validateBundles(args)
  const scorecard = {
    schemaVersion: 1,
    passed: result.passed,
    checkedBundles: result.bundles.length,
    errors: result.errors,
    evaluatedAt: new Date().toISOString(),
  }
  console.log(JSON.stringify(scorecard, null, 2))
  if (!result.passed) {
    process.exit(1)
  }
}
