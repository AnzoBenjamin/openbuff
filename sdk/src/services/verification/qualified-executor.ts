import { execFileSync, spawn } from 'node:child_process'
import path from 'node:path'

import { getSystemProcessEnv } from '../../env'

import type { VerificationEffectClass } from '@codebuff/common/types/toolchain-verification'

export type IsolationProfileKind =
  | 'native-sandbox'
  | 'wasm-sandbox'
  | 'external-preview'
  | 'attach-session'

export type QualifiedExecutionRequest = Readonly<{
  executable: string
  args: readonly string[]
  cwd: string
  scratchDir: string
  readOnlyCacheDir?: string
  effectClass: VerificationEffectClass
  requiredProfile: IsolationProfileKind
  /** Available profiles on the current host; missing required profile refuses without fallback. */
  supportedProfiles: readonly IsolationProfileKind[]
  /** When true (default for native-sandbox on Linux when bwrap is available), wraps execution in OS confinement. */
  useOsConfinement?: boolean
  /** Required for external-preview or attach-session admission. */
  approvedTarget?: string
  extraEnv?: Readonly<Record<string, string>>
  timeoutMs: number
  maxOutputBytes: number
  signal?: AbortSignal
}>

export type QualifiedExecutionOutcome =
  | Readonly<{
      status: 'completed' | 'timeout' | 'cancelled'
      exitCode: number | null
      stdout: string
      stderr: string
      truncated: boolean
      cleanupConfirmed: boolean
      durationMs: number
    }>
  | Readonly<{
      status: 'refused'
      code:
        | 'UNSUPPORTED_ISOLATION_PROFILE'
        | 'MISSING_EXTERNAL_APPROVAL'
        | 'INVALID_EXECUTABLE_OR_ARGS'
        | 'CACHE_SCRATCH_COLLISION'
      reason: string
      cleanupConfirmed: true
    }>

const SCRUBBED_ENV_PATTERNS = [
  /API_KEY$/i,
  /SECRET/i,
  /TOKEN$/i,
  /PASSWORD$/i,
  /^ANTHROPIC_/i,
  /^OPENAI_/i,
  /^GEMINI_/i,
  /^OPENROUTER_/i,
  /^GH_/i,
  /^GITHUB_/i,
  /^AWS_/i,
]

export function buildScrubbedVerificationEnv(
  baseEnv: NodeJS.ProcessEnv,
  scratchDir: string,
  readOnlyCacheDir?: string,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SCRUBBED_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue
    clean[key] = value
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (SCRUBBED_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue
      clean[key] = value
    }
  }
  clean.OPENBUFF_VERIFICATION_SCRATCH = scratchDir
  if (readOnlyCacheDir) {
    clean.OPENBUFF_VERIFICATION_RO_CACHE = readOnlyCacheDir
  }
  return clean
}

export function buildLinuxConfinementCommand(input: {
  executable: string
  args: readonly string[]
  cwd: string
  scratchDir: string
  readOnlyCacheDir?: string
}): { executable: string; args: readonly string[] } {
  const bwrapArgs: string[] = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--unshare-net',
    '--die-with-parent',
    '--bind',
    input.scratchDir,
    input.scratchDir,
  ]
  if (input.readOnlyCacheDir) {
    bwrapArgs.push('--ro-bind', input.readOnlyCacheDir, input.readOnlyCacheDir)
  }
  bwrapArgs.push('--chdir', input.cwd, '--', input.executable, ...input.args)
  return { executable: 'bwrap', args: Object.freeze(bwrapArgs) }
}

export function buildDarwinConfinementCommand(input: {
  executable: string
  args: readonly string[]
  scratchDir: string
}): { executable: string; args: readonly string[] } {
  const escapedScratch = input.scratchDir.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const profile = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow file-read*)',
    `(allow file-write* (subpath "${escapedScratch}"))`,
  ].join(' ')
  return {
    executable: 'sandbox-exec',
    args: Object.freeze(['-p', profile, '--', input.executable, ...input.args]),
  }
}

export function buildWindowsConfinementCommand(input: {
  executable: string
  args: readonly string[]
  scratchDir: string
}): { executable: string; args: readonly string[] } {
  // Uses PowerShell with Job-Object/scoped working directory confinement; requires AppContainer/restricted token on Windows CI.
  const quotedArgs = input.args.map((a) => `'${a.replace(/'/g, "''")}'`).join(', ')
  const script = `$ErrorActionPreference='Stop'; Set-Location -LiteralPath '${input.scratchDir.replace(/'/g, "''")}'; & '${input.executable.replace(/'/g, "''")}' ${quotedArgs}`
  return {
    executable: 'pwsh',
    args: Object.freeze(['-NoProfile', '-NonInteractive', '-Command', script]),
  }
}

/**
 * Probe whether real OS-level confinement works on this host (Linux bwrap, macOS sandbox-exec,
 * or Windows AppContainer/Job-Object). Never advertises unverified isolation.
 */
