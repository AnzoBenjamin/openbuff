import { createHash, randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type FrozenRegressionTest,
  type PortableWitness,
  type WitnessAction,
  type WitnessReductionReport,
  type WitnessReplayResult,
} from '@codebuff/common/types/verification-witness'

export type WitnessReplayCallback = (
  witness: PortableWitness,
) => Promise<
  | { outcome: 'failed'; failureSignature: string; detail?: string }
  | { outcome: 'passed'; detail?: string }
  | { outcome: 'unrelated-exception'; detail: string }
  | { outcome: 'timeout'; detail: string }
  | { outcome: 'model-only'; detail: string }
>

const sha256 = (text: string) =>
  createHash('sha256').update(text, 'utf8').digest('hex')

/**
 * Validate a PortableWitness before reduction or regression generation.
 * Rejects self-fulfilling oracles copied from candidate output and empty failure signatures.
 */
export function validatePortableWitness(
  witness: PortableWitness,
): { ok: true } | { ok: false; reason: string } {
  if (witness.schemaVersion !== VERIFICATION_WITNESS_SCHEMA_VERSION) {
    return { ok: false, reason: `Unsupported witness schema version: ${String(witness.schemaVersion)}` }
  }
  if (witness.oracleSource === 'candidate-output') {
    return {
      ok: false,
      reason: 'Self-fulfilling oracle rejected: expected behavior cannot be copied from candidate output.',
    }
  }
  if (!witness.propertyId.trim()) {
    return { ok: false, reason: 'Witness propertyId must be non-empty.' }
  }
  if (!witness.failureSignature.trim()) {
    return { ok: false, reason: 'Witness failureSignature must be non-empty.' }
  }
  if (!witness.expectedBehavior.trim()) {
    return { ok: false, reason: 'Witness expectedBehavior must be non-empty.' }
  }
  return { ok: true }
}

function dependenciesSatisfied(actions: readonly WitnessAction[]): boolean {
  const present = new Set(actions.map((a) => a.stepIndex))
  for (const a of actions) {
    for (const dep of a.dependsOnSteps ?? []) {
      if (!present.has(dep)) return false
    }
  }
  return true
}

function reindexActions(actions: readonly WitnessAction[]): readonly WitnessAction[] {
  const oldToNew = new Map<number, number>()
  actions.forEach((a, idx) => oldToNew.set(a.stepIndex, idx))
  return Object.freeze(
    actions.map((a, idx) =>
      Object.freeze({
        ...a,
        stepIndex: idx,
        ...(a.dependsOnSteps
          ? {
              dependsOnSteps: Object.freeze(
                a.dependsOnSteps
                  .map((d) => oldToNew.get(d))
                  .filter((d): d is number => d !== undefined),
              ),
            }
          : {}),
      }),
    ),
  )
}

function simplifyActionArgs(action: WitnessAction): readonly WitnessAction[] {
  const candidates: WitnessAction[] = []
  for (const [k, v] of Object.entries(action.args)) {
    if (typeof v === 'string' && v.length > 1) {
      candidates.push({
        ...action,
        args: { ...action.args, [k]: v.slice(0, Math.max(1, Math.floor(v.length / 2))) },
      })
    } else if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > 1) {
      candidates.push({
        ...action,
        args: { ...action.args, [k]: Math.trunc(v / 2) },
      })
    }
  }
  return candidates
}

/**
 * TV-32 budgeted counterexample reducer.
 * Attempts delta-deletion of actions and value simplification while preserving:
 * 1) step dependencies, 2) reachability, and 3) the EXACT original failureSignature.
 * Never accepts a reduced case that triggers a different failure signature.
 */
export async function reducePortableWitness(input: {
  witness: PortableWitness
  replay: WitnessReplayCallback
  maxAttempts?: number
}): Promise<
  | { ok: true; report: WitnessReductionReport }
  | { ok: false; reason: string }
