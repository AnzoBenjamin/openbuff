# Fresh-inspired Files, Changes, and unified CLI — implementation plan

Status: **P0–P9 delivered for supported local workflows. P10 and P11 have Linux implementations with platform and human acceptance still open.** The [delivery table](#6-delivery-packages-dependencies-and-completion-gates) is the current package status. Platform receipts below apply only to their recorded source commits and capabilities, not to later working-tree changes. A delivered workflow is not a release sign-off or a measured usability gain. All new code is independently implemented.

Delivered: `/files`, bare `/changes`, Chat/palette/Workspace entrypoints, lazy one-directory navigation, bounded UTF-8/binary previews, current staged/unstaged/untracked/conflict Git captures, responsive list/detail panes, refresh, focused capture inspection, and keyboard-selected source/diff context staged into the existing composer as an immutable text attachment. The attachment includes project/path/line range/capture revision/limited-capture notice, is capped at 32 KiB, preserves an existing prompt and other attachments, and is not sent automatically. Existing `/changes <args>` and `/diff` behavior remains available. Attached hosts have no local-files fallback.

P0 verification: CLI typecheck and source `--help` passed; 74 focused mounted-shell/browser/controller/command/viewport/recovery checks passed. The canonical CLI suite passed with **5,207 passed, 336 skipped, zero failures across 365 files**; the native UI schedule passed with **359 passed, zero skipped/failed across 66 suites**. Two owned Linux tmux integration tests passed with 39 assertions, covering the four-size matrix, settled transcript anchor, exact mid-draft cursor insertion, retained attachments and zero provider requests. Mounted fixtures additionally cover real harness-approval denial, question/Permissions preemption, an open reader returning after a question, retained source selection, palette return, dock focus and a same-frame question-before-Enter guard. Logs: `/tmp/openbuff-p0-cli-final.log`, `/tmp/openbuff-p0-native-final.log`, `/tmp/openbuff-p0-focused-final.log`, `/tmp/openbuff-p0-terminal.log`, and `/tmp/openbuff-p0-typecheck.log`. Earlier read-only service checks and their independent read-boundary review remain baseline evidence; they do not certify unrelated platforms or later roadmap packages.

Current P1–P3 implementation: generation-bound directory pagination; shared Hidden/Ignored settings with nested `.gitignore`; cancellable path/full-file literal search including version-bound dirty buffers; bounded indexed ranged documents; reveal/reorder, 32 preview/pinned tabs and 128 metadata-only history entries; wrap/horizontal navigation, find-next/previous, bookmarks and immutable source ranges. Complete captures ≤256 KiB can be edited using a persistent balanced rope with UTF-16/UTF-8/line/grapheme indexes. Undo retains the newest transactions within separate 100-transaction/8 MiB budgets; larger documents remain explicitly read-only. Current/project replacement previews exact text, revalidates disk and live slots, and records per-buffer undo without automatic saving. Dedicated New/Save As/Move/Delete operations use the existing mutation authority. Recovery synchronously commits accepted edits on Linux, survives SIGKILL, lists drafts at startup, isolates writer drafts and retains failed pending writes. Save/Keep recovery/Cancel protects close/exit and conversation/project/attach transitions. Native saves and file operations were executed against a rebuilt real Linux daemon.

Language actions use a separate lazy editor-owned multiplexer, exact document captures, cancellation and explicit requests. Symbols/diagnostics/definition/references navigate explicitly. Completion, formatting, rename and text-only code actions require version-bound previews, then guarded buffer apply and a separate save. Real fake-server subprocess tests exercise synchronization, stale replies, diagnostics, encodings and multi-file edits. Refactors require retained synchronized targets; server commands and resource operations are refused. Dirty text is never saved for analysis and browsing never starts/installs servers.

P1–P3 authority and platform acceptance: all three desktop platforms have editor receipts for guarded saves, private dirty-buffer recovery, file operations and abrupt restart. The [native-daemon integration matrix at `99dd25527`](https://github.com/AnzoBenjamin/openbuff/actions/runs/47997693734) also ran on Linux, macOS and Windows, including the subsequent macOS transaction implementation. Windows native mutations require assigned `SeSecurityPrivilege`; Windows Git landing/snapshot publication and populated POSIX legacy imports are separate backend capabilities. Unsupported operations refuse rather than switching writers. Large text remains read-only; refactors require synchronized retained buffers; project replacement refuses incomplete coverage. P4–P7 add comparison, review and guarded Git mutations on supported checkouts.


## 1. Product outcome

Openbuff becomes a complete terminal coding workspace: direct the agent, browse and edit source, review changes, run tools, and move among tasks without opening another IDE. Add **Files** and **Changes** as first-class destinations alongside **Chat**, with persistent access to the same conversation and running agents. Bring Fresh's strongest interaction and architecture ideas into the rest of the CLI as well.

The complete target includes a real editor, language intelligence, precise Git review and staging, agent-linked review comments, terminals, a workboard/attention queue, durable recovery, and remote workspaces. Deliver this in independently useful increments; read-only file browsing is the first slice, not the final scope.

### Primary workflows

1. Chat → open a referenced file at its exact line → inspect or edit → return to the original draft and transcript position.
2. Files → fuzzy-open or search → select source lines → attach them to the current composer → ask the agent → inspect the resulting changes.
3. Changes → review staged/unstaged/branch changes → comment on a line/hunk → send selected comments to the agent → compare the new revision → explicitly resolve/review/stage.
4. Edit locally while an agent works → detect a disk revision change → compare base/local/disk → deliberately merge or reload without silently overwriting either version.
5. Switch to another task/worktree → preserve the first task's buffers, drafts, review state, and owned jobs → return without restarting work.
6. Notice an approval, failed task, or completed agent → jump to the exact item needing attention → return to the previous view.
7. Detach/restart/reattach → recover drafts and layout, distinguish retained observations from verified live work, and never replay uncertain effects.

### Delivery boundaries

- Keep OpenTUI/React as the terminal renderer and the existing SDK/runtime as the execution authority. Extend existing Rust/native infrastructure only behind explicit service interfaces where profiling establishes the need.
- Human edits, AI edits, unsaved editor buffers, Git index changes, captured tool diffs, and validation evidence remain distinct data sources.
- Preserve chat-first startup, current provider/BYOK routing, queue semantics, F7 Workspace, F8 Agents, F9 Extensions/setup, and F10 Jobs.
- Navigation does not send prompts, start workers, install language servers, acquire mutation authority, or replay jobs.
- A completed agent run is eligible for review; it is not automatically human accepted, validated, staged, or committed.

## 2. Reference baseline and borrowing policy

Reference: [sinelaw/fresh](https://github.com/sinelaw/fresh), pinned to [`c3b9259846fd8a81fe05c9ddfe8a5cff65ba5411`](https://github.com/sinelaw/fresh/commit/c3b9259846fd8a81fe05c9ddfe8a5cff65ba5411). Pin implementation research and design comparisons to this revision so the plan remains reproducible.

Fresh declares GPL-3.0-or-later; Openbuff declares Apache-2.0. Default to independently implementing observable behaviors and architectural ideas. Do not copy Fresh source, translated implementations, fixtures, themes, or assets into the Apache codebase. Direct incorporation or distribution of Fresh components needs a separate license/distribution decision. The default plan does not depend on that decision.

### Source-backed reference map

Paths in this table are relative to the pinned Fresh repository. Implementation inspection establishes patterns, not executed correctness or performance. Documentation-only features are labeled accordingly.

| Fresh area / evidence | Adopt and improve in Openbuff | Delivery |
| --- | --- | --- |
| `docs/architecture.md`: intent/actions vs undoable events, strict input dispatch, buffer/view separation, asynchronous work off the frame loop | Typed commands, explicit focus owner, shared buffers with per-pane view state, one edit-application boundary | P0–P3 |
| `docs/features/file-explorer.md` (documented): preview tabs, promotion, reveal, natural sort, shared ignore filters | Lazy tree, preview/pinned tabs, stable reveal, explicit hidden/ignored/binary scopes across explorer and search | P1–P2 |
| `crates/fresh-editor-core/src/model/piece_tree.rs`, `crates/fresh-editor-core/src/model/buffer/mod.rs`, `docs/internal/search-and-diff.md` | Bounded/ranged document engine with indexed byte-to-line mapping, clean-chunk eviction and separate dirty/undo budgets; independent implementation and benchmarks | P2–P3 |
| `crates/fresh-editor/src/input/router.rs`, `docs/internal/input-keybindings-actions.md` | Pure routing decisions, deliberate fallthrough/blur/cancel outcomes, terminal calibration distinct from rebinding | P0, P9 |
| `docs/internal/buffers-splits-undo.md` (documented) | Per-pane views and role-tagged utility dock; file opens target the last eligible editor pane | P0–P3, P8 |
| `docs/internal/config-themes-settings.md` (documented) | Effective value/source, reset-to-inherit, safe invalid-config handling, chord capture and binding replacement | P9 |
| `crates/fresh-editor/plugins/git_explorer.ts`: NUL-safe paths and coalesced refresh | Shared revisioned Git model; separate staged and unstaged badges; explicit nested repository roots | P1, P4 |
| `docs/features/git.md` (documented): range/stash review, comments, notes, exports | Snapshot-bound review threads, agent handoff, exact historical diff identity, outdated anchors, faithful export | P4–P5 |
| `crates/fresh-editor/tests/e2e/plugins/review_diff_line_staging.rs`: real-index assertions | Hunk/line staging acceptance must inspect actual index and unchanged neighboring lines | P6 |
| `crates/fresh-editor/plugins/git_grep.ts`, `git_find_file.ts` | Cancellable scoped search; distinguish tracked/workspace/all-files; disclose result caps | P2 |
| `crates/fresh-editor/plugins/git_log.ts`, `git_blame.ts`, `live_diff.ts` | Paged history, cache by repository/blob, disk/HEAD/ref baselines, mapped historical navigation | P4, P7 |
| `crates/fresh-editor/plugins/merge_conflict.ts`: resolution UI; incomplete conflict index/alignment helpers | Implement explicit base/ours/theirs/result alignment; whitespace-exact resolution, no guessed block selection | P7 |
| `crates/fresh-editor/plugins/workboard/{model,sources}.ts` | Source-qualified task projections, attention queue, human review separate from machine completion | P9 |
| `crates/fresh-editor/plugins/orchestrator/dock_store.ts` | Stable task/workspace identity, pins/groups and activity ordering that does not jump on every output chunk | P9 |
| `crates/fresh-editor/src/app/orchestrator_persistence.rs`, `docs/features/session-persistence.md` | Cheap record recovery, lazy connection, independent layout/dirty-content recovery; explicit detach vs stop | P3, P10 |
| `crates/fresh-editor/src/services/terminal/manager.rs` | Transcript continuity bound to execution generation, bounded exit draining, separate close/stop/restart | P8 |
| `crates/fresh-editor/plugins/orchestrator/{lifecycle,ssh}.ts` | Explicit cleanup lifecycle, remote identity and SSH connection UX without widening management permissions | P9–P10 |

Known reference limits to surpass: sampled blame parent navigation does not remap renames/line changes; sampled conflict helpers contain unfinished mapping; comment persistence/reanchoring was documented but its full implementation was not verified. Fresh's documented search retains visited chunks, so lazy opening alone does not establish a resident-memory bound. Its search internals document stale-offset and undo limitations in repeated project replacement; Openbuff must use versioned replacement transactions and preserve undo. Oversized text must not be mislabeled binary. Fresh's advertised multi-gigabyte behavior is a design target to benchmark independently, not an inherited Openbuff capability.

## 3. Openbuff baseline and concrete integration points

| Existing code | Reuse / required change |
| --- | --- |
| `cli/src/{index.tsx,app.tsx,chat.tsx}` | Retain one live session owner. Extract workspace presentation from the large Chat integration boundary; avoid a new parallel runtime or more overlay booleans. App retains guarded conversation/project switching. |
| `cli/src/utils/workspace-navigation.ts` | Extend typed routes and stable return frames. Existing bounded transient memory owns selections/drafts, not model history. Existing route depth and draft limits need explicit handling. |
| `cli/src/hooks/{use-chat-keyboard,use-terminal-layout,use-terminal-dimensions}.ts`, `cli/src/utils/keyboard-actions.ts` | Centralize pane/modal dispatch, shared dimensions, active context, and discoverable shortcuts. |
| `cli/src/components/output-reader-screen.tsx`, `cli/src/state/output-reader-store.ts`, `cli/src/utils/{output-document,output-catalog}.ts` | Reuse retained-output inspection and logical anchors. Current `OutputDocument` requires synchronous `text: string`; introduce a separate ranged document port rather than pretending it already supports async large files. |
| `cli/src/components/tools/diff-viewer.tsx` | Reuse native diff rendering and visual hunk navigation. Its tolerant parser is presentation-only; mutation patches require an exact patch model preserving EOF/EOL/mode information. |
| `cli/src/{state/chat-store.ts,types/store.ts}`, `cli/src/utils/{pending-attachments,attachment-document}.ts`, `cli/src/hooks/use-send-message.ts` | Extend attachments with typed immutable source/diff/review selections; use existing composer and enqueue-time snapshots. Preserve old image/text/file attachments and saved captures. |
| `cli/src/commands/command-registry.ts`, palette in `cli/src/chat.tsx` | Today `/changes` runs short Git status while palette Changes browses captured diffs/receipts. Unify the bare destination while retaining argument forms and a separately named Captured changes reader. `/diff` compatibility remains explicit. |
| `cli/src/project-files.ts`, `common/src/project-file-tree.ts` | Reuse project identity and ignore policy. Full traversal with a 10,000-file cap is not a lazy explorer or complete large-repository inventory. Viewer inventory must include binary assets as entries. |
| `sdk/src/services/repository-identity.ts`, `sdk/src/tools/git-status.ts` | Reuse canonical repository/worktree identity and bounded admitted Git processes; build on porcelain v2 `-z` basis observation. Do not use lightweight `.git` ancestor detection as mutation authority. |
| `cli/src/utils/index-{workspace-watcher,dir-watch,dir-watch-worker}.ts` | Reuse watcher constraints/coalescing concepts, not a second unbounded recursive watcher. Define a shared invalidation subscription and focus/manual reconciliation fallback. |
| `sdk/src/services/{workspace-mutation-broker,repository-authority-client,semantic-workspace-text}.ts` | Guard human saves/refactors with selected TS/native authority, exact bytes and receipts. Do not bypass authority via `fs.writeFile` in UI components. |
| `sdk/src/services/lsp-multiplexer.ts` | Reuse server registry, admission, framing, timeouts and lifecycle. Add editor version/dirty-buffer synchronization; current disk-authoritative semantic operations are not automatically valid for unsaved buffers. |
| `sdk/src/services/reviewed-git-commit.ts` | Reuse exact reviewed-delivery concepts where applicable. It is not an arbitrary hunk staging or ordinary user-index commit API. |
| `cli/src/components/{workspace-screen,agent-activity-screen,workspace-jobs-screen,managed-workers-screen}.tsx` and SDK worker/job services | Extend common projections and navigation. Preserve exact actor/run/job controls and platform/capability restrictions. |

Related plans: `docs/design/cli-overhaul/PLAN.md` and `.agents/sessions/orchestration-ux-follow-up/PLAN.md`. Merge overlapping focus, draft, navigation, and status work into their existing boundaries; do not implement competing route stores or duplicate observers. Existing local modifications in agent rendering and event handling are outside this plan's edits.

## 4. Interaction design

### Workspace shell

Top identity/navigation row: **Chat · Files · Changes**, current project/worktree/branch, and a compact attention indicator. Existing Workspace/Agents/Jobs remain reachable through their established shortcuts and palette. Make Files/Changes available as clickable actions, slash destinations and palette commands; choose new default keys only after conflict and terminal-compatibility tests. Do not take Ctrl+P or F7–F10 away from current users.

Wide Files layout:

```text
Project / worktree / branch       Chat  [Files]  Changes       Needs you: 1
┌────────────────┬────────────────────────────────┬──────────────────────┐
│ Explorer       │ tabs: app.ts   config.ts        │ Current conversation │
│ quick filter   │ breadcrumb / symbols            │ agent progress       │
│ lazy tree      │ source editor                   │ recent response      │
│ Git badges     │ lines / find / selection        │ composer + context   │
└────────────────┴────────────────────────────────┴──────────────────────┘
Active pane · source position · saved/modified · contextual commands
```

Wide Changes layout: repository/scope + changed-file rail → diff body → optional agent or comments rail. Opening a history diff or comment does not replace the live working-tree basis silently. Allow hiding rails, maximizing one pane, vertical/horizontal editor splits, adjustable ratios and resetting layout.

Proposed geometry, validated through prototypes: ≥150 columns and ≥28 rows permits three panes with a readable agent pane; 100–149 columns typically uses list/detail with an agent toggle; 80–99 uses one main content pane with temporary navigation; 60×18 uses compact one-pane navigation. Use available cell budgets and minimum pane sizes, not width labels alone. Collapse optional panes before losing the primary content or Back action; retain their state through resizing.

One focus owner handles each key. Priority: exact pending approval/question → modal/find/palette → active pane → eligible global navigation. Text-input keys never leak to an unfocused composer. Escape unwinds local scope before any run interruption. Do not introduce a globally captured bare letter that can consume editor typing.

### Files

- Lazy, virtualized directory tree; folders first, natural sorting, stable expansion; optional compact folder chains, sticky ancestors and explicit reveal-active-file.
- Quick Open with path-aware fuzzy ranking and recent files; use the same path inventory and scope labels as project search. Preview on selection, pin on Enter/edit, close/pin/reorder tabs; Back/Forward navigation history and bookmarks. Preserve project-search query, results selection and scroll on return; explicitly include or exclude unsaved buffers, with version-bound hits.
- File-open actions target the last eligible editor pane, never whichever terminal, Problems dock or chat panel happened to receive focus most recently. One role-tagged utility dock can host search, diagnostics, quickfix and terminal output.
- Syntax, stable source line numbers, wrap toggle, horizontal scroll, Go to line/symbol, find-next/previous, select/copy line/range, breadcrumbs and outline.
- Binary, image/asset metadata, symlink, missing, unreadable, unsupported encoding and oversized text each have useful distinct states. Reuse existing safe image/3D inspection where supported.
- Full editing: undo/redo grouped transactions, selection, indentation/comments, clipboard, find/replace and previewed multi-file replace, multi-cursor/block selection, formatting and LSP actions. Project replace revalidates every hit's document version, includes unsaved-buffer ownership, records undo in the affected buffers, and reports partial/conflicted application; a repeated replace never reuses stale offsets.
- Explicit dirty/saving/saved/conflicted state; close/switch/exit protect unsaved buffers. Save As/new/rename/move/delete use dedicated operations; trash/recovery is offered only where the host actually supports it.

### Changes

- Explicit scopes: Working tree (unstaged + untracked), Staged, Combined HEAD→disk, Branch comparison (merge-base…selected ref), Commit, file History/Blame, and later Stash review. Show exact base and target identity; unsaved buffers remain a separate comparison.
- Group conflicts/staged/unstaged/untracked; a file can appear in more than one group. Show rename source/target, binary/mode-only changes, and submodule boundaries honestly.
- Unified default, split view when both columns fit; line numbers, intraline change highlight, hunk/file next/previous, context folding/expansion, find, file filters, optional whitespace display. Whitespace-ignore is a viewing option, never the mutation patch basis.
- File/hunk/line stage and unstage; guarded discard with exact preview and retained recovery basis; staged-content commit preview and explicit commit action. Branch switching, stash apply and history rewrite are separate later commands with dirty-state checks.
- Comments anchored to old/new sides and exact revisions; review-wide notes, unresolved filter, viewed/unviewed by revision, replies and explicit resolution. Markdown/JSON export retains snapshot identity and outdated anchors.
- Review verdict, agent completion, mutation outcome and validation remain separate. Show tests/reviewer results only when tied to the exact file/tree revision; new edits invalidate relevant evidence.

### Selection and agent handoff

“Ask about selection”, “Explain change”, and “Request revision” stage context and a suggested prompt in the existing composer. They do not send immediately. Preserve any existing draft using insert/append or a reviewable choice rather than replacing it.

Each attachment carries repository/worktree and conversation destination, source kind, path(s), exact revision/hash/blob IDs, source range or diff side/hunk, bounded captured bytes, and truncation metadata. Unsaved content is labeled as such. Queueing freezes those bytes and mode. Subsequent disk changes show that the capture is historical; Refresh is explicit and creates a new capture.

Attachments are evidence, not read-before-edit capabilities. An agent must obtain normal fresh authority before editing. “Send selected review comments” includes exact threads + relevant diff snapshots. Record resulting run and mutation receipts on the threads; do not auto-resolve threads because a run ended or the text moved.

## 5. Architecture and invariants

### Service and state boundaries

Introduce small typed modules; proposed names are illustrative and should follow local conventions:

- `cli/src/workspace/`: controller, route frames, pane layout/focus, read projections and command adapters.
- `cli/src/components/workspace/`: shell, navigation, Files/Changes surfaces and shared list/detail chrome.
- `cli/src/editor/`: document/buffer store, per-pane views, edit transactions, selections and recovery adapters.
- `sdk/src/services/workspace-files.ts`: admitted directory listing, metadata, bounded/ranged snapshots and guarded saves through existing authority.
- `sdk/src/services/workspace-git.ts`: consistent status/diff/history observation; separate typed mutation entrypoints.
- `sdk/src/services/workspace-review.ts`: review snapshot/thread storage and version-aware anchors.
- `common/src/types/`: shared versioned contracts only where transport/SDK consumers require them; UI-only layout does not belong in common.

Keep text storage/editor engine renderer-independent. The same document can back two panes with independent viewport/wrap/find; a current file document and a captured historical output remain different objects. Cache keys include backend/worktree, path or blob, revision and relevant parse options.

### Versioned documents and concurrency

- Small files can use a bounded in-memory representation first. The complete editor uses an indexed rope/piece-tree style store with undo transactions, versioned ranges and byte/UTF-16/grapheme/cell conversion. Do not rebuild or tokenize the entire document on each keypress.
- A ranged asynchronous `WorkspaceDocument` owns snapshot identity, available bytes/lines, range loading, cancellable search and capability flags. Adapt small snapshots to `OutputDocument`; do not add an unbounded whole-text bridge for large documents.
- Large text mode has bounded windows and incremental line indexing. Clean chunks use explicit eviction; dirty chunks and undo history have separately visible budgets and cannot be silently evicted. Full-file search streams with backpressure and bounded results rather than retaining every visited chunk. Extremely long single lines have independent bounds. Non-UTF-8 conversion cannot silently force an unbounded eager load: offer bounded decoding or an explicit limited fallback. Edit support must be declared by mode; read-only fallback stays explicit until save and undo guarantees pass. Use Rust native services for measured bottlenecks behind this port, preserving a bounded supported-platform fallback.
- On external changes: clean buffers reload with logical anchor preservation; dirty buffers retain local bytes and enter comparison/merge state using base/local/disk. Deleted or renamed files retain recoverable dirty content. Never silently auto-merge ambiguous edits.
- Save uses an exact expected disk basis and current repository authority, preserves encoding/EOL/final-newline and mode, and verifies outcome by receipt. Disk identity changes, symlink changes or concurrent writes cause a conflict/refusal. External editors remain outside cooperative serialization; do not claim a universal lock.
- Editor-local undo changes a buffer. Undo after a save does not rewrite disk until another explicit guarded save. Agent undo/turn restoration and Git discard remain separate commands.

### Git observation and mutation

- Bounded subprocesses with argv, cancellation, deadlines, output/record limits and literal path handling. Use NUL-safe output and avoid shell interpolation, textconv/external diff execution on observation, or resolving untrusted pathspec/ref syntax as executable configuration.
- A Git snapshot binds repository/worktree identity, HEAD/ref, relevant index entries/tree and file content bases. Read consistency is checked; concurrent changes produce retry/stale states rather than mixed snapshots.
- A separate exact patch model preserves original bytes, CRLF, EOF markers, modes, old/new paths and replacement-pair semantics. Hunk/line selection never reconstructs mutation input from clipped display text or a tolerant render parser.
- Stage/unstage serialize through a per-worktree index operation. Prepare changes in a temporary index from a verified basis, validate the result, then install under the real Git index lock with revalidation. Handle split/sparse index, attributes/filters and unsupported representations explicitly. Respect other Git clients; never remove their index lock. Reconciliation after failure reports actual index state.
- Discard/replace participates in file mutation authority with exact expected bytes and recovery snapshots. Recovery is also conditional and must not overwrite later edits. Index-only changes do not claim file-save authority.
- Read-only Git observation uses host observation admission. Mutations and hooks use explicit effect-capable admission. Commit hooks execute code and require the normal trusted execution path, visible output and cancellation semantics. A cancelled commit may already exist: re-observe HEAD/receipt before offering any retry.
- Truncated diff/status cannot grant mutation eligibility. Refuse unsupported precise operations with the reason and offer a full-file or external route only where its own preconditions are valid.

### Review and persistence

Review keys: backend/repository/worktree, comparison kind, base/target revisions, path/mode identities. Thread keys additionally bind old/new side/range plus context digest; each revision retains its own viewed state. Reanchor only when mapping is unique; ambiguous/missing targets become outdated with access to the original snapshot.

Persist layout, tab identities, review comments and recovery data outside conversation/model history. Version records, bound retention/size, write atomically, and retain unsaved recovery until explicit disposition. Recovery may contain source/secrets and uses existing private-profile protection; never include it in telemetry. Restoring metadata cannot restore a process permission or replay a command.

### Refresh, language intelligence and execution

- Share workspace invalidation with the existing index/watch layer. Debounce/coalesce, cancel superseded reads, invalidate selected files selectively, reconcile on terminal focus/manual refresh, and show last successful observation when unavailable. Do not poll on every model token.
- Reuse LSP multiplexer admission and lifecycle. A buffer owner/version controls didOpen/didChange; agent disk operations cannot overwrite the editor's unsaved server state. Separate buffers/clients where disk and unsaved semantics cannot share one document stream. Never save dirty text just to obtain diagnostics. Preserve current semantic size limits (currently 1 MiB per document in the inspected service), exposing unavailable intelligence honestly. Reject stale diagnostics/actions, normalize position encoding, and preview multi-file actions before guarded apply.
- PTYs, language servers, searches, formatters and hooks have host-owned process handles, output limits and generation IDs. Closing a pane is distinct from terminating a process. Existing managed-worker restrictions remain intact; adding a terminal does not grant workers shell access.
- Attached/remote providers advertise explicit files/read/ranges/search/edit/git/index/review/PTY capabilities. Read or write only on the admitted host, never silently on the client's similarly named local path. Older hosts show unavailable capabilities while retained snapshots remain readable.

## 6. Delivery packages, dependencies and completion gates

Every package includes implementation, relevant docs/help updates, meaningful boundary tests and a usable terminal slice. New tests should prove behavior or invariants rather than mirror code structure. Record measured evidence; do not mark future targets as passed.

| Package | Deliverable | Dependencies | Completion gate |
| --- | --- | --- | --- |
| **P0 — complete** | Shared shell, typed commands/focus, route/draft ownership, responsive prototype | — | Chat → Files placeholder → Changes placeholder → Back preserves session, draft/cursor/attachments and transcript anchor; zero model requests; approval preemption restores exact view |
| **P1 — complete** | File/Git observation services and invalidation, lazy explorer and read-only Files | P0 | Browse/open/read source from real large/small projects, non-Git dirs and linked worktrees; unusual paths; external change/rename/deletion; no UI-thread synchronous Git |
| **P2 — complete** | Complete reading/navigation: tabs, Quick Open, search, symbols, selection attachments, range engine | P1 | Search/jump/select after wrap/resize; immutable queued context; cancellation and bounds; preview/pinned tabs and historical reader remain distinct |
| **P3 — complete** | Full editor, guarded saves, undo/redo, multi-cursor/block selection, recovery, LSP/format/refactor | P2 + authority contract | Concurrent agent/local edit cannot lose bytes; restart restores dirty data; real fake-server LSP version tests; previewed multi-file changes fail safely on stale basis |
| **P4 — complete** | Live Changes review and provenance. Delivered: staged/unstaged, raw HEAD→disk, branch merge-base, root and explicit merge-parent commit review; numbered unified/split diffs with literal find, path filtering/navigation, intraline emphasis, context folding and whitespace markers. | P1; UI uses P2 | Staged+unstaged same path, rename, modes, binary, conflicts, unborn HEAD, branch comparison, deleted file and huge diff render truthfully; historical versus live basis visible |
| **P5 — complete** | Review thread lifecycle. Delivered: immutable original line notes and review-wide inventories, replies, exact-revision viewed/filter state, export and explicit resolution, conservative unique reanchor candidates, and exact committed local submission/run/mutation evidence with full inspection. | P2, P4 | Comment → queue request → agent edit → old thread becomes mapped/outdated → inspect result → explicit resolution; restart/export fidelity and exact evidence invalidation |
| **P6 — complete** | Guarded file/hunk/line stage/unstage, whole-file discard with private recovery, and complete staged-tree commit on supported local Linux, macOS, and Windows checkouts. Unsupported checkouts, authorities, and hook/signing policies still refuse. Index publication rechecks live confirmation ownership under the real lock, and the UI refuses out-of-date or incomplete diffs before launching selected-write previews. Git parity evidence is distinct from editor parity. | P4 exact model; discard also needs P3 save/recovery authority | Native `git-platform-<os>` receipts on all three hosts; real index assertions prove only selected edits changed; competing Git/agent race refused; recovery exact; policies, outcomes and cancellation truthful |
| **P7 — complete** | Delivered history/blame navigation to exact historical blobs, pinned stash worktree/index/untracked components, direct and unique merge-base ranges, exact buffer comparisons and recoverable three-way text merge. | Read-only: P4; merge: P3, P4 and applicable P6 gates | Multiple conflicts align in document order; exact whitespace/CRLF/EOF; rename-aware pinned pages and blame jumps; guarded worktree save leaves index/stages unchanged. Native Linux/macOS/Windows acceptance at `5af8e97f60b917dfbb3b29463a46fd1e39ef4052`, PR #105. |
| **P8 — complete (local)** | Jobs → owned interactive task terminals; exact-generation input, resize, detach/reopen, bounded output, exit & stop; shared Problems for editor, agent and task diagnostics with source navigation. | P0, P3; existing Jobs entrypoint | Real native PTY and mounted journeys on Linux/macOS/Windows; exact owned child cleanup and explicit uncertainty for descendants; scoped source, approvals and refusal checks. |
| **P9 — local closeout** | Workboard across explicitly admitted local worktrees, exact attention, private pins/groups, reviewed profile preferences, navigation keymap and conflict-checked two-key chords. | P0, P4–P5; existing orchestration | Stable source-qualified tasks, manual acceptance, no sort jitter, exact next-attention, no commands from board movement; keybinding conflict diagnostics |
| **P10 — opt-in host** | Durable client/host lifecycle, detach/reattach and SSH workspace parity (`workspace-lifecycle.ts`, `remote-workspace.ts`) | P3, P5, P8–P9 | Restart/disconnect/competing-client recovery without replay; exact host/worktree scopes; partial cleanup remains owned and visible; SSH host-key/worktree/no-local-fallback and effect-authority boundaries |
| **P11 — integrated, acceptance open** | Capability-based extension APIs, accessibility, performance and packaged release hardening (`workspace-extensions.ts`, `workspace-release-hardening.ts`) | Contracts stabilize in P0–P10 | Independent adapters with capability grants (no UI-owned shell), old-host/client compatibility, Unicode/ASCII/theme-default policies, and source-free benchmark budget receipts |

P8 native acceptance: [PR #109](https://github.com/AnzoBenjamin/openbuff/pull/109) passed the exact [Linux/macOS/Windows matrix](https://github.com/AnzoBenjamin/openbuff/actions/runs/48283201419) at `6ecd01243`, then merged at `b7b9f0aac` with the same source tree. The real PTY and mounted Jobs–Problems–source tests ran on each host.

P8 boundary: interactive terminals are started by the local human operator, not by selecting an existing agent job or by an agent tool. The PTY owner keeps the exact process generation across pane changes in one CLI process. Stop and exit report the owned child and the bounded output drain; they do not certify descendant cleanup. PLAN, attached and unsupported contexts refuse interactive local control. Cross-host reattachment and process recovery across CLI restart remain P10. Problems keeps editor-version tickets separate from captured evidence; a disk preview does not revalidate a captured diagnostic.

P9 initial delivery: Workspace groups existing session decisions, blocks and interruptions and managed-run failures or unconfirmed cleanup under **Needs attention**. **T Next needs me** inspects the oldest authenticated assignment offer before completed assignments not yet viewed here. It rechecks the exact assignment and its priority before opening a read-only capture; Esc returns to the original Workspace row. Inspection does not accept an offer, acknowledge a result, launch work or record a review verdict. Questions and approvals still take precedence. This is not a global queue across worktrees or a configurable board.

P9 second delivery: **F7 → B Workboard** groups current and saved sessions, authorized workers/assignments, local Jobs and unresolved private review notes. **T** inspects the first eligible wait, then failure, then review evidence. Pin keys are private metadata; moving or inspecting never acknowledges, accepts, publishes, or stops work. **UI Preferences** shows effective and default theme, landing, clipboard and optional Workboard/Problems shortcuts. It preserves existing F2–F10 and diagnoses conflicts before reviewed saves. Scope stays within the admitted worktree/session; arbitrary cross-host task discovery, named groups and full chord remapping remain outstanding. The original Workspace attention entry still works.

P9 closeout extends the verified [Workboard and Preferences from PR #110](https://github.com/AnzoBenjamin/openbuff/pull/110): **D Dock** admits exact local roots for profile-scoped read-only observation and groups them. **W** filters root scope; **T** ranks all admitted observations. Off-root data is limited to retained review notes and same-process Job summaries. A worktree switch is a separate, explicit action gated by current root identity, draft state, dirty editor recovery and that project's existing trust; no admission auto-switches cwd or launches anything. Attached and PLAN sessions do not read other client worktrees. **K Navigation keymap** supports reviewed remapping (single unmodified function keys or a function-key prefix and printable suffix), Off, and Inherit for workspace navigation in bare Chat. Duplicates, prefix overlaps and reserved contextual controls are refused. Pending chords cancel on Escape, expiry, or preemption before the composer handles a matching suffix. Remote/cross-process aggregation and reconnect are P10 concerns.

**P10 and P11 follow-up.** [Persistent sessions](../../../docs/cli-guide.md#persistent-workspace-sessions) retain the actual running Openbuff UI and PTYs on an opt-in Unix tmux host. The host serializes client admission in SQLite, validates exact generations and distinguishes disconnection from clean process exit. SSH requires a trusted public host key and a separate control grant. A lost host cannot be reconstructed from the session record. The owner receipt covers the Openbuff pane only. Ordinary sessions, ACP socket restrictions and editor recovery keep their existing behavior.

**F9 → W** opens profile-owned declarative panels, documents, commands, review captures and captured Problems. Grants exclude executable extensions and mutations. The shell supports ASCII identity separators. [Reproduction instructions](../../../docs/testing.md#fresh-workspaces-acceptance) cover actual SSH, mounted input-to-frame measurements, production file/inventory budgets and a counterbalanced trial. The Linux loopback check exercises the compiled client, competing attachment, transport loss, retained Files/Changes views, root replacement refusal and clean exit. This change still needs independent macOS/Windows checks where supported and human results. Cross-host task aggregation, recovery of a destroyed PTY and universal ASCII rendering are outside these receipts.

**Linux follow-up verification (working tree, not a release receipt):** The CLI unit schedule passed 5,610 tests (488 skipped, zero failed); the separate native UI schedule passed 504 with no skips. Six real terminal/service journeys passed, including the citation round trip, guarded merge and approved-service sharing. The Linux Git/editor verifiers passed all 18 checks. Mixed-version SDK tests exercise strict v1 Jobs clients, relays and owner publication. Mounted editor regressions exercise a dirty restore refusal, physical file replacement and edit-after-jump; the undo model continues past 100 transactions. Final acceptance used the same working sources with checkout-local workspace links. No new macOS/Windows or human-trial results are claimed.

**Additional Linux working-tree verification (not a CI or release receipt):** At the preceding complete CLI-suite checkpoint, all 6,318 tests across 445 files finished with 5,755 passed, 563 skipped and zero failures. After the final workspace-dialog localization edits, CLI typecheck passed, the native UI suite passed 581 tests with zero skips or failures, and the focused ten-file dialog/localization suite passed 106 tests and 1,070 assertions. The saved-view dock/restart integration passed, confirming tabs, split, cursor, attachment and unsent draft restore without a provider request; the Git and editor Linux platform verifiers passed their 12 and 7 checks against this working tree. A standalone x64 Linux binary and tarball built and passed binary, archive and installed-help smoke checks (binary SHA-256 `0fb7418a1a724f6c50e9ca0ba017fa4341933b2ebbd46239066a250859ae3ad4`; tarball SHA-256 `b828fa9de899b9963199e6b0bb734274398111ad4b793e0e3ee5762580b0c2f1`). The packaged binary passed the complete loopback SSH journey: trusted-key refusal checks, competing-client rejection, Files/Changes/Agents/Jobs, PTY continuity through client loss and reattachment, root-substitution refusal, and confirmed clean exit. Attach-to-frame samples were about 1.2 seconds; command-to-frame was 54 ms. Mounted editor typing remained below 24 ms p95 over 40 frames with zero rope materializations. These results establish Linux working-tree behavior only. Cold ready-to-type startup remained about 2.02 seconds, above the longer-term 800 ms target. macOS/Windows execution for this source tree and the five-developer usability trial remain unrun.

**Native acceptance gate for this follow-up:** Require the same submitted SHA to pass `editor-platform-linux`, `editor-platform-darwin` and `editor-platform-win32` in the [CI matrix](../../../.github/workflows/ci.yml). Each runner exercises editor recovery/undo, native-path citations, mounted Jobs and attention controls, and strict v1 Jobs protocol compatibility. Linux and macOS additionally exercise the production Unix owner/relay and durable assignment journey. The Windows protocol test uses an IPC fixture; it does not certify a production Unix listener. Linux tmux checks and earlier commits’ native receipts do not substitute for the macOS or Windows results on this patch. The expanded focused run passed 68 CLI and 7 SDK cases on Linux; macOS and Windows execution of these changes is still pending.

Critical sequencing: deliver P0 → P1/P2 first; P4 can develop alongside P3 once snapshot contracts stabilize. P5 follows P4; P6 waits for exact mutation and save authority. Do not block useful Files/Changes observation on LSP, PTY, remote or plugin work. Keep P0/Chat integration changes under one owner; service/editor/Git work can proceed independently after shared contracts land.

Closeout accepted at `b934d24c1a9371f1d805e1c656bb2daff3ec721c` in [PR #104](https://github.com/AnzoBenjamin/openbuff/pull/104). [CI run 47728052126](https://github.com/AnzoBenjamin/openbuff/actions/runs/47728052126) passed all 17 jobs, including actual Linux, macOS and Windows runners; Rust passed all six jobs. The native matrix covers private note persistence, immutable attachments, queued handoff, callback composition, SDK actor registration, guarded Git actions and mounted review UI. All three Git receipts record this exact head, pass the index-lock preemption check, and report no errors. All three editor receipts pass; their source identity is bound by CI artifact metadata. Downloaded receipts: `/tmp/openbuff-pr104-b934d24c-hdxexB/receipts`. Native validation exposed and fixed the editor recovery race, Windows portable receipt keys and Git-directory separator comparison; no refusal checks were removed. Provider eval subset executed zero measured cases and supplies no task-coverage credit. The rebuilt local test binary includes preserved local UI changes, passed isolated smoke checks, and has SHA256 `cfbc9703ac4531ee07fa9b1519acabb9cd05f09b96366704b2b0c5c8da5e86c2`. This historical acceptance record refers to the tested PR head, not the later merge commit.

### P0 implementation checklist

Completed and verified:

- [x] P0.1 Scoped route and pane-focus contracts: `workspace-controller.ts` checks exact conversation, worktree and attached backend identity; refuses barriers and route-stack overflow; exact Back cannot choose another target. Existing App conversation-switch and draft authority remains unchanged.
- [x] P0.2 Shared shell: `workspace-shell.tsx` retains one Chat transcript/composer owner and bounded Files/Changes mounts. Allocated viewport geometry is shared through `TerminalViewport`; wide terminals dock Chat, narrower terminals show one main pane. Document captures and selections survive maximizing Chat and reopening the destination.
- [x] P0.3 Shared dispatch and focus: F2 Files, F3 Changes, F4 Chat and F5 pane focus use the same dispatcher as palette/slash/mouse actions. F7–F10 preserve their bindings and return to the originating route. Same-frame handlers check live ownership before consuming input. Questions, real harness approvals, Permissions and inspection overlays have priority; reader/queue/attachment inspection suspends without discarding retained state.
- [x] P0.4 Command compatibility: bare `/files` and `/changes` are navigation; an unrelated palette draft, cursor and attachments are preserved. `/changes <args>` and `/diff` retain prior behavior. `/git-status` and `/captured-changes` explicitly expose command status versus retained agent evidence; help and static command metadata agree.
- [x] P0.5 Responsive acceptance: mounted Chat and real Linux tmux fixtures cover 60×18, 80×24, 100×30 and 160×40, exact mid-draft insertion, retained attachments and source ranges, settled transcript anchor, real approval/question preemption, reader return, resize and zero provider requests. `DESIGN.md` and the CLI guide document the delivered behavior.

Acceptance: 74 focused checks, CLI typecheck and `--help`, two real tmux tests, the 5,207-pass canonical CLI schedule and the 359-pass native UI schedule all passed. Independent review identified a reader covering a newly arrived question; reader/queue/attachment preemption now preserves mounted state and suppresses input, and the mounted reader/question regression passes. Existing skips in the canonical schedule are reported separately; the native and owned terminal checks did not skip.

The P0 gate applies to the shared shell and navigation, not file editing, automatic freshness, full comparison/mutation support, arbitrary form-draft recovery or remote filesystem parity; those remain in their later packages.

### P1–P3 implementation checklist

Delivered initial slice:

- [x] Paged directory/ranged UTF-8 read ports, bounded search and source-line seeking.
- [x] Shared demand-driven observation, failure/recovery notification, clean reload and dirty-conflict preservation.
- [x] Quick Open, retained project-search overlay, source tabs, syntax previews, symbols and source selections.
- [x] Pure buffer span transactions, grapheme-safe selection/multicursor/block editing, undo/redo and exact CAS saves.
- [x] Private recovery, crash-released lock, coalesced snapshots, explicit restore/discard and guarded Workspace/new-chat switching.
- [x] Separate editor-owned language synchronization and visible formatting preview with explicit buffer apply.

Completed acceptance work:

- [x] Preview/pinned tab lifecycle and bounded file/line Back/Forward history; dirty/recovery drafts promote, failed reopens retain current history, and the 32-tab cap never evicts pinned buffers.
- [x] Reveal/reorder, bookmarks, wrap/horizontal/find navigation and shared nested-ignore scopes.
- [x] Bounded indexed ranged engine, full-file streaming search and independent 100 MiB/1 GiB/100k-file measurements.
- [x] Find/replace and previewed multi-file replacement with disk/live version checks and undo ownership.
- [x] Diagnostics, actionable completion/navigation and previewed synchronized multi-file semantic changes.
- [x] Linux close/exit/project-switch recovery, SIGKILL restart and real native authority saves/file operations.
- [x] Linux, macOS and Windows native-runner editor acceptance, including downloaded runtime receipts; Windows Rust native authority tests (46 passed) and SDK/editor daemon integration (6 passed).
- [x] Native platform acceptance through the admitted backend, with unsupported operations refusing before effects. The original P1–P3 requirements do not demand every native daemon capability on every OS.

At the P1–P3 checkpoint, macOS native grouped transactions and Windows Git landing/snapshot publication and populated POSIX legacy imports were separate compatibility work. macOS native file transactions landed subsequently in PR #107. These boundaries do not weaken the P1 observation, P2 navigation or P3 save/recovery gates.

### P1–P3 completion evidence

The original package gates require behavior and evidence, not merely green status icons. The implementation is mapped to the boundary/UI suites, real terminal journeys, large-file benchmark receipts and native runtime receipts in `evidence/native-platform-acceptance.json`. The latest verified source is `9ce6b7f99`: main CI `47648450639` passes **17/17**, Rust `47648450669` passes **6/6**, and eval `47648450658` passes. Windows **216 headless / 15 skips**, Linux **219 / 15**, macOS **221 / 13**; each passes **54 mounted UI** and **20 language tests**. Windows passes **46 native Rust** and **6 SDK/editor daemon tests**; Linux passes **50 native Rust** and **5 integration tests / 1 Windows-only skip**. All three runtime receipts pass. macOS's 64-record recovery case completes in **9.96 seconds**, within its unchanged 30-second deadline. Skips receive no execution credit.

### Terminal acceptance completion

The retained journeys now explicitly cover **60×18, 80×24, 100×30, 120×32 and 160×40 in both dark and light themes**. The focused mounted suite passes **12 cases / 112 assertions**; the two real Linux tmux journeys pass **26 assertions**, including guarded saves/undo, history and exact draft/attachment retention with zero provider requests. All ten saved theme/size frames were checked. Source `--help` ran first and CLI typechecking passes. This closes the terminal evidence gap without reducing any original acceptance case. Runtime behavior and refusal contracts are unchanged by this completion follow-up.

### Historical implementation and CI checkpoints

The checkpoints below retain intermediate failures and limitations for traceability. Their pending status statements are superseded by the completion evidence above.

Validation for the initial slice remains bounded to the recorded schedules; passing focused or terminal tests does not close the remaining roadmap gates.

Historical P2 preview/history follow-up evidence (superseded by the Linux follow-up below): source `--help` and whitespace checks passed; 40 focused tab/model/browser/editor/mounted-shell tests passed; the canonical CLI schedule passed with **5,286 passed, 356 skipped, zero failures across 374 files**; native UI passed with **379 passed, zero skipped/failed across 68 suites**. The canonical first attempt exceeded its 180-second command limit; a retry completed in 209 seconds. One owned Linux tmux test passed (the other integration case was filtered out), covering actual Alt+Left/Right, search-open/close, exact draft/attachment preservation, the four-size matrix and zero provider requests. Logs: `/tmp/openbuff-tabs-help-final.log`, `/tmp/openbuff-tabs-focused-final.log`, `/tmp/openbuff-tabs-cli-retry.log`, `/tmp/openbuff-tabs-native-final.log`, `/tmp/openbuff-tabs-terminal.log`. CLI typecheck remains **blocked**, not passed: concurrently added `cli/src/editor/__tests__/editor-workspace-edits.test.ts:69` passes readonly `WorkspaceEditDocument.edits` to a mutable helper parameter (`TS2345`); this tab/history follow-up left that file untouched. Error log: `/tmp/openbuff-tabs-typecheck-final.log`. Reveal/reorder/shared ignores, full lifecycle/platform guarantees and the other P2/P3 gates remain open.

P1–P3 Linux follow-up evidence (supersedes the earlier typecheck blocker): CLI/SDK/common typechecks and SDK build pass. Final schedules after the reviewed ownership fixes and the new platform adapters: **5,364 CLI passed, 383 skipped, zero failed (388 files)**; **397 native UI passed, zero skipped/failed (72 suites)**; CLI typecheck passed. SDK language checks passed **243 tests across five suites**, including a separate 20-test adapter/process rerun. Follow-up mounted fixtures cover accepted buffer editing, close Cancel/Keep, language preview/apply and keyboard file actions. The latest owned Linux tmux rerun passes both tests (43 assertions), including actual saves/undo, Alt+Arrow, exact draft/attachment retention and zero provider requests. A rebuilt real native daemon passes save/mode/stale/create/move/delete checks (11 assertions); the initially installed binary refused unsupported `commit-transaction` and was rebuilt before that pass. Logs: `/tmp/openbuff-p123-portable-cli-final.log`, `/tmp/openbuff-p123-portable-native-ui-final.log`, `/tmp/openbuff-portable-final-typecheck.log`, `/tmp/openbuff-platform-final-focused2.log`, `/tmp/openbuff-editor-platform-linux-final2.log`, `/tmp/openbuff-p123-typecheck-lifecycle-final.log`, `/tmp/openbuff-p123-lifecycle-ui-verified.log`, `/tmp/openbuff-editor-language-sdk-final.log`, `/tmp/openbuff-p123-sdk-language-final.log`, `/tmp/openbuff-p123-sdk-typecheck.log`, `/tmp/openbuff-p123-common-typecheck.log`, `/tmp/openbuff-p123-sdk-build.log`, `/tmp/openbuff-p123-terminal-verified.log`, `/tmp/openbuff-p123-native-authority-verified.log`. Native-runner CI for Linux, macOS and Windows is configured and executes the focused editor/workspace/native-language boundary suites plus a platform-identity-checked runtime receipt. The Linux receipt is verified locally; the macOS/Windows hosted receipts are pending and required before calling the original P3 parity gate complete.

The boundary review found and fixed four integration bugs: applying a replacement to an evicted buffer, clearing a kept draft while flushing a clean reopened tab, redirecting a close approval after delayed file activation, and missing Save registrations for newly replaced shared tabs. All four have regressions, including a real persistence test; the targeted regression run passed **31 tests / 188 assertions**. The final schedules above include the ownership regressions. A later guard permits clean shutdown on hosts where recovery is unavailable but still blocks teardown for dirty/failed tracked state; its separate final lifecycle/UI run passed **33 tests across three files**, and CLI typecheck passed afterward. Inclusion of that later guard's test in the full schedules is unconfirmed, so its separate result is recorded without adding overlapping counts.

Latest portable-platform Linux checks: CLI typecheck, SDK typecheck/build, common typecheck, canonical CLI and native UI schedules pass. Canonical CLI: **5,364 passed, 383 skipped, zero failed (388 files)**; native UI: **397 passed, zero skipped/failed (72 suites)**. The first native UI attempt ran concurrently with other OpenTUI processes and had one transient `OutputBusy`; the isolated rerun passed all suites. Targeted platform boundary rerun: **86 passed, 10 skipped, zero failed across six files**; the skips are the eight Windows-only actual-host tests and two unselected host fixtures, not Windows execution credit. Linux platform receipt verifies seven named read/search/recovery/CAS/replacement/file-operation/abrupt-restart checks. Linux real native-daemon integration remains green (11 assertions). These checks do not substitute for macOS/Windows CI receipts or native-daemon support where its contract explicitly refuses operations. First window: 4.1/5.6 ms (100 MiB/1 GiB); cold seek 0.99/8.82 s; indexed seek 1.5/2.4 ms; full search 1.21/10.94 s; sampled peak RSS increase 35.1/37.4 MiB. 100k inventory: 7 ms first directory page, 10 ms first file page, 2.32 s total, 1.7 ms cancellation. These are independent Linux processes with warm filesystem caches and one sample per cell, not a p95 or cross-platform claim. Latest logs: `/tmp/openbuff-p123-delivery-cli-final.log`, `/tmp/openbuff-p123-delivery-native-rerun.log`, `/tmp/openbuff-p123-delivery-typecheck.log`, `/tmp/openbuff-p123-delivery-sdk-typecheck.log`, `/tmp/openbuff-p123-delivery-sdk-build-rerun.log`, `/tmp/openbuff-p123-delivery-common-typecheck.log`, `/tmp/openbuff-portable-final-platform-tests2.log`, `/tmp/openbuff-editor-platform-linux-final3.log`, `/tmp/openbuff-p123-terminal-verified.log`, `/tmp/openbuff-p123-native-authority-verified.log`.

Independent non-sparse real-file benchmark receipts live in `evidence/workspace-{100mib,1gib,100k-inventory}.json`.

Windows native-authority follow-up: the Rust daemon now selects a Windows OS backend, retaining the shared protocol/SQLite epochs, tickets and leases. It serves authenticated local named pipes with current-user DACLs, pins root/store/parent handles and full volume/file identities, and journals grouped create/replace/delete operations with ownership-checked restart reconciliation. SDK/editor endpoint validation admits only `\\.\pipe\openbuff-authority-<name>` on Windows. Native moves transfer security from an exact leased deletion in the same group. Mutation snapshots preserve full owner/group/DACL/SACL descriptors and protection flags, including integrity/audit metadata, or refuse before publication. This capability currently requires `SeSecurityPrivilege` already assigned to the daemon token; no elevation is requested. Missing capability fails Windows mutation acceptance tests rather than silently skipping them.

Local evidence: Windows GNU target `cargo check --tests` passes; both the Windows daemon and Rust library-test `.exe` link successfully with Rust 1.99.1 and local Zig wrappers. Linux Rust library checks pass **50 tests**. The final SDK build and CLI/SDK/common typechecks also pass after the security-field extension. Targeted authority integration passes **5 tests / 44 assertions**, with one Windows-only named-pipe test skipped on Linux; CLI persistence passes **25 tests / 109 assertions**. Logs: `/tmp/openbuff-windows-final-{build,sdk-types,common-types,cli-types,integration,persistence}.log`, `/tmp/openbuff-windows-target-verified.log`, `/tmp/openbuff-windows-executable-final.log`, `/tmp/openbuff-windows-test-link-final.log`, `/tmp/openbuff-windows-security-linux.log`. These are compilation/Linux checks, with no Windows runtime credit. New Windows tests include full SACL/integrity-label preservation, same-group move security, denied SACL access, interrupted groups, foreign postimages, aliases and pipe sessions. The Linux/Windows CI jobs build the actual native binary and execute Rust plus SDK/editor daemon integration. Windows Git landing/snapshot publication, populated POSIX transaction import and macOS native grouped transactions remain explicit capability refusals. Build receipt: `evidence/windows-authority-build.json`.

Original sequencing:

- Add admitted file/Git read ports, dependency-injected process/filesystem/clock seams and bounded caches.
- Build lazy directory rows and shared inventory/search scopes, then tabs/navigation and a ranged source viewer.
- Implement typed source selections and existing send/queue/history adaptation before editor mutation.
- Land editor transactions and byte-position mapping, guarded save/conflict compare, recovery/close behavior, then richer edits and multi-file operations.
- Add LSP read actions/diagnostics first, versioned completion/formatting/refactors next; apply via the same preview-and-commit boundary. Missing server offers an install hint; no implicit install/start from merely browsing.

#CI failure follow-up for PR #102 (initial HEAD `22f90aa10`): all three platform jobs executed; missing CLI agent generation broke mounted-shell loading. macOS recovery rejected the standard `/var` alias. Windows reads rejected canonical handle spellings/short-name TEMP ancestry; native mutations exposed an unsupported Win32 relative rename contract and descriptor-layout comparisons. The indexer quality failure came from inherited JavaScript object names in caller dictionaries, which discarded real symbol scores. These failures are recorded as failed execution, not platform acceptance.

Corrections: prebuild CLI agents; separate headless boundary and mounted UI processes; pin canonical trusted state ancestors while keeping private descendants strict; resolve trusted Windows workspace-root short names with no-reparse handles while refusing aliases inside project-relative reads; verify Windows ACLs natively without spawning per ancestor; use SQLite FULL rollback commits and database flushes rather than unsupported Windows directory flushes; use `NtSetInformationFile` with a pinned destination, ABI-sized buffers even for one-character names, and canonical logical full security; use null-prototype parser symbol dictionaries. SQLite recovery acknowledges process-crash recovery, with no new power-loss namespace durability claim. Existing old-format pending Windows journals fail closed.

Local correction checks: code-map **184 passed** with the same packaged WASM path as CI (the initial local run omitted it and failed three grammar cases); indexer **824 passed**, original ranking/corpus/thresholds unchanged, Recall@3 **0.944444**; code-map/indexer/CLI typechecks pass. Rust Linux **50 passed**, and Windows target test compilation passes. Headless and mounted native-matrix commands pass on Linux; actual macOS/Windows reruns remain required. Remaining unsupported native capabilities and the original P3 parity gate stay open.

The first correction push (`3d5cb1ee6`) passed normal pre-push checks. Exact-HEAD CI passes code-map and indexer; Rust Windows builds and passes **32 tests**, including NT relative rename, explicit audit SACL/low-label preservation and native move security, but still fails **6 ordinary-file security-preservation cases**. Linux/macOS Rust native libraries pass **50/41 tests**. Main editor-platform jobs remain in progress at this checkpoint. A subsequent review caught and corrected the NT minimum buffer length for one-character rename targets; that correction is not yet Windows-executed. The ordinary inherited/absent-ACL mismatch remains under investigation and blocks platform acceptance.

The second correction fixes the generator's Windows file-URL conversion (`D:\\D:\\...`), canonicalizes the macOS native-daemon fixture greeting, retains full 64-record coverage with 30-second correctness-test deadlines, and avoids selecting source ACLs that are absent when applying Windows security. The unchanged logical security comparison still refuses any difference; component hashes/control flags now explain mismatches without raw policy contents. Added native tests cover ordinary inherited DACL/absent SACL preservation and one-character rename publication/rollback. Local checks pass: generator **11 tests** and full CLI agent prebuild, private storage/persistence/lifecycle **47 passed / 3 native-host skips**, CLI typecheck, Linux Rust **50 passed**, and Windows daemon plus library-test executable linking. Runtime confirmation is pending the second push.

The second correction push (`6de54da26`) passes normal pre-push checks. Windows native Rust passes **40 tests** with **one new fixture-precondition failure**: a child inherited an ACE without `SE_DACL_AUTO_INHERITED`. All six previous transaction/security failures now pass. The follow-up requires the actual inherited ACE, present/unprotected DACL and absent SACL without assuming the optional control bit; exact source security comparison after replacement and rollback is unchanged. Main editor jobs are still being collected.

Latest follow-up after `72b60fb9b`: Windows recovery provisioning hit repeated PowerShell startup timeouts, so provisioning now uses native owner checks and protected-DACL installation through held directory/ancestor handles, preserving owner/group/SACL. The mounted shell fixture waits for asynchronous recovery readiness before typing. macOS headless checks already pass **198 / 10 skips**; its prior UI result was **53 passed / 1 readiness failure**. The inherited Rust ACL fixture uses an exact-identity WRITE_DAC handle for setup, since the normal basis handle deliberately lacks that access. Local checks pass **47 storage/persistence/lifecycle / 4 native-host skips**, six mounted-shell cases, CLI typecheck, Windows Rust test compilation/linking. New native execution remains required.

The native-provisioning correction is pushed as `af87a6e91`. Windows Rust passes **40 tests**; the new inherited-DACL regression reaches replacement and correctly refuses because `SetKernelObjectSecurity` drops `SE_DACL_AUTO_INHERITED` (expected control `0x8c04`, actual `0x8804`). Owner/group/SACL semantic hashes match. Publication and restart recovery have not passed this regression. A production security-setter correction is in progress; logical comparison remains strict. Main CI `47636039714` is collecting native provisioning and macOS mounted readiness results.

Actual macOS acceptance for the editor/read/recovery surface now passes on `af87a6e91`: **198 headless cases / 11 host-only skips**, **54 mounted UI**, **20 language fake-server**, and a downloaded seven-check successful runtime receipt from run `47636039714`. Linux also passes all corresponding steps. This does not establish macOS native grouped-transaction support. Windows remains blocked by strict owner checks on newly created private state; creation will explicitly set the current-user owner rather than accept foreign-owned state.

Inherited-DACL preparation now uses the automatic-inheritance security API for present, unprotected auto-inherited DACLs, then requires the unchanged exact full security comparison. Sources whose policy cannot survive staging inheritance exactly refuse before publication. New regression coverage includes a distinct inherited source grant and untouched live files on refusal. Windows compilation/linking pass; runtime is pending.

Windows Rust native execution is now successful at `4756d2d99`, run `47637728782`, job `146044695895`: **43 native library tests**, **4 intelligence tests**, **1 workspace harness test**, all passed. This includes inherited-DACL replacement and restart rollback with exact descriptor comparisons, distinct-parent-grant refusal, audit/low-label preservation and short-name rename. Windows editor recovery still requires explicit-owner creation confirmation. Native exclusive directory/file creation now supplies owner plus protected DACL at creation, covering SQLite databases/journals, lock files and temporary JSON; existing foreign-owned/colliding objects are never repaired. Local recovery suites pass after the final test-helper refinement.

Fresh recovery databases now receive a valid flushed SQLite bootstrap image through their exclusive private creation descriptor before disk SQLite opens. This prevents SQLite's empty-database cleanup from deleting and recreating the preowned first journal. Existing empty/partial files are preserved and fail closed. Bootstrap ordering, concurrent retry, incomplete-file preservation and first-schema journal identity are covered; **51 recovery tests passed / 6 host-only skips**, CLI typecheck passed. Native Windows execution remains pending.

Windows editor execution at `f8885b5e9` passes **198 headless checks**, with **8 skips and 3 failures** all in a shared native-test SDDL inspection helper's NUL-length assertion. Native recovery lifecycle and save checks now pass. The helper now scans bounded UTF-16 to its actual NUL, validates the reported count, and preserves the full SID string; empty label comparisons still require descriptor absence proof. Mounted UI, native daemon integration and the platform receipt did not run after those fixture failures.

The Windows SDK restart trace identified SQLite WAL/SHM ownership: SQLite's default creation attributes use the elevated token's default owner, while the daemon requires the current user. The daemon now precreates missing WAL/SHM with explicit private ownership and enables SQLite's persistent-WAL setting to retain those admitted files across clean closes. Existing foreign sidecars remain refused without repair. New real-process tests cover an ordinary root, committed groups, process exit without SQLite destructors, restart and missing-sidecar recreation. Linux Rust 50 unit and 10 integration checks pass; Windows test compilation/linking pass, runtime rerun pending.

Latest Windows native platform acceptance at `1d3c6fd25`, run `47642754977`: **204 headless cases / 8 host skips**, **54 UI**, **20 language**, **46 Rust native**, **6 SDK/editor integration**, and a downloaded successful six-check receipt. PR Rust workflow `47642754929` passes all six jobs. The SDK restart sidecar ownership fix passes. Latest macOS mounted tests exposed leaked POSIX handles when metadata awaits fail during teardown. Handles are now registered immediately after open, all closes are attempted, and persistence disposal blocks admission, aborts pending initialization and waits for cleanup. Local recovery checks pass **57 cases / 6 host skips**; 12 repeated cleanup runs pass **72 checks**, CLI typecheck and six mounted-shell cases pass. Native confirmation pending.

Final native-runner acceptance at source `0e946424955329738db755b4ffc21b553fee72ef`: main CI `47644608040` **17/17 jobs passed**; PR Rust `47644607954` **6/6 passed**; eval subset `47644607975` passed. Windows: **204 headless / 14 host-only skips**, **54 mounted UI**, **20 language**, **46 Rust native**, **6 SDK/editor daemon integration**, six-check receipt. Linux: **207 headless / 14 skips**, **54 UI**, **20 language**, **50 Rust**, **5 integration / 1 Windows-only skip**, seven-check receipt. macOS: **208 headless / 13 skips**, **54 UI**, **20 language**, seven-check receipt; native daemon steps remain excluded. All executed checks have zero failures. Canonical SDK: **7,387 passed / 26 skipped**, 335 files, first attempt. Receipts were downloaded and checked against the source commit; see `evidence/native-platform-acceptance.json`. Remaining capability refusals above are unchanged; this closes actual runner validation for the implemented surfaces without claiming the original full parity gate.

The documentation-only `ca7b94ed7` rerun exposed variable macOS ACL subprocess cost: the 64-record correctness case exceeded 30 seconds; all other jobs passed. Repeated verification now reads ACLs through held no-follow descriptors and Darwin libSystem APIs, with no cached verdicts or per-check subprocesses. Darwin empty/absent/error semantics were verified against Apple Libc sources. Local suites pass **69 cases / 7 host-only skips**, including 2,305 fresh ACL inspections, changed grants, invalid/error cases and cleanup. The 64-record coverage and deadline remain unchanged. Native CI confirmation pending.

## P4–P7 implementation checklist

Native publication guard follow-up accepted at `db86a401696842f267ebe1bd1c3c7812d38621a6` in [PR #106](https://github.com/AnzoBenjamin/openbuff/pull/106). [CI 47769766801](https://github.com/AnzoBenjamin/openbuff/actions/runs/47769766801) passed 17/17; Rust 47769766824 passed 6/6. Actual Linux and Windows SDK/editor daemon runs each passed eight post-staging merge cases (successful save and stage/HEAD/config/disk/dirty-buffer/owner/cancellation refusal), plus native guarded discard and exact recovery. The daemon holds authority through a bounded, transaction-bound publication checkpoint; original-inode recovery links are deferred so staging does not invalidate the reviewed generation. Malformed/late/unapproved checks refuse; terminal retries return recorded receipts without another publication. All six Git/editor receipts passed; Git receipts identify the exact head. Evidence: `/tmp/openbuff-guard-final-receipts.2EGXxQ`. Installed CLI hash `9f3cdc94c26ab5a960f0c14549578f6d03d30be46de05f1b7eb8821ac77257c2`; rollback `openbuff-branch.backup.publicationguard.k29nh17w`. Existing daemons need the new build/restart; older daemons refuse the new operation. At this checkpoint macOS used cooperative saves. Native transactions followed in PR #107. The acceptance record identifies the tested PR head.

P7 accepted at `5af8e97f60b917dfbb3b29463a46fd1e39ef4052` in [PR #105](https://github.com/AnzoBenjamin/openbuff/pull/105). [CI run 47754296120](https://github.com/AnzoBenjamin/openbuff/actions/runs/47754296120) passed 17/17 jobs, including actual Linux, macOS and Windows; [Rust 47754296134](https://github.com/AnzoBenjamin/openbuff/actions/runs/47754296134) passed. All three Git receipts record the exact head and pass 11 checks, including rename/history-to-blob navigation, pinned ranges/stash components, two-conflict worktree save without staging, and dirty-buffer/input preemption refusal. All three editor receipts pass and are source-bound by CI artifact metadata. Downloaded receipts: `/tmp/openbuff-p7-native-receipts.yu11YT`. Full local CLI passed 5,596 tests (477 skips), native UI 493 (no skips), and CLI typecheck. Opt-in real tmux passed both themes and all five planned sizes with 52 assertions: exact saved bytes, unchanged index/stages/HEAD, preserved composer draft/attachment and zero provider requests. Terminal evidence: `/tmp/ob-p7-dark-evidence-f1pwqk`, `/tmp/ob-p7-light-evidence-OV54Ku`. The installed binary includes preserved local UI polish, passes isolated help/version checks and has SHA256 `b967f3ca297152674444e01a207dfa31c7d9ca03ec0bf3be6cdbaa2818f30776`; rollback `openbuff-branch.backup.S2qgtgCx`. Unsupported merge representations/attributes and selected authorities without the publication guard refuse. Stash apply and history rewrites remain later commands. This acceptance record identifies the tested PR head.

- First land consistent read-only status/diff and exact representation tests, then review thread lifecycle and agent handoff.
- Index mutation starts with file stage/unstage, then hunk and selected-line operations with replacement-pair rules; add discard only after recovery paths are proven.
- Commit preview names the actual staged tree, unrelated staged changes and validation freshness. Reuse existing reviewed-delivery authority only when its contract actually matches the action.
- Add conflict editor and mapped history after source/diff identities are shared; test repeated/adjacent conflicts and asynchronous selection changes.

## 7. Fresh-inspired improvements elsewhere in the CLI

These are part of the roadmap, including complex work. Adapt a single set of primitives across the CLI instead of building editor-only versions.

| Improvement | Openbuff application | Boundary / evidence needed |
| --- | --- | --- |
| Unified command model and discoverability | Palette, slash commands, menu/action list, key help and settings derive names/availability from one registry; support context-aware shortcuts and optional chords | Existing bindings remain; conflicts visible; keyboard/mouse command parity; P0/P9 |
| Configurable settings and keys | Searchable theme/layout/editor/provider-adjacent preferences, schema-driven controls, effective value/source, live preview, scoped save/cancel, inherit/reset/disable distinctions and chord capture | Preserve Openbuff's existing precedence; targeted writes refuse malformed configuration; binding replacement cannot accumulate duplicates; provider trust/secrets remain in existing setup boundary; P9 |
| Shared reading/navigation | Search/outline/jump/Back apply to files, diffs, logs, agent output, diagnostics and plans | Current snapshot vs retained evidence explicit; one document port, content-specific adapters; P2/P8 |
| Workboard and project dock | Project/task groups, pins, recent work, task→worker→changes→review links; stable sorting | Board organization is user metadata; no implied launch/control; exact producer IDs; P9 |
| Global attention queue | Approvals/questions, failures, unreviewed results, unresolved comments; next-needed-item navigation | Oldest waiting order and source-authoritative actionable state; avoid duplicate alerts; P9 |
| Terminal continuity | Interactive tools/dev servers beside code, persistent logs, clickable file locations, real cleanup outcomes | Reuse Jobs owners; separate close/detach/stop/restart; bounded scrollback; P8/P10 |
| Session and dirty-buffer recovery | Restore tabs, anchors, drafts, review threads and unsaved content without eager runtime start | Versioned private storage, crash tests, retention, no effect replay; P3/P10 |
| Language intelligence and Problems | Definitions/references/hover/symbols and versioned diagnostics shared by editor and agent-linked output | Reuse LSP service; unsaved buffer ownership, stale rejection, resource limits; P3/P8 |
| Remote/SSH workspaces | Same Files/Changes/Agents/Jobs workflow on the actual remote host | Connection trust distinct from effect authority; reconnect never falls back to local; P10 |
| Extension/view API | Typed document providers, custom panels, commands, diagnostics and review sources | Reuse current extension/tool/MCP boundaries; versioned capability grants, no arbitrary UI-owned shell; isolate untrusted UI plugins if later supported; P11 |
| Responsiveness and international input | Shared focus router, IME/paste handling where terminal supports it, Unicode cell mapping and complete translated labels | Real terminal protocol/emulator tests; no collision with terminal controls; P0/P11 |
| Observability and performance tooling | Input-to-frame probes, bounded projections, request generation IDs, reproducible fixture capture and failure replay | No source-content telemetry; baseline and before/after results; P0 onward |

Fresh's alternative keymaps, macros, Markdown preview/TOC and internationalization are included as later extensions of editor/command/document contracts. Do not make a second embedded scripting runtime or alternate renderer a prerequisite; evaluate those only against concrete plugin isolation or rendering requirements.

## 8. Validation and definition of done

### Deterministic and real-repository checks

- Navigation/focus: rapid key batches, editor typing, modal nesting, approval arrival, hidden panes, narrow resize, same-name tasks and disappearing selection. No implicit prompt; no Escape bubbling into run cancellation.
- Text engine: property-based edit/undo equivalence against a simple model; Unicode/graphemes, UTF-16/byte conversions, CRLF, final newline, encodings, huge single lines and boundary chunk splits.
- Files: ignored/hidden/untracked/binary entries; unreadable/deleted paths; symlink containment and replacement; submodules/nested repos; non-Git dirs; Windows/case sensitivity differences.
- Concurrency: local dirty buffer vs agent write; stale save and stale multi-file refactor; concurrent external edit; file move/deletion; failed receipt or interrupted authority; recovery cannot overwrite newer bytes.
- Git: temporary real repos with partial staging, replacements, EOF/mode-only changes, renames/copies, conflicts, staged+unstaged files, untracked deletions, detached/unborn HEAD, linked worktrees, sparse/split index and SHA-256 repositories where available. Verify index blobs and working files, not just visible diff text.
- Review: immutable attachment bytes across queue and restart, unique/ambiguous anchors, reviewed flags invalidated by revision, exact run links, export/import limits, old records and unavailable evidence.
- Processes/remote: exact generation, no PID-based adoption, bounded cancellation/cleanup, stale host/older capability response, SSH disconnect/reconnect, host-key change and wrong-worktree refusal.
- Compatibility: old saved chats/attachments remain readable; `/changes` argument form and `/diff` documented; headless JSON/protocol output unchanged; missing optional native/LSP/PTY backends are explicit.

### Terminal and performance gates

Use real OpenTUI fixtures and tmux captures at 60×18, 80×24, 100×30, 120×32 and 160×40 in both themes. Cover mouse and keyboard, terminal-default backgrounds, ASCII fallback, wide/combining glyph paths, legacy/modern keyboard protocols, paste and SSH latency. Verify Linux, macOS and Windows where advertised; untested platforms remain labeled.

Proposed reference-machine targets, measured before release rather than asserted now:

- p95 input-to-frame ≤50 ms for ordinary file/editor navigation and ≤100 ms while agents and logs stream.
- Cached file/view switch ≤100 ms; first usable content for a normal file ≤300 ms locally, excluding backend cold start.
- 100,000-file inventory stays incremental and cancellable; initial shell does not wait for full traversal.
- 100 MiB and 1 GiB text fixtures open to a usable window without whole-file allocation; target incremental editor memory ≤64 MiB over idle for read-only large mode, with measured line-index/cache limits and separate edit/undo budgets.
- Large diffs/search results disclose caps and have paged/ranged access; no full stringify/reparse on each streaming frame.
- No material regression to chat streaming, startup or existing reader benchmarks. Report absolute timings, environment, tails and memory; revise architecture if targets fail.

**Independent usability gate — five-developer trial (not run).** Use a disposable fixture with a stale citation, a three-file change with neighboring edits, two attention targets, and a draft with a mid-text cursor and an attachment. Give the same short orientation on both the baseline and candidate; alternate their order between participants. Time opening a cited line and returning, attaching a selection, reviewing/requesting a change, staging one edit without its neighbor, recovering a draft, and finding the next decision without actioning it. For each participant/task/version record time to completion, wrong target, draft/attachment loss, and whether help was required (no source or prompt content). Target: at least four of five finish core browse/review tasks unaided in 30 seconds, with zero data loss or wrong-target actions. Record results before claiming a speedup; automated terminal fixtures do not count as participants.

### Commands during implementation

Use pinned Bun 1.4.4 / OpenTUI 0.9.9; inspect current scripts before running. Planning alone does not require feature test execution.

```sh
bun --version
(cd cli && bun run typecheck)
(cd cli && bun --no-env-file --no-install test --preload ./scripts/preload-opentui.ts --isolate <affected-test-files>)
(cd cli && bun run test)
(cd cli && bun run test:native-ui)
(cd sdk && bun run typecheck)
(cd sdk && bun run build)
(cd common && bun run typecheck)
```

Run affected SDK/common/native tests for contract changes, existing workspace-navigation integration for navigation changes, and new owned tmux/loopback fixtures for Files→Changes→agent→review. Reuse `scripts/tmux/` and private temporary profiles/repos. Exercise packaged `--help` first, then fixture-backed interactive behavior; don't use live providers to prove navigation. Before a PR/push, run documented CI-local gates and review generated output separately.

### Release completion

Each package has passing appropriate checks, actual terminal evidence, documented platform/capability limits and explicit remaining gaps. Ship useful slices behind negotiated capabilities; storage additions are versioned and recoverable. Rollback must retain dirty-buffer recovery and review data and must not delete authority records, release uncertain job custody, or replay effects. The complete vision is finished only when the core user journeys and corresponding P0–P11 gates pass; screen reachability alone is insufficient.

## 9. Coverage, assumptions and first implementation slice

This was bounded comparative planning, not an exhaustive defect audit. Local inspection covered the CLI integration seams plus selected SDK/common/native authority context. Fresh research sampled architecture, editor/navigation, Git plugins/docs/tests and orchestration/persistence sources at the pinned revision; no Fresh or Openbuff runtime benchmark was executed.

| Scope | Plan treatment |
| --- | --- |
| `cli/` | Primary shell, editor, review and UX implementation surface |
| `sdk/` | File/Git/LSP/review/execution adapters and capability transport |
| `common/` | Shared contracts, containment/ignore/text conversion and type compatibility |
| `rust/` | Existing authority preserved; optional ranged document acceleration only where measured |
| `packages/indexer/`, `packages/code-map/` | Share discovery/invalidation and language metadata; symbol extraction is not syntax rendering |
| `packages/agent-runtime/`, `agents/` | Only selection/review handoff and provenance seams as needed; no unrelated agent-policy rewrite |
| `packages/internal/`, `packages/build-tools/`, scripts/release/CI | Packaging/provenance/performance validation when new dependencies/assets are introduced |
| `evals/` | Optional deterministic workflow/benchmark coverage; no broad benchmark redesign |
| `.agents/`, docs | This plan and later help/design/testing updates |
| Unrelated repositories, desktop/web editor replacement, billing/provider redesign | Outside the requested terminal workspace plan |

Engineering domains are addressed through authority/containment (security), exact versions/patches (correctness), focus/concurrency/recovery (state), truthful unavailable/partial states (errors), range/viewport work (performance), reuse/provenance (dependencies), real boundary/terminal tests (coverage), and versioned SDK/storage/CLI compatibility (contracts). These are planned checks, not an audit certification.

Defaults settled by this plan: retain OpenTUI; use Fresh as a behavioral/architecture reference; full editing is in the destination scope; same conversation stays accessible; live Git is separate from captured agent output; observation ships before mutation; remote/plugin complexity remains in the roadmap.

The original first slice (P0 shell/focus plus P1 lazy tree and bounded viewer) is delivered. Next: validate the citation and attention round trips with people, then use the results to choose the next P8/P9 increment. Do not treat successful route navigation as PTY, SSH or workboard completion.
