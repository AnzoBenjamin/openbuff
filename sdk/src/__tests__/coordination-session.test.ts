import { expect, mock, spyOn, test } from 'bun:test'
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  MAX_COORDINATION_BATCH,
  MAX_COORDINATION_TEXT,
  type AgentEnvelope,
  type CoordinationGrant,
} from '@codebuff/common/types/agent-coordination'

import {
  CoordinationHost,
  type CoordinationSession,
} from '../services/coordination-session'

const posixTest = test.skipIf(!process.geteuid)

async function withStore(
  run: (path: string, directory: string) => Promise<void>,
) {
  const directory = mkdtempSync(
    join(realpathSync(tmpdir()), 'openbuff-mailbox-'),
  )
  try {
    await run(join(directory, 'mailbox.json'), directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function invite(
  session: CoordinationSession,
  grants: CoordinationGrant[],
) {
  const result = await session.control({ op: 'invite', grants })
  expect(result.status).toBe('ok')
  if (!result.code) throw new Error('Missing invitation code')
  return result.code
}

async function snapshot(session: CoordinationSession) {
  const reply = await session.control({ op: 'snapshot' })
  expect(reply.status).toBe('ok')
  if (!reply.snapshot) throw new Error('Missing mailbox snapshot')
  return reply.snapshot
}

function completion(
  id: string,
  status: 'completed' | 'interrupted' = 'completed',
): AgentEnvelope {
  return {
    id,
    kind: 'completion',
    from: 'agent:worker',
    label: 'Worker',
    text: 'Work result',
    createdAt: Date.now(),
    completion: { jobId: id, status },
  }
}

posixTest(
  'durable handoffs and independent receipts survive time and restart; unfinished launches do not replay',
  async () => {
    await withStore(async (path) => {
      const clock = spyOn(Date, 'now').mockReturnValue(1_000_000)
      try {
        const host = new CoordinationHost({ path })
        const sender = host.open('sender', 'Sender')
        const recipient = host.open('recipient', 'Recipient')
        host.ownerProof('recipient', 'a'.repeat(64))
        expect(host.ownerProof('recipient', 'b'.repeat(64))).toBe(
          'a'.repeat(64),
        )
        expect(
          await recipient.control({
            op: 'link',
            code: await invite(sender, ['message']),
          }),
        ).toEqual({ status: 'ok' })
        expect(await sender.control({ op: 'role', role: 'lead' })).toEqual({
          status: 'ok',
        })
        for (const [id, kind] of [
          ['ui-read', 'handoff'],
          ['model-ack', 'blocker'],
          ['unread', 'handoff'],
        ] as const) {
          expect(
            sender.sendAgentMail('session:recipient', { id, kind, text: id }),
          ).toEqual({ status: 'queued' })
        }
        expect(
          await recipient.control({ op: 'read', ids: ['ui-read'] }),
        ).toEqual({ status: 'ok' })
        recipient.acknowledge(['model-ack'])
        expect(recipient.pending().map((item) => item.id)).toEqual([
          'ui-read',
          'unread',
        ])

        recipient.recordLaunch(completion('uncertain', 'interrupted'))
        recipient.recordLaunch(completion('settled', 'interrupted'))
        const result = completion('settled')
        expect(recipient.publish(result, false)).toBe(true)
        expect(recipient.publish(result, false)).toBe(true)
        recipient.recordLaunch(completion('settled', 'interrupted'))
        expect(
          (await snapshot(recipient)).inbox.map((item) => item.id),
        ).not.toContain('uncertain')
        const revision = (await snapshot(recipient)).revision

        clock.mockReturnValue(Date.now() + 48 * 60 * 60 * 1_000)
        const restored = new CoordinationHost({ path })
        expect(restored.has('recipient')).toBe(true)
        expect(restored.ownerProof('recipient')).toBe('a'.repeat(64))
        const reopened = restored.open('recipient')
        const recovered = await snapshot(reopened)
        expect(recovered.revision).toBeGreaterThan(revision)
        expect(recovered.label).toBe('Recipient')
        expect(JSON.stringify(recovered)).not.toContain('a'.repeat(64))
        expect(recovered.peers).toEqual([
          { id: 'sender', label: 'Sender', role: 'lead', grants: ['message'] },
        ])
        expect(recovered.inbox.map(({ id, read }) => [id, read])).toEqual([
          ['ui-read', true],
          ['model-ack', false],
          ['unread', false],
          ['uncertain', false],
          ['settled', false],
        ])
        expect(
          recovered.inbox.find((item) => item.id === 'uncertain'),
        ).toMatchObject({
          completion: { status: 'interrupted', jobId: 'uncertain' },
          text: expect.stringMatching(/unknown/i),
        })
        expect(
          recovered.inbox.find((item) => item.id === 'settled')?.completion
            ?.status,
        ).toBe('completed')
        expect(reopened.pending().map((item) => item.id)).toEqual([
          'ui-read',
          'unread',
        ])
        reopened.acknowledge(['ui-read'])
        expect(
          new CoordinationHost({ path })
            .open('recipient')
            .pending()
            .map((item) => item.id),
        ).toEqual(['unread'])
        expect(statSync(path).mode & 0o777).toBe(0o600)
      } finally {
        clock.mockRestore()
      }
    })
  },
)

test('mutual links have exact grants, expiring one-use invites, and no lead or unlinked bypass', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1_000_000)
  try {
    const host = new CoordinationHost()
    const alpha = host.open('alpha')
    const beta = host.open('beta')
    const outsider = host.open('outsider')
    expect(host.has('missing')).toBe(false)
    expect(await alpha.control({ op: 'invite', grants: [] })).toMatchObject({
      status: 'denied',
    })
    const expired = await invite(alpha, ['message'])
    clock.mockReturnValue(Date.now() + 60 * 60 * 1_000)
    expect(await beta.control({ op: 'link', code: expired })).toMatchObject({
      status: 'denied',
    })
    const code = await invite(alpha, ['observe', 'steer'])
    expect(await alpha.control({ op: 'link', code })).toMatchObject({
      status: 'denied',
    })
    expect(await beta.control({ op: 'link', code })).toEqual({ status: 'ok' })
    expect(await outsider.control({ op: 'link', code })).toMatchObject({
      status: 'denied',
    })
    expect((await snapshot(outsider)).peers).toEqual([])
    expect((await snapshot(alpha)).peers).toEqual([
      {
        id: 'beta',
        label: 'beta',
        role: 'orchestrator',
        grants: ['observe', 'steer'],
        active: false,
      },
    ])
    expect((await snapshot(beta)).peers[0]).toMatchObject({
      id: 'alpha',
      grants: ['observe', 'steer'],
      active: false,
    })
    expect(await alpha.control({ op: 'role', role: 'lead' })).toEqual({
      status: 'ok',
    })
    expect(
      await alpha.control({
        op: 'send',
        peer: 'beta',
        kind: 'handoff',
        text: 'denied',
      }),
    ).toMatchObject({ status: 'denied' })
    expect(
      beta.sendAgentMail('alpha', {
        id: 'denied',
        kind: 'blocker',
        text: 'denied',
      }),
    ).toMatchObject({ status: 'denied' })

    const steer = mock(async (_text: string) => 'applied' as const)
    const close = beta.bindLive(steer)!
    expect((await snapshot(alpha)).peers[0].active).toBe(true)
    expect(
      await alpha.control({ op: 'steer', peer: 'beta', text: 'follow up' }),
    ).toEqual({ status: 'applied' })
    expect(steer.mock.calls[0]?.[0]).toBe('follow up')
    expect(await beta.control({ op: 'unlink', peer: 'alpha' })).toEqual({
      status: 'ok',
    })
    expect((await snapshot(alpha)).peers).toEqual([])
    expect((await snapshot(beta)).peers).toEqual([])
    expect(
      await alpha.control({ op: 'steer', peer: 'beta', text: 'revoked' }),
    ).toMatchObject({ status: 'denied' })
    expect(steer).toHaveBeenCalledTimes(1)
    close()
  } finally {
    clock.mockRestore()
  }
})

test('unlink invalidates open invitations from either participant, not unrelated owners', async () => {
  const host = new CoordinationHost()
  const alpha = host.open('alpha')
  const beta = host.open('beta')
  const gamma = host.open('gamma')
  const outsider = host.open('outsider')
  const oldAlpha = await invite(alpha, ['message', 'steer'])
  const oldBeta = await invite(beta, ['steer'])
  const unrelated = await invite(gamma, ['observe'])
  expect(
    await beta.control({ op: 'link', code: await invite(alpha, ['message']) }),
  ).toEqual({ status: 'ok' })

  expect(await alpha.control({ op: 'unlink', peer: beta.id })).toEqual({
    status: 'ok',
  })
  for (const [recipient, code] of [
    [alpha, oldBeta],
    [beta, oldAlpha],
    [outsider, oldAlpha],
    [outsider, oldBeta],
  ] as const) {
    expect(await recipient.control({ op: 'link', code })).toEqual({
      status: 'denied',
    })
  }
  expect(await outsider.control({ op: 'link', code: unrelated })).toEqual({
    status: 'ok',
  })
  expect(
    await beta.control({ op: 'link', code: await invite(alpha, ['observe']) }),
  ).toEqual({ status: 'ok' })
  expect((await snapshot(beta)).peers).toMatchObject([
    { id: alpha.id, grants: ['observe'] },
  ])
})

posixTest(
  'revocation blocks both directions of delivery and old unread mail cannot return after relink or restart',
  async () => {
    await withStore(async (path) => {
      let host = new CoordinationHost({ path })
      let alpha = host.open('alpha')
      let beta = host.open('beta')
      await beta.control({ op: 'link', code: await invite(alpha, ['message']) })
      const mail = {
        id: 'handoff',
        kind: 'handoff',
        text: 'before revoke',
      } as const
      expect(alpha.sendAgentMail('beta', mail)).toEqual({ status: 'queued' })
      expect(alpha.sendAgentMail('session:beta', mail)).toEqual({
        status: 'queued',
      })
      expect(beta.pending()).toHaveLength(1)
      expect(beta.sendAgentMail('alpha', { ...mail, id: 'other' })).toEqual({
        status: 'queued',
      })
      expect(await alpha.control({ op: 'unlink', peer: 'beta' })).toEqual({
        status: 'ok',
      })
      expect(alpha.sendAgentMail('beta', mail)).toMatchObject({
        status: 'denied',
      })
      expect(beta.pending()).toEqual([])
      expect(alpha.pending()).toEqual([])
      await beta.control({ op: 'read', ids: [mail.id] })
      expect((await snapshot(beta)).inbox).toEqual([])

      host = new CoordinationHost({ path })
      alpha = host.open('alpha')
      beta = host.open('beta')
      expect((await snapshot(beta)).peers).toEqual([])
      await beta.control({ op: 'link', code: await invite(alpha, ['message']) })
      expect(beta.pending()).toEqual([])
      expect((await snapshot(alpha)).inbox).toEqual([])
    })
  },
)

posixTest(
  'idle mail never starts work, nudges stay live-only, and stale cleanup cannot close a new live binding',
  async () => {
    await withStore(async (path) => {
      const host = new CoordinationHost({ path })
      const alpha = host.open('alpha')
      const beta = host.open('beta')
      await beta.control({
        op: 'link',
        code: await invite(alpha, ['message', 'steer']),
      })
      const nudge = {
        id: 'nudge',
        kind: 'nudge',
        text: 'ephemeral only',
      } as const
      expect(alpha.sendAgentMail('beta', nudge)).toMatchObject({
        status: 'not-delivered',
      })
      expect(
        await alpha.control({ op: 'steer', peer: 'beta', text: 'idle' }),
      ).toEqual({ status: 'not-delivered' })
      expect(
        await alpha.control({
          op: 'send',
          peer: 'beta',
          kind: 'handoff',
          text: 'for later',
        }),
      ).toEqual({ status: 'queued' })
      expect(beta.pending().map((item) => item.text)).toEqual(['for later'])
      const old = mock(async () => 'applied' as const)
      const current = mock(async (_text: string) => 'applied' as const)
      const closeOld = beta.bindLive(old)!
      expect(alpha.sendAgentMail('beta', nudge)).toEqual({ status: 'queued' })
      expect(beta.pending().map((item) => item.kind)).toEqual([
        'handoff',
        'nudge',
      ])
      expect(host.open('beta').bindLive(current)).toBeUndefined()
      closeOld()
      const closeCurrent = host.open('beta').bindLive(current)!
      closeOld()
      expect(beta.pending().map((item) => item.kind)).toEqual(['handoff'])
      expect((await snapshot(alpha)).peers[0]).not.toHaveProperty('active')
      expect(
        await alpha.control({
          op: 'steer',
          peer: 'beta',
          text: 'only explicit steering',
        }),
      ).toEqual({ status: 'applied' })
      expect(old).not.toHaveBeenCalled()
      expect(current.mock.calls[0]?.[0]).toBe('only explicit steering')
      expect(alpha.sendAgentMail('beta', nudge)).toEqual({ status: 'queued' })
      expect(readFileSync(path, 'utf8')).not.toContain(nudge.text)
      closeCurrent()
      expect(beta.pending().map((item) => item.kind)).toEqual(['handoff'])
      expect(
        new CoordinationHost({ path })
          .open('beta')
          .pending()
          .map((item) => item.kind),
      ).toEqual(['handoff'])
    })
  },
)

test('wait responds to local changes without polling, and removes the exact abort listener', async () => {
  const host = new CoordinationHost()
  const owner = host.open('owner')
  const unrelated = host.open('unrelated')
  const revision = (await snapshot(owner)).revision
  const controller = new AbortController()
  const addAbort = spyOn(controller.signal, 'addEventListener')
  const removeAbort = spyOn(controller.signal, 'removeEventListener')
  const waited = owner.control({ op: 'wait', revision }, controller.signal)
  const settled = mock(() => {})
  void waited.then(settled)
  unrelated.publish(completion('unrelated'))
  await Promise.resolve()
  expect(settled).not.toHaveBeenCalled()
  owner.publish(completion('owner'))
  // Resolve in this turn's microtask queue, before a polling timer could fire.
  for (let i = 0; i < 8; i++) await Promise.resolve()
  expect(settled).toHaveBeenCalledTimes(1)
  const change = await waited
  expect(change.snapshot?.revision).toBeGreaterThan(revision)
  expect(change.snapshot?.inbox.map((item) => item.id)).toEqual(['owner'])
  expect(addAbort).toHaveBeenCalledTimes(1)
  expect(removeAbort).toHaveBeenCalledWith('abort', addAbort.mock.calls[0][1])
  expect(await owner.control({ op: 'wait', revision })).toEqual(change)

  const cancelled = owner.control(
    { op: 'wait', revision: change.snapshot!.revision },
    controller.signal,
  )
  controller.abort()
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
  expect(removeAbort).toHaveBeenCalledTimes(2)
  expect(removeAbort).toHaveBeenLastCalledWith(
    'abort',
    addAbort.mock.calls[1][1],
  )
  await expect(
    owner.control({ op: 'wait', revision }, controller.signal),
  ).rejects.toMatchObject({ name: 'AbortError' })
  const listener = mock(() => {})
  const unsubscribe = owner.subscribe(listener)
  owner.publish(completion('notify'))
  unsubscribe()
  owner.publish(completion('later'))
  expect(listener).toHaveBeenCalledTimes(1)
})

test('bounds text and batches and retains unread data under pressure', async () => {
  const host = new CoordinationHost()
  const sender = host.open('sender')
  const recipient = host.open('recipient')
  await recipient.control({
    op: 'link',
    code: await invite(sender, ['message']),
  })
  expect(
    sender.sendAgentMail('recipient', {
      id: 'large',
      kind: 'handoff',
      text: 'x'.repeat(MAX_COORDINATION_TEXT + 1),
    }),
  ).toMatchObject({ status: 'denied' })
  let accepted = 0
  for (; accepted < 128; accepted++) {
    const reply = sender.sendAgentMail('recipient', {
      id: `${accepted}`,
      kind: 'handoff',
      text: 'keep me',
    })
    if (reply.status === 'full') break
    expect(reply.status).toBe('queued')
  }
  expect(accepted).toBeGreaterThan(MAX_COORDINATION_BATCH)
  expect(accepted).toBeLessThan(128)
  const batch = recipient.pending().map((item) => item.id)
  expect(batch).toEqual(
    Array.from({ length: MAX_COORDINATION_BATCH }, (_, index) => `${index}`),
  )
  const revision = (await snapshot(recipient)).revision
  expect(recipient.pending(batch).map(({ id }) => id)).toEqual(
    Array.from(
      { length: Math.min(MAX_COORDINATION_BATCH, accepted - batch.length) },
      (_, index) => `${batch.length + index}`,
    ),
  )
  expect(() => recipient.pending(Array<string>(1_024).fill('x'))).toThrow()
  expect(recipient.pending().map(({ id }) => id)).toEqual(batch)
  expect((await snapshot(recipient)).revision).toBe(revision)
  const overflow = { id: 'overflow', kind: 'blocker', text: 'new' } as const
  recipient.acknowledge(batch)
  expect(sender.sendAgentMail('recipient', overflow)).toMatchObject({
    status: 'full',
  })
  expect(
    await recipient.control({ op: 'read', ids: [...batch, 'overflow'] }),
  ).toMatchObject({ status: 'denied' })
  expect((await snapshot(recipient)).inbox.map((item) => item.id)).toEqual(
    batch,
  )
  expect(await recipient.control({ op: 'read', ids: [batch[0]] })).toEqual({
    status: 'ok',
  })
  expect(sender.sendAgentMail('recipient', overflow)).toEqual({
    status: 'queued',
  })
  expect((await snapshot(recipient)).inbox.map((item) => item.id)).toContain(
    batch[1],
  )
})

posixTest('an owned reservation is private and transient until consumed', async () => {
  await withStore(async (path) => {
    const host = new CoordinationHost({ path })
    const original = readFileSync(path, 'utf8')
    const digest = 'a'.repeat(64)
    const early = host.reserveOwned('future', 'Future', digest)
    expect(host.has('future')).toBe(false)
    expect(host.ownerProof('future')).toBeUndefined()
    expect(readFileSync(path, 'utf8')).toBe(original)
    expect(() => host.open('future')).toThrow()
    expect(() => host.openOwned('future', 'Other', digest)).toThrow()
    expect(() => host.reserveOwned('future', 'Other', digest)).toThrow()
    early.release()
    expect(() => early.commit()).toThrow()
    expect(readFileSync(path, 'utf8')).toBe(original)

    const admitted = host.reserveOwned('future', 'Admitted', digest)
    early.release()
    const session = admitted.commit()
    admitted.release()
    expect(() => admitted.commit()).toThrow()
    expect(session.durable).toBe(true)
    expect(host.ownerProof(session.id)).toBe(digest)
    const reopened = new CoordinationHost({ path })
    expect(reopened.ownerProof(session.id)).toBe(digest)
    expect((await snapshot(reopened.open(session.id))).label).toBe('Admitted')
  })
})

test('owned reservations share capacity with open and imported identities', () => {
  const host = new CoordinationHost()
  const digest = 'a'.repeat(64)
  for (let i = 0; i < 31; i++) host.open(`existing-${i}`)
  const last = host.reserveOwned('last', 'Last', digest)
  expect(host.open('existing-0').id).toBe('existing-0')
  expect(() => host.reserveOwned('overflow', 'Overflow', digest)).toThrow(/full/)
  expect(() => host.openOwned('overflow', 'Overflow', digest)).toThrow(/full/)
  expect(() => host.open('overflow')).toThrow(/full/)

  const legacy = new CoordinationHost()
  legacy.open('last')
  const transfer = {
    source: 'b'.repeat(64),
    pairs: [],
    sessions: legacy.exportMailboxGraph().sessions.map((session) => ({
      ...session,
      ownerDigest: digest,
    })),
  }
  expect(() => host.importMailboxGraph(transfer)).toThrow()
  expect(() =>
    host.importMailboxGraph({
      ...transfer,
      sessions: [{ ...transfer.sessions[0], id: 'overflow' }],
    }),
  ).toThrow()
  expect(host.has('overflow')).toBe(false)
  last.release()
  expect(host.openOwned('replacement', 'Replacement', digest).id).toBe(
    'replacement',
  )
  expect(host.has('last')).toBe(false)
  expect(() => host.open('overflow')).toThrow(/full/)
})

posixTest(
  'refuses unsafe or unreadable state and fails a write without replacing the last committed mailbox',
  async () => {
    await withStore(async (path, directory) => {
      const target = join(directory, 'target.json')
      writeFileSync(target, 'unrecognized state', { mode: 0o600 })
      symlinkSync(target, path)
      expect(() => new CoordinationHost({ path })).toThrow()
      rmSync(path)
      linkSync(target, path)
      expect(() => new CoordinationHost({ path })).toThrow()
      rmSync(path)
      expect(() => new CoordinationHost({ path: target })).toThrow()
      expect(readFileSync(target, 'utf8')).toBe('unrecognized state')
      expect(() => new CoordinationHost({ path: 'relative.json' })).toThrow()

      const host = new CoordinationHost({ path })
      const session = host.open('owner')
      expect(session.publish(completion('preserve'))).toBe(true)
      chmodSync(path, 0o644)
      expect(() => new CoordinationHost({ path })).toThrow()
      expect(() => session.publish(completion('not committed'))).toThrow()
      chmodSync(path, 0o600)
      expect(session.pending().map((item) => item.id)).toEqual(['preserve'])
      const restored = new CoordinationHost({ path })
      expect(
        restored
          .open('owner')
          .pending()
          .map((item) => item.id),
      ).toEqual(['preserve'])
      expect(() => session.publish(completion('stale writer'))).toThrow()
    })
  },
)
