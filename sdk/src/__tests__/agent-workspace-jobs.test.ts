import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createAgentWorkspaceJobs } from '../services/agent-workspace-jobs'
import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import {
  openWorktreeJobDirectory,
  worktreeScope,
} from '../services/worktree-job-directory'
import {
  connectWorktreeJobsOwner,
  connectWorktreeJobsViewer,
} from '../services/worktree-jobs-relay'
import { createRunAgentMailbox } from '../services/run-agent-mailbox'
import type { AgentInboxInput } from '@codebuff/common/types/agent-coordination'

const linux = test.skipIf(process.platform !== 'linux')
const rootActor = {
  rootRunId: 'test-root',
  runId: 'test-root',
  agentId: 'main-agent',
}
const child = {
  rootRunId: rootActor.rootRunId,
  runId: 'child-run',
  agentId: 'child',
}
const list = { op: 'workspace', workspace: { action: 'list-jobs' } } as const

linux(
  'mailbox actor admission, read-only plans, and delegated stop are distinct from workspace visibility',
  async () => {
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-agent-jobs-')),
    )
    const cwd = join(directory, 'worktree')
    const other = join(directory, 'other')
    mkdirSync(cwd)
    mkdirSync(other)
    const endpoint = {
      socketPath: join(directory, 'r.sock'),
      token: 'test-local-profile',
    }
    const stop = new AbortController()
    const ownerId = crypto.randomUUID()
    let dispatches = 0
    let authorized = 0
    const relay = await serveCoordinationRelay({
      ...endpoint,
      host: new CoordinationHost(),
      worktreeJobs: openWorktreeJobDirectory(
        join(directory, 'jobs.json'),
        join(directory, 'stops.json'),
      ),
    })
    const owner = await connectWorktreeJobsOwner({
      ...endpoint,
      cwd,
      scope: worktreeScope(cwd),
      ownerId,
      secret: 'a'.repeat(64),
      async handle(request) {
        if (request.op !== 'stop') return { status: 'unavailable' }
        dispatches++
        expect(request.jobId).toBe('job-owned')
        expect(request.generation).toBe(ownerId)
        return {
          status: 'receipt',
          receipt: {
            jobId: request.jobId,
            generation: ownerId,
            requestId: request.requestId,
            status: 'requested',
            requestedAt: 1,
            updatedAt: 1,
            state: 'stopping',
          },
        }
      },
    })
    const jobs = createAgentWorkspaceJobs(cwd, {
      connect: (cwd, operator) =>
        connectWorktreeJobsViewer({ ...endpoint, cwd, operator }),
      authorizeStop: ({ actor }) => {
        authorized++
        return actor.agentId === rootActor.agentId
      },
    })
    const mailbox = createRunAgentMailbox({
      signal: stop.signal,
      workspaceJobs: jobs,
      authorizeTool: (_actor, id) => id !== 'forged-action',
    })
    const stranger = createAgentWorkspaceJobs(other, {
      connect: (cwd, operator) =>
        connectWorktreeJobsViewer({ ...endpoint, cwd, operator }),
    })
    try {
      await owner.publish({
        jobs: [
          {
            jobId: 'job-owned',
            label: 'HIDDEN SHELL SECRET',
            state: 'running',
            runId: 'unrelated-run',
            agentId: 'unrelated-agent',
            sessionId: 'private-session',
            createdAt: 1,
            canStop: true,
          },
        ],
        omitted: 0,
      })
      mailbox.open(rootActor, 'Root', true)
      const writablePeer = {
        ...child,
        agentId: 'writable-peer',
        runId: 'writable-peer-run',
      }
      mailbox.open(writablePeer, 'Writable peer', true, rootActor.agentId)
      mailbox.open(child, 'Read-only child', false, rootActor.agentId)
      const tool = (
        actor: typeof rootActor,
        actionId: string,
        input: AgentInboxInput,
      ) => mailbox.receive({ op: 'tool', actor, actionId, input })
      expect(
        (await tool(rootActor, 'forged-action', list)).toolReply?.status,
      ).toBe('unavailable')
      const found = (await tool(child, 'read', list)).toolReply
      const jobId = `${ownerId}:job-owned`
      expect(found).toEqual({
        status: 'ok',
        workspace: { jobs: [{ jobId, state: 'running' }], omitted: 0 },
      })
      expect(
        await stranger.control(
          rootActor,
          'list',
          { action: 'list-jobs' },
          stop.signal,
          false,
        ),
      ).toEqual({ status: 'ok', workspace: { jobs: [], omitted: 0 } })
      const request = {
        op: 'workspace',
        workspace: { action: 'stop-job', jobId },
      } as const
      expect(
        (await tool(child, 'readonly-stop', request)).toolReply?.status,
      ).toBe('unavailable')
      expect(authorized).toBe(0)
      expect(
        (await tool(writablePeer, 'no-shared-stop-grant', request)).toolReply
          ?.status,
      ).toBe('unavailable')
      expect(dispatches).toBe(0)
      expect((await tool(rootActor, 'stop', request)).toolReply).toEqual({
        status: 'queued',
        workspace: { stop: { jobId, status: 'requested' } },
      })
      expect(authorized).toBe(2)
      expect(dispatches).toBe(1)
      await mailbox.receive({ op: 'closed', actor: rootActor })
      expect(await tool(rootActor, 'late-stop', request)).toEqual({})
      expect(dispatches).toBe(1)
    } finally {
      await jobs.close()
      await stranger.close()
      await owner.close()
      await relay.close()
      rmSync(directory, { recursive: true, force: true })
    }
  },
  10_000,
)
