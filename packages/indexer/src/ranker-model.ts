/**
 * Offline-trained pairwise linear ranker & RRF fusion (`R2`):
 * - Shares exact feature order and SHA-256 verification semantics with
 *   `rust/crates/openbuff-intelligence-core/src/rank.rs`.
 * - Scores the top 32 RRF candidates (`k = 60`) and provides one-step rollback
 *   to fixed RRF/lexical weights when disabled or invalid.
 * - In exact modes (`references`, `neighbors`, `commands`, `path`), learned
 *   scores break eligible ties only (`epsilon = 1e-6`).
 */

import { createHash } from 'node:crypto'

export const LINEAR_RANKER_FEATURE_ORDER = [
  'rrf_score',
  'lexical_rrf',
  'symbol_rrf',
  'graph_rrf',
  'vector_rrf',
  'path_exact_bonus',
  'overlay_fresh_bonus',
  'evidence_confidence',
] as const

export const RRF_K = 60
export const LINEAR_RERANK_TOP_K = 32

export interface LinearRankerWeights {
  version: string
  featureOrder: string[]
  weights: number[]
  bias: number
  means: number[]
  stds: number[]
  trainingDigest: string
  checksumSha256: string
}

export function computeLinearRankerChecksum(
  model: Omit<LinearRankerWeights, 'checksumSha256'>,
): string {
  const h = createHash('sha256')
  h.update(`${model.version}|`)
  for (const f of model.featureOrder) {
    h.update(`${f},`)
  }
  h.update('|')
  for (const w of model.weights) {
    h.update(`${w.toFixed(8)},`)
  }
  h.update(`|${model.bias.toFixed(8)}|`)
  for (const m of model.means) {
    h.update(`${m.toFixed(8)},`)
  }
  h.update('|')
  for (const s of model.stds) {
    h.update(`${s.toFixed(8)},`)
  }
  h.update(`|${model.trainingDigest}`)
  return h.digest('hex')
}

export function validateLinearRankerWeights(
  model: LinearRankerWeights | null | undefined,
): model is LinearRankerWeights {
  if (!model || typeof model.version !== 'string' || typeof model.trainingDigest !== 'string' ||
      !Array.isArray(model.featureOrder) || !Array.isArray(model.weights) ||
      !Array.isArray(model.means) || !Array.isArray(model.stds)) return false
  const n = LINEAR_RANKER_FEATURE_ORDER.length
  if (
    model.featureOrder.length !== n ||
    model.weights.length !== n ||
    model.means.length !== n ||
    model.stds.length !== n
  ) {
    return false
  }
  for (let i = 0; i < n; i++) {
    if (model.featureOrder[i] !== LINEAR_RANKER_FEATURE_ORDER[i]) return false
    if (
      !Number.isFinite(model.weights[i]) ||
      !Number.isFinite(model.means[i]) ||
      !Number.isFinite(model.stds[i])
    ) {
      return false
    }
  }
  if (!Number.isFinite(model.bias)) return false
  return computeLinearRankerChecksum(model) === model.checksumSha256
}

export function scoreLinearFeatures(
  model: LinearRankerWeights,
  features: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ],
): number {
  let acc = model.bias
  for (let i = 0; i < 8; i++) {
    const std = Math.abs(model.stds[i]!) < 1e-9 ? 1 : model.stds[i]!
    const z = (features[i]! - model.means[i]!) / std
    acc += model.weights[i]! * z
  }
  return acc
}

/** One-step rollback control returning `'fixed'` to bypass learned weights. */
export function rollbackToFixedWeights(): 'fixed' {
  return 'fixed'
}
