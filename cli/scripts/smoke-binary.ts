#!/usr/bin/env bun
/**
 * Long-running smoke test for a compiled CLI binary.
 *
 * `--version` and `--help` exit via commander synchronously, before async
 * startup failures (e.g. the unhandled rejection from Parser.init when the
 * tree-sitter wasm load fails) get a chance to fire. This script first runs
 * deterministic tree-sitter, code-map, and OpenTUI-native probes. It can then
 * spawn the full CLI and look for a known boot screen during an observation window.
 *
 * Require affirmative startup evidence as well as a valid exit and no known
 * fatal output. A boot marker alone cannot rule out a later startup failure.
 *
 * Full-screen output through a pipe is not deterministic on every supported
 * runtime (legacy Intel macOS may initialize correctly without painting).
 * Pass `--probe-only` there: it still exercises both packaged native/wasm
 * dependencies without treating terminal presentation as a portability API.
 *
 * Usage:
 *   bun cli/scripts/smoke-binary.ts <path-to-binary> [seconds] [--probe-only]
 *
 * Exits 0 if the selected checks pass, or nonzero otherwise.
 */

import { spawn } from 'child_process'
import { existsSync } from 'fs'

// Any one of these strings appearing in stdout/stderr proves the binary
// reached its post-init UI: React tree mounted, OpenTUI rendered, async
// wasm init survived. Strings are static text from rendered components
// (not shimmer / animated) so they survive ANSI styling as contiguous
// substrings. Cover the multiple boot states the binary might land on:
//
//   - "will run commands on your behalf" — main surface header
//     (authed + session ready)
//   - "Press ENTER to login" / "Open this URL" — login modal (no cached
//     creds — typical CI smoke)
//   - "Enter a coding task" — chat input prompt
//   - DEC alternate-screen activation — OpenTUI renderer initialized and
//     began painting even if capability negotiation fragmented later labels.
// `openbuff bootscreen ok` — CLI emits this deterministic marker whenever
// stdout is a non-TTY pipe, because OpenTUI's renderer writes no frames when
// stdout is not a TTY (so the piped full-TUI smoke would otherwise see zero
// bytes on native Windows). The CLI intentionally does NOT exit after printing
// it, so this is a boot-presence signal, not a clean-exit marker.
const BOOT_SIGNAL_PATTERNS = [
  /will run commands on your behalf/,
  /Press ENTER to login/,
  /Open this URL/,
  /Enter a coding task/,
  /\x1b\[\?1049h/,
  /openbuff bootscreen ok\r?/,
] as const
// RF-4: patterns stay without /g so .test() has no lastIndex state across chunk scans.

// Note both paths the cli error handlers print: "Fatal error during
// startup" (earlyFatalHandler in cli/src/index.tsx, fires while main()
// is still wiring up) and "Unhandled rejection:" / "Uncaught exception:"
// (installProcessCleanupHandlers in cli/src/utils/renderer-cleanup.ts,
// fires after the renderer is up). Wasm-load rejections can surface through
// the *late* renderer-cleanup path, after the boot screen has already rendered.
const FATAL_PATTERNS = [
  /Fatal error during startup/i,
  /Unhandled rejection:/i,
  /Uncaught exception:/i,
  /Internal error: tree-sitter\.wasm not found/i,
  /UnhandledPromiseRejection/i,
  /Cannot find module.*(?:tree-sitter\.wasm|tree-sitter|@opentui\/core)/i,
] as const

// Long enough that an unhandled rejection from the eager Parser.init has
// time to surface through the renderer-cleanup handler — that path is past
// startup incidents while a short window let CI pass. Async wasm rejections
// can fire after spawn (after React mounts and the renderer is up), so keep
// a generous default of 10s.
const DEFAULT_RUN_SECONDS = 10

const PROBE_TIMEOUT_SECONDS = DEFAULT_RUN_SECONDS
const CLOSE_GRACE_MS = 2_000

// Keep bounded head and tail excerpts for diagnostics independently of scanning.
// These are decoded character counts, not raw byte counts.
const CAPTURED_OUTPUT_CAP = 16 * 1024
const CAPTURED_OUTPUT_FAIL_SLICE = CAPTURED_OUTPUT_CAP / 2
// Overlap retained across chunk boundaries so a fatal/boot pattern split
// across two data events is still detected by stream scanning.
const SCAN_OVERLAP = 512

// Smoke env: spread parent env for Windows compatibility (APPDATA,
// USERNAME, HOMEDRIVE, COMPUTERNAME etc.) while overriding only the
// deterministic vars. Previous strict allowlisting dropped critical
// Windows vars and caused 0-byte hangs; spreading avoids that while
// keeping TERM=dumb/NO_COLOR=1 deterministic.
function buildSmokeEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  env.NO_COLOR = '1'
  env.TERM = 'dumb'
  env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE = '1'
  delete env.OPENBUFF_INTELLIGENCE_BINARY
  delete env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
  return env
}

