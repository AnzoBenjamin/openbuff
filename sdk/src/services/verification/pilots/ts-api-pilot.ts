import { randomUUID } from 'node:crypto'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import type { VerificationAdapter } from '../adapter-registry'

export type ExportedSymbolSignature = Readonly<{
  symbol: string
  signature: string
}>

export type ConsumerCheckOutcome = Readonly<{
  consumer: string
  symbol: string
  passed: boolean
  error?: string
}>

export type TsApiComparisonReport = Readonly<{
  breakingChanges: readonly Readonly<{ symbol: string; consumer?: string; reason: string }>[]
  compatibleAdditions: number
  recommendedSemver: 'major' | 'minor' | 'patch'
}>

/**
 * Compare baseline vs. candidate TypeScript public API declarations and named consumer checks.
 */
export function compareTypeScriptPublicApi(input: {
  baseline: readonly ExportedSymbolSignature[]
  candidate: readonly ExportedSymbolSignature[]
  consumerChecks?: readonly ConsumerCheckOutcome[]
}): TsApiComparisonReport {
  const baseMap = new Map(input.baseline.map((s) => [s.symbol, s.signature]))
  const candMap = new Map(input.candidate.map((s) => [s.symbol, s.signature]))

  const breaking: { symbol: string; consumer?: string; reason: string }[] = []
  let additions = 0

  for (const [symbol, baseSig] of baseMap.entries()) {
    const candSig = candMap.get(symbol)
    if (candSig === undefined) {
      breaking.push({ symbol, reason: `Exported symbol "${symbol}" was removed.` })
    } else if (candSig !== baseSig) {
      breaking.push({
        symbol,
        reason: `Exported signature changed from "${baseSig}" to "${candSig}".`,
      })
    }
  }

  for (const symbol of candMap.keys()) {
    if (!baseMap.has(symbol)) additions++
  }

  for (const check of input.consumerChecks ?? []) {
    if (!check.passed) {
      breaking.push({
        symbol: check.symbol,
        consumer: check.consumer,
        reason: check.error ?? `Consumer "${check.consumer}" failed to compile against "${check.symbol}".`,
      })
    }
  }

  const recommendedSemver =
    breaking.length > 0 ? 'major' : additions > 0 ? 'minor' : 'patch'

  return Object.freeze({
    breakingChanges: Object.freeze(breaking.map((b) => Object.freeze(b))),
    compatibleAdditions: additions,
    recommendedSemver,
  })
}

export function createTsPublicApiAdapter(options?: {
  toolchainVersion?: string
}): VerificationAdapter {
  return {
    id: 'ts-public-api-pilot',
    version: '1.0.0',
    tier: 'tier-1',
    supportedOperations: ['check', 'compare'],
    effectClass: 'isolated-local',
    ownsTarget: (rel) => rel.endsWith('.ts') || rel.endsWith('.d.ts'),
    checkPrerequisites: () => ({
      available: true,
      toolchainVersion: options?.toolchainVersion ?? 'tsc 5.5.4',
      missing: [],
    }),
    decodeOutput: ({ planId, projectRoot, scope, inputManifestHash, stdout, exitCode }): VerificationResult => {
      try {
        const parsed = JSON.parse(stdout.trim()) as {
          baseline?: ExportedSymbolSignature[]
          candidate?: ExportedSymbolSignature[]
          consumerChecks?: ConsumerCheckOutcome[]
        }
        if (!Array.isArray(parsed.baseline) || !Array.isArray(parsed.candidate)) {
          throw new Error('Missing baseline or candidate export arrays.')
        }
        const report = compareTypeScriptPublicApi({
          baseline: parsed.baseline,
          candidate: parsed.candidate,
          consumerChecks: parsed.consumerChecks,
        })
        const outcome: VerificationResult['outcome'] =
          exitCode !== 0 || report.breakingChanges.length > 0 ? 'fail' : 'pass'

        return Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `tsapi-${randomUUID().slice(0, 8)}`,
          planId,
          adapterId: 'ts-public-api-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: options?.toolchainVersion ?? 'tsc 5.5.4',
          projectRoot,
          scope,
          inputManifestHash,
          outcome,
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: true,
          payload: Object.freeze({
            kind: 'compatibility' as const,
            breakingChanges: report.breakingChanges,
            compatibleAdditions: report.compatibleAdditions,
          }),
          evidenceRefs: Object.freeze([]),
          notice: `Recommended semver bump: ${report.recommendedSemver}.`,
        })
      } catch {
        return Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `tsapi-${randomUUID().slice(0, 8)}`,
          planId,
          adapterId: 'ts-public-api-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: options?.toolchainVersion ?? 'tsc 5.5.4',
          projectRoot,
          scope,
          inputManifestHash,
          outcome: 'inconclusive',
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: false,
          payload: Object.freeze({
            kind: 'compatibility' as const,
            breakingChanges: Object.freeze([]),
            compatibleAdditions: 0,
          }),
          evidenceRefs: Object.freeze([]),
          notice: 'API extraction output was incomplete or malformed.',
        })
      }
    },
  }
}
