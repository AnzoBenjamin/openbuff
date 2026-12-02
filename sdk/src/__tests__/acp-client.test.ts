import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { Readable, Writable } from 'node:stream'

import {
  AgentSideConnection,
  ndJsonStream,
} from '@agentclientprotocol/sdk'

import {
  AcpRemoteBackend,
  acpSessionUpdateToPrintModeEvents,
} from '../client/acp-client'
import type { ActiveRun } from '../client/acp-client'
import { OpenbuffClient } from '../client'
import { serveAcpOverSocket } from '../serve/socket-listener'
import type { AcpPromptHandler } from '../services/acp/acp-agent'

import type { ClientBackend } from '../client/backend'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { Agent, SessionUpdate } from '@agentclientprotocol/sdk'
import type { RunState } from '../run-state'
import type { AgentOutput } from '@codebuff/common/types/session-state'

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting.')
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
}

/** Builds an in-memory duplex ACP stream pair linking backend<->agent. */
function inMemoryAcpPair(
  overrides?: (connection: AgentSideConnection) => Partial<Agent>,
  timeoutMs?: number,
) {
  const clientToAgent = new PassThrough()
  const agentToClient = new PassThrough()
  const agentStream = ndJsonStream(
    Writable.toWeb(clientToAgent) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(agentToClient) as unknown as ReadableStream<Uint8Array>,
  )
  const clientStream = ndJsonStream(
    Writable.toWeb(agentToClient) as unknown as WritableStream<Uint8Array>,
    Readable.toWeb(clientToAgent) as unknown as ReadableStream<Uint8Array>,
  )
  // A real agent side: emits text + tool_call + tool_call_update + cost updates.
  void new AgentSideConnection(
    (conn) => ({
      initialize: () => ({
        protocolVersion: 1,
        agentCapabilities: { loadSession: true },
        authMethods: [],
      }),
      newSession: () => ({ sessionId: 'session-1' }),
      authenticate: () => {
        throw new Error('no auth')
      },
      loadSession: async () => ({}),
      prompt: async (params: { sessionId: string; prompt: unknown[] }) => {
        const sid = params.sessionId
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'hello ' },
          },
        })
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'read_files',
            status: 'pending',
            rawInput: { path: 'a.ts' },
          },
        })
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'in_progress',
          },
        })
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'completed',
            // ToolCallContent text blocks are wrapped: { type: 'content',
            // content: <ContentBlock> } (the raw { type:'text' } arm is not a
            // valid tool_call_update content item).
            content: [
              { type: 'content', content: { type: 'text', text: 'read ok' } },
            ],
          },
        })
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'world' },
          },
        })
        // usage_update's `used`/`size` are REQUIRED by the SDK's zod schema
        // (the notification is dropped on parse failure); `cost` is optional.
        // The backend accumulates cost.amount onto the finish event's totalCost.
        await conn.sessionUpdate({
          sessionId: sid,
          update: {
            sessionUpdate: 'usage_update',
            used: 100,
            size: 1000,
            cost: { amount: 0.5, currency: 'USD' },
          } as SessionUpdate,
        })
        return { stopReason: 'end_turn' }
      },
      cancel: async () => {},
      ...overrides?.(conn),
    }),
    agentStream,
  )
  const backend = new AcpRemoteBackend({ kind: 'stream', stream: clientStream, timeoutMs })
  return {
    backend,
    disconnect() {
      clientToAgent.destroy()
      agentToClient.destroy()
    },
  }
}