type ProcessResult = {
  captured: string
  tail: string
  fatalHit: RegExp | null
  bootHit: RegExp | null
  markerHit: RegExp | null
  code: number | null
  signal: NodeJS.Signals | null
  stoppedAfterObservation: boolean
}

/** Scan each stream beyond the retained excerpts, including across chunk boundaries. */
function createBoundedCapture(marker?: RegExp) {
  let head = ''
  let tail = ''
  const scanTails = { stdout: '', stderr: '' }
  let fatalHit: RegExp | null = null
  let bootHit: RegExp | null = null
  let markerHit: RegExp | null = null
  // Clone marker without /g so lastIndex never bleeds across chunk scans or re-tests.
  const safeMarker = marker
    ? new RegExp(marker.source, marker.flags.replace('g', ''))
    : null
  const append = (stream: keyof typeof scanTails, text: string): void => {
    const scanCandidate = scanTails[stream] + text
    if (!fatalHit) {
      for (const p of FATAL_PATTERNS) {
        if (p.test(scanCandidate)) {
          fatalHit = p
          break
        }
      }
    }
    if (!bootHit) {
      for (const p of BOOT_SIGNAL_PATTERNS) {
        if (p.test(scanCandidate)) {
          bootHit = p
          break
        }
      }
    }
    if (safeMarker && !markerHit && safeMarker.test(scanCandidate)) {
      markerHit = safeMarker
    }
    scanTails[stream] = scanCandidate.slice(-SCAN_OVERLAP)
    if (head.length < CAPTURED_OUTPUT_CAP) {
      const remaining = CAPTURED_OUTPUT_CAP - head.length
      head += text.length > remaining ? text.slice(0, remaining) : text
    }
    if (text.length >= CAPTURED_OUTPUT_CAP) {
      tail = text.slice(-CAPTURED_OUTPUT_CAP)
    } else if (tail.length + text.length > CAPTURED_OUTPUT_CAP) {
      tail = tail.slice(-(CAPTURED_OUTPUT_CAP - text.length)) + text
    } else {
      tail += text
    }
  }
  return {
    getCaptured: () => head,
    getTail: () => tail,
    fatalMatched: () => fatalHit,
    bootMatched: () => bootHit,
    markerMatched: () => markerHit,
    append,
  }
}

async function runSmokeProcess(
  binary: string,
  flag: string,
  seconds: number,
  marker?: RegExp,
): Promise<ProcessResult> {
  const proc = spawn(binary, [flag], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSmokeEnv(),
  })
  const cap = createBoundedCapture(marker)
  const observeBoot = marker === undefined
  proc.stdout
    .setEncoding('utf8')
    .on('data', (text: string) => cap.append('stdout', text))
  proc.stderr
    .setEncoding('utf8')
    .on('data', (text: string) => cap.append('stderr', text))

  let timer: ReturnType<typeof setTimeout> | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let stoppedAfterObservation = false
  let deadlineFailure: Error | undefined
  try {
    return await new Promise<ProcessResult>((resolve, reject) => {
      const waitForClose = () => {
        closeTimer ??= setTimeout(() => {
          reject(
            deadlineFailure ??
              new Error(
                `smoke for flag ${flag} did not close stdout and stderr`,
              ),
          )
        }, CLOSE_GRACE_MS)
      }

      timer = setTimeout(() => {
        if (!observeBoot) {
          deadlineFailure = new Error(
            `probe for flag ${flag} timed out after ${seconds}s`,
          )
        }
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            const killed = proc.kill('SIGKILL')
            stoppedAfterObservation = observeBoot && killed
          } catch {
            // An exit can race the stop; the close result still decides success.
          }
        }
        waitForClose()
      }, seconds * 1_000)

      proc.once('error', reject)
      proc.once('exit', waitForClose)
      // `exit` can precede the last reads and an inherited pipe can delay `close`.
      proc.once('close', (code, signal) => {
        if (deadlineFailure) {
          reject(deadlineFailure)
          return
        }
        resolve({
          captured: cap.getCaptured(),
          tail: cap.getTail(),
          fatalHit: cap.fatalMatched(),
          bootHit: cap.bootMatched(),
          markerHit: cap.markerMatched(),
          code,
          signal,
          stoppedAfterObservation,
        })
      })
    })
  } finally {
    clearTimeout(timer)
    clearTimeout(closeTimer)
    proc.stdout.destroy()
    proc.stderr.destroy()
    proc.unref()
  }
}

