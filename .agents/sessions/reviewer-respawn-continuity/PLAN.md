# Reviewer respawn continuity plan

## Decision

Keep fresh reviewer executions. Improve the durable review-case handoff rather than resuming reviewer transcripts or keeping idle agent processes alive.

## Goals

- Preserve every active finding across repair rounds so a fresh reviewer can verify or independently re-raise it.
- Make prior attestation summaries truthful when receipts are old, drifted, scoped, or storage-truncated.
- Give each fresh reviewer bounded, structured repair-attempt history and a clear current repair delta.
- Reduce repeated rediscovery and repair-loop churn without weakening independent judgment.
- Preserve exact current-byte reads, snapshot attestation, new-finding detection, and existing gate credit rules.

## Confirmed gaps

1. `buildReviewerRoundLedgerLines` displays only 12 active findings and silently omits the rest from the reviewer prompt.
2. Specialist re-reviews do not reliably activate the repair-round ledger because the header uses only the final-reviewer round counter.
3. Attested-file lists look exhaustive even when receipts are storage-compacted or display-truncated.
4. The ledger compares reviewer-reported snapshot fingerprints instead of the stronger gate-computed receipt identity.
5. Repair receipts guide control flow but are not retained as structured context for the next reviewer.
6. Existing tests codify the 12-finding truncation and do not cover truthful attestation summaries or repair-delta handoffs.

## Already solved; do not regress

- Fresh agent identity and independence from parent conversation history.
- Exact snapshot/file attestation and live-content freshness checks.
- Runtime-confirmed repair mutation tracking, no-progress detection, and cycle guards.
- Re-raising open findings by stable identity and allowing genuinely new findings to block.
- Reviewer-family isolation and bounded structured receipts.

## Implementation stages

### Stage 1: Durable repair-attempt handoffs

- Add a JSON-compatible repair-attempt record to `agents/base2/gate-state.ts`.
- Retain bounded per-reviewer history with total counts and explicit truncation markers.
- Record final, security, and specialist repair outcomes after receipt extraction and mutation accounting, including partial or no-progress attempts.
- Separate requested validation from executed validation evidence.
- Clear repair-attempt history when the gate passes.

### Stage 2: Complete, truthful reviewer packets

- Render every current active finding for the relevant reviewer family, preserving original text and stable IDs.
- Pass the appropriate repair-round counter explicitly for final and specialist reviews.
- Summarize prior attestations using gate-computed receipt identity; label old/truncated file lists as examples rather than exhaustive state.
- Add bounded repair history and a distinct current repair delta containing status, addressed finding IDs, confirmed changed paths, and requested validation.
- State that repair claims are navigation aids only: the reviewer must inspect exact current bytes and may omit fixed findings or raise new ones.

### Stage 3: Regression coverage

- Replace the truncation-contract test with complete 13+/25-finding handoff assertions.
- Cover specialist repair rounds, reviewer-family filtering, multiple attempts, partial/no-progress repairs, and legacy state.
- Cover exact-current versus drifted attestations and storage-truncated receipts.
- Verify that repair context does not suppress independent findings or bypass snapshot/coverage requirements.

### Stage 4: Validation

- Run focused Base2 ledger and lifecycle tests.
- Run reviewer/fingerprint and specialist ordering suites.
- Run the agents typecheck and serialized shipped-agent contract tests.
- Inspect the final diff for unintended gate-policy changes.

## Non-goals

- General child-agent resume or transcript inheritance.
- Changing condone, receipt minting, gate credit, or snapshot freshness policy.
- Treating repair summaries or prior receipts as proof that current code is correct.
- Adding dependencies or live-model requirements to deterministic tests.

## Acceptance criteria

A fresh post-repair reviewer receives all active findings and a bounded, truthful account of what the repair claimed and actually changed. It still reads and attests to the exact current snapshot, and any fixed, incomplete, or newly introduced issue follows the existing independent gate semantics.

## Implementation status

### Completed

- Added durable, JSON-compatible repair-attempt state for final, security, and specialist repairs.
- Preserved every active finding verbatim; removed silent 12-finding omission.
- Added bounded current-delta and chronological repair-history packets, including requested-vs-executed validation labeling.
- Added the ledger to security reviews and to specialist initial reviews and protocol retries.
- Switched exact-snapshot receipt summaries to gate-computed `gateId` identity and made compacted file lists explicitly non-exhaustive.
- Bounded retention to eight attempts per family and 24 overall while protecting the newest attempt for active/owed reviewer families.
- Cleared repair history on all gate-pass paths, including conversation-state reuse.
- Added unit, lifecycle, multi-family eviction, compaction, retry, and regression coverage without introducing transcript resume.

### Validation evidence

- `bun --filter=@codebuff/agents run test` — **1501 passed, 0 failed** across 56 files.
- `bun --filter=@codebuff/agents run typecheck` — passed.
- Regenerated `cli/src/agents/bundled-agents.generated.ts`.
- `bun --no-env-file --no-install test --isolate sdk/src/__tests__/shipped-base2-contract.test.ts` — **18 passed, 0 failed**.
- `cd sdk && bun run typecheck` — passed.
- `git diff --check` — passed.

### Pre-existing fixture issue resolved

`execute-plan-with-tests` initially failed because its fixture hashed the provider-projected `read_files` response (`read:<id>`), while the archive correctly retained the native tool result (`cap.v4…`). The fixture now hashes and asserts the native result bytes while retaining provider-wire assertions for compaction behavior. The archive implementation and its corruption refusals were not changed.
