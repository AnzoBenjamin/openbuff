# CLI Package Knowledge


## Model-free verification discovery, inspection parity, and Problems projection (TV-05b, TV-05c)

- `verify discover`, `verify inspect`, `verify check`, `verify compare`, and `verify investigate` are routed before SDK session/renderer setup, and `/verify` exposes the same model-free subcommands in the TUI. Read-only `discover`, `inspect`, and `compare` never launch project commands (`executed: false`), and all commands are advisory-only without apply authority (`advisoryOnly: true`). Output separates human summaries from `--json`, enforces worktree/session scope, exposes redacted artifact digests, and uses stable exit codes (`0` satisfied, `1` failed, `2` unavailable/incomplete, `3` refused/ambiguous, `4` invalid, `130` cancelled). `verify-command.test.ts` asserts SDK/CLI/TUI canonical verdict parity against a real TV-06 Cargo `E0382` receipt without re-running Cargo.
- `cli/src/workspace/workspace-problems.ts` (`observeVerificationResult`) and `cli/src/components/workspace/workspace-problems-screen.tsx` project verification diagnostics, failed executed cases, and compatibility breaking changes under the `'verification'` source with exact `live`/`stale`/`captured` freshness, manifest-drift and revocation staleness, dismissal removal, workspace path containment, and zero editor-jump or apply authority.

## Structured verification evidence (TV-21)

- Host projections are refreshed against current authority and basis state.

- `cli/src/components/tools/evidence-decision.ts` reads the V1 evidence-wire DTO. The renderer recalculates current eligibility only against a host-supplied verifier, clock and independently observed basis. A timestamp or basis in wire data cannot make a historical observation current.
- `evidence-decision-view.tsx` shows eligibility, property outcome and evidence kind. The mounted test supplies an independently held fixture basis rather than recovering authority from the view payload; its native renderer is skipped on hosted CI workers and remains a local TUI check. Read-only presentation is not an active verification workflow or artifact-read grant.

## Diagnostic handoff type projections

- The generated agent-definition and spawn-handoff type mirrors in `cli/src/data/initial-agent-type-sources.generated.ts` include bounded compiler diagnostic identities and path provenance. They describe an exact verification snapshot for specialist/editor repair ownership, not edit or completion authority.
- Regenerate all tool and starter-agent type mirrors together after handoff-contract changes. The mirror catalog confirms the schema only; the receiving editor and host still validate the diagnostic and current source bytes.
- The workspace Git observation fixture retries transient repository cleanup locks on Windows, like the revision and scope suites. It still fails if the temporary repository cannot be removed after the bounded retries.


## Orchestration UX and reliability

- `workspaceNavigation` retains composer destinations by worktree/chat scope. Session sends use the normal chat path; Lead sends revalidate the authenticated current Lead; Guidance resolves the selected turn/agent again before steering and preserves the draft when that target is stale. Managed worker reads also require the current authenticated Lead binding, and detached settlement updates the original transcript card even after later turns.
- Workspace saved-session rows preserve captured terminal outcomes and capture time without implying liveness. Jobs displays missing activity origin as unreported rather than inferring it from parent-agent identity.

## Native repository intelligence completion

- CLI index status, recovery, and query execution use the installed `openbuff-intelligence` native sidecar through the shared v2 `SourceIndex` path. Binary builds and release workflows package and verify the target-specific native asset manifest; smoke checks exercise the compiled CLI and fail closed when the manifest is missing or invalid.
- `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` and `six-layer-projection-store.ts` preserve lifecycle retractions, active-vs-historical visibility, and projection consistency across concurrent reads and writes; `memory-lifecycle-regressions.test.ts` covers these boundaries.

## Repository intelligence v2 (2026-12-16)

- `cli/src/utils/project-source-index.ts`, `cli/src/commands/index-native-recovery.ts`, and `cli/src/commands/index-scip.ts` route CLI index status, recovery, and SCIP adoption through the shared native v2 `SourceIndex` contract rather than hydrating a full snapshot in TypeScript.
- `cli/src/services/repository-intelligence-smoke.ts` exercises the packaged `openbuff-intelligence` sidecar and v2 query/memory smoke probes without falling back to an independent writer, and `cli/src/services/repository-intelligence-native.ts` validates sidecar endpoints, startup timeouts, and Windows named-pipe paths.
- `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts`, `cli/src/services/memory-v2/intelligence-migration.ts`, and `cli/src/commands/memory-command.ts` keep legacy-to-v2 memory migration idempotent, preserve active-only vs historical semantics, and surface contradiction/operator checks cleanly.

## Repository intelligence P0 (2026-12-12)

- `/index recover` and `/index recover --apply <receipt>` provide read-only lock diagnosis and receipt-verified quarantined recovery; `/index status` reads `getStatus()` directly; `formatIndexStatusChip` prioritizes `recovery-required` and `degraded` ahead of `refreshing`.
- `workspace-git-revisions.test.ts`, `workspace-git-index.test.ts`, and `workspace-git-merge.test.ts` use 20s–30s timeouts on multi-process Git fixture tests to tolerate slow Windows CI runners.

## Workspace rendering and input

- `PaneInput` in `cli/src/chat.tsx` detaches keyboard and paste subscriptions while retaining inactive panes. Commit pane switches before the next key in the same input batch. During rendering, `routeRendererWarnings` sends runtime warnings to the CLI log.
- Files retains native syntax blocks across scroll events. Changes keeps its last list available during Git status polling. Index and discard actions still require a settled observation and matching revision.

## Knowledge refresh 2026-12-07

- Workspace Git mutation paths use canonical child-process Git directories, explicit temporary-index cache updates, and refuse repository attributes, filters, included configuration, and ignored paths before issuing stage, unstage, discard, or commit previews. Focused index and discard regression suites cover these refusal and publication boundaries.
- The cross-platform index publication path keeps Git cache updates explicit for both file contents and staged additions/removals; the native workspace suite covers the SHA-256 added-file unstage case.

## Editor platform boundaries

- P1–P3 local workspace delivery is complete through the admitted TS/native backend. The acceptance map and exact native CI receipts live in `.agents/sessions/fresh-workspaces/evidence/native-platform-acceptance.json`. macOS native grouped transactions, Windows Git publication and populated POSIX legacy imports remain separate backend compatibility limits; selecting them still refuses without switching writers.
- Workspace mounted and real tmux journeys cover 60×18, 80×24, 100×30, 120×32 and 160×40 in both dark/light themes. The tmux test can save synthetic frames with `OPENBUFF_WORKSPACE_TERMINAL_ARTIFACT_DIR`; it retains guarded save/undo, file history, draft/attachment and zero-provider assertions.

- Mounted Chat and PTY fixtures retry only the native `OutputBusy` frame lease, with a finite capture budget; no input is replayed. The citation edit test waits for the same save’s exact success receipt with a separate bounded deadline, then checks disk bytes. A slow Windows CAS/ACL check may outlast a render-only wait, but an intermediate `Saving…` frame never counts as success.
- Platform CI generates bundled agents before mounted-shell tests and runs headless boundaries separately from mounted OpenTUI suites. Both processes must finish and pass before platform verification.
- Windows workspace reads resolve trusted configured-root short names using checked native handles and pinned physical parents. Project-relative aliases, reparse points, remote paths and hardlinks remain refused. Handle comparisons normalize volume-root separators and casing.
- Editor recovery canonicalizes and pins the existing trusted ancestor above state (including macOS `/var` and Windows short TEMP names), then checks private descendants without following aliases. Windows owner/DACL/reparse verification and provisioning use native APIs with held no-reparse handles and an owner check before installing a protected DACL; owner/group/SACL remain unselected. SQLite DELETE rollback journaling, FULL synchronous commits and database-file flushes are required before advertising recovery. Windows permission barriers do not claim directory fsync or power-loss namespace durability.

- Windows recovery creates directories, databases, rollback journals, lock files and JSON temporary files exclusively with an explicit current-user owner and protected user/SYSTEM DACL. Elevated-token default ownership is never used as a privacy verdict. Existing foreign-owned paths and collisions refuse rather than being repaired. Each SQLite write prepares and verifies its journal; failed queued commits retain every pending snapshot for retry.
- Native security test inspections scan bounded UTF-16 to the actual NUL terminator, passing no optional output-length pointer. Ownership checks compare the descriptor's SID via `ConvertSidToStringSidW`, so SDDL aliases such as `LA` cannot create false mismatches. An empty integrity-label representation must be supported by descriptor absence.
- Fresh recovery and lock databases are bootstrapped from a valid in-memory SQLite image and flushed through their exclusive private creation descriptors before SQLite opens the disk path. This keeps SQLite's zero-page cleanup from replacing the first explicitly owned journal. Existing empty/partial database files are preserved and fail closed; initialization may retry after a concurrent creator finishes.
- macOS recovery rereads extended ACLs through held no-follow descriptors and Darwin libSystem ACL APIs. Empty/absent ACLs are admitted only using validated Darwin return semantics; entries and unknown failures refuse. Permission verdicts are uncached. `/bin/chmod -N` is limited to provisioning newly created directories; repeated verification never launches `/bin/ls`.
- Recovery directory handles enter cleanup ownership immediately after open, before metadata or canonical-path awaits. Disposal blocks new recovery admission synchronously, aborts pending initialization, waits for settlement and closes every retained resource; cleanup errors propagate after all closes are attempted.
- Native transaction fixtures advertise physical roots even when the editor opens a lexical alias. Integration calls that assert an exact file-identity conflict use the editor's repository-relative request path so Windows TEMP aliases cannot cause an earlier path refusal. Recovery cap checks exercise all 64 records with a host-appropriate correctness deadline; macOS permission checks stay fresh per operation.

## Workboard and UI Preferences

- Workboard projects only the admitted worktree/conversation’s existing sessions, authenticated assignments, local Job tails and retained review notes. Keys include the producer identity; observation versions are separate from stable selection/pins. `Next needs me` prioritizes actual waits, then failures and retained review; inspecting an item never accepts or resolves it.
- Pins are private per-worktree metadata. Read paths never provision storage; explicit changes are bounded, atomic and reject displaced records. Attached boards never open local Job and review stores.
- The local worktree dock stores explicit, physically identified roots and groups through reviewed profile settings. Workboard aggregates only retained review and same-process Job observations from admitted roots; replaced roots refuse, and attached/PLAN views never read client-side foreign roots. Inspecting does not switch projects or grant authority. The explicit switch still checks drafts, editor recovery and existing target trust.
- UI Preferences shows effective, default and profile values. Reviewed saves preserve unrelated settings and refuse a changed or malformed basis. The navigation keymap supports bare-Chat function keys and two-stroke chords, with overlap validation and ownership invalidation on prompt preemption. Contextual controls are not remapped.

## Task terminals and Problems

- Jobs exposes a separately admitted human-only PTY through Bun 1.4.4 and OpenTUI's embedded terminal. Worktree/ID/generation fencing applies to data, resize and stop; view Back never starts or stops work. Exit drains and reaps the owned child within finite deadlines; descendant cleanup is not claimed. No agent tool, PLAN override, or attached-host fallback is added. Its human shell inherits a snapshot through the CLI environment helper, with `TERM` set explicitly; POSIX noninteractive startup overrides are removed.
- Problems combines exact current editor versions with bounded captured task and agent diagnostics. Captures may preview current disk, but stale tickets and expired selection keys refuse. UI inspection does not start commands or language servers.
- Output capture controls are typed at the document boundary so consumers of the store do not import the terminal renderer.

## Reviewed Changes and editor safeguards

- A displayed editor revision stays paired with its source bytes until a conflict is accepted. Inline recovery refuses to replace a dirty buffer, explicit line jumps move the editable caret, and undo keeps the newest transactions within its count and byte budgets.
- Answer citations prefer matching retained reads or complete review diffs; current source is explicitly labeled and never read from the client of an attached session. Workspace’s “Next needs me” inspects an exact authenticated assignment without accepting it or acknowledging its result.

- Changes keeps selection keys separate from immutable Git bases. Review notes attach retained patch bytes to the composer, without sending or relocating stale anchors. On supported local Linux, macOS and Windows checkouts, separate previews authorize exact index changes, worktree discard with private recovery, or commit of the complete staged tree; incomplete captures and unsupported policies refuse. Git plumbing uses a CLI-owned allowlist of OS and identity variables rather than inheriting arbitrary environment overrides. Native Git parity gates are separate from the editor matrix's save/recovery evidence. Create private Git scratch indexes under the canonical temporary root; Windows TEMP short-name aliases are not checkout spellings. Git directory handles on Windows share child writes as the Rust authority does, but do not share deletion. A host may still support POSIX-style namespace changes, so callers verify the held identity and name again before use; workspace read handles and publication source files retain their stricter share modes.
- Editor saves and file operations bind the opened file identity. Deliberately kept drafts are separate from live dirty buffers, and Project Replace journals the entire proposed batch before publishing it. Questions and approvals own input ahead of retained panels; directory refresh cannot cancel an accepted Quick Open request.

- The persistent workspace header presents checkout identity once. The focused workspace pane owns its fitted action strip and F6 menu; retained panes clip to their allocated cells, and source rows are not rewrapped by native code rendering. Files expands folders inline with bounded per-directory pages; visible Hidden and Ignored controls share the existing search scope without changing protected-path policies.

- The review closeout keeps root and explicit merge-parent comparisons read-only, preserves raw patch positions through display transformations, and binds review-note provenance to the queued attachment bytes. Only a committed local submission and verified SDK actor registration add run links; observed receipts are separate from resolution. The multi-observation Combined, merge/shallow-clone, and 1,001-file inventory fixtures have finite test budgets above native Windows Git and filesystem cost; the production deadlines are unchanged. Diff fixtures use a real empty configuration file on every OS. Editor recovery lookups may not erase a draft explicitly retained or restored after the lookup began. Native CI covers the private run-link store, immutable attachment provenance, queued handoff and callback composition on all three runners, alongside the Git and mounted review suites. Native jobs check out the submitted PR head so runtime receipts record that exact source revision. Mounted workspace UI tests (`search-open.test.tsx`, `workspace-shell-chat.test.tsx`) retry transient `ot_session_acquire_buffer_lease` `OutputBusy` frame captures on native runners.

- P7 adds pinned history pages and blame-to-blob navigation, immutable direct/merge-base and stash-component scopes, and bounded three-way text resolution. Conflict blocks are validated in document order against exact stage blobs; source display never supplies staging bytes. Merge drafts use the editor recovery lifecycle and guarded cooperative or native publication with stage/owner revalidation, leaving index stages unchanged. Native saves use a dedicated post-staging checkpoint under daemon authority; unsupported older daemons refuse without writer fallback. Native Git receipts include P7 navigation, stash/range, two-block save and dirty/preemption checks. Merge edit acceptance snapshots input synchronously so paste and confirmation in one terminal batch retain exact bytes; unavailable historical text cannot become a valid empty buffer comparison. The opt-in P7 tmux fixture verifies two conflict choices, exact disk/index postimages, retained composer draft/attachment and zero provider requests at all five planned terminal sizes in both themes.

Native macOS now uses descriptor-relative transaction publication with independently verified metadata preservation and the same post-staging guard. All three native CI jobs execute daemon integration and publish source/binary-bound receipts.

## Daemon-backed worktree publication

- The managed Worktrees panel requires an explicit selection and confirmation before running the host-configured lane validation command. Successful receipts bind each checkout and the reviewed tree before publication to `refs/openbuff/landings/`.
- Manual review displays the merge preview and changed-path count. The terminal integration test checks that preview leaves Git refs and checkout files as they were.
- A daemon-bound checkout publishes private turn snapshots through the selected repository authority. The CLI keeps synchronous bisection ownership while checking admission, and refuses unsupported restore operations in the native epoch.

## Agent and tool reliability

- Joined children publish `subagent_result` after their own receipt/artifact settlement, without waiting for siblings. Folded cards retain multiline final results with inline expansion; the Agents detail view remains available for captured activity. Context, observed token subtotals, and memory reuse counters attach to the exact agent instance; child telemetry cannot replace root context or append a root memory summary.

- Completed turns end with the final answer, without an automatically appended activity-count summary. Legacy persisted summary blocks are hidden at render time, while any unfinished validation/review notice embedded in them remains visible; stored transcripts are not rewritten. Historical terminal agent blocks with a recoverable final report fold by default so that report appears inline; explicit expansion and cards without a report are preserved.
- Agent completion comes from the final report's own status and runtime outcome. A nested bootstrap inventory, inspected-system finding, or child result cannot set the parent agent's status. Bootstrap omissions remain in `preRead`; explicit partial/blocked reports, exhausted runs and missing scoped audit evidence retain their existing handling.
- Headless `run` releases its index storage after the session and run journal close; an idle native service connection must not keep a completed command alive. Injected SDK clients retain ownership unless a cleanup seam is supplied.
- Ordinary unrestricted CLI runs use the native disk view without a redundant `fileFilter`, preserving native audit, index retrieval (including children), graph-assisted affected-test discovery, and selected-test verification. Project-mode filters use the SDK sensitive-path policy and retain the existing Yarn authentication-config exclusions; arbitrary filtered/virtual views still refuse unfiltered native audit and index access.

- PLAN is selected at host admission; the TUI displays admitted rather than requested authority. The local `@` menu uses the admitted roster and redacted readiness. A refused or unconfigured child does not inherit the root's model route.
- Headless `run --require-gate` requires fresh configured validation and independent review; command exit, ordinary run completion and waivers are not gate success. `/review` remains a separate static advisory lane.
- The Managed Workers Worktrees panel binds detached allocations to the approved local commit and keeps aggregation manual. `/memory operator` supports exact approved local changes and restart verification without replaying consent. See the [remediation evidence](../.agents/sessions/agent-tool-reliability-remediation/PLAN.md).

## Static review and operator-run checks