async function requireProbe(
  binary: string,
  flag: string,
  marker: RegExp,
  label: string,
): Promise<void> {
  const result = await runSmokeProcess(
    binary,
    flag,
    PROBE_TIMEOUT_SECONDS,
    marker,
  )
  if (
    result.code === 0 &&
    result.signal === null &&
    result.markerHit &&
    !result.fatalHit
  )
    return

  // RF-2: include stream-scanned fatalHit and bounded tail so late fatals beyond the head cap are not lost in diagnostics.
  const headSlice = result.captured.slice(0, CAPTURED_OUTPUT_FAIL_SLICE)
  const tailSlice =
    result.tail && result.tail !== result.captured
      ? result.tail.slice(-CAPTURED_OUTPUT_FAIL_SLICE)
      : ''
  const fatalInfo = result.fatalHit
    ? ` stream fatal ${result.fatalHit} (stream-scanned)`
    : ''
  const tailInfo = tailSlice
    ? `\n--- tail (last ${CAPTURED_OUTPUT_FAIL_SLICE} characters) ---\n${tailSlice}`
    : ''
  throw new Error(
    `${label} smoke failed (${formatExit(result.code, result.signal)})${fatalInfo}\n${headSlice}${tailInfo}`,
  )
}

function formatExit(
  code: number | null,
  signal: NodeJS.Signals | null,
): string {
  if (signal) return `signal ${signal}`
  return `exit code ${code}`
}

async function main(): Promise<void> {
  const binary = process.argv[2]
  const probeOnly = process.argv.includes('--probe-only')
  const secondsArg = process.argv.slice(3).find((arg) => arg !== '--probe-only')
  const runSeconds = Number(secondsArg ?? DEFAULT_RUN_SECONDS)

  if (!binary) {
    console.error(
      'Usage: bun smoke-binary.ts <path-to-binary> [seconds] [--probe-only]',
    )
    process.exit(2)
  }
  if (!existsSync(binary)) {
    console.error(`smoke-binary: binary not found: ${binary}`)
    process.exit(2)
  }
  if (!Number.isFinite(runSeconds) || runSeconds <= 0) {
    console.error(`smoke-binary: bad seconds arg: ${secondsArg}`)
    process.exit(2)
  }

  // (quiet by default; set SMOKE_VERBOSE=1 for step logs to reduce CI noise)
  const verbose = process.env.SMOKE_VERBOSE === '1'
  const vLog = (...args: unknown[]) => {
    if (verbose) console.log(...args)
  }
  vLog(`smoke-binary: probing ${binary}…`)

  await requireProbe(
    binary,
    '--smoke-tree-sitter',
    /tree-sitter smoke ok/,
    'tree-sitter',
  )
  vLog('smoke-binary: tree-sitter init OK.')

  // N09: the installed layout must index a TS fixture with non-empty
  // symbols, calls and imports (needs tree-sitter-queries/*.scm shipped).
  await requireProbe(
    binary,
    '--smoke-code-map',
    /code-map smoke ok/,
    'code-map',
  )
  vLog('smoke-binary: code-map symbols/calls/imports OK.')

  await requireProbe(
    binary,
    '--smoke-intelligence',
    /"smoke":"repository intelligence ok","backend":"rust-sqlite"/,
    'native repository intelligence',
  )
  vLog('smoke-binary: native query/edit/delete/reopen OK.')

  await requireProbe(binary, '--smoke-opentui', /opentui smoke ok/, 'OpenTUI')
  vLog('smoke-binary: OpenTUI native init OK.')

  if (probeOnly) {
    vLog('smoke-binary: OK (deterministic probes passed).')
    return
  }

  vLog(`smoke-binary: spawning full TUI for ${runSeconds}s…`)

  const {
    captured: head,
    tail,
    fatalHit,
    bootHit,
    code,
    signal,
    stoppedAfterObservation,
  } = await runSmokeProcess(binary, '--smoke-bootscreen', runSeconds)

  const fail = (reason: string): never => {
    console.error(
      `smoke-binary: FAIL — ${reason} (${formatExit(code, signal)}).`,
    )
    console.error(
      `--- captured output head (truncated to ${CAPTURED_OUTPUT_FAIL_SLICE} characters) ---`,
    )
    console.error(head.slice(0, CAPTURED_OUTPUT_FAIL_SLICE))
    if (tail && tail !== head) {
      console.error(
        `--- captured output tail (last ${CAPTURED_OUTPUT_FAIL_SLICE} characters) ---`,
      )
      console.error(tail.slice(-CAPTURED_OUTPUT_FAIL_SLICE))
    }
    process.exit(1)
  }

  if (fatalHit) {
    fail(`output matched ${fatalHit} (stream-scanned)`)
  }
  if (
    !(code === 0 && signal === null) &&
    !(stoppedAfterObservation && signal === 'SIGKILL')
  ) {
    fail('binary terminated unexpectedly')
  }
  if (!bootHit) {
    fail(
      `binary never reached a known boot screen — checked ${BOOT_SIGNAL_PATTERNS.length} patterns`,
    )
  }

  vLog(
    `smoke-binary: OK (matched ${bootHit}, ${formatExit(code, signal)}, ${head.length} characters head, ${tail.length} characters tail).`,
  )
}

main().catch((err: unknown) => {
  console.error('smoke-binary: unexpected error:', err)
  process.exit(2)
})
