import { describe, expect, test } from 'bun:test'

import tmuxCli from '../tmux-cli'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const params = { argv: ['bun', './fixture.ts', 'argument with spaces'], cwd: 'packages/my app', expect: 'READY' }
const handle = new Function(`return (${tmuxCli.handleSteps!.toString()})`)() as NonNullable<typeof tmuxCli.handleSteps>
const json = (value: unknown) => [{ type: 'json', value }] as never

function drive(input: Record<string, unknown> = params) {
  const agentState = {} as never
  const gen = handle({ params: input, agentState, logger })
  return { first: gen.next().value, next: (toolResult?: never) => gen.next({ agentState, toolResult, stepsComplete: false }).value }
}

function data(value: unknown) {
  expect(value).toMatchObject({ toolName: 'set_output', includeToolCall: false })
  return (value as { input: { data: Record<string, unknown> } }).input.data
}

const cleaned = { kind: 'complete', serverExited: true, socketReleased: true, scratchReleased: true }
const exited = (exitCode: number) => ({ kind: 'exited', exitCode })

function playback(change: Record<string, unknown> = {}) {
  const { first, next } = drive()
  expect(first).toMatchObject({ toolName: 'openbuff_tmux_playback', includeToolCall: false, input: params })
  const { id } = (first as unknown as { input: { id: string } }).input
  expect(id).toMatch(/^ob-[a-f0-9-]{36}$/)
  return { id, finish: () => data(next(json({ version: 1, kind: 'tmux_playback', id,
    status: 'exited', target: exited(0), capture: 'READY\n', cleanup: cleaned, ...change }))) }
}

describe('tmux-cli scoped playback (serialized generator)', () => {
  test('has no model shell, temp reader, or set_output escape hatch', () => {
    expect(tmuxCli.terminalPermissionProfile).toBe('tmux-test')
    expect(tmuxCli.toolNames).toEqual([])
    expect(tmuxCli.programmaticToolNames).toEqual(['openbuff_tmux_playback', 'set_output'])
  })

  test('one hidden request carries literal argv/cwd and has a unique receipt id', () => {
    const one = playback()
    const two = playback()
    expect(one.id).not.toBe(two.id)
    expect(one.finish()).toMatchObject({ overallStatus: 'success', status: 'passed', sessionName: one.id,
      target: exited(0), cleanup: cleaned, captureStatus: 'captured',
      captures: [{ id: `${one.id}:final`, label: 'final', capturedOutput: 'READY\n' }] })
    expect(one.id).not.toContain('/')
  })

  test.each([
    { command: 'bun ./fixture.ts' },
    { ...params, id: 'foreign' },
    { ...params, socket: '/tmp/other-socket' },
    { ...params, argv: ['--replace', 'x'] },
    { ...params, argv: ['bun'] },
    { ...params, argv: ['bun', './fixture.ts;'] },
    { ...params, argv: ['bun', 'x\0y'] },
    { ...params, cwd: 'packages/../foreign' },
    { ...params, cwd: '/tmp/external' },
    { ...params, cwd: 'package\n' },
    { ...params, actions: [{ kind: 'key', key: 'run-shell' }] },
    { ...params, actions: [{ kind: 'text', text: '\u001b' }] },
    { ...params, actions: [{ kind: 'waitIdle', stableMs: 500, timeoutMs: 100 }] },
    { ...params, expect: '\n ' },
    { ...params, timeoutMs: 120_001 },
  ])('does not dispatch unsupported playback input %#', (input) => {
    expect(data(drive(input).first)).toMatchObject({ overallStatus: 'failure', status: 'invalid_request', captures: [] })
  })

  test.each([
    [{ target: exited(1) }, 'target_failed'],
    [{ target: { kind: 'signalled', signal: 15 } }, 'target_failed'],
    [{ target: { kind: 'running' } }, 'target_unconfirmed'],
    [{ capture: ' \n' }, 'empty_capture'],
    [{ capture: null }, 'capture_missing'],
    [{ capture: 'OTHER\n' }, 'assertion_failed'],
    [{ status: 'idle_timeout', target: { kind: 'running' } }, 'idle_timeout'],
    [{ status: 'timed_out', target: { kind: 'running' } }, 'timed_out'],
    [{ status: 'session_lost', target: { kind: 'unknown' } }, 'session_lost'],
    [{ cleanup: { ...cleaned, kind: 'failed', socketReleased: false } }, 'cleanup_failed'],
    [{ cleanup: { ...cleaned, socketReleased: false } }, 'cleanup_failed'],
  ] as const)('never marks unconfirmed playback as a pass %#', (change, status) => {
    expect(playback(change).finish()).toMatchObject({ overallStatus: 'failure', status })
  })

  test('ignores fabricated paths and rejects a receipt for another session', () => {
    const bad = playback({ id: 'ob-00000000-0000-4000-8000-000000000000', path: '/tmp/claimed' }).finish()
    expect(bad).toMatchObject({ overallStatus: 'failure', captures: [] })
    expect(JSON.stringify(bad)).not.toContain('/tmp/claimed')
    const valid = playback({ path: '/tmp/claimed' }).finish()
    expect(valid.overallStatus).toBe('success')
    expect(JSON.stringify(valid)).not.toContain('/tmp/claimed')
  })

  test('even a matching zero-exit receipt is unconfirmed when it contains an error', () => {
    expect(playback({ errorMessage: 'Host refused execution' }).finish()).toMatchObject({ overallStatus: 'failure', status: 'unconfirmed', captures: [] })
  })

  test('missing adapter, runtime terminal errors and PLAN refusal never fall back to shell', () => {
    for (const result of [undefined, json({ errorMessage: 'Tool is not registered' }),
      json({ errorCode: 'plan_mode_read_only', errorMessage: 'Terminal playback is unavailable in PLAN' }),
      json({ command: 'tmux', exitCode: 0, stdout: 'READY' })]) {
      const { next } = drive()
      expect(data(next(result))).toMatchObject({ overallStatus: 'failure', captures: [] })
      expect(next()).toBeUndefined()
    }
  })
})
