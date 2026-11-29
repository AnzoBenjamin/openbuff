import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'

import {
  serviceFingerprintSchema,
  serviceNameSchema,
  servicePortsSchema,
  worktreeServicePhaseSchema,
  worktreeServiceRequestSchema,
  type WorktreeServiceReply,
  type WorktreeServiceRequest,
} from '@codebuff/common/types/worktree-services'
import { z } from 'zod/v4'

import { openPrivateStateFile } from './private-state-file'
import {
  borrowWorktreeService,
  describeWorktreeService as description,
} from './worktree-service-borrow'
import {
  expireWorktreeService as expire,
  liveServiceLease as live,
  type WorktreeServiceStop,
  type WorktreeServiceEvidence,
} from './worktree-service-supervision'
export type {
  WorktreeServiceStop,
  WorktreeServiceEvidence,
} from './worktree-service-supervision'

const MAX_RECORDS = 128
const MAX_WORKTREE_SLOTS = 8
const MAX_LEASES = 32
const START_WINDOW_MS = 30_000
const LEASE_MS = 120_000
const RETAIN_MS = 24 * 60 * 60 * 1000
const id = z.uuid()
const time = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const unavailable = { status: 'unavailable' } as const
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const leaseSchema = z.strictObject({
  id,
  operator: serviceFingerprintSchema,
  requestId: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[A-Za-z0-9_.:-]+$/),
  expiresAt: time,
  borrowed: z.literal(true).optional(),
  released: z.literal(true).optional(),
})
const record = z
  .strictObject({
    id,
    scope: serviceFingerprintSchema,
    name: serviceNameSchema,
    fingerprint: serviceFingerprintSchema,
    approvalId: id.optional(),
    ports: servicePortsSchema,
    phase: worktreeServicePhaseSchema,
    launcher: serviceFingerprintSchema,
    launchHash: serviceFingerprintSchema,
    launchLease: id,
    startBy: time,
    updatedAt: time,
    jobId: z
      .string()
      .min(1)
      .max(160)
      .regex(/^[A-Za-z0-9_.:-]+$/)
      .optional(),
    stopIssued: z.literal(true).optional(),
    leases: z.array(leaseSchema).max(MAX_LEASES),
  })
  .refine(
    (row) =>
      (!(row.phase === 'ready' || row.phase === 'stopping' || row.stopIssued) ||
        row.jobId !== undefined) &&
      new Set(row.leases.map((lease) => lease.id)).size === row.leases.length &&
      row.leases.some(
        (lease) =>
          lease.id === row.launchLease && lease.operator === row.launcher,
      ),
  )
export type ReservedWorktreeService = z.infer<typeof record>
type Record = ReservedWorktreeService
type Lease = z.infer<typeof leaseSchema>
const fileSchema = z
  .strictObject({
    version: z.literal(1),
    records: z.array(record).max(MAX_RECORDS),
  })
  .refine(({ records }) => {
    if (new Set(records.map((row) => row.id)).size !== records.length)
      return false
    const active = records.filter((row) => row.phase !== 'retired')
    if (
      active.some((row, index) =>
        active
          .slice(0, index)
          .some(
            (old) =>
              old.scope === row.scope &&
              (old.name === row.name ||
                row.ports.some((port) => old.ports.includes(port))),
          ),
      )
    )
      return false
    const claims = records.flatMap((row) =>
      row.leases.map((lease) =>
        JSON.stringify([row.scope, lease.operator, lease.requestId]),
      ),
    )
    return claims.length === new Set(claims).size
  })
const changedPhase = (
  row: Record,
  phase: Record['phase'],
  now: number,
): Record => ({ ...row, phase, updatedAt: Math.max(row.updatedAt, now) })

export type WorktreeServiceReservations = {
  control(
    scope: string,
    operator: string,
    request: WorktreeServiceRequest,
    binding?: WorktreeServiceEvidence,
  ): WorktreeServiceReply
  reconcile(
    scope: string,
    observe: (jobId: string) => WorktreeServiceEvidence | undefined,
  ): WorktreeServiceStop[]
  stopUnconfirmed(stop: WorktreeServiceStop): void
}

export function tryOpenWorktreeServiceReservations(
  path?: string,
): WorktreeServiceReservations | undefined {
  try {
    if (path) return openWorktreeServiceReservations(path)
  } catch {
    /* Fail closed for services without disabling Jobs or mail. */
  }
  return undefined
}

