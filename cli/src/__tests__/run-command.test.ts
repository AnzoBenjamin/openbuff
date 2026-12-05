import { Readable, PassThrough } from 'node:stream'
import { describe, expect, test } from 'bun:test'
import { getInitialSessionState } from '@codebuff/common/types/session-state'

import { runHeadlessCommand } from '../commands/run-command'

import type { RunCommandArgs, RunHeadlessDeps } from '../commands/run-command'
import type { OpenbuffClient, PrintModeEvent, RunState } from '@openbuff/sdk'

/**
 * Fully hermetic: every dependency of runHeadlessCommand is injected, so no
 * real client, provider, or stdio is touched. The fake client's `run` drives
 * the injected handleEvent with the scripted events (or throws), so each test
 * asserts on the captured stdout/stderr and the returned exit code.
 */
function makeHarness(options?: {
  events?: PrintModeEvent[]
  throwMessage?: string
  args?: Partial<RunCommandArgs>
  deps?: Partial<RunHeadlessDeps>
  result?: RunState
}) {
  const stdoutChunks: string[] = []
  const stderrLines: string[] = []
  const runCalls: Array<Record<string, unknown>> = []

  const clientStub = {
    run: async (opts: Record<string, unknown>) => {
      runCalls.push(opts)
      if (options?.throwMessage) {
        throw new Error(options.throwMessage)
      }
      const handleEvent = opts.handleEvent as
        | ((event: PrintModeEvent) => void | Promise<void>)
        | undefined
      for (const event of options?.events ?? []) {
        await handleEvent?.(event)
      }
      return options?.result ?? { output: { type: 'lastMessage', value: [] } }
    },
  }

  const deps: RunHeadlessDeps = {
    getClient: async () => clientStub as unknown as OpenbuffClient,
    writeStdout: (chunk) => stdoutChunks.push(chunk),
    writeStderr: (line) => stderrLines.push(line),
    projectRoot: '/injected/project',
    ...options?.deps,
  }

  const args: RunCommandArgs = {
    prompt: 'do the thing',
    json: true,
    ...options?.args,
  }

  return { args, deps, stdoutChunks, stderrLines, runCalls }
}