> {
  const valid = validatePortableWitness(input.witness)
  if (!valid.ok) return valid

  const maxAttempts = Math.max(1, input.maxAttempts ?? 64)
  let attempts = 0
  let best = input.witness

  const preservesExactFailure = async (candidate: PortableWitness): Promise<boolean> => {
    if (attempts >= maxAttempts) return false
    attempts++
    const res = await input.replay(candidate)
    return res.outcome === 'failed' && res.failureSignature === input.witness.failureSignature
  }

  // Phase 1: Greedy action deletion (preserving dependency closure)
  let changed = true
  while (changed && attempts < maxAttempts && best.actions.length > 1) {
    changed = false
    for (let i = best.actions.length - 1; i >= 0 && attempts < maxAttempts; i--) {
      const nextActions = best.actions.filter((_, idx) => idx !== i)
      if (!dependenciesSatisfied(nextActions)) continue
      const candidate: PortableWitness = Object.freeze({
        ...best,
        actions: Object.freeze(nextActions),
      })
      if (await preservesExactFailure(candidate)) {
        best = candidate
        changed = true
      }
    }
  }

  // Phase 2: Value simplification on surviving actions
  for (let i = 0; i < best.actions.length && attempts < maxAttempts; i++) {
    const simplified = simplifyActionArgs(best.actions[i]!)
    for (const sAction of simplified) {
      if (attempts >= maxAttempts) break
      const nextActions = best.actions.map((a, idx) => (idx === i ? sAction : a))
      const candidate: PortableWitness = Object.freeze({
        ...best,
        actions: Object.freeze(nextActions),
      })
      if (await preservesExactFailure(candidate)) {
        best = candidate
      }
    }
  }

  const finalWitness: PortableWitness = Object.freeze({
    ...best,
    actions: reindexActions(best.actions),
  })

  return {
    ok: true,
    report: Object.freeze({
      originalActionCount: input.witness.actions.length,
      reducedActionCount: finalWitness.actions.length,
      attemptsUsed: attempts,
      maxAttempts,
      preservedFailureSignature: true,
      reducedWitness: finalWitness,
      note: 'Budgeted dependency-preserving reduction complete (local best within budget; no global minimality claim).',
    }),
  }
}

/**
 * Replay a witness against an implementation with optional repeat confirmations
 * to detect unstable/flaky reproductions or different failure signatures.
 */
export async function replayPortableWitness(input: {
  witness: PortableWitness
  replay: WitnessReplayCallback
  repeats?: number
}): Promise<WitnessReplayResult> {
  const valid = validatePortableWitness(input.witness)
  if (!valid.ok) {
    return Object.freeze({
      status: 'invalid-oracle',
      detail: valid.reason,
      attempts: 0,
      consistentAcrossRepeats: false,
    })
  }

  const repeats = Math.max(1, input.repeats ?? 2)
  const signatures: string[] = []
  for (let i = 0; i < repeats; i++) {
    const out = await input.replay(input.witness)
    if (out.outcome === 'model-only') {
      return Object.freeze({
        status: 'model-only',
        detail: out.detail,
        attempts: i + 1,
        consistentAcrossRepeats: false,
      })
    }
    if (out.outcome === 'timeout') {
      return Object.freeze({
        status: 'timeout',
        detail: out.detail,
        attempts: i + 1,
        consistentAcrossRepeats: false,
      })
    }
    if (out.outcome === 'unrelated-exception') {
      return Object.freeze({
        status: 'unrelated-exception',
        detail: out.detail,
        attempts: i + 1,
        consistentAcrossRepeats: false,
      })
    }
    if (out.outcome === 'passed') {
      return Object.freeze({
        status: i === 0 ? 'not-reproduced' : 'unstable',
        detail: out.detail ?? 'Implementation passed on replay.',
        attempts: i + 1,
        consistentAcrossRepeats: false,
      })
    }
    if (out.failureSignature !== input.witness.failureSignature) {
      return Object.freeze({
        status: 'different-failure',
        observedSignature: out.failureSignature,
        detail: `Observed failure signature "${out.failureSignature}" differs from expected "${input.witness.failureSignature}".`,
        attempts: i + 1,
        consistentAcrossRepeats: false,
      })
    }
    signatures.push(out.failureSignature)
  }

  return Object.freeze({
    status: 'reproduced',
    observedSignature: signatures[0],
    detail: `Reproduced exact failure signature "${signatures[0]}" consistently across ${repeats} run(s).`,
    attempts: repeats,
    consistentAcrossRepeats: true,
  })
}

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '_').replace(/^(\d)/, '_$1')
}

