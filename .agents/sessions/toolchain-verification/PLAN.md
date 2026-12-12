# Toolchain-verified development — implementation plan

**Status:** Proposed. This plan does not authorize implementation or tool execution. The starting point is Openbuff `dc238d685` plus the existing work in progress in the checkout; the editor integration described below is not a prerequisite for the first release.

## Goal and scope

Let the model propose and explain; let the configured compiler, runtime, benchmark, or verifier decide what is supported by evidence. Implement all three groups from the design: the best bets, the observation and focused workflows, and the four rescoped explainers. These are feature tracks on one verification service, not separate agent implementations.

The user should be able to ask Openbuff to **check** an exact source version, **compare** two versions, **try and rank** multiple patches without editing the live checkout, or **inspect** a recorded run. For a proposed edit, they can see what ran, why an alternative was rejected, and what can safely be applied. The result also works in scripts and CI without a model. Production deployment, ambient process attachment, automatic tool installation, and automatic commit/push are not part of verification.

**Start with the existing repair loop, not all the adapters.** TV-05 identifies a first PR that improves the handoff from configured hooks to Base2 and `repair-editor` without adding a tool, changing permissions, or waiting for candidate isolation. The rest of the roadmap is unchanged in scope.

## Reuse existing Openbuff components

| Today | Planned reuse and boundary |
| --- | --- |
| `query_index`, the language registry, and environment/build/test discovery | Use [`sdk/src/tools/query-index.ts`](../../../sdk/src/tools/query-index.ts), [`sdk/src/services/harness-intelligence.ts`](../../../sdk/src/services/harness-intelligence.ts), and [`common/src/util/language-capability-manifest.ts`](../../../common/src/util/language-capability-manifest.ts) to find roots, toolchains, and candidate checks. Index hits are hints, not permission or evidence that a check ran. |
| Normalized diagnostics and an opt-in diagnostic delta | Build on [`sdk/src/tools/language-diagnostics.ts`](../../../sdk/src/tools/language-diagnostics.ts) and [`sdk/src/services/diagnostic-delta.ts`](../../../sdk/src/services/diagnostic-delta.ts). Reuse structured spans, fix suggestions, and completeness checks; do not treat a live delta or LSP diagnostics as verification of a staged patch. |
| Local process admission and operator-selected dynamic review | Reuse [`sdk/src/services/toolchain-execution.ts`](../../../sdk/src/services/toolchain-execution.ts), existing execution policy and native enforcement, and the model-free precedent in [`sdk/src/tools/run-dynamic-review.ts`](../../../sdk/src/tools/run-dynamic-review.ts). Literal arguments and approval are not isolation. |
| Managed worktrees and guarded edits | Reuse applicable primitives in [`sdk/src/services/worktree-allocation-authority.ts`](../../../sdk/src/services/worktree-allocation-authority.ts), [`packages/agent-runtime/src/process-edit-transaction.ts`](../../../packages/agent-runtime/src/process-edit-transaction.ts), and the SDK’s `edit_transaction` write path. Existing managed worktree allocation is Linux/commit-based; neither its approvals nor its source basis transfer to candidate verification. |
| Live targeted validation, validation receipts, and Base2 review | Preserve [`run_targeted_validation`](../../../sdk/src/tools/run-targeted-validation.ts), [the current receipt scope](../../../docs/repository-intelligence.md#procedures-and-validation), and the [Base2 gate](../../../agents/base2/base2.ts). A scratch result, imported artifact, or legacy receipt cannot grant live-checkout review or commit credit. |
| TUI tool cards, Fresh Workspaces (P0–P11), headless events, and BuffBench | Extend the [renderer registry](../../../cli/src/components/tools/registry.ts), SDK/CLI event path, and the Fresh Workspaces surfaces (**Problems**, **Changes** review threads, **Workboard** attention queue, and **Workspace Extensions**). Reuse [BuffBench’s before/after checks](../../../evals/buffbench/agent-runner.ts) for evaluation, not as the production runner. |

## Rules for every phase

1. **Verify the right bytes.** A check names its actual root, scope, tool and adapter versions, configuration, and declared inputs. For comparisons, hold everything except the declared change constant or report the result as incomparable. Never quietly replace a dirty checkout with `HEAD`. Do not use the existing hook/receipt file filters as the new input manifest: formats such as HDL, schema files, and test data need their own declared inputs.
2. **Keep outcomes and claims separate.** Execution can pass, fail, skip, be unavailable/refused, be cancelled/time out, or be inconclusive. Freshness is separate: a completed result can become stale. Evidence can be a check, proof, measurement, observation, or reconstruction. No results, a successful exit with no required tests, or an incomplete parse must not appear as a pass. A fix for an existing failure is not automatically a clean project baseline.
3. **Separate proposals, verification, and authority to apply.** The model can propose edits and interpret evidence. Only the SDK host can admit a run or issue a result usable by policy. Evidence does not grant access, approvals, edit capabilities, review, or commit. Use fresh authority in the destination to apply a selected patch, and keep the existing post-apply hooks and independent review.
4. **Make effects explicit.** Separate artifact-only reads, isolated local execution, approved external previews, live inspection, and live mutation. Use no network or provider credentials by default in isolated checks. Missing sandbox, tool, license, device, target, or permission is a reported limitation, not a cue to fall back silently. Keep raw logs, dumps, and traces private; export or send selected, redacted excerpts only under the applicable policy.

## Delivery order

| Step | Prerequisites | Increment |
| --- | --- | --- |
| TV-01 | — | Versioned contracts and adapter registry |
| TV-02 | TV-01 | Admitted execution and qualified isolation profiles |
| TV-03 | TV-01, TV-02 | Exact source snapshots and guarded candidate application |
| TV-04 | TV-01, TV-02, TV-03 | Evidence storage, comparison, scheduling, and budgets |
| TV-05 | TV-03, TV-04 for pilot wiring; first PR independent | Structured repair handoff; narrow SDK, Base2, and CLI wiring |
| TV-06 | TV-05 | Rust borrow-repair pilot |
| TV-07 | TV-05 | TypeScript public-API pilot |
| TV-08 | TV-05 | HDL first-divergence pilot |
| TV-09 | TV-06, TV-07, TV-08 | Compiler and semantic refactor expansion |
| TV-10 | TV-06, TV-07, TV-08 | Protobuf, GraphQL, and C/C++ compatibility |
| TV-11 | TV-06, TV-07, TV-08 | Runtime checking and regression gates |
| TV-12 | TV-06, TV-07, TV-08 | Repeatable performance comparisons |
| TV-13 | TV-06, TV-07, TV-08 | Behavior-preserving modernization |
| TV-14 | TV-06, TV-07, TV-08 | Formal verification |
| TV-15 | TV-06, TV-07, TV-08 | Infrastructure and build-system previews |
| TV-16 | TV-06, TV-07, TV-08 | Provenance, time travel, runtime typing, and schema drift |
| TV-17 | TV-16 | Runtime inspections, attachment, and separately approved reload |
| TV-18 | TV-09, TV-12 | Focused tools |
| TV-19 | TV-06, TV-07, TV-08 | Rescoped TS, Zig, Rust, and shell features |
| TV-20 | TV-09 through TV-19 | Full support matrix, evaluation, and rollout |

After the pilots pass, the independent tracks can ship separately. The pilots test three different result shapes so the shared design doesn’t assume every tool returns compiler diagnostics. To avoid a monolithic 40-toolchain completion trap, tracks are split into **Tier 1 (Core built-in tracks: TV-06–TV-12, TV-15, TV-19)** and **Tier 2 (Opt-in adapter packs: TV-13, TV-14, TV-16–TV-18)**, each graduating independently via the Adapter Conformance Kit in TV-01/TV-20. Passing one track does not make the others done.

## Shared foundation

### TV-01 — Define contracts and register recipes

- [ ] Define versioned `VerificationPlan`, `VerificationResult`, and `EvidenceRef` contracts in `common/`, with operation, adapter ID/version, project and targets, baseline/candidate identity, toolchain/input identity, selected checks, budgets, and result coverage. Support **composite / polyglot verification plans** (chaining an artifact/binding-generation step in Language A into a consumer check in Language B, e.g., Rust ↔ C/C++ FFI, Rust ↔ TS/WASM, Python ↔ Rust PyO3, or schema ↔ generated clients). Use a discriminated payload for diagnostics, executed cases, compatibility changes, measurements, traces, previews, and proof obligations. Permit standalone checks and artifact inspection without inventing a patch or baseline.
- [ ] Add SDK-side adapters under `sdk/src/services/verification/` plus an **Adapter Conformance Kit** (shared schema, negative-control, and isolation test harness) so Tier 1 built-ins and Tier 2 opt-in adapter packs graduate independently. Each adapter declares root/target discovery, prerequisites, a typed execution recipe where applicable, and a versioned decoder/comparator. The host resolves executable identity and arguments. An adapter or model cannot attach its own approval or execution receipt. Start with built-ins and reviewed, opt-in declarative extensions; do not load arbitrary checkout code as an adapter.

**Gate:** Schema and compatibility fixtures cover the initial result shapes, unknown versions, and missing prerequisites. A mixed-language monorepo fixture resolves two different owners and never runs a command found in an index hit. Advertise adapter *availability* separately from a registered name or language-server capability.

### TV-02 — Qualify the executor before running project code

- [ ] Extend the admitted toolchain path with host-owned `cwd`, executable and literal arguments, scoped environment, deadline, bounded output, process ownership, and confirmed tree cleanup. Report truncation and missing observations explicitly. Split install/preparation from verification. Do not inherit provider credentials or launch arbitrary model-supplied command strings.
- [ ] Add an enforced isolated check profile: pinned input tree, separate writable build/output scratch, optional **read-only shared dependency/artifact cache layer** (e.g., read-only Cargo registry/deps or copy-on-write base layer, strictly separated from mutable build scratch so multi-candidate ranking avoids cold-build timeouts), no ambient credentials or network, and resource limits the backend can actually enforce. Cover all three desktop OS confinement backends — **Linux (`bwrap` namespaces)**, **macOS (`sandbox-exec` Seatbelt)**, and **Windows (AppContainer / Job-Object)** — plus explicit **deterministic WASM sandbox** or dedicated dev-runner profiles when an adapter needs them. A required confinement profile refuses on unsupported hosts; a worktree or an SDK path policy is not a substitute.
- [ ] Separate local, external-preview, and attach admission. Previews that contact infrastructure and tools that need hardware or a license service must name the operator-approved target and extra capabilities. No automatic fallback to unrestricted host or remote execution.

**Gate:** Real child-process fixtures verify workspace ownership, environment scrubbing, output clipping visibility, timeout/cancellation and descendant cleanup. On each advertised isolation profile, harmless out-of-scope write and network canaries are blocked. Lost cleanup, missing bounds, changed executable identity, untrusted config, and missing enforcement never yield a passing receipt.

### TV-03 — Stage independent candidates and apply only a fresh winner

- [ ] Build an immutable input manifest with exact paths, modes, and bytes for an explicit commit or approved working copy. Include the relevant config, lockfiles, tests/specs, data, and declared generated inputs. Explicitly capture admitted dirty or untracked files; reject unsupported or unstable input rather than falling back to the commit. Record when a result is commit-only. Integrate versioned unsaved editor inputs when that port is available; until then opt out explicitly, never test disk bytes as if they were the buffer.
- [ ] Materialize each candidate separately from that basis. Use deterministic transaction preflight to produce an exact patch/postimage, with write scope confined to the candidate. Keep protected test expectations and verifier configuration outside the candidate’s mutation scope unless explicitly reviewed as part of a different check. Pack snapshots from supported Git checkouts first; unsupported filesystem views fail visibly. Keep baseline and candidate build scratch separate.
- [ ] Before applying, bind operator approval to the exact patch and evidence. Recheck live preimages and relevant dependency scope under the existing edit authority; get fresh destination read capabilities and use `edit_transaction`. Confirm postimages; stale, partially applied, or unconfirmed writes are not success. Do not transfer scratch permissions or patch any unselected file.

**Gate:** Candidate A and B start with identical relevant bytes; A’s edits and outputs cannot reach B or the original checkout. Cover unrelated dirt, admitted dirty/untracked inputs, stale buffer versions where supported, a changed dependency/input, and a concurrent edit to a target. A stale apply writes nothing. The winner reaches the existing post-edit gate with exactly the expected changes.

### TV-04 — Record, compare, and retain evidence

- [ ] Issue host-owned records for the exact tool run and inputs, including supplied versus observed cases, parser completeness, platform/hardware or external target scope, and artifact hashes. Keep compact summaries plus authorized lazy reads of local artifacts. Use bounded, versioned private storage, redaction, atomic publication, and retention/cleanup. External artifact imports remain observations and can never mint native-run credit.
- [ ] Implement same-scope baseline comparison, **flake/non-determinism repeat-confirmation** (re-running a winning candidate on flaky/concurrent profiles before promoting it), and eligibility filtering before ranking. Distinguish pre-existing diagnostics from a newly failed check. Use cheap checks first, with candidate, wall-clock, concurrency, process, byte, and repeat budgets; send only survivors to expensive checks. Keep benchmarks isolated from competing jobs. Reuse results only when the exact checked input closure and policy still match; do not reuse old evidence where freshness is required.

**Gate:** Restart or compaction preserves authorized summary references without replaying work. Unreadable/oversized/truncated artifacts, changed config or toolchain, changed protected inputs, missing case counts, and incomplete runs stay non-passing. A pre-existing error remains visible even when the candidate introduces none. Redacted events do not leak raw artifacts across a worktree or a session.

### TV-05 — Integrate once across SDK, Base2, TUI, and CI

**First PR — use the diagnostics we already have.** This can land before TV-01. [`run_file_change_hooks`](../../../sdk/src/tools/file-change-hooks.ts#L1680) already emits structured diagnostics, but [Base2](../../../agents/base2/base2.ts#L17269) builds its repair findings by reparsing the first 2,000 characters of failure output. Prefer the structured file, range, diagnostic code, and hook identity from a confirmed failing hook on the current snapshot. Keep the text parser as a compatibility fallback when structured diagnostics are absent, and keep raw logs available for inspection. Send the existing `repair-editor` handoff with stable finding IDs and the same scoped write rules. An edit or source-cited no-op is a response to a finding, not proof it was fixed; the parent still rechecks it. Refusal, stale inputs, or a missing tool are blockers, not source findings to hand off. No new tool or permission in this PR.

**First PR acceptance:** Extend [`agents/__tests__/base2.test.ts`](../../../agents/__tests__/base2.test.ts) and [`sdk/src/__tests__/file-change-hooks.test.ts`](../../../sdk/src/__tests__/file-change-hooks.test.ts). A producer-shaped structured-only failure reaches the right file/range in the repair brief even with clipped logs; legacy text still works. Refused, stale, or out-of-scope results cannot cause an edit, one mutation does not clear multiple findings by itself, and existing final gate outcomes are unchanged. Keep any touched serialized helper and parity tests in sync.

**Rust pilot wiring — once the minimal TV-01–04 paths work.** Base2 owns the baseline, candidate budget, checks, and result selection. Give the existing editor a proposal-only path for this workflow: return edits against the authorized source basis without calling a live write tool. Run the known Cargo recipe in scratch, show why candidates were rejected, and only offer an apply action for a fresh result that satisfies the configured checks. No new standing subagent or routine extra launch; one proposal delegation at most for this pilot.

| Agent | What changes and what it buys us |
| --- | --- |
| `file-picker` and `editor` | Keep the picker's [retrieval receipt](../../../agents/file-explorer/file-picker.ts) as a **discovery** result, even when complete. Base2 reads the actual source and uses `get_build_targets` / `get_affected_tests` on exact proposed or confirmed changed paths. For verification, prefer the resolved owning package over the editor's [path-based command suggestions](../../../agents/editor/editor.ts#L1570). A nested Rust package under `packages/` must not inherit a Bun command just because of its directory name. |
| `debugger` | Give it the failed check's source range and diagnostic or named-case identity before involving another process. Keep Cargo diagnosis source-only in the pilot; don't widen its [existing replay allowlist](../../../agents/debugger/debugger.ts#L31). Later, give it a bounded trace window (TV-08/16). Two different failures with the same exit code are not reproduction of the original symptom. |
| `test-writer` | Reuse its existing [criterion ID, path, and literal test name](../../../agents/test-writer/test-writer.ts#L59). The parent matches those to actual executed cases from a supported runner, not to test discovery or a zero process exit. A filtered-out test earns no credit. Freeze new regression-test bytes before comparing implementation candidates; the writer gains no terminal permission. |
| `code-reviewer` | Attach a compact host-produced summary to the independent review of the exact live post-apply snapshot. Show what ran and what didn't; keep candidate observations separate. [`get_change_review_bundle`](../../../sdk/src/tools/get-change-review-bundle.ts) still supplies source scope; the reviewer still needs its own reads and verdict. A passing check never overrides a blocking review. |
| `compatibility-reviewer`, `performance-specialist`, `integration-agent` | Enrich existing roles only when the relevant check exists. Compatibility (TV-07/10) names which export and consumer broke. Performance (TV-12) separates measured, comparable changes from static suspicions. Integration after TV-03/04 checks the **combined** bytes when requested; two independently passing patches don't validate their combination. No automatic specialist shell runs. |
| `basher` and `context-pruner` | Keep [Basher](../../../agents/basher.ts) for general terminal work and its current execution receipts; route approved verification recipes through the SDK instead of asking Basher to interpret the same check again. Retain an authorized result reference in host state rather than asking the [pruner](../../../agents/context-pruner.ts) to preserve raw logs or recreate evidence from prose. |

**Tools and surfaces:**

- [ ] Keep `run_file_change_hooks` as the current programmatic gate executor. Keep `run_targeted_validation` for configured hooks on the live snapshot; its `artifact_kinds` remain labels, not check selectors. `review-runtime` remains an operator command that produces observations, not a replacement gate. LSP can suggest a fix or identify a span, not certify the build.
- [ ] Propose one SDK execution entrypoint (`verify_project` for the agent path), not a tool per language. Start programmatic-only in Base2 via [`spawn-contract.ts`](../../../agents/base2/spawn-contract.ts); accept a registered recipe and host-scoped baseline/candidate references, never free-form shell. Add `read_verification_result` when a reader needs details beyond the compact summary: bounded, authorized diagnostics, executed tests, comparison details, or a trace window. A result ID alone grants no access. Don't add either tool to every child's roster or widen PLAN or untrusted project execution.
- [ ] Use the same model-free service for a minimal `openbuff verify --json` result and a `/verify` comparison view, and project verified diagnostics/status into the existing Fresh Workspaces **Problems** panel, **Changes** review threads, and **Workboard** attention queue. Opening the view is read-only; applying a candidate is a separate, approved action. Keep checks advisory by default. If a project later opts into requiring an adapter check, use fresh evidence on the live scope **in addition to** existing hooks and independent review; don't change `openbuff run --require-gate` semantics.

**Gate:** Exercise the same Rust result through the SDK, compiled/headless CLI, and TUI; viewing a result launches nothing. Assert no new shell/edit privileges for children and no duplicate check on the same basis just to hand evidence to a reader. Stale or imported results cannot enable apply; a fresh scratch result can inform candidate selection but cannot authorize an edit or supply live gate credit. For the focused comparison against today's repair loop, track actionable locations delivered to `repair-editor`, repeated check launches, repair spawns, and raw log bytes sent to the model. Count the required fresh post-apply check separately, not as a duplicate.

## Three end-to-end pilots

### TV-06 — Rust borrow repair

- [ ] Limit the pilot to one resolved Cargo package/target/feature configuration, one qualified host profile, and at most three distinct candidate patches. Parse `cargo check` JSON into linked spans and suggestions. Try alternatives such as narrowing a borrow, reordering work, or cloning. Run selected tests on survivors with a supported runner report; without observed cases, report compile-only evidence and leave any required test check unsatisfied. Rank eligible patches by required checks and then reviewable change size or trade-offs.

**Gate:** A fixed fixture has a baseline borrow diagnostic, a proposal that doesn’t compile, a proposal that compiles but fails a test, and a passing winner. Show each reason, keep the checkout unchanged until apply, and record named tests. Missing Cargo, changed features, or incomplete output makes the result ineligible. Full borrow explanations are TV-19, not a prerequisite for this pilot.

### TV-07 — TypeScript public API compatibility

- [ ] Build baseline and candidate declarations for the same package export scope. Normalize API Extractor reports and compile the same old consumer fixtures against both, with pinned compiler/package settings. Report what broke for named consumers; make semver advice follow configured project policy, not diff size.

**Gate:** Test no-op and compatible addition, a removed or narrowed type used by a consumer, and failed extraction/consumer setup. Include the packed SDK as an early real package/consumer case, borrowing setup patterns from `sdk/scripts/verify-installed.ts`. Do not claim universal consumer compatibility.

### TV-08 — HDL first-divergence debugging

- [ ] Import or generate bounded VCD artifacts from a controlled Verilator/Icarus fixture. Define clock, reset, selected signals, timebase, and unknown-value policy before comparing. Report the first differing cycle and signal with a source or waveform link when available. Build the shared artifact-reading UI path here.

**Gate:** A no-op waveform matches, a planted logic change identifies the exact expected cycle, and incompatible alignment, missing signal, or truncated capture is inconclusive. Opening the recording runs no code and is not formal proof.

**Pilot exit gate (before starting TV-09 through TV-16 or TV-19):** Each pilot must demonstrate a stable no-op, an expected rejection or finding, and an incomplete attempt that cannot pass. Compare the model-free/headless and TUI results, exercise enforced cleanup on the supported profile, and require the stale-apply control for patch workflows. TV-20 repeats this standard across the expanded support matrix.

## Best-bet feature tracks

### TV-09 — Expand compiler-guided repair and semantic refactors

- [ ] Add Swift 6 isolation/`Sendable` migration by module; normalize Roslyn rename and extraction changes into guarded candidate diffs and validate with the project build and tests. Add GHC typed-hole fits verified as actual expressions (not deferred errors). Add OCaml, Elm, and Gleam exhaustiveness repairs under a check configuration that treats uncovered cases as failures.

**Gate:** For each language, a known compiler failure yields a scoped proposal, an invalid shortcut is rejected, and the winning proposal builds and passes configured tests. Cross-module edits and omitted generated/dependent inputs are tested explicitly. A clean editor buffer is not compiler evidence.

### TV-10 — Extend compatibility guards

- [ ] Add Buf baseline comparisons with explicit Protobuf compatibility mode; **OpenAPI 3.x / JSON Schema** breaking-change and consumer/example checks (`oasdiff`); GraphQL schema and known-operation checks; **WebAssembly WIT** component-model interface compatibility (`wasm-tools` / `wit-bindgen`); and `abidiff` for C/C++ binaries with comparable architecture, build settings, symbol/type data, and public scope. Reuse TV-07’s two-revision runner and report.

**Gate:** Per adapter, unchanged and compatible changes pass; a removed wire/API contract, invalidated operation, or known ABI break is reported. Missing config, incomplete operation corpus, missing binary metadata, and mismatched targets are disclosed or inconclusive, never broad compatibility claims.

### TV-11 — Add runtime-checked repair and regression gates

- [ ] Add distinct ASan/UBSan/TSan C/C++ build profiles, Miri for Rust, Go race checks, **Elixir/Erlang (BEAM) `Dialyzer` + `Concuerror` actor-interleaving and supervision-tree fault checks**, and CUDA Compute Sanitizer. Use configured build metadata and existing local test workloads; map reported findings back to the candidate and rerun that scope (with repeat-confirmation for non-deterministic race/concurrency suites). Tie any Rust `SAFETY` explanation to the actual invariant and evidence, not to Miri alone.
- [ ] Add Rust feature-matrix checks with `cargo hack`; report tested configurations and distinguish a small failing set from a proven minimum. Add PIT mutation comparisons on a fixed code/mutant scope, with independently observed non-skipped cases, showing which new tests killed previously surviving mutants.

**Gate:** Each instrumentation profile records and then clears a seeded development-test finding under the same profile; zero executed tests is not a pass. Feature fixtures include failures that are not monotone across feature sets. Removing or changing the mutation target cannot earn test credit. Instrumentation is evidence for exercised code, not a global race or undefined-behavior guarantee.

### TV-12 — Add a measurement harness and optimization adapters

- [ ] Define metric, workload, output-equivalence check, hardware/runtime, warm-up/repetitions, comparison threshold, and uncertainty before a run. Use paired repetitions and report sample counts/dispersion. Do not promote a patch based only on an escape-analysis note, changed plan, or single favorable sample.
- [ ] Deliver Go escape explanations plus `benchstat` allocations, GPU throughput and profiler-counter comparison, Julia JET/type and allocation comparison, Rails N+1 query counts, SQL plan and timing comparisons on a selected test dataset, Haskell heap/retainer measurements, and Flutter frame-time comparisons. SQL analysis that executes a query requires an approved test database and separate effect policy.

**Gate:** Each profile has a known improvement, no-change/noise control, and wrong-output control. Input, output, tool version, or hardware mismatch invalidates the comparison. For profiler-only observations, show the finding without claiming a speedup.

### TV-13 — Capture behavior before modernization

- [ ] Capture approved inputs and outputs with reproducible identities and replay them on both versions. Support COBOL byte/packed-decimal and rounding checks, Fortran numerical comparisons with controlled compiler flags and tolerance, MATLAB/Octave comparison with explicit tolerances and toolbox availability, and array-language shape and tacit-to-explicit rewrites with seeded input cases.

**Gate:** Deliberate changes in decimal rounding, numerical output, or array shape fail the intended comparator; a preserved corpus passes. Missing inputs are visible, and a matching replay is not universal program equivalence.

### TV-14 — Check formal properties

- [ ] Add profiles for SPARK/GNATprove, Lean and Coq kernels, Dafny, Move Prover, **Solidity/EVM stateful invariant fuzzing and symbolic execution (`forge` invariants, Halmos, Slither)**, SymbiYosys, and Kani. Record exact properties, assumptions, proof environment, and bounds. Protect the property and proof policy from silent weakening; present counterexample traces or unproved obligations, reusing TV-08’s viewer where applicable. A proof result requires the configured tool’s observed success, not comments or model reasoning.

**Gate:** Each profile covers an accepted proof, a failing property, and timeout/unknown or unsupported execution. Include a weakened/vacuous property or admitted-proof control where applicable. Bounded results name their bounds; changing a spec begins a new verification basis rather than fixing the previous proof.

### TV-15 — Preview infrastructure and build-system changes

- [ ] Normalize Terraform plan JSON with replacements/deletions and selected workspace/state identity. For Kubernetes, compare rendered resources and validate them offline or against an explicitly selected server dry-run. Add **SQL / database migration lock-safety and zero-downtime verification** (Postgres/SQLite ephemeral schema snapshots detecting `ACCESS EXCLUSIVE` locks, non-concurrent index builds, and irreversible drops). Do not apply. Redact plan/state/resource values before they reach summaries.
- [ ] Use Bazel action/dependency information and Make dependency data to find suspect edges; confirm changes with a clean, isolated rebuild under a declared cache policy. Report a missing dependency as observed only when the configured experiment establishes it.

**Gate:** Known destructive plan changes and Kubernetes admission problems show the correct target and reason, with no deploy path. Unavailable credentials/admission stay unknown. A clean build exposes a planted missing dependency that a warm build hides; incomplete graph evidence alone is not a pass.

## Worth building with a different promise

### TV-16 — Explain provenance, recorded execution, types, and payload drift

- [ ] Deliver Datalog derivation trees, Racket macro expansion and contract blame, Scala resolution traces, and Ruby method origins. Share the artifact/source-link reader from TV-08. For Python time travel, instrument only selected executions and watched state, recording frames, event order, and capture gaps. Read backwards over the recording without executing the program again or claiming an unrecorded value was known.
- [ ] For Python runtime-informed typing, collect argument/return types in selected tests with `sys.monitoring` where supported and scoped frame-aware instrumentation as needed. Propose annotations and use configured mypy or Pyright plus tests. Add **Python ML/scientific symbolic tensor shape, dtype, and device-placement verification** (`jaxtyping` / `beartype` / `torch.export` symbolic shape tracing) to catch broadcasting and device mismatches before GPU runs. For TypeScript/Zod drift, check approved, scrubbed samples against the selected schema and emit exact mismatch locations and counts; sample evidence stays distinct from a contract.

**Gate:** Known facts/macro steps/implicit choices and method locations link to the actual evidence; missing trace information is labeled. A Python recording identifies the expected assignment to `None` and refuses an answer outside its horizon. Test held-out input types and invalid annotations; empty payload samples and missing schema execution cannot appear as no drift.

### TV-17 — Inspect runtime state, then add separately authorized live features

- [ ] Ship import-first readers for JVM heap retention paths, .NET blocked-thread chains, Kotlin coroutine dumps, BEAM traces, and captured REPL observations. Surface retention paths, stack frames, suspensions, or evaluation results only to the extent provided by the artifact. Source locations can be unknown.
- [ ] Add explicitly selected, owned development-process sessions for JVM/.NET/Kotlin/BEAM and working REPLs, with bounded read-only-by-default inspection, cancel/detach, target-instance identity, and visibility into attach effects such as pauses. Inspection grants no restart, debugger writes, evaluation, or code reload rights. Add opt-in development-only hot reload or REPL evaluation as a separate action with an exact preview and fresh approval; classify restart-required changes rather than restarting implicitly.

**Gate:** Import works without attach privileges. A replaced target or missing consent refuses; capture/cancel does not leak another process’s data or leave an owned probe running. Demonstrate supported and restart-required changes in a disposable live development session. Reading an old recording never contacts the process or replays an evaluation.

### TV-18 — Ship focused tools on the same service

- [ ] **PHPStan/Psalm ratchet:** track a pinned level and baseline, propose fixes, and fail on new errors rather than silently raising suppressions. **Import cycles:** add directed, import-only edges in `packages/indexer/`; report unresolved/dynamic coverage, compute cycle groups, then verify the candidate with build/tests. **Go interface extraction:** compute required operations with `go/types`, emit a consumer-side proposal, and compile/test it.
- [ ] **Shader portability:** compile each requested target and use known render/output fixtures where semantics matter. **Docker:** compare BuildKit layers, cold/warm cache, and size across the same context without pushing an image. **LaTeX:** map compiler log warnings to source, rerender the candidate under a bounded profile, and compare page/reference outcomes rather than certifying layout quality from a successful exit.

**Gate:** Cover PHP level regression, a known directed cycle with unresolved cases, Go pointer/value receiver and generic cases, a shader target mismatch, a controlled Docker cache/size change, and a fixed LaTeX reference/layout warning. Skip unsupported targets visibly. Every patch uses the same snapshot/apply path.

## Rescoped features — build the useful, supportable version

### TV-19 — Observe checkpoints and effects without claiming hidden state

- [ ] **TypeScript type stepper:** use the Compiler API on a version-pinned program to show actual types at named checkpoints; use controlled conditional/mapped-type probes for reconstruction. Distinguish observed compiler output from reconstructed steps; don’t invent an exact internal instantiation trace.
- [ ] **Zig `comptime` explorer:** instrument a separate scratch compile with targeted `@compileLog` probes. Show observed values/types at that point. A deliberate logging diagnostic is not a candidate build result; compile the uninstrumented candidate independently.
- [ ] **Rust borrow explanation:** start from actual compiler spans, labels, and suggestions. Import optional version-pinned NLL/Polonius facts when the selected toolchain can supply them; label any derived explanation. Unsupported facts don’t block ordinary borrow repair, and facts aren’t a substitute for compiling the actual patch.
- [ ] **Shell side-effect observation:** run only an explicitly selected local script under real filesystem/network containment with scratch storage, then capture bounded tracing evidence of the run. Show observed and blocked effects separately and label uncaptured areas. No permissive fallback, no replay on the live system, and no prediction of all possible future side effects.

**Gate:** Known examples distinguish direct observations from inferred steps and decline unsupported requests. Zig cannot mark a logging-only run as a successful build. Rust remains useful on stable without optional facts. The shell fixture records allowed scratch effects and blocked outside effects on an enforced host; missing containment refuses the run.

## Acceptance and rollout

### TV-20 — Qualify every supported profile and measure the change

- [ ] For each recipe, publish a support row with tool/adapter version, OS/runtime and hardware requirements, effect class, isolation and input coverage, claim supported, and known limitations. Use parser golden fixtures and real tool fixtures for every claimed support profile. Positive, seeded-negative, and missing/incomplete controls are mandatory; a skipped or simulated profile is not a tested native profile. Stage tool/license/device-dependent checks on explicitly configured development or CI hosts.
- [ ] Extend source and packed-consumer validation. Use unit/contract tests in `common/` and `sdk/`, process and snapshot integration tests, Base2’s offline lifecycle fixture, mounted/terminal CLI flows, and SDK packed-consumer checks. Exercise changed tools/config, stale apply, missing data, exact case accounting, interruption, cleanup failure, truncation, and redaction in the full path. Run affected package tests and typechecks, then the existing CI-local gate from `docs/development.md` and documented acceptance lanes in `docs/testing.md`. Keep new wire fields versioned/additive.
- [ ] Evaluate a held-out set in BuffBench against the current hook-and-repair flow with the same model, source basis, fixtures, and repeated inputs. Track scoped correctness, false passes on negative controls (target: zero), candidate/apply success, retries, check time, and model cost. For measurements report uncertainty; missing runs don’t count as improved. Don’t require every adapter to run in default CI; require a real acceptance receipt for each one we claim to support.
- [ ] Roll out check-only first, then candidate preview/approved apply, then opt-in required checks. Enable live observation/reload profiles independently and last on each qualified host. Keep the feature flag reversible per profile; turning it off leaves existing hooks, review, and legacy commands intact and leaves retained evidence viewable as historical data.

**Completion:** Core release completion requires the shared foundation (TV-01–TV-05), all three pilots (TV-06–TV-08), and all **Tier 1** tracks to have an implemented route, a real supported-profile acceptance result via the Adapter Conformance Kit, and an honest user-visible failure or unavailable state. **Tier 2** opt-in adapter packs graduate independently on the same conformance standard without blocking core release. Missing toolchains, platforms, measurement baselines, security boundaries, or execution evidence are blockers for the affected support claim—not passes.