describe('AcpRemoteBackend (in-memory ACP roundtrip)', () => {
  test('a legacy server never receives a prompt with a required PLAN authority', async () => {
    let prompts = 0
    const { backend, disconnect } = inMemoryAcpPair(() => ({
      prompt: async () => { prompts++; return { stopReason: 'end_turn' } },
    }))
    try {
      const client = new OpenbuffClient({ backend })
      const plan = await client.run({ agent: 'base2-plan', prompt: 'do not send', runAuthority: 'plan' })
      expect(plan.runOutcome?.cause?.code).toBe('remote_plan_authority_unavailable')
      expect(prompts).toBe(0)
      const review = await client.run({ agent: 'base2', prompt: 'do not send', advisoryReview: { kind: 'commits', base: 'release' } })
      expect(review.runOutcome?.cause?.code).toBe('remote_advisory_review_unavailable')
      expect(review.advisoryReview?.status).toBe('evidence_gap')
      expect(prompts).toBe(0)
      const serverOwned = await client.run({ agent: 'base2', prompt: 'server-owned control' })
      expect(serverOwned.runOutcome?.termination).toBe('completed')
      expect(prompts).toBe(1)
    } finally {
      await backend.close()
      disconnect()
    }
  })
  for (const stage of ['initialize', 'newSession', 'loadSession'] as const) {
    test(`bounds a stalled ${stage} and never publishes late session state`, async () => {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const block = async () => { entered.resolve(); await resume.promise }
      const { backend, disconnect } = inMemoryAcpPair(() => ({
        ...(stage === 'initialize' ? { initialize: async () => { await block(); return { protocolVersion: 1 } } } : {}),
        ...(stage === 'newSession' ? { newSession: async () => { await block(); return { sessionId: 'late' } } } : {}),
        ...(stage === 'loadSession' ? { loadSession: async () => { await block(); return {} } } : {}),
      }), 150)
      try {
        const setup = stage === 'loadSession' ? backend.attach('saved') : backend.prepareSession()
        const rejected = expect(setup).rejects.toThrow(/timed out.*session setup/i)
        await entered.promise
        await rejected
        resume.resolve()
        expect(backend.currentSessionId).toBe(stage === 'loadSession' ? 'saved' : undefined)
        await backend.close()
      } finally {
        resume.resolve()
        disconnect()
      }
    })
  }

  test('holds one run slot from setup through finish without crossing sinks or sending stale cancellation', async () => {
    const initialized = Promise.withResolvers<void>()
    const releaseSetup = Promise.withResolvers<void>()
    const prompting = Promise.withResolvers<void>()
    const releasePrompt = Promise.withResolvers<void>()
    const finishing = Promise.withResolvers<void>()
    const releaseFinish = Promise.withResolvers<void>()
    const cancelled: string[] = []
    let prompts = 0
    const { backend, disconnect } = inMemoryAcpPair((connection) => ({
      initialize: async () => {
        initialized.resolve()
        await releaseSetup.promise
        return { protocolVersion: 1 }
      },
      prompt: async ({ sessionId }) => {
        prompts++
        prompting.resolve()
        const update = (id: string, text: string) => connection.sessionUpdate({
          sessionId: id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
        })
        await update(sessionId, 'before ')
        await releasePrompt.promise
        await update('other-session', 'ignore')
        await update(sessionId, 'after')
        return { stopReason: 'end_turn' }
      },
      cancel: async ({ sessionId }) => { cancelled.push(sessionId) },
    }))
    const controller = new AbortController()
    const firstEvents: PrintModeEvent[] = []
    const secondEvents: PrintModeEvent[] = []
    const first = backend.run({
      agent: 'base', prompt: 'first', signal: controller.signal,
      handleEvent: async (event) => {
        firstEvents.push(event)
        if (event.type === 'finish') {
          finishing.resolve()
          await releaseFinish.promise
        }
      },
    })
    const expectBusy = async () => {
      const contender = new AbortController()
      const second = await backend.run({
        agent: 'base', prompt: 'second', signal: contender.signal,
        handleEvent: (event) => { secondEvents.push(event) },
      })
      contender.abort()
      expect(second.runOutcome).toMatchObject({ termination: 'failed', cause: { code: 'prompt_in_flight' } })
    }
    try {
      await initialized.promise
      await expectBusy()
      releaseSetup.resolve()
      await prompting.promise
      await expectBusy()
      releasePrompt.resolve()
      await finishing.promise
      await expectBusy()
      controller.abort() // The remote prompt has settled; only the finish sink is still pending.
      releaseFinish.resolve()
      expect((await first).output).toEqual({ type: 'lastMessage', value: [{ type: 'text', text: 'before after' }] })
      expect(firstEvents.map((event) => event.type)).toEqual(['text', 'text', 'finish'])
      expect(secondEvents).toEqual([])
      expect(prompts).toBe(1)
      expect((await backend.run({ agent: 'base', prompt: 'third' })).runOutcome?.termination).toBe('completed')
      expect(cancelled).toEqual([])
    } finally {
      releaseSetup.resolve()
      releasePrompt.resolve()
      releaseFinish.resolve()
      await first
      disconnect()
      await backend.close()
    }
  })

  test('an abort during setup sends neither a prompt nor a session cancellation', async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const calls: string[] = []
    const { backend, disconnect } = inMemoryAcpPair(() => ({
      newSession: async () => {
        entered.resolve()
        await resume.promise
        return { sessionId: 'fixture-session' }
      },
      prompt: async () => { calls.push('prompt'); return { stopReason: 'end_turn' } },
      cancel: async () => { calls.push('cancel') },
    }))
    const controller = new AbortController()
    const pending = backend.run({ agent: 'base', prompt: 'cancelled', signal: controller.signal })
    try {
      await entered.promise
      controller.abort()
      resume.resolve()
      expect((await pending).runOutcome?.termination).toBe('cancelled')
      await backend.prepareSession()
      expect((await backend.run({ agent: 'base', prompt: 'next' })).runOutcome?.termination).toBe('completed')
      expect(calls).toEqual(['prompt'])
    } finally {
      resume.resolve()
      disconnect()
      await backend.close()
    }
  })

  test('maps session/update notifications to PrintModeEvents and finishes', async () => {
    const { backend } = inMemoryAcpPair()
    const events: PrintModeEvent[] = []
    let streamed = ''
    const streamChunks: string[] = []
    const result = await backend.run({
      agent: 'base',
      prompt: 'hi',
      handleStreamChunk: (chunk) => {
        if (typeof chunk === 'string') streamChunks.push(chunk)
      },
      handleEvent: (e) => {
        events.push(e)
        if (e.type === 'text') streamed += e.text
      },
    })
    // session/update notifications race the prompt resolution on the wire, so
    // wait for the streamed text before asserting on it.
    await waitFor(() => streamed.includes('world'))
    expect(streamChunks.join('')).toBe('hello world')
    expect(result.output.type).toBe('lastMessage')
    if (result.output.type === 'lastMessage') {
      expect(result.output.value).toEqual([
        { type: 'text', text: 'hello world' },
      ])
    }
    const types = events.map((e) => e.type)
    expect(types).toContain('text')
    expect(types).toContain('tool_call')
    expect(types).toContain('tool_start')
    expect(types).toContain('tool_result')
    expect(types).toContain('finish')
    const toolResult = events.find((e) => e.type === 'tool_result')
    expect(toolResult && 'toolName' in toolResult && toolResult.toolName).toBe(
      'read_files',
    )
    // The usage_update notification races the prompt resolution: finish is
    // emitted when prompt() returns, so wait for the cost to land first.
    await waitFor(
      () =>
        events.some(
          (e) => e.type === 'finish' && (e as { totalCost?: number }).totalCost === 0.5,
        ),
    )
    const finish = events.find((e) => e.type === 'finish')
    expect(
      finish && 'totalCost' in finish && finish.totalCost,
    ).toBeCloseTo(0.5)
  })
})

