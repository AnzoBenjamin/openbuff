import { randomUUID } from 'node:crypto'

import {
  VERIFICATION_WITNESS_SCHEMA_VERSION,
  type PortableWitness,
  type WitnessAction,
  type WitnessSourceLink,
} from '@codebuff/common/types/verification-witness'

import {
  reducePortableWitness,
  replayPortableWitness,
} from './witness-regression'

export type PropertySearchEngine =
  | 'ts-stateful-commands'
  | 'python-hypothesis'
  | 'rust-proptest'

export type PropertyCommand<TModel, TSut> = Readonly<{
  op: string
  args: Readonly<Record<string, unknown>>
  precondition: (model: TModel) => boolean
  applyModel: (model: TModel) => TModel
  applySut: (sut: TSut) => void
  checkInvariant: (model: TModel, sut: TSut) => { ok: true } | { ok: false; signature: string; detail: string }
}>

export type PropertySearchReport = Readonly<{
  engine: PropertySearchEngine
  generatorVersion: string
  seed: number
  examplesRequested: number
  examplesExecuted: number
  rejectedCommands: number
  maxActionDepth: number
  shrinkCount: number
  outcome: 'pass' | 'fail' | 'inconclusive'
  notice: string
  witness?: PortableWitness
}>

/** Deterministic Mulberry32 PRNG for reproducible seed-controlled command generation. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export type RunStatefulPropertySearchInput<TModel, TSut> = Readonly<{
  propertyId: string
  engine?: PropertySearchEngine
  generatorVersion?: string
  seed: number
  examples: number
  maxActionDepth: number
  /** Maximum fraction of rejected/discarded draws before marking search inconclusive (default 0.85). */
  maxDiscardRatio?: number
  sourceLinks?: readonly WitnessSourceLink[]
  createInitialModel: () => TModel
  createInitialSut: () => TSut
  /** Generate a candidate command using the seeded RNG. Return null if generator is empty. */
  generateCommand: (rng: () => number, model: TModel) => PropertyCommand<TModel, TSut> | null
  /** Replay an arbitrary WitnessAction sequence against a fresh model & SUT for shrinking and TV-32 replay. */
  materializeCommand: (action: WitnessAction) => PropertyCommand<TModel, TSut>
  shrinkBudget?: number
}>

/**
 * TV-24 common stateful property-based search & shrinking runner.
 * Enforces generator non-emptiness, discard-ratio limits, precondition reachability,
 * TypeScript/TV-32 shrinking preserving the exact failure signature, and replay verification.
 * Native engine names are reserved selectors, not aliases for this TypeScript runner.
 */