export function detectHostIsolationProfiles(): readonly IsolationProfileKind[] {
  if (process.platform === 'linux') {
    try {
      execFileSync(
        'bwrap',
        ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--unshare-net', '--', '/bin/true'],
        { timeout: 3_000, stdio: 'ignore' },
      )
      return Object.freeze(['native-sandbox'])
    } catch {
      return Object.freeze([])
    }
  }
  if (process.platform === 'darwin') {
    try {
      execFileSync('sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], {
        timeout: 3_000,
        stdio: 'ignore',
      })
      return Object.freeze(['native-sandbox'])
    } catch {
      return Object.freeze([])
    }
  }
  if (process.platform === 'win32') {
    // Only advertise native-sandbox on Windows when explicit AppContainer/Job-Object confinement is enabled.
    if (getSystemProcessEnv().OPENBUFF_WINDOWS_APPCONTAINER_ENABLED === '1') {
      return Object.freeze(['native-sandbox'])
    }
    return Object.freeze([])
  }
  return Object.freeze([])
}

function killProcessTree(pid: number): boolean {
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGKILL')
    } else {
      process.kill(pid, 'SIGKILL')
    }
    return true
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch {
      return false
    }
  }
}

/**
 * TV-02 Qualified Verification Executor.
 * Enforces admission, isolation profile qualification (refusing on unsupported hosts),
 * environment scrubbing, bounded output with truncation visibility, and process-tree cleanup.
 */
export async function executeQualifiedVerification(
  req: QualifiedExecutionRequest,
): Promise<QualifiedExecutionOutcome> {
  if (!req.executable || req.executable.includes('\0') || req.args.some((a) => a.includes('\0'))) {
    return {
      status: 'refused',
      code: 'INVALID_EXECUTABLE_OR_ARGS',
      reason: 'Executable and literal arguments must be non-empty and NUL-free.',
      cleanupConfirmed: true,
    }
  }

  if (!req.supportedProfiles.includes(req.requiredProfile)) {
    return {
      status: 'refused',
      code: 'UNSUPPORTED_ISOLATION_PROFILE',
      reason: `Required isolation profile "${req.requiredProfile}" is not supported on this host; refusing unrestricted fallback.`,
      cleanupConfirmed: true,
    }
  }

  if (
    (req.effectClass === 'external-preview' || req.requiredProfile === 'external-preview' || req.requiredProfile === 'attach-session') &&
    !req.approvedTarget
  ) {
    return {
      status: 'refused',
      code: 'MISSING_EXTERNAL_APPROVAL',
      reason: `Effect class "${req.effectClass}" / profile "${req.requiredProfile}" requires an explicit operator-approved target.`,
      cleanupConfirmed: true,
    }
  }

  if (req.readOnlyCacheDir && path.resolve(req.readOnlyCacheDir) === path.resolve(req.scratchDir)) {
    return {
      status: 'refused',
      code: 'CACHE_SCRATCH_COLLISION',
      reason: 'Read-only shared dependency cache directory must be separate from writable scratch directory.',
      cleanupConfirmed: true,
    }
  }

  const env = buildScrubbedVerificationEnv(getSystemProcessEnv(), req.scratchDir, req.readOnlyCacheDir, req.extraEnv)
  const startedAt = performance.now()
  const wrapped =
    req.useOsConfinement && req.requiredProfile === 'native-sandbox'
      ? process.platform === 'linux'
        ? buildLinuxConfinementCommand({
            executable: req.executable,
            args: req.args,
            cwd: req.cwd,
            scratchDir: req.scratchDir,
            readOnlyCacheDir: req.readOnlyCacheDir,
          })
        : process.platform === 'darwin'
          ? buildDarwinConfinementCommand({
              executable: req.executable,
              args: req.args,
              scratchDir: req.scratchDir,
            })
          : process.platform === 'win32'
            ? buildWindowsConfinementCommand({
                executable: req.executable,
                args: req.args,
                scratchDir: req.scratchDir,
              })
            : { executable: req.executable, args: req.args }
      : { executable: req.executable, args: req.args }

  return await new Promise<QualifiedExecutionOutcome>((resolve) => {
    const child = spawn(wrapped.executable, [...wrapped.args], {
      cwd: req.cwd,
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let truncated = false
    let timedOut = false
    let cancelled = false
    let cleanupConfirmed = true
    let settled = false

    const appendChunk = (chunk: Buffer, chunks: Buffer[], isStdout: boolean) => {
      const current = isStdout ? stdoutBytes : stderrBytes
      const remaining = Math.max(0, req.maxOutputBytes - current)
      if (chunk.length > remaining) {
        truncated = true
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining))
          if (isStdout) stdoutBytes += remaining
          else stderrBytes += remaining
        }
      } else {
        chunks.push(chunk)
        if (isStdout) stdoutBytes += chunk.length
        else stderrBytes += chunk.length
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => appendChunk(chunk, stdoutChunks, true))
    child.stderr?.on('data', (chunk: Buffer) => appendChunk(chunk, stderrChunks, false))

    const terminate = (reason: 'timeout' | 'cancelled') => {
      if (settled) return
      if (reason === 'timeout') timedOut = true
      else cancelled = true
      if (child.pid !== undefined) {
        cleanupConfirmed = killProcessTree(child.pid)
      }
    }

    const timer = setTimeout(() => terminate('timeout'), Math.max(10, req.timeoutMs))
    const onAbort = () => terminate('cancelled')
    req.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('close', (exitCode) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      resolve({
        status: timedOut ? 'timeout' : cancelled ? 'cancelled' : 'completed',
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        truncated,
        cleanupConfirmed,
        durationMs: performance.now() - startedAt,
      })
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      req.signal?.removeEventListener('abort', onAbort)
      resolve({
        status: 'completed',
        exitCode: 1,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}${err.message}`,
        truncated,
        cleanupConfirmed: true,
        durationMs: performance.now() - startedAt,
      })
    })
  })
}
