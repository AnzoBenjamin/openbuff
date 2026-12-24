import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import ts from 'typescript'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'

import {
  compareTypeScriptPublicApi,
  type ConsumerCheckOutcome,
  type ExportedSymbolSignature,
} from './ts-api-pilot'

export type TsSemverPolicy = Readonly<{
  /** Bump level when any breaking API or consumer change is observed (default: 'major'). */
  onBreaking?: 'major' | 'minor'
  /** Bump level when only compatible additions are observed (default: 'minor'). */
  onAddition?: 'minor' | 'patch'
  /** Bump level when no breaking changes or additions are observed (default: 'patch'). */
  onNoApiChange?: 'patch' | 'none'
  /** If true (0.x pre-1.0 policy), breaking changes map to minor and additions to patch. */
  zeroMajorMode?: boolean
}>

export type TsConsumerFixture = Readonly<{
  name: string
  /** Consumer TypeScript source importing from `packageName`. */
  source: string
  /** Optional explicit symbol hint if known; otherwise inferred from import/diagnostic. */
  primarySymbol?: string
}>

export type TsPilotCompilerOptionValue =
  | string
  | number
  | boolean
  | readonly string[]
  | Readonly<Record<string, readonly string[]>>
  | undefined

export type TsPilotCompilerOptions = Readonly<{
  strict?: boolean
  exactOptionalPropertyTypes?: boolean
  noUncheckedIndexedAccess?: boolean
  noImplicitAny?: boolean
  strictNullChecks?: boolean
  strictFunctionTypes?: boolean
  strictBindCallApply?: boolean
  strictPropertyInitialization?: boolean
  noImplicitThis?: boolean
  useUnknownInCatchVariables?: boolean
  alwaysStrict?: boolean
  skipLibCheck?: boolean
  skipDefaultLibCheck?: boolean
  esModuleInterop?: boolean
  allowSyntheticDefaultImports?: boolean
  isolatedModules?: boolean
  verbatimModuleSyntax?: boolean
  moduleDetection?: number
  target?: number
  module?: number
  moduleResolution?: number
  jsx?: number
  lib?: readonly string[]
  types?: readonly string[]
  [option: string]: TsPilotCompilerOptionValue
}>

export type RunTsPublicApiPilotInput = Readonly<{
  planId: string
  projectRoot: string
  packageName: string
  /** Relative or absolute path to baseline entry file (.ts or .d.ts). */
  baselineEntryPath: string
  /** Relative or absolute path to candidate entry file (.ts or .d.ts). */
  candidateEntryPath: string
  /** Named consumer fixtures compiled identically against baseline and candidate. */
  consumers: readonly TsConsumerFixture[]
  /** Pinned compiler options overrides (applied identically to baseline, candidate, and consumers). */
  compilerOptions?: TsPilotCompilerOptions
  /** Project semver policy (never inferred from diff size). */
  semverPolicy?: TsSemverPolicy
}>

export type TsPublicApiPilotRunOutput = Readonly<{
  result: VerificationResult
  recommendedSemver: 'major' | 'minor' | 'patch' | 'none' | 'unknown'
  baselineExports: readonly ExportedSymbolSignature[]
  candidateExports: readonly ExportedSymbolSignature[]
  consumerChecks: readonly ConsumerCheckOutcome[]
  pinnedCompilerVersion: string
}>

const DEFAULT_PINNED_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  noEmit: true,
  skipLibCheck: true,
  skipDefaultLibCheck: true,
  types: [],
  esModuleInterop: true,
}

const cachedDefaultLibFiles = new Map<string, ts.SourceFile>()

function createCachedCompilerHost(options: ts.CompilerOptions): ts.CompilerHost {
  const baseHost = ts.createCompilerHost(options, true)
  const origGetSourceFile = baseHost.getSourceFile.bind(baseHost)
  return {
    ...baseHost,
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (fileName.includes(`${path.sep}typescript${path.sep}lib${path.sep}lib.`)) {
        const key = `${languageVersion}:${fileName}`
        const cached = cachedDefaultLibFiles.get(key)
        if (cached) return cached
        const loaded = origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
        if (loaded) cachedDefaultLibFiles.set(key, loaded)
        return loaded
      }
      return origGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
  }
}

function formatDiagnostic(d: ts.Diagnostic): string {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ')
  const code = `TS${d.code}`
  if (d.file && d.start !== undefined) {
    const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
    return `${code} (${path.basename(d.file.fileName)}:${line + 1}:${character + 1}): ${msg}`
  }
  return `${code}: ${msg}`
}

