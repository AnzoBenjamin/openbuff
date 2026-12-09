import { createConnection } from 'node:net'
import { projectWorktreeOwner } from './worktree-job-census'

import {
  projectWorkspaceJobsReply,
  WORKSPACE_JOBS_CAPABILITIES_VERSION,
  servedJobsReplySchema,
  servedJobsRequestSchema,
  type ServedJobsReply,
  type ServedJobsRequest,
} from '@codebuff/common/types/served-jobs'
import { z } from 'zod/v4'
import {
  worktreeServiceRequestSchema,
  worktreeServiceReplySchema,
  type WorktreeServiceRequest,
  type WorktreeServiceReply,
} from '@codebuff/common/types/worktree-services'

import {
  CoordinationRelayEndpoint,
  CoordinationRelayWire,
  waitForRelayConnect,
} from './coordination-relay-wire'
import {
  ownerGenerationSchema,
  worktreeOwnerProjectionSchema,
  worktreeScope,
  worktreeScopeSchema,
  type OwnedWorktreeJobRequest,
  type WorktreeJobDirectory,
  type WorktreeOwnerProjection,
} from './worktree-job-directory'

const short = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_.:-]+$/)
const hello = {
  op: z.literal('worktree-jobs'),
  version: z.literal(1),
  token: z.string().min(1).max(256),
  scope: worktreeScopeSchema,
}
export const worktreeJobsHelloSchema = z.discriminatedUnion('role', [
  z.strictObject({ ...hello, role: z.literal('operator'), operator: short }),
  z.strictObject({
    ...hello,
    role: z.literal('owner'),
    ownerId: ownerGenerationSchema,
    secret: z.string().regex(/^[0-9a-f]{64}$/),
  }),
])
type Hello = z.infer<typeof worktreeJobsHelloSchema>
const featuresOffer = { op: 'jobs-capabilities', version: WORKSPACE_JOBS_CAPABILITIES_VERSION } as const
const featuresOfferSchema = z.strictObject({ op: z.literal(featuresOffer.op), version: z.literal(featuresOffer.version) })
const control = z.strictObject({
  op: z.literal('jobs-control'),
  request: servedJobsRequestSchema,
})
const publish = z.strictObject({
  op: z.literal('jobs-publish'),
  projection: worktreeOwnerProjectionSchema,
})
const serviceControl = z.strictObject({
  op: z.literal('services-control'),
  request: worktreeServiceRequestSchema,
})
const forwarded = z.strictObject({
  op: z.literal('jobs-owned-action'),
  request: servedJobsRequestSchema,
})

export function bindWorktreeJobsWire(
  directory: WorktreeJobDirectory,
  wire: CoordinationRelayWire,
  identity: Hello,
) {
  if (identity.role === 'owner') {
    const owner = directory.attachOwner(
      identity.scope,
      identity.ownerId,
      identity.secret,
      async (request, signal) =>
        servedJobsReplySchema.parse(
          await wire.request(
            { op: 'jobs-owned-action', request },
            { timeout: 6_000, signal },
          ).response,
        ),
    )
    const ready = setTimeout(() => void wire.close(), 5_000)
    ready.unref?.()
    return {
      request(data: unknown) {
        owner.publish(publish.parse(data).projection)
        clearTimeout(ready)
        return true
      },
      close() {
        clearTimeout(ready)
        owner.close()
      },
    }
  }
  // A v1 operator may never opt in. Keep its hello and every jobs-control
  // reply (including wait) unchanged; features belong to this link, not owners.
  const features = { origins: true, capabilities: false }
  const jobs = async (request: ServedJobsRequest, signal: AbortSignal) =>
    projectWorkspaceJobsReply(await directory.control(identity.scope, identity.operator, request, signal), features)
  let waiting = false
  return {
    async request(data: unknown, signal: AbortSignal) {
      if (featuresOfferSchema.safeParse(data).success) {
        features.capabilities = true
        return true
      }
      const service = serviceControl.safeParse(data)
      if (service.success)
        return directory.controlService(
          identity.scope,
          identity.operator,
          service.data.request,
          signal,
        )
      const { request } = control.parse(data)
      if (request.op !== 'wait') return jobs(request, signal)
      if (waiting) return { status: 'unavailable' }
      waiting = true
      try {
        return await jobs(request, signal)
      } finally {
        waiting = false
      }
    },
    close() {},
  }
}

export type WorktreeJobsEndpoint = { socketPath: string; token: string }
export type WorktreeJobsViewer = {
  readonly scope: string
  jobs(
    request: ServedJobsRequest,
    options?: { signal?: AbortSignal; cwd?: string },
  ): Promise<ServedJobsReply>
  services(
    request: WorktreeServiceRequest,
    options?: { signal?: AbortSignal },
  ): Promise<WorktreeServiceReply>
  close(): Promise<void>
  closed: Promise<void>
}
export type WorktreeJobsPublisherPort = {
  publish(projection: WorktreeOwnerProjection): Promise<void>
  close(): Promise<void>
  closed: Promise<void>
}

