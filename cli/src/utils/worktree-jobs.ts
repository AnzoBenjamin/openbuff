import {
  worktreeScope,
  type ServedJobsRequest,
  type ServedJobsReply,
  type WorkspaceJobsAuthority,
  type WorktreeJobsViewer,
} from '@openbuff/sdk'

import { connectLocalWorktreeJobs } from './local-coordination-relay'

const unavailable = { status: 'unavailable' } as const

export function sharedWorktreeJobsClient(cwd: string, operator?: string, existingOnly = false) {
  let active: WorktreeJobsViewer | undefined
  let opening: Promise<WorktreeJobsViewer> | undefined
  let closed = false
  const open = () => {
    opening ??= connectLocalWorktreeJobs(cwd, operator, existingOnly).then(
      async (port) => {
        if (closed) {
          await port.close()
          throw new Error('Workspace Jobs view closed.')
        }
        active = port
        void port.closed.then(() => {
          if (active === port) {
            active = undefined
            opening = undefined
          }
        })
        return port
      },
      (error: unknown) => {
        opening = undefined
        throw error
      },
    )
    return opening
  }
  return {
    async getViewer(): Promise<WorktreeJobsViewer> {
      if (closed) throw new Error('Workspace Jobs view closed.')
      return active ?? await open()
    },
    async jobs(
      request: ServedJobsRequest,
      opts?: { signal?: AbortSignal; cwd?: string },
    ): Promise<ServedJobsReply> {
      opts?.signal?.throwIfAborted()
      if (closed || (opts?.cwd !== undefined && opts.cwd !== cwd))
        return unavailable
      if (request.op === 'stop' && !active) return unavailable
      try {
        const port = active ?? (await open())
        opts?.signal?.throwIfAborted()
        if (closed || port !== active) return unavailable
        return await port.jobs(request, opts)
      } catch {
        opts?.signal?.throwIfAborted()
        return unavailable
      }
    },
    async close() {
      closed = true
      try {
        await (active ?? (await opening))?.close()
      } catch {
        /* May have failed to open. */
      }
      active = undefined
      opening = undefined
    },
  }
}

/** ACP requests already passed socket and exact owner-seat admission. */
export function openSharedWorkspaceJobsAuthority(): WorkspaceJobsAuthority {
  const bindings = new Map<
    string,
    {
      cwd: string
      scope: string
      client: ReturnType<typeof sharedWorktreeJobsClient>
    }
  >()
  let closed = false
  return {
    bind(id, cwd) {
      if (closed || bindings.has(id) || bindings.size >= 32) return
      try {
        bindings.set(id, {
          cwd,
          scope: worktreeScope(cwd),
          client: sharedWorktreeJobsClient(cwd, `acp-owner:${id}`),
        })
      } catch {
        /* An unavailable worktree does not block normal ACP. */
      }
    },
    async control(id, request, signal) {
      signal.throwIfAborted()
      const binding = bindings.get(id)
      if (closed || !binding) return unavailable
      try {
        if (worktreeScope(binding.cwd) !== binding.scope) return unavailable
        return await binding.client.jobs(request, { signal })
      } catch {
        signal.throwIfAborted()
        return unavailable
      }
    },
    async close() {
      closed = true
      await Promise.allSettled(
        [...bindings.values()].map(({ client }) => client.close()),
      )
      bindings.clear()
    },
  }
}
