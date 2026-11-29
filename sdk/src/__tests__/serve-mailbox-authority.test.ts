import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
} from '@agentclientprotocol/sdk'
import { ACTIVITY_METHOD } from '@codebuff/common/types/served-activity'

import { runServe } from '../serve/serve'
import type { RunServeOptions, ServedMailboxAuthority } from '../serve/serve'
import { AcpSessionData } from '../services/acp/session-data'
import { CoordinationHost } from '../services/coordination-session'
import type { CoordinationPort } from '../services/coordination-session'

const unixTest = test.skipIf(!process.geteuid)
const TOKEN = 'fixture-socket-token'
const OFFER = { 'openbuff.dev': { coordination: 1 } }
const DONE = { output: { type: 'lastMessage' as const, value: [] } }
const NOT_OWNED = {
  code: -32602,
  data: { 'openbuff.dev': { code: 'coordination_not_owned' } },
}

async function fixture(
  exercise: (input: {
    root: string
    options: RunServeOptions
    peer: (offer?: boolean, onSocket?: (socket: Socket) => void) => Promise<ClientSideConnection>
    start: (override: Partial<RunServeOptions>) => ReturnType<typeof runServe>
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'acp-mailbox-'))
  const socketPath = join(root, 'serve.sock')
  const sockets: Socket[] = []
  const servers: ReturnType<typeof runServe>[] = []
  const options: RunServeOptions = {
    projectRoot: root,
    client: { run: async () => DONE },
    sessionData: new AcpSessionData(),
    transport: { kind: 'socket', socketPath, token: TOKEN },
  }
  try {
    await exercise({
      root,
      options,
      start(override) {
        const server = runServe({ ...options, ...override })
        servers.push(server)
        return server
      },
      async peer(offer = true, onSocket) {
        const socket = connect(socketPath)
        sockets.push(socket)
        onSocket?.(socket)
        socket.write(
          `${JSON.stringify({ type: 'openbuff.serve.auth', token: TOKEN })}\n`,
        )
        const client = new ClientSideConnection(
          () => ({
            async requestPermission() {
              throw new Error('unexpected permission request')
            },
            async sessionUpdate() {},
          }),
          ndJsonStream(
            Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
            Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
          ),
        )
        const initialized = await client.initialize({
          protocolVersion: PROTOCOL_VERSION,
          ...(offer ? { _meta: OFFER } : {}),
        })
        expect(initialized._meta).toEqual(offer ? OFFER : undefined)
        return client
      },
    })
  } finally {
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map((server) => server.close()))
    rmSync(root, { recursive: true, force: true })
  }
}

