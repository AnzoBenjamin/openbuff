import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationDiagnostic,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

export type GhcTypedHoleFit = Readonly<{
  holeName: string
  expectedType: string
  candidates: readonly string[]
}>

export type GhcRepairResult = Readonly<{
  result: VerificationResult
  holes: readonly GhcTypedHoleFit[]
  deferredTypeErrorsDisabled: true
}>

export type CompilerGuidedLanguage =
  | 'haskell-ghc'
  | 'swift6-sendable'
  | 'csharp-roslyn'
  | 'ocaml-exhaustiveness'
  | 'elm-exhaustiveness'
  | 'gleam-exhaustiveness'

export type ExhaustivenessCaseReport = Readonly<{
  language: CompilerGuidedLanguage
  result: VerificationResult
  uncoveredPatterns: readonly string[]
}>

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex')

/**
 * Parse GHC typed-hole diagnostics (`Found hole: _ :: <type>` and `Valid hole fits include ...`)
 * as well as standard GHC compile errors.
 */
export function parseGhcOutput(stderr: string): {
  diagnostics: readonly VerificationDiagnostic[]
  holes: readonly GhcTypedHoleFit[]
} {
  const diagnostics: VerificationDiagnostic[] = []
  const holes: GhcTypedHoleFit[] = []

  const headerPattern = /^(.+?):(\d+):(\d+):\s+(error|warning):(?:\s+\[([^\]]+)\])?(.*)$/gm
  for (const m of stderr.matchAll(headerPattern)) {
    diagnostics.push(
      Object.freeze({
        file: m[1]!.trim(),
        line: Number(m[2]),
        column: Number(m[3]),
        ...(m[5] ? { code: m[5] } : {}),
        severity: m[4] === 'warning' ? 'warning' : 'error',
        message: (m[6] ?? '').trim() || 'GHC diagnostic',
      }),
    )
  }

  // Extract typed holes and suggested fits
  const holePattern = /Found hole:\s+(_\w*)\s+::\s+([^\n]+)/g
  for (const hm of stderr.matchAll(holePattern)) {
    const holeName = hm[1]!
    const expectedType = hm[2]!.trim()
    const after = stderr.slice((hm.index ?? 0) + hm[0].length, (hm.index ?? 0) + 1500)
    const fitSection = /Valid hole fits include\s+([\s\S]*?)(?:\n\s*\n|$)/.exec(after)
    const candidates: string[] = []
    if (fitSection) {
      for (const line of fitSection[1]!.split(/\r?\n/)) {
        const cm = /^\s*([a-zA-Z_][\w']*)\s+::/.exec(line)
        if (cm) candidates.push(cm[1]!)
      }
    }
    holes.push(
      Object.freeze({
        holeName,
        expectedType,
        candidates: Object.freeze(candidates),
      }),
    )
  }

  return {
    diagnostics: Object.freeze(diagnostics),
    holes: Object.freeze(holes),
  }
}

/**
 * TV-09 real GHC compiler-guided typed-hole check & candidate verifier.
 * Runs `ghc -fno-code -fno-defer-type-errors -fno-defer-typed-holes -fshow-valid-hole-fits`
 * in an isolated temporary directory so deferred errors are strictly disabled and the live
 * workspace is untouched. Reports `unavailable` if `ghc` is not installed.
 */
export function runGhcTypedHoleCheck(input: {
  moduleName: string
  sourceCode: string
  ghcExecutable?: string
  extraFlags?: readonly string[]
  timeoutMs?: number
}): GhcRepairResult {
  const ghcBin = input.ghcExecutable ?? 'ghc'
  const manifestHash = sha256(`${input.moduleName}:${input.sourceCode}`)

  let version: string
  try {
    version = execFileSync(ghcBin, ['--version'], {
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return Object.freeze({
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `ghc-${randomUUID().slice(0, 8)}`,
        planId: 'tv09-ghc',
        adapterId: 'ghc-typed-hole-adapter',
        adapterVersion: '1.0.0',
        toolchainVersion: 'unavailable',
        projectRoot: '<scratch>',
        scope: `${input.moduleName}.hs`,
        inputManifestHash: manifestHash,
        outcome: 'unavailable',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: false,
        payload: Object.freeze({ kind: 'diagnostics' as const, items: Object.freeze([]), truncated: false }),
        evidenceRefs: Object.freeze([]),
        notice: `GHC executable "${ghcBin}" is unavailable on this host.`,
      }),
      holes: Object.freeze([]),
      deferredTypeErrorsDisabled: true,
    })
  }

  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv09-ghc-'))
  try {
    const filePath = path.join(scratchDir, `${input.moduleName}.hs`)
    fs.writeFileSync(filePath, input.sourceCode, 'utf8')

    const invokeGhc = (flags: readonly string[]) => {
      try {
        execFileSync(ghcBin, [...flags, filePath], {
          cwd: scratchDir,
          encoding: 'utf8',
          timeout: input.timeoutMs ?? 20_000,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        return { exitCode: 0, stderr: '' }
      } catch (error) {
        const err = error as { status?: number | null; stderr?: string | Buffer; stdout?: string | Buffer }
        const exitCode = typeof err.status === 'number' ? err.status : 1
        const stderr =
          (typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '') +
          '\n' +
          (typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '')
        return { exitCode, stderr }
      }
    }

    const baseFlags = [
      '-fno-code',
      '-fno-defer-type-errors',
      '-fno-defer-typed-holes',
      '-fshow-valid-hole-fits',
      '-Wall',
      ...(input.extraFlags ?? []),
    ]
    let run = invokeGhc(baseFlags)
    // Dynamic-only Linux distributions (e.g. Arch) require -dynamic to resolve Prelude .dyn_hi.
    if (
      run.exitCode !== 0 &&
      !baseFlags.includes('-dynamic') &&
      /Could not find module.*Prelude/.test(run.stderr)
    ) {
      run = invokeGhc(['-dynamic', ...baseFlags])
    }

    const parsed = parseGhcOutput(run.stderr)
    const hasError = run.exitCode !== 0 || parsed.diagnostics.some((d) => d.severity === 'error')

    return Object.freeze({
      result: Object.freeze({
        schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
        resultId: `ghc-${randomUUID().slice(0, 8)}`,
        planId: 'tv09-ghc',
        adapterId: 'ghc-typed-hole-adapter',
        adapterVersion: '1.0.0',
        toolchainVersion: version,
        projectRoot: scratchDir,
        scope: `${input.moduleName}.hs`,
        inputManifestHash: manifestHash,
        outcome: hasError ? 'fail' : 'pass',
        freshness: 'fresh',
        claimKind: 'check',
        parserComplete: true,
        payload: Object.freeze({
          kind: 'diagnostics' as const,
          items: parsed.diagnostics,
          truncated: false,
        }),
        evidenceRefs: Object.freeze([]),
        notice: hasError
          ? `GHC check failed with ${parsed.diagnostics.length} diagnostic(s) and ${parsed.holes.length} typed hole(s) (deferred errors disabled).`
          : 'GHC typecheck passed with deferred errors disabled.',
      }),
      holes: parsed.holes,
      deferredTypeErrorsDisabled: true,
    })
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
}

/**
 * TV-09 normalized diagnostics decoder for Swift 6 Sendable/isolation, Roslyn C#,
 * and OCaml / Elm / Gleam exhaustiveness checks (treating uncovered cases as hard failures).
 */
export function decodeCompilerGuidedDiagnostics(input: {
  language: Exclude<CompilerGuidedLanguage, 'haskell-ghc'>
  planId: string
  projectRoot: string
  scope: string
  stdout: string
  stderr: string
  exitCode: number
  toolchainVersion: string
  strictExhaustiveness?: boolean
}): ExhaustivenessCaseReport {
  const combined = `${input.stdout}\n${input.stderr}`
  const diagnostics: VerificationDiagnostic[] = []
  const uncoveredPatterns: string[] = []
  let parserComplete = !combined.includes('OPENBUFF_TRUNCATED')

  if (input.language === 'swift6-sendable') {
    const rx = /^(.+?):(\d+):(\d+):\s+(error|warning):\s+(.+)$/gm
    for (const m of combined.matchAll(rx)) {
      diagnostics.push(
        Object.freeze({
          file: m[1]!.trim(),
          line: Number(m[2]),
          column: Number(m[3]),
          severity: m[4] === 'error' ? 'error' : 'warning',
          message: m[5]!.trim(),
        }),
      )
    }
  } else if (input.language === 'csharp-roslyn') {
    const rx = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+([A-Z]+\d+):\s+(.+)$/gm
    for (const m of combined.matchAll(rx)) {
      diagnostics.push(
        Object.freeze({
          file: m[1]!.trim(),
          line: Number(m[2]),
          column: Number(m[3]),
          code: m[5]!,
          severity: m[4] === 'error' ? 'error' : 'warning',
          message: m[6]!.trim(),
        }),
      )
    }
  } else {
    // OCaml (Warning 8 / partial-match), Elm (MISSING PATTERNS), Gleam (Inexhaustive patterns)
    const missingRx = /(?:not matched|MISSING PATTERNS|Inexhaustive patterns|missing pattern)[:\s]+([^\n]+)/gi
    for (const m of combined.matchAll(missingRx)) {
      const pat = m[1]!.trim()
      uncoveredPatterns.push(pat)
      diagnostics.push(
        Object.freeze({
          file: input.scope,
          line: 1,
          code: 'EXHAUSTIVENESS',
          severity: input.strictExhaustiveness === false ? 'warning' : 'error',
          message: `Uncovered pattern: ${pat}`,
        }),
      )
    }
  }

  const hasError =
    input.exitCode !== 0 ||
    diagnostics.some((d) => d.severity === 'error') ||
    (input.strictExhaustiveness !== false && uncoveredPatterns.length > 0)

  const outcome: VerificationResult['outcome'] = !parserComplete
    ? 'inconclusive'
    : hasError
      ? 'fail'
      : 'pass'

  return Object.freeze({
    language: input.language,
    uncoveredPatterns: Object.freeze(uncoveredPatterns),
    result: Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `tv09-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: `tv09-${input.language}`,
      adapterVersion: '1.0.0',
      toolchainVersion: input.toolchainVersion,
      projectRoot: input.projectRoot,
      scope: input.scope,
      inputManifestHash: sha256(`${input.scope}:${combined}`),
      outcome,
      freshness: 'fresh',
      claimKind: 'check',
      parserComplete,
      payload: Object.freeze({
        kind: 'diagnostics' as const,
        items: Object.freeze(diagnostics),
        truncated: !parserComplete,
      }),
      evidenceRefs: Object.freeze([]),
    }),
  })
}
