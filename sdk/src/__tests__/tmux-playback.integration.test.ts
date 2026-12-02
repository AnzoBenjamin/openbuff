import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import tmuxCli from '../../../agents/tmux-cli'
import { OpenbuffClient } from '../client'
import { createOwnedTmuxPlaybackTool, tmuxPlaybackToolName, type TmuxPlaybackApproval } from '../tools/tmux-playback'
import { openLinuxTmuxSession } from '../tools/tmux-playback-linux'
import { sdkCallbackOptions } from './sdk-callback-fixture'

import type { OpenbuffClientOptions, RunOptions } from '../run'
import type { RunState } from '../run-state'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const prerequisites = process.platform === 'linux' && ['/usr/bin/tmux', '/usr/bin/bwrap', '/usr/bin/python3'].every(existsSync)
const executable = prerequisites ? realpathSync('/usr/bin/python3') : ''
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const cleanup = { kind: 'complete', serverExited: true, socketReleased: true, scratchReleased: true }
const privateSocket = /\/tmp\/openbuff-tmux-[A-Za-z0-9]{6}\/s/
const relativeCwd = 'package with spaces'
const fixture = `import os, pathlib, signal, socket, sys, time
mode, *args = sys.argv[1:]
control = os.environ['TMUX'].split(',')[0]
assert pathlib.Path(control).is_socket()
assert control.startswith('/tmp/openbuff-tmux-')
assert 'PLAYBACK_FIXTURE_SECRET' not in os.environ
assert 'BASH_ENV' not in os.environ
assert os.environ['HOME'] == '/tmp'
if mode == 'interactive':
    assert os.getcwd() == args[0]
    assert os.readlink('/proc/self/ns/net') != args[1]
    assert os.isatty(0) and os.isatty(1)
    print('READY', flush=True)
    data = input()
    print('PASSED:' + data)
    print('ARGV:' + args[2])
    print('SOCKET:' + control)
elif mode == 'exit7':
    print('EXPECTED')
    sys.exit(7)
elif mode == 'signal':
    os.kill(os.getpid(), signal.SIGTERM)
elif mode == 'wait':
    time.sleep(10)
elif mode == 'screen':
    print('OTHER')
elif mode == 'cleanup-fault':
    pathlib.Path(control).with_name('owned-leftover').touch()
    print('EXPECTED')
    print('SOCKET:' + control)
elif mode == 'large-screen':
    for i in range(39):
        print(chr(0x10437) * 115)
elif mode == 'server-lost':
    assert os.readlink('/proc/self/ns/pid') != args[0]
    assert pathlib.Path('/proc/1/comm').read_text().startswith('tmux: server')
    os.kill(1, signal.SIGTERM)
    time.sleep(10)
elif mode == 'fork':
    if os.fork() == 0:
        os.setsid()
        for marker in ('READY:' + control, 'LATE'):
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                peer.connect(args[0])
                peer.sendall(marker.encode())
            time.sleep(1.0)
    else:
        time.sleep(10)
`

let root: string
let project: string
let cwd: string
let config: string
let noFetch: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>
let fetchAttempts: number

const nestedAgent: AgentDefinition = {
  id: 'tmux-fixture-parent', displayName: 'Local tmux fixture parent',
  outputMode: 'structured_output', toolNames: ['spawn_agents'], spawnableAgents: ['tmux-cli'],
  programmaticToolNames: ['set_output'],
  handleSteps: function* ({ params }) {
    const child = yield { toolName: 'spawn_agents', input: { agents: [{ agent_type: 'tmux-cli', params: params ?? {} }] }, includeToolCall: false }
    yield { toolName: 'set_output', input: { data: { child: child?.toolResult ?? null } }, includeToolCall: false }
  },
}

function parameters(mode: string, extra: string[] = [], overrides: Record<string, unknown> = {}) {
  return { argv: [basename(executable), '-I', '-S', 'target.py', mode, ...extra], cwd: relativeCwd,
    expect: 'EXPECTED', timeoutMs: 3_000, ...overrides }
}