export async function runStatefulPropertySearch<TModel, TSut>(
  input: RunStatefulPropertySearchInput<TModel, TSut>,
): Promise<PropertySearchReport> {
  const engine = input.engine ?? 'ts-stateful-commands'
  const generatorVersion = input.generatorVersion ?? 'openbuff-stateful-1.0'
  const maxDiscardRatio = input.maxDiscardRatio ?? 0.85

  const validBudget = (value: number) => Number.isSafeInteger(value) && value > 0
  if (!validBudget(input.examples) || !validBudget(input.maxActionDepth) ||
      !Number.isSafeInteger(input.seed) || !Number.isFinite(maxDiscardRatio) ||
      maxDiscardRatio < 0 || maxDiscardRatio > 1 ||
      (input.shrinkBudget !== undefined && (!Number.isSafeInteger(input.shrinkBudget) || input.shrinkBudget < 0))) {
    return Object.freeze({
      engine, generatorVersion, seed: input.seed,
      examplesRequested: input.examples, examplesExecuted: 0, rejectedCommands: 0,
      maxActionDepth: input.maxActionDepth, shrinkCount: 0,
      outcome: 'inconclusive', notice: 'Invalid or empty generator budget, seed, discard ratio, or shrink budget.',
    })
  }

  // A selected language engine must actually run that engine. Never relabel
  // these in-process callbacks as Hypothesis or proptest execution evidence.
  if (engine !== 'ts-stateful-commands') {
    return Object.freeze({
      engine, generatorVersion, seed: input.seed,
      examplesRequested: input.examples, examplesExecuted: 0, rejectedCommands: 0,
      maxActionDepth: input.maxActionDepth, shrinkCount: 0,
      outcome: 'inconclusive',
      notice: `Requested property engine "${engine}" is unavailable: no native adapter is integrated; TypeScript fallback was not executed.`,
    })
  }

  const rng = createSeededRng(input.seed)
  let executedExamples = 0
  let totalDraws = 0
  let rejectedCommands = 0
  let appliedCommandsTotal = 0

  for (let ex = 0; ex < input.examples; ex++) {
    let model = input.createInitialModel()
    const sut = input.createInitialSut()
    const actions: WitnessAction[] = []
    executedExamples++

    const depth = 1 + Math.floor(rng() * input.maxActionDepth)
    for (let step = 0; step < depth; step++) {
      totalDraws++
      const cmd = input.generateCommand(rng, model)
      if (!cmd) {
        return Object.freeze({
          engine,
          generatorVersion,
          seed: input.seed,
          examplesRequested: input.examples,
          examplesExecuted: executedExamples,
          rejectedCommands,
          maxActionDepth: input.maxActionDepth,
          shrinkCount: 0,
          outcome: 'inconclusive',
          notice: 'Empty generator produced null command.',
        })
      }
      if (!cmd.precondition(model)) {
        rejectedCommands++
        continue
      }
      appliedCommandsTotal++
      actions.push(
        Object.freeze({
          stepIndex: actions.length,
          op: cmd.op,
          args: cmd.args,
        }),
      )
      model = cmd.applyModel(model)
      cmd.applySut(sut)

      const inv = cmd.checkInvariant(model, sut)
      if (!inv.ok) {
        const rawWitness: PortableWitness = Object.freeze({
          schemaVersion: VERIFICATION_WITNESS_SCHEMA_VERSION,
          witnessId: `prop-${randomUUID().slice(0, 8)}`,
          producerKind: 'property-search',
          propertyId: input.propertyId,
          sourceLinks: Object.freeze([...(input.sourceLinks ?? [])]),
          initialState: Object.freeze({}),
          actions: Object.freeze(actions),
          seed: input.seed,
          bounds: Object.freeze({
            examples: input.examples,
            maxActionDepth: input.maxActionDepth,
          }),
          environment: Object.freeze({
            engine,
            generatorVersion,
          }),
          oracleSource: 'independent-reference',
          expectedBehavior: `SUT state must match immutable reference model for "${input.propertyId}".`,
          failureSignature: inv.signature,
          recordedAt: new Date().toISOString(),
        })

        const replayFn = async (w: PortableWitness) => {
          let m = input.createInitialModel()
          const s = input.createInitialSut()
          for (const a of w.actions) {
            const c = input.materializeCommand(a)
            if (!c.precondition(m)) {
              return { outcome: 'passed' as const, detail: 'Precondition not met during replay.' }
            }
            m = c.applyModel(m)
            c.applySut(s)
            const check = c.checkInvariant(m, s)
            if (!check.ok) {
              return { outcome: 'failed' as const, failureSignature: check.signature, detail: check.detail }
            }
          }
          return { outcome: 'passed' as const }
        }

        const reduced = await reducePortableWitness({
          witness: rawWitness,
          replay: replayFn,
          maxAttempts: input.shrinkBudget ?? 64,
        })
        const finalWitness = reduced.ok ? reduced.report.reducedWitness : rawWitness
        const shrinkCount = reduced.ok
          ? reduced.report.originalActionCount - reduced.report.reducedActionCount
          : 0

        const replayCheck = await replayPortableWitness({
          witness: finalWitness,
          replay: replayFn,
          repeats: 2,
        })
        if (replayCheck.status !== 'reproduced') {
          return Object.freeze({
            engine,
            generatorVersion,
            seed: input.seed,
            examplesRequested: input.examples,
            examplesExecuted: executedExamples,
            rejectedCommands,
            maxActionDepth: input.maxActionDepth,
            shrinkCount,
            outcome: 'inconclusive',
            notice: `Observed failure was unstable on replay (${replayCheck.status}): ${replayCheck.detail}`,
            witness: finalWitness,
          })
        }

        return Object.freeze({
          engine,
          generatorVersion,
          seed: input.seed,
          examplesRequested: input.examples,
          examplesExecuted: executedExamples,
          rejectedCommands,
          maxActionDepth: input.maxActionDepth,
          shrinkCount,
          outcome: 'fail',
          notice: `Found reproducible failure "${inv.signature}" (shrunk from ${rawWitness.actions.length} to ${finalWitness.actions.length} action(s); no global minimality claim).`,
          witness: finalWitness,
        })
      }
    }
  }

  if (appliedCommandsTotal === 0 || (totalDraws > 0 && rejectedCommands / totalDraws > maxDiscardRatio)) {
    return Object.freeze({
      engine,
      generatorVersion,
      seed: input.seed,
      examplesRequested: input.examples,
      examplesExecuted: executedExamples,
      rejectedCommands,
      maxActionDepth: input.maxActionDepth,
      shrinkCount: 0,
      outcome: 'inconclusive',
      notice: `Excessive precondition discards (${rejectedCommands}/${totalDraws}) or zero reachable actions.`,
    })
  }

  return Object.freeze({
    engine,
    generatorVersion,
    seed: input.seed,
    examplesRequested: input.examples,
    examplesExecuted: executedExamples,
    rejectedCommands,
    maxActionDepth: input.maxActionDepth,
    shrinkCount: 0,
    outcome: 'pass',
    notice: `Executed ${executedExamples} stateful example(s) (${appliedCommandsTotal} action(s)) with zero invariant violations.`,
  })
}