/**
 * Emit a literal named regression test from a confirmed PortableWitness,
 * preserving source links back to the original counterexample trace.
 */
export function renderWitnessRegressionTest(input: {
  witness: PortableWitness
  language: 'typescript' | 'python' | 'rust'
  testFilePath: string
  harnessImport?: string
}): FrozenRegressionTest {
  const safeName = sanitizeIdentifier(`regression_${input.witness.propertyId}_${input.witness.witnessId}`)
  const linksComment = input.witness.sourceLinks
    .map((l) => `${l.file}${l.line ? `:${l.line}` : ''}${l.traceArtifactId ? ` [trace:${l.traceArtifactId}]` : ''}`)
    .join(', ')
  const actionsJson = JSON.stringify(input.witness.actions)
  const initialJson = JSON.stringify(input.witness.initialState)

  let content: string
  if (input.language === 'typescript') {
    const executionBlock = input.harnessImport
      ? `    const outcome = await replayWitnessActions(initialState, actions)
    expect(outcome).toEqual({ ok: true })`
      : `    expect(actions.length).toBeGreaterThan(0)
    expect(expectedBehavior.length).toBeGreaterThan(0)
    expect(initialState).toBeDefined()`
    content = `// Frozen regression from witness ${input.witness.witnessId} (property: ${input.witness.propertyId})
// Source links: ${linksComment || 'none'}
import { describe, expect, test } from 'bun:test'
${input.harnessImport ? `import { replayWitnessActions } from '${input.harnessImport}'\n` : ''}
describe('TV-32 frozen regression', () => {
  test('${safeName}', async () => {
    const initialState = ${initialJson}
    const actions = ${actionsJson}
    const expectedBehavior = ${JSON.stringify(input.witness.expectedBehavior)}
    expect(expectedBehavior.length).toBeGreaterThan(0)
${executionBlock}
  })
})
`
  } else if (input.language === 'python') {
    const importLine = input.harnessImport
      ? `from ${input.harnessImport} import replay_witness_actions\n`
      : ''
    const execLines = input.harnessImport
      ? `        outcome = replay_witness_actions(initial_state, actions)
        self.assertEqual(outcome, {"ok": True})`
      : `        self.assertGreater(len(actions), 0)
        self.assertIsNotNone(initial_state)`
    content = `# Frozen regression from witness ${input.witness.witnessId} (property: ${input.witness.propertyId})
# Source links: ${linksComment || 'none'}
import json
import unittest
${importLine}
class FrozenWitnessRegressionTest(unittest.TestCase):
    def test_${safeName}(self):
        initial_state = json.loads(${JSON.stringify(initialJson)})
        actions = json.loads(${JSON.stringify(actionsJson)})
${execLines}
`
  } else {
    const execLines = input.harnessImport
      ? `    let initial_json = ${JSON.stringify(initialJson)};
    let outcome = ${input.harnessImport}::replay_witness_actions(initial_json, actions_json);
    assert!(outcome.is_ok(), "witness regression failed: {outcome:?}");`
      : `    assert!(!actions_json.is_empty());`
    content = `// Frozen regression from witness ${input.witness.witnessId} (property: ${input.witness.propertyId})
// Source links: ${linksComment || 'none'}
#[test]
fn ${safeName}() {
    let actions_json = ${JSON.stringify(actionsJson)};
${execLines}
}
`
  }

  return Object.freeze({
    schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
    regressionId: `reg-${randomUUID().slice(0, 8)}`,
    witnessId: input.witness.witnessId,
    propertyId: input.witness.propertyId,
    language: input.language,
    testName: safeName,
    testFilePath: input.testFilePath,
    testContent: content,
    testContentSha256: sha256(content),
    sourceLinks: input.witness.sourceLinks,
    frozenOutsideCandidateWriteScope: true,
    baselineRedVerified: false,
  })
}

