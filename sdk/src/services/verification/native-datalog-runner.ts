import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { z } from 'zod/v4'

import type { DatalogBaseFact } from './datalog-derivations'

export type NativeDatalogSnapshot = Readonly<{
  dependsTc: readonly (readonly [string, string])[]
  affectedTest: readonly (readonly [string, string])[]
  contractConsumer: readonly (readonly [string, string])[]
  architectureViolation: readonly (readonly [string, string])[]
  untestedEntity: readonly string[] | null
}>

export type NativeDatalogPlannerDecision = Readonly<{
  ruleVersion: number
  rulesSha256: string
  generation: number
  status: 'complete' | 'unknown-stale-generation' | 'unknown-incomplete-domain'
  changedEntities: readonly string[]
  selectedTests: readonly string[]
  affectedContractConsumers: readonly string[]
  blockingArchitectureViolations: readonly (readonly [string, string])[]
  backend: 'rust-incremental-datalog'
}>

export type NativeDatalogRunResult =
  | Readonly<{
      ok: true
      decision: NativeDatalogPlannerDecision
      snapshot: NativeDatalogSnapshot
      oracleParity: boolean
    }>
  | Readonly<{ ok: false; reason: string }>

export type SouffleOracleResult =
  | Readonly<{
      ok: true
      backend: 'souffle'
      souffleVersion: string
      rulesSha256: string
      snapshot: NativeDatalogSnapshot
    }>
  | Readonly<{ ok: false; reason: string }>

export type DatalogDifferentialParityResult =
  | Readonly<{
      ok: true
      exactMatch: boolean
      mismatches: readonly string[]
      rust: Extract<NativeDatalogRunResult, { ok: true }>
      souffle: Extract<SouffleOracleResult, { ok: true }>
    }>
  | Readonly<{ ok: false; reason: string }>

const strings = z.array(z.string())
const pairs = z.array(z.tuple([z.string(), z.string()]))
const responseSchema = z.object({
  oracleParity: z.boolean(),
  decision: z.object({
    ruleVersion: z.literal(1), rulesSha256: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.int().nonnegative(),
    status: z.enum(['complete', 'unknown-stale-generation', 'unknown-incomplete-domain']),
    changedEntities: strings, selectedTests: strings, affectedContractConsumers: strings,
    blockingArchitectureViolations: pairs, backend: z.literal('rust-incremental-datalog'),
  }),
  snapshot: z.object({
    dependsTc: pairs, affectedTest: pairs, contractConsumer: pairs,
    architectureViolation: pairs, untestedEntity: strings.nullable(),
  }),
})

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * Execute the compiled Rust `openbuff-datalog` incremental derivation binary.
 */
export function runRustDatalogPlanner(input: Readonly<{
  binaryPath: string
  initialGeneration?: number
  domainComplete?: boolean
  addFacts: readonly DatalogBaseFact[]
  retractFactIds?: readonly string[]
  changedEntities: readonly string[]
  expectedGeneration: number
  timeoutMs?: number
}>): NativeDatalogRunResult {
  if (!fs.existsSync(input.binaryPath)) {
    return {
      ok: false,
      reason: `Rust openbuff-datalog binary not found at ${input.binaryPath}`,
    }
  }
  const payload = JSON.stringify({
    initialGeneration: input.initialGeneration ?? 1,
    domainComplete: input.domainComplete ?? true,
    addFacts: input.addFacts.map((f) => ({
      factId: f.factId,
      predicate: f.predicate,
      from: f.from,
      to: f.to,
      ...(f.span ? { span: f.span } : {}),
    })),
    retractFactIds: input.retractFactIds ?? [],
    changedEntities: input.changedEntities,
    expectedGeneration: input.expectedGeneration,
  })
  const proc = spawnSync(input.binaryPath, [], {
    input: payload,
    encoding: 'utf8',
    timeout: input.timeoutMs ?? 15_000,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (proc.error || proc.status !== 0) {
    return {
      ok: false,
      reason:
        proc.stderr?.trim() ||
        proc.error?.message ||
        `openbuff-datalog exited with status ${proc.status}`,
    }
  }
  try {
    const parsed = responseSchema.parse(JSON.parse(proc.stdout))
    return {
      ok: true,
      decision: parsed.decision,
      snapshot: parsed.snapshot,
      oracleParity: parsed.oracleParity,
    }
  } catch (error) {
    return {
      ok: false,
      reason: `Invalid openbuff-datalog JSON output: ${String(error)}`,
    }
  }
}

function readRows(filePath: string, arity: number): string[][] {
  // Empty relations still have a file. Missing output is not negative evidence.
  const rows = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  if (rows.at(-1) === '') rows.pop()
  return rows.map(line => {
    const row = line.split('\t')
    if (row.length !== arity || row.some(value => !value)) throw new Error('Malformed Soufflé relation')
    return row
  })
}

const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b))

