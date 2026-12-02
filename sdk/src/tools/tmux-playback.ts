import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import type { JSONValue } from '@codebuff/common/types/json'
import { isExecutionDeadlineSignal } from '@codebuff/common/util/execution-context'
import { z } from 'zod/v4'
import { createTmuxPlaybackContract, tmuxPlaybackToolName, type TmuxPlaybackReceipt, type TmuxPlaybackRequest } from '../../../agents/tmux-cli'
import { getCustomToolDefinition, type CustomToolDefinition } from '../custom-tool'
import { raceAbort } from './concurrency'
import { openLinuxTmuxSession, pinTmuxTarget, type OwnedTmuxSession } from './tmux-playback-linux'

export { tmuxPlaybackToolName }

const contract = createTmuxPlaybackContract()
const notNeeded = { kind: 'not-needed', serverExited: false, socketReleased: false, scratchReleased: false } as const
const unconfirmed = { ...notNeeded, kind: 'failed' } as const
const pollMs = 30

type Status = TmuxPlaybackReceipt['status']
type Target = TmuxPlaybackReceipt['target']
type Action = TmuxPlaybackRequest['actions'][number]
type HostContext = { projectRoot: string; signal: AbortSignal; actionSignal?: AbortSignal; maxMs?: number }
type Interruption = 'timed_out' | 'cancelled'
type Play = (input: unknown, context: HostContext) => Promise<TmuxPlaybackReceipt | undefined>
export type TmuxPlaybackApproval = Readonly<{
  executable: string
  args: readonly string[]
  cwd: string
  actions: readonly Readonly<Action>[]
  timeoutMs: number
}>

const registrations = new WeakMap<CustomToolDefinition, Play>()

/** Reuse the local custom-tool registration seam, but never the generic (abort-raced)
 * execute callback. A JSON descriptor, name, or saved state cannot install the host. */
export function ownedTmuxPlayback(definitions: readonly CustomToolDefinition[] | undefined): Play | undefined {
  const matches = definitions?.filter((tool) => tool.toolName === tmuxPlaybackToolName)
  return matches?.length === 1 ? registrations.get(matches[0]!) : undefined
}

/** Internal SDK host opt-in. The embedded executable is trusted local code, not a
 * model PATH lookup. Every entry (including repeat entries) needs an explicit
 * decision for this exact launch and interaction; no durable approval is borrowed. */
export function createOwnedTmuxPlaybackTool(options: Readonly<{
  executable: string
  approve(launch: TmuxPlaybackApproval, signal: AbortSignal): boolean | Promise<boolean>
}>, openSession = openLinuxTmuxSession): CustomToolDefinition {
  const { executable, approve } = options
  let busy = false
  // Keep the owner and refuse further use on an unjoined cleanup. Do not
  // abandon a still-owned socket or try a second launch to recover.
  let unresolved: OwnedTmuxSession | undefined
  const definition = getCustomToolDefinition({
    toolName: tmuxPlaybackToolName,
    inputSchema: z.looseObject({}), // The shared serialized contract is enforced at dispatch.
    description: 'Internal generator-only owned tmux playback.',
    execute: () => [{ type: 'json', value: { errorMessage: 'Owned playback requires its bound SDK host dispatch.' } }],
  })
  registrations.set(definition, async (input, context) => {
    const request = contract.parseRequest(input)
    const id = request?.id ?? (input && typeof input === 'object' && 'id' in input && typeof input.id === 'string' &&
      /^ob-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(input.id) ? input.id : undefined)
    if (!id) return undefined
    const receipt = (status: Status, detail: string, cleanup = notNeeded as TmuxPlaybackReceipt['cleanup']): TmuxPlaybackReceipt =>
      ({ version: 1, kind: 'tmux_playback', id, status, target: { kind: 'unknown' }, capture: null, cleanup, detail })
    if (!request || request.argv.some((arg) => !hasExactUtf8(arg)) ||
      request.actions.some((action) => 'text' in action && !hasExactUtf8(action.text)) || !hasExactUtf8(request.expect))
      return receipt('refused', 'Invalid bounded tmux playback request.')
    if (process.platform !== 'linux' || busy || unresolved || typeof approve !== 'function')
      return receipt('refused', 'The private Linux playback host is unavailable or still owns prior work.')

    const timeoutMs = Math.min(request.timeoutMs, context.maxMs ?? request.timeoutMs)
    const expires = performance.now() + timeoutMs
    const deadline = AbortSignal.timeout(timeoutMs)
    const ownerSignals = context.actionSignal ? [context.signal, context.actionSignal] : [context.signal]
    const signal = AbortSignal.any([...ownerSignals, deadline])
    const ownerInterruption = (): Interruption | undefined => ownerSignals.some(isExecutionDeadlineSignal) ? 'timed_out'
      : ownerSignals.some((source) => source.aborted) ? 'cancelled' : undefined
    const interruption = (): Interruption | undefined => ownerInterruption() ??
      (deadline.aborted || performance.now() >= expires ? 'timed_out' : undefined)
    busy = true
    let pinned: ReturnType<typeof pinTmuxTarget> | undefined
    try {
      checkInterruption(interruption)
      const cwd = join(context.projectRoot, request.cwd)
      const selector = request.argv[0]!
      if (selector.startsWith('./') ? join(cwd, selector) !== executable : basename(executable) !== selector)
        return receipt('refused', 'The requested executable is not the one selected by this host.')
      pinned = pinTmuxTarget(executable, context.projectRoot, cwd)
      if (!pinned) return receipt('refused', 'The executable or workspace directory could not be bound canonically.')
      const launch: TmuxPlaybackApproval = Object.freeze({ executable, cwd,
        args: Object.freeze(request.argv.slice(1)),
        actions: Object.freeze(request.actions.map((action) => Object.freeze(action))), timeoutMs })
      checkInterruption(interruption)
      const approved = await raceAbort(Promise.resolve(approve(launch, signal)), signal)
      checkInterruption(interruption)
      if (approved !== true) return receipt('refused', 'This exact playback was not approved by the host.')
      if (!pinned.isCurrent()) return receipt('refused', 'The approved executable or working directory changed before setup.')
      checkInterruption(interruption)

      // The returned lease owns scratch and all subsequent partial setup.
      let session: OwnedTmuxSession
      try { session = openSession(pinned) }
      catch { return receipt('setup_failed', 'The private tmux scratch directory could not be allocated.') }
      const result = await playSession(session, request, launch, signal, interruption)
      if (result.cleanup.kind !== 'complete') unresolved = session
      const stopped = ownerInterruption()
      if (stopped && result.status === 'exited')
        return { ...result, status: stopped, detail: 'Playback was interrupted before teardown completed.' }
      return result
    } catch {
      const stopped = interruption()
      return stopped ? receipt(stopped, 'Playback was interrupted before setup.')
        : receipt('refused', 'The private host could not admit this playback.')
    } finally {
      pinned?.close()
      busy = false
    }
  })
  return Object.freeze(definition)
}