describe('runHeadlessCommand', () => {
  test.each([undefined, 'fixture run failed'])('awaits index release on success and failure: %s', async (throwMessage) => {
    let release: (() => void) | undefined
    const releasing = new Promise<void>((resolve) => { release = resolve })
    let openedRelease: (() => void) | undefined
    const entered = new Promise<void>((resolve) => { openedRelease = resolve })
    const roots: string[] = []
    const h = makeHarness({ throwMessage, deps: {
      closeIndexStorage: async (root) => {
        roots.push(root)
        openedRelease!()
        await releasing
      },
    } })
    let returned = false
    const running = runHeadlessCommand(h.args, h.deps).then((code) => {
      returned = true
      return code
    })
    await entered
    expect(roots).toEqual(['/injected/project'])
    expect(returned).toBe(false)
    release!()
    expect(await running).toBe(throwMessage ? 1 : 0)
  })

  test('reports index cleanup failure without replacing a delivered success', async () => {
    const h = makeHarness({ deps: { closeIndexStorage: async () => { throw new Error('close failed') } } })
    expect(await runHeadlessCommand(h.args, h.deps)).toBe(0)
    expect(h.stderrLines).toContain('openbuff run: index release failed: close failed')
  })

  test.each(['fresh', 'waived', 'skipped', 'stale', 'reused', 'unfinished', 'missing'] as const)(
    '--require-gate accepts only fresh completed evidence: %s',
    async (scenario) => {
      // The injected client returns a settled run; file context is not used by
      // headless evidence classification.
      const sessionState = getInitialSessionState({} as Parameters<typeof getInitialSessionState>[0])
      const root = sessionState.mainAgentState
      root.runId = 'current-run'
      if (scenario !== 'missing') root.base2GateVerification = {
        version: 1,
        runId: scenario === 'stale' ? 'older-run' : root.runId,
        validation: scenario === 'skipped' ? 'skipped' : scenario === 'reused' ? 'reused' : 'passed',
        review: scenario === 'waived' ? 'waived' : 'passed',
        workRemaining: scenario === 'unfinished',
        snapshotFingerprint: `v3:${'a'.repeat(64)}`,
      }
      const h = makeHarness({
        args: { requireGate: true },
        result: { sessionState, output: { type: 'lastMessage', value: [] }, runOutcome: { termination: 'completed' } },
      })
      expect(await runHeadlessCommand(h.args, h.deps)).toBe(scenario === 'fresh' ? 0 : 1)
      if (scenario !== 'fresh') {
        const last = JSON.parse(h.stdoutChunks.join('').trim().split('\n').at(-1)!)
        expect(last).toMatchObject({ type: 'error', message: expect.stringContaining('--require-gate') })
        expect(last.runOutcome.termination).toBe('completed')
      }
    },
  )
  describe('stdin prompt admission', () => {
    test('delivers exact split UTF-8 input before opening the journal and client', async () => {
      const bytes = Buffer.from('  explain café\nkeep indentation\n')
      let completedInput = false
      const stdin = Readable.from((async function* () {
        yield bytes.subarray(0, 14)
        yield bytes.subarray(14)
        completedInput = true
      })())
      const h = makeHarness({ args: { prompt: '', readFromStdin: true }, deps: {
        stdin, stdinIsTTY: false,
        openRunJournal: () => { expect(completedInput).toBe(true); return undefined },
      } })
      expect(await runHeadlessCommand(h.args, h.deps)).toBe(0)
      expect(h.runCalls[0].prompt).toBe(bytes.toString('utf8'))
    })

    test('does not consume piped bytes when an explicit prompt exists', async () => {
      let read = false
      const stdin = Readable.from((async function* () { read = true; yield 'unselected' })())
      const h = makeHarness({ args: { prompt: 'explicit' }, deps: { stdin, stdinIsTTY: false, openRunJournal: () => undefined } })
      expect(await runHeadlessCommand(h.args, h.deps)).toBe(0)
      expect(h.runCalls[0].prompt).toBe('explicit')
      expect(read).toBe(false)
      stdin.destroy()
    })

    for (const [label, chunks, tty] of [
      ['empty', [], false], ['whitespace', [' \n\t'], false],
      ['invalid UTF-8', [Buffer.from([0xc3, 0x28])], false],
      ['too large', [Buffer.alloc(1_000_001, 65)], false],
      ['interactive', ['must not read'], true],
    ] as const) {
      test(`rejects ${label} stdin before opening state or dispatching`, async () => {
        const h = makeHarness({ args: { prompt: '', readFromStdin: true }, deps: {
          stdin: Readable.from(chunks), stdinIsTTY: tty,
          openRunJournal: () => { throw new Error('journal must not open for rejected input') },
        } })
        let clients = 0
        const client = h.deps.getClient!
        h.deps.getClient = async () => { clients++; return client() }
        expect(await runHeadlessCommand(h.args, h.deps)).toBe(1)
        expect(clients).toBe(0)
        expect(h.runCalls).toEqual([])
        const error = JSON.parse(h.stdoutChunks.join('').trim())
        expect(error.type).toBe('error')
        expect(error.message).toMatch(/prompt|stdin|UTF-8|byte/i)
        expect(h.stderrLines.join('')).not.toContain('journal must not open')
      })
    }

    test.each(['timeout', 'caller'] as const)('interrupts stalled stdin through %s without a run', async (kind) => {
      const input = new PassThrough()
      const abort = new AbortController()
      const h = makeHarness({ args: { prompt: '', readFromStdin: true, ...(kind === 'timeout' ? { timeout: 0.03 } : {}) }, deps: {
        stdin: input, stdinIsTTY: false, signal: abort.signal, openRunJournal: () => undefined,
      } })
      const pending = runHeadlessCommand(h.args, h.deps)
      if (kind === 'caller') abort.abort(new Error('input cancelled'))
      expect(await pending).toBe(1)
      expect(h.runCalls).toEqual([])
      expect(input.destroyed).toBe(true)
      expect(JSON.parse(h.stdoutChunks.join('').trim()).runOutcome.termination).toBe(kind === 'timeout' ? 'deadline_exhausted' : 'cancelled')
    })
  })

  test('resolved failed, exhausted and rejected outcomes fail without an error event', async () => {
    const results: RunState[] = [
      {
        output: { type: 'lastMessage', value: [] },
        runOutcome: {
          termination: 'failed',
          cause: { code: 'failed', message: '' },
        },
      },
      { output: { type: 'error', message: '   ' } },
      {
        output: { type: 'lastMessage', value: [] },
        runOutcome: { termination: 'budget_exhausted' },
      },
      {
        output: { type: 'lastMessage', value: [] },
        runOutcome: { termination: 'step_exhausted' },
      },
      {
        output: { type: 'lastMessage', value: [] },
        runOutcome: { termination: 'cancelled' },
      },
      {
        output: { type: 'lastMessage', value: [] },
        runOutcome: { termination: 'completed' },
        taskAcceptance: { status: 'rejected', oracle: 'fixture' },
      },
    ]
    for (const result of results) {
      const h = makeHarness({
        result,
        deps: { openRunJournal: () => undefined },
      })
      expect(await runHeadlessCommand(h.args, h.deps)).toBe(1)
      const error = JSON.parse(h.stdoutChunks.join('').trim())
      expect(error.type).toBe('error')
      expect(error.message.trim().length).toBeGreaterThan(0)
      if (result.taskAcceptance?.status === 'rejected') {
        expect(error.runOutcome.termination).toBe('completed')
        expect(error.taskAcceptance.status).toBe('rejected')
      }
    }
  })

  test('an accepted recovery succeeds while its failed action stays recorded', async () => {
    const result: RunState = {
      output: { type: 'lastMessage', value: [] },
      runOutcome: { termination: 'completed' },
      taskAcceptance: { status: 'accepted', oracle: 'fixture' },
      actionOutcomes: [
        {
          actionId: 'failed-action',
          attemptId: 'attempt',
          runId: 'run',
          toolName: 'custom',
          basis: { inputHash: 'sha256:fixture' },
          outcome: 'failed',
          effect: { status: 'unobserved', receiptIds: [], confirmedPaths: [] },
        },
      ],
    }
    const h = makeHarness({ result, deps: { openRunJournal: () => undefined } })
    expect(await runHeadlessCommand(h.args, h.deps)).toBe(0)
    expect(result.actionOutcomes?.[0].outcome).toBe('failed')
  })

  test('short JSON events flush before a deferred run completes', async () => {
    let finish!: () => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const deferred = new Promise<void>((resolve) => {
      finish = resolve
    })
    const h = makeHarness({
      deps: {
        openRunJournal: () => undefined,
        getClient: async () =>
          ({
            run: async (options: {
              handleEvent: (event: PrintModeEvent) => void
            }) => {
              options.handleEvent({ type: 'text', text: 'first event' })
              started()
              await deferred
              return { output: { type: 'lastMessage', value: [] } }
            },
          }) as unknown as OpenbuffClient,
      },
    })
    const running = runHeadlessCommand(h.args, h.deps)
    await ready
    try {
      await new Promise((resolve) => setTimeout(resolve, 80))
      expect(h.stdoutChunks.join('')).toBe(
        JSON.stringify({ type: 'text', text: 'first event' }) + '\n',
      )
    } finally {
      finish()
      expect(await running).toBe(0)
    }
  })

  test('short human text flushes before a deferred run completes', async () => {
    let finish!: () => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    const deferred = new Promise<void>((resolve) => {
      finish = resolve
    })
    const h = makeHarness({
      args: { json: false },
      deps: {
        openRunJournal: () => undefined,
        getClient: async () =>
          ({
            run: async (options: {
              handleEvent: (event: PrintModeEvent) => void
            }) => {
              options.handleEvent({ type: 'text', text: 'first text' })
              started()
              await deferred
              return { output: { type: 'lastMessage', value: [] } }
            },
          }) as unknown as OpenbuffClient,
      },
    })
    const running = runHeadlessCommand(h.args, h.deps)
    await ready
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.stdoutChunks.join('')).toBe('first text')
    finish()
    expect(await running).toBe(0)
    expect(h.stdoutChunks.join('')).toBe('first text')
  })
  test('--json emits one ndjson line per event and returns 0', async () => {
    const events: PrintModeEvent[] = [
      { type: 'text', text: 'hello ' },
      { type: 'text', text: 'world' },
    ]
    const h = makeHarness({ events, args: { json: true } })

    const code = await runHeadlessCommand(h.args, h.deps)

    expect(code).toBe(0)
    // stdout carries ONLY ndjson: exactly one JSON.stringify(event) + '\n'
    // line per event (writes are BATCHED, so assert on the JOINED stream),
    // and each line round-trips through JSON.parse.
    expect(h.stdoutChunks.join('')).toEqual(
      events.map((event) => JSON.stringify(event) + '\n').join(''),
    )
    const lines = h.stdoutChunks.join('').split('\n').filter(Boolean)
    expect(lines).toHaveLength(events.length)
    expect(lines.map((line) => JSON.parse(line))).toEqual(events)
    // Human/diagnostic text goes to stderr only.
    expect(h.stderrLines.length).toBeGreaterThan(0)
  })

  test('batches stdout writes without breaking ndjson line integrity', async () => {
    const events: PrintModeEvent[] = Array.from({ length: 100 }, (_, i) => ({
      type: 'text' as const,
      text: `event-${i}`,
    }))
    const h = makeHarness({ events, args: { json: true } })

    const code = await runHeadlessCommand(h.args, h.deps)

    expect(code).toBe(0)
    // Flushed every 32 events plus the final drain: far fewer write calls
    // than events, but never zero.
    expect(h.stdoutChunks.length).toBeGreaterThan(0)
    expect(h.stdoutChunks.length).toBeLessThan(events.length)
    // Content and ordering are unchanged: every ndjson line round-trips.
    const lines = h.stdoutChunks.join('').split('\n').filter(Boolean)
    expect(lines).toHaveLength(events.length)
    expect(lines.map((line) => JSON.parse(line))).toEqual(events)
  })

  test('non-json writes only text event content to stdout', async () => {
    const events: PrintModeEvent[] = [
      { type: 'text', text: 'hello ' },
      {
        type: 'tool_call',
        toolCallId: 'tc-1',
        toolName: 'read_files',
        input: {},
      } as unknown as PrintModeEvent,
      { type: 'text', text: 'world' },
    ]
    const h = makeHarness({ events, args: { json: false } })

    const code = await runHeadlessCommand(h.args, h.deps)

    expect(code).toBe(0)
    expect(h.stdoutChunks.join('')).toBe('hello world')
  })

  test('a throwing client returns 1 and writes an error ndjson line (json)', async () => {
    const h = makeHarness({ throwMessage: 'boom', args: { json: true } })

    const code = await runHeadlessCommand(h.args, h.deps)

    expect(code).toBe(1)
    expect(h.stdoutChunks).toHaveLength(1)
    expect(JSON.parse(h.stdoutChunks.join('').trim())).toMatchObject({
      type: 'error',
      message: 'boom',
      runOutcome: { termination: 'failed' },
    })
    expect(h.stderrLines.some((l) => l.includes('boom'))).toBe(true)
  })

  test('a throwing client returns 1 and writes the error to stderr (non-json)', async () => {
    const h = makeHarness({ throwMessage: 'boom', args: { json: false } })

    const code = await runHeadlessCommand(h.args, h.deps)

    expect(code).toBe(1)
    expect(h.stdoutChunks).toEqual([])
    expect(h.stderrLines.some((l) => l.includes('boom'))).toBe(true)
  })

  test('threads prompt and agentId into client.run (defaulting to the current CLI root)', async () => {
    const h = makeHarness({ args: { prompt: 'fix it', agentId: 'reviewer' } })
    await runHeadlessCommand(h.args, h.deps)
    expect(h.runCalls[0].agent).toBe('reviewer')
    expect(h.runCalls[0].prompt).toBe('fix it')
    expect(h.runCalls[0].cwd).toBe('/injected/project')

    const def = makeHarness({ args: { prompt: 'hi' } })
    await runHeadlessCommand(def.args, def.deps)
    expect(def.runCalls[0].agent).toBe('base2')
  })

  describe('P2-T7 live run journal wiring', () => {
    /**
     * A minimal fake journal with the P2-T7 runIds dash extension and the
     * slice-4 hardening members (forceFlush/recentEvents/eventsOfType), so it
     * satisfies CreatedRunJournal structurally.
     */
    const fakeJournal = () => ({
      append: () => undefined,
      lastEvent: () => undefined,
      events: () => [],
      toolResultFor: () => undefined,
      toolResultForInput: () => undefined,
      flush: () => Promise.resolve(),
      close: () => Promise.resolve(),
      pruneRuns: () => undefined,
      maintain: () => ({ prunedRunCount: 0, vacuumed: false }),
      runIds: () => [],
      runSummaries: () => [],
      forceFlush: async () => {},
      recentEvents: () => [],
      eventsOfType: () => [],
    })

    test('the opened journal is threaded as BOTH journalWriter and journalReader, then closed', async () => {
      const journal = fakeJournal()
      const openedPaths: string[] = []
      let closeCount = 0
      const h = makeHarness({
        deps: {
          openRunJournal: (journalPath) => {
            openedPaths.push(journalPath)
            return journal as unknown as ReturnType<typeof fakeJournal>
          },
          journalPath: '/injected/run-journal.db',
        },
      })
      // Track close via the object the opener returned.
      const originalClose = (journal as { close: () => Promise<void> }).close
      ;(journal as { close: () => Promise<void> }).close = () => {
        closeCount += 1
        return originalClose()
      }

      const code = await runHeadlessCommand(h.args, h.deps)

      expect(code).toBe(0)
      expect(openedPaths).toEqual(['/injected/run-journal.db'])
      // The SAME object identity serves both sides of the SDK journal seam.
      expect(h.runCalls[0].journalWriter).toBe(journal)
      expect(h.runCalls[0].journalReader).toBe(journal)
      // The run's promise-chain end is the cleanup seam.
      expect(closeCount).toBe(1)
    })

    test('a fail-open opener (undefined) runs WITHOUT journaling and never throws', async () => {
      const h = makeHarness({
        deps: {
          openRunJournal: () => undefined,
          journalPath: '/unopenable/run-journal.db',
        },
      })

      const code = await runHeadlessCommand(h.args, h.deps)

      // Fail-open: the run still completes 0 and carries NO journal fields.
      expect(code).toBe(0)
      expect('journalWriter' in h.runCalls[0]).toBe(false)
      expect('journalReader' in h.runCalls[0]).toBe(false)
      expect(h.stderrLines.join('')).toContain('continuing without journaling')
    })

    test('an opener that throws is contained: fail-open, never crash the run', async () => {
      // Even a throwing opener (a custom seam) must never crash the run:
      // the command catches, warns once, and proceeds WITHOUT journaling.
      const h = makeHarness({
        deps: {
          openRunJournal: () => {
            throw new Error('boom')
          },
          journalPath: '/x/run-journal.db',
        },
      })
      const code = await runHeadlessCommand(h.args, h.deps)
      expect(code).toBe(0)
      expect('journalWriter' in h.runCalls[0]).toBe(false)
      expect('journalReader' in h.runCalls[0]).toBe(false)
      expect(h.stderrLines.join('')).toContain('continuing without journaling')
      expect(h.stderrLines.join('')).toContain('boom')
    })
  })

  describe('timeout (--timeout)', () => {
    /**
     * A client stub whose run hangs forever until its signal aborts, then
     * rejects with the abort reason — the shape a real SDK run has when the
     * deadline (or an external signal) cancels it.
     */
    const hangingClient = {
      run: async (opts: Record<string, unknown>) => {
        return new Promise<never>((_resolve, reject) => {
          const signal = opts.signal as AbortSignal | undefined
          signal?.addEventListener('abort', () => {
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : new Error(String(signal.reason ?? 'aborted')),
            )
          })
        })
      },
    }

    const makeTimeoutHarness = (deps: Partial<RunHeadlessDeps> = {}) => {
      const stdoutChunks: string[] = []
      const stderrLines: string[] = []
      const runCalls: Array<Record<string, unknown>> = []
      return {
        stdoutChunks,
        stderrLines,
        runCalls,
        deps: {
          getClient: async () => {
            return {
              run: async (opts: Record<string, unknown>) => {
                runCalls.push(opts)
                return hangingClient.run(opts)
              },
            } as unknown as OpenbuffClient
          },
          writeStdout: (chunk: string) => {
            stdoutChunks.push(chunk)
          },
          writeStderr: (line: string) => {
            stderrLines.push(line)
          },
          projectRoot: '/injected/project',
          ...deps,
        },
      }
    }

    test('aborts a hung run after the deadline: exit 1 with a clean ndjson error event', async () => {
      // The parser restricts --timeout to whole seconds, but the command
      // accepts any positive number of seconds, so tests use a fractional
      // 0.05s deadline to keep the suite fast.
      const t = makeTimeoutHarness()

      const code = await runHeadlessCommand(
        { prompt: 'hang', json: true, timeout: 0.05 },
        t.deps,
      )

      expect(code).toBe(1)
      // stdout stays strictly ndjson: exactly one error line.
      const lines = t.stdoutChunks.join('').split('\n').filter(Boolean)
      expect(lines).toHaveLength(1)
      expect(JSON.parse(lines[0])).toMatchObject({
        type: 'error',
        message: expect.stringContaining('timed out'),
        runOutcome: { termination: 'deadline_exhausted' },
      })
      expect(t.stderrLines.join('')).toContain('timed out')
    })

    test('non-json mode reports the timeout on stderr only', async () => {
      const t = makeTimeoutHarness()

      const code = await runHeadlessCommand(
        { prompt: 'hang', json: false, timeout: 0.05 },
        t.deps,
      )

      expect(code).toBe(1)
      expect(t.stdoutChunks).toEqual([])
      expect(t.stderrLines.join('')).toContain('timed out')
    })

    test('a run finishing before the deadline still succeeds', async () => {
      const h = makeHarness({
        events: [{ type: 'text', text: 'done' }],
        args: { json: true, timeout: 30 },
      })

      const code = await runHeadlessCommand(h.args, h.deps)

      expect(code).toBe(0)
      expect(JSON.parse(h.stdoutChunks.join('').trim())).toEqual({
        type: 'text',
        text: 'done',
      })
    })

    test('delayed client setup retains the original numeric deadline', async () => {
      let release!: () => void
      const waiting = new Promise<void>(resolve => { release = resolve })
      const h = makeHarness({ args: { timeout: 1 } })
      const client = await h.deps.getClient!()
      let entered = 0
      h.deps.getClient = async () => { entered = performance.now(); await waiting; return client }
      const before = performance.now()
      const pending = runHeadlessCommand(h.args, h.deps)
      await new Promise(resolve => setTimeout(resolve, 30))
      release()
      expect(await pending).toBe(0)
      const seed = h.runCalls[0].runDeadline as import('@openbuff/sdk').RootDeadlineSeed
      expect(seed.deadline.kind).toBe('finite')
      if (seed.deadline.kind !== 'finite') throw new Error('Expected a finite CLI deadline')
      expect(seed.deadline.expiresAtMs).toBeGreaterThanOrEqual(before + 1000)
      expect(seed.deadline.expiresAtMs).toBeLessThanOrEqual(entered + 1000)
      expect(seed.sampledAtMs).toBeLessThanOrEqual(entered)
      expect(h.runCalls[0].runTimeoutMs).toBeUndefined()
    })

    test('the run receives a signal when a timeout is set (none before this change)', async () => {
      const h = makeHarness({ args: { prompt: 'hi' } })
      await runHeadlessCommand(h.args, h.deps)
      expect(h.runCalls[0].signal).toBeUndefined()
      expect(h.runCalls[0].runDeadline).toBeUndefined()

      const t = makeTimeoutHarness()
      // Fractional deadline (the suite's fast-deadline pattern): a whole-second
      // 30 would outlive bun's 5s test timeout on a hanging client.
      await runHeadlessCommand(
        { prompt: 'hi', json: false, timeout: 0.05 },
        t.deps,
      )
      expect(t.runCalls[0].signal).toBeInstanceOf(AbortSignal)
    })

    test('an injected deps.signal still aborts the run when a timeout is also set', async () => {
      const external = new AbortController()
      const t = makeTimeoutHarness({ signal: external.signal })

      const pending = runHeadlessCommand(
        { prompt: 'hang', json: true, timeout: 30 },
        t.deps,
      )
      // Let the run start, then cancel from the external signal.
      await new Promise((resolve) => setTimeout(resolve, 10))
      external.abort(new Error('client hangup'))
      const code = await pending

      expect(code).toBe(1)
      const lines = t.stdoutChunks.join('').split('\n').filter(Boolean)
      expect(JSON.parse(lines[lines.length - 1])).toMatchObject({
        type: 'error',
        message: 'client hangup',
        runOutcome: { termination: 'cancelled' },
      })
    })
  })
})
