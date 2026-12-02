# base2 prompt slimming

Branch: `feat/base2-prompt-slimming` (worktree `../openbuff-prompt-slim`, isolated from
in-progress gate work on `feat/polyglot-reaudit-roadmap`).

## Baseline (2026-12-02, repo token counter / N10)

| Variant | System | Instr | Step | Tools | Total |
|---|---|---|---|---|---|
| default | 10,990 | 1,822 | 751 | 11,545 | 25,108 |
| fast | 9,013 | 1,139 | 145 | 11,249 | 21,546 |
| plan | 8,827 | 2,034 | 307 | 14,524 | 25,692 |
| execute-plan | 10,990 | 2,177 | 1,242 | 13,905 | 28,314 |

Tests: 1402 pass / 1 fail (N10 budget `< 25_000` already exceeded at 25,108).

## Goals

Fewer, non-conflicting, model-agnostic instructions with the same behavioral contract.
Non-goals: changing gate/runtime behavior, tool schemas, or the step-prompt reminder design.

## Tasks

- [x] T1 Correctness fixes
  - Remove openbuff-repo path→suite mapping from "Validation selection" (ships this repo's
    layout into every user's prompt).
  - Fix typos ("a an", "acheive", "the the", stray `.:` in write_todos bullet).
  - Validate: agents tests.
- [x] T2 Resolve contradictions
  - Parallel-spawn bullet ("more total agents") vs "fewer, well-informed agents".
  - "Take your time and be comprehensive" vs "smallest changes needed".
  - Proactiveness vs confirm-expansion → one scope rule.
- [x] T3 One home per rule
  - Tool choice (Core Mandates + Spawning "Tool choice") → one bullet.
  - Thinker isolation (4× system + instructions) → one bullet.
  - Validation/review join (recovery #9, parallel join, coordination) → one bullet.
  - check_job / background-job rules (visual verification + basher sub-bullet) → one.
  - read_image (Core + sub-bullet) → one. Editor delegation (bullet + sub-bullet) → one.
  - Release flow duplicated in instructions → keep system copy only.
  - Inline `# Code Editing Mandates` duplicates the code-craftsmanship guide → keep only the
    base2-specific edit_transaction contract; rewrite the parity test accordingly.
- [x] T4 Harness internals → plain language (`cap.v4`, "Tier2 scoped caps … mint",
  `postEditCapabilities verbatim`); detail stays in tool descriptions/diagnostics.
- [x] T5 Proportional ceremony
  - Merge task-scope classification + evidence packet + hypothesis checkpoint into one
    rule scaled to task size.
  - Compress 3D/render workflow, knowledge/memory maintenance, release sequence.
  - Plan-artifact maintenance only in plan / execute-plan modes.
- [x] T6 Model-aware reasoning: `<think>` tags only when native reasoning is not available.
- [x] T7 Validate: agents + quality-metrics tests, agents typecheck, re-measure all
  variants; N10 test back under budget (tighten if margin is large).

## Result (2026-12-02)

| Variant | System | Instr | Step | Tools | Total |
|---|---|---|---|---|---|
| default | 8,087 (−26%) | 1,675 | 751 | 11,545 | 22,058 (−12%) |
| fast | 6,276 (−30%) | 1,058 | 145 | 11,249 | 18,728 (−13%) |
| plan | 6,327 (−28%) | 2,034 | 307 | 14,524 | 23,192 (−10%) |
| execute-plan | 8,182 (−26%) | 2,030 | 1,242 | 13,905 | 25,359 (−10%) |

Tests: agents + quality-metrics 1403/1403, base2-related runtime 281/281, agents tsc clean.
N10 budget tightened 25,000 → 23,000. T6 is prompt-level only ("use built-in reasoning if
you have it"); runtime gating stays a follow-up. Tool schemas are now ~52% of fixed cost.

## Round 2: tool schemas and step prompt (2026-12-02)

- [x] T8 `code_search` description: one non-duplicated copy of tips, flag allowlist (its field
  docs never reach providers), 3 examples instead of 7. 1,576 → 642 tokens.
- [x] T9 `spawn_agents` provider projection: `handoff`/`params` are open objects for providers;
  the repair-editor handoff shape is documented once in the description and per-agent params
  come from the catalog. Runtime validation and generated types keep the strict schema.
  2,220 → 795 tokens (runtime schema with live catalog 1,949 → ~690).
- [x] T10 `read_files` description: drop per-selector detail duplicated by its preserved field
  docs; plain-language edit authority. `update_plan_status`: keep only cross-field rules
  (fields are documented in the preserved schema). 2,281 → ~1,500 tokens.
- [x] T11 Global: strip zod's ±MAX_SAFE_INTEGER bounds in `applyToolSchemaConstraints`
  (shared by artifacts and providers); drop root schema description when the tool has one.
- [x] T12 Step prompt: short reminder of the most-violated rules (editor handoff, gate-ordered
  summary, suggest_followups placement, no manual re-review, todos continuation).

| Variant | Step | Tools (N10) | Tools (runtime) | Total (N10) |
|---|---|---|---|---|
| default | 751 → 359 | 11,545 → 8,725 | 11,796 → 8,976 | 22,058 → 18,846 |
| fast | 145 → 76 | 11,249 → 8,429 | | 18,728 → 15,839 |
| plan | 307 | 14,524 → 11,109 | | 23,192 → 19,777 |
| execute-plan | 1,242 → 805 | 13,905 → 10,504 | | 25,359 → 21,521 |

Overall default fixed cost: 25,108 → 18,846 (−25%). N10 budget 23,000 → 20,000.
Pre-existing: 3 `loopAgentSteps` MCP-setup abort tests fail only in the combined
agents+common+runtime run, identically on the untouched baseline.

## Round 3: buffbench tool-call errors (2026-12-02)

Source: glm-5.3-flash PR-subset comparison (baseline 2 error events, slim 6).

- [x] T13 Spurious `suggest_followups already ended…` error on every turn that ends with
  followups: base2's loop re-yielded its housekeeping context-pruner after the model's
  followups step, which the executor's last-tool guard rejects. Harness bug, not model
  behavior (2 of slim's 6). First fix (skip the prune) covered only the `!stepsComplete`
  path; the 3×3 repeat run still hit it in 5/9 slim runs via the post-step `git_status`
  yield. Revised: break out of the loop right after the step once `suggestFollowupsEmitted`
  is set (followups are refused in a step that changed files, so no gate work is pending).
  Tests cover both `stepsComplete` values and fail without the fix.

### Repeat run (glm-5.3-flash, PR subset 3 tasks × 3, before the revised T13)

| | Baseline | Slim |
|---|---|---|
| Final score mean (9 runs) | 4.22 (4.75 excl. 1 provider failure) | 4.92 |
| Raw judge mean (autodetect / tool-gen / agent-steps) | 8.33 / 9.38* / 6.58 | 8.33 / 9.58 / 5.75 |
| First-call context (median) | 56.6k | 50.6k (−10.6%) |
| Minutes / model calls per completed run | 16.4 / 72.1 | 12.8 / 65.9 |
| Tool-error events per completed run | 6.2 | 2.7 |
| Provider failure / step-limit exhaustion | 1 / 1 | 0 / 0 |

\* excluding the provider-failed run. Every completed run is capped at 5 (or 3) by the task's
deterministic test/compile check, so raw judge scores carry the signal. fix-agent-steps is
noisy in both variants (raw 5–9); its slim low scores (4.5, 4.75) reused an existing
`MAX_AGENT_STEPS_DEFAULT = 25` instead of adding the spec's `= 12` constant.
- [x] T14 `basher` called as a tool (both variants): the unavailable-tool message now
  recognizes a spawnable agent name (hyphen/underscore aliases) and shows the exact
  `spawn_agents` call; the base2 tool bullet says basher is spawned, never called.
- [x] T15 `read_files` `symbol: [{ path, names: [...] }]`: fail-closed shape repair moves
  singular/plural symbol entries to the right selector (`symbol_with_names`,
  `symbols_with_name` repair kinds).
- [x] T16 repair-editor `filesystem_write_scope_denied` for a missing test file: an
  all-coverage reviewer set was misrouted to repair-editor because "tests review dimension
  failed" and the empty-findings placeholder did not classify as coverage. Added
  `isAllTestCoverageBlockerSet` (routes to test-writer, whose scope admits test paths);
  inline gate helpers regenerated.
- Not addressed (ordinary exploration): wrong-path `read_files`/`code_search` guesses,
  `read_files({paths: []})`, `inspect_environment` approval gate.

## Round 4: issues from the 3×3 repeat run (2026-12-02)

- [x] T17 Every completed run (both variants) was capped at 5: the eval repo's `bun run test`
  is `bun --filter='{@codebuff/backend,...}' run test`, which the current bun matches to no
  workspace, so it fails before any test runs. buffbench now runs the final checks once per
  parent commit before the agent (shared across repeats), restores the checkout, and marks
  checks that also fail there `baselineFailed`; those never clamp and the judge sees them
  labelled pre-existing. Opt-out `baselineFinalChecks: false` for fail-to-pass evals (none
  in this repo). Real-git integration test covers the restore.
- [x] T18 fix-agent-steps: the prompt ("unify the default… add a shared constant for the
  default in the config schema") is ambiguous between the schema's 12 and the backend's 25.
  All 6 runs noticed the conflict and chose silently; low scorers reused the 25 (changing the
  config default) and one rewrote the tests pinning 12. base2 scope rule: keep observable
  behavior unless the request names the change, take the behavior-preserving literal reading
  and state it, never rewrite an existing test's expected value to fit. Handoffs copy exact
  names/values/targets verbatim (judge summary: "literal-spec drift in delegation").
  code-reviewer: unrequested default/expectation changes are BLOCKING; check requirements
  against the diff, not the summary.
- [x] T13 revised (see above).
- [x] T19 Coverage classifier missed "No test covers…", "missing-drift-test", "untested":
  an all-coverage set again went to repair-editor and was scope-denied. Patterns added;
  inline helpers regenerated.
- [x] T20 Parallel bashers: the second was refused at launch ("Action basis changed",
  stale-authority) after the first advanced the workspace. It never ran and the runtime
  refreshes workspace state, so basher retries once on exactly that refusal.
- [x] T21 edit_transaction: a replacement written flat on a str_replace edit
  (`oldString`/`newString` without `replacements`) is lifted into `replacements`.
- [x] T22 Provider "Failed to process successful response": `debug/evals.log` holds the
  cause, `ECONNRESET: The socket connection was closed unexpectedly` (status 200, AI SDK
  `isRetryable: true`). The SDK classifies it as transient but cannot retry once reasoning
  deltas have committed the stream (a reasoning_effort=high request), and the runtime's
  step retry refused for the same reason, ending the run at step 3. Reasoning-only output
  now commits as `reasoning-output`; the loop replays such a step once on a transport
  failure (isRetryable / connection-level code), restoring history and recovery delivery.
  Text output or tool dispatch still forbid replay; empty-stream / context-overflow keep
  their existing no-replay-after-reasoning rule. Failure messages now carry the cause chain.
- [x] T23 `read_files({paths: []})`: raw input confirmed exactly that (GLM habitually emits
  `paths: []` first even in valid calls; the schema does not require it). The validation
  hint now says nothing was read and to resend with exact paths: one observed case edited
  "from regions already read" after the empty call.
- [x] T24 Malformed JSON-string arguments (13 in one burst at ~150–170k context, baseline):
  each error echoed up to 1,600 chars of the corrupted string back to the model. Excerpts of
  unparseable JSON-looking strings are now a 120-char prefix plus "send the array/object
  itself". Mitigation only; whether it shortens bursts needs a benchmark.

## Follow-ups (not in this branch)

- buffbench ablation (baseline vs slim) on one frontier, one reasoning, one small model.
- Runtime-conditional `<think>` guidance based on the resolved provider's reasoning config.
- `spawn_agents` agent_type enum lists hyphen + underscore spellings (66 values, ~355 tokens);
  hyphen-only would halve it but reverses a deliberate alias choice — needs data first.
- `read_files` schema (1,244 tokens) repeats the path description per selector.
