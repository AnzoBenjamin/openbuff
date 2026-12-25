#!/usr/bin/env bun

// Embed tree-sitter.wasm into the bun-compile binary at a bunfs path the runtime
// can find. Without this, web-tree-sitter resolves the wasm via require.resolve,
// which (since 0.25.10's split exports map) returns the build-time absolute path
// of tree-sitter.cjs and fails on user machines. Must run before the SDK / code-map
// import chain triggers Parser.init.
import './pre-init/tree-sitter-wasm'
import './pre-init/protocol-stdio'

import fs from 'fs'
import { createRequire } from 'module'
import os from 'os'
import path from 'path'

import { AnalyticsEvent } from '@codebuff/common/constants/analytics-events'
import { CHATGPT_OAUTH_ENABLED } from '@codebuff/common/constants/chatgpt-oauth'
import { getProjectFileTree } from '@codebuff/common/project-file-tree'
import { createCliRenderer } from '@opentui/core'
import { createTestRenderer } from '@opentui/core/testing'
import { createRoot, flushSync } from '@opentui/react'
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from '@tanstack/react-query'
import { red } from 'picocolors'
import React from 'react'

import type { WorkspaceDraftTarget } from './utils/workspace-navigation'
import { App } from './app'
import { useChatStore } from './state/chat-store'
import { createLaunchIntent, resolveInteractiveLaunchDefaults } from './utils/launch-intent'
import { loadLandingViewPreference } from './utils/settings'
import {
  transitionProject,
  type DockProjectFence,
  createProjectTreeRequests,
} from './utils/project-transition'
import { applyOscDetectedThemeToStore } from './hooks/use-theme'
import { initializeApp, switchProjectContext } from './init/init-app'
import { getRgPath } from './native/ripgrep'
import { getProjectRoot, setCurrentChatId, startNewChat } from './project-files'
import {
  awaitRegistriesReady,
  resetDeferredRegistryLoads,
  reloadProjectRegistries,
  startDeferredRegistryLoads,
} from './services/deferred-registries'
import { connectChatGptOAuth } from './utils/chatgpt-oauth'
import { trackEvent } from './utils/analytics'
import { getAttachTarget, resetCodebuffClient, setAttachTarget } from './utils/codebuff-client'
import {
  discardEarlyInputCapture,
  startEarlyInputCapture,
  stopEarlyInputCapture,
} from './utils/early-input-capture'
import { getCliEnv } from './utils/env'
import { initializeAgentRegistry, getProjectAgentTrustStatus } from './utils/local-agent-registry'
import {
  resolveLaunchProjectTrust,
  resolveProjectTrust,
} from './utils/project-trust-gate'
import { ProjectTrustScreen } from './components/project-trust-screen'
import { clearLogFile, logger } from './utils/logger'
import { routeRendererWarnings } from './utils/renderer-warnings'
import { shouldShowProjectPicker } from './utils/project-picker'
import { hasGitDirectoryAsync } from './utils/directory-browser'
import { saveRecentProject } from './utils/recent-projects'
import {
  installProcessCleanupHandlers,
  TERMINAL_RESET_SEQUENCES,
} from './utils/renderer-cleanup'
import { scheduleRunJournalMaintenance } from './utils/run-journal-path'
import { initializeSkillRegistry, getProjectSkillTrustStatus } from './utils/skill-registry'
import { detectTerminalTheme } from './utils/terminal-color-detection'
import { detectTerminalImageSupport } from './utils/terminal-images'
import { setOscDetectedTheme } from './utils/theme-system'

import type { FileTreeNode } from '@codebuff/common/util/file'
import { publishWasmBinary } from './pre-init/tree-sitter-wasm'
import { runAcpServeCommand } from './serve-command'
import { runMcpCommand } from './commands/mcp-command'
import { runReplayCommand } from './commands/replay-command'
import { runHeadlessCommand } from './commands/run-command'
import { isRendererCommand, parseCliArgs } from './cli-args'
import { setCommandApprovalMode } from './utils/command-approvals'
import { selectInteractiveTmuxExecutable } from './utils/local-tmux-playback'
import { runDashCommand } from './commands/dash-command'

const require = createRequire(import.meta.url)

const WASM_MAX_BYTES = 8 * 1024 * 1024

let cachedHomeDirValue: string | undefined
function getCachedHomeDir(): string {
  if (cachedHomeDirValue !== undefined) return cachedHomeDirValue
  try {
    cachedHomeDirValue = os.homedir()
  } catch {
    cachedHomeDirValue = ''
  }
  return cachedHomeDirValue
}

function loadPackageVersion(): string {
  const env = getCliEnv()
  if (env.CODEBUFF_CLI_VERSION) {
    return env.CODEBUFF_CLI_VERSION
  }

  try {
    const pkg = require('../package.json') as { version?: string }
    if (pkg.version) {
      return pkg.version
    }
  } catch {
    // Continue to dev fallback
  }

  return 'dev'
}

// Configure TanStack Query's focusManager for terminal environments
// This is required because there's no browser visibility API in terminal apps
// Without this, refetchInterval won't work because TanStack Query thinks the app is "unfocused"
focusManager.setEventListener(() => {
  // No-op: no event listeners in CLI environment (no window focus/visibility events)
  return () => {}
})
focusManager.setFocused(true)

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 5 * 60 * 1000, // 5 minutes - auth tokens don't change frequently
        gcTime: 10 * 60 * 1000, // 10 minutes - keep cached data a bit longer
        retry: false, // Don't retry failed auth queries automatically
        refetchOnWindowFocus: false, // CLI doesn't have window focus
        refetchOnReconnect: true, // Refetch when network reconnects
        refetchOnMount: false, // Don't refetch on every mount
      },
      mutations: {
        retry: 1, // Retry mutations once on failure
      },
    },
  })
}

/**
 * Process-level error boundary for the non-renderer command dispatch
 * (serve/mcp/run/replay/dash). Those paths run outside any top-level error
 * boundary, so an unhandled rejection or uncaught exception used to crash
 * with a raw stack trace. The handlers print one clean error line to stderr
 * and set exitCode 1 instead. The TUI renderer path is untouched: it keeps
 * its own earlyFatalHandler + installProcessCleanupHandlers lifecycle and
 * never installs these.
 *
 * Guarded to the CLI entry (import.meta.main): test runners (bun test /
 * vitest) import CLI modules but are never the process entry point, so their
 * own unhandled rejections must NOT be swallowed here.
 */
