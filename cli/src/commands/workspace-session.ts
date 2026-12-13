import { Database } from 'bun:sqlite'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { getConfigDir } from '../utils/auth'
import { getCliEnv, getSystemProcessEnv } from '../utils/env'
import {
  createSshWorkspaceTransport,
  probeResult,
  workspaceRequest,
  type WorkspaceRequest,
} from '../workspace/ssh-transport'
import {
  createWorkspaceLifecycleStore,
  createWorkspaceSessionRecord,
} from '../workspace/workspace-lifecycle'

const help = `openbuff workspace-session start|attach|status NAME [--root DIR]
  start --detached     Launch the workspace without attaching
  attach --takeover    Recover an abandoned client lease after a disconnect
  --ssh USER@HOST --root /absolute/path --host-key /trusted/host.pub
  [--port PORT] [--identity FILE] [--remote-cli /absolute/path/to/openbuff]
  --allow-interactive  Required for remote start or attach
Detach with Ctrl+B then D. Resume using the same name, host and root.
Requires tmux on the workspace host. No local fallback or automatic replay.`

// Only the initial Openbuff pane can acknowledge its own normal exit.
// A missing socket, signal or failed exit leaves custody unconfirmed.
export function trackWorkspaceHostExit(marker: string) {
  delete getSystemProcessEnv().OPENBUFF_WORKSPACE_HOST
  const match = /^([a-zA-Z0-9_-]{1,64}):([a-f0-9-]{36})$/.exec(marker)
  if (!match) return
  const [, name, generation] = match
  const pane = spawnSync(
    'tmux',
    ['-L', 'ob-' + generation, 'display-message', '-p', '-t', 'workspace:0.0', '#{pane_pid}'],
    { encoding: 'utf8', timeout: 3000 },
  )
  if (pane.status !== 0 || pane.stdout.trim() !== String(process.pid)) return
  const store = createWorkspaceLifecycleStore(path.join(getConfigDir(), 'state', 'workspace-sessions'))
  process.once('exit', (code) => {
    if (code === 0) {
      try {
        store.confirmHostExit(name!, generation!)
      } catch {
        /* retain unconfirmed custody */
      }
    }
  })
}

function host(request: WorkspaceRequest) {
  if (process.platform === 'win32')
    throw new Error('Persistent workspace hosts require a Unix host with tmux.')
  const root = realpathSync.native(request.root)
  const stat = statSync(root, { bigint: true })
  if (!stat.isDirectory()) throw new Error('Expected a workspace directory.')
  const hostId = hostname() + '/' + process.getuid!()
  const worktreeIdentity = createHash('sha256')
    .update(JSON.stringify([hostId, root, String(stat.dev), String(stat.ino)]))
    .digest('hex')
  if (request.operation === 'probe') {
    if (!Bun.which('tmux')) throw new Error('Missing tmux on workspace host.')
    process.stdout.write(
      JSON.stringify(
        probeResult.parse({
          root,
          hostId,
          worktreeIdentity,
          protocol: 1,
          capabilities: ['files', 'changes', 'agents', 'jobs', 'terminals'],
        }),
      ) + '\n',
    )
    return
  }
  if (request.identity && request.identity !== worktreeIdentity)
    throw new Error('Workspace changed after probe.')
  const dir = path.join(getConfigDir(), 'state', 'workspace-sessions')
  const store = createWorkspaceLifecycleStore(dir)
  const existing = store.load(request.name)
  if (
    existing.ok &&
    (existing.record.worktreeIdentity !== worktreeIdentity ||
      existing.record.hostId !== hostId ||
      existing.record.worktreeRoot !== root)
  ) {
    throw new Error('Host or workspace identity changed. Refusing to resume.')
  }
  const starting = request.operation === 'start'
  if (!existing.ok && existing.reason !== 'Unknown session.') throw new Error(existing.reason)
  if (existing.ok && existing.record.state === 'stopped' && request.operation === 'status') {
    process.stdout.write(
      JSON.stringify({
        session: request.name,
        generation: existing.record.clientGeneration,
        state: 'stopped',
        clients: 0,
        host: 'ended',
        cleanup: 'confirmed',
      }) + '\n',
    )
    return
  }
  if (starting && existing.ok && existing.record.state !== 'stopped')
    throw new Error('Workspace session already recorded. Attach or use another name.')
  if (!starting && !existing.ok) throw new Error(existing.reason)
  const record =
    !starting && existing.ok
      ? existing.record
      : createWorkspaceSessionRecord({
          sessionId: request.name,
          hostId,
          worktreeIdentity,
          worktreeRoot: root,
          ownedJobs: [
            {
              jobId: 'workspace-host',
              generation: randomUUID(),
              cleanup: 'running',
              label: request.name,
            },
          ],
        })
  const owner = record.ownedJobs.find((job) => job.jobId === 'workspace-host')
  if (!owner || !/^[0-9a-f-]{36}$/.test(owner.generation)) throw new Error('No retained workspace host.')
  const socket = 'ob-' + owner.generation
  const environment = { ...getSystemProcessEnv() }
  // Each workspace owns its server even if launched inside another tmux.
  delete environment.TMUX
  delete environment.TMUX_PANE
  const tmux = (args: string[], interactive = false) =>
    spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {
      cwd: root,
      env: environment,
      encoding: 'utf8',
      stdio: interactive ? 'inherit' : 'pipe',
      ...(interactive ? {} : { timeout: 5000 }),
    })
  const clients = () => {
    const snapshot = tmux(['display-message', '-p', '-t', 'workspace', '#{session_attached}'])
    return snapshot.status === 0 && /^\d+$/.test(snapshot.stdout.trim())
      ? Number(snapshot.stdout.trim())
      : undefined
  }
  if (request.operation === 'status') {
    const count = clients()
    process.stdout.write(
      JSON.stringify({
        session: record.sessionId,
        generation: record.clientGeneration,
        state: count === 0 && record.state === 'attached' ? 'disconnected' : record.state,
        clients: count ?? null,
        host: count === undefined ? 'unconfirmed' : 'live',
        cleanup: count === undefined ? 'unconfirmed' : owner.cleanup,
      }) + '\n',
    )
    return
  }
  if (!request.detached && (!process.stdin.isTTY || !process.stdout.isTTY))
    throw new Error('Interactive attachment requires a terminal.')
  if (!Bun.which('tmux')) throw new Error('Install tmux on the workspace host.')
  // A second, per-host SQLite writer lock covers the full interactive
  // connection. The kernel releases it on client death. Never evict a live UI.
  const gate = new Database(path.join(dir, socket + '.sqlite'), { create: true })
  try {
    gate.run('BEGIN IMMEDIATE')
    let lease = record
    if (starting) {
      lease = store.start(record)
      const program =
        getCliEnv().CODEBUFF_IS_BINARY === 'true' || import.meta.path.includes('$bunfs')
          ? [process.execPath]
          : [process.execPath, '--no-env-file', '--no-install', path.resolve(process.argv[1]!)]
      const result = tmux([
        'new-session',
        '-d',
        '-s',
        'workspace',
        '-c',
        root,
        '-e',
        'OPENBUFF_WORKSPACE_HOST=' + request.name + ':' + owner.generation,
        ...program,
        '--cwd',
        root,
      ])
      if (result.status !== 0 || clients() === undefined) {
        store.stop(lease, new Map())
        throw new Error('Workspace launch unconfirmed. Inspect host before starting another session.')
      }
    } else {
      const count = clients()
      if (count === undefined) {
        // A transient tmux error must not permanently lock out the real owner.
        throw new Error('Workspace host missing. Cleanup unconfirmed. No commands replayed.')
      }
      if (count !== 0) throw new Error('Workspace already has a live client.')
      const acquired = store.reattach(
        record.sessionId,
        { hostId, worktreeIdentity, takeover: request.takeover },
        record.clientGeneration,
      )
      if (!acquired.ok) throw new Error(acquired.reason)
      lease = acquired.record
    }
    if (request.detached) {
      if (!store.detach(lease).ok) throw new Error('Workspace lease changed during detach.')
      return
    }
    const attached = tmux(['attach-session', '-E', '-t', 'workspace'], true)
    if (clients() === undefined) {
      const final = store.load(request.name)
      if (!final.ok || final.record.state !== 'stopped') {
        store.disconnect(lease)
        process.stderr.write('Workspace host became unreachable. Cleanup unconfirmed.\n')
      }
    } else if (attached.status === 0) store.detach(lease)
    else store.disconnect(lease)
    if (attached.status !== 0)
      throw new Error('Workspace client disconnected. Inspect status before reattaching.')
  } catch (error) {
    if ((error as { code?: string }).code === 'SQLITE_BUSY')
      throw new Error('Workspace already has a client.')
    throw error
  } finally {
    gate.close()
  }
}