function hasExactUtf8(value: string): boolean {
  return Buffer.from(value).toString('utf8') === value
}

class PlaybackFailure extends Error {
  constructor(readonly status: Status, detail: string) { super(detail) }
}

function checkInterruption(getStatus: () => Interruption | undefined) {
  const status = getStatus()
  if (status) throw new PlaybackFailure(status, 'Playback was interrupted before it completed.')
}

async function playSession(session: OwnedTmuxSession, request: TmuxPlaybackRequest, launch: TmuxPlaybackApproval,
  signal: AbortSignal, interruption: () => Interruption | undefined): Promise<TmuxPlaybackReceipt> {
  let target: Target = { kind: 'unknown' }
  let capture: string | null = null
  let status: Status = 'setup_failed'
  let fallback: Status = 'setup_failed'
  let detail: string | undefined
  let cleanup: TmuxPlaybackReceipt['cleanup'] = unconfirmed

  try {
    checkInterruption(interruption)
    await session.start(signal)
    checkInterruption(interruption)
    // Never feed tmux a single shell-command string. The vector remains an
    // absolute executable and at least one literal argument (no shell parser).
    const started = await session.command(['new-session', '-dEP', '-F', '#{pane_id}|#{pane_pid}',
      '-s', request.id, '-x', '120', '-y', '40', '-c', launch.cwd, '--', launch.executable, ...launch.args], signal)
    const identity = /^(%[0-9]{1,10})\|([1-9][0-9]{0,9})\n$/.exec(started.output)
    if (started.code !== 0 || started.overflow || !identity)
      throw new PlaybackFailure('setup_failed', 'The isolated tmux server did not create the requested pane.')
    const [, pane, panePid] = identity

    const observe = async (limit: AbortSignal) => {
      checkInterruption(interruption)
      fallback = 'session_lost'
      const result = await session.command(['display-message', '-p', '-t', pane,
        '#{session_name}|#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}'], limit)
      const observed = parsePane(result.output, request.id, pane, panePid)
      if (result.code !== 0 || result.overflow || !observed)
        throw new PlaybackFailure('session_lost', 'The owned pane or its exit observation was lost.')
      target = observed
      return observed
    }
    const readCapture = async (limit: AbortSignal) => {
      checkInterruption(interruption)
      fallback = 'capture_failed'
      const result = await session.command(['capture-pane', '-p', '-t', pane], limit, contract.maxCaptureBytes)
      if (result.overflow) throw new PlaybackFailure('output_limit', 'The final screen exceeded the capture budget.')
      if (result.code !== 0) {
        await observe(limit) // Don't relabel a lost pane as a mere capture error.
        throw new PlaybackFailure('capture_failed', 'The owned pane could not be captured.')
      }
      return result.output
    }
    for (const action of launch.actions) {
      if (action.kind === 'text' || action.kind === 'key') {
        if ((await observe(signal)).kind !== 'running')
          throw new PlaybackFailure('input_failed', 'The target exited before the requested input.')
        checkInterruption(interruption)
        fallback = 'input_failed'
        const sent = await session.command(['send-keys', '-t', pane,
          ...(action.kind === 'text' ? ['-l', '--', action.text] : ['--', action.key])], signal)
        if (sent.code !== 0 || sent.overflow) {
          await observe(signal)
          throw new PlaybackFailure('input_failed', 'tmux did not accept the requested input.')
        }
        continue
      }
      const budget = AbortSignal.timeout(action.timeoutMs)
      const actionExpires = performance.now() + action.timeoutMs
      const actionExpired = () => budget.aborted || performance.now() >= actionExpires
      const limit = AbortSignal.any([signal, budget])
      let last: string | undefined
      let stableSince = performance.now()
      try {
        for (;;) {
          const state = await observe(limit)
          const screen = await readCapture(limit)
          limit.throwIfAborted()
          if (actionExpired()) throw new Error('Action deadline expired.')
          if (action.kind === 'waitFor') {
            if (screen.includes(action.text)) break
            if (state.kind !== 'running')
              throw new PlaybackFailure('expect_timeout', 'The target exited before the requested screen text was observed.')
          } else {
            const now = performance.now()
            if (last !== screen) { stableSince = now; last = screen }
            if (screen.trim() && now - stableSince >= action.stableMs) break
          }
          await sleep(pollMs, undefined, { signal: limit })
        }
      } catch (error) {
        if (!interruption() && actionExpired()) throw new PlaybackFailure(action.kind === 'waitFor' ? 'expect_timeout' : 'idle_timeout',
          action.kind === 'waitFor' ? 'The requested screen text was not observed in time.' : 'No nonempty stable screen was observed in time.')
        throw error
      }
    }
    while ((await observe(signal)).kind === 'running') await sleep(pollMs, undefined, { signal })
    const screen = await readCapture(signal)
    // The screen must come from that same retained pane, not a restarted server
    // or a replacement session reached between exit and capture.
    if ((await observe(signal)).kind === 'running') throw new PlaybackFailure('session_lost', 'The exiting pane was replaced.')
    checkInterruption(interruption)
    capture = screen
    status = 'exited'
  } catch (error) {
    const stopped = interruption()
    status = stopped ?? (error instanceof PlaybackFailure ? error.status : fallback)
    detail = stopped ? 'Playback was interrupted before it completed.'
      : error instanceof PlaybackFailure ? error.message : 'The owned tmux operation could not be confirmed.'
  } finally {
    try {
      const joined = await session.close()
      cleanup = joined.kind === 'complete' && joined.serverExited && joined.socketReleased && joined.scratchReleased
        ? joined : { ...joined, kind: 'failed' }
    } catch { /* no clean receipt without a positively joined close */ }
  }
  return { version: 1, kind: 'tmux_playback', id: request.id, status, target, capture, cleanup, ...(detail ? { detail } : {}) }
}

