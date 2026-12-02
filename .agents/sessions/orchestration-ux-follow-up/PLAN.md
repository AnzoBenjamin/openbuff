# Openbuff orchestration UX and reliability — implementation plan

**Status:** Proposed; no implementation or acceptance tests have been run for this plan.

**Scope:** Local and attached launch, saved sessions and drafts, classic coding chat, Workspace and Lead, managed workers and Worktrees, F8 Activity and linked coordination, F10 Jobs, and inline, nested, and detached subagents. This follows up the [original workspace rollout](../workspace-orchestration/PLAN.md), using the existing [CLI design contract](../../../DESIGN.md) and [terminal acceptance harness](../../../docs/testing.md#workspace-orchestration-acceptance).

## Target experience

- **Open and work.** On a plain local launch, resume the latest usable chat for this worktree or focus a blank composer. Do not put a history picker in front of it. An explicit Workspace landing preference still works. Prompt, mode/agent, `--continue`, and `--attach` launches retain their distinct paths.
- **See what needs attention.** Workspace is a worktree overview: **Needs your input**, **Running**, and **Recent**, with **Continue**, **New chat**, and **History** visible. Saved captures and linked presence are labeled separately from live work. Users who never use Lead can keep working in ordinary chat.
- **Follow the work.** From Workspace or the Lead conversation: **named assignment → exact worker run → current step and tool outcomes → captured evidence or receipt**. From Activity or Jobs, offer a return to the exact source conversation/run where the source actually reports that provenance. Keep F7/F8/F10 and existing slash commands.
- **Keep your place.** `Enter` opens the selected item. `Esc` returns to the exact parent, with selection, filter, and reading position intact. A question or approval temporarily takes focus, then hands it back. A prompt or guidance draft always names its destination; no view change silently redirects or discards it.

## Shared rules

1. **Identity and authority are different.** Use existing canonical worktree scope, private profile/backend, and source-issued IDs. Keep saved chat ID, authenticated coordination/Lead ID, task ID, worker session/run ID, actor ID, and job/owner generation distinct. Relate them only when the source supplies the association. Keep actions typed, revalidate the exact target at dispatch, and never substitute a neighbor or a similarly named actor. UI state and retained observations grant no permissions.
2. **State and freshness are different.** Render live, connecting, live-empty, last seen, unsupported, or unavailable separately from queued, admitted, running, waiting for approval, stopping, terminal outcome, task/validation outcome, and cleanup confirmation. If a source cannot establish a state, show that limitation; do not infer success, idle, or custody.
3. **Navigation is read-only.** No model call, session creation, worker launch, replay, cleanup, or writer-lease acquisition from observation. Lead enablement, worker grants, delegation, peer task start, edits, cancellation, and job stop keep their existing explicit authority and consent boundaries. Managed execution stays on supported local Linux hosts with `flock`; the observer does not turn attached clients into worker hosts. No auto-merge, forced Worktree cleanup, or new worker shell/MCP/browser/descendant permissions.
4. **Reuse the coding CLI.** One themed shell and detail flow: outcome/action → short preview → existing Output Reader, native Markdown, and tool renderers where their source contracts fit. Use `SelectableList`, `Button`, terminal-cell-aware layout, semantic status with text as well as color, and a short action footer plus key help. Preserve the terminal background. Use a list and detail pane only when both fit; show one pane at a time in narrow splits. IDs, scope internals, and receipts belong in Details, not in the primary row.

## Delivery order

| Package | Shippable increment | Depends on |
| --- | --- | --- |
| **P0-A** | Chat-first startup, guarded session switching, and reliable launch intent | — |
| **P0-B** | Exact Inbox/Tasks selection and honest local log controls | — |
| **P0-C** | Fix background card status at the runtime/CLI boundary | — |
| **P1** | Shared navigation and draft ownership; repair Activity/Coordination | P0-A, P0-B |
| **P2** | Managed worker read projection, lifecycle integrity, and retained evidence | Shared identity/state contract agreed in P1; can build alongside the shell |
| **P3** | Actionable Workspace, Lead setup and composer routing, and Worktrees | P1, P2 |
| **P4** | Jobs provenance, scope, reader, and stop receipts | P0-B, P1; independent of managed worker dispatch |
| **P5** | Classic chat and subagent observation parity | P0-C, P1 anchors; independent of P3/P4 |
| **P6** | Cross-surface acceptance, compatibility, and rollout | All above |

Ship the three P0 fixes separately; don't wait for new screens. Land shared contracts before multiple packages edit `cli/src/chat.tsx`. For each package, write a failing regression against the real producer/consumer shape first, implement the smallest fix, and pass its gate before marking the package done.

### P0-A — Launch directly into work without losing drafts

- [ ] Make `chat` the fallback for an unset/invalid preference; preserve explicit `landingView: "workspace"`. Keep the launch-intent gates and no-provider-call behavior. Use the bounded newest-usable worktree capture selector for idle startup and no-ID local `--continue`; don't silently substitute a different chat for an explicit ID or attached seat. Preserve explicit provider/trust/project setup behavior.
- [ ] Replace timer-based consumption of a positional prompt on continuation with a readiness/dispatch handshake. While restore is loading or retryable, keep the intent pending and visible; claim it once when the exact submission is admitted. Invalidate it on an explicit cancel or owner change, not on a failed readiness check. A late restore must not send into a different chat.
- [ ] Route Workspace and History switches through one guarded handoff. Capture text, cursor, attachments, and existing queue/edit state by worktree and chat identity; honor busy/approval/processing guards. Give a blank chat a stable transient return key, or refuse the switch with a clear reason if safe retention isn't possible. Keep navigation state out of model history. Treat palette navigation to Workspace/History/Jobs as navigation, not a typed command submission that drains the existing draft.
- [ ] Distinguish no history, loading, no matches, unreadable index, and corrupt capture. Offer **New chat**, **Retry**, or the existing saved-capture inspector as appropriate. For local captures, separate **ready to type** from **live work verified**. Only label an exact interrupted turn when its checkpoint warrants it; browsing or restoring a capture must never replay it.

**Primary seams:** `cli/src/{index.tsx,app.tsx,chat.tsx}`, `cli/src/utils/{settings,launch-intent,run-state-storage,chat-history,workspace-navigation}.ts`, `cli/src/hooks/{use-chat-input,use-send-message}.ts`, `cli/src/commands/command-registry.ts`, History and session-restore components.

**Gate:** Extend `launch-intent.test.tsx`, `use-send-message-restore.test.tsx`, `chat-history-screen.test.tsx`, and `workspace-navigation.integration.test.ts`: empty/default/preferred landing, corrupt-newer capture, exact-ID refusal, slow restore then Retry with exactly one intended send, cancel and late restore, palette open/Back, and History/Workspace switch/Back with text, cursor, and attachments. Assert zero requests for launch/resume without a prompt.

### P0-B — Never act on a row the operator didn't select

- [ ] Make Inbox and Tasks resolve the same current ID for keyboard, mouse, and dispatched actions, including batched arrow → Enter/Accept and refresh. Use the synchronous selection pattern already in Workspace, but do not default to another target when the selected ID disappears. Keep a vanished peer filter scoped until the user chooses **All senders**. Revalidate before marking read, accepting, starting, cancelling, or archiving.
- [ ] Keep local Jobs explicitly **tail only** until that adapter can fetch a cursor: don't pass its incidental `nextBefore` through to the reader. Preserve authenticated shared/attached paging and exact stop confirmation. No silent local fallback on detach.

**Seams and gate:** `cli/src/components/{coordination-panel,workspace-jobs-screen}.tsx`, `sdk/src/services/workspace-jobs.ts`. Extend `agent-activity-screen.test.tsx` and `workspace-jobs-screen.test.tsx` with a removed target, two eligible tasks, batched keys, and an actual-shaped local tail with a cursor field; remote F9 must still fetch a different page.

### P0-C — Stop classic background cards regressing to “running”

- [ ] Normalize runtime `state`/`events`/`result`/`error`/cursor and supported legacy `status`/`newChunks` at the CLI ingestion boundary. Retain terminal error/partial/cancelled information and deduplicate repeated event pages. A missing or older sample cannot overwrite a newer authoritative terminal state for the same job identity.

**Seams and gate:** `packages/agent-runtime/src/tools/handlers/tool/check-background-agent.ts`, `cli/src/utils/sdk-event-handlers.ts`. Pair `background-agent-jobs.test.ts` and `sdk-event-handlers.test.ts` using the same wire-shaped fixture: completion before poll, poll-only failure/cancellation, late/duplicate events, and legacy capture compatibility.

### P1 — Build one navigation model and repair Activity/Coordination

- [ ] Extend the bounded `workspace-navigation` memory into scoped route frames: destination, origin, stable target key, selection, filter, scroll anchor, focus return, and typed draft reference. Migrate entrypoints incrementally and keep Chat mounted as the underlying work surface. Reuse exact IDs for mouse and keyboard; make `Enter` open detail and `Esc` unwind only the active frame or modal before it can reach normal chat cancellation.
- [ ] Suspend—not discard—the frame on a question or Permissions prompt. Keep approval ownership and priority unchanged. On dismiss, restore the frame and unsent, non-secret inputs only if its scope still matches; otherwise keep a read-only/reselection state. Never retain invite codes or resubmit an old confirmation. Use the same approach for form → confirm → Back, linked steer/handoff/task drafts, and managed delegation/guidance drafts.
- [ ] Make Activity a scoped agent tree/timeline with the existing parent, task, thinking, output, and exact guidance paths. Show turn/agent and freshness in the detail, guidance editor, and reader header. Provide an accessible Open action even when there is no room for an inline preview. Make linked “steer” explicitly target **the peer's current live run** unless the source can pin an exact run; show queued vs applied/not delivered when known.
- [ ] Share the same authorized activity/watch view for **F8 → C** and **Workspace → Coordination**. Maintain existing-seat-only reads for attached navigation. Count actual worker actors, not older root rows. On missing or disconnected sources show **No snapshot** or **Last seen**, not **Idle**. Long task offers need keyboard-scrollable detail before a distinct explicit **Start** confirmation.
- [ ] Make shortcuts describe scope immediately: **Current chat activity**, **This Lead's workers**, **Worktree jobs** until exact row-specific routes are wired. Keep commands and key help discoverable when idle, with terse non-truncated confirmation controls on small terminals.

**Seams:** `cli/src/{chat.tsx,utils/workspace-navigation.ts,utils/agent-activity.ts}`, `cli/src/hooks/{use-chat-keyboard,use-served-activity,use-coordination-activity}.ts`, `cli/src/components/{agent-activity-screen,coordination-panel,output-reader-screen,help-banner,shortcut-line}.tsx`.

**Gate:** Traverse both Activity entry routes with a real attached turn; verify live vs disconnected vs no snapshot and accurate actor counts. Assert `Chat → F8 → C → M → Esc` and `Workspace → Activity → Inspect → Back` restore the real parents without sending work. Test rapid keys, a long assignment, two actors with the same display name on different turns, narrow terminals, approval preemption, and unsent linked/managed guidance.

### P2 — Separate managed worker observation from execution

- [ ] Add an owner-local read projection with stable worktree/Lead/task/session/run/actor and host-generation identifiers. Capture the assignment label and, when applicable, source Lead turn/action association at admission; do not derive them from a prompt hash or treat the Lead coordination ID as a chat ID. Use a separate short, sanitized task label; do not require persisting the full prompt. If provenance is missing on an older record, keep controls and links capability-dependent.
- [ ] Subscribe the owning host to typed SDK events. Bind the observer to the admitted actor at launch rather than trusting IDs from event payloads. Allowlist bounded progress: current phase, tool name/outcome and safe summaries, pending/answered/rejected edit approval, and guidance delivery. Join live entries to one authority snapshot per coalesced revision; do not read the ledger per worker per string chunk. Keep text preview bounded, redact across chunk boundaries before publishing, and restore selection/scroll by stable event key. Use existing authorized evidence references when available; do not expose raw arguments, results, reasoning, diffs, tokens, or proofs in the observation feed. Separate view clipping from evidence never captured.
- [ ] Make observation side-effect-free. Split read availability from control eligibility in the panel and `captureManagedWorkerLead`; acquire the writer only for an explicit, eligible control, then revalidate against authority before acting. Cancel/steer require the exact live owner. Use the in-process watch when that owner is available; otherwise use a separately versioned, bounded snapshot published atomically under the existing writer lease, with a source revision and observation timestamp. Keep the authority ledger format independent. Before reading, verify the private file and directory ownership, mode and identity using fresh bounded no-follow reads, plus the authenticated Lead and exact authority scope (including worktree device/inode where supported), run IDs, and publisher generation. Never create files, take a writer, reconcile a row, create a seat, or infer that a process survived on the read path. Another instance with an independently proven read binding gets **Last seen**; missing, unsafe or incompatible data shows **Unavailable**, or only safely authorized ledger metadata. No new cross-process control or off-process live-watch promise.
- [ ] Make terminal semantics and failure recovery explicit. Keep admitted/scheduled separate from running; distinguish wait timeout/abort from a joined receipt. Check `recordCleanup` success; on no durable terminal evidence, surface **Cleanup unconfirmed** and retain custody/capacity. If launch fails before any effect, release only with authority proof and define idempotent repeat behavior; never start another worker from an uncertain reservation. Preserve the distinct inner admission result in `agent_inbox`. Do not infer task success, applied edits, or validation from a normal run termination.
- [ ] Keep owner-local observation through navigation and retain bounded sanitized terminal evidence after settlement, with retention/omission labels. Handle viewing failures without clearing previously authorized evidence to an ambiguous blank state. Tests must prove that ordinary shutdown still aborts/joins, crash recovery cannot adopt or replay, stale or replaced worktrees lose controls, and grant pause/revoke/expiry block new admission without silently cancelling admitted work. Bounded retention may evict confirmed observation records, not free unconfirmed execution slots.

**Seams:** `sdk/src/services/workspace-worker-{host,authority,run-policy}.ts`, `sdk/src/services/{run-agent-mailbox,private-state-file}.ts`, SDK event and steering ports (`sdk/src/{run,run-steering}.ts`), `cli/src/{hooks/use-managed-workspace-workers.ts,utils/managed-workspace-workers.ts}`. Use separate read-side code; leave grant and custody mutations in the authority.

**Gate:** Extend `workspace-worker-{authority,host,crash}.test.ts`, `run-agent-mailbox.test.ts`, and the managed CLI fixture. Cover two concurrent runs with live tool events, same-name actor isolation, pending and denied one-shot edits, explicit guidance delivery, cancel requested → confirmed vs unconfirmed, injected receipt-write failure, failure before launch, lost owner in a real active run, and an independently opened authorized reader. Assert no state-directory creation on a cold open and no ledger bytes, writer owner, provider counter, or lifecycle change on a populated read. Exercise foreign Lead/profile/worktree, replaced directory, size caps, malformed/old snapshots, old ledger compatibility, split-chunk redaction and tool omission, stale callbacks, and bounded reads per revision.

### P3 — Rebuild the Workspace / Lead / Worktrees workflow on those contracts

- [ ] Make Workspace an actionable overview rather than another history list. Populate **Needs your input** only from actual decisions, **Running** only from live sources, and **Recent** with readable outcomes and capture freshness. Show current, saved, linked, and managed sources distinctly. Route row actions by source: open the current chat, resume or inspect the exact saved capture, inspect authorized linked presence or its inbox, or open the exact managed run. Keep global worktree Jobs and current-chat actions labeled as such; never make an unsupported row action open a different chat. Keep Worktree/attachment restrictions explainable and history searchable. On an empty profile, **Start a task** opens the blank composer rather than asking the user to pick a fictional run.
- [ ] Add a first-class **Set up Lead** action in the workspace/palette. Use the existing exact-chat role operation and explicit operator consent; never promote ordinary chat implicitly. Explain not a Lead, loading, disconnected, unavailable grant host, unsupported platform, and attached read-only as distinct states with legitimate next actions. Offer clear Workers, Grants, and Worktrees actions rather than relying only on single-letter shortcuts.
- [ ] Replace free-form grant and allocation syntax with typed roster, access, budget (display dollars; store exact integer micros), concurrency, expiry, and exact ref fields. Show consequences and the selected grant/task/worktree before confirming. Require the grant to be visibly selected; when more than one is eligible, make the operator choose. Explain budget, concurrency, expiry, and storage refusals with only the recovery actions the authority actually supports. Delegate and reassign with a visible task name, destination, retry relationship, approved budget and write boundary. Keep Reassign disabled until the predecessor is conclusively terminal or never launched.
- [ ] Surface **Session / Lead / Guidance to [agent]** on the composer. Bind the destination and draft to exact identity and keep it sticky through list movement and refresh. Route direct Session input through normal chat, Lead input through the explicitly selected Lead conversation, and Guidance through the existing exact-run steering port. If a target goes stale, retain the draft and require reselection; never reinterpret it as a prompt or send to the current row.
- [ ] Replace Managed Inspect with the existing list/detail and reader patterns: named task and agent, activity timeline, approval/guidance state, summary, retained evidence, and receipt. F8 and Workspace should reach the same exact worker detail, not duplicate it or open a fake saved chat. Present Worktrees as an operator detail under the assignment: source ref/commit, detached checkout, approved access, available diff/receipt, manual integration review, **Keep separate**, and exact clean-only removal. Preserve the original tab and selection across approval. No merge, force removal, or source-branch mutation.

**Seams:** `cli/src/components/{workspace-screen,managed-workers-screen,chat-input-bar,command-palette-screen}.tsx`, `cli/src/chat.tsx`, `cli/src/utils/{workspace-navigation,managed-workspace-workers}.ts`, `sdk/src/services/worktree-allocation-authority.ts` and existing allocation/review contracts.

**Gate:** Native renderer fixtures for empty, running, waiting, failed, cancelled, budget/limit denial, offline, attached, and retained-only cases. Extend `managed-workers.integration.test.ts` to reach Lead setup without memorizing the old shortcut chain, delegate two exact workers, observe a typed tool event before settlement, guide only one, and return from an approval with the same worker/Worktree/draft selected. Preserve the existing separated-checkout, exact ref/receipt, stale diff, and clean non-forced removal assertions.

### P4 — Make Jobs a navigable process view, not an ID dump

- [ ] Label **This Openbuff process**, **Shared worktree**, and **Attached worktree** explicitly on all states. Distinguish connecting, live-empty, last-seen (even zero rows), unsupported, unavailable/retrying, and owner unreachable. Show last observation time when known. Remember scope, filter, and selection by worktree/source/job/owner generation across visits. If a row disappears or changes generation, require explicit reselection.
- [ ] Lead with command/service name, friendly process state, age/exit, and relevant owner. Show **Open owning conversation** only for an exact safe current/saved session match. Add **Show in Activity** or **Return to message** only if admitted launch provenance identifies the actual actor or block, not a parent agent name or root run ID alone. If producer changes are needed, add optional negotiated provenance; keep older peers, existing headless `openbuff jobs --json`, and model-facing job contracts compatible. Show “not reported” for missing consumer/owner information; never infer a borrower.
- [ ] Keep the shared Output Reader. Within the reader show paging/loading/failure and retain the current page if the owner disappears. Provide **Older/Newer** and **Refresh tail** only when supported, mark the capture and its bounds, hide Browse when no catalog exists, and return to the same Jobs row. Search/filter the retained snapshot with explicit shown/retained/omitted counts; don't claim a complete inventory.
- [ ] Track exact pending/terminal stop receipts per job, owner generation, and request ID across selection and view changes. Name the target in the confirmation and outcome, separate “stop requested” from “cleanup confirmed/unconfirmed”, and hide/disable actions with a reason when stale. Only resume receipt lookup; never reissue a stop when returning to the screen or after restart.

**Seams:** `cli/src/components/{workspace-jobs-screen,output-reader-screen}.tsx`, `cli/src/hooks/use-served-workspace-jobs.ts`, `cli/src/utils/worktree-jobs.ts`, `cli/src/commands/workspace-jobs-command.ts`, `common/src/types/served-jobs.ts`, `sdk/src/services/{workspace-jobs,worktree-job-directory}.ts` and served Jobs paths.

**Gate:** Populated F10 and `/jobs` through each supported source, stale-empty, reconnect/replaced-owner, paging error in the reader, bounded search, narrow confirmation, exact-origin positive/foreign-or-missing negative, and two stop receipts while a different row is selected. Extend `workspace-jobs-screen.test.tsx`, `served-workspace-jobs.test.ts`, `worktree-job-directory.test.ts`, and the command tests. Verify real process/port cleanup where confirmed and that inspection does not advance model log cursors. A Job used by the journey fixture must originate in a capability-authorized classic/served session, not from a managed worker granted new shell privileges.

### P5 — Fix nested, detached, and saved subagent observation

- [ ] Reconcile owned detached job updates across turns into the original transcript card using stable job and originating turn/card IDs. Don't rely on the current assistant message. After restore, render **last captured state** until an authorized owner observation verifies live state. Persist only compatible evidence; a captured running flag is not proof of liveness.
- [ ] Insert nested spawn placeholders under the actual caller immediately, keyed by spawn call and request slot. Reconcile exact child IDs from start **or** the batch receipt, including denied children or detached starts that don't reach chat. Keep early tool adoption and deduplicate late/start/result and settlement events.
- [ ] Wire the existing `spawn-agents` renderer's useful batch verdicts, scheduling reasons, and per-child links into the real live translation path. Retain one compact batch receipt and final formatted result separately from streamed prose; don't duplicate child blocks or report launch as completion.
- [ ] Repair evidence identity and restore. Namespace nested reader/catalog entries by source turn, ancestor path, and stable block identity (use a deterministic legacy key for old captures). Add **Inspect agent** that selects that exact branch. A saved content-only agent should expand to its retained text; legacy `variant: 'agent'` messages should show retained blocks. Distinguish unavailable from folded content and unknown status from running. Keep native Markdown, inline previews, copy/export, and scroll anchors in the existing flow.

**Seams:** `cli/src/utils/{sdk-event-handlers,message-updater,message-block-helpers,agent-display,output-catalog,run-state-storage}.ts`, `cli/src/hooks/use-send-message.ts`, `cli/src/components/{message-with-agents,output-reader-screen}.tsx`, agent branch/grid and `tools/spawn-agents` renderers; SDK/runtime event bridge as needed.

**Gate:** Extend `sdk-event-handlers.test.ts`, `nested-agent-recovery.test.tsx`, `spawn-agents-recovery.test.tsx`, `output-reader-screen.test.tsx`, and run-state storage tests with a real live spawn/result pipeline, nested denied and detached children, subsequent-turn settlement, old saved content-only and agent-message captures, two sibling text blocks with the same local index, and exact Browse/Inspect/copy after reload.

### P6 — Validate the journey and ship in stages

- [ ] **First launch and return:** run with no history, multiple saved chats, a corrupt newer capture, an interrupted local capture, and an exact attached owner. Verify direct keyboard input on default startup; Workspace preference, explicit flags and History still work; no attach fallback or new seat; slow restore cannot consume the wrong or pending prompt.
- [ ] **Concurrent work:** at least two named workers show live progress before settlement. Move between Workspace, Lead, Activity, source conversation, and Jobs while output arrives. Exercise exact approval/deny, guidance to one target, Back/resize with the same reading anchor, draft preservation, cancellation with joined and unconfirmed receipts, and separate Worktrees with manual review. Verify no automatic provider request, approval, delegation, replay, stop, or ownership change from navigation.
- [ ] **Failure and compatibility:** simulate unavailable/older endpoints, reconnect and different owner generations, unknown origin, worker/relay process loss, retention truncation and unsupported platforms. Verify stale observations are honest and never controllable. Old captures and headless outputs remain readable; absence of new data disables the action rather than inventing a link.
- [ ] **Terminal and performance:** assert primary status/actions and exact Back/Enter with keyboard and mouse at 60×18, 66×20, and 112×26 (both themes); add Unicode/wide names, dense lists, and long output. Collect native frames and real tmux captures, plus request and outcome traces. Compare large-inventory and streaming refresh cost against a baseline: bounded storage, one ledger read per refresh independent of worker count, and no selection/scroll jump on incoming output. Do not claim screen-reader/platform coverage that was not exercised.
- [ ] **Rollout/rollback:** update current `docs/local-mode.md`, `docs/testing.md`, and in-app help when behavior lands. Keep additions to wire/storage versioned and optional; retain old captures, grants, and stop receipts. A UI rollback or switching `landingView` must not delete/rewrite authority ledgers or free uncertain custody. Capability-gate the new worker observer and provenance links separately from the chat-first fix; verify old client/new host and new client/old host before declaring attached parity. Record evidence for each stage before broad release.

**Validation commands to run during implementation** (pinned Bun/OpenTUI per `docs/development.md`; run in an owned test worktree with private profiles and loopback providers):

```bash
# Per change: typecheck the affected package(s), then run named regression files.
(cd cli && bun run typecheck)
(cd sdk && bun run typecheck)
(cd common && bun run typecheck)
(cd packages/agent-runtime && bun run typecheck)

# Focused native renderer gate; expand for each package above.
(cd cli && bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/components/__tests__/workspace-screen.test.tsx \
  ./src/components/__tests__/managed-workers-screen.test.tsx \
  ./src/components/__tests__/agent-activity-screen.test.tsx \
  ./src/components/__tests__/workspace-jobs-screen.test.tsx \
  ./src/components/__tests__/nested-agent-recovery.test.tsx)

# Real Linux workspace/worker/Jobs journeys; retain private synthetic captures.
(cd sdk && bun run build)
(cd cli && bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate \
  ./src/__tests__/workspace-navigation.integration.test.ts \
  ./src/__tests__/managed-workers.integration.test.ts \
  ./src/__tests__/workspace-service.integration.test.ts)
```

Before release, run the canonical `bun run test` in each touched package and `bun run test:native-ui` in `cli/`; build SDK artifacts and exercise the affected packaged/older-client paths. A passing reachability smoke test is not evidence that the end-to-end workflow, exact selection, or cleanup worked.

## Audit-to-plan coverage

| Audited area | Resolution packages |
| --- | --- |
| History-first launch, empty/error/recovery states, explicit prompt races, and draft loss | P0-A, P1, P3 |
| Workspace selection/scope, hidden Lead entry, target and grant ambiguity, narrow/clipped panels | P0-B, P1, P3 |
| Worker text-only Inspect, missing Lead/actor links, off-process status, writer contention, receipt/capacity/guidance semantics, refresh cost | P2, P3 |
| Activity and linked Inbox/Tasks selection, approvals, drafts, false idle, long details and exact steering | P0-B, P1 |
| Jobs scope, stale/empty state, provenance, paging, navigation memory, and stop receipts | P0-B, P4 |
| Classic chat and inline/nested/detached agent event, lifecycle, receipt, Browse identity and saved rendering issues | P0-C, P1, P5 |
| Worktree approval return, explicit isolation/review, and non-destructive cleanup | P1, P3, P6 |
