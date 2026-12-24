# Toolchain-verified development — implementation plan

**Delivery requirements; implementation and acceptance are separate.** Originally proposed against `dc238d685`; the reconciliation below inspects `be96586e3` plus the existing dirty working tree. The original requirements and acceptance boxes remain binding and open unless their complete acceptance is demonstrated. This document itself grants no execution, installation or write authority.

## Reconciled baseline and completion rules

### Meaning of status

Track **target-language support** separately from **language-owned Openbuff implementation**. A TypeScript adapter may legitimately support a target compiler, but does not implement the promised Datalog rules, TLA+ model, Lean proof or native runtime. Embedded source counts as authored language material; filename extensions alone do not establish or disprove ownership.

Use these maturity levels per profile, host and revision: **planned**, **scaffolding**, **working integration**, **accepted capability**, **shipped**. Working integration means actual executable wiring exists, not that every acceptance control passed. Accepted capability requires the declared positive, planted-negative, unavailable and incomplete controls through the intended path. Shipped additionally requires the packaged/user-facing path and rollback evidence. A family inherits neither status nor platform coverage from one member.

For every support row record: (1) new user task, (2) semantic/measured advantage over an ordinary TS/Rust implementation, (3) agent decision changed, and (4) independent oracle. Also record implementation language, external engine, actual execution backend, scope, source/tool/input identities, acceptance evidence and limitations. The existing `common/src/util/verification-support-matrix.ts` is a **partial four-pilot description**, not the complete inventory or a qualification receipt; its current four descriptive fields do not yet answer all four language-selection questions above. Temporary directories, offline flags, empty `PATH`, version probes, content hashes and caller-supplied success booleans are not confinement, actual-consumption observation or host acceptance authority.

**No completion by scaffolding.** Schemas, descriptors, output parsers, fabricated results, callback simulations and generated test text cannot independently close a feature. Record a version/help probe as discovery only. Unsupported requested engines must remain explicitly incomplete/unavailable rather than executing a TS substitute under a native engine name. Metadata lint is not a benchmark. A skipped required test, empty suite or unobserved required unit blocks the selected qualification lane. Keep partial work rather than deleting it or silently reducing the original scope.

### Inspection scope and evidence limits

This is bounded source inspection of `common/` verification contracts/registries, `sdk/` verification/hooks, `agents/` Base2, the `cli/` verification command/projections, `scripts/` qualification entrypoints, `rust/` native/Wasm components, `test/fixtures/polyglot/` and relevant evaluation paths. Native `query_index`/audit-attestation tools were not exposed in this editing session. This is **not a whole-repository audit, complete eight-domain coverage attestation, packed release receipt or cross-platform qualification**. Other repository features, generated bundles and third-party tool internals are out of scope. Existing uncommitted work is included as inspected work, not attributed as delivered by this reconciliation.

### Implementation inventory

Paths in this table are evidence of implementation, not full-row acceptance. `V/` means `sdk/src/services/verification/`, `P/` means its `pilots/` subdirectory. No entire TV row is promoted to accepted or shipped by this inventory.

| Row | Current maturity / implementation evidence | Acceptance still missing |
| --- | --- | --- |
| TV-05a | Working handoff in `agents/base2/base2.ts`, `agents/base2/gate-repair.ts` and `sdk/src/tools/file-change-hooks.ts`. Nested-root identity rechecked, sibling findings preserved, and real Cargo workspace-member diagnostics resolved from the verified workspace. Real inferred Bun and npm `tsc` runs resolved relative errors to observed changed files. The packed and clean-installed Linux x64 SDK each passed 24/24 lifecycle cases. | This is bounded owner discovery, not permission to trust arbitrary relative paths. Ambiguous, stale or unconfirmed paths must remain display-only. The host-only result does not qualify a five-target release. |
| TV-01 | Working partial contracts, discovery and composite graph: `common/src/types/toolchain-verification.ts`, `common/src/util/verification-targets.ts`, `V/adapter-registry.ts`, `V/composite-executor.ts` | Exhaustive profile fixtures, old/new consumers, complete conformance/isolation kit and all actual-consumption handoffs. |
| TV-21 | Working canonical reducer and compiler eligibility: `common/src/util/evidence-reducer.ts`, `V/candidate-claim.ts`. Lean 4.37.1 checked the five-input eligibility model with no axioms, including negative controls for a dropped freshness check and a policy that always refuses. | Canonical decisions across persistence/ranking/scheduling/clients and cross-language parity with the production reducer. The proof is about the model, not the whole reducer. |
| TV-02 | Working native Linux path: `V/qualified-native.ts`, `rust/crates/openbuff-native/src/exec/`; real Wasmtime implementation in `rust/crates/openbuff-verification-wasm/` | macOS qualification, Windows backend, enforceable aggregate memory bounds, full extension ABI, external-preview/attach controls. Current Linux observations do not certify other hosts or unexecuted Wasm fixtures. |
| TV-03 | Working snapshot/publication components: `V/candidate-staging.ts`, `V/candidate-publication.ts`; real Linux writer tests executed | Complete directory-membership/absence/glob closure, mode preservation, full interference/recovery/revocation matrix and fresh live checks/review. |
| TV-04 | Working components: `V/sqlite-evidence-store.ts`, `V/verification-scheduler.ts`, `V/two-revision-runner.ts`; dependency-ready scheduling, captured policy, cooperative deadlines, strict revision binding and repeat-cap controls tested | Unify legacy JSON/SQLite paths; actor/purpose authorization, qualified receipt-based resume/reuse, actual process-scope enforcement, production decision propagation and requested repeat-confirmation joins remain open. |
| TV-05b | Partial SDK helpers and production CLI discover/inspect: `V/verification-service.ts`, `V/patch-proposal.ts`, `cli/src/commands/verify-command.ts` | Host spawn/dispatch-enforced proposal profile, complete check/compare/investigate entrypoints and packed/headless/TUI parity. |
| TV-22 | Working bounded engine and opt-in Base2/Rust repair route: `V/investigation-engine.ts`, `V/rust-vertical-slice.ts`, `V/base2-repair.ts`. Base2 repair now derives a stable private investigation key from its admitted session/worktree/project/findings; interrupted snapshots can resume only against an identical basis and budget. Resume reruns the baseline, preserves consumed reservations and invalidates historical passes. The focused engine suite passes 13/13; real qualified Rust vertical-slice cases pass 4/4 after the production-route wiring. | Crash recovery at every host-effect boundary, full real editor delegation/cost accounting and complete proposal-to-live-review acceptance remain open. |
| TV-23 | Partial bridge: `V/intelligence-learning-bridge.ts` plus the real Rust pilot learning/outbox path. Selectors now require current indexed and observed hashes; local relation lookups require matching generation, policy and dependency hashes; memory recall requires promoted live-receipt-backed lessons and observed dependency closure. | Authoritative production index/memory bindings, non-heuristic relation provenance, CLI/SDK A→B learning and full production invalidation/no-refresh-loop acceptance remain open. |
| TV-33a | Planned evaluation; `scripts/verify-bench.ts` currently metadata lint only | Preserve a genuine pre-TV-05a baseline, frozen task splits/oracles/thresholds and actual paired trials. Do not label current HEAD as the old baseline. |
| TV-20a | Partial scripts/support descriptions and migration tests | Complete per-profile inventory/qualification manifests, real engine/native/packed matrices, retained exact-build receipts and runtime-absent/rollback controls. |
| TV-06 | Working standalone Cargo runner and real embedded Rust fixtures: `P/rust-borrow-runner.ts`; separate build outputs/Cargo homes per revision and named suite/count reconciliation tested | Qualified execution path, one actual editor delegation, full linked diagnostics/suggestions and live-review/learning join. Current engine meters proposal rounds, not real editor delegations. |
| TV-07 | Working TS Compiler API/consumer checks: `P/ts-api-runner.ts` | Actual declaration build/API Extractor reports, complete byte/config identity and a real packed SDK consumer rather than a substitute declaration fixture. |
| TV-08 | Working imported VCD comparator: `P/hdl-vcd-runner.ts` | Actual HDL source/simulator-generated captures with planted RTL failure and waveform/product joins. A simulator version probe is not simulation. |
| TV-08B | Working limited Python→Rust→JS and C→Python fixtures: `P/polyglot-contract-runner.ts`, `test/fixtures/polyglot/` | Independent graph discovery, separate frozen revisions, actual TS compile/consumer, complete generator/schema semantics, observed reads and enforced consumer confinement. |
| TV-20b | Release-assessment helper: `V/core-release-gate.ts` | All foundation/pilot/learning/parity receipts from actual host-bound runs. Supplied booleans and integrity hashes alone cannot establish release readiness. |
| TV-05c | Projection helper in `V/verification-service.ts`; required product integration unestablished | Actual Problems/Changes/Workboard/Extensions wiring, versioned buffers and mounted/packaged reconnect/navigation acceptance. |
| TV-32 | Working witness reduction/callback replay; test-text scaffolding: `V/witness-regression.ts` | Emitted tests must execute the actual SUT. Current metadata assertions and callback-reported names do not establish emitted-test red→green→red acceptance. |
| TV-24 | Working custom TS stateful search: `V/property-search.ts`; native selectors now stop without executing TS callbacks | Actual fast-check/Hypothesis/proptest adapters and real editor integration; native labels are not implementations. |
| TV-25 | Working TS transition-system model plus authored TLA+ model and actual TLC exploration with safe and planted stale-generation counterexample controls | Protocol instrumentation, fairness/trace/replay controls and replay of a real violating schedule remain open. |
| TV-26 | Working TS callback interleaving model: `V/concurrency-scheduler.ts`; native selectors now stop without substitution, empty/unreachable exploration cannot pass | Real Loom/synctest/Concuerror/Elixir execution and ordinary-implementation barrier replay. |
| TV-27 | Working supplied-event comparison: `V/differential-timeline.ts`; nonempty/identity preflight, bounded typed values and gap-aware conclusions tested | Real capture adapters, language joins and shared divergence viewer; caller-supplied recordings are not independent capture authority. |
| TV-28 | Working fixed TS graph predicates plus authored Alloy model; actual Alloy 6 assertion check and planted unapproved-protected-touch witness pass | Independently validate concrete witnesses against a frozen production graph. |
| TV-29 | Working authored `.dl` rules + Rust indexed incremental engine (`rust/crates/openbuff-datalog/rules/impact_v1.dl`, `rust/crates/openbuff-datalog/src/{lib,main}.rs`) with batch-oracle parity and real Soufflé 2.5 differential integration. `sdk/src/tools/query-index-datalog.ts` is wired as a bounded same-generation discovery expansion when the host opts in. | Host-authenticated projection of authoritative rule facts/derivations into SDK and Base2, explanations/provenance, complete delta-control matrix and scale/memory benchmarks remain open. |
| TV-09 | Working GHC typecheck runner; other profiles are decoders: `P/compiler-guided-adapters.ts` | Actual Swift/Roslyn/OCaml/Elm/Gleam runs/refactors/tests; protected GHC configuration, fit ranking and runtime tests. |
| TV-10 | Partial simplified TS compatibility predicates: `P/compatibility-guards.ts` | Real Buf/oasdiff/abidiff/wasm-tools/wit-bindgen and dialect-aware schema/operation validation. |
| TV-11 | Working C ASan/UBSan and Go race fixtures: `P/runtime-sanitizers.ts` | Separate profiles, C/C++ TSan, Miri, CUDA, cargo-hack, PIT, Dialyzer, supervision and repeat-level executed-case coverage. |
| TV-12 | Working Go benchmem and SQLite measurements: `V/measurement-harness.ts` | Paired/interleaved timing, actual output equivalence, benchstat and Julia/GPU/Rails/Haskell/Flutter profiles, held-out confirmation. |
| TV-13 | Planned profiles; generic timeline helper is adjacent only | COBOL/Fortran/MATLAB/Octave/APL/J capture/replay and cross-language semantic controls. |
| TV-14 | Real TLC, Alloy 6, Coq/Rocq, Z3 and Lean 4.37.1 run against authored models. The Lean kernel/axiom audit and planted-negative controls passed without skips. | Production reducer parity, remaining verifier obligations and bounded/symbolic/static profiles. |
| TV-15 | Planned requested profiles; SQLite query timing is adjacent only | Terraform/Kubernetes, Bazel/Make and PostgreSQL/SQLite migration/recovery/workload experiments. |
| TV-16 | Planned native recording/typing/provenance profiles | Real Python recordings/types/tensors, Racket/Scala/Ruby readers, Zod sample execution and Datalog/timeline joins. |
| TV-17 | Planned runtime readers and authorized live sessions | Actual artifact parsing, target-bound attach/detach/reload and separate mutation approvals. |
| TV-18 | Planned focused profiles | PHP ratchet, authoritative cycles, go/types, shader, BuildKit and LaTeX runs/controls. |
| TV-19 | Partial adjacent TS type checker/Cargo diagnostic primitives | Named type checkpoints, Zig compileLog/clean compile, Rust fact explanations and contained shell tracing. |
| TV-30 | Working Kotlin/Java source/binary fixture runner: `P/jvm-binary-compat-runner.ts` | Loaded-class origins/descriptors, shadowing/runtime controls, Java widening and complete consumer/tool/config identity. |
| TV-31 | Planned Godot refactor profile | Actual GDScript/scenes/resources, SceneState/headless engine, callback and inherited-reference acceptance. |
| TV-33b | Planned end-to-end demonstration | Actual TLC→implementation replay→repair→measurement→live review→second-session learning; callback simulations do not satisfy it. |
| TV-20c | Open final program gate | Every named profile, ownership component, host, required join, pack, rollback and final acceptance inventory. |

### Language-owned implementation baseline

| Owner | Actual authored/executed material found | Not established by that material |
| --- | --- | --- |
| TypeScript | Host contracts, compiler API, workflow/helpers and command surfaces | Completion of native language-owned components or production joins merely from exports. |
| Rust | Native supervision/confinement/transactions, Wasmtime runner and Rust target fixtures | Qualified macOS/Windows execution, complete Wasm ABI or measured hot-scheduler ownership. |
| Python | Real producer/unittest and ctypes consumer fixtures under `test/fixtures/polyglot/` | Openbuff-owned Hypothesis/scientific/offline evaluation/training implementation. |
| TLA+ / PlusCal | Authored `formal/tla/CandidatePublication.tla`; real TLC safe-state exploration and planted stale-generation counterexample pass | Protocol instrumentation and replay mapping to a real implementation schedule. |
| Alloy | Authored `formal/alloy/VerificationBoundary.als`; Alloy 6 assertion check and planted forbidden-touch witness pass | Independent validation against a frozen production graph and complete structural profiles. |
| Datalog | Authored versioned `.dl` rules (`rust/crates/openbuff-datalog/rules/impact_v1.dl`), compiled Rust incremental evaluator, batch-oracle parity and real Soufflé 2.5 differential integration; TS helper remains separate | Authoritative production index/Base2 integration and scale/memory benchmarks. |
| Lean | `formal/lean/EvidenceEligibility.lean` checked by Lean 4.37.1. `eligible_implies_all_preconditions` has no axiom dependencies. `formal-lean` passed 2/2, including rejection of an injected axiom and two faulty policies. | Cross-language parity with the full TS decision policy is not established. |
| SQL | Real embedded SQLite DDL, transactions and ancestry queries in `V/sqlite-evidence-store.ts` | Unified evidence persistence, crash/migration/expiry acceptance across all clients. |
| WebAssembly | Real Rust guest sources, `.wasm` fixtures and Rust Wasmtime engine | Current-session execution of skipped fixtures or full decoder/comparator extension acceptance. |