- `/review` sends a static advisory request with the selected scope to the code reviewer and relevant specialists. It is separate from the enforced post-edit gate and does not itself start runtime checks.
- `openbuff review-runtime --command '<local check>'` is a headless path with no model or renderer. Use it only for trusted code. It prints one JSON receipt, preserves a finite deadline, and grants no gate credit. The CLI entry-path test in `cli/src/__tests__/protocol-stdout.test.ts` exercises this without provider configuration. See [review workflows](../docs/agents-and-tools.md#static-and-dynamic-review).

## Worktree navigation and managed Lead sessions

- New Chat reloads the current saved mode preference. A switch to Default, Plan, or Execute Plan survives subsequent chat resets; the process-start mode is not reused after the preference changes.
- Idle local launches restore a usable conversation and focus the composer, without sending a prompt or replaying work. Set `"landingView": "workspace"` in profile `settings.json` to prefer Workspace on launch. Explicit prompts, `--continue`, and `--attach` retain their own behavior. **F7** or `/workspace` opens Workspace; **F8** opens Agents and **F10** opens Jobs. Navigation and drafts stay scoped to their conversation.
- Local **F7 → Workspace → R Saved views** checkpoints the route, composer draft and attachments, editor tabs, selection/cursor, wrap/split layout and source revisions in private profile state. `workspace-view.ts` validates worktree scope and revision-bound inert data; `workspace-views-screen.tsx` restores only after explicit selection, and restoration does not submit prompts or replay commands. Dock switching checkpoints before transition, while dirty composer/editor state blocks restoration when it could overwrite live work. The editor recovery journal remains separate and available if a view is removed.
- In an attached Workspace, **R** reloads only the exact privately saved owner. `--attach --continue <client-chat-id>` never falls back to local history or provisions a substitute if the saved owner is unavailable.
- **F7 → Set up Lead (L)** or the command-palette action designates the current local chat explicitly. **F7 → M** opens its named assignments, grants, and Worktrees. `managed-workspace-workers.ts` separates retained observations from live control and binds approvals to the exact Lead and worktree. Navigation cannot start work, take over a writer, or replay an approval. The tmux fixtures exercise live tool evidence, exact Back and approval return, and separate worktree receipts. See [local mode](../docs/local-mode.md#local-lead-and-managed-workers).
- Persistent workspace entrypoint is `openbuff workspace-session start|status|attach NAME`. The optional Unix tmux host retains the actual CLI and its PTYs. SQLite serializes lease changes and tracks generation-qualified custody. Only the matching pane can confirm its normal exit. Linux loopback acceptance is in `cli/scripts/test-workspace-ssh.sh`. F9 → W loads profile-owned workspace manifests. Documents, panels and review captures use the reader, diagnostics use captured Problems and commands dispatch only granted views. See the CLI guide and testing docs for limits and participant gates.
- P10–P11 workspace contracts: `workspace-lifecycle.ts` persists versioned session lifecycle records with explicit detach vs stop, competing-client takeover protection, no replay on reattach, and owned partial-cleanup visibility. `remote-workspace.ts` and `ssh-transport.ts` enforce SSH host-key verification, strict `BatchMode=yes`/`StrictHostKeyChecking=yes` subprocess execution, exact host/worktree scope, no local fallback on reconnect failure, and separation between connection trust and effect authority. `workspace-extensions.ts`, `extension-loader.ts`, and `extensions-screen.tsx` provide a versioned capability-based adapter registry, declarative directory discovery, and a user-facing extension loader screen (refusing arbitrary shell/fs-write and isolating adapter errors), while `workspace-release-hardening.ts` provides Unicode cell-width/truncation, ASCII/terminal-default theme policies, and source-free performance budget receipts. Multi-subprocess Git tests on Windows runners (`workspace-git-scopes.test.ts`, `workspace-git-navigation.test.ts`) use explicit 30s per-test timeouts to avoid Bun's 5s default.

## Transcript scrolling and Agents

- Chat owns its scroll offset through `useChatScrollbox`. Native layout changes update the tail while following. User scrolling retains the reading position, and opening a workspace pauses writes without clearing the prior intent.
- Spawn receipts link to exact turn and agent identities. F8 uses turn-grouped cards for navigation, with a separate selected-run view for the task brief, outcome, Markdown output, and expandable tool results. Older local turns load on demand. Attached evidence stays in the host’s bounded captures; a transcript-only fallback is labeled captured, and remote tool output does not enter local artifact recovery.

## Provider authentication warnings and compaction outcomes

- A 401 or 403 failover keeps a persistent warning naming the configured environment variable and the replacement route, without exposing a credential. Transient recovery messages do not replace the warning. `cli/src/utils/__tests__/sdk-event-handlers.test.ts` exercises both status projections. An emergency mechanical trim is shown separately from the semantic pruner pass: it does not consume the pending card or erase a later skip/failure reason.

## Compiled child workers and headless output

- `cli/src/binary-entry.ts` handles the reserved `--internal-replayable-child` worker flag before CLI initialization. The SDK verifies the private ticket and compiled Linux/Bun runtime; this is not a public continuation command or a general shell/agent replay entry point.
- A normal SDK result can return while an owned background child is still running. With the built-in journal, requesting close keeps the connection until that child's settlement is recorded. A user abort is distinct from normal parent completion and still cancels the owned work.
- Headless piped input with `--model` and `--output-schema` emits one validated JSON document without `--json`. `--json` still emits NDJSON events. `cli/src/__tests__/run-continue-wire.test.ts` checks both outputs using the actual CLI entry.

## Original archive and procedure continuation

- `prepareUserMessage` retains canonical transcript history instead of discarding messages above 100; `use-chat-messages.ts` and `message-list-window.tsx` independently page and virtualize presentation. The real 500-send/save/fresh-process fixture and mounted earliest-message reveal controls are under `cli/src/utils/__tests__/b13-transcript-restart.test.ts` and `cli/src/hooks/__tests__/use-chat-messages-retention.test.tsx`.
- Selected missing/corrupt session restoration blocks submission before draft/attachment drain and SDK entry. `session-restore-screen.tsx` exposes Retry/Cancel; cancel keeps drafts and pauses queued work, and late aborted loads cannot overwrite the new conversation.
- The Memory V2 SQLite schema is 7. `context-archive-original-store.ts` stores verified original text once, including visible user and assistant text, and keeps exact matched UTF-8 offsets distinct from clipped previews. Settled transcript batches append independently of compaction and eviction snapshots. The archive retains its host-captured rolling 32 MiB/30-day/500-snapshot policy; pins protect body closure, and quota or expiry prevents resurrection. SQLite/WAL allocation is reported separately from logical bytes.
- `/memory playbooks --apply` verification preserves enabled procedure loading/gating after SQLite reopen. B14's actual gate/operator fixtures measure outcomes rather than seeding success counters; inject-only rendering does not invent firings. Local/source verification is distinct from the still-blocked formal acceptance ledger.

## Local usage event inspection

- `/usage` is a local, discoverable command. `usage-observations.ts` captures actual SDK usage events by the handler's original chat-session identity, preserving descendant run/model attribution and fractional cost. Late events from a replaced conversation cannot charge the new conversation.
- Reports distinguish known token/cost subtotals, cache-read and provider-reported cache-write counts, missing counts, unknown reasons and subscription usage. Detail retention is 100 rows per session, newest 20 shown, with cumulative counts and explicit row omissions; only eight recent process-local sessions remain. Aggregate overflow stays explicit and finite. This view does not reconstruct saved history, provider invoices or failed requests without events; catalog/configured prices are estimates and durable spending admission remains separate work.

## Current local execution and maintenance boundaries

- Headless `run` accepts stdin or `-p`, per-run `--model`, validated `--output-schema` and private project-scoped `--continue [id]`. Continuation starts a new turn and disables the legacy interrupted-effect reader; it is not uncertain-tool replay. Provider readiness uses the TUI checker before journal admission. See [local mode](../docs/local-mode.md).
- The shipped `knowledge-retriever`, `knowledge-reviewer` and `memory-manager` return evidence-backed proposals only. Their authenticated strict reads require the guarded Linux descriptor backend; raw index/archive/control readers and disk skill bootstrap are withheld. Ordinary unrestricted defaults are unchanged. See [agent boundaries](../docs/agents-and-tools.md#read-only-knowledge-and-memory-agents).
- Plan artifact prefix/page/resume reads validate held no-follow regular single-link targets; command discovery/menu/help share static metadata. Queue admission checks live turn and backlog ownership, not the last render. Interrupt and refusal park work until explicit Resume; only a started revision is removed, and late preparation cannot discard a newer draft or its context.
- `/extensions` opens the skills and MCP settings screen. `openbuff ext` exposes the same settings to scripts. The project trust decision applies to project extension settings and configuration.
- Headless `--require-gate` uses the same run's fresh validation and review receipt. Successful todo updates after review refresh the receipt's final `workRemaining` value.
- `/resume-plan` carries the selected plan slug with the admitted prompt, including via the queue. `plan-compaction-recovery.ts` reads the linked plan through guarded artifact readers; the global `/plan-use` pointer does not retarget an existing conversation link.

## Release smoke checks

- Release smoke scans stdout and stderr independently and waits for both streams to close. A success marker cannot override a known fatal, a nonzero probe exit, or an unconfirmed close. Full TUI smoke allows its own end-of-observation stop only with a boot marker and no fatal output.

## Render-path performance checks

The ASCII layout path counts uniform hard wraps arithmetically at integral widths and retains the legacy loop for nonintegral widths. Unbroken printable ASCII tokens reuse one character-class verdict for width measurement, avoiding a second full token scan. Spaces, controls, newlines and non-ASCII content retain the general tokenizer. Its sticky token scans use RegExp.test/lastIndex instead of allocating match arrays; newline detection stays bounded to whitespace runs. Row/cursor boundaries, token slices, span width measurements and one-pass reuse remain checked against the existing reference. The text-layout cost baseline warms all paths, calibrates sample duration and rotates adjacent measurements. It reports point estimates and gates conservative paired lower bounds against the original 2x/4x ceilings. A steady 2.4x slowdown is still rejected; deterministic wrap-pass and allocation checks remain. Only the bounded benchmark cases have a 20-second test budget for heavily loaded runners. CI command processes use Node 26.13.1 from `.node-version`, while the CLI runtime remains Bun 1.4.4.

## Listener ownership and turn responsiveness

- The directory index watcher embeds a worker factory and its path-prefix helper as an eval program resolving only `node:fs` and `node:worker_threads`. A source-file URL cannot load the TypeScript worker from a Bun standalone binary. Filesystem watching remains off the main thread, with the same descriptor cap, restart policy and cleanup. The compiled-binary regression observes real file changes without access to a separate worker source file.
- `cli/src/hooks/use-terminal-dimensions.ts` shares one native `resize` subscription per renderer through a WeakMap-backed external store. Consumers subscribe through `useSyncExternalStore`; the final consumer removes the native listener. Do not attach one renderer listener for each message block or raise the listener limit to conceal accumulation.
- Memory V2 writable opens still require a successful read-only integrity preflight. `cli/src/services/memory-v2/sqlite-integrity-check.ts` runs SQLite `quick_check(1)` in a worker with a 30-second deadline and cleanup. The repository revalidates admitted file identity after this asynchronous boundary, before writable open. Query scanning uses a read-only worker with one transaction snapshot; query envelope conversion and lexical folding yield every 32 records, and export conversion every 128 records, to keep the TUI responsive.
- `/memory` health and kernel health share one in-flight worker integrity scan. Keep large-database scans off the renderer thread; do not duplicate synchronous PRAGMA calls. Normal retrieval omits earlier evidence dominated by canonical forget tombstones before byte admission, retaining those tombstones and the historical query path. SDK retrieval crosses task boundaries while lifecycle correlation stays on the active task. Native complete file reads and confirmed mutations record and verify the same actual file digest; discovery counts never establish freshness.
- `cli/src/utils/run-config-digest.ts` measures scalar bytes and shallow item/field counts instead of serializing prior transcripts. Runtime step logs use counts, provider error diagnostics can omit request bodies, and pinned context extraction stops once both newest blocks are found.

## Current inspection and decision presentation

- Captured result lists use `cli/src/components/tools/inline-results.tsx` for inline Show more/Show less and 50-row paging. Views are scoped to retained message/tool/block identity in `message-block-store.ts`, survive transcript virtualization and are pruned when messages are removed. Paging transfers focus before boundary controls disappear. Producer omissions stay separate from rows hidden by the view.
- Bare `/permissions` opens `permissions-screen.tsx`; explicit arguments still use the shared command handler. The screen previews a choice before Apply, preserves next-run policy capture, exposes configuration inheritance/reset, and keeps attached-server control read-only. Keyboard navigation and native focus agree after mouse selection; closing returns to the composer.
- Doctor, index, memory, context and plan reports use grouped native text and the shared inline list controls. Command inspection starts with readable multiline sections; original captured fields remain available through a lazy raw-detail document. Malformed saved captures fall back to raw inspection rather than crashing the semantic adapter.
- Saved-session loading and unavailable states have one authoritative status row. Restored Markdown paints readable prose on the first frame without entering streaming mode. `getSystemMessage` marks local notices/reports complete; `runLocalCommandOperation` explicitly keeps only its pending placeholder incomplete until that same row settles.
- `cli/src/utils/readable-output.ts` creates a display projection of captured field paths. Logical lines, exact scalar copy, original export text and lazy row details remain attached to the capture. `V` restores raw paths; `Enter` opens complete values; `?` opens the reader's keyboard guide. Opening a detail resets its horizontal offset and wrapping, and Back restores the original parent document and position.
- Agent task instructions and Markdown summaries use native OpenTUI rendering. OpenTUI's native Markdown engine lays out prose without waiting for asynchronous code highlighting. Repeated inspect actions use quiet inset styling with hover/focus emphasis.
- Decision panels span the available composer width while their height fits the content. Question and option text use that width, and roomy terminals separate the secondary actions and footer from the question. Choices are windowed with space reserved for focused descriptions and custom answers. Commands retain line breaks, clipped content is marked, and full inspection remains available. Submit takes one row, and batched arrows use the latest choice index. Mode menus paint above composer borders with a clear separating row.
- Built-in primary greens restore the pre-upgrade identity: `#9EFC62` in dark mode and `#33721e` in light mode. The compact Openbuff wordmark and focused default composer border show green even before the first task; primary headings, task boundaries, active modes and reader key hints use the same semantic role. Unfocused borders and ordinary prose stay neutral, and nondefault composer modes retain their warning/info/error distinctions. Upstream slate inset surfaces and warmer Markdown/code accents are restored, with accessible status colors and slightly adjusted light neutrals/borders. The older light `#65A83E` and some historical borders/status colors did not meet the existing contrast targets. [Design contract](../DESIGN.md) describes the current colors; [earlier polish validation and previews](../docs/design/cli-overhaul/UI-POLISH.md) records the preceding presentation.
- Built-in main canvases and ordinary agent content use transparent backgrounds in both themes, matching upstream and the pre-upgrade CLI. OpenTUI emits ANSI default-background (SGR 49) for alpha-zero cells; `App` applies that through `renderer.setBackgroundColor` on theme changes rather than painting an opaque black/near-black canvas. Focused native tests verify default-background output, alpha-zero main text, slate insets and preservation of non-black terminal backdrops. Contrast tests cover owned surfaces and representative matching terminal backgrounds, not an assumed full-screen RGB fill. Help and the command palette use available width; list labels resist shrinking before descriptions. Waiting/streaming status uses semantic static text with elapsed time and Stop. Memory receipts report reused evidence and reasons for full discovery, rather than estimating saved file reads.

## Filesystem sandbox configuration

- CLI agent runs default to unrestricted filesystem access. `cli/src/utils/create-run-config.ts` applies sensitive-file filtering only when the captured sandbox policy selects project mode.
- Set `sandbox.mode` to `project` in `openbuff.json` to enable tool-level containment. The generated starter tool types describe absolute and project-relative paths; regenerate all mirrors after changing public tool schemas.

## Command approval controls

- `--approval-mode balanced|strict|allow-all` selects command approvals for TUI, headless `run`, and `serve`. `/permissions` (alias `/approvals`) shows the current policy and choices; `/permissions <mode>` overrides it for this CLI session; `/permissions reset` returns to loaded config.
- `cli/src/utils/command-approvals.ts` owns the session override. `create-run-config.ts` and `ManagedOpenbuffClient.run()` capture it for each run, including headless and server callers. Changes cannot alter operations already awaiting approval. Attached clients use the server's setting; their local flag and slash command cannot override it.
- `balanced` and `strict` keep ordinary reads and development commands prompt-free; inline interpreter evaluation and unclassified shell effects still ask. `allow-all` disables command prompts independently of filesystem sandbox rules. Persistent preferences remain in `openbuff.json`; SDK hosts now honor that captured config when no explicit SDK mode is supplied.

## Polyglot execution context and result evidence

- `cli/src/utils/output-outcome.ts` projects typed run and task outcomes into completion summaries. Headless runs return failure/cancellation consistently with SDK and journal results; verified recovery can complete a task while preserving earlier failed actions.
- Tool normalization and edit rendering keep attempted, partial, uncertain and confirmed forward effects distinct. A rollback failure alone does not make an edit applied. `cli/src/utils/turn-snapshots.ts` serializes capture per repository and binds recovery points to the actual producer turn.
- `cli/src/utils/tool-result-normalizer.ts` interprets MCP envelopes through their protocol `isError` flag. Fields inside `structuredContent` remain payload data; a captured envelope without producer success evidence displays `captured · outcome unknown` in `cli/src/utils/output-outcome.ts`.
- MCP image/audio bytes and embedded resource blobs are omitted by `cli/src/utils/payload-sanitizer.ts` with explicit `openbuffOmission` metadata. Text and structured results survive persistence. Keep this projection self-contained because the sanitizer factory is serialized into persistence workers.
- `cli/src/commands/index-command.ts` passes an injected execution context or asynchronous context getter into SCIP ingestion. Execution refusals remain distinct from unavailable binaries and suppress misleading installation hints.
- Yield-gate benchmarks in `cli/src/utils/__tests__/opentui-syntax-style.test.ts` copy completed event-loop statistics before starting the next configuration because Bun 1.3.5 reuses its histogram. The 8ms default, three-pass measurement windows and recorded performance ceilings remain pinned.
- Recheck affected behavior after source changes. The [testing guide](../docs/testing.md) describes installed CLI and source-level validation.

## Retained-output readers and recovery

- The CLI overhaul uses summary → bounded preview → focused reader. `cli/src/utils/output-document.ts` owns retained document identity/revision, availability, provenance, coverage, logical locations and lazy row details. `cli/src/utils/output-catalog.ts` adapts captured tool/agent results; rendering does not fetch replacement historical content or call a provider to summarize it.
- `cli/src/components/output-reader-screen.tsx` provides local Find, source-aware Go to line, outlines, horizontal/wrapped reading and Back. `cli/src/state/output-reader-store.ts` keeps reading state separate from persisted conversation data. ANSI/CRLF search uses visible offsets while exact copy retains captured bytes; linear export strips terminal controls through `cli/src/utils/output-export.ts`.
- Composer revisions and request ownership protect unsent text, attachments and edit/fork state during asynchronous actions. Queue items retain their enqueue-time mode and attachments; edit, reorder, removal/Undo and failed-send recovery use stable item identities.
- Question answers preserve selected options and custom text separately. Regex validation runs in an OS child process with timeout/cancellation, waits for child exit before settling, and retains the current answer/request submission owner. `cli/src/binary-entry.ts` handles validation children before SDK/OpenTUI initialization; normal commands keep the existing main/pre-init path.
- Ctrl+O in saved history opens bounded inspection-only recovery through `cli/src/utils/saved-transcript-inspection.ts`. It retains malformed source and healthy neighboring rows without writing recovered rows into SDK history or weakening authoritative resume validation.
- Folded tool/agent rows preserve failure, partial, unknown, launch/job identity and capture-limit information. Root/nested block handling shares retained inspection; failed agent views keep siblings readable and offer Retry. Status notices retain one row with Stop/timing, and paging advances at least one row in a one-row viewport.
- Use Bun 1.4.4 with OpenTUI 0.9.9 for validation. Historical Bun 1.3.x FFI workarounds below apply to the earlier runtime; retain the native asset preload and test isolation. `bun run --cwd cli test` follows CI discovery; `bun run --cwd cli test:native-ui` runs production-skipped native suites in isolated development runtimes and writes logs to an owned temporary directory. `cli/scripts/ui-study.tsx` supplies fixed reader fixtures and linear export for the pending human study. Full and native counts overlap.
- [Design and acceptance status](../docs/design/cli-overhaul/README.md) distinguishes executed acceptance from source support. Exact scenarios, automatic resumable per-row saved-history recovery, final independent review, emulator checks and human/screen-reader acceptance remain open.

- Generated tool types now include `list_directory` pagination (`offset`, `limit`, and continuation via `nextOffset`). The starter-type mirror in `cli/src/data/initial-agent-type-sources.generated.ts` is regenerated from the canonical schemas so newly initialized agent directories receive the same contract.

## Conversation rendering and restore

- CLI runs set `projectContextMode: 'paths'` in `cli/src/utils/create-run-config.ts`, keeping current paths and instructions while deferring repository-wide symbol parsing to `query_index` and `read_subtree`. The local preparation benchmark is `bun scripts/benchmark-turn-startup.ts` from the repository root; recorded results live in `scripts/benchmark-turn-startup-results.json`.
- Message trees preserve unchanged root and child array references, and message components subscribe to their own children. Subagent and implementor grids use stable column counts as rosters grow; viewport overscan is capped at two viewport heights so tall agent turns do not mount most of the history during scrolling.
- Message wrappers and native Markdown use the available width. Before viewport measurements arrive, the message window starts from the newest estimated viewport instead of mounting the full list.
- Restoring a conversation requests an immediate jump to the latest message and verifies the settled bottom. Manual scroll-to-latest retains its animation.
- A `spawn_agents` batch registers its streaming agent IDs in one state update.

## Long-running Agent UX

- Productive agent runs are unlimited by default. `maxAgentSteps` is an optional fixed cap; `-1` selects unlimited mode.
- No repeated-step or no-progress watchdog exists in the runtime; productive runs are bounded by the optional fixed `maxAgentSteps` cap, cost/token budgets, cancellation, spawn-depth limits, and context compaction rather than progress heuristics.
- Completion summaries count final file outcomes, terminal top-level failures, and auxiliary-agent failures without duplicating recovered nested tool errors.
- Regenerate bundled agents and starter type sources with `bun run prebuild:agents` after changing shipped agents or public tool schemas.
- Public agent/tool type changes must also run the repository-root generator (`bun scripts/generate-tool-definitions.ts`); CI verifies `cli/src/data/initial-agent-type-sources.generated.ts` is committed.
- `read_files` selector caps (window `windowSize` ≤ 5000, `around` `contextLines` ≤ 2000) are reflected in generated tool type sources; regenerate after any public read-tool param change so CI's tool-definition freshness check stays green. (The `read_blocks` tool was removed; its selectors are now read_files `windows`/`around`/`symbols`.)

## Memory V2 and Discovery Coverage

- Project startup owns a 30-second background index maintenance timer, replaced on project switches. `IndexManager.refreshIfNeeded()` refreshes expired or dirty snapshots without a retrieval query, respects retry backoff, and leaves healthy indexes idle. Status peeks remain read-only. The watcher classifier and directory pool share the index walker's generated operational exclusions, so session and artifact output does not invalidate indexed source.
- _Knowledge refresh 2026-11-12 (N09 tree-sitter queries in release builds): touched cli — release tarballs are now built from `cli/scripts/release-tarball-files.sh` (binary, `tree-sitter*.wasm`, `tree-sitter-manifest.json`, every `tree-sitter-queries/*.scm`; fails when any is missing) by both tar steps in `.github/workflows/cli-release-build.yml`, and the smoke steps run the EXTRACTED tarball. `build-binary.ts` writes `queries: {name: sha256}` into the manifest (older wrappers read only `files`). `cli/release{,-staging}/index.js` install `tree-sitter-queries/<name>.scm` next to the binary, reject a symlinked query dir, and verify manifest `queries` hashes (repair on mismatch). NEW `<binary> --smoke-code-map` (`cli/src/utils/code-map-smoke.ts`, wired in `cli/src/index.tsx`, required by `cli/scripts/smoke-binary.ts`) indexes a TS fixture and fails on zero symbols/calls/imports. `/index status` says `degraded: no queries` via code-map `getTagQueryStatus` (re-exported from `@codebuff/indexer`). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-30 (fix-wave staleness guard touch): touched cli/src — the CLI freeze/cancel-softlock fix wave landed: `cli/src/utils/logger.ts` restored the SYNC pino destination contract (the async `sync:false` + beforeExit-flush experiment was reverted; rotation tests pin getLivePinoDestinationFd as a number immediately after resetLogStream), NEW `cli/src/utils/persistence-queue.ts` coalesces atomic fs writes per target path (drop-oldest cap 32, idle fast-path + once-only beforeExit exit drain killing the green-exit hang, custom onError fully replaces the default console.error report), `cli/src/utils/run-state-storage.ts` routes all chat-state/checkpoint writes through the queue with async cancelAndDrain clear semantics (clearCheckpoint/clearChatState now async), NEW `cli/src/utils/run-config-digest.ts` replaces the transcript-sized runConfig info log with a size digest, `cli/src/components/tools/edit-transaction.tsx` + `diff-viewer.tsx` gained per-toolCallId LRU render-data memoization (frozen cached envelope + self-healing consumer views; transaction-diffStats computed hunk-header-agnostically for the size suffix), `cli/src/state/chat-store.ts` bounds pastMessageSnapshots at 20 with drop-oldest and strips transcript-sized metadata.runState from snapshots, and `cli/src/hooks/use-send-message.ts` serialized checkpoint clears through the queue (awaited clearCheckpoint around run settle; guarded restore-data mainAgentState deref). Suites: targeted CLI 76/0. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-28f (P4-T2 extract-slice regeneration staleness guard touch): touched cli/src — `cli/src/data/initial-agent-type-sources.generated.ts` was regenerated AGAIN by the repository-root generator after the extract_symbol tool landed in the common tool schemas (the embedded toolsSource mirror now carries the extract_symbol toolName/union member and its params interface in generator-canonical form; idempotent run, zero semantic drift beyond those additions). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-28c (P4-T2 regeneration staleness guard touch): touched cli/src — `cli/src/data/initial-agent-type-sources.generated.ts` was regenerated by the repository-root generator after the P4-T2 semantic-edit tools (`rename_symbol` + `code_action`) landed in the common tool schemas; the embedded `toolsSource` mirror now carries the two new tool names, union members, and `RenameSymbolParams`/`CodeActionParams` interfaces in generator-canonical form (the pre-push hook's own drift check demanded these exact bytes — `bun run generate-tool-definitions` is idempotent and its diff was interface relocation + generator-style JSDoc only, zero semantic drift). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-28b (truncation wave 2 staleness guard touch): touched cli/src — `cli/src/data/initial-agent-type-sources.generated.ts` was regenerated (the recall_context input schema gained the optional `toolCallId` exact-retrieval param and made `query` optional, so the embedded toolsSource mirror changed) via the repository-root generator; per the standing rule any public tool-schema change must land with a regenerated, committed copy of that file. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-28 (tool-output truncation wave staleness guard touch): touched cli/src — an 8 KB STORAGE budget was being laundered into model-visible truncation. `cli/src/utils/payload-sanitizer.ts` ran every string through `CHAT_STATE_MAX_STRING_LENGTH` in `sanitizeForChatPersistence`, and that sanitizer is applied on the READ path (`cli/src/utils/run-state-storage.ts` chat-state load, legacy compatibility files, and the turn-checkpoint read); the restored transcript then becomes the next run's LIVE `sessionState.mainAgentState.messageHistory`, so every reload permanently rewrote real tool output (read_files bodies, diffs, command logs) into `[Openbuff truncated N chars while saving chat state…]` with no recovery path. `sanitizeForChatPersistence` now passes `maxStringLength: Number.MAX_SAFE_INTEGER` (the same "no string cap" idiom `sanitizeMediaForUiState` uses) while KEEPING every protection that matters for persistence — credential redaction by key name, media/binary omission, circular-reference handling, and the recursion depth guard; `sanitizeForDebugLog`'s 8 KB cap is unchanged because nothing model-visible reads it, and the now-unused `CHAT_STATE_MAX_STRING_LENGTH` was removed. A read-path comment in `run-state-storage.ts` records the invariant (read-path sanitization is for redaction/unserializable safety only and must never size-cap). Tests: `cli/src/utils/__tests__/payload-sanitizer.test.ts` — a 90k `read_files` output survives byte-identical, and a 20k text leaf stays byte-identical while a credential key in the same payload is still `[REDACTED]`; the sanitizer/run-state-storage/turn-checkpoint suites are 68/68. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-26c (boot-input-capture + run-journal maintenance staleness guard touch): touched cli/src — the boot-window input-drop fix and the shared run journal's file-level maintenance landed. (1) Boot-window keystroke fix: keystrokes typed in the first ~1.5-4s after launching the compiled binary (before the chat input was live) were silently dropped — reproduced 5/5 via tmux (bracketed paste at +8ms and +1.5s vanished; post-settle input landed); during boot the only stdin `data` listener was the OSC theme probe (bytes swallowed into a throwaway response string) and the renderer consumed stdin before Chat mounted. NEW React-free module `cli/src/utils/early-input-capture.ts`: `startEarlyInputCapture` (renderer-path-only, TTY-gated, idempotent, records the prior raw mode and enables raw mode so Ctrl+C arrives as 0x03 data with ISIG off, attaches a bounded 'data' capture — 4096-char cap with overflow dropped), `splitIncompleteEscapeTail` (holds escape sequences split across reads), `extractPrintableText` (keeps bracketed-paste CONTENT while stripping CSI/OSC/DCS markers and non-\n C0 controls, maps \r to \n), `stopEarlyInputCapture` (removes the listener and NEVER pauses stdin), `discardEarlyInputCapture`, and the one-shot `consumeCapturedEarlyInput` for the replay; Ctrl+C during capture restores the terminal via TERMINAL_RESET_SEQUENCES + raw-mode-off then exits 130 through the injectable `setEarlyInputExitHook` seam. `cli/src/index.tsx` starts the capture on the renderer path only (after parseCliArgs, `isRendererCommand && cliArgv[2] !== 'publish'`, before the OSC probe starts) and stops it immediately before `createCliRenderer`; `cli/src/chat.tsx` consumes the captured text ONCE on mount and APPENDS it to the input value via `setInputValue` (cursor at end, no auto-submit, independent of the initialPrompt auto-submit timer in use-chat-input.ts). Companion OSC-probe fix in `cli/src/utils/terminal-color-detection.ts`: cleanup now pauses stdin ONLY when the probe itself resumed a non-flowing stream (`shouldPauseAfterOscProbe(wasFlowing)` = `!wasFlowing`, recorded before its `resume()`), because the capture listener also attaches during boot — the previous unconditional `stdin.pause()` killed data delivery for the rest of the boot window. Suites: early-input-capture (extractor rules incl. paste-marker content kept, lifecycle idempotency, raw-state restore, no-pause invariant, one-shot consume, split-read reassembly, 4096 cap, Ctrl+C exit hook via injected fake stdin) + terminal-color-detection gained two shouldPauseAfterOscProbe cases. (2) Run-journal file-level maintenance (3.3GB bloat fix): the shared journal (`resolveRunJournalPath()` → `~/.config/openbuff/state/harness/run-journal.db`) accumulated RUNS unboundedly — per-run retention (`RUN_JOURNAL_DEFAULT_RETENTION`, `openRunJournalForRun`) bounds each runId's ROWS but nothing pruned old RUNS, and WAL sqlite never shrinks on DELETE alone; the user's live file reached 3.3 GB (1410 runs). `createRunJournal` (packages/agent-runtime/src/util/run-journal.ts) gained a required `maintain(params?: { keepRuns?: number; vacuum?: boolean }): { prunedRunCount: number; vacuumed: boolean }` on `CreatedRunJournal` — enumerates runIds() (newest-first by MIN(created_at)), calls the EXISTING `pruneRuns` with the first `keepRuns` (default 10; side tables run_byte_totals/run_event_counts cleaned by pruneRuns), then runs a guarded VACUUM (SQLITE_BUSY degrades to `vacuumed: false` via the existing `isSqliteBusyError`, never throws; fail-open everywhere; `prunedRunCount` counts RUNS not rows; :memory: VACUUM is a no-op; follow-up compat-reviewer repair — a NON-FINITE `keepRuns` (NaN/±Infinity) falls back to the default (+Infinity keeps every run) so the keep set is never empty (NaN used to wipe the journal through slice(0, NaN)), VACUUM is gated on `PRAGMA freelist_count` read on the journal's own connection (empty freelist → no VACUUM attempted, `vacuumed: false` — a prune-0 pass never pays a full-file VACUUM), and `maintainRunJournalIfNeeded` gained `.maintained` size-marker hysteresis: a sidecar file recording the post-pass byte size, where recorded ≥ current size skips the pass WITHOUT opening the db and every marker read/write failure fails open). `cli/src/utils/run-journal-path.ts` gained `RUN_JOURNAL_MAINTENANCE_TRIGGER_BYTES` (512 MiB), `RUN_JOURNAL_DEFAULT_MAINTENANCE` ({keepRuns: 10, vacuum: true}), `maintainRunJournalIfNeeded` (O(1) stat-gated: under-trigger/missing returns WITHOUT opening the db; over-trigger opens via the injectable createRunJournal seam, runs one fail-open maintain, closes; every failure path returns `{maintained: false, reason}` and never throws) and the fire-and-forget `scheduleRunJournalMaintenance`. `cli/src/index.tsx` kicks `scheduleRunJournalMaintenance()` on the renderer path only, as the LAST boot step AFTER `createRoot(renderer).render(...)` hands the first frame to OpenTUI — compat-reviewer repair: the pass used to run inside the boot tick (maintainRunJournalIfNeeded was async but had NO await before create(), so the whole over-trigger pass — the sqlite open, maintain()'s per-run DELETEs, `PRAGMA freelist_count`, the full-file VACUUM, the post-pass stat/marker writes — executed synchronously before the first frame, freezing an undrawn terminal on the very >512 MiB journals the feature targets); it now awaits a setImmediate MACROTASK yield (`yieldToScheduler`) BEFORE opening the db, so only the O(1) stat/marker gates run in the caller's tick and the heavy pass starts in a later macrotask (a microtask would NOT suffice — microtasks drain inside the caller's own next await); can never break boot. Readers (`openbuff dash`/`replay`) stay strictly read-only. One-off maintenance on the live file reclaimed 3333 MB → 10 MB (1400 runs pruned, VACUUM ok). Suites: run-journal (maintain: newest-K by first-event order, default 10, idempotent, side-table cleanup, real-file VACUUM shrink, busy-VACUUM degrade, non-busy fail-open) + run-journal-path (under-trigger no-open via spy, missing file, over-trigger seam/maintain/close, default forwarding, fail-open create/stat throws, over-trigger caller-tick yield — the create seam is NOT invoked in the caller's synchronous tick); test-only fallout repaired — run-command.test.ts + use-send-message-journal.test.ts fake journals gained the required maintain stub and run-journal-path.test.ts maintainCalls arrays accept undefined elements. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-26b (memory-overhaul playbook waves staleness guard touch): touched cli/src — the playbook operator surface landed over the store. `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` implements the canonical `PlaybookStoreContract` (the `'warned'` counter fold; `listAllPlaybooks` returning every row regardless of status/expiry; and the second built-in seed — root-level `run_terminal_command` git-push requires same-session `*check:ci-local*` within 14_400_000ms — seeded idempotently beside seed-1, existing rows never refreshed). NEW `cli/src/services/memory-v2/playbook-lifecycle.ts` is the pure `evaluatePlaybookLifecycle` implementing the promotion/retirement policy table (promote: inject-only shadow, fired ≥ 8, zero FPs, ≤14d recency → active + enforcement 'warn', never 'block'; verify; retire-noise with precedence over promote/verify; retire-dud; deterministic playbookId code-point order). NEW `cli/src/services/memory-v2/playbook-proposal.ts` carries the strict `PlaybookProposalSchema` (field limits mirrored from the store schema so every parsed proposal assembles a store-valid upsert; unknown keys rejected so a proposal can never smuggle status/enforcement/counters/provenance) plus `renderPlaybookProposalLines`, the ONE canonical proposal render used by the command. `/memory playbooks` in `cli/src/commands/memory-command.ts` is the operator report: bounded 30-row/60-transition enumeration with explicit overflow markers and a remainder count, dry-run default, `--apply` performing exactly the shown batch — the promote upsert forwards the row's CURRENT `expiresAt` and contents verbatim (never a silent clear; enforcement flips to 'warn' only). `/memory playbooks propose <project-relative-json-path> [--apply]` authors candidates: contained `.json` read with sanitized errors, the existing same-signature row consulted with its full delta surfaced in both preview and apply report, effective-expiry preservation (the promote-repair precedent), fail-closed capability checks, and the upsert always as `active`/`inject-only` with provenance origin `user` — authoring can never enforce; promotion stays the lifecycle evaluator's decision alone. Suites: memory-playbooks + playbook-lifecycle + playbook-proposal + memory-command 108/108. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-25 (TUI send-freeze fix staleness guard touch): touched cli/src — the synchronous per-send costs that froze the TUI on Enter are now O(1). `cli/src/hooks/use-agent-validation.ts` exports the pure `createValidationCache` (ONE completed-result slot keyed on the registry epoch plus ONE in-flight `getOrJoin` slot — concurrent same-epoch sends JOIN a single full validateAgents pass instead of each re-running the ~40ms Zod validation; the in-flight slot clears on settle so a settled pass is never re-joined; the catch-path failure result is NEVER cached), `validate()` reads `getAgentRegistryEpoch()` ONCE to key the cache probe, the getOrJoin slot, and the pass's cache writes, and `isValidating` is backed by an in-flight pass COUNTER so an older pass settling early can no longer clear the flag while a newer-epoch pass is still in flight. `cli/src/utils/local-agent-registry.ts` adds the monotonic `agentRegistryEpoch` (`getAgentRegistryEpoch()`; private `bumpAgentRegistryEpoch()` at load START, at the LANDING bump — the reload's LAST step, deliberately AFTER the MCP config assignment so a final-epoch verdict always derives from the current mcp.json — and in `__resetLocalAgentRegistryForTests`), and the non-epoch-keyed `cachedAgentsByMode` is cleared at BOTH bumps so a mid-reload listing never outlives its content. The journal-side half (persisted run_byte_totals/run_event_counts side tables, PRAGMA user_version open gate, once-per-connection prepared statements, work-bounded over-cap walks) lives in `packages/agent-runtime/src/util/run-journal.ts`, with the evidence pair `scripts/measure-send-freeze.bench.ts` + `scripts/diag-count-side-table.ts`. Coverage: `cli/src/hooks/__tests__/agent-validation-cache.test.ts` (epoch keying, mid-reload staleness, getOrJoin dedup / cross-epoch isolation / rejected-pass retry) and `cli/src/utils/__tests__/agent-registry-epoch.test.ts` (+2 epoch per reload, mode-listing landing-clear, MCP-before-landing-bump ordering). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24h (spawn scheduling reasons staleness guard touch): touched cli src — the spawn_agents card (`cli/src/components/tools/spawn-agents.tsx`) renders the runtime's per-batch `schedulingReasons` (now attached to every spawn report by `packages/agent-runtime/src/tools/handlers/tool/spawn-agents.ts`, success and failure shapes) as a dim line under the per-child verdicts, so WHY an agent ran (capability tier / context fit / handoff constraints) is visible without expanding — the subagent-streaming P2-T2 fix, implemented as structured spawn-result data per the design review rather than a log line. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24e (provider picker env-status helper staleness guard touch): touched cli/src — CI's env-architecture guard rejected the provider picker's inline `process.env[item.env]` key-status check; components read env presence only through `cli/src/utils/env.ts`, which gained `isEnvVarSet(name)` (non-empty check over `getSystemProcessEnv`), and the picker rows use it. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24d (wrap fast-path cost restoration staleness guard touch): touched cli/src — the astral-safety gate on `measureLines`' oversize hard-wrap path had begun re-testing the ASCII class after `measureWidth` already had, and an intermediate cleanup returned `{width, isAscii}` — one object allocation per segment in the keystroke-hot loop — which tightened the wall-clock baseline until the mixed-paste ceiling flickered (2/4 runs). `measureWidth` now publishes its ASCII verdict via a module-level `lastMeasureWidthWasAscii` side channel (single-threaded non-reentrancy contract, mirroring the sticky matchers), so the hot path pays exactly one regex per segment and zero allocations; the wall-clock family is verified stable 6/6. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24c (provider/model setup overhaul staleness guard touch): touched cli/src — the provider-UX audit's lackluster findings were fixed: (1) the typed setup wizards were ALREADY unreachable dead code (no setInputMode call sites; the registry opens the pickers) and are now DELETED (`openbuff-provider.ts` wizard state machines/handlers/menus removed; `/provider add` and `/models configure` without args print picker redirects; router.ts input-mode branches and the `openbuff:provider`/`openbuff:models` input modes removed; `getInputModeConfig` is now TOTAL with a default fallback so persisted sessions carrying retired modes render instead of crashing); (2) failover is no longer hand-edit-only: `getFailoverModels`/`setFailoverModels` write the schema'd `failoverModels` key, the ModelRoutePicker gained a Failover chain section (add via model-select append, per-entry move-up/move-down/remove pane), and `/models` status prints the chain; (3) setup validates reality: provider picker rows show live env-key status (`key set (X)` / `set X`), a Diagnostics 'Test connections' entry runs `testProviderConnection` (the same live model-discovery call as `/provider models --refresh`) over every configured provider and prints per-provider results into the transcript; (4) `displayModelId` is the shared route-object→model-string display helper (status bar now uses it, so `{model, reasoningEffort}` routes never leak object shapes). Tests: openbuff-provider 6/6 (wizard test rewritten against `addCustomOpenbuffProvider`'s validation contract), use-chat-input 11/11 (retired mode swapped for 'bash'), cli typecheck 0. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24b (UX polish wave staleness guard touch): touched cli/src — the audit-roadmap tiers landed: (1) `set_output` receipts now render their HUMAN core instead of raw JSON (NEW `cli/src/components/tools/set-output.tsx`, registered in `tools/registry.ts`; `common/src/tools/metadata.ts` moved set_output from HIDDEN_TOOLS to CUSTOM_RENDERERS so child receipts are visible at all) and `tools/spawn-agents.tsx` shows one verdict line per spawned child (`✓ name — summary`, severity-colored, degraded from result records via the shared `extractReceiptCore`); (2) fzf-style match emphasis: `SelectableListItem` gained `labelIndices` (`selectable-list.tsx`) and `command-palette-screen.tsx` bolds the matched subsequence per row (indices re-derived from `fuzzyMatch` on visible rows only); (3) the palette empty-query view is MRU-first via NEW `cli/src/utils/command-mru.ts` (fail-open JSON under the project data dir, `recordCommandUse` on execution) and the hint line reads `↑↓ select · Enter run · Esc`; (4) `tools/query-index.tsx` rows are humanized (score floats and content hashes no longer render; `matched:` retained; snippets render foreground with query-term emphasis via `splitPatternSegments`) and `tools/diff-viewer.tsx` exports `computeDiffStats` rendering a `+N -M [· N hunks]` line atop every diff (also appended to the edit-transaction collapsed preview); (5) reasoning blocks stamp `thinkingStartedAt`/`thinkingEndedAt` at creation and both completion sites in `utils/block-operations.ts`, and `components/thinking.tsx` renders `Thinking · 6s` live (1s ticker) / frozen `Thought · 6s` complete — restored pre-stamp sessions simply omit the duration. Suites: tools renderers 115/115 incl. new set-output/MRU tests, components 501/501, common 1603/1603, tool-def generator no drift, cli/sdk typechecks clean. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-24 (provider status + output hygiene staleness guard touch): touched cli/src — provider retry/failover/recovery now renders as ONE coalesced muted status line instead of plain assistant prose: `cli/src/utils/sdk-event-handlers.ts` `handleProviderStatus` emits `{type:'text', textType:'status', color:'muted'}` blocks (new additive `textType: 'status'` on `TextContentBlock` in `cli/src/types/chat.ts`; both text renderers already honor `color`), and each event REPLACES the previous status block so a retry storm shows one line, with the final line left as a quiet record; the recovery event no longer carries a model id at all (`sdk/src/impl/llm.ts` — `failoverModel` could be stale after inner fallback paths, and the CLI printed a wrong id), while failover events keep the authoritative from→to pair. NEW `cli/src/utils/output-hygiene.ts` `collapseHarnessTags` is the display-side fix for models echoing harness pseudo-XML (`<system_warning>…</system_warning>` and `<system_\*>` siblings): it collapses paired tags out of rendered text at BOTH render sites (`single-block.tsx`, `agent-branch-wrapper.tsx`) without mutating stored blocks or persisted transcripts, and leaves unclosed tags untouched so streaming partials are never over-stripped; the prompt side (agents/base2 `outputHygieneSection`) forbids the habit at the source. Suites: sdk-event-handlers 80/80 + output-hygiene 6/6; cli/sdk/root typechecks clean. This entry keeps `cli/knowledge.md`newer than its sibling`src/` for the pre-push memory-drift guard.\_
- _Knowledge refresh 2026-10-23 (input hot-path + test-runner staleness guard touch): touched cli/src — `cli/src/utils/text-layout.ts` is the single wrap authority: `computeInputLayoutMetrics` measures a keystroke's value at most once (cursor probe short-circuits, ASCII hard-wrap by subtraction gated on the NEW exported `isPrintableAscii` — NOT `length === width`, which also holds for all-astral segments and split surrogate pairs mid-grapheme), NEL (U+0085) is NOT `\s` under ECMAScript so `isWhitespaceCodeUnit` no longer classifies it as whitespace (the old classification disagreed with the sticky matchers and dropped the scan into its per-character fallback), and `multilineInputMeasurementKey` is now supplied by the PRODUCER (chat.tsx derives it from the raw value + `inputWrapColumns(inputWidth)` and forwards `inputMeasurementKey` through ChatInputBar into MultilineInput's new optional `measurementKey` prop) so `computeMultilineInputHeight`'s staleness check can actually disagree — a self-fabricated key on the consumer side compared only itself. `cli/src/hooks/use-chat-input.ts` gates the collapsed-toggle width estimate on the mode config's render condition via the new pure `estimatedAgentModeToggleWidth` (help/homeDir keep the toggle drawn; `cli/src/utils/input-modes.ts` widthAdjustment corrected to 14 for openbuff:provider and 11 for openbuff:models). cli's `test` script is now `bun run scripts/run-cli-tests.ts` (preserves NODE_ENV=production and CI's `--isolate` discovery, fails closed on empty discovery). Suites: text-layout 60/60 (NEL boundary, astral-vs-oracle, wrong-width-key-refused), use-chat-input 11/11. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-20 (staleness guard touch): `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` now persists workspace-scoped procedural memory playbooks, deduplicated by trigger signature and surfaced through the runtime's deterministic pre-dispatch gate; its repository suite covers seed idempotence, upsert preservation, lifecycle filtering, and gate counters. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-17 (subagent streaming parity + tool-card nesting staleness guard touch): touched cli/src — `cli/src/utils/stream-chunk-processor.ts` routes `reasoning_delta` chunks by `agentId` (mirroring text chunks) so a direct child's reasoning renders inside the child's agent block instead of at root; `cli/src/utils/sdk-event-handlers.ts` makes the tool-card nest-vs-root decision INSIDE the same batched message updater (no closure-flag race with `createBatchedMessageUpdater`'s queued flush), adopts root-orphaned tool cards when the matching `subagent_start`/spawn placeholder appears (including tool_call-before-subagent_start ordering), and depth-caps the `tool_start`/`hasToolBlockById` block-tree walks (`MAX_TOOL_BLOCK_WALK_DEPTH`, mirroring `MAX_BLOCK_UPDATE_DEPTH`) so a pathological block tree cannot overflow the update flush. Regression suites: `cli/src/utils/__tests__/sdk-event-handlers.test.ts` (RF-4 nesting/orphan adoption cases + a deep-tree overflow case). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-10 (tool-render + cross-session recall staleness guard touch): touched cli/src — `cli/src/components/blocks/tool-branch.tsx` branches the fallback tool path on `hasMarkdown(fullContent)` and renders markdown-producing content at box level (`<box>` sibling) instead of nesting the native `<markdown>` renderable inside `<text>` (a renderable inside `<text>` throws at commit, which the per-block boundary replaced with 'Could not render this tool block.' for the previously-unregistered fallbacks); NEW dedicated renderers `cli/src/components/tools/{recall-context,list-jobs,check-background-agent}.tsx` registered in `registry.ts` (concise summary + bounded detail instead of a raw JSON dump) with the regression suite `cli/src/components/__tests__/tool-branch-fallback-markdown.test.tsx`; `cli/scripts/build-binary.ts` now copies `packages/code-map/src/tree-sitter-queries/*.scm` into `cli/bin/tree-sitter-queries/` — the compiled binary's `resolveQueryPath` expects the tag queries as siblings of the binary, and shipping them fixes the 'Parser or query not found' index parse errors in build:binary artifacts; cross-session recall: `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` gained the `context_archive_\*`side tables (SCHEMA_VERSION 3→4, additive idempotent DDL, FTS5 with fail-open LIKE fallback, bounded TTL prune running BEFORE inserts) plus`persistContextArchiveSnapshots`/`loadContextArchiveSnapshots`/`searchContextArchive`(prototype methods — must be invoked bound), NEW`cli/src/services/memory-v2/context-archive-sync.ts`(flush on save + chronological oldest-first hydration merge with`(runId, archivedAt, action)`dedupe and 8/16 per-kind caps over the optional repository surface, never throwing),`cli/src/utils/run-state-storage.ts`flushes the SANITIZED run state's compactionArchive at`saveChatState`(fire-and-forget,`.catch`double-guard), and`cli/src/hooks/use-send-message.ts` hydrates on session restore with identity guards so a run started mid-merge cannot be clobbered. Covered by the memory-v2 suites 108/108 + cli/sdk/common/agent-runtime typechecks 0. This entry keeps cli/knowledge.md newer than its sibling src/ for the pre-push memory-drift guard.\_
- _Knowledge refresh 2026-10-09 (subagent streaming expanded by default + honest idx-degraded staleness guard touch): touched cli/src — `cli/src/utils/message-block-helpers.ts` `createAgentBlock` no longer seeds `isCollapsed: true` from `shouldCollapseByDefault`/`shouldCollapseForParent`, so spawned subagents render EXPANDED and their full live stream is visible by default (grid-row sizing in `block-processor.ts` `splitByAgentSize` still consults `shouldCollapseByDefault`; the layout grouping is intentionally decoupled from the initial expand/collapse state, and the user can still collapse manually). `cli/src/utils/index-status.ts` threads an optional additive `diagnosticsCount` through `GetStatusFn`/`_defaultGetIndexStatus`/`_computePeekIndexStatus`/`IndexStatusPeek` (omitted when 0 so a healthy `peekIndexStatus()` keeps the minimal `{state,refreshing}` shape its `toEqual` caching tests assert) and `formatIndexStatusChip` renders `idx degraded · N parse err` when a count is present. Paired indexer fixes (packages/indexer): `IndexManager.getStatus` degraded classifier now trips only on `lastBuildError` or a corpus-scaled parse-diagnostic floor (`ceil(fileCount*0.05)` clamped to [1,10]) — budget-driven `coverage.parser.truncated` is no longer a degraded trigger (it stays a coverage notice); and `updateMetadataIndex`'s no-change early-return path self-heals stale parse diagnostics by re-parsing previously-diagnosed still-walked uncached files and recomputing diagnostics/coverage (drops diagnostics for vanished files), so a transient parser regression no longer pins `idx degraded` forever. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-07 (OSC raw-mode race staleness guard touch): commit `4ec550a42` (fix(cli): clamp OSC probe timers to the shared global deadline — fixes input-deaf TUI at startup) touched cli/src — `cli/src/utils/terminal-color-detection.ts` clamps each OSC probe's internal timeout to the shared 600ms detection deadline minus a 50ms guard (`computeQueryTimeoutMs`, 1ms floor keeps the probe's own cleanup running so the stdin listener/fd never leak), with the optional `{ deadlineMs }` threaded through `sendOscQuery`/`queryTerminalOSC`/`detectTerminalThemeCore`; root cause was the abandoned second probe's zombie timer calling `setRawMode(false)` + `stdin.pause()` AFTER the OpenTUI renderer claimed stdin raw mode on fast (compiled-binary) startup. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-06 (P2-T8d self-exec staleness guard touch): commit `c714384bc` (feat(agent-runtime): add supervised self-exec child mode for compiled binaries (P2-T8d)) touched cli/src — `cli/src/index.tsx` main() gained the supervised CHILD intercept: when argv[2] is the shared `SUPERVISED_SELF_EXEC_FLAG` (`--supervised-child`, dependency-free leaf `packages/agent-runtime/src/supervision/self-exec-flag.ts`), the binary re-executes ITSELF as the supervised child — it dynamically imports `@codebuff/agent-runtime/supervision/child-entry` and exits with `runChildEntryMain` on a REBUILT argv `[bun, binary, requestPath]` (flag stripped; runChildEntryMain reads argv[2]). The intercept runs FIRST, before parseCliArgs/renderer, so every other argv keeps the pre-existing CLI contract; imports stay dynamic so normal startup never loads supervisor/bridge modules. Compiled-binary supervised spawn now uses `cmdOverride: [process.execPath, '--supervised-child', requestPath]` (additive in `SpawnSettledSubagentParams`) — this makes `build:binary` binaries supervise children for real (previously they fell back in-process). Tests: cmdOverride-verbatim + default-cmd-byte-identical in `process-supervisor.test.ts`; self-exec launchability cases in `supervised-spawn-launchable.test.ts`. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-05 (P3 coherence-audit remediation staleness guard touch): commit `d870ebeb1` (fix: land P3 coherence-audit remediation wave across sdk, indexer, and code-map) touched cli/src — `cli/src/commands/index-command.ts` gained the `/index scip [indexer,...]` subcommand (explicit opt-in SCIP ingestion via the injectable `runScipIngest`/`getRoot` deps seams; captures the pre-scan snapshotId, renders per-indexer results + merged total + PATH hint, and awaits the async `IndexManager.adoptMergedIndex` which refuses a stale snapshot after a concurrent rebuild) plus new `IndexQueryResult.snapshot`/`IndexManagerLike.getSnapshot`/`adoptMergedIndex` seams; `cli/src/commands/__tests__/index-command.test.ts` gained the 8-case `/index scip` suite (adopt, concurrent-rebuild discard, fail-open runner error, not-ready, disabled, PATH hint, blocks path, usage). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-05b (P2 coherence-audit remediation staleness guard touch): commit `1d300d040` (fix: land P2 coherence-audit remediation wave across supervision, dash, watcher, and intent-log) touched cli/src — `cli/src/utils/turn-snapshots.ts` (+ `cli/src/utils/__tests__/turn-snapshots.test.ts`) hardened turn-snapshot reliability, `cli/src/utils/index-dir-watch.ts` / `index-dir-watch-worker.ts` / `index-workspace-watcher.ts` surfaced watcher failures and hardened the worker pool, `cli/src/commands/dash-command.ts` tightened dash token hygiene, and `cli/src/cli-args.ts`, `cli/src/commands/router.ts`, `cli/src/commands/command-registry.ts`, `cli/src/hooks/helpers/send-message.ts`, `cli/src/commands/__tests__/bash-command.test.ts` picked up the wave's crash-resume wiring and regression coverage. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-04b (final hardening wave: remaining intentional mocks + DI seams + sdk dist in CI): (1) The remaining unconditional registry-wide overrides are now armed/delegating: plan-box + message-with-agents createMarkdownSyntaxStyle stubs and their Button capture-doubles, code-block's createCodeSyntaxStyle, content-with-markdown's createMarkdownSyntaxStyle, and tree-sitter-client.test.ts's @opentui/core TreeSitterClient/addDefaultParsers stubs — armed at module scope (or beforeEach) + disarmed in top-level afterAll, each delegating from a SNAPSHOT taken before registration. TRAP 1 (TS7030 noImplicitReturns): a stub constructor with a returning disarm branch and a fall-through armed branch needs an explicit `return undefined`. TRAP 2 (Button is not a function): the real Button export is a memo/forwardRef-style OBJECT — the disarmed delegate must render via `React.createElement(realButtonModule.Button, props)`, never call it as a plain function (28 downstream DiffViewer/CodeSearch/discovery/render-UI suites crashed on direct call). (2) local-agent-registry.ts gained TEST-ONLY `setAgentRegistryLoggerForTests(logger | null)` (all logger.warn/debug call sites go through `activeLogger()`); local-agents.test.ts DELETED its mock.module('../../utils/logger') entirely — inject a noop in beforeEach, null in afterEach. (3) tree-sitter-client.ts gained TEST-ONLY `resetTreeSitterClientStateForTests()` (clears sharedClient + clientCreationFailed + parsersRegistered) because worker-reuse let an earlier suite's singleton state pollute tree-sitter-client.test.ts's null assertions; the 'caches a client-creation failure' test was rewritten SELF-CONTAINED (establish its own failure in-test — order-dependent cross-test state is forbidden). (4) ci.yml test: and test-integration: matrix jobs build sdk dist (`cd sdk && bun run build`) gated `if: matrix.package == 'cli'` so @openbuff/sdk's ESM import condition resolves a FRESH parseable artifact instead of a stale dist bundle; ci-workflow.test.ts asserts exactly the two gated steps. Covered by quint 67/67 + local-agents+logger 50/50 + scripts 207/0 + CI-parity 3531/0 + guard 0 findings + cli typecheck 0. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-04 (mock-leak hardening wave): (1) `cli/src/utils/chatgpt-oauth.ts` gained TEST-ONLY `setChatGptOAuthRedirectUriForTests(uri: string | null)` — a per-flow `redirectUri` on PendingOAuthFlow (authUrl, callback server bind, fullCallbackUrl, token-exchange body all use flow.redirectUri); production keeps the provider-registered fixed port 1455 unchanged. `chatgpt-oauth.test.ts` now allocates a FRESH loopback port per test via `net.createServer().listen(0)` in beforeEach — the afterEach port-drain poll loop (2s bounded connect probe) is DELETED because per-test ports make the stale-server bind race impossible by construction. (2) Registry-wide mock.module LEAK CLASS sweep across all 16 mock.module files (general-agent classification): 9 true leak sources fixed — local-agents.test.ts logger FULL REPLACEMENT (dropped loggerContext/LOG_MAX_BYTES/... for sibling logger.test.ts) now snapshot-spreads + afterAll restores; command-args.test.ts codebuff-client attach seams + router-connect-chatgpt banner/constants mocks (13 unconditional constant overrides incl CHATGPT_OAUTH_ENABLED) + context-consolidation.test.ts throwing executeSubagentSpy + run-session-job-ownership.test.ts browser-logs stub: all now capture-before-register as `{ ...(await import('spec')) }`, spread in the factory, and RE-REGISTER the original in afterAll (restore factory must ALSO spread: `mock.module(spec, () => ({ ...realSnapshot }))` — a bare `() => realSnapshot` is a full-replacement finding). message-with-agents use-terminal-layout fallback now falls through to the real hook (plan-box pattern); image-block use-theme no longer drops useThemeStore/detectSystemTheme/applyOscDetectedThemeToStore. (3) `scripts/mock-module-guard.ts` extended with a SECOND check: first-party (`./`, `@codebuff/`, `@openbuff/`) mock factories with NO `...spread` in the body are flagged (builtins node:/bun:/fs/path/os/net/http/crypto/url/util/child_process skipped; `// mock-module-guard: intentional full replacement` comment above/on the call exempts). The guard now STRIPS COMMENTS before matching — status-bar.test.tsx's doc comment mentioning `mock.module('../../hooks/use-terminal-layout')` was a phantom finding before the fix. TRAPS hit and fixed en route: `mockModules()` from `@codebuff/common/testing/mock-modules` resolves modulePath relative to common/src/testing ITSELF (caller-relative paths throw 'Cannot find module' — five files had to revert to the inline snapshot pattern); `await import('@openbuff/sdk')` resolves the ESM import condition to a stale sdk build-artifact bundle (the package's dist output, not its source) that throws 'Unterminated string literal' under bun test — the sanctioned createRequire exception (require condition + EAGER spread, never lazy reads). Docs: `docs/testing.md` gained 'Test-infra notes (bun)' (pinned-bun tsx command, CI-parity command, mock hygiene, oauth port seam). Covered by guard suite 16/16 + guard 0 repo-wide findings + oauth 12/12 + cli CI-parity 3531/0 + agent-runtime pair 32/32 + sdk job-ownership 5/5. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-03d (--isolate worker-pool reuse + oauth port race): (1) bun's `bun test --isolate` does NOT give every file its own process — files share a POOL of worker processes, so which files cohabit a registry depends on machine core count; CI's 2-core runner co-schedules files that a local run never does, and the SAME stub leak showed red in CI while the identical local CI-parity command was green on the same head (CI logs print `bun test v1.3.5 (1e86cebd)` — version drift was RULED OUT). Corollary: local full-suite green does NOT prove CI-schedule green; every registry-wide mock.module override must delegate-unless-armed BY CONSTRUCTION, not just pass locally. Sources fixed this wave (all `getSharedTreeSitterClient: () => '__stub-tree-sitter-client__'` unconditional): message-with-agents.test.tsx, code-block.test.tsx, content-with-markdown.test.tsx — now armed at module scope + disarmed in a top-level afterAll. TRAP CAUGHT BY THE GUARD: code-block.test.tsx initially delegated via its pre-existing `import * as realTreeSitterClientModule` static namespace — mock.module patches that namespace in place, so the disarm path would call the mock ITSELF; the guard flagged it and the fix snapshots via `{ ...(await import('...')) }` (the ?real query files were already safe). (2) chatgpt-oauth.test.ts 'a late redirect from a superseded flow' intermittently returned 400 instead of 200 in CI: every flow binds the SAME fixed redirect port and stopChatGptOAuthServer closes it ASYNCHRONOUSLY, so a next test's flow can lose the bind race to the stale server (old state → 400 state mismatch); the shared afterEach now stops any active flow and POLLS until the port is actually free (bounded 2s) before yielding._
- _Knowledge refresh 2026-10-03c (CI-truth wave: two more leak sources + meta-test sync): (1) `image-block.test.tsx`'s image-display mock factory had ONLY a constant stub (`calculateDisplaySize: () => ({width:40,height:12})`) — no real spread, so it dropped ALL image-display exports process-wide and pinned a constant size; image-dimensions.test.ts later in the mixed CI run got 'Expected <= 20, Received 40' and three toEqual mismatches. Fixed with the ?real capture + spread + delegate pattern (calculateDisplaySize now delegates to the real module unless mockDisplaySize is set). (2) `plan-box.test.tsx`'s tree-sitter-client mock overrode getSharedTreeSitterClient UNCONDITIONALLY — despite spreading the real module first, later files calling getSharedTreeSitterClient got '**stub-tree-sitter-client**' instead of null (tree-sitter-client.test.ts's asset-missing/cached-failure tests). Now ARMED/DELEGATING (treeSitterArmed true in beforeEach, false in afterAll). Both are the same hardening class: a registry-wide mock.factory override must delegate-unless-armed, ALWAYS. (3) scripts/**tests**/ci-workflow.test.ts's CI_FIND_COMMAND now matches the widened glob ('*.test.ts' OR '*.test.tsx'). Rule for test authors: run the CI-parity command (`cd cli && bun test --isolate $(find . -name '*.test.ts' -o -name '*.test.tsx')) BEFORE pushing to CI — isolated-file-only validation cannot see cross-file leak order. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-03b (bun-FFI guidance + tsx CI coverage): (1) ANY bun >= 1.3.14 cannot run the OpenTUI tsx render tests: 1.3.14 is Bun's Rust-rewrite release (1.3.13 is the last Zig build) with confirmed FFI/TDZ regressions — oven-sh/bun#30651 (TDZ 'Cannot access X before initialization' under bun test, module-graph) and oven-sh/bun#30717 (bun:ffi dlopen regression CONFIRMED for @opentui/core; fixed only in 1.4.x via #30720); local symptom is 'Failed to initialize OpenTUI render library: Cannot access default before initialization' from resolveRenderLib while the same node_modules works under 1.3.5/1.3.11 and in a bare non-bun-test script. Run tsx suites with `bunx --bun bun@1.3.5 test --isolate $(find . -name '*.test.tsx')` until the repo moves to bun 1.4.x (no 1.3.15 exists). (2) ci.yml test-cli now collects BOTH '*.test.ts' AND '*.test.tsx' (tsx suites were previously invisible to CI entirely). (3) test-side mock traps fixed this wave: code-block.test.tsx real-render test passes a markup-visible string sentinel for syntaxStyle (React serializes a real object prop as '[object Object]' under renderToStaticMarkup); plan-box.test.tsx now falls through to the REAL use-terminal-layout hook when mockLayout is unset AND sets 80x24 as its suite default in beforeEach (a factory fixed-80x24 fallback leaks that layout to every later file, breaking status-bar's 152-col renders). (4) reviewer advisory onBuildFast/onInsertCommand plumbing in AgentBody is NOT dead: onAgentGroup consumes both (agent-branch-wrapper.tsx ~234-235) — do not trim._
- _Knowledge refresh 2026-10-03 (followup wave): (1) `cli/src/components/blocks/agent-branch-wrapper.tsx` onSingleBlock text handler now branches on `hasMarkdown(filteredNestedContent)` — a native `<markdown>` RENDERABLE cannot nest inside a `<text>` element (TextNodeRenderable throws 'only accepts strings', the card renders as an error box, no border), so markdown content renders `ContentWithMarkdown` at box level (width 100%) while plain content keeps the `<text wrapMode word fg>` path (same D47 Stage 2 pattern as plan-box.tsx); regression-covered by agent-branch-overflow.test.tsx under CI-pinned bun (NOTE: all 36 cli .test.tsx files are INVISIBLE to CI — ci.yml test-cli globs only `*.test.ts` — so tsx render tests only run locally under the pinned bun 1.3.5/1.3.11; local bun 1.3.14 cannot init the OpenTUI FFI renderer at all: 'Cannot access default before initialization'). (2) `cli/src/hooks/__tests__/use-send-message-journal.test.ts` no longer uses mock.module AT ALL: it follows the bash-command.test.ts pattern — `import * as ns from '...'` + `spyOn(ns, 'fn').mockImplementation(...)` in beforeEach + `mock.restore()` in afterEach (bun's spyOn patches the namespace binding in place, so it intercepts even when the SUT (use-send-message.ts) uses NAMED imports — no armed/delegating stubs, no registry-wide leak, siblings unaffected by construction). This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-02d (reviewer-advisory wave): cli/src changes — `cli/src/commands/replay-command.ts` dropped the `resolveRunJournalPath` re-export (the single canonical location is `cli/src/utils/run-journal-path.ts`; nothing imported it from the replay module); `cli/src/utils/run-journal-path.ts` exports `RUN_JOURNAL_DEFAULT_RETENTION` (maxEvents 20_000 / maxBytes 512 MiB) and `openRunJournalForRun` applies it by default through `createRunJournal` (write-side ONLY — dash/replay readers never delete; batching stays opt-in because flush-per-append is the kill-9 crash-resume durability contract), bounding per-run history and the `toolResultForInput` full-history scan; the opener gained an injectable `createRunJournal` factory seam + optional `retention` override. Covered by run-journal-path 12/12 (retention default + override passthrough cases). This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-02c (staleness guard touch): the three deferred P2 sub-slices landed in cli/src — (1) P2-T7 live-run journal wiring: NEW cli/src/utils/run-journal-path.ts exports resolveRunJournalPath() + openRunJournalForRun() (fail-open opener: existence check, a reader NEVER creates the db, any open failure → warn + run WITHOUT journaling); runHeadlessCommand + use-send-message open the journal lazily at run start, thread {journalWriter, journalReader} into client.run, and close at the run's end; dash serve mode opens the journal only when the db EXISTS (absent → empty-data provider + one stderr warning; SIGINT/SIGTERM → server.close() + journal close, replacing the forever-promise), export closes in finally; `runIds()` on CreatedRunJournal orders by MIN(created_at) DESC — each run's FIRST event keys its recency, so a later append to an old run never promotes it (the dash provider probes for the optional extension). NOTE for test authors: the dash journalReader seam must be typed `NonNullable<Parameters<typeof createDashProviderFromJournal>[0]>['journalReader']`. (2) tmux-viewer parity: run-inspection docs (docs/testing.md, cli/tmux.knowledge.md, cli/knowledge.md) now point at `openbuff dash`; tmux-viewer remains the @cli-tester capture harness. Covered by run-journal-path 5/5 + the dash live-wiring suite in bash-command.test.ts. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- Cross-session task memory lives in `.openbuff/memory/task-memory.json` (gitignored local state) and is backed by an append-only event store; the Bun SQLite repository (`cli/src/services/memory-v2/bun-sqlite-memory-repository.ts`) implements append/query/verify/rebuild/health/export with schema-validated outcomes, hardened local storage (contained DB path, symlink/ownership rejection, `0700`/`0600` perms), and generic fail-closed error classification that never leaks paths. `BunSQLiteMemoryRepository.open()` accepts a strict opt-in `requireSecureOpen`: when true it fails closed with a typed non-retryable `unsupported-open` error and performs zero SQLite/filesystem mutation, because bun:sqlite opens the DB and its `-wal`/`-shm` sidecars by derived pathname only (no fd/dirfd), so a race-free open is provably impossible in pure JS — the default open is unchanged and honestly reports `openPosture: 'pathname-best-effort-unverified-open'` on the open result and in `kernelHealth`, never claiming race resistance. Projection replay is bounded by `MAX_REPLAY_EVENTS` (10,000) with existing `PAGE_SIZE` (250) batching; on truncation `replayProjections` sets the projection cursor to the last replayed sequence and returns `truncated: true` (an honest cursor, never falsely claiming the canonical tail), `rebuildProjections()` surfaces `truncated: boolean`, and the v1→v2 migrate passes `Number.MAX_SAFE_INTEGER` so migration replay stays complete.
- `evaluate_audit_coverage` tool results are recorded as `coverage.recorded` events by the Memory V2 coordinator (`sdk/src/services/memory-v2/coordinator.ts`), bound to the current workspace revision/snapshot so stale coverage is never reused across edits.
- The SQLite repository projects the latest `coverage.recorded` event per `(taskId, dimension)` into the `currentCoverage` retrieval category, filtered by exact workspace revision/snapshot freshness and optional `taskId` narrowing.
- The `query_index` tool handler (`packages/agent-runtime/src/tools/handlers/tool/query-index.ts`) records its results into `agentState.discoveryCoverage` via `recordDiscoveryResult` with a bounded (4000-char) question string; recording is wrapped in try/catch so a coverage failure can never break the tool call.
- When testing tool handlers that import a function to spy on, prefer `spyOn(namespaceImport, 'fn')` over `mock.module()` (repo convention in `docs/testing.md`/`CONTRIBUTING.md`); a relative `mock.module` specifier resolves from the test file's directory and silently misses the module the subject under test imports when the two live at different depths.
- Memory V2 authority is selected by `OPENBUFF_MEMORY_AUTHORITY` via `getMemoryAuthoritySelection` (`cli/src/utils/env.ts`); the default is `sqlite-v2-opt-in` (fail-closed — no V1 fallback), with `json-v1` as an explicit opt-out escape hatch and `shadow-v2` as an explicit shadow mode. Release N keeps `json-v1` and `shadow-v2` supported but deprecates both compatibility modes; `sqlite-v2-opt-in` is the default and replacement. Authority selection, degradation, and fallback behavior are unchanged in this release, no removal date/version is implied, and migration is not claimed complete. Follow the normative [Memory V1 removal readiness plan](../docs/memory-v1-removal-readiness.md) before any later removal decision.
- _Knowledge refresh 2026-09-16: prettier formatting pass over the cli memory-v2 services (`provider.ts`, `contained-file-io.ts`), cli utils (`codebuff-client.ts`, `env.ts`, `status-bar-chips.ts`), `memory-box.tsx`, `data/slash-commands.ts`, and their suites — line re-wraps only, no behavior change._

- _Knowledge refresh 2026-09-17: record_decision tool, memory-first skip/narrow in glob/list-directory/code-search/find-files-matching-content, indexer chunk-freshness sidecar, coordinator deterministic kinds, two-session cold-start test._

- _Knowledge refresh 2026-09-23: ask-user Esc data-loss guard (`components/ask-user/skip-guard.ts` — first Esc with in-progress drafts warns, second confirms), exit drain extracted to `hooks/helpers/exit-queue-drain.ts` (`createQueuedPromptDrainer`, partial-failure semantics unit-testable), and `utils/tool-result-normalizer.ts` error-scan restricted to the tool-result envelope so nested payload errors no longer flip successful tools to failed._

- _Knowledge refresh 2026-09-24b (staleness guard touch): M3-T3 reliability wave landed test-only changes under `src/` — the /exit drain test now mirrors the one-at-a-time `clearQueue(1)` splicing contract (plus a partial-failure persistence test), three guarded-submit busy-path tests exercise `/resume-plan` queueing via `commands/__tests__/command-args.test.ts`, and `components/__tests__/build-mode-buttons.test.tsx` restores its mockLayout in `afterAll` so the xs layout no longer bleeds into status-bar tests; this entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-01: P1 roadmap sweep landed in cli — startup-path latency (deferred OSC theme probe renderer-path-only in `index.tsx`; `services/deferred-registries.ts` with `whenRegistriesReady`/`awaitRegistriesReady` gates consumed by chat, publish-container, send-message, and agent-validation; serve/mcp/run/replay restore synchronous init; WASM byte channel published at import time in `pre-init/tree-sitter-wasm.ts`), OpenTUI 0.5.12 native `<code>` highlighting via `utils/tree-sitter-client.ts` (teardown is the module-level `destroyTreeSitterClient()` export — TreeSitterClient has no instance destroy method), `utils/capability-tiers.ts` derived from the canonical `defaultCapabilityMapV1` for the /doctor rows + status-bar chips, viewport-windowed message list (`hooks/use-viewport-window.ts` + `components/message-list-window.tsx`), and `commands/mcp-command.ts` wiring the real lease-managed Memory V2 provider into the MCP `memory_search` seam with fail-open degradation; this entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-02: repaired the P1-T3 `--attach` env-fallback contract — `parseCliArgs` used to `program.error` when `--attach` was passed without `--serve-socket`, exiting before `cli/src/index.tsx` could apply the documented `OPENBUFF_SERVE_SOCKET`/`OPENBUFF_SERVE_TOKEN` fallback (so the error's own remedy never worked: setting the env var produced the identical error). `parseCliArgs` now accepts an injected `env` option (no ambient `process.env` read; `cli/src/index.tsx` passes `getCliEnv()`) and only fails the `--attach` completeness check when BOTH `--serve-socket` and `OPENBUFF_SERVE_SOCKET` are absent (empty strings count as absent); the fallback values are still applied in `index.tsx` (`attach.socketPath ?? OPENBUFF_SERVE_SOCKET`, `attach.token ?? OPENBUFF_SERVE_TOKEN`) before `setAttachTarget`. Covered by the env-fallback cases in `cli/src/__tests__/cli-args.test.ts`. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-02b (staleness guard touch): the P2-T7 `openbuff dash` subcommand landed in cli/src — `cli/src/cli-args.ts` parses `dash` (`--port <n>` default 0 = random free port, `--token <t>`, `--export <dir>` static-HTML mode mutually exclusive with serving, `--no-open`) into `ParsedArgs.dash` (leading-token + separate commander Command, same pattern as run/replay/serve), and `cli/src/index.tsx` dispatches it BEFORE the renderer via NEW `cli/src/commands/dash-command.ts` (`runDashCommand` with injectable writeStdout/writeStderr seams; token precedence `--token` > `OPENBUFF_DASH_TOKEN` via the sanctioned `getCliEnv()` seam > a generated 256-bit CSPRNG token printed to STDERR — stdout carries only the dashboard URL in serve mode or the exported file paths in export mode, exit 0). The SDK surface (`@openbuff/sdk` `startDashServer`/`exportDashStatic`/`createDashProviderFromJournal`) binds 127.0.0.1 only with constant-time bearer/query token auth and a data-inlined offline HTML export (every `<` escaped to `\u003c` so a hostile payload cannot break the script tag; the token is NEVER embedded). Documented follow-up wired in dash-command.ts: threading a LIVE run's journal reader into the provider (it serves empty run data until then). NOTE for test authors: `RunDashDeps.journalReader` must be typed `NonNullable<Parameters<typeof createDashProviderFromJournal>[0]>['journalReader']` — the SDK param has a default so bare `Parameters<...>[0]` includes `undefined`. Covered by the dash parse cases in cli-args.test.ts (72/72) and sdk dash-server 15/15. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28 (staleness guard touch): the `openbuff serve` ACP-bridge CLI landed under `src/` — `cli/src/cli-args.ts` parses a `serve` subcommand (`--stdio` default, `--socket <path>`, `--socket-token <token>`, `--agent <id>`) into `ParsedArgs.serve`, and `cli/src/index.tsx` dispatches serve mode via `cli/src/serve-command.ts` (`runAcpServeCommand`) BEFORE the OpenTUI renderer — building a journal-backed `AcpSessionData` + real `OpenbuffClient` and calling the SDK `runServe` (stdio or unix socket, with the selected `agentId`); stdout is the ACP protocol wire so all human/connection/token output goes to stderr, and the socket token is a 256-bit CSPRNG value generated when `--socket-token` is omitted. Client-advertised MCP servers from an ACP session are converted + marked `client`-origin and attached to the run via the SDK `mcpServers` run option (identity-preserving so the origin marks survive). The subcommand is detected by an explicit leading `serve` token and parsed by a SEPARATE commander `Command` so a positional prompt like `hello` is never mistaken for a command; `--socket` requires a path (errors otherwise, never silently degrading to stdio). This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28e (staleness guard touch): the P1-T2 serve-trust + credentialEnv wave landed cli/src changes — `cli/src/cli-args.ts` adds the serve-level `--trust-project-agents` flag (default false on both transport variants, kept out of the top-level result); `cli/src/index.tsx` resolves the effective serve trust (the serve flag OR the trusted-roots allowlist via `isTrustedProjectRoot(fs.realpathSync(projectRoot), ...)`, fail-closed try/catch) for serve runs only and threads it into `initializeAgentRegistry`/`initializeSkillRegistry`/`runAcpServeCommand`; `cli/src/serve-command.ts` reports the effective trust decision on a stderr banner naming the ACTUAL resolved allowlist path and hands `credentialEnv: getSystemProcessEnv()` to `runServe` for both transports so the SDK collects the configured credential VALUES for the streaming holdback; and new `cli/src/utils/trusted-roots.ts` resolves the allowlist path through the CLI config-dir precedence (OPENBUFF_CONFIG_DIR → win32 APPDATA → XDG_CONFIG_HOME → ~/.config/openbuff) and fails closed (POSIX owner-only 0600 gate, win32 skip). This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28b (staleness guard touch): D47 Stage 5 packaging landed in `cli/scripts/build-binary.ts` — `resolveTargetOpentuiLibc(targetPlatform, env)` mirrors the @opentui/core 0.5.x runtime resolver (only Linux consults `OPENTUI_LIBC`; unset/empty → glibc default, `glibc`/`musl` pass through, anything else fails at build time with the runtime's verbatim error), `ensureOpenTuiNativeBundle` appends the `-musl` suffix from the resolved libc so musl-targeted builds fetch/verify/install `@opentui/core-linux-<arch>-musl`, main() pins `OPENTUI_LIBC` in the compile subprocess env for explicit Linux variants, and an opt-in `--smoke-built-binary` flag runs the built binary with `--smoke-opentui` (60s timeout, asserts the `opentui smoke ok` marker) as the standalone-binary acceptance gate; `main()` is guarded by `import.meta.main` so `cli/src/__tests__/build-binary-libc.test.ts` can unit-test the pure helpers. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28c (staleness guard touch): the four-stream roadmap commit landed cli/src changes — `cli/src/components/blocks/code-block.tsx` (NEW: standalone code rendering via OpenTUI 0.5's native `<code>` renderable with `createCodeSyntaxStyle` from `cli/src/utils/opentui-syntax-style.ts` (MarkdownPalette → tree-sitter capture-group SyntaxStyle, verified against the installed 0.5.12 `Code.d.ts`/highlights.scm), `resolveCodeFiletype` for unknown-language fallback, and fail-closed degrade-to-plain-text on native setup throws; covered by `cli/src/components/blocks/__tests__/code-block.test.tsx`). Markdown/diff/image rendering were already native after D47 Stages 2–4. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28f (staleness guard touch): P1-T4 landed the `openbuff mcp` CLI subcommand — `cli/src/cli-args.ts` parses an explicit leading `mcp` token into `ParsedArgs.mcp` via a SEPARATE commander `Command` (`.allowExcessArguments(true).allowUnknownOption(true)` so an MCP host config's future flags never break the host), `cli/src/index.tsx` dispatches it BEFORE the renderer via `cli/src/commands/mcp-command.ts` (`runMcpCommand`, stdout reserved for the MCP wire, banner to stderr), and the SDK gained `sdk/src/mcp/server.ts` (a read-only MCP server over stdio exposing `query_index`/`code_search`/`read_files`/`file_outline`/`codebase_structure`, all delegating to the canonical in-process surfaces with per-tool input validation and fail-closed unknown-tool errors; receipt-backed edits and memory search stay opt-in/OFF). The `tools/call` handler registers a zod-4-native request schema (`CALL_TOOL_REQUEST_SCHEMA_V4`) because the MCP SDK's bundled zod-v3 one-arg `z.record(z.unknown())` crashes under this workspace's hoisted zod 4.2.1 (`def.valueType._zod`); the wire shape is identical. Also in this wave: SEC-4 rejects an explicitly-empty `--socket-token` (an auth bypass), `sdk/src/serve/outbound.ts` `sanitizeOutboundStream.close` flushes the streaming TextDecoder tail before closing, and `sdk/src/serve/event-bridge.ts` adds `.npmrc`/`.pypirc` to the sensitive-path set. Covered by `sdk/src/__tests__/mcp-server.test.ts` (6/6 roundtrip tests over a real Client+Server InMemoryTransport pair) and the mcp parse suite in `cli/src/__tests__/cli-args.test.ts`. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28g (staleness guard touch): P1-T5 headless/CI + the opt-in `openbuff mcp --mutations` flag landed — `cli/src/cli-args.ts` gains a `run` subcommand (leading-token + separate commander Command, `<prompt...>` required, `--json`/`--agent <id>`) into `ParsedArgs.run` and a `--mutations` option on the `mcp` subcommand into `ParsedArgs.mcp`; new `cli/src/commands/run-command.ts` `runHeadlessCommand` runs the agent non-interactively via the in-process client (`getCodebuffClient`), writing one ndjson `PrintModeEvent` per line on stdout in `--json` mode (text-only stream otherwise) and returning a 0/1 exit code (set via `process.exitCode` before the renderer is created, so the event loop drains the stream); `cli/src/index.tsx` dispatches it BEFORE the renderer. `sdk/src/mcp/server.ts` gains the opt-in `apply_edits` tool (registered only when `mutations: true`, full-file writes via a lazily-memoized `WorkspaceMutationBroker`, the tools/list + dispatch kept consistent from one registry so it's never listed-but-unhandled; the broker's state dir lives under the harness state dir, not the project root, because the broker rejects an in-workspace state dir). `cli/src/commands/mcp-command.ts` forwards the parsed `mutations` flag into `runMcp` and its banner now reports `read+write (apply_edits armed)` vs `read-only`. Covered by `cli/src/__tests__/run-command.test.ts` (5 hermetic tests), the run/mcp parse suites in `cli/src/__tests__/cli-args.test.ts`, and the mutations on/off roundtrips in `sdk/src/__tests__/mcp-server.test.ts`. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28s (staleness guard touch): P2-T4 bisect-by-turn landed — `cli/src/utils/turn-snapshots.ts` gains `bisectTurnsPure` (pure binary search: index 0 = OLDEST probe first, a failing oldest is reported as `baselineFailed` instead of a bogus first-failing-turn; each index probed at most once, ≤ 1+ceil(log2(n)) probes) and `runTurnBisection` (lists snapshots, needs ≥ 3 to localize, materializes each probed snapshot with the SAME private checkoutSnapshotTree mechanics as /restore so HEAD/real-index/untracked are never touched, runs the test command once per probe — default `bun test`, argv-array only via a quote-aware splitter, NO shell, 10-min bound per probe, non-zero exit/timeout = suite failed — and ALWAYS restores the newest snapshot's tree when the run ends; `keepBestState: true` opt-in additionally leaves the tree at the last passing snapshot). `cancelTurnBisection()` sets a module flag checked before/after each probe; `/bisect-turn` in `command-registry.ts` (busy-checked like /undo-turn; bare = bisect `bun test`, `--keep-best` anywhere in the args opts into keepBestState and is stripped from the test command (the parse tests in bash-command.test.ts pin `runTurnBisection` receiving `{command, keepBestState}`), `list` = numbered newest-first snapshot list, `stop` = cancel, anything else = custom test command) reports found (failing label + sha short + last-passing bestSha + `/restore <sha>` hint, or `--keep-best` keeps the tree)/inconclusive (baseline-fails vs no-failure-reproduced)/no-snapshots/too-few-snapshots/cancelled/unavailable/error one-liners; slash-menu entry + registration assertions in `slash-commands(.test).ts`. Hermetic temp-repo tests cover the pure core, found/keepBestState/inconclusive/too-few/no-snapshots/cancelled+flag-reset. Validation: cli typecheck 0; turn-snapshots+slash-commands+bash-command suites 113/113. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28r (staleness guard touch): followup wave landed cli/src changes — (1) the remaining five MEDIUM-risk mock.module test files (router-connect-chatgpt, plan-box, message-with-agents, content-with-markdown, image-block) hardened with the spread-real-exports pattern (createRequire or query-bust '?real' dynamic import captured before mock.module, real exports first, overrides after — TS query-suffixed specifiers need `as string` + `as unknown as typeof import(...)` casts). (2) P2-T4 slice 2: `cli/src/commands/router.ts` runBashCommand fires `void turnSnapshots.createTurnSnapshot({ label: 'shell' })` fire-and-forget at the single ghost/direct dispatch choke point (pre-command tracked-tree capture; read-only /diff and /status git commands naturally no-op via the 'skipped' unchanged-tree dedup; no async completion seam so the after-state rides the next turn's snapshot); bisect-by-turn stays unimplemented (documented in the module docstring). KEY LESSON: bun's mock.module registrations survive their own file's suite even with an afterAll mock.module re-registration of the real module — bun's multi-file hook ordering does not guarantee the afterAll runs before a sibling file's tests (probe-verified: bash-command.test.ts's createTurnSnapshot override still poisoned turn-snapshots.test.ts 9/9 in a shared-process batch). The durable fix is to NOT mock.module the seam at all: `router.ts` calls through the module NAMESPACE (`import * as turnSnapshots` + `turnSnapshots.createTurnSnapshot(...)`) so `bash-command.test.ts` spies with `spyOn(turnSnapshots, 'createTurnSnapshot').mockImplementation(...)` + `afterEach(mock.restore)` — fully hermetic, zero registry-wide state. Note bun:test's Spy has `mockImplementation`, NOT `mockResolvedValue`, and `spyOn` must be IMPORTED from 'bun:test' (it is not a global). Validation: cli typecheck 0; the 9-file shared-process batch 0 fail (was 9); full CI-parity `bun run test` 0 fail/3457. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28q (staleness guard touch): four-item wave landed — (1) PLAN.md stale boxes marked done with DONE-notes (P1-T3 attach/detach, P1-T5 headless, P1-T7 OS integration, P2-T3 replay — all landed and gate-validated this session). (2) mock.module leak audit (all 15 sites classified; fix pattern = createRequire/import capture before mock.module + spread real exports, override only seams): hardened chatgpt-oauth.test.ts (@openbuff/sdk stub dropped dozens of exports; codebuff-client.test.ts imports ProjectIdSchema in the same process = exact incident shape), context-consolidation.test.ts (spawn-agent-utils stub dropped ~40 exports; 8+ sibling suites import it), run-session-job-ownership.test.ts (browser-logs stub), run-journal-wiring.test.ts (main-prompt stub); tree-sitter-client.test.ts fs/node:fs mocks verified already-spread + commented. (3) P2-T4 turn snapshots v1 first slice: NEW cli/src/utils/turn-snapshots.ts (createTurnSnapshot/listTurnSnapshots/undoLastTurn/restoreToTurn over git plumbing ONLY — private GIT_INDEX_FILE temp index, write-tree, commit-tree onto refs/openbuff/turns, never touching HEAD/real-index/untracked; structured never-reject outcomes; injectable git runner; explicit -c user identity for CI) wired: fire-and-forget snapshot on successful turn in send-message.ts handleRunCompletion, /undo-turn + /restore <sha|index> commands (busy-checked, fail-closed appendLocalMessage like /detach), slash-menu entries; hermetic temp-repo tests (index/HEAD untouched asserts, untracked-file survival). (4) cli OpenTUI flake ROOT-CAUSED + FIXED: build-mode-buttons.test.tsx's registry-wide use-terminal-layout mock (useTerminalLayout: () => mockLayout) survived its suite (bun cannot unregister mock.module; afterAll reset to 80x24 still wrong for 152-wide status-bar renders) — fixed at SOURCE: mock factory now spreads the real module captured via a query-busting import ('...?real' — probe-verified that require() returns a previously-leaked mock while the query import returns the genuine 7-key module) with useTerminalLayout falling through to the real hook when mockLayout is undefined, afterAll resets to undefined; status-bar.test.tsx additionally carries a defensive re-registration (WIDTH_MD_BREAKPOINT sentinel — computeTerminalLayout is a false-positive sentinel since the mock exports it too). Validation: build-mode+status-bar pair 0 fail (was 2), full dev-mode suite 1 fail → the ONLY failure ('expanded agent card keeps an intact border under vertical pressure') is STASH-PROVEN pre-existing at clean HEAD, fails in isolation too, and `bun run test` (production-gated, CI parity) is 0 fail/3455 — dev/prod React act mismatch, not a leak. cli/sdk/agent-runtime typechecks 0; turn-snapshots+slash-commands 52/52; sdk run-session-journal suites 8/8; context-consolidation 23/23. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._
- _Knowledge refresh 2026-09-28o (staleness guard touch): REGRESSION FIX for the 2026-09-28m .scm hardening (CI run 36852146800 failed test-packages/indexer, test-packages/agent-runtime, test-cli, test-sdk at 1dde21b9f; bisect-verified: at 7895cefc3 the code-map full suite passed 155/155 and agent-runtime AST suites 19/19, at HEAD they failed — the 2026-09-28n entry's "stash-proven pre-existing" claim for the 50 code-map failures was WRONG: the stash reverted only the bunfigs, not the already-committed a62135c5d hardening). Root cause chain: (1) packages/code-map/src/utils.ts getDirnameDynamically() (`new Function('return __dirname')`) returns undefined under Bun — a `new Function` body can see neither `__dirname` nor `import.meta` there (both probed); (2) resolveQueryPath fell back to `<cwd>/tree-sitter-queries/` which exists nowhere (real dir is packages/code-map/src/tree-sitter-queries/), so every readFileSync threw into the fail-open getLanguageConfig catch → `available:false` from EVERY cwd; (3) createLanguageConfig also MUTATED the shared languageTable singleton (`cfg.queryPathOrContent = absolute path`), making the table-consistency test order-dependent (it joins the name onto the queries dir). Fix: getDirnameDynamically() gained a guarded `require.resolve('@codebuff/code-map')` fallback (works under bun in the hoisted workspace, probed) returning the dirname; resolveQueryPath gained a `<moduleDir>/src/tree-sitter-queries/` candidate for npm/dist layouts; createLanguageConfig resolves LOCALLY without mutating the table. Validated: code-map full suite 157/157 (was 50 fail), agent-runtime AST suites 106/106, sdk initial-session-state 18/18, cli command-args 64/64, typechecks 0; detectSyntaxErrorViaTreeSitter returns available:true from repo root AND agent-runtime cwd. Covered by the new pinning tests in languages.test.ts (getDirnameDynamically returns an existing dir; getLanguageConfig('.ts') is defined). This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28n (staleness guard touch): preloads pruned after the .scm hardening — the setup-scm-loader preload entries were REMOVED from all four bunfigs (root, sdk, packages/agent-runtime, cli); each keeps its remaining preloads (setup-env) and carries a comment that the .scm text-loader plugin is no longer required because tree-sitter queries load via fs at query-load time, and to reintroduce it ONLY if a .scm module import ever returns (test/setup-scm-loader.ts itself is kept on disk as a guard). cli/bunfig.toml stays package-locally for the hoisted [install] settings. Validated package-locally WITHOUT any .scm preload: cli command-args+attach-session 77/77, agent-runtime run-journal 54/54, sdk mcp-server 9/9, root-cwd cli run 64/64; the code-map FULL suite's 50 wasm-coverage failures are stash-proven pre-existing on clean HEAD (environment wasm-loading issue, unrelated — the languages suites themselves pass 47/47). This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28m (staleness guard touch): PERMANENT hardening of the tree-sitter query loading — packages/code-map/src/languages.ts removed all 14 static .scm imports (the import-time coupling that caused the intermittent test-collection crash when a package-local bunfig preload failed to resolve); the language table now carries bare query FILENAMES, and createLanguageConfig resolves the filename to an absolute path at query-load time (module-dir strategy mirroring resolveWasmPath) and reads it with fs.readFileSync — the existing isAbsolute/readFileSync branch consumes it unchanged, so the npm/node_modules scenario still works and the fail-open getLanguageConfig catch semantics are preserved. The .scm preload plugins stay in place as belt-and-braces but are no longer REQUIRED: proven by running the cli command-args suite with a temp bunfig that has NO scm-loader preload at all — 64/64 pass (previously failed 6/6 with the same config). Covered by the adapted languages.test.ts (47/47 with languages-m7) and 3/3 green cli command-args runs from the cli cwd. This entry keeps cli/knowledge.md newer than src/ for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28k (staleness guard touch): two waves landed — (1) detach-on-exit: new `detachOnExit(deps?)` in `cli/src/utils/attach-session.ts` (delegates to detachSession, never rejects, silent — no user-visible messages), the `/exit` handler in `cli/src/commands/command-registry.ts` in ATTACH mode kicks off `detachOnExit()` and SKIPS `abortControllerRef.current?.abort()` (the abort was what cancelled the attached remote run via the ACP connection); the detach promise is awaited BOUNDED (1s `withTimeout` + `Promise.all`) inside the extended `exitWithAnalyticsFlush(signal, beforeExit?)` exit chain so `process.exit(0)` can never race it; `exitCli()` in `cli/src/hooks/use-exit-handler.ts` does the same inside the idempotent `exiting` guard (double Ctrl-C cannot double-detach); non-attach behavior unchanged. Covered by the new attach-mode exit tests in `command-args.test.ts` (mock.module on codebuff-client) and the `detachOnExit` block in `attach-session.test.ts`. (2) Fixed the pre-existing tree-sitter .scm test-collection crash (root-caused this session): `packages/code-map/src/languages.ts:16-29` statically imports 14 .scm query files, kept text-only by the `test/setup-scm-loader.ts` Bun plugin registered in the ROOT `bunfig.toml` `[test] preload` — but bun resolves preload paths CWD-relative, so running `bun test` from `cli/` (no cli/bunfig.toml existed) pointed preload at a path under cli/test that does not exist, the plugin never registered, bun parsed the .scm as JS (the `Expected ")" but found "name"` cascade / intermittent SIGILL exit 132). Fix: NEW `cli/bunfig.toml` preloading `../test/setup-scm-loader.ts`, mirroring `sdk/bunfig.toml` and `packages/agent-runtime/bunfig.toml` (the other two packages with package-local preloads); deeper packages (code-map/indexer/internal) walk up to the root bunfig and were probe-verified fine. command-args.test.ts now passes 3/3 runs (64/64) from cli cwd. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28j (staleness guard touch): followup wave landed — (1) P1-T7 wired: `cli/src/utils/terminal-title.ts` exports the previously module-private `writeToTty`, `cli/src/utils/create-run-config.ts` fires `notifyTerminal({ body: 'Approval needed: …' })` at the top of the `requestApproval` callback (before the await), and `cli/src/hooks/helpers/send-message.ts` fires `notifyTerminal({ body: 'Turn complete' })` in handleRunCompletion's success branch only (not on error/abort); (2) P1-T3 bounded slice: new `cli/src/utils/attach-session.ts` (module-level lastDetachedSessionId + `detachSession`/`attachSession` returning structured outcomes against `client.backend`'s optional `detach`/`attach`, between-turns only, fail-closed), `/detach` + `/attach` defineCommand handlers in `cli/src/commands/command-registry.ts` (fire-and-forget, message via appendLocalMessage), and slash-commands menu entries in `cli/src/data/slash-commands.ts` (the `attach` command carries the `attach` alias; `/image` keeps only `img`); (3) sdk test fix: `sdk/src/__tests__/serve-socket.test.ts` e2e prompt-turn asserts the JOINED chunk stream instead of `chunks.length >= 2` — the §12.8 OutboundHoldback legitimately coalesces short back-to-back texts into one flushed window (this was the test-sdk CI failure on 0e5cb8ed9, reproducing locally 3/3; suite now green 3/3). Covered by attach-session/command-args/slash-commands/terminal-notify suites and the sdk serve-socket suite. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28i (staleness guard touch): the CI-fix + P2-T3 + P1-T7 wave landed cli/src changes — (1) CI fix: `sdk/tsconfig.build.json` gained the missing `@codebuff/indexer`/`@codebuff/indexer/*` paths (the MCP commit's `import type { IndexManager } from '@codebuff/indexer'` pulled the indexer source into the SDK's declaration graph and every CI `test-*` job failed on `bun run build` with TS2307), and `sdk/src/mcp/server.ts` now returns the STRUCTURAL `McpServer` interface (connect/close only, `transport: unknown`) instead of the concrete MCP SDK `Server`, whose bundled .d.ts references zod-v3-only symbols (`objectOutputType`) that don't exist under the hoisted zod 4.2.1 — `sdk/scripts/build.ts` declaration bundling is green again (`cd sdk && bun run build` exit 0); (2) P2-T3: new `cli/src/commands/replay-command.ts` `runReplayCommand` + the `replay` subcommand in `cli/src/cli-args.ts` (`<runId>` required, `--from-step <n>`, `--model <id>`, `--json` ndjson-on-stdout, 0/1 exit codes) dispatched BEFORE the renderer in `cli/src/index.tsx`, driving the P2-T2 journal reader deterministically (toolResultForInput short-circuit respected — completed side-effecting tools are never re-executed); (3) P1-T7: new `cli/src/utils/terminal-notify.ts` (pure OSC 9/777 sequence builders + TERM_PROGRAM/TERM capability gate + injected-write `notifyTerminal` — unwired, TTY-targeting rides a later pass), `cli/src/utils/clipboard.ts` `tryCopyViaPlatformTool` tries `wl-copy` FIRST on Wayland (WAYLAND_DISPLAY or XDG_SESSION_TYPE=wayland) before xclip/xsel, and `cli/src/utils/terminal-images.ts` gains the pure `parseDa1ImageCapability` DA1 response parser (existing synchronous detection unchanged). Covered by the replay parse+command suites, `terminal-notify.test.ts`, `terminal-images.test.ts`, and the wl-copy branch tests in `clipboard.test.ts`. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-28h (staleness guard touch): P1-T3 protocol client binding + TUI attach flag landed — `cli/src/cli-args.ts` adds top-level `--attach` / `--serve-socket <path>` / `--serve-token <token>` (the parser stays pure; `--attach` with no socket path errors, and attach never poisons the top-level prompt/serve/mcp/run fields), `cli/src/index.tsx` resolves the `OPENBUFF_SERVE_SOCKET`/`OPENBUFF_SERVE_TOKEN` env fallback via `setAttachTarget` BEFORE any client is created, and `cli/src/utils/codebuff-client.ts` builds a `ManagedOpenbuffClient` over the SDK `AcpRemoteBackend` (unix-socket ACP against a running `openbuff serve`) when an attach target is set, closing the backend on client retire; `cli/src/types/env.ts` + `cli/src/utils/env.ts` add the two env vars. SDK side: new `sdk/src/client/backend.ts` (`ClientBackend` seam + `InProcessBackend` + `resolveClientBackend`, byte-identical default), new `sdk/src/client/acp-client.ts` (`AcpRemoteBackend` over `ClientSideConnection` with detach/attach/close — close destroys the owned socket transport before awaiting `connection.closed` so teardown can never deadlock), `sdk/src/client.ts` exposes a `backend` getter and dispatches `run()` through the resolved backend, and `sdk/src/run.ts` gains additive-optional `backend`/`journalWriter`/`journalReader` options threaded into `getAgentRuntimeImpl` (conditional spreads keep un-journaled runs field-free). Covered by `sdk/src/__tests__/acp-client.test.ts` (in-memory + real SEC-4 socket roundtrips) and the attach parse suite in `cli/src/__tests__/cli-args.test.ts`. This entry keeps `cli/knowledge.md` newer than `src/` for the pre-push memory-drift guard._

## Slash Commands and Plan Mode

- Durable planning is entered through `mode:plan`; the standalone `/plan` command is intentionally absent from `COMMAND_REGISTRY` and `SLASH_COMMANDS` so there is one plan-entry path.
- Keep the durable-plan quartet registered: `/resume-plan` (`rp`), `/update-plan` (`up`), `/plan-status` (`ps`), and `/lessons` (`lesson`). These commands operate on `.agents/sessions/<slug>/` artifacts and fall back to the plan-session picker when no target is provided.
- `/plans` (`plan-ls`) lists the artifact-bearing sessions returned by `listPlanSessions()` and never prompts the agent, while `/plan-use` (`plan-active`, `use-plan`) writes the `ACTIVE_SESSION` pointer file under `.agents/` and only accepts a bare slug or `.agents/sessions/<slug>` — the resolved directory must be exactly one segment under `.agents/sessions/` because the pointer stores bare slugs, so nested paths, non-session paths, missing directories, and artifact-less directories are all rejected before any write. Both share `formatPlanSessionListRow` / `PLAN_SESSIONS_DIR_PREFIX` from `cli/src/commands/plan-artifacts.ts` so the rendered box and the text report cannot drift.
- `/memory` (alias `/mem`, `cli/src/commands/memory-command.ts`, registered in `command-registry.ts` and listed in `data/slash-commands.ts`) inspects the persisted cross-session task memory for the current project (`.openbuff/memory/task-memory.json`). `/memory status` (the default) reports the record's revision and age, its goal and per-list counts, and how much of its evidence still verifies against disk, listing up to five stale paths; `/memory prune` drops evidence that no longer verifies. Both subcommands are move-aware via `collectWorkspaceMoves` + `WorkspaceJournalService` so a renamed file's evidence rebinds rather than being reported stale and deleted. `/memory audit-migration` is dedicated and read-only: before acquiring V2 it calls `inspectPersistedTaskMemoryV1`, blocks absent/invalid/unreadable states with bounded distinct reports, and passes the exact checksum-verified memory to the SDK audit without a second read. An `exact` audit reconstructs and compares every deterministic source-derived task/observation header and payload plus marker metadata; it is lossless only when `omittedFields === 0`, `(truncatedFields ?? 0) === 0`, and `warnings.length === 0`. The legacy loader still collapses non-valid inspection states to `undefined` for compatibility. `not-migrated` means removal is not ready and is not a product defect; all outcomes are rendered distinctly with bounded reason text. The audit's exactness check is order-insensitive (canonicalized before comparison) because the SQLite backend persists payloads via key-sorted `stableJson` and re-parses them on export; this is covered end-to-end by `cli/src/services/memory-v2/__tests__/memory-v1-migration-sqlite-roundtrip.test.ts`.
- Slash-command descriptions should stay model-agnostic under BYOK/local mode. Use wording such as "configured reviewer" rather than naming hosted models.

## Test Conventions

- The shared mounted send/queue fixture supplies a `base2-plan` definition with `programmaticConfig.planOnly: true`. Queued Plan turns use real admission, so an empty definition roster refuses them before the SDK stub and can leave tests waiting for an unreachable run.
- OpenTUI reconciler tests (e.g. `status-bar.test.tsx`) must wrap `testRender` and `renderOnce` calls in an explicit `act()` using the dev/prod-safe shim defined at module scope in the test file. `@opentui/react/test-utils` resolves production React whose built-in `act` is a throwing stub, so the renderer's internal act-wrapping silently no-ops under load. Set `globalThis.IS_REACT_ACT_ENVIRONMENT = true` at module scope before the first render.
- Timing-sensitive tests must tolerate early timer fire: assert fallback behavior with a lower-bound margin (e.g. `>= 90` for a 100ms timeout) rather than an exact bound — CI runners fire timers a few ms early under load, which broke the prod release gate at 99 vs 100.

## Import Guidelines

**Never use dynamic `await import()` calls.** Always use static imports at the top of the file.

```typescript
// ❌ WRONG: Dynamic import
const { someFunction } = await import('./some-module')

// ✅ CORRECT: Static import at top of file
import { someFunction } from './some-module'
```

Dynamic imports make code harder to analyze, break tree-shaking, and can hide circular dependency issues. If you need conditional loading, reconsider the architecture instead.

**Exceptions** (where dynamic imports are acceptable):

- **WASM modules**: Heavy WASM binaries that need lazy loading (e.g., QuickJS)
- **Test utilities**: Mock module helpers that intentionally use dynamic imports

## Test Naming Conventions

**IMPORTANT**: Follow these naming patterns for automatic dependency detection:

- **Unit tests:** `*.test.ts` (e.g., `cli-args.test.ts`)
- **E2E tests:** `e2e-*.test.ts` (e.g., `e2e-cli.test.ts`)
- **Integration tests:** `integration-*.test.ts` (e.g., `integration-tmux.test.ts`)

**Why?** The `.bin/bun` wrapper detects files matching `*integration*.test.ts` or `*e2e*.test.ts` patterns and automatically checks for tmux availability. If tmux is missing, it shows installation instructions but lets tests continue (they skip gracefully).

**Benefits:**

- Project-wide convention (not CLI-specific)
- No hardcoded directory paths
- Automatic dependency validation
- Clear test categorization

## Testing CLI Changes with tmux

Use tmux to test CLI behavior in a controlled, scriptable way. This is especially useful for testing UI updates, authentication flows, and time-dependent behavior.

### Recommended: Use Helper Scripts

**Use the helper scripts in `scripts/tmux/`** for reliable CLI testing:

```bash
# Start a test session
SESSION=$(./scripts/tmux/tmux-cli.sh start)

# Send commands and capture output
./scripts/tmux/tmux-cli.sh send "$SESSION" "/help"
./scripts/tmux/tmux-cli.sh capture "$SESSION" --wait 2 --label "after-help"

# View session data
bun scripts/tmux/tmux-viewer/index.tsx "$SESSION" --json

# Clean up
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

Note: tmux-viewer is the @cli-tester capture-harness viewer only; the user-facing viewer for an agent RUN's journaled steps is `openbuff dash` (P2-T7 live journal wiring).

Session logs are saved to `debug/tmux-sessions/{session}/` in YAML format for easy debugging.

See `scripts/tmux/README.md` for full documentation or `cli/tmux.knowledge.md` for low-level details.

### Manual Pattern (Legacy)

```bash
tmux new-session -d -s test-session 'cd /path/to/openbuff && bun --cwd=cli run dev 2>&1' && \
  sleep 2 && \
  echo '---AFTER 2 SECONDS---' && \
  tmux capture-pane -t test-session -p && \
  sleep 3 && \
  echo '---AFTER 5 SECONDS---' && \
  tmux capture-pane -t test-session -p && \
  tmux kill-session -t test-session 2>/dev/null
```

### How It Works

1. **`tmux new-session -d -s test-session '...'`** - Creates a detached tmux session running the CLI
2. **`sleep N`** - Waits for N seconds to let the CLI initialize or update
3. **`tmux capture-pane -t test-session -p`** - Captures and prints the current terminal output
4. **`tmux kill-session -t test-session`** - Cleans up the session when done

### Use Cases

- **Authentication flows**: Capture login screen states at different intervals
- **Loading states**: Verify shimmer text, spinners, and status indicators
- **Auto-refresh behavior**: Test components that update over time
- **Error states**: Capture how errors appear in the TUI
- **Layout changes**: Verify responsive behavior based on terminal dimensions

### Tips

- Use unique session names (e.g., `login-url-test`, `auth-check-test`) to run multiple tests in parallel
- Redirect stderr with `2>&1` to capture all output including errors
- Add `2>/dev/null` to `tmux kill-session` to suppress errors if session doesn't exist
- Adjust sleep timings based on what you're testing (auth checks, network requests, etc.)

### Sending Input to the CLI via tmux

**See [`tmux.knowledge.md`](./tmux.knowledge.md) for comprehensive tmux documentation.**

**Key point:** Standard `tmux send-keys` does NOT work - you must use bracketed paste mode:

```bash
# ❌ Broken: tmux send-keys -t session "hello"
# ✅ Works:  tmux send-keys -t session $'\e[200~hello\e[201~'
```

## Migration from Custom OpenTUI Fork

**October 2024**: Migrated from custom `CodebuffAI/opentui#codebuff/custom` fork to official `@opentui/react@^0.1.27` and `@opentui/core@^0.1.27` packages. Updated to `^0.1.28` in February 2025.

**Lost Features from Custom Fork:**

- `usePaste` hook - Direct paste event handling is no longer available. Terminal paste (Ctrl+V/Cmd+V) now appears as regular key input events.

**Impact:**

- Paste functionality still works through the terminal's native paste mechanism, but we can no longer intercept paste events separately from typing.
- If custom paste handling is needed in the future, it must be reimplemented using `useKeyboard` hook or by checking the official OpenTUI for updates.

## OpenTUI Flex Layouts

### Multi-Column / Masonry Layouts

For columns that share space equally within a container, use the **flex trio pattern**:

```tsx
<box style={{ flexDirection: 'row', width: '100%' }}>
  {columns.map((col, idx) => (
    <box
      key={idx}
      style={{
        flexDirection: 'column',
        flexGrow: 1, // Take equal share of space
        flexShrink: 1, // Allow shrinking
        flexBasis: 0, // Start from 0 and grow (not from content size)
        minWidth: 0, // Critical! Allows shrinking below content width
      }}
    >
      {/* Column content */}
    </box>
  ))}
</box>
```

**Why not explicit width?** Using `width: someNumber` for columns causes OpenTUI to overflow beyond container boundaries. The flex trio pattern respects the parent container's width constraints.

**Key points:**

- `minWidth: 0` is essential - without it, content won't shrink below its natural width
- Use `width: '100%'` (string) for parent containers, not numeric values
- `alignItems: 'flex-start'` prevents children from stretching to fill row height

### Resize Transitions: Unified DOM Structure

**Problem**: When terminal resizes cause column count changes (e.g., 2→1 columns), content can disappear if the component renders different DOM structures for different column counts.

**Root cause**: When transitioning from multi-column to single-column:

1. The multi-column flex structure renders with shrinking width
2. Flex columns with `minWidth: 0` collapse to zero width
3. Content disappears before React can re-render with the new single-column structure

**Solution**: Use a **unified DOM structure** for all column counts + defensive `minWidth`:

```tsx
// ✅ CORRECT: Same structure for 1, 2, 3, or N columns
const isMultiColumn = columns > 1

<box style={{ flexDirection: 'row', gap: isMultiColumn ? 1 : 0, width: '100%' }}>
  {columnGroups.map((columnItems, idx) => (
    <box
      key={idx}
      style={{
        flexDirection: 'column',
        flexGrow: 1,
        flexShrink: 1,
        flexBasis: 0,
        minWidth: MIN_COLUMN_WIDTH,  // Use constant, NOT 0!
      }}
    >
      {/* Column content */}
    </box>
  ))}
</box>
```

**Why this works:**

1. **Unified structure** = React doesn't need to reconcile different DOM trees during transitions
2. **`minWidth: MIN_COLUMN_WIDTH`** = columns can't collapse to zero during the brief resize window
3. Overflow protection in the layout hook handles edge cases by reducing columns when needed

**Anti-pattern:**

```tsx
// ❌ WRONG: Different DOM structures for different column counts
if (columns === 1) {
  return <SingleColumnLayout /> // Different structure!
} else {
  return <MultiColumnLayout /> // React must reconcile between these
}
```

The key insight: during resize, there's a timing window where the old structure is rendered with new (smaller) dimensions. A unified structure with defensive `minWidth` survives this window gracefully.

## OpenTUI Text Rendering Constraints

**CRITICAL**: OpenTUI has strict requirements for text rendering that must be followed:

### JSX Content Rules

**DO NOT use `{' '}` or similar JSX expressions for whitespace in OpenTUI components.** This will cause the entire app to go blank.

```tsx
// ❌ WRONG: Will break the app
<text>Hello{' '}World</text>
<text>{'Some text'}</text>

// ✅ CORRECT: Use plain text or template literals
<text>Hello World</text>
<text content="Hello World" />
```

OpenTUI expects plain text content or the `content` prop - it does not handle JSX expressions within text elements.

### A `<text>` May Only Contain Inline Children

`TextNodeRenderable.add()` accepts strings, `TextNodeRenderable` instances and `StyledText` — nothing else. OpenTUI maps only `span`, `b`, `i`, `u`, `strong`, `em`, `br` and `a` onto text nodes; every other element (`box`, `text` itself, custom block renderables) throws during the reconciler's commit phase.

That throw is not local. `@opentui/react`'s `createRoot` installs one root error boundary whose fallback replaces the entire tree, and a production React build paints that fallback as nothing — the terminal goes blank, message list, status line and input bar included. Typed content blocks persist to `chat-messages.json` and are replayed on reload, so one bad block blanks that session permanently.

```tsx
// ❌ WRONG: nested <text> throws at commit → whole app blanks
<text style={{ fg: theme.foreground }}>
  <text style={{ fg: theme.muted }}>{label}</text>
  {value}
</text>

// ✅ CORRECT: inline segments are <span>
<text style={{ fg: theme.foreground }}>
  <span style={{ fg: theme.muted }}>{label}</span>
  <span>{value}</span>
</text>
```

`cli/src/components/__tests__/text-nesting.test.tsx` guards this with a TypeScript-AST scan of every `cli/src/**/*.tsx`, so it keeps running under the package's `NODE_ENV=production` test script (where `@opentui/react/test-utils` cannot be imported at all — it needs react's `act`, absent from the production build). Reconciler-backed confirmations in the same file use the repo's `renderTest` skip convention.

Note that `renderToStaticMarkup` accepts the invalid nesting silently: per-renderer markup tests cannot catch it, only the real reconciler or the static guard can.

## Interactive Clickable Elements and Text Selection

When building interactive UI in the CLI, text inside clickable areas should **not** be selectable. Otherwise users accidentally highlight text when clicking buttons, which creates a poor UX.

### Components

**`Button`** (`cli/src/components/button.tsx`) - Primary choice for clickable controls:

- Automatically makes all nested `<text>`/`<span>` children non-selectable
- Implements safe click detection via mouseDown/mouseUp tracking (prevents accidental clicks from hover events)
- Use for standard button-like interactions

**`Clickable`** (`cli/src/components/clickable.tsx`) - For custom interactive regions:

- Also makes all nested text non-selectable
- Gives you direct control over mouse events (`onMouseDown`, `onMouseUp`, `onMouseOver`, `onMouseOut`)
- Use when you need more control than `Button` provides

**`makeTextUnselectable()`** - Exported utility for edge cases:

- Recursively processes React children to add `selectable={false}` to all `<text>` and `<span>` elements
- Use when building custom interactive components that can't use `Button` or `Clickable`

### Usage Examples

```tsx
// ✅ CORRECT: Use Button for clickable controls
import { Button } from './button'

<Button onClick={handleClick}>
  <text>Click me</text>
</Button>

// ✅ CORRECT: Use Clickable for custom mouse handling
import { Clickable } from './clickable'

<Clickable
  onMouseDown={handleMouseDown}
  onMouseOver={() => setHovered(true)}
  onMouseOut={() => setHovered(false)}
>
  <text>Hover or click me</text>
</Clickable>

// ❌ WRONG: Raw <box> with mouse handlers (text will be selectable!)
<box onMouseDown={handleClick}>
  <text>Click me</text>  {/* Text can be accidentally selected */}
</box>
```

### When to Use Which

| Scenario                             | Use                      |
| ------------------------------------ | ------------------------ |
| Standard button                      | `Button`                 |
| Link-like clickable text             | `Button`                 |
| Custom hover/click behavior          | `Clickable`              |
| Building a new interactive primitive | `makeTextUnselectable()` |

### Why This Matters

These patterns:

1. **Prevent accidental text selection** during clicks
2. **Provide consistent behavior** across all interactive elements
3. **Give future contributors clear building blocks** - no need to remember to add `selectable={false}` manually

## Screen Mode and TODO List Positioning

The CLI chat interface adapts its layout based on terminal dimensions:

### Canonical Breakpoints

- **Width**: xs below 50 columns, sm from 50–100, md from 101–150, and lg above 150.
- **Height**: xs below 20 rows, sm from 20–40, and md above 40.
- **Grid columns**: additional columns become eligible at 100, 150, and 200 columns, subject to the minimum column width.

Use the exported constants from `use-terminal-layout.ts`; do not introduce component-local breakpoint values for shared responsive behavior.

### TODO List Positioning

- **Right side**: Medium and large width layouts when there is sufficient horizontal space.
- **Top**: Extra-small and small layouts when the terminal is narrow.

The TODO list automatically repositions based on available space to ensure optimal visibility and usability.

### Text Styling Components Must Be Wrapped in `<text>`

All text styling components (`<strong>`, `<em>`, `<span>`, etc.) **MUST** be nested inside a `<text>` component. They cannot be returned directly from render functions.

**INCORRECT** ❌:

```tsx
// This will cause a black screen!
function renderStyledInline(content: string) {
  return (
    <>
      <strong>Bold text</strong>
      <em>Italic text</em>
    </>
  )
}
```

**CORRECT** ✅:

```tsx
// All styling must be inside <text>
function renderStyledInline(content: string) {
  return (
    <text wrap>
      <strong>Bold text</strong>
      <em>Italic text</em>
    </text>
  )
}
```

### Why This Matters

- Returning styling components without `<text>` wrapper causes the entire app to render as a black screen
- No error messages are shown - the app just fails silently
- This applies to ALL text styling: `<strong>`, `<em>`, `<span>`, `<u>`, etc.

### Available OpenTUI Components

**Core Components**:

- `<text>` - The fundamental component for displaying all text content
- `<box>` - Container for layout and grouping
- `<input>` - Text input field
- `<select>` - Selection dropdowns
- `<scrollbox>` - Scrollable container
- `<tab-select>` - Tab-based navigation
- `<ascii-font>` - ASCII art text rendering

**Text Modifiers** (must be inside `<text>`):

- `<span>` - Generic inline styling
- `<strong>` and `<b>` - Bold text
- `<em>` and `<i>` - Italic text
- `<u>` - Underlined text
- `<br>` - Line break

### Native OpenTUI 0.5 renderables (D47 migration)

D47 replaced the remark/unified pipeline with OpenTUI's native `<markdown>` renderable. OpenTUI 0.9.9 parses Markdown incrementally and lays out top-level blocks without the old `internalBlockMode` prop.

**Key Insight**: A renderable CANNOT nest inside a `<text>` element. `<markdown>` must be placed inside a `<box>` as a **sibling** of `<text>`, not a child of it.

**Correct Implementation Pattern**:

```tsx
// ✅ CORRECT: <markdown> is a sibling of <text> under a <box>
<box style={{ flexDirection: 'column' }}>
  <markdown
    content={message.content}
    syntaxStyle={syntaxStyle}
    treeSitterClient={treeSitterClient}
    streaming={isStreaming}
    conceal
    concealCode={false}
  />
</box>
```

```tsx
// ❌ WRONG: A renderable inside <text> throws at commit (whole app blanks)
<text wrap>
  <markdown content={message.content} />
</text>
```

**Degrade-to-plain-text contract**: if native setup throws (`createMarkdownSyntaxStyle` / `getSharedTreeSitterClient`), the component catches and falls back to plain text (`wrapTextPreservingNewlines` or `<text wrapMode="word">`). Implementations:

- `cli/src/components/blocks/content-with-markdown.tsx` — `NativeMarkdown`, used by `ContentWithMarkdown` and `PlanBox`
- `cli/src/components/message-with-agents.tsx` — `renderAgentNativeMarkdown` for `AgentMessage`

**Legacy renderer removed (D47 Stage 2)**: `renderMarkdown`, `renderStreamingMarkdown`, `markdownToInline`, and `renderInlineContent` no longer exist. `cli/src/utils/markdown-renderer.tsx` now only exports `hasMarkdown`, `hasIncompleteCodeFence`, and the `MarkdownPalette` interface; the `unified` / `remark-parse` / `remark-gfm` / `remark-breaks` dependencies were dropped from `cli/package.json`.

**Syntax highlighting** comes from the shared tree-sitter client, not a local highlighter (the dead stub cli/src/utils/syntax-highlighter.tsx was deleted):

- `cli/src/utils/tree-sitter-client.ts` — `getSharedTreeSitterClient` (lazy singleton, idempotent `addDefaultParsers`, asset-existence filtering, failure caching)
- `cli/src/utils/opentui-syntax-style.ts` — `createMarkdownSyntaxStyle` maps a `MarkdownPalette` to a 0.5 `SyntaxStyle`

**Diffs** render via the native `<diff>` renderable: `cli/src/components/tools/diff-viewer.tsx` renders one `<diff>` per visible hunk (unified/split views, width-gated line-number gutters via the exported `showLineNumbersGate`, per-hunk collapse).

**Images** render via the native `<image>` renderable in `cli/src/components/blocks/image-block.tsx` (data-URI source, `protocol="auto"`, gated on `supportsInlineImages` from `cli/src/utils/terminal-images.ts`); `cli/src/index.tsx` passes `kittyImageTransport: 'raw'` to `createCliRenderer` when `detectTerminalImageSupport() === 'kitty'`.

## React Reconciliation Issues

### The "Child not found in children at remove" Error

OpenTUI's React reconciler has **critical limitations** with certain conditional rendering patterns that can cause the error:

```
Error: Child not found in children
  at remove (/path/to/TextNode.ts:152:17)
  at removeChild (/path/to/host-config.ts:60:12)
```

### Root Cause

OpenTUI's reconciler struggles when:

1. **Conditionally rendering elements at the same level** using `{condition && <element>}`
2. **The parent `<text>` element switches between different child structures**
3. Components that dynamically create/remove `<span>` elements (like ShimmerText)
4. **Conditionally rendering text nodes** (including spaces like `{showText ? ' ' : ''}`)

This happens because OpenTUI's reconciler doesn't handle React's reconciliation algorithm as smoothly as standard React DOM.

### The Text Node Problem

**CRITICAL INSIGHT**: The issue isn't just about conditionally rendering elements - it also affects **TEXT NODES**. Even something as simple as a conditional space can trigger the error:

```tsx
// ❌ PROBLEMATIC: Conditionally adding/removing text nodes (including spaces)
<span>■{showText ? ' ' : ''}</span>

// ✅ WORKING: Put the conditional text inside the span content itself
<span>{showText ? '■ ' : '■'}</span>
```

In React, spaces and other text are represented as text nodes in the virtual DOM. When you write `{showText ? ' ' : ''}`, you're conditionally adding/removing a text node child, which causes OpenTUI's reconciler to fail when trying to match up children.

**Key takeaway**: Always include text content (including spaces) as part of the string literal, not as separate conditional expressions.

### ❌ PROBLEMATIC PATTERNS

**Pattern 1: Shared parent with conditional children**

```tsx
// This causes reconciliation errors!
<text wrap={false}>
  {isConnected ? (
    <>
      <span>■ </span>
      {showText && <span>connected</span>}
    </>
  ) : (
    <ShimmerText text="connecting..." />
  )}
</text>
```

**Pattern 2: Conditionally rendering entire span elements**

```tsx
// Also problematic!
<text wrap={false}>
  <span>■ </span>
  {showText && <span>connected</span>}
</text>
```

**Pattern 3: Conditionally rendering text nodes (spaces, strings, etc.)**

```tsx
// Triggers reconciliation errors!
<span>■{showText ? ' ' : ''}</span>
<span>{condition ? 'text' : ''}</span>
```

### ✅ WORKING SOLUTION

**Keep each conditional state in its own stable `<text>` wrapper:**

```tsx
// This works reliably!
{
  isConnected ? (
    <text wrap={false}>
      <span>{showText ? '■ ' : '■'}</span>
      {showText && <span>connected</span>}
    </text>
  ) : (
    <text wrap={false}>
      <ShimmerText text="connecting..." />
    </text>
  )
}
```

**Key principle:** Each major UI state (connected vs disconnected) should have its own `<text>` element. The `<text>` element itself should not change during state transitions within that UI state.

### Why This Works

- The `<text>` element for each state remains **stable**
- Only the _children_ inside each `<text>` change
- React never tries to reconcile between the connected and disconnected `<text>` elements
- The reconciler doesn't get confused trying to match up old and new children

### Best Practices

1. **Separate `<text>` elements for different UI states** - Don't try to share a single `<text>` element across major state changes
2. **Keep element structure stable** - If you need conditional content, prefer changing text content over conditionally rendering elements
3. **Avoid complex conditional rendering within OpenTUI components** - What works in React DOM may not work in OpenTUI
4. **Test thoroughly** - Reconciliation errors often appear only during specific state transitions

### Alternative Approach: Stable Element Structure

If you must use a single `<text>` element, keep the child element structure completely stable:

```tsx
// This also works - elements are always present
<text wrap={false}>
  <span>{getIndicatorText()}</span>
  <span>{getStatusText()}</span>
</text>
```

But this approach is less flexible and harder to read than using separate `<text>` elements for each state.

### Best Practice: Direct Ternary Pattern

The cleanest solution is to use a direct ternary with separate `<text>` elements:

```tsx
{
  isConnected ? (
    <text wrap={false}>
      <span>{showText ? '■ ' : '■'}</span>
      {showText && <span>connected</span>}
    </text>
  ) : (
    <text wrap={false}>
      <ShimmerText text="connecting..." />
    </text>
  )
}
```

**Why this is the best approach:**

- Clear and explicit about the two states
- Minimal abstraction - easy to understand at a glance
- Each state's `<text>` wrapper is clearly visible
- No need for additional helper components

**Note:** Helper components like `ConditionalText` are not recommended as they add unnecessary abstraction without providing meaningful benefits. The direct ternary pattern is clearer and easier to maintain.

### Combining ShimmerText with Other Inline Elements

**Problem**: When you need to display multiple inline elements alongside a dynamically updating component like `ShimmerText` (e.g., showing elapsed time + shimmer text), using `<box>` causes reconciliation errors.

**Why `<box>` fails:**

```tsx
// ❌ PROBLEMATIC: ShimmerText in a <box> with other elements causes reconciliation errors
<box style={{ gap: 1 }}>
  <text fg={theme.secondary}>{elapsedSeconds}s</text>
  <text wrap={false}>
    <ShimmerText text="working..." />
  </text>
</box>
```

The issue occurs because:

1. ShimmerText constantly updates its internal state (pulse animation)
2. Each update re-renders with different `<span>` structures
3. OpenTUI's reconciler struggles to match up the changing children inside the `<box>`
4. Results in "Component of type 'span' must be created inside of a text node" error

**✅ Solution: Use a Fragment with inline spans**

Instead of using `<box>`, return a Fragment containing all inline elements:

```tsx
// Component returns Fragment with inline elements
if (elapsedSeconds > 0) {
  return (
    <>
      <span fg={theme.secondary}>{elapsedSeconds}s </span>
      <ShimmerText text="working..." />
    </>
  )
}

// Parent wraps in <text>
;<text style={{ wrapMode: 'none' }}>{statusIndicatorNode}</text>
```

**Key principles:**

- Avoid wrapping dynamically updating components (like ShimmerText) in `<box>` elements
- Use Fragments to group inline elements that will be wrapped in `<text>` by the parent
- Include spacing as part of the text content (e.g., `"{elapsedSeconds}s "` with trailing space)
- Let the parent component provide the `<text>` wrapper for proper rendering

This pattern works because all elements remain inline within a single stable `<text>` container, avoiding the reconciliation issues that occur when ShimmerText updates inside a `<box>`.

### The "Text Must Be Created Inside of a Text Node" Error

**Error message:**

```
Error: Text must be created inside of a text node
  at createTextInstance (/path/to/host-config.ts:108:17)
```

**Root cause:** This error occurs when a component returns Fragment with `<span>` elements containing text, but the parent doesn't wrap it in a `<text>` element.

**What triggers it:**

```tsx
// Component returns Fragment with spans
const ShimmerText = ({ text }) => {
  return (
    <>
      {text.split('').map((char) => (
        <span>{char}</span> // Text nodes created here!
      ))}
    </>
  )
}

// ❌ INCORRECT: Using component without <text> wrapper
;<box>
  <ShimmerText text="hello" />
</box>
```

**The solution:** Parent components must wrap Fragment-returning components in `<text>` elements:

```tsx
// ✅ CORRECT: Parent wraps in <text>
<box>
  <text wrap={false}>
    <ShimmerText text="hello" />
  </text>
</box>
```

**Why components shouldn't self-wrap in `<text>`:**

1. Creates composition issues - you can't combine multiple components in one `<text>` element
2. Prevents flexibility in how the component is used
3. Can cause reconciliation errors when the component updates
4. Goes against React's composition principles

**Best practice:**

- Child components that render styled text should return Fragments with `<span>` elements
- Parent components are responsible for providing the `<text>` wrapper
- This follows React's pattern of "dumb" presentational components

**Component design pattern:**

```tsx
// Child component - returns Fragment
export const StyledText = ({ text, color }) => {
  return (
    <>
      <span fg={color}>{text}</span>
    </>
  )
}

// Parent component - provides <text> wrapper
const Parent = () => {
  return (
    <text wrap={false}>
      <StyledText text="hello" color="#ff0000" />
      <StyledText text="world" color="#00ff00" />
    </text>
  )
}
```

This pattern allows multiple styled components to be composed together within a single `<text>` element while avoiding the "Text must be created inside of a text node" error.

### Markdown Renderer Fragment Issue (Removed Renderer)

The legacy remark-based markdown renderer described here was removed in D47 Stage 2. There is no `renderMarkdown()` Fragment output anymore; markdown now renders through the native `<markdown>` renderable (see "Native OpenTUI 0.5 renderables (D47 migration)" above), which is placed inside a `<box>`, never inside `<text>`.

The still-valid general principle behind the old lesson: raw strings passed directly under `<box>` become text nodes outside any `<text>` container and violate OpenTUI's reconciler rules. The plain-text degrade path therefore always wraps content in `<text>`:

```tsx
// ✅ CORRECT: raw strings / plain text need a <text> wrapper under <box>
<box>
  <text wrap>{plainTextContent}</text>
</box>

// ❌ WRONG: raw string directly under <box>
<box>{plainTextContent}</box>
```

## Toggle Branch Rendering

Agent and tool toggles in the TUI render inside `<text>` components. Expanded content must resolve to plain strings or StyledText-compatible fragments (`<span>`, `<strong>`, `<em>`). Any React tree we pass into a toggle must either already be a `<text>` node or be wrapped in one so that downstream child elements never escape a text container. If we hand off raw strings or bare inline elements (`<span>` etc.) directly to `<box>`, OpenTUI will crash because they escape the text container.

Current flow (D47): agent/tool toggle expanded content renders either as plain text (wrapped in `<text>`) or through the native `<markdown>` element, routed via `ContentWithMarkdown` (`cli/src/components/blocks/content-with-markdown.tsx`) for tool blocks and `renderAgentNativeMarkdown` (`cli/src/components/message-with-agents.tsx`) for agent messages — both with the degrade-to-plain-text contract described above.

### TextNodeRenderable Constraint

**Problem**: Markdown-rendered content that returned arbitrary React elements (e.g., nested `<box>` containers) under `<text>` caused errors when toggling branches:

```
Error: TextNodeRenderable only accepts strings, TextNodeRenderable instances, or StyledText instances
```

**Solution**: `cli/src/components/blocks/agent-branch-wrapper.tsx` inspects expanded content:

- If text-renderable → stays inside `<text>`
- Otherwise → renders the raw element tree directly

This prevents invalid children from reaching `TextNodeRenderable` while preserving formatted markdown.

**Related**: `cli/src/components/message-with-agents.tsx` renders toggle headers within a single `<text>` block for StyledText compatibility.

## Command Menus

### Slash Commands (`/`)

Typing `/` opens a five-item slash menu above the input.

**Navigation**:

- Arrow keys or Tab/Shift+Tab to move highlight
- Enter to insert selected command
- List scrolls when moving beyond first five items

### Agent Mentions (`@`)

Typing `@` scans the local `.agents` directory and surfaces agent `displayName`s (e.g., `@Codebase Commands Explorer`).

**Navigation**:

- Same as slash menu (arrows/Tab to navigate, Enter to insert)
- Both menus cap visible list at five entries

## Streaming Markdown Optimization

Markdown-like streamed content, including ordered lists, uses incremental native rendering. Plain text avoids native Markdown setup. The real-renderer tests in `cli/src/components/__tests__/history-reveal.test.tsx` check first-frame prose and incremental list updates without replacing or duplicating the renderable.

## Recent Runtime State Notes

- Queue processing uses a single-owner lock in `cli/src/hooks/use-message-queue.ts` so stale async cleanup cannot release a newer queue-processing run. The lock is cleared only when a settled send's finally-cleanup runs (no timing-based watchdog; the earlier 60s force-release was removed because a normal LLM turn exceeds 60s and the watchdog force-reset could interleave two turns).
- Plan blocks render known and custom artifact paths as static text, while plan command strings render as `Button` controls that call `onInsertCommand` to prefill the chat input without submitting. Keep this callback threaded through `MessageWithAgents`, `MessageBlock`, `BlocksRenderer`, `SingleBlock`, and nested `AgentBranchWrapper` when changing plan or agent rendering.
- Status indicators in `cli/src/utils/status-indicator-state.ts` distinguish retrying, reconnecting, paused ask_user prompts, and phase-aware waiting/streaming labels.
- Re-render performance tests rely on debug rerender logs from `CODEBUFF_PERF_TEST=true`; tmux global env propagation is best-effort because `new-session` can start the server and inherit the current process environment.
- Slash-command and agent-mention menu behavior is covered by focused CLI tests; keep the knowledge notes in sync when changing menu navigation, visible-item caps, or insertion semantics.
- Release validation runs `bun --cwd=scripts run guard:memory-drift`; if CLI `src/` or tmux interaction behavior changes, refresh `cli/knowledge.md` and/or `cli/tmux.knowledge.md` in the same commit so the staleness guard stays green.
- Gate vs Specialist routing canonical matrix lives in `agents/base2/quality-prompt-section.ts` (`specialistRoutingSection`) and `agents/guides/specialist-routing.md`; `docs/agents-and-tools.md` links there for the Params Contract (`snapshot_id` vs `snapshot_fingerprint`).
- Index workspace watching now classifies file changes before notifying the index manager: ignored top-level build/cache directories and the configured cache dir are skipped, file updates and deletes are batched as path-specific deltas, ambiguous directory/watch errors mark the index stale, and at most four project roots keep active recursive watchers.
- `cli/src/components/renderers/gate-state-box.tsx` renders `<gate-state>` blocks as a bordered box supporting exactly the four `GateStateStatus` values from `cli/src/types/chat.ts` — `pending` (`…`, warning), `passed` (`✓`, success), `failed` (`✗`, error), and `skipped` (`–`, warning) — with the heading format `<icon> <origin ?? 'Gate'> · <gate> · <STATUS_LABEL>`; keep `STATUS_LABEL`, `STATUS_ICON`, and `statusColor` exhaustive when adding a status. The block schema is `gate`/`status` (required) plus optional `details`, `origin`, `advisories`, `workflow`, `reviewers`, and `skipReason`: `advisories` is an additive array of non-empty reviewer observations that never changes the gate status, is dropped entirely by `parseGateStateBlock` unless every entry is a non-empty string, and renders under an "Advisory (non-blocking):" bulleted list after `details`. base2 bounds it to 8 entries of ≤240 chars per block, so downstream consumers must treat it as optional and already-truncated. `workflow` is an additive `{ completedCount, totalCount, nextWorkflowAction }` object reporting declared `write_todos` progress that was still incomplete when the gate PASSED, so a turn finalizing with outstanding declared work is machine-detectable rather than only discouraged in prose; like `advisories` it is observability only and never changes the gate status. base2 emits it ONLY on the three gate-pass paths (fresh pass, conversation reuse, durable-fingerprint reuse) and only when the counts are finite non-negative integers with `totalCount > 0` and `completedCount < totalCount` and the sanitized action is non-empty — a completed workflow omits the key entirely, so its absence never means "no todos were declared". `nextWorkflowAction` is model-authored text bounded to 240 chars with whitespace collapsed and C0/DEL stripped; `parseGateStateWorkflow` re-enforces every one of those bounds independently (it also parses hand-authored assistant text) and drops the whole object when any fails. It is JSON-payload-only: the legacy `key: value` line form never carries it. `reviewers` and `skipReason` are additive machine-attribution keys: `reviewers` is a string array of reviewer-family agent types (e.g. `reliability-reviewer`) naming WHICH reviewer family produced the gate result — post-compaction-durable, observability only, never changes the gate status — bounded to 4 entries of ≤64 chars, and `skipReason` is a machine skip/error token (e.g. `specialist-rate-limited`) attached to skipped AND terminally-failed gate blocks — base2 emits it on `status:'failed'` blocks too (specialist rate-limit, specialist-terminal-failure, edits-detected-without-pending-gate-files), so a consumer must never guard on `gateStatus === 'skipped'` before reading it — bounded to 120 chars with whitespace collapsed and C0/DEL stripped; `parseGateStateBlock` re-enforces both bounds and drops the whole field on violation (the `advisories` drop-whole rule), and both are JSON-payload-only like `advisories`/`workflow`.
- `cli/src/commands/git-command-args.ts` parses user-supplied `/diff` and `/status` arguments with `parseSafeGitArgs`, which rejects shell operators and expansions (newline, `;`, `$`, backtick, `|`, `&`, `<`, `>`, `\`) and unclosed quotes while intentionally allowing `()[]{}` so git pathspec magic such as `:(exclude)` still works; `quoteShellArgument` single-quotes each argument (escaping embedded single quotes) and `buildSafeGitCommand` assembles the final command with a fallback argument list, so route any new git-backed slash command through these helpers instead of interpolating raw input.
- `cli/src/utils/sdk-event-handlers.ts` consumes the additive `job_update` print-mode event through a catch-all branch, so unknown future event variants stay no-ops rather than throwing.
- `cli/src/data/initial-agent-type-sources.generated.ts` is regenerated by the repository-root `bun scripts/generate-tool-definitions.ts`, so any new public tool schema (e.g. the `occurrence` selector on `replace_range`, or the `windows`/`around`/`symbol` selectors on `read_files`) must land with a regenerated, committed copy of that file — CI verifies it is current. The same freshness check gates the three `tools.ts` type sources (`agents/`, `.agents/`, `common/src/templates/`), so a `list_jobs` description/schema change also requires regenerating and committing those.
- `cli/src/data/initial-agent-type-sources.generated.ts` is a generated mirror (its `toolsSource` / `agentDefinitionSource` exports embed the starter type sources under `common/src/templates/initial-agents-dir/types/`) refreshed by `bun run scripts/generate-tool-definitions.ts`, which delegates to `cli/scripts/generate-init-type-sources.ts`; never hand-edit it.
- `list_jobs` returns an owner-scoped digest of background jobs (process + agent) with bucketed pending output relative to the `check_job` cursor, a `gap` flag, terminal tails, and a 10-row cap; when nothing changed this turn the SDK change-gate in `sdk/src/run.ts` (`applyListJobsDigestGate`) swaps it for a suppressed `{ unchanged: true, note }` payload. See `common/docs/list-jobs.md` for both output variants.
- `scripts/measure-context-baseline.ts` measures the per-turn fixed context cost (system prompt, file tree, knowledge files, injections) and is the baseline for the context-budget ledger in `packages/agent-runtime/src/util/context-budget.ts`.
- The built-in `query_index` result JSON carries an additive optional `indexMutationEpoch` (the IndexManager's in-process epoch, incremented on `markStale`/`markPathsChanged`). base2's proactive-retrieval cache uses it to invalidate a cached result when an external index mutation did not advance the workspace revision. The disabled-index result path omits the field, which base2 treats as a match (pre-epoch behavior).
- `spawn_agents` tool results may surface a nested `agentReceipt` (including `status: 'partial'`). `cli/src/utils/sdk-event-handlers.ts` narrows that receipt without `any` and marks the corresponding agent block partial even when only the receipt is present, so incomplete specialist turns stay visible in the TUI.
- BACKGROUND terminal cards wire `backgroundJobId` from the launch `tool_result` so live `job_update` events settle lifecycle/output in place without a `check_job` poll; keep frozen JSON status from being treated as authoritative after settle.
- `cli/src/utils/create-run-config.ts` and regenerated agent type sources track content-search/glob `cwd` ergonomics (file-as-cwd coercion, paths param, flag allowlist). After public tool schema changes, regenerate `cli/src/data/initial-agent-type-sources.generated.ts` via the root tool-definition generator.
- `cli/src/components/blocks/blocks-renderer.tsx` wraps every block and block group in its own nested `ErrorBoundary` (`isolateBlock`), with the React key on the boundary. Keep new block handlers routed through it: `@opentui/react`'s root boundary is app-wide, so an unguarded render throw in one persisted block blanks the whole session on every reload.

- _Knowledge refresh 2026-09-03: agent-branch status display (`cli/src/components/blocks/agent-branch-wrapper.tsx`), status-label/chip utilities (`cli/src/utils/status-label.ts`, `cli/src/utils/status-bar-chips.ts`), and code-search summary rendering (`cli/src/utils/code-search-summary.ts`) changed alongside the code-searcher removal; regenerated agent type sources kept in sync._

- _Knowledge refresh 2026-09-03 (test isolation): `cli/src/utils/__tests__/logger.test.ts` and `chat-history.test.ts` stub `project-files` with `spyOn` plus `mock.restore()` instead of `mock.module`, which leaks across every test file in the same bun process and misdirected `turn-checkpoint.test.ts` checkpoint paths in CI; `turn-checkpoint.test.ts` also restores defensively in `beforeEach`._

- `cli/src/components/renderers/compaction-box.tsx` derives the pending/interrupted/unsettled triple in one `derivePresentation` helper that both `deriveTone` and the render path consume, so the chosen tone and the rendered lines cannot drift. A `status: 'pending'` block is only presented as live when `isLiveCompaction` confirms it belongs to THIS process (matching `liveSessionId`); a replayed pending block from a persisted transcript renders as "Interrupted before this pass reported a result." rather than a permanently spinning "Compacting context…" card. `cli/src/utils/sdk-event-handlers.ts` consumes the additive `context_compaction_status` event and pairs `started`/`settled` strictly by the event's required `runId` — never by `agentId`, which subagent forwarding rewrites — so a nested agent loop's settle cannot clear the root turn's live card; `handleFinish` rewrites any stray pending block as interrupted so an aborted turn leaves an honest terminal record.

- _Knowledge refresh 2026-08-23: add `/memory` (alias `/mem`) slash command; staleness guard touch._

- _Knowledge refresh 2026-09-12: Memory V2 implementation across `cli/src/services/memory-v2/` (SQLite kernel with WAL/append-only triggers/canonical projections/project binding, contained file I/O with O_NOFOLLOW/proc-fd anchoring, lease-based provider with opt-in fail-closed), `/memory` expanded with authority/diagnose/query/inspect/consolidate/repair/revalidate/correct/forget/pin/export/import and the read-only SDK-backed `audit-migration` command plus existing status/prune, all with sanitized error boundaries and preview-by-default mutators; `cli/src/utils/codebuff-client.ts` gained `ManagedOpenbuffClient` with lease-based lifecycle and `memoryV2ClientConfigFromProvider` wiring, `cli/src/utils/env.ts` gained `getMemoryAuthoritySelection` for the `OPENBUFF_MEMORY_AUTHORITY` env var, `cli/src/types/chat.ts` gained `MemoryReportContentBlock` and `v2Lines` additive fields, and `cli/src/components/renderers/memory-box.tsx` gained the `report` state renderer with insert-command buttons._

- _Knowledge refresh 2026-08-31: live compaction status rendering (`context_compaction_status` consumption, run-correlated pending/settled pairing, replayed-pending-as-interrupted) in `cli/src/utils/sdk-event-handlers.ts` and `cli/src/components/renderers/compaction-box.tsx`._

- _Knowledge refresh 2026-08-31 (followups): `handleRuntimeError` in `cli/src/utils/sdk-event-handlers.ts` now splits runtime error events by `autoRecovering` — auto-recovering notices log at `debug` (`'SDK auto-recovering runtime notice'`) with no visible error banner, while genuine failures still log at `error` (`'SDK runtime error event'`) and render. Tool-ordering rejections (the `suggest_followups` gate/ordering rejections and the pre-gate `git-committer withheld` chunk) arrive with a concise `userMessage` plus `autoRecovering: true`, so the model still receives the full `message` via the `TOOL_CALL_ERROR` path in `packages/agent-runtime/src/tools/stream-parser.ts`; `git-committer blocked by unvalidated dirty file(s)` deliberately stays user-visible because it asks the user to reply `COMMIT ANYWAY`._

- _Knowledge refresh 2026-08-31 (UI polish): `cli/src/components/status-bar.tsx` is now three regions — status label left, chip cluster left-aligned in the growing middle (`flexGrow: 1` + `flexBasis: 0`), and every width-varying control (scroll-to-bottom, then the `■ Esc` stop hint) in a `flexShrink: 0` right region with no `minWidth: 0`, so a hover cannot reflow the label or the chips. `cli/src/components/scroll-to-bottom-button.tsx` exports `SCROLL_HINT_LABEL`/`SCROLL_GLYPH` plus `string-width`-derived `SCROLL_BUTTON_WIDTH` (10) and `SCROLL_BUTTON_COMPACT_WIDTH` (3) and renders at a fixed width in both hover states; its `isScrollButtonCompact(width)` predicate is the single source `StatusBar` also passes as `scrollButtonCompact`, so `statusBarChipBudget`'s duplicated `SCROLL_BUTTON_RESERVATION`/`SCROLL_BUTTON_COMPACT_RESERVATION` in `cli/src/utils/status-bar-chips.ts` always reserve the columns actually rendered (test-enforced agreement, since the util must not import a component module). `cli/src/components/renderers/completion-summary-box.tsx` renders a titled `Run summary` `HarnessBox` (`gap={0}`, `paddingBottom={0}`) of aligned `Label   value` rows built from `ROW_LABELS` + derived `LABEL_COLUMN_WIDTH`, with no status emoji — meaning lives in the value words, not color. Reconciler-level coverage for the status bar lives in `cli/src/components/__tests__/status-bar.test.tsx`, which reuses the dev-only `renderTest`/`renderFrame` convention from `text-nesting.test.tsx` (`@opentui/react/test-utils` cannot be imported under `NODE_ENV=production`)._

- _Knowledge refresh 2026-09-05 (compaction progress + self-dismissing cards): `cli/src/utils/sdk-event-handlers.ts` consumes the additive `context_compaction_progress` event in `handleContextCompactionProgress`, clamping each reported percent to a whole 0..100 and writing only the MAXIMUM of what the card or notice already holds, so two producers for one pass (the agent loop's milestones and the inline spawn path's activity ticks) plus replayed or out-of-order events can never rewind the bar. Card updates stay root-scoped and paired by `runId`, while the status-bar notice tracks root and nested passes alike; a progress event never creates a notice or revives a settled one. `compactionResultIsDegraded` is the single site deciding `CompactionContentBlock.transient`: a healthy settled pass is stamped `progressPercent: 100` plus `transient: true`, while a mechanical or request-time trim, a pass that missed its budget, an escalated pass, and a low-yield streak all stay permanent warning cards, as do declined and interrupted passes. `cli/src/components/renderers/compaction-box.tsx` renders `cli/src/components/progress-bar.tsx` for pending and transient passes and hides a transient card after a short hold, but hiding is purely visual: `dropTransientCompactionBlocks` in `cli/src/utils/message-block-helpers.ts` is what actually removes it from state, composed into both the turn-end path in `handleFinish` and the abort path in `cli/src/hooks/helpers/send-message.ts`, so a self-dismissing card can never persist to the transcript. `cli/src/utils/status-bar-chips.ts` reports `⇲ compacting NN%` at md/lg when a live percent is finite and above zero and otherwise keeps the previous ellipsis label (xs/sm labels unchanged). `cli/src/types/chat.ts` carries the new optional `progressPercent` and `transient` block fields, the notice `progressPercent`, and the `boundedFileReads` category. `cli/src/components/terminal-command-display.tsx` now shows a timeout label only for a finite positive bound, because `timeout_seconds` defaults to no timeout and the removed 30s default would otherwise be implied. Coverage: `cli/src/utils/__tests__/sdk-event-handlers.test.ts`, `cli/src/utils/__tests__/status-bar-chips.test.ts`, and `cli/src/components/__tests__/sweep-boxes.test.tsx`._

- _Knowledge refresh 2026-09-12 (spawn attestation followups): reviewer-family specialist `spawn_agents` params now treat `snapshot_id` as OPTIONAL — runtime-owned programmatic spawns pass the gate-minted opaque `v3:<64-hex>` token, while manual/advisory prompt-authored spawns omit the key entirely (scoped files go in `params.files`, the question in the prompt); `security-reviewer` is the exception and its schema still requires `changed_files` + `snapshot_fingerprint` on manual spawns too (no v3 pattern on that key). Covered by `agents/specialists/create-specialist.ts`, `common/src/tools/params/tool/spawn-agents.ts`, and `packages/agent-runtime/src/tools/handlers/tool/spawn-agent-utils.ts` (branched recovery hints), with the routing matrix in `agents/guides/specialist-routing.md`. Spawn partial-failure and `spawn_agent_inline` pre-validation errors now carry a concise `userMessage` + `autoRecovering: true` (see `common/src/types/print-mode.ts`, consumed through `cli/src/utils/sdk-event-handlers.ts`'s log-only auto-recovering path), so the CLI shows a calm one-liner instead of the raw multi-KB validation wall while the full contract still reaches the agent's message history (`packages/agent-runtime/src/tools/tool-executor.ts`). The context-pruner's structured review receipt renders an empty `snapshotFingerprint` echo as `(manual/unattested)` (`agents/context-pruner.ts` `formatStructuredReviewReceipt`), and gate attestation fails closed on an empty echo with the missing-fingerprint issue and no drift credit (`agents/base2/gate-reviewer.ts`; pinned in `agents/__tests__/gate-reviewer.test.ts`)._

- _Knowledge refresh 2026-09-12 (committed-surface mode): `update_plan_status` gained `requestCommittedSurfaceReview: true` (also accepted standalone by the top-level refine, refusal message names the flag). On base2's next gate pass it verifies the worktree is fully committed (fresh `git status --porcelain`, only `.agents/sessions/` paths excluded), derives a bounded fileset (40 cap) from the claimed task's runtime-observed `touchedFiles`/`changedFiles` filtered to reviewable files with verifiable 64-hex sha256 markers, routes reviewer-family specialists over it with the gate-computed `v3:<64-hex>` token, and — only when every specialist attests cleanly AND returns `LOOKS_GOOD` (`getReviewerFinalizationVerdict`) — mints a `plan-gate:<taskId>:committed-surface:<fp16>` receipt that survives turn-start prune while covered bytes match and retires only on an intersecting change. The request is consumed on its FIRST attempt whatever the outcome, and the `committedSurfaceReviewResolvedFromMessageIndex` replay watermark keeps the history re-walk from resurrecting a resolved request (a watermark beyond the current length is treated as compaction and ignored). Any schema change to a tool params module regenerates FOUR tool-definition mirrors (`agents/types/tools.ts`, `.agents/types/tools.ts`, `common/src/templates/initial-agents-dir/types/tools.ts`, `cli/src/data/initial-agent-type-sources.generated.ts`) that the pre-push regenerate check requires committed — the earlier claim that this refine was check-time-only was wrong. Coverage: `agents/__tests__/base2.test.ts` (lifecycle, failure branches, watermark), `agents/__tests__/gate-committed-surface.test.ts` (derive/receipt-id/inline parity), `common/src/tools/params/tool/update-plan-status.test.ts` (standalone flag)._

- _Knowledge refresh 2026-09-16 (persistent code understanding): chunk-addressed code store in `packages/code-map/src/chunks.ts` plus `CodeChunkSummary` on `IndexedFile`; Memory V2 chunk selector plus enriched capture with digests and best-effort verify promotion; lexical-match retrieval plus tiered prompt excerpts plus memory-first discovery wiring._

- _Knowledge refresh 2026-09-16 (P-G lifecycle): append-only canonical events with retention via `claim.forgotten + evidenceDisposition` (never `deleteEvents`/`compact`); `rebuildProjections` truncation guard with honest cursor; owner-only `0700`/`0600` store files; freshness-gated retrieval on every read; memory-retention evals green._

- _Knowledge refresh 2026-09-18: privileged GC compaction (`claim.archived` + `MemoryCompactionRequest`/`Outcome` in `common/src/types/memory-v2.ts`, `MemoryV2OperatorService.compact` preview/apply in `sdk/src/services/memory-v2/operator-service.ts`, `BunSQLiteMemoryRepository` privileged `getStoreStats`/`selectGCandidates`/`privilegedCompact` with trigger drop/recreate + VACUUM + 0600 archive writes, `/memory compact-memory` preview default + `--apply --confirm` + store/bloat observability in `cli/src/commands/memory-command.ts`, bloat threshold retuned 50MB to 128MB to align with 20k events) plus test coverage (`operator-service.test.ts`, `bun-sqlite-memory-repository.test.ts`, `memory-command.test.ts`) and live-verify scripts under `.e2e-scratch/` (untracked, never committed)._

- _Knowledge refresh 2026-09-18 (record_decision into V2 + decision-capture policy): `record_decision` now writes genuine decisions into the Memory V2 event store via the SDK observation seam (`sdk/src/services/memory-v2/coordinator.ts` `CAPTURE_KINDS`/`classifyObservationKind`/`collectPaths` read the echoed `kind`/`evidenceSelectors`), while the V1 `taskMemory` write is retained as the compatibility shadow and its evidence kind maps constraint->requirement/fact->note to stay within the V1 enum. A deterministic rationale gate (`common/src/util/decision-rationale.ts`) rejects a `decision`/`constraint` record lacking reasoning; facts are ungated. The cursor-authoritative tolerant export reader (`cli/src/services/memory-v2/bun-sqlite-memory-repository.ts`) skips-and-counts only unknown/future event types via `skippedUnknownCount`, surfaces the real raw tail via `rawTailEventId` for CAS, and hard-fails a known-type strict-decode error; `CANONICAL_EVENT_TYPES` covers all 25 envelope variants._

- _Knowledge refresh 2026-09-19 (per-turn memory reuse receipt, S2): the memory-cover gate now emits a visible per-turn reuse receipt on the LIVE TURN STREAM (carrier b, never persisted). `packages/agent-runtime/src/orchestration/discovery-coordinator.ts` adds a deterministic best-effort `recordMemoryReuse` accumulator wired at all five memory-cover call sites (query_index, code_search, find_files_matching_content, list_directory, glob); `packages/agent-runtime/src/run-agent-step.ts` emits one `memory_reuse` chunk per ROOT turn (guarded on `!parentId`, `turnId` set, `byTool` sorted by code-point, then cleared). `cli/src/types/chat.ts` adds a `MemoryContentBlock` `state:'reuse'` variant; `cli/src/components/renderers/memory-box.tsx` renders it; `cli/src/utils/sdk-event-handlers.ts` routes `memory_reuse` to `handleMemoryReuse`. The glob narrow branch now falls through to the full call (remainingGaps are file-like paths, not directories) matching list_directory/find_files_matching_content._

- _Knowledge refresh 2026-09-19 (CI fixes + honest reuse accounting): fixed two stale test assertions broken by earlier phases — the `record_decision` happy-path test now uses genuine-rationale text (the P2 rationale gate rejects non-rationale decisions), and the `/memory` pagination test expects `calls===2` (the loosened tolerant reader follows one empty advancing page before rejecting the repeated cursor). Also made the reuse receipt honest: `glob`/`list_directory`/`find_files_matching_content` record `decision: 'skip'` only when the skip branch is actually taken, else `'full'` (served 0), since a `narrow` cover falls through to the full call in those handlers (only `query_index`/`code_search` issue a genuine narrowed call and keep recording `narrow`)._

- _Knowledge refresh 2026-09-19 (P4 usage correlation + projection): pure deterministic usage correlation in `sdk/src/services/memory-v2/usage-observer.ts` (`correlateUsage`: chunk→observation map capped at 256 from verifiedKnowledge/reusableDiscovery evidence selectors; skip/narrow coverage → used/gate-skip; full-read turn marks remaining injected observations ignored/reread-despite; dedup per (observationId, kind), code-point sort, 128 cap, best-effort no-throw). `sdk/src/services/memory-v2/coordinator.ts` `buildUsageDrafts` appends ONE batched `observation.reused` event per turn inside the finishTurn terminal CAS batch (turnId/queryId correlation guards; advisory — dropped on CAS failure, never retried/parked; snapshot `agentState.memoryUsageTurn` cleared either way; `staled` deferred to a later verify-seam fold, `cited` reserved in the enum). `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` adds `observation.reused` to `CANONICAL_EVENT_TYPES`, an idempotent `memory_usage` projection table (used/ignored/staled counters, last mechanism/turn, monotonic last_sequence guard — no DELETE), clears it on BOTH `rebuildProjections` and `privilegedCompact`, and exposes a bounded `getUsage` (256 rows / 64-id filter) through both the concrete driver and the runtime-neutral `MemoryRepositoryV2` boundary (`sdk/src/services/memory-v2/types.ts` optional `getUsage?` following the `getStoreStats?` precedent)._

- _Knowledge refresh 2026-09-19 (P6 relevance-based compaction + P9 sweep): `selectGCandidates` (`cli/src/services/memory-v2/bun-sqlite-memory-repository.ts`) now selects GC-relevant event types with payload_json within GC_SELECT_LIMIT and delegates to the shared `common/src/util/compaction-eligibility.ts` selection (per-observation lifecycle GROUPS, closure fixpoint, pinned/explicit/young/reused exclusions); asOfTurnWall is the code-point max occurredAt over the scanned window (recorded clock; the olderThanDays cutoff stays request-parameterized Date.now). `privilegedCompact` gains a fail-closed closure pre-check inside the existing transaction BEFORE the no-delete trigger is dropped — batch closure (every referenced observation recorded in-batch), no out-of-batch shared event may reference a batch observation, malformed payload_json fails closed; archive(0600)+claim.archived+DELETE+projection/memory_usage rebuild+VACUUM unchanged. `sdk operator compact()` candidates move to the same shared selection (preview+apply group-granular, never splitting a group at COMPACTION_APPLY_MAX_EVENTS; the advisory selectGCandidates call is now a consistency check emitting a bounded 'GC candidate drift' warning on mismatch) and the claim.archived `reason` is enriched with a deterministic bounded audit summary (`gc-eligibility compaction-eligibility-v1 model=usefulness-v1 branches retracted=N orphan=N lowScore=N; olderThanDays=D; maxEvents=M; asOf=...` — zero schema change, pure function of batch+request). CLI `/memory compact-memory --apply` recomputes the apply batch group-granularly from the canonical inventory instead of slicing candidateEventIds. P9 sweep adds enforcing tests: eligibility invariants (INV11 explicit-never/reused-never, INV6 no-Date.now purity via comment-stripped source scan), store-level INV11 end-to-end (an old unsuperseded explicit decision is never a GC candidate while the same-age derived orphan is), pinned-blocks-retracted (the shared forgotten event stays out of the batch), projection replay determinism across rebuildProjections for observation.reused/claim.archived, and an INV7 archive-file 0600 assertion in the compact apply success test._

- _Knowledge refresh 2026-09-19 (P7 contradiction & consolidation): `bun-sqlite-memory-repository.ts` registers `claim.reinforced` in CANONICAL_EVENT_TYPES + GC_RELEVANT (exclusive, not shared), adds a `claim_dedup` projection (claim_id PK / observation_id index; first-wins per replay keyed on provenance.metadata.claimId 64-hex written by the coordinator for record_decision captures; retraction deletes across forgotten/superseded/corrected/consolidated; cleared+rebuilt with memory_usage) and a bounded `getClaimDedup` (256 rows / 64-id filter) mirrored on the runtime-neutral `MemoryRepositoryV2` boundary as optional `getClaimDedup?`. Retrieval wiring: `ObservationState.reinforced` counter fed to scoreUsefulness (w_reinf=6 — the scorer's first producer), `claim.superseded` edges collected during the fold, contradiction flagging groups LIVE decision/constraint observations by `STABLE_CHUNK_ID_METADATA_KEY` (explicit key, not a 64-hex scan) into `deriveTopicKey` topics via `detectContradictions` and appends `contradiction-suspected` reread entries (first evidence selector, reconcile detail; verified-vs-reread superRefine exempts contradiction-suspected so both live sides surface), and `historicalContext` resolves retracted predecessors to their supersession head (`resolveSupersessionHead` cycle-safe) adding the head's sourceEventId. `sdk coordinator captureToolObservation` for record_decision: derives the claimId from the echoed DTO (kind+text+evidenceSelectors), stores it in provenance.metadata, best-effort `getClaimDedup` lookup — a duplicate reinforces the active claim via `claim.reinforced` instead of a second row (never blocks) — and after the main append emits a best-effort second batch (≤16 deduped sorted `claim.superseded` targets + exactly ONE `observation.reused` mechanism 'cited'). The handler validates the `supersedes` param shape-only and echoes it in the success DTO. Operator `correct()` supersede branch: both targets must belong to the request task, winner must be in the active set, target may be retracted (idempotent re-affirmation)._

- _Knowledge refresh 2026-09-19 (P8 ConceptIndex advisory semantic layer): new self-contained module `cli/src/services/memory-v2/concept-index.ts` — `expandConceptRecall` (never throws; no-embedder/timeout 1500ms/error all degrade; budget 32 new embeddings with the query embedded first; LRU cap 4 model fingerprints with rowid tiebreak; maxResults 8, score DESC + observationId code-point) over `concept-vectors.sqlite` in `<projectRoot>/.openbuff/memory/concept/` (dir 0700, db 0600, PRAGMA journal_mode=DELETE, meta schemaVersion=1 + conceptEmbeddingTextVersion='1'; vectors keyed by (sha256 embedText, fingerprint); embed text = kind+summary+detail normalized, 512 cap). Determinism firewall per SPEC S5: the repository gains an optional injected `recallExpander` (composition root: provider.ts loads indexing.semantic, `createConfiguredEmbedder` from @openbuff/sdk, any failure ⇒ semantics-off); `buildLexicalResult` is now async (single caller), builds a bounded corpus (≤256 active observations), adds the constant-0 `conceptRank` reserved slot to `compareObservations` (ordering-neutral), and appends AT MOST 8 `concept-advisory` entries (score 0, reasons[0].code 'concept-advisory') AFTER the lexical reusableDiscovery slice — never reordering the prefix, never touching the cover gate, freshness, or compaction. Byte-identity is defined over the authoritative view (result minus concept-advisory entries): semantics-off, cache-cold, and warm all produce identical authoritative results; degraded expansion is byte-identical to off. Tests: `concept-index.test.ts` (10) and `concept-firewall.test.ts` (3). Receipt `conceptExpanded` producer deliberately deferred (documented future seam)._

- _Knowledge refresh 2026-09-19 (P7/P8 supporting tests + flake note): store-level P7 tests in `bun-sqlite-memory-repository.test.ts` (claim_dedup build/retraction/rebuild + first-wins, contradiction integration — shared stableChunkId flags both live decisions until superseded, chain-fold replay A→B→C head resolution) and coordinator tests (reinforced on dedup hit, new row when the boundary method is absent, metadata claimId, supersedes second batch). Known pre-existing environmental flake: `bun test src/commands/__tests__/memory-command.test.ts` intermittently aborts at load with tree-sitter `packages/code-map/src/tree-sitter-queries/tree-sitter-c_sharp-tags.scm` parse errors ('Unhandled error between tests'); the file is untouched and git-clean and the suite passes on retry — not caused by memory-v2 work._

- _Knowledge refresh 2026-09-19 (P8 concept vector composite-key fix): `concept_vectors` in `cli/src/services/memory-v2/concept-index.ts` is now keyed by the composite `(embedding_hash, fingerprint)` primary key (matching the documented persisted format "vectors keyed by (sha256 embedText, fingerprint)"), so vectors from different model fingerprints coexist and a fingerprint switch no longer evicts/overwrites the other model's cache (the 4-fingerprint LRU is now real). `openConceptDatabase` migrates existing single-key v1 stores in place (transactional rename → recreate → copy → drop; failure rolls back and degrades to null/semantics-off), bumps `concept_meta.schemaVersion` to '2', and fingerprint-LRU eviction now also deletes evicted fingerprints' vector rows so the store stays bounded. Tests in `concept-index.test.ts`: fingerprint coexistence + switch-back cache hit, legacy v1 migration row preservation, LRU vector pruning; `schemaVersion` assertion updated to '2'._

- _Knowledge refresh 2026-09-19 (P7 mixed-version repair, migration-reviewer wave): store `PRAGMA user_version` bumped 2 → 3 (`SCHEMA_VERSION` in `bun-sqlite-memory-repository.ts`) so a pre-P7 build sharing the file fails closed at its own open (its version check rejects higher stores) — closing the window where its GC selection could archive a `claim.reinforced`-protected observation or its rebuild could leave `claim_dedup` stale; `validateSchemaShape`/preflight accept any version 1..SCHEMA_VERSION. Defense in depth: every open now deletes `claim_dedup` rows whose observation is absent from `memory_claims` (a legacy build's compaction/rebuild truncated projections without maintaining claim_dedup, and a stale row made a later record_decision dedup-hit the deleted observation and silently replace the new decision text with a folds-to-nothing `claim.reinforced`). `claim.corrected`/`claim.consolidated` folds reseed `claim_dedup` from the replacement observation's `provenance.metadata.claimId` (dedup continuity: a duplicate reinforces the surviving correction/consolidation head instead of bloating). `getObservationStatus` fails closed: unreadable/non-object/lifecycle-less `state_json` maps to the new `'unknown'` status (added to `MemoryObservationStatusEntry.status` on the sdk boundary) which supersession-safety callers treat as ineligible — only provably-active rows are supersession-eligible. Enforcing tests: version bump + stale-row reconciliation, corrupted-state fail-closed mapping, dedup continuity across correct/consolidate + rebuild._

- _Knowledge refresh 2026-09-19 (staleness guard touch): the regenerated tool-definition commit for the `record_decision` supersedes param touched `cli/src`; this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-19 (advisory cleanup): `concept-index.ts` drops the dead `queryHash` local (the query is embedded by position `vectors[0]`, never hash-looked-up) and `expandConceptRecall` now computes `modelDigest` once in the wrapper and passes it to `expandConceptRecallInner` instead of recomputing `conceptFingerprint(embed)` twice. No behavior change; concept-index/firewall/provider suites 25/0._

- _Knowledge refresh 2026-09-20 (staleness guard touch): the TUI theme-consistency + picker-polish commit `325709938` touched `cli/src` (borderless run summary, themed `/update` box, rounded BORDER_CHARS on picker screens, theme-surface focus rows, emoji cleanup, diff-viewer/agent-helpers theme colors); this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-20 (eviction telemetry in the status bar): the compaction overhaul's followup work gave the CLI visibility into the deterministic evictor's free reclaim. `common/src/types/print-mode.ts`'s `context_window` schema carries an additive optional `evictedTokens` (per-iteration reclaim; often the ONLY event an eviction iteration produces, since the free reclaim usually prevents an LLM pass entirely). `cli/src/utils/sdk-event-handlers.ts` `handleContextWindow` is the SINGLE accumulation point: the same iteration's amount is also stamped on the compaction status/result events, so those notice writers carry — never add — the total, preventing double-counting. `cli/src/types/chat.ts` `CompactionNotice.evictedTokens` is the turn-cumulative total, and an eviction-only notice (count 0, nothing live) stays observable so the chip can report real work. `cli/src/utils/status-bar-chips.ts` renders an eviction-only turn as `⇲ freed 12k` (secondary tone — informational, not a warning; `⇲ ↧12k` at xs/sm) and a settled count label gains `· freed 34k` at lg only; pending labels are unaffected. Coverage: `cli/src/utils/__tests__/status-bar-chips.test.ts` (eviction-only render at every width, lg-only suffix, pending immunity) and `cli/src/utils/__tests__/sdk-event-handlers.test.ts` (accumulation, no-write on garbage values, no-double-count across the three event types)._

- _Knowledge refresh 2026-09-20 (staleness guard touch): the regenerated tool-definition mirror commits `c463d5edd` and `09843377f` (the `recall_context` query-description reword propagated into all four generated mirrors, including `cli/src/data/initial-agent-type-sources.generated.ts`) touched `cli/src`; this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-21 (staleness guard touch + list_jobs ownership): this branch's `run.ts` change scopes background-job ownership by the stable per-process session seed (`getTrustedSessionClientId()`) instead of the per-run `promptId`, so `list_jobs`/`check_job`/`kill_job`/`read_logs` keep working across consecutive turns of one CLI session; `sdk/src/__tests__/run-list-jobs-gate.test.ts` now seeds gate rows with that same owner. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-09-25 (grouped discovery rendering): `code_search`, `glob`, `list_directory`, and `query_index` tool output no longer dumps flat numbered lists. The new shared renderer `cli/src/components/tools/discovery-results.tsx` provides `CollapsibleGroup` (clickable `Button` header with `▸/▾` toggle, count badge, 3-entry preview with `… N more` expand affordance), `statusGlyph` (✓ success / ✗ error / ⟳ running; `ready` counts as success), `shortenPath` (results shown relative to the search `cwd`), and `HighlightedContent`/`splitPatternSegments` (pattern matches emphasized in `theme.primary` bold via a try/catch regex with a case-insensitive literal fallback and a 200-char/1000-segment safety cap). `code-search.tsx` parses both the grouped `Found N matches` format and raw ripgrep `path:123:content` lines into per-file groups (bounded at 250 matches) with a `Search "pattern" in cwd — N matches in M files ✓` header; unparseable output falls back to `DiscoveryOutput` with its new `showHeader={false}` prop (dropping the redundant Status/Scope lines). `glob.tsx` groups files by directory (`Glob "*.ts" in src — 2 files in 1 dir ✓`). `list_directory.tsx` renders one collapsible group with a `Nd/Nf` badge and defensively filters `null`/non-object/blank-path `directories` entries. `query_index` keeps its rich per-result details but replaces the always-on `Status:` line with a header glyph plus a muted `State:` line only for non-ready states, and colorizes result paths in `theme.directory`. Group collapse state is per-render (component-local `useState`), so expansion does not persist across re-renders of restored sessions._

- _Knowledge refresh 2026-09-25 (staleness guard touch): the M4-S6/M5-T7 sweep plus the `cli/src/commands/index-command.ts` `waitUntilReady` return-type widening (`Promise<void | boolean>`, real IndexManager returns a boolean readiness flag while mocks return void) touched `cli/src`; this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- \_Knowledge refresh 2026-09-27 (async diff stats): `cli/src/utils/git.ts` gained `getDiffStatsAsync` (execFile, no shell) and the extracted pure `parseDiffStatsPorcelain` (working-tree vs staged status precedence, untracked/rename/copy mapping, ignored/clean exclusions); `chat.tsx` refreshes diff stats off the render thread with an `AbortController` + cancelled flag so late results after unmount never call setState. Pinned by `cli/src/utils/__tests__/git.test.ts` (18 tests covering every porcelain branch plus the null-repo paths).
- _Knowledge refresh 2026-09-27b (X-1 regenerated mirrors): `cli/src/data/initial-agent-type-sources.generated.ts` was regenerated with `bun run generate-tool-definitions` after the X-1 mapper change (silent-`any` fallback now throws; improved 3d-asset param type emission); the pre-push `check:ci-local` Step B enforces these mirrors stay byte-identical to the generator output. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-03 (P3 semantic code intelligence staleness guard touch): the P3 roadmap commit landed cli/src changes — NEW `cli/src/components/tools/language-intelligence.tsx` renders the four language-intelligence tool results (go-to-definition, find-references, hover-type, workspace-symbol) reusing the shared `statusGlyph`/`shortenPath` discovery helpers with 1-based line/column display and a settled '–' glyph for the unavailable state, registered in `cli/src/components/tools/registry.ts` (pinned by `__tests__/registry-metadata.test.ts`); the regenerated `cli/src/data/initial-agent-type-sources.generated.ts` mirror carries the new public tool schemas. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-04 (deep-audit remediation staleness guard touch): commit `02eab54de` (fix: remediate deep-audit findings across security, correctness, and performance) landed cli/src changes — `cli/src/cli-args.ts` and `cli/src/index.tsx` extended arg parsing/dispatch, `cli/src/commands/run-command.ts` and `cli/src/serve-command.ts` hardened the headless/serve commands, NEW `cli/src/services/deferred-registries.ts` adds registry readiness gates, and `cli/src/utils/` gained hardening in `payload-sanitizer.ts`, `terminal-images.ts`, `terminal-notify.ts`, `tree-sitter-client.ts`, `trusted-roots.ts`, and `turn-snapshots.ts` (plus their `__tests__` suites and the regenerated `cli/src/data/initial-agent-type-sources.generated.ts` mirror). This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-04b (check:ci-local gate remediation staleness guard touch): commit `221bb2455` (fix: clear check:ci-local gates blocking the roadmap branch push) touched cli/src — `cli/src/__tests__/deferred-registries.test.ts` converted its two full-replacement `mock.module` calls (local-agent-registry, skill-registry) to the spread-real-exports pattern (snapshot via `...(await import(...))` captured before registration, spread first in each factory), clearing the guard:mock-module Step F findings. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-04c (test-infra mock-leak + ACP test staleness guard touch): the CI-gate remediation landed cli/src + sdk/src test changes. `cli/src/__tests__/deferred-registries.test.ts` now arm-gates its `../utils/local-agent-registry` / `../utils/skill-registry` / `../utils/logger` mock overrides behind `registriesArmed` (armed in `beforeEach`, disarmed in `afterEach`), so they record only while this suite runs and otherwise delegate to the real exports frozen in pre-registration snapshots — a leaked `initializeAgentRegistry` recorder was breaking sibling `local-agents.test.ts` (28 failures) and an unconditional partial logger (warn/error only) was breaking `tree-sitter-client.test.ts` with `logger.debug is not a function`. `cli/src/utils/__tests__/tree-sitter-client.test.ts` arm-gates its `fsMock.existsSync` markdown_inline asset-hiding override behind `hideMarkdownInlineAssets` (cleared in the top-level `afterAll`) and resets the shared tree-sitter singleton in the `getTreeSitterDataPath` suite's `beforeEach` (the earlier `getSharedTreeSitterClient` suite leaves `clientCreationFailed` cached, so `getSharedTreeSitterClient()` returned null). `sdk/src/services/acp/__tests__/ext-methods.test.ts` registers each queried session via `loadSession` before `extMethod` (the `assertOwnedSession` gate rejects unregistered ids with -32602 before the ext-v1 dispatcher) and `sdk/src/__tests__/acp-agent-p1t2.test.ts` keeps its 16 sessions active (in-flight turns) so the 17th is rejected with `limit_exceeded` under §12.6 LRU. Covered by sdk 2218/0, cli 3588/0 (clean exit), agents 1282/0, common 1534/0 + all typechecks. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

## 2026-10 tree-sitter grammar memoization

- `packages/code-map/src/languages.ts` caches the language and parser before loading the tag query. A missing or invalid query leaves the grammar available for syntax checks but reports unavailable symbol extraction. Standalone releases anchor grammar and query lookup to the manifested asset directory selected by `cli/src/pre-init/tree-sitter-wasm.ts`; a valid absolute `CODEBUFF_WASM_DIR` overrides the grammar directory only. A missing asset in a manifested release does not trigger the pinned repair reserved for legacy wrappers.

- _Knowledge refresh 2026-10-08 (harness audit remediation staleness guard touch): commits on `feat/polyglot-reaudit-roadmap` touched `cli/src` — `cli/src/chat.tsx` gained a null guard before `customEvent.detail` destructuring in `handleFollowupClick`, `cli/src/utils/message-block-helpers.ts` was hardened, and `cli/src/utils/mention-helpers.ts` / `cli/src/components/blocks/user-content-copy.tsx` received performance fixes. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._

- _Knowledge refresh 2026-10-17 (staleness guard touch): the maxMissingOutputRetries knob commits (`dfa0520de` schema/SDK/CLI/runtime wiring plus tests and docs, `4e0df3d38` regenerated `initial-agent-type-sources.generated.ts` after the agent-definition `hitStepCap` mirror edit) and the `OPENBUFF_MAX_MISSING_OUTPUT_RETRIES` env fallback in `cli/src/utils/create-run-config.ts` `resolveMaxMissingOutputRetries` touched `cli/src`; this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-18 (staleness guard touch): commit `2a90e3672` (chore: regenerate tool definitions for task-memory sessionScoped evidence field) touched `cli/src/data/initial-agent-type-sources.generated.ts` (embedded toolsSource updated after `df948c068`'s `sessionScoped` evidence-param addition); this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-18b (staleness guard touch): commit `77892e195` (test(cli),docs: refresh ToolBranch fallback fixture + record live tmux exercise lessons) touched `cli/src/components/__tests__/tool-branch-fallback-markdown.test.tsx` — the ToolBranch fallback-render fixture now exercises the fallback path via `web_search` because `recall_context`/`list_jobs`/`check_background_agent` have since gained registered CLI components, so the old `recall_context` fixture no longer reached ToolBranch; verified 2/2 pass under the dev-mode render-test convention (skips under NODE_ENV=production by repo convention); the companion live-exercise lessons live in `cli/tmux.knowledge.md`. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-10-18c (staleness guard touch): the edit-blocks default-flip regenerated `cli/src/data/initial-agent-type-sources.generated.ts` (embedded toolsSource now carries the `OPENBUFF_EDIT_BLOCKS`-default-on block-format string arm on EditTransactionParams) and the flip commit also touches `cli/src/data` whenever the generator reruns; this entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-11-01 (tool-renderer polish + regenerated type mirrors staleness guard touch): touched `cli/src` — (1) `cli/src/components/tools/set-output.tsx` now reads `getToolOutputRecords(toolBlock.outputRaw)` for an `ignored` record and renders the header as `output ignored` with the record's message in the muted tone, instead of claiming the output was set when the runtime deliberately discarded a redundant receipt; the `core.message` line is suppressed in that case so the ignored explanation is not contradicted. `cli/src/components/tools/human-result.tsx` keeps `DetailRowProps.monospace` as a documented `@deprecated` no-op (DetailRow rows render in the default theme font; the prop stays on the exported props so callers spreading a shared row-options object keep compiling) — drop it only in a clearly marked breaking release. (2) Test-infra: `cli/src/components/blocks/__tests__/code-block.test.tsx`, `cli/src/utils/__tests__/opentui-syntax-style.test.ts`, and `cli/src/utils/__tests__/tree-sitter-client.test.ts` capture the REAL `SyntaxStyle`/`TreeSitterClient` handles before the mocks install and destroy per-fixture clients rather than the module singleton, so a suite can no longer dispose another suite's shared client. (3) `cli/src/data/initial-agent-type-sources.generated.ts` was regenerated by the repository-root `bun scripts/generate-tool-definitions.ts` after the common tool-param contract changes (check_job `cursor`, code_search `-l` allowance, run_targeted_validation `artifact_kinds` labelling, update_plan_status `currentTask` selection wording) — never hand-edit it. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-12-02c (merge of main into feat/base2-prompt-slimming, staleness guard touch): `cli/src/utils/output-catalog.ts` titles every agent entry `<agent name> · captured output` (both the block and message paths, and the retained-document builders); `cli/src/utils/__tests__/output-document.test.ts` now asserts that full title instead of the bare agent name, which #94 merged red. This entry keeps `cli/knowledge.md` newer than its sibling `src/` for the pre-push memory-drift guard._
- _Knowledge refresh 2026-12-05 (workspace navigation integration timing): `cli/src/__tests__/workspace-navigation.integration.test.ts` now allows the restored transcript's asynchronous follow-to-bottom scroll animation to settle before sending `PageUp`. This removes a slow-runner race where the paging key was consumed while the initial restore follow was still active; the workspace navigation fixture passes repeatedly across both local restore and attached-seat scenarios._
- _Knowledge refresh 2026-12-07b (workspace index CI correction): ignored-path checks now use the established Git observation path plus a bounded `.gitignore` fallback for unusual literal names, while added-file unstage publication remains explicit and cross-platform. The full workspace index suite passes locally._
- _Knowledge refresh 2026-12-07c (workspace index CI correction): the ignored-path Git probe uses the established `./`-prefixed, non-literal check-ignore invocation so unusual glob-like and newline-containing filenames work consistently across Linux, macOS, and Windows; the bounded `.gitignore` fallback continues to reject direct ignored-file staging._
- _Knowledge refresh 2026-12-13 (repository intelligence & six-layer memory v8): `cli/src/services/memory-v2/bun-sqlite-memory-repository.ts` and `cli/src/services/memory-v2/six-layer-projection-store.ts` add staged `/memory restore --apply` schema/FTS5/project verification with automatic `safetyPath` rollback, isolated sibling v7→v8 cutover rehearsal (`cli/src/services/memory-v2/intelligence-migration.ts`), forgotten-record projection immunity, and episode/preference/strategy preservation across `rebuildProjections()`. `cli/src/utils/index-dir-watch.ts`, `cli/src/utils/index-workspace-watcher.ts`, and `cli/src/utils/codebuff-client.ts` wire recursive moved-directory watch seeding, sticky cap-drop coverage reporting, and `openbuff.json` `intelligence` options._
- _Knowledge refresh 2026-12-13b (Windows FFI `GetLastError` JIT tier-up guard in `editor-private-storage.ts`): `cli/src/editor/editor-private-storage.ts` captures `kernel.GetLastError()` immediately before entering `nativeError` (avoiding JSC DFG function-entry JIT tier-up resetting `TEB->LastErrorValue` to `0`) and maps clobbered `Win32 0` failures on `CreateDirectoryW` / `CreateFileW(CREATE_NEW)` when `GetFileAttributesW` confirms an existing entry to `183` / `80` (`EEXIST`), preserving exclusive creation and subsequent owner/DACL verification._
- _Knowledge refresh 2026-12-13c (Windows short-TEMP ancestor canonicalization in `workspace-review-queue.ts`): `cli/src/workspace/workspace-review-queue.ts` verifies lexical ancestry above `profile` for reparse points on Windows and walks from `realpathSync.native(parent)` so `nativeWindowsPrivateAcl` handle final-path checks succeed when `os.tmpdir()` contains 8.3 short DOS segments such as `RUNNER~1`, while still refusing symlinks or junctions at `profile`, `state`, `review-queue`, or the SQLite database/journal; `cli/src/workspace/__tests__/workspace-review-queue.test.ts` awaits an explicit admission marker before killing the child process cross-platform._
- _Knowledge refresh 2026-12-13d (host-appropriate synchronous recovery p95 budget in `editor-pane.test.tsx`): `cli/src/components/workspace/__tests__/editor-pane.test.tsx` keeps the 50 ms p95 frame ceiling when `OPENBUFF_WORKSPACE_BENCHMARKS=1`, 100 ms on Linux, and 1000 ms (30 s test timeout) on virtualized macOS/Windows runners where each typed frame executes synchronous SQLite `FULL` rollback-journal flushes (`F_FULLFSYNC` / `FlushFileBuffers`) and per-operation native ACL checks, while preserving `materialized === 0` and `O(log N)` segmented-unit assertions._
- _Knowledge refresh 2026-12-13e (fast-import rename chain in `workspace-git-navigation.test.ts`): `cli/src/workspace/__tests__/workspace-git-navigation.test.ts` builds the 85-commit Unicode rename-chain fixture via a single `git fast-import` stream instead of 257 sequential `git.exe` spawns so Windows CI runners stay well within the test timeout while exercising the identical Git commit/tree graph._
- _Knowledge refresh 2026-12-13f (deterministic async settlement in `extensions-screen.test.tsx`): `cli/src/components/__tests__/extensions-screen.test.tsx` polls rendered frames until `ExtensionsManager` reload, MCP probe, and `Saved gh` persistence settle instead of assuming a single 20 ms timer tick completes disk writes on virtualized macOS runners._
- _Knowledge refresh 2026-12-25 (Windows git-revision test timeout parity): extended the remaining four git-spawning tests in `cli/src/workspace/__tests__/workspace-git-revisions.test.ts` to 20 s to match the other tests in the file and prevent 5 s Bun default timeouts on Windows CI._
