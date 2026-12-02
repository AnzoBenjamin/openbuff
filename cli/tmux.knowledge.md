# tmux Knowledge for CLI Testing

## OpenTUI verification

- Use Bun 1.4.4 and OpenTUI 0.9.9 for current CLI captures. The launch screen has a compact wordmark and project path; tool results use grouped readable fields with Inspect for captured data.
- Start a fresh pane for each launch scenario. Native component fixtures must draw/flush a frame before reading text or geometry; light-theme Markdown checks also assert captured foreground colors. Current light/dark previews and live launch scope are recorded in [the UI refinement](../docs/design/cli-overhaul/REFINEMENT.md).

## Long-run Checkpoint Verification

- When exercising a long agent run, distinguish a resumable `Agent step limit reached` checkpoint from a crash. The checkpoint should remain visible in the final capture and must not be rendered as `No response from agent`.
- Completion-summary captures should report recovered nested tool attempts only inside the expanded agent card, not inflate the terminal `errors` count after the agent ultimately succeeds.
- Changes limited to generated agent/tool type sources are non-visual; validate generator idempotence and CLI typechecking instead of requiring a tmux interaction capture.

## Owned playback, separate from the test harness

- `--tmux-playback-executable <canonical-absolute-path>` opts a local interactive Linux CLI into the shipped playback lane. Each exact executable, argv, cwd, action list and timeout still requires **Allow once**. PLAN, attached, headless and scoped hosts do not get a shell fallback.
- The owned playback integration fixtures assert cleanup of the original private socket and process scope, not just exit or a captured screen. Do not reuse a test-harness pane or an external tmux socket as playback authority. See [operator-approved local playback](../docs/local-mode.md#operator-approved-local-playback).

## tmux Harness Behavior

- Prefer `scripts/tmux/` helpers for CLI smoke tests because they wrap tmux session lifecycle, bracketed paste input, terminal capture, and `debug/tmux-sessions/` logging consistently.
- Captures should include enough wait time after sending input for streaming UI updates; use labeled captures so regressions can be compared across reruns.

### Staleness Guard Scope

- `checkStaleness` in `scripts/memory-drift-guard.ts` pairs every `*.knowledge.md` file with its **sibling** `src/` directory. Because `cli/tmux.knowledge.md` lives in `cli/`, its sibling is `cli/src` — the same directory that backs `cli/knowledge.md`.
- Any `cli/src` change therefore flags this file even when tmux harness behavior is untouched. When that happens and tmux behavior really is unchanged, refresh this note explicitly rather than leaving it stale, so a reviewer can tell an intentional no-change confirmation from genuine drift.

## Recommended: Use the Helper Scripts

**For most CLI testing, use the helper scripts in `scripts/tmux/`** instead of raw tmux commands. These scripts handle bracketed paste mode, session management, and logging automatically.

### Quick Start

```bash
# Start a test session
SESSION=$(./scripts/tmux/tmux-cli.sh start)

# Send a command
./scripts/tmux/tmux-cli.sh send "$SESSION" "/help"

# Capture output (auto-saves to debug/tmux-sessions/)
./scripts/tmux/tmux-cli.sh capture "$SESSION" --wait 2 --label "after-help"

# Stop the session
./scripts/tmux/tmux-cli.sh stop "$SESSION"
```

### Available Scripts

| Script            | Purpose                                                               |
| ----------------- | --------------------------------------------------------------------- |
| `tmux-cli.sh`     | Unified interface with subcommands (start, send, capture, stop, list) |
| `tmux-start.sh`   | Start a CLI test session with custom name/dimensions                  |
| `tmux-send.sh`    | Send input using bracketed paste mode (handles escaping)              |
| `tmux-capture.sh` | Capture terminal output with YAML metadata                            |
| `tmux-stop.sh`    | Stop individual or all test sessions                                  |

### Session Logs

All session data is saved to `debug/tmux-sessions/{session}/` in YAML format:

- `session-info.yaml` - Session metadata
- `commands.yaml` - All commands sent with timestamps
- `capture-*.txt` - Terminal captures with YAML front-matter

### Why Use Helper Scripts?

1. Automatic **bracketed paste mode** so CLI input is reliable and characters are not dropped.
2. Automatic **session logging** in `debug/tmux-sessions/{session}/` so you always have a reproducible paper trail.
3. A shared **YAML format** consumed by both humans (via `tmux-viewer` TUI) and AIs (via `--json` output and the `@cli-tester` agent).

### Viewing Session Data

Use the **tmux-viewer** to inspect sessions (tmux-viewer is the capture-harness viewer for tmux sessions; the user-facing viewer for agent RUNS is `openbuff dash`, which reads the live run journal — keep the two roles distinct):

```bash
# Interactive TUI (for humans)
bun scripts/tmux/tmux-viewer/index.tsx <session-name>

# JSON output (for AI consumption)
bun scripts/tmux/tmux-viewer/index.tsx <session-name> --json

# List available sessions
bun scripts/tmux/tmux-viewer/index.tsx --list
```

### CLI Tmux Tester Agent

For automated testing, use the `@cli-tester` agent which wraps all of this with structured output reporting. Use it for CLI visual and interaction checks when source changes affect rendered behavior; keep unit/type validation separate for non-visual logic.

See `scripts/tmux/README.md` for comprehensive documentation.

---

## Manual Approach (Understanding the Internals)

The sections below explain how tmux communication with the CLI works at a low level. This is useful for understanding why the helper scripts exist and for debugging edge cases.

### Critical: Sending Input to the CLI

**Standard `tmux send-keys` does NOT work with the Openbuff CLI.** Characters are dropped or garbled due to how OpenTUI handles keyboard input.

### The Problem

```bash
# ❌ BROKEN: Characters get dropped - only last character appears
tmux send-keys -t session "hello world"
tmux send-keys -t session Enter
# Result: Only "d" appears in the input field!
```

### The Solution: Bracketed Paste Mode

Always wrap input in bracketed paste escape sequences (`\e[200~...\e[201~`):

```bash
# ✅ WORKS: Use bracketed paste escape sequences
tmux send-keys -t session $'\e[200~hello world\e[201~'
tmux send-keys -t session Enter
# Result: "hello world" appears correctly!
```

### Why This Happens

- OpenTUI's keyboard input handling processes individual keystrokes
- When characters arrive rapidly via `send-keys`, they can be dropped or misinterpreted
- Bracketed paste mode (`\e[200~...\e[201~`) signals that the input is a paste operation
- Paste events are processed atomically, preserving all characters

### What Works Without Bracketed Paste

- Control keys: `Enter`, `C-c`, `C-u`, `C-d`, `Escape`
- Arrow keys: `Up`, `Down`, `Left`, `Right`
- Function keys and special keys
- Single characters with long delays (200ms+) - but this is slow and unreliable

## Helper Functions

### Bash Helper

```bash
# Send text to Openbuff CLI in tmux
send_to_openbuff() {
  local session="$1"
  local text="$2"
  # Use bracketed paste mode for reliable input
  tmux send-keys -t "$session" $'\e[200~'"$text"$'\e[201~'
}

# Usage:
send_to_openbuff my-session "fix the bug in main.ts"
tmux send-keys -t my-session Enter
```

### TypeScript Helper

```typescript
async function sendInput(sessionName: string, text: string): Promise<void> {
  // Use bracketed paste mode for reliable input
  await tmux([
    'send-keys',
    '-t',
    sessionName,
    '-l',
    `\x1b[200~${text}\x1b[201~`,
  ])
}

// Usage:
await sendInput(sessionName, 'fix the bug')
await tmux(['send-keys', '-t', sessionName, 'Enter'])
```

## Common tmux Patterns

### Starting the CLI in tmux

```bash
# Create a detached session running the CLI
tmux new-session -d -s openbuff-test -x 120 -y 30 'bun run src/index.tsx'

# Wait for CLI to initialize
sleep 3
```

### Sending Input and Capturing Output

```bash
# Send input using bracketed paste
tmux send-keys -t openbuff-test $'\e[200~what files are in this project?\e[201~'
tmux send-keys -t openbuff-test Enter

# Wait for response
sleep 5

# Capture output
tmux capture-pane -t openbuff-test -p
```

### Cleaning Up

```bash
# Kill the session when done
tmux kill-session -t openbuff-test 2>/dev/null
```

## Complete Example Script

```bash
#!/bin/bash
SESSION="openbuff-test-$$"

# Start CLI
tmux new-session -d -s "$SESSION" -x 120 -y 30 'bun --cwd=cli run dev'
sleep 4

# Send a prompt
tmux send-keys -t "$SESSION" $'\e[200~list the files in src/\e[201~'
tmux send-keys -t "$SESSION" Enter
sleep 3

# Capture and display output
echo "=== CLI Output ==="
tmux capture-pane -t "$SESSION" -p

# Cleanup
tmux kill-session -t "$SESSION" 2>/dev/null
```

## TypeScript Test Pattern

```typescript
import { spawn } from 'child_process'

function tmux(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn('tmux', args, { stdio: 'pipe' })
    let stdout = ''
    proc.stdout?.on('data', (data) => {
      stdout += data.toString()
    })
    proc.on('close', (code) => {
      code === 0 ? resolve(stdout) : reject(new Error('tmux failed'))
    })
  })
}

async function sendInput(session: string, text: string): Promise<void> {
  await tmux(['send-keys', '-t', session, '-l', `\x1b[200~${text}\x1b[201~`])
}

async function testCLI() {
  const session = `test-${Date.now()}`

  try {
    // Start CLI
    await tmux([
      'new-session',
      '-d',
      '-s',
      session,
      '-x',
      '120',
      '-y',
      '30',
      'bun',
      'run',
      'src/index.tsx',
    ])
    await sleep(4000)

    // Send input
    await sendInput(session, 'hello world')
    await tmux(['send-keys', '-t', session, 'Enter'])
    await sleep(2000)

    // Capture output
    const output = await tmux(['capture-pane', '-t', session, '-p'])
    console.log(output)
  } finally {
    await tmux(['kill-session', '-t', session]).catch(() => {})
  }
}
```

## Debugging Tips

### Attach to a Session

To debug interactively, attach to the tmux session:

```bash
tmux attach -t openbuff-test
```

### Check Session Exists

```bash
tmux has-session -t openbuff-test 2>/dev/null && echo "exists" || echo "not found"
```

### List All Sessions

```bash
tmux list-sessions
```

### View Session Without Attaching

```bash
# Capture current pane content
tmux capture-pane -t openbuff-test -p

# Capture with ANSI colors preserved
tmux capture-pane -t openbuff-test -p -e
```

## Troubleshooting

### Input Not Appearing

1. **Forgot bracketed paste**: Always use `$'\e[200~text\e[201~'`
2. **CLI not ready**: Increase sleep time after starting the session
3. **Wrong session name**: Verify with `tmux list-sessions`

### Characters Garbled

1. **Not using `-l` flag in TypeScript**: Use `send-keys -l` for literal strings
2. **Shell escaping issues**: Use `$'...'` syntax in bash for escape sequences

### Session Cleanup Issues

Always use `2>/dev/null` when killing sessions to suppress errors if already closed:

```bash
tmux kill-session -t "$SESSION" 2>/dev/null || true
```

## Integration with Bun Tests

The `.bin/bun` wrapper automatically detects tmux requirements for files matching:

- `*integration*.test.ts`
- `*e2e*.test.ts`

Name your test files accordingly to get automatic tmux availability checking.

### Propagating Environment to tmux

Tests that need CLI environment variables call `tmux set-environment -g` before creating sessions so an already-running server passes those values to new panes. That command fails when no tmux server exists yet (`no server running ...`). Treat this propagation as best-effort only; `tmux new-session` starts a server on demand and inherits the current process environment, and actual session creation/capture commands should still fail normally.

When updating CLI interaction tests, keep tmux knowledge current with any changed readiness waits, input encoding, or capture behavior so the memory-drift guard can distinguish intentionally refreshed notes from stale runtime documentation.

The CLI `src/` changes since the last refresh — safe git slash-command argument parsing, the gate-state renderer, the edit-transaction tool card, and background-job event handling — are non-visual or covered by unit tests, and none of them changed tmux readiness waits, input encoding, or capture behavior. The best-effort `tmux set-environment -g` propagation and the `*integration*.test.ts` / `*e2e*.test.ts` filename conventions remain current.

## Command approvals

- Use `--approval-mode balanced|strict|allow-all` to choose command approvals at startup, including `run` and `serve`. `/permissions` displays the current policy; `/permissions <mode>` changes the next run in this CLI session and `/permissions reset` returns to config. Attached clients use the server's policy. These controls do not change tmux readiness or input encoding.

## Live TUI Exercise Lessons (2026-10-18)

From driving the compiled CLI binary in tmux sessions for bounded live exercises (edit-transaction smoke checks against `~/.local/share/openbuff-test/openbuff-branch`):

- **Never pipe the TUI through `tee`** (`... | tee log`): tee shares the pty stdin and steals keystrokes — the TUI renders fine but ignores all input. Redirect stderr instead: `... 2>/path/session.log`.
- Enable `tmux set-option -g focus-events on` and `tmux set-option -g allow-passthrough on` on the server before launch: the CLI emits passthrough-wrapped capability queries (DECRQM/OSC) that tmux must forward.
- Send prompts as literal bracketed paste with `-l`: `tmux send-keys -t <sess> -l $'\e[200~<text>\e[201~'`, verify the text appears in the input box, then send Enter separately. A wedged paste (keystrokes swallowed afterward) is not recoverable by typing — kill the session and relaunch.
- Use a grep on the target file on disk as the completion signal instead of re-capturing the pane each poll: an edit lands in seconds, so one poll iteration usually suffices. Give each tool call a generous timeout (wait-idle helpers can run up to 120s internally).
- A scratch directory that is not a git repo makes every `git_status` observation emit `fatal: not a git repository` tool output; the run summary then reports `Errors: 3–6` although nothing failed. Initialize a git repo in the scratch dir (`git init`) to zero the count; an empty session.log (stderr) is the real health signal.
- About 8 seconds after launch is sufficient boot wait before sending input; the TUI renders fully by then.
