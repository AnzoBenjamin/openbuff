import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
} from '@agentclientprotocol/sdk'
import {
  MAX_COORDINATION_BATCH,
  MAX_COORDINATION_TEXT,
} from '@codebuff/common/types/agent-coordination'

import {
  AcpRemoteBackend,
  type AcpCoordinationOwnerRecord,
  type AcpCoordinationOwnerStore,
} from '../client/acp-client'
import { bindRunSteering } from '../run-steering'
import {
  ACTIVITY_METHOD,
  servedActivityReplySchema,
} from '@codebuff/common/types/served-activity'
import { runServe } from '../serve/serve'
import { COORDINATION_TASKS_INIT_META, coordinationTaskPromptMeta, readOwnerProof } from '../services/acp/coordination'
import { AcpSessionData } from '../services/acp/session-data'
import { CoordinationHost } from '../services/coordination-session'

import type { Socket } from 'node:net'
import type { ServeBridgeClient } from '../serve/bridge'
import type { CoordinationControl } from '@codebuff/common/types/agent-coordination'

const METHOD = '_openbuff.dev/coordination'
const OFFER = { 'openbuff.dev': { coordination: 1 } }
const TOKEN = 'test-socket-token'
const DONE = { output: { type: 'lastMessage' as const, value: [] } }

const describeUnix =
  typeof process.geteuid === 'function' ? describe : describe.skip

