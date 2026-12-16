import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { WORKSPACE_JOBS_MAX_ROWS, workspaceJobSummarySchema } from '@codebuff/common/types/served-jobs'
import { z } from 'zod'

import {
  authorizeRemoteAction,
  REMOTE_WORKSPACE_CAPABILITIES,
  REMOTE_WORKSPACE_PROTOCOL_VERSION,
  resolveRemoteReconnect,
} from './remote-workspace'
import type { RemoteWorkspaceSession } from './remote-workspace'

const root = z
  .string()
  .max(4096)
  .regex(/^\/[^\x00-\x1f]*$/)
export const workspaceRequest = z
  .object({
    operation: z.enum(['probe', 'start', 'attach', 'status', 'tasks']),
    root,
    name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    protocol: z.literal(REMOTE_WORKSPACE_PROTOCOL_VERSION),
    identity: z.string().optional(),
    takeover: z.boolean().optional(),
    detached: z.boolean().optional(),
    shareTasks: z.literal(true).optional(),
  })
  .strict()
  .refine((r) => !r.shareTasks || r.operation === 'start')
  .refine((r) => r.operation !== 'tasks' || (!r.detached && !r.takeover))
export type WorkspaceRequest = z.infer<typeof workspaceRequest>
export const probeResult = z
  .object({
    hostId: z.string().min(1),
    worktreeIdentity: z.string().min(1),
    root,
    protocol: z.number().int(),
    capabilities: z.array(z.enum(REMOTE_WORKSPACE_CAPABILITIES)),
  })
  .strict()

// This projection is independent of Jobs control, logs and conversation metadata.
export const taskSummaryResult = z.strictObject({
  session: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  hostId: z.string().min(1).max(1024).regex(/^[^\p{Cc}\p{Cf}]+$/u),
  worktreeIdentity: z.string().regex(/^[a-f0-9]{64}$/),
  root,
  generation: z.uuid(),
  revision: z.number().int().nonnegative().safe(),
  jobs: z.array(workspaceJobSummarySchema.pick({
    jobId: true, state: true, createdAt: true, completedAt: true, exitCode: true, cleanup: true,
  })).max(WORKSPACE_JOBS_MAX_ROWS),
  omitted: z.number().int().nonnegative().safe(),
})

export type SshTarget = {
  user: string
  hostname: string
  port: number
  hostKey: string
  identityFile?: string
  remoteCli?: string
}

export function validateSshTarget(target: SshTarget) {
  const executable = target.remoteCli ?? 'openbuff'
  if (
    !/^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(target.user) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(target.hostname) ||
    !Number.isInteger(target.port) ||
    target.port < 1 ||
    target.port > 65535 ||
    !target.hostKey ||
    /[\x00-\x1f\x7f]/.test(target.hostKey) ||
    (target.identityFile !== undefined && (!target.identityFile || /[\x00-\x1f\x7f]/.test(target.identityFile))) ||
    !(executable === 'openbuff' || /^\/[a-zA-Z0-9_./-]+$/.test(executable))
  ) {
    throw new Error('Expected user@hostname, TCP port and an absolute remote CLI path without spaces.')
  }
  return executable
}

