import { preflightDiagnosticDelta } from '../services/diagnostic-delta'
import { mkdtempSync, promises as fs, realpathSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

import { afterEach, describe, expect, test } from 'bun:test'

import { __getFilesystemSlotsInUseForTest } from '../tools/concurrency'
import {
  __getDotnetWalkCountForTest,
  __getManifestSnapshotCountForTest,
  __getManifestSnapshotPhaseEventsForTest,
  __getSnapshotMaxProbesInFlightForTest,
  __resetManifestSnapshotPhaseEventsForTest,
  __resetSnapshotMaxProbesInFlightForTest,
  clearFileChangeHooksCache,
  DIAGNOSTIC_PREFLIGHT_FLAG,
  inferFileChangeHooks,
  inferFileChangeHooksAsync,
  inferFileChangeHooksFromFileSystem,
  runFileChangeHooks,
  selectMatchingHooks,
  type FileChangeHook,
} from '../tools/file-change-hooks'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { mergeFileChangeHooks, providerConfigFileSchema } from '../provider-config'
import {
  createControlledExecutionClock,
  createExecutionProcessRecorder,
  createTerminalExecutionFixture,
  executionDeadlineMs,
} from './fixtures/b19-terminal-execution'
import { runFileChangeHooksParams } from '@codebuff/common/tools/params/tool/run-file-change-hooks'
import { createRustDiagnosticProject, rustCompilerOutput } from './fixtures/rust-diagnostic-project'
import type { CodebuffToolOutput } from '@codebuff/common/tools/list'
import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'

// The width the hook snapshot caps every filesystem fan-out at, and how many
// independent phases (manifest probes, dotnet-walk listings, dotnet-walk stats)
// can be in flight at the same time by design.
const SNAPSHOT_FAN_OUT_WIDTH = 8
const SNAPSHOT_PHASE_COUNT = 2

// Mirrors MAX_PROJECT_SCAN_ENTRIES in file-change-hooks.ts: the shared entry
// budget both dotnet walks charge. The bound in the walk test is expressed
// against it, so a test that kept its own shrinking numbers would stop pinning
// the real budget.
const MAX_PROJECT_SCAN_ENTRIES = 2_000
// A level wider than the budget left after charging the root, which is the only
// shape where trimming the listing batch changes how many readdirs the walk
// issues. 1,200 root directories leave 800 of the 2,000 entries for the level
// below, so a correct walk lists 801 directories instead of 1,201.
const SYNTHETIC_PACKAGE_COUNT = 1_200
const SYNTHETIC_ENTRIES_PER_PACKAGE = 2

const executionHosts: ReturnType<typeof createTerminalExecutionFixture>[] = []
afterEach(() => { for (const host of executionHosts.splice(0)) host.dispose() })
function runCapturedHooks(params: Parameters<typeof runFileChangeHooks>[0]) {
  const host = createTerminalExecutionFixture({ projectRoot: params.cwd, signal: params.signal })
  executionHosts.push(host)
  return runFileChangeHooks({
    ...params,
    executionContext: params.executionContext ?? host.context,
    // These inference fixtures explicitly opt in; the product has no implicit inference.
    capturedConfiguration: params.capturedConfiguration ?? { autoFileChangeHooks: true, fileChangeHooks: [] },
    terminalShell: { executable: '/bin/bash', args: ['-c'] },
    getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
  })
}

function withTempDir(run: (dir: string) => void): void {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'openbuff-hooks-')))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function withTempDirAsync(
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'openbuff-hooks-')))
  // Inference is explicitly enabled by the captured fixture view below.
  try {
    await run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    // The per-cwd inference cache is module scope, so a temp dir reused by a
    // later test must never inherit this one's snapshot.
    clearFileChangeHooksCache()
  }
}

function fakeRunner(
  exitByCommand: Record<
    string,
    { exitCode: number; stdout?: string; stderr?: string }
  >,
) {
  const calls: string[] = []
  const paramsList: Array<Record<string, unknown>> = []
  const run = (async (params: Record<string, unknown>) => {
    calls.push(params.command as string)
    paramsList.push(params)
    const r = exitByCommand[params.command as string] ?? { exitCode: 0 }
    return [
      {
        type: 'json' as const,
        value: {
          exitCode: r.exitCode,
          stdout: r.stdout ?? '',
          stderr: r.stderr ?? '',
        },
      },
    ] as CodebuffToolOutput<'run_terminal_command'>
  }) as any
  return { run, calls, paramsList }
}

function gatedRunner(commands: readonly string[]) {
  const gates = new Map(commands.map(command => [command, {
    entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(),
  }]))
  const started: string[] = []
  const running = new Set<string>()
  let maxRunning = 0
  const run: NonNullable<Parameters<typeof runFileChangeHooks>[0]['runCommand']> = async ({ command }) => {
    const gate = gates.get(command)
    if (!gate) throw new Error(`Unexpected hook: ${command}`)
    started.push(command)
    running.add(command)
    maxRunning = Math.max(maxRunning, running.size)
    gate.entered.resolve()
    await gate.release.promise
    running.delete(command)
    return [{ type: 'json', value: { command, exitCode: 0 } }]
  }
  return {
    run, started,
    get maxRunning() { return maxRunning },
    entered: (command: string) => gates.get(command)!.entered.promise,
    release: (command: string) => gates.get(command)!.release.resolve(),
    releaseAll() { for (const gate of gates.values()) gate.release.resolve() },
  }
}

const hooks: FileChangeHook[] = [
  { name: 'typecheck', command: 'tsc --noEmit' },
  { name: 'test-ts', command: 'bun test', filePattern: '**/*.ts' },
  { name: 'test-py', command: 'pytest', filePattern: '**/*.py' },
]