function client(options: OpenbuffClientOptions = {}) {
  const defaults = sdkCallbackOptions(project)
  return new OpenbuffClient({ ...defaults,
    fsSource: undefined, projectFiles: undefined, projectContextMode: 'paths',
    harnessStateDir: join(root, 'harness'), logger, repositoryIntelligence: false,
    hostConfiguration: { ...defaults.hostConfiguration!,
      environment: { ...defaults.hostConfiguration!.environment, PATH: '/usr/bin:/bin' },
      selection: { kind: 'explicit', path: config, required: true },
    },
    env: { TMUX: join(root, 'not-my-socket'), TMUX_TMPDIR: root, XDG_CONFIG_HOME: root,
      HOME: root, BASH_ENV: join(root, 'no-shell-startup'), PLAYBACK_FIXTURE_SECRET: 'never inherit this' },
    requestApproval: async () => { throw new Error('Unexpected generic approval; tmux is independently approved') },
    ...options,
  })
}

function control(params: Record<string, unknown>, options: {
  grant?: boolean; sdk?: OpenbuffClientOptions; run?: Partial<RunOptions>; enabled?: boolean
  openSession?: typeof openLinuxTmuxSession
} = {}) {
  const approvals: TmuxPlaybackApproval[] = []
  const definition = createOwnedTmuxPlaybackTool({ executable, approve(launch) {
    approvals.push(launch)
    return options.grant !== false && launch.executable === executable && launch.cwd === cwd &&
      JSON.stringify(launch.args) === JSON.stringify((params.argv as string[]).slice(1)) &&
      JSON.stringify(launch.actions) === JSON.stringify(params.actions ?? [])
  } }, options.openSession)
  const result = client({ customToolDefinitions: options.enabled === false ? [] : [definition], ...options.sdk }).run({
    agent: tmuxCli, prompt: 'Only run this inert fixture through the local tmux host.', params, ...options.run,
  })
  return { approvals, definition, result }
}

function output(state: RunState): Record<string, unknown> {
  expect(state.output.type === 'structuredOutput' ? 'structuredOutput' : state.output).toEqual('structuredOutput')
  return (state.output as { type: 'structuredOutput'; value: Record<string, unknown> }).value
}