describeUnix('Authenticated ACP coordination', () => {
  let directory: string
  let socketPath: string
  let workspace: string
  let host: CoordinationHost
  const sockets: Socket[] = []
  const backends: AcpRemoteBackend[] = []
  let server: ReturnType<typeof runServe> | undefined

  beforeEach(() => {
    directory = mkdtempSync(join(realpathSync(tmpdir()), 'acp-coord-'))
    socketPath = join(directory, 'serve.sock')
    workspace = join(directory, 'workspace')
    mkdirSync(workspace)
    host = new CoordinationHost({ path: join(directory, 'coordination.json') })
  })

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy()
    for (const backend of backends.splice(0)) await backend.close()
    await server?.close()
    server = undefined
    rmSync(directory, { recursive: true, force: true })
  })

  function start(
    run: ServeBridgeClient['run'] = async () => DONE,
    enabled = true,
  ) {
    server = runServe({
      projectRoot: directory,
      client: { run },
      sessionData: new AcpSessionData(),
      transport: { kind: 'socket', socketPath, token: TOKEN },
      ...(enabled ? { coordinationHost: host } : {}),
    })
  }

  async function rawPeer(offer = true, tasks = false) {
    const socket = connect(socketPath)
    sockets.push(socket)
    socket.write(
      `${JSON.stringify({ type: 'openbuff.serve.auth', token: TOKEN })}\n`,
    )
    const client = new ClientSideConnection(
      () => ({
        requestPermission: async () => {
          throw new Error('unexpected permission request')
        },
        sessionUpdate: async () => {},
      }),
      ndJsonStream(
        Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
        Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
      ),
    )
    const initialized = await client.initialize({
      protocolVersion: PROTOCOL_VERSION,
      ...(offer ? { _meta: tasks ? COORDINATION_TASKS_INIT_META : OFFER } : {}),
    })
    return { client, initialized }
  }

  function backend(store?: AcpCoordinationOwnerStore) {
    const instance = new AcpRemoteBackend({
      kind: 'socket',
      socketPath,
      token: TOKEN,
      ...(store ? { coordinationOwnerStore: () => store } : {}),
    })
    backends.push(instance)
    return instance
  }

  const newSession = (client: ClientSideConnection, cwd = workspace) =>
    client.newSession({ cwd, mcpServers: [] })
  const control = (
    client: ClientSideConnection,
    sessionId: string,
    request: CoordinationControl,
  ) => client.extMethod(METHOD, { sessionId, request })

  test('requires proof from the creator, rejects spoofed scope, and binds the real workspace', async () => {
    const runs: (string | undefined)[] = []
    start(async (options) => {
      runs.push(options.coordination?.id)
      expect(options.cwd).toBe(workspace)
      return DONE
    })
    const alias = join(directory, 'alias')
    symlinkSync(workspace, alias, 'dir')
    const { client: owner, initialized } = await rawPeer()
    expect(initialized._meta).toEqual(OFFER)
    const { sessionId, _meta } = await newSession(owner, alias)
    const ownSnapshot = await control(owner, sessionId, { op: 'snapshot' })
    expect(ownSnapshot).toMatchObject({
      status: 'ok',
      snapshot: {
        id: sessionId,
        label: expect.stringMatching(/^workspace · /),
      },
    })
    const proof = (
      _meta?.['openbuff.dev'] as { coordination?: { ownerProof?: string } }
    )?.coordination?.ownerProof
    expect(proof).toMatch(/^[0-9a-f]{64}$/)
    expect(host.ownerProof(sessionId)).toMatch(/^[0-9a-f]{64}$/)
    expect(host.ownerProof(sessionId)).not.toBe(proof)
    expect(JSON.stringify(ownSnapshot)).not.toContain(proof!)

    const { client: stranger } = await rawPeer()
    const load = { sessionId, cwd: workspace, mcpServers: [] }
    await expect(stranger.loadSession(load)).rejects.toMatchObject({
      code: -32602,
    })
    await expect(
      stranger.loadSession({
        ...load,
        _meta: {
          'openbuff.dev': {
            coordination: { ownerProof: host.ownerProof(sessionId) },
          },
        },
      }),
    ).rejects.toMatchObject({ code: -32602 })
    await expect(
      stranger.loadSession({ ...load, cwd: directory, _meta }),
    ).rejects.toMatchObject({ code: -32602 })
    await expect(
      control(stranger, sessionId, { op: 'snapshot' }),
    ).rejects.toMatchObject({ code: -32602 })
    await expect(
      stranger.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'forged' }],
      }),
    ).rejects.toMatchObject({ code: -32602 })
    expect(runs).toHaveLength(0)

    for (const request of [
      { op: 'snapshot', source: 'forged' },
      {
        op: 'send',
        peer: sessionId,
        kind: 'handoff',
        text: 'x'.repeat(MAX_COORDINATION_TEXT + 1),
      },
      { op: 'read', ids: Array(MAX_COORDINATION_BATCH + 1).fill('notice') },
      { op: 'invite', grants: ['message', 'message'] },
      { op: 'wait', revision: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      await expect(
        owner.extMethod(METHOD, { sessionId, request }),
      ).rejects.toMatchObject({ code: -32602 })
    }
    await expect(
      owner.extMethod(`${METHOD}/snapshot`, { sessionId }),
    ).rejects.toMatchObject({ code: -32601 })

    // Same authenticated proof, a new connection: authority moves without echoing the secret.
    expect(await stranger.loadSession({ ...load, _meta })).toEqual({})
    await expect(owner.loadSession({ ...load, _meta })).rejects.toMatchObject({
      code: -32602,
    })
    await expect(owner.prompt({ sessionId, prompt: [] })).rejects.toMatchObject(
      { code: -32602 },
    )
    await expect(
      control(owner, sessionId, { op: 'role', role: 'lead' }),
    ).rejects.toMatchObject({ code: -32602 })
    expect(await stranger.prompt({ sessionId, prompt: [] })).toMatchObject({
      stopReason: 'end_turn',
    })
    expect(runs).toEqual([sessionId])
  })

  test('takes at most one wait, aborts it on ownership switch, and ignores stale cancel', async () => {
    let started!: (signal: AbortSignal) => void
    let finish!: () => void
    const running = new Promise<AbortSignal>((resolve) => {
      started = resolve
    })
    const finished = new Promise<void>((resolve) => {
      finish = resolve
    })
    start(async ({ signal }) => {
      started(signal!)
      await finished
      return DONE
    })
    const { client: old } = await rawPeer()
    const { client: current } = await rawPeer()
    const { sessionId, _meta } = await newSession(old)
    const initial = await control(old, sessionId, { op: 'snapshot' })
    const revision = (initial.snapshot as { revision: number }).revision
    const displaced = control(old, sessionId, { op: 'wait', revision }).catch(
      (error: unknown) => error,
    )
    expect(await control(old, sessionId, { op: 'wait', revision })).toEqual({
      status: 'unavailable',
    })
    await current.loadSession({
      sessionId,
      cwd: workspace,
      mcpServers: [],
      _meta,
    })
    expect(await displaced).toMatchObject({ code: -32602 })
    const prompt = current.prompt({ sessionId, prompt: [] })
    try {
      const signal = await running
      await old.cancel({ sessionId })
      // A request on the old connection establishes that it handled the notification first.
      await expect(
        control(old, sessionId, { op: 'snapshot' }),
      ).rejects.toMatchObject({ code: -32602 })
      expect(signal.aborted).toBe(false)
    } finally {
      finish()
    }
    expect((await prompt).stopReason).toBe('end_turn')
  })

  test('links two socket backends before prompting, waits for mail, and reattaches after restart', async () => {
    let prompts = 0
    start(async () => {
      prompts++
      return DONE
    })
    let saved: AcpCoordinationOwnerRecord | undefined
    const owner = {
      key: 'fixture-chat',
      read: () => saved,
      save: (record: AcpCoordinationOwnerRecord) => {
        saved = record
      },
    }
    const a = backend(owner)
    const b = backend()
    const [snap, invite] = await Promise.all([
      a.coordinate({ op: 'snapshot' }, { cwd: workspace }),
      a.coordinate(
        { op: 'invite', grants: ['observe', 'message'] },
        { cwd: workspace },
      ),
    ])
    expect(invite.code).toBeDefined()
    expect(a.currentSessionId).toBe(snap.snapshot?.id)
    expect(
      await b.coordinate(
        { op: 'link', code: invite.code! },
        { cwd: workspace },
      ),
    ).toEqual({ status: 'ok' })
    const aState = (await a.coordinate({ op: 'snapshot' })).snapshot!
    expect(aState.peers.map(({ id }) => id)).toEqual([b.currentSessionId!])
    const wait = a.coordinate({ op: 'wait', revision: aState.revision })
    expect(
      await b.coordinate({
        op: 'send',
        peer: aState.id,
        kind: 'handoff',
        text: 'ready',
      }),
    ).toEqual({ status: 'queued' })
    const received = await wait
    expect(received.snapshot?.inbox).toMatchObject([
      { from: `session:${b.currentSessionId}`, text: 'ready' },
    ])
    expect(prompts).toBe(0)

    const aborter = new AbortController()
    const cancelled = a
      .coordinate(
        { op: 'wait', revision: received.snapshot!.revision },
        { signal: aborter.signal },
      )
      .catch((error: unknown) => error)
    aborter.abort()
    expect(await cancelled).toMatchObject({ name: 'AbortError' })
    const detached = await a.detach()
    expect(detached).toBe(aState.id)
    await b.close()
    await server!.close()
    host = new CoordinationHost({ path: join(directory, 'coordination.json') })
    start()
    await a.attach(detached!)
    expect(await a.coordinate({ op: 'snapshot' })).toMatchObject({
      status: 'ok',
      snapshot: { id: detached },
    })
    await a.close()
    const reopened = backend(owner)
    expect(
      await reopened.coordinate({ op: 'snapshot' }, { cwd: workspace }),
    ).toMatchObject({
      status: 'ok',
      snapshot: { id: detached, inbox: [{ text: 'ready' }] },
    })
  })

  test('an admitted reconnect sees the same workers and steers only the selected instance at its safe boundary', async () => {
    const spawned = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const rootActor = {
      rootRunId: 'fixture-root',
      runId: 'fixture-root',
      agentId: 'fixture-root',
    }
    const one = {
      rootRunId: rootActor.runId,
      runId: 'sub-1',
      agentId: 'worker-1',
    }
    const two = {
      rootRunId: rootActor.runId,
      runId: 'sub-2',
      agentId: 'worker-2',
    }
    let runtime: ReturnType<typeof bindRunSteering>
    start(async (options) => {
      runtime = bindRunSteering(
        options.steering,
        options.signal ?? new AbortController().signal,
        queued.resolve,
      )
      if (!runtime) throw new Error('Missing server steering handle')
      for (const actor of [rootActor, one, two]) runtime.open(actor)
      for (const actor of [one, two]) {
        await options.handleEvent?.({
          type: 'subagent_start',
          agentId: actor.agentId,
          agentType: 'worker',
          displayName: 'Same name',
          parentAgentId: rootActor.agentId,
          onlyChild: false,
        })
        await options.handleStreamChunk?.({
          type: 'subagent_chunk',
          agentId: actor.agentId,
          agentType: 'worker',
          chunk: actor.runId + ' ' + 'worker output '.repeat(40),
        })
      }
      spawned.resolve()
      await finish.promise
      runtime.close()
      return DONE
    })
    const { client: initial } = await rawPeer()
    const { client: current } = await rawPeer()
    const { client: outsider } = await rawPeer()
    const { sessionId, _meta } = await newSession(initial)
    const active = initial.prompt({
      sessionId,
      prompt: [{ type: 'text', text: 'working' }],
    })
    try {
      await spawned.promise
      await current.loadSession({
        sessionId,
        cwd: workspace,
        mcpServers: [],
        _meta,
      })
      const raw = await current.extMethod(ACTIVITY_METHOD, {
        sessionId,
        request: { op: 'snapshot' },
      })
      const turn = servedActivityReplySchema.parse(raw).activity!.turn!
      expect(turn.actors.map((actor) => actor.id)).toEqual([
        'root',
        one.agentId,
        two.agentId,
      ])
      expect(turn.actors[2]?.text).toContain('sub-2')
      const request = {
        op: 'steer',
        turnId: turn.id,
        agentId: two.agentId,
        text: 'exact-worker-canary',
      }
      await expect(
        outsider.extMethod(ACTIVITY_METHOD, { sessionId, request }),
      ).rejects.toMatchObject({ code: -32602 })
      await expect(
        initial.extMethod(ACTIVITY_METHOD, { sessionId, request }),
      ).rejects.toMatchObject({ code: -32602 })
      expect(
        await current.extMethod(ACTIVITY_METHOD, {
          sessionId,
          request: { ...request, turnId: 'stale' },
        }),
      ).toEqual({ status: 'unavailable' })
      const delivery = current.extMethod(ACTIVITY_METHOD, {
        sessionId,
        request,
      })
      await queued.promise
      expect(await runtime!.receive({ actor: one, kind: 'take' })).toEqual([])
      const messages = await runtime!.receive({ actor: two, kind: 'take' })
      expect(messages.map(({ text }) => text)).toEqual(['exact-worker-canary'])
      const ids = messages.map(({ id }) => id)
      expect(await runtime!.receive({ actor: two, kind: 'authorize', ids })).toEqual(messages)
      await runtime!.receive({ actor: two, kind: 'applied', ids })
      expect(await delivery).toEqual({ status: 'applied' })
    } finally {
      finish.resolve()
      await active
    }
  })

  test('reattachment and a newer parent turn do not retarget retained worker steering', async () => {
    const joined = Promise.withResolvers<void>()
    const queued = Promise.withResolvers<void>()
    const parent = {
      rootRunId: 'original',
      runId: 'original',
      agentId: 'original',
    }
    const worker = {
      rootRunId: parent.runId,
      runId: 'original-worker-run',
      agentId: 'original-worker',
    }
    let original: ReturnType<typeof bindRunSteering>
    let count = 0
    start(async (options) => {
      const runtime = bindRunSteering(
        options.steering,
        options.signal!,
        queued.resolve,
      )
      if (!runtime) throw new Error('Missing steering')
      if (count++ === 0) {
        original = runtime
        runtime.open(parent)
        runtime.open(worker)
        runtime.retainDetached(
          {
            agentId: worker.agentId,
            parentAgentId: parent.agentId,
            jobId: 'retained-1',
            agentType: 'worker',
            label: 'Original worker',
          },
          joined.promise,
        )
        options.handleDetachedWorkerText?.(
          worker.agentId,
          'RETENTION-TEXT-CANARY',
        )
      }
      runtime.finishTurn()
      return DONE
    })
    const { client: initial } = await rawPeer()
    const { client: current } = await rawPeer()
    const { sessionId, _meta } = await newSession(initial)
    const snapshot = async (client: typeof initial) =>
      servedActivityReplySchema.parse(
        await client.extMethod(ACTIVITY_METHOD, {
          sessionId,
          request: { op: 'snapshot' },
        }),
      ).activity!
    try {
      await initial.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'detach the worker' }],
      })
      const first = (await snapshot(initial)).turn!
      expect(first.running).toBe(false)
      expect(
        first.actors.find(({ id }) => id === worker.agentId),
      ).toMatchObject({ status: 'running', steerable: true })
      await current.loadSession({
        sessionId,
        cwd: workspace,
        mcpServers: [],
        _meta,
      })
      await current.prompt({
        sessionId,
        prompt: [{ type: 'text', text: 'new parent turn' }],
      })
      const latest = await snapshot(current)
      expect(latest.turn?.id).not.toBe(first.id)
      expect(
        latest.retainedTurns?.find(({ id }) => id === first.id)?.actors,
      ).toMatchObject([
        { id: 'root', status: 'completed', steerable: false },
        { id: worker.agentId, steerable: true, text: 'RETENTION-TEXT-CANARY' },
      ])
      const request = {
        op: 'steer',
        turnId: first.id,
        agentId: worker.agentId,
        text: 'stay original',
      }
      await expect(
        initial.extMethod(ACTIVITY_METHOD, { sessionId, request }),
      ).rejects.toMatchObject({ code: -32602 })
      const delivery = current.extMethod(ACTIVITY_METHOD, {
        sessionId,
        request,
      })
      await queued.promise
      const messages = await original!.receive({ actor: worker, kind: 'take' })
      expect(messages.map(({ text }) => text)).toEqual(['stay original'])
      const ids = messages.map(({ id }) => id)
      expect(await original!.receive({ actor: worker, kind: 'authorize', ids })).toEqual(messages)
      await original!.receive({ actor: worker, kind: 'applied', ids })
      expect(await delivery).toEqual({ status: 'applied' })
      original!.recordDetachedOutcome(worker.agentId, 'completed')
      joined.resolve()
      await joined.promise
      expect(
        await current.extMethod(ACTIVITY_METHOD, { sessionId, request }),
      ).toEqual({ status: 'unavailable' })
    } finally {
      joined.resolve()
    }
  })

  test('negotiates task controls and forwards only validated IDs for an owned task-enabled session', async () => {
    const received: (string | undefined)[] = []
    start(async ({ coordinationTaskId }) => {
      received.push(coordinationTaskId)
      return DONE
    })
    const { client: lead, initialized } = await rawPeer(true, true)
    expect(initialized._meta).toEqual(COORDINATION_TASKS_INIT_META)
    const leadIdentity = await newSession(lead)
    const worker = backend()
    const cwd = workspace
    const workerId = (await worker.coordinate({ op: 'snapshot' }, { cwd })).snapshot!.id
    await control(lead, leadIdentity.sessionId, { op: 'role', role: 'lead' })
    const { code } = await control(lead, leadIdentity.sessionId, {
      op: 'invite', grants: ['observe', 'message', 'steer', 'assign'],
    })
    expect(await worker.coordinate({ op: 'link', code: code as string })).toMatchObject({ status: 'ok' })
    const offered = await control(lead, leadIdentity.sessionId, {
      op: 'task', command: { action: 'offer', peer: workerId, text: 'fixture assignment', requestId: 'fixture-offer' },
    })
    const taskId = (offered.task as { id: string }).id
    expect(await worker.coordinate({ op: 'task', command: { action: 'list' } })).toMatchObject({ tasks: [{ id: taskId }] })
    const assignment = ` ${taskId} ` // The ACP boundary must not normalize a claim ID.
    expect((await worker.run({ cwd, agent: 'base', prompt: 'caption', coordinationTaskId: assignment })).runOutcome?.termination).toBe('completed')
    expect(received).toEqual([assignment])

    const { client: plain } = await rawPeer(false)
    const plainId = (await newSession(plain)).sessionId
    await expect(plain.prompt({ sessionId: plainId, prompt: [], _meta: coordinationTaskPromptMeta(taskId) })).rejects.toMatchObject({ code: -32602 })
    await expect(lead.prompt({ sessionId: leadIdentity.sessionId, prompt: [], _meta: coordinationTaskPromptMeta(' ') })).rejects.toMatchObject({ code: -32602 })
    const { client: old } = await rawPeer()
    await old.loadSession({ sessionId: leadIdentity.sessionId, cwd, mcpServers: [], _meta: leadIdentity._meta })
    await expect(old.prompt({ sessionId: leadIdentity.sessionId, prompt: [], _meta: coordinationTaskPromptMeta(taskId) })).rejects.toMatchObject({ code: -32602 })
    await expect(lead.prompt({ sessionId: leadIdentity.sessionId, prompt: [], _meta: coordinationTaskPromptMeta(taskId) })).rejects.toMatchObject({ code: -32602 })
    const legacy = await control(old, leadIdentity.sessionId, { op: 'snapshot' })
    expect(legacy.snapshot).toMatchObject({ peers: [{ id: workerId, grants: ['observe', 'message', 'steer'] }] })
    expect(legacy.snapshot).not.toHaveProperty('tasks')
    expect(received).toEqual([assignment])
  })

  test('refuses task metadata on an unnegotiated host without submitting the caption', async () => {
    let prompts = 0
    start(async () => { prompts++; return DONE }, false)
    const remote = backend()
    const result = await remote.run({ cwd: workspace, agent: 'base', prompt: 'must not submit', coordinationTaskId: 'fixture-task' })
    expect(result.runOutcome).toMatchObject({ termination: 'failed', cause: { code: 'remote_coordination_tasks_unavailable' } })
    expect(prompts).toBe(0)
  })

  test('a fresh client with a saved owner refuses a non-negotiating host without replacing the saved chat', async () => {
    start()
    const { client } = await rawPeer()
    const { sessionId, _meta } = await newSession(client)
    const saved = { sessionId, proof: readOwnerProof(_meta)! }
    const remote = backend({
      key: 'fixture-saved-chat',
      read: () => saved,
      save: () => { throw new Error('must not replace the saved owner') },
    })
    await server!.close()
    let prompts = 0
    start(async () => { prompts++; return DONE }, false)
    await expect(remote.prepareSession({ cwd: workspace })).rejects.toThrow(/saved.*coordination.*reset/i)
    expect((await remote.run({ cwd: workspace, agent: 'base', prompt: 'do not start' })).output.type).toBe('error')
    expect(prompts).toBe(0)
    expect(remote.currentSessionId).toBe(saved.sessionId)

    await server!.close()
    start()
    await remote.prepareSession({ cwd: workspace })
    expect(remote.currentSessionId).toBe(saved.sessionId)
    expect(await remote.coordinate({ op: 'snapshot' })).toMatchObject({
      status: 'ok', snapshot: { id: saved.sessionId },
    })
  })

  test('leaves non-negotiated sessions and disabled hosts on the legacy ACP path', async () => {
    start()
    const { client, initialized } = await rawPeer(false)
    expect(initialized._meta).toBeUndefined()
    const { sessionId, _meta } = await newSession(client)
    expect(_meta).toBeUndefined()
    expect(host.has(sessionId)).toBe(false)
    expect(
      await client.loadSession({ sessionId, cwd: workspace, mcpServers: [] }),
    ).toEqual({})
    await expect(
      control(client, sessionId, { op: 'snapshot' }),
    ).rejects.toMatchObject({ code: -32601 })

    const { client: optedIn } = await rawPeer()
    const protectedId = (await newSession(optedIn)).sessionId
    await server!.close()
    start(undefined, false)
    const { initialized: disabled, client: legacy } = await rawPeer()
    expect(disabled._meta).toBeUndefined()
    await expect(
      legacy.loadSession({
        sessionId: protectedId,
        cwd: workspace,
        mcpServers: [],
      }),
    ).rejects.toMatchObject({ code: -32602 })
    const remote = backend()
    expect(
      await remote.coordinate({ op: 'snapshot' }, { cwd: workspace }),
    ).toEqual({ status: 'unavailable' })
    expect(remote.currentSessionId).toBeUndefined()
  })
})
