import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { basename, join } from 'node:path'

import { createOwnedTmuxPlaybackTool, ownedTmuxPlayback, tmuxPlaybackOutput, type TmuxPlaybackApproval } from '../tools/tmux-playback'
import type { OwnedTmuxSession } from '../tools/tmux-playback-linux'

const id = 'ob-00000000-0000-4000-8000-000000000123'
const executable = realpathSync(process.execPath)
const argv = [basename(executable), 'arg with spaces', '$(not interpolated)', '-n']
const clean = { kind: 'complete', serverExited: true, socketReleased: true, scratchReleased: true } as const
const noEffects = { kind: 'not-needed', serverExited: false, socketReleased: false, scratchReleased: false } as const
let root: string
let project: string

beforeEach(() => {
  root = mkdtempSync('/tmp/ob-tmux-unit-')
  project = join(root, 'project')
  mkdirSync(project)
  mkdirSync(join(project, 'nested dir'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const defaultRequest = { id, argv, cwd: 'nested dir', expect: 'READY', timeoutMs: 500 }

function fixture(overrides: {
  approve?: (input: TmuxPlaybackApproval, signal: AbortSignal) => boolean | Promise<boolean>
  start?: OwnedTmuxSession['start']
  command?: OwnedTmuxSession['command']
  cleanup?: Awaited<ReturnType<OwnedTmuxSession['close']>>
} = {}) {
  const calls: string[][] = []
  const approvals: TmuxPlaybackApproval[] = []
  let created = 0
  let cleaned = 0
  const descriptor = createOwnedTmuxPlaybackTool({ executable, approve(input, signal) {
    approvals.push(input)
    return overrides.approve?.(input, signal) ?? true
  } }, () => {
    created++
    return {
      start: overrides.start ?? (async () => {}),
      async command(args, signal, cap) {
        calls.push([...args])
        if (overrides.command) return overrides.command(args, signal, cap)
        return { code: 0, overflow: false, output: args[0] === 'new-session' ? '%0|9\n'
          : args[0] === 'display-message' ? `${id}|%0|9|1|0|\n` : 'READY\n' }
      },
      async close() { cleaned++; return overrides.cleanup ?? clean },
    }
  })
  return {
    descriptor, approvals, calls,
    stats: () => ({ created, cleaned }),
    play: (input: unknown = defaultRequest, signal = new AbortController().signal, maxMs?: number) =>
      ownedTmuxPlayback([descriptor])!(input, { projectRoot: project, signal, maxMs }),
  }
}

describe.skipIf(process.platform !== 'linux')('owned tmux playback host', () => {
  test('only the actual private registration is a host capability', () => {
    const { descriptor } = fixture()
    expect(ownedTmuxPlayback([descriptor])).toBeFunction()
    expect(ownedTmuxPlayback([{ ...descriptor }])).toBeUndefined()
    expect(ownedTmuxPlayback([descriptor, descriptor])).toBeUndefined()
  })

  test('asks for exact executable, argv, canonical cwd, actions and capped deadline before setup', async () => {
    const f = fixture({ approve: (input) => {
      expect(f.stats().created).toBe(0)
      expect(Object.isFrozen(input)).toBe(true)
      expect(Object.isFrozen(input.args)).toBe(true)
      expect(Object.isFrozen(input.actions)).toBe(true)
      return true
    } })
    const result = await f.play({ ...defaultRequest, actions: [{ kind: 'waitFor', text: 'READY', timeoutMs: 200 }] }, undefined, 400)
    expect(f.approvals).toEqual([{
      executable, args: argv.slice(1), cwd: join(project, 'nested dir'),
      actions: [{ kind: 'waitFor', text: 'READY', timeoutMs: 200 }], timeoutMs: 400,
    }])
    expect(f.calls[0]!.slice(-argv.length - 1)).toEqual(['--', executable, ...argv.slice(1)])
    expect(result).toMatchObject({ id, status: 'exited', target: { kind: 'exited', exitCode: 0 }, capture: 'READY\n', cleanup: clean })
    expect(f.stats()).toEqual({ created: 1, cleaned: 1 })
  })

  test.each([
    ['shell string', { argv: [basename(executable)] }],
    ['different executable', { argv: ['env', 'RUN=tmux'] }],
    ['remote/server executable', { argv: ['tmux', '-Lother'] }],
    ['command separator', { argv: [basename(executable), 'end;'] }],
    ['malformed UTF-8', { argv: [basename(executable), '\ud800'] }],
    ['environment overlay', { env: { TMUX: '/foreign' } }],
    ['private socket override', { socket: '/foreign' }],
    ['out-of-scope cwd', { cwd: '../outside' }],
    ['arbitrary tmux key', { actions: [{ kind: 'key', key: 'run-shell' }] }],
  ])('refuses %s before asking or opening a session', async (_name, change) => {
    const f = fixture()
    expect(await f.play({ ...defaultRequest, ...change })).toMatchObject({ status: 'refused', cleanup: noEffects })
    expect(f.approvals).toEqual([])
    expect(f.stats().created).toBe(0)
  })

  test('refuses a symlink cwd and a replaced cwd even if the operator says yes', async () => {
    const outside = join(root, 'outside')
    mkdirSync(outside)
    symlinkSync(outside, join(project, 'alias'))
    const f = fixture({ approve: () => {
      renameSync(join(project, 'nested dir'), join(project, 'replaced'))
      mkdirSync(join(project, 'nested dir'))
      return true
    } })
    expect(await f.play({ ...defaultRequest, cwd: 'alias' })).toMatchObject({ status: 'refused', cleanup: noEffects })
    expect(f.approvals).toEqual([])
    expect(await f.play()).toMatchObject({ status: 'refused', cleanup: noEffects })
    expect(f.approvals).toHaveLength(1)
    expect(f.stats().created).toBe(0)
  })

  test('changed arguments, cwd and interaction require a new approval', async () => {
    const f = fixture({ approve: ({ args, cwd, actions }) =>
      JSON.stringify(args) === JSON.stringify(argv.slice(1)) && cwd === join(project, 'nested dir') && actions.length === 0 })
    expect(await f.play()).toMatchObject({ status: 'exited', cleanup: clean })
    for (const change of [{ argv: [argv[0], 'other'] }, { cwd: '.' }, { actions: [{ kind: 'key', key: 'Enter' }] }]) {
      expect(await f.play({ ...defaultRequest, ...change })).toMatchObject({ status: 'refused', cleanup: noEffects })
    }
    expect(f.approvals).toHaveLength(4)
    expect(f.stats()).toEqual({ created: 1, cleaned: 1 })
  })

  test('abort fences a late approval without acquiring custody', async () => {
    const controller = new AbortController()
    const approval = Promise.withResolvers<boolean>()
    const f = fixture({ approve: () => { controller.abort(); return approval.promise } })
    expect(await f.play(defaultRequest, controller.signal)).toMatchObject({ status: 'cancelled', cleanup: noEffects })
    approval.resolve(true)
    expect(f.stats()).toEqual({ created: 0, cleaned: 0 })
  })

  test('cannot launch after approval exceeds the original budget even if the timer has not fired', async () => {
    const f = fixture({ approve: () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60)
      return true
    } })
    expect(await f.play(defaultRequest, undefined, 40)).toMatchObject({ status: 'timed_out', cleanup: noEffects })
    expect(f.stats().created).toBe(0)
  })

  test('partial setup is always cleaned; unjoined cleanup fences subsequent use', async () => {
    const f = fixture({ start: async () => { throw new Error('partial failure') },
      cleanup: { kind: 'failed', serverExited: false, socketReleased: false, scratchReleased: false } })
    expect(await f.play()).toMatchObject({ status: 'setup_failed', capture: null, cleanup: { kind: 'failed' } })
    expect(await f.play()).toMatchObject({ status: 'refused', cleanup: noEffects })
    expect(f.stats()).toEqual({ created: 1, cleaned: 1 })
  })

  test('unjoined custody cannot credit an otherwise zero-exit expected capture', async () => {
    const f = fixture({ cleanup: { ...clean, socketReleased: false } })
    const result = await f.play()
    expect(result).toMatchObject({ status: 'exited', target: { kind: 'exited', exitCode: 0 }, capture: 'READY\n', cleanup: { kind: 'failed' } })
    expect(tmuxPlaybackOutput(result, defaultRequest)).toMatchObject({ isError: true })
    expect(await f.play()).toMatchObject({ status: 'refused', cleanup: noEffects })
    expect(f.stats()).toEqual({ created: 1, cleaned: 1 })
  })

  test.each([
    ['session_lost', 'display-message', { code: 1, output: '', overflow: false }],
    ['session_lost', 'display-message', { code: 0, output: `${id}|%0|10|1|0|\n`, overflow: false }],
    ['capture_failed', 'capture-pane', { code: 1, output: '', overflow: false }],
    ['output_limit', 'capture-pane', { code: 0, output: 'READY', overflow: true }],
    ['input_failed', 'send-keys', { code: 1, output: '', overflow: false }],
  ] as const)('does not turn %s into capture or success', async (status, failing, failure) => {
    const f = fixture({ async command([command]) {
      if (command === failing) return failure
      return { code: 0, overflow: false, output: command === 'new-session' ? '%0|9\n' : command === 'display-message'
        ? `${id}|%0|9|${failing === 'send-keys' ? '0||' : '1|0|'}\n` : 'READY\n' }
    } })
    const actions = failing === 'send-keys' ? [{ kind: 'text', text: '-literal' }] : []
    expect(await f.play({ ...defaultRequest, actions })).toMatchObject({ status, capture: null, cleanup: clean })
    expect(f.stats().cleaned).toBe(1)
  })
})
