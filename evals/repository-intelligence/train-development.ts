import { verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'

import { LINEAR_RANKER_FEATURE_ORDER } from '../../packages/indexer/src/ranker-model'
import { readBrokerPublicKey, trustedKey } from './broker-key'
import { hashSchema, sha256, unique } from './paired-live-corpus'
import {
  containsUnredactedSecret,
  PairedAttemptResultSchema,
  type IntelligenceRunBundle,
} from './schemas'

const pin = hashSchema.refine(s => !/^(.{1,8})\1+$/.test(s) && s !== sha256(''))
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/@+-]{0,159}$/)
const features = z.record(z.enum(LINEAR_RANKER_FEATURE_ORDER), z.number().finite().min(0).max(1))
const outcome = z.object({
  success: z.boolean(),
  calls: z.number().int().nonnegative(),
  evidenceSha256: pin,
}).strict()
const row = z.object({
  repoId: id,
  sourceSha256: pin,
  taskId: id,
  taskClass: PairedAttemptResultSchema.shape.taskFamily,
  querySha256: pin,
  positive: features,
  negative: features,
  fixed: outcome,
  candidate: outcome,
  regression: z.boolean(),
}).strict()
const development = z.object({
  schemaVersion: z.literal(1),
  operation: z.literal('measured-development-v1'),
  commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  dirtyTreeDigest: z.string().regex(/^[a-f0-9]{24}$/),
  nativeSha256: pin,
  workerSha256: pin,
  strategyId: z.literal('path-affinity'),
  strategyVersion: z.literal('v1'),
  rows: row.array().min(30).max(10000),
}).strict()
const signed = z.object({
  body: z.record(z.string(), z.unknown()),
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
}).strict()

export type Revision = Pick<IntelligenceRunBundle, 'commit' | 'dirtyTreeDigest'>
export type VerifiedDevelopment = ReturnType<typeof verifyDevelopment>

export function verifyDevelopment(input: unknown, pem: string, revision: Revision) {
  // Verify the original JSON order, and retain it for independent gate replay.
  const receipt = signed.parse(input)
  const signature = Buffer.from(receipt.signature, 'base64')
  const bytes = JSON.stringify(receipt.body)
  if (signature.toString('base64') !== receipt.signature || containsUnredactedSecret(bytes) ||
      !verify(null, Buffer.from(bytes), trustedKey(pem), signature))
    throw new Error('Invalid development signature or unsafe payload')
  const body = development.parse(receipt.body)
  const { rows } = body
  const sources = new Map<string, string>()
  for (const r of rows) {
    const repo = r.repoId.toLowerCase()
    if (sources.has(r.sourceSha256) && sources.get(r.sourceSha256) !== repo)
      throw new Error('Development source counted under multiple repositories')
    sources.set(r.sourceSha256, repo)
  }
  if (body.commit !== revision.commit || body.dirtyTreeDigest !== revision.dirtyTreeDigest ||
      !unique(rows.map(r => JSON.stringify([r.repoId.toLowerCase(), r.taskId]))) ||
      !unique(rows.map(r => JSON.stringify([r.repoId.toLowerCase(), r.querySha256]))) ||
      !unique(rows.flatMap(r => [r.fixed.evidenceSha256, r.candidate.evidenceSha256])))
    throw new Error('Stale or duplicate development evidence')
  return { receipt, body }
}

export interface TrainOptions {
  outDir?: string
  writeExportedArtifacts?: boolean
  developmentData?: string
  brokerPublicKey?: string
}

export function readDevelopment(options: TrainOptions, revision: Revision) {
  const { developmentData, brokerPublicKey, outDir, writeExportedArtifacts } = options
  if (developmentData === undefined && brokerPublicKey === undefined) return
  if (!developmentData || !brokerPublicKey || !outDir || writeExportedArtifacts)
    throw new Error('Measured training requires --development-data, --broker-public-key and --dir without --export-weights')
  try {
    const stat = fs.lstatSync(developmentData)
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error()
    const pem = readBrokerPublicKey(brokerPublicKey, [outDir])
    return verifyDevelopment(JSON.parse(fs.readFileSync(developmentData, 'utf8')), pem, revision)
  } catch {
    throw new Error('Could not verify signed development data')
  }
}

export function parseTrainCliArgs(argv: string[]): TrainOptions {
  const options: TrainOptions = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--export-weights') {
      options.writeExportedArtifacts = true
      continue
    }
    const key = arg === '--dir' || arg === '--out-dir' ? 'outDir'
      : arg === '--development-data' ? 'developmentData'
      : arg === '--broker-public-key' ? 'brokerPublicKey' : undefined
    if (!key) throw new Error(`Unsupported flag for intelligence:train: ${arg}`)
    const value = argv[++i]
    if (!value || value.startsWith('--') || options[key]) throw new Error(`${arg} requires one path`)
    options[key] = path.resolve(value)
  }
  return options
}