describe('B19 captured hook execution', () => {
  function host(options: Parameters<typeof createTerminalExecutionFixture>[0]) {
    const result = createTerminalExecutionFixture(options)
    executionHosts.push(result)
    return result
  }

  function blockManifestRead() {
    const base = createNodeFileSystem()
    let entered!: () => void
    let release!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let held = false
    const readFile = (async (...args: Parameters<CodebuffFileSystem['readFile']>) => {
      const file = args[0]
      if (!held && typeof file === 'string' && path.basename(file) === 'package.json') {
        held = true
        entered()
        await gate
      }
      return base.readFile(...args)
    }) as CodebuffFileSystem['readFile']
    const fileSystem = Object.assign(Object.create(base), { readFile }) as CodebuffFileSystem
    return { fileSystem, waiting, release }
  }

  test.each([undefined, false])('inference requires explicit true, rather than %s', async autoFileChangeHooks => {
    let probes = 0
    const fileSystem = Object.assign(Object.create(createNodeFileSystem()), {
      async stat() { probes++; throw new Error('Unexpected inference') },
    }) as CodebuffFileSystem
    const captured = host({ projectRoot: '/repo' })
    const output = await runFileChangeHooks({
      cwd: '/repo', files: ['src/a.ts'], executionContext: captured.context,
      capturedConfiguration: { autoFileChangeHooks, fileChangeHooks: [] }, fileSystem,
    })
    expect(jsonValue(output)?.[0].validationStatus).toBe('no_hooks_configured')
    expect(probes).toBe(0)
    expect(captured.policyInputs).toHaveLength(0)
  })

  test('bounds active hooks across calls and returns each batch in selection order', async () => {
    const runner = gatedRunner(['a', 'b', 'c', 'd', 'e', 'f'])
    const run = (cwd: string, commands: string[]) => runFileChangeHooks({
      cwd, files: ['a.ts'], executionContext: host({ projectRoot: cwd }).context,
      hooks: commands.map(command => ({ command })), runCommand: runner.run,
    })
    const first = run('/repo', ['a', 'b', 'c'])
    const second = run('/other', ['d', 'e', 'f'])
    try {
      await runner.entered('d')
      expect(runner.started).toEqual(['a', 'b', 'c', 'd'])
      runner.release('c')
      runner.release('d')
      await runner.entered('f')
      expect(runner.started).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
      expect(runner.maxRunning).toBe(4)
    } finally {
      runner.releaseAll()
      const [one, two] = await Promise.all([first, second])
      expect(one[0].value).toMatchObject([{ hookName: 'a' }, { hookName: 'b' }, { hookName: 'c' }])
      expect(two[0].value).toMatchObject([{ hookName: 'd' }, { hookName: 'e' }, { hookName: 'f' }])
    }
  })

  test('keeps FIFO through overlapping output sets without blocking disjoint outputs', async () => {
    const runner = gatedRunner(['a', 'b', 'c', 'd', 'e'])
    const start = (cwd: string, hooks: FileChangeHook[]) => runFileChangeHooks({
      cwd, files: ['a.ts'], executionContext: host({ projectRoot: cwd }).context, hooks, runCommand: runner.run,
    })
    const first = start('/repo', [{ command: 'a', sharedOutputs: ['build/cache/'] }])
    const next = start('/repo', [
      { command: 'b', sharedOutputs: ['./build//cache/index', 'coverage'] },
      { command: 'c', sharedOutputs: ['coverage/report'] },
      { command: 'd', sharedOutputs: ['build/cache-other'] },
    ])
    const separate = start('/other', [{ command: 'e', sharedOutputs: ['build/cache'] }])
    try {
      await runner.entered('e')
      expect(runner.started).toEqual(['a', 'd', 'e'])
      runner.release('a')
      await runner.entered('b')
      expect(runner.started).toEqual(['a', 'd', 'e', 'b'])
      runner.release('b')
      await runner.entered('c')
      expect(runner.started).toEqual(['a', 'd', 'e', 'b', 'c'])
    } finally {
      runner.releaseAll()
      await Promise.all([first, next, separate])
    }
  })

  test('checkout path aliases share output reservations', async () => {
    await withTempDirAsync(async root => {
      const cwd = path.join(root, 'checkout')
      const alias = path.join(root, 'alias')
      mkdirSync(cwd)
      symlinkSync(cwd, alias, 'junction')
      const runner = gatedRunner(['holder', 'follower', 'independent'])
      const start = (root: string, hooks: FileChangeHook[]) => runFileChangeHooks({
        cwd: root, files: ['a.ts'], executionContext: host({ projectRoot: root }).context, hooks, runCommand: runner.run,
      })
      const holder = start(cwd, [{ command: 'holder', sharedOutputs: ['dist'] }])
      const next = start(alias, [
        { command: 'follower', sharedOutputs: ['dist/output.json'] },
        { command: 'independent', sharedOutputs: ['other'] },
      ])
      try {
        await runner.entered('independent')
        expect(runner.started).toEqual(['holder', 'independent'])
        runner.release('holder')
        await runner.entered('follower')
      } finally {
        runner.releaseAll()
        await Promise.all([holder, next])
      }
    })
  })

  test.each(['before start', 'after start'])('queued hook cancellation joins only started work (%s)', async when => {
    const runner = gatedRunner(['holder', 'cancelled', 'follower', 'eligible'])
    const caller = new AbortController()
    const reason = new Error('queued hook cancelled')
    const start = (command: string, sharedOutputs: readonly string[], signal?: AbortSignal) => runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: host({ projectRoot: '/repo' }).context,
      hooks: [{ command, sharedOutputs }], runCommand: runner.run, signal,
    })
    const holder = start('holder', ['out'])
    let settled = false
    const cancelled = start('cancelled', ['out', 'secondary'], caller.signal)
      .then(() => undefined, error => error as unknown).finally(() => { settled = true })
    const follower = start('follower', ['out'])
    const eligible = start('eligible', ['secondary'])
    try {
      await runner.entered('holder')
      expect(runner.started).toEqual(['holder'])
      if (when === 'after start') {
        runner.release('holder')
        await runner.entered('cancelled')
        expect(runner.started).toEqual(['holder', 'cancelled'])
      }
      caller.abort(reason)
      await Promise.resolve()
      if (when === 'after start') {
        expect(settled).toBe(false)
        expect(runner.started).toEqual(['holder', 'cancelled'])
        runner.release('cancelled')
        expect(await cancelled).toBe(reason)
        expect(runner.started).toEqual(['holder', 'cancelled', 'follower', 'eligible'])
      } else {
        expect(await cancelled).toBe(reason)
        expect(runner.started).toEqual(['holder', 'eligible'])
        runner.release('holder')
        await runner.entered('follower')
        expect(runner.started).toEqual(['holder', 'eligible', 'follower'])
      }
    } finally {
      runner.releaseAll()
      await Promise.all([holder, cancelled, follower, eligible])
    }
  })

  test('a queued hook expires under its original local cap without taking a slot', async () => {
    const runner = gatedRunner(['holder', 'expires', 'eligible'])
    const manual = createControlledExecutionClock()
    const start = (hook: FileChangeHook) => runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: host({ projectRoot: '/repo', ...manual }).context,
      hooks: [hook], runCommand: runner.run,
    })
    const holder = start({ command: 'holder', sharedOutputs: ['out'] })
    const expires = start({ command: 'expires', sharedOutputs: ['out', 'secondary'], timeoutSeconds: 1 })
    const eligible = start({ command: 'eligible', sharedOutputs: ['secondary'] })
    try {
      await runner.entered('holder')
      expect(runner.started).toEqual(['holder'])
      manual.advance(1_000)
      expect((await expires)[0].value).toMatchObject([{
        hookName: 'expires', executionStatus: { version: 1, kind: 'timed-out' },
        executionRefusal: { reason: 'deadline-exhausted' },
      }])
      expect(runner.started).toEqual(['holder', 'eligible'])
    } finally {
      runner.releaseAll()
      await Promise.all([holder, expires, eligible])
    }
  })

  test('dispatching a queued hook before expiry does not renew its deadline', async () => {
    const runner = gatedRunner(['holder'])
    const manual = createControlledExecutionClock()
    const recorder = createExecutionProcessRecorder()
    const first = runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: host({ projectRoot: '/repo', ...manual }).context,
      hooks: [{ command: 'holder', sharedOutputs: ['out'] }], runCommand: runner.run,
    })
    const captured = host({ projectRoot: '/repo', ...manual, spawn: recorder.spawn })
    const pending = runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: captured.context,
      hooks: [{ command: 'printf queued', sharedOutputs: ['out'], timeoutSeconds: 10 }],
      terminalShell: { executable: '/bin/bash', args: ['-c'] },
    })
    try {
      await runner.entered('holder')
      expect(captured.policyInputs).toHaveLength(0)
      manual.advance(2_500)
    } finally {
      runner.releaseAll()
      await first
    }
    expect((await pending)[0].value).toMatchObject([{ hookName: 'printf queued', exitCode: 0 }])
    const admission = captured.policyInputs.find(input => input.facts.branchId === 'hook.configured.project')
    expect(admission && executionDeadlineMs(admission.facts.deadlines.resourceLifetime)).toBe(10_100)
  })

  test('bounded pending reservations refuse excess work without running it', async () => {
    const waiting = Array.from({ length: 64 }, (_, index) => `waiting-${index}`)
    const runner = gatedRunner(['holder', ...waiting, 'overflow', 'spare', 'recovered'])
    const manual = createControlledExecutionClock()
    const caller = new AbortController()
    const reason = new Error('release pending reservations')
    const start = (commands: string[], signal?: AbortSignal) => runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: host({ projectRoot: '/repo', ...manual }).context,
      hooks: commands.map(command => ({ command, sharedOutputs: [command === 'spare' ? 'other' : 'same-output'], timeoutSeconds: command === 'overflow' ? 1 : undefined })),
      runCommand: runner.run, signal,
    })
    const holder = start(['holder'])
    await runner.entered('holder')
    const queued = start(waiting, caller.signal).catch(error => error as unknown)
    const overflow = start(['overflow'])
    try {
      // A regression that queues overflow instead of refusing it will settle
      // with deadline-exhausted, not wait for the test runner's wall timer.
      manual.advance(1_000)
      expect(await overflow).toMatchObject([{ value: [{ hookName: 'overflow', executionRefusal: { reason: 'unavailable' } }] }])
      runner.release('spare')
      expect((await start(['spare']))[0].value).toMatchObject([{ hookName: 'spare', exitCode: 0 }])
      expect(runner.started).toEqual(['holder', 'spare'])
      caller.abort(reason)
      expect(await queued).toBe(reason)
      const recovered = start(['recovered'])
      runner.release('holder')
      await runner.entered('recovered')
      runner.release('recovered')
      expect((await recovered)[0].value).toMatchObject([{ hookName: 'recovered', exitCode: 0 }])
    } finally {
      caller.abort(reason)
      runner.releaseAll()
      await Promise.all([holder, queued, overflow])
    }
  })

  test('an active hook sees its original local deadline and holds its output until cleanup', async () => {
    const manual = createControlledExecutionClock()
    const caller = new AbortController()
    const entered = Promise.withResolvers<void>()
    const cleanup = Promise.withResolvers<void>()
    const captured = host({ projectRoot: '/repo', ...manual })
    let runnerSignal: AbortSignal | undefined
    const pending = runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: captured.context, signal: caller.signal,
      hooks: [{ command: 'expires', timeoutSeconds: 1, sharedOutputs: ['out'] }],
      runCommand: async ({ signal }) => {
        runnerSignal = signal
        entered.resolve()
        await cleanup.promise
        return [{ type: 'json', value: { command: 'expires', exitCode: 0 } }]
      },
    })
    await entered.promise
    const runner = gatedRunner(['follower'])
    const following = runFileChangeHooks({
      cwd: '/repo', files: ['a.ts'], executionContext: host({ projectRoot: '/repo', ...manual }).context,
      hooks: [{ command: 'follower', sharedOutputs: ['out'] }], runCommand: runner.run,
    })
    try {
      manual.advance(1_000)
      expect(runnerSignal?.aborted).toBe(true)
      expect(caller.signal.aborted).toBe(false)
      expect(runner.started).toEqual([])
      cleanup.resolve()
      expect((await pending)[0].value).toMatchObject([{
        hookName: 'expires', executionStatus: { kind: 'timed-out' }, executionRefusal: { reason: 'deadline-exhausted' },
      }])
      await runner.entered('follower')
    } finally {
      cleanup.resolve()
      runner.releaseAll()
      await Promise.all([pending, following])
    }
  })

  test('a malformed injected declaration refuses the hook before it can execute', async () => {
    const { run, calls } = fakeRunner({})
    const result = await runCapturedHooks({
      cwd: '/repo', files: ['a.ts'], hooks: [{ command: 'check', sharedOutputs: ['../out'] }], runCommand: run,
    })
    expect(result[0].value).toMatchObject([{ hookName: 'check', executionRefusal: { reason: 'invalid-context' } }])
    expect(calls).toEqual([])
  })

  test('shared output declarations are literal project paths preserved by configuration parsing', () => {
    const parse = (sharedOutputs: unknown) => providerConfigFileSchema.safeParse({
      fileChangeHooks: [{ command: 'check', sharedOutputs }],
    })
    const parsed = parse(['build/cache', './out/report 1'])
    expect(parsed.success && parsed.data.fileChangeHooks[0].sharedOutputs).toEqual(['build/cache', './out/report 1'])
    for (const invalid of [['../out'], ['/tmp/out'], ['C:out'], ['build/**'], [''], 'out']) {
      expect(parse(invalid).success).toBe(false)
    }
  })

  test('missing captured configuration is unavailable and creates no launch', async () => {
    const captured = host({ projectRoot: '/repo' })
    const output = await runFileChangeHooks({ cwd: '/repo', files: ['src/a.ts'], executionContext: captured.context })
    expect(jsonValue(output)?.[0]).toMatchObject({
      validationStatus: 'hooks_unavailable', executionRefusal: { reason: 'unavailable' },
    })
    expect(captured.policyInputs).toHaveLength(0)
  })

  test('independent pre-aborted caller does not run hooks', async () => {
    const captured = host({ projectRoot: '/repo' })
    const caller = new AbortController()
    const reason = new Error('caller cancelled')
    caller.abort(reason)
    const { run, calls } = fakeRunner({})
    await expect(runFileChangeHooks({
      cwd: '/repo', files: ['src/a.ts'], hooks: [{ command: 'check' }],
      executionContext: captured.context, signal: caller.signal, runCommand: run,
    })).rejects.toBe(reason)
    expect(calls).toEqual([])
    expect(captured.context.signal?.aborted).toBe(false)
  })

  test('independent caller cancellation during inference stops hook execution', async () => {
    await withTempDirAsync(async cwd => {
      writeFileSync(path.join(cwd, 'package.json'), '{}')
      const captured = host({ projectRoot: cwd })
      const caller = new AbortController()
      const reason = new Error('caller cancelled inference')
      const blocked = blockManifestRead()
      const { run, calls } = fakeRunner({})
      const pending = runFileChangeHooks({
        cwd, files: ['src/a.ts'], executionContext: captured.context, signal: caller.signal,
        capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [{ command: 'check' }] },
        fileSystem: blocked.fileSystem, runCommand: run,
      })
      await blocked.waiting
      caller.abort(reason)
      blocked.release()
      await expect(pending).rejects.toBe(reason)
      expect(calls).toEqual([])
      expect(captured.context.signal?.aborted).toBe(false)
    })
  })

  test('forwards independent cancellation and waits for the hook to settle', async () => {
    const captured = host({ projectRoot: '/repo' })
    const caller = new AbortController()
    const reason = new Error('caller cancelled hook')
    let entered!: () => void
    let release!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let observedSignal: AbortSignal | undefined
    const run = (async (params: { signal?: AbortSignal }) => {
      observedSignal = params.signal
      entered()
      await gate
      return [{ type: 'json', value: { exitCode: 0, stdout: '', stderr: '' } }]
    }) as any
    let settled = false
    const pending = runFileChangeHooks({
      cwd: '/repo', files: ['src/a.ts'], hooks: [{ command: 'check' }],
      executionContext: captured.context, signal: caller.signal, runCommand: run,
    }).finally(() => { settled = true })
    await waiting
    caller.abort(reason)
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await expect(pending).rejects.toBe(reason)
    expect(observedSignal?.aborted).toBe(true)
    expect(observedSignal?.reason).toBe(reason)
    expect(captured.context.signal?.aborted).toBe(false)
  })

  test('forwards independent cancellation to diagnostic preflight and waits for settlement', async () => {
    const captured = host({ projectRoot: '/repo' })
    const caller = new AbortController()
    const reason = new Error('caller cancelled diagnostic')
    let entered!: () => void
    let release!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    let observedSignal: AbortSignal | undefined
    let observedContext: unknown
    const { run } = fakeRunner({})
    let settled = false
    const pending = runFileChangeHooks({
      cwd: '/repo', files: ['src/a.ts'], hooks: [{ command: 'check' }],
      executionContext: captured.context, signal: caller.signal, runCommand: run,
      diagnosticPreflightEnabled: true,
      diagnosticDelta: async params => {
        observedSignal = params.signal
        observedContext = params.executionContext
        entered()
        await gate
        return { rejected: false, diagnosticStatus: 'unknown' }
      },
    }).finally(() => { settled = true })
    await waiting
    caller.abort(reason)
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await expect(pending).rejects.toBe(reason)
    expect(observedSignal?.aborted).toBe(true)
    expect(observedSignal?.reason).toBe(reason)
    expect(observedContext).toBe(captured.context)
    expect(captured.context.signal?.aborted).toBe(false)
  })

  test('independent cancellation stops and joins the actual terminal hook adapter', async () => {
    await withTempDirAsync(async cwd => {
      const caller = new AbortController()
      const reason = new Error('caller cancelled terminal hook')
      const other = createExecutionProcessRecorder()
      const running = createExecutionProcessRecorder({ autoClose: false, closeOnKill: false })
      let dispatched!: () => void
      let stopped!: () => void
      const waiting = new Promise<void>(resolve => { dispatched = resolve })
      const stopping = new Promise<void>(resolve => { stopped = resolve })
      const spawn: typeof running.spawn = (executable, argv, options) => {
        if (executable !== '/bin/bash') return other.spawn(executable, argv, options)
        const child = running.spawn(executable, argv, options)
        const kill = child.kill.bind(child)
        child.kill = ((signal?: NodeJS.Signals | number) => {
          const result = kill(signal)
          stopped()
          return result
        }) as typeof child.kill
        dispatched()
        return child
      }
      const captured = host({ projectRoot: cwd, spawn })
      let settled = false
      const pending = runFileChangeHooks({
        cwd, files: ['src/a.ts'], hooks: [{ command: 'printf hook' }],
        executionContext: captured.context, signal: caller.signal,
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
      }).finally(() => { settled = true })
      await waiting
      caller.abort(reason)
      await stopping
      expect(settled).toBe(false)
      expect(captured.context.signal?.aborted).toBe(false)
      running.calls[0].finish(0, 'SIGTERM')
      await expect(pending).rejects.toBe(reason)
      expect(running.calls[0].signals).toContain('SIGTERM')
    })
  })

  for (const [configured, perFile] of [[true, false], [true, true], [false, false], [false, true]] as const) {
    const branchId = `hook.${configured ? 'configured' : 'inferred-opt-in'}.${perFile ? 'per-file' : 'project'}`
    test(`${branchId} reaches one mediated hook launch`, async () => {
      await withTempDirAsync(async cwd => {
        if (!configured) {
          writeFileSync(path.join(cwd, perFile ? 'composer.json' : 'package.json'), JSON.stringify(
            perFile ? {} : { devDependencies: { typescript: '^5.0.0' } },
          ))
        }
        const recorder = createExecutionProcessRecorder({ reply: executable => ({ stdout: executable === '/bin/bash' ? 'hook-sentinel' : '' }) })
        const captured = host({ projectRoot: cwd, spawn: recorder.spawn })
        const output = await runFileChangeHooks({
          cwd, files: [perFile && !configured ? 'src/a.php' : 'src/a.ts'],
          executionContext: captured.context,
          capturedConfiguration: {
            autoFileChangeHooks: !configured,
            fileChangeHooks: configured ? [{ command: 'printf hook', filePattern: '**/*.ts', runPerFile: perFile }] : [],
          },
          terminalShell: { executable: '/bin/bash', args: ['-c'] },
          getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
        })
        expect(jsonValue(output)).toHaveLength(1)
        expect(jsonValue(output)?.[0]).toMatchObject({ exitCode: 0, stdout: 'hook-sentinel' })
        const admittedHooks = captured.policyInputs.filter(input => input.facts.family === 'configured-hook')
        expect(admittedHooks).toHaveLength(1)
        expect(admittedHooks[0].facts.branchId).toBe(branchId)
        const actual = recorder.calls.filter(call => call.executable === '/bin/bash')
        expect(actual).toHaveLength(1)
        expect(actual[0].argv).toEqual(admittedHooks[0].target.argv)
        expect(actual[0].options).toMatchObject({ cwd, shell: false })
        expect(captured.events.filter(event => event.phase === 'spawn-observed' && event.facts.branchId === branchId)).toHaveLength(1)
      })
    })
  }

  test.each([
    [undefined, undefined, null],
    [-1, undefined, null],
    [10, undefined, 10_000],
    [-1, 20_000, 20_000],
    [300, 20_000, 20_000],
  ] as const)('hook local %s and parent %s preserve the effective cap %s', async (timeoutSeconds, parentMs, expectedMs) => {
    await withTempDirAsync(async cwd => {
      const manual = createControlledExecutionClock()
      const recorder = createExecutionProcessRecorder()
      const captured = host({
        ...manual, projectRoot: cwd, spawn: recorder.spawn,
        actionLimit: parentMs === undefined ? { kind: 'unbounded' } : { kind: 'finite', durationMs: parentMs },
      })
      const output = await runFileChangeHooks({
        cwd, files: ['README.md'], executionContext: captured.context,
        capturedConfiguration: { autoFileChangeHooks: false, fileChangeHooks: [{ command: 'printf hook', timeoutSeconds }] },
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
      })
      expect(jsonValue(output)?.[0].exitCode).toBe(0)
      const admitted = captured.policyInputs.find(input => input.facts.branchId === 'hook.configured.project')!
      expect(admitted).toBeDefined()
      const expiry = executionDeadlineMs(admitted.facts.deadlines.resourceLifetime)
      expect(expiry === null ? null : expiry - manual.clock.nowMs()).toBe(expectedMs)
    })
  })

  test('hook configuration, files, env and shell are copied before inference waits', async () => {
    await withTempDirAsync(async cwd => {
      writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ devDependencies: { typescript: '^5.0.0' } }))
      const blocked = blockManifestRead()
      const captured = host({ projectRoot: cwd })
      const configuredHook: FileChangeHook = { command: 'printf original', filePattern: '**/*.ts', timeoutSeconds: 10 }
      const capturedConfiguration = { autoFileChangeHooks: true, fileChangeHooks: [configuredHook] }
      const files = ['src/a.ts']
      const env = { PROJECT_VALUE: 'before-inference' }
      const terminalShell = { executable: '/bin/bash', args: ['-c'] }
      const runner = fakeRunner({})
      const pending = runFileChangeHooks({
        cwd, files, env, terminalShell, capturedConfiguration,
        executionContext: captured.context, fileSystem: blocked.fileSystem, runCommand: runner.run,
      })
      await blocked.waiting
      configuredHook.command = 'printf late'
      configuredHook.filePattern = '**/*.py'
      configuredHook.timeoutSeconds = -1
      capturedConfiguration.autoFileChangeHooks = false
      capturedConfiguration.fileChangeHooks.length = 0
      files[0] = 'src/late.py'
      env.PROJECT_VALUE = 'after-inference'
      terminalShell.executable = '/missing-shell'
      terminalShell.args[0] = '--late'
      blocked.release()
      await pending
      expect(runner.calls).toContain('printf original')
      expect(runner.calls).not.toContain('printf late')
      const actual = runner.paramsList.find(input => input.command === 'printf original')!
      expect(actual.timeout_seconds).toBe(10)
      expect(actual.env).toEqual({ PROJECT_VALUE: 'before-inference' })
      expect(actual.terminalShell).toEqual({ executable: '/bin/bash', args: ['-c'] })
      expect(actual.executionBranchId).toBe('hook.configured.project')
    })
  })

  test('configured local cap starts before inference and cannot refresh on retry', async () => {
    await withTempDirAsync(async cwd => {
      writeFileSync(path.join(cwd, 'package.json'), '{}')
      const manual = createControlledExecutionClock()
      const blocked = blockManifestRead()
      const recorder = createExecutionProcessRecorder()
      const captured = host({ ...manual, projectRoot: cwd, spawn: recorder.spawn })
      const input: Parameters<typeof runFileChangeHooks>[0] = {
        cwd, files: ['src/a.ts'], executionContext: captured.context, fileSystem: blocked.fileSystem,
        capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [{ command: 'printf hook', timeoutSeconds: 10 }] },
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
      }
      const pending = runFileChangeHooks(input)
      await blocked.waiting
      manual.advance(12_000)
      expect(captured.context.signal?.aborted).toBe(false)
      blocked.release()
      expect(jsonValue(await pending)?.[0]).toMatchObject({ executionRefusal: { reason: 'deadline-exhausted' } })
      expect(jsonValue(await runFileChangeHooks(input))?.[0]).toMatchObject({ executionRefusal: { reason: 'deadline-exhausted' } })
      expect(recorder.calls).toHaveLength(0)
    })
  })

  test.each([false, true])('child env cannot choose the diagnostic host flag %s', async enabled => {
    await withTempDirAsync(async cwd => {
      const recorder = createExecutionProcessRecorder()
      const captured = host({ projectRoot: cwd, spawn: recorder.spawn })
      let diagnosticCalls = 0
      const output = await runFileChangeHooks({
        cwd, files: ['src/a.ts'], executionContext: captured.context,
        capturedConfiguration: { fileChangeHooks: [{ command: 'printf hook' }] },
        env: { [DIAGNOSTIC_PREFLIGHT_FLAG]: enabled ? 'false' : 'true' },
        diagnosticPreflightEnabled: enabled,
        diagnosticDelta: async () => { diagnosticCalls++; return { rejected: false, diagnosticStatus: 'unknown' } },
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
      })
      expect(diagnosticCalls).toBe(enabled ? 1 : 0)
      expect(jsonValue(output)).toHaveLength(enabled ? 2 : 1)
    })
  })
})

