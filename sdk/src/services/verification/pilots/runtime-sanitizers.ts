import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { getChildProcessEnv } from '../../../env'
import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type SanitizerProfile = 'asan-ubsan' | 'go-race'

export type SanitizerFinding = Readonly<{
  sanitizer: 'AddressSanitizer' | 'UndefinedBehaviorSanitizer' | 'GoRaceDetector'
  summary: string
}>

export type SanitizerRunReport = Readonly<{
  profile: SanitizerProfile
  result: VerificationResult
  findings: readonly SanitizerFinding[]
  observedTestNames: readonly string[]
  /** Observed executions never establish global absence of UB or data races. */
  globalAbsenceClaimed: false
}>

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * TV-11 real C ASan + UBSan runner.
 * Compiles `cSource` in private scratch with `cc -fsanitize=address,undefined -fno-omit-frame-pointer -g`
 * and runs the compiled binary to observe sanitizer findings. Never auto-installs compilers.
 */
export function runCAddressUndefinedSanitizer(input: {
  planId: string
  scope: string
  cSource: string
  ccExecutable?: string
  timeoutMs?: number
}): SanitizerRunReport {
  const ccBin = input.ccExecutable ?? '/usr/bin/cc'
  const hash = sha256(input.cSource)

  let version: string
  try {
    version = execFileSync(ccBin, ['--version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
      .split(/\r?\n/)[0]!
      .trim()
  } catch {
    return Object.freeze({
      profile: 'asan-ubsan',
      findings: Object.freeze([]),
      observedTestNames: Object.freeze([]),
      globalAbsenceClaimed: false,
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `asan-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'tv11-c-asan-ubsan',
        adapterVersion: '1.0.0',
        toolchainVersion: 'unavailable',
        projectRoot: '<scratch>',
        scope: input.scope,
        inputManifestHash: hash,
        outcome: 'unavailable',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: false,
        payload: Object.freeze({ kind: 'diagnostics' as const, items: Object.freeze([]), truncated: false }),
        evidenceRefs: Object.freeze([]),
        notice: `C compiler "${ccBin}" is unavailable on this host.`,
      }),
    })
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tv11-asan-'))
  try {
    const srcFile = path.join(scratch, 'workload.c')
    const binFile = path.join(scratch, 'workload')
    fs.writeFileSync(srcFile, input.cSource, 'utf8')

    try {
      execFileSync(
        ccBin,
        ['-fsanitize=address,undefined', '-fno-omit-frame-pointer', '-g', srcFile, '-o', binFile],
        { cwd: scratch, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (error) {
      const err = error as { stderr?: string | Buffer }
      const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? ''
      return Object.freeze({
        profile: 'asan-ubsan',
        findings: Object.freeze([]),
        observedTestNames: Object.freeze([]),
        globalAbsenceClaimed: false,
        result: Object.freeze({
          schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
          resultId: `asan-${randomUUID().slice(0, 8)}`,
          planId: input.planId,
          adapterId: 'tv11-c-asan-ubsan',
          adapterVersion: '1.0.0',
          toolchainVersion: version,
          projectRoot: scratch,
          scope: input.scope,
          inputManifestHash: hash,
          outcome: 'fail',
          freshness: 'fresh',
          claimKind: 'check',
          parserComplete: true,
          payload: Object.freeze({
            kind: 'diagnostics' as const,
            items: Object.freeze([
              Object.freeze({
                file: input.scope,
                line: 1,
                severity: 'error' as const,
                message: `ASan/UBSan build failed: ${stderr.slice(0, 300)}`,
              }),
            ]),
            truncated: false,
          }),
          evidenceRefs: Object.freeze([]),
          notice: 'ASan/UBSan compilation failed.',
        }),
      })
    }

    let exitCode = 0
    let combined = ''
    try {
      const stdout = execFileSync(binFile, [], {
        cwd: scratch,
        encoding: 'utf8',
        timeout: input.timeoutMs ?? 15_000,
        env: {
          ...getChildProcessEnv(),
          ASAN_OPTIONS: 'detect_leaks=0:halt_on_error=1',
          UBSAN_OPTIONS: 'print_stacktrace=1:halt_on_error=1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      combined = stdout
    } catch (error) {
      const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer }
      exitCode = typeof err.status === 'number' ? err.status : 1
      combined =
        (typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '') +
        '\n' +
        (typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '')
    }

    const findings: SanitizerFinding[] = []
    for (const line of combined.split(/\r?\n/)) {
      if (line.includes('ERROR: AddressSanitizer:')) {
        findings.push(Object.freeze({ sanitizer: 'AddressSanitizer', summary: line.trim() }))
      } else if (line.includes('runtime error:')) {
        findings.push(Object.freeze({ sanitizer: 'UndefinedBehaviorSanitizer', summary: line.trim() }))
      }
    }

    const diagnostics: VerificationDiagnostic[] = findings.map((f) =>
      Object.freeze({
        file: input.scope,
        line: 1,
        code: f.sanitizer,
        severity: 'error' as const,
        message: f.summary,
      }),
    )

    const failed = exitCode !== 0 || findings.length > 0
    return Object.freeze({
      profile: 'asan-ubsan',
      findings: Object.freeze(findings),
      observedTestNames: Object.freeze(['workload']),
      globalAbsenceClaimed: false,
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `asan-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'tv11-c-asan-ubsan',
        adapterVersion: '1.0.0',
        toolchainVersion: version,
        projectRoot: scratch,
        scope: input.scope,
        inputManifestHash: hash,
        outcome: failed ? 'fail' : 'pass',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: Object.freeze({
          kind: 'diagnostics' as const,
          items: Object.freeze(diagnostics),
          truncated: false,
        }),
        evidenceRefs: Object.freeze([]),
        notice: failed
          ? `Observed ${findings.length} ASan/UBSan finding(s) (exit=${exitCode}).`
          : 'Workload exited cleanly under ASan/UBSan (observed execution only; no global absence of UB claimed).',
      }),
    })
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * TV-11 real Go `-race` runner with repeat-confirmation (`-count=N`) and named test accounting.
 */
export function runGoRaceCheck(input: {
  planId: string
  scope: string
  goModName: string
  files: Readonly<Record<string, string>>
  requiredTests: number
  repeatCount?: number
  goExecutable?: string
  timeoutMs?: number
}): SanitizerRunReport {
  const goBin = input.goExecutable ?? '/usr/bin/go'
  const hash = sha256(JSON.stringify(input.files))
  const count = Math.max(1, input.repeatCount ?? 2)

  let version: string
  try {
    version = execFileSync(goBin, ['version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return Object.freeze({
      profile: 'go-race',
      findings: Object.freeze([]),
      observedTestNames: Object.freeze([]),
      globalAbsenceClaimed: false,
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `gorace-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'tv11-go-race',
        adapterVersion: '1.0.0',
        toolchainVersion: 'unavailable',
        projectRoot: '<scratch>',
        scope: input.scope,
        inputManifestHash: hash,
        outcome: 'unavailable',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: false,
        payload: Object.freeze({
          kind: 'executed-cases' as const,
          requiredCases: input.requiredTests,
          executedCases: 0,
          passedCases: 0,
          failedCases: 0,
          skippedCases: 0,
        }),
        evidenceRefs: Object.freeze([]),
        notice: `Go executable "${goBin}" is unavailable on this host.`,
      }),
    })
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tv11-gorace-'))
  try {
    fs.writeFileSync(path.join(scratch, 'go.mod'), `module ${input.goModName}\n\ngo 1.21\n`, 'utf8')
    for (const [rel, content] of Object.entries(input.files)) {
      const full = path.join(scratch, rel)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content, 'utf8')
    }

    let exitCode = 0
    let combined = ''
    try {
      combined = execFileSync(goBin, ['test', '-v', '-race', `-count=${count}`, './...'], {
        cwd: scratch,
        encoding: 'utf8',
        timeout: input.timeoutMs ?? 45_000,
        env: { ...getChildProcessEnv(), CGO_ENABLED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer }
      exitCode = typeof err.status === 'number' ? err.status : 1
      combined =
        (typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '') +
        '\n' +
        (typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '')
    }

    const passedNames = new Set<string>()
    const failedNames = new Set<string>()
    const findings: SanitizerFinding[] = []

    for (const line of combined.split(/\r?\n/)) {
      const pm = /^---\s+PASS:\s+(\S+)/.exec(line.trim())
      if (pm) passedNames.add(pm[1]!)
      const fm = /^---\s+FAIL:\s+(\S+)/.exec(line.trim())
      if (fm) failedNames.add(fm[1]!)
      if (line.includes('WARNING: DATA RACE')) {
        findings.push(Object.freeze({ sanitizer: 'GoRaceDetector', summary: line.trim() }))
      }
    }

    const observedNames = [...new Set([...passedNames, ...failedNames])].sort()
    const failed = exitCode !== 0 || failedNames.size > 0 || findings.length > 0
    const insufficientTests = !failed && observedNames.length < input.requiredTests
    const outcome: VerificationResult['outcome'] = failed
      ? 'fail'
      : insufficientTests
        ? 'inconclusive'
        : 'pass'

    return Object.freeze({
      profile: 'go-race',
      findings: Object.freeze(findings),
      observedTestNames: Object.freeze(observedNames),
      globalAbsenceClaimed: false,
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `gorace-${randomUUID().slice(0, 8)}`,
        planId: input.planId,
        adapterId: 'tv11-go-race',
        adapterVersion: '1.0.0',
        toolchainVersion: version,
        projectRoot: scratch,
        scope: input.scope,
        inputManifestHash: hash,
        outcome,
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: Object.freeze({
          kind: 'executed-cases' as const,
          requiredCases: input.requiredTests,
          executedCases: observedNames.length,
          passedCases: passedNames.size,
          failedCases: failedNames.size,
          skippedCases: 0,
          caseIds: Object.freeze(observedNames),
        }),
        evidenceRefs: Object.freeze([]),
        notice: failed
          ? `Go race check failed (races=${findings.length}, failedTests=${failedNames.size}).`
          : insufficientTests
            ? `Observed ${observedNames.length} named test(s), fewer than required ${input.requiredTests}.`
            : `Passed ${observedNames.length} named test(s) across ${count} repeat(s) under go test -race (no global absence of races claimed).`,
      }),
    })
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

export type FeatureMatrixConfigOutcome = Readonly<{
  features: readonly string[]
  passed: boolean
}>

/**
 * TV-11 Rust `cargo hack` feature-matrix evaluator.
 * Distinguishes a small failing set from a proven minimum and marks incomplete matrices inconclusive.
 */
export function evaluateFeatureMatrixResults(input: {
  totalDeclaredConfigs: number
  observedConfigs: readonly FeatureMatrixConfigOutcome[]
}): Readonly<{
  outcome: 'pass' | 'fail' | 'inconclusive'
  testedCount: number
  failingConfigs: readonly FeatureMatrixConfigOutcome[]
  completeMatrix: boolean
  provenMinimalFailure: false
  notice: string
}> {
  const failing = input.observedConfigs.filter((c) => !c.passed)
  const complete = input.observedConfigs.length >= input.totalDeclaredConfigs
  if (failing.length > 0) {
    return Object.freeze({
      outcome: 'fail',
      testedCount: input.observedConfigs.length,
      failingConfigs: Object.freeze(failing),
      completeMatrix: complete,
      provenMinimalFailure: false,
      notice: `Observed ${failing.length} failing feature configuration(s) (small failing set; not a proven global minimum).`,
    })
  }
  if (!complete) {
    return Object.freeze({
      outcome: 'inconclusive',
      testedCount: input.observedConfigs.length,
      failingConfigs: Object.freeze([]),
      completeMatrix: false,
      provenMinimalFailure: false,
      notice: `Incomplete feature matrix: tested ${input.observedConfigs.length}/${input.totalDeclaredConfigs} configurations.`,
    })
  }
  return Object.freeze({
    outcome: 'pass',
    testedCount: input.observedConfigs.length,
    failingConfigs: Object.freeze([]),
    completeMatrix: true,
    provenMinimalFailure: false,
    notice: `All ${input.observedConfigs.length} declared feature configurations passed.`,
  })
}
