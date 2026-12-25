import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

import { z } from 'zod/v4'

import { resolveLeanCompiler } from './lean-compiler'

const sha256 = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex')

export type ExternalTlcCheckResult =
  | Readonly<{
      ok: true
      backend: 'tlc'
      specSha256: string
      cfgSha256: string
      outcome: 'pass' | 'invariant-violated' | 'deadlock'
      violatedInvariant?: string
      statesGenerated: number
      distinctStates: number
      counterexampleLines: readonly string[]
      rawOutput: string
    }>
  | Readonly<{ ok: false; reason: string }>

export type ExternalAlloyCommandOutcome = Readonly<{
  command: string
  type: 'check' | 'run' | 'unknown'
  satisfiable: boolean
  solutionCount: number
}>

export type ExternalAlloyCheckResult =
  | Readonly<{
      ok: true
      backend: 'alloy'
      alloyVersion: string
      modelSha256: string
      commands: readonly ExternalAlloyCommandOutcome[]
    }>
  | Readonly<{ ok: false; reason: string }>

export type ExternalCoqCheckResult =
  | Readonly<{
      ok: true
      backend: 'coqc'
      coqVersion: string
      sourceSha256: string
      closedUnderGlobalContext: boolean
      assumptionsOutput: string
    }>
  | Readonly<{ ok: false; reason: string }>

export type ExternalZ3CheckResult =
  | Readonly<{
      ok: true
      backend: 'z3'
      z3Version: string
      sourceSha256: string
      satResults: readonly ('sat' | 'unsat' | 'unknown')[]
      rawOutput: string
    }>
  | Readonly<{ ok: false; reason: string }>