unixTest(
  'serves the injected mailbox after readiness and reattaches without replacing the live turn',
  () =>
    fixture(async ({ root, options, start, peer }) => {
      const cwd = join(root, 'workspace')
      const alias = join(root, 'alias')
      mkdirSync(cwd)
      symlinkSync(cwd, alias)
      const path = join(root, 'identity.json')
      const witness = new CoordinationHost({ path })
      const readyEntered = Promise.withResolvers<void>()
      const readiness = Promise.withResolvers<void>()
      const reloadEntered = Promise.withResolvers<void>()
      const reloadReadiness = Promise.withResolvers<void>()
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const aborter = new AbortController()
      const opened: Parameters<ServedMailboxAuthority['open']>[0][] = []
      let readyCalls = 0
      let factoryCalls = 0
      let closeCalls = 0
      let port: CoordinationPort | undefined
      const overrides: Partial<RunServeOptions> = {
        signal: aborter.signal,
        openCoordinationHost: () => witness,
        openMailbox(host) {
          factoryCalls++
          expect(host).toBe(witness)
          expect(existsSync(join(root, 'serve.sock.lock'))).toBe(true)
          return {
            ready() {
              readyCalls++
              if (readyCalls === 2) {
                reloadEntered.resolve()
                return reloadReadiness.promise
              }
              readyEntered.resolve()
              return readiness.promise
            },
            async open(input) {
              opened.push(input)
              if (opened.length === 1) expect(host.ownerProof(input.sessionId)).toBeUndefined()
              else expect(host.ownerProof(input.sessionId)).toMatch(/^[a-f0-9]{64}$/)
              return (port ??= {
                id: input.sessionId,
                durable: true,
                control: async () => ({
                  status: 'ok',
                  message: 'synthetic mailbox',
                }),
                subscribe: () => () => {},
                pending: async () => [],
                acknowledge: async () => {},
                publish: async () => true,
                recordLaunch: async () => {},
                bindLive: async () => undefined,
                sendAgentMail: async () => ({ status: 'queued' }),
              })
            },
            async close() {
              closeCalls++
            },
          }
        },
        client: {
          async run(input) {
            expect(input.coordination).toBe(port)
            expect(input.cwd).toBe(cwd)
            started.resolve()
            await finish.promise
            return DONE
          },
        },
      }
      const server = start(overrides)
      expect(() => runServe({ ...options, ...overrides })).toThrow(
        /another server owns|file already exists/i,
      )
      expect(factoryCalls).toBe(1)
      const [owner, reattaching] = await Promise.all([peer(), peer()])
      const pendingNew = owner.newSession({ cwd: alias, mcpServers: [] })
      await readyEntered.promise
      expect(opened).toEqual([])
      expect(JSON.parse(readFileSync(path, 'utf8')).sessions).toEqual([])
      readiness.resolve()
      const { sessionId, _meta } = await pendingNew
      const identity = {
        sessionId,
        cwd,
        label: `workspace · ${sessionId.slice(-6)}`,
      }
      expect(opened).toEqual([identity])
      const activity = (client: ClientSideConnection) =>
        client.extMethod(ACTIVITY_METHOD, {
          sessionId,
          request: { op: 'snapshot' },
        })
      const control = (client: ClientSideConnection) =>
        client.extMethod('_openbuff.dev/coordination', {
          sessionId,
          request: { op: 'snapshot' },
        })
      const load = { sessionId, cwd: alias, mcpServers: [] }
      await expect(reattaching.loadSession(load)).rejects.toMatchObject(
        NOT_OWNED,
      )
      await expect(
        reattaching.loadSession({ ...load, cwd: root, _meta }),
      ).rejects.toMatchObject(NOT_OWNED)
      expect(readyCalls).toBe(1)
      expect(opened).toEqual([identity])

      const active = owner.prompt({ sessionId, prompt: [] })
      try {
        await Promise.race([
          started.promise,
          active.then(() => {
            throw new Error('turn ended before reattachment')
          }),
        ])
        const before = await activity(owner)
        expect(before).toMatchObject({
          status: 'ok',
          activity: { turn: { id: expect.any(String) } },
        })
        const staleReload = owner
          .loadSession({ ...load, _meta })
          .catch((error: unknown) => error)
        await reloadEntered.promise
        expect(opened).toEqual([identity])
        expect(await reattaching.loadSession({ ...load, _meta })).toEqual({})
        reloadReadiness.resolve()
        expect(await staleReload).toMatchObject(NOT_OWNED)
        expect(readyCalls).toBe(3)
        expect(opened).toEqual([identity, identity])
        expect(await control(reattaching)).toEqual({
          status: 'ok',
          message: 'synthetic mailbox',
        })
        await expect(control(owner)).rejects.toMatchObject(NOT_OWNED)
        expect(await activity(reattaching)).toEqual(before)
        await expect(
          reattaching.prompt({ sessionId, prompt: [] }),
        ).rejects.toMatchObject({ code: -32600 })
      } finally {
        reloadReadiness.resolve()
        finish.resolve()
        expect((await active).stopReason).toBe('end_turn')
      }
      aborter.abort()
      await Promise.all([server.close(), server.close()])
      expect(closeCalls).toBe(1)
      expect(existsSync(join(root, 'serve.sock'))).toBe(false)
      expect(existsSync(join(root, 'serve.sock.lock'))).toBe(process.platform === 'linux')
    }),
)

