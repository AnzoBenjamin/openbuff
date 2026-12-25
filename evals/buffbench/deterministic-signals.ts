/**
 * P2-1: Deterministic judge signals.
 *
 * The LLM judge is subjective and high-variance. When an eval configures
 * `finalCheckCommands` (e.g. `bun run typecheck`, `bun run test`, `bun run lint`),
 * the agent-runner already captures their exit codes as `FinalCheckOutput[]`.
 * This module derives deterministic pass/fail signals from those exit codes and
 * uses them to clamp the LLM judge's scores — so a compile failure can never
 * yield a 7/10, regardless of how lenient the LLM judge feels.
 *
 * Design principles:
 * - Pure functions, no I/O, no side effects → trivially unit-testable.
 * - Clamping only ever *reduces* scores, never inflates them. The LLM judge
 *   remains the authority on subjective dimensions; deterministic signals only
 *   enforce hard upper bounds when the build/tests/lint are broken.
 * - Classification of a command as compile/test/lint is heuristic (boundary-
 *   aware token matching) and intentionally conservative: an unrecognized command is treated
 *   as a generic check that still contributes to the overall fail count, but
 *   does not trigger a category-specific clamp.
 */

import type { FinalCheckOutput } from './types'
import type { JudgingResult } from './judge'

/** Classification of a single final-check command based on its command string. */
export type CheckCategory = 'compile' | 'test' | 'lint' | 'generic' | 'telemetry'

/** Per-command parsed result. */
export interface ParsedCheck {
  command: string
  category: CheckCategory
  passed: boolean
  exitCode: number
  /**
   * Failed here AND on the untouched parent commit (baseline-final-checks.ts):
   * a pre-existing failure that says nothing about the agent's change.
   */
  preexisting: boolean
}

/** Aggregate deterministic signals derived from a set of final-check outputs. */
export interface DeterministicSignals {
  /** Total number of final-check commands that ran. */
  commandCount: number
  /** Number of commands that exited non-zero and did not already fail on the parent commit. */
  failCount: number
  /** Number of failed commands that already failed on the untouched parent commit (never clamp). */
  preexistingFailureCount: number
  /** At least one compile-category command ran and all passed (undefined if none ran). */
  compiles?: boolean
  /** At least one test-category command ran and all passed (undefined if none ran). */
  testsPass?: boolean
  /** At least one lint-category command ran and all passed (undefined if none ran). */
  lintPass?: boolean
  /** True if any command failed. */
  hasAnyFailure: boolean
  /** True if no commands ran at all (no deterministic signal available). */
  isEmpty: boolean
}

/**
 * Escape a token for literal use inside a RegExp.
 */
function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Boundary-aware token match (M5-T7-R5a): `token` must start after a
 * non-word, non-dash character (or the string start) and end before a
 * non-word, non-dash character (or the string end).
 *
 * Word-internal and dash-joined compounds therefore never match — 'attest.sh'
 * and 'latest-check' do not match 'test', 'rebuild-docs' does not match
 * 'build' — while punctuation-adjacent tokens ('$(gofmt ...)', 'build:test',
 * and a bare 'tsc' at end-of-string) still do.
 */
function matchesToken(normalized: string, token: string): boolean {
  return new RegExp(`(^|[^\\w-])${escapeRegExp(token)}($|[^\\w-])`).test(
    normalized,
  )
}

/** Ordered category tokens for {@link classifyCommand}. */
const COMPILE_TOKENS = [
  'typecheck',
  'type-check',
  'tsc',
  'build',
  'compile',
] as const
const TEST_TOKENS = ['test', 'vitest', 'jest', 'pytest'] as const
const LINT_TOKENS = [
  'lint',
  'eslint',
  'biome check',
  'prettier',
  'cargo clippy',
  'cargo fmt',
  'ruff',
  'go vet',
  'gofmt',
  'rubocop',
  'swift-format',
  'dotnet format',
] as const

/**
 * Classify a single command string into a check category.
 *
 * Heuristics are deliberately conservative and match the conventions observed
 * in the eval configs (e.g. `bun run typecheck`, `bun run test`, `bun run lint`,
 * `npm run build`, `tsc --noEmit`). Matching is boundary-aware (word-internal
 * and dash-joined compounds like 'rebuild-docs' or 'attest.sh' do not match).
 * Compile tokens are checked first — the documented precedence: a command like
 * `npm run build:test` is classified as compile because a build step is more
 * severe. Unknown commands fall through to `generic`.
 */
const TELEMETRY_COMMANDS = new Set([
  'buffbench cache-usage eval',
  'buffbench cache-recall eval',
])

export function classifyCommand(command: string): CheckCategory {
  const normalized = command.toLowerCase().trim()
  if (TELEMETRY_COMMANDS.has(normalized)) {
    return 'telemetry'
  }
  if (COMPILE_TOKENS.some((token) => matchesToken(normalized, token))) {
    return 'compile'
  }
  if (LINT_TOKENS.some((token) => matchesToken(normalized, token))) {
    return 'lint'
  }
  if (TEST_TOKENS.some((token) => matchesToken(normalized, token))) {
    return 'test'
  }
  return 'generic'
}

/**
 * Parse a list of final-check outputs into per-command results with categories.
 */
