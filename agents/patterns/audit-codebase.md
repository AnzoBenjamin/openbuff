# Pattern: Audit a codebase (scope, join, verify)

Use for broad audits, reviews across subsystems, and production-readiness
assessments. The audit is inspection, not authority to change source or ship a
release. Follow the appropriate lane below; neither a Markdown map nor a report
is required to inspect a repository.

## 1. Measure scope and choose a lane

Use the scope rubric mirrored by `classifyBreadth` and
`evaluateMinimumShardRule` in `evals/buffbench/plan-sharding-signals.ts`:

- **Single explicit file:** use focused review, not the broad workflow.
- **Broad intent or at least three distinct subsystems in the requested
  scope:** use the broad workflow. A whole-repo request remains broad even in a
  small repo; the measured scope sets its actual size.
- **Unclear or narrow scope:** measure with bounded discovery. Review a focused
  scope directly or use a small helper where needed; there is no default shard
  floor for a one- or two-subsystem check.

Retain the `inspect_codebase_structure` snapshot and inventory for the chosen
scope. File paths, subsystem IDs, entrypoints, routes, commands, public APIs,
tests and the language/framework packet come from that native result;
`query_index` supplements it with semantic discovery. Prompt nouns are only
hints for choosing scope, not evidence that a subsystem was covered. Check
whether there is a frontend: cover its page/route wiring, navigation, API,
auth, loading/error/empty states, accessibility and responsiveness, or record
why frontend review is out of scope.

| Lane | Allowed audit effects |
| --- | --- |
| **Durable** (non-PLAN, host-bound and writable) | One host-selected `sessionSlug`, one `snapshotId`, and a set of expected `shardId`s. Each admitted auditor may create only `.agents/sessions/<slug>/findings/<shard-id>.md`. A separately admitted synthesizer may create only that session's `AUDIT-REPORT.md`. No source, `MAP.md`, `STATUS.md`, or plan writes are conferred by audit authority. |
| **PLAN / read-only / unwritable / unbound** | Bounded inspection and inline findings only. No `write_audit_findings`, shell or map renderer, or `synthesizer`. Do not substitute another path/tool or claim a saved report. The separate PLAN artifact workflow remains unchanged. |

If native inventory/read capability is unavailable, use the permitted bounded
read tools, label the inspection partial, and name the scope you could not
verify. In the no-write lane, use bounded file-picker discovery and reasoning
only as useful, omit durable shard parameters, and return compact inline
findings with exact references and explicit omissions. Do not keep spawning
agents to reach a persistence gate this lane cannot satisfy.

## 2. Join real discovery/audit pairs

Use vertical feature slices (entrypoint → implementation → consumers → tests,
docs and failure states) and allocate additional structural/domain work where
needed. In a durable broad audit, each in-scope subsystem must have a distinct
joined discovery/audit pair. A cross-subsystem pair can contribute coverage to
several slots but fills the pair floor once. Plural spellings, repeated
geometry, spawn requests, and child headcount never establish coverage. Run
independent discovery and audit work in waves bounded by the advertised spawn
batch limit. Join each wave before planning the next.

1. Join a `file-picker` and record its concrete discovery agent ID and exact
   candidate paths. That child is discovery-only and cannot issue a
   `structuralReceipt`. A failed/partial discovery is a gap, not a successful
   pair. Split a large scope rather than pretending one bounded shortlist is
   the full inventory.
2. Assign a `general-agent` the actual files from that result and the native
   snapshot, host-bound session/shard IDs and assigned subsystem/domain IDs.
   The typed trace links the audit spawn's `params.auditDiscoveryAgentId` to
   the earlier joined picker instance, not an agent type or label. This is
   linkage evidence, not write authority. Inspect the assigned source and only
   claim the files/domains actually checked.
3. For the durable lane only, have that shard call `write_audit_findings` with
   the exact host-assigned `sessionSlug`, `shardId`, `snapshotId`, structured
   findings, and actual subsystem/feature/file/domain coverage. For an examined
   shard with zero issues, use empty findings and `noIssuesFound: true`; this
   does not waive the coverage requirement. Join its exact typed
   `structuralReceipt`, not a `set_output` reconstruction, Markdown title or
   path/count summary. A byte-identical retry returns the same exact receipt;
   a collision or failed write is not a second receipt. Never choose another
   slug or shard ID to bypass the bound allocation.

