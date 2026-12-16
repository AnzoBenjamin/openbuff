import { createHash } from 'node:crypto'
import { execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

export const ContractBackendSchema = z.enum([
  'ts-embedded',
  'ts-sqlite',
  'rust-native',
])
export type ContractBackend = z.infer<typeof ContractBackendSchema>

export const ContractCaseResultSchema = z.object({
  caseId: z.string().min(1),
  backend: ContractBackendSchema,
  passed: z.boolean(),
  durationMs: z.number().nonnegative(),
  details: z.record(z.string(), z.unknown()).optional(),
  error: z.string().optional(),
})
export type ContractCaseResult = z.infer<typeof ContractCaseResultSchema>

export const BenchmarkLatencySchema = z.object({
  samples: z.number().int().nonnegative(),
  p50Ms: z.number().nonnegative(),
  p95Ms: z.number().nonnegative(),
  p99Ms: z.number().nonnegative(),
})
export type BenchmarkLatency = z.infer<typeof BenchmarkLatencySchema>

export const BenchmarkCorpusMetricsSchema = z.object({
  corpusId: z.string().min(1),
  fileCount: z.number().int().nonnegative(),
  queryCount: z.number().int().nonnegative().optional(),
  truncated: z.boolean(),
  recallAt10: z.number().min(0).max(1),
  mrr: z.number().min(0).max(1),
  ndcgAt10: z.number().min(0).max(1),
  candidateRecallAt10: z.number().min(0).max(1).optional(),
  candidateMrr: z.number().min(0).max(1).optional(),
  candidateNdcgAt10: z.number().min(0).max(1).optional(),
  referenceRecallAt10: z.number().min(0).max(1).optional(),
  referenceMrr: z.number().min(0).max(1).optional(),
  referenceNdcgAt10: z.number().min(0).max(1).optional(),
  precisionAt10: z.number().min(0).max(1).optional(),
  falseNegatives: z.number().int().nonnegative().optional(),
  noiseRateAt10: z.number().min(0).max(1).optional(),
  filterViolations: z.number().int().nonnegative(),
  warmLexicalLatency: BenchmarkLatencySchema,
  referenceLexicalLatency: BenchmarkLatencySchema.optional(),
  editToVisibleLatency: BenchmarkLatencySchema,
  warmAttachLatency: BenchmarkLatencySchema.optional(),
  hnswRecallAt10: z.number().min(0).max(1).optional(),
  idleUnnecessaryWork: z.number().int().nonnegative().optional(),
})
export type BenchmarkCorpusMetrics = z.infer<
  typeof BenchmarkCorpusMetricsSchema
>

export const PairedArmSchema = z.enum([
  'old-full-system',
  'new-index-memory-off',
  'new-index-old-memory',
  'new-index-new-memory-fixed-strategy',
  'full-system',
  'no-history-control',
])
export type PairedArm = z.infer<typeof PairedArmSchema>

export const PairedAttemptResultSchema = z.object({
  attemptId: z.string().trim().min(1),
  repoId: z.string().trim().min(1),
  taskId: z.string().trim().min(1),
  taskFamily: z.enum([
    'bug-fix',
    'feature',
    'refactor',
    'test-repair',
    'unrelated-work',
    'adversarial-stale-history',
  ]),
  arm: PairedArmSchema,
  modelFamily: z.string().trim().min(1).toLowerCase(),
  seed: z.number().int().nonnegative(),
  success: z.boolean(),
  firstPassSuccess: z.boolean(),
  repeatedMistakes: z.number().int().nonnegative(),
  wrongRoleReuse: z.number().int().nonnegative(),
  staleEvidenceUsed: z.number().int().nonnegative(),
  trustViolations: z.number().int().nonnegative(),
  tampered: z.boolean(),
  tokens: z.number().int().nonnegative(),
  latencyMs: z.number().nonnegative(),
  costUsd: z.number().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
})
export type PairedAttemptResult = z.infer<typeof PairedAttemptResultSchema>

export const IntelligenceRunBundleSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(['contracts', 'bench', 'train', 'paired']),
  runId: z.string().min(1),
  status: z.enum(['passed', 'failed', 'incomplete']),
  reason: z.string().optional(),
  commit: z.string().min(1),
  dirtyTreeDigest: z.string().min(1).optional(),
  clockSource: z
    .enum(['monotonic-performance-now', 'synthetic'])
    .default('monotonic-performance-now'),
  dryRun: z.boolean().optional(),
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

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[po]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |PRIVATE )?PRIVATE KEY-----/g,
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]')
  }
  return out
}

export function containsUnredactedSecret(value: unknown): boolean {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0
    if (pattern.test(serialized)) {
      return true
    }
  }
  return false
}

