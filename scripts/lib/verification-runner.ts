import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const actualHost = () => `${os.platform()}-${os.arch()}`
export const TEST_EVIDENCE_SCOPE = 'Selected local test files only; no release receipt, cross-host qualification, or roadmap acceptance.'
export const BENCH_EVIDENCE_SCOPE = 'Support manifest metadata lint only; no benchmark execution, paired trials, TV-33 acceptance, or release receipt.'

export function parseArgs(argv: string[], host = actualHost()) {
  const out: { profile?: string; host: string; receiptOut?: string; json: boolean; help: boolean } = {
    host, json: false, help: false,
  }
  const seen = new Set<string>()
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (seen.has(arg)) throw new Error(`Duplicate argument: ${arg}`)
    seen.add(arg)
    if (arg === '--json') out.json = true
    else if (arg === '--help') out.help = true
    else if (arg === '--profile' || arg === '--host' || arg === '--receipt-out') {
      const value = argv[++i]
      if (!value?.trim() || value.startsWith('-')) throw new Error(`Missing value for ${arg}`)
      if (arg === '--profile') out.profile = value
      else if (arg === '--host') {
        if (value !== host) throw new Error(`Host mismatch: expected ${value}, actual ${host}; --host cannot relabel execution`)
      } else out.receiptOut = value
    } else throw new Error(`Unknown argument: ${arg}`)
  }
  return out
}

export function helpText(lane: string, profiles: readonly string[]) {
  return `Usage: bun scripts/verify-${lane}.ts [--profile <id>] [--host <actual-platform-arch>] [--json] [--receipt-out <path>] [--help]\nProfiles: ${profiles.length ? profiles.join(', ') : 'none; omit --profile (profile-specific suites unsupported)'}\n--host asserts the actual host; it never relabels execution. --help does not run tests or write files.\n${lane === 'bench' ? BENCH_EVIDENCE_SCOPE : TEST_EVIDENCE_SCOPE}\n`
}

type ChildResult = { stdout?: string | Buffer | null; stderr?: string | Buffer | null; status: number | null; signal: string | null; error?: Error }
type Spawn = (executable: string, args: string[], options: { cwd: string; encoding: 'utf8'; stdio: ['ignore', 'pipe', 'pipe']; maxBuffer: number }) => ChildResult

// Run each file separately: an aggregate pass cannot hide an empty selected suite.
export function runTestFiles(repoRoot: string, files: readonly string[], deps: {
  spawn?: Spawn; isFile?: (file: string) => boolean
} = {}) {
  const isFile = deps.isFile ?? ((file) => { try { return fs.statSync(file).isFile() } catch { return false } })
  const errors: string[] = []
  if (!files.length) errors.push('No test files selected')
  for (const file of files) {
    if (!isFile(path.resolve(repoRoot, file))) errors.push(`Missing selected test file: ${file}`)
  }
  const runs: { file: string; passed: boolean; executed: number; output: string }[] = []
  if (errors.length) return { passed: false, errors, runs, output: errors.join('\n') }
  for (const file of files) {
    let child: ChildResult
    try {
      child = (deps.spawn ?? spawnSync)(process.execPath,
        ['--no-env-file', '--no-install', 'test', '--isolate', path.resolve(repoRoot, file)],
        { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 })
    } catch (error) {
      errors.push(`${file}: ${String(error)}`)
      continue
    }
    const output = `${child.stdout ?? ''}\n${child.stderr ?? ''}`
    const clean = output.replace(/\x1b\[[0-9;]*m/g, '')
    const counts = (label: string) => [...clean.matchAll(new RegExp(`^\\s*(\\d+) ${label}\\s*$`, 'gm'))].map((m) => Number(m[1]))
    const pass = counts('pass')
    const fail = counts('fail')
    const summaries = [...clean.matchAll(/^\s*Ran (\d+) tests? across (\d+) files?\.[^\n]*$/gm)]
    const executed = pass[0] ?? 0
    const rejected = ['skip', 'todo', 'fail'].some((label) => counts(label).some((n) => n > 0))
    const passed = !child.error && child.status === 0 && child.signal === null &&
      pass.length === 1 && executed > 0 && fail.length === 1 && fail[0] === 0 &&
      summaries.length === 1 && Number(summaries[0]![1]) === executed && Number(summaries[0]![2]) === 1 && !rejected
    if (!passed) errors.push(`${file}: incomplete or rejected test evidence (status=${child.status}, signal=${child.signal}, error=${child.error?.message ?? 'none'}); require nonzero executed tests and zero skips/todos/failures`)
    runs.push({ file, passed, executed, output })
  }
  return { passed: errors.length === 0, errors, runs, output: [...runs.map((r) => `${r.file}\n${r.output}`), ...errors].join('\n') }
}

export function metadataOnlyBench(violations: readonly string[]) {
  return {
    mode: 'metadata-lint-only', status: 'unavailable', passed: false,
    evidenceScope: BENCH_EVIDENCE_SCOPE,
    metadataLintPassed: violations.length === 0,
    benchmarkExecuted: false, pairedTrials: 0,
    reason: 'Incomplete: no model-free paired-trial benchmark runner is implemented.',
  } as const
}

export function reportCliError(error: unknown) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
}