describe('selectMatchingHooks', () => {
  test('no filePattern always runs; glob matches a changed file', () => {
    const m = selectMatchingHooks(hooks, ['src/a.ts'])
    expect(m.map((h) => h.name)).toEqual(['typecheck', 'test-ts'])
  })
  test('non-matching glob is excluded', () => {
    const m = selectMatchingHooks(hooks, ['src/a.py'])
    expect(m.map((h) => h.name)).toEqual(['typecheck', 'test-py'])
  })
  test('empty files runs only pattern-less hooks', () => {
    const m = selectMatchingHooks(hooks, [])
    expect(m.map((h) => h.name)).toEqual(['typecheck'])
  })
})

function jsonValue(
  out: CodebuffToolOutput<'run_file_change_hooks'>,
): Record<string, unknown>[] | undefined {
  const first = Array.isArray(out) ? out[0] : undefined
  return first && first.type === 'json'
    ? (first.value as Record<string, unknown>[])
    : undefined
}

describe('runFileChangeHooks', () => {
  test('reports when no hooks are configured without invoking a runner', async () => {
    const { run, calls } = fakeRunner({})
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [],
      runCommand: run,
    })

    expect(calls).toEqual([])
    expect(jsonValue(out)).toEqual([
      {
        validationStatus: 'no_hooks_configured',
        message: 'No configured file-change hooks ran.',
        changedFiles: ['src/a.ts'],
      },
    ])
  })

  test('runs matching hooks and reports per-hook exit codes', async () => {
    const { run, calls } = fakeRunner({
      'tsc --noEmit': { exitCode: 0 },
      'bun test': { exitCode: 1, stderr: 'timeout: item not found' },
    })
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks,
      runCommand: run,
    })
    expect(calls).toEqual(['tsc --noEmit', 'bun test']) // py hook not matched
    const results = jsonValue(out)
    expect(results).toBeDefined()
    expect(results).toHaveLength(2)
    expect(results![0]).toMatchObject({ hookName: 'typecheck', exitCode: 0 })
    expect(results![1]).toMatchObject({ hookName: 'test-ts', exitCode: 1,
      executionStatus: { version: 1, kind: 'exited', exitCode: 1, source: 'legacy-exit-code' },
    })
    // A consumer (the gate) can detect failure via exitCode !== 0.
    expect(results!.some((r) => r.exitCode !== 0)).toBe(true)
  })

  test('keeps versioned execution evidence through the hook output wire and fails closed on an empty result', async () => {
    const fixtures = [
      { exitCode: 0, executionStatus: { version: 1, kind: 'exited', exitCode: 0, source: 'host' } },
      { exitCode: 7, stderr: 'timeout: item not found', executionStatus: { version: 1, kind: 'exited', exitCode: 7, source: 'host' } },
      { exitCode: 0, logPersisted: false, logError: 'disk full', executionStatus: { version: 1, kind: 'log-failed' } },
      { timedOut: true, executionStatus: { version: 1, kind: 'timed-out' } },
      { permissionDenied: true, executionStatus: { version: 1, kind: 'refused' } },
      {},
      { exitCode: 0, executionStatus: { version: 9, kind: 'exited', exitCode: 0, source: 'host' } },
    ]
    const run = (async ({ command }: { command: string }) => [
      { type: 'json', value: { command, ...fixtures[Number(command.slice(-1))] } },
    ]) as Parameters<typeof runFileChangeHooks>[0]['runCommand']
    const out = await runCapturedHooks({
      files: ['src/a.ts'], cwd: '/repo',
      hooks: fixtures.map((_, i) => ({ command: `fixture-${i}` })), runCommand: run,
    })
    const parsed = runFileChangeHooksParams.outputSchema.parse(out)
    expect(parsed[0].value.map((row) => 'executionStatus' in row ? row.executionStatus?.kind : undefined)).toEqual([
      'exited', 'exited', 'log-failed', 'timed-out', 'refused', 'legacy-unclassified', 'malformed',
    ])
    expect(parsed[0].value[1]).toMatchObject({ exitCode: 7, stderr: 'timeout: item not found' })
    expect(parsed[0].value[2]).toMatchObject({ exitCode: 0, logPersisted: false, logError: 'disk full' })
    expect(parsed[0].value[5]).toHaveProperty('errorMessage')
  })

  test('reports successful matching hooks', async () => {
    const { run, calls } = fakeRunner({
      'tsc --noEmit': { exitCode: 0, stdout: 'ok' },
    })
    const out = await runCapturedHooks({
      files: ['README.md'],
      cwd: '/repo',
      hooks,
      runCommand: run,
    })

    expect(calls).toEqual(['tsc --noEmit'])
    expect(jsonValue(out)).toEqual([
      { command: 'tsc --noEmit', configuredCommandHash: expect.stringMatching(/^[a-f0-9]{64}$/), hookName: 'typecheck', exitCode: 0, stdout: 'ok', stderr: '',
        executionStatus: { version: 1, kind: 'exited', exitCode: 0, source: 'legacy-exit-code' } },
    ])
  })

  test('normalizes missing hook stdout and stderr to JSON-safe strings', async () => {
    const run = (async () => [
      {
        type: 'json' as const,
        value: { exitCode: 0, stdout: undefined, stderr: undefined },
      },
    ]) as any

    const out = await runCapturedHooks({
      files: ['README.md'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: run,
    })

    expect(jsonValue(out)).toEqual([
      { command: 'tsc --noEmit', configuredCommandHash: expect.stringMatching(/^[a-f0-9]{64}$/), hookName: 'typecheck', exitCode: 0, stdout: '', stderr: '',
        executionStatus: { version: 1, kind: 'exited', exitCode: 0, source: 'legacy-exit-code' } },
    ])
  })

  test('reports when configured hooks are skipped because none match', async () => {
    const { run, calls } = fakeRunner({})
    const out = await runCapturedHooks({
      files: ['README.md'],
      cwd: '/repo',
      hooks: [{ command: 'tsc', filePattern: '**/*.ts' }],
      runCommand: run,
    })
    expect(calls).toEqual([])
    expect(jsonValue(out)).toEqual([
      {
        validationStatus: 'hooks_skipped',
        message:
          'Configured file-change hooks were skipped because none matched the changed files.',
        configuredHookCount: 1,
        changedFiles: ['README.md'],
      },
    ])
  })

  test('runs matching hooks in parallel and preserves result order', async () => {
    const runner = gatedRunner(['tsc --noEmit', 'bun test'])
    const finishedTest = Promise.withResolvers<void>()
    const pending = runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks,
      runCommand: async input => {
        const output = await runner.run(input)
        if (input.command === 'bun test') finishedTest.resolve()
        return output
      },
    })
    try {
      // test-ts may finish while the first hook is still held at the barrier.
      await runner.entered('bun test')
      runner.release('bun test')
      await finishedTest.promise
    } finally {
      runner.releaseAll()
    }
    expect(jsonValue(await pending)).toMatchObject([
      { hookName: 'typecheck', exitCode: 0 }, { hookName: 'test-ts', exitCode: 0 },
    ])
  })

  test('forwards per-hook timeoutSeconds to runCommand', async () => {
    const { run, paramsList } = fakeRunner({
      tsc: { exitCode: 0 },
    })
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'slow', command: 'tsc', timeoutSeconds: 30 }],
      runCommand: run,
    })
    const results = jsonValue(out)
    expect(results).toBeDefined()
    expect(results).toHaveLength(1)
    expect(results![0]).toMatchObject({ hookName: 'slow', exitCode: 0 })
    // The configured 30s bound is forwarded instead of the unbounded default.
    expect(paramsList).toHaveLength(1)
    expect(paramsList[0]).toMatchObject({
      command: 'tsc',
      timeout_seconds: 30,
    })
  })

  test('forwards no local bound when a hook omits timeoutSeconds', async () => {
    const { run, paramsList } = fakeRunner({
      tsc: { exitCode: 0 },
    })
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc' }],
      runCommand: run,
    })
    const results = jsonValue(out)
    expect(results).toBeDefined()
    expect(results).toHaveLength(1)
    expect(results![0]).toMatchObject({ hookName: 'typecheck', exitCode: 0 })
    // No per-hook bound selected: long productive checks remain cancellable but unbounded locally.
    expect(paramsList).toHaveLength(1)
    expect(paramsList[0]).toMatchObject({
      command: 'tsc',
      timeout_seconds: -1,
    })
  })

  test('treats an explicit timeoutSeconds of -1 as an unbounded opt-out', async () => {
    const { run, paramsList } = fakeRunner({
      tsc: { exitCode: 0 },
    })
    await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc', timeoutSeconds: -1 }],
      runCommand: run,
    })
    // The explicit -1 is honored instead of being replaced by the default.
    expect(paramsList[0]).toMatchObject({
      command: 'tsc',
      timeout_seconds: -1,
    })
  })

  test('rethrows the signal reason instead of reporting cancelled hooks as failures', async () => {
    // Every hook runs with `params.signal`, so a cancelled validation rejects
    // them all. Mapping those rejections into ordinary `errorMessage` entries
    // reported an abort as a set of failing hooks, which the caller could not
    // distinguish from a genuine failure. The signal's own reason must surface.
    const controller = new AbortController()
    const abortReason = new Error('run cancelled by the user')
    const run = (async () => {
      controller.abort(abortReason)
      throw abortReason
    }) as any

    const outcome = runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: run,
      signal: controller.signal,
    })

    await expect(outcome).rejects.toBe(abortReason)
  })

  test('keeps mapping genuine hook rejections when the run is not cancelled', async () => {
    // The mirror case: a hook that fails on its own still reports a per-hook
    // errorMessage rather than rejecting the whole tool call.
    const controller = new AbortController()
    const run = (async () => {
      throw new Error('hook blew up')
    }) as any

    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: run,
      signal: controller.signal,
    })

    expect(jsonValue(out)).toEqual([
      { command: 'tsc --noEmit', configuredCommandHash: expect.stringMatching(/^[a-f0-9]{64}$/), hookName: 'typecheck', errorMessage: 'Hook "typecheck" failed to run: hook blew up',
        executionStatus: { version: 1, kind: 'missing' } },
    ])
  })

  test('runs per-file syntax hooks only for safe matching changed files', async () => {
    const { run, calls } = fakeRunner({
      "php -l 'src/a.php' && php -l 'src/space file.php'": { exitCode: 0 },
    })
    await runCapturedHooks({
      files: ['src/a.php', 'src/space file.php', '../outside.php', 'README.md'],
      cwd: '/repo',
      hooks: [
        {
          name: 'php syntax',
          command: 'php -l',
          filePattern: '**/*.php',
          runPerFile: true,
        },
      ],
      runCommand: run,
    })

    expect(calls).toEqual(["php -l 'src/a.php' && php -l 'src/space file.php'"])
  })

  test('reports a per-file hook whose only matching changed files escape the cwd without running a command', async () => {
    const { run, calls } = fakeRunner({})
    const out = await runCapturedHooks({
      files: ['src/../outside.php'],
      cwd: '/repo',
      hooks: [
        {
          name: 'php syntax',
          command: 'php -l',
          filePattern: '**/*.php',
          runPerFile: true,
        },
      ],
      runCommand: run,
    })

    expect(calls).toEqual([])
    // A hook whose only matching changed files are unsafe matches nothing, so
    // the run-level envelope reports hooks_skipped (the shape runFileChangeHooks
    // actually produces when no hook has a safe file to run).
    expect(jsonValue(out)).toEqual([
      {
        configuredHookCount: 1,
        changedFiles: ['src/../outside.php'],
        message:
          'Configured file-change hooks were skipped because none matched the changed files.',
        validationStatus: 'hooks_skipped',
      },
    ])
  })

  test('truncates hook output at the bounded character cap', async () => {
    const longStdout = 'x'.repeat(7000)
    const { run } = fakeRunner({
      'tsc --noEmit': { exitCode: 0, stdout: longStdout },
    })
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: run,
    })

    expect(jsonValue(out)).toEqual([
      {
        command: 'tsc --noEmit',
        configuredCommandHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        hookName: 'typecheck',
        exitCode: 0,
        executionStatus: { version: 1, kind: 'exited', exitCode: 0, source: 'legacy-exit-code' },
        stdout: 'x'.repeat(6000) + '\n…[truncated]',
        stderr: '',
      },
    ])
  })

  test.each(['configured', 'captured', 'script', 'stderr', 'legacy', 'wrong-cwd', 'other', 'symlink', 'changed', 'custom-view'] as const)(
    'does not assign tsc repair provenance to %s evidence', async mode => {
      await withTempDirAsync(async cwd => {
        const source = path.join(cwd, 'a.ts')
        writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ devDependencies: { typescript: '*' },
          ...(mode === 'script' ? { scripts: { typecheck: 'tsc --noEmit' } } : {}),
        }))
        writeFileSync(path.join(cwd, 'b.ts'), 'const b = 1')
        if (mode === 'symlink') symlinkSync('b.ts', source)
        else writeFileSync(source, 'const a = 1')
        const output = await runCapturedHooks({ cwd, files: ['a.ts'],
          ...(mode === 'configured' ? { hooks: inferFileChangeHooks(cwd) } : {}),
          ...(mode === 'captured' ? { capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: inferFileChangeHooks(cwd) } } : {}),
          ...(mode === 'custom-view' ? { fileSystem: { ...fs, realpath: fs.realpath.bind(fs) } } : {}),
          runCommand: async ({ command }) => {
            if (mode === 'changed') writeFileSync(source, 'const a = 2')
            const line = `${mode === 'other' ? 'b' : 'a'}.ts(1,7): error TS2322: bad type`
            return [{ type: 'json', value: { command, exitCode: 2, startingCwd: mode === 'wrong-cwd' ? path.dirname(cwd) : cwd,
              ...(mode === 'legacy' ? {} : { executionStatus: { version: 1, kind: 'exited', source: 'host', exitCode: 2 } as const }),
              ...(mode === 'stderr' ? { stderr: line } : { stdout: line }),
            } }]
          },
        })
        const row = runFileChangeHooksParams.outputSchema.parse(output)[0].value[0]
        if (!('diagnostics' in row)) throw new Error('Expected a tsc diagnostic')
        expect(row.diagnostics).toHaveLength(1)
        expect(row.diagnostics?.[0].pathProvenance).toBeUndefined()
      })
    },
  )

  test.skipIf(!Bun.which('npx') || !Bun.which('bunx') || process.platform === 'win32').each(['bun', 'npm'] as const)('real inferred %s tsc maps a cwd-relative error to the observed changed source', async runner => {
    await withTempDirAsync(async cwd => {
      mkdirSync(path.join(cwd, 'src'))
      mkdirSync(path.join(cwd, 'node_modules/.bin'), { recursive: true })
      symlinkSync(require.resolve('typescript/bin/tsc'), path.join(cwd, 'node_modules/.bin/tsc'))
      writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ packageManager: runner, devDependencies: { typescript: '*' } }))
      writeFileSync(path.join(cwd, 'tsconfig.json'), '{"compilerOptions":{"skipLibCheck":true}}')
      writeFileSync(path.join(cwd, 'src/index.ts'), 'const value: number = "bad";\n')
      const toolDirs = Array.from(
        new Set(
          [
            path.dirname(process.execPath),
            Bun.which('npx') ? path.dirname(Bun.which('npx')!) : undefined,
            Bun.which('node') ? path.dirname(Bun.which('node')!) : undefined,
            Bun.which('bunx') ? path.dirname(Bun.which('bunx')!) : undefined,
            '/usr/bin',
            '/bin',
          ].filter((dir): dir is string => Boolean(dir)),
        ),
      )
      const captured = createTerminalExecutionFixture({ projectRoot: cwd, environment: {
        PATH: toolDirs.join(path.delimiter), npm_config_offline: 'true',
      } })
      executionHosts.push(captured)
      const out = await runFileChangeHooks({
        cwd, files: ['src/index.ts'], fileSystem: createNodeFileSystem(), executionContext: captured.context,
        capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [] },
        terminalShell: { executable: '/bin/bash', args: ['-c'] }, getTerminalLaunchMetadata: captured.getTerminalLaunchMetadata,
      })
      const rows = runFileChangeHooksParams.outputSchema.parse(JSON.parse(JSON.stringify(out)))[0].value
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ exitCode: 2, stdout: expect.stringContaining('src/index.ts(1,7): error TS2322'),
        diagnostics: [{ file: 'src/index.ts', code: 'TS2322', pathProvenance: { basis: 'absolute-project', sourceRoot: '' } }] })
    })
  }, 20_000)

  test.skipIf(!Bun.which('php'))('real inferred PHP syntax error identifies the exact checked argument', async () => {
    await withTempDirAsync(async cwd => {
      mkdirSync(path.join(cwd, 'src'))
      writeFileSync(path.join(cwd, 'composer.json'), '{}')
      writeFileSync(path.join(cwd, 'src/example.php'), '<?php\nfunction broken( {\n')
      const out = await runCapturedHooks({ cwd, files: ['src/example.php'], fileSystem: createNodeFileSystem() })
      const rows = runFileChangeHooksParams.outputSchema.parse(JSON.parse(JSON.stringify(out)))[0].value
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ command: "php -l 'src/example.php'", diagnostics: [{
        file: 'src/example.php', severity: 'error', range: { start: { line: 2, column: 1 } },
        pathProvenance: { basis: 'absolute-project', sourceRoot: '' },
      }] })
    })
  })

  test('adds structured diagnostics without discarding native output', async () => {
    const { run } = fakeRunner({
      'npx --no-install tsc --noEmit': {
        exitCode: 2,
        stderr: '/repo/src/a.ts(2,4): error TS2322: Type mismatch',
      },
    })
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      hooks: [{ name: 'typecheck', command: 'npx --no-install tsc --noEmit' }],
      runCommand: run,
    })

    expect(jsonValue(out)?.[0]).toMatchObject({
      hookName: 'typecheck',
      exitCode: 2,
      diagnostics: [
        {
          file: 'src/a.ts',
          severity: 'error',
          code: 'TS2322',
          message: 'Type mismatch',
          command: 'npx --no-install tsc --noEmit',
        },
      ],
    })
  })

  test('infers hooks from project manifests when none are supplied', async () => {
    // The default path (no `hooks`, no `fileSystem`) runs the async snapshot,
    // so manifests on disk drive the hooks that actually execute.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const { run, calls } = fakeRunner({ "npm run 'lint'": { exitCode: 0 } })

      const out = await runCapturedHooks({
        files: ['src/a.ts'],
        cwd: dir,
        runCommand: run,
      })

      expect(calls).toEqual(["npm run 'lint'"])
      expect(jsonValue(out)?.[0]).toMatchObject({
        hookName: 'script:lint',
        exitCode: 0,
      })
    })
  })
  test('retains a producer-shaped diagnostic after its raw line is truncated', async () => {
    await withTempDirAsync(async cwd => {
      const project = createRustDiagnosticProject({ projectRoot: cwd, validationRoot: 'crates/nested' })
      const { run } = fakeRunner({
        'cargo check': { exitCode: 101, stderr: rustCompilerOutput({ file: path.join(cwd, project.selectedFile), beyondHookClip: true }) },
      })
      const out = await runCapturedHooks({
        files: [project.selectedFile],
        cwd,
        hooks: [{ name: 'cargo-check', command: 'cargo check', root: project.validationRoot }],
        runCommand: run,
      })

      const hook = jsonValue(out)?.[0]
      if (!hook) throw new Error('Expected a hook result')
      expect(hook).toMatchObject({
        hookName: 'cargo-check',
        validationRoot: 'crates/nested',
        exitCode: 101,
        diagnostics: [{
          file: project.selectedFile,
          pathProvenance: { version: 1, basis: 'absolute-project', sourceRoot: '' },
          severity: 'error',
          code: 'E0308',
          message: 'mismatched types',
          command: 'cargo check',
        }],
      })
      expect(rustCompilerOutput({ beyondHookClip: true }).length).toBeGreaterThan(6_000)
      expect(hook.stderr).not.toContain('E0308')
      expect(hook.diagnostics).toHaveLength(1)
      const parsed = runFileChangeHooksParams.outputSchema.safeParse(out)
      expect(parsed.success).toBe(true)
    })
  })

  test.each([undefined, 'crates/nested', 'packages/nested-crate'] as const)(
    'does not infer the source origin of a relative span from validation root %s',
    async validationRoot => {
      await withTempDirAsync(async cwd => {
        const project = createRustDiagnosticProject({ projectRoot: cwd, validationRoot })
        const { run, paramsList } = fakeRunner({
          'cargo check': { exitCode: 101, stderr: rustCompilerOutput() },
        })
        const out = await runCapturedHooks({
          files: [project.selectedFile],
          cwd,
          hooks: [{ name: 'cargo-check', command: 'cargo check', ...(validationRoot ? { root: validationRoot } : {}) }],
          runCommand: run,
        })
        expect(paramsList[0]?.cwd).toBe(project.executionRoot)
        const hook = jsonValue(out)?.[0]
        expect(hook).toMatchObject({
          diagnostics: [{ file: 'src/lib.rs' }],
          ...(validationRoot ? { validationRoot } : {}),
        })
        const diagnostics = hook?.diagnostics
        expect(Array.isArray(diagnostics) && diagnostics.length === 1).toBe(true)
        if (Array.isArray(diagnostics)) expect(diagnostics[0]?.pathProvenance).toBeUndefined()
        expect(paramsList).toHaveLength(1)
      })
    },
  )
})