describe('OpenbuffClient backend seam', () => {
  test('dispatches to an injected backend (not the in-process run)', async () => {
    const seen: Array<unknown> = []
    const backend: ClientBackend = {
      run: async (options) => {
        seen.push(options)
        await options.handleEvent?.({ type: 'text', text: 'remote' })
        // The backend seam resolves a RunState; sessionState is optional.
        return {
          output: { type: 'lastMessage', value: 'remote' },
        } as unknown as RunState
      },
    }
    const events: PrintModeEvent[] = []
    const client = new OpenbuffClient({
      backend,
      handleEvent: (e) => {
        events.push(e)
      },
    })
    const result: RunState = await client.run({ agent: 'base', prompt: 'x' })
    expect(seen).toHaveLength(1)
    expect(result.output).toMatchObject({
      type: 'lastMessage',
      value: 'remote',
    })
    expect(events.map((e) => e.type)).toContain('text')
  })

  test('exposes the backend via the `backend` getter', () => {
    const backend: ClientBackend = {
      run: async () =>
        ({
          output: { type: 'lastMessage', value: '' },
        }) as unknown as RunState,
    }
    const client = new OpenbuffClient({ backend })
    expect(client.backend).toBe(backend)
  })
})

describe('acpSessionUpdateToPrintModeEvents (pure mapper)', () => {
  const freshRun = (): ActiveRun => ({
    options: { agent: 'base', prompt: '' },
    text: '',
    totalCost: 0,
    toolNames: new Map<string, string>(),
    statuses: new Map<string, string>(),
  })

  test('maps a text chunk', () => {
    const run = freshRun()
    const events = acpSessionUpdateToPrintModeEvents(
      {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'abc' },
      },
      run,
    )
    expect(events).toEqual([{ type: 'text', text: 'abc' }])
    expect(run.text).toBe('abc')
  })

  test('maps a thought chunk to reasoning_delta', () => {
    const run = freshRun()
    const events = acpSessionUpdateToPrintModeEvents(
      {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'thinking' },
      },
      run,
    )
    expect(events).toEqual([
      {
        type: 'reasoning_delta',
        text: 'thinking',
        runId: '',
        ancestorRunIds: [],
      },
    ])
  })

  test('maps tool_call then failed tool_call_update to an error tool_result', () => {
    const run = freshRun()
    acpSessionUpdateToPrintModeEvents(
      {
        sessionUpdate: 'tool_call',
        toolCallId: 't9',
        title: 'write_file',
        status: 'pending',
        rawInput: { path: 'b.ts' },
      },
      run,
    )
    const events = acpSessionUpdateToPrintModeEvents(
      {
        sessionUpdate: 'tool_call_update',
        toolCallId: 't9',
        status: 'failed',
        content: [
          { type: 'content', content: { type: 'text', text: 'boom' } },
        ],
      },
      run,
    )
    expect(events).toEqual([
      {
        type: 'tool_result',
        toolCallId: 't9',
        toolName: 'write_file',
        output: [{ type: 'json', value: { errorMessage: 'boom' } }],
      },
    ])
  })

  test('ignores unknown update kinds', () => {
    const run = freshRun()
    const events = acpSessionUpdateToPrintModeEvents(
      { sessionUpdate: 'plan', entries: [] } as never,
      run,
    )
    expect(events).toEqual([])
  })
})