export function getGitCommit(): string {
  try {
    const repoRoot = path.resolve(import.meta.dir, '../..')
    return execSync('git rev-parse HEAD', {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim()
  } catch {
    return 'unknown'
  }
}

export function getDirtyTreeDigest(): string {
  try {
    const repoRoot = path.resolve(import.meta.dir, '../..')
    const raw = execSync('git status --porcelain=v1 -z -uall', {
      cwd: repoRoot,
      encoding: 'buffer',
      maxBuffer: 32 * 1024 * 1024,
    })
    const entries = raw
      .toString('utf8')
      .split('\0')
      .filter((entry) => entry.length > 0)
    const hasher = createHash('sha256')
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      hasher.update(entry)
      hasher.update('\0')
      const statusCode = entry.slice(0, 2)
      const relPath = entry.slice(3)
      // On rename (`R ` / `C `), git porcelain `-z` emits destination first, then source as next entry
      if (statusCode.startsWith('R') || statusCode.startsWith('C')) {
        const orig = entries[i + 1] ?? ''
        hasher.update(orig)
        hasher.update('\0')
        i += 1
      }
      if (!relPath) continue
      const absPath = path.join(repoRoot, relPath)
      try {
        const stat = fs.lstatSync(absPath)
        if (stat.isSymbolicLink()) {
          hasher.update(`symlink:${fs.readlinkSync(absPath)}\0`)
        } else if (stat.isFile()) {
          if (stat.size <= 10 * 1024 * 1024) {
            const fileSha = createHash('sha256')
              .update(fs.readFileSync(absPath))
              .digest('hex')
            hasher.update(`file:${stat.size}:${fileSha}\0`)
          } else {
            hasher.update(`large:${stat.size}:${stat.mtimeMs}\0`)
          }
        }
      } catch {
        hasher.update('missing\0')
      }
    }
    return hasher.digest('hex').slice(0, 24)
  } catch {
    return 'unknown'
  }
}

export function writePrivateBundleFile(
  outDir: string,
  fileName: string,
  data: unknown,
): string {
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 })
  try {
    fs.chmodSync(outDir, 0o700)
  } catch {
    // Best-effort on non-POSIX hosts
  }
  const outPath = path.join(outDir, fileName)
  fs.writeFileSync(outPath, JSON.stringify(data, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
  try {
    fs.chmodSync(outPath, 0o600)
  } catch {
    // Best-effort on non-POSIX hosts
  }
  return outPath
}

export interface BundleChecksumEnvelope {
  status?: string
  dryRun?: boolean
  dirtyTreeDigest?: string
  platform?: string
  arch?: string
  clockSource?: string
  runId?: string
  createdAt?: string
  manifestPath?: string
  runtime?: string
  cpus?: number
}

export function computeBundleChecksum(
  payload: Record<string, unknown>,
  commit: string,
  kind: string,
  envelope?: BundleChecksumEnvelope,
): string {
  if (envelope) {
    // Use a fixed field order for both producer metadata and parsed bundles.
    const header = [
      'v3',
      kind,
      commit,
      envelope.status,
      envelope.dryRun,
      envelope.dirtyTreeDigest,
      envelope.platform,
      envelope.arch,
      envelope.clockSource,
      envelope.runId,
      envelope.createdAt,
      envelope.manifestPath,
      envelope.runtime,
      envelope.cpus,
    ]
    return createHash('sha256')
      .update(JSON.stringify(header))
      .update(JSON.stringify(payload))
      .digest('hex')
  }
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

export function summarizeLatencies(
  samples: readonly number[],
): BenchmarkLatency {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    samples: sorted.length,
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
  }
}

export function computeNdcgAtK(
  rankedPaths: readonly string[],
  gradedRelevance: ReadonlyMap<string, number>,
  k = 10,
): number {
  const top = rankedPaths.slice(0, k)
  let dcg = 0
  for (let i = 0; i < top.length; i++) {
    const gain = gradedRelevance.get(top[i]!) ?? 0
    if (gain > 0) {
      dcg += (Math.pow(2, gain) - 1) / Math.log2(i + 2)
    }
  }
  const idealGains = [...gradedRelevance.values()]
    .filter((g) => g > 0)
    .sort((a, b) => b - a)
    .slice(0, k)
  if (idealGains.length === 0) return 0
  let idcg = 0
  for (let i = 0; i < idealGains.length; i++) {
    idcg += (Math.pow(2, idealGains[i]!) - 1) / Math.log2(i + 2)
  }
  return idcg > 0 ? dcg / idcg : 0
}

export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function makeRunMetadata(
  kind: IntelligenceRunBundle['kind'],
  runId: string,
  options?: { dryRun?: boolean },
) {
  return {
    schemaVersion: 1 as const,
    kind,
    runId,
    commit: getGitCommit(),
    dirtyTreeDigest: getDirtyTreeDigest(),
    clockSource: 'monotonic-performance-now' as const,
    ...(options?.dryRun !== undefined ? { dryRun: options.dryRun } : {}),
    runtime: `bun-${process.versions.bun ?? 'unknown'}`,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    createdAt: new Date().toISOString(),
    manifestPath: 'evals/repository-intelligence/manifest.json',
  }
}