describe('inferFileChangeHooks', () => {
  test('prefers explicit package scripts and the declared package manager', () => {
    withTempDir((dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          packageManager: 'pnpm@10.0.0',
          scripts: { lint: 'custom-lint', typecheck: 'custom-typecheck' },
          devDependencies: { eslint: '^9.0.0', typescript: '^5.0.0' },
        }),
      )

      expect(inferFileChangeHooks(dir)).toEqual([
        {
          name: 'script:lint',
          command: "pnpm run 'lint'",
          filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        },
        {
          name: 'script:typecheck',
          command: "pnpm run 'typecheck'",
          filePattern: '**/*.{ts,tsx,mts,cts}',
        },
      ])
    })
  })

  test.each([
    ['npm', undefined, 'npx --no-install'],
    ['bun', 'bun@1.3.14', 'bunx --no-install'],
    ['pnpm', 'pnpm@10.0.0', 'pnpm exec'],
    ['yarn', 'yarn@4.0.0', 'yarn exec'],
  ])(
    'uses %s local dependency executables without allowing package downloads',
    (_manager, packageManager, executablePrefix) => {
      withTempDir((dir) => {
        writeFileSync(
          path.join(dir, 'package.json'),
          JSON.stringify({
            ...(packageManager ? { packageManager } : {}),
            devDependencies: { eslint: '^9.0.0', typescript: '^5.0.0' },
          }),
        )

        expect(inferFileChangeHooks(dir)).toEqual([
          {
            name: 'lint',
            command: `${executablePrefix} eslint .`,
            filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
          },
          {
            name: 'typecheck',
            command: `${executablePrefix} tsc --noEmit`,
            filePattern: '**/*.{ts,tsx,mts,cts}',
          },
        ])
      })
    },
  )

  test('a cache clear during an in-flight snapshot is not resurrected', async () => {
    // `clearFileChangeHooksCache()` is the documented escape hatch for a caller
    // that just scaffolded manifests and wants the next run to see them. A
    // snapshot already in flight used to republish its pre-clear hooks with a
    // fresh 5s TTL, so the caller got the old answer for another full window.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      clearFileChangeHooksCache()

      const before = __getManifestSnapshotCountForTest()
      // Started, not awaited: the pending entry is stored synchronously.
      const inFlight = inferFileChangeHooksAsync(dir)
      clearFileChangeHooksCache()
      await inFlight

      // The pre-clear snapshot did not write its result back, so the next call
      // has to take a NO snapshot-free cache hit: it must re-snapshot.
      const second = await inferFileChangeHooksAsync(dir)
      expect(second).toEqual([
        {
          name: 'script:lint',
          command: "npm run 'lint'",
          filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        },
      ])
      expect(__getManifestSnapshotCountForTest() - before).toBe(2)

      // ...and that second snapshot IS cached, so the TTL still works.
      await inferFileChangeHooksAsync(dir)
      expect(__getManifestSnapshotCountForTest() - before).toBe(2)
    })
  })

  test('ignores malformed package.json while preserving other inferred hooks', () => {
    withTempDir((dir) => {
      writeFileSync(path.join(dir, 'package.json'), '{bad json')
      writeFileSync(path.join(dir, 'go.mod'), 'module demo\n')

      expect(inferFileChangeHooks(dir)).toEqual([
        {
          name: 'gofmt',
          command: `gofmt -l . | awk 'NF { found=1 } END { exit found ? 1 : 0 }'`,
          filePattern: '**/*.go',
        },
        { name: 'go vet', command: 'go vet ./...', filePattern: '**/*.go' },
        { name: 'go test', command: 'go test ./...', filePattern: '**/*.go' },
      ])
    })
  })

  test('infers non-mutating default linter hooks from language manifests', () => {
    withTempDir((dir) => {
      writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n')
      writeFileSync(path.join(dir, 'requirements.txt'), 'ruff\n')
      writeFileSync(path.join(dir, 'go.mod'), 'module demo\n')
      writeFileSync(
        path.join(dir, 'Gemfile'),
        'source "https://rubygems.org"\ngem "rubocop"\n',
      )
      writeFileSync(
        path.join(dir, 'Package.swift'),
        '// swift-tools-version: 5.9\n',
      )
      mkdirSync(path.join(dir, 'app'))
      writeFileSync(path.join(dir, 'app', 'Demo.csproj'), '<Project />\n')

      expect(inferFileChangeHooks(dir)).toEqual([
        {
          name: 'gofmt',
          command: `gofmt -l . | awk 'NF { found=1 } END { exit found ? 1 : 0 }'`,
          filePattern: '**/*.go',
        },
        { name: 'go vet', command: 'go vet ./...', filePattern: '**/*.go' },
        { name: 'go test', command: 'go test ./...', filePattern: '**/*.go' },
        {
          name: 'dotnet format',
          command:
            "dotnet format 'app/Demo.csproj' --verify-no-changes --no-restore",
          filePattern: '**/*.{cs,csproj,sln}',
        },
        {
          name: 'dotnet build',
          command: "dotnet build 'app/Demo.csproj' --nologo --no-restore",
          filePattern: '**/*.{cs,csproj,sln}',
        },
        {
          name: 'dotnet test',
          command: "dotnet test 'app/Demo.csproj' --nologo --no-restore",
          filePattern: '**/*.{cs,csproj,sln}',
        },
        {
          name: 'cargo fmt',
          command: 'cargo fmt --check',
          filePattern: '**/*.rs',
        },
        {
          name: 'cargo clippy',
          command: 'cargo clippy --all-targets --all-features --message-format=json -- -D warnings',
          filePattern: '**/*.rs',
        },
        {
          name: 'cargo test',
          command: 'cargo test --workspace --all-targets --message-format=json',
          filePattern: '**/*.rs',
        },
        { name: 'ruff', command: 'ruff check .', filePattern: '**/*.py' },
        {
          name: 'rubocop',
          command: 'bundle exec rubocop',
          filePattern: '**/*.rb',
        },
        {
          name: 'swift build',
          command: 'swift build --jobs 2',
          filePattern: '**/*.{swift,xcodeproj}',
        },
        {
          name: 'swift test',
          command: 'swift test --parallel',
          filePattern: '**/*.{swift,xcodeproj}',
        },
      ])
    })
  })

  test('infers bounded JVM, PHP, CMake, and Godot validation', () => {
    withTempDir((dir) => {
      writeFileSync(path.join(dir, 'build.gradle.kts'), 'plugins { java }\n')
      writeFileSync(path.join(dir, 'gradlew'), '#!/bin/sh\n')
      writeFileSync(
        path.join(dir, 'composer.json'),
        JSON.stringify({
          scripts: { analyse: 'phpstan analyse' },
          'require-dev': { 'phpstan/phpstan': '^2' },
        }),
      )
      writeFileSync(
        path.join(dir, 'CMakePresets.json'),
        JSON.stringify({
          buildPresets: [{ name: 'debug', configurePreset: 'debug' }],
        }),
      )
      writeFileSync(path.join(dir, 'project.godot'), '[application]\n')

      expect(inferFileChangeHooks(dir)).toEqual([
        {
          name: 'gradle check',
          command:
            './gradlew --no-daemon --console=plain --max-workers=2 check',
          filePattern: '**/*.{java,kt,kts,gradle}',
        },
        {
          name: 'composer validate',
          command: 'composer validate --no-check-publish --no-interaction',
          filePattern: '**/composer.{json,lock}',
        },
        {
          name: 'composer:analyse',
          command: "composer run-script --no-interaction 'analyse'",
          filePattern: '**/*.php',
        },
        {
          name: 'cmake build',
          command: "cmake --build --preset 'debug' --parallel 2",
          filePattern: '**/*.{c,cc,cpp,cxx,h,hh,hpp,hxx}',
        },
        {
          name: 'godot validation',
          command: 'godot --headless --editor --quit --path .',
          filePattern: '**/*.{gd,gdshader,tscn,tres,godot}',
        },
      ])
    })
  })

  test('falls back to changed-file PHP syntax checks when no analyzer is configured', () => {
    withTempDir((dir) => {
      writeFileSync(path.join(dir, 'composer.json'), JSON.stringify({}))

      expect(inferFileChangeHooks(dir)).toEqual([
        {
          name: 'composer validate',
          command: 'composer validate --no-check-publish --no-interaction',
          filePattern: '**/composer.{json,lock}',
        },
        {
          name: 'php syntax',
          command: 'php -l',
          filePattern: '**/*.php',
          runPerFile: true,
        },
      ])
    })
  })
})