function normalizeSignature(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

/**
 * Extract normalized exported symbol signatures from a TypeScript entry file
 * using the real TypeScript Compiler API with pinned compiler options.
 */
export function extractPublicApiExports(
  entryPath: string,
  compilerOptions?: TsPilotCompilerOptions,
):
  | { ok: true; exports: readonly ExportedSymbolSignature[] }
  | { ok: false; reason: string; diagnostics: readonly string[] } {
  const resolvedEntry = path.resolve(entryPath)
  if (!fs.existsSync(resolvedEntry)) {
    return {
      ok: false,
      reason: `Entry file does not exist: ${resolvedEntry}`,
      diagnostics: [],
    }
  }

  const options: ts.CompilerOptions = {
    ...DEFAULT_PINNED_OPTIONS,
    ...(compilerOptions as Partial<ts.CompilerOptions> | undefined),
  }
  const host = createCachedCompilerHost(options)
  const program = ts.createProgram([resolvedEntry], options, host)
  const sourceFile = program.getSourceFile(resolvedEntry)
  if (!sourceFile) {
    return {
      ok: false,
      reason: `TypeScript could not load entry file: ${resolvedEntry}`,
      diagnostics: [],
    }
  }

  const diagnostics = ts
    .getPreEmitDiagnostics(program, sourceFile)
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
  if (diagnostics.length > 0) {
    return {
      ok: false,
      reason: `Entry file "${path.basename(resolvedEntry)}" failed compilation (${diagnostics.length} error(s)).`,
      diagnostics: diagnostics.map(formatDiagnostic),
    }
  }

  const checker = program.getTypeChecker()
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
  if (!moduleSymbol) {
    return { ok: true, exports: Object.freeze([]) }
  }

  const exportedSymbols = checker.getExportsOfModule(moduleSymbol)
  const result: ExportedSymbolSignature[] = []

  for (const sym of exportedSymbols) {
    const resolved =
      (sym.flags & ts.SymbolFlags.Alias) !== 0
        ? checker.getAliasedSymbol(sym)
        : sym
    const name = sym.getName()
    const decl = resolved.valueDeclaration ?? resolved.declarations?.[0]

    let sigText: string
    if (decl && (ts.isTypeAliasDeclaration(decl) || ts.isInterfaceDeclaration(decl))) {
      const declaredType = checker.getDeclaredTypeOfSymbol(resolved)
      sigText = `type ${checker.typeToString(
        declaredType,
        decl,
        ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrayAsGenericType,
      )}`
    } else if (decl) {
      const valueType = checker.getTypeOfSymbolAtLocation(resolved, decl)
      sigText = checker.typeToString(
        valueType,
        decl,
        ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.WriteArrayAsGenericType,
      )
    } else {
      sigText = 'unknown'
    }

    result.push(
      Object.freeze({
        symbol: name,
        signature: normalizeSignature(sigText),
      }),
    )
  }

  result.sort((a, b) => a.symbol.localeCompare(b.symbol))
  return { ok: true, exports: Object.freeze(result) }
}

function compileConsumerAgainstEntry(input: {
  consumer: TsConsumerFixture
  packageName: string
  entryPath: string
  compilerOptions?: TsPilotCompilerOptions
}): { passed: boolean; errors: readonly string[]; inferredSymbol: string } {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tv07-consumer-'))
  try {
    const consumerFile = path.join(scratchDir, `${input.consumer.name.replace(/[^a-zA-Z0-9._-]/g, '_')}.ts`)
    fs.writeFileSync(consumerFile, input.consumer.source, 'utf8')

    const options: ts.CompilerOptions = {
      ...DEFAULT_PINNED_OPTIONS,
      ...(input.compilerOptions as Partial<ts.CompilerOptions> | undefined),
      baseUrl: scratchDir,
      paths: {
        [input.packageName]: [path.resolve(input.entryPath)],
      },
    }

    const host = createCachedCompilerHost(options)
    const program = ts.createProgram([consumerFile], options, host)
    const sourceFile = program.getSourceFile(consumerFile)
    const allDiagnostics = sourceFile
      ? ts.getPreEmitDiagnostics(program, sourceFile)
      : ts.getPreEmitDiagnostics(program)
    const errors = allDiagnostics
      .filter((d) => d.category === ts.DiagnosticCategory.Error)
      .map(formatDiagnostic)

    // Infer imported symbol name for attribution when not explicitly supplied.
    let inferredSymbol = input.consumer.primarySymbol ?? '<module>'
    if (!input.consumer.primarySymbol && sourceFile) {
      for (const stmt of sourceFile.statements) {
        if (
          ts.isImportDeclaration(stmt) &&
          ts.isStringLiteral(stmt.moduleSpecifier) &&
          stmt.moduleSpecifier.text === input.packageName
        ) {
          const bindings = stmt.importClause?.namedBindings
          if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
            inferredSymbol = bindings.elements.map((e) => e.name.text).join(', ')
            break
          }
        }
      }
    }

    return {
      passed: errors.length === 0,
      errors,
      inferredSymbol,
    }
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true })
  }
}

function computeSemverRecommendation(
  breakingCount: number,
  additionCount: number,
  policy?: TsSemverPolicy,
): 'major' | 'minor' | 'patch' | 'none' {
  if (policy?.zeroMajorMode) {
    if (breakingCount > 0) return 'minor'
    if (additionCount > 0) return 'patch'
    return policy.onNoApiChange ?? 'patch'
  }
  if (breakingCount > 0) return policy?.onBreaking ?? 'major'
  if (additionCount > 0) return policy?.onAddition ?? 'minor'
  return policy?.onNoApiChange ?? 'patch'
}