Other real target-language material includes embedded Haskell, Go, Kotlin/Java and C fixtures. The HDL fixtures are VCD data, not Verilog/SystemVerilog source. The current generated “TS client” in the polyglot fixture is `.mjs`; do not inventory it as TypeScript compilation. These findings are scoped to inspected paths, not a repository-wide absence proof.

### Next milestones and non-negotiable gates

1. **Truthful status and qualification first.** Maintain this inventory as code changes; prevent native-name substitution, ignored stderr skips, empty-suite credit, false host labels and metadata-only benchmark passes. Preserve partial implementations but label their actual backend and conclusion.
2. **Close TV-05a before widening the repair surface.** Bind nested validation-root identity through parent admission, add trusted relative diagnostic origins only when the host/parser can establish them, and exercise real producer-shaped structured/no-op/stale-root cases. Unknown origins stay display-only. Retain canonical/serialized parity and exact rerun counts.
3. **One qualified Rust vertical slice.** Join TV-01/21/02/03/04/05b/22 for one package/failure class and qualified host: real failure → protected proposals → isolated independent checks → canonical decision → fresh approval → guarded application → independent live checks/review. Keep incomplete foundation requirements open; this milestone is not TV-20b.
4. **One genuine language-owned reasoning slice.** After TV-23/32 prerequisites, implement TV-29 with actual Datalog rules, Rust indexed deltas and Soufflé/hand-labeled controls. Show a real planner decision changed by those derivations. Do not substitute another TS traversal as the independent language engine. Other ownership promises remain required rather than silently deferred.
5. **Qualify the remaining pilots and expand independently.** Complete TV-07/08/08B with their real producers/consumers and TV-20a controls; only then consider TV-20b. Deliver each later native/formal/specialist profile against its original acceptance and connect every required join before TV-20c.

### Executed local checks for this reconciliation

These are reproducible local observations, **not retained release receipts**. Logs are temporary session files under `/tmp/openbuff-toolchain-*.log`; they are not portable qualification artifacts. Subsequent edits require the affected tests to run again.

- `bun --no-env-file --no-install test --isolate ./sdk/src/__tests__/file-change-hooks.test.ts ./agents/__tests__/base2.test.ts`: initial baseline **434 pass, 0 fail**.
- `bun --no-env-file --no-install test --isolate ./common/src/types/__tests__/toolchain-verification.test.ts ./common/src/util/__tests__/verification-targets.test.ts ./sdk/src/services/verification/__tests__/ ./sdk/src/services/verification/pilots/__tests__/`: initial baseline **199 pass, 15 skip, 0 fail**. Skipped cells include qualified native/Wasm execution, publication/service/composite lanes and explicitly configured compiled artifact fixtures; they are not credited by this run.
- `cargo test --manifest-path rust/Cargo.toml -p openbuff-native --lib --locked --offline`: **65 pass, 0 fail** on this Linux host.
- After `cargo build --manifest-path rust/Cargo.toml -p openbuff-native --locked --offline`, select `OPENBUFF_TEST_QUALIFIED_NATIVE=1`, `OPENBUFF_TEST_QUALIFIED_NATIVE_ARTIFACT="$PWD/rust/target/debug/openbuff-native"` and `OPENBUFF_TEST_AUTHORITY_BINARY="$PWD/rust/target/debug/openbuff-native"`, then run the qualified-native, candidate-publication and verification-service test files: **10 pass, 0 fail**, no skips. This supplies selected Linux controls previously skipped in the baseline, not Wasm or other-OS credit.
- `bun --no-env-file --no-install test --isolate scripts/__tests__/verification-runner.test.ts`: **18 pass, 0 fail** for strict arguments, stderr skip/failure/empty-suite handling and honest metadata-only benchmark output. `verify:bench` must remain nonzero/unavailable until actual trials exist.
- Final hook/Base2/canonical-and-serialized helper regression run (`file-change-hooks.test.ts`, `base2.test.ts`, `gate-repair-parity.test.ts`, `gate-repair.test.ts`): **469 pass, 0 fail**. Includes missing/malformed nested-root identity, byte-identical directory replacement, symlink refusal and unchanged-root authorization after debugger yield. This is generator/producer coverage, not packed-agent acceptance.
- Property/concurrency/runner correction tests: **41 pass, 0 fail** after independent review. The initial native-selector/empty-schedule regressions were observed failing before the implementation fix; native engines now stop without callback execution, invalid finite budgets cannot yield success, empty exact replay is rejected, and completing exactly the schedule budget is not falsely truncated.
- Corrected `scripts/verify-conformance.ts --json`: **61 local tests across 16 files**, zero skips/failures. Corrected `scripts/verify-integration.ts --json`: **33 local tests across 10 files**, zero skips/failures. Both explicitly disclaim release/roadmap qualification; some selected files still test helpers/decoders rather than native engines.
- Final broad verification suite before the last two schedule edge-case fixes: **216 pass, 15 skip, 0 fail** across 46 files; the two final cases are covered by the correction run above. The same configured-native/Wasm/compiled fixture skips remain explicit.
- Agents, SDK and scripts package TypeScript checks passed after the bounded corrections; broader package/release gates remain separate.

### Continuation: bounded implementation progress

- **Trusted relative Cargo origins.** Host-only recipe identity and admitted offline metadata establish a deliberately narrow single-package source base. Only compile-only clippy machine stdout is eligible for new relative provenance; generic configured shell output, cloned/serialized hook lookalikes, ambiguous workspaces, runtime test output and stderr stay display-only for this new basis. A native Cargo/clippy result has been serialized through the common schema into the real Base2 generator and delivered as a scoped repair handoff. The security review's real runtime-output forgery and a matching stderr forgery now have negative controls; neither receives `host-cargo-json`. Existing absolute-path behavior is unchanged and is not a new compiler-origin guarantee. This remains bounded changed-source inference rather than complete package/workspace discovery or packaged-agent acceptance.
- **No-op persistence.** A completed, source-cited no-op still produces no rerun and no gate credit. Base2 retains bounded parent-confirmed ID/path/range/source-version/snapshot citations across JSON serialization. Child assertions do not clear them; fresh successful validation clears the historical unresolved list.
- **Scheduler correctness.** Validate a complete DAG before effects; admit dependency-ready jobs in deterministic cheap-first order, preserve benchmark exclusivity, abort at the wall deadline and join callbacks. Snapshot policy, descriptors, dependency lists, callbacks and prior-key membership before yielding. Required repeats above the cap block rather than silently reducing the requirement. Raw prior DTOs prevent duplicate effects but grant no current/repeat credit. The process budget counts callback attempts, **not OS processes**; a callback ignoring cancellation has no bounded cleanup guarantee. Qualified receipt reconciliation remains required.
- **Comparison identity.** Both revisions require explicit configuration/environment/platform settings, fresh completed evidence and matching declared manifest/recipe/scope. Capture recipe identities before execution and copy baseline evidence before candidate execution. Invalid DTOs cannot be promoted by comparison. These are local ownership checks, not independent execution attestation.
- **Timeline honesty.** Preflight aligned inputs/kinds before emitting divergence; reject empty captures, unsupported/nonfinite/cyclic values and inconsistent sampling. Use bounded, type-preserving structural values; known gaps prevent a match conclusion. Omitted sampling on both sides means event-based capture, not unknown sampled coverage.
- **Rust pilot hardening.** Baseline and candidates no longer share writable outputs or Cargo homes. Check/test reuse is confined to the same candidate. Build checks require completion records; required tests need named cases reconciled per suite with summaries. Ignored, duplicate, incomplete and summary-only evidence cannot pass. The standalone runner remains trusted local execution without confinement or live gate credit.

The original full-row acceptance boxes below stay open. No simulated tool, helper export, metadata probe or temporary-directory fixture completes a native/formal/product requirement. On the current host, TLC 1.8.x, Alloy 6.2.0, Coq/Rocq 9.3.0, Z3 4.16.0 and Soufflé 2.5 are installed and the selected real-engine profile passes. The authorized toolchain repair installed Lean 4.37.1. The runner resolves an already installed compiler through offline Elan state; running the checks does not install a toolchain. Explicit exhaustive cases keep the decision function free of the axiom dependencies introduced by the previous overlapping pattern match. Run `bun --no-env-file --no-install scripts/verify-integration.ts --profile formal-lean --json` separately from `--profile formal-engines` (9/9, including Soufflé differential parity).

**Continuation validation (local Linux only).** Logs are temporary `/tmp/openbuff-toolchain-*.log` files, not retained release receipts. Hook/parser/Cargo-origin/Base2/helper suites after the runtime-output fix: **547 pass, 0 fail, no skips** across six files, including actual installed Cargo/clippy and the runtime-forgery negative fixture. Scheduler/revision/timeline/Rust decoder and real-Cargo pilot suites: **75 pass, 0 fail** across six files. Independent comparison re-review reran its four-file subset: **55 pass, 0 fail**, with no unresolved blocker among its five original findings. Expanded local `verify:conformance` selected **125 tests across 20 files**, all passing; this includes callback/decoder tests and is not native qualification. Expanded local `verify:integration` selected **427 tests across 13 files**, all passing, including the admitted producer/Base2 join; it is still not a packaged release receipt. The broader intermediate run reported **837 pass, 15 explicit skips, 0 fail**; those skips remain uncredited. Agents, SDK, common and scripts typechecks passed in this continuation. Final packaging/CI-local and host matrices remain outstanding.

### Qualified Cargo compiler increment — bounded Linux integration, not full acceptance

The continuation adds a host-only, process-private recipe for a deliberately restricted standalone dependency-free Cargo library, compiled library-test/integration-test targets, an existing protected lockfile, explicit source patch paths, selected feature closure and an observed compiler/sysroot/runtime generation. Metadata and compiler probes use the actual registered native executor. Per-attempt Cargo home and target output reside in its real writable allocation, separate from read-only inputs. A pure strict compiler JSON decoder remains nonauthoritative; only the eligible execution plus canonical reducer may grant a compiler claim. Runtime tests and live publication are explicitly excluded.

Review-driven hardening rejects source-selected external reads (`include*`, `env*`, `path`, assembly/visualizer and experimental-feature selector tokens), even in comments or strings, across captured sources and complete materialized candidates. This deliberately restrictive, version-specific source subset is **not** a Rust parser or proof of arbitrary read closure; legitimate selector-bearing source is unsupported pending a broader observed-input profile. Runtime mounts are checked against the original checkout as well as relocated inputs. Package IDs use URL-encoded actual execution roots. Shared bounded/no-follow/nonblocking capture preflights per-file and aggregate runtime limits before streaming, checks generations and cancellation/deadlines between bounded operations, and rejects a late result after post-run hashing. It cannot hard-interrupt a synchronous filesystem operation. A failed Cargo setup/launch without compiler-error evidence is now an inconclusive tool observation, never a source counterexample.

**Compiler-positive execution now observed (bounded Linux control).** After explicit approval, the native deny-network filter moved to v2 and admits anonymous `AF_UNIX/SOCK_SEQPACKET` pairs for Rust's fork/exec error channel; ordinary Unix sockets, datagram pairs, namespace creation and io_uring remain denied. Deny-filter hashes are joined at startup; a v1 deny artifact refuses before prepare/commit/entry without portable fallback, while the unchanged inherit filter stays compatible. Offline rebuilds exercised the selected debug artifact, not a newly packaged release.

The next actual compiler attempt exposed an independent ABI1 Landlock implicit-REFER denial: rustc's named `.rmeta` temporary file could not be renamed between directories **inside the same writable scratch mount**. Cargo-resource executions now explicitly bind a `scratchRefer` plan field to the single qualified writable mount. The ruleset handles ABI1 rights plus ABI2 REFER with a hard requirement, grants REFER only to that scratch directory, and retains ABI1-only grants for `/tmp` and `/dev`. Read-only file mounts use file-only rights. Both native monitor and SDK independently require the exact ABI2/fully-enforced/single-path report before committing, even when the ordinary Landlock layer is optional; errors and unsupported kernels do not silently disable this selection.

The actual Cargo suite now has **4 pass, 0 fail**: fixed source earns a canonical compiler-only claim; the moved-value source emits real `E0382`; protected test/asset inputs and source-selection/configuration drift remain rejected. Both default and selected alternate features are exercised. A protected test that would panic is compiled, never executed; live checkout stays unchanged and no publication/apply authority is granted. The original compiler-positive fixture has not been skipped or weakened. Independent bounded reviews found no concrete new bypass in the seqpacket or REFER corrections, without claiming a general sandbox proof.

Latest bounded local validation after the authenticated startup diagnostics: native crate **77 unit + 10 exec-control + 1 intelligence-runtime tests**, all passing, including kernel IPC/namespace/exec-error/CLOEXEC and REFER boundary/legacy-denial controls; SDK native/report/runner subset **101 pass**, no skips; conformance **191 tests / 23 files** and ordinary integration **427 tests / 13 files**, all passing. The rebuilt explicit native/Cargo lane now runs **15 tests / 2 files**, all passing with no skips. This includes a genuine pre-entry sealing-refusal canary: only a fixture-owned executable is changed after transport, the exact checksum refusal survives to the SDK, no prepare/entry or property/freshness credit occurs, and scratch/scopes are cleaned. The prior broader verification/native-admission run remains **446 pass, 24 explicit skips, 0 fail** across 53 files, with all skips uncredited. Agents/SDK/common/scripts typechecks passed; SDK is rechecked for the added fixture seam.