function readSoufflePairs(filePath: string): [string, string][] {
  const pairs = readRows(filePath, 2) as [string, string][]
  return pairs.sort(([a, b], [c, d]) => compare(a, c) || compare(b, d))
}

function readSouffleUnary(filePath: string): string[] {
  return readRows(filePath, 1).flat().sort(compare)
}

/**
 * Execute the real external Soufflé Datalog engine against the exact authored
 * `impact_v1.dl` ruleset and active EDB facts. Never substitutes a TS implementation.
 */
export function runSouffleReferenceOracle(input: Readonly<{
  rulesPath: string
  activeFacts: readonly DatalogBaseFact[]
  domainComplete?: boolean
  souffleBin?: string
  timeoutMs?: number
}>): SouffleOracleResult {
  const souffleBin = input.souffleBin ?? 'souffle'
  const versionProbe = spawnSync(souffleBin, ['--version'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (versionProbe.error || versionProbe.status !== 0) {
    return {
      ok: false,
      reason: `External Soufflé (${souffleBin}) is unavailable on this host.`,
    }
  }
  const versionMatch = /Version:\s*([^\r\n]+)/i.exec(
    versionProbe.stdout || versionProbe.stderr || '',
  )
  const souffleVersion = versionMatch?.[1]?.trim()
  if (!souffleVersion) return { ok: false, reason: 'Missing Soufflé version.' }

  if (!fs.existsSync(input.rulesPath)) {
    return { ok: false, reason: `Datalog rules file not found: ${input.rulesPath}` }
  }
  const rulesSource = fs.readFileSync(input.rulesPath, 'utf8')
  const rulesSha256 = sha256(rulesSource)

  const work = fs.mkdtempSync(path.join(tmpdir(), 'openbuff-souffle-'))
  try {
    const factDir = path.join(work, 'facts')
    const outDir = path.join(work, 'out')
    fs.mkdirSync(factDir)
    fs.mkdirSync(outDir)

    const buckets: Record<string, string[]> = {
      depends: [],
      tests: [],
      produces_contract: [],
      consumes_contract: [],
      forbidden_edge: [],
      known_entity: [],
    }
    for (const fact of input.activeFacts) {
      if (!fact.from || (fact.predicate !== 'known_entity' && !fact.to) || /[\t\n\r\0]/.test(fact.from + fact.to)) {
        return { ok: false, reason: 'Invalid Soufflé tab-separated fact.' }
      }
      if (fact.predicate === 'known_entity') {
        buckets.known_entity.push(fact.from)
      } else {
        buckets[fact.predicate]?.push(`${fact.from}\t${fact.to}`)
      }
    }
    for (const [name, rows] of Object.entries(buckets)) {
      fs.writeFileSync(
        path.join(factDir, `${name}.facts`),
        rows.length ? rows.join('\n') + '\n' : '',
        'utf8',
      )
    }

    const wrapper = [
      rulesSource,
      '',
      '.input depends',
      '.input tests',
      '.input produces_contract',
      '.input consumes_contract',
      '.input forbidden_edge',
      '.input known_entity',
      '.output depends_tc',
      '.output affected_test',
      '.output contract_consumer',
      '.output architecture_violation',
      '.output untested_entity',
      '',
    ].join('\n')
    const programPath = path.join(work, 'program.dl')
    fs.writeFileSync(programPath, wrapper, 'utf8')

    const exec = spawnSync(
      souffleBin,
      ['--no-warn', '-F', factDir, '-D', outDir, programPath],
      {
        encoding: 'utf8',
        timeout: input.timeoutMs ?? 20_000,
        maxBuffer: 8 * 1024 * 1024,
      },
    )
    if (exec.error || exec.status !== 0) {
      return {
        ok: false,
        reason:
          exec.stderr?.trim() ||
          exec.error?.message ||
          `Soufflé exited with status ${exec.status}`,
      }
    }

    const domainComplete = input.domainComplete ?? true
    const snapshot: NativeDatalogSnapshot = {
      dependsTc: readSoufflePairs(path.join(outDir, 'depends_tc.csv')),
      affectedTest: readSoufflePairs(path.join(outDir, 'affected_test.csv')),
      contractConsumer: readSoufflePairs(
        path.join(outDir, 'contract_consumer.csv'),
      ),
      architectureViolation: readSoufflePairs(
        path.join(outDir, 'architecture_violation.csv'),
      ),
      untestedEntity: domainComplete
        ? readSouffleUnary(path.join(outDir, 'untested_entity.csv'))
        : null,
    }

    return {
      ok: true,
      backend: 'souffle',
      souffleVersion,
      rulesSha256,
      snapshot,
    }
  } catch (error) {
    return { ok: false, reason: `Soufflé relation I/O failed: ${String(error)}` }
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

/**
 * Run differential parity between the compiled Rust incremental Datalog engine
 * and the external Soufflé reference evaluator over the exact same authored `.dl` rules.
 */
export function verifyRustDatalogSouffleParity(input: Readonly<{
  binaryPath: string
  rulesPath: string
  addFacts: readonly DatalogBaseFact[]
  retractFactIds?: readonly string[]
  changedEntities: readonly string[]
  initialGeneration?: number
  expectedGeneration: number
  domainComplete?: boolean
  souffleBin?: string
}>): DatalogDifferentialParityResult {
  const rust = runRustDatalogPlanner(input)
  if (!rust.ok) return { ok: false, reason: `Rust engine failed: ${rust.reason}` }

  const retracted = new Set(input.retractFactIds ?? [])
  const activeById = new Map<string, DatalogBaseFact>()
  for (const fact of input.addFacts) {
    activeById.set(fact.factId, fact)
  }
  for (const id of retracted) {
    activeById.delete(id)
  }

  const souffle = runSouffleReferenceOracle({
    rulesPath: input.rulesPath,
    activeFacts: [...activeById.values()],
    domainComplete: input.domainComplete,
    souffleBin: input.souffleBin,
  })
  if (!souffle.ok) {
    return { ok: false, reason: `Soufflé reference failed: ${souffle.reason}` }
  }

  const mismatches: string[] = []
  if (rust.decision.rulesSha256 !== souffle.rulesSha256) {
    mismatches.push(
      `rulesSha256 mismatch: rust=${rust.decision.rulesSha256} souffle=${souffle.rulesSha256}`,
    )
  }
  const fields: (keyof NativeDatalogSnapshot)[] = [
    'dependsTc',
    'affectedTest',
    'contractConsumer',
    'architectureViolation',
    'untestedEntity',
  ]
  for (const field of fields) {
    if (
      JSON.stringify(rust.snapshot[field]) !==
      JSON.stringify(souffle.snapshot[field])
    ) {
      mismatches.push(
        `${field} mismatch: rust=${JSON.stringify(rust.snapshot[field])} souffle=${JSON.stringify(souffle.snapshot[field])}`,
      )
    }
  }

  return {
    ok: true,
    exactMatch: mismatches.length === 0 && rust.oracleParity,
    mismatches,
    rust,
    souffle,
  }
}