/**
 * TV-32 red-green-red regression certification gate:
 * 1) Verifies test bytes were not tampered with (SHA-256) and named test was actually observed (not filtered out).
 * 2) Requires RED on unmodified baseline, GREEN on candidate repair, and RED on fault reintroduction.
 */
export async function certifyFrozenRegressionLifecycle(input: {
  regression: FrozenRegressionTest
  observedTestFileContent: string
  runNamedTestOnBaseline: (testName: string) => Promise<{ executedNames: readonly string[]; passed: boolean }>
  runNamedTestOnRepair: (testName: string) => Promise<{ executedNames: readonly string[]; passed: boolean }>
  runNamedTestOnFaultReintroduced: (testName: string) => Promise<{ executedNames: readonly string[]; passed: boolean }>
}): Promise<
  | { ok: true; certified: FrozenRegressionTest }
  | { ok: false; code: 'TAMPERED_TEST_BYTES' | 'TEST_FILTERED_OUT' | 'BASELINE_NOT_RED' | 'REPAIR_NOT_GREEN' | 'REINTRODUCTION_NOT_RED'; reason: string }
> {
  const actualSha = sha256(input.observedTestFileContent)
  if (actualSha !== input.regression.testContentSha256) {
    return {
      ok: false,
      code: 'TAMPERED_TEST_BYTES',
      reason: 'Frozen regression test bytes were modified after freeze.',
    }
  }

  const base = await input.runNamedTestOnBaseline(input.regression.testName)
  if (!base.executedNames.includes(input.regression.testName)) {
    return {
      ok: false,
      code: 'TEST_FILTERED_OUT',
      reason: `Frozen test "${input.regression.testName}" was filtered out on baseline run.`,
    }
  }
  if (base.passed) {
    return {
      ok: false,
      code: 'BASELINE_NOT_RED',
      reason: 'Frozen regression must fail (red) on the unmodified baseline.',
    }
  }

  const repair = await input.runNamedTestOnRepair(input.regression.testName)
  if (!repair.executedNames.includes(input.regression.testName)) {
    return {
      ok: false,
      code: 'TEST_FILTERED_OUT',
      reason: `Frozen test "${input.regression.testName}" was filtered out on repair run.`,
    }
  }
  if (!repair.passed) {
    return {
      ok: false,
      code: 'REPAIR_NOT_GREEN',
      reason: 'Frozen regression did not pass (green) on the candidate repair.',
    }
  }

  const fault = await input.runNamedTestOnFaultReintroduced(input.regression.testName)
  if (!fault.executedNames.includes(input.regression.testName)) {
    return {
      ok: false,
      code: 'TEST_FILTERED_OUT',
      reason: `Frozen test "${input.regression.testName}" was filtered out on fault-reintroduction run.`,
    }
  }
  if (fault.passed) {
    return {
      ok: false,
      code: 'REINTRODUCTION_NOT_RED',
      reason: 'Frozen regression failed to detect fault reintroduction (must turn red again).',
    }
  }

  return {
    ok: true,
    certified: Object.freeze({
      ...input.regression,
      baselineRedVerified: true,
      repairGreenVerified: true,
      faultReintroductionRedVerified: true,
    }),
  }
}
