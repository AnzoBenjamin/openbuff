import { expect, test } from 'bun:test'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  connectCoordinationRelay,
  CoordinationHost,
  serveCoordinationRelay,
  type RelayCoordinationSession,
} from '@openbuff/sdk'

import { reconnectingMailbox } from '../local-coordination-relay'
import {
  chooseLocalRelaySocket,
  localRelayPaths,
  publishLocalRelaySocket,
  readLocalRelaySocket,
} from '../local-relay-endpoint'

const unix = test.skipIf(!process.geteuid)

unix(
  'uses the private profile when it fits, even with no OS runtime directories',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'o')))
    try {
      const paths = localRelayPaths(root)
      const direct = join(paths.directory, 's')
      if (Buffer.byteLength(direct) <= 100)
        expect(chooseLocalRelaySocket(paths, [])).toBe(direct)
      else
        expect(() => chooseLocalRelaySocket(paths, [])).toThrow(
          'No private Unix socket path fits',
        )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

unix(
  'rejects unsafe or overlong candidates and all clients use the chosen endpoint',
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'o')))
    try {
      const paths = localRelayPaths(join(root, 'long-profile-'.repeat(9)))
      const unsafe = join(root, 'u')
      const suitable = join(root, 'r')
      const other = join(root, 'a')
      for (const directory of [unsafe, suitable, other])
        mkdirSync(directory, { mode: 0o700 })
      chmodSync(unsafe, 0o777)
      const socket = chooseLocalRelaySocket(paths, [
        undefined,
        'relative',
        join(root, 'missing'),
        unsafe,
        suitable,
      ])
      expect(socket).toBe(join(suitable, paths.namespace, 's'))
      expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(100)
      publishLocalRelaySocket(paths, socket)
      expect(readLocalRelaySocket(paths)).toBe(socket)
      expect(lstatSync(paths.descriptor).mode & 0o777).toBe(0o600)
      const independentlyResolvedPaths = localRelayPaths(paths.profile)
      expect(
        chooseLocalRelaySocket(independentlyResolvedPaths, [other]),
      ).not.toBe(socket)
      expect(readLocalRelaySocket(independentlyResolvedPaths)).toBe(socket)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

async function withMailboxRelay(
  run: (fixture: {
    start: () => ReturnType<typeof serveCoordinationRelay>
    connect: (id: string) => Promise<RelayCoordinationSession>
  }) => Promise<void>,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'o')))
  const paths = localRelayPaths(root)
  const socketPath = chooseLocalRelaySocket(paths, [])
  const token = 'local-relay-test-token'
  const servers: Awaited<ReturnType<typeof serveCoordinationRelay>>[] = []
  const ports: RelayCoordinationSession[] = []
  try {
    await run({
      async start() {
        const server = await serveCoordinationRelay({
          socketPath,
          token,
          host: new CoordinationHost({ path: join(paths.directory, 'mail.json') }),
        })
        servers.push(server)
        publishLocalRelaySocket(paths, socketPath)
        return server
      },
      async connect(id) {
        const port = await connectCoordinationRelay({
          socketPath: readLocalRelaySocket(paths),
          token,
          sessionId: id,
          label: id,
          proof: `test-proof-${id}`,
          workspace: root,
        })
        ports.push(port)
        return port
      },
    })
  } finally {
    try {
      await Promise.all(ports.map((port) => port.close()))
      await Promise.all(servers.map((server) => server.close()))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function gate() {
  let open!: () => void
  const promise = new Promise<void>((resolve) => { open = resolve })
  return { promise, open }
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  const timeout = gate()
  const timer = setTimeout(timeout.open, 1_500)
  try {
    return await Promise.race([
      promise,
      timeout.promise.then(() => { throw new Error('Local relay did not settle') }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function linkForSteering(alpha: RelayCoordinationSession, beta: RelayCoordinationSession) {
  const { code } = await alpha.control({ op: 'invite', grants: ['observe', 'steer'] })
  if (!code) throw new Error('Missing invitation')
  expect(await beta.control({ op: 'link', code })).toEqual({ status: 'ok' })
}

const steerBeta = (alpha: RelayCoordinationSession, text: string) =>
  alpha.control({ op: 'steer', peer: 'beta', text })

unix('recovers the live host callback after the relay endpoint reopens, without an inbox request', async () => {
  await withMailboxRelay(async ({ start, connect }) => {
    const server = await start()
    let alpha = await connect('alpha')
    const beta = await connect('beta')
    await linkForSteering(alpha, beta)
    const offlineAttempt = gate()
    let attempts = 0
    const mailbox = reconnectingMailbox('beta', async () => {
      attempts++
      try {
        return await connect('beta')
      } catch (error) {
        offlineAttempt.open()
        throw error
      }
    }, beta)
    const delivered: string[] = []
    try {
      const release = await mailbox.bindLive(async (text, allowed) => {
        if (!(await allowed?.())) return 'not-delivered'
        delivered.push(text)
        return 'applied'
      })
      expect(release).toBeFunction()
      expect(await steerBeta(alpha, 'before disconnect')).toEqual({ status: 'applied' })
      expect(attempts).toBe(0)
      await server.close()
      await bounded(offlineAttempt.promise)
      await start()
      alpha = await connect('alpha')
      const { snapshot } = await alpha.control({ op: 'snapshot' })
      if (!snapshot) throw new Error('Missing snapshot')
      const ready = snapshot.peers[0]?.active
        ? snapshot
        : (await alpha.control({ op: 'wait', revision: snapshot.revision }, AbortSignal.timeout(1_500))).snapshot
      expect(ready?.peers[0]?.active).toBe(true)
      expect(attempts).toBeGreaterThanOrEqual(2)
      expect(await steerBeta(alpha, 'after reconnect')).toEqual({ status: 'applied' })
      expect(await alpha.control({ op: 'unlink', peer: 'beta' })).toEqual({ status: 'ok' })
      expect(await steerBeta(alpha, 'revoked')).toEqual({ status: 'denied' })
      expect(delivered).toEqual(['before disconnect', 'after reconnect'])
      await release?.()
    } finally {
      await mailbox.close()
    }
  })
})

unix('fences a releasing run during a late bind receipt and admits only the next local run', async () => {
  await withMailboxRelay(async ({ start, connect }) => {
    await start()
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    await linkForSteering(alpha, beta)
    const acquired = gate()
    const acknowledge = gate()
    let first = true
    const mailbox = reconnectingMailbox('beta', async () => {
      const port = await connect('beta')
      return {
        ...port,
        async bindLive(steer) {
          const dispose = await port.bindLive(steer)
          if (first) {
            first = false
            acquired.open()
            await acknowledge.promise
          }
          return dispose
        },
      }
    }, beta)
    const delivered: string[] = []
    const receive = (run: string): Parameters<typeof mailbox.bindLive>[0] =>
      async (text, allowed) => {
        if (!(await allowed?.())) return 'not-delivered'
        delivered.push(`${run}: ${text}`)
        return 'applied'
      }
    try {
      const release = await mailbox.bindLive(receive('old'))
      if (!release) throw new Error('Missing live lease')
      expect(await mailbox.bindLive(receive('parallel'))).toBeUndefined()
      await beta.close()
      await bounded(acquired.promise)
      expect(await steerBeta(alpha, 'recovered')).toEqual({ status: 'applied' })
      const releasing = release()
      expect(await steerBeta(alpha, 'after release started')).toEqual({ status: 'not-delivered' })
      const next = mailbox.bindLive(receive('current'))
      acknowledge.open()
      await bounded(Promise.resolve(releasing))
      const releaseNext = await bounded(Promise.resolve(next))
      expect(releaseNext).toBeFunction()
      await release()
      expect(await steerBeta(alpha, 'new run')).toEqual({ status: 'applied' })
      expect(delivered).toEqual(['old: recovered', 'current: new run'])
      await releaseNext?.()
      expect(await steerBeta(alpha, 'after final release')).toEqual({ status: 'not-delivered' })
    } finally {
      acknowledge.open()
      await mailbox.close()
    }
  })
})

unix('does not reclaim a live lease superseded by a different owner connection', async () => {
  await withMailboxRelay(async ({ start, connect }) => {
    await start()
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    await linkForSteering(alpha, beta)
    let reopens = 0
    const mailbox = reconnectingMailbox('beta', () => {
      reopens++
      return connect('beta')
    }, beta)
    const delivered: string[] = []
    try {
      const release = await mailbox.bindLive(async (): Promise<'not-delivered'> => 'not-delivered')
      expect(release).toBeFunction()
      const replacement = await connect('beta')
      expect(await replacement.bindLive(async (text, allowed) => {
        if (!(await allowed?.())) return 'not-delivered'
        delivered.push(text)
        return 'applied'
      })).toBeFunction()
      await bounded(beta.closed)
      await Bun.sleep(150)
      expect(reopens).toBe(0)
      await release?.()
      expect(await steerBeta(alpha, 'replacement')).toEqual({ status: 'applied' })
      expect(delivered).toEqual(['replacement'])
    } finally {
      await mailbox.close()
    }
  })
})

unix('joins concurrent closes during a recovery open and never binds a late connection', async () => {
  await withMailboxRelay(async ({ start, connect }) => {
    await start()
    const alpha = await connect('alpha')
    const beta = await connect('beta')
    await linkForSteering(alpha, beta)
    const opening = gate()
    const resume = gate()
    let binds = 0
    const mailbox = reconnectingMailbox('beta', async () => {
      opening.open()
      await resume.promise
      const port = await connect('beta')
      return { ...port, bindLive: (steer) => { binds++; return port.bindLive(steer) } }
    }, beta)
    try {
      const release = await mailbox.bindLive(async (): Promise<'not-delivered'> => 'not-delivered')
      expect(release).toBeFunction()
      await beta.close()
      await bounded(opening.promise)
      const first = mailbox.close()
      const second = mailbox.close()
      expect(second).toBe(first)
      await release?.()
      resume.open()
      await bounded(first)
      expect(binds).toBe(0)
      expect(await steerBeta(alpha, 'closed')).toEqual({ status: 'not-delivered' })
      await expect(mailbox.ready()).rejects.toThrow('closed')
    } finally {
      resume.open()
      await mailbox.close()
    }
  })
})