// process.geteuid is undefined on Windows: the socket roundtrip is unix-only.
const describeUnix =
  typeof process.geteuid === 'function' ? describe : describe.skip

describeUnix('AcpRemoteBackend over a real SEC-4 socket', () => {
  let dir: string
  const servers: Array<{ close: () => Promise<void> }> = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'acp-client-'))
    chmodSync(dir, 0o700)
  })

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close()
    rmSync(dir, { recursive: true, force: true })
  })

  for (const mode of ['timeout', 'disconnect', 'close'] as const) {
    test(`settles and tears down registered socket setup on ${mode}`, async () => {
      const socketPath = join(dir, 'setup.sock')
      const connected = Promise.withResolvers<void>()
      const peer = Promise.withResolvers<void>()
      const listener = createServer((socket) => {
        socket.on('error', () => {})
        socket.once('close', peer.resolve)
        socket.on('data', () => {
          connected.resolve()
          if (mode === 'disconnect') socket.destroy()
        })
      })
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject)
        listener.listen(socketPath, resolve)
      })
      const backend = new AcpRemoteBackend({ kind: 'socket', socketPath, token: 'setup-control', timeoutMs: mode === 'timeout' ? 150 : 10_000 })
      const expected = {
        timeout: /timed out.*session setup/i,
        disconnect: /closed.*server status and serve token/i,
        close: /backend is closed/i,
      }[mode]
      try {
        const preparing = backend.prepareSession({ cwd: dir })
        // Register a rejection handler immediately without awaiting Bun's
        // rejection matcher before we have released the close gate.
        void preparing.catch(() => {})
        if (mode === 'close') {
          await connected.promise
          await backend.close()
        }
        await expect(preparing).rejects.toThrow(expected)
        expect(backend.currentSessionId).toBeUndefined()
        await peer.promise
      } finally {
        await backend.close()
        await new Promise<void>((resolve) => listener.close(() => resolve()))
      }
    })
  }

  test('runs a prompt against serveAcpOverSocket and streams text back', async () => {
    const socketPath = join(dir, 'x.sock')
    const token = 'secret'
    const promptHandler: AcpPromptHandler = async (input) => {
      // Fire-and-forget the chunks: awaiting each `update` would deadlock the
      // prompt against the real bridge (the agent's sessionUpdate notification
      // can't flush until the client's prompt request resolves). The client
      // accumulates them asynchronously and the test waits on the stream.
      void input.update('chunk-one ')
      void input.update('chunk-two')
      return { stopReason: 'end_turn' }
    }
    let listening = false
    servers.push(
      serveAcpOverSocket({
        promptHandler,
        socketPath,
        token,
        onListening: () => {
          listening = true
        },
      }),
    )
    await waitFor(() => listening)

    const backend = new AcpRemoteBackend({
      kind: 'socket',
      socketPath,
      token,
    })
    const events: PrintModeEvent[] = []
    let streamed = ''
    const result = await backend.run({
      agent: 'base',
      prompt: 'hi',
      cwd: dir,
      handleEvent: (e) => {
        events.push(e)
        if (e.type === 'text') streamed += e.text
      },
    })
    // session/update notifications race the prompt resolution on the wire, so
    // wait for the streamed text before asserting on it.
    await waitFor(() => streamed.includes('chunk-two'))
    expect(result.output.type).toBe('lastMessage')
    if (result.output.type === 'lastMessage') {
      expect(result.output.value).toEqual([
        { type: 'text', text: 'chunk-one chunk-two' },
      ])
    }
    expect(streamed).toContain('chunk-one')
    expect(streamed).toContain('chunk-two')

    // Give the final session/update notification a turn to flush through
    // handleEvent before detach() releases the connection (the prompt
    // resolves before the last text frame is necessarily processed).
    await new Promise<void>((resolve) => setTimeout(resolve, 10))
    // detach() returns the live session id and releases the connection.
    const sessionId = await backend.detach()
    expect(typeof sessionId).toBe('string')
    // close() is idempotent and never throws.
    await backend.close()
    await backend.close()
  })

  test('rejects a run after close()', async () => {
    const backend = new AcpRemoteBackend({
      kind: 'socket',
      socketPath: join(dir, 'none.sock'),
      token: 't',
    })
    await backend.close()
    const result = await backend.run({ agent: 'base', prompt: 'x' })
    expect(result.output.type).toBe('error')
  })
})
