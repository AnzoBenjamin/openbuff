import {
  createRealExecutionProcessRecorder,
  createTerminalExecutionFixture,
} from './b19-terminal-execution'
import { connectWorktreeJobsOwner } from '../../services/worktree-jobs-relay'
import { publishWorkspaceJobs } from '../../services/worktree-jobs-publisher'
import { killBackgroundJob } from '../../tools/background-jobs'
import { runTerminalCommand } from '../../tools/run-terminal-command'

const [cwd, socketPath, token, marker] = process.argv.slice(2)
if (!cwd || !socketPath || !token || !marker || !/^[A-Z0-9-]+$/.test(marker))
  throw new Error('Invalid owned worktree fixture.')
const closed = Promise.withResolvers<void>()
process.once('SIGTERM', closed.resolve)
const publisher = publishWorkspaceJobs({
  connect: (identity) =>
    connectWorktreeJobsOwner({ ...identity, socketPath, token }),
})
const fixture = createTerminalExecutionFixture({
  projectRoot: cwd,
  spawn: createRealExecutionProcessRecorder().spawn,
})
let jobId: string | undefined
try {
  const result = await runTerminalCommand({
    command: `printf '${marker}\\n'; exec sleep 30`,
    process_type: 'BACKGROUND',
    cwd,
    projectRoot: cwd,
    timeout_seconds: 18,
    workspaceSessionId: `session-${marker}`,
    executionContext: fixture.context,
    terminalShell: { executable: '/bin/bash', args: ['-c'] },
    getTerminalLaunchMetadata: fixture.getTerminalLaunchMetadata,
  })
  jobId = (result[0]?.value as { jobId?: string }).jobId
  if (!jobId) throw new Error('Owned worker did not launch a job.')
  await closed.promise
} finally {
  if (jobId) killBackgroundJob(jobId, 'SIGKILL')
  await publisher.close()
  fixture.dispose()
}