export function runWorkspaceSession(args: string[]) {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    process.stdout.write(help + '\n')
    return
  }
  if (args[0] === 'host') {
    if (args.length !== 2 || !/^[a-zA-Z0-9_-]{1,16384}$/.test(args[1]!))
      throw new Error('Invalid workspace host request.')
    const request = workspaceRequest.parse(JSON.parse(Buffer.from(args[1]!, 'base64url').toString()))
    if (request.operation !== 'probe' && !request.identity)
      throw new Error('Workspace host requires an exact probe identity.')
    return host(request)
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      ssh: { type: 'string' },
      port: { type: 'string' },
      identity: { type: 'string' },
      'host-key': { type: 'string' },
      'remote-cli': { type: 'string' },
      'allow-interactive': { type: 'boolean' },
      detached: { type: 'boolean' },
      takeover: { type: 'boolean' },
    },
  })
  const [operation, name] = positionals
  if (
    positionals.length !== 2 ||
    !['start', 'attach', 'status'].includes(operation!) ||
    (values.takeover && operation !== 'attach') ||
    (values.detached && operation !== 'start')
  )
    throw new Error(help)
  const remote = values.ssh !== undefined
  const request = workspaceRequest.parse({
    operation,
    name,
    protocol: 1,
    root: remote ? values.root : path.resolve(values.root ?? process.cwd()),
    detached: values.detached,
    takeover: values.takeover,
  })
  if (!remote) {
    if (
      values.port ||
      values.identity ||
      values['host-key'] ||
      values['remote-cli'] ||
      values['allow-interactive']
    )
      throw new Error('Remote options require --ssh.')
    return host(request)
  }
  const target = values.ssh!.split('@')
  if (target.length !== 2 || !values['host-key']) throw new Error(help)
  return createSshWorkspaceTransport({
    user: target[0]!,
    hostname: target[1]!,
    port: Number(values.port ?? 22),
    hostKey: values['host-key'],
    identityFile: values.identity,
    remoteCli: values['remote-cli'],
  })(request, !!values['allow-interactive'])
}

export function workspaceSessionMain(argv: string[]) {
  try {
    runWorkspaceSession(argv)
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : 'Workspace session failed.') + '\n')
    process.exitCode = 1
  }
}