async function connectWire(
  socketPath: string,
  identity: Hello,
  handle?: (
    request: OwnedWorktreeJobRequest,
    signal: AbortSignal,
  ) => ServedJobsReply | Promise<ServedJobsReply>,
) {
  const endpoint = new CoordinationRelayEndpoint(socketPath)
  const anchor = endpoint.inspect()
  const socket = createConnection({ path: socketPath })
  const closed = new Promise<void>((resolve) => socket.once('close', resolve))
  const wire = new CoordinationRelayWire(socket, {
    request(data, _id, signal) {
      const { request } = forwarded.parse(data)
      if (
        !handle ||
        identity.role !== 'owner' ||
        (request.op !== 'stop' && request.op !== 'output') ||
        request.generation !== identity.ownerId
      )
        return { status: 'unavailable' }
      return handle(request, signal)
    },
  })
  try {
    await waitForRelayConnect(socket, 5_000)
    endpoint.verify(anchor)
    if (
      (await wire.request(worktreeJobsHelloSchema.parse(identity), {
        timeout: 5_000,
      }).response) !== true
    )
      throw new Error('Workspace Jobs relay refused admission.')
    return { wire, closed, close: () => wire.close() }
  } catch (error) {
    await wire.close()
    throw error
  }
}

const authenticatedViewers = new WeakMap<
  WorktreeJobsViewer,
  (scope: string, operator?: string) => boolean
>()

export function ownsWorktreeJobsScope(
  view: WorktreeJobsViewer,
  scope: string,
  operator?: string,
): boolean {
  try {
    return authenticatedViewers.get(view)?.(scope, operator) === true
  } catch {
    return false
  }
}

export async function connectWorktreeJobsViewer(
  options: WorktreeJobsEndpoint & { cwd: string; operator?: string },
): Promise<WorktreeJobsViewer> {
  const cwd = options.cwd
  const scope = worktreeScope(cwd)
  const operator = options.operator ?? 'local-worktree-operator'
  const current = () => worktreeScope(cwd) === scope
  const { wire, closed, close } = await connectWire(options.socketPath, {
    op: 'worktree-jobs',
    version: 1,
    token: options.token,
    scope,
    role: 'operator',
    operator,
  })
  // An older relay rejects this optional, read-only request on the already
  // authenticated connection. Never change the strict v1 hello or retry an action.
  const capabilities = (await wire.request(featuresOffer, { timeout: 5_000 }).response.catch(() => false)) === true
  const view: WorktreeJobsViewer = {
    scope,
    close,
    closed,
    async services(request, opts) {
      opts?.signal?.throwIfAborted()
      try {
        if (!current()) return { status: 'unavailable' }
        const reply = worktreeServiceReplySchema.parse(
          await wire.request(
            {
              op: 'services-control',
              request: worktreeServiceRequestSchema.parse(request),
            },
            { timeout: 6_000, signal: opts?.signal },
          ).response,
        )
        return current() ? reply : { status: 'unavailable' }
      } catch {
        opts?.signal?.throwIfAborted()
        return { status: 'unavailable' }
      }
    },
    async jobs(request, opts) {
      opts?.signal?.throwIfAborted()
      try {
        if (!current()) return { status: 'unavailable' }
        const routed = servedJobsRequestSchema.parse(request)
        const reply = servedJobsReplySchema.parse(
          await wire.request(
            { op: 'jobs-control', request: routed },
            {
              timeout:
                request.op === 'wait'
                  ? 24_000
                  : request.op === 'stop'
                    ? 9_000
                    : 8_000,
              signal: opts?.signal,
            },
          ).response,
        )
        if (!current()) return { status: 'unavailable' }
        return !capabilities && reply.status === 'ok' && reply.snapshot.capabilities
          ? projectWorkspaceJobsReply(reply, { origins: true, capabilities: false })
          : reply
      } catch {
        opts?.signal?.throwIfAborted()
        return { status: 'unavailable' }
      }
    },
  }
  authenticatedViewers.set(
    view,
    (requested, requester) => requested === scope && (requester === undefined || requester === operator) && !wire.disconnected && current(),
  )
  return Object.freeze(view)
}

export async function connectWorktreeJobsOwner(
  options: WorktreeJobsEndpoint & {
    cwd: string
    scope: string
    ownerId: string
    secret: string
    handle: (
      request: OwnedWorktreeJobRequest,
      signal: AbortSignal,
    ) => ServedJobsReply | Promise<ServedJobsReply>
  },
): Promise<WorktreeJobsPublisherPort> {
  const current = () => {
    try {
      return worktreeScope(options.cwd) === options.scope
    } catch {
      return false
    }
  }
  if (!current()) throw new Error('Workspace Jobs worktree changed.')
  const { wire, closed, close } = await connectWire(
    options.socketPath,
    {
      op: 'worktree-jobs',
      version: 1,
      token: options.token,
      scope: options.scope,
      role: 'owner',
      ownerId: options.ownerId,
      secret: options.secret,
    },
    (request, signal) =>
      current() && !signal.aborted
        ? options.handle(request, signal)
        : { status: 'unavailable' },
  )
  return {
    closed,
    close,
    async publish(projection) {
      if (!current()) {
        await close()
        throw new Error('Workspace Jobs worktree changed.')
      }
      if (
        (await wire.request(
          {
            op: 'jobs-publish',
            projection: projectWorktreeOwner(projection),
          },
          { timeout: 5_000 },
        ).response) !== true
      )
        throw new Error('Workspace Jobs owner projection was refused.')
    },
  }
}
