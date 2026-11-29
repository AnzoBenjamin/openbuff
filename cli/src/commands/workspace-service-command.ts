import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  createConfiguredDirectHostExecution,
  ensureWorkspaceService,
  openLocalWorkspaceJobs,
  worktreeScope,
} from '@openbuff/sdk'
import type { WorktreeServiceRequest } from '@codebuff/common/types/worktree-services'

import { getConfigDir } from '../utils/auth'
import { getSystemProcessEnv } from '../utils/env'
import { hasStandaloneCoordination } from '../utils/local-coordination-relay'
import { localRelayPaths } from '../utils/local-relay-endpoint'
import { openWorkspaceServiceApprovals } from '../utils/approved-workspace-services'
import { sharedWorktreeJobsClient } from '../utils/worktree-jobs'
import {
  holdWorkspaceServiceLease,
  pauseForService,
  retainWorkspaceServiceOwner,
} from './workspace-service-lease'
import type { WorkspaceServiceCommandArgs } from './workspace-service-args'

// Stable local runtime inputs; provider credentials and terminal-specific
// variables are not inherited or persisted by an approved service.
const serviceEnvironmentKeys = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'USER',
  'LOGNAME',
  'XDG_CONFIG_HOME',
] as const
const notice = (text: string) =>
  process.stderr.write(`openbuff service: ${text}\n`)

async function forceStopWorkspaceService(
  cwd: string,
  name: string,
  notify: (status: string, message: string, data?: object) => void,
) {
  const client = sharedWorktreeJobsClient(cwd, `service-stop:${randomUUID()}`)
  try {
    const viewer = await client.getViewer()
    const listed = await viewer.services({ op: 'list' })
    const row =
      listed.status === 'list' &&
      listed.services.find(
        (record) => record.name === name && record.phase !== 'retired',
      )
    const live = await viewer.jobs({ op: 'snapshot' })
    if (
      !row ||
      !row.jobId ||
      live.status !== 'ok' ||
      !live.snapshot.jobs.some((job) => job.jobId === row.jobId && job.canStop)
    ) {
      notice(
        'No live, controllable job is bound to that service in this worktree.',
      )
      return 1
    }
    notice(
      `Force stop may interrupt ${row.consumers} active lease(s) on ${row.name}.`,
    )
    const requestId = randomUUID()
    const reply = await viewer.jobs({
      op: 'stop',
      generation: live.snapshot.generation,
      jobId: row.jobId,
      requestId,
    })
    if (reply.status !== 'receipt' || reply.receipt.status === 'not-running') {
      notice('The owning host did not accept the stop.')
      return 1
    }
    const deadline = Date.now() + 8_000
    let current = reply
    while (current.receipt.status === 'requested' && Date.now() < deadline) {
      await pauseForService(100)
      const update = await viewer.jobs(
        { op: 'receipt', requestId },
        { signal: AbortSignal.timeout(1_500) },
      )
      if (update.status === 'receipt') current = update
    }
    if (current.receipt.status !== 'confirmed') {
      notify('unconfirmed', 'Process cleanup is not confirmed.', { requestId })
      return 1
    }
    notify('stopped', 'The owning host confirmed process cleanup.', {
      requestId,
    })
    return 0
  } finally {
    await client.close()
  }
}