describe('inferFileChangeHooksAsync', () => {
  test('matches the synchronous reference implementation for a package.json fixture', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          packageManager: 'bun@1.3.14',
          scripts: { lint: 'custom-lint' },
          devDependencies: { typescript: '^5.0.0' },
        }),
      )
      writeFileSync(path.join(dir, 'go.mod'), 'module demo\n')
      // A nested .csproj exercises the recursive project walk, so the async
      // dotnet target search is compared against the sync one too.
      mkdirSync(path.join(dir, 'app'))
      writeFileSync(path.join(dir, 'app', 'Demo.csproj'), '<Project />\n')

      const expected = inferFileChangeHooks(dir)
      expect(expected.map((hook) => hook.name)).toContain('dotnet format')
      expect(await inferFileChangeHooksAsync(dir)).toEqual(expected)
    })
  })

  test('takes one snapshot per cwd across consecutive runs until the cache is cleared', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const { run, calls } = fakeRunner({})

      const first = await runCapturedHooks({
        files: ['src/a.ts'],
        cwd: dir,
        runCommand: run,
      })
      expect(calls).toEqual(["npm run 'lint'"])

      // A manifest added inside the TTL window is deliberately unseen: the
      // second invocation serves the cached hooks instead of re-walking the
      // tree, which is exactly the per-Enter cost this cache removes.
      writeFileSync(path.join(dir, 'go.mod'), 'module demo\n')
      const second = await runCapturedHooks({
        files: ['src/a.ts'],
        cwd: dir,
        runCommand: run,
      })
      expect(second).toEqual(first)
      expect(calls).toEqual(["npm run 'lint'", "npm run 'lint'"])

      // Clearing forces a fresh snapshot, which now sees go.mod's Go hooks.
      // The Go hooks carry a `**/*.go` filePattern, so this call must pass a
      // Go file for selectMatchingHooks to run them — a `.ts` input would
      // correctly match nothing and run no hooks at all.
      clearFileChangeHooksCache()
      await runCapturedHooks({
        files: ['src/a.go'],
        cwd: dir,
        runCommand: run,
      })
      expect(calls).toContain('go vet ./...')
    })
  })

  test('the production adapter call shape takes one snapshot and one walk across consecutive runs', async () => {
    // Production never takes the adapter-LESS branch: sdk/src/run.ts dispatches
    // run_file_change_hooks with `fileSystem: fs` on every call, so a cache that
    // only covered `inferFileChangeHooksAsync` was dead on the live path and the
    // Enter/lint-gate cost stayed at one full snapshot per call. This pins the
    // shape that actually ships: two consecutive adapter-backed runs cost one
    // manifest snapshot AND one dotnet walk, not one of each per call.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      mkdirSync(path.join(dir, 'app'))
      writeFileSync(path.join(dir, 'app', 'Demo.csproj'), '<Project />\n')
      const fileSystem = createNodeFileSystem()
      const { run } = fakeRunner({})
      const snapshotsBefore = __getManifestSnapshotCountForTest()
      const walksBefore = __getDotnetWalkCountForTest()

      const first = await runCapturedHooks({
        files: ['src/a.cs'],
        cwd: dir,
        fileSystem,
        runCommand: run,
      })
      const second = await runCapturedHooks({
        files: ['src/a.cs'],
        cwd: dir,
        fileSystem,
        runCommand: run,
      })

      expect(__getManifestSnapshotCountForTest() - snapshotsBefore).toBe(1)
      expect(__getDotnetWalkCountForTest() - walksBefore).toBe(1)
      expect(second).toEqual(first)
      // The cached answer is the same one the sync reference infers, so the
      // cache cannot change which hooks run.
      expect(jsonValue(first)?.map((entry) => entry.hookName)).toEqual([
        'dotnet format',
        'dotnet build',
        'dotnet test',
      ])
      expect(inferFileChangeHooks(dir).map((hook) => hook.name)).toEqual([
        'script:lint',
        'dotnet format',
        'dotnet build',
        'dotnet test',
      ])

      // Clearing costs exactly one more of each phase: the TTL window is the
      // whole saving, never a batch per caller.
      clearFileChangeHooksCache()
      await runCapturedHooks({
        files: ['src/a.cs'],
        cwd: dir,
        fileSystem,
        runCommand: run,
      })
      expect(__getManifestSnapshotCountForTest() - snapshotsBefore).toBe(2)
      expect(__getDotnetWalkCountForTest() - walksBefore).toBe(2)
    })
  })

  test('overlapping adapter-backed runs share one snapshot', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const fileSystem = createNodeFileSystem()
      const { run } = fakeRunner({})
      const snapshotsBefore = __getManifestSnapshotCountForTest()

      // A burst of Enter presses starts every caller before the first snapshot
      // resolves, so a missing in-flight entry would take one snapshot per
      // caller on the production path.
      await Promise.all([
        runCapturedHooks({
          files: ['src/a.ts'],
          cwd: dir,
          fileSystem,
          runCommand: run,
        }),
        runCapturedHooks({
          files: ['src/a.ts'],
          cwd: dir,
          fileSystem,
          runCommand: run,
        }),
        runCapturedHooks({
          files: ['src/a.ts'],
          cwd: dir,
          fileSystem,
          runCommand: run,
        }),
      ])

      expect(__getManifestSnapshotCountForTest() - snapshotsBefore).toBe(1)
    })
  })

  test('the adapter snapshot bounds its fan-out instead of queueing every probe', async () => {
    // The adapter path used to queue all 36 manifest probes as one
    // `Promise.all` and then walk the tree one serial `stat` per entry, so on
    // the production path a cache miss was both unbounded and fully serial. The
    // cache and this bound are separate regressions: a change that kept the
    // cache but restored the unbounded fan-out would leave every snapshot and
    // walk count in the baselines above identical.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      // A wide tree so the walk's listing and stat passes have plenty to queue.
      for (let index = 0; index < 24; index++) {
        mkdirSync(path.join(dir, `pkg-${index}`))
        writeFileSync(
          path.join(dir, `pkg-${index}`, 'Zeta.csproj'),
          '<Project />\n',
        )
      }
      const { run } = fakeRunner({})
      __resetSnapshotMaxProbesInFlightForTest()

      await runCapturedHooks({
        files: ['src/a.cs'],
        cwd: dir,
        fileSystem: createNodeFileSystem(),
        runCommand: run,
      })

      const inFlight = __getSnapshotMaxProbesInFlightForTest()
      // 36 manifest probes plus 25 walked entries were never all queued at once.
      expect(inFlight).toBeLessThanOrEqual(
        SNAPSHOT_FAN_OUT_WIDTH * SNAPSHOT_PHASE_COUNT,
      )
      // ...and the bound is a batch, not a serial loop.
      expect(inFlight).toBeGreaterThan(1)
    })
  })

  test('the adapter-less snapshot bounds its fan-out through the same observable', async () => {
    // `inferFileChangeHooksAsync` runs `collectManifestSnapshotAsync`, and that
    // path used to issue all 36 manifest probes through one unbounded
    // `Promise.all` with no `trackSnapshotProbe` wiring — so a regression here
    // kept every snapshot/walk counter and the adapter-only assertion above
    // green while restoring the full probe wash on the shared libuv pool. This
    // drives the shipped default path and holds it to the same high-water mark.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      mkdirSync(path.join(dir, 'app'))
      writeFileSync(path.join(dir, 'app', 'Demo.csproj'), '<Project />\n')
      __resetSnapshotMaxProbesInFlightForTest()

      await inferFileChangeHooksAsync(dir)

      const inFlight = __getSnapshotMaxProbesInFlightForTest()
      expect(inFlight).toBeLessThanOrEqual(
        SNAPSHOT_FAN_OUT_WIDTH * SNAPSHOT_PHASE_COUNT,
      )
      // ...and the bound is a batch, not a serial loop.
      expect(inFlight).toBeGreaterThan(1)
    })
  })

  test('the adapter dotnet walk never lists directories its entry budget would discard', async () => {
    // Both walks spend ONE shared entry budget (MAX_PROJECT_SCAN_ENTRIES). Once
    // the root level has charged its directories, the level below is wider than
    // what the budget still has room for — the shape a monorepo produces. The
    // adapter walk used to list that whole level and only then charge its
    // entries, so it readdir'ed and materialised a name list per directory and
    // discarded nearly all of them; the node twin stops at the budget and
    // discoverNamedFilesAsync trims its batch before dispatch for the same
    // reason. A synthetic adapter keeps this exact and cheap: the tree is
    // described in memory, so the only cost is the walk itself.
    await withTempDirAsync(async (dir) => {
      const packageNames = Array.from(
        { length: SYNTHETIC_PACKAGE_COUNT },
        (_, index) => `pkg-${String(index).padStart(4, '0')}`,
      )
      const packagePaths = new Set(
        packageNames.map((name) => path.join(dir, name)),
      )
      const readdirPaths: string[] = []
      const directoryStats = {
        isFile: () => false,
        isDirectory: () => true,
        size: 0,
      }
      const fileStats = {
        isFile: () => true,
        isDirectory: () => false,
        size: 1,
      }

      const syntheticFileSystem = {
        // Every manifest probe misses, so the hook list is the dotnet walk's.
        stat: async (filePath: string) => {
          if (filePath === dir) return directoryStats
          if (packagePaths.has(filePath)) return directoryStats
          const { dir: parent, base } = path.parse(filePath)
          if (packagePaths.has(parent) && base !== 'package.json') {
            return fileStats
          }
          throw new Error('missing')
        },
        readFile: async () => {
          throw new Error('missing')
        },
        readdir: async (filePath: string) => {
          readdirPaths.push(filePath)
          if (filePath === dir) return packageNames
          const name = path.basename(filePath)
          const files = Array.from(
            { length: SYNTHETIC_ENTRIES_PER_PACKAGE },
            (_, index) => `f${index}.txt`,
          )
          // The lowest-sorting package carries the target, so the trimmed walk
          // must still reach it and select it.
          return name === packageNames[0] ? [...files, 'Alpha.csproj'] : files
        },
      } as unknown as CodebuffFileSystem

      const inferred = await inferFileChangeHooksFromFileSystem(
        dir,
        syntheticFileSystem,
      )

      // Target selection is unchanged: entries are still consumed in sorted
      // directory-then-name order, so the same workspace target is chosen.
      expect(
        inferred.find((hook) => hook.name === 'dotnet build')?.command,
      ).toContain("'pkg-0000/Alpha.csproj'")
      // One listing for the root, then only as many as the remaining budget can
      // charge — never one per directory in the level.
      const budgetAfterRoot = MAX_PROJECT_SCAN_ENTRIES - SYNTHETIC_PACKAGE_COUNT
      expect(readdirPaths.length).toBe(1 + budgetAfterRoot)
      expect(readdirPaths.length).toBeLessThan(SYNTHETIC_PACKAGE_COUNT)
      // ...which is also under the budget divided by the entries one listed
      // directory yields: the bound the untrimmed walk broke.
      expect(readdirPaths.length).toBeLessThanOrEqual(
        Math.ceil(MAX_PROJECT_SCAN_ENTRIES / SYNTHETIC_ENTRIES_PER_PACKAGE),
      )
    })
  }, 60_000)

  test("a different adapter does not inherit another adapter's cached hooks", async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const { run } = fakeRunner({})

      await runCapturedHooks({
        files: ['src/a.ts'],
        cwd: dir,
        fileSystem: createNodeFileSystem(),
        runCommand: run,
      })

      // An adapter with an opaque view of the project answers every probe with
      // a miss. Keying the cache by cwd alone would serve it the first
      // adapter's hooks, so the second adapter infers nothing.
      const emptyAdapter = {
        stat: async () => {
          throw new Error('missing')
        },
        readFile: async () => {
          throw new Error('missing')
        },
        readdir: async () => [] as string[],
      } as unknown as CodebuffFileSystem
      const out = await runCapturedHooks({
        files: ['src/a.ts'],
        cwd: dir,
        fileSystem: emptyAdapter,
        runCommand: run,
      })

      expect(jsonValue(out)).toEqual([
        {
          validationStatus: 'no_hooks_configured',
          message: 'No configured file-change hooks ran.',
          changedFiles: ['src/a.ts'],
        },
      ])
    })
  })

  test('takes exactly one manifest snapshot per TTL window', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const before = __getManifestSnapshotCountForTest()

      await inferFileChangeHooksAsync(dir)
      await inferFileChangeHooksAsync(dir)
      await inferFileChangeHooksAsync(dir)
      expect(__getManifestSnapshotCountForTest() - before).toBe(1)

      // Dropping the cache costs exactly one more snapshot, never a batch per
      // caller: the snapshot is the whole per-Enter walk this cache removes.
      clearFileChangeHooksCache()
      await inferFileChangeHooksAsync(dir)
      expect(__getManifestSnapshotCountForTest() - before).toBe(2)
    })
  })

  test('shares one snapshot across overlapping callers', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const before = __getManifestSnapshotCountForTest()

      // A burst of Enter presses (an Enter press plus a gate/aux call)
      // overlaps: every caller starts before the first snapshot resolves.
      // Awaiting each call in turn cannot detect a missing in-flight entry,
      // because the resolved entry is in the cache by then, so this starts them
      // all first.
      const results = await Promise.all([
        inferFileChangeHooksAsync(dir),
        inferFileChangeHooksAsync(dir),
        inferFileChangeHooksAsync(dir),
      ])

      expect(__getManifestSnapshotCountForTest() - before).toBe(1)
      // Every caller sees the same inferred hooks, not a divergent partial list.
      expect(results[1]).toEqual(results[0])
      expect(results[2]).toEqual(results[0])
    })
  })

  test('the settled snapshot replaces the in-flight entry for later callers', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      const before = __getManifestSnapshotCountForTest()

      const joined = await Promise.all([
        inferFileChangeHooksAsync(dir),
        inferFileChangeHooksAsync(dir),
      ])
      expect(__getManifestSnapshotCountForTest() - before).toBe(1)

      // The pending form must have been replaced by the resolved one, otherwise
      // this caller would still be joining a group that already finished and
      // the TTL would never be consulted.
      const afterResolve = await inferFileChangeHooksAsync(dir)
      expect(afterResolve).toEqual(joined[0])
      expect(__getManifestSnapshotCountForTest() - before).toBe(1)
    })
  })

  test('concurrent manifest probes keep the inferred hooks identical to the sync walk', async () => {
    await withTempDirAsync(async (dir) => {
      // Several ecosystems at once: the async path stats/reads every known
      // manifest concurrently and then rebuilds existing/contents in
      // KNOWN_PROJECT_PATHS order, so the hook list must still match the sync
      // reference implementation entry for entry.
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      writeFileSync(path.join(dir, 'go.mod'), 'module demo\n')
      writeFileSync(path.join(dir, 'Cargo.toml'), '[package]\nname = "demo"\n')
      writeFileSync(path.join(dir, 'requirements.txt'), 'ruff\n')

      const expected = inferFileChangeHooks(dir)
      expect(expected.length).toBeGreaterThan(1)
      expect(await inferFileChangeHooksAsync(dir)).toEqual(expected)
    })
  })

  test('starts the dotnet walk before awaiting the manifest probes', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      mkdirSync(path.join(dir, 'app'))
      writeFileSync(path.join(dir, 'app', 'Demo.csproj'), '<Project />\n')
      __resetManifestSnapshotPhaseEventsForTest()

      await inferFileChangeHooksAsync(dir)

      // The docblock claims a cache miss costs the slower of the two phases
      // instead of their sum, so both phases must START before either SETTLES.
      // Awaiting the probes first would keep the inferred hooks identical — and
      // every other test green — while restoring the summed latency.
      const events = __getManifestSnapshotPhaseEventsForTest()
      const firstSettle = events.findIndex((entry) => entry.event === 'settle')
      const startedBeforeFirstSettle = events
        .slice(0, firstSettle === -1 ? events.length : firstSettle)
        .filter((entry) => entry.event === 'start')
        .map((entry) => entry.phase)

      expect(startedBeforeFirstSettle).toEqual(['dotnetWalk', 'manifestProbes'])
      expect(events.map((entry) => `${entry.phase}:${entry.event}`)).toEqual(
        expect.arrayContaining([
          'dotnetWalk:start',
          'manifestProbes:start',
          'dotnetWalk:settle',
          'manifestProbes:settle',
        ]),
      )
    })
  })

  test('keeps the phase log bounded instead of retaining every snapshot', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      __resetManifestSnapshotPhaseEventsForTest()

      // The log is test observability that stays wired into the shipped
      // snapshot, and a long session takes a cache miss per TTL window: it has
      // to keep a bounded window rather than one entry set per snapshot ever
      // taken. Each iteration clears the cache to force a real miss.
      const snapshots = 8
      for (let index = 0; index < snapshots; index += 1) {
        clearFileChangeHooksCache()
        await inferFileChangeHooksAsync(dir)
      }

      const events = __getManifestSnapshotPhaseEventsForTest()
      const limit = 16
      // A snapshot logs four entries (a start and a settle per phase), so the
      // retained window is always a whole number of snapshots and the ordering
      // assertion above still sees one complete set.
      expect(events).toHaveLength(limit)
      const lastSnapshot = events.slice(-4)
      const firstSettle = lastSnapshot.findIndex(
        (entry) => entry.event === 'settle',
      )
      expect(
        lastSnapshot.slice(0, firstSettle).map((entry) => entry.phase),
      ).toEqual(['dotnetWalk', 'manifestProbes'])
      // Retention is per retained snapshot, not per snapshot ever taken.
      expect(
        events.filter(
          (entry) => entry.phase === 'dotnetWalk' && entry.event === 'start',
        ),
      ).toHaveLength(limit / 4)
    })
  })

  test('an aborted snapshot stops queueing probes and releases every slot', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(path.join(dir, 'requirements.txt'), 'ruff\n')
      // A level of sibling projects the walk would have to list: with the signal
      // threaded, the walk stops at the first batch boundary instead of
      // readdir'ing them all for a caller that is already gone.
      for (let index = 0; index < 8; index += 1) {
        mkdirSync(path.join(dir, `svc-${index}`))
        writeFileSync(path.join(dir, `svc-${index}`, `Svc${index}.csproj`), '')
      }
      const controller = new AbortController()
      const reason = new Error('cancelled between Enter presses')
      controller.abort(reason)

      await expect(
        inferFileChangeHooksAsync(dir, controller.signal),
      ).rejects.toBe(reason)
      // The gate is process-wide shared state: a cancelled snapshot must leave
      // no slot held, or live work queues behind a caller that no longer exists.
      expect(__getFilesystemSlotsInUseForTest()).toBe(0)
    })
  })

  test('an aborted originator does not reject the joiners sharing its snapshot', async () => {
    // The pending entry used to carry the ORIGINATOR's signal, so one
    // cancelling run rejected the shared snapshot mid-flight and every deduped
    // joiner's run failed with a foreign AbortError it did not cause. The
    // shared snapshot now runs on its own detached controller and every caller
    // — the originator included — registers as a waiter that races only its
    // OWN signal, so an aborting originator stops waiting without taking the
    // completed hooks away from anyone else.
    await withTempDirAsync(async (dir) => {
      writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({ scripts: { lint: 'custom-lint' } }),
      )
      let releaseProbes: () => void = () => {}
      const probeGate = new Promise<void>((resolve) => {
        releaseProbes = resolve
      })
      const fileStats = {
        isFile: () => true,
        isDirectory: () => false,
        size: 1,
      }
      const fileSystem = {
        stat: async (filePath: string) => {
          await probeGate
          if (filePath.endsWith('package.json')) return fileStats
          throw new Error('missing')
        },
        readFile: async (filePath: string) => {
          if (filePath.endsWith('package.json')) {
            return JSON.stringify({ scripts: { lint: 'custom-lint' } })
          }
          throw new Error('missing')
        },
        // The walk's listing queues behind the gated probes, so the snapshot is
        // still mid-flight when the joiner arrives and the originator aborts.
        readdir: async () => {
          await probeGate
          return [] as string[]
        },
      } as unknown as CodebuffFileSystem
      const snapshotsBefore = __getManifestSnapshotCountForTest()

      const originatorController = new AbortController()
      const originReason = new Error(
        'originator cancelled between Enter presses',
      )
      const originator = inferFileChangeHooksFromFileSystem(
        dir,
        fileSystem,
        originatorController.signal,
      )
      // Same adapter object, so the joiner dedupes onto the originator's
      // in-flight snapshot instead of starting one of its own.
      const joiner = inferFileChangeHooksFromFileSystem(
        dir,
        fileSystem,
        new AbortController().signal,
      )
      originatorController.abort(originReason)

      await expect(originator).rejects.toBe(originReason)
      // Fail-before: the joiner rejected with the ORIGINATOR's reason. The
      // shared snapshot was never the joiner's to lose, so it must complete —
      // and it must be the one shared snapshot, not a private re-run.
      releaseProbes()
      const joined = await joiner
      expect(joined).toEqual([
        {
          name: 'script:lint',
          command: "npm run 'lint'",
          filePattern: '**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}',
        },
      ])
      expect(__getManifestSnapshotCountForTest() - snapshotsBefore).toBe(1)
      expect(__getFilesystemSlotsInUseForTest()).toBe(0)
    })
  })

  test('a snapshot whose dotnet walk settles via cancellation is not cached', async () => {
    // The walk's failure catch used to swallow CANCELLATION too: when the run
    // aborted after the manifest probes settled but while the walk was still
    // mid-flight, the snapshot resolved with `dotnetTarget: undefined` and the
    // truncated hook list was published into the TTL cache — later callers were
    // served hooks missing every dotnet entry for up to 5s. A walk settled by
    // cancellation must be treated as a miss: nothing is published, and the
    // next caller re-runs the snapshot instead of inheriting the truncation.
    await withTempDirAsync(async (dir) => {
      let releaseWalk: () => void = () => {}
      const walkGate = new Promise<void>((resolve) => {
        releaseWalk = resolve
      })
      const directoryStats = {
        isFile: () => false,
        isDirectory: () => true,
        size: 0,
      }
      const fileStats = {
        isFile: () => true,
        isDirectory: () => false,
        size: 1,
      }
      // The walk stats the root, then the `app` directory readdir returns, so
      // both must present as directories for the fresh walk to descend to the
      // .csproj the gated listing hands back.
      const knownDirs = new Set([dir, path.join(dir, 'app')])
      const fileSystem = {
        // Every manifest probe misses immediately, so the probes phase settles
        // long before the gated walk does.
        stat: async (filePath: string) => {
          if (knownDirs.has(filePath)) return directoryStats
          if (/\.csproj$/.test(filePath)) return fileStats
          throw new Error('missing')
        },
        readFile: async () => {
          throw new Error('missing')
        },
        readdir: async (filePath: string) => {
          await walkGate
          return filePath === dir ? ['app'] : ['Alpha.csproj']
        },
      } as unknown as CodebuffFileSystem
      const controller = new AbortController()
      const reason = new Error('cancelled while the walk was in flight')
      const walksBefore = __getDotnetWalkCountForTest()

      const aborted = inferFileChangeHooksFromFileSystem(
        dir,
        fileSystem,
        controller.signal,
      )
      // Let the probes settle so the abort lands in the window the old catch
      // swallowed: probes done, walk still pending on the gate.
      await new Promise((resolve) => setTimeout(resolve, 10))
      controller.abort(reason)
      releaseWalk()
      // Fail-before: this RESOLVED with the truncated (empty) hook list.
      await expect(aborted).rejects.toBe(reason)

      // The truncated snapshot was not published: the next caller pays for a
      // fresh walk and gets the COMPLETE hook list, not the cached miss.
      const after = await inferFileChangeHooksFromFileSystem(dir, fileSystem)
      expect(after.map((hook) => hook.name)).toEqual([
        'dotnet format',
        'dotnet build',
        'dotnet test',
      ])
      expect(__getDotnetWalkCountForTest() - walksBefore).toBe(2)
      expect(__getFilesystemSlotsInUseForTest()).toBe(0)
    })
  })

  test('the level-parallel dotnet walk matches the sync walk for sibling projects', async () => {
    await withTempDirAsync(async (dir) => {
      writeFileSync(path.join(dir, 'requirements.txt'), 'ruff\n')
      // Two sibling projects at one depth whose sorted order is the opposite
      // of their creation order: the level-parallel walk must still select the
      // same target as the depth-first sync walk.
      mkdirSync(path.join(dir, 'svc-b'))
      mkdirSync(path.join(dir, 'svc-a'))
      writeFileSync(path.join(dir, 'svc-b', 'Zeta.csproj'), '<Project />\n')
      writeFileSync(path.join(dir, 'svc-a', 'Alpha.csproj'), '<Project />\n')

      const expected = inferFileChangeHooks(dir)
      expect(
        expected.find((hook) => hook.name === 'dotnet build')?.command,
      ).toContain("'svc-a/Alpha.csproj'")
      expect(await inferFileChangeHooksAsync(dir)).toEqual(expected)
    })
  })
})

