import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { createLocalTmuxPlaybackTool } from '@openbuff/sdk'

import type { OpenbuffClientOptions } from '@openbuff/sdk'

let selectedExecutable: string | undefined

/** The CLI entrypoint sets this from argv only. No project settings or agent
 * input can select an executable, and the selection itself is not consent. */
export function selectInteractiveTmuxExecutable(executable: string | undefined, tty = {
  input: process.stdin.isTTY, output: process.stdout.isTTY,
}): void {
  selectedExecutable = undefined
  if (executable === undefined) return
  if (process.platform !== 'linux' || tty.input !== true || tty.output !== true) {
    throw new Error('--tmux-playback-executable requires a local interactive Linux terminal.')
  }
  try {
    if (!isAbsolute(executable) || resolve(executable) !== executable ||
        realpathSync(executable) !== executable || !statSync(executable).isFile()) throw new Error()
    accessSync(executable, constants.X_OK)
  } catch {
    throw new Error('--tmux-playback-executable requires one canonical absolute executable path (use realpath).')
  }
  selectedExecutable = executable
}

type Turn = {
  planOrReplay: boolean
  sandboxMode: 'unrestricted' | 'project'
  signal: AbortSignal
  /** The TUI owns this foreground turn; absent on attached/headless runs. */
  ownsLocalTurn?: () => boolean
  notify?: () => void
}

/** Only the foreground TUI composes this registration into an SDK run. */
export function localTmuxPlaybackOptions(turn: Turn): Pick<OpenbuffClientOptions, 'customToolDefinitions' | 'fileFilter'> | undefined {
  const executable = selectedExecutable
  const active = () => executable === selectedExecutable && !turn.signal.aborted && turn.ownsLocalTurn?.() === true
  if (!executable || turn.planOrReplay || turn.sandboxMode !== 'unrestricted' || !active()) return undefined

  return {
    customToolDefinitions: [createLocalTmuxPlaybackTool({ executable, async approve(launch, playbackSignal) {
      const signal = AbortSignal.any([turn.signal, playbackSignal])
      if (launch.executable !== executable || signal.aborted || !active()) return false
      // Quote the exact structured request, including invisible/non-ASCII
      // characters. The complete vector and actions stay in the existing
      // approval inspection reader, not in a truncated notification.
      const target = JSON.stringify({
        executable: launch.executable, argv: [launch.executable, ...launch.args],
        cwd: launch.cwd, actions: launch.actions, timeoutMs: launch.timeoutMs,
      }, null, 2).replace(/[^\x20-\x7e\n]/g, (part) => `\\u${part.charCodeAt(0).toString(16).padStart(4, '0')}`)
      const reason = 'Runs the selected local executable and these exact actions once; no later command is authorized.'
      turn.notify?.()
      if (signal.aborted || !active()) return false
      const answer = await AskUserBridge.request('harness-approval', [{
        header: 'Owned tmux playback',
        question: `Allow this local playback once (at most ${launch.timeoutMs} ms)?\nI: exact executable, argv, cwd and actions`,
        inspectionText: target,
        options: [{ label: 'Allow once', description: reason }, { label: 'Deny' }],
        multiSelect: false,
      }], signal, { action: 'owned tmux playback', target, reason, risk: 'high' }) as {
        answers?: Array<{ selectedOption?: string }>
        skipped?: boolean
      } | undefined
      return !signal.aborted && active() && answer?.skipped !== true && answer?.answers?.length === 1 &&
        answer.answers[0]?.selectedOption === 'Allow once'
    } })],
    // SDK playback requires the native, unscoped workspace. In unrestricted
    // CLI mode the usual filter only labels .env examples; it denies nothing.
    // All project/scoped turns keep their existing filters and no registration.
    fileFilter: undefined,
  }
}