function installNonRendererErrorHandlers(): void {
  if (!import.meta.main) {
    return
  }
  const fatalHandler = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    try {
      console.error('openbuff: fatal error:', message)
    } catch {
      // stderr may be closed
    }
    process.exitCode = 1
  }
  process.on('unhandledRejection', fatalHandler)
  process.on('uncaughtException', fatalHandler)
}

async function main(): Promise<void> {
  if (process.argv[2] === 'workspace-session') {
    const { workspaceSessionMain } = await import('./commands/workspace-session')
    return workspaceSessionMain(process.argv.slice(3))
  }
  const workspaceHost = getCliEnv().OPENBUFF_WORKSPACE_HOST
  if (workspaceHost) {
    const { trackWorkspaceHostExit } = await import('./commands/workspace-session')
    trackWorkspaceHostExit(workspaceHost)
  }
  if (process.argv[2] === '--openbuff-local-coordination' && process.argv.length === 3) {
    const { runLocalCoordinationRelay } = await import('./utils/local-coordination-relay')
    await runLocalCoordinationRelay()
    return
  }
  // P2-T8d: supervised CHILD mode FIRST — before parseCliArgs and any
  // renderer/init work. In a compiled `bun build --compile` binary the
  // default supervised seam cannot `bun run` a child-entry .ts file that
  // does not exist inside $bunfs, so it re-executes the BINARY ITSELF via
  // the dedicated argv flag: `openbuff --supervised-child /path/to.json`.
  // Only that EXACT first-arg convention is intercepted; every other argv
  // keeps the pre-existing CLI contract untouched. The import is a dynamic
  // (never static) import so the normal (non-child) CLI startup does not
  // load the supervisor/bridge modules, and child-entry's own heavy imports
  // stay lazy the same way. Full process.argv here is
  // [bun, binary, FLAG, requestPath]; runChildEntryMain reads argv[2] as
  // the request path — either calling convention — so we rebuild argv with
  // the flag stripped: [bun, binary, requestPath] (a rebuilt buffer without
  // the request path degenerates to the existing missing-argv exit-1 path).
  const { SUPERVISED_SELF_EXEC_FLAG } =
    await import('@codebuff/agent-runtime/supervision/self-exec-flag')
  if (process.argv[2] === SUPERVISED_SELF_EXEC_FLAG) {
    const { runChildEntryMain } =
      await import('@codebuff/agent-runtime/supervision/child-entry')
    const requestPath = process.argv[3]
    const childArgv = [
      process.argv[0],
      process.argv[1],
      ...(requestPath !== undefined ? [requestPath] : []),
    ]
    process.exit(await runChildEntryMain(childArgv))
  }

  // CI/release gate: prove that the packaged OpenTUI native library can be
  // resolved and can create a renderer without depending on terminal output.
  // Uses the OpenTUI 0.5 test renderer (createTestRenderer from
  // @opentui/core/testing): it drives the renderer with a mock stdin and never
  // takes over the terminal, since full-screen rendering is not deterministic
  // when stdout is a pipe (notably on legacy Intel macOS). The 0.2.x
  // `testing: true` renderer config option was removed in 0.5.x, so the probe
  // can no longer disable terminal takeover that way. The release smoke test
  // uses this explicit probe for the native FFI boundary and tests full TUI
  // rendering separately where the platform supports it reliably.
  if (process.argv.includes('--answer-pattern-worker')) {
    const { runAnswerPatternProcess } = await import('./utils/answer-pattern-process')
    runAnswerPatternProcess()
    return
  }
  if (process.argv.includes('--smoke-answer-validation')) {
    try {
      const { validateOtherText } = await import('./components/ask-user/utils/validation')
      const valid = await validateOtherText('123', { pattern: '^\\d+$' })
      if (!valid.isValid) throw new Error(valid.error ?? 'Answer validation worker failed')
      const bounded = await validateOtherText('a'.repeat(200) + '!', { pattern: '(a|aa)+$' })
      if (bounded.isValid || !bounded.error?.includes('timed out'))
        throw new Error('Answer validation worker did not enforce its timeout')
      console.log('answer validation worker ok')
      process.exit(0)
    } catch (err) {
      console.error('answer validation worker FAIL:', err)
      process.exit(1)
    }
  }
  // N09 release gate: index a TS fixture and require non-empty symbols, calls
  // and imports (fails when tree-sitter-queries/*.scm were not shipped).
  if (process.argv.includes('--smoke-code-map')) {
    try {
      const { runCodeMapSmoke, formatCodeMapSmoke } = await import('./utils/code-map-smoke')
      const result = await runCodeMapSmoke()
      // Marker consumed by cli/scripts/smoke-binary.ts. Keep exact text.
      ;(result.ok ? console.log : console.error)(formatCodeMapSmoke(result))
      process.exit(result.ok ? 0 : 1)
    } catch (err) {
      console.error('code-map smoke FAIL:', err)
      process.exit(1)
    }
  }
  if (process.argv.includes('--smoke-opentui')) {
    try {
      const { renderer } = await createTestRenderer({
        exitSignals: [],
      })
      renderer.destroy()
      await renderer.closed
      // Marker consumed by cli/scripts/smoke-binary.ts. Keep exact text.
      console.log('opentui smoke ok')
      process.exit(0)
    } catch (err) {
      console.error('opentui smoke FAIL:', err)
      process.exit(1)
    }
  }

  // CI gate: `<binary> --smoke-tree-sitter` proves the embedded wasm boots
  // through Parser.init end-to-end. Has to live BEFORE commander.parse() —
  // an earlier attempt put this in a pre-init module with top-level await,
  // and on Windows that didn't actually pause module evaluation (commander
  // still ran first and rejected the unknown flag).
  if (process.argv.includes('--smoke-intelligence')) {
    try {
      const { smokeRepositoryIntelligence } = await import('./services/repository-intelligence-smoke')
      await smokeRepositoryIntelligence()
      process.exit(0)
    } catch (error) {
      console.error('Repository intelligence smoke FAIL:', error)
      process.exit(1)
    }
  }

  if (process.argv.includes('--smoke-tree-sitter')) {
    const wasmBinary = (
      globalThis as { __CODEBUFF_TREE_SITTER_WASM_BINARY__?: Uint8Array }
    ).__CODEBUFF_TREE_SITTER_WASM_BINARY__
    const wasmPath = (
      globalThis as { __CODEBUFF_TREE_SITTER_WASM_PATH__?: string }
    ).__CODEBUFF_TREE_SITTER_WASM_PATH__

    // Diagnostic dump so CI logs (and bug reports) show exactly what
    // the runtime saw when smoke fails. process.execPath, the
    // siblingPath we expect, and what's actually in that directory.
    // RF-6: truncation already applied (30 entries) and PII-redacted — full absolute paths are not dumped in CI logs.
    const execDir = path.dirname(process.execPath)
    const siblingPath = path.join(execDir, 'tree-sitter.wasm')
    let dirListing: string[] = []
    let dirEntryCount = 0
    let dirTruncated = false
    try {
      const entries = await fs.promises.readdir(execDir)
      dirEntryCount = entries.length
      dirListing = entries.slice(0, 30)
      dirTruncated = entries.length > 30
    } catch (err) {
      dirListing = [
        `<readdir failed: ${err instanceof Error ? err.message : err}>`,
      ]
    }
    let siblingExists = false
    try {
      await fs.promises.access(siblingPath)
      siblingExists = true
    } catch {
      siblingExists = false
    }
    // Redact PII (home dir) and bound output length before CI log emission.
    const cachedHomeDir = getCachedHomeDir()
    const redactSmokePath = (p: string): string => {
      const home = cachedHomeDir
      let out =
        home && p.startsWith(home)
          ? `~${p.slice(home.length)}`
          : path.basename(p) || p
      // Keep only last 80 chars; prevents long user-specific paths leaking in logs.
      if (out.length > 80) out = `…${out.slice(-80)}`
      return out
    }
    const redactedListing = dirListing.map((e) => {
      // e is a bare dir entry name, not a full path — skip home/basename redaction
      let out = e
      if (out.length > 80) out = `…${out.slice(-80)}`
      return out
    })
    console.error(
      `[smoke diag] execPath=${redactSmokePath(process.execPath)}\n` +
        `[smoke diag] execDir=${redactSmokePath(execDir)}\n` +
        `[smoke diag] siblingPath=${redactSmokePath(siblingPath)}\n` +
        `[smoke diag] siblingExists=${siblingExists}\n` +
        `[smoke diag] dir contents (${dirTruncated ? `${dirEntryCount} total, showing 30` : String(dirEntryCount)}): ${redactedListing.join(', ')}${dirTruncated ? ' (truncated to 30)' : ''}\n` +
        `[smoke diag] globalThis wasmPath=${wasmPath ? redactSmokePath(wasmPath) : '<unset>'}\n` +
        `[smoke diag] globalThis wasmBinary bytes=${wasmBinary?.byteLength ?? 0}\n`,
    )

    try {
      const { Parser } = await import('web-tree-sitter')
      // P1-T9: the wasm byte read is deferred out of module import time, so
      // this is the first actual use — read + publish the bytes now.
      publishWasmBinary()
      // Pick the best wasm source available, falling back to the
      // sibling-of-execPath lookup if pre-init couldn't reach it. By
      // main() time process.execPath has stabilized to the disk path
      // even on Windows, where it was the bunfs path during pre-init.
      let effectiveBinary =
        wasmBinary ??
        (globalThis as { __CODEBUFF_TREE_SITTER_WASM_BINARY__?: Uint8Array })
          .__CODEBUFF_TREE_SITTER_WASM_BINARY__
      let effectivePath = wasmPath
      if (!effectiveBinary && !effectivePath) {
        try {
          const siblingStat = await fs.promises.stat(siblingPath)
          if (
            !siblingStat.isFile() ||
            siblingStat.size <= 0 ||
            siblingStat.size > WASM_MAX_BYTES
          ) {
            console.error(
              `[smoke diag] sibling wasm size out of bounds: ${siblingStat.size} bytes (cap ${WASM_MAX_BYTES})`,
            )
          } else {
            const data = await fs.promises.readFile(siblingPath)
            // Re-check byteLength after read to close stat+read TOCTOU (file could
            // have grown between stat and read past 8MiB cap); bound even if raced.
            if (data.byteLength > 0 && data.byteLength <= WASM_MAX_BYTES) {
              effectivePath = siblingPath
              effectiveBinary = new Uint8Array(data)
            } else {
              console.error(
                `[smoke diag] sibling wasm size out of bounds: ${data.byteLength} bytes (cap ${WASM_MAX_BYTES})`,
              )
            }
          }
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== 'ENOENT') {
            console.error(
              `[smoke diag] sibling wasm fallback read failed: ${err instanceof Error ? err.message : err}`,
            )
          }
        }
      }

      if (effectiveBinary) {
        await Parser.init({ wasmBinary: effectiveBinary })
        // Marker grepped by cli/scripts/smoke-binary.ts — keep this exact text.
        console.log(
          `tree-sitter smoke ok (wasmBinary, ${effectiveBinary.byteLength} bytes)`,
        )
      } else if (effectivePath) {
        await Parser.init({
          locateFile: (name: string) =>
            name === 'tree-sitter.wasm' ? effectivePath! : name,
        })
        console.log(
          `tree-sitter smoke ok (locateFile, path=${redactSmokePath(effectivePath)})`,
        )
      } else {
        console.error(
          'tree-sitter smoke FAIL: no wasm available — pre-init published ' +
            'nothing and the sibling-of-execPath fallback also missed. See ' +
            'the diag above for paths.',
        )
        process.exit(1)
      }
      process.exit(0)
    } catch (err) {
      console.error('tree-sitter smoke FAIL:', err)
      process.exit(1)
    }
  }

  // Smoke-gate only: strip --smoke-bootscreen before commander.parse so the flag
  // is never rejected as an unknown option (the other --smoke-* probes handle
  // their own flags pre-parse and exit; this one must continue to full boot).
  const smokeBootscreen = process.argv.includes('--smoke-bootscreen')
  const cliArgv = process.argv.filter((arg) => arg !== '--smoke-bootscreen')

  // `openbuff login chatgpt` (ChatGPT subscription OAuth login). Handled
  // here — BEFORE parseCliArgs — because the top-level commander program
  // has no `login` subcommand: left unhandled, the tokens parse as an
  // initial prompt and the TUI launches instead of logging in. The ACP
  // initialize() auth method for terminal-capable clients advertises
  // exactly this argv (`login chatgpt`), so the advertised method must
  // resolve to a working command. ONLY that exact argv is intercepted: any
  // other `login ...` invocation (e.g. the initial prompt `openbuff login
  // to my account`) keeps the pre-existing CLI contract and launches the
  // TUI with that prompt. Output goes to stdout/stderr only; the
  // OAuth flow opens the browser itself and bounds its own wait (5-minute
  // callback timeout), so nothing here can hang forever.
  if (
    CHATGPT_OAUTH_ENABLED &&
    cliArgv[2] === 'login' &&
    cliArgv[3]?.trim() === 'chatgpt'
  ) {
    try {
      const { credentials } = connectChatGptOAuth()
      await credentials
      console.log('openbuff login: ChatGPT connected.')
      process.exit(0)
    } catch (error) {
      console.error(
        'openbuff login failed:',
        error instanceof Error ? error.message : String(error),
      )
      process.exit(1)
    }
  }

  let smokeBootscreenTimer: ReturnType<typeof setTimeout> | null = null
  let smokeBootscreenEmitted = false
  if (smokeBootscreen && !process.stdout.isTTY) {
    // On Windows with non-TTY stdout OpenTUI paints nothing, so it never drives React's
    // passive-effect flush and a useEffect-emitted marker would stay scheduled
    // but never run, leaving the harness to SIGKILL a silent child. Emit from
    // main() on a short grace timer instead. smoke-binary.ts still scans the
    // full window for FATAL_PATTERNS, so any later async startup crash is caught.
    // Schedule BEFORE any awaits (renderer/app init may hang on Windows pipes
    // and would otherwise prevent this timer from ever being registered).
    // RF-3: intentionally ref'd (no .unref()) so the 1.5s grace window keeps the event loop alive until the marker can fire; cleared on earlyFatalHandler and after renderer creation so it never keeps the process alive after renderer.destroy() or successful boot.
    smokeBootscreenTimer = setTimeout(() => {
      smokeBootscreenEmitted = true
      console.log('openbuff bootscreen ok')
      smokeBootscreenTimer = null
    }, 1500)
  }

  const parsedArgs = parseCliArgs(cliArgv, {
    version: loadPackageVersion(),
    // Inject the attach env fallback (OPENBUFF_SERVE_SOCKET) so parseCliArgs
    // can validate the documented `--attach` completeness contract without
    // reading ambient process.env itself.
    env: getCliEnv(),
  })
  setCommandApprovalMode(parsedArgs.approvalMode)
  selectInteractiveTmuxExecutable(parsedArgs.tmuxPlaybackExecutable)
  const {
    initialPrompt,
    agent,
    clearLogs,
    continue: continueChat,
    continueId,
    cwd,
    initialMode,
    trustProjectAgents,
    init,
    provider,
    jobs,
    service,
    serve,
    mcp,
    ext,
    run,
    verifyDiscover,
    verifyInspect,
    verifyCheck,
    verifyCompare,
    verifyInvestigate,
    reviewRuntime,
    replay,
    dash,
    attach,
  } = parsedArgs

  // Non-renderer command paths (serve/mcp/run/verify/replay/dash) run OUTSIDE any
  // top-level error boundary, so install process-level unhandledRejection /
  // uncaughtException handlers BEFORE the command dispatch: an unhandled
  // rejection prints one clean error line and sets exitCode 1 instead of
  // crashing with a stack trace (and, on the protocol-wire paths, corrupting
  // stdout). The TUI renderer path is untouched: isRendererCommand is false
  // exactly for the non-renderer commands, and every one of those dispatch
  // blocks below returns from main() before the renderer is created.
  if (!isRendererCommand(parsedArgs)) {
    installNonRendererErrorHandlers()
  }
  // The packaged binary enters through binary-entry.ts, so this module is
  // not import.meta.main on that path even though it owns the process.
  const compiledEntry = getCliEnv().CODEBUFF_IS_BINARY === 'true'
  if ((import.meta.main || compiledEntry) && (isRendererCommand(parsedArgs) || serve?.transport === 'socket' || run || service?.action === 'use' || service?.action === 'stop')) {
    const { enableStandaloneCoordination } = await import('./utils/local-coordination-relay')
    enableStandaloneCoordination(import.meta.path, process.execPath, compiledEntry)
  }

  // If the renderer crashes during init, these ensure the error is visible
  // by exiting the alternate screen buffer before printing the error.
  const earlyFatalHandler = (error: unknown) => {
    if (smokeBootscreenTimer) clearTimeout(smokeBootscreenTimer)
    stopEarlyInputCapture()
    try {
      if (process.stdin.isTTY && process.stdin.setRawMode) {
        process.stdin.setRawMode(false)
      }
    } catch {
      // stdin may be closed
    }
    try {
      if (process.stdout.isTTY) {
        process.stdout.write(TERMINAL_RESET_SEQUENCES)
      }
    } catch {
      // stdout may be closed
    }
    try {
      const message = error instanceof Error ? error.message : String(error)
      console.error('Could not start Openbuff:', message.replace(/[\r\n\t]+/g, ' '))
    } catch {
      // stderr may be closed
    }
    process.exit(1)
  }
  if (isRendererCommand(parsedArgs)) {
    process.on('uncaughtException', earlyFatalHandler)
    process.on('unhandledRejection', earlyFatalHandler)
  }

  // Boot-window keystroke fix: keystrokes typed in the first moments after
  // launch were silently dropped — until the Chat input mounts, the only
  // stdin 'data' listener is the OSC probe below (which buffers early bytes
  // into a throwaway response string), and the renderer starts consuming
  // stdin before Chat exists. Capture stdin from the very start of the
  // renderer path so those bytes survive; the capture is stopped immediately
  // before the renderer is created and Chat replays the text into the input
  // box on mount (consumeCapturedEarlyInput in chat.tsx). Gated like the OSC
  // probe (renderer commands only; the TTY check lives inside the module),
  // plus `publish`: isRendererCommand does not exclude it, but that path
  // exits via process.exit(1) after initializeApp with no terminal reset, so
  // it must never get the capture listener attached or raw mode toggled.
  if (isRendererCommand(parsedArgs) && cliArgv[2] !== 'publish') {
    startEarlyInputCapture()
  }

  // Start OSC theme detection so it runs CONCURRENTLY with CLI init (P1-T9),
  // but ONLY on paths that end in the OpenTUI renderer. The serve/mcp/run/replay
  // commands return from main() before the renderer is created and use
  // stdin/stdout as the ACP/MCP/ndjson protocol wire; the OSC probe puts stdin
  // into raw mode with a 'data' listener and writes its query to the TTY, so
  // starting it on those paths would interleave with protocol traffic and
  // corrupt wire framing. parseCliArgs is pure and synchronous, so starting the
  // probe here — immediately after arg parsing — still overlaps all of
  // initializeApp and the rest of startup; the promise is only awaited
  // immediately before the renderer is created, so the probe never shares stdin
  // with OpenTUI. The resolved theme is fed to setOscDetectedTheme + the theme
  // store exactly as before.
  const oscThemePromise: Promise<'dark' | 'light' | null> =
    isRendererCommand(parsedArgs) &&
    process.stdin.isTTY &&
    process.platform !== 'win32'
      ? detectTerminalTheme().catch(() => null)
      : Promise.resolve(null)

  // P1-T3: record the attach target BEFORE any client is created so
  // getCodebuffClient() (and the TUI's hook) builds the ACP-remote backend.
  // The socket path and auth token come from --serve-socket/--serve-token,
  // falling back to OPENBUFF_SERVE_SOCKET/OPENBUFF_SERVE_TOKEN. The parser
  // reads no ambient env: it validates completeness against the injected
  // getCliEnv() above, and the fallback VALUES are applied here in the entry.
  // In attach mode --continue identifies a private proof record, not a local capture.
  const savedAttachChatId = attach ? continueId ?? undefined : undefined
  if (attach) {
    const socketPath = attach.socketPath ?? getCliEnv().OPENBUFF_SERVE_SOCKET
    if (socketPath) {
      setAttachTarget({
        socketPath,
        token: attach.token ?? getCliEnv().OPENBUFF_SERVE_TOKEN,
        savedChatId: savedAttachChatId,
      })
      if (savedAttachChatId) setCurrentChatId(savedAttachChatId)
    }
  }

  if (verifyDiscover) {
    const { runVerifyDiscoverCommand } = await import('./commands/verify-discover-command')
    process.exitCode = await runVerifyDiscoverCommand(verifyDiscover)
    return
  }

  if (verifyInspect) {
    const { runVerifyInspectCommand } = await import('./commands/verify-command')
    process.exitCode = await runVerifyInspectCommand(verifyInspect)
    return
  }

  if (verifyCheck) {
    const { runVerifyCheckCommand } = await import('./commands/verify-command')
    process.exitCode = await runVerifyCheckCommand(verifyCheck)
    return
  }

  if (verifyCompare) {
    const { runVerifyCompareCommand } = await import('./commands/verify-command')
    process.exitCode = await runVerifyCompareCommand(verifyCompare)
    return
  }

  if (verifyInvestigate) {
    const { runVerifyInvestigateCommand } = await import('./commands/verify-command')
    process.exitCode = await runVerifyInvestigateCommand(verifyInvestigate)
    return
  }

  if (reviewRuntime) {
    const { runDynamicReview } = await import('@openbuff/sdk')
    const abort = new AbortController()
    const cancel = () => abort.abort()
    process.on('SIGINT', cancel)
    process.on('SIGTERM', cancel)
    try {
      const receipt = await runDynamicReview({
        ...reviewRuntime, cwd: reviewRuntime.cwd ?? process.cwd(), signal: abort.signal,
      })
      process.stdout.write(`${JSON.stringify(receipt)}\n`)
      process.exitCode = receipt.status === 'passed' ? 0 : receipt.status === 'timed_out' ? 124 : receipt.status === 'cancelled' ? 130 : 1
    } finally {
      process.off('SIGINT', cancel)
      process.off('SIGTERM', cancel)
    }
    return
  }

  if (service) {
    const { runWorkspaceServiceCommand } = await import('./commands/workspace-service-command')
    try {
      process.exitCode = await runWorkspaceServiceCommand(service)
    } finally {
      if (service.action === 'use') {
        const { closeStandaloneJobPublisher } = await import('./utils/local-coordination-relay')
        await closeStandaloneJobPublisher()
      }
    }
    return
  }

  if (jobs) {
    const { runWorkspaceJobsCommand } = await import('./commands/workspace-jobs-command')
    process.exitCode = await runWorkspaceJobsCommand({ ...jobs, token: jobs.token ?? getCliEnv().OPENBUFF_SERVE_TOKEN })
    return
  }

  if (provider) {
    const { runProviderCommand } = await import('./commands/provider-command')
    process.exitCode = await runProviderCommand(provider)
    return
  }

  if (init) {
    const { runInitCommand } = await import('./commands/init')
    process.exitCode = runInitCommand(init)
    return
  }

  const isPublishCommand = cliArgv[2] === 'publish'
  const hasAgentOverride = Boolean(agent?.trim())

  await initializeApp({ cwd })

  // Show project picker only when user starts at the home directory or an ancestor
  const projectRoot = getProjectRoot()
  const homeDir = getCachedHomeDir()
  const startCwd = process.cwd()
  const showProjectPicker = shouldShowProjectPicker(startCwd, homeDir)

  // Requires analytics to be initialized, which is done in initializeApp
  trackEvent(AnalyticsEvent.APP_LAUNCHED, {
    version: loadPackageVersion(),
    platform: process.platform,
    arch: process.arch,
    hasInitialPrompt: Boolean(initialPrompt),
    hasAgentOverride: hasAgentOverride,
    continueChat,
    initialMode: initialMode ?? 'DEFAULT',
  })

  // N02: select the parsed flag, serve-only allowlist and interactive prompt
  // through one tested launch resolver. Project registries start only after
  // this decision; protocol/headless paths never consume terminal consent.
  let cliRenderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined
  let cliRoot: ReturnType<typeof createRoot> | undefined
  let rendererCleanupInstalled = false
  const getCliRenderer = async () => {
    if (!cliRenderer) {
      if (smokeBootscreenTimer) {
        clearTimeout(smokeBootscreenTimer)
        smokeBootscreenTimer = null
      }
      cliRenderer = await createCliRenderer({
        backgroundColor: 'transparent',
        exitOnCtrlC: false,
        screenMode: 'alternate-screen',
        // D47 Stage 4: request the raw kitty image transport when our protocol
        // detection says the terminal runs kitty. Omit otherwise so OpenTUI's
        // own capability probing applies.
        ...(detectTerminalImageSupport() === 'kitty'
          ? { kittyImageTransport: 'raw' as const }
          : {}),
      })
    }
    if (!rendererCleanupInstalled) {
      process.removeListener('uncaughtException', earlyFatalHandler)
      process.removeListener('unhandledRejection', earlyFatalHandler)
      routeRendererWarnings(cliRenderer, ({ name, message, stack }) => {
        // MaxListenersExceededWarning also carries the entire live emitter.
        logger.warn({ name, message, stack }, 'TUI runtime warning')
      })
      installProcessCleanupHandlers(cliRenderer)
      rendererCleanupInstalled = true
    }
    return cliRenderer
  }
  const projectTrust = await resolveLaunchProjectTrust(
    {
      args: parsedArgs,
      projectRoot,
      stdinIsTTY: process.stdin.isTTY,
      stdoutIsTTY: process.stdout.isTTY,
      isPublishCommand,
    },
    {
      prompt: async (lines: string[]) => {
        // The early-input capture holds stdin in raw mode and would replay
        // consent keys into chat. The same renderer serves trust and the app.
        discardEarlyInputCapture()
        const oscTheme = await oscThemePromise
        if (oscTheme) {
          setOscDetectedTheme(oscTheme)
          applyOscDetectedThemeToStore()
        }
        const renderer = await getCliRenderer()
        cliRoot = createRoot(renderer)
        return await new Promise<boolean>((resolve) => {
          cliRoot!.render(
            <ProjectTrustScreen lines={lines} onDecision={resolve} />,
          )
        })
      },
      notice: (line) => process.stderr.write(line + '\n'),
    },
  )
  const effectiveTrust = projectTrust.trusted

  // P1-T9: the agent/skill registries are NOT awaited here. They are started
  // (not awaited) just before the renderer mounts below, so the .agents disk
  // scan overlaps startup instead of serializing ahead of the first render.
  // Consumers gate on whenRegistriesReady(); the serve/mcp/run/replay command
  // paths keep their previous (command-managed) behavior by awaiting the
  // deferred loads via awaitRegistriesReady() in their dispatch blocks below
  // — before handing control to the command, so the registries are fully
  // initialized exactly as they were before the deferral.
  const shouldLoadAgents = isPublishCommand || !hasAgentOverride

  // Handle publish command before rendering the app
  if (isPublishCommand) {
    logger.error(red('Agent publishing is disabled in local mode.'))
    process.exit(1)
  }

  // `openbuff serve` never launches the OpenTUI renderer: stdout is the ACP
  // protocol wire, so we start the bridge and return from main() before the
  // renderer is created. The stdio/socket transport keeps the event loop alive.
  if (serve) {
    // Restore the pre-P1-T9 contract on this non-renderer path: the agent
    // and skill registries are fully initialized before the bridge starts
    // (previously they were awaited synchronously in main()).
    await awaitRegistriesReady({ shouldLoadAgents, effectiveTrust })
    await runAcpServeCommand({ ...serve, trustProjectAgents: effectiveTrust })
    return
  }

  // `openbuff ext` manages skills/MCP settings and exits; no renderer.
  // Loaded lazily so the SDK is only imported when this path runs.
  if (ext) {
    const { runExtCommand } = await import('./commands/ext-command')
    const { getProjectRoot: extRoot } = await import('./project-files')
    process.exitCode = await runExtCommand(ext.args, {
      cwd: extRoot() || process.cwd(),
      trustProject: effectiveTrust,
      global: ext.global,
    })
    return
  }

  // `openbuff mcp` never launches the OpenTUI renderer either: stdout is the
  // MCP protocol wire, so we start the server and return from main() before
  // the renderer is created. The stdio transport keeps the event loop alive.
  if (mcp) {
    // Restore the pre-P1-T9 contract on this non-renderer path: the agent
    // and skill registries are fully initialized before the MCP server
    // starts (previously they were awaited synchronously in main()).
    await awaitRegistriesReady({ shouldLoadAgents, effectiveTrust })
    await runMcpCommand(mcp)
    return
  }

  // `openbuff run` (P1-T5) never launches the OpenTUI renderer either: stdout
  // is the machine-readable stream in --json mode, so we run the agent
  // headlessly and set the process exit code from the run outcome. Prefer
  // `process.exitCode = code` over `process.exit(code)` so the event loop
  // drains cleanly (flushing the ndjson stream) before the process exits.
  if (run) {
    // Restore the pre-P1-T9 contract on this non-renderer path: the agent
    // and skill registries are fully initialized before the headless run
    // starts (previously they were awaited synchronously in main()).
    await awaitRegistriesReady({ shouldLoadAgents, effectiveTrust })
    const code = await runHeadlessCommand(run)
    process.exitCode = code
    return
  }

  // `openbuff replay` (P2-T3) never launches the OpenTUI renderer either:
  // stdout is the machine-readable stream in --json mode, so we replay the
  // journaled run deterministically and set the process exit code from the
  // replay outcome. Prefer `process.exitCode = code` over `process.exit(code)`
  // so the event loop drains cleanly (flushing the ndjson stream) before the
  // process exits.
  if (replay) {
    // Restore the pre-P1-T9 contract on this non-renderer path: the agent
    // and skill registries are fully initialized before the replay starts
    // (previously they were awaited synchronously in main()).
    await awaitRegistriesReady({ shouldLoadAgents, effectiveTrust })
    const code = await runReplayCommand(replay)
    process.exitCode = code
    return
  }

  // `openbuff dash` (P2-T7) never launches the OpenTUI renderer either: in
  // serve mode stdout carries the dashboard URL (a generated token goes to
  // stderr — stdout may be piped) and in --export mode it carries the written
  // file paths, so we run the command and set the process exit code from the
  // outcome. P2-T7 follow-up LANDED: the dash now reads the LIVE run journal
  // at the shared cli/src/utils/run-journal-path.ts location (opened
  // read-only, only after the file exists — never created from the dash
  // side; absent/unopenable falls back to empty data with a stderr
  // warning), so runs journaled by the TUI (`use-send-message.ts`) and
  // headless (`run-command.ts`) processes surface in the dashboard.
  // Explicit journalReader/receipts/gateState seams still win for tests.
  if (dash) {
    const code = await runDashCommand(dash)
    process.exitCode = code
    return
  }

  if (clearLogs) {
    clearLogFile()
  }

  // P1-T9: pre-warm ripgrep extraction. getRgPath() is memoized and otherwise
  // only called lazily on the first code_search (codebuff-client.ts), so
  // starting it here — fire-and-forget, in parallel with renderer creation —
  // lets the extraction overlap startup instead of taxing the first search.
  // Best-effort: never blocks the first frame, and a failure only logs (the
  // lazy path re-runs later and reports the same way).
  void getRgPath().catch((error) => {
    logger.debug({ error }, 'ripgrep pre-warm failed')
  })

  // P1-T9: start the deferred agent/skill registry loads BEFORE the renderer
  // mounts. The .agents / .agents/skills scans are async, so they overlap
  // renderer creation instead of serializing ahead of the first frame — but
  // starting them here (not in a mount effect) binds the whenRegistriesReady()
  // promise before any consumer subscribes: React runs child effects before
  // parent effects, so an effect-started load would race (and lose to) the
  // mount-time registry reads in chat.tsx that gate on it.
  startDeferredRegistryLoads({ shouldLoadAgents, effectiveTrust })

  const queryClient = createQueryClient()

  const launchDefaults = resolveInteractiveLaunchDefaults({
    initialPrompt, continueChat, attached: Boolean(attach),
    customMode: isPublishCommand || hasAgentOverride || initialMode !== undefined,
    landingView: loadLandingViewPreference(),
  })
  const launchIntent = createLaunchIntent(initialPrompt, continueChat && !attach, attach ? undefined : continueId ?? undefined, launchDefaults)
  const AppWithAsyncAuth = () => {
    const attachAfterPick = React.useRef(showProjectPicker ? savedAttachChatId : undefined)
    const fileTreeRequests = React.useRef(createProjectTreeRequests())
    const switchInFlight = React.useRef(false)
    // Remember only exact private record references. A later CLI launch needs
    // an explicit choice in Workspace before restoring an unsent draft.
    const departures = React.useRef(new Map<string, WorkspaceDraftTarget>())
    const [dockReturn, setDockReturn] = React.useState<WorkspaceDraftTarget>()
    const [projectSwitchError, setProjectSwitchError] = React.useState<string>()
    const [switchingProject, setSwitchingProject] = React.useState(false)
    const [fileTree, setFileTree] = React.useState<FileTreeNode[]>([])
    const [fileInventoryState, setFileInventoryState] = React.useState<'loading' | 'loaded' | 'unavailable'>('loading')
    const [currentProjectRoot, setCurrentProjectRoot] =
      React.useState(projectRoot)
    const [showProjectPickerScreen, setShowProjectPickerScreen] =
      React.useState(showProjectPicker)

    const loadFileTree = React.useCallback(async (root: string) => {
      const request = fileTreeRequests.current.begin(root)
      setFileInventoryState('loading')
      try {
        if (root) {
          const tree = await getProjectFileTree({
            projectRoot: root,
            fs: fs.promises,
          })
          if (fileTreeRequests.current.accepts(request, getProjectRoot())) {
            setFileTree(tree)
            setFileInventoryState('loaded')
          }
        }
      } catch (error) {
        logger.warn(
          { error },
          'Failed to load the initial project file tree for suggestions',
        )
        if (fileTreeRequests.current.accepts(request, getProjectRoot())) setFileInventoryState('unavailable')
      }
    }, [])

    React.useEffect(() => {
      loadFileTree(currentProjectRoot)
    }, [currentProjectRoot, loadFileTree])

    // Callback for when user selects a new project from the picker
    const handleProjectChange = React.useCallback(
      async (newProjectPath: string, dock?: DockProjectFence) => {
        if (switchInFlight.current || (dock && (!dock.isTargetCurrent() || getAttachTarget()))) return
        switchInFlight.current = true
        // Detach Chat and its subscriptions before changing the process-wide
        // root. Even a single render during preparation would mix two scopes.
        flushSync(() => setSwitchingProject(true))
        setProjectSwitchError(undefined)
        fileTreeRequests.current.invalidate()
        const previousProjectRoot = getProjectRoot()
        const previousAgentTrust = getProjectAgentTrustStatus()
        const previousSkillTrust = getProjectSkillTrustStatus()
        const restorePreviousRegistries = () => reloadProjectRegistries({
          shouldLoadAgents: isPublishCommand || !hasAgentOverride,
          trustProjectAgents: previousAgentTrust,
          trustProjectSkills: previousSkillTrust,
        })
        resetDeferredRegistryLoads()

        try {
          const transition = await transitionProject({
            previousRoot: previousProjectRoot,
            targetRoot: newProjectPath,
            switchContext: async root => {
              if (dock && root === newProjectPath && !dock.isTargetCurrent()) throw new Error('Worktree dock admission changed.')
              await switchProjectContext(root)
            },
            prepare: async () => {
              if (dock && !dock.isTargetCurrent()) throw new Error('Worktree dock admission changed.')
              resetDeferredRegistryLoads()
              await resetCodebuffClient()
              // N02: re-resolve trust for the new root (cwd is already the
              // target). Stored decisions and the flag apply; no prompt is
              // shown while the renderer owns the terminal (follow-up: in-TUI
              // trust screen), so an undecided project stays untrusted.
              const switchedTrust = (
                await resolveProjectTrust({
                  projectRoot: getProjectRoot(),
                  flag: dock ? false : trustProjectAgents,
                })
              ).trusted
              if (isPublishCommand || !hasAgentOverride) {
                await initializeAgentRegistry({ trustProjectAgents: switchedTrust })
              }
              await initializeSkillRegistry({
                trustProjectSkills: switchedTrust,
              })
              if (dock && (!dock.isTargetCurrent() || getProjectRoot() !== newProjectPath))
                throw new Error('Worktree dock admission changed during preparation.')
            },
            recover: async () => {
              resetDeferredRegistryLoads()
              await resetCodebuffClient()
              await restorePreviousRegistries()
            },
          })
          if (transition.status === 'failed') {
            resetDeferredRegistryLoads()
            logger.error(
              {
                error: transition.error,
                recoveryError: transition.recoveryError,
              },
              'Failed to switch projects',
            )
            setProjectSwitchError(
              transition.recoveryError
                ? 'Could not open this project or restore the previous folder. Choose an available project to recover.'
                : 'Could not open this project. Check that the folder is available, then retry or choose another.',
            )
            setCurrentProjectRoot(getProjectRoot())
            setShowProjectPickerScreen(true)
            setFileTree([])
            return
          }
          const returning = dock?.targetScope && dock.profile
            ? departures.current.get(JSON.stringify([dock.profile, dock.targetScope])) : undefined
          if (dock?.departure && dock.profile) {
            departures.current.set(JSON.stringify([dock.profile, dock.departure.scope]), dock.departure)
          }
          setDockReturn(returning && { ...returning, dockReturn: true })
          if (attachAfterPick.current) {
            setCurrentChatId(attachAfterPick.current)
            attachAfterPick.current = undefined
          } else if (returning && !returning.view?.savedChat) setCurrentChatId(returning.chatId)
          else startNewChat()
          useChatStore.getState().reset()

          // Track directory change (avoid logging full paths for privacy)
          const isGitRepo = await hasGitDirectoryAsync(newProjectPath)
          const pathDepth = newProjectPath
            .split(path.sep)
            .filter(Boolean).length
          trackEvent(AnalyticsEvent.CHANGE_DIRECTORY, {
            isGitRepo,
            pathDepth,
            isHomeDir: (() => {
              const h = getCachedHomeDir()
              return h !== '' && newProjectPath === h
            })(),
          })
          try {
            saveRecentProject(newProjectPath)
          } catch (error) {
            logger.warn({ error }, 'Could not save the recent project')
          }
          setCurrentProjectRoot(getProjectRoot())
          setFileTree([])
          setShowProjectPickerScreen(false)
        } catch (error) {
          try {
            await switchProjectContext(previousProjectRoot)
            await resetCodebuffClient()
            await restorePreviousRegistries()
          } catch (rollbackError) {
            logger.error(
              { error: rollbackError },
              'Failed to restore project context',
            )
          }
          // A failed switch may have left the loads bound to the NEW
          // project's context; reset again so the restored project
          // re-initializes on its own terms.
          resetDeferredRegistryLoads()
          logger.error({ error }, 'Failed to switch projects')
          setProjectSwitchError(
            'Could not open this project. Check that the folder is available, then retry or choose another.',
          )
          setShowProjectPickerScreen(true)
          setFileTree([])
        } finally {
          switchInFlight.current = false
          setSwitchingProject(false)
        }
      },
      [trustProjectAgents, hasAgentOverride, isPublishCommand],
    )

    if (switchingProject && !showProjectPickerScreen) return <text>Opening project…</text>
    return (
      <App
        key={currentProjectRoot}
        dockReturn={dockReturn}
        initialPrompt={initialPrompt}
        agentId={agent}
        fileTree={fileTree}
        fileInventoryState={fileInventoryState}
        continueChat={continueChat && !attach}
        continueChatId={attach ? undefined : continueId ?? undefined}
        initialMode={initialMode}
        showProjectPicker={showProjectPickerScreen}
        onProjectChange={handleProjectChange}
        launchIntent={launchIntent}
        projectSwitchError={projectSwitchError}
        switchingProject={switchingProject}
      />
    )
  }

  // Install early error handlers BEFORE renderer creation.

  // Resolve the (already-started) OSC probe BEFORE creating the renderer: OSC
  // responses arrive on stdin, which OpenTUI is about to take over, so the
  // probe must finish first. This await is not the up-to-600ms serialized cost
  // it used to be — the probe ran concurrently with all of the init above.
  {
    const oscTheme = await oscThemePromise
    if (oscTheme) {
      setOscDetectedTheme(oscTheme)
      // The probe may have resolved after initializeApp() built the theme
      // store from env/IDE detectors; apply the OSC result to the store so
      // the rendered theme matches the resolved value exactly.
      applyOscDetectedThemeToStore()
    }
  }

  // Stop the boot-window capture before the main app renders. If trust was
  // requested, the same renderer already owns stdin and the capture was
  // discarded before the trust screen; otherwise Chat can replay boot text.
  stopEarlyInputCapture()

  const renderer = await getCliRenderer()

  if (smokeBootscreenTimer) {
    clearTimeout(smokeBootscreenTimer)
    smokeBootscreenTimer = null
  }
  if (smokeBootscreen && !smokeBootscreenEmitted) {
    console.log('openbuff bootscreen ok')
  }

  const root = (cliRoot ??= createRoot(renderer))
  root.render(
    <QueryClientProvider client={queryClient}>
      <AppWithAsyncAuth />
    </QueryClientProvider>,
  )

  // Write-side run-journal maintenance, fire-and-forget: the shared journal
  // file accumulates RUNS (per-run retention bounds rows, never the number of
  // runs) and a WAL sqlite file never shrinks on DELETE alone — the user's
  // live file had reached 3.3 GB. The common path is one O(1) stat: a file
  // under RUN_JOURNAL_MAINTENANCE_TRIGGER_BYTES (512 MiB) never opens the
  // db; over the trigger, one fail-open pass prunes old runs (keep newest 10)
  // and VACUUMs the pruned pages back to the filesystem. Kicked here — the LAST
  // step of boot (renderer path only; every non-renderer command has returned
  // above) — AFTER the renderer is created and the first frame is handed to
  // OpenTUI, so the boot-critical paint is never queued behind the pass, and
  // maintainRunJournalIfNeeded itself yields to the scheduler before it opens
  // the db, so the heavy over-trigger pass (per-run DELETEs plus a full-file
  // VACUUM, all synchronous sqlite work) starts in a LATER macrotask instead
  // of this boot tick. The helper swallows every failure and can never break
  // boot.
  scheduleRunJournalMaintenance()
}

void main()
