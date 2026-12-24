import { createHash } from 'node:crypto'
import path from 'node:path'

import { runRustDatalogPlanner } from '../services/verification/native-datalog-runner'

import type { DatalogBaseFact } from '../services/verification/datalog-derivations'

export type VerificationDatalog = Readonly<{ binaryPath: string; rulesSha256: string }>

export type IndexedReferences = {
  source: string
  paths: string[]
  /** Authenticated host workspace, content snapshot and retrieval generation. */
  basis?: string
  capped: boolean
  partial: boolean
  unknownClosure?: boolean
}

type Expansion = {
  additions?: Map<string, Set<string>>
  unavailable: boolean
  truncated: boolean
}

const MAX_IMPORTERS = 8
const MAX_RESULTS = 32
const MAX_FACTS = 128
const MAX_INPUT_BYTES = 64 * 1024
const HOP_TIMEOUT_MS = 1_500
const PLANNER_TIMEOUT_MS = 1_000

const fallback = (truncated = false): Expansion => ({ unavailable: true, truncated })

// A prefilter only. get_affected_tests still checks test naming, ownership,
// containment and current on-disk presence before offering any candidate.
function looksLikeTest(file: string): boolean {
  const name = path.posix.basename(file)
  return /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
    file.split('/').includes('__tests__') || /(?:^test_.*|.*_test)\.py$|_test\.go$/.test(name) ||
    (/(?:^|\/)src\/test\//.test(file) && /(?:^Test[A-Z].*|.*(?:Tests?|Spec|IT))\.(?:java|kt|kts|groovy|scala)$/.test(name))
}

/** Only native reference observations cross this boundary, never tool-input references. */
export async function expandIndexedTestReferences(
  direct: readonly IndexedReferences[],
  config: VerificationDatalog,
  query: (source: string, limit: number, signal: AbortSignal) => Promise<IndexedReferences | undefined>,
  signal?: AbortSignal,
  plan = runRustDatalogPlanner,
): Promise<Expansion> {
  signal?.throwIfAborted()
  const basis = direct[0]?.basis
  const { binaryPath, rulesSha256 } = config
  if (!basis || typeof binaryPath !== 'string' || !path.isAbsolute(binaryPath) ||
      binaryPath.includes('\0') || typeof rulesSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(rulesSha256) ||
      direct.some(row => row.basis !== basis || row.partial || row.capped)) {
    return fallback(direct.some(row => row.capped))
  }

  const observed = new Map(direct.map(row => [row.source, row]))
  const importers = new Set(direct.flatMap(row => row.paths.filter(file => !looksLikeTest(file))))
  if (importers.size > MAX_IMPORTERS) return fallback(true)
  if (!importers.size) return { unavailable: false, truncated: false }

  // Bound the whole extra wave, including adapters that ignore cancellation.
  const deadline = AbortSignal.timeout(HOP_TIMEOUT_MS)
  const hopSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const pending = [...importers].filter(source => !observed.has(source))
  const expired = new Promise<undefined>(resolve => {
    hopSignal.addEventListener('abort', () => resolve(undefined), { once: true })
  })
  try {
    const hops = await Promise.race([
      Promise.all(pending.map(source => query(source, MAX_RESULTS, hopSignal))),
      expired,
    ])
    signal?.throwIfAborted()
    if (!hops || hopSignal.aborted) return fallback()
    if (hops.some(row => row?.capped)) return fallback(true)
    for (const [i, row] of hops.entries()) {
      if (!row || row.partial || row.basis !== basis || row.source !== pending[i]) return fallback()
      observed.set(row.source, row)
    }

    const facts = new Map<string, DatalogBaseFact>()
    const tests = new Set<string>()
    const changedEntities: string[] = []
    for (const { source, paths } of observed.values()) {
      const changed = !pending.includes(source)
      // A requested seed is an entity only if an admitted graph row named it.
      if (changed && paths.length) changedEntities.push(source)
      for (const file of paths) {
        const predicate = looksLikeTest(file) ? 'tests' : 'depends'
        if (!changed && predicate !== 'tests') continue
        if (predicate === 'tests') tests.add(file)
        const factId = createHash('sha256').update(JSON.stringify([predicate, file, source])).digest('hex')
        facts.set(factId, { factId, predicate, from: file, to: source })
        if (facts.size > MAX_FACTS) return fallback(true)
      }
    }
    const unavailable = hops.some(row => row?.unknownClosure)
    if (!tests.size) return { unavailable, truncated: false }
    changedEntities.sort()
    const ids = [...facts.keys()].sort()
    const addFacts = ids.map(id => facts.get(id)!)
    // Rust advances once per addition. Bind its numeric generation to this
    // snapshot and projection, using 48 bits to leave room for safe increments.
    const initialGeneration = createHash('sha256')
      .update(JSON.stringify([basis, changedEntities, ids])).digest().readUIntBE(0, 6) + 1
    const request = {
      initialGeneration, expectedGeneration: initialGeneration + addFacts.length,
      domainComplete: false, addFacts, changedEntities,
    }
    if (Buffer.byteLength(JSON.stringify(request)) + 32 > MAX_INPUT_BYTES) return fallback(true)
    signal?.throwIfAborted()
    const result = plan({ ...request, binaryPath, timeoutMs: PLANNER_TIMEOUT_MS })
    signal?.throwIfAborted()
    if (!result.ok || !result.oracleParity) return fallback()
    const { decision, snapshot } = result
    // 'complete' describes execution of the positive query, not graph coverage.
    if (decision.status !== 'complete' || snapshot.untestedEntity !== null ||
        decision.backend !== 'rust-incremental-datalog' || decision.ruleVersion !== 1 ||
        decision.rulesSha256 !== rulesSha256 || decision.generation !== request.expectedGeneration ||
        decision.changedEntities.length !== changedEntities.length ||
        decision.changedEntities.some((file, i) => file !== changedEntities[i]) ||
        decision.selectedTests.some(test => !tests.has(test))) return fallback()

    // selectedTests is a union across seeds. Require a positive affected_test
    // tuple and a projected direct or two-edge witness for this exact seed.
    const selected = new Set(decision.selectedTests)
    const witnessed = new Set<string>()
    const additions = new Map<string, Set<string>>()
    for (const [test, source] of snapshot.affectedTest) {
      if (!tests.has(test) || !observed.has(source)) return fallback()
      if (!changedEntities.includes(source)) continue
      if (!selected.has(test)) return fallback()
      const directPaths = observed.get(source)!.paths
      if (!directPaths.includes(test) && !directPaths.some(importer =>
        importers.has(importer) && observed.get(importer)?.paths.includes(test),
      )) continue // Rust closure can also cross multiple overlapping changed seeds.
      witnessed.add(test)
      const paths = additions.get(source) ?? new Set<string>()
      paths.add(test)
      additions.set(source, paths)
    }
    if (witnessed.size !== selected.size) return fallback()
    return { additions, unavailable, truncated: false }
  } catch {
    signal?.throwIfAborted()
    return fallback()
  }
}
