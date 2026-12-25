import { describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  resolveInstalledBinary,
  runExternalAlloyCheck,
  runExternalCoqKernelCheck,
  runExternalTlcCheck,
  runExternalZ3Check,
} from '../formal-engines'

const repoRoot = path.resolve(import.meta.dir, '../../../../..')
const tlcAvailable = Boolean(resolveInstalledBinary('tlc'))
const alloyAvailable = Boolean(resolveInstalledBinary('alloy'))
const coqcAvailable = Boolean(resolveInstalledBinary('coqc'))
const z3Available = Boolean(resolveInstalledBinary('z3'))

describe('External formal engines (TLC, Alloy 6, Coq/Rocq, Z3) on authored models', () => {
  test.skipIf(!tlcAvailable)(
    'TV-25 TLC verifies safe CandidatePublication spec and catches planted stale-generation bug with counterexample',
    () => {
      const tlaPath = path.join(repoRoot, 'formal/tla/CandidatePublication.tla')
      const safe = runExternalTlcCheck({
        tlaPath,
        cfgPath: path.join(repoRoot, 'formal/tla/CandidatePublicationSafe.cfg'),
      })
      expect(safe.ok, JSON.stringify(safe)).toBe(true)
      if (!safe.ok) return
      expect(safe.outcome).toBe('pass')
      expect(safe.distinctStates).toBeGreaterThan(5)

      const buggy = runExternalTlcCheck({
        tlaPath,
        cfgPath: path.join(repoRoot, 'formal/tla/CandidatePublicationBuggy.cfg'),
      })
      expect(buggy.ok, JSON.stringify(buggy)).toBe(true)
      if (!buggy.ok) return
      expect(buggy.outcome).toBe('invariant-violated')
      expect(buggy.violatedInvariant).toBe('NoStaleOrUnapprovedPublish')
      expect(buggy.counterexampleLines.length).toBeGreaterThan(0)
    },
    60_000,
  )

  test.skipIf(!alloyAvailable)(
    'TV-28 Alloy 6 checks SafePublicationHolds (no counterexample) and finds PlantedUnapprovedProtectedTouch witness',
    () => {
      const result = runExternalAlloyCheck({
        alsPath: path.join(repoRoot, 'formal/alloy/VerificationBoundary.als'),
      })
      expect(result.ok, JSON.stringify(result)).toBe(true)
      if (!result.ok) return
      const safeCheck = result.commands.find(
        (c) => c.command === 'SafePublicationHolds',
      )
      const plantedRun = result.commands.find(
        (c) => c.command === 'PlantedUnapprovedProtectedTouch',
      )
      expect(result.commands).toContainEqual({
        command: 'GuardedPublicationReachable', type: 'run', satisfiable: true, solutionCount: 1,
      })
      expect(result.commands).toContainEqual({
        command: 'MissingProtectionIsUnsafe', type: 'check', satisfiable: true, solutionCount: 1,
      })
      expect(safeCheck).toMatchObject({
        type: 'check',
        satisfiable: false,
        solutionCount: 0,
      })
      expect(plantedRun).toMatchObject({
        type: 'run',
        satisfiable: true,
      })
      expect(plantedRun?.solutionCount).toBeGreaterThan(0)
    },
    60_000,
  )

  test.skipIf(!coqcAvailable)(
    'TV-21/TV-14 Coq/Rocq kernel-checks EvidenceEligibility.v with zero axioms',
    () => {
      const result = runExternalCoqKernelCheck({
        vPath: path.join(repoRoot, 'formal/coq/EvidenceEligibility.v'),
      })
      expect(result.ok, JSON.stringify(result)).toBe(true)
      if (!result.ok) return
      expect(result.closedUnderGlobalContext).toBe(true)
      expect(result.assumptionsOutput).toContain('Closed under the global context')
    },
    60_000,
  )

  test.skipIf(!coqcAvailable)('Coq does not credit a mixed closed/admitted proof audit', () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'coq-negative-'))
    try {
      const vPath = path.join(dir, 'Planted.v')
      fs.writeFileSync(vPath, 'Theorem a : True. Proof. exact I. Qed.\nTheorem b : False. Admitted.\nPrint Assumptions a.\nPrint Assumptions b.\n')
      const result = runExternalCoqKernelCheck({ vPath })
      expect(result.ok && result.closedUnderGlobalContext).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('missing named tools never fall back to TS or ambient tools', () => {
    const absent = path.join(repoRoot, 'formal/missing-tool')
    expect(runExternalTlcCheck({ tlcBin: absent, tlaPath: path.join(repoRoot, 'formal/tla/CandidatePublication.tla'), cfgPath: path.join(repoRoot, 'formal/tla/CandidatePublicationSafe.cfg') }).ok).toBe(false)
    expect(runExternalAlloyCheck({ alloyBin: absent, alsPath: path.join(repoRoot, 'formal/alloy/VerificationBoundary.als') }).ok).toBe(false)
    expect(runExternalZ3Check({ z3Bin: absent, smt2Path: path.join(repoRoot, 'formal/smt/budget_and_eligibility.smt2') }).ok).toBe(false)
    expect(runExternalCoqKernelCheck({ coqcBin: absent, vPath: path.join(repoRoot, 'formal/coq/EvidenceEligibility.v') }).ok).toBe(false)
  })

  test.skipIf(!z3Available)(
    'TV-14 Z3 proves repeat-confirmation policy (unsat) and produces planted-negative counterexample (sat)',
    () => {
      const result = runExternalZ3Check({
        smt2Path: path.join(repoRoot, 'formal/smt/budget_and_eligibility.smt2'),
      })
      expect(result.ok, JSON.stringify(result)).toBe(true)
      if (!result.ok) return
      expect(result.satResults).toEqual(['unsat', 'sat'])
    },
    30_000,
  )
})