function parsePane(value: string, id: string, pane: string, panePid: string): Target | undefined {
  const fields = value.replace(/\n$/, '').split('|')
  if (fields.length !== 6 || fields[0] !== id || fields[1] !== pane) return undefined
  const [, , pid, dead, status, signal] = fields
  if (dead === '0' && pid === panePid && !status && !signal) return { kind: 'running' }
  // tmux clears pane_pid when it reaps the child. A different *live* PID
  // in this pane is not evidence about the launched target.
  if (dead !== '1' || (pid && pid !== panePid)) return undefined
  if (!status && signal && /^\d{1,2}$/.test(signal) && +signal >= 1 && +signal <= 64) return { kind: 'signalled', signal: +signal }
  if (!signal && status && /^\d{1,3}$/.test(status) && +status <= 255) return { kind: 'exited', exitCode: +status }
  return undefined
}

/** Internal playback is not generic test/validation credit. Negative evidence
 * remains a typed receipt for the generator and a failure to the action journal. */
export function tmuxPlaybackOutput(receipt: TmuxPlaybackReceipt | undefined, input: unknown): JSONValue {
  if (!receipt) return { errorMessage: 'Invalid owned playback request.' }
  const expect = contract.parseRequest(input)?.expect
  const passed = receipt.status === 'exited' && receipt.target.kind === 'exited' && receipt.target.exitCode === 0 &&
    receipt.cleanup.kind === 'complete' && expect && receipt.capture?.trim() && receipt.capture.includes(expect)
  return { ...receipt, ...(!passed && { isError: true }) }
}