export function resolveInstalledBinary(
  name: string,
  extraPaths: readonly string[] = [],
): string | undefined {
  const candidates = [
    ...extraPaths,
    path.join(homedir(), '.local/bin', name),
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  const probe = spawnSync('which', [name], { encoding: 'utf8', timeout: 3_000 })
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim()
  return undefined
}

/**
 * TV-25: Run real external TLC against an authored `.tla` + `.cfg` model in an
 * isolated temp directory. Never substitutes the TS model checker.
 */
export function runExternalTlcCheck(input: Readonly<{
  tlaPath: string
  cfgPath: string
  tlcBin?: string
  timeoutMs?: number
}>): ExternalTlcCheckResult {
  const tlcBin = input.tlcBin ?? resolveInstalledBinary('tlc')
  if (!tlcBin) {
    return { ok: false, reason: 'External TLC binary is unavailable on this host.' }
  }
  if (!fs.existsSync(input.tlaPath) || !fs.existsSync(input.cfgPath)) {
    return { ok: false, reason: 'TLA+ spec or cfg file not found.' }
  }
  const specBytes = fs.readFileSync(input.tlaPath)
  const cfgBytes = fs.readFileSync(input.cfgPath)
  const work = fs.mkdtempSync(path.join(tmpdir(), 'openbuff-tlc-'))
  try {
    const specName = path.basename(input.tlaPath)
    const cfgName = path.basename(input.cfgPath)
    const copiedSpec = path.join(work, specName)
    const copiedCfg = path.join(work, cfgName)
    fs.writeFileSync(copiedSpec, specBytes)
    fs.writeFileSync(copiedCfg, cfgBytes)

    const proc = spawnSync(
      tlcBin,
      ['-workers', '1', '-cleanup', '-metadir', path.join(work, 'states'), '-config', copiedCfg, copiedSpec],
      {
        cwd: work,
        encoding: 'utf8',
        timeout: input.timeoutMs ?? 30_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    if (proc.error) {
      return { ok: false, reason: `TLC execution error: ${proc.error.message}` }
    }
    const rawOutput = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`.trim()
    const statesMatch = /(\d+)\s+states generated,\s+(\d+)\s+distinct states found/i.exec(rawOutput)
    const statesGenerated = statesMatch ? Number(statesMatch[1]) : 0
    const distinctStates = statesMatch ? Number(statesMatch[2]) : 0
    const invMatch = /Invariant\s+([A-Za-z0-9_]+)\s+is violated/i.exec(rawOutput)
    const deadlock = /Deadlock reached/i.test(rawOutput)

    const counterexampleLines = rawOutput
      .split(/\r?\n/)
      .filter((line) => /^State\s+\d+:/i.test(line.trim()) || /^\s*\/\\/.test(line))

    if (!statesGenerated || !distinctStates || !/Finished in /i.test(rawOutput)) {
      return { ok: false, reason: `TLC incomplete exploration: ${rawOutput.slice(0, 600)}` }
    }
    if (invMatch && counterexampleLines.length) {
      return {
        ok: true,
        backend: 'tlc',
        specSha256: sha256(specBytes),
        cfgSha256: sha256(cfgBytes),
        outcome: 'invariant-violated',
        violatedInvariant: invMatch[1],
        statesGenerated,
        distinctStates,
        counterexampleLines,
        rawOutput,
      }
    }
    if (deadlock) {
      return {
        ok: true,
        backend: 'tlc',
        specSha256: sha256(specBytes),
        cfgSha256: sha256(cfgBytes),
        outcome: 'deadlock',
        statesGenerated,
        distinctStates,
        counterexampleLines,
        rawOutput,
      }
    }
    if (proc.status === 0 && /Model checking completed\.\s+No error has been found/i.test(rawOutput)) {
      return {
        ok: true,
        backend: 'tlc',
        specSha256: sha256(specBytes),
        cfgSha256: sha256(cfgBytes),
        outcome: 'pass',
        statesGenerated,
        distinctStates,
        counterexampleLines: [],
        rawOutput,
      }
    }
    return {
      ok: false,
      reason: `TLC exited with status ${proc.status}: ${rawOutput.slice(0, 600)}`,
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

/**
 * TV-28: Run real external Alloy 6 CLI against an authored `.als` model and parse
 * its structured `receipt.json`. Never substitutes TS graph predicates.
 */
export function runExternalAlloyCheck(input: Readonly<{
  alsPath: string
  command?: string
  alloyBin?: string
  timeoutMs?: number
}>): ExternalAlloyCheckResult {
  const alloyBin = input.alloyBin ?? resolveInstalledBinary('alloy')
  if (!alloyBin) {
    return { ok: false, reason: 'External Alloy binary is unavailable on this host.' }
  }
  if (!fs.existsSync(input.alsPath)) {
    return { ok: false, reason: `Alloy model not found: ${input.alsPath}` }
  }
  const versionProbe = spawnSync(alloyBin, ['version'], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  if (versionProbe.error || versionProbe.status !== 0) {
    return { ok: false, reason: 'External Alloy version check failed.' }
  }
  const alloyVersion = (versionProbe.stdout || '').trim() || 'alloy'
  const modelBytes = fs.readFileSync(input.alsPath)

  const work = fs.mkdtempSync(path.join(tmpdir(), 'openbuff-alloy-'))
  try {
    const outDir = path.join(work, 'out')
    const args = ['exec', '-f', '-q', '-o', outDir]
    if (input.command) {
      args.push('-c', input.command)
    } else {
      args.push('-c', '*')
    }
    const copied = path.join(work, path.basename(input.alsPath))
    fs.writeFileSync(copied, modelBytes)
    args.push(copied)

    const proc = spawnSync(alloyBin, args, {
      cwd: work,
      encoding: 'utf8',
      timeout: input.timeoutMs ?? 45_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (proc.error || proc.status !== 0) {
      return {
        ok: false,
        reason:
          proc.stderr?.trim() ||
          proc.error?.message ||
          `Alloy exited with status ${proc.status}`,
      }
    }
    const receiptPath = path.join(outDir, 'receipt.json')
    if (!fs.existsSync(receiptPath)) {
      return { ok: false, reason: 'Alloy completed without producing receipt.json.' }
    }
    const commands: ExternalAlloyCommandOutcome[] = []
    try {
      const receipt = z.object({ commands: z.record(z.string(), z.object({
        name: z.string().min(1), type: z.enum(['check', 'run']),
        source: z.string().min(1), solution: z.array(z.object({})).optional(),
      })) }).parse(JSON.parse(fs.readFileSync(receiptPath, 'utf8')))
      for (const entry of Object.values(receipt.commands)) {
        const solutionCount = entry.solution?.length ?? 0
        commands.push({ command: entry.name, type: entry.type, satisfiable: solutionCount > 0, solutionCount })
      }
    } catch {
      return { ok: false, reason: 'Invalid Alloy command receipt.' }
    }
    if (!commands.length) return { ok: false, reason: 'Alloy executed no commands.' }
    return {
      ok: true,
      backend: 'alloy',
      alloyVersion,
      modelSha256: sha256(modelBytes),
      commands,
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

/**
 * TV-21 / TV-14: Kernel-check an authored Coq/Rocq `.v` proof with `coqc` and
 * audit `Print Assumptions` for zero axioms (`Closed under the global context`).
 */
export function runExternalCoqKernelCheck(input: Readonly<{
  vPath: string
  coqcBin?: string
  timeoutMs?: number
}>): ExternalCoqCheckResult {
  const coqcBin = input.coqcBin ?? resolveInstalledBinary('coqc')
  if (!coqcBin) {
    return { ok: false, reason: 'External coqc binary is unavailable on this host.' }
  }
  if (!fs.existsSync(input.vPath)) {
    return { ok: false, reason: `Coq proof file not found: ${input.vPath}` }
  }
  const versionProbe = spawnSync(coqcBin, ['--version'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (versionProbe.error || versionProbe.status !== 0) {
    return { ok: false, reason: 'External coqc version probe failed.' }
  }
  const coqVersion =
    (versionProbe.stdout || '').split(/\r?\n/)[0]?.trim() || 'coqc'
  const sourceBytes = fs.readFileSync(input.vPath)

  const work = fs.mkdtempSync(path.join(tmpdir(), 'openbuff-coq-'))
  try {
    const copied = path.join(work, path.basename(input.vPath))
    fs.writeFileSync(copied, sourceBytes)
    const proc = spawnSync(coqcBin, [copied], {
      cwd: work,
      encoding: 'utf8',
      timeout: input.timeoutMs ?? 30_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (proc.error || proc.status !== 0) {
      return {
        ok: false,
        reason:
          proc.stderr?.trim() ||
          proc.error?.message ||
          `coqc exited with status ${proc.status}`,
      }
    }
    const assumptionsOutput = (proc.stdout ?? '').trim()
    const closedUnderGlobalContext = assumptionsOutput.split(/\r?\n/)
      .every(line => line.trim() === 'Closed under the global context')
    return {
      ok: true,
      backend: 'coqc',
      coqVersion,
      sourceSha256: sha256(sourceBytes),
      closedUnderGlobalContext,
      assumptionsOutput,
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

/**
 * TV-14: Execute an authored SMT-LIB2 file with real external Z3.
 */
export function runExternalZ3Check(input: Readonly<{
  smt2Path: string
  z3Bin?: string
  timeoutMs?: number
}>): ExternalZ3CheckResult {
  const z3Bin = input.z3Bin ?? resolveInstalledBinary('z3')
  if (!z3Bin) {
    return { ok: false, reason: 'External z3 binary is unavailable on this host.' }
  }
  if (!fs.existsSync(input.smt2Path)) {
    return { ok: false, reason: `SMT2 file not found: ${input.smt2Path}` }
  }
  const versionProbe = spawnSync(z3Bin, ['--version'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (versionProbe.error || versionProbe.status !== 0) {
    return { ok: false, reason: 'External z3 version probe failed.' }
  }
  const z3Version = (versionProbe.stdout || '').trim() || 'z3'
  const sourceBytes = fs.readFileSync(input.smt2Path)

  const proc = spawnSync(z3Bin, ['-in', '-smt2'], {
    input: sourceBytes,
    encoding: 'utf8',
    timeout: input.timeoutMs ?? 20_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (proc.error || proc.status !== 0) {
    return {
      ok: false,
      reason:
        proc.stderr?.trim() ||
        proc.error?.message ||
        `z3 exited with status ${proc.status}`,
    }
  }
  const rawOutput = (proc.stdout ?? '').trim()
  const satResults = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line): line is 'sat' | 'unsat' | 'unknown' =>
        line === 'sat' || line === 'unsat' || line === 'unknown',
    )
  if (!satResults.length || satResults.length !== rawOutput.split(/\r?\n/).length) {
    return { ok: false, reason: 'Missing or malformed Z3 check-sat results.' }
  }
  return {
    ok: true,
    backend: 'z3',
    z3Version,
    sourceSha256: sha256(sourceBytes),
    satResults,
    rawOutput,
  }
}

/**
 * Honestly probe Lean 4 availability without auto-installing any toolchain.
 */
export function checkExternalLeanToolchain(
  leanBin = resolveInstalledBinary('lean', [path.join(homedir(), '.elan/bin/lean')]),
): { available: true; version: string; executable: string } | { available: false; reason: string } {
  const executable = leanBin && resolveLeanCompiler(leanBin)
  if (!executable) return { available: false, reason: 'No active installed Lean 4 compiler (Elan downloads disabled).' }
  const probe = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5_000 })
  const version = probe.stdout?.trim() ?? ''
  if (probe.error || probe.status !== 0 || !/^Lean \(version 4\./.test(version)) {
    return { available: false, reason: `Lean 4 unavailable: ${probe.error?.message ?? probe.stderr?.trim() ?? version}` }
  }
  return { available: true, version, executable }
}

/** Check the authored eligibility theorem, not just a Lean version banner. */
export function runExternalLeanKernelCheck(input: {
  leanPath: string; leanBin?: string; timeoutMs?: number
}) {
  const lean = checkExternalLeanToolchain(input.leanBin)
  if (!lean.available) return { ok: false as const, reason: lean.reason }
  const work = fs.mkdtempSync(path.join(tmpdir(), 'openbuff-lean-'))
  try {
    const bytes = fs.readFileSync(input.leanPath)
    fs.writeFileSync(path.join(work, 'EvidenceEligibility.lean'), bytes)
    const proc = spawnSync(lean.executable, ['-DwarningAsError=true', 'EvidenceEligibility.lean'], {
      cwd: work, encoding: 'utf8', timeout: input.timeoutMs ?? 30_000, maxBuffer: 1024 * 1024,
    })
    const axiomsOutput = proc.stdout?.trim()
    if (proc.error || proc.status !== 0 || proc.stderr?.trim() ||
        axiomsOutput !== "'eligible_implies_all_preconditions' does not depend on any axioms") {
      return { ok: false as const, reason: `Lean kernel/axiom audit failed: ${proc.error?.message || proc.stderr || axiomsOutput}` }
    }
    return { ok: true as const, backend: 'lean', version: lean.version, sourceSha256: sha256(bytes), axiomsOutput }
  } catch (error) {
    return { ok: false as const, reason: String(error) }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}