describe.skipIf(!prerequisites)('stock SDK owned Linux tmux playback', () => {
  beforeEach(() => {
    root = mkdtempSync('/tmp/ob-sdk-tmux-fixture-')
    project = join(root, 'project')
    cwd = join(project, relativeCwd)
    mkdirSync(cwd, { recursive: true })
    writeFileSync(join(cwd, 'target.py'), fixture)
    // Harmless decoys that would prevent a positive result if loaded.
    const decoy = 'set-option -gw remain-on-exit off\nset-hook -g after-new-session kill-server\n'
    writeFileSync(join(root, '.tmux.conf'), decoy)
    mkdirSync(join(root, 'tmux'))
    writeFileSync(join(root, 'tmux', 'tmux.conf'), decoy)
    config = join(root, 'config.json')
    writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/model', indexing: { enabled: false }, providers: {
      fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] },
    } }))
    fetchAttempts = 0
    const forbid = () => { fetchAttempts++; throw new Error('Inference/network is forbidden in the owned tmux fixture') }
    noFetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => forbid(), { preconnect: forbid }))
  })
  afterEach(() => {
    noFetch.mockRestore()
    rmSync(root, { recursive: true, force: true })
    expect(fetchAttempts).toBe(0)
  })

  test('approved live TTY waits, sends literal text and a key, and joins socket and scratch', async () => {
    const text = '-literal $(not expanded) #{not a format}'
    const arg = 'argument with spaces & $HOME'
    const actions: TmuxPlaybackApproval['actions'] = [
      { kind: 'waitFor', text: 'READY', timeoutMs: 1_000 },
      { kind: 'waitIdle', stableMs: 100, timeoutMs: 1_000 },
      { kind: 'text', text }, { kind: 'key', key: 'Enter' },
    ]
    const params = parameters('interactive', [cwd, readlinkSync('/proc/self/ns/net'), arg], { actions, expect: `PASSED:${text}` })
    const { result, approvals } = control(params)
    const state = await result
    const checked = output(state)
    expect(checked).toMatchObject({ overallStatus: 'success', status: 'passed', playbackStatus: 'exited', target: { kind: 'exited', exitCode: 0 }, cleanup })
    const capture = (checked.captures as { capturedOutput: string }[])[0]!.capturedOutput
    expect(capture).toContain(`ARGV:${arg}`)
    const socket = privateSocket.exec(capture)?.[0]
    expect(socket).toBeDefined()
    expect(existsSync(socket!)).toBe(false)
    expect(existsSync(join(socket!, '..'))).toBe(false)
    expect(approvals).toEqual([{ executable, cwd, args: (params.argv as string[]).slice(1), actions, timeoutMs: 3_000 }])
    expect(state.sessionState?.fileContext.agentTemplates?.['tmux-cli']?.toolNames).toEqual([])
    expect(state.actionOutcomes?.find((action) => action.toolName === tmuxPlaybackToolName)?.outcome).toBe('succeeded')
  }, 10_000)

  test('an ordinary joined SDK child uses the same private lane', async () => {
    const params = parameters('screen', [], { expect: 'OTHER' })
    const { result, approvals } = control(params, { sdk: { agentDefinitions: [tmuxCli] }, run: { agent: nestedAgent } })
    expect(JSON.stringify(output(await result))).toContain('"status":"passed"')
    expect(approvals).toHaveLength(1)
  }, 10_000)

  test.each([
    ['empty', 'empty_capture', { kind: 'exited', exitCode: 0 }],
    ['screen', 'assertion_failed', { kind: 'exited', exitCode: 0 }],
    ['exit7', 'target_failed', { kind: 'exited', exitCode: 7 }],
    ['signal', 'target_failed', { kind: 'signalled', signal: 15 }],
  ] as const)('does not pass a target in mode %s', async (mode, status, target) => {
    const { result } = control(parameters(mode))
    const state = await result
    expect(output(state)).toMatchObject({ overallStatus: 'failure', status, playbackStatus: 'exited', target, cleanup })
    expect(state.actionOutcomes?.find((action) => action.toolName === tmuxPlaybackToolName)?.outcome).toBe('failed')
  }, 10_000)

  test('does not expose or pass a capture over the byte limit', async () => {
    const { result } = control(parameters('large-screen'))
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status: 'output_limit', captures: [], cleanup })
  }, 10_000)

  test.each([
    ['idle_timeout', { actions: [{ kind: 'waitIdle', stableMs: 75, timeoutMs: 250 }] }],
    ['expect_timeout', { actions: [{ kind: 'waitFor', text: 'NOT PRINTED', timeoutMs: 250 }] }],
    ['timed_out', { timeoutMs: 500 }],
  ] as const)('terminates a silent real pane with %s', async (status, overrides) => {
    const { result } = control(parameters('wait', [], overrides))
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status, playbackStatus: status, captures: [], cleanup })
  }, 10_000)

  test('failed real carrier setup never starts the target or claims a missing capture', async () => {
    const { result } = control(parameters('exit7'), { openSession: (target) =>
      // Inject the wrong owned descriptor, not a different command. The
      // actual namespace carrier cannot chdir into the resulting file mount.
      openLinuxTmuxSession({ ...target, directoryFd: target.executableFd }) })
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status: 'setup_failed',
      target: { kind: 'unknown' }, captures: [], cleanup })
  }, 10_000)

  test('zero exit and a matching screen cannot pass if owned scratch is retained', async () => {
    const { result } = control(parameters('cleanup-fault'))
    const state = await result
    const report = output(state)
    const capture = (report.captures as { capturedOutput: string }[])[0]?.capturedOutput ?? ''
    const socket = privateSocket.exec(capture)?.[0]
    try {
      expect(socket).toBeDefined()
      expect(existsSync(socket!)).toBe(false)
      expect(existsSync(join(dirname(socket!), 'owned-leftover'))).toBe(true)
      expect(report).toMatchObject({ overallStatus: 'failure', status: 'cleanup_failed', target: { kind: 'exited', exitCode: 0 },
        cleanup: { kind: 'failed', serverExited: true, socketReleased: true, scratchReleased: false } })
      expect(state.actionOutcomes?.find((action) => action.toolName === tmuxPlaybackToolName)?.outcome).toBe('failed')
    } finally {
      if (socket) {
        rmSync(join(dirname(socket), 'owned-leftover'), { force: true })
        // Remove only the inert fixture's private directory.
        rmSync(dirname(socket), { recursive: true })
      }
    }
  }, 10_000)

  test('namespace init exit loses the session, not a successful target exit', async () => {
    const { result } = control(parameters('server-lost', [readlinkSync('/proc/self/ns/pid')]))
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status: 'session_lost', captures: [], cleanup })
  }, 10_000)

  test('SDK cancellation joins a real pane descendant in a separate POSIX session', async () => {
    const signals: string[] = []
    const ready = Promise.withResolvers<string>()
    const address = join(cwd, 'beacon.sock') // this owned path is the single local IPC fixture
    const server = createServer((peer) => {
      let data = ''
      peer.on('data', (chunk) => { data += chunk.toString('utf8') })
      peer.on('end', () => { signals.push(data); if (data.startsWith('READY:')) ready.resolve(data) })
    })
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(address, resolve))
    const stop = new AbortController()
    const { result } = control(parameters('fork', [address], { timeoutMs: 2_000 }), { run: { signal: stop.signal } })
    try {
      const started = await Promise.race([ready.promise, result.then((state) => JSON.stringify(state.output))])
      expect(started).toMatch(/^READY:/)
      const socket = privateSocket.exec(started)?.[0]
      expect(socket).toBeDefined()
      expect(existsSync(socket!)).toBe(true)
      stop.abort()
      expect((await result).runOutcome?.termination).toBe('cancelled')
      expect(existsSync(socket!)).toBe(false)
      expect(existsSync(join(socket!, '..'))).toBe(false)
      await sleep(1_050)
      expect(signals).toEqual([started])
    } finally {
      stop.abort()
      await result
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }, 10_000)

  test('allow-all policy does not grant the exact playback', async () => {
    const { result, approvals } = control(parameters('screen', [], { expect: 'OTHER' }), { grant: false, sdk: { approvalMode: 'allow-all' } })
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status: 'refused', cleanup: { kind: 'not-needed' } })
    expect(approvals).toHaveLength(1)
  })

  test('no local opt-in means no stock host, including after JSON continuation', async () => {
    const params = parameters('screen', [], { expect: 'OTHER' })
    const active = control(params)
    const previousRun = JSON.parse(JSON.stringify(await active.result)) as RunState
    expect(output(previousRun).status).toBe('passed')
    const { result, approvals } = control(params, { enabled: false, run: { previousRun } })
    expect(output(await result)).toMatchObject({ overallStatus: 'failure', status: 'unconfirmed' })
    expect(approvals).toHaveLength(0)
    expect(active.approvals).toHaveLength(1)
  }, 10_000)

  test.each([
    ['PLAN', { run: { runAuthority: 'plan', agent: { ...tmuxCli, programmaticConfig: { planOnly: true } } } }],
    ['read-only host', { sdk: { executionProfile: { policy: 'read-only', preferredBackend: 'portable-ts', required: ['exact-env'], allowBackendFallback: false } } }],
    ['read-only ancestor', { sdk: { agentDefinitions: [tmuxCli] }, run: { agent: { ...nestedAgent, terminalPermissionProfile: 'read-only' } } }],
    ['strict read lineage', { run: { agent: { ...tmuxCli, programmaticConfig: { strictProjectReads: true } } } }],
    ['scoped template', { run: { agent: { ...tmuxCli, filesystemScope: { read: ['target.py'], write: [] } } } }],
    ['virtual files', { sdk: { projectFiles: {} } }],
    ['model surface', { run: { agent: { ...tmuxCli, toolNames: [tmuxPlaybackToolName] } } }],
    ['different role', { run: { agent: { ...tmuxCli, id: 'not-tmux' } } }],
  ] as const)('never asks for approval under %s', async (_name, options) => {
    const { result, approvals } = control(parameters('screen', [], { expect: 'OTHER' }), options as Parameters<typeof control>[1])
    const value = output(await result)
    expect(JSON.stringify(value)).not.toContain('"status":"passed"')
    expect(approvals).toEqual([])
  })
})
