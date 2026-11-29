import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { serveCoordinationRelay } from '../services/coordination-relay'
import { CoordinationHost } from '../services/coordination-session'
import { openWorktreeJobDirectory } from '../services/worktree-job-directory'
import { connectWorktreeJobsViewer } from '../services/worktree-jobs-relay'
import type {
  ServedJobsReply,
  ServedJobsSnapshot,
} from '@codebuff/common/types/served-jobs'

const unix = test.skipIf(process.platform !== 'linux')
async function snapshot(
  view: { jobs(value: { op: 'snapshot' }): Promise<ServedJobsReply> },
  ready: (view: ServedJobsSnapshot) => boolean,
) {
  const deadline = performance.now() + 5_000
  do {
    const r = await view.jobs({ op: 'snapshot' })
    if (r.status === 'ok' && ready(r.snapshot)) return r.snapshot
    await Bun.sleep(25)
  } while (performance.now() < deadline)
  throw new Error('Timed out observing the owned multi-process Jobs fixture.')
}

unix(
  'separate processes expose exact worktree jobs through the relay, with durable stop and fresh ownership after relay restart',
  async () => {
    const directory = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-worktree-jobs-wire-')),
    )
    const cwd = join(directory, 'a')
    const other = join(directory, 'b')
    mkdirSync(cwd)
    mkdirSync(other)
    const socketPath = join(directory, 'r.sock')
    const token = 'owned-profile-fixture'
    const runRelay = () =>
      serveCoordinationRelay({
        socketPath,
        token,
        host: new CoordinationHost({ path: join(directory, 'inbox.json') }),
        worktreeJobs: openWorktreeJobDirectory(
          join(directory, 'jobs.json'),
          join(directory, 'stops.json'),
        ),
      })
    const viewers: Awaited<ReturnType<typeof connectWorktreeJobsViewer>>[] = []
    const workers: ReturnType<typeof Bun.spawn>[] = []
    const attach = async (root: string, operator?: string) => {
      const view = await connectWorktreeJobsViewer({
        cwd: root,
        socketPath,
        token,
        operator,
      })
      viewers.push(view)
      return view
    }
    let relay: Awaited<ReturnType<typeof runRelay>> | undefined
    try {
      relay = await runRelay()
      const viewer = await attach(cwd)
      const outsider = await attach(other)
      const initial = await snapshot(viewer, (view) => view.jobs.length === 0)
      const waiting = viewer.jobs({
        op: 'wait',
        generation: initial.generation,
        revision: initial.revision,
        waitId: 'startup-watch',
      })
      for (const [root, label] of [
        [cwd, 'OWNER-ONE'],
        [cwd, 'OWNER-TWO'],
        [other, 'OTHER-WORKTREE'],
      ]) {
        workers.push(
          Bun.spawn(
            [
              process.execPath,
              join(import.meta.dir, 'fixtures', 'worktree-job-owner.ts'),
              root!,
              socketPath,
              token,
              label!,
            ],
            {
              cwd: root!,
              env: {
                PATH: process.env.PATH ?? '/usr/bin:/bin',
                DO_NOT_TRACK: '1',
                OPENBUFF_TELEMETRY: '0',
              },
              stdout: 'ignore',
              stderr: 'inherit',
            },
          ),
        )
      }
      const changed = await waiting
      expect(
        changed.status === 'ok' &&
          changed.snapshot.jobs.some((job) => job.state === 'running'),
      ).toBe(true)
      const initialJobs = await snapshot(
        viewer,
        (view) => view.jobs.length === 2,
      )
      const jobOne = initialJobs.jobs.find((job) =>
        job.label.includes('OWNER-ONE'),
      )!
      const jobTwo = initialJobs.jobs.find((job) =>
        job.label.includes('OWNER-TWO'),
      )!
      expect(jobOne).toBeDefined()
      expect(jobTwo).toBeDefined()
      expect(jobOne.sessionId).toBe('session-OWNER-ONE')
      expect(jobTwo.sessionId).toBe('session-OWNER-TWO')
      expect(jobOne.jobId.slice(0, 36)).not.toBe(jobTwo.jobId.slice(0, 36))
      expect(
        (await snapshot(outsider, (view) => view.jobs.length === 1)).jobs[0]
          ?.label,
      ).toContain('OTHER-WORKTREE')
      const stop = {
        op: 'stop',
        generation: initialJobs.generation,
        jobId: jobOne.jobId,
        requestId: 'stop-one',
      } as const
      expect(await outsider.jobs(stop)).toEqual({ status: 'unavailable' })
      expect(
        await outsider.jobs({
          op: 'output',
          generation: stop.generation,
          jobId: stop.jobId,
        }),
      ).toEqual({ status: 'unavailable' })
      const outputDeadline = performance.now() + 3_000
      let captured = ''
      do {
        const res = await viewer.jobs({
          op: 'output',
          generation: stop.generation,
          jobId: stop.jobId,
        })
        if (res.status === 'output') captured = res.output.text
        if (captured.includes('OWNER-ONE')) break
        await Bun.sleep(30)
      } while (performance.now() < outputDeadline)
      expect(captured).toContain('OWNER-ONE')
      expect(captured).not.toContain('OWNER-TWO')
      expect(await viewer.jobs(stop)).toMatchObject({
        status: 'receipt',
        receipt: { jobId: jobOne.jobId },
      })
      const confirmed = await snapshot(viewer, (view) =>
        view.receipts.some(
          (row) =>
            row.requestId === stop.requestId && row.status === 'confirmed',
        ),
      )
      expect(
        confirmed.jobs.find((job) => job.jobId === jobTwo.jobId)?.state,
      ).toBe('running')
      expect(await viewer.jobs(stop)).toMatchObject({
        status: 'receipt',
        receipt: { status: 'confirmed', jobId: jobOne.jobId },
      })
      expect(
        await outsider.jobs({ op: 'receipt', requestId: stop.requestId }),
      ).toEqual({ status: 'unavailable' })

      await relay.close()
      relay = await runRelay()
      const refreshed = await attach(cwd)
      const online = await snapshot(refreshed, (view) =>
        view.jobs.some((job) => job.jobId === jobTwo.jobId && job.canStop),
      )
      expect(online.generation).not.toBe(stop.generation)
      expect(
        await refreshed.jobs({
          ...stop,
          requestId: 'old-view-stop',
          jobId: jobTwo.jobId,
        }),
      ).toEqual({ status: 'stale' })
      expect(
        await refreshed.jobs({ op: 'receipt', requestId: stop.requestId }),
      ).toMatchObject({ status: 'receipt', receipt: { status: 'confirmed' } })
      expect(
        await refreshed.jobs({
          ...stop,
          generation: online.generation,
          jobId: jobTwo.jobId,
          requestId: 'stop-two',
        }),
      ).toMatchObject({ status: 'receipt' })
      await snapshot(refreshed, (view) =>
        view.receipts.some(
          (row) => row.requestId === 'stop-two' && row.status === 'confirmed',
        ),
      )
    } finally {
      for (const viewer of viewers) await viewer.close()
      for (const worker of workers) worker.kill('SIGTERM')
      for (const worker of workers) {
        // The fixture stops its own admitted process before relinquishing its seat.
        const timer = setTimeout(() => worker.kill('SIGKILL'), 2_000)
        await worker.exited
        clearTimeout(timer)
      }
      await relay?.close()
      rmSync(directory, { recursive: true, force: true })
    }
  },
  16_000,
)
