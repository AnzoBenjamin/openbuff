import { describe, expect, test } from 'bun:test'

import type { WitnessAction } from '@codebuff/common/types/verification-witness'

import {
  applyReferenceEditorOp,
  createReferenceEditorModel,
  runStatefulPropertySearch,
  type EditorModelState,
  type PropertyCommand,
} from '../property-search'
import {
  certifyFrozenRegressionLifecycle,
  renderWitnessRegressionTest,
  replayPortableWitness,
} from '../witness-regression'

class EditorSut {
  chars: string[] = []
  undoStack: string[][] = []
  redoStack: string[][] = []

  constructor(private readonly buggyBranchingRedo: boolean) {}

  insert(text: string) {
    this.undoStack.push([...this.chars])
    this.chars = [...this.chars, ...Array.from(text)]
    if (!this.buggyBranchingRedo) {
      // Correct behavior: new edit after undo clears redo branch
      this.redoStack = []
    }
  }

  delete(count: number) {
    this.undoStack.push([...this.chars])
    this.chars = this.chars.slice(0, Math.max(0, this.chars.length - count))
    if (!this.buggyBranchingRedo) {
      this.redoStack = []
    }
  }

  undo() {
    const prev = this.undoStack.pop()
    if (!prev) return
    this.redoStack.push([...this.chars])
    this.chars = prev
  }

  redo() {
    const next = this.redoStack.pop()
    if (!next) return
    this.undoStack.push([...this.chars])
    this.chars = next
  }

  text(): string {
    return this.chars.join('')
  }
}

const SAMPLE_TOKENS = ['a', '🚀', 'λ', 'xy']

function materializeEditorCommand(
  action: WitnessAction,
): PropertyCommand<EditorModelState, EditorSut> {
  const op = action.op as 'insert' | 'delete' | 'undo' | 'redo'
  const invariant = (model: EditorModelState, sut: EditorSut) => {
    const expected = model.chars.join('')
    const actual = sut.text()
    if (expected !== actual) {
      return {
        ok: false as const,
        signature: 'EDITOR_HISTORY_CORRUPTION',
        detail: `Expected "${expected}", got "${actual}"`,
      }
    }
    return { ok: true as const }
  }

  if (op === 'insert') {
    const text = String(action.args.text ?? 'a')
    return {
      op: 'insert',
      args: { text },
      precondition: () => true,
      applyModel: (m) => applyReferenceEditorOp(m, 'insert', text),
      applySut: (s) => s.insert(text),
      checkInvariant: invariant,
    }
  }
  if (op === 'delete') {
    const count = Number(action.args.count ?? 1)
    return {
      op: 'delete',
      args: { count },
      precondition: (m) => m.chars.length >= count,
      applyModel: (m) => applyReferenceEditorOp(m, 'delete', count),
      applySut: (s) => s.delete(count),
      checkInvariant: invariant,
    }
  }
  if (op === 'undo') {
    return {
      op: 'undo',
      args: {},
      precondition: (m) => m.undoStack.length > 0,
      applyModel: (m) => applyReferenceEditorOp(m, 'undo'),
      applySut: (s) => s.undo(),
      checkInvariant: invariant,
    }
  }
  return {
    op: 'redo',
    args: {},
    precondition: () => true, // Allow testing redo even after branching edit!
    applyModel: (m) => applyReferenceEditorOp(m, 'redo'),
    applySut: (s) => s.redo(),
    checkInvariant: invariant,
  }
}

function generateEditorCommand(
  rng: () => number,
  model: EditorModelState,
): PropertyCommand<EditorModelState, EditorSut> {
  const roll = rng()
  if (roll < 0.35) {
    const token = SAMPLE_TOKENS[Math.floor(rng() * SAMPLE_TOKENS.length)]!
    return materializeEditorCommand({ stepIndex: 0, op: 'insert', args: { text: token } })
  }
  if (roll < 0.55) {
    return materializeEditorCommand({ stepIndex: 0, op: 'delete', args: { count: 1 } })
  }
  if (roll < 0.8 && model.undoStack.length > 0) {
    return materializeEditorCommand({ stepIndex: 0, op: 'undo', args: {} })
  }
  return materializeEditorCommand({ stepIndex: 0, op: 'redo', args: {} })
}

