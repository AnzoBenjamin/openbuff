# Openbuff agent and tool reliability — remediation plan

**State:** Local implementation and acceptance complete. **Audit basis:** `6d5364de3`.

**Verified progress:** Bundled SDK fixtures exercise real scoped editor/test/doc handoffs, verified no-ops, resumed writer groups, receipt-backed diagnostic repairs, blocked nonconvergent hooks, and exact native reviewer reads. The bundled Execute Plan fixture persists a claim, rejects foreign scope and an unissued checkpoint, completes against confirmed validation/review, and claims the next task on a fresh run without replaying edits. Read-only advisory review attests a joined commit comparison; unsupported scopes report an evidence gap instead of substituting a baseline. Runtime aliases, explicit MCP grants, supervision and detached settlement now have offline boundary controls.

**Current status:** All roadmap tasks have local evidence for their supported lanes. Final Linux verification includes a clean lock-backed SDK install on pinned Node, exact SDK and CLI archives, joined compaction/restart and concurrent cancellation controls, and complete workspace unit/integration schedules. Unsupported host/producer/platform cells remain explicit refusals or unverified; no hosted CI or publication occurred.

**Prior workspace verification (Bun 1.4.4, Linux; before the continuation above):**

- Workspace `bun --no-env-file --no-install run test` schedules: `agents` 1,487 passed; `packages/agent-runtime` 3,393 passed; `sdk` 7,162 passed/1 skipped; `cli` 5,043 passed/277 skipped; `evals` 423 passed; `scripts` 475 passed/1 skipped. No failures in those schedules. Live Deep was intentionally excluded. Workspace typechecks passed for `common`, `agents`, `packages/agent-runtime`, `sdk`, `cli`, `evals`, and `scripts`.
- Source proofs with T (below): `sdk/src/__tests__/shipped-base2-contract.test.ts` 11 passed after regenerating agents with `bun --no-env-file --no-install run ./cli/scripts/prebuild-agents.ts` (bundle sha256 `871f9e1c74815891bd9888599c3f12ccd637f95f0e0896927449bbe99d122e6b`); plan scope/recovery group 188 passed; reviewed/auxiliary/error recovery group 93 passed; scoped audit/librarian/worktree group 207 passed; targeted-validation/audit group 299 passed/1 platform skip; MCP group 86 passed. Selections overlap and are not a combined test count.
- Native browser fixture: set `P57_PARENT_NETNS` to the invoking namespace, `P57_CHROME_PATH=/usr/bin/chromium`, then use `unshare --user --map-current-user --net --keep-caps` with only `lo` up to run `bun --no-env-file --no-install run ./test/fixtures/body/browser-smoke.ts`. Four owned Chromium steps, screenshot hash, capture/log windows, and cleanup passed. The same executable in the unisolated namespace correctly exited `2` (unavailable). The four offline browser policy suites passed 81 cases.
- Exact Linux x64 SDK candidate: `(cd sdk && unshare -Urn -- bun --no-env-file --no-install run scripts/verify.ts)` rebuilt, checked types, packed offline, matched 44 archive members and extracted CJS/ESM/15-language/ripgrep controls, and verified copied loopback routes/missing child/configured hook selection. Archive sha256 `ca9f4d94007daf8e9edcf339015743255a6378fd2ddb80a31683b1e8b2bfee69`. Node 26.1.0 differed from the release pin; the consumer used existing workspace dependencies rather than a clean lock-backed install. No packed CLI, hosted CI, or release verification credit.
- Egress-isolated full SDK unit and SDK/CLI integration schedules passed (SDK integration 25/25; CLI integration 11/11). The successful `bwrap` runner created owned `/` and private mode-0700 `/tmp`, cleared ambient config, kept only loopback networking, and read-only mounted the installed Blender ROCm/SYCL libraries for the SDK unit lane. Earlier user-namespace-only attempts correctly refused unmapped or shared-writable ancestry. Native producers' fixtures now use a host-backed project view for targeted validation, configure an actual check for post-validation snapshot probes, and explicitly bind MCP routes before checking cancellation; the 276 targeted-validation branch cases and 139 MCP wire cases passed before the full SDK rerun.

No live application provider or hosted release was run. Native enforcement credit is confined to the recorded Linux controls (selected native terminal fixture and separately owned playback/browser lanes). The prior bounded 200-row recall probe measured a 4.2–4.7 ms indexed median over 24 repetitions per fixture; no cache was added.

