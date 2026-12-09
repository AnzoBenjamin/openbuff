import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import { ensureWorkspaceService } from '../services/ensure-workspace-service'
import { openWorktreeJobDirectory } from '../services/worktree-job-directory'
import {
  connectWorktreeJobsOwner,
  connectWorktreeJobsViewer,
} from '../services/worktree-jobs-relay'
import { publishWorkspaceJobs } from '../services/worktree-jobs-publisher'
import { killBackgroundJob } from '../tools/background-jobs'
import { legacyOwnerProjection } from './fixtures/jobs-v1'
import { openLocalWorkspaceJobs } from '../services/workspace-jobs'
import {
  createRealExecutionProcessRecorder,
  createTerminalExecutionFixture,
} from './fixtures/b19-terminal-execution'

async function until(assertion: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 4_000
  do {
    if (await assertion()) return
    await Bun.sleep(30)
  } while (performance.now() < deadline)
  throw new Error('Did not observe the owned service lifecycle condition.')
}

test.skipIf(process.platform !== 'linux')(
  'one real verified service is shared by two approved callers and stopped only on final release',
  async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-live-service-')),
    )
    const cwd = join(root, 'project')
    const other = join(root, 'other')
    mkdirSync(cwd)
    mkdirSync(other)
    const socketPath = join(root, 'r.sock')
    const token = 'owned-local-service-fixture'
    const recorder = createRealExecutionProcessRecorder()
    const fixture = createTerminalExecutionFixture({
      projectRoot: cwd,
      spawn: recorder.spawn,
    })
    const publisher = publishWorkspaceJobs({
      connect: async (identity) => {
        const port = await connectWorktreeJobsOwner({ ...identity, socketPath, token })
        // A pre-capabilities relay accepts the service tag, not local snapshot metadata.
        return { ...port, publish: (projection) => port.publish(legacyOwnerProjection.parse(projection)) }
      },
    })
    const viewers: Awaited<ReturnType<typeof connectWorktreeJobsViewer>>[] = []
    let relay: Awaited<ReturnType<typeof serveCoordinationRelay>> | undefined
    try {
      relay = await serveCoordinationRelay({
        socketPath,
        token,
        host: new CoordinationHost(),
        worktreeJobs: openWorktreeJobDirectory(
          join(root, 'inventory.json'),
          join(root, 'stops.json'),
          join(root, 'services.json'),
        ),
      })
      const attach = async (dir: string, operator: string) => {
        const view = await connectWorktreeJobsViewer({
          socketPath,
          token,
          cwd: dir,
          operator,
        })
        viewers.push(view)
        return view
      }
      const [a, b, foreign] = await Promise.all([
        attach(cwd, 'a'),
        attach(cwd, 'b'),
        attach(other, 'foreign'),
      ])
      const approved = {
        name: 'fixture-service',
        ports: [8123],
        readyLine: 'READY-OWNED-SERVICE',
        terminal: {
          command: "printf 'READY-OWNED-SERVICE\\n'; exec sleep 30",
          cwd,
          projectRoot: cwd,
          timeout_seconds: 18,
          executionContext: fixture.context,
          terminalShell: { executable: '/bin/bash', args: ['-c'] },
          getTerminalLaunchMetadata: fixture.getTerminalLaunchMetadata,
        },
      }
      expect(
        await ensureWorkspaceService({ viewer: foreign, approved }),
      ).toMatchObject({ status: 'unavailable' })
      expect(
        await ensureWorkspaceService({ viewer: { ...a }, approved }),
      ).toMatchObject({ status: 'unavailable' })
      let approvalChecks = 0
      expect(
        await ensureWorkspaceService({
          viewer: a,
          approved: { ...approved, name: 'revoked-at-dispatch', ports: [] },
          stillApproved: () => ++approvalChecks < 4,
        }),
      ).toMatchObject({ status: 'failed' })
      expect(approvalChecks).toBe(4)
      expect(
        recorder.calls.some((call) =>
          call.argv.some((part) => part.includes('READY-OWNED-SERVICE')),
        ),
      ).toBe(false)
      const [one, two] = await Promise.all([
        ensureWorkspaceService({ viewer: a, approved }),
        ensureWorkspaceService({ viewer: b, approved }),
      ])
      if (one.status !== 'ready' || two.status !== 'ready')
        throw new Error(
          `Expected two ready leases: ${JSON.stringify([one, two])}`,
        )
      expect(one.lease.service.id).toBe(two.lease.service.id)
      expect(one.lease.service.jobId).toBe(two.lease.service.jobId)
      expect(one.lease.leaseId).not.toBe(two.lease.leaseId)
      expect(
        recorder.calls.filter((call) =>
          call.argv.some((part) => part.includes('READY-OWNED-SERVICE')),
        ),
      ).toHaveLength(1)

      const unrelated = await a.services({
        op: 'reserve',
        name: 'unrelated',
        fingerprint: 'f'.repeat(64),
        ports: [],
        requestId: 'never-adopt',
      })
      if (unrelated.status !== 'launch')
        throw new Error('Expected a separate reservation')
      expect(
        await a.services({
          op: 'begin',
          serviceId: unrelated.service.id,
          launchProof: unrelated.launchProof,
        }),
      ).toMatchObject({ status: 'begun' })
      expect(
        await a.services({
          op: 'bind',
          serviceId: unrelated.service.id,
          launchProof: unrelated.launchProof,
          jobId: one.lease.service.jobId.slice(37),
        }),
      ).toEqual({ status: 'unavailable' })

      expect(await one.lease.release()).toMatchObject({
        status: 'released',
        service: { phase: 'ready', consumers: 1 },
      })
      const observed = await b.jobs({ op: 'snapshot' })
      expect(observed).toMatchObject({
        status: 'ok',
        snapshot: {
          jobs: [
            expect.objectContaining({
              jobId: two.lease.service.jobId,
              state: 'running',
            }),
          ],
        },
      })
      expect(await two.lease.release()).toMatchObject({
        status: 'released',
        service: { phase: 'stopping', consumers: 0 },
      })
      await until(async () => {
        const list = await b.services({ op: 'list' })
        return (
          list.status === 'list' &&
          list.services.some(
            (row) => row.id === two.lease.service.id && row.phase === 'retired',
          )
        )
      })
      expect(await b.jobs({ op: 'snapshot' })).toMatchObject({
        status: 'ok',
        snapshot: {
          jobs: [
            expect.objectContaining({
              jobId: two.lease.service.jobId,
              state: 'stopped',
              cleanup: 'confirmed',
            }),
          ],
        },
      })
      expect(
        await b.services({
          op: 'reserve',
          name: approved.name,
          fingerprint: 'a'.repeat(64),
          ports: approved.ports,
          requestId: 'new-after-confirmed',
        }),
      ).toMatchObject({ status: 'launch' })

      const cancelled = new AbortController()
      const pending = ensureWorkspaceService({
        viewer: a,
        signal: cancelled.signal,
        approved: {
          ...approved,
          name: 'exact-line',
          ports: [],
          readyLine: 'READY-EXACT-LINE',
          terminal: {
            ...approved.terminal,
            command: "printf 'READY-EXACT-LINE-SUFFIX\\n'; exec sleep 30",
          },
        },
      })
      await until(async () => {
        const list = await a.services({ op: 'list' })
        const row =
          list.status === 'list' &&
          list.services.find((item) => item.name === 'exact-line')
        if (!row || !row.jobId) return false
        const snap = await a.jobs({ op: 'snapshot' })
        if (snap.status !== 'ok') return false
        const output = await a.jobs({
          op: 'output',
          generation: snap.snapshot.generation,
          jobId: row.jobId,
        })
        if (
          output.status !== 'output' ||
          !output.output.text.includes('READY-EXACT-LINE-SUFFIX')
        )
          return false
        expect(row.phase).toBe('starting')
        cancelled.abort()
        return true
      })
      expect(await pending).toEqual({ status: 'cancelled' })
      await until(async () => {
        const list = await a.services({ op: 'list' })
        return (
          list.status === 'list' &&
          list.services.some(
            (row) => row.name === 'exact-line' && row.phase === 'retired',
          )
        )
      })
    } finally {
      for (const row of openLocalWorkspaceJobs(cwd).snapshot().jobs)
        if (row.canStop) killBackgroundJob(row.jobId, 'SIGKILL')
      await publisher.close()
      await Promise.all(viewers.map((view) => view.close()))
      await relay?.close()
      fixture.dispose()
      rmSync(root, { force: true, recursive: true })
    }
  },
  14_000,
)
