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

### Review follow-ups (2026-12-02)

A review of the first implementation found these gaps; all are fixed:

1. Specialist packets were told "Repair round: N. This is a re-review." from the
   shared `specialistRepairRoundCount` even when the family had no findings or
   attempts of its own. The round header now appears only for a family with its
   own open findings or repair attempts, and its own latest attempt round wins
   over the shared counter.
2. A family's repair history survived its own clean pass, so a later re-review
   (for example an owed revalidation after another family's repair) saw a stale
   "current repair delta". A `LOOKS_GOOD` receipt now drops that family's
   attempts; `NON_BLOCKING` keeps them because its nits stay open.
3. Findings are rendered verbatim without gate-synthesized ids (`RF-…`), so the
   delta's "Addressed finding IDs" could not be matched to them. The latest
   repair's claim is now marked on its own `(gate note: …)` line under the
   finding it names; the delta reports how many claims were marked and names
   any claim not among the listed findings.
4. Security and specialist packets showed requested validation with nothing
   about what ran. Every delta now states executed validation: the final
   reviewer gets the gate-run summary for the exact snapshot, and packets
   without one (security and specialist reviews run before this snapshot's
   validation) say no executed result is included and to treat requested checks
   as not run.
5. Clearing a finding by omission left no evidence trail. Reviewers are now asked
   to add a `satisfied` requirementCoverage entry citing the exact file:line that
   fixes each cleared finding (all three reviewer families have that field).
6. Serialized repair attempts were only checked to be an array, so a malformed
   entry made the ledger throw. Entries are now validated on load and malformed
   ones dropped; a record missing `requestedValidationCount` is normalized.
7. With no open findings at all, the recorder stored every claimed id unfiltered,
   including other families' ids. Only ids naming the family's own open findings
   are recorded now.

### Validation evidence

On `main` with #95 (base2 prompt slimming) merged:

- agents: typecheck clean; `bun run test` 1514 pass / 0 fail; gate end-to-end
  66 pass. The new review follow-up tests fail without their fixes (one, the
  cross-family id filter with open findings, guards behavior that already held).
- Gate helpers `--check` fresh; N10 prompt budget passes.
- Repo-wide typecheck passes.
- SDK: 7339 pass / 0 fail; offline shipped Base2 lifecycle 18/18.

The shipped-base2 SDK fixture change described in an earlier draft of this plan
(hashing the native read result instead of the provider-projected one) is not
part of this PR: `main` already carries the same fix from #95.
