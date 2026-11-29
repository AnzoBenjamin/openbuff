import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import { openWorktreeJobDirectory } from '../services/worktree-job-directory'
import { connectWorktreeJobsViewer } from '../services/worktree-jobs-relay'
import { openWorktreeServiceReservations } from '../services/worktree-service-reservations'

const local = test.skipIf(typeof process.geteuid !== 'function')
const request = {
  op: 'reserve',
  name: 'dev-server',
  fingerprint: 'a'.repeat(64),
  ports: [8123, 8124],
  requestId: 'first-request',
} as const
const copy = () => ({ ...request, ports: [...request.ports] })

local(
  'separate authenticated operators race for one durable launch; uncertain starts keep the name and ports reserved',
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-service-wire-')),
    )
    const cwd = join(root, 'actual')
    const other = join(root, 'other')
    mkdirSync(cwd)
    mkdirSync(other)
    const socketPath = join(root, 'r.sock')
    const token = 'own-profile-test'
    const reservations = join(root, 'service-reservations.json')
    const start = () =>
      serveCoordinationRelay({
        socketPath,
        token,
        host: new CoordinationHost(),
        worktreeJobs: openWorktreeJobDirectory(
          join(root, 'jobs.json'),
          join(root, 'stops.json'),
          reservations,
        ),
      })
    const views: Awaited<ReturnType<typeof connectWorktreeJobsViewer>>[] = []
    const attach = async (cwd: string, operator: string) => {
      const view = await connectWorktreeJobsViewer({
        socketPath,
        token,
        cwd,
        operator,
      })
      views.push(view)
      return view
    }
    let relay: Awaited<ReturnType<typeof start>> | undefined
    try {
      relay = await start()
      const a = await attach(cwd, 'operator-a')
      const b = await attach(cwd, 'operator-b')
      const foreign = await attach(other, 'operator-a')
      const [first, next] = await Promise.all([
        a.services(copy()),
        b.services({ ...copy(), ports: [8124, 8123] }),
      ])
      const [winner, owner, borrower, joined] =
        first.status === 'launch'
          ? ([first, a, b, next] as const)
          : ([next, b, a, first] as const)
      if (winner.status !== 'launch' || joined.status !== 'joined')
        throw new Error('Expected one launch reservation and one joined lease.')
      expect(joined.service.id).toBe(winner.service.id)
      expect(joined.service.consumers).toBe(2)
      expect(joined).not.toHaveProperty('launchProof')
      expect(readFileSync(reservations, 'utf8')).not.toContain(
        winner.launchProof,
      )
      expect(await owner.services(copy())).toMatchObject({
        status: 'joined',
        leaseId: winner.leaseId,
      })
      expect(
        await borrower.services({
          ...copy(),
          requestId: 'changed',
          fingerprint: 'b'.repeat(64),
        }),
      ).toEqual({ status: 'conflict', reason: 'configuration' })
      expect(
        await borrower.services({
          ...copy(),
          requestId: 'collision',
          name: 'another-service',
        }),
      ).toEqual({ status: 'conflict', reason: 'port' })
      expect(await foreign.services({ op: 'list' })).toEqual({
        status: 'list',
        services: [],
      })
      const begin = {
        op: 'begin',
        serviceId: winner.service.id,
        launchProof: winner.launchProof,
      } as const
      expect(await foreign.services(begin)).toEqual({ status: 'unavailable' })
      expect(await borrower.services(begin)).toEqual({ status: 'unavailable' })
      expect(await owner.services(begin)).toMatchObject({
        status: 'begun',
        service: { phase: 'starting' },
      })
      expect(await owner.services(begin)).toMatchObject({
        status: 'blocked',
        service: { phase: 'starting' },
      })
      expect(
        await borrower.services({
          op: 'renew',
          serviceId: winner.service.id,
          leaseId: winner.leaseId,
        }),
      ).toEqual({ status: 'unavailable' })
      expect(
        await borrower.services({
          op: 'release',
          serviceId: winner.service.id,
          leaseId: joined.leaseId,
        }),
      ).toMatchObject({
        status: 'released',
        service: { consumers: 1, phase: 'starting' },
      })
      await relay.close()
      relay = await start()
      const reattached = await attach(cwd, 'operator-c')
      expect(
        await reattached.services({ ...copy(), requestId: 'new-attempt' }),
      ).toMatchObject({
        status: 'blocked',
        service: { id: winner.service.id, phase: 'unconfirmed' },
      })
      expect(
        await reattached.services({
          ...copy(),
          requestId: 'different-name',
          name: 'new-server',
        }),
      ).toEqual({ status: 'conflict', reason: 'port' })
    } finally {
      await Promise.all(views.map((view) => view.close()))
      await relay?.close()
      rmSync(root, { recursive: true, force: true })
    }
  },
)

