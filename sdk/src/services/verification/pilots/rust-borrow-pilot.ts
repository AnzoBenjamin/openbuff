import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import type { VerificationAdapter } from '../adapter-registry'

type CargoCompilerMessage = {
  reason?: string
  message?: {
    message?: string
    code?: { code?: string } | null
    level?: string
    spans?: { file_name?: string; line_start?: number; column_start?: number; is_primary?: boolean }[]
  }
}

export type ParsedCargoCheck = Readonly<{
  diagnostics: readonly VerificationDiagnostic[]
  parserComplete: boolean
  observedPassedTests: number
  observedFailedTests: number
  observedIgnoredTests: number
}>

const TEST_SUMMARY_PATTERN = /test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;/g

export function parseCargoJsonAndTestOutput(stdout: string): ParsedCargoCheck {
  const diagnostics: VerificationDiagnostic[] = []
  let parserComplete = true
  let observedPassedTests = 0
  let observedFailedTests = 0
  let observedIgnoredTests = 0

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.includes('OPENBUFF_TRUNCATED')) {
      parserComplete = false
      continue
    }
    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as CargoCompilerMessage
        if (parsed.reason === 'compiler-message' && parsed.message) {
          const msg = parsed.message
          const primary = msg.spans?.find((s) => s.is_primary) ?? msg.spans?.[0]
          const level = msg.level === 'error' ? 'error' : msg.level === 'warning' ? 'warning' : 'info'
          diagnostics.push(
            Object.freeze({
              file: primary?.file_name ?? '<unknown>',
              line: primary?.line_start ?? 1,
              ...(primary?.column_start !== undefined ? { column: primary.column_start } : {}),
              ...(msg.code?.code ? { code: msg.code.code } : {}),
              severity: level,
              message: msg.message ?? 'Unknown compiler message',
            }),
          )
        }
      } catch {
        parserComplete = false
      }
    }
  }

  for (const match of stdout.matchAll(TEST_SUMMARY_PATTERN)) {
    observedPassedTests += Number(match[1])
    observedFailedTests += Number(match[2])
    observedIgnoredTests += Number(match[3])
  }

  return Object.freeze({
    diagnostics: Object.freeze(diagnostics),
    parserComplete,
    observedPassedTests,
    observedFailedTests,
    observedIgnoredTests,
  })
}

export function createRustBorrowRepairAdapter(options?: {
  requiredTests?: number
  toolchainVersion?: string
}): VerificationAdapter {
  const requiredTests = options?.requiredTests ?? 0

  return {
    id: 'rust-borrow-pilot',
    version: '1.0.0',
    tier: 'tier-1',
    supportedOperations: ['check', 'rank-candidates'],
    effectClass: 'isolated-local',
    ownsTarget: (rel) => rel.endsWith('.rs') || rel.endsWith('Cargo.toml'),
    checkPrerequisites: () => {
      if (options?.toolchainVersion) {
        return { available: true, toolchainVersion: options.toolchainVersion, missing: [] }
      }
      try {
        const version = execFileSync('cargo', ['--version'], { encoding: 'utf8', timeout: 3_000 }).trim()
        return { available: true, toolchainVersion: version, missing: [] }
      } catch {
        return { available: false, missing: ['cargo'] }
      }
    },
    decodeOutput: ({ planId, projectRoot, scope, inputManifestHash, stdout, exitCode }): VerificationResult => {
      const parsed = parseCargoJsonAndTestOutput(stdout)
      const hasErrors = parsed.diagnostics.some((d) => d.severity === 'error')
      const executedTests = parsed.observedPassedTests + parsed.observedFailedTests
      const testsUnsatisfied = requiredTests > 0 && (executedTests < requiredTests || parsed.observedFailedTests > 0)

      let outcome: VerificationResult['outcome'] = 'pass'
      let notice: string | undefined
      if (!parsed.parserComplete) {
        outcome = 'inconclusive'
        notice = 'Cargo JSON output was incomplete or truncated.'
      } else if (exitCode !== 0 || hasErrors || parsed.observedFailedTests > 0) {
        outcome = 'fail'
      } else if (testsUnsatisfied) {
        outcome = 'inconclusive'
        notice = `Compile-only evidence: observed ${executedTests} executed tests, but ${requiredTests} required.`
      }

      if (requiredTests > 0 && !hasErrors && parsed.parserComplete) {
        return Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `rust-${randomUUID().slice(0, 8)}`,
          planId,
          adapterId: 'rust-borrow-pilot',
          adapterVersion: '1.0.0',
          toolchainVersion: options?.toolchainVersion ?? 'cargo',
          projectRoot,
          scope,
          inputManifestHash,
          outcome,
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: parsed.parserComplete,
          payload: Object.freeze({
            kind: 'executed-cases' as const,
            requiredCases: requiredTests,
            executedCases: executedTests,
            passedCases: parsed.observedPassedTests,
            failedCases: parsed.observedFailedTests,
            skippedCases: parsed.observedIgnoredTests,
          }),
          evidenceRefs: Object.freeze([]),
          ...(notice ? { notice } : {}),
        })
      }

      return Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `rust-${randomUUID().slice(0, 8)}`,
        planId,
        adapterId: 'rust-borrow-pilot',
        adapterVersion: '1.0.0',
        toolchainVersion: options?.toolchainVersion ?? 'cargo',
        projectRoot,
        scope,
        inputManifestHash,
        outcome,
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: parsed.parserComplete,
        payload: Object.freeze({
          kind: 'diagnostics' as const,
          items: parsed.diagnostics,
          truncated: !parsed.parserComplete,
        }),
        evidenceRefs: Object.freeze([]),
        ...(notice ? { notice } : {}),
      })
    },
  }
}