**Reliability hardening (#9) and qualified Cargo compiler completion (#7).** Auditing `runner.rs`, `entry_waiter.rs`, and `linux_sandbox.rs` identified three concrete pre-entry hardening fixes: (1) `runner.rs` now drains buffered `stub-failed` frames from the peer Unix socket before emitting `final` fallback notices so `wait4` reaping `bwrap` in the same loop turn cannot lose an authenticated failure diagnostic; (2) `entry_waiter.rs` saves the verified envelope tuple (`nonce`, `planDigest`, `artifactSha256`) immediately after envelope/digest verification so early plan/artifact validation errors also emit `stub-failed`; and (3) `linux_sandbox.rs` (`seal_target`) now stream-hashes the sealed `memfd` in 64 KiB chunks instead of allocating a redundant ~103 MiB heap buffer per Bun invocation. Rebuilt `openbuff-native` passes **78 unit + 10 exec-control + 1 intelligence-runtime tests** (0 fail) and the `qualified-cargo-compiler` integration lane passes **15/15 tests across 2 files** (11 native + 4 Cargo, 0 fail, 0 skip). Note honestly that the historical pre-diagnostic failure still did not reproduce across 150+ traced/untraced/concurrent invocations (27 + 63 + 60); these fixes close the concrete diagnostic-loss and memory-pressure defects.

**Qualified Rust vertical slice (#5) — working Linux integration (`qualified-rust-vertical-slice`).** Added `sdk/src/services/verification/rust-vertical-slice.ts` (`runQualifiedRustVerticalSlice`) and explicit host opt-in `allowCargoCompilerPublication` (default `false`) in `verification-service.ts`. Joins real baseline Cargo borrow failure (`E0382`) → host-enforced read-only proposal profile and scratch materialization → isolated native-sandbox Cargo candidate checks → canonical TV-21 decision/ranking → fresh operator approval → guarded atomic publication → independent fresh live Cargo check and review. The local Linux lane now passes **4/4 tests (70 assertions, 0 skips)**, including an actually executed named Rust test suite that rejects a compile-passing behaviorally wrong candidate and credits the genuine fix as compile-and-test. Runtime tests are covered in this slice; Base2 production orchestration and macOS/Windows qualification remain open.

**Bounded investigation restart increment — TV-22.** `runBoundedInvestigation` now resumes an existing private snapshot only when the frozen basis and full budget object match and the snapshot is nonterminal and schema-valid. It carries forward elapsed time and all recorded resource reservations, reruns the baseline, increments the comparison revision and downgrades historical passes before issuing new proposals. A loaded disk snapshot is not publication authority. The focused engine suite passes **13/13**; SDK typecheck and targeted diff whitespace validation pass. The qualified Rust vertical slice passed all four cases: three cases passed in a real native run, and the runtime suite case passed separately with its longer cold-build allowance (the combined four-case command reached its 120s limit after the first three passed). No test was skipped in the final focused case. This does not demonstrate crash recovery at every external-effect boundary or complete cross-request Base2/scripted integration.

**TV-23 / TV-29 integration increment.** The learning bridge now requires current indexed hashes to match observed dependency hashes before accepting selectors; bounded discovery remains incomplete, and recalled lessons stay advisory. The opt-in SDK `query_index`→`get_affected_tests` join feeds bounded same-basis/same-generation host index references into the pinned Rust planner and admits matching positive derivations only as advisory discovery hints. `query-index-binding.test.ts` passes **18/18**, including mixed, stale and capped fallback and cancellation controls. Authoritative source/artifact fact projection with derivation spans into Base2, full production A→B learning, broad domain completeness, and scale/memory benchmarks remain open.

The process-private preparation and source-subset re-review found no remaining demonstrated blocker among its four original findings. Qualification must not automatically carry over to another compiler release/hash: this prototype has no audited release allowlist, and newly stabilized syntax or built-ins could invalidate its conservative source-subset assumptions. Runtime-test evidence, production Base2/investigation orchestration, publication/live validation and full TV-06/host-release acceptance remain open.

### Nested Cargo diagnostic handoff increment — working integration, not full TV-05a acceptance

With captured `autoFileChangeHooks: true`, changed `.rs` paths now select their nearest Cargo package per invocation. This is bounded ancestry discovery, not a recursive workspace scan: at most 64 changed Rust paths, 32 levels, 256 unique directory probes and 16 owners. Root inference's public/cache behavior stays unchanged. Root Cargo checks are not also scheduled for nested-only Rust edits; a `packages/` name does not select repository Bun scripts. Configured hooks retain their existing override/identity semantics and gain no private compiler-origin registration.

`sdk/src/tools/cargo-hook-ownership.ts` captures canonical directory and manifest generations plus nearer-manifest absence witnesses before queuing. Those observations are checked at execution and around metadata/compiler work. Ambiguous/unreadable/oversized/aliased owners, missing owner, exhausted budgets and unsupported custom/strict filesystem views produce unavailable results with no fallback effects. Physical bounded reads require a recognized Node process view, use no-follow/nonblocking regular-file descriptors and initial-size-limited chunks with cancellation checks, and recheck generations. This closes the independent review's concrete FIFO-swap/unbounded-read finding; FIFO/growth canaries read zero bytes and refuse, and cancellation closes the descriptor after one chunk. Review found no remaining concrete blocker within this bounded change, not a general race-freedom proof.

The real root and nested Cargo/clippy producers run offline through terminal admission and the actual bound Node filesystem, serialize through the common schema, and feed the real Base2 generator. Both repository and nested crate contain `src/lib.rs`; only the owning source enters writable scope, with current source marker and nested root identity. Compiler JSON beyond the output clip still supplies structured diagnostics. Only the existing single-package clippy stdout basis is admitted: ancestor workspace roots, runtime tests, configured/captured lookalikes and stderr remain display-only. No gate-success, mutation, qualified-candidate or publication authority is created.

Current local controls before the packaged extension: **638 pass, 0 fail, no skips / 9 files** for hooks, nested ownership, real Cargo provenance, diagnostic parsing, filesystem views, targeted validation, Base2 and canonical/serialized repair parity. Both actual producer fixtures use the bound Node filesystem, not only an adapter-less test path. The expanded local integration runner executes **453 tests / 14 files**, all passing without skips; the separate qualified native/Cargo lane remains **15 tests / 2 files**, all passing without skips after the hook changes. SDK, agents and scripts typechecks passed. Logs are temporary `/tmp/openbuff-nested-cargo-*.log` and `*-integration.json`, not release receipts.

**Shipped serialized lifecycle control (working source + local packed ESM loopback integration).** A full `OpenbuffClient` run now uses the generated shipped Base2/repair-editor and exact nested Cargo hook producer. The first attempt found that canonical `agentHandoffSchema` rejected Base2's emitted `validationRootIdentity` and `host-cargo-json` fields; those additive fields now pass the strict spawn/inline-spawn schemas and generated type mirrors. Type and runtime boundary tests retain malformed/unknown-field rejection. The real repair control observes a clipped clippy failure, preserving structured `E0308`, a nested-only write capability, correlated mutation, fresh fmt/clippy/test hooks, the protected named Cargo test execution, and an independent reviewer read receipt. Separate controls observe the child no-op and a real denied root-source mutation; neither reruns hooks, reaches review, or earns validation credit. Source lifecycle passes **24 cases** in isolated loopback Bubblewrap; the unchanged default lane passes **21 cases**. A 10-file regression set passes **600 tests**, and canonical spawn/CI controls pass **51 tests**.

**Packaged SDK build blocker resolved (#10) and packed Cargo lifecycle verified (#4).** The `dts-bundle-generator` >600s stall was caused by `sdk/src/services/verification/pilots/ts-api-runner.ts` exposing `ts.CompilerOptions` on exported `RunTsPublicApiPilotInput` / `extractPublicApiExports` re-exported from `sdk/src/index.ts`, which pulled `node_modules/typescript/lib/typescript.d.ts` into the declaration bundler's usage graph. Replacing that public type with structural `TsPilotCompilerOptions` / `TsPilotCompilerOptionValue` (keeping `typescript` internal to the implementation) and forwarding host `CARGO_HOME`/`RUSTUP_HOME` into `buildRun` only (never consumer probes) in `sdk/scripts/verify.ts` unblocked the full build within the unchanged 240s command timeout (`bun --no-env-file --no-install run --cwd sdk build` succeeds in ~93s; full `bun --no-env-file --no-install run --cwd sdk scripts/verify.ts` including native intelligence packaging, ESM/CJS/d.ts build, `tsc`, `npm pack`, and CJS/ESM/ripgrep/native-intelligence consumer probes passed in 3m16s). The extracted packed `@openbuff/sdk` tarball Cargo lifecycle (`bun --no-env-file --no-install run --cwd sdk scripts/verify.ts --skip-build --require-packed-cargo-lifecycle`) passed **24/24 tests across 2 files** (`lifecycle: "packed-esm-loopback-passed"`, `cargoLifecycle: "packed-esm-loopback-passed"`) in isolated loopback Bubblewrap, including all three `shipped-cargo-repair.integration.test.ts` controls. Added a surviving-sibling-finding regression test in `agents/__tests__/base2.test.ts` confirming that fixing one finding does not auto-clear a surviving sibling finding or mint gate credit. The clean-installed Cargo lifecycle is now wired behind `--require-packed-cargo-lifecycle`; CI invokes it on the exact candidate, and publication rejects absent or mismatched packed/installed lifecycle receipts. The release-handoff, installed-verifier, workflow, nested ownership and real Cargo diagnostic tests pass (**122 tests, 0 skips/failures**). The historical native startup refusal was not reproduced; the diagnostic delivery fixes do not prove its root cause.

**Pinned Linux x64 clean install (host-only).** Node 26.13.1, npm 11.20.0 and Rust 1.99.1 were used for the packed and installed checks. Archive SHA-256 `7bcc1a1e981c9c2d4c310514421b99d1ce9d691f68e1d209fb34c3f3ea41855f` matched both receipts. The isolated consumer installed offline with scripts disabled, verified 47 members and 166 locked host slots, and exercised 44 routed roles and 15 languages. The installed Cargo lifecycle passed **24/24**. `publish.ts --check --require-installed` rejected this archive as host-only, as required. No promotion was attempted.

To repeat from the repository root, put the pinned Node and its npm CLI on PATH, plus the direct Rust sysroot `bin` directory (not a rustup proxy). Set `CACHE` to an absolute prepared npm cache path. For explicit setup only, replace `--npm-cache "$CACHE"` with `--fetch-locked-cache` to fetch integrity-pinned tarballs.

```sh
candidate="$(mktemp -d)/sdk"
bun --no-env-file --no-install run --cwd sdk build
bun --no-env-file --no-install sdk/scripts/verify.ts --skip-build --require-packed-cargo-lifecycle --host-candidate-dir "$candidate"
digest=$(sha256sum "$candidate/candidate.tgz" | cut -d' ' -f1)
bun --no-env-file --no-install sdk/scripts/verify-installed.ts --host-only --candidate-dir "$candidate" --sha256 "$digest" --require-pinned-node --npm-cache "$CACHE" --require-packed-cargo-lifecycle
```

The verifier writes `host-installed-verification.json`, never the release `installed-verification.json`. Production still requires a fresh five-target build, an installed receipt for that exact archive, and independent platform qualification. The host-only run is not evidence for the other platforms.

## Goal and scope

Use native tools to discover failures, test competing explanations and establish precisely what a repair changes. Openbuff should explain its choice, apply an approved patch, independently validate the live result and remember which strategy worked under which conditions. Users can run **check**, **compare**, **try and rank**, or **inspect** from the SDK, TUI and headless CLI. Add **investigate** to compose those operations. Scripts and CI can supply fixed properties, models, candidates and budgets without an LLM. Exclude production deployment, ambient attachment, automatic tool installation, commit and push.

Start with TV-05a, a standalone improvement to the existing Base2 repair loop. The four mandatory pilots cover compiler repair, public contracts, recorded behavior and exact cross-language artifact consumption. Every specialist and supporting feature remains in scope through final acceptance.

## Language strategy

| Layer | What ships | Test of value |
| --- | --- | --- |
| Language support | Discover roots, file kinds, dialects, versions, tools and tests. Expose supported parser, LSP, diagnostics, build, check and CI operations separately. | With tools missing, a nested project still resolves to the right owner and explains every unavailable operation. |
| Language-native intelligence | Ask a target compiler, analyzer or runtime a precise question, then use its answer to propose, reject, rank or explain a change. | Show a seeded failure that a weaker check misses, such as a linkage failure after a successful source rebuild. |
| Language-powered capabilities inside Openbuff | Author reusable models, queries, proofs and execution components that work across target languages and test Openbuff itself. | An independent oracle checks the output on Openbuff and on a separate target fixture. Removing an optional runtime disables only its declared profiles. |

For each profile, record the new user task, the specific semantic or measured advantage over an ordinary TypeScript or Rust implementation, the decision it changes for the agent, and an independent oracle that catches an incorrect answer. Publish those four fields with the support matrix. Prefer existing tools and shared implementations when they answer the same question. Language exclusivity is unnecessary. Distinguish ordinary integration from a new reasoning capability in the UI and evaluation.

### Product tiers

| Tier | User-visible capabilities and owners |
| --- | --- |
| **S** flagship | Rust competing borrow repairs (06), Haskell typed-hole synthesis (09), Lean/Coq/Dafny checked properties (14), Verilog/SystemVerilog first divergence (08), Zig compile-time inspection and TypeScript type exploration (19), Erlang/Elixir interleavings and supervision (11/26), Python recorded execution and runtime-informed types (16), Datalog derivations (16/29), Julia inference and allocations (12). |
| **S** shared investigations | Polyglot contract repair (08B), property search and reduction (24/32), TLA+ protocol analysis (25), controlled concurrency (26), behavioral divergence (27), Alloy structural witnesses (28) and impact reasoning (29). Each feeds the same experiment and learning loop (21–23). |
| **A** practical differentiators | Swift concurrency, C# Roslyn and exhaustiveness refactors (09), C/C++ sanitizers and ABI, Rust Miri and feature sets, Go races and PIT (10/11), Protobuf, GraphQL, OpenAPI, JSON Schema and WIT (10), SQL rehearsal and performance (12/15), CUDA (11/12), scientific tensor checks (16), JVM/.NET and related runtime inspection (17), modernization (13), additional formal profiles (14), JVM binary upgrades (30) and Godot refactors (31). |
| **B** supporting features | PHP ratchet, Docker layers, LaTeX, cycles, shaders and Go interfaces (18), Rails N+1 and remaining workload metrics (12), infrastructure/build previews (15), other provenance and drift readers (16), Rust fact overlays and shell effects (19). |

S/A/B guide product emphasis. P0/P1/P2 order work among ready items. Tier 1/Tier 2 describe packaging. A flagship can ship in an opt-in pack. All three product tiers require real acceptance.

### Implementation ownership

| Owner | Authored work and decision it informs | Independent control |
| --- | --- | --- |
| TypeScript | Versioned `common/` schemas, SDK planner, Base2 workflow, public Node/Bun API, TUI and TS Compiler API integration. Keep permission and candidate decisions explicit. | Packed consumer, old client and model-free transcript parity. |
| Rust | Extend `rust/crates/openbuff-native` for process supervision, confinement, snapshots and bounded artifact processing. Use `openbuff-intelligence` for graph operations. Move hot scheduling work behind a versioned host protocol with measured benefit. | Compare a TS reference on fixed inputs, native OS canaries and cold/warm cost. Verify artifact checksum, handshake, cancellation and protocol framing separately from target stdout. |
| Python | Optional Hypothesis, scientific analysis and offline experiment, training and strategy evaluation over consented immutable exports. Keep a TS statistical baseline. | Compare estimates on known datasets and held-out pairs, run the core host with Python absent. A Python target explicitly needs its interpreter. |
| TLA+ / PlusCal | Ship Openbuff transition models, trace mappings and invariant suites for coordination, publication and recovery (25). | Replay a violating schedule in a real fixture and reject an invalid trace. |
| Alloy | Author reusable ownership, architecture and configuration constraints (28). | Check a concrete witness independently against a frozen graph. |
| Datalog | Author recursive impact, provenance and boundary rules over repository facts (29). | Compare incremental answers to full recomputation and a hand-labeled graph. |
| Lean | Specify the eligibility reducer and prove that an eligible candidate discharges every required scoped claim under the declared assumptions (14/21). | Kernel and axiom audit, finite parity corpus against the TS reducer, injected dropped-obligation bug. The theorem covers the model. |
| SQL | Store evidence, lineage, experiments, invalidation cursors and bounded queries in private versioned SQLite tables (04/23). | Compare ancestry to a reference traversal after crash, migration and expiry. |
| WebAssembly | Provide a portable deterministic decoder/comparator extension ABI with capability-limited inputs (02). | Compare against a native decoder and deny undeclared imports, clocks, entropy, resource excess and cross-run reads. |

Package optional runtimes separately with pinned versions, provenance, licenses and explicit setup. No extra language runtime becomes a universal install prerequisite. Other languages run as target tools. Measure any new native ownership against a correct reference before promoting it.

### How an investigation works

1. **Plan** from the requested property, source basis, index coverage, history, policy and budget. Record unknowns and the checks required to settle them.
2. **Propose** distinct explanations, expected observations and candidate changes.
3. **Experiment** on isolated identical inputs using compiler, runtime, formal and performance engines.
4. **Record** typed claims, counterexamples and lineage in one evidence graph.
5. **Reduce and replay** failures. Feed a discriminating regression or new observation back into the next bounded experiment.
6. **Decide and apply** by explaining alternatives, obtaining fresh approval, checking the complete basis inside the writer and validating the actual result independently.
7. **Learn** from the terminal outcome. Use scoped lessons to prioritize future investigations. Every new correctness decision needs current evidence.

### Review coverage

| Gap | Implementation | Decisive control |
| --- | --- | --- |
| 4.1 Reasoning stops at ranking | TV-22, TV-23, TV-33 | All initial patches fail, new evidence drives a different repair and a second session learns from it. |
| 4.2 Polyglot composition | TV-01, TV-08B, TV-10 | A consumer that silently rebuilds or reads a different artifact loses credit. |
| 4.3 Index and memory | TV-23, TV-29 | A dependency-only edit invalidates the right lesson. Recording a result does not trigger a refresh. |
| 4.4 Claim semantics | TV-21, TV-11, TV-14 | A successful scan or finite run cannot discharge a theorem. |
| 4.5 Verification-to-write race | TV-03 | A changed dependency at admission blocks the write with the target untouched. |
| 4.6 Release coupling | TV-05b, TV-05c, TV-20a–c | Ship a standalone profile with unrelated tools and panels absent. Require all integrations for final closure. |
| 4.7 Repair handoff | TV-05a, TV-05b | A nested diagnostic resolves to the correct file, a no-op earns no credit and proposal mode cannot write. |

## Reuse existing Openbuff components

| Today | Planned reuse and boundary |
| --- | --- |
| `query_index`, the language registry, and environment/build/test discovery | Use [`sdk/src/tools/query-index.ts`](../../../sdk/src/tools/query-index.ts), [`sdk/src/services/harness-intelligence.ts`](../../../sdk/src/services/harness-intelligence.ts), and [`common/src/util/language-capability-manifest.ts`](../../../common/src/util/language-capability-manifest.ts) to find roots, toolchains, and candidate checks. Index hits are hints, not permission or evidence that a check ran. |
| Normalized diagnostics and an opt-in diagnostic delta | Build on [`sdk/src/tools/language-diagnostics.ts`](../../../sdk/src/tools/language-diagnostics.ts) and [`sdk/src/services/diagnostic-delta.ts`](../../../sdk/src/services/diagnostic-delta.ts). Reuse structured spans, fix suggestions, and completeness checks. Do not treat a live delta or LSP diagnostics as verification of a staged patch. |
| Local process admission and operator-selected dynamic review | Reuse [`sdk/src/services/toolchain-execution.ts`](../../../sdk/src/services/toolchain-execution.ts), existing execution policy and native enforcement, and the model-free precedent in [`sdk/src/tools/run-dynamic-review.ts`](../../../sdk/src/tools/run-dynamic-review.ts). Literal arguments and approval are not isolation. |
| Managed worktrees and guarded edits | Reuse applicable primitives in [`sdk/src/services/worktree-allocation-authority.ts`](../../../sdk/src/services/worktree-allocation-authority.ts), [`packages/agent-runtime/src/process-edit-transaction.ts`](../../../packages/agent-runtime/src/process-edit-transaction.ts), and the SDK’s `edit_transaction` write path. Existing managed worktree allocation is Linux/commit-based. Neither its approvals nor its source basis transfer to candidate verification. |
| Live targeted validation, validation receipts, and Base2 review | Preserve [`run_targeted_validation`](../../../sdk/src/tools/run-targeted-validation.ts), [the current receipt scope](../../../docs/repository-intelligence.md#procedures-and-validation), and the [Base2 gate](../../../agents/base2/base2.ts). A scratch result, imported artifact, or legacy receipt cannot grant live-checkout review or commit credit. |
| TUI tool cards, Fresh Workspaces (P0–P11), headless events, and BuffBench | Extend the [renderer registry](../../../cli/src/components/tools/registry.ts), SDK/CLI event path, and the Fresh Workspaces surfaces (**Problems**, **Changes** review threads, **Workboard** attention queue, and **Workspace Extensions**). Reuse [BuffBench’s before/after checks](../../../evals/buffbench/agent-runner.ts) for evaluation, not as the production runner. |

## Rules for every phase

1. **Verify the right bytes.** A check names its actual root, scope, tool and adapter versions, configuration, and declared inputs. For comparisons, hold everything except the declared change constant or report the result as incomparable. Never quietly replace a dirty checkout with `HEAD`. Declare HDL, schema files and test data explicitly because current hook filters can omit required inputs.
2. **Keep outcomes and claims separate.** Execution can pass, fail, skip, be unavailable/refused, be cancelled/time out, or be inconclusive. Track freshness separately because a completed result can become stale. Evidence can be a check, proof, measurement, observation, or reconstruction. No results, a successful exit with no required tests, or an incomplete parse must not appear as a pass. A fix for an existing failure is not automatically a clean project baseline.
3. **Separate proposals, verification, and authority to apply.** The model can propose edits and interpret evidence. Only the SDK host can admit a run or issue a result usable by policy. Evidence does not grant access, approvals, edit capabilities, review, or commit. Use fresh authority in the destination to apply a selected patch, and keep the existing post-apply hooks and independent review.
4. **Make effects explicit.** Separate artifact-only reads, isolated local execution, approved external previews, live inspection, and live mutation. Use no network or provider credentials by default in isolated checks. Missing sandbox, tool, license, device, target, or permission is a reported limitation, not a cue to fall back silently. Keep raw logs, dumps, and traces private. Export or send selected, redacted excerpts only under the applicable policy.

## Delivery order and ownership of gates

Read each row as an independently testable increment. Prerequisites are hard dependencies. Prefer ready P0 work, then P1 and P2, with flagship profiles first within a family. A multi-profile row can start with any ready profile. The sections below define its deliverables and failure controls. Letters split one workstream into checkpoints.

| ID | Priority | Requires | Increment |
| --- | --- | --- | --- |
| TV-05a | P0 | — | First PR, structured hook handoff |
| TV-01 | P0 | — | Contracts, discovery, composite plans, conformance kit |
| TV-21 | P0 | TV-01 | Typed evidence graph, claim policy and reducer |
| TV-02 | P0 | TV-01 | Execution, confinement and extension profiles |
| TV-03 | P0 | TV-02, TV-21 | Snapshot and guarded application |
| TV-04 | P0 | TV-03, TV-21 | Evidence store, comparison, scheduling and budgets |
| TV-05b | P0 | TV-04 | Standalone SDK, CLI, TUI, read-only proposal contract |
| TV-22 | P0 | TV-05a, TV-05b | Adaptive investigation and selection |
| TV-23 | P0 | TV-22 | Intelligence and learning bridge with real read/write integration |
| TV-33a | P1 | TV-01 | Freeze baseline, task splits and evaluation runner before pilot tuning |
| TV-20a | P0 | TV-05b, TV-33a | Reusable per-profile qualification and release controls |
| TV-06 | P0 | TV-22 | Rust compiler-guided repair |
| TV-07 | P0 | TV-05b | TypeScript two-revision API runner |
| TV-08 | P0 | TV-05b | HDL waveform comparison |
| TV-08B | P0 | TV-22 | Cross-language artifact and compatibility pilot |
| TV-20b | P0 | TV-20a, TV-23, TV-06, TV-07, TV-08, TV-08B | Core release after all four pilot receipts and learning round trip |
| TV-05c | P1 | TV-05b | Versioned buffers and Fresh Workspaces projections |
| TV-32 | P1 | TV-22 | Freeze counterexamples as executable regressions |
| TV-24 | P1 | TV-32 | Property and state-machine search |
| TV-25 | P1 | TV-32 | Temporal models, trace validation and internal protocol checks |
| TV-26 | P1 | TV-32 | Controlled schedules, communication and time |
| TV-27 | P1 | TV-05b | Shared execution timeline and differential replay |
| TV-28 | P1 | TV-23, TV-32 | Structural models and concrete relational witnesses |
| TV-29 | P1 | TV-23 | Incremental Datalog and derivations |
| TV-09 | P1 | TV-22 | Compiler-guided repairs and refactors |
| TV-10 | P1 | TV-05b | Protocol, component, wire and native ABI compatibility |
| TV-11 | P1 | TV-22 | Instrumentation, mutation, feature and actor checks |
| TV-12 | P1 | TV-22 | Correctness-constrained optimization |
| TV-13 | P1 | TV-27, TV-32 | Cross-language modernization |
| TV-14 | P1 | TV-32 | Proof, analysis and verification profiles |
| TV-15 | P1 | TV-05b | Infrastructure, migration and build experiments |
| TV-16 | P1 | TV-05b | Provenance, recording, typing and drift |
| TV-17 | P2 | TV-05b | Runtime artifact readers and separately approved live sessions |
| TV-18 | P2 | TV-22 | Focused tools |
| TV-19 | P1 | TV-05b | Type, compile-time, borrow and shell observations |
| TV-30 | P2 | TV-05b | JVM binary upgrade simulation |
| TV-31 | P2 | TV-22 | Godot scene-aware refactoring |
| TV-33b | P1 | TV-33a, TV-23, TV-25, TV-26, TV-12 | Scheduler demonstration and learning comparisons |
| TV-20c | P2 | All preceding rows | Final inventory, integration, benchmarks and release audit |

- **Family boundaries.** TV-04 owns the shared two-revision runner, dependency scheduling and bounded timeline reader. Compiler repair adds TV-22. Compatibility and read-only runtime profiles can use TV-05b directly. Measurement adds TV-12. Formal replay adds TV-32. Differential recording adds TV-27. No specialist requires an unrelated pilot. TV-20a runs against each candidate profile on its own schedule. TV-20b bundles the core. Neither gate waits for TV-20c.
- **What each row must prove.** Test a shared component with its own runnable fixtures. When its section names a later consumer, the integration test belongs to the later delivery. TV-01 specifies and validates artifact edges using fixed inputs. Actual producer/consumer runs require TV-02–04. TV-22 emits the terminal event and TV-23 consumes it. TV-32 replays a fixed witness before individual engines produce their own. TV-33a freezes a checkout from before TV-05a even when the benchmark harness lands later.
- **Required joins.** Gate only the relevant profile on each join. TV-11 uses TV-26 for schedule exploration, TV-16 uses TV-29 for Datalog and TV-27 for the shared Python timeline, TV-18 uses TV-12 for performance comparisons and TV-23 for import cycles. TV-27 exports witnesses for TV-32, and TV-15 shares measurement inputs with TV-12. Connect TV-08 to TV-27, TV-08B to TV-10, TV-06 to TV-12 and TV-21 to TV-14 for expanded capabilities after both endpoints exist. Verify each join at TV-20c. No reverse dependency on its consumer.
- **Packaging.** Tier 1 includes the foundation, four pilots, TV-09–12, TV-15, TV-19, TV-21–23, shared TV-27/32 logic and the TV-20/33 release machinery. Tier 2 includes TV-13/14/16–18, TV-24–26, TV-28–31 and tool-specific optional engines. Ship registries and support diagnostics independently from runtime installations. Every pack, UI join and internal model is required to close this plan.

## Shared foundation

### TV-01 — Define contracts and register recipes

- [ ] Define versioned `VerificationPlan`, `VerificationResult`, and `EvidenceRef` contracts in `common/`, with operation, adapter ID/version, project and targets, baseline/candidate identity, toolchain/input identity, selected checks, budgets, and result coverage. Support **composite / polyglot verification plans** (chaining an artifact/binding-generation step in Language A into a consumer check in Language B, e.g., Rust ↔ C/C++ FFI, Rust ↔ TS/WASM, Python ↔ Rust PyO3, or schema ↔ generated clients). Use a discriminated payload for diagnostics, executed cases, compatibility changes, measurements, traces, previews, and proof obligations. Permit standalone checks and artifact inspection without inventing a patch or baseline.
- [ ] Add SDK-side adapters under `sdk/src/services/verification/` plus an **Adapter Conformance Kit** (shared schema, negative-control, and isolation test harness) so Tier 1 built-ins and Tier 2 opt-in adapter packs graduate independently. Each adapter declares root/target discovery, prerequisites, a typed execution recipe where applicable, and a versioned decoder/comparator. The host resolves executable identity and arguments. An adapter or model cannot attach its own approval or execution receipt. Start with built-ins and reviewed, opt-in declarative extensions. Do not load arbitrary checkout code as an adapter.

- [ ] Bridge the [existing language IDs](../../../common/src/util/language-capabilities.ts#L1) and [capability manifest](../../../common/src/util/language-capability-manifest.ts#L111) with versioned target descriptors. Add an entry for every named profile, including Haskell, Zig, HDL, schemas, scenes, databases, formal models, build/config files and binary artifacts. Key by namespace, dialect, root, manifest, tool/version range, target and operation. Preserve known IDs, add typed mappings and exhaustive fixtures for new editor-supported languages, and allow non-editor targets without a fake language server. Unknown extensions remain unclassified. Report discovery, installation, version compatibility, configuration, policy, enforcement and actual coverage separately.
- [ ] Extend the existing 12-language catalog without breaking V1 readers. Implement a versioned operation matrix covering parse, query, navigation, refactor, diagnostics, build, test and joined validation alongside profile-specific operations. Distinguish a configured command, a usable tool and a current observation. Keep generic read/edit/execute subject to existing policy. Test all legacy IDs, unknown inputs and serialization across old and new SDK clients. A successful parse cannot enable a refactor or certify a build.
- [ ] For every named language and artifact profile ship discovery fixtures, accepted suffixes and exact manifest markers, conventional roots and explicit overrides, prerequisites, tool probes, focused and project-level checks where meaningful, source mapping, and an unsupported-operation reason for each missing capability. Drive SDK, CLI, agent guidance and generated support docs from that registry. Verify the following families.

| Family | Required selection and ambiguity controls |
| --- | --- |
| Compiled, managed and scripting projects | Resolve package, workspace, module and target separately. Exercise nested Cargo, Bun/TS, Python environment, JVM, .NET, BEAM and mixed native build roots. |
| Hardware, scientific and game projects | Bind HDL file lists, top module and simulation inputs, numerical runtime and device settings, and Godot project and resource roots. Disambiguate `.v` HDL versus Coq and `.m` MATLAB versus other toolchains. |
| Schemas, infrastructure and databases | Resolve dialect and version, generator configuration, schema vs ordinary JSON/YAML, migration order and explicit engine. A deployment manifest never grants access to a cluster. |
| Models, trace files and binary artifacts | Bind proof modules, model configuration, solver and scope, trace format, executable architecture and producer metadata. Permit artifact-only inspection with no source or tool installation. |

- [ ] Resolve each owning build root, workspace override, lockfile, compiler flags, package exports and test runner from approved metadata. Show multiple plausible owners, require explicit selection on conflict and freeze the selected recipe. Expose tool/version and missing setup in SDK discovery, `/verify` and CI JSON. Never execute a command inferred from project text during discovery.
- [ ] Represent a composite plan as a typed directed acyclic graph. Each node binds its input slots, producer revision, outputs, format/schema, permitted effects and expected consumer. Validate types, missing edges, cycles, duplicate outputs, path aliases and maximum fan-out before launch. Freeze outputs in host-owned content-addressed storage. Materialize declared files read-only in the consumer, disallow fallback resolution and rebuilds, and verify actual reads through a trusted harness or loader observation. Bind the observed byte digest, path, producer receipt and consumer invocation together. A mount, filename, echoed hash or declared dependency alone cannot establish use.
- [ ] Run independent nodes within one budget. On failure block dependent claims, preserve useful independent results and cancel owned descendants on cancellation. Key caches by the transitive input and edge identities, versions, flags, enforcement profile and policy. Invalidate descendants of any changed output or changed provenance. Prevent old/new, candidate, workspace or session crossover. Implement real Rust↔C/C++ FFI, Rust→Wasm→TypeScript, Rust PyO3→Python and schema→generated client profiles with layout, exported call, extension import and wire-value checks respectively.

**Acceptance.** Exercise version negotiation, every payload kind, mixed nested roots, conflicting owners, absent tools, misleading index commands and an unsupported descriptor. For each handoff, run a real consumer, substitute a stale artifact with the same name, skip a read and break a producer. Require rejection of the affected claims, an explicit blocked branch and an unchanged unrelated branch.

### TV-21 — Make the evidence graph the source of claim decisions

- [ ] Define immutable IDs for subject, exact basis, plan, node, attempt, artifact, property, claim, witness, comparison, decision and live receipt. Type links for generated-from, actually-consumed, evaluated-on, supports, contradicts, reduced-from, replayed-as, selected-over, applied-as, validated-by and invalidated-by. Record ordered events, causal parents and schema versions. Check referential integrity and prevent cyclic derivations. Keep contradictory results visible.
- [ ] Each claim carries its predicate and quantifier, scope and authority, assumptions/axioms, input and execution coverage, expected and observed units, exclusions, bounds, counterexamples, unresolved obligations, environment/tool hashes, seeds, replay recipe, completeness, freshness and revocation state. Separate execution status, property verdict, evidence kind and admissibility for a purpose. The host issues integrity-checked receipts. Tool stdout, model assertions and imports cannot create authority.
- [ ] Implement one pure reducer in `common/`, enforced by the SDK and projected into Base2, JSON and TUI. A required claim needs a permitted kind, exact scope, valid authority, complete coverage for its declared unit and no unresolved required obligations. Contradictions require resolution or remain inconclusive. Zero findings can be meaningful with confirmed analysis coverage. A required runtime suite with zero observed cases never passes. Empty comparison sets, unknown kinds, expired inputs and incomplete decoders cannot be promoted.

| Evidence kind | Maximum defensible conclusion and required unit |
| --- | --- |
| Compiler or static analysis | A named build/configuration succeeded or an analyzer reported findings or their absence on specified inputs and rules. |
| Runtime, examples, property generation or fuzzing | Named cases, seeds and generated actions produced the recorded results. Count executed, skipped, discarded and failing cases separately. |
| Kernel proof or discharged verification conditions | The stated theorem under audited axioms or the named obligations discharged under the verifier and solver assumptions. Preserve that distinction. |
| Bounded search or model checking | A witness exists, or all required states within a declared finite model and bounds were explored without finding one. Interrupted or sampled searches report partial coverage. |
| Compatibility | The specified direction, artifact, target and consumer corpus passed the selected rules or execution. |
| Measurement | An effect estimate and uncertainty under the recorded workload and environment, conditional on output equivalence. |
| Observation, preview or reconstruction | A captured event, proposed effect or derived explanation with links and gaps. Mark reconstruction separately from observation. |

**Acceptance.** Table-test every kind against wrong-kind promotion, forged or missing links, skipped cases, stale/foreign authority and unresolved obligations. A detector that successfully finds a bug has successful execution and a failed property. Traverse one decision to raw authorized evidence and back. Require identical verdicts in every client. TV-14 independently checks the reducer model.

### TV-02 — Qualify the executor before running project code

- [ ] Extend the admitted toolchain path with host-owned `cwd`, executable and literal arguments, scoped environment, deadline, bounded output, process ownership, and confirmed tree cleanup. Report truncation and missing observations explicitly. Split install/preparation from verification. Do not inherit provider credentials or launch arbitrary model-supplied command strings.
- [ ] Add an enforced isolated check profile with a pinned input tree, separate writable build/output scratch, optional **read-only shared dependency/artifact cache layer** (e.g., read-only Cargo registry/deps or copy-on-write base layer, strictly separated from mutable build scratch so multi-candidate ranking avoids cold-build timeouts), no ambient credentials or network, and resource limits the backend can actually enforce. Cover all three desktop OS confinement backends — **Linux (`bwrap` namespaces)**, **macOS (`sandbox-exec` Seatbelt)**, and **Windows (AppContainer / Job-Object)** — plus explicit **deterministic WASM sandbox** or dedicated dev-runner profiles when an adapter needs them. A required confinement profile refuses on unsupported hosts. A worktree or an SDK path policy is not a substitute.
- [ ] Separate local, external-preview, and attach admission. Previews that contact infrastructure and tools that need hardware or a license service must name the operator-approved target and extra capabilities. No automatic fallback to unrestricted host or remote execution.

- [ ] Implement each platform backend in the native path and publish only enforced capabilities verified on that OS. Pair Windows process lifetime controls with resource and access isolation. Probe macOS policy availability and Linux namespace support. Refuse any unsupported combination. Keep cache contents keyed by platform, tool, dependencies and trust domain, with private per-run writes and no automatic publication. Verify cold/warm result parity and measure startup/RSS.
- [ ] For Wasm extensions check the module digest, interface version, allowlisted imports, deterministic inputs, fuel, memory and output limits. Give only selected read handles and a result sink. A dedicated runner must attest its identity, input digest, capabilities, cleanup and output provenance. Reject incompatible protocol, unconfirmed cleanup, forged target protocol messages and cross-owner reads. Verify the installed TS↔Rust path with Python absent.

**Acceptance.** Real child-process fixtures verify workspace ownership, environment scrubbing, output clipping visibility, timeout/cancellation and descendant cleanup. On each advertised isolation profile, harmless out-of-scope write and network canaries are blocked. Lost cleanup, missing bounds, changed executable identity, untrusted config, and missing enforcement never yield a passing receipt.

### TV-03 — Stage independent candidates and apply only a fresh winner

- [ ] Build an immutable input manifest with exact paths, modes, and bytes for an explicit commit or approved working copy. Include the relevant config, lockfiles, tests/specs, data, and declared generated inputs. Explicitly capture admitted dirty or untracked files. Reject unsupported or unstable input rather than falling back to the commit. Record when a result is commit-only. TV-05c adds versioned unsaved inputs. Until enabled, explicitly exclude unsaved buffers and disclose disk-only coverage.
- [ ] Materialize each candidate separately from that basis. Use deterministic transaction preflight to produce an exact patch/postimage, with write scope confined to the candidate. Keep protected test expectations and verifier configuration outside the candidate’s mutation scope unless explicitly reviewed as part of a different check. Pack snapshots from supported Git checkouts first. Unsupported filesystem views fail visibly. Keep baseline and candidate build scratch separate.

- [ ] Close the race at [SDK dispatch](../../../sdk/src/run.ts#L6565) and [transaction admission](../../../sdk/src/tools/change-file.ts#L1292). The existing transaction inspects target preimages. Add a host-only, opaque, single-use verification basis reference to the internal call, outside model-supplied parameters. Bind owner, worktree, generation, approval expiry, exact patch and expected postimages, result IDs, required policy, tool binaries, configuration, approved environment identity, dependency manifest, protected specs/tests, generated inputs, directory membership, relevant absences, modes, link resolution and document versions. Use a sealed input closure or conservatively include the entire admitted tree. Unknown coverage disables verified apply.
- [ ] Under the same writer authority used by all cooperating mutations, lock the relevant read and write scope in canonical order, check generation and re-observe the entire basis immediately before durable admission, then hold protection through publication, postimage verification and journal settlement. Reject changed or revoked inputs before any write. Consume approval idempotently with the transaction ID. Never accept a caller-supplied “fresh” flag. Keep ordinary edits backward-compatible. A coordinator without the required exclusion capability must refuse verified apply.
- [ ] The no-write guarantee covers stale inputs detected at admission and cooperating writers. An external process may bypass locks. Document that limit, check dependency and destination state again after publication, report interference or uncertain writes explicitly, block credit and reconcile through transaction recovery. Avoid overwriting foreign changes during rollback. On cancellation or restart, inspect durable state and never replay an ambiguous write. Re-run required checks against the actual live postimages and collect independent review before credit.

**Acceptance.** A and B start with identical inputs and cannot affect each other or the source. Cover admitted dirty/untracked files, unrelated dirt, stale buffers, changed targets and a dependency-only mutation inserted after selection and before writer admission with unchanged target bytes. Require zero writes for the stale case. Race a cooperating writer after admission, simulate external interference during publication, swap a tool, change a glob match, revoke approval, restart mid-transaction and replay a consumed token. Assert serialization or refusal, honest recovery state, exact postimages and no live credit until fresh checks and review succeed.

### TV-04 — Record, compare, and retain evidence

- [ ] Issue host-owned records for the exact tool run and inputs, including supplied versus observed cases, parser completeness, platform/hardware or external target scope, and artifact hashes. Keep compact summaries plus authorized lazy reads of local artifacts. Use bounded, versioned private storage, redaction, atomic publication, and retention/cleanup. External artifact imports remain observations and can never mint native-run credit.
- [ ] Implement same-scope baseline comparison, **flake/non-determinism repeat-confirmation** (re-running a winning candidate on flaky/concurrent profiles before promoting it), and eligibility filtering before ranking. Distinguish pre-existing diagnostics from a newly failed check. Use cheap checks first, with candidate, wall-clock, concurrency, process, byte, and repeat budgets. Send only survivors to expensive checks. Keep benchmarks isolated from competing jobs. Reuse results only when the exact checked input closure and policy still match. Do not reuse old evidence where freshness is required.

- [ ] Own a common two-revision runner, ordered event reader and content store. Commit graph rows and durable artifact references atomically after digest checks. Authorize every read by active workspace, session, actor and purpose. Persist hashes and redacted selectors for environments and inputs, never credentials. Bound bytes, events, trace windows, concurrency, TTL and pinned retention. Support inspection, export previews, deletion, crash repair, migration and orphan cleanup. A missing artifact downgrades dependent claims. A historical reference can outlive the payload with an explicit tombstone.
- [ ] Record a deterministic queue order, shared budget reservations and terminal reasons for pruned, blocked and interrupted work. Resume by reconciling receipts and process ownership. Do not duplicate effects after reconnect. Repeat unstable winners under the same conditions and surface disagreement. Never select a convenient run from a flaky set.

**Acceptance.** Restart or compaction preserves authorized summary references without replaying work. Unreadable/oversized/truncated artifacts, changed config or toolchain, changed protected inputs, missing case counts, and incomplete runs stay non-passing. A pre-existing error remains visible even when the candidate introduces none. Redacted events do not leak raw artifacts across a worktree or a session.

### TV-05 — Integrate once across SDK, Base2, TUI, and CI

#### TV-05a — First PR, repair the diagnostic handoff

- [ ] The [hook producer](../../../sdk/src/tools/file-change-hooks.ts#L1703) parses diagnostics before truncation. [Base2](../../../agents/base2/base2.ts#L17316) clips failure text to 2,000 characters. Pass confirmed structured error records through the gate and serialized helpers into the existing `repair-editor` handoff with hook, code, range, snapshot, source identity and stable finding ID. Deduplicate identical records. Retain bounded text parsing only for legacy failures with no structured payload. Keep raw output private. Malformed, stale, refused, unavailable, warning-only or conflicting evidence cannot create a repair instruction. Keep independent blockers in mixed results.
- [ ] [Diagnostic paths](../../../sdk/src/tools/language-diagnostics.ts#L96) can be relative to the [verified hook root](../../../sdk/src/tools/file-change-hooks.ts#L1974). Preserve path provenance, resolve once against the validated `validationRoot` or verified repository root and canonicalize to repository-relative scope before [constructing writable paths](../../../agents/base2/base2.ts#L6630). Check approved ownership and source version again. Reject ambiguous origins, traversal, symlink escape, stale roots and out-of-scope paths. Never expand permissions from diagnostic text.
- [ ] Preserve [Base2’s correlated-mutation rule](../../../agents/base2/base2.ts#L6671). Record a source-cited no-op as unresolved and stop without an automatic rerun or credit. A correlated mutation triggers parent validation. Only fresh evidence can clear the relevant findings. No new tool, privilege, child launch or gate policy change.

**Acceptance.** Extend [Base2 tests](../../../agents/__tests__/base2.test.ts) and [hook tests](../../../sdk/src/__tests__/file-change-hooks.test.ts) with a real producer-shaped structured-only failure past the clip limit. Give both repository and nested crate a `src/lib.rs`. Only the nested span enters the write scope. Test stable IDs, legacy text, duplicate and malformed payloads, mixed missing-tool/compiler failure, path escape, warnings, stale roots, no-op and unrelated mutation. Assert exact rerun counts, no automatic clearing of sibling findings, serialized-helper parity and unchanged final gate outcomes.

#### TV-05b — Standalone service and proposal mode

- [ ] Base2 owns budgets, baseline and decisions. The [ordinary editor](../../../agents/editor/editor.ts#L56) has mutation tools. Enforce a separate host-side proposal profile at spawn and dispatch, including nested delegation. Allow only bounded approved source/evidence reads. Deny terminal, writes, tool expansion, child escape and implicit execution. Return a versioned `PatchProposal` carrying basis ID, hypothesis, diagnostic IDs, authorized paths, preimage hashes, exact edits, expected postimages and trade-offs. Validate schema and size, reject overlapping or out-of-scope changes and recompute the diff and hashes in scratch. Test attempted writes, forged basis, protected tests and malformed patches. Use at most one editor delegation in TV-06, with no new standing agent.

| Agent | What changes and what it buys us |
| --- | --- |
| `file-picker` and `editor` | Keep the picker's [retrieval receipt](../../../agents/file-explorer/file-picker.ts) as a **discovery** result, even when complete. Base2 reads the actual source and uses `get_build_targets` / `get_affected_tests` on exact proposed or confirmed changed paths. For verification, prefer the resolved owning package over the editor's [path-based command suggestions](../../../agents/editor/editor.ts#L1570). A nested Rust package under `packages/` must not inherit a Bun command just because of its directory name. |
| `debugger` | Give it the failed check's source range and diagnostic or named-case identity before involving another process. Keep Cargo diagnosis source-only in the pilot. Don't widen its [existing replay allowlist](../../../agents/debugger/debugger.ts#L31). Give it a bounded trace window (TV-08/16). Two different failures with the same exit code are not reproduction of the original symptom. |
| `test-writer` | Reuse its existing [criterion ID, path, and literal test name](../../../agents/test-writer/test-writer.ts#L59). The parent matches those to actual executed cases from a supported runner, not to test discovery or a zero process exit. A filtered-out test earns no credit. Freeze new regression-test bytes before comparing implementation candidates. The writer gains no terminal permission. |
| `code-reviewer` | Attach a compact host-produced summary to the independent review of the exact live post-apply snapshot. Show what ran and what didn't. Keep candidate observations separate. [`get_change_review_bundle`](../../../sdk/src/tools/get-change-review-bundle.ts) still supplies source scope. The reviewer still needs its own reads and verdict. A passing check never overrides a blocking review. |
| `compatibility-reviewer`, `performance-specialist`, `integration-agent` | Enrich existing roles only when the relevant check exists. Compatibility (TV-07/10) names which export and consumer broke. Performance (TV-12) separates measured, comparable changes from static suspicions. Integration after TV-03/04 checks the **combined** bytes when requested. Two independently passing patches don't validate their combination. No automatic specialist shell runs. |
| `basher` and `context-pruner` | Keep [Basher](../../../agents/basher.ts) for general terminal work and its current execution receipts. Route approved verification recipes through the SDK instead of asking Basher to interpret the same check again. Retain an authorized result reference in host state rather than asking the [pruner](../../../agents/context-pruner.ts) to preserve raw logs or recreate evidence from prose. |

**Tools and surfaces**

- [ ] Keep `run_file_change_hooks` as the current programmatic gate executor. Keep `run_targeted_validation` for configured hooks on the live snapshot. Its `artifact_kinds` remain labels, not check selectors. `review-runtime` remains an operator command that produces observations, not a replacement gate. LSP can suggest a fix or identify a span, not certify the build.
- [ ] Implement one SDK execution entrypoint (`verify_project` for the agent path) shared by all languages. Start programmatic-only in Base2 via [`spawn-contract.ts`](../../../agents/base2/spawn-contract.ts). Accept a registered recipe and host-scoped baseline/candidate references, never free-form shell. Add `read_verification_result` for readers needing details beyond the compact summary, including bounded, authorized diagnostics, executed tests, comparison details, or a trace window. A result ID alone grants no access. Don't add either tool to every child's roster or widen PLAN or untrusted project execution.
- [ ] Expose `openbuff verify --json` and a standalone `/verify` view over the same model-free service. Include discovery, operation, immutable basis, progress, coverage, alternatives, redacted evidence links, next actions, cancellation and stable terminal codes. Document CLI exits for satisfied, failed, incomplete/unavailable, refused, cancelled and invalid request. Separate human output from machine JSON. Opening a result launches nothing. Require a separate approved action for apply. Keep checks advisory by default. A project can require a fresh live adapter check in addition to hooks and independent review. Preserve `openbuff run --require-gate` semantics.

**Acceptance.** Exercise a fixed result through the SDK, compiled/headless CLI and TUI, then repeat with the real TV-06 Rust receipt. Viewing a result launches nothing. Assert no new shell/edit privileges for children and no duplicate check on the same basis just to hand evidence to a reader. Stale or imported results cannot enable apply. A fresh scratch result can inform candidate selection but cannot authorize an edit or supply live gate credit. For the focused comparison against today's repair loop, track actionable locations delivered to `repair-editor`, repeated check launches, repair spawns, and raw log bytes sent to the model. Count the required fresh post-apply check separately, not as a duplicate.

#### TV-05c — Fresh Workspaces integration

- [ ] Deliver the verification portions of [Fresh Workspaces](../fresh-workspaces/PLAN.md#L207) independently. P8 and P9 are partial. Bind diagnostics to Problems by document version, exact evidence threads to Changes, and deduplicated actionable blockers to Workboard. Implement the required projection ports with the corresponding workspace surfaces, including stale, denied, unavailable and dismissed states. No panel action grants authority. Missing ports leave standalone verification usable.
- [ ] Bind approved unsaved inputs to immutable buffer bytes and versioned saves. Require the exact document version at guarded application. Refuse ambiguous mixed buffer/disk commits. Implement P10 host identity and disconnect/reconnect without replay and P11 capability-scoped Workspace Extensions using the same version negotiation, revocation and redaction. Exercise real mounted and packaged terminal flows, keyboard navigation, narrow layouts and stale navigation. Unsupported hosts cannot claim parity.

**Acceptance.** Test standalone use with every panel absent, then each real projection with rename, concurrent buffer edit, stale thread, duplicate event, cancellation, restart, remote disconnect, foreign host and revoked extension. No duplicate execution, dropped blockers or silent acceptance. Complete all integrations for TV-20c.

### TV-22 — Turn failures into bounded experiments

- [ ] Implement an SDK state machine shared by Base2 and scripted requests. Persist task, hypothesis ID, predicted discriminating observation, derivation parents, protected oracle, budget reservations and stop reason. Freeze source, failure signature, required checks, ranking rules, objective and assumptions before experimentation. Reproduce the baseline or report exactly which premise remains unknown.
- [ ] Generate alternatives from compiler constraints, witnesses, affected consumers and recalled strategies. Validate each proposal independently. Deduplicate by canonical postimage and check basis, retain distinct rationales and run cheap elimination before expensive checks. Check independent candidates on the same frozen corpus. A newly discovered regression creates a new comparison revision and invalidates rankings until all survivors are rerun.
- [ ] If all fail, group failures by predicate, identify new information and propose a genuinely different hypothesis using remaining budget. Count every round against global candidate, delegation, token, cost, wall-time, process, storage and repeat limits. Stop on success, no new information, cancellation, budget exhaustion, stale basis, missing authority or unavailable required oracle. Report each rejection and unknown. Never relax the property, gain permissions or retry a refused effect.
- [ ] Rank only eligible survivors by the declared objective, uncertainty, risk and reviewable scope. Show ties and abstain when comparisons are incomplete. Present the exact diff, rejected alternatives and remaining limitations. On approval use TV-03, fresh live validation, independent review and TV-23 terminal feedback. Rejection, conflicting review or new live failure prevents success and becomes a separate outcome.

**Acceptance.** First round produces two distinct failures. The next explanation uses a specific new diagnostic and wins on the third patch. Repeat with all failures, equivalent patches, a flaky apparent winner, exhausted budget, malicious oracle weakening, user rejection and live-only failure. Verify exact attempt counts and reasons across restart. Deterministic replay uses a fixed proposal stream without a model.

### TV-23 — Connect repository intelligence and learning in both directions

- [ ] Integrate with the [intelligence service and generations](../repository-intelligence-completion/PLAN.md#L169) and [memory contracts](../repository-intelligence-completion/PLAN.md#L227). Those are planned interfaces. Implement the verification ports and production bindings here, including the minimum missing producer/consumer operations if the companion work has not landed. Use one authoritative index, memory store and retrieval path. Keep an explicit degraded discovery mode with direct file reads, incomplete impact coverage and no inferred completeness. A stub or fallback cannot satisfy this integration gate.
- [ ] Before planning, request the exact repository, worktree, generation, overlay, symbols, dependency closure, build owners, impacted tests, known consumers, past failures, constraints and applicable procedures. Verify selectors against current bytes. Deliver one bounded role-specific packet per actor with provenance and uncertainty, respecting the [existing preparation budget and deduplication rules](../repository-intelligence-completion/PLAN.md#L258). Stale or missing data triggers scoped rereads. A recall cannot satisfy a current check.
- [ ] Publish host-attested relations from source, symbol, contract and test to artifact, diagnostic, executed case, witness, candidate and outcome. Resolve reverse queries from a failed consumer to the producing change. Keep speculative scratch relations separate from live facts. Key by generation, dependency and policy. Invalidate only affected edges on change and recheck lagging cursors on read. Keep evidence storage outside indexed inputs. Writing progress or learning must never dirty the source index or trigger a refresh loop.
- [ ] After the canonical terminal outcome, send a redacted episode through the [transactional outbox](../repository-intelligence-completion/PLAN.md#L248), keyed by task, terminal event and extractor version. Include failed alternatives, root-cause evidence, conditions, live receipts, independent review, cost, uncertainty and invalidators. Record incomplete or rejected outcomes honestly. Keep inferred explanations unverified. Promote scoped semantic facts and procedural strategies only with supporting evidence. Deduplicate retries, retain contradictions and handle correction, supersession, expiry, forgetting, pins and backup retention. No raw payload or cross-worktree disclosure. Extraction failure cannot roll back the task.
- [ ] Expose evidence, history, revalidation, correction, forget, strategy comparison and revert through SDK and memory views. Use TV-33 for offline policy promotion. Stronger history can prioritize a hypothesis within a budget. It cannot modify checks, execution permissions or review. Use fixed defaults when memory is disabled, sparse, poisoned, stale or unavailable.

| Episode | Reusable decision and invalidation example |
| --- | --- |
| Borrow conflict | Try a narrower lifetime for the matching conflict. Recheck ownership graph and compiler flags. |
| Consumer break | Investigate a named downstream reader. Invalidate on export, generated binding or consumer change. |
| Optimization | Try a transformation for the measured workload. Rebaseline after device, data or runtime drift. |
| Formal counterexample | Revisit the violated invariant and replay mapping. Recheck assumptions after a model change. |
| Migration | Rehearse the observed blocking transition again under the current engine and load. |
| Concurrency | Replay the ordering behind the failure. Discard applicability when the protocol changes. |

**Acceptance.** Run real CLI and SDK sessions A and B with different wording and a fresh child. A records failures and a verified repair. B discovers the affected dependency, proposes the relevant strategy and executes fresh checks. Change only a dependency, revoke a receipt, inject conflicting histories, disable learning, interrupt delivery, restart and forget. Assert selective invalidation, abstention, single delivery, no double credit, bounded preparation and no index generation churn on an unchanged checkout.

## Four mandatory end-to-end pilots

### TV-06 — Rust borrow repair

- [ ] Limit the pilot to one resolved Cargo package/target/feature configuration, one qualified host profile, and at most three distinct candidate patches. Parse `cargo check` JSON into linked spans and suggestions. Try alternatives such as narrowing a borrow, reordering work, or cloning. Run selected tests on survivors with a supported runner report. Without observed cases, report compile-only evidence and leave any required test check unsatisfied. Rank eligible patches by required checks and then reviewable change size or trade-offs.

- [ ] Use a two-round fixture with two rejected patches and one remaining attempt. The parent may construct a revised candidate within the original three-patch budget without another delegation. After TV-12, compare measured costs of cloning and narrower borrows on correct survivors. Explain the transformation and persist the evidence-backed lesson after live review.

**Acceptance.** A fixed fixture has a baseline borrow diagnostic, a proposal that doesn’t compile, a proposal that compiles but fails a test, and a passing winner. Show each reason, keep the checkout unchanged until apply, and record named tests. Missing Cargo, changed features, or incomplete output makes the result ineligible. Full borrow explanations are TV-19, not a prerequisite for this pilot.

### TV-07 — TypeScript public API compatibility

- [ ] Build baseline and candidate declarations for the same package export scope. Normalize API Extractor reports and compile the same old consumer fixtures against both, with pinned compiler/package settings. Report what broke for named consumers. Make semver advice follow configured project policy, not diff size.

**Acceptance.** Test no-op and compatible addition, a removed or narrowed type used by a consumer, and failed extraction/consumer setup. Include the packed SDK as an early real package/consumer case, borrowing setup patterns from `sdk/scripts/verify-installed.ts`. Do not claim universal consumer compatibility.

### TV-08 — HDL first-divergence debugging

- [ ] Import or generate bounded VCD artifacts from a controlled Verilator/Icarus fixture. Define clock, reset, selected signals, timebase, and unknown-value policy before comparing. Report the first differing cycle and signal with a source or waveform link when available. Use TV-04’s bounded artifact reader and add waveform navigation.

**Acceptance.** A no-op waveform matches, a planted logic change identifies the exact expected cycle, and incompatible alignment, missing signal, or truncated capture is inconclusive. Opening the recording runs no code and is not formal proof.

### TV-08B — Repair a real cross-language contract

- [ ] Implement the [order-contract and C/Python scenarios](../body-capability-review-2026-11-05/SPEC.md#L141) under `test/fixtures/polyglot/`. For `order-contract` migrate JSON Schema v1 to v2 with required `sourceRevision`. Discover the Python batch producer, Rust service, generated TypeScript client, generators and fixtures through dependency edges and confirm against a separately authored expected ownership manifest. Include a consumer discoverable only through generated binding metadata. Incomplete discovery blocks the combined claim.
- [ ] Pin old and new schema, generator, lockfiles, binaries, bindings and payloads separately. Regenerate and compare the checked-in outputs. Run Python unittest, Rust `cargo test --locked --offline` and the selected TS compile and execution checks. Send actual NDJSON from Python through Rust deserialization and serialization into the generated TS reader. Validate framing, schema and independently expected business values. Capture produced and consumed digests for each boundary, including generated modules. Transformations get new hashes linked to their inputs.
- [ ] Declare the compatibility policy before the run. Use a permissive v1 reader for extra fields and a strict v2 requirement. Test this matrix on both boundaries, then run all eight producer/service/client combinations with frozen independent revisions. Record where a missing field is rejected or lost. Keep expected observations distinct from required release directions.

| Producer | Consumer | Seeded contract observation |
| --- | --- | --- |
| Old | Old | Baseline succeeds |
| Old | New | Missing revision fails before migration handling |
| New | Old | Unknown field is accepted by the pinned v1 reader. Check forwarding separately. |
| New | New | Exact revision reaches the client after coordinated repair |

- [ ] Demonstrate a passing producer with a failing consumer. Generate coordinated candidates, including a versioned ingress adapter for legacy inputs using an approved authoritative revision lookup. Reject fabricated defaults and unknown revisions. When policy requires backward compatibility, rerun through the adapter and require preserved values. When a direction remains unsupported, show it explicitly and block any policy requiring it. Recheck the entire selected graph after approved application.
- [ ] In `c-python-abi` extend the [existing grouped hook control](../../../sdk/src/__tests__/run-targeted-validation.test.ts#L753). Compile one C library per revision in the producer. Deny build tools and C source to the Python consumer. Record the loaded binary identity and use `ctypes` to check layout, size, offsets, version and behavior. A consumer rebuilding its own copy earns no handoff credit.

**Acceptance.** Compare each edge to a host-observed digest and each outcome to a protected truth table. Substitute wrong bytes under an identical name, skip a load, mix scratch roots, use a stale generator, remove a tool, leave one consumer unmodified and cancel mid-graph. No such run certifies the joined change. A real combined repair passes all required directions and preserves negative controls.

**Pilot gate.** Each of the four delivers a stable no-op, expected rejection and incomplete attempt that cannot pass, matching SDK/headless/TUI outcomes, enforced cleanup and stale-apply controls where writes are supported. Report all four receipts for TV-20b. Other tracks can proceed independently.

## Shared investigation engines

### TV-32 — Convert counterexamples into protected regression tests

- [ ] Define a portable witness with property ID, source/model mapping, initial state, input bytes, ordered actions, seed, bounds, environment, expected behavior and failure signature. Bind the oracle to the original requirement or independently reviewed reference. Reduce cases by deleting actions and simplifying values while preserving dependencies, reachability and the same observed failure. Report the reduction budget and best reproducible size.
- [ ] Map witnesses to literal named tests through the existing test-writer contract and approved language harnesses. Replay against the unmodified implementation first. A model-only counterexample, unrelated exception, missing test, timeout or unstable reproduction stays labeled. Freeze confirmed tests outside candidate write scope. Require red baseline, green repair and red fault reintroduction. Show any test addition with the patch for review and include it in the live rerun.

**Acceptance.** Exercise a recorded input/action witness now and repeat with real property, temporal, relational, concurrency, formal solver and differential witnesses as each producer lands. Reject a self-fulfilling expected value copied from candidate output, reduced cases with a different failure, changed test bytes and filtered-out tests. Preserve source links from the final regression to the original trace.

### TV-24 — Find and shrink property failures

- [ ] Expose a common generator, precondition, reference state, transition, invariant and replay interface to every compatible adapter. Implement Python Hypothesis stateful rules, TypeScript fast-check command models and Rust proptest value/operation strategies. Record generator versions, examples, rejects, action depth, seeds, replay paths, shrink count and final concrete inputs. Use native shrinking followed by TV-32 replay. Avoid global minimality claims.
- [ ] Exercise an editor model with insert, selection, Unicode delete, undo, redo and branching history. Compare every step to an independent immutable reference. Use equivalent native harnesses and a real Openbuff editor integration.

**Acceptance.** Each engine finds a seeded history corruption, reduces it to a reproducible sequence, emits a named test and validates a repair. Replay the saved sequence after seed drift. Empty generators, excessive discards, unreachable preconditions and unstable failures remain incomplete.

### TV-25 — Model time, coordination and recovery with TLA+ / PlusCal

- [ ] Ship reusable models plus a schema for mapping supported application events to state variables, initialization, transitions, invariants, progress properties, fairness and environment assumptions. Translate PlusCal when used, record source and generated module digests, check non-vacuity and run [TLC](https://lamport.azurewebsites.net/tla/tools.html) over explicit bounds. Separate safety, deadlock and liveness results, including disabled checks, finite prefixes and cyclic counterexamples.
- [ ] Model competing worker leases, expiry, renewals, retries, cancellation, ordering, crash recovery and duplicate effects under explicit delivery assumptions. Apply the same machinery internally to multi-agent ownership, concurrent writers, approval and transaction recovery, index generation compare-and-swap and publication. Include stale owner completion, interrupted writes, delayed events, livelock and recovery progress after restart.
- [ ] Instrument host transitions and implement [trace validation](https://github.com/tlaplus/vscode-tlaplus/blob/master/resources/knowledgebase/tlc-trace-validation.md) with event IDs, ordering, allowed stuttering and missing-event detection. Validate real good and bad traces against the specification. Translate a model counterexample to TV-32 through a deterministic implementation driver. A conforming finite trace cannot establish universal liveness. A failed mapping is a modeling gap.

**Acceptance.** For each internal protocol and a separate scheduler, seed one illegal transition, show the failing invariant and ordered events, reproduce on actual code, then check repaired models and traces. Include a fair progress example, starvation cycle, impossible initial state, dropped event, unsupported mapping and exhausted exploration.

### TV-26 — Investigate reproducible concurrency failures

- [ ] Use Rust Loom for instrumented synchronization and bounded schedule exploration, Go [testing/synctest](https://go.dev/blog/synctest) for virtualized time and controlled synchronization, and Erlang Concuerror for supported actor interleavings. Qualify Elixir via a separately tested BEAM compilation and replay path. Record instrumented operations, uncontrolled calls, synchronization points, message IDs, time advances, explored schedules and limits. Do not infer exhaustive scheduling from virtual time or race-detector output.
- [ ] Correlate a normalized happens-before view with TV-32 replay. Exercise a Rust publication race in the Openbuff graph boundary, a Go timeout/cancellation race and an actor restart with delayed duplicate messages. Replay with explicit barriers or a deterministic event driver against the ordinary implementation.

**Acceptance.** Show the failing order, a nearby safe order and repaired behavior under both. State unmodeled operations, unsupported VM/library calls and truncation. A clean run on a different schedule cannot clear the original failure.

### TV-27 — Compare behavior across versions and languages

- [ ] Extend TV-04 with a typed timeline of input IDs, observations, causal order, logical clocks, source links, state projections and missing spans. Implement aligners by cycle, request, operation or frame. Declare tolerances, equivalent unordered events, controlled randomness and normalization before capture. Report the earliest supported mismatch, both values, surrounding events and uncertainty. Incomparable clocks, missing prefixes and capture gaps limit localization.
- [ ] Connect HDL signals, Python recordings, cross-language modernization, protocol messages and compiler-version comparisons to one read-only divergence viewer. Preserve raw authorized evidence behind redacted windows. Compare two implementations to an external expected output where available. Two matching wrong results do not establish correctness. Feed actionable differences to TV-32.

**Acceptance.** Plant a known cycle, assignment, decimal and message-order divergence. Test no change, different sampling rates, acceptable floating error, duplicate events, nondeterministic ordering and truncated recordings. Viewing historical runs executes nothing.

### TV-28 — Find structural violations with Alloy

- [ ] Translate a versioned repository slice into typed entities and relations for imports, forbidden boundaries, exclusive owners, database keys and deployment constraints. Preserve fact IDs, unresolved edges, assumptions, integer width and per-signature scopes. Use [Alloy](https://alloytools.org/spec.html) to test satisfiability first, then search for assertion violations on current and proposed graphs.
- [ ] Render a small violating subgraph and source paths. Distinguish an actual repository violation, a possible configuration and an inconsistent model. Validate a witness with a separate graph or configuration predicate and generate a real negative fixture through TV-32 where reachable.

**Acceptance.** Seed dual document owners, an illegal package dependency after refactor, inconsistent foreign keys and mutually exclusive settings. Exercise satisfying and unsatisfiable constraints, partial extraction, too-small bounds and timeouts. Never turn absence within scope into an unrestricted architectural guarantee.

### TV-29 — Make Datalog derivations useful across the repository

- [ ] Author versioned, stratified Datalog rules for dependency closure, affected tests, contract consumers, architecture violations and evidence provenance. Project pinned source and artifact facts from TV-23 with stable IDs. Maintain indexed deltas in Rust, retract deleted supports, recompute affected recursive components and invalidate dependent negation. Use a pinned Soufflé batch evaluation as an independent reference for the supported rule subset.
- [ ] Expose impacted entities, alternative derivations, supporting spans, rule versions and missing facts through `query_index` explanations and the TV-16 reader. Bound recursive proofs, deduplicate cycles, paginate large derivations and surface truncation. Negative conclusions require a complete declared domain. Keep unresolved imports and dynamic edges explicit. Feed affected roots to the planner as discovery hints.

**Acceptance.** Compare incremental, batch and hand-labeled results after add, rename, delete, edge reversal, cycle and alternate-path removal. A stale generation or incomplete negative predicate yields unknown. Measure update cost and show that querying evidence cannot republish the source index.

## Compiler, compatibility, measurement and verification profiles

### TV-09 — Expand compiler-guided repair and semantic refactors

- [ ] Add Swift 6 isolation/`Sendable` migration by module. Normalize Roslyn rename and extraction changes into guarded candidate diffs and validate with the project build and tests. Rank GHC typed-hole fits by expected type, constraints and available bindings. Synthesize competing expressions and verify each in the actual module with deferred errors disabled. Add OCaml, Elm, and Gleam exhaustiveness repairs under a check configuration that treats uncovered cases as failures.

**Acceptance.** For each language, a known compiler failure yields a scoped proposal, an invalid shortcut is rejected, and the winning proposal builds and passes configured tests. Cross-module edits and omitted generated/dependent inputs are tested explicitly. A clean editor buffer is not compiler evidence.

### TV-10 — Extend compatibility guards

- [ ] Add Buf baseline comparisons with explicit Protobuf compatibility mode, OpenAPI 3.x breaking-change checks with `oasdiff`, GraphQL schema and known-operation checks, WebAssembly WIT component-model interface compatibility with `wasm-tools` and `wit-bindgen`, and `abidiff` for C/C++ binaries with comparable architecture, build settings, symbol/type data and public scope. Use TV-04’s two-revision runner and join TV-08B for generated clients. Compare WIT worlds and signatures, regenerate bindings and exercise actual calls. Validate standalone JSON Schema with a dialect-aware validator and real payloads.

**Acceptance.** Per adapter, unchanged and compatible changes pass. A removed wire/API contract, invalidated operation, or known ABI break is reported. Missing config, incomplete operation corpus, missing binary metadata, and mismatched targets are disclosed or inconclusive, never broad compatibility claims.

### TV-30 — Rehearse Kotlin and Java binary upgrades

- [ ] Build a baseline JAR, compile Kotlin and Java consumers against it once, capture their bytecode digests, and execute them with the old library. Substitute only the candidate library on an isolated runtime classpath. Verify loaded class origins, unchanged consumer hashes, JDK/Kotlin versions and dependency order. In a separate clean environment recompile and execute source consumers against the candidate. Report [source and binary compatibility](https://kotlinlang.org/docs/api-guidelines-backward-compatibility.html) separately.
- [ ] Replace a single-argument Kotlin API with a two-argument form with a default. Recompiled Kotlin source can pass while old bytecode fails with `NoSuchMethodError`. Include a Java consumer and a Java widening change, linkage checks for exported descriptors and behavior assertions. Restore the original method descriptor with a forwarding overload.

**Acceptance.** Replay the unchanged binaries against baseline, broken and repaired JARs. Show the method, descriptor and consumer. Reject accidental recompilation, missing consumer execution, shadowed libraries and incompatible runtimes. Passing this corpus establishes only the tested upgrade paths.

### TV-11 — Add runtime-checked repair and regression gates

- [ ] Add distinct ASan/UBSan/TSan C/C++ build profiles, Miri for Rust, Go race checks, and CUDA Compute Sanitizer. Use configured build metadata and existing local test workloads. Map reported findings back to the candidate and rerun that scope (with repeat-confirmation for non-deterministic race/concurrency suites). Tie any Rust `SAFETY` explanation to the actual invariant and evidence, not to Miri alone.
- [ ] Add Rust feature-matrix checks with `cargo hack`. Report tested configurations and distinguish a small failing set from a proven minimum. Add PIT mutation comparisons on a fixed code/mutant scope, with independently observed non-skipped cases, showing which new tests killed previously surviving mutants.

- [ ] Keep [Dialyzer](https://www.erlang.org/doc/apps/dialyzer/dialyzer.html) as a static Erlang/Elixir profile with pinned PLT inputs and warning comparison. Separately use TV-26 for supported actor interleavings and inject child crashes into real supervision trees. Assert restart strategy, intensity, message handling and state recovery.

**Acceptance.** Clear a seeded instrumentation finding only after an observed rerun of the same workload. Require nonzero named tests where tests are the criterion. Check static analysis coverage by module and rules, feature coverage by configuration, and actor recovery by events. Include non-monotone feature failures, incomplete matrices and changing or removing a mutation target. No global absence of races or undefined behavior follows from the observed executions.

### TV-12 — Add a measurement harness and optimization adapters

- [ ] Define metric, workload, output-equivalence check, hardware/runtime, warm-up/repetitions, comparison threshold, and uncertainty before a run. Use paired repetitions and report sample counts/dispersion. Do not promote a patch based only on an escape-analysis note, changed plan, or single favorable sample.
- [ ] Deliver Go escape explanations plus `benchstat` allocations, GPU throughput and profiler-counter comparison, Julia JET/type and allocation comparison, Rails N+1 query counts, SQL plan and timing comparisons on a selected test dataset, Haskell heap/retainer measurements, and Flutter frame-time comparisons. SQL analysis that executes a query requires an approved test database and separate effect policy.

- [ ] Use TV-22 to turn measured hotspots into competing optimizations. Freeze the objective, error tolerances and resource limits. Reject correctness failures before timing. Reserve fresh confirmation inputs to avoid tuning to one benchmark. For Julia correlate JET inference and allocation sites with warmed measured allocations. For CUDA require device identity, correct outputs and a separate sanitizer verdict before promoting a speedup.

**Acceptance.** Each profile has a known improvement, no-change/noise control, and wrong-output control. Input, output, tool version, or hardware mismatch invalidates the comparison. For profiler-only observations, show the finding without claiming a speedup.

### TV-13 — Capture behavior before modernization

- [ ] Capture approved inputs and outputs with reproducible identities and replay them on both versions. Support COBOL byte/packed-decimal and rounding checks, Fortran numerical comparisons with controlled compiler flags and tolerance, MATLAB/Octave comparison with explicit tolerances and toolbox availability, and array-language shape and tacit-to-explicit rewrites with seeded input cases.

- [ ] Use TV-27 to compare maintenance releases, compilers and cross-language replacements on the same corpus. Include COBOL→Rust decimal conversion, Fortran→Python numerical output, MATLAB→Octave and APL/J array examples. Preserve encoding, units, endianness, rounding and shapes. Localize the first supported mismatch and retain a reduced regression through TV-32.

**Acceptance.** Deliberate changes in decimal rounding, numerical output, or array shape fail the intended comparator. A preserved corpus passes. Missing inputs are visible, and a matching replay is not universal program equivalence.

### TV-14 — Check formal properties

- [ ] Freeze the property, assumptions, expected obligations, approved axioms, tool configuration and environment. Detect vacuity, ignored files, disabled checks, solver unknowns and unapproved changes. A revised specification starts a new comparison. Display witnesses in TV-04 and send replayable ones to TV-32.

| Profile | Required evidence and seeded control |
| --- | --- |
| Lean and Coq | Recheck named declarations with the kernel and audit assumptions. Reject unapproved axioms, placeholders and admitted proofs. Include TV-21’s authored eligibility theorem, a mutated reducer and cross-language parity tests. |
| SPARK/GNATprove, Dafny and Move Prover | Enumerate expected, discharged, assumed and unproved obligations with solver versions, timeouts and trusted boundaries. Break a postcondition and include an unsatisfiable precondition control. |
| Kani and SymbiYosys | Record harness, reachable covers, unwinding, depth and mode. Plant an in-bound violation and one outside the chosen depth. Distinguish bounded search from completed induction. |
| Solidity/EVM | Record Forge stateful invariant fuzz runs, calls, rejects and seeds. For Halmos report symbolic path coverage, limits and unsupported paths. For [Slither](https://github.com/crytic/slither) record static detector scope and findings. Use separate planted violations and a clean control for each. |

**Acceptance.** Each profile needs a valid outcome of its own kind, a detected violation and an incomplete or unsupported case. A clean scan, finite fuzz run or bounded absence cannot satisfy a proof requirement. Demonstrate that a real counterexample replays on the target when a mapping exists and that unmapped cases retain only the original claim.

### TV-15 — Preview infrastructure and build-system changes

- [ ] Normalize Terraform plan JSON with replacements/deletions and selected workspace/state identity. For Kubernetes, compare rendered resources and validate them offline or against an explicitly selected server dry-run. Do not apply. Redact plan/state/resource values before they reach summaries.
- [ ] Use Bazel action/dependency information and Make dependency data to find suspect edges. Confirm changes with a clean, isolated rebuild under a declared cache policy. Report a missing dependency as observed only when the configured experiment establishes it.

- [ ] Rehearse migrations only on disposable, approved, isolated clones with pinned engine, schema, scrubbed dataset, old/new client queries, concurrency mix, workload and predeclared latency, failure and blocking budgets. Capture waits, lock holder, duration, errors, throughput, resulting schema, data checksums and read/write invariants. Rehearse rollback or restore after interrupted work and check recovery with both client versions. Flag irreversible changes. Never apply to a production target or issue a general zero-downtime guarantee.
- [ ] For [PostgreSQL](https://www.postgresql.org/docs/current/explicit-locking.html) observe `ACCESS EXCLUSIVE` DDL separately from writer blocking by a non-concurrent index build. Exercise a concurrent alternative with its transaction constraints. For [SQLite](https://www.sqlite.org/lang_transaction.html) exercise single-writer contention, busy handling and reader behavior under WAL and rollback journals. Map findings to actual engine semantics.

**Database acceptance.** Reproduce a blocked workload, data-losing drop, recoverable interruption and safe staged migration on each engine. Missing workload, failed rollback, unavailable telemetry or mismatched versions prevent a favorable rehearsal claim. TV-12 shares the workload identity for timing comparisons.

**Acceptance.** Known destructive plan changes and Kubernetes admission problems show the correct target and reason, with no deploy path. Unavailable credentials/admission stay unknown. A clean build exposes a planted missing dependency that a warm build hides. Incomplete graph evidence alone is not a pass.

## Recorded execution, runtime investigation and focused tools

### TV-16 — Explain provenance, recorded execution, types, and payload drift

- [ ] Render TV-29 Datalog derivation trees, Racket macro expansion and contract blame, Scala resolution traces, and Ruby method origins. Use the TV-04 artifact reader and TV-27 timeline. For Python time travel, instrument only selected executions and watched state, recording frames, event order, and capture gaps. Read backwards over the recording without executing the program again or claiming an unrecorded value was known.
- [ ] For Python runtime-informed typing, collect argument/return types in selected tests with `sys.monitoring` where supported and scoped frame-aware instrumentation as needed. Propose annotations and use configured mypy or Pyright plus tests. Add **Python ML/scientific symbolic tensor shape, dtype, and device-placement verification** (`jaxtyping` / `beartype` / `torch.export` symbolic shape tracing) to catch broadcasting and device mismatches before GPU runs. For TypeScript/Zod drift, check approved, scrubbed samples against the selected schema and emit exact mismatch locations and counts. Sample evidence stays distinct from a contract.

- [ ] Preserve observed Python paths separately from inferred types. Include counterexamples from held-out calls. Distinguish sample-time shape checks from symbolic range constraints and backend-specific device execution. Seed incompatible batch dimensions, dtype and device placement, a valid dynamic shape, an unsupported operator and an unseen branch. Require an explicit coverage gap for unsupported tracing.

**Acceptance.** Known facts/macro steps/implicit choices and method locations link to the actual evidence. Missing trace information is labeled. A Python recording identifies the expected assignment to `None` and refuses an answer outside its horizon. Test held-out input types and invalid annotations. Empty payload samples and missing schema execution cannot appear as no drift.

### TV-17 — Inspect runtime state, then add separately authorized live features

- [ ] Ship import-first readers for JVM heap retention paths, .NET blocked-thread chains, Kotlin coroutine dumps, BEAM traces, and captured REPL observations. Surface retention paths, stack frames, suspensions, or evaluation results only to the extent provided by the artifact. Source locations can be unknown.
- [ ] Add explicitly selected, owned development-process sessions for JVM/.NET/Kotlin/BEAM and working REPLs, with bounded read-only-by-default inspection, cancel/detach, target-instance identity, and visibility into attach effects such as pauses. Inspection grants no restart, debugger writes, evaluation, or code reload rights. Add opt-in development-only hot reload or REPL evaluation as a separate action with an exact preview and fresh approval. Classify restart-required changes rather than restarting implicitly.

**Acceptance.** Import works without attach privileges. A replaced target or missing consent refuses. Capture/cancel does not leak another process’s data or leave an owned probe running. Demonstrate supported and restart-required changes in a disposable live development session. Reading an old recording never contacts the process or replays an evaluation.

### TV-18 — Ship focused tools on the same service

- [ ] **PHPStan/Psalm ratchet** — track a pinned level and baseline, propose fixes, and fail on new errors rather than silently raising suppressions. **Import cycles** — expose typed directed import-only edges through `packages/indexer/` and the TV-23 graph authority. Report unresolved/dynamic coverage, compute cycle groups, then verify the candidate with build/tests. **Go interface extraction** — compute required operations with `go/types`, emit a consumer-side proposal, and compile/test it.
- [ ] **Shader portability** — compile each requested target and use known render/output fixtures where semantics matter. **Docker** — use TV-12 to compare BuildKit layers, cold/warm cache, and size across the same context without pushing an image. **LaTeX** — map compiler log warnings to source, rerender the candidate under a bounded profile, and compare page/reference outcomes rather than certifying layout quality from a successful exit.

**Acceptance.** Cover PHP level regression, a known directed cycle with unresolved cases, Go pointer/value receiver and generic cases, a shader target mismatch, a controlled Docker cache/size change, and a fixed LaTeX reference/layout warning. Skip unsupported targets visibly. Every patch uses the same snapshot/apply path.

### TV-31 — Refactor Godot scenes with GDScript

- [ ] Extend [GDScript discovery](../../../common/src/util/language-capabilities.ts#L538) and [Godot asset references](../../../packages/indexer/src/asset-refs.ts#L151) with indexed `.tscn`, `.tres`, script, inherited scene, exported resource, node-path and signal edges. Confirm selected dependencies with [SceneState](https://docs.godotengine.org/en/stable/classes/class_scenestate.html) and live instantiated nodes in an isolated [headless Godot](https://docs.godotengine.org/en/stable/tutorials/editor/command_line_tutorial.html) fixture. Identify unresolved dynamic paths and imports.
- [ ] Propose a coordinated rename with reference, signal and resource repairs. Refresh imports in private scratch, instantiate affected base and derived scenes, assert resource identity, emit the expected signal and count the actual callback. Limit frames and report missing engine, editor plugin or renderer requirements.

**Acceptance.** A textual rename parses while an inherited reference or callback fails. Show the broken path and repair it without changing unrelated same-name nodes. Require the callback exactly once, correct exported resources, no new load errors and a fresh live rerun. Empty scene discovery and timed-out startup are incomplete.

## Rescoped features — build the useful, supportable version

### TV-19 — Observe checkpoints and effects without claiming hidden state

- [ ] **TypeScript type stepper** — use the Compiler API on a version-pinned program to show actual types at named checkpoints. Use controlled conditional/mapped-type probes for reconstruction. Distinguish observed compiler output from reconstructed steps. Don’t invent an exact internal instantiation trace.
- [ ] **Zig `comptime` explorer** — instrument a separate scratch compile with targeted `@compileLog` probes. Show observed values/types at that point. A deliberate logging diagnostic is not a candidate build result. Compile the uninstrumented candidate independently.
- [ ] **Rust borrow explanation** — start from actual compiler spans, labels, and suggestions. Import optional version-pinned NLL/Polonius facts when the selected toolchain can supply them. Label any derived explanation. Unsupported facts don’t block ordinary borrow repair, and facts aren’t a substitute for compiling the actual patch.
- [ ] **Shell side-effect observation** — run only an explicitly selected local script under real filesystem/network containment with scratch storage, then capture bounded tracing evidence of the run. Show observed and blocked effects separately and label uncaptured areas. No permissive fallback, no replay on the live system, and no prediction of all possible future side effects.

**Acceptance.** Known examples distinguish direct observations from inferred steps and decline unsupported requests. Zig cannot mark a logging-only run as a successful build. Rust remains useful on stable without optional facts. The shell fixture records allowed scratch effects and blocked outside effects on an enforced host. Missing containment refuses the run.

## Acceptance and rollout

### TV-33 — Measure repair quality, cross-language behavior and learning

#### TV-33a — Freeze the baseline before tuning

- [ ] Add a versioned task manifest, model-free runner and paired agent evaluation under `evals/buffbench/`. Preserve the pre-TV-05a hook/repair implementation and checkout digest. Record local changes and pin model, provider settings, task, basis, allowed permissions, resource ceilings, tools, hardware and seeds. Separate development, held-out repositories and chronological follow-up tasks. Freeze external oracles and release thresholds before runs. Prevent fixture answers, future episodes and candidate outputs entering the baseline.
- [ ] Run matched pairs in randomized order with at least three trials per task per arm, clean isolated memories and matched warm/cold cache conditions. Compare current hooks, structured handoff only, single candidate, adaptive candidates with memory off, and adaptive with scoped learning. Include a fixed-policy arm and a stale or misleading history arm. Keep chronological memory only inside its assigned experiment. Separate deterministic conformance from model variance.
- [ ] Report counts and denominators by profile, language, host and tier. Track independent task success, false passes, false rejections, coverage, actionable spans, affected-consumer recall, actual handoff coverage, shrink/replay success, candidate and approved-apply outcomes, live regressions, duplicate launches, repair spawns, repeats, raw model bytes, tokens, cost, p50/p95 time, CPU, peak memory and artifact storage. Report uncertainty using paired task-level intervals with repository grouping. Include skipped, missing and aborted trials with reasons. Never count missing evidence as success.

#### TV-33b — End-to-end scheduler and learning acceptance

Use a scheduler that sometimes performs the same job twice. Protect the external effect log and independent expected result. Seed lease expiry between a worker obtaining ownership and completing an effect. Give both workers a path to execute the same job.

1. Resolve scheduler, storage, retry handlers and dependencies through the index.
2. Retrieve a prior scoped investigation and current constraints. Check whether they still apply.
3. Model claim, expiry, reassignment, effect, completion, cancellation and recovery with explicit assumptions about the effect sink.
4. Use TLC to find the duplicate-effect sequence. Distinguish lease ownership from actual effects.
5. Translate the witness into an executable barrier-controlled regression and minimize it.
6. Reproduce two effects on the unmodified implementation and freeze the named test.
7. Try competing repairs including a longer timeout, owner validation and an atomic idempotency-key strategy backed by the fixture sink.
8. Recheck safety, progress, implementation traces, the regression, nearby schedules, crash recovery and independent tests. A patch that prevents all processing fails progress.
9. Compare throughput and tail latency only for correct candidates under the same workload.
10. Present the selected diff and rejected alternatives, model bounds, sink assumptions and remaining failure modes. Abstain if no candidate meets the policy.
11. Apply only the approved choice with TV-03. Independently verify the live checkout, one effect per completed job and successful recovery under the tested conditions.
12. Persist the verified lesson. On a differently worded task in a new session, require relevant retrieval and fresh execution. Change sink semantics or revoke the evidence and require abstention from the old procedure.

**Acceptance.** Require this complete run, a memory-disabled run, a dependency-only stale apply, untranslatable witness, failing live check and poisoned-history control. Evaluate all four pilots, each expanded profile and the internal models against independent fixtures. A simulated tool run can exercise control flow only.

**Promotion policy.** Require zero false passes on seeded negative controls, zero unauthorized effects, zero lost user edits and no regression on existing mandatory gates. Publish per-profile resource ceilings and fail promotion on any breach. For claims of improved agent strategy follow the [shared learning thresholds](../repository-intelligence-completion/PLAN.md#L254). Require at least 30 matched tasks across at least five repositories per promoted task class and a positive lower 95% confidence bound on paired success improvement, or equal or better resolution with significantly fewer calls and no additional regressions. Freeze the policy before held-out confirmation. For call savings require the upper 95% confidence bound on the paired change in calls to be below zero. Cap trusted online ranking changes at ±10%, damp sparse estimates and restore fixed defaults on harm, drift or revocation. With insufficient evidence keep the profile available only at its qualified level and make no improvement claim. Require demonstrated beneficial reuse and correct abstention to close learning acceptance.

### TV-20 — Qualify every supported profile and measure the change

- [ ] For each recipe, publish a support row with tool/adapter version, OS/runtime and hardware requirements, effect class, isolation and input coverage, claim supported, and known limitations. Use parser golden fixtures and real tool fixtures for every claimed support profile. Positive, seeded-negative, and missing/incomplete controls are mandatory. A skipped or simulated profile is not a tested native profile. Stage tool/license/device-dependent checks on explicitly configured development or CI hosts.
- [ ] Extend source and packed-consumer validation. Use unit/contract tests in `common/` and `sdk/`, process and snapshot integration tests, Base2’s offline lifecycle fixture, mounted/terminal CLI flows, and SDK packed-consumer checks. Exercise changed tools/config, stale apply, missing data, exact case accounting, interruption, cleanup failure, truncation, and redaction in the full path. Run affected package tests and typechecks, then the existing CI-local gate from `docs/development.md` and documented acceptance lanes in `docs/testing.md`. Keep new wire fields versioned/additive.

- [ ] Roll out check-only first, then candidate preview/approved apply, then opt-in required checks. Enable live observation/reload profiles independently and last on each qualified host. Keep the feature flag reversible per profile. Turning it off leaves existing hooks, review, and legacy commands intact and leaves retained evidence viewable as historical data.

#### TV-20a — Independent qualification and operations

- [ ] Add root scripts `verify:conformance`, `verify:integration` and `verify:bench` in this workstream, with profile, host, fixture and receipt selectors. The first runs the TV-01 kit, the second exercises cross-component joins and packed clients, and the third invokes TV-33. Fail a requested native lane on a missing runner, silent skip or unobserved required unit. Keep a fast schema/fixture suite in default CI and run real native matrices on approved OS, hardware and license hosts. Retain signed or locally integrity-checked manifests for exact build, tool and input digests.
- [ ] Add versioned migrations and rollback tests for recipes, schema, SQLite lineage and memory references. Back up private state, migrate transactionally, preserve historical evidence as read-only on downgrade, reject unknown writers and recover interrupted upgrades. Document discovery, setup, effects, supported versions, CLI examples, API and event schemas, exit codes, privacy, retention, troubleshooting and rollback in SDK and CLI docs. Test with no optional runtimes installed.
- [ ] For each claimed profile publish the four language-selection answers, package, owner, platform, supported versions, host requirements, required predicates, expected units, resource budgets, exact CI invocation, receipt location, exclusions and rollback command. A missing profile remains visible and blocks that profile’s release. Qualification requires an independent positive, planted failure, unavailable case and partial-output case with the relevant real engine.

**Implementation validation commands.** Start with the first two test files for TV-05a. Run the remaining existing checks on the integrated changes, including the [packed SDK and compiled CLI lanes](../../../docs/testing.md#L218) with real retained artifacts. Use a clean validation worktree for the [CI-local regeneration check](../../../docs/development.md#L87). These commands are planned checks.

```sh
bun test ./sdk/src/__tests__/file-change-hooks.test.ts ./agents/__tests__/base2.test.ts
bun test ./sdk/src/__tests__/run-targeted-validation.test.ts
bun run typecheck
cargo test --manifest-path rust/Cargo.toml --workspace --locked --offline
bun --no-env-file --no-install run ./cli/scripts/prebuild-agents.ts
bash scripts/run-offline-base2.sh
bun run check:ci-local
```

#### TV-20b — Core release

- [ ] Require TV-01 through TV-04, TV-05a, TV-05b, TV-21 through TV-23, TV-20a and four pilot receipts on their named hosts. Demonstrate the complete repair, live review and second-session learning path. Require parity among SDK, standalone TUI, compiled CLI and CI results. Keep unrelated expansion profiles independently releasable through TV-20a. Disable one profile during an active run and verify safe cancellation, preserved history and unchanged legacy behavior.

#### TV-20c — Definition of complete

- [ ] Reconcile every row of the delivery table and every named language, internal component, product tier, pack, OS backend, profile and required join against the support manifest. Require implementation, documentation, real positive and negative evidence, a visible incomplete state and a tested rollback for each. Exercise the full Fresh Workspaces integration, intelligence and learning bindings, all four pilots, scheduler demonstration and cross-language benchmarks. Include a final inventory of gates, receipt IDs, measured results and limitations.
- [ ] Block closure on missing profiles, skipped native fixtures, placeholder ports, untested hosts, unresolved mandatory claims or missing evidence. Report missing prerequisites as unavailable and withhold qualification. Optional installation affects user setup only. No listed capability is deferred beyond this plan.
