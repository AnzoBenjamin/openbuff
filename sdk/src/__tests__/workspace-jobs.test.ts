import { expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { openLocalWorkspaceJobs } from '../services/workspace-jobs'
import {
  getBackgroundJobAdapter,
  killBackgroundJob,
} from '../tools/background-jobs'
import { runTerminalCommand } from '../tools/run-terminal-command'
import {
  createRealExecutionProcessRecorder,
  createTerminalExecutionFixture,
} from './fixtures/b19-terminal-execution'

async function waitFor(predicate: () => boolean) {
  const deadline = performance.now() + 4_000
  while (!predicate() && performance.now() < deadline) await Bun.sleep(20)
  expect(predicate()).toBe(true)
}

test.skipIf(process.platform !== 'linux')(
  'local operator sees the real job, reads its output without consuming the agent cursor, and stops only within its worktree',
  async () => {
    const temp = fs.mkdtempSync(join(tmpdir(), 'openbuff-workspace-jobs-'))
    const cwd = join(temp, 'project')
    const unrelated = join(temp, 'other')
    fs.mkdirSync(cwd)
    fs.mkdirSync(unrelated)
    fs.symlinkSync(cwd, join(temp, 'alias'))
    const recorder = createRealExecutionProcessRecorder()
    const host = createTerminalExecutionFixture({
      projectRoot: cwd,
      spawn: recorder.spawn,
    })
    const jobs = openLocalWorkspaceJobs(cwd)
    const other = openLocalWorkspaceJobs(unrelated)
    let changes = 0
    let foreignChanges = 0
    const unsubscribe = jobs.subscribe(() => {
      changes++
    })
    const unsubscribeOther = other.subscribe(() => {
      foreignChanges++
    })
    let jobId: string | undefined
    try {
      const response = await runTerminalCommand({
        command:
          "printf '\\033[31mWORKSPACE_JOB_CANARY\\033[0m\\n'; exec sleep 30",
        process_type: 'BACKGROUND',
        cwd,
        projectRoot: cwd,
        timeout_seconds: 15,
        // Live execution context, not descriptive owner input, owns the launch.
        owner: {
          clientSessionId: 'untrusted-prompt',
          rootRunId: 'untrusted-run',
          parentRunId: 'untrusted-child',
          parentAgentId: 'untrusted-agent',
        },
        executionContext: host.context,
        terminalShell: { executable: '/bin/bash', args: ['-c'] },
        getTerminalLaunchMetadata: host.getTerminalLaunchMetadata,
      })
      jobId = (response[0]?.value as { jobId?: string }).jobId
      if (!jobId)
        throw new Error('The fixture did not receive a background job id.')
      expect(jobs.snapshot().jobs).toEqual([
        expect.objectContaining({
          jobId,
          state: 'running',
          agentId: 'terminal-fixture-agent',
          runId: 'terminal-fixture-run',
          canStop: true,
        }),
      ])
      expect(
        openLocalWorkspaceJobs(join(temp, 'alias')).snapshot().jobs[0]?.jobId,
      ).toBe(jobId)
      expect(other.snapshot().jobs).toEqual([])
      expect(other.output(jobId!)).toBeUndefined()
      expect(other.stop(jobId!)).toBe('unavailable')
      await waitFor(
        () => !!jobs.output(jobId!)?.text.includes('WORKSPACE_JOB_CANARY'),
      )
      expect(jobs.output(jobId!)?.text).not.toContain('\x1b')
      expect(getBackgroundJobAdapter(jobId!)?.lastCheckCursor).toBeUndefined()
      expect(changes).toBeGreaterThan(0)
      expect(foreignChanges).toBe(0)
      expect(jobs.stop(jobId!)).toBe('requested')
      await waitFor(() => jobs.snapshot().jobs[0]?.cleanup === 'confirmed')
      expect(jobs.snapshot().jobs[0]).toMatchObject({
        jobId,
        state: 'stopped',
        canStop: false,
      })
      expect(openLocalWorkspaceJobs(cwd).snapshot().jobs[0]?.jobId).toBe(jobId)
      expect(jobs.stop(jobId!)).toBe('not-running')
      // Replacing a directory at the same spelling cannot adopt its old jobs.
      fs.renameSync(cwd, join(temp, 'former-project'))
      fs.mkdirSync(cwd)
      expect(openLocalWorkspaceJobs(cwd).snapshot().jobs).toEqual([])
      expect(jobs.outputPage(jobId!)).toBeUndefined()
      expect(jobs.job(jobId!)).toBeUndefined()
      expect(jobs.snapshot().jobs).toEqual([])
      expect(jobs.stop(jobId!)).toBe('unavailable')
    } finally {
      unsubscribe()
      unsubscribeOther()
      if (jobId) killBackgroundJob(jobId, 'SIGKILL')
      host.dispose()
      fs.rmSync(temp, { recursive: true, force: true })
    }
  },
  10_000,
)
