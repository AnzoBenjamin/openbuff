import { expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { OpenbuffClient } from '../client'
import { silentLogger } from './fixtures/fake-llm-server'
import { createAgentWorkspaceJobs } from '../services/agent-workspace-jobs'
import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import { ensureWorkspaceService } from '../services/ensure-workspace-service'
import { createRunAgentMailbox } from '../services/run-agent-mailbox'
import { openWorktreeJobDirectory } from '../services/worktree-job-directory'
import { publishWorkspaceJobs } from '../services/worktree-jobs-publisher'
import {
  connectWorktreeJobsOwner,
  connectWorktreeJobsViewer,
} from '../services/worktree-jobs-relay'
import { killBackgroundJob } from '../tools/background-jobs'
import { openLocalWorkspaceJobs } from '../services/workspace-jobs'
import {
  createRealExecutionProcessRecorder,
  createTerminalExecutionFixture,
} from './fixtures/b19-terminal-execution'
import type { ExecutionActor } from '@codebuff/common/types/contracts/client'
import type { AgentWorkspaceRequest } from '@codebuff/common/types/agent-workspace-jobs'
import type { WorktreeServiceView } from '@codebuff/common/types/worktree-services'

test.skipIf(process.platform !== 'linux')(
  'approved real service is borrowed by exact actors and stopped after their final mailbox closes',
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-agent-lease-')),
    )
    const cwd = join(root, 'worktree')
    mkdirSync(cwd)
    const endpoint = {
      socketPath: join(root, 'r.sock'),
      token: 'owned-agent-lease-fixture',
    }
    const relay = await serveCoordinationRelay({
      ...endpoint,
      host: new CoordinationHost(),
      worktreeJobs: openWorktreeJobDirectory(
        join(root, 'jobs.json'),
        join(root, 'stops.json'),
        join(root, 'services.json'),
      ),
    })
    const publisher = publishWorkspaceJobs({
      connect: (identity) =>
        connectWorktreeJobsOwner({ ...endpoint, ...identity }),
    })
    const operator = await connectWorktreeJobsViewer({
      ...endpoint,
      cwd,
      operator: 'approved-original-owner',
    })
    const recorder = createRealExecutionProcessRecorder()
    const fixture = createTerminalExecutionFixture({
      projectRoot: cwd,
      spawn: recorder.spawn,
    })
    const approvalId = crypto.randomUUID()
    const serviceName = 'fixture-service'
    let grant: string | undefined = approvalId
    const jobs = createAgentWorkspaceJobs(cwd, {
      connect: (cwd, operator) =>
        connectWorktreeJobsViewer({ ...endpoint, cwd, operator }),
      approvals: () =>
        grant ? [{ name: serviceName, approvalId: grant }] : [],
    })
    const abort = new AbortController()
    const mailbox = createRunAgentMailbox({
      signal: abort.signal,
      workspaceJobs: jobs,
      authorizeTool: () => true,
    })
    const main = { agentId: 'main-agent', rootRunId: 'root', runId: 'root' }
    const worker = { agentId: 'child', rootRunId: 'root', runId: 'child-run' }
    const planned = {
      agentId: 'plan-child',
      rootRunId: 'root',
      runId: 'plan-run',
    }
    let step = 0
    const action = (actor: ExecutionActor, workspace: AgentWorkspaceRequest) =>
      mailbox.receive({
        op: 'tool',
        actor,
        actionId: `step-${++step}`,
        input: { op: 'workspace', workspace },
      })
    const borrow = { action: 'borrow-service', name: serviceName } as const
    const currentService = async (): Promise<
      WorktreeServiceView | undefined
    > => {
      const view = await operator.services({ op: 'list' })
      if (view.status === 'list')
        return view.services.find((row) => row.name === serviceName)
    }
    try {
      mailbox.open(main, 'Main', true)
      mailbox.open(worker, 'Worker', true, main.agentId)
      mailbox.open(planned, 'Read-only planner', false, main.agentId)
      expect((await action(main, borrow)).toolReply?.status).toBe('unavailable')
      expect(
        (await action(main, { action: 'list-services' })).toolReply?.workspace
          ?.services,
      ).toEqual([])
      expect(recorder.calls).toHaveLength(0)
      const owner = await ensureWorkspaceService({
        viewer: operator,
        approved: {
          name: serviceName,
          ports: [8125],
          readyLine: 'LEASE-READY',
          approvalId,
          terminal: {
            command: "printf 'LEASE-READY\\n'; exec sleep 25",
            cwd,
            projectRoot: cwd,
            timeout_seconds: 16,
            executionContext: fixture.context,
            terminalShell: { executable: '/bin/bash', args: ['-c'] },
            getTerminalLaunchMetadata: fixture.getTerminalLaunchMetadata,
          },
        },
      })
      if (owner.status !== 'ready')
        throw new Error('Fixture service did not obtain an owned ready job.')
      const jobId = owner.lease.service.jobId
      const safe = { name: serviceName, ports: [8125], jobId }
      expect(
        (await action(planned, { action: 'list-services' })).toolReply
          ?.workspace?.services,
      ).toEqual([safe])
      expect((await action(planned, borrow)).toolReply?.status).toBe(
        'unavailable',
      )
      grant = crypto.randomUUID()
      expect((await action(main, borrow)).toolReply?.status).toBe('unavailable')
      grant = approvalId
      const a = (await action(main, borrow)).toolReply?.workspace?.lease
      const b = (await action(worker, borrow)).toolReply?.workspace?.lease
      expect(a).toMatchObject(safe)
      expect(b).toMatchObject(safe)
      if (!a || !b)
        throw new Error('Both agents should obtain distinct leases.')
      expect(a.leaseId).not.toBe(b.leaseId)
      expect(
        (
          await action(worker, {
            action: 'release-service',
            leaseId: a.leaseId,
          })
        ).toolReply?.status,
      ).toBe('unavailable')
      expect(
        (await action(main, { action: 'stop-job', jobId })).toolReply?.status,
      ).toBe('unavailable')
      expect(
        recorder.calls.filter((call) =>
          call.argv.some((part) => part.includes('LEASE-READY')),
        ),
      ).toHaveLength(1)

      // Exercise the same handler through a native model tool call and the
      // SDK's real turn teardown, without a paid provider or fake job owner.
      let modelRequests = 0
      let toolReply = ''
      let modelConsumerCount: number | undefined
      const model = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        async fetch(req) {
          const body = await req.text()
          modelRequests++
          const first = modelRequests === 1
          if (!first) {
            toolReply = body
            modelConsumerCount = (await currentService())?.consumers
          }
          const delta = first
            ? {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'fixture-borrow',
                    type: 'function',
                    function: {
                      name: 'agent_inbox',
                      arguments: JSON.stringify({
                        op: 'workspace',
                        workspace: borrow,
                      }),
                    },
                  },
                ],
              }
            : { role: 'assistant', content: 'Fixture finished.' }
          const frame = (delta: unknown, finish_reason: string | null) =>
            `data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta, finish_reason }] })}\n\n`
          return new Response(
            frame(delta, null) +
              frame({}, first ? 'tool_calls' : 'stop') +
              'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } },
          )
        },
      })
      try {
        const config = join(root, 'provider.json')
        writeFileSync(
          config,
          JSON.stringify({
            defaultModel: 'fixture/model',
            providers: {
              fixture: {
                type: 'openai-compatible',
                models: ['model'],
                baseURL: `http://127.0.0.1:${model.port}/v1`,
              },
            },
          }),
        )
        const client = new OpenbuffClient({
          cwd,
          knowledgeFiles: {},
          userKnowledgeFiles: {},
          repositoryIntelligence: false,
          harnessStateDir: join(root, 'harness'),
          logger: silentLogger,
          runTimeoutMs: 10_000,
          hostConfiguration: {
            environment: {
              PATH: process.env.PATH ?? '/usr/bin:/bin',
              OPENBUFF_TELEMETRY: '0',
              DO_NOT_TRACK: '1',
            },
            platform: process.platform,
            invocationCwd: cwd,
            projectRoot: cwd,
            home: { kind: 'none' },
            globals: { kind: 'disabled' },
            selection: { kind: 'explicit', path: config, required: true },
            trust: { ancestorConfig: false, projectReadableRoots: false },
          },
        })
        const result = await client.run({
          agent: {
            id: 'lease-fixture-agent',
            displayName: 'Lease fixture',
            model: 'fixture/model',
            toolNames: ['agent_inbox'],
          },
          prompt: 'Borrow the approved service for this turn.',
          workspaceAgentJobs: {
            connect: (cwd, operator) =>
              connectWorktreeJobsViewer({ ...endpoint, cwd, operator }),
            approvals: () => [{ name: serviceName, approvalId }],
          },
        })
        expect(result.runOutcome?.termination).toBe('completed')
        expect(modelRequests).toBe(2)
        expect(toolReply).toContain('leaseId')
        expect(toolReply).not.toContain(approvalId)
        expect(modelConsumerCount).toBe(4)
        expect(await currentService()).toMatchObject({
          consumers: 3,
          phase: 'ready',
        })
      } finally {
        model.stop(true)
      }

      grant = undefined // Withdraw future borrow authority without cancelling admitted borrowers.
      expect((await action(main, borrow)).toolReply?.status).toBe('unavailable')
      expect(
        (await action(worker, { action: 'list-services' })).toolReply?.workspace
          ?.services,
      ).toEqual([])
      expect(await owner.lease.release()).toMatchObject({
        status: 'released',
        service: { consumers: 2, phase: 'ready' },
      })
      await mailbox.receive({ op: 'closed', actor: main })
      expect(await currentService()).toMatchObject({
        consumers: 1,
        phase: 'ready',
      })
      await mailbox.receive({ op: 'closed', actor: worker })
      const deadline = performance.now() + 4_000
      while (
        (await currentService())?.phase !== 'retired' &&
        performance.now() < deadline
      )
        await Bun.sleep(30)
      expect(await currentService()).toMatchObject({
        consumers: 0,
        phase: 'retired',
      })
      expect(await operator.jobs({ op: 'snapshot' })).toMatchObject({
        status: 'ok',
        snapshot: {
          jobs: [
            expect.objectContaining({
              jobId,
              state: 'stopped',
              cleanup: 'confirmed',
            }),
          ],
        },
      })
    } finally {
      await jobs.close()
      for (const row of openLocalWorkspaceJobs(cwd).snapshot().jobs)
        if (row.canStop) killBackgroundJob(row.jobId, 'SIGKILL')
      await publisher.close(true)
      await operator.close()
      await relay.close()
      fixture.dispose()
      rmSync(root, { force: true, recursive: true })
    }
  },
  14_000,
)
