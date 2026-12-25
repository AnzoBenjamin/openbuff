import { expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { checkExternalLeanToolchain, runExternalLeanKernelCheck } from '../formal-engines'

const lean = checkExternalLeanToolchain()
const leanPath = path.resolve(import.meta.dir, '../../../../../formal/lean/EvidenceEligibility.lean')

test('Lean does not substitute an installed prover for a missing selected binary', () => {
  expect(runExternalLeanKernelCheck({ leanPath, leanBin: path.join(tmpdir(), 'missing-openbuff-lean') }).ok).toBe(false)
})

test.skipIf(!lean.available)(
  `Lean 4 kernel checks eligibility and rejects a proof with an axiom${lean.available ? '' : `: ${lean.reason}`}`,
  () => {
    const result = runExternalLeanKernelCheck({ leanPath })
    expect(result.ok, JSON.stringify(result)).toBe(true)
    if (!result.ok) return
    expect(result.axiomsOutput).toContain('does not depend on any axioms')
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'lean-negative-'))
    try {
      const planted = path.join(dir, 'Planted.lean')
      fs.writeFileSync(planted, 'axiom unsafeClaim : False\ntheorem eligible_implies_all_preconditions : False := unsafeClaim\n#print axioms eligible_implies_all_preconditions\n')
      const rejected = runExternalLeanKernelCheck({ leanPath: planted })
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.reason).toContain('unsafeClaim')
      // A missing obligation and a vacuous never-eligible policy must both fail.
      const source = fs.readFileSync(leanPath, 'utf8')
      for (const [before, after] of [
        ['| .stale => .ineligible', '| .stale => .admissible'],
        ['| true => .admissible', '| true => .ineligible'],
      ] as const) {
        expect(source).toContain(before)
        fs.writeFileSync(planted, source.replace(before, after))
        expect(runExternalLeanKernelCheck({ leanPath: planted }).ok).toBe(false)
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  },
  60_000,
)
