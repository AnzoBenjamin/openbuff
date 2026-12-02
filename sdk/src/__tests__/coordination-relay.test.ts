import { expect, test } from 'bun:test'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MAX_COORDINATION_BATCH } from '@codebuff/common/types/agent-coordination'

import {
  connectCoordinationRelay,
  deriveCoordinationRelayDigest,
  installCoordinationMailboxes,
  serveCoordinationRelay,
  type RelayCoordinationSession,
} from '../services/coordination-relay'
import {
  CoordinationRelayWire,
  waitForRelayConnect,
} from '../services/coordination-relay-wire'
import { CoordinationHost } from '../services/coordination-session'

import type {
  AgentEnvelope,
  CoordinationGrant,
} from '@codebuff/common/types/agent-coordination'

type StartOptions = Parameters<typeof serveCoordinationRelay>[0]
type ConnectOptions = Parameters<typeof connectCoordinationRelay>[0]
const token = 'same-local-relay-token'
const proof = (id: string) => `private-proof-for-${id}`
const posixTest = test.skipIf(!process.geteuid)

async function withRelay(
  run: (fixture: {
    directory: string
    options: StartOptions
    makeHost: () => CoordinationHost
    server: Awaited<ReturnType<typeof serveCoordinationRelay>>
    start: (options: StartOptions) => ReturnType<typeof serveCoordinationRelay>
    connect: (
      id: string,
      overrides?: Partial<ConnectOptions>,
    ) => Promise<RelayCoordinationSession>
  }) => Promise<void>,
) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ob-relay-'))
  const makeHost = () =>
    new CoordinationHost({ path: join(directory, 'store.json') })
  const socketPath = join(directory, 'r.sock')
  const servers: Awaited<ReturnType<typeof serveCoordinationRelay>>[] = []
  const sessions: RelayCoordinationSession[] = []
  const start = async (options: StartOptions) => {
    const server = await serveCoordinationRelay(options)
    servers.push(server)
    return server
  }
  const connect = async (id: string, overrides?: Partial<ConnectOptions>) => {
    const session = await connectCoordinationRelay({
      socketPath,
      token,
      sessionId: id,
      proof: proof(id),
      workspace: directory,
      label: id,
      ...overrides,
    })
    sessions.push(session)
    return session
  }
  try {
    const options = { socketPath, token, host: makeHost() }
    await run({
      directory,
      options,
      makeHost,
      server: await start(options),
      start,
      connect,
    })
  } finally {
    try {
      await Promise.all(sessions.map((session) => session.close()))
      await Promise.all(servers.map((server) => server.close()))
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

posixTest('an exact mailbox observer never takes or creates a seat and cannot mutate it', async () => {
  await withRelay(async ({ directory, options, connect }) => {
    const owner = await connect('owned-observation')
    await owner.control({ op: 'role', role: 'lead' })
    const file = join(directory, 'store.json')
    const before = readFileSync(file, 'utf8')
    await expect(connect('not-an-owner', { observeOnly: true })).rejects.toThrow()
    await expect(connect(owner.id, { observeOnly: true, proof: proof('wrong-owner') })).rejects.toThrow()
    const viewer = await connect(owner.id, { observeOnly: true, label: 'observer' })
    const first = (await viewer.control({ op: 'snapshot' })).snapshot!
    expect(first.role).toBe('lead')
    expect(first.label).toBe(owner.id)
    expect(await viewer.control({ op: 'role', role: 'orchestrator' })).toEqual({ status: 'denied' })
    expect(options.host.has('not-an-owner')).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(before)
    const waiting = viewer.control({ op: 'wait', revision: first.revision })
    expect(await owner.control({ op: 'role', role: 'orchestrator' })).toMatchObject({ status: 'ok' })
    expect((await waiting).snapshot?.role).toBe('orchestrator')
    await viewer.close()
    expect(owner.superseded).toBe(false)
    expect((await owner.control({ op: 'snapshot' })).snapshot?.id).toBe(owner.id)
  })
})

posixTest('stages a mailbox without spending durable capacity until its first admitted operation', async () => {
  await withRelay(async ({ options, connect }) => {
    const abandoned = await connect('abandoned-stage', { staged: true })
    expect(options.host.has(abandoned.id)).toBe(false)
    await abandoned.close()
    expect(options.host.has(abandoned.id)).toBe(false)
    const issued = await connect('issued-stage', { staged: true })
    expect(options.host.has(issued.id)).toBe(false)
    expect((await issued.control({ op: 'snapshot' })).snapshot?.id).toBe(issued.id)
    expect(options.host.has(issued.id)).toBe(true)
  })
})

posixTest(
  'migrates a multi-frame legacy mailbox graph atomically and never resurrects permissions on retry',
  async () => {
    await withRelay(async ({ directory, options, connect }) => {
      const legacy = new CoordinationHost()
      const a = legacy.open('served-legacy-a', 'Old A')
      const b = legacy.open('served-legacy-b', 'Old B')
      const invitation = await a.control({
        op: 'invite',
        grants: ['message', 'observe', 'steer'],
      })
      expect(await b.control({ op: 'link', code: invitation.code! })).toEqual({
        status: 'ok',
      })
      await a.control({ op: 'role', role: 'lead' })
      for (let i = 0; i < 18; i++) {
        const target = i < 9 ? a : b
        expect(
          target.publish(
            {
              id: `receipt-${i}`,
              kind: 'completion',
              from: 'agent:original-worker',
              label: 'Original worker',
              text: 'x'.repeat(4096),
              createdAt: i,
              completion: { jobId: `job-${i}`, status: 'completed' },
            },
            i !== 0,
          ),
        ).toBe(true)
      }
      await a.control({ op: 'read', ids: ['receipt-0'] })
      const old = legacy.exportMailboxGraph()
      const transfer = {
        source: 'c'.repeat(64),
        pairs: old.pairs,
        sessions: old.sessions.map((session) => ({
          ...session,
          ownerDigest: deriveCoordinationRelayDigest(
            session.id,
            directory,
            proof(session.id),
          ),
        })),
      }
      expect(Buffer.byteLength(JSON.stringify(transfer))).toBeGreaterThan(
        64 * 1024,
      )
      const send = (data: typeof transfer) =>
        installCoordinationMailboxes({
          socketPath: options.socketPath,
          token,
          transfer: data,
        })
      await send(transfer)
      const newA = await connect(a.id)
      const newB = await connect(b.id)
      const first = await snapshot(newA)
      expect(first.role).toBe('lead')
      expect(first.peers).toMatchObject([
        { id: b.id, grants: ['message', 'observe', 'steer'] },
      ])
      expect(first.inbox.find(({ id }) => id === 'receipt-0')?.read).toBe(true)
      expect((await newA.pending()).map(({ id }) => id)).toEqual(
        Array.from({ length: 8 }, (_, i) => `receipt-${i + 1}`),
      )
      await newA.control({ op: 'unlink', peer: b.id })
      await send(transfer)
      expect((await snapshot(newA)).peers).toEqual([])
      expect((await snapshot(newB)).peers).toEqual([])
      await expect(
        send({
          ...transfer,
          source: 'd'.repeat(64),
          sessions: [
            ...transfer.sessions,
            {
              ...transfer.sessions[0]!,
              id: 'cannot-partially-import',
              entries: [],
            },
          ],
        }),
      ).rejects.toThrow()
      expect(options.host.has('cannot-partially-import')).toBe(false)
    })
  },
)

posixTest(
  'reconciles only the original recovered launch with its late physically joined receipt',
  async () => {
    await withRelay(async ({ options, server, makeHost, start, connect }) => {
      const before = await connect('worker-recovery')
      const launch: AgentEnvelope = {
        id: 'completion:retained-job',
        kind: 'completion',
        from: 'agent:retained-worker',
        label: 'Worker',
        text: 'reserved',
        createdAt: 1,
        completion: { jobId: 'retained-job', status: 'interrupted' },
      }
      await before.recordLaunch(launch)
      await before.close()
      await server.close()
      await start({ ...options, host: makeHost() })
      const after = await connect('worker-recovery')
      expect((await snapshot(after)).inbox[0]?.completion?.status).toBe(
        'interrupted',
      )
      expect(
        await after.publish({
          ...launch,
          completion: { jobId: 'different-job', status: 'completed' },
        }),
      ).toBe(false)
      const joined: AgentEnvelope = {
        ...launch,
        text: 'the retained actor joined',
        completion: { jobId: 'retained-job', status: 'completed' },
      }
      expect(await after.publish(joined)).toBe(true)
      expect(await after.publish(joined)).toBe(true)
      expect((await snapshot(after)).inbox).toMatchObject([
        { text: joined.text, completion: joined.completion },
      ])
    })
  },
)

posixTest(
  'preserves ECONNREFUSED for a stale socket so its owner can start a replacement',
  async () => {
    await withRelay(async ({ directory, options, server, connect }) => {
      const stale = join(directory, 'stale.sock')
      linkSync(options.socketPath, stale)
      unlinkSync(options.socketPath)
      await server.close()
      await expect(
        connect('still-owned', { socketPath: stale }),
      ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    })
  },
)

async function snapshot(session: RelayCoordinationSession) {
  const result = await session.control({ op: 'snapshot' })
  if (!result.snapshot) throw new Error('Expected a coordination snapshot')
  return result.snapshot
}

async function link(
  owner: RelayCoordinationSession,
  peer: RelayCoordinationSession,
  grants: CoordinationGrant[],
) {
  const { code } = await owner.control({ op: 'invite', grants })
  if (!code) throw new Error('Expected an invitation code')
  expect(await peer.control({ op: 'link', code })).toEqual({ status: 'ok' })
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Relay test operation did not settle')),
          1_500,
        )
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function wakeDuring<T>(
  session: RelayCoordinationSession,
  change: () => Promise<T>,
) {
  const wake = deferred<void>()
  const unsubscribe = session.subscribe(() => wake.resolve())
  try {
    const result = await change()
    await bounded(wake.promise)
    return result
  } finally {
    unsubscribe()
  }
}

const steerBeta = (session: RelayCoordinationSession, text: string) =>
  session.control({ op: 'steer', peer: 'beta', text })
type Steer = Parameters<RelayCoordinationSession['bindLive']>[0]
const acceptSteer: Steer = async (
  _,
  allowed,
): Promise<'applied' | 'not-delivered'> =>
  (await allowed?.()) ? 'applied' : 'not-delivered'

function gatedSteer() {
  const entered = deferred<void>()
  const resume = deferred<void>()
  const checked = deferred<boolean | undefined>()
  const steer: Steer = async (
    _,
    allowed,
  ): Promise<'applied' | 'not-delivered'> => {
    entered.resolve()
    await resume.promise
    const permitted = await allowed?.()
    checked.resolve(permitted)
    return permitted ? 'applied' : 'not-delivered'
  }
  return { entered, resume, checked, steer }
}

const completion = (id: string): AgentEnvelope => ({
  id,
  kind: 'completion',
  from: 'agent:worker',
  label: 'Worker',
  text: 'Finished work',
  createdAt: 1,
  completion: { jobId: id, status: 'completed' },
})

posixTest(
  'binds ownership to the proof and workspace; shares only invited mail and pushes changes',
  async () => {
    await withRelay(async ({ connect, options }) => {
      options.host.open('unowned')
      await expect(connect('unowned')).rejects.toThrow()
      const alpha = await connect('alpha', { label: 'Operator' })
      const beta = await connect('beta')
      const stranger = await connect('stranger')
      expect(alpha.id).toBe('alpha')
      expect(alpha.durable).toBe(true)
      await expect(
        connect('alpha', { proof: proof('beta'), label: 'spoof' }),
      ).rejects.toThrow()
      await expect(
        connect('alpha', { workspace: '/other-workspace' }),
      ).rejects.toThrow()
      await expect(connect('alpha', { token: 'wrong-token' })).rejects.toThrow()
      expect((await snapshot(alpha)).label).toBe('Operator')

      const handoff = {
        id: 'handoff-1',
        kind: 'handoff',
        text: 'Review this',
      } as const
      expect(await stranger.sendAgentMail('beta', handoff)).toEqual({
        status: 'denied',
      })
      const before = await snapshot(beta)
      const waiting = beta.control({ op: 'wait', revision: before.revision })
      await wakeDuring(beta, () => link(alpha, beta, ['message']))
      expect((await waiting).snapshot?.revision).toBeGreaterThan(
        before.revision,
      )
      expect((await snapshot(beta)).peers).toEqual([
        {
          id: 'alpha',
          label: 'Operator',
          role: 'orchestrator',
          grants: ['message'],
        },
      ])
      expect(
        await beta.publish({
          ...handoff,
          from: 'session:alpha',
          label: 'Operator',
          createdAt: 1,
        }),
      ).toBe(false)
      expect(
        await wakeDuring(beta, () =>
          alpha.sendAgentMail('session:beta', handoff),
        ),
      ).toEqual({ status: 'queued' })
      expect(await beta.pending()).toEqual([
        {
          ...handoff,
          from: 'session:alpha',
          label: 'Operator',
          createdAt: expect.any(Number),
        },
      ])
      expect(await stranger.pending()).toEqual([])
      await beta.acknowledge([handoff.id])
      expect(await beta.pending()).toEqual([])
      expect((await snapshot(beta)).inbox[0].id).toBe(handoff.id)
      expect(
        await wakeDuring(beta, () =>
          alpha.control({ op: 'unlink', peer: 'beta' }),
        ),
      ).toEqual({ status: 'ok' })
      expect((await snapshot(beta)).inbox).toEqual([])
      expect((await snapshot(beta)).peers).toEqual([])
      expect(
        await alpha.sendAgentMail('beta', { ...handoff, id: 'after-revoke' }),
      ).toEqual({ status: 'denied' })
    })
  },
)

posixTest('wait cursors are unchanged by bounded pending exclusions over the relay', async () => {
  await withRelay(async ({ connect }) => {
    const session = await connect('owner')
    const offered = Array.from({ length: MAX_COORDINATION_BATCH }, (_, i) =>
      String(i),
    )
    for (const id of offered) await session.publish(completion(id))
    const before = await snapshot(session)
    const waiting = session.control(
      { op: 'wait', revision: before.revision },
      AbortSignal.timeout(1_500),
    )
    // A failing assertion must not leave an unhandled wait rejection on teardown.
    void waiting.catch(() => {})
    expect(await session.pending(offered)).toEqual([])
    expect((await snapshot(session)).revision).toBe(before.revision)
    expect(await session.publish(completion('later'))).toBe(true)
    const change = await waiting
    if (!change.snapshot) throw new Error('Expected a coordination snapshot')
    expect(change.snapshot.revision).toBeGreaterThan(before.revision)
    expect(await session.control({ op: 'wait', revision: before.revision })).toEqual(
      change,
    )
    expect((await session.pending(offered)).map(({ id }) => id)).toEqual(['later'])
    expect((await session.pending()).map(({ id }) => id)).toEqual(offered)
    expect((await snapshot(session)).revision).toBe(change.snapshot.revision)
  })
})

posixTest('validates exclusion inputs on the authenticated host, not only in the client', async () => {
  await withRelay(async ({ directory, options }) => {
    const socket = createConnection({ path: options.socketPath })
    const wire = new CoordinationRelayWire(socket, {
      request: () => { throw new Error('Unexpected reverse request') },
      changed: () => {},
    })
    try {
      await waitForRelayConnect(socket, 1_500)
      const call = (data: unknown) => bounded(wire.request(data).response)
      expect(await call({
        op: 'hello',
        version: 1,
        token,
        sessionId: 'raw-owner',
        proof: proof('raw-owner'),
        workspace: directory,
        label: 'Raw owner',
      })).toBe(true)
      expect(await call({ op: 'publish', envelope: completion('item') })).toBe(true)
      await expect(call({
        op: 'pending',
        excludeIds: Array<string>(1_024).fill('item'),
      })).rejects.toThrow('request failed')
      await expect(call({ op: 'pending', excludeIds: ['  '] })).rejects.toThrow(
        'request failed',
      )
      expect(await call({ op: 'pending', excludeIds: ['item'] })).toEqual([])
      expect(await call({ op: 'pending' })).toEqual([completion('item')])
    } finally {
      await wire.close()
    }
  })
})

posixTest(
  'delivers a live nudge and exact steer results; revocation invalidates the original authorization',
  async () => {
    await withRelay(async ({ connect }) => {
      const alpha = await connect('alpha')
      const beta = await connect('beta')
      const grants: CoordinationGrant[] = ['observe', 'message', 'steer']
      await link(alpha, beta, grants)
      const nudge = {
        id: 'nudge-1',
        kind: 'nudge',
        text: 'Check the diff',
      } as const
      expect(await alpha.sendAgentMail('beta', nudge)).toEqual({
        status: 'not-delivered',
      })
      expect(await steerBeta(alpha, 'Idle')).toEqual({
        status: 'not-delivered',
      })

      const entered = deferred<void>()
      const ready = deferred<void>()
      const applied: string[] = []
      let held = 0
      const dispose = await wakeDuring(alpha, () =>
        beta.bindLive(async (text, allowed) => {
          if (text === 'Decline') return 'not-delivered'
          if (text === 'Hold') {
            if (++held === 8) entered.resolve()
            await ready.promise
          }
          if (!(await allowed?.())) return 'not-delivered'
          applied.push(text)
          return 'applied'
        }),
      )
      expect(dispose).toBeFunction()
      expect((await snapshot(alpha)).peers[0].active).toBe(true)
      expect(
        await wakeDuring(beta, () => alpha.sendAgentMail('beta', nudge)),
      ).toEqual({ status: 'queued' })
      expect((await beta.pending())[0]).toMatchObject(nudge)
      expect(await steerBeta(alpha, 'Apply')).toEqual({ status: 'applied' })
      expect(await steerBeta(alpha, 'Decline')).toEqual({
        status: 'not-delivered',
      })

      const inflight = Promise.all(
        Array.from({ length: 8 }, () => steerBeta(alpha, 'Hold')),
      )
      try {
        await bounded(entered.promise)
        expect(await bounded(steerBeta(alpha, 'Over capacity'))).toEqual({
          status: 'not-delivered',
        })
        expect(await alpha.control({ op: 'unlink', peer: 'beta' })).toEqual({
          status: 'ok',
        })
        expect(await steerBeta(alpha, 'Revoked')).toEqual({ status: 'denied' })
        expect(await beta.pending()).toEqual([])
        await link(alpha, beta, grants)
      } finally {
        ready.resolve()
      }
      expect((await bounded(inflight)).map(({ status }) => status)).toEqual(
        Array(8).fill('not-delivered'),
      )
      expect(applied).toEqual(['Apply'])
      await wakeDuring(alpha, async () => dispose?.())
      expect((await snapshot(alpha)).peers[0].active).toBe(false)
    })
  },
)

posixTest(
  'superseding an authenticated connection settles work and cannot renew or clear the new live lease',
  async () => {
    await withRelay(async ({ connect }) => {
      const alpha = await connect('alpha')
      const beta = await connect('beta')
      await link(alpha, beta, ['observe', 'steer'])
      const { entered, resume, checked, steer } = gatedSteer()
      const old = await beta.bindLive(steer)
      const waiting = beta
        .control({ op: 'wait', revision: (await snapshot(beta)).revision })
        .then(
          () => false,
          () => true,
        )
      const steering = steerBeta(alpha, 'On old connection')
      try {
        await bounded(entered.promise)
        const replacement = await connect('beta')
        expect(await bounded(waiting)).toBe(true)
        expect(beta.superseded).toBe(true)
        expect(await bounded(steering)).toEqual({ status: 'not-delivered' })
        await expect(beta.publish(completion('stale'))).rejects.toThrow()
        await expect(
          beta.bindLive(async () => 'applied' as const),
        ).rejects.toThrow()
        expect(await replacement.bindLive(acceptSteer)).toBeFunction()
        old?.()
        expect(await steerBeta(alpha, 'Current')).toEqual({ status: 'applied' })
      } finally {
        resume.resolve()
      }
      expect(await bounded(checked.promise)).toBe(false)
    })
  },
)

posixTest(
  'disposing one turn invalidates it even when the same connection immediately binds a new turn',
  async () => {
    await withRelay(async ({ connect }) => {
      const alpha = await connect('alpha')
      const beta = await connect('beta')
      await link(alpha, beta, ['steer'])
      const { entered, resume, checked, steer } = gatedSteer()
      const dispose = await beta.bindLive(steer)
      const expired = steerBeta(alpha, 'Old turn')
      try {
        await bounded(entered.promise)
        dispose?.()
        expect(await beta.bindLive(acceptSteer)).toBeFunction()
        expect(await bounded(expired)).toEqual({ status: 'not-delivered' })
        dispose?.()
        expect(await steerBeta(alpha, 'New turn')).toEqual({
          status: 'applied',
        })
      } finally {
        resume.resolve()
      }
      expect(await bounded(checked.promise)).toBe(false)
    })
  },
)

posixTest(
  'losing the initiating connection cancels its reverse steering request',
  async () => {
    await withRelay(async ({ connect }) => {
      const alpha = await connect('alpha')
      const beta = await connect('beta')
      await link(alpha, beta, ['steer'])
      const { entered, resume, checked, steer } = gatedSteer()
      await beta.bindLive(steer)
      const inflight = steerBeta(alpha, 'In flight').then(
        () => false,
        () => true,
      )
      try {
        await bounded(entered.promise)
        await alpha.close()
        expect(await bounded(inflight)).toBe(true)
      } finally {
        resume.resolve()
      }
      expect(await bounded(checked.promise)).toBe(false)
    })
  },
)

posixTest(
  'keeps endpoint ownership and refuses to replace an active or untrusted socket',
  async () => {
    await withRelay(async ({ directory, options, server, start, connect }) => {
      const stat = lstatSync(options.socketPath)
      expect(stat.isSocket()).toBe(true)
      expect(stat.mode & 0o777).toBe(0o600)
      expect(stat.nlink).toBe(1)
      await expect(start(options)).rejects.toThrow(/occupied/i)
      expect(lstatSync(options.socketPath).ino).toBe(stat.ino)

      const symlink = join(directory, 'symlink.sock')
      symlinkSync(options.socketPath, symlink)
      await expect(
        connect('symlink', { socketPath: symlink }),
      ).rejects.toThrow()
      const alias = join(directory, 'alias.sock')
      linkSync(options.socketPath, alias)
      await expect(connect('alias', { socketPath: alias })).rejects.toThrow()
      unlinkSync(alias)
      chmodSync(directory, 0o755)
      try {
        await expect(connect('unsafe')).rejects.toThrow(/owner-private/i)
      } finally {
        chmodSync(directory, 0o700)
      }
      const alpha = await connect('alpha')
      expect((await snapshot(alpha)).id).toBe('alpha')

      unlinkSync(options.socketPath)
      writeFileSync(options.socketPath, 'replacement', { mode: 0o600 })
      await server.close()
      expect(readFileSync(options.socketPath, 'utf8')).toBe('replacement')
    })
  },
)

posixTest(
  'disconnects an oversized wire frame without interrupting authorized users',
  async () => {
    await withRelay(async ({ options, connect }) => {
      const client = createConnection({ path: options.socketPath })
      try {
        const closed = new Promise<void>((resolve) =>
          client.once('close', resolve),
        )
        client.on('error', () => {})
        client.once('connect', () =>
          client.write(Buffer.alloc(512 * 1024 + 1, 120)),
        )
        await bounded(closed)
        expect((await snapshot(await connect('owner'))).id).toBe('owner')
      } finally {
        client.destroy()
      }
    })
  },
)

posixTest(
  'retains completed work and ownership across a relay host restart without replaying launches',
  async () => {
    await withRelay(async ({ options, makeHost, server, start, connect }) => {
      const alpha = await connect('alpha')
      const finished = completion('finished')
      await alpha.recordLaunch(finished)
      await alpha.recordLaunch(completion('unfinished'))
      expect(await alpha.publish(finished, false)).toBe(true)
      const before = await snapshot(alpha)
      expect(before.inbox.map(({ id }) => id)).toEqual(['finished'])
      await server.close()
      expect(
        lstatSync(options.socketPath, { throwIfNoEntry: false }),
      ).toBeUndefined()
      await start({ ...options, host: makeHost(), token: 'rotated-token' })
      await expect(
        connect('alpha', { token: 'rotated-token', proof: 'wrong-proof' }),
      ).rejects.toThrow()
      const recovered = await connect('alpha', { token: 'rotated-token' })
      const after = await snapshot(recovered)
      expect(after.revision).toBeGreaterThan(before.revision)
      expect(after.inbox).toEqual([
        { ...finished, read: false, sequence: before.inbox[0].sequence },
        expect.objectContaining({
          id: 'unfinished',
          completion: { jobId: 'unfinished', status: 'interrupted' },
        }),
      ])
      expect(await recovered.pending()).toEqual([])
    })
  },
)