/** Admission only: a reservation, a one-use local launch permit and leases. No commands or process handles. */
export function openWorktreeServiceReservations(
  path: string,
  clock: () => number = Date.now,
): WorktreeServiceReservations {
  const store = openPrivateStateFile(path, {
    parse: (input) => fileSchema.parse(input),
    initial: { version: 1, records: [] },
    maxBytes: 1024 * 1024,
    unavailable: 'Workspace service reservations are unavailable.',
  })
  const initial = store.read()
  // Only never-issued launch permits are safe to recycle. A persisted claim
  // might have started a process, even if we never heard from its owner.
  const recovered = initial.records.map((row) =>
    row.phase === 'reserved'
      ? changedPhase(row, 'retired', clock())
      : row.phase === 'starting' ||
          row.phase === 'ready' ||
          row.phase === 'stopping'
        ? changedPhase(row, 'unconfirmed', clock())
        : row,
  )
  if (
    recovered.some((row, index) => row !== initial.records[index]) &&
    store.replace({ version: 1, records: recovered }) !== 'ok'
  )
    throw new Error('Could not reconcile workspace service reservations.')

  return {
    reconcile(scope, observe) {
      const now = clock()
      const current = store.read()
      const stops: WorktreeServiceStop[] = []
      const rows = current.records.map((before) => {
        if (before.scope !== scope || before.phase === 'retired') return before
        let row = expire(before, now)
        if (!row.jobId) return row
        const evidence = observe(row.jobId)
        if (
          evidence?.id !== row.id ||
          evidence.fingerprint !== row.fingerprint ||
          evidence.cleanup === 'unconfirmed'
        )
          return row.phase === 'unconfirmed'
            ? row
            : changedPhase(row, 'unconfirmed', now)
        if (evidence.cleanup === 'confirmed')
          return changedPhase(row, 'retired', now)
        if (row.phase === 'unconfirmed') return row
        if (
          row.phase === 'starting' &&
          evidence.ready &&
          evidence.state === 'running' &&
          evidence.canStop
        )
          row = changedPhase(row, 'ready', now)
        if (evidence.state === 'stopping') {
          // A manual stop is not a reusable server or a second stop request.
          return row.phase === 'stopping' && row.stopIssued
            ? row
            : {
                ...changedPhase(row, 'stopping', now),
                stopIssued: true as const,
              }
        }
        if (evidence.state !== 'running')
          return changedPhase(row, 'unconfirmed', now)
        if (row.phase === 'stopping' && !row.stopIssued && evidence.canStop) {
          stops.push({ scope, serviceId: row.id, jobId: row.jobId! })
          return { ...row, stopIssued: true as const }
        }
        return row
      })
      if (
        rows.some((row, i) => row !== current.records[i]) &&
        store.replace({ version: 1, records: rows }) !== 'ok'
      )
        throw new Error('Workspace service observation could not be committed.')
      return stops
    },
    stopUnconfirmed(stop) {
      const current = store.read()
      const rows = current.records.map((row) =>
        row.scope === stop.scope &&
        row.id === stop.serviceId &&
        row.jobId === stop.jobId &&
        row.phase === 'stopping'
          ? changedPhase(row, 'unconfirmed', clock())
          : row,
      )
      if (rows.some((row, i) => row !== current.records[i]))
        store.replace({ version: 1, records: rows })
    },
    control(scope, caller, input, binding) {
      try {
        if (
          !serviceFingerprintSchema.safeParse(scope).success ||
          !caller ||
          caller.length > 160
        )
          return unavailable
        const request = worktreeServiceRequestSchema.parse(input)
        const operator = digest(caller)
        const now = clock()
        const prior = store.read().records
        const rows = prior
          .map((row) => (row.scope === scope ? expire(row, now) : row))
          .filter(
            (row) => row.phase !== 'retired' || now - row.updatedAt < RETAIN_MS,
          )
        let dirty =
          prior.length !== rows.length ||
          rows.some((row, index) => row !== prior[index])
        const finish = (reply: WorktreeServiceReply): WorktreeServiceReply =>
          !dirty || store.replace({ version: 1, records: rows }) === 'ok'
            ? reply
            : { status: 'full' }
        const replace = (row: Record, value: Record) => {
          rows[rows.indexOf(row)] = value
          dirty = true
        }
        if (request.op === 'borrowable' || request.op === 'borrow') {
          const { reply, update } = borrowWorktreeService({
            rows,
            scope,
            operator,
            now,
            request,
            expiresAt: now + LEASE_MS,
            maxLeases: MAX_LEASES,
          })
          if (update) replace(update.before, update.next)
          return finish(reply)
        }
        if (request.op === 'list')
          return finish({
            status: 'list',
            services: rows
              .filter((row) => row.scope === scope)
              .map((row) => description(row, now)),
          })
        if (request.op === 'reserve') {
          let scoped = rows.filter((row) => row.scope === scope)
          const same = (row: Record) =>
            row.name === request.name &&
            row.fingerprint === request.fingerprint &&
            (!row.approvalId ||
              !request.approvalId ||
              row.approvalId === request.approvalId) &&
            JSON.stringify(row.ports) === JSON.stringify(request.ports)
          const retry = scoped.find((row) =>
            row.leases.some(
              (lease) =>
                lease.operator === operator &&
                lease.requestId === request.requestId,
            ),
          )
          if (retry) {
            const lease = retry.leases.find(
              (item) =>
                item.operator === operator &&
                item.requestId === request.requestId,
            )!
            if (!same(retry) || lease.borrowed)
              return finish({ status: 'conflict', reason: 'request-id' })
            if (
              retry.phase === 'retired' ||
              retry.phase === 'unconfirmed' ||
              retry.phase === 'stopping' ||
              !live(lease, now)
            )
              return finish({
                status: 'blocked',
                service: description(retry, now),
              })
            return finish({
              status: 'joined',
              service: description(retry, now),
              leaseId: lease.id,
            })
          }
          scoped = scoped.filter((row) => row.phase !== 'retired')
          const service = scoped.find((row) => row.name === request.name)
          const lease: Lease = {
            id: randomUUID(),
            operator,
            requestId: request.requestId,
            expiresAt: now + LEASE_MS,
          }
          if (service) {
            if (!same(service))
              return finish({ status: 'conflict', reason: 'configuration' })
            if (service.phase === 'unconfirmed' || service.phase === 'stopping')
              return finish({
                status: 'blocked',
                service: description(service, now),
              })
            if (service.leases.length >= MAX_LEASES)
              return finish({ status: 'full' })
            const joined = { ...service, leases: [...service.leases, lease] }
            replace(service, joined)
            return finish({
              status: 'joined',
              service: description(joined, now),
              leaseId: lease.id,
            })
          }
          if (
            scoped.some((row) =>
              request.ports.some((port) => row.ports.includes(port)),
            )
          )
            return finish({ status: 'conflict', reason: 'port' })
          if (rows.length >= MAX_RECORDS || scoped.length >= MAX_WORKTREE_SLOTS)
            return finish({ status: 'full' })
          const launchProof = randomBytes(32).toString('hex')
          const admitted: Record = {
            id: randomUUID(),
            scope,
            name: request.name,
            fingerprint: request.fingerprint,
            ...(request.approvalId && { approvalId: request.approvalId }),
            ports: request.ports,
            phase: 'reserved',
            launcher: operator,
            launchHash: digest(launchProof),
            launchLease: lease.id,
            startBy: now + START_WINDOW_MS,
            updatedAt: now,
            leases: [lease],
          }
          rows.push(admitted)
          dirty = true
          return finish({
            status: 'launch',
            service: description(admitted, now),
            leaseId: lease.id,
            launchProof,
          })
        }
        const service = rows.find(
          (row) => row.scope === scope && row.id === request.serviceId,
        )
        if (!service) return finish(unavailable)
        if (request.op === 'begin' || request.op === 'bind') {
          if (
            service.launcher !== operator ||
            !timingSafeEqual(
              Buffer.from(service.launchHash, 'hex'),
              Buffer.from(digest(request.launchProof), 'hex'),
            )
          )
            return finish(unavailable)
          if (request.op === 'bind') {
            if (
              !binding ||
              binding.id !== service.id ||
              binding.fingerprint !== service.fingerprint ||
              !binding.jobId.endsWith(`:${request.jobId}`) ||
              (service.jobId && service.jobId !== binding.jobId)
            )
              return finish(unavailable)
            if (service.jobId)
              return finish({
                status: 'bound',
                service: description(service, now),
              })
            if (service.phase !== 'starting' && service.phase !== 'unconfirmed')
              return finish({
                status: 'blocked',
                service: description(service, now),
              })
            const next = changedPhase(
              { ...service, jobId: binding.jobId },
              binding.cleanup === 'confirmed'
                ? 'retired'
                : binding.cleanup === 'unconfirmed'
                  ? 'unconfirmed'
                  : service.phase === 'unconfirmed'
                    ? 'stopping'
                    : binding.ready &&
                        binding.state === 'running' &&
                        binding.canStop
                      ? 'ready'
                      : 'starting',
              now,
            )
            replace(service, next)
            return finish({ status: 'bound', service: description(next, now) })
          }
          if (service.phase !== 'reserved')
            return finish({
              status: 'blocked',
              service: description(service, now),
            })
          const started = changedPhase(service, 'starting', now)
          replace(service, started)
          return finish({ status: 'begun', service: description(started, now) })
        }
        const existing = service.leases.find(
          (item) => item.id === request.leaseId && item.operator === operator,
        )
        if (!existing) return finish(unavailable)
        if (
          request.op === 'renew' &&
          (!live(existing, now) ||
            service.phase === 'unconfirmed' ||
            service.phase === 'stopping' ||
            service.phase === 'retired')
        )
          return finish({
            status: 'blocked',
            service: description(service, now),
          })
        const leases = service.leases.map((lease) =>
          lease === existing
            ? request.op === 'release'
              ? { ...lease, released: true as const }
              : { ...lease, expiresAt: now + LEASE_MS }
            : lease,
        )
        let next = { ...service, leases }
        if (request.op === 'release') {
          if (next.phase === 'reserved' && existing.id === next.launchLease)
            next = changedPhase(next, 'retired', now)
          if (
            (next.phase === 'starting' || next.phase === 'ready') &&
            !leases.some((lease) => live(lease, now))
          )
            next = changedPhase(
              next,
              next.jobId ? 'stopping' : 'unconfirmed',
              now,
            )
        }
        replace(service, next)
        return finish({
          status: request.op === 'release' ? 'released' : 'renewed',
          service: description(next, now),
          leaseId: existing.id,
        })
      } catch {
        return unavailable
      }
    },
  }
}
