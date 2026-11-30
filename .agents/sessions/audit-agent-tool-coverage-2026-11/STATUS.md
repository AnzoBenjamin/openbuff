# Agent and tool audit coverage

- Checkout: `6d5364de3`; no tracked source, config or tests changed.
- Scope: the shipped coding lifecycle and the local/ACP/SDK interfaces that affect it, not a general codebase security or release audit. The project breadth classifier recognized `agents` and `runtime` and returned `unclear`; repository size and the cross-package tool path warranted eight vertical shards rather than a single-file review.
- Inventory: 49 shipped definitions, including 8 roots, compared to the generated CLI registry. Effective initial built-ins, progressive ceilings, generator tools, and child allowlists are in [TOOL-MATRIX.md](TOOL-MATRIX.md).
- Discovery: the local cached index was unusable; built a read-only index in memory (2,171 paths), queried search and command modes, and verified code against the checkout. The SDK structural service reported 3,482 paths in the selected inventory, snapshot `4a4f41d9d39fbe23ca9572f6145e4b94bab5a09144ee13088a3a3d172c31fc62`. These counts measure discovery breadth, not individually audited files. Feature scans provided heuristic leads only. This external audit does not claim a native Openbuff `evaluate_audit_coverage` receipt or product readiness.

## Coverage matrix

| Shard | Feature evidence | Coverage |
|---|---|---|
| [Root delegation](findings/root-delegation.md) | TUI/headless/SDK entrypoints, base root modes, actual tool and spawn availability, child routing | Source, generated definitions, offline probes |
| [Retrieval](findings/context-retrieval.md) | File discovery, read/index/search implementation, docs/web/librarian, thinker, evidence handoff | Source and existing tests; local index query by audit lead |
| [Memory and handoff](findings/memory-handoff.md) | Recall/compaction, structured output, plans/audit artifacts, knowledge management, CLI and SDK durable storage | Source, offline task/memory suites, effective-surface probe |
| [Implementation](findings/implementation.md) | Editor/writer/repair, edit authority, dependency operations, path ownership/leases | Source, offline suites and handoff/error probes |
| [Review](findings/review-gate.md) | Independent code/security/specialist review, blockers, snapshots, repair, bypass, completion | Source, isolated unit/generator tests and result probes |
| [Testing](findings/testing.md) | Test design, writing, command selection, running, refusal, evidence; TUI and browser smoke | Source, offline suites and classifier/generator probes; not actual browser/TUI work |
| [Runtime tools](findings/runtime-tools.md) | Declared/effective tools, schema/dispatch, child authority, optional providers and transport boundaries | Source, unit and SDK integration fixtures |
| [End-to-end evidence](findings/end-to-end.md) | CI/eval schedules, composition gaps, broad-audit contracts, installed-consumer evidence | Source and selected deterministic tests |

Audit checklist used: security/permissions, correctness, state mutation, error handling, performance, dependency hygiene, test coverage, and API contracts. Entry points, declaration/registration, execution, consumers, docs, and relevant unavailable/skip/failure/cancel states were considered. Findings with only a source trace are not labelled live reproductions.

## Tracked subsystem enumeration

| Top-level directory | Disposition |
|---|---|
| `.agents/` | Limited: project-agent loading/trust and session/artifact surfaces; personal/team templates, skills and historical sessions are not an audit of shipped roles. |
| `.bin/` | Out of scope: repository environment wrapper, not shipped tool dispatch. |
| `.github/` | Audited: workflow/test/eval/release evidence relevant to these roles. |
| `.vscode/` | Out of scope: IDE workspace settings. |
| `agents-graveyard/` | Out of scope: archived definitions, not shipped. |
| `agents/` | Audited: all shipped declarations, relevant phase implementations, prompts and tests. |
| `cli/` | Audited: TUI/headless/ACP selection, agent registry, tool binding, memory, hooks and test/publish evidence; not unrelated screens. |
| `common/` | Audited: relevant tool schemas, policy/metadata, shared plan/knowledge/validation contracts. |
| `docs/` | Audited: relevant mode, tool, request-flow, permission, validation and testing contracts; not unrelated roadmap history. |
| `evals/` | Audited: lifecycle, retention, sharding, and regression coverage relevant to the question; not individual benchmark tasks. |
| `openbuff.d.example/` | Audited: role routes, provider expectations, and hook examples. |
| `packages/` | Audited: `agent-runtime`, retrieval interfaces in `indexer`/`code-map`, relevant BYOK adapter integration. `build-tools` compiler internals and unrelated vendor/provider internals out of scope. |
| `rust/` | Limited: native admission and platform/dependency interface; Rust internals and OS sandbox implementation not audited. |
| `scripts/` | Audited: relevant binding, guard, indexing, and smoke/validation entrypoints, not all utilities. |
| `sdk/` | Audited: run/template dispatch, tools and hook evidence, memory and ACP, related test coverage. |
| `test/` | Audited: selected owned fixtures and what they prove; other fixtures out of scope. |

Root manifests, `openbuff.json.example`, and Bun/test setup were consulted where relevant. Untracked/ignored local-only config, credentials, build/dependency directories, runtime state, logs and caches were out of scope (including `.aws`, `.codex`, `.idea`, `.omx`, `.openbuff`, `.tmp`, `debug`, `e2e-traces`, `node_modules`, `scratch-logs`, `tmp`, and `web`). The derived CLI bundle was read only to compare counts and tool surfaces.

## Verification performed by the audit lead

Bun 1.4.4 with `--no-env-file --no-install test --isolate`: **1,140 passed, zero failed across 52 explicitly selected files**. This total does not include overlapping shard runs. Suites cover declarations/reachability, model tool disclosure, handoffs, spawn jobs and permission boundaries, index/recall and memory/strict reads, MCP filtering/execution, edit/repair, hook/targeted validation, source-review attestation, deterministic gate transitions, and audit receipts. A filtered Base2 file ran three focused cases (two repeat-finding cases, one mode opt-out). The audit also ran targeted generator/capability probes for the reported writer refusals, missing plan/decision tools and no-hooks green result. No external provider, full monorepo suite, published artifact workflow, native sandbox run, or real UI smoke was executed by the audit lead.
