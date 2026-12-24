import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'

import { runRustDatalogPlanner, runSouffleReferenceOracle, verifyRustDatalogSouffleParity } from '../native-datalog-runner'

const repoRoot = path.resolve(import.meta.dir, '../../../../..')
const rustBinary = path.join(repoRoot, 'rust/target/debug/openbuff-datalog')
const rulesPath = path.join(
  repoRoot,
  'rust/crates/openbuff-datalog/rules/impact_v1.dl',
)
const souffleAvailable = Boolean(Bun.which('souffle'))
const binaryAvailable = fs.existsSync(rustBinary)

describe('TV-29 Rust incremental Datalog vs external Soufflé 2.5 differential parity', () => {
  test('missing output files or malformed JSON cannot establish parity', () => {
    // `true` exits zero, writes nothing and is not an engine.
    const empty = Bun.which('true')
    if (!empty) return
    expect(runSouffleReferenceOracle({ souffleBin: empty, rulesPath, activeFacts: [] }).ok).toBe(false)
    expect(runRustDatalogPlanner({ binaryPath: empty, addFacts: [], changedEntities: [], expectedGeneration: 1 }).ok).toBe(false)
  })

  test.skipIf(!souffleAvailable || !binaryAvailable)('incomplete domains withhold negative facts and stale generations cannot select tests', () => {
    const result = verifyRustDatalogSouffleParity({
      binaryPath: rustBinary, rulesPath, domainComplete: false,
      addFacts: [{ factId: 'f', predicate: 'known_entity', from: 'orphan', to: '' }],
      changedEntities: ['orphan'], expectedGeneration: 1,
    })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    expect(result.exactMatch).toBe(true)
    expect(result.rust.decision.status).toBe('unknown-stale-generation')
    expect(result.rust.decision.selectedTests).toEqual([])
    expect(result.souffle.snapshot.untestedEntity).toBeNull()
  })

  test.skipIf(!souffleAvailable || !binaryAvailable)(
    'matches external Soufflé set-for-set across cycles, contract consumers, forbidden edges, retractions, and stratified negation',
    () => {
      const baseFacts = [
        { factId: 'f1', predicate: 'depends' as const, from: 'app', to: 'service' },
        { factId: 'f2', predicate: 'depends' as const, from: 'service', to: 'core' },
        { factId: 'f3', predicate: 'depends' as const, from: 'core', to: 'service' },
        { factId: 'f4', predicate: 'tests' as const, from: 'test_app', to: 'app' },
        { factId: 'f5', predicate: 'produces_contract' as const, from: 'core', to: 'schema_v1' },
        { factId: 'f6', predicate: 'consumes_contract' as const, from: 'sdk_client', to: 'schema_v1' },
        { factId: 'f7', predicate: 'depends' as const, from: 'cli_cmd', to: 'sdk_client' },
        { factId: 'f8', predicate: 'tests' as const, from: 'test_cli', to: 'cli_cmd' },
        { factId: 'f9', predicate: 'forbidden_edge' as const, from: 'app', to: 'core' },
        { factId: 'f10', predicate: 'known_entity' as const, from: 'core', to: '' },
        { factId: 'f11', predicate: 'known_entity' as const, from: 'orphan_mod', to: '' },
      ]

      // 1. Full graph with cycle + contract consumer + forbidden edge + stratified negation.
      const full = verifyRustDatalogSouffleParity({
        binaryPath: rustBinary,
        rulesPath,
        addFacts: baseFacts,
        changedEntities: ['core'],
        initialGeneration: 1,
        expectedGeneration: 12,
        domainComplete: true,
      })
      expect(full.ok, JSON.stringify(full)).toBe(true)
      if (!full.ok) return
      expect(full.exactMatch, JSON.stringify(full.mismatches)).toBe(true)
      expect(full.souffle.backend).toBe('souffle')
      expect(full.souffle.souffleVersion).toMatch(/^2\.5\b/)
      expect(full.rust.decision.selectedTests).toEqual(['test_app', 'test_cli'])
      expect(full.rust.decision.affectedContractConsumers).toEqual([
        'cli_cmd',
        'sdk_client',
      ])
      expect(full.rust.decision.blockingArchitectureViolations).toEqual([
        ['app', 'core'],
      ])
      expect(full.souffle.snapshot.untestedEntity).toEqual(['orphan_mod'])

      // 2. After retracting f1 (app -> service), transitive forbidden edge & test_app disappear in BOTH engines.
      const afterRetract = verifyRustDatalogSouffleParity({
        binaryPath: rustBinary,
        rulesPath,
        addFacts: baseFacts,
        retractFactIds: ['f1'],
        changedEntities: ['core'],
        initialGeneration: 1,
        expectedGeneration: 13,
        domainComplete: true,
      })
      expect(afterRetract.ok, JSON.stringify(afterRetract)).toBe(true)
      if (!afterRetract.ok) return
      expect(
        afterRetract.exactMatch,
        JSON.stringify(afterRetract.mismatches),
      ).toBe(true)
      expect(afterRetract.rust.decision.selectedTests).toEqual(['test_cli'])
      expect(
        afterRetract.rust.decision.blockingArchitectureViolations,
      ).toEqual([])
    },
    30_000,
  )
})