describe('mergeFileChangeHooks — concat-with-dedup (R3c)', () => {
  test('returns [] when both base and override are empty', () => {
    expect(mergeFileChangeHooks([], [])).toEqual([])
    expect(mergeFileChangeHooks(undefined, undefined)).toEqual([])
  })

  test('appends override-only entries after base entries (base-first ordering)', () => {
    const base: FileChangeHook[] = [
      { name: 'typecheck', command: 'tsc --noEmit' },
    ]
    const override: FileChangeHook[] = [
      { name: 'lint', command: 'eslint .', filePattern: 'src/**' },
    ]
    const merged = mergeFileChangeHooks(base, override)
    expect(merged.map((h) => h.name)).toEqual(['typecheck', 'lint'])
  })

  test('override entry wins on conflict and keeps the base entry position', () => {
    const base: FileChangeHook[] = [
      {
        name: 'typecheck',
        command: 'tsc --noEmit',
        filePattern: 'src/**/*.ts',
      },
    ]
    const override: FileChangeHook[] = [
      {
        name: 'typecheck',
        command: 'tsc --noEmit',
        filePattern: 'src/**/*.ts',
        timeoutSeconds: 60,
      },
    ]
    const merged = mergeFileChangeHooks(base, override)
    expect(merged).toHaveLength(1)
    // Override wins: the per-hook timeout from the override entry is preserved
    // in the base entry's slot (project tunes a global hook without reordering).
    expect(merged[0]).toEqual({
      name: 'typecheck',
      command: 'tsc --noEmit',
      filePattern: 'src/**/*.ts',
      timeoutSeconds: 60,
    })
  })

  test('dedups by command + filePattern + name across base and override', () => {
    const base: FileChangeHook[] = [
      { name: 'typecheck', command: 'tsc --noEmit' },
      { name: 'typecheck', command: 'tsc --noEmit' }, // exact dup within base
      { name: 'lint', command: 'eslint .' },
    ]
    const override: FileChangeHook[] = [
      { name: 'typecheck', command: 'tsc --noEmit', timeoutSeconds: 90 },
      { name: 'test', command: 'bun test' },
    ]
    const merged = mergeFileChangeHooks(base, override)
    // base typecheck (first slot, overridden → override entry), base lint, override test
    expect(merged.map((h) => h.name)).toEqual(['typecheck', 'lint', 'test'])
    expect(merged[0]).toMatchObject({ timeoutSeconds: 90 })
  })
})

