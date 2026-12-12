import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import os from 'node:os'
import { z } from 'zod'

export const ContractCaseResultSchema = z.object({
  caseId: z.string().min(1),
  backend: z.enum(['ts-embedded', 'ts-sqlite', 'rust-native']),
  passed: z.boolean(),
  durationMs: z.number().nonnegative(),
  error: z.string().optional(),
})

export const BenchmarkLatencySchema = z.object({
  samples: z.number().int().nonnegative(),
  p50Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
  p99Ms: z.number().nonnegative(),
})

export const BenchmarkCorpusMetricsSchema = z.object({
  corpusId: z.string().min(1),
  fileCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
  recallAt10: z.number().min(0).max(1),
  mrr: z.number().min(0).max(1),
  ndcgAt10: z.number().min(0).max(1),
  filterViolations: z.number().int().nonnegative(),
  warmLexicalLatency: BenchmarkLatencySchema,
  editToVisibleLatency: BenchmarkLatencySchema,
})

export const IntelligenceRunBundleSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(['contracts', 'bench', 'train', 'paired']),
  runId: z.string().min(1),
  status: z.enum(['passed', 'failed', 'incomplete']),
  reason: z.string().optional(),
  commit: z.string().min(1),
  runtime: z.string().min(1),
  platform: z.string().min(1),
  arch: z.string().min(1),
  cpus: z.number().int().positive(),
  createdAt: z.string().min(1),
  manifestPath: z.string().min(1),
  checksum: z.string().min(1),
  payload: z.record(z.string(), z.unknown()),
})

export type IntelligenceRunBundle = z.infer<typeof IntelligenceRunBundleSchema>

export function getGitCommit(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim()
  } catch {
    return 'unknown'
  }
}

export function computeBundleChecksum(
  payload: Record<string, unknown>,
  commit: string,
  kind: string,
): string {
  return createHash('sha256')
    .update(`${kind}:${commit}:${JSON.stringify(payload)}`)
    .digest('hex')
}

export function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  )
  return sortedValues[idx]!
}

export function makeRunMetadata(kind: IntelligenceRunBundle['kind'], runId: string) {
  return {
    schemaVersion: 1 as const,
    kind,
    runId,
    commit: getGitCommit(),
    runtime: `bun-${process.versions.bun ?? 'unknown'}`,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    createdAt: new Date().toISOString(),
    manifestPath: 'evals/repository-intelligence/manifest.json',
  }
}
