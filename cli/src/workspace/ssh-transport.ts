import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import {
  authorizeRemoteAction,
  resolveRemoteReconnect,
  type RemoteHostIdentity,
  type RemoteReconnectDecision,
  type RemoteReconnectProbe,
  type RemoteWorkspaceAction,
  type RemoteWorkspaceSession,
} from './remote-workspace'

const execFileAsync = promisify(execFile)

export type SshExecResult = Readonly<{
  stdout: string
  stderr: string
  exitCode: number
}>

export type SshExecFn = (
  binary: string,
  argv: readonly string[],
  options: { timeoutMs: number; maxBufferBytes: number },
) => Promise<SshExecResult>

export type SshTransportOptions = Readonly<{
  /** Path to ssh binary (defaults to 'ssh'; injectable for deterministic subprocess tests). */
  sshBinary?: string
  /** Optional prefix args passed before SSH flags (e.g. script path when using a fake-ssh runner). */
  sshPrefixArgs?: readonly string[]
  connectTimeoutSec?: number
  commandTimeoutMs?: number
  maxBufferBytes?: number
  exec?: SshExecFn
}>

export type SshActionResult =
  | Readonly<{
      ok: true
      stdout: string
      stderr: string
      fallbackToLocal: false
    }>
  | Readonly<{
      ok: false
      code:
        | 'UNVERIFIED_CONNECTION'
        | 'MISSING_CAPABILITY'
        | 'EFFECT_AUTHORITY_REFUSED'
        | 'INVALID_HOST'
        | 'SSH_EXEC_FAILED'
      reason: string
      fallbackToLocal: false
    }>

const SAFE_SSH_TOKEN = /^[a-zA-Z0-9._-]+$/
const DEFAULT_CONNECT_TIMEOUT_SEC = 10
const DEFAULT_COMMAND_TIMEOUT_MS = 15_000
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024

const defaultExec: SshExecFn = async (binary, argv, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, [...argv], {
      timeout: options.timeoutMs,
      maxBuffer: options.maxBufferBytes,
      encoding: 'utf8',
    })
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 }
  } catch (error: unknown) {
    const err = error as { stdout?: string; stderr?: string; code?: number | string; message?: string }
    const exitCode = typeof err.code === 'number' ? err.code : 255
    return {
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? err.message ?? 'SSH execution failed'),
      exitCode,
    }
  }
}

export function buildSshArgv(
  host: RemoteHostIdentity,
  remoteCommand: readonly string[],
  connectTimeoutSec: number = DEFAULT_CONNECT_TIMEOUT_SEC,
): { ok: true; argv: readonly string[] } | { ok: false; reason: string } {
  if (!SAFE_SSH_TOKEN.test(host.user) || !SAFE_SSH_TOKEN.test(host.hostname)) {
    return {
      ok: false,
      reason: 'SSH user and hostname must contain only safe ASCII identifier characters.',
    }
  }
  if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) {
    return { ok: false, reason: 'SSH port must be a valid TCP port (1–65535).' }
  }
  for (const arg of remoteCommand) {
    if (arg.includes('\0')) {
      return { ok: false, reason: 'Remote SSH command arguments cannot contain NUL bytes.' }
    }
  }

  const boundedTimeout = Math.max(1, Math.min(60, Math.floor(connectTimeoutSec)))
  return {
    ok: true,
    argv: Object.freeze([
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `ConnectTimeout=${boundedTimeout}`,
      '-p',
      String(host.port),
      `${host.user}@${host.hostname}`,
      '--',
      ...remoteCommand,
    ]),
  }
}

/**
 * End-to-end SSH workspace transport.
 * Enforces strict host-key checking, worktree identity verification, capability negotiation,
 * and effect-authority separation, and NEVER falls back to local workspace execution.
 */
export function createSshWorkspaceTransport(options: SshTransportOptions = {}) {
  const sshBinary = options.sshBinary ?? 'ssh'
  const sshPrefixArgs = options.sshPrefixArgs ?? []
  const connectTimeoutSec = options.connectTimeoutSec ?? DEFAULT_CONNECT_TIMEOUT_SEC
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  const exec = options.exec ?? defaultExec

  const probeRemoteWorkspace = async (
    session: RemoteWorkspaceSession,
  ): Promise<RemoteReconnectDecision> => {
    const built = buildSshArgv(
      session.host,
      ['openbuff-workspace-probe', '--root', session.scope.remoteRoot],
      connectTimeoutSec,
    )
    if (!built.ok) {
      return {
        ok: false,
        code: 'HOST_UNREACHABLE',
        reason: built.reason,
        fallbackToLocal: false,
      }
    }

    const res = await exec(sshBinary, [...sshPrefixArgs, ...built.argv], {
      timeoutMs: commandTimeoutMs,
      maxBufferBytes,
    })

    if (res.exitCode !== 0) {
      return resolveRemoteReconnect(session, { reachable: false })
    }

    try {
      const parsed = JSON.parse(res.stdout.trim()) as Partial<RemoteReconnectProbe>
      return resolveRemoteReconnect(session, {
        reachable: true,
        observedHostKeyFingerprint: parsed.observedHostKeyFingerprint,
        observedHostId: parsed.observedHostId,
        observedWorktreeIdentity: parsed.observedWorktreeIdentity,
        observedProtocolVersion: parsed.observedProtocolVersion,
        observedCapabilities: parsed.observedCapabilities,
      })
    } catch {
      return {
        ok: false,
        code: 'UNSUPPORTED_PROTOCOL',
        reason: 'Remote SSH probe returned invalid JSON; refusing connection without local fallback.',
        fallbackToLocal: false,
      }
    }
  }

  const executeRemoteAction = async (
    session: RemoteWorkspaceSession,
    action: RemoteWorkspaceAction,
    args: readonly string[] = [],
  ): Promise<SshActionResult> => {
    const auth = authorizeRemoteAction(session, action)
    if (!auth.ok) {
      return {
        ok: false,
        code: auth.code,
        reason: auth.reason,
        fallbackToLocal: false,
      }
    }

    const built = buildSshArgv(
      session.host,
      ['openbuff-workspace-exec', '--root', session.scope.remoteRoot, '--action', action, ...args],
      connectTimeoutSec,
    )
    if (!built.ok) {
      return {
        ok: false,
        code: 'INVALID_HOST',
        reason: built.reason,
        fallbackToLocal: false,
      }
    }

    const res = await exec(sshBinary, [...sshPrefixArgs, ...built.argv], {
      timeoutMs: commandTimeoutMs,
      maxBufferBytes,
    })

    if (res.exitCode !== 0) {
      return {
        ok: false,
        code: 'SSH_EXEC_FAILED',
        reason: res.stderr.trim() || `Remote SSH action ${action} exited with code ${res.exitCode}.`,
        fallbackToLocal: false,
      }
    }

    return {
      ok: true,
      stdout: res.stdout,
      stderr: res.stderr,
      fallbackToLocal: false,
    }
  }

  return { probeRemoteWorkspace, executeRemoteAction }
}