describe('run_file_change_hooks outputSchema covers the diagnostic-delta shapes', () => {
  // Schema-faithful runner: real runTerminalCommand output carries `command`,
  // which the terminalCommandOutputSchema arm of the output schema requires.
  const schemaRunner = (async () => [
    {
      type: 'json' as const,
      value: {
        command: 'tsc --noEmit',
        exitCode: 0,
        stdout: '',
        stderr: '',
      },
    },
  ]) as any

  test('a diagnostic_delta_rejected result parses against the declared outputSchema', async () => {
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      env: { OPENBUFF_DIAGNOSTIC_PREFLIGHT: '1' },
      diagnosticPreflightEnabled: true,
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: schemaRunner,
      diagnosticDelta: async () => ({
        rejected: true,
        newDiagnostics: [
          {
            file: 'src/a.ts',
            range: {
              start: { line: 2, column: 4 },
              end: { line: 2, column: 10 },
            },
            severity: 'error' as const,
            code: 'TS2322',
            message: 'Type mismatch',
            command: 'tsc --noEmit',
            source: 'tsc',
          },
        ],
        fixIts: [
          {
            file: 'src/a.ts',
            newText: 'const x = 1',
            range: {
              start: { line: 2, column: 4 },
              end: { line: 2, column: 10 },
            },
            applicability: 'machineApplicable' as const,
          },
        ],
      }),
    })

    const results = jsonValue(out)
    const deltaResult = results?.find(
      (result) => result.hookName === 'diagnostic-delta',
    )
    expect(deltaResult).toMatchObject({
      validationStatus: 'diagnostic_delta_rejected',
    })
    // The emitted delta shape must fit the declared outputSchema —
    // schema-parsing consumers previously rejected this arm entirely.
    expect(() => runFileChangeHooksParams.outputSchema.parse(out)).not.toThrow()
  })

  test('a diagnostic_delta_passed result parses against the declared outputSchema', async () => {
    const out = await runCapturedHooks({
      files: ['src/a.ts'],
      cwd: '/repo',
      env: { OPENBUFF_DIAGNOSTIC_PREFLIGHT: 'true' },
      diagnosticPreflightEnabled: true,
      hooks: [{ name: 'typecheck', command: 'tsc --noEmit' }],
      runCommand: schemaRunner,
      diagnosticDelta: async () =>
        preflightDiagnosticDelta({
          files: ['src/a.ts'],
          cwd: '/repo',
          runCommand: async () => ({ exitCode: 0 }),
          applyEdit: () => {},
        }),
    })

    const results = jsonValue(out)
    const deltaResult = results?.find(
      (result) => result.hookName === 'diagnostic-delta',
    )
    expect(deltaResult).toMatchObject({
      validationStatus: 'diagnostic_delta_passed',
    })
    expect(() => runFileChangeHooksParams.outputSchema.parse(out)).not.toThrow()
  })
})
