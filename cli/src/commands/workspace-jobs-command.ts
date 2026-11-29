import { resolve } from 'node:path'

import { AcpRemoteBackend, type ClientBackend } from '@openbuff/sdk'

import { coordinationOwnerStore } from '../utils/coordination'

type Target = { socketPath: string; token: string; cwd: string }
type Dependencies = {
  connect?(target: Target): Pick<ClientBackend, 'jobs' | 'close'>
  write?(text: string): void
  fail?(text: string): void
}

function connect({ socketPath, token, cwd }: Target) {
  return new AcpRemoteBackend({
    kind: 'socket',
    socketPath,
    token,
    // A stable, separate owner seat. Repeated status calls don't exhaust
    // session admission or take over a live interactive owner's connection.
    coordinationOwnerStore: () =>
      coordinationOwnerStore(socketPath, cwd, 'headless-workspace-jobs'),
  })
}

export async function runWorkspaceJobsCommand(
  args: {
    socketPath: string
    token?: string
    cwd?: string
    json: boolean
  },
  deps: Dependencies = {},
): Promise<number> {
  // Non-renderer bootstrap sends diagnostics (including console.log) to
  // stderr. The machine-readable result therefore writes stdout directly.
  const write = deps.write ?? ((text) => process.stdout.write(text + '\n'))
  const fail = deps.fail ?? ((text) => process.stderr.write(text + '\n'))
  if (!args.token?.trim()) {
    fail('openbuff jobs: pass --serve-token or set OPENBUFF_SERVE_TOKEN.')
    return 1
  }
  let backend: Pick<ClientBackend, 'jobs' | 'close'> | undefined
  try {
    const cwd = resolve(args.cwd ?? '.')
    backend = (deps.connect ?? connect)({
      cwd,
      socketPath: resolve(args.socketPath),
      token: args.token,
    })
    const reply = await backend.jobs?.({ op: 'snapshot' }, { cwd })
    if (!reply || reply.status === 'unsupported') {
      fail(
        'openbuff jobs: the server has not enabled Workspace Jobs. Start it with --socket and --workspace-jobs.',
      )
      return 1
    }
    if (reply.status !== 'ok') {
      fail('openbuff jobs: the owning host or worktree is unavailable.')
      return 1
    }
    const { jobs, omitted } = reply.snapshot
    write(
      args.json
        ? JSON.stringify(reply.snapshot)
        : [
            'Jobs · requested worktree on the serving host',
            ...(jobs.length
              ? jobs.map(
                  (job) =>
                    `${job.jobId} · ${job.state}${job.cleanup === 'unconfirmed' ? ' (cleanup unconfirmed)' : ''} · ${job.label}`,
                )
              : ['No Openbuff process jobs for this workspace.']),
            ...(omitted ? [`${omitted} additional jobs omitted.`] : []),
          ].join('\n'),
    )
    return 0
  } catch {
    fail(
      'openbuff jobs: could not read the Jobs snapshot from the owning host.',
    )
    return 1
  } finally {
    try {
      await backend?.close?.()
    } catch {
      /* Do not turn a captured snapshot into an error. */
    }
  }
}