unixTest(
  'readiness failure does not allocate a local session or affect ordinary ACP',
  () =>
    fixture(async ({ root, start, peer }) => {
      const path = join(root, 'identity.json')
      let called = 0
      start({
        openCoordinationHost: () => new CoordinationHost({ path }),
        openMailbox: () => ({
          async ready() {
            throw new Error('private relay failure')
          },
          async open() {
            called++
            throw new Error('unexpected mailbox open')
          },
          close() {},
        }),
      })
      const [negotiated, ordinary] = await Promise.all([peer(), peer(false)])
      const params = { cwd: root, mcpServers: [] }
      const error = await negotiated
        .newSession(params)
        .catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: -32603 })
      expect(String(error)).not.toContain('private relay failure')
      const session = await ordinary.newSession(params)
      expect(session._meta).toBeUndefined()
      expect(JSON.parse(readFileSync(path, 'utf8')).sessions).toEqual([])
      expect(called).toBe(0)
    }),
)

const fakePort = (id: string): CoordinationPort => ({
  id,
  durable: true,
  control: async () => ({ status: 'ok' }),
  subscribe: () => () => {},
  pending: async () => [],
  acknowledge: async () => {},
  publish: async () => true,
  recordLaunch: async () => {},
  bindLive: async () => undefined,
  sendAgentMail: async () => ({ status: 'queued' }),
})

unixTest('a failing mailbox open never registers a durable owner or checkpoint and can be retried', () =>
  fixture(async ({ root, start, peer }) => {
    const path = join(root, 'identity.json')
    const registrations: string[] = []
    const witness = new CoordinationHost({ path })
    let fail = true
    start({
      coordinationHost: witness,
      openConversationStore: () => ({
        register: ({ sessionId }) => { registrations.push(sessionId) },
        check() {},
        begin() { throw new Error('unexpected turn') },
      }),
      openMailbox: () => ({
        async ready() {},
        async open({ sessionId }) {
          if (fail) throw new Error('private mailbox error')
          return fakePort(sessionId)
        },
        close() {},
      }),
    })
    const owner = await peer()
    const args = { cwd: root, mcpServers: [] }
    const error = await owner.newSession(args).catch((cause: unknown) => cause)
    expect(error).toMatchObject({ code: -32603 })
    expect(String(error)).not.toContain('private mailbox error')
    expect(JSON.parse(readFileSync(path, 'utf8')).sessions).toEqual([])
    expect(registrations).toEqual([])
    fail = false
    const { sessionId } = await owner.newSession(args)
    expect(witness.ownerProof(sessionId)).toMatch(/^[a-f0-9]{64}$/)
    expect(registrations).toEqual([sessionId])
  }),
)

unixTest('disconnect releases the owner reservation while mailbox staging is still pending', () =>
  fixture(async ({ root, start, peer }) => {
    const path = join(root, 'identity.json')
    const witness = new CoordinationHost({ path })
    const staging = Promise.withResolvers<string>()
    const detached = Promise.withResolvers<void>()
    const complete = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const registrations: string[] = []
    start({
      coordinationHost: witness,
      openConversationStore: () => ({
        register: ({ sessionId }) => { registrations.push(sessionId) },
        check() {},
        begin() { throw new Error('unexpected turn') },
      }),
      openMailbox: () => ({
        async ready() {},
        async open({ sessionId }) { return fakePort(sessionId) },
        async stage({ sessionId }, signal) {
          signal.addEventListener('abort', () => detached.resolve(), { once: true })
          staging.resolve(sessionId)
          await complete.promise
          return {
            port: fakePort(sessionId),
            retain() { throw new Error('must not retain after disconnect') },
            release() { released.resolve() },
          }
        },
        close() {},
      }),
    })
    let socket!: Socket
    const client = await peer(true, (owner) => { socket = owner })
    const result = client.newSession({ cwd: root, mcpServers: [] }).catch((cause: unknown) => cause)
    try {
      const abandoned = await staging.promise
      expect(witness.has(abandoned)).toBe(false)
      socket.destroy()
      await result
      await detached.promise
      // Let the abort settle the stage await, without allowing stage() to complete.
      await new Promise<void>((resolve) => setImmediate(resolve))
      const allSlots: ReturnType<CoordinationHost['reserveOwned']>[] = []
      try {
        for (let index = 0; index < 32; index++) {
          allSlots.push(witness.reserveOwned(`probe-${index}`, 'fixture', 'a'.repeat(64)))
        }
      } finally {
        for (const slot of allSlots) slot.release()
      }
      complete.resolve()
      await released.promise
      expect(witness.has(abandoned)).toBe(false)
      expect(JSON.parse(readFileSync(path, 'utf8')).sessions).toEqual([])
      expect(registrations).toEqual([])
    } finally {
      complete.resolve()
    }
  }),
)

