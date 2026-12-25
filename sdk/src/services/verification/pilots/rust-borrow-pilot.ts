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

export type ParsedCargoTestCase = Readonly<{
  name: string
  status: 'ok' | 'FAILED' | 'ignored'
}>

export type ParsedCargoCheck = Readonly<{
  diagnostics: readonly VerificationDiagnostic[]
  parserComplete: boolean
  buildSuccess?: boolean
  observedPassedTests: number
  observedFailedTests: number
  observedIgnoredTests: number
  filteredOut: number
  namedTests: readonly ParsedCargoTestCase[]
}>

const TEST_SUMMARY_PATTERN = /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; (\d+) measured; (\d+) filtered out;(?: finished in .+)?$/
const NAMED_TEST_PATTERN = /^test\s+(.+?)\s+\.\.\.\s+(ok|FAILED|ignored)(?:, .*)?$/
const MAX_REQUIRED_TESTS = 10_000

export function parseCargoJsonAndTestOutput(stdout: string, runtime?: { expectedSuites: number }): ParsedCargoCheck {
  let completedSuites = 0
  let filteredOut = 0
  const diagnostics: VerificationDiagnostic[] = []
  const namedTests: ParsedCargoTestCase[] = []
  const seenNames = new Set<string>()
  let parserComplete = true
  let buildSuccess: boolean | undefined
  let suite: { expected: number; tests: ParsedCargoTestCase[] } | undefined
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
    const running = /^running (\d+) tests?$/.exec(line)
    if (running) {
      if (suite) parserComplete = false
      const expected = Number(running[1])
      if (!Number.isSafeInteger(expected)) parserComplete = false
      suite = { expected, tests: [] }
      continue
    }
    const namedMatch = NAMED_TEST_PATTERN.exec(line)
    if (namedMatch) {
      const name = namedMatch[1]!
      // Libtest does not give a stable suite ID here. Repeated names, including
      // across binaries, are ambiguous; never silently coalesce their evidence.
      if (!suite || seenNames.has(name)) parserComplete = false
      seenNames.add(name)
      const test = Object.freeze({
        name,
        status: namedMatch[2]! as ParsedCargoTestCase['status'],
      })
      suite?.tests.push(test)
      continue
    }
    const summary = TEST_SUMMARY_PATTERN.exec(line)
    if (summary) {
      const passed = Number(summary[2])
      const failed = Number(summary[3])
      const ignored = Number(summary[4])
      const measured = Number(summary[5])
      const filtered = Number(summary[6])
      filteredOut += filtered
      if (!suite || ![passed, failed, ignored, measured, filtered].every(Number.isSafeInteger) ||
          measured !== 0 || (runtime && filtered !== 0) || suite.expected !== passed + failed + ignored ||
          suite.tests.length !== suite.expected ||
          suite.tests.filter((t) => t.status === 'ok').length !== passed ||
          suite.tests.filter((t) => t.status === 'FAILED').length !== failed ||
          suite.tests.filter((t) => t.status === 'ignored').length !== ignored ||
          (summary[1] === 'ok') !== (failed === 0)) {
        parserComplete = false
      } else {
        completedSuites++
        namedTests.push(...suite.tests)
        observedPassedTests += passed
        observedFailedTests += failed
        observedIgnoredTests += ignored
      }
      suite = undefined
      continue
    }
    // Qualified libtest uses captured output, never Cargo JSON or --nocapture.
    if (runtime || line.startsWith('test ') || line.startsWith('running ')) {
      parserComplete = false
      continue
    }
    if (line.startsWith('{')) {
      try {
        const parsed = JSON.parse(line) as CargoCompilerMessage & { success?: unknown }
        if (parsed.reason === 'build-finished') {
          if (typeof parsed.success !== 'boolean' || buildSuccess !== undefined) parserComplete = false
          // Explicit failure cannot be overwritten by a later success marker.
          buildSuccess = buildSuccess === false || parsed.success === false ? false
            : parsed.success === true ? true : undefined
        }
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
  if (suite || (runtime && completedSuites !== runtime.expectedSuites)) parserComplete = false

  return Object.freeze({
    filteredOut,
    diagnostics: Object.freeze(diagnostics),
    parserComplete,
    buildSuccess,
    observedPassedTests,
    observedFailedTests,
    observedIgnoredTests,
    namedTests: Object.freeze(namedTests),
  })
}

export function createRustBorrowRepairAdapter(options?: {
  requiredTests?: number
  toolchainVersion?: string
}): VerificationAdapter {
  const requiredTests = options?.requiredTests ?? 0
  if (!Number.isSafeInteger(requiredTests) || requiredTests < 0 || requiredTests > MAX_REQUIRED_TESTS) {
    throw new RangeError('requiredTests must be an integer between 0 and 10000.')
  }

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
      const executedTests = parsed.observedPassedTests + parsed.observedFailedTests + parsed.observedIgnoredTests
      const testsUnsatisfied = requiredTests > 0 &&
        (parsed.observedPassedTests < requiredTests || parsed.observedIgnoredTests > 0)

      let outcome: VerificationResult['outcome'] = 'pass'
      let notice: string | undefined
      if (parsed.buildSuccess === false) {
        outcome = 'fail'
      } else if (!parsed.parserComplete) {
        outcome = 'inconclusive'
        notice = 'Cargo JSON output was incomplete or truncated.'
      } else if (exitCode !== 0 || hasErrors || parsed.observedFailedTests > 0) {
        outcome = 'fail'
      } else if (requiredTests === 0 && parsed.buildSuccess !== true) {
        outcome = 'inconclusive'
        notice = 'Cargo check lacks a successful build-finished record.'
      } else if (testsUnsatisfied) {
        outcome = 'inconclusive'
        notice = `Compile-only or insufficient test evidence: observed ${parsed.observedPassedTests} passed and ${parsed.observedIgnoredTests} skipped tests, but ${requiredTests} required without skips.`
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
            ...(parsed.namedTests.length > 0
              ? { caseIds: Object.freeze(parsed.namedTests.map((t) => `${t.name}:${t.status}`)) }
              : {}),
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