export async function runWorkspaceServiceCommand(
  args: WorkspaceServiceCommandArgs,
): Promise<number> {
  const notify = (status: string, message: string, data?: object) => {
    // Bootstrap redirects diagnostics from console.log, not explicit stdout.
    process.stdout.write(
      `${args.json ? JSON.stringify({ status, ...data }) : message}\n`,
    )
  }
  try {
    const cwd = realpathSync(resolve(args.cwd ?? '.'))
    if (!statSync(cwd).isDirectory()) throw new Error('Invalid worktree')
    const scope = worktreeScope(cwd)
    const state = localRelayPaths(resolve(getConfigDir())).directory
    const approvals = openWorkspaceServiceApprovals(
      state,
      scope,
      args.action === 'approve',
    )
    if (args.action === 'list') {
      const entries = approvals
        .list()
        .map(({ spec }) => ({ name: spec.name, ports: spec.ports }))
      notify(
        'list',
        entries.length
          ? entries
              .map(
                ({ name, ports }) =>
                  `${name}${ports.length ? ` · ports ${ports.join(', ')}` : ''}`,
              )
              .join('\n')
          : 'No approved services for this worktree.',
        { services: entries },
      )
      return 0
    }
    if (args.action === 'approve') {
      const { name, command, readyLine, ports, allowAgentBorrow } = args
      if (!approvals.approve({ name, command, readyLine, ports, ...(allowAgentBorrow && { allowAgentBorrow }) })) {
        notice(
          'An approval with that name exists. Revoke it first to change the definition.',
        )
        return 1
      }
      notify(
        'approved',
        `Approved ${name} for this worktree. Nothing was launched.`,
        { name },
      )
      return 0
    }
    if (args.action === 'revoke') {
      if (!approvals.revoke(args.name)) {
        notice('No approval with that name in this worktree.')
        return 1
      }
      notify(
        'revoked',
        `Revoked ${args.name} for new uses. Existing leases are unchanged.`,
        { name: args.name },
      )
      return 0
    }
    if (!hasStandaloneCoordination()) {
      notice('Named services require the local Unix profile relay.')
      return 1
    }
    if (args.action === 'stop')
      return await forceStopWorkspaceService(cwd, args.name, notify)

    const approval = approvals.read(args.name)
    if (!approval) {
      notice(
        'No approval with that name in this worktree. Use service approve first.',
      )
      return 1
    }
    const stillApproved = () => {
      try {
        return (
          worktreeScope(cwd) === scope &&
          JSON.stringify(approvals.read(args.name)) === JSON.stringify(approval)
        )
      } catch {
        return false
      }
    }
    const interrupted = new AbortController()
    const onSignal = () => interrupted.abort()
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
    const client = sharedWorktreeJobsClient(
      cwd,
      `foreground-service:${randomUUID()}`,
    )
    try {
      const viewer = await client.getViewer()
      if (!stillApproved() || interrupted.signal.aborted) return 1
      const envSource = getSystemProcessEnv()
      const env = Object.fromEntries(
        serviceEnvironmentKeys.flatMap((key) =>
          envSource[key] === undefined ? [] : [[key, envSource[key]]],
        ),
      )
      // The foreground interrupt ends this consumer lease, not the host's
      // execution scope. It must not kill a process other consumers still use.
      const host = await createConfiguredDirectHostExecution({
        cwd,
        projectRoot: cwd,
        mode: 'user',
        env,
        inheritEnv: false,
        requestApproval: async () => false,
      })
      if (!host.ok) {
        notice(
          'The existing terminal policy did not admit a service execution host.',
        )
        return 1
      }
      let code = 1
      try {
        const jobs = openLocalWorkspaceJobs(cwd)
        let started: string | undefined
        const result = await ensureWorkspaceService({
          viewer,
          signal: interrupted.signal,
          stillApproved,
          onLocalLaunch: (jobId) => {
            started = jobId
          },
          approved: {
            name: approval.spec.name,
            ports: approval.spec.ports,
            readyLine: approval.spec.readyLine,
            ...(approval.spec.allowAgentBorrow && { approvalId: approval.approvalId }),
            terminal: {
              command: approval.spec.command,
              cwd,
              projectRoot: cwd,
              mode: 'user',
              env,
              executionContext: host.value.executionContext,
              timeoutPolicy: host.value.hostServices.terminalTimeoutPolicy,
              terminalShell: host.value.hostServices.terminalShell,
              getTerminalLaunchMetadata:
                host.value.hostServices.getTerminalLaunchMetadata,
            },
          },
        })
        if (result.status !== 'ready') {
          notify(
            result.status,
            `Could not acquire the service (${result.status}).`,
            result.reason ? { reason: result.reason } : undefined,
          )
          if (started) await retainWorkspaceServiceOwner(jobs, started, notify)
          return 1
        }
        notify(
          'ready',
          `Service ${result.lease.service.name} is ready. Ctrl+C releases your lease.`,
          {
            name: result.lease.service.name,
            jobId: result.lease.service.jobId,
            owner: !!result.lease.localJobId,
          },
        )
        code = await holdWorkspaceServiceLease({
          lease: result.lease,
          jobs,
          signal: interrupted.signal,
          notify,
          request: async (
            request: WorktreeServiceRequest,
            signal?: AbortSignal,
          ) => (await client.getViewer()).services(request, { signal }),
        })
      } finally {
        try {
          const cleanup = await host.value.close()
          if (cleanup.some((row) => row.status !== 'complete')) {
            notice('The local process cleanup is unconfirmed.')
            code = 1
          }
        } catch {
          notice('The local process cleanup is unconfirmed.')
          code = 1
        }
      }
      return code
    } finally {
      process.removeListener('SIGINT', onSignal)
      process.removeListener('SIGTERM', onSignal)
      await client.close()
    }
  } catch {
    notice(
      'Service operation refused; verify the worktree, private approval, and local profile.',
    )
    return 1
  }
}