describe('TV-24 stateful property search & TV-32 regression replay', () => {
  test.each(['python-hypothesis', 'rust-proptest'] as const)('does not substitute TypeScript execution for unavailable %s', async engine => {
    let callbacks = 0
    const unexpected = (): never => { callbacks++; throw new Error('Unsupported engine executed a TypeScript callback') }
    const report = await runStatefulPropertySearch({
      propertyId: 'native-engine-identity', engine, seed: 1, examples: 10, maxActionDepth: 5,
      createInitialModel: unexpected, createInitialSut: unexpected,
      generateCommand: unexpected, materializeCommand: unexpected,
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.examplesExecuted).toBe(0)
    expect(report.witness).toBeUndefined()
    expect(report.notice).toContain('unavailable')
    expect(callbacks).toBe(0)
  })

  test.each([NaN, Infinity, -1, 0, 1.5])('rejects invalid example budgets without executing callbacks: %s', async examples => {
    let callbacks = 0
    const unexpected = (): never => { callbacks++; throw new Error('Invalid budget executed callbacks') }
    const report = await runStatefulPropertySearch({
      propertyId: 'bounded-property-search', seed: 1, examples, maxActionDepth: 5,
      createInitialModel: unexpected, createInitialSut: unexpected,
      generateCommand: unexpected, materializeCommand: unexpected,
    })
    expect(report.outcome).toBe('inconclusive')
    expect(report.examplesExecuted).toBe(0)
    expect(callbacks).toBe(0)
  })

  test('finds seeded branching-history corruption, shrinks to minimal witness, replays after seed drift, and validates repair', async () => {
    const buggyReport = await runStatefulPropertySearch({
      propertyId: 'editor-branching-history-unicode',
      seed: 1337,
      examples: 60,
      maxActionDepth: 12,
      createInitialModel: createReferenceEditorModel,
      createInitialSut: () => new EditorSut(true),
      generateCommand: generateEditorCommand,
      materializeCommand: materializeEditorCommand,
      sourceLinks: [{ file: 'src/editor-sut.ts', line: 18, symbol: 'insert' }],
    })

    expect(buggyReport.outcome).toBe('fail')
    expect(buggyReport.witness).toBeDefined()
    const witness = buggyReport.witness!
    expect(witness.failureSignature).toBe('EDITOR_HISTORY_CORRUPTION')
    // Shrunk to a compact sequence (insert -> undo -> insert/delete -> redo)
    expect(witness.actions.length).toBeLessThanOrEqual(4)

    // Replay the saved concrete witness independently (even with seed drift!)
    const runWitness = (buggy: boolean) => async (w: typeof witness) => {
      let m = createReferenceEditorModel()
      const s = new EditorSut(buggy)
      for (const a of w.actions) {
        const c = materializeEditorCommand(a)
        m = c.applyModel(m)
        c.applySut(s)
        const inv = c.checkInvariant(m, s)
        if (!inv.ok) {
          return { outcome: 'failed' as const, failureSignature: inv.signature, detail: inv.detail }
        }
      }
      return { outcome: 'passed' as const }
    }

    const driftReplay = await replayPortableWitness({
      witness: { ...witness, seed: 999_999 },
      replay: runWitness(true),
      repeats: 2,
    })
    expect(driftReplay.status).toBe('reproduced')

    // Emit frozen regression and certify red (buggy) -> green (fixed) -> red (reintroduced)
    const frozen = renderWitnessRegressionTest({
      witness,
      language: 'typescript',
      testFilePath: 'tests/regressions/editor-history.test.ts',
    })
    const cert = await certifyFrozenRegressionLifecycle({
      regression: frozen,
      observedTestFileContent: frozen.testContent,
      runNamedTestOnBaseline: async (name) => {
        const r = await runWitness(true)(witness)
        return { executedNames: [name], passed: r.outcome === 'passed' }
      },
      runNamedTestOnRepair: async (name) => {
        const r = await runWitness(false)(witness)
        return { executedNames: [name], passed: r.outcome === 'passed' }
      },
      runNamedTestOnFaultReintroduced: async (name) => {
        const r = await runWitness(true)(witness)
        return { executedNames: [name], passed: r.outcome === 'passed' }
      },
    })
    expect(cert.ok).toBe(true)

    // Repaired editor passes full stateful property search across 60 examples
    const fixedReport = await runStatefulPropertySearch({
      propertyId: 'editor-branching-history-unicode',
      seed: 1337,
      examples: 60,
      maxActionDepth: 12,
      createInitialModel: createReferenceEditorModel,
      createInitialSut: () => new EditorSut(false),
      generateCommand: generateEditorCommand,
      materializeCommand: materializeEditorCommand,
    })
    expect(fixedReport.outcome).toBe('pass')
  })

  test('empty generator and unreachable preconditions remain inconclusive (never pass)', async () => {
    const emptyGen = await runStatefulPropertySearch({
      propertyId: 'empty-gen',
      seed: 1,
      examples: 10,
      maxActionDepth: 5,
      createInitialModel: createReferenceEditorModel,
      createInitialSut: () => new EditorSut(false),
      generateCommand: () => null,
      materializeCommand: materializeEditorCommand,
    })
    expect(emptyGen.outcome).toBe('inconclusive')

    const unreachable = await runStatefulPropertySearch({
      propertyId: 'unreachable-precond',
      seed: 1,
      examples: 10,
      maxActionDepth: 5,
      createInitialModel: createReferenceEditorModel,
      createInitialSut: () => new EditorSut(false),
      generateCommand: () => ({
        op: 'impossible',
        args: {},
        precondition: () => false,
        applyModel: (m) => m,
        applySut: () => {},
        checkInvariant: () => ({ ok: true }),
      }),
      materializeCommand: materializeEditorCommand,
    })
    expect(unreachable.outcome).toBe('inconclusive')
  })
})