unixTest('connection-slot refusal after mailbox open leaves no durable identity or checkpoint', () =>
  fixture(async ({ root, start, peer }) => {
    const path = join(root, 'identity.json')
    const witness = new CoordinationHost({ path })
    const entered = Promise.withResolvers<string>()
    const stage = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const lastPrompt = Promise.withResolvers<void>()
    const registrations: string[] = []
    const released: string[] = []
    let prompts = 0
    let holdNew = false
    start({
      coordinationHost: witness,
      openConversationStore: () => ({
        register: ({ sessionId }) => { registrations.push(sessionId) },
        check() {},
        begin: () => ({ interrupted: false, commit() {} }),
      }),
      openMailbox: () => ({
        async ready() {},
        async open({ sessionId }) { return fakePort(sessionId) },
        async stage({ sessionId }) {
          if (holdNew) {
            entered.resolve(sessionId)
            await stage.promise
          }
          let retained = false
          return {
            port: fakePort(sessionId),
            retain() { retained = true },
            release() { if (!retained) released.push(sessionId) },
          }
        },
        close() {},
      }),
      client: { run: async () => {
        if (++prompts === 16) lastPrompt.resolve()
        await finish.promise
        return DONE
      } },
    })
    const owner = await peer()
    const params = { cwd: root, mcpServers: [] }
    const admitted: string[] = []
    const turns: Promise<unknown>[] = []
    try {
      for (let i = 0; i < 16; i++) admitted.push((await owner.newSession(params)).sessionId)
      holdNew = true
      const creating = owner.newSession(params).catch((cause: unknown) => cause)
      const refusedId = await entered.promise
      for (const sessionId of admitted) turns.push(owner.prompt({ sessionId, prompt: [] }))
      await lastPrompt.promise
      stage.resolve()
      expect(await creating).toMatchObject({ data: { 'openbuff.dev': { code: 'limit_exceeded' } } })
      expect(registrations).toEqual(admitted)
      expect(released).toEqual([refusedId])
      expect(JSON.parse(readFileSync(path, 'utf8')).sessions).toHaveLength(16)
    } finally {
      stage.resolve()
      finish.resolve()
      await Promise.allSettled(turns)
    }
  }),
)

unixTest('releases the endpoint lease after authority cleanup on setup failure', () =>
  fixture(async ({ root, start }) => {
    const cleanup = Promise.withResolvers<void>()
    let closed = 0
    try {
      expect(() =>
        start({
          coordinationHost: new CoordinationHost(),
          openMailbox: () => ({
            async ready() {},
            async open() {
              throw new Error('unexpected mailbox open')
            },
            close() {
              closed++
              return cleanup.promise
            },
          }),
          openConversationStore() {
            throw new Error('fixture setup failure')
          },
        }),
      ).toThrow('fixture setup failure')
      expect(closed).toBe(1)
      expect(() => start({})).toThrow(/another server owns|file already exists/i)
    } finally {
      cleanup.resolve()
      // A synchronous setup error has no close handle. Let the cleanup
      // continuations drain instead of assuming a specific microtask count.
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    const socket = join(root, 'serve.sock')
    expect(existsSync(socket)).toBe(false)
    expect(existsSync(`${socket}.lock`)).toBe(process.platform === 'linux')
    // A fresh bind, not removal of the Linux marker, proves lease release.
    const successor = start({})
    await successor.ready
    expect(existsSync(socket)).toBe(true)
    await successor.close()
    expect(existsSync(socket)).toBe(false)
  }),
)
