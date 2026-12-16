# Openbuff CLI guide

English | [简体中文](./cli-guide.zh-CN.md)

This guide covers the interactive CLI, agent results, providers, plans, memory, automation, and local coordination. Start with [Getting started](./getting-started.md) for your first connection, or the [project overview](../README.md) for installation and the SDK.

## Contents

- [Start and resume](#start-and-resume)
- [Composer and navigation](#composer-and-navigation)
- [Agents and results](#agents-and-results)
- [Providers and model routing](#providers-and-model-routing)
- [Planning and execution](#planning-and-execution)
- [Checks, approvals, and project trust](#checks-approvals-and-project-trust)
- [Context, indexing, and memory](#context-indexing-and-memory)
- [Workspace, sessions, and Jobs](#workspace-sessions-and-jobs)
- [Headless use](#headless-use)
- [Custom agents, skills, and MCP](#custom-agents-skills-and-mcp)
- [Command directory](#command-directory)
- [Troubleshooting](#troubleshooting)

## Start and resume

Release prerequisites: macOS 11 or newer; on Windows, terminal tools require Bash (Git for Windows, Openbuff inside WSL, or `OPENBUFF_GIT_BASH_PATH` for a custom installation). Unix session linking and Linux-only native features are described separately below.

```sh
openbuff
openbuff --cwd /path/to/project
openbuff "Find the cause of the failing API tests"
openbuff --plan "Investigate the migration before changing source"
openbuff --continue
openbuff --continue <conversation-id>
```

Run from the repository you want to work on, or pass `--cwd` for interactive launches. Positional arguments are prompt text, not a directory. A plain local launch restores a usable conversation for the worktree and leaves the composer idle. Explicit prompts start work; opening a conversation does not replay interrupted tool effects.

`/new` starts a chat. `/history` browses saved local chats; Enter resumes the selected chat and Ctrl+O inspects it. `/prompts` or Ctrl+R searches previous prompts and fills the composer without sending. `/undo` and `/redo` change conversation messages; they are not filesystem rollback commands. Workspace snapshot commands `/undo-turn`, `/restore`, and `/bisect-turn` have separate preview/apply flows and require the relevant host capability.

Set `"landingView": "workspace"` in the profile's `settings.json` if you prefer Workspace on a plain local launch. UI preferences, including the chosen agent mode, are separate from provider configuration. [Environment variables](./environment-variables.md) describes profile locations and overrides.

## Composer and navigation

| Key or action | Behavior in chat |
| --- | --- |
| Enter | Submit the message or accept the active suggestion. |
| Ctrl+J / Shift+Enter / Option+Enter | Insert a newline when distinguishable by your terminal. Backslash followed by Enter is another multiline entry option. |
| `@` | Find available agents or project files. A file selection also captures an attachment. |
| `/` | Search slash commands and enabled skill commands. |
| Tab / Shift+Tab | Navigate suggestions. Outside menus, Tab can complete a file before cycling modes; Shift+Tab cycles modes. |
| Ctrl+V | Paste text, copied file paths, or images where clipboard support is available. Large text can become an attachment. |
| Ctrl+P | Open the command palette, including Files, Output, Work queue, Attachments, and session details. |
| Ctrl+R | Search prompt history. |
| Ctrl+T | Fold or expand agent activity. |
| Page Up / Page Down | Scroll the conversation. |
| F6 | Enter or leave the conversation's visible controls; Tab moves among them. |
| F2 / F3 / F4 | Files / Changes / full Chat. |
| F5 | Switch focus between the document pane and docked Chat on wide terminals. |
| F7 | Workspace. |
| F8 | Agents. |
| F9 | Extensions in ordinary chat; the missing-provider setup surface can use it for setup. |
| F10 | Jobs. |
| Esc / Ctrl+C | Local panels/editors take priority. With no such owner, interrupt active work; Ctrl+C clears a nonempty draft first. |

Shortcuts depend on the focused view. In Files and Changes, the current worktree and Git branch appear once in the shared header. The focused list, diff, or editor shows a compact action bar; **F6 Actions** opens its grouped commands and shortcuts. F6 still enters or leaves the conversation controls when Chat owns input. Existing direct shortcuts remain available.

Use `/files` to browse local directories and read source without sending a prompt. Use `/changes` to review current staged, unstaged, untracked and conflicted paths. Both are also available from Ctrl+P, the shared Chat/Files/Changes header, and F7 → F Files / G Changes. At 150 columns and 28 rows or larger, Files and Changes share space with the same live Chat; F5 changes pane focus. Smaller terminals use one main pane. Questions and command approvals take priority, then return to the retained pane and reading position. Enter opens an entry, Tab switches panes, R refreshes, and Escape returns from the preview to the list and then to the originating view. I opens the bounded capture in the existing reader for find, wrapping and copying. In a source preview, press **V** to select a line range with ↑/↓, **A** to add that captured range to composer context, and Escape to cancel selection. The selection includes its path, line numbers, capture revision and any preview-limited notice; it is capped at 32 KiB and is not sent until you submit the prompt. Existing drafts and conversation position stay in the current session.

Click **Citations** on a completed answer, or use **Ctrl+P → Answer citations** for the latest one. The list keeps `path:line`, `path:start-end` and local Markdown `path#Lstart-Lend` references in answer order (up to 32). **↑/↓** select; **Enter** shows matching source from a retained read or the new side of a complete review diff in that answer. If neither is available, local sessions show **Current source**, not an answer-time snapshot. **Esc** returns to the same list entry, then to the draft. **P** on a citation opens its current worktree location in Files; **F4** returns to Chat. External URLs are not fetched, and attached sessions never inspect a same-name file on the client.

Click a folder or press **Enter** to expand or collapse it in place. **Right** expands; **Left** or **Backspace** collapses the selected folder or selects its parent. The Files header has separate **Hidden** and **Ignored** toggles shared with search. Press **.** in the file list to toggle hidden files such as `.agents`; enable **Ignored** as well if the plan is ignored. Neither toggle makes protected paths readable. The default hides dot paths and applies nested `.gitignore` rules; global Git excludes and tracked-file exceptions are outside this scope. Hidden views suspend observation, and **R** refreshes the open tree. Directory pages contain at most 2,000 entries; **M** loads more for the selected folder against the same directory and ignore-rule revisions. **Reveal active** or **Ctrl+Shift+L** expands the active file’s parent folders and selects it. In the Files list, **Q** opens fuzzy Quick Open and **Ctrl+Shift+F** opens literal project text search. Search retains the query and result selection, includes dirty buffers, and checks each hit's source version before opening. **Ctrl+R** refreshes retained results. Local ranged ports search complete files as a cancellable stream with bounded results; capture-only hosts disclose partial coverage.

Complete UTF-8 text captures up to 256 KiB support **E** to edit, **Ctrl+S** to save, **Ctrl+Z/Y** to undo/redo, **Ctrl+D** to select a word or add another occurrence, and **B** in read mode for a block selection. Tabs retain modified buffers through directory and pane navigation; **Ctrl+Tab** cycles tabs and **Ctrl+W** closes a clean tab. Clicking a file in the list opens a replaceable **[preview]** tab; **Enter**, **P**, the **Pin** action or entering edit mode retains it. Quick Open/search opens retained tabs. Modified drafts and offered recovery drafts are never replaced as previews. At 32 retained tabs, close a clean tab before opening another file; pinned tabs are not silently evicted. The **←/→** actions, or **Alt+Left/Right** in read mode, traverse up to 128 file/line history entries, reopening closed previews through the file service. Failed reads leave the current document and history position unchanged. Alt+Arrow still moves by words while editing; Meta+Arrow retains input line navigation. **O**, pressed twice in read mode, discards local edits while retaining their recovery copy. **/** finds literal text, **G** goes to a source line, and **V** selects lines for attachment. Larger files remain read-only, with **N** for the next byte window and **G** for a bounded source-line lookup. The editor uses an indexed balanced rope for editable buffers. Read-only large documents use bounded clean-chunk caches and a sparse line index; **/** streams full-file literal search, **N** reads the next byte window, and **G** seeks a source line. Editing remains limited to complete captures up to 256 KiB; the buffer engine has its own 1 MiB UTF-8 limit. Undo keeps the newest 100 transactions within an 8 MiB history budget. Continuing to type drops the oldest undo steps; saving is not required to make room. **W** toggles wrapping, Left/Right scroll horizontally, **N/Shift+N** revisit small-buffer find matches, **T** copies the current line or range, **K/J** set/revisit bookmarks, and **[/]** reorder the active tab. Editing supports Tab/Shift+Tab indentation and Ctrl+/ line comments.

Saves verify the exact saved disk basis through repository mutation authority. A concurrent change refuses the save; it never silently replaces disk bytes. Clean buffers reload when observed; replacing the file identity creates a conflict even in a clean tab. The displayed text and its attachment revision stay together until the replacement is accepted. Modified buffers retain their local text. **I** compares base/local/disk, **O** twice adopts the observed disk, and **M** twice after comparison explicitly adopts that disk revision as the new save basis while retaining local text. Ctrl+S remains necessary to write the result. Recovery records live in private state outside the project. Accepted edits are synchronously journaled on hosts whose private-storage capability check passes; failed writes retain pending bytes and disable further editing. Native CI verifies guarded saves, dirty-buffer restart recovery and dedicated file operations on Linux, macOS and Windows. Linux recovery uses descriptor-backed storage; macOS checks no-follow paths, POSIX ownership/modes and fresh native extended ACLs; Windows uses explicit current-user ownership, protected private DACLs and local NTFS/ReFS workspace reads. The Windows Rust authority's named-pipe transport, exact file operations and restart reconciliation pass real SDK/editor integration. Native Windows mutations preserve complete file security and require `SeSecurityPrivilege` already assigned to the daemon token; unavailable security access refuses before publication. Native macOS file transactions use held directory descriptors, exclusive renames and metadata-preserving replacements, including ACLs and bounded extended attributes/resource forks. Linux, macOS and Windows run the SDK/editor daemon integration suites on their actual OS runners. Selecting an unsupported native operation still fails closed without switching writers. **Recover drafts** (**Ctrl+Shift+R**) lists retained drafts at startup; **U** restores an offered draft into a clean buffer without writing source. It refuses to replace a modified buffer; save it or deliberately retain/discard it first. Close, exit, conversation/project changes and attach/detach offer **Save**, **Keep recovery**, or **Cancel** for modified buffers. Recovery records contain inert data and never replay actions. In a local F7 Workspace, **R Saved views** opens private view checkpoints. Press **S** there to save the current route, unsent composer draft and attachments, editor tabs, split and anchors. **Enter** restores after worktree-scope and recovery checks; it runs no commands or prompts. **X** removes the view record while leaving editor recovery available.

Language actions run only when requested: **S** symbols, **D** definition, **R** references, **H** hover, **C** completion, **F** formatting, **L** diagnostics, **Z** rename and **U** code actions when no recovery draft is offered. Lists support ↑/↓ and Enter. Formatting, completion, rename and text-only code actions show a version-bound preview; **↑/↓** chooses a proposed file and **I** inspects its complete before/after capture. **Y** applies to buffers after rechecking disk and live owners. Save remains separate. Refactors require complete retained captures of all targets; unsynchronized targets and server commands/resource operations are refused. **X** previews current-buffer literal replacement; **Ctrl+Shift+H** opens project replacement, including dirty buffers, with explicit apply and undo per file. **New / Save As / Move / Delete** (**Ctrl+Shift+N**) offers separate guarded file operations and retains recovery. Missing language capability is reported explicitly. Browsing does not start or install language servers.

Git Changes currently requires the repository root; attached hosts and unsupported file-read platforms show unavailable states. Selected native/daemon save authority can be unavailable and never falls back to an unguarded write. Git previews disable external diff, text conversion and configured clean/process filters; the comparison uses raw working-file bytes. The palette's **Captured changes** action and `/captured-changes` open historical agent diffs and receipts. `/git-status` explicitly prints short Git status. `/changes <args>` retains short Git status output, and `/diff <args>` retains its prior command behavior.

In **Changes**, press **S** to cycle between all, staged, and unstaged (including untracked and conflicted) paths, or to return from a read-only scope. **B** compares the merge base of a supplied Git ref against captured HEAD. **Z** shows Combined Changes from captured HEAD to raw working-tree bytes, one row per path; **E** reviews a commit: a root uses the empty-tree baseline, and a merge requires a numbered direct parent (for example, `HEAD 2`). None of these three scopes can mutate the index or worktree. Missing parents and unavailable paths are reported, not substituted. Use **[ / ]** to jump hunks, **, / .** to move between changed paths, **F** to filter paths (**Shift+F** clears it), and **/** to find literal text. **W** switches between unified and split review when the pane is wide enough, **T** folds/expands unchanged context, and **J** shows whitespace. Intraline emphasis highlights isolated replacement pairs. View changes never change the raw patch used for selections or guarded mutations. **H / L** open navigable file history or blame at captured HEAD. In those views, **Enter** opens the exact historical path and line, **C** inspects the commit, **N** loads the next history page, and **Esc** restores the previous capture. Renames keep their historical filenames; missing/deleted blobs are reported explicitly. Refresh captures a new tip.

**F6 → Compare two revisions** accepts `base target [direct|merge-base]`; the default is direct tree comparison. Both endpoints are pinned to local commit IDs. **F6 → Review stash snapshots** lists captured stash IDs: **W** reviews the worktree component, **I** the index, and **U** retained untracked files. These views do not apply or drop stashes. In the file editor, **F6 → Compare** opens exact buffer-versus-saved-base, current disk, HEAD, or selected-ref text; unsaved text stays in its original buffer and grants no mutation authority.

Select an ordinary text conflict in Changes and choose **F6 → Resolve three-way conflict**. The editor shows Base, Ours, Theirs and Result together on wide terminals; **Tab** switches views on narrow ones. **N / P** moves between validated conflict blocks. **O / T / B / A** chooses Ours, Theirs, Base or exact concatenation of both sides; **E** edits a custom block result, **Ctrl+Enter** accepts it, and **Ctrl+Z / Y** undoes or redoes a choice. Inspect Result shows the complete assembled file. Choices retain exact whitespace, CRLF and final-newline state. **Ctrl+S** saves only the worktree after rechecking the captured disk and Git stages. Native Linux, macOS and Windows replacements use a post-staging publication checkpoint: the daemon holds its authority while the client verifies Git state, competing buffers and input ownership. Refusal, disconnect or timeout aborts before writing; older daemons refuse the guarded operation. Saving leaves the index conflicted: review and stage separately. Dirty results use the existing Save / Keep / Cancel lifecycle and private recovery. Competing dirty buffers, changed stages, manually altered/unmappable conflict markers, binary/type/delete conflicts, applicable Git attributes and unsupported selected publication authorities refuse explicitly.

Press **K** to mark a complete, current capture viewed. Viewed state is tied to its exact revision; when it changes, reopen the new capture before marking it viewed. **C** saves a private review note on selected diff lines. **F6 → Note on entire review** captures the current path and revision inventory when it is complete. **N** opens retained notes; **F** switches between unresolved and all notes, **P** replies, and **M / J** open Markdown or JSON exports in the reader. **A** adds a note and its capture to the composer; it does not send a prompt. After sending, **L** in Notes opens evidence tied to that original note revision: committed submission, observed registered run, returned outcome and any captured mutation receipts. A receipt does not prove a change addressed the note. Resolve notes explicitly. If a newly opened, complete diff uniquely matches an original line note in the same checkout and scope, Notes shows the mapped location separately; ambiguous notes stay outdated and the original never changes.

On a supported local Linux, macOS, or Windows repository, open a live changed file and press **G** to preview an index-only stage or unstage. **F** previews the whole file, **H** previews the highlighted hunk, and **Space** marks an edit (both sides of a replacement stay together); press **Enter** to preview marked edits and **Y** to apply the exact preview. **Tab** inspects old and proposed index contents. Ordinary Git locks and stale revisions cause refusal. Unsupported Git representations or conversions are refused; precise operations support eligible UTF-8/LF edits only. The index panel never writes the worktree or runs hooks. Discard and commit use separate confirmation panels.

On a supported local checkout using cooperative mutation authority, open a tracked file with unstaged text changes and press **D**. Review the current worktree and proposed index bytes with **Tab**, then press **Y** to discard those unstaged changes. The operation leaves the index and HEAD unchanged, refuses unsaved editor buffers or stale previews, and retains a private copy before writing. **U** opens discard recovery; Enter previews the selected record and **Y** restores it only if the original verified postimage is still present. Unconfirmed outcomes are never replayed.

Press **P** in Changes on a supported local checkout to review the **complete** staged patch, not just the selected file. **Tab** lists every staged path; **M** sets the message; **Y** confirms a local commit of the reviewed tree. Git lock contention and a changed HEAD or index cause refusal. Repositories with unsupported index/ref formats, installed hooks, custom hook policies, or required signing are refused rather than bypassed. No push runs automatically.

Local Git mutations still require an ordinary checkout and the relevant filesystem and writer capabilities. They do not support linked or separate Git metadata directories, unsupported index formats, or paths requiring content conversions. Discard needs a writer that can recheck the Git basis while publishing; it does not switch to another writer if that capability is absent. These are separate from managed-worktree landing and snapshot publication.

In **Jobs**, Enter on an unambiguous absolute in-worktree `path:line` in a local retained log opens a bounded preview of current source; Esc returns to the same log position. Relative and attached/shared log paths do not trigger local reads. Jobs v1 still supports logs and each job’s reported stop permission when an older host does not advertise the optional capability report. Interactive input, resize and PTY reattachment are not provided by this log reader.

### Task terminals and Problems

**F10 Jobs → T Task terminals** (also in **Ctrl+P**) opens the local terminal list. **N** offers a new shell; **Enter** confirms. It starts in this worktree and runs with your OS permissions, not the agent’s permissions or a sandbox. OpenTUI handles full-screen terminal applications, paste and resize. **F6 Controls** opens terminal actions; the running program receives ordinary Escape and Ctrl+C. **Back** or **F4 Chat** leaves the process running. Reopen the same terminal from Jobs; nothing is relaunched. Use **Stop this process** and confirm to stop the exact child. Exited terminals keep a bounded capture; **D Forget** removes a settled row. An unconfirmed process retains its place rather than granting a new slot. Exiting Openbuff stops its owned terminal children; descendant cleanup is not guaranteed. Terminals cannot be restored after the CLI exits.

**F6 → Inspect output and source locations** opens the frozen output tail. **Enter** on an unambiguous absolute `path:line` previews current worktree source; **Esc** returns to the same capture. **F6 → Capture Problems** projects recognized compiler messages from the tail. Choose absolute paths by default, or the explicit worktree-relative option only when the command ran there. Neither capture is a verified view of the original source.

**F10 Jobs → P Problems** or **Ctrl+P → Problems** combines version-bound editor Diagnostics (**L** in Files), retained agent validation diagnostics and captured task diagnostics. **S** and **F** filter severity and source. Select a diagnostic with arrows or the mouse; **Enter** opens its exact editor location if the buffer is still current, **I** inspects the evidence, and **D** reads a separately labeled current disk preview for captured diagnostics. **Esc** returns to the previous view. No tool or language server starts by opening Problems.

Interactive terminals use Bun’s local PTY/ConPTY on Linux, macOS and Windows. Attached sessions, PLAN and unsupported runtimes cannot open a local shell from this view. Existing agent Jobs remain captured logs with their own ownership and stop rules; they cannot be converted to interactive terminals.

### Workboard and preferences

Press **F7 → B Workboard**, or choose **Workboard** from **Ctrl+P**. Tabs **1–5** show Attention, All, Pinned, Running and Recent. **/** filters by title, status or source. **T Next needs me** inspects the oldest observed wait first, then failures and unseen review evidence. It does not accept an offer, resolve a note, acknowledge a result or act on a process. **Enter** inspects the exact selection; **O** opens a reported session or worker destination through its existing guards. **P** toggles a private local pin; **R** refreshes the admitted sources. Attached boards do not read client-side notes or jobs. **Esc** returns to the same view and draft.

From the Workboard, **D Dock** (or **Ctrl+P → Worktree dock**) lists the local folders you've admitted to this profile. **A** prepares an absolute canonical path for review; **Y** confirms it. **G** sets a group and **X** removes an entry after confirmation. The Workboard aggregates local job observations and unresolved notes from those roots and labels every off-root row with its source. **W** cycles root filters; **T** still considers all admitted scopes. A missing or replaced root is unavailable, never silently rebound. **Enter → Y** on an admitted root explicitly opens it through the normal project and dirty-editor guards. A pending draft blocks the switch; reading the dock does not change the current checkout or grant project trust. Attached sessions and PLAN do not read other client worktrees.

Choose **S Preferences** on the Workboard or **Workspace preferences** in the palette. Review and explicitly save profile changes for theme, startup landing and auto-copy selection. **K Navigation keymap** (also in **Ctrl+P**) accepts an unmodified function key or a function-key chord such as **F12 B** for bare-Chat navigation. Select a destination, capture the stroke(s), then review and explicitly save. **Off** unbinds that shortcut; **Inherit** removes the override and uses the default or legacy Workboard/Problems preference. Conflicting bindings and reserved keys are refused. Esc, timeout, or a higher-priority prompt cancels a pending chord. Text input, editor actions, stop controls, and pane-local bindings keep their existing owners. **Tab → Shortcuts** shows context-labelled defaults; the keymap shows effective navigation bindings.

In **F7 Workspace**, **T Next needs me** (also clickable) opens the oldest incoming assignment offer for your authenticated worker before a completed assignment reported to your lead. **Esc** goes back to the same Workspace selection. Viewing a result here marks it seen only in this Chat view; it does not accept, start, acknowledge or resolve anything. Offers remain pending until explicitly answered in Sessions & inbox. Live questions and approvals still preempt this view. The separate **Needs attention** group lists waiting, blocked, interrupted and failed work; it is not a global cross-worktree queue.

### Attachments and queued work

Use `@path`, the palette's file selector, clipboard content, or `/image` to include context. Inspect attachments before sending, especially when a paste has been converted to a text attachment. Images require a configured model with vision support.

Messages submitted while busy enter the queue with their selected mode and attachments. **Ctrl+P → Work queue** lets you inspect, edit, reorder, pause, restore, or remove entries. Enter inspects an entry; E edits; M changes its mode; `[`/`]` reorders; P pauses/resumes. Clearing work uses the displayed review/confirmation controls.

An interruption or refusal can park queued work. Use the displayed **Resume** action when ready; stopping a turn does not authorize automatic replay of uncertain effects. Do not treat Ctrl+C as a universal queue-resume shortcut.

## Agents and results

A task may delegate repository discovery, reasoning, editing, command execution, testing, or review to specialized agents. Available agents and tools depend on your mode, registry, and host. A role name does not grant tools the template or host withheld.

Each child sends its settled result after its own receipt and artifact writes complete. Siblings can keep running. The inline card distinguishes **Complete**, **Partial**, **Failed**, and **Cancelled**; a partial task report can accompany completed model execution.

Folded cards show a multiline **Result**, with **Show more result** / **Show less** for longer reports. Expanding activity reveals captured tool calls and reasoning when available. **Inspect agent** opens the retained evidence; Agents gives a focused activity view. Long or truncated output is labeled rather than silently treated as a complete capture.

### Agents screen

Press **F8**, then select a worker or follow an agent link from a spawn result. On narrow terminals, Enter opens details and Tab switches between roster and details.

| Control | Action |
| --- | --- |
| I | Inspect captured output. |
| T | Read the full captured task. |
| Y | Read captured thinking when available. |
| P | Navigate to the parent. |
| S | Give guidance to an eligible live agent for a subsequent model step. |
| Left / Right | Browse turns. |
| L | Return to the current turn. |
| H | Load earlier local turns when available. |
| C | Sessions & inbox. |

The inspector supports search with `/` or Ctrl+F, N/Shift+N for matches, G for a line/row, O for outline, W for wrapping, C for copy, E for export, and D for provenance. Its help lists controls available for the current document.

### Context and usage per agent

When observed, cards and Agents details show:

- **Context:** current estimated context tokens and the active window.
- **Tokens:** provider-reported input, output, cache-read, and cache-write subtotals for that exact instance.
- **Memory:** reuse decisions, evidence served, remaining gaps, and recorded decisions.

Missing counts are unknown; incomplete totals are labeled partial. Context size differs from cumulative provider usage. Memory counters do not measure memory tokens. `/usage` keeps conversation/process usage observations, but is not a provider billing statement. Child memory summaries stay with the child rather than being appended to the orchestrator's transcript.

## Providers and model routing

### Set up and inspect

```text
/setup
/provider
/provider status
/provider connect codex
/models
```

`/setup` reviews the provider, model, destination file, and active effect before saving. `/provider` opens provider management. `/models` selects configured models or named routes. For a custom service, select the compatible API it actually supports; service branding alone does not establish protocol compatibility.

Supported provider types are `openai-compatible`, `anthropic-compatible`, and `chatgpt-oauth`. OpenAI-compatible providers can advertise Chat Completions and/or Responses. OAuth is a separate connection from an OpenAI API key. OpenCode Go's current preset uses `OPENCODE_API_KEY`; its legacy endpoint preset uses `OPENCODE_GO_API_KEY`.

A complete user-global `openbuff.json` example is below. Replace the model with one your provider account can use, then export the named key variable before launch. Configuration files use strict JSON: no comments or trailing commas.

```json
{
  "providers": {
    "openai": {
      "type": "openai-compatible",
      "baseURL": "https://api.openai.com/v1",
      "apiKeyEnv": "OPENAI_API_KEY",
      "models": ["gpt-5.5"]
    }
  },
  "defaultModel": "openai/gpt-5.5"
}
```

For local inference, run a compatible server, install its model, and configure its endpoint and model ID. The SDK's [Ollama example](../sdk/README.md#configure-the-examples) shows a concrete configuration. Provider configuration enables routing; it does not install or download a model.

### Configuration scopes and precedence

- `OPENBUFF_PROVIDER_CONFIG` selects one configuration root plus its includes/fragments. It replaces normal discovery; it is not another overlay.
- Otherwise, Openbuff loads the profile's `provider-config.json`, then `openbuff.json`, then eligible `openbuff.json` files walking from the current directory upward. Later declarations win, so a discovered ancestor can override an earlier project declaration, subject to trust checks.
- Includes and alphabetically expanded fragments load before their declaring file. A provider definition replaces the earlier same-ID definition as a whole; routing maps merge by key.
- `OPENBUFF_CONFIG_DIR` relocates the profile. Otherwise the user config directory follows the platform resolver (`APPDATA` on Windows, then XDG configuration, then `~/.config/openbuff`). `~/openbuff.json` found by ancestor discovery is not the same as the user-global profile file.

Use `/provider status` or shell `openbuff provider status --json` to inspect effective sources. Do not infer effective configuration from the file you most recently edited. See [configuration](./configuration.md) for merge, origin, and trust details.

### Modes, agents, accounts, and failover

Without a per-run override, built-in roots use `modes.default`, `modes.plan`, or `modes.executePlan`; agent-specific routes use `agents[agentId]`, then `defaultModel` supplies otherwise-unconfigured work. Existing mode/agent routes can take precedence over a newly changed default.

You can route every agent to one model, or select different models for discovery, editing, and review. Named routes (`route:<name>`) define ordered provider/model/account candidates. Adding a named account does not activate it: select that account in a route candidate. For example, after configuring the `openai` provider and exporting `OPENAI_WORK_KEY`:

```sh
openbuff provider account openai work --scope global --key-env OPENAI_WORK_KEY
openbuff provider route work --scope global --candidate '{"provider":"openai","model":"gpt-5.5","account":"work"}' --set-default
```

Shell writes require `--scope global|project|explicit`; add `--dry-run` to preview. `--key-env` accepts the variable's name, not its value. [Named routes](./configuration.md#failover-routing) explains eligibility, shared quota, and why failure after visible output or tool dispatch is not replayed on another provider.

Reasoning effort has separate defaults, mode, agent, and route settings. Supported effort names are `high`, `medium`, `low`, `minimal`, and `none`. Adaptive reasoning fills an unspecified effort; it does not select another model. An **Auto** label can therefore be correct even when another mode has an explicit effort.

### Diagnostics and model discovery

| Command | Network behavior |
| --- | --- |
| `openbuff provider doctor` | Local readiness only. |
| `openbuff provider doctor --catalog openai` | Explicitly fetches a model catalog. |
| `openbuff provider doctor --inference` | Sends a short fixed test prompt; may consume quota. Does not test tool support. |
| `/provider models openai` | Shows cached discovery. |
| `/provider models openai --refresh` | Previews a discovery request. |
| `/provider models openai --refresh --confirm` | Authorizes the live discovery request. |

Live discovery currently supports OpenAI-compatible providers. A discovered catalog is a cache, not an automatic provider-config rewrite. Review model additions and route selection separately.

## Planning and execution

Use `/mode:plan` or a local `--plan` launch for investigation and planning. Plan admission restricts source mutations and follows descendants. Designated plan-artifact operations are allowed; terminal work needs verified native read-only enforcement on a supported host. It is not a promise that arbitrary custom agents run in a universal OS sandbox.

```text
/mode:plan
/interview
/plans
/plan-use migration
/plan-status migration
/resume-plan migration
```

`/interview` helps clarify requirements. Plans are stored under `.agents/sessions/<slug>/`; `/plan-artifact` opens a retained artifact, `/plan-timeline` shows its history, and `/lessons` requests plan lessons. `/update-plan` and `/resume-plan` accept a target plus an optional note; when no target is supplied, they can open a picker. `/resume-plan` selects Execute Plan. There is no standalone `/plan` command.

Default, Plan, and Execute Plan preferences persist across New Chat and restart. A selected plan link is conversation-scoped; changing the active plan pointer does not silently retarget an existing conversation.

## Checks, approvals, and project trust

`/permissions` manages command approval mode. Shell launches accept `--approval-mode balanced`, `strict`, or `allow-all`. Approval policy and filesystem policy are different settings; an approved command is not proof that a change passed review.

Filesystem tool access defaults to unrestricted. `sandbox.mode: "project"` enables project containment for supported tools, with trusted path exceptions configured separately. This is not equivalent to OS-level process/network isolation. Genuine credential paths remain protected in project mode; public certificates and example filenames are not blanket secrets. Native tools can be unavailable for filtered or virtual filesystem views that they cannot safely represent.

Project agents, skills, MCP startup, provider definitions, and hooks follow the project's trust decision. Interactive setup explains what would be enabled. Headless `run` and `serve` remain untrusted unless explicitly granted. `--trust-project-agents` records a grant for reviewed project configuration; changes to relevant configuration can require trust again. Ancestor configuration and additional roots have separate checks.

Configure `fileChangeHooks` with actual project commands and path patterns. Inferred hooks require the documented explicit opt-in. `/review` requests static advisory review; it does not run the full validation gate. `openbuff review-runtime --command '<trusted local check>'` executes a selected check and returns an observation receipt, without gate credit. Use headless `--require-gate` when automation must require fresh validation and independent Base2 review.

## Context, indexing, and memory

| Command | Purpose |
| --- | --- |
| `/context` | Inspect recorded context composition and budgets. |
| `/compact [focus]` | Request context compaction. |
| `/index` | Inspect indexing; its usage lists status, rebuild, explanation, precise-index, and `/index recover --apply <receipt>` options. |
| `/usage` | Inspect observed provider usage and attribution. |
| `/memory` | Inspect six-layer project memory (`status`, `history`, `verify`, `preferences`, `strategies`, `backup`, `restore`, `playbooks`, `correct`, `forget`, `pin`). |
| `/memory operator` | Review exact supported local memory/knowledge changes through the operator workflow. |

Use `/index status` to check the selected engine, file cap and watch coverage. A watch gap leaves freshness unverified even if the index contains every file. Use `/index explain <query>` to inspect matches, then read the source before relying on them. For recovery, preview `/index recover` and apply its receipt in the same chat.

`knowledge.md` is editable project guidance. Durable knowledge, decisions, transcript recall, and procedures have different evidence and retention rules. Recording a decision does not verify its truth; reuse is distinct from fresh validation. Maintenance commands can change or delete records: read their displayed usage and preview/apply requirements. See [repository intelligence](./repository-intelligence.md) and [memory agent boundaries](./agents-and-tools.md#read-only-knowledge-and-memory-agents).

## Workspace, sessions, and Jobs

**F7** or `/workspace` groups work needing input, running work, and recent sessions. Enter acts on the selected row. When available: N starts a chat, H opens history, A opens Activity, J opens Jobs, C opens Sessions & inbox, L sets up this conversation as Lead, and M opens managed workers. Navigation alone does not launch work.

### Persistent workspace sessions

On a Unix host with tmux, start a named session to keep the same running editor, chat and task terminals when the client closes. Ordinary CLI launches remain independent.

```sh
openbuff workspace-session start project --root "$PWD"
# Detach with Ctrl+B, then D
openbuff workspace-session status project --root "$PWD"
openbuff workspace-session attach project --root "$PWD"
```

Use `start --detached` to start in the background, and add `--share-tasks` on `start` to permit read-only worktree job summaries for that host generation. Exit Openbuff inside the session to end it. A confirmed normal exit allows another start with the same name and root. Status reports the recorded lease, observed client count, host availability and cleanup. If an SSH client disappears while the host is still live, check status and use `attach --takeover` to reclaim an abandoned lease. A live client fences out competing attachments. Unconfirmed cleanup stays recorded. Check the original host before starting other work. Openbuff cannot recreate a dead terminal or certify descendant cleanup.

For remote work, install Openbuff and tmux on the target, configure its own profile and arrange non-interactive OpenSSH authentication. Obtain the server's public host key independently from a trusted administrator. Use its single-key OpenSSH public key file, the canonical absolute remote root and the same options on every call.

```sh
openbuff workspace-session start project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub --allow-interactive
openbuff workspace-session status project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub
openbuff workspace-session attach project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub --allow-interactive
openbuff workspace-session tasks project --ssh dev@build.example.org \
  --root /home/dev/project --host-key /trusted/build.pub \
  --and ci --ssh dev@ci.example.org --root /srv/project --host-key /trusted/ci.pub
```

Use `--port`, `--identity` and `--remote-cli /absolute/path/to/openbuff` as needed. `workspace-session tasks` queries up to 8 opted-in SSH hosts (`--share-tasks`) in one JSON summary without logs, stop controls or `--allow-interactive`; one unavailable host does not erase another host's snapshot. The transport bypasses SSH configuration files, disables agent forwarding, and pins the supplied server key. Remote start and attach require `--allow-interactive`, which grants access to a full interactive terminal under that account. Files, Changes, Agents, Jobs, extensions and their existing approval rules all run on that host. Connection or identity failures stop the request without local fallback or command replay. The separate `serve` socket workflow retains its existing restrictions. Linux loopback has been exercised. Native Windows hosting is unavailable.

### Linked sessions and managed workers

**F8 → C** opens Sessions & inbox. On supported Unix hosts, sessions in the same profile can exchange invitations and explicit Observe, Message, Steer, and Assign grants. Each linked worker uses its own workspace, model, budget, and approvals. An assignment offer needs its operator's acceptance and start; messages do not automatically start inference.

Managed workers are a separate opt-in local Linux feature requiring `/usr/bin/flock`. Explicit Lead setup, reviewed grants, budgets, and task delegation come first. Workers have a restricted tool set and cannot spawn more agents, run shell commands, or inherit approvals. Their Worktrees panel supports reviewed allocations and manual integration; validated native publication requires its own configured authority and receipts. Do not infer automatic merging from a completed worker.

See [local coordination](./local-mode.md#coordinate-running-sessions) for invitations, recovery, platform limits, and the exact controls available on your host.

### Background processes and shared services

**F10** or `/jobs` shows owned worktree processes, captured logs, and receipt details. Enter opens logs; X reviews a stop request. Lost ownership or unconfirmed cleanup is not a stopped process. Shared views cover participating processes in the same profile; they are not a general operating-system process manager.

Named services let approved callers share one owned process on Unix:

```sh
openbuff service approve dev --command 'npm run dev' --ready-line 'Ready on port 5173' --port 5173
openbuff service use dev
```

Replace the command, port, and exact readiness line with your project's output. Approval does not start the service. `use` holds a foreground lease; releasing one lease does not stop a process still borrowed by others. [Named services](./local-mode.md#approved-named-services) documents lifecycle and stop behavior.

### Serve and attach

`openbuff serve` uses ACP stdio by default. For a socket attachment, create an owner-private directory on a Unix host and start:

```sh
openbuff serve --socket /path/to/private/openbuff.sock --workspace-jobs
```

The directory must exist with owner-private permissions (`0700`). The host reports a token on stderr if you do not supply one. In another terminal, set `OPENBUFF_SERVE_TOKEN` privately, then:

```sh
openbuff --attach --serve-socket /path/to/private/openbuff.sock
openbuff jobs --serve-socket /path/to/private/openbuff.sock --cwd /path/to/project --json
```

Jobs access requires the host's `--workspace-jobs` opt-in. The host owns agent selection, execution, approvals, and trust; local mode/agent/approval overrides are refused on attachment. Reattachment uses the exact client chat ID shown in Workspace and its saved owner record; it does not substitute a new session when recovery is unavailable.

## Headless use

Run `openbuff run` from the intended project directory; it has no `--cwd` option.

```sh
openbuff run -p "Explain this package without changing files"
printf '%s\n' 'Inspect the API' | openbuff run --json
openbuff run --agent general-agent --timeout 120 -p "Inspect error handling"
openbuff run --model openai/gpt-5.5 -p "Summarize the diff"
openbuff run --continue -p "Now inspect the tests"
```

Headless continuation uses saved headless state, adds a new turn, and does not replay interrupted effects. Prefer `--continue -p "..."` to avoid confusing prompt text with an optional conversation ID.

| Option | Meaning |
| --- | --- |
| `-p`, `--prompt` | Explicit prompt; omitted prompt or a lone `-` reads UTF-8 stdin. |
| `--json` | NDJSON events on stdout; human diagnostics on stderr. |
| `--agent` | Select a CLI agent ID. |
| `--model` | Run-scoped configured primary for the root and descendants; configured failover still applies. |
| `--timeout <seconds>` | Overall deadline. Omission adds no default deadline. |
| `--output-schema <file>` | Require a bounded JSON Schema object result. |
| `--require-gate` | Require fresh configured validation and independent Base2 review. |
| `--approval-mode` | Select command approvals for the invocation. |
| `--trust-project-agents` | Explicitly trust reviewed project configuration/extensions. |

For structured output, save a schema such as `result-schema.json`:

```json
{
  "type": "object",
  "properties": {
    "summary": { "type": "string" },
    "files": { "type": "array", "items": { "type": "string" } }
  },
  "required": ["summary", "files"],
  "additionalProperties": false
}
```

```sh
openbuff run --output-schema result-schema.json -p "Summarize the repository and list relevant files"
```

Without `--json`, schema mode prints the validated object. With `--json`, it emits events and a final validated result event. Unsupported schemas or unconfirmed results fail rather than being presented as valid JSON. Headless success exits 0; failure, timeout, or a missing required gate exits nonzero. Model completion alone is not task acceptance.

## Custom agents, skills, and MCP

`openbuff init` creates missing starter `knowledge.md` and `.agents/types/` files locally without a model request. The TUI `/init` follows a separate assistant-driven initialization flow. Existing files are retained.

Project-local agent definitions take precedence over parent and home definitions when admitted. Markdown agents declare a name, description, tools, and instructions; TypeScript agents can also use generators. For example, save `.agents/package-summary.ts` after initialization:

```ts
import type { AgentDefinition } from './types/agent-definition'

const agent: AgentDefinition = {
  id: 'package-summary',
  displayName: 'Package Summary',
  toolNames: ['read_files', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const read = yield {
      toolName: 'read_files',
      input: { paths: ['package.json'] },
    }
    yield {
      toolName: 'set_output',
      input: { packageRead: read.toolResult ?? [] },
    }
  },
}
export default agent
```

This example returns the actual read result, including a failure when the manifest is unavailable. Use `@package-summary` in normal chat once the project is trusted and the agent appears in the registry. The top-level interactive `--agent` has different loading semantics: it skips project-local overrides.

A generator yields `{ toolName, input }`, `STEP`, or `STEP_ALL`; it does not use the old `{ tool, command }` shape. Tool permissions and spawn permissions remain declared explicitly.

Skills are instructions, while MCP servers expose tools. Open `/extensions` (aliases `/skills`, `/mcp`) to manage them. Shell controls include:

```sh
openbuff ext list --json
openbuff ext enable my-skill --skill
openbuff ext grant my-server search
```

Project writes require trust; `--global` selects user settings. `openbuff ext probe my-server` starts the configured server, so use it only for a reviewed server. Adding an MCP server does not automatically grant every tool. Shell `openbuff mcp` instead serves Openbuff tools over stdio; its default surface is read-only, with mutations requiring explicit `--mutations`.

### Workspace extensions

From bare Chat, press **F9 → W** to discover `workspace-extensions/*.extension.json` in the active profile. Reopen the view to reload. This view is unavailable on an ACP socket attachment. Use the arrow keys to select a manifest. The loader reads up to 32 regular, single-link files of at most 16 KiB each. A minimal API v1 example follows.

```json
{
  "id": "quality",
  "name": "Quality notes",
  "minApiVersion": 1,
  "maxApiVersion": 1,
  "requestedCapabilities": ["panel", "document-provider", "review-source", "diagnostics", "command"],
  "panel": {"title": "Overview", "lines": ["One review item"]},
  "document": {"title": "Report", "text": "Inspect the queue."},
  "review": {"title": "Review", "text": "Does the retry delay need a cap?"},
  "diagnostics": [{"path": "queue.ts", "line": 2, "severity": "warning", "message": "Review delay"}],
  "command": {"id": "summary", "action": "show-document"}
}
```

**Enter** opens a panel, **D** a document, **R** a review capture, **P** captured Problems, and **C** a declared action. **Esc** returns to MCP and Skills. Omit unused fields and grants together. Commands select an already granted `show-panel`, `show-document`, `show-review` or `show-diagnostics` action. They cannot execute scripts or approve changes. Treat supplied content as unverified. Paths refer to the current workspace, and captured diagnostics confer no authority to edit it.

See [agent definitions and tools](./agents-and-tools.md) for schemas, model-driven workflows, browser controls, and tool availability.

## Command directory

### Shell commands

| Command | Purpose |
| --- | --- |
| `openbuff` | Interactive TUI. |
| `openbuff init` | Local starter context and types. |
| `openbuff provider` | Readiness, provider/account configuration, named routes. |
| `openbuff run` | Headless model/agent work. |
| `openbuff ext` | Skills and MCP settings. |
| `openbuff serve` | ACP server over stdio or an explicitly selected socket. |
| `openbuff workspace-session` | Start, attach, inspect status, or read opted-in SSH task summaries (`tasks ... --and`) for persistent Unix tmux workspace hosts. |
| `openbuff jobs` | Read an opted-in host's authenticated worktree job snapshot. |
| `openbuff service` | Approve, borrow, list, revoke, or stop named local services. |
| `openbuff mcp` | Serve local tools through MCP. |
| `openbuff review-runtime` | Run an explicit trusted check and emit its receipt. |
| `openbuff replay` | Inspect recorded run evidence; does not rerun inference. |
| `openbuff dash` | Local journal dashboard or static export. |

Use `openbuff <command> --help` for exact flags. Wrapper-only `--check-update` / `--update` are distinct from the TUI's update view.

### Slash commands

| Area | Commands |
| --- | --- |
| Help and diagnostics | `/help`, `/info`, `/doctor` |
| Providers | `/setup`, `/provider`, `/models`, `/connect` |
| Navigation | `/workspace`, `/files`, `/jobs`, `/extensions`, `/history`, `/prompts` |
| Context and memory | `/context`, `/compact`, `/index`, `/usage`, `/memory` |
| Modes and planning | `/mode:default`, `/mode:plan`, `/mode:execute_plan`, `/interview`, `/plans`, `/plan-use`, `/resume-plan`, `/update-plan`, `/plan-status`, `/plan-artifact`, `/plan-timeline`, `/lessons` |
| Changes and review | `/diff`, `/changes`, `/git-status`, `/captured-changes`, `/review`, `/undo-turn`, `/restore`, `/bisect-turn` |
| Local actions | `/permissions`, `/bash`, `/image`, `/init` |
| Conversation and appearance | `/new`, `/undo`, `/redo`, `/theme:toggle`, `/attach`, `/detach`, `/exit` |
| Agent shortcut | `/agent:general` inserts `@general-agent` into the composer. |
| Feedback and updates | `/feedback`, `/update` |

Enabled skills and detected project presets can add entries. `/help` and the palette show the active directory. A slash command does not imply a shell subcommand with the same name.

## Troubleshooting

| Symptom | Next step |
| --- | --- |
| No configured model | `/setup`, then inspect `/provider status` and the active mode/agent route. |
| API-key variable missing | Export the exact `apiKeyEnv` name before launch; OAuth needs its own connection. |
| Editing a config has no effect | Inspect effective sources; check explicit-file selection, ancestor overrides, mode/agent routes, and trust. |
| Model appears in discovery but cannot be selected | Discovery cache and configured routing are separate; review model additions and route selection. |
| A child completed but its task is partial | Inspect its final report, unresolved work, and receipts. Run completion does not prove coverage or acceptance. |
| Expected index results are missing | Inspect `/index`, exclusions, freshness, and whether the host uses a custom filtered/virtual view. |
| Plan terminal command is refused | Read the reported native-enforcement reason; file/search planning can remain available. |
| An attached view is stale | Check its last-seen label and reconnect to the original owner; do not treat it as live or complete. |
| A shortcut does something different | Check the focused panel's footer; menus and readers own keys before global chat actions. |
| Binary/assets fail after a manual copy | Restore the matching binary and sibling assets or reinstall through the wrapper; see [development](./development.md#tree-sitter-release-assets). |

For reproducible reports, include the version, OS/architecture, selected workflow, and redacted diagnostics. Do not include API keys, OAuth tokens, socket tokens, or private source without reviewing the capture.