export function buildSshArgv(target: SshTarget, pinnedHosts: string, request: WorkspaceRequest) {
  const executable = validateSshTarget(target)
  if (!pinnedHosts || /["\x00-\x1f\x7f]/.test(pinnedHosts)) {
    throw new Error('Pinned known_hosts path cannot contain quotes or control characters.')
  }
  const interactive =
    (request.operation === 'attach' || request.operation === 'start') && !request.detached
  // SSH sends a single command string. Only the fixed program and a single
  // base64url token cross the remote shell, never a root or filename as syntax.
  const payload = Buffer.from(JSON.stringify(workspaceRequest.parse(request))).toString('base64url')
  return [
    '-F',
    process.platform === 'win32' ? 'NUL' : '/dev/null',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'HostKeyAlias=openbuff-pinned',
    '-o',
    'GlobalKnownHostsFile=none',
    '-o',
    'UpdateHostKeys=no',
    '-o',
    'UserKnownHostsFile="' + pinnedHosts.replaceAll('\\', '/') + '"',
    '-o',
    'ForwardAgent=no',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=15',
    ...(target.identityFile
      ? ['-o', 'IdentitiesOnly=yes', '-i', path.resolve(target.identityFile)]
      : []),
    interactive ? '-tt' : '-T',
    '-p',
    String(target.port),
    '--',
    target.user + '@' + target.hostname,
    executable,
    'workspace-session',
    'host',
    payload,
  ]
}

type SshDependencies = {
  ssh(argv: string[], options: SpawnSyncOptionsWithStringEncoding): { status: number | null; stdout: string }
  warn(message: string): void
}

export function createSshWorkspaceTransport(target: SshTarget, {
  ssh = (argv, options) => spawnSync('ssh', argv, options),
  warn = (message) => process.stderr.write(message + '\n'),
}: Partial<SshDependencies> = {}) {
  // Pin the operator's public host key at the SSH layer. Do not trust a
  // fingerprint assertion supplied by an application on the remote machine.
  validateSshTarget(target)
  const keyLines = readFileSync(target.hostKey, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
  if (keyLines.length !== 1) {
    throw new Error('Expected a file containing exactly one OpenSSH public host key.')
  }
  const [algorithm, bytes] = keyLines[0]!.split(/[ \t]+/)
  if (
    !algorithm ||
    !/^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$/.test(algorithm) ||
    !bytes ||
    !/^[A-Za-z0-9+/]+=*$/.test(bytes) ||
    Buffer.from(bytes, 'base64').length === 0
  )
    throw new Error('Expected an OpenSSH public host key.')
  const fingerprint =
    'SHA256:' +
    createHash('sha256').update(Buffer.from(bytes, 'base64')).digest('base64').replace(/=+$/, '')
  return function connect(request: WorkspaceRequest, allowInteractive: boolean) {
    workspaceRequest.parse(request)
    const interactive = request.operation === 'start' || request.operation === 'attach'
    if (interactive && !allowInteractive)
      throw new Error('Remote workspace control requires --allow-interactive.')
    const dir = mkdtempSync(path.join(tmpdir(), 'openbuff-pin-'))
    try {
      const pin = path.join(dir, 'known_hosts')
      writeFileSync(pin, 'openbuff-pinned ' + algorithm + ' ' + bytes + '\n', { mode: 0o600 })
      // Keep the probe readable by strict v1 hosts. New options apply only to the final request.
      const { name, root, protocol } = request
      const probe = ssh(buildSshArgv(target, pin, { name, root, protocol, operation: 'probe' }), {
        encoding: 'utf8',
        timeout: 20000,
        maxBuffer: 16384,
      })
      if (probe.status !== 0)
        throw new Error(
          'SSH workspace probe failed. Check the pinned key, host, installation and directory. No local fallback.',
        )
      const observed = probeResult.parse(JSON.parse(probe.stdout))
      if (observed.root !== request.root) throw new Error('Use the canonical remote workspace path.')
      const session: RemoteWorkspaceSession = {
        host: {
          user: target.user,
          hostname: target.hostname,
          port: target.port,
          hostId: observed.hostId,
          hostKeyFingerprint: fingerprint,
          protocolVersion: request.protocol,
        },
        scope: {
          hostId: observed.hostId,
          remoteRoot: request.root,
          worktreeIdentity: request.identity ?? observed.worktreeIdentity,
          capabilities: REMOTE_WORKSPACE_CAPABILITIES,
        },
        connectionTrust: 'unverified',
        effectAuthority: interactive && allowInteractive ? 'granted' : 'read-only',
      }
      const decision = resolveRemoteReconnect(session, {
        reachable: true,
        observedHostKeyFingerprint: fingerprint,
        observedHostId: observed.hostId,
        observedProtocolVersion: observed.protocol,
        observedWorktreeIdentity: observed.worktreeIdentity,
        observedCapabilities: observed.capabilities,
      })
      if (!decision.ok) throw new Error(decision.reason)
      if (decision.notice) warn(`${target.user}@${target.hostname}:${target.port} ${decision.notice}`)
      const access = authorizeRemoteAction(decision.session, interactive ? 'terminals.start' : 'jobs.read')
      if (!access.ok) throw new Error(access.reason)
      // The tmux client exposes the entire UI. Partial capability sets only allow reads.
      if (interactive && decision.degradedCapabilities.length)
        throw new Error('Interactive control requires all workspace capabilities.')
      const tasks = request.operation === 'tasks'
      const result = ssh(
        buildSshArgv(target, pin, { ...request, identity: observed.worktreeIdentity }),
        {
          encoding: 'utf8',
          ...(tasks ? { maxBuffer: 128 * 1024 } : { stdio: 'inherit' as const }),
          ...(interactive && !request.detached ? {} : { timeout: 30000 }),
        },
      )
      if (result.status !== 0)
        throw new Error(
          'Remote workspace disconnected or refused. Inspect status before attaching. No command was retried.',
        )
      if (!tasks) return
      const summary = taskSummaryResult.parse(JSON.parse(result.stdout))
      if (summary.session !== name || summary.root !== root || summary.hostId !== observed.hostId ||
          summary.worktreeIdentity !== observed.worktreeIdentity)
        throw new Error('Task snapshot belongs to a different host, worktree or session.')
      return summary
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
}