/**
 * Immutable reference model for the TV-24 editor benchmark:
 * insert, Unicode-safe codepoint delete, undo, redo, and branching history.
 */
export type EditorModelState = Readonly<{
  /** Array of Unicode code points (handles emoji/surrogate pairs accurately). */
  chars: readonly string[]
  undoStack: readonly (readonly string[])[]
  redoStack: readonly (readonly string[])[]
}>

export function createReferenceEditorModel(): EditorModelState {
  return Object.freeze({ chars: Object.freeze([]), undoStack: Object.freeze([]), redoStack: Object.freeze([]) })
}

export function applyReferenceEditorOp(
  state: EditorModelState,
  op: 'insert' | 'delete' | 'undo' | 'redo',
  arg?: string | number,
): EditorModelState {
  if (op === 'insert') {
    const added = Array.from(String(arg ?? ''))
    return Object.freeze({
      chars: Object.freeze([...state.chars, ...added]),
      undoStack: Object.freeze([...state.undoStack, state.chars]),
      // Branching history: a new edit clears redoStack
      redoStack: Object.freeze([]),
    })
  }
  if (op === 'delete') {
    const count = Math.max(0, Math.min(state.chars.length, Number(arg ?? 1)))
    return Object.freeze({
      chars: Object.freeze(state.chars.slice(0, state.chars.length - count)),
      undoStack: Object.freeze([...state.undoStack, state.chars]),
      redoStack: Object.freeze([]),
    })
  }
  if (op === 'undo') {
    if (state.undoStack.length === 0) return state
    const prev = state.undoStack[state.undoStack.length - 1]!
    return Object.freeze({
      chars: prev,
      undoStack: Object.freeze(state.undoStack.slice(0, -1)),
      redoStack: Object.freeze([...state.redoStack, state.chars]),
    })
  }
  // redo
  if (state.redoStack.length === 0) return state
  const next = state.redoStack[state.redoStack.length - 1]!
  return Object.freeze({
    chars: next,
    undoStack: Object.freeze([...state.undoStack, state.chars]),
    redoStack: Object.freeze(state.redoStack.slice(0, -1)),
  })
}