export function parseFinalCheckOutputs(
  outputs: readonly FinalCheckOutput[],
): ParsedCheck[] {
  return outputs.map((output) => ({
    command: output.command,
    category: classifyCommand(output.command),
    passed: output.exitCode === 0,
    exitCode: output.exitCode,
    preexisting: output.exitCode !== 0 && output.baselineFailed === true,
  }))
}

/**
 * Compute aggregate deterministic signals from a list of final-check outputs.
 *
 * A category's signal is `true` only if at least one command in that category
 * ran AND every command in that category passed. If no command in a category
 * ran, the signal is `undefined` (no information — not a pass, not a fail).
 */
export function computeDeterministicSignals(
  outputs: readonly FinalCheckOutput[] | undefined,
): DeterministicSignals {
  if (!outputs || outputs.length === 0) {
    return {
      commandCount: 0,
      failCount: 0,
      preexistingFailureCount: 0,
      hasAnyFailure: false,
      isEmpty: true,
    }
  }

  const all = parseFinalCheckOutputs(outputs)
  const commandCount = all.length
  const preexistingFailureCount = all.filter((p) => p.preexisting).length
  // A check that already fails on the parent commit carries no signal about
  // the change, and synthetic telemetry checks (e.g. provider cache-usage
  // ratio) measure transport/provider caching rather than code correctness,
  // so neither should clamp code-quality or completion scores.
  const parsed = all.filter(
    (p) => !p.preexisting && p.category !== 'telemetry',
  )
  const failCount = parsed.filter((p) => !p.passed).length
  const hasAnyFailure = failCount > 0

  const byCategory = (cat: CheckCategory): ParsedCheck[] =>
    parsed.filter((p) => p.category === cat)

  const categorySignal = (cat: CheckCategory): boolean | undefined => {
    const cmds = byCategory(cat)
    if (cmds.length === 0) return undefined
    return cmds.every((c) => c.passed)
  }

  return {
    commandCount,
    failCount,
    preexistingFailureCount,
    compiles: categorySignal('compile'),
    testsPass: categorySignal('test'),
    lintPass: categorySignal('lint'),
    hasAnyFailure,
    isEmpty: false,
  }
}

/**
 * Score caps applied per category when a deterministic failure is present.
 *
 * These are intentionally upper bounds, not hard overrides — the LLM judge may
 * still score *below* the cap. A compile failure is the most severe (the code
 * doesn't even build), so it caps hardest. Test failures are next. Lint
 * failures are the mildest (style), so they cap gently.
 */
const CAP_BY_CATEGORY_FAILED: Record<
  Exclude<CheckCategory, 'generic' | 'telemetry'>,
  number
> = {
  compile: 3,
  test: 5,
  lint: 7,
}

/**
 * Clamp an LLM judge result based on deterministic signals.
 *
 * Rules (applied in priority order, most severe first):
 * 1. If a compile-category command ran and failed → cap overall & completion at 3.
 * 2. Else if a test-category command ran and failed → cap overall & completion at 5.
 * 3. Else if a lint-category command ran and failed → cap overall & completion at 7.
 * 4. Else if any generic command ran and failed → cap overall & completion at 6.
 *
 * `codeQualityScore` is capped by the same bound as `overallScore` — broken
 * builds should not get high quality marks. `idiomScore` (when present) is
 * capped by the same bound, so a failed compile can never coexist with a
 * high idiom score in the report. If no deterministic signals are available
 * (`isEmpty`), the result is returned unchanged.
 *
 * A `clampedBy` note is appended to `analysis` when clamping occurs, so the
 * eval report records *why* a score was reduced (auditable + explains variance
 * reduction vs. unclamped runs).
 */
export function clampScoresByDeterministicSignals(
  result: JudgingResult,
  signals: DeterministicSignals,
): JudgingResult {
  if (signals.isEmpty || !signals.hasAnyFailure) {
    return result
  }

  let cap: number | undefined
  let reason: string | undefined

  if (signals.compiles === false) {
    cap = CAP_BY_CATEGORY_FAILED.compile
    reason = 'compile'
  } else if (signals.testsPass === false) {
    cap = CAP_BY_CATEGORY_FAILED.test
    reason = 'test'
  } else if (signals.lintPass === false) {
    cap = CAP_BY_CATEGORY_FAILED.lint
    reason = 'lint'
  } else {
    // Some generic command failed but no compile/test/lint signal failed.
    cap = 6
    reason = 'generic'
  }

  // After the if/else-if chain above, cap and reason are always assigned (the
  // final else covers the generic case), so no defensive guard is needed: a
  // future category branch that forgets to assign one would be a compile error
  // here, not a silent skip of the clamp.
  const capValue = cap
  const clamped = {
    ...result,
    overallScore: Math.min(result.overallScore, capValue),
    completionScore: Math.min(result.completionScore, capValue),
    codeQualityScore: Math.min(result.codeQualityScore, capValue),
    // M5-T7-R5b: idiomScore must honor the same deterministic ceiling — a
    // broken build reporting idiom 9/10 reads downstream as a measured pass.
    ...(typeof result.idiomScore === 'number'
      ? { idiomScore: Math.min(result.idiomScore, capValue) }
      : {}),
  }

  const note = `[deterministic clamp: ${reason} check failed → scores capped at ${capValue}]`
  // Prepend the note so it's visible in reports without burying the analysis.
  clamped.analysis = clamped.analysis ? `${note}\n${clamped.analysis}` : note

  return clamped
}