/**
 * TV-07 real TypeScript public API compatibility runner.
 * Extracts normalized exported symbol signatures from baseline and candidate entries,
 * compiles named consumer fixtures against BOTH revisions with identical pinned
 * compiler settings, and computes semver advice strictly from configured policy.
 */
export function runTsPublicApiPilot(
  input: RunTsPublicApiPilotInput,
): TsPublicApiPilotRunOutput {
  const compilerVersion = `typescript ${ts.version}`
  const basePath = path.resolve(input.projectRoot, input.baselineEntryPath)
  const candPath = path.resolve(input.projectRoot, input.candidateEntryPath)
  const manifestHash = createHash('sha256')
    .update(
      JSON.stringify({
        packageName: input.packageName,
        basePath,
        candPath,
        consumers: input.consumers.map((c) => ({ name: c.name, source: c.source })),
        compilerVersion,
      }),
    )
    .digest('hex')

  const makeInconclusive = (
    notice: string,
    baselineExports: readonly ExportedSymbolSignature[] = [],
    candidateExports: readonly ExportedSymbolSignature[] = [],
    consumerChecks: readonly ConsumerCheckOutcome[] = [],
  ): TsPublicApiPilotRunOutput => ({
    result: Object.freeze({
      schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
      resultId: `tsapi-${randomUUID().slice(0, 8)}`,
      planId: input.planId,
      adapterId: 'ts-public-api-pilot',
      adapterVersion: '1.0.0',
      toolchainVersion: compilerVersion,
      projectRoot: input.projectRoot,
      scope: input.packageName,
      inputManifestHash: manifestHash,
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
      notice,
    }),
    recommendedSemver: 'unknown',
    baselineExports,
    candidateExports,
    consumerChecks,
    pinnedCompilerVersion: compilerVersion,
  })

  const baseExtracted = extractPublicApiExports(basePath, input.compilerOptions)
  if (!baseExtracted.ok) {
    return makeInconclusive(
      `Baseline API extraction failed: ${baseExtracted.reason} ${baseExtracted.diagnostics.join(' | ')}`.trim(),
    )
  }

  const candExtracted = extractPublicApiExports(candPath, input.compilerOptions)
  if (!candExtracted.ok) {
    return makeInconclusive(
      `Candidate API extraction failed: ${candExtracted.reason} ${candExtracted.diagnostics.join(' | ')}`.trim(),
      baseExtracted.exports,
    )
  }

  // Compile every named consumer fixture against BOTH baseline and candidate.
  // If a consumer fails against baseline, the fixture setup itself is invalid -> inconclusive.
  const consumerChecks: ConsumerCheckOutcome[] = []
  for (const consumer of input.consumers) {
    const baseCompile = compileConsumerAgainstEntry({
      consumer,
      packageName: input.packageName,
      entryPath: basePath,
      compilerOptions: input.compilerOptions,
    })
    if (!baseCompile.passed) {
      return makeInconclusive(
        `Consumer fixture "${consumer.name}" failed to compile against baseline: ${baseCompile.errors.join(' | ')}`,
        baseExtracted.exports,
        candExtracted.exports,
        consumerChecks,
      )
    }

    const candCompile = compileConsumerAgainstEntry({
      consumer,
      packageName: input.packageName,
      entryPath: candPath,
      compilerOptions: input.compilerOptions,
    })
    consumerChecks.push(
      Object.freeze({
        consumer: consumer.name,
        symbol: candCompile.inferredSymbol,
        passed: candCompile.passed,
        ...(candCompile.passed ? {} : { error: candCompile.errors.join(' | ') }),
      }),
    )
  }

  const report = compareTypeScriptPublicApi({
    baseline: baseExtracted.exports,
    candidate: candExtracted.exports,
    consumerChecks,
  })

  const recommendedSemver = computeSemverRecommendation(
    report.breakingChanges.length,
    report.compatibleAdditions,
    input.semverPolicy,
  )

  const outcome: VerificationResult['outcome'] =
    report.breakingChanges.length > 0 ? 'fail' : 'pass'

  const result: VerificationResult = Object.freeze({
    schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
    resultId: `tsapi-${randomUUID().slice(0, 8)}`,
    planId: input.planId,
    adapterId: 'ts-public-api-pilot',
    adapterVersion: '1.0.0',
    toolchainVersion: compilerVersion,
    projectRoot: input.projectRoot,
    scope: input.packageName,
    inputManifestHash: manifestHash,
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
    notice: `Recommended semver bump (policy): ${recommendedSemver}. Checked ${input.consumers.length} named consumer fixture(s) for "${input.packageName}" (not universal consumer compatibility).`,
  })

  return Object.freeze({
    result,
    recommendedSemver,
    baselineExports: baseExtracted.exports,
    candidateExports: candExtracted.exports,
    consumerChecks: Object.freeze(consumerChecks),
    pinnedCompilerVersion: compilerVersion,
  })
}