local(
  'an unused reservation can expire, but replay does not resurrect it or duplicate a competing writer',
  () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-service-clock-')),
    )
    const path = join(root, 'reservations.json')
    const scope = 'c'.repeat(64)
    let now = 100
    const open = () => openWorktreeServiceReservations(path, () => now)
    try {
      const authority = open()
      const duplicate = open()
      const first = authority.control(scope, 'alice', copy())
      if (first.status !== 'launch') throw new Error('Expected a reservation')
      expect(
        duplicate.control(scope, 'bob', {
          ...copy(),
          requestId: 'competing-writer',
        }),
      ).toEqual({ status: 'unavailable' })
      now = first.service.startBy
      expect(
        authority.control(scope, 'alice', {
          op: 'begin',
          serviceId: first.service.id,
          launchProof: first.launchProof,
        }),
      ).toMatchObject({ status: 'blocked', service: { phase: 'retired' } })
      expect(authority.control(scope, 'alice', copy())).toMatchObject({
        status: 'blocked',
        service: { id: first.service.id },
      })
      const newLaunch = authority.control(scope, 'alice', {
        ...copy(),
        requestId: 'fresh-attempt',
      })
      expect(newLaunch).toMatchObject({ status: 'launch' })
      if (newLaunch.status === 'launch')
        expect(newLaunch.service.id).not.toBe(first.service.id)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)

local(
  'expired ready leases request one stop and block replacement until verified cleanup',
  () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-service-idle-')),
    )
    const path = join(root, 'services.json')
    const scope = 'd'.repeat(64)
    let now = 100
    const open = () => openWorktreeServiceReservations(path, () => now)
    try {
      const first = open()
      const reservation = first.control(scope, 'operator', copy())
      if (reservation.status !== 'launch')
        throw new Error('Expected launch permit')
      const id = reservation.service.id
      expect(
        first.control(scope, 'operator', {
          op: 'begin',
          serviceId: id,
          launchProof: reservation.launchProof,
        }),
      ).toMatchObject({ status: 'begun' })
      const binding = {
        jobId: 'f7103ca5-9e51-4bf7-9ef3-3713319719d4:job-owned',
        id,
        fingerprint: request.fingerprint,
        ready: true,
        state: 'running',
        canStop: true,
      }
      expect(
        first.control(
          scope,
          'operator',
          {
            op: 'bind',
            serviceId: id,
            launchProof: reservation.launchProof,
            jobId: 'job-owned',
          },
          binding,
        ),
      ).toMatchObject({ status: 'bound', service: { phase: 'ready' } })
      now += 119_999
      expect(first.reconcile(scope, () => binding)).toEqual([])
      now++
      expect(first.reconcile(scope, () => binding)).toEqual([
        { scope, serviceId: id, jobId: binding.jobId },
      ])
      expect(first.reconcile(scope, () => binding)).toEqual([])
      const restarted = open()
      expect(restarted.reconcile(scope, () => binding)).toEqual([])
      expect(
        restarted.control(scope, 'new-operator', {
          ...copy(),
          requestId: 'after-restart',
        }),
      ).toMatchObject({ status: 'blocked', service: { phase: 'unconfirmed' } })
      expect(
        restarted.reconcile(scope, () => ({
          ...binding,
          state: 'stopped',
          canStop: false,
          cleanup: 'confirmed',
        })),
      ).toEqual([])
      expect(
        restarted.control(scope, 'new-operator', {
          ...copy(),
          requestId: 'after-confirmed',
        }),
      ).toMatchObject({ status: 'launch' })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
)