This is the execution checklist for the entire [agent/tool audit](../audit-agent-tool-coverage-2026-11/AUDIT-REPORT.md), not only its top ten. The [coverage index](#finding-to-task-coverage) maps all 70 findings from the eight shards, including duplicates, and six additional gaps noted in those shards. Every planned change, prerequisite, verification requirement, and scope decision is in this file. The linked reports preserve the original evidence and line numbers.

## Target behavior

- A shipped orchestrator can discover and retain context, delegate a scoped change, review the exact retained bytes, run the checks the user required, and checkpoint or report the actual result.
- **Authority, execution, evidence and acceptance are different.** A tool name or a selected agent is not permission; a launched job is not a finished test; a completed agent run is not task acceptance; a waiver is not a pass; a successful write is not necessarily durable or independently reviewed.
- Keep the existing role split: read-only reviewers, separate writer/runner, host-owned approvals and process custody, no model-driven canonical memory promotion. Fix the contracts before adding agents. Do not widen PLAN, silently attach optional tools, enable untrusted inferred hooks, auto-install dependencies, or require a live provider to prove correctness.

## Execution and rollout rules

1. **Bootstrap:** The audited runtime cannot use its own `EXECUTE_PLAN` checkpoint tools reliably. Start P0/P1 with an operator-tracked task and normal reviewed PRs. Until P2.7 passes on an upgraded runtime, use this checklist for planning and keep externally verified PR/evidence links with the review; don't forge checkpoint receipts, use generic Markdown edits as proof of a validated task, or activate a session pointer just to start this work. After P2.7, exercise `/resume-plan` first against an owned fixture, then reconcile previously reviewed tasks by verified evidence, not by retroactively synthesizing run receipts.
2. **Small merges, test first:** reproduce at the nearest real boundary; add a negative and positive control. For additive protocol changes land readers/legacy projections before relying on new producer fields. Missing/legacy evidence is `unknown` unless there is a proven, versioned translation. Do not defer a false-pass assertion to the packed test. Security fixes may intentionally refuse a previously allowed unsafe action; document migration and test that rollback cannot re-enable a known misrepresentation or broaden authority.
3. **Ordering:** Do P0 and the P1 false-green/permission fixes first. After P1, use the task DAG; unrelated branches can proceed separately. Serialize changes to the serialized Base2 generator, shared evidence schemas, and generated ABI/type/bundle outputs. Bind evidence producers/consumers in the same PR or use an additive bridge with explicit missing state. Do not run concurrent writers on overlapping scopes.
4. **Test shorthand:** `T` means `bun --no-env-file --no-install test --isolate` from the repo root, with explicit `./` path arguments. Run focused tests including the new cases listed for the task, affected package typechecks from their own directories, then the appropriate CI schedule. For CLI suites use the documented native preload/isolation and `cd cli && bun run test`, not bare `bun test`. Use private temp repos, local loopback/scripted inference and owned process fixtures; fail if a case unexpectedly requests an external provider or an unowned effect.
5. **Evidence:** A task is done only when its acceptance conditions and negative controls pass and the exact command, artifact/build identity, scope, executed/skipped counts, and receipt/postimage evidence are recorded by the implementing PR. Missing toolchains/permissions/platform cells are unavailable or blocked, never passed. Treat new public behavior, trusted tool execution, dependency changes, and release/publish as separate operator decisions; this plan is not authorization to perform them.

## P0 — Baseline and reproducible contracts

- [x] P0.1 Seed a hermetic shipped-root contract harness and pin the known failures.
  - Touch: `agents/e2e/`, `sdk/src/__tests__/`, `test/fixtures/body/`, `.github/workflows/ci.yml`. Record the audit baseline/effective matrix and use real bundled definitions rather than always-accepting schemas. Build an offline scripted-provider fixture with a temp Git worktree, controlled hook/mutation/review receipts, exact negative oracles and a no-external-network barrier. Bring the existing fast deterministic gate subset into PR CI; add corrected assertions with each fix, not permanent expected-failure tests.
  - Acceptance: The baseline independently reproduces writer refusal, skip reported as pass, repeat-finding convergence, missing Execute Plan tools, and the PLAN-selection discrepancy; fixture failures expose the precise contract under test, and neither the setup nor a test starts a live provider request.
  - Validate: T `./agents/e2e/gate-lifecycle.e2e.test.ts` `./agents/e2e/gate-aux-ordering.e2e.test.ts` `./agents/e2e/editor-orchestrator-contract.e2e.test.ts`; run the new baseline controls.

## P1 — Stop false success and restore safe delegation

- [x] P1.1 Carry typed terminal and hook evidence end to end.
  - Depends on: P0.1
  - Touch: `agents/basher.ts`, `sdk/src/tools/{run-terminal-command,file-change-hooks}.ts`, common tool schemas and terminal result observers. Introduce a positive executed-result branch separate from refused, failed-to-start, cancelled, timed out, background started, cleanup uncertain, missing and legacy-unclassified. Keep the terminal receipt, bounded output and verified retained log in both raw and summarized Basher output; remove preannounced log paths and broad temp cleanup. Use private host-owned logging; preserve suite exit and log-write failure separately. Correct the stale Basher timeout promise; explicit or host-captured deadlines must apply without inventing a default.
  - Acceptance: A denied, malformed, cancelled, overflowing, log-failed or timed-out command can never turn into a success-like Basher response; background start, confirmed exit, cleanup and verified full-log custody are distinct. A genuine nonzero exit stays a failure even when stderr contains words such as `timeout` or `not found`.
  - Validate: T `./agents/__tests__/basher.test.ts` `./sdk/src/__tests__/file-change-hooks.test.ts` `./sdk/src/__tests__/run-host-execution.test.ts`; add result-wire and logging faults with a successful-exit control.

- [x] P1.2 Separate finalization, validation, review, waiver and delivery outcomes.
  - Depends on: P1.1
  - Touch: `agents/base2/base2.ts`, `common/src/types/run-outcome.ts`, plan evidence consumers, SDK/NDJSON/TUI renderers, `cli/src/commands/run-command.ts`. Replace text/absence heuristics with discriminated stage outcomes and independent gate permission. Preserve exact source/actor/basis references and advisory receipt scopes. Only grant an explicit content-bound waiver through the authorized operator path; no synthetic `LOOKS_GOOD`, `reviewed-diff`, or normal specialist credit for a waiver. Preserve legacy run-completion exit behavior, but add explicit opt-in requiring accepted work and configured evidence for automation.
  - Acceptance: No config, no match, denied hook, unparseable assertion failure, waiver and stale/missing evidence each render and serialize distinctly; only confirmed check kinds get credit. An old or bypassed receipt cannot count as confirmed acceptance; headless opt-in fails on an unmet gate while advisory callers retain a completed-run result.
  - Validate: T `./agents/e2e/gate-lifecycle.e2e.test.ts` `./agents/e2e/gate-aux-ordering.e2e.test.ts`; add CLI/SDK schema and exit-code cases plus no-hook, refused, waived and genuine-pass controls.

- [x] P1.3 Bind PLAN authority at host admission and display the admitted mode.
  - Depends on: P0.1
  - Touch: `cli/src/hooks/use-send-message.ts`, `cli/src/utils/create-run-config.ts`, CLI mode/attach handling, `sdk/src/run.ts`, `sdk/src/serve/bridge.ts`, `sdk/src/client/acp-client.ts`, runtime plan guards. Make selected PLAN a trusted admission decision independent of model parameters, UI state, saved JSON or winning agent ID. Reject incompatible explicit or reserved-ID roots or wrap them with a monotonic ceiling. In ACP, use a negotiated effective authority, or show server-owned/unavailable and disable local mode claims. Preserve the existing artifact-only exception and native-only read-only process enforcement.
  - Acceptance: Stock, override, `--agent`, slash-mode, resumed, nested and attached runs never display PLAN while admitting a write authority; conflicting/old peers clearly refuse or disclose their real mode. Verify zero denied-effect dispatch and pair with approved execute versus read-only controls.
  - Validate: T `./sdk/src/__tests__/plan-terminal-enforcement.test.ts` `./packages/agent-runtime/src/__tests__/plan-mode-dispatch.test.ts` `./cli/src/__tests__/cli-args.test.ts`; add real local/ACP admission cases for same-ID Markdown and explicit conflicting root.

- [x] P1.4 Restrict executable agent discovery and show only the admitted mention catalog.
  - Depends on: P1.3
  - Touch: `sdk/src/agents/load-agents.ts`, `cli/src/utils/local-agent-registry.ts`, TUI mention and chat surfaces. Never import session, evidence, scratch, generated or fixture modules as definitions. Limit discovery to documented entrypoints or an explicit manifest; retain a migration path for valid trusted nested definitions and top-level Markdown. Derive enabled `@` entries from the effective root/registry/mode permissions; label a rejected or unavailable child instead of promising a mandatory spawn.
  - Acceptance: An inert fixture with a sentinel side effect outside agent entrypoints is not imported; trusted legacy agents load only through the documented compatibility path; no untrusted discovery. Under PLAN/custom/attached roots the catalog agrees with actual admission, and excludes internal tools and other-mode writers.
  - Validate: T `./sdk/src/__tests__/load-markdown-agents.test.ts` `./sdk/src/__tests__/project-trust-gate.test.ts`; extend registry/selector tests and test runtime admission for offered targets.

- [x] P1.5 Enforce explicit scoped-writer authority and ownership.
  - Depends on: P1.3
  - Touch: `common/src/types/agent-template.ts`, runtime `spawn-agent-utils.ts`, `tool-executor.ts`, edit transaction and workspace path leases. Add host-backed monotonic read/write and child/tool ceilings for opt-in scoped roles, including explicit deny-all. For test/doc/repair use hard **write** scopes and only the project reads their role genuinely needs; treat legacy advisory globs as such in types/policy/UI. Normalize and check both ends of move/delete and fail closed on out-of-scope or uncertain canonical paths before effects. Tie owned leases and receipts to actual paths instead of treating overlapping voluntary declarations as isolation.
  - Acceptance: Manual, inline and nested test/doc/repair launches with missing/empty/disjoint scopes cannot mutate unintended production paths or move across scope; valid new tests and doc paths still work, findings repair requires an actionable nonempty path set, and unrelated legacy advisory callers do not silently gain or lose authority.
  - Validate: T `./packages/agent-runtime/src/__tests__/spawn-agents-permissions.test.ts` `./sdk/src/__tests__/run-mutation-dispatch.test.ts`; add real broker/dispatch cases for no authority, scope union, lease overlap and two-ended moves.
  - Verified: `sdk/src/__tests__/shipped-writer-ceiling.test.ts`, `packages/agent-runtime/src/util/__tests__/workspace-path-leases.test.ts`, and `common/src/util/__tests__/strict-project-read-policy.test.ts` exercise native SDK dispatch, outside/sensitive reads, exact scope inheritance, both move ends, exclusive leases, and unchanged legacy behavior. The writer read boundary is workspace confinement, not the separate descriptor-only read mode or an OS sandbox.

- [x] P1.6 Repair and prove all three default writer handoffs.
  - Depends on: P1.2, P1.5
  - Touch: `agents/base2/base2.ts`, `agents/{test-writer,doc-writer}/`, `agents/base2/spawn-contract.ts`, `agents/guides/editor-writers-and-repair.md`. Derive automatic test, coverage-only repair and doc writer tools from one canonical contract using `edit_transaction`, not standalone `write_file`/`str_replace`. Resolve legitimate package test paths (including scoped creation); keep explicit requested deliverables pending on failure. Do not mark unattempted groups done. Route source comments to editor, not the docs writer.
  - Acceptance: All three handoffs admit the real bundled child and produce an authorized file change or a reasoned verified no-op; illegal mutation is refused; decline/crash/invalid receipt leaves that deliverable open without infinite retry. Docs/tests are not alleged to have passed by merely creating a file.
  - Validate: T `./agents/__tests__/base2-writer-spawn-rules.test.ts` `./agents/e2e/gate-aux-ordering.e2e.test.ts` `./agents/tool-reachability.test.ts`; add real child dispatch, new test creation, docs write and failure controls to P0.1's harness.
  - Verified: `sdk/src/__tests__/shipped-base2-contract.test.ts` proves all three joined dispatches, scoped edits, a real read-backed doc no-op, an identical unread claim, and a retained partial write without gate clearance. The writer-spawn suite JSON-round-trips completed A, partial B, and unattempted C; only B/C are retried when A's proof is fresh. A same-length change to A's artifact reopens A. Exact reads verify the no-op evidence's byte basis, not semantic correctness or execution of a selected test case (P5.2).

## P2 — Bind review and plan checkpoints to actual changes

- [x] P2.1 Capture gate identity from the run workspace and typed byte observations.
  - Depends on: P1.2
  - Touch: `sdk/src/run.ts`, runtime programmatic control plane, `agents/base2/{base2,gate-fingerprint,gate-reviewer,gate-concurrency}.ts`. Replace ambient `cwd` markers with host-captured workspace/adapter identity and no-follow file observations. Bind receipt/reuse to workspace, scope, full content, comparison basis, requirements and reviewer family. Treat unreadable/unknown as non-attestable; only a trusted change basis can assert a deletion. Preserve old receipts for history without unearned new credit.
  - Acceptance: Two roots with identical relative paths, present-but-unreadable files, genuine deletion, same-length rewrite, changes of requirement/baseline and unsupported adapters produce correct, distinct outcomes. A spoofed or stale token/file list alone cannot mint credit.
  - Validate: T `./agents/__tests__/gate-reviewer.test.ts` `./agents/e2e/reviewer-spawn-conditions.e2e.test.ts` `./sdk/src/__tests__/get-change-review-bundle.test.ts`; new two-root real SDK and postimage probes.
  - Verified: real SDK roots with identical relative paths/bytes remain distinct; a different admitted `content` changes the request basis even with the same prompt. Injected filesystem views, unreadable entries (including dangling links), absent paths without trusted Git deletion evidence, and copied tokens cannot earn live gate credit. The bundled fixture demonstrates a valid native whole/paged read, rejects a blind reviewer and one that read different bytes before a same-length reversion, and stores a reusable primary receipt only after rechecking the frozen final scope. Static advisory/committed-surface attestation and post-hook specialist freshness remain separate tasks (P2.5/P2.4).

- [x] P2.2 Correct mutation attribution and converge without duplicate checks.
  - Depends on: P2.1
  - Touch: `agents/base2/{base2,gate-repair,gate-paths}.ts`, `agents/editor/editor.ts`, `agents/guides/editor-writers-and-repair.md`. Feed the gate from correlated confirmed applied or retained partial receipts, not paths found in attempt inputs. Keep externally observed dirt, deliberate adoption and attempted paths distinct. Bind each `VF-*` to its actual diagnosed path and justified related paths, even outside the original pending set. Use one post-repair validation path or carry exact full evidence into reuse, including its summary. Bound repeated identical no-action editor steps independently of productive progress and align read/overwrite guidance with `cap.v4` and whole raw authority.
  - Acceptance: Preflight rejection/no-op doesn't invent changes; mixed partial retains only proven paths. Fixing B when hook input was A counts as progress and causes one correct recheck of the expanded scope; stale evidence never substitutes. Repeated no-action exits with a typed blocked receipt, and prompt examples work with real authorization.
  - Validate: T `./agents/__tests__/editor.test.ts` `./agents/__tests__/gate-repair.test.ts` `./agents/e2e/gate-lifecycle.e2e.test.ts` `./sdk/src/__tests__/run-mutation-dispatch.test.ts`; add exact hook count and A→B fixture.

- [x] P2.3 Keep re-raised reviewer blockers open and require independent clearance.
  - Depends on: P2.1, P2.2
  - Touch: `agents/base2/{base2,gate-reviewer,gate-repair}.ts` and the `base2.test.ts` convergence fixtures. Use repair-reported IDs only for progress/deduplication. Re-raised blocking findings remain open; unchanged or repeatedly unsuccessful repairs park clearly rather than loop or downgrade. Respect hard requirement gaps, protocol retry classes, independent clean verdict and the separate content-bound waiver.
  - Acceptance: A byte-changing inadequate repair with the same raised defect cannot clear review; escalation cannot be condoned; a true fix requires fresh independent verdict. Old tests that intentionally credit persistent blockers become negative regressions, and any waiver retains its own class.
  - Validate: T `./agents/__tests__/base2.test.ts` `./agents/__tests__/gate-reviewer.test.ts` `./agents/e2e/gate-lifecycle.e2e.test.ts`; include persistent, resolved, cancelled and explicit-waiver traces.

- [x] P2.4 Refresh every required risk review after hooks and cover risk-sensitive configuration.
  - Depends on: P2.1, P2.3
  - Touch: `agents/base2/base2.ts`, `agents/base2/specialist-risk-router.ts`, `common/src/agents/review-impact.ts`, Git delivery guard. Compare required aux and specialist receipts against final bytes and evidence after hooks; reroute same-membership rewrites and stop cycling on a nonconvergent mutating hook. Include relevant non-source config/manifest/lock/CI and behavior-led security signals, even for explicitly adopted existing Git dirt. Use redacted evidence or an explicit review gap for sensitive files, never send raw secrets.
  - Acceptance: Same-path formatter/codegen changes invalidate prior approval; unchanged file credit is reused only on the same basis. Sensitive configuration-only, generic-named risk code, manifest-only Git delivery and unavailable scanner behavior are explicit; neither zero candidates nor an empty bundle gives implied clearance.
  - Validate: T `./agents/e2e/gate-aux-ordering.e2e.test.ts` `./agents/__tests__/specialist-risk-router.test.ts` `./agents/__tests__/base2-review-wave-credit.test.ts`; add post-hook observed marker and config-only delivery cases.

- [x] P2.5 Make explicit advisory review read-only and attest the delegated result.
  - Depends on: P1.2, P1.3, P2.1
  - Touch: CLI `/review` prompt and dispatch, review receipt/selector projection, SDK run output. Use a scoped review turn without mutating tools or unrelated pending-edit gates. Require an independent result or explicit evidence gap before labeling it reviewed. Attribute same-ID overrides, baseline and scope; keep dynamic checks and operator commits separate.
  - Acceptance: `/review` cannot edit source or clear an unrelated pending gate; a missing/failed reviewer is not reported as reviewed; worktree/last-commit comparison cannot silently substitute for a requested baseline. Headless callers can distinguish accepted advisory review, execution completion, and blocked change review.
  - Validate: Existing CLI `/review` command/prompt tests plus a new local/attached scripted-provider dispatch test for denied edit, missing child, correct baseline and joined verdict.

- [x] P2.6 Unify serialized root policy, triage capability, and retry defaults.
  - Depends on: P1.2, P2.3
  - Touch: `agents/base2/` factory/wrappers/problem guidance, `packages/agent-runtime/src/run-programmatic-step.ts`, `docs/environment-variables.md`. Serialize one mode-resolved policy consumed by prompts and runtime. FAST keeps manual scoped checks and does not invoke the default automatic repair gate; FAST-NO-VALIDATION omits even the manual-validation guidance while remaining honest about unknown results. Make Deep eligible for risk triage by capability, not ID prefix. Document exact repair/no-verdict caps, diagnostics and convergence behavior; choose finite identical/no-progress retry bounds separately from productive work.
  - Acceptance: Tests run the actual loaded root and its config for default/execute/plan/FAST/FAST-NO-VALIDATION/Deep; no mode tries to spawn a withheld agent; absent budgets, explicit caps, unchanged retry and changed evidence match documented behavior.
  - Validate: T `./agents/__tests__/base2-mode-policy.test.ts` `./agents/__tests__/roster-drift.test.ts` `./agents/__tests__/base2.test.ts` `./agents/e2e/reviewer-spawn-conditions.e2e.test.ts`.

- [x] P2.7 Restore safe Execute Plan checkpointing and recoverable plan state.
  - Depends on: P1.2, P1.3, P2.1, P2.3, P2.4
  - Touch: `agents/base2/tool-tiers.ts`, plan tool schemas and `packages/agent-runtime/src/tools/handlers/tool/{create-plan,update-plan-status}.ts`, `common/src/util/plan-artifacts.ts`, CLI PlanLink. Bind to the captured root and exact session scope. Use a per-session CAS/lock with recoverable publication of Markdown/STATE/timeline; if interrupted, reconcile rather than replay effects. Stage exposure: after scoped persistence works, allow claim and bookkeeping in EXECUTE_PLAN on the initial tool surface; enable `done` only once the upgraded evidence issuer and verifier both work. Recheck the live claim, criteria and bytes when committing a transition. Limit `create_plan` to revisions that cannot bypass guarded completion; keep the tools in PLAN and EXECUTE_PLAN only. Runtime bookkeeping must not invalidate a source review. Older sessions remain readable but require fresh evidence; explicit no-diff/not-applicable policy is not a reviewed diff or a waiver-as-pass.
  - Acceptance: Actual `/resume-plan` can claim one task, run work, complete with its genuine receipt, advance and survive restart. Refuse stale/wrong-task/legacy/waived receipts when validation is required, foreign cwd, conflicting revisions and otherwise partial writes; recover between state/Markdown/event publication. Ordinary DEFAULT gains no additional plan authority.
  - Validate: T `./common/src/util/__tests__/plan-artifacts.test.ts` `./packages/agent-runtime/src/tools/handlers/tool/__tests__/update-plan-status.test.ts` `./agents/tool-reachability.test.ts`; new real two-root, competing revision, failure injection, and restart fixtures.

## P3 — Make the effective tool and spawn permissions observable

- [x] P3.1 Unify provider aliases, canonical dispatch and per-child results.
  - Depends on: P1.3, P1.5
  - Touch: runtime `templates/prompts.ts`, `tools/{stream-parser,tool-executor}.ts`, spawn handlers and tool schemas. Resolve one authorized map before publication; ensure provider-visible direct aliases dispatch without requiring a contradictory surface, generic mode does not accept hidden aliases, and internal-only pruner is runtime-permit-only. Detect normalized collisions, reserve compatibility aliases, hide unresolved targets with diagnostics, and make legacy unrestricted roots an explicit compatibility policy. Keep original input indices and typed reasons for rejected/missing children; emit a correlated result or no transcript call for early refusal. Normalize validated aliases before job ownership checks.
  - Acceptance: Direct, generic, legacy, missing, reserved, collided, denied and mixed-batch cases agree in schema and native/text dispatch; every submitted member is accounted for, successful siblings are not lost, and no internal tool is model-callable. Existing owned Plan-job decisions use validated input.
  - Validate: T `./packages/agent-runtime/src/__tests__/prompts-schema-handling.test.ts` `./packages/agent-runtime/src/__tests__/spawn-agents-permissions.test.ts` `./packages/agent-runtime/src/__tests__/plan-mode-dispatch.test.ts`; add table-driven actual routing and paired result tests.

- [x] P3.2 Make MCP grants explicit and monotonic.
  - Depends on: P1.3, P1.5, P3.1
  - Touch: runtime `mcp.ts`, `run-agent-step.ts`, tool executor, SDK external integration and template schema. Separate server attachment, model selectors, programmatic selectors and an explicit compatibility all-tools grant. A removed selector does not mean unrestricted; preserve explicit empty through narrowing, restart, supervised/ACP transport and catalog generations. Legacy broad exposure remains clearly labelled where explicitly chosen; PLAN still has no MCP dispatch.
  - Acceptance: Authorizing one server cannot expose another; programmatic-only stays hidden; narrowing to empty produces no calls; stale catalogs and foreign origins refuse; explicit compatible positive modes work on both in-process and supervised paths.
  - Validate: T `./sdk/src/__tests__/external-tool-consumers.test.ts` `./sdk/src/__tests__/run-mcp-tool-filter.test.ts` `./sdk/src/__tests__/run-mcp-execution.test.ts`; add inert two-server and inherited-empty cases.

- [x] P3.3 Report supervision guarantees and bound detached settlement.
  - Depends on: P1.1, P1.3, P3.1
  - Touch: `sdk/src/impl/agent-runtime.ts`, supervised child entry, `spawn-agent-utils.ts`, runtime background settlement. Distinguish `prefer` from `require`; expose actual backend and reason to callers, never degrade a strict request. Fence and bound retention retries to owner/lease lifetime; emit unresolved cleanup/persistence as an explicit status and reconcile without relaunching. Keep internal pruner and verified native PLAN process boundaries distinct.
  - Acceptance: Required supervision emits a refusal without in-process effects; preference preserves compatibility with explicit downgrade; disk/lease loss or owner crash leaves cancellable owned work or an unconfirmed terminal record, not an open retry loop or duplicate launch.
  - Validate: T `./packages/agent-runtime/src/__tests__/spawn-process-supervision.test.ts` `./packages/agent-runtime/src/__tests__/background-agent-jobs.test.ts` `./sdk/src/__tests__/run-host-execution.test.ts`; add timed retention outage and required-mode tests.

- [x] P3.4 Expose effective capabilities and routed-role readiness.
  - Depends on: P1.4, P3.1, P3.2, P3.3
  - Touch: CLI help/agent menus, runtime tool prompts, SDK tool admission, provider readiness, registration guard. Expose a redacted per-actor list of callable, loadable, generator-only, requires-host and unavailable tools with reason and canonical alias. Return typed `ask_user` unavailable/skipped when interaction is not provided. Diagnose missing child model/provider routes even if root is ready; never expose credentials or silently introduce a new fallback. Use the same admitted catalog for textual help and machine tests.
  - Acceptance: Core versus loaded versus denied matches actual provider calls; an SDK without elicitation and a CLI with an unroutable child give useful status, while supported hosts retain functionality. Generated types and bundled/installed CI schema agree with actual dispatch, including host-only and compatibility names.
  - Validate: T `./agents/tool-reachability.test.ts` `./common/src/tools/__tests__/tool-registration-consistency.test.ts` `./sdk/src/__tests__/run-model-override.test.ts`; add SDK/CLI readiness and provider/direct-call catalog differential test.
  - Source and packaged evidence: prepared runtime tool schemas drive the actor-specific catalog and admitted `@` members receive redacted route diagnoses. Focused egress-isolated source and CLI selections passed 188 and 84 cases respectively. The final SDK and batch pair passed 22 more cases: an invalid named child route reports a correlated `child_route_unavailable` without a child launch, using no root fallback. The installed CJS/ESM probes verify the same refusal.

- [x] P3.5 Bound and deduplicate external capability discovery.
  - Depends on: P3.1, P3.2
  - Touch: runtime `run-agent-step.ts`, `mcp.ts`, catalog strings/prompts and SDK discovery. Share actor/authority/catalog-generation scoped in-flight results across schema/prompt/tier refresh; avoid duplicate child resolution. Bound slow external peers and cancellation; surface partial results without inheriting another actor's authority.
  - Acceptance: Counted fixture shows one probe per valid actor/generation, no cached result survives cancellation/authorization changes, and a stalled peer does not delay already-available built-ins beyond the selected bound; other peers and actors remain isolated.
  - Validate: T `./sdk/src/__tests__/external-tool-consumers.test.ts`; measure cold/warm discovery under fake time, slow peer, cancellation and invalidated tier/actor controls.

- [x] P3.6 Add an explicit path for isolated multi-editor work, without changing default spawn.
  - Depends on: P1.5, P2.1, P3.3
  - Touch: existing `sdk/src/services/workspace-worker-host.ts`, operator workspace/worker controls and worktree admission. Reuse managed workers and durable job ownership; add operator-approved owned worktree allocation, exact branch/base/change receipts, explicit aggregation/merge decision and cleanup. No arbitrary Git management from model tools, sharing approvals, automatic conflict resolution, or automatic merging to the user branch. Keep serial same-worktree editing as the default; if native support is unavailable it must refuse with the manual alternative.
  - Acceptance: Before claiming isolation, two owned worktrees can edit independently with proven identities/custody, cannot address each other's jobs or files, and cancellation/conflicts/restart preserve user data. Integration grants no review credit until the merged bytes have passed fresh checks and review.
  - Validate: Extend `./cli/src/__tests__/managed-workers.integration.test.ts` via the documented Linux build/tmux lane; add granted/refused/partial allocation and conflicting integration fixtures without remote Git effects.
  - Verified: 7 SDK allocation cases, 9 CLI panel cases, and 2 isolated real CLI/tmux cases. Managed Workers → Worktrees previews the exact local ref/commit before allocating a detached workspace and requires independent edit approval. Selection revalidates exact receipts, never merges or grants review credit, and cleanup retains dirty/uncertain allocations. SDK cases exercise simultaneous workers and restart; terminal coverage verifies the two writers sequentially.

## P4 — Context gathering, transfer, and memory

- [x] P4.1 Bind index retrieval to the admitted workspace across CLI, SDK and ACP.
  - Depends on: P1.3, P3.1
  - Touch: `sdk/src/client.ts`, SDK client tool binding, `sdk/src/serve/bridge.ts`, `cli/src/utils/codebuff-client.ts`, SDK MCP index projection. Add canonical query binding for supported hosts and preserve client overrides when installing ACP elicitation. Respect fs scope, index configuration and trust; return typed disabled/stale/unavailable/virtual-host limitations; carry bounded related-file and indexed-basis evidence consistently in the CLI/SDK/MCP projections rather than claiming full parity on a truncated packet.
  - Acceptance: Root and joined child use real index binding through direct CLI, supported bare SDK and attached ACP with `ask_user` present; unrelated per-run overrides do not erase index capability. Disabled, scoped, strict-read and unsupported views do not gain raw access; fallback is actionable and partial claims are labelled.
  - Validate: T `./packages/agent-runtime/src/tools/handlers/tool/__tests__/query-index.test.ts` `./sdk/src/__tests__/mcp-server.test.ts`; add loopback SDK/ACP root-and-child binding and no-backend controls.

- [x] P4.2 Replace nested picker text parsing with typed retrieval receipts.
  - Depends on: P3.1, P4.1
  - Touch: `agents/file-explorer/{file-lister,file-picker}.ts`, runtime `read-subtree.ts`, output schemas. Pass canonical project-relative entries from a scoped live view, preserve path basis and child outcomes through `set_output`, merge index and live support with bounded deduplication, and distinguish empty, capped, unavailable, stale, cancelled and failed. Verify stale candidates with bounded targeted reads rather than an unconditional full subtree scan.
  - Acceptance: Index-disabled real nested/sibling scope produces the expected paths, including `files/`, extensionless, whitespace and non-ASCII names; no false empty or silent cap/truncation; failed child receipt remains visible. Downlevel typed/legacy agent output has an explicit compatibility path, not a green guess.
  - Validate: T `./agents/__tests__/file-lister.test.ts` `./agents/__tests__/file-picker.test.ts` `./agents/e2e/file-explorer.e2e.test.ts`; add real engine and nested spawn dataset with malformed/truncated cases.

- [x] P4.3 Guarantee pre-read of concrete files or explain omissions.
  - Depends on: P4.2
  - Touch: `agents/general-agent/general-agent.ts`, exact readers and spawn brief guidance. Make file and directory inputs distinct; validate type for mixed legacy inputs without basename heuristics. Preserve per-path success/refusal/truncation and explicit file-read authority rather than substitute a subtree outline for source bytes.
  - Acceptance: Dotfiles, extensionless scripts, dotted directories, nonexistent, outside-scope and over-budget input have explicit outcomes; a concrete readable file contributes exact content, and no partial pre-read is silently represented as complete.
  - Validate: T `./agents/__tests__/general-agent.test.ts`; add real read/subtree controls and mixed-path/partial fixtures.

- [x] P4.4 Make librarian custody positive and narrow.
  - Depends on: P1.1, P3.3
  - Touch: `agents/librarian/librarian.ts`, spawn cleanup, terminal policy/host adapter. Accept canonical supported public HTTPS sources once; bind normalized repo identity and exclusive temp directory to a host-issued custody receipt. Announce clone/retain only on positive matching evidence; join cleanup and report unconfirmed state. Withhold unavailable routes in PLAN and steer public docs to approved read-only researchers instead of weakening enforcement.
  - Acceptance: Trailing slash normalizes consistently; unknown schema, absent result, denied clone, cancellation, wrong directory and cleanup failure never report clone complete or retained. Use a no-network fake adapter plus owned local-repo completion control; no external checkout required.
  - Validate: T `./agents/librarian/librarian.test.ts` `./packages/agent-runtime/src/__tests__/librarian-cleanup.test.ts`; add custody/collision and actual Plan catalog tests.
  - Local evidence: these suites plus `./sdk/src/__tests__/librarian-checkout.test.ts` passed 45 cases. The SDK binds the exact registered spawn to a native, operator-approved checkout with no portable fallback. The positive fixture uses a private local repository and an injected native monitor, not real network/platform enforcement.

- [x] P4.5 Support pinned documentation evidence and explicit fallback.
  - Depends on: P3.4
  - Touch: `agents/researcher/researcher-docs.ts`, `common/src/tools/params/tool/read-docs.ts`, Context7 handler/provider bridge. Add verified library/version/reference selection, bounded retry on ambiguity and a parent-owned official versioned URL fallback via `researcher-web`. Keep external keys/backend optional; return a provenance-rich unavailable or wrong-version result rather than treating top-ranked default docs as pinned.
  - Acceptance: An explicitly requested older version either returns exact verified provenance or a typed gap; ambiguity, credentials, cancellation and rate limits are not silent substitutions.
  - Validate: T `./packages/agent-runtime/src/llm-api/__tests__/context7-api.test.ts` `./agents/__tests__/audit-contracts.test.ts`; add fake-provider pinned-version and fallback cases.

- [x] P4.6 Make conversation search-to-exact-page recall composable.
  - Depends on: P3.1
  - Touch: `common/src/tools/provider-schema.ts`, recall input/handler, archive and FTS query, archive reader. Publish the exact `message` + `sourceRunId` selector supported by native validation. Carry source provenance through local/host/edited-branch query, synthetic IDs, UTF-8 page cursors and degraded reads without granting body credit to excerpts. Benchmark repeated FTS work; only introduce a bounded generation-keyed cache if it improves the measured path with unchanged behavior and isolation.
  - Acceptance: A provider schema validator accepts the intended selector; both local scanners and host results can page their original bytes or return stale/unavailable, with no cross-run leak. Benchmarks record probes and memory bounds; no speculative caching required if it doesn't improve measured reads.
  - Validate: T `./common/src/tools/params/__tests__/recall-context.test.ts` `./packages/agent-runtime/src/util/__tests__/archive-recall-index.test.ts` `./sdk/src/__tests__/context-archive-reader.test.ts`; add actual search→provider-call→page fixture.

- [x] P4.7 Make decision writes isolated, guarded and verifiably durable.
  - Depends on: P1.2, P3.1
  - Touch: `record-decision` runtime handler, inherited task memory, native observation and SDK/CLI memory coordinators, Base2 tool tiers/prompt. Use copy-on-write or CAS for ordinary, deduplicated and superseding records; isolate siblings/parallel batches. Distinguish local/session acknowledgment from host-accepted durable observation, including disabled/unavailable/failure. Expose `record_decision` in the appropriate execution tier only **after** those guards work; align prompts and capabilities, and keep read-only specialists unable to promote decisions.
  - Acceptance: Frozen and unfrozen shared input produce consistent child isolation; one actor never changes another's private memory, persistence/refusal is truthful across CLI vs bare SDK and after restart, and the shipped root calls the tool via its published reachable schema.
  - Validate: T `./packages/agent-runtime/src/tools/handlers/tool/__tests__/record-decision.test.ts` `./sdk/src/__tests__/memory-v2-roundtrip.test.ts` `./sdk/src/__tests__/memory-v2-child-authority.test.ts` `./agents/tool-reachability.test.ts`; add sibling mutation, capture outage and root receipt controls.

- [x] P4.8 Add an operator-owned path to apply a specific reviewed memory proposal.
  - Depends on: P2.1, P4.7
  - Touch: `agents/memory/contracts.ts`, SDK memory operator service, CLI `/memory`. Provide stable proposal ID, target identity, exact evidence basis/revision, preview and single-use approval. Forward approved repository-file changes to the guarded editor/review path, derived maps to deterministic producers, and canonical retirement/correction to history-preserving operator actions. Do not let manager output, free-text targets or reviewer verification prose authorize changes.
  - Acceptance: An operator can preview, approve, apply and reverify the exact eligible change; stale/replayed/foreign/unsupported or unapproved proposals refuse with no effects; partial apply has a typed outcome and recovery path. SDKs without the operator surface explicitly report the limitation.
  - Validate: T `./sdk/src/__tests__/memory-management-agents.test.ts` `./sdk/src/__tests__/memory-v2-roundtrip.test.ts`; extend CLI memory command and restart/approval replay fixtures.

  - Verified: `/memory operator` stages an exact root `knowledge.md` edit or deterministic `knowledge-outline-v1` rebuild, or selects a history-preserving canonical correction. Apply requires a fresh single-use host approval. Restart verification joins its durable native receipt and exact live bytes without replaying or repairing an edit; an independently controlled Ed25519 key attests the exact postimage/proposal/worktree/receipt. Unbound approval, foreign worktrees and unsupported graph/index producers refuse. This is an operator-selected lane, not automatic promotion of manager output or semantic gate credit. Focused isolated selections passed 72 SDK/agent tests and 106 CLI tests; the final combined playback/memory CLI selection passed 205.

## P5 — Positive test, dependency, and smoke execution evidence

- [x] P5.1 Route affected tests using verified project targets and safe invocation.
  - Depends on: P1.1, P4.1
  - Touch: `sdk/src/services/{harness-intelligence,build-graph}.ts`, `get_affected_tests`, `get_build_targets`, Base2 target selection. Reuse workspace probe and indexed relationship results; keep ownership/confidence, partial scans and evidence. Extend conventions beyond same-extension siblings (CLI/SDK, Python, Go, JVM); prefer the admitted workspace script and proven filters. Pass validated cwd and arguments separately from shell text; never interpolate a repository path into a command. The CLI fallback uses the documented package runner.
  - Acceptance: Real CLI/SDK distant tests are found; mixed-package and space-bearing paths route correctly; unknown or unsupported cases remain unknown. Typecheck is never counted as tests, and affected/owning targets are hints unless backed by a real dispatch.
  - Validate: T `./sdk/src/__tests__/harness-read-tools.test.ts` `./agents/__tests__/base2-writer-spawn-rules.test.ts`; add polyglot workspace, CLI-runner and bounded probe-count fixtures.
  - Verified: typed polyglot target discovery and fresh owner checks feed a shell-free supported Bun route with separate cwd and file argv. The documented workspace/CLI scripts validate exact unit-lane inventory and preserve the CLI preload. The targeted CLI invocation `bun --no-env-file --no-install run test --selected-cases-junit <private-report> ./src/__tests__/cli-args.test.ts` in `cli/` ran 93 cases in exactly one file. Other discovered runner/selector families remain hints until a verified dispatch path supports them.

- [x] P5.2 Bind requested behavior to actual tests on a known snapshot.
  - Depends on: P1.2, P1.6, P2.1, P5.1
  - Touch: test-writer brief/receipts, Base2 auxiliary checks, runner adapters and result validators. Pass criterion IDs and concrete source/behavior; correlate changed test path, case and assertion with runner attestations. Capture executed/skip counts, cwd/command and snapshot; require positive nonzero execution of the selected checks for test credit (unsupported runners report inconclusive). When appropriate capture a regression's red-before/green-after without undoing user work. Preserve per-group failed, skipped, not-attempted and unresolved results for targeted retry; evaluate writer-requested validation rather than treating arbitrary requests as trusted commands.
  - Acceptance: Unrelated green suite, typecheck-only, no tests, skipped target or a writer's self-claim cannot satisfy an explicit test requirement. Multi-group checks list unattempted groups without dropping them; a real selected assertion is traceable, including intentional existing-test coverage/no-op.
  - Validate: T `./agents/__tests__/base2-writer-spawn-rules.test.ts` `./agents/e2e/gate-aux-ordering.e2e.test.ts`; add runner-backed fail/skip/pass, no-tests, multi-workspace and criterion-ID cases.
  - Verified: `bash scripts/run-offline-base2.sh` passed 14 source cases, including an exact selected Bun JUnit case with nonzero assertion count plus skipped, unrelated, absent-case and zero-assertion negatives. Writer case associations are suggestions checked by the parent; the receipt binds execution and exact scoped byte/runner-config markers, not semantic coverage. Stored receipts render as history but require a current host attestation for gate reuse. The affected Base2/routing/workspace selection passed 92 tests. No other runner or intentionally deceptive project code earns attestation by this path.

- [x] P5.3 Fix targeted validation binding, typed classification, cancellation and hook scheduling.
  - Depends on: P1.1, P2.1, P5.1
  - Touch: `sdk/src/tools/{run-targeted-validation,file-change-hooks,get-change-review-bundle}.ts`, `sdk/src/run.ts`, shared schemas. Refuse adapter/host checkout mismatch before scheduling, compose caller and captured deadline signals, and require positively confirmed results; empty/unknown record never upgrades assurance. Report actual executed kinds separately from requested labels. Bound concurrency, serialize checks with declared shared outputs, avoid redundant probes and preserve no-config/untrusted inference behavior.
  - Acceptance: Custom filesystem, unmatched, refused, malformed, no check, mid-run changed or unavailable snapshot produce explicit no/reduced evidence without a foreign launch; successful relevant work receives scoped credit only, not full reviewer or commit authority. Cancellation joins cleanup and remembers the original scope/deadline.
  - Validate: T `./sdk/src/__tests__/run-targeted-validation.test.ts` `./sdk/src/__tests__/file-change-hooks.test.ts` `./sdk/src/__tests__/get-change-review-bundle.test.ts`; add mixed malformed results, identity mismatch and scheduling tests.

- [x] P5.4 Specify and enforce dependency-manager capability before dispatch.
  - Depends on: P1.1, P1.3, P3.1
  - Touch: `agents/dependency-manager/dependency-manager.ts`, SDK terminal admission/profile, approved manager command table. Share validated ecosystem/version/operation/selector data between generator and terminal policy. Resolve Yarn root/workspace command mismatch and scoped `uv` semantics; reject unsupported selectors rather than silently broadening. Route trusted repo guards through validation instead of a shell exception. Keep deterministic process/write calls hidden from the model and intersect role restrictions with host policy; retain explicit dependency approval.
  - Acceptance: Operation/selector matrix has paired accepted/refused controls at actual dispatch, including unavailable or unauthorized managers. Unsupported combinations do not launch, install, change scope, or become arbitrary shell. Never test against a real package registry by default.
  - Validate: T `./agents/__tests__/dependency-manager.test.ts` `./sdk/src/__tests__/terminal-profile-bound.test.ts` `./sdk/src/__tests__/terminal-command-policy.test.ts`; extend with inert manager binaries and checked argv/no-network oracles.

- [x] P5.5 Confirm dependency outcomes and conditional rollback.
  - Depends on: P2.1, P5.4
  - Touch: dependency generator, transaction broker, raw evidence and SDK native receipts. Require positive executed exit zero; preserve refused, indeterminate and partial. Capture whole exact manifests/locks before and confirmed after, including newly created lockfiles. Roll back only against attributable exact postimages, never concurrent user bytes; attest confirmed restored/missing/conflicting/unknown paths rather than attempted writes.
  - Acceptance: Native error/missing result never becomes success. New lockfiles count as changes; failure after partial write, stale rollback scope, truncation, missing authority and concurrent external write preserve correct bytes and typed recovery status.
  - Validate: T `./agents/__tests__/dependency-manager.test.ts` `./sdk/src/__tests__/run-mutation-dispatch.test.ts`; new receipt-wire and real broker rollback tests using synthetic fixtures.
  - Verified: `./sdk/src/__tests__/staged-dependency-runner.test.ts` drives the native broker for an explicitly composed npm-root staged operation. Adds require an exact requested version, matching npm v3 root dependencies, a canonical registry artifact and SHA-512 integrity; approval sees exact before/proposed bytes. A failed second publication restores exact retained bytes and file mode or deletes only a broker-owned created lockfile. Stale/missing/conflicting/unknown cases remain distinct, including same-byte replacement and borrowed receipts. No legacy shell diff grants rollback; its nonzero result stays partial and preserves concurrent user bytes. Staging publishes manifests/locks, not an install or a transitive artifact verification. Combined dependency and host-audit selection: 163 passed/1 platform skip; final boundary/package selection: 59/59.

- [x] P5.6 Use owned diagnostic and terminal UI execution instead of broad shell profiles.
  - Depends on: P1.1, P1.3, P3.3, P5.4
  - Touch: `agents/{tmux-cli.ts,debugger/}`, SDK terminal profile/admission, PTY/tmux host lifecycle. Build narrow executor inputs with validated cwd/argv/ids, bounded actions and no implicit wider host grant. Acquire cleanup ownership before partial setup; use owned temp/socket; distinguish target exit, empty capture, silence, idle timeout and assertion. Debugger retains its reproduction receipt, bounds repeated attempts at runtime, and requests rechecking the original failing case after repair. Model status must cite actual captures/logs, not arbitrary `/tmp` paths.
  - Acceptance: Setup refusal, session death, timeout, diagnostic command denied, nonzero target exit and cleanup failure cannot appear as success. A real owned terminal with known expected output and exit can pass, release its socket and leave no late effects. PLAN never gets a weaker fallback.
  - Validate: T `./agents/__tests__/tmux-cli.test.ts` `./sdk/src/__tests__/terminal-profile-bound.test.ts`; add owned tmux/playback and debugger refusal, retry and cleanup integration fixtures.
  - Verified: the Linux interactive CLI binds a canonical executable through `--tmux-playback-executable`; each exact launch/action set requires a fresh Allow once even under allow-all. PLAN, attached, headless and scoped hosts refuse without fallback. 107 CLI controls included 5 real playback cases; 35 debugger/profile controls verified typed receipts and retry rules. The 87-case prior SDK set included 24 real process/cleanup controls. The rebuilt CLI archive exposes the flag; no other platform or live TUI/provider credit is inferred.

- [x] P5.7 Make browser smoke authority and evidence explicit.
  - Depends on: P1.3, P3.3
  - Touch: `agents/browser-use/`, runtime browser policy, `sdk/src/tools/browser-logs.ts`, local smoke fixture and browser renderer readiness. Bind interactions/origins to host-approved grants, keep PLAN inspection-only and do not describe navigation as no-network. Prefer verified sandboxing; report incompatible isolation and require explicit host policy for any degraded compatibility path. Require actual successful step checks and owned capture/console/network evidence windows; label trimming and incomplete observation. Make smoke fail on required blocked/missing/partial output and verify cleanup.
  - Acceptance: Tests run against an owned loopback app; allowed and denied actions, missing Chrome, disabled sandbox, truncated evidence, cancellation and cleanup are distinguishable. Positive success binds actual checked steps and retained evidence; merely returning structured output cannot pass.
  - Validate: T `./packages/agent-runtime/src/__tests__/browser-logs-policy.test.ts` `./sdk/src/__tests__/browser-logs.test.ts` `./sdk/src/__tests__/browser-logs-sandbox.test.ts`; add real opt-in local Chrome cases and exact failure exits.

## P6 — Make broad-audit evidence composable and safe

- [x] P6.1 Bind audit analysis to the same bytes as the structural snapshot.
  - Depends on: P2.1
  - Touch: `sdk/src/services/audit-intelligence.ts`, SDK audit bridge and scope traversal. Use no-follow bounded evidence reads or exclude link content; audit classification never reads a target not covered by admitted snapshot bytes. Make accumulation linear, batch compatible re-attestation, and move bounded repeated work off the event loop with cancellation where possible. Preserve snapshot membership and same-length change detection.
  - Acceptance: Confined symlink/directory replacement and out-of-root fixtures are refused/excluded, changed target/basis is not accepted, and large snapshot/cancellation tests record read-count/time without weakening freshness.
  - Validate: T `./sdk/src/__tests__/audit-intelligence.test.ts`; add verification counters, large/same-subsystem and symlink/abort controls on temp trees.

- [x] P6.2 Return recoverable canonical audit artifact receipts and prove evidence provenance.
  - Depends on: P3.1, P6.1
  - Touch: `sdk/src/tools/{write-audit-findings,audit-intelligence}.ts`, shard completion, common receipt schema. Make byte-identical retries same snapshot/shard/version return identical canonical structural evidence and hash; use a typed recovery path with full validation for retained artifacts; reject conflicting contents. Promote feature verification using confirmed bound exact reads/coverage, not caller text changing a flag alone.
  - Acceptance: Exclusive write→identical retry→coverage evaluator composes without reconstructing receipts; stale/collision/bad shape/not read cannot complete; lifetime remains usable after compaction and artifact custody can be recovered honestly.
  - Validate: T `./sdk/src/__tests__/write-audit-findings.test.ts` `./sdk/src/__tests__/audit-intelligence.test.ts` `./agents/__tests__/general-agent.test.ts`; add restart and typed retry→evaluator control.

- [x] P6.3 Separate durable/plan/unwritable audit lanes and constrain synthesis.
  - Depends on: P1.5, P6.2
  - Touch: `agents/patterns/audit-codebase.md`, `agents/guides/broad-audit.md`, prompt section, general agent and synthesizer. Give durable execution a single host-bound session slug, expected shard IDs and an artifact allowlist/hash set; constrain synthesizer reads/writes to that input and exact report target and require its confirmed write receipt. Provide bounded read-only fallback for PLAN/unwritable scratch with no forced map, no synthesized file claims, and explicit coverage limits. Separate complete source inventory, feature maturity/failure completeness and release readiness in receipts and language.
  - Acceptance: Foreign shard/report path, missing artifact, conflicting slug, unsupported writes and incomplete coverage are not claimed green; durable synthesis verifies exact joined artifacts; plan stays read-only and never needs the unavailable synthesizer/renderer.
  - Validate: T `./agents/tool-reachability.test.ts` `./sdk/src/__tests__/audit-intelligence.test.ts` `./agents/__tests__/audit-contracts.test.ts`; add actual scoped synthesis and paired no-write PLAN/failed artifact fixtures.
  - Verified: the local SDK entry `OpenbuffClient.runScopedAudit` requires an explicit artifact-only host decision. It uses configured role routes with one pinned snapshot, bounded independently witnessed data packets, and only `set_output` for model workers. Exact native shards and one report create are bound; source drift (even before a packet could be sent), wrong shard, foreign reads/writes, forged result, overlapping ledger and PLAN/unwritable inputs fail closed. Ordinary model/spawn parameters and compatibility receipts never confer this grant. Final boundary suite passed 59/59, including the configured loopback workflow and raw-byte drift negatives. No automatic promotion of CLI chat audits or readiness credit.

- [x] P6.4 Make the audit sharding rubric and coverage oracle agree.
  - Depends on: P6.2, P6.3
  - Touch: audit guide/pattern, `evals/buffbench/plan-sharding-signals.ts` and evaluator. Use one scope classifier/rubric and count actual joined pair, subsystem, domain and snapshot IDs with verified receipts; no round-robin inferred coverage from headcount or repeated names. Preserve focused checks without costly broad sharding and require explicit out-of-scope or missing slots for broad requests.
  - Acceptance: A broad plan with enough agents but duplicated/absent coverage cannot pass; actual paired findings and verified features can; read-only/skipped/heuristic cases keep the correct evidence label.
  - Validate: T `./evals/buffbench/__tests__/plan-sharding-signals.test.ts` `./sdk/src/__tests__/audit-intelligence.test.ts`; add nominal and negative real-trace fixtures.
  - Verified: real offline SDK joined audit traces pass positive source coverage, then fail when a join is removed; PLAN remains a no-write/read-only trace. The combined audit selection passed 231 with one platform skip. Copied IDs and repeated slots do not count.

## P7 — CI, installed-agent acceptance, and closeout

- [x] P7.1 Align test inventory, evidence accounting and eval configuration.
  - Depends on: P0.1, P5.1
  - Touch: root/workspace test manifests, `cli/scripts/run-cli-tests.ts`, `.github/workflows/{ci,nightly-e2e,eval-pr-subset,nightly-evals}.yml`, `evals/buffbench/regression-gate.ts`, testing docs. Use one authoritative per-workspace intended suite inventory and fail loud on partial discovery, unexpected empty or nonexistent suites. Explain intentional exclusions, install/provision only needed pinned capabilities for required platform lanes, and expose executed/skipped/missing/retried counts. Cover SDK/runtime/CLI evidence changes in eval triggers; publish distinct no-key, no-baseline, dry-run, live, failed outcomes. Give jobs only the named secrets at the step that needs them; no all-secrets env inventory.
  - Acceptance: Local/CI commands select documented matching sets, including intended CLI and agents E2E lanes; absent native/browser/tmux prerequisites are explicit. Missing baseline or dry run cannot imply verified live regression performance. Fixture changes exercise triggers and leaked/implicit success paths without printing secrets.
  - Validate: T `./cli/src/__tests__/run-cli-tests.test.ts` and the checked-in CI/eval guard tests; compare actual suite inventories, run `cd cli && bun run test` and affected package schedules, and exercise key-free dry-run status.
  - Verified locally: authoritative unit/integration inventories converge on the CI matrices; both SDK/CLI integration lanes passed with egress isolated as described above. Dry-run and key-free modes executed zero cases and yielded no live baseline; missing or incomparable baselines and lookup failure do not claim a verified regression comparison. Named provider secrets are scoped to the live steps. No hosted workflow or live scores were exercised.

- [x] P7.2 Tighten individual integration tests for real boundaries, errors and custody.
  - Depends on: P0.1, P1.2, P2.1, P3.1
  - Touch: `agents/e2e/`, `sdk/e2e/`, update outdated test comments/docs. Replace permissive schema stubs and fabricated success with actual parsed outputs and confirmed postimages where the seam is being asserted. Use a rendezvous for cancellation and exact invalid-agent/outcome assertions, including no late effects. Keep opt-in Deep/live/provider/native status visible; distinguish classifier evidence from verified OS enforcement. Test stale read after compaction, refusal, refresh and confirmed edit with the real code path.
  - Acceptance: Invalid agent cannot pass merely by not throwing; cancellation observes exact terminal reason and joins cleanup; Deep opt-in unauthorized/unavailable is not a pass; real SDK gate and permission fixtures fail when their predicates are removed.
  - Validate: T `./agents/e2e/editor-orchestrator-contract.e2e.test.ts` `./agents/e2e/context-pruning-threshold.e2e.test.ts` `./sdk/e2e/workflows/error-recovery.e2e.test.ts` `./sdk/src/__tests__/run-host-execution.test.ts`; use the documented native opt-in lane for OS claims.
  - Verified: 62 focused source cases passed, 6 intentional skips. The SDK observes retained native `cap.v4` across real semantic compaction, rejects an identical-looking same-length rewrite without mutation, then commits exact bytes after a fresh read. One separate native opt-in case passed for the selected existing Linux x64 GNU artifact with Bubblewrap; no new artifact or other platform inference.

- [x] P7.3 Test copied example authority and the exact install artifacts.
  - Depends on: P3.4, P4.1, P7.1
  - Touch: `openbuff.json.example`, `openbuff.d.example/`, `sdk/scripts/verify.ts`, CI/release packaging. Verify copy-and-resolve against a loopback provider (root and all necessary child roles, missing route, trusted versus untrusted hooks). Correct mismatched examples and ensure hook examples don't imply tests ran in a non-testing lane. Test the exact tarball with isolated lock-backed compatible fixtures using `npm ci` where supported; test extracted CLI plus CLI SDK bundle, CJS/ESM and generated types/grammars. Do not publish from the test.
  - Acceptance: The config fixture needs no live key and reports unresolved routes before delegated work. The same candidate artifact validated is the one eligible for release; package does not contain private fixture/profile state, install dependency provenance is recorded, and skipped platform cells are explicit.
  - Validate: Build SDK/CLI with the documented pinned toolchain, run existing SDK compatibility and packed-language-asset fixtures against owned artifacts, add fresh copied-config and trust matrix.
  - Final exact SDK: fresh Linux x64 candidate `497cb47669387f71bc763d5b8b829c3305e77b5df46844156b37ae512a65bf9c` built with Bun 1.4.4, Node 26.13.1. `sdk/scripts/verify-installed.ts --require-pinned-node --fetch-locked-cache` populated 154 public integrity-pinned releases, then `npm ci --offline --ignore-scripts` on the same pinned Node/npm 11.20.0 installed all 166 locked host packages without workspace/ancestor links. Effective lock SHA-256 `e5b2f1c8e671b15eb6de5420fb60b603cfdffb3c7dce460ae38d3d1a55e9b381`; extracted ESM `51571cb6d52ccec758f57b82b694c7d8d1f7dce0fa2096751e912634dc5d4635`. CJS/ESM, copied route/trust controls, declarations and languages passed with separately isolated 15-case packaged lifecycle. `publish.ts --check --require-installed` verified the exact archive and current dependency/runtime evidence. Logs/artifact: `/var/tmp/openbuff-reliability-sdk-verified.jyC8J9/`.
  - Final exact CLI: Linux x64 archive `30489f847ac7483bb422fb400343f4034b90d1f488f72b5722e9d629697d45c4`, ELF `e04250d59f15fe3bc5b9d48d6c2a0c6257a51249ced271b486a0026b11fcd8af`, 32 archive members. Built in a private offline overlay with the pinned Bun baseline compile target and prebuilt native sidecar. `cli-release-candidate.ts` verified help (including the optional tmux flag), version, 14/14 code-map queries, and all three headless exits (validated 0, missing hooks 1, unavailable child route 1). Logs/artifact: `/var/tmp/openbuff-reliability-cli-verified.x5Si5Q/`. No hosted release or other platform cells exercised.

- [x] P7.4 Require an offline default-lifecycle acceptance gate for PR/release.
  - Depends on: P1.6, P2.3, P2.4, P2.5, P2.6, P2.7, P3.2, P3.3, P4.2, P4.3, P4.6, P4.7, P5.2, P5.3, P6.4, P7.1, P7.2, P7.3
  - Touch: actual shipped CLI and packed SDK fixture under `test/fixtures/body/` and CI/release gates. Use scripted loopback inference in a credential-free worker that denies non-loopback egress, real discovery and selected tool calls, real context preservation across compaction/restart, actual scoped writer/editor and exact mutation receipt, configured test executing a known case, independent reviewer of the final bytes, and a receipt-bound checkpoint. Cover refused/no hooks, stale authority and review, persistent finding, wrong/waived mode, denied writes, missing route, timeout/cancel and cleanup. Measure bounded concurrent default actors with distinct run/attempt IDs, no effect bleed and selective cancellation; do not use wall-clock-only assertions. Keep fast source and heavier packed lanes separately attributable.
  - Acceptance: Positive fixture proves the whole chain using shipped definitions and real tools; disk/exit/case ID/evidence/checkpoint match. Each negative case demonstrates no false acceptance or late effect. Captures report exact selected/executed/skipped counts, identity, and platform; platform-specific behavior separately verified or unclaimed. Both PR and release gating are wired without needing external credentials.
  - Validate: Run the new deterministic source and exact-artifact integration in ordinary CI and offline against release candidates; run the owned prerequisite browser/PTY/OS lanes for claims made there. Confirm no published artifact is needed for the test.
  - Verified: `scripts/run-offline-base2.sh` required and passed exactly 15/15 in source, extracted SDK, and lock-installed SDK cells, with no skips and independent loopback-only namespaces. The shipped Execute Plan chain crosses real semantic compaction, rejects a wrong digest, recalls exact archived bytes, retains the writer/editor postimages, runs the named asserting Bun case, verifies independent native review and accepts the live checkpoint. A fresh SDK client restores serialized state, recalls the same evidence and claims the next task without replay. The overlap control holds both actual editor replies after independently correlated reads, cancels one run, supplies its late reply, and verifies only the survivor edited, validated and completed. Run, attempt, child and workspace identities differ. PR/source and release gates are wired, and the exact CLI archive passes a separate three-case headless smoke. No hosted or product-provider run.

- [x] P7.5 Close every audit item with evidence, migration notes and final compatibility checks.
  - Depends on: P2.6, P3.5, P3.6, P4.4, P4.5, P4.8, P5.5, P5.6, P5.7, P6.4, P7.4
  - Touch: relevant guides, public types, docs, eval contracts and this checklist. Compare this coverage index against shard findings, including lower-priority and policy/UX notes. Regenerate synchronized agent/type surfaces; update mode, execution, skip/waiver, terminal profile, memory and host readiness docs. Document migration, defaults, explicit opt-in, unknown/red flags and platform gaps; record verification for new and old SDK/ACP/CLI consumers and independent review. Only the operator can accept a scope change; don't quietly close unsupported requirements as fixed.
  - Acceptance: Every issue tag has a confirming task result and an evidence location, or documented approved scope decision; no uncovered matrix entries, compatibility gaps hidden by fallback, newly public unapproved capability or outstanding blocking findings. No source or deployment action runs from opening this plan.
  - Validate: Run affected CI schedules/typechecks, generator/prompt/tool-registration guards, SDK build/package and final scripted integrated lane; compare tool capability inventory, validation kinds, cleanup and artifact baselines. Independently review all high-priority boundary changes.
  - Final verification: `bun --no-env-file --no-install run typecheck` passed in `common`, `agents`, `packages/agent-runtime`, `sdk`, `cli`, `evals`, and `scripts`. Tool definition stubs and the CLI initial-agent type source are synchronized. Gate-helper drift, config sync, tool registration, workflow parsing, and `git diff --check` passed. Existing docs describe the guarded/legacy split and each explicit opt-in.
  - Final isolated schedules used private profiles and writable overlays with loopback-only egress, Bun 1.4.4 and Node 26.13.1. Unit: `common` 2,117; `agents` 1,488; `packages/agent-runtime` 3,394; `sdk` 7,265/21 skipped; `cli` 5,057/278 skipped; `evals` 428; `scripts` 478/1 skipped. All selected files loaded; no failures. Integration: SDK 49/49, CLI 17/17. The previously interrupted SDK schedule completed uninterrupted across all 324 files. JSON receipts and logs: `/var/tmp/openbuff-reliability-final-suite.AcAmih/`.
  - Root-owned system Git was intentionally unavailable in the user namespace; the isolated local synthetic custody group with Git visible separately passed 45/45. Independent review found stale release evidence, archive/receipt read aliasing, a different npm interpreter, mismatched staged resolutions, and overlapping audit state. The final boundary controls require current lock/runtime digests, bounded no-follow reads, the pinned Node for npm, exact artifact selectors and a disjoint audit ledger. The 59 focused follow-up controls passed; the final install recheck uses the same bounded receipt reader. Local source/installed artifact checks do not certify hosted, live-provider or cross-platform behavior.

## Finding-to-task coverage

The tags below follow the order of the original reports. Each maps to a primary implementing task or explicitly split primary tasks. Matching symptoms in multiple shards intentionally share a fix, not a separate implementation. P0.1 and P7.4/P7.5 provide shared regression and closeout evidence.

| Finding | Issue | Planned work |
|---|---|---|
| R01 | Execute Plan cannot claim/checkpoint/advance | P2.7 |
| R02 | FAST serialized validation contradicts the roster and prompt | P2.6 |
| R03 | Explicit roots and ACP can disagree with the displayed PLAN mode | P1.3 |
| R04 | `@` suggests agents the selected root can't spawn | P1.4, P3.4 |
| R05 | Decision-capture prompt without a callable tool | P4.7 |
| C01 | ACP override erases index; SDK has no default usable query implementation | P4.1 |
| C02 | Scoped subtree basename loses nested fallback paths | P4.2 |
| C03 | File lister/picker text drops paths, failures and cap/truncation | P4.2 |
| C04 | General agent heuristics omit real concrete file reads | P4.3 |
| C05 | Librarian clone success, path/retention/cleanup and PLAN mismatch | P4.4 |
| C06 | Docs lookup cannot pin versions or reliably handle ambiguity | P4.5 |
| M01 | Root cannot call `record_decision` | P4.7 |
| M02 | Execute Plan omits native status tooling | P2.7 |
| M03 | Ambient CWD and non-atomic plan revisions | P2.7 |
| M04 | Exact recall provider selector and lost local provenance | P4.6 |
| M05 | Shared task-memory mutation without copy-on-write | P4.7 |
| M06 | No first-class operator apply of reviewed memory proposal | P4.8 |
| M07 | Synthesizer scope and persisted report are prompt claims | P6.3 |
| M08 | Decision acknowledgment doesn't prove durability | P4.7 |
| I1 | Automatic doc writer rejected and failure treated as done | P1.6 |
| I2 | Advisory writer scopes and incomplete repair/lease authority | P1.5 |
| I3 | Dependency false success, incomplete raw bases and unproven rollback | P5.5 |
| I4 | Manager/policy mismatch, broadened selectors, lockfile no-op mistakes | P5.4, P5.5 |
| I5 | Narrow task terminal profiles not bound in ordinary execute | P5.4, P5.6 |
| I6 | Diagnostic-only path fix loses finding progress | P2.2 |
| I7 | Editor no-action retries not bounded | P2.2 |
| I8 | Attempt-only edits enqueue unchanged paths | P2.2 |
| I9 | Stale `cap.v3` and range-overwrite guidance | P2.2 |
| V01 | Repair claims can overrule repeated independent findings | P2.3 |
| V02 | Wrong workspace/unreadable/deletion marker; reuse missing requirement basis | P2.1 |
| V03 | Same-path hook writes retain stale specialist approval | P2.4 |
| V04 | Waiver/skip mislabeled green; hook failures classified by prose | P1.1, P1.2, P2.7 |
| V05 | Config-only/security/manifest delivery misses reviewers | P2.4 |
| V06 | FAST mismatch, Deep triage by ID and misleading retry defaults | P2.6 |
| V07 | `/review` authority and headless acceptance are untyped/incomplete | P1.2, P2.5 |
| V08 | Duplicate post-repair validation and lost reused summary | P2.2 |
| TEST-01 | Both automatic test-writer handoffs rejected | P1.6 |
| TEST-02 | Test-only write boundary is advisory | P1.5 |
| TEST-03 | Basher summary loses refusals/timeouts, no executed-test proof and weak log custody | P1.1, P1.2, P5.2 |
| TEST-04 | tmux/debugger/task terminal profiles don't bind or don't work | P5.4, P5.6 |
| TEST-05 | Lost UI/diagnostic receipt, ambiguity and incomplete cleanup | P5.6 |
| TEST-06 | Unproven criterion coverage, group outcomes and no-op claims | P1.6, P5.2 |
| TEST-07 | Missed affected tests, unsafe CWD construction and CLI schedule drift | P5.1 |
| TEST-08 | Targeted validation wrong FS/weak states/cancellation/concurrency | P5.3 |
| TEST-09 | Browser smoke false success, approval and bounded observation gaps | P5.7 |
| TEST-10 | CI inventory, skips, host/platform dependencies, lane proof | P7.1 |
| TEST-11 | Eval filters, unverified baseline/dry-run and broad secret exposure | P7.1 |
| RT-01 | Same-ID PLAN override removes intended admission authority | P1.3 |
| RT-02 | Trusted discovery imports non-agent session code | P1.4 |
| RT-03 | Direct/generic alias, collision, hidden tool and allowlist inconsistencies | P3.1 |
| RT-04 | MCP narrowing can turn into implicit all-tools | P3.2 |
| RT-05 | Advisory path scope, inheritance, and no true zero grant | P1.5, P3.2 |
| RT-06 | Pre-handler refusals, input alias and mixed-batch receipts lost | P3.1 |
| RT-07 | Supervision degrades silently; Chrome sandbox compatibility unlabelled | P3.3, P5.7 |
| RT-08 | Host-delegated tool gaps and help/registration not equal to dispatch | P3.4 |
| RT-09 | Repeat discovery and unbounded detached settlement retries | P3.3, P3.5 |
| E01 | Deterministic E2E outside PR; no complete installed-root proof | P0.1, P7.1, P7.4 |
| E02 | Overpermissive test stubs and synthetic editor/tool evidence | P0.1, P7.2 |
| E03 | Compaction proof doesn't exercise real refreshed edit authority | P7.2, P7.4 |
| E04 | SDK error/cancel false positives, skipped Deep validation and weak smoke | P7.2, P7.4 |
| E05 | Classifier/native proof gap, no-effect and untrusted-hook controls | P1.3, P7.2, P7.4 |
| E06 | Concurrent real edits/review/cancellation not proven | P7.4 |
| E07 | SDK verify not exact publish tarball/lock-backed contract | P7.3 |
| E08 | Copied example route/hook/trust readiness not proved | P7.3 |
| A01 | Audit source-inspection coverage overclaimed as readiness | P6.2, P6.3 |
| A02 | Audit findings retry loses structural receipt | P6.2 |
| A03 | Incompatible durable/PLAN/unwritable instructions and synth scope | P6.3 |
| A04 | Shard rubric drift and headcount substituted for actual coverage | P6.4 |
| A05 | Feature follows link target bytes not bound to inventory | P6.1 |
| A06 | Synchronous repeat scans and quadratic aggregation | P6.1 |
| S01 | No host-owned isolated parallel edit allocation and integration | P3.6 |
| S02 | Docs writer prompt misroutes source comments | P1.6 |
| S03 | MCP index drops result detail/provenance relative to CLI | P4.1 |
| S04 | Root model readiness can mask missing child routes | P3.4, P7.3 |
| S05 | Repeated local FTS archive construction should be measured | P4.6 |
| S06 | BuffBench dry-run, no-baseline and live results lack clear separation | P7.1 |

**Evidence key:** R [root](../audit-agent-tool-coverage-2026-11/findings/root-delegation.md); C [retrieval](../audit-agent-tool-coverage-2026-11/findings/context-retrieval.md); M [memory](../audit-agent-tool-coverage-2026-11/findings/memory-handoff.md); I [implementation](../audit-agent-tool-coverage-2026-11/findings/implementation.md); V [review](../audit-agent-tool-coverage-2026-11/findings/review-gate.md); TEST [testing](../audit-agent-tool-coverage-2026-11/findings/testing.md); RT [runtime](../audit-agent-tool-coverage-2026-11/findings/runtime-tools.md); E/A [end-to-end and audit contracts](../audit-agent-tool-coverage-2026-11/findings/end-to-end.md). S01/S02 are implementation follow-ups, S03 retrieval, S04 root routing, S05 memory, S06 end-to-end/evals.