### The eight audit domains

Use the canonical IDs in the receipt, and cite file:line, consequence, and a
specific fix for every finding:

| Domain ID | Check for |
| --- | --- |
| `security` | Auth/permission gaps, input and path validation, injection surfaces, credential exposure |
| `correctness` | Broken invariants, incorrect results, race conditions and unchecked type assumptions |
| `state-mutation` | Shared mutable state, ordering, stale state, cancellation and resource cleanup |
| `error-handling` | Swallowed errors, misleading success, missing recovery and failure diagnostics |
| `performance` | Expensive hot paths, serialized I/O, unbounded work and memory |
| `dependency-hygiene` | Missing, unused, duplicate or unpinned dependencies and version risk |
| `test-coverage` | Missing runtime wiring and error-path tests, flaky or over-mocked tests |
| `api-contract` | Incompatible API/ABI, configuration, CLI flag and event changes |

## 3. Check coverage and report its limits

Probe each claimed or discovered user-visible feature with
`inspect_feature_completeness`. Pass its `coverageReceipt`, the exact joined
`structuralReceipt`s, and the same native snapshot to `evaluate_audit_coverage`.
For feature attestation, copy `read_proofs: [{ path, read_capability }]` from
successful whole-file `read_files` results (`editAnchor.readCapability`) in
the same run. Do not change the `evidence_kind` label to promote a heuristic
receipt. Missing bound reads or a stale snapshot cannot verify the feature.

Track **every in-scope subsystem × canonical domain on that snapshot** and
actual covered files. Label slots `verified`, `missing`, or `out-of-scope`
with a specific reason. Account for every relevant top-level directory;
include explicit `out_of_scope: [{ id, reason }]` entries for requested
exclusions. Native generated, live-state, or empty dispositions are not audit
credit. Don't infer a slot from additional agents or silent omission. Re-shard
or report gaps instead of synthesizing a complete durable audit from partial
evidence.

Keep three observations separate: (1) source inventory/inspection coverage,
(2) feature maturity and observed gaps in tests or failure states, and
(3) actual release readiness. A verified feature inspection can show that the
feature is partial or unwired; verified source inspection never means that
runtime, end-to-end or release validation ran. The no-write lane can still
return useful findings, but its prose is not durable, verified audit coverage.

## 4. Render only after durable admission

Only after the current native coverage result confirms complete **source
inspection** and the joined pair/slot check has no gaps may the host bind the
synthesizer. The host recovers each expected shard with
`recoverAuditFindings({ cwd, fs, reference, signal })` and checks the exact
recovered receipt, path and hash against the joined artifact. It supplies an
`AuditSynthesisBinding` through the trusted generator context: one session,
one snapshot, the expected IDs, the matching exact path/hash references, and
`.agents/sessions/<slug>/AUDIT-REPORT.md`. Prompt paths, `params`, report
prose, and directory globs cannot supply authority. The isolated SDK host
composition supplies this grant for host-selected scope and fresh native
operations. Stock model-driven spawns do not receive this allocation yet:
without a current host grant, stay inline. A legacy findings-tool result or
successful coverage check is not synthesis authority.

The synthesizer uses only the admitted findings and does not read source,
enumerate directories, or overwrite a report. Its draft is not a receipt.
Link the report only when `{ status: 'written', reportPath, reportReceipt }`
agrees with the host's confirmed native creation effect for those bytes and
that target. `not-written`, unsupported writes, stale/missing findings,
collisions, and missing receipts mean no report path is claimed. Give inline
priorities and limits instead; do not create a replacement through another
agent or terminal command.

The old human-readable structural map is an optional, separately authorized
renderer (`bun run scripts/build-structural-map.ts --out <approved-path>`), not
part of audit admission or coverage. Its `--check-stale` mode examines the
retained map without replacing it. Never require or run it as a fallback for
PLAN, read-only or unwritable scratch.
