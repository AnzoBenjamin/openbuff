import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'

import {
  runToolchainNode,
  type ToolchainExecutionContext,
} from '../toolchain-execution'
import { executeQualifiedVerification } from './qualified-executor'
import { executeQualifiedWasmVerification } from './qualified-wasm'
import type {
  CompositeAdapterContext,
  CompositeToolCall,
} from './composite-executor'
import type { QualifiedNativeExecutionHost } from './qualified-types'
import type { QualifiedWasmSelection } from './qualified-types'

const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024
const hostRunners = new WeakSet<CompositeAdapterContext['runTool']>()

export const isCompositeHostRunner = (runTool?: CompositeAdapterContext['runTool']): boolean =>
  runTool !== undefined && hostRunners.has(runTool)

/** Resolve and hash the current executable on each launch, outside project metadata. */
export function verifyCompositeExecutable(executable: string): {
  resolved: string
  sha256: string
  version?: string
} {
  if (!path.isAbsolute(executable) || /[\u0000-\u001f\u007f]/.test(executable))
    throw new Error('Composite tool executable must be an absolute path.')
  const resolved = fs.realpathSync(executable)
  const stat = fs.statSync(resolved)
  if (
    !stat.isFile() ||
    stat.size <= 0 ||
    stat.size > MAX_EXECUTABLE_BYTES ||
    (stat.mode & 0o111) === 0
  ) {
    throw new Error(
      'Composite tool executable is not a bounded, runnable regular file.',
    )
  }
  return {
    resolved,
    sha256: createHash('sha256')
      .update(fs.readFileSync(resolved))
      .digest('hex'),
  }
}

/** Explicit local host composition; a profile name alone never selects this path. */
export type QualifiedCompositeRunnerOptions = Readonly<{
  qualifiedHost: QualifiedNativeExecutionHost
  /** Canonical existing parent. Each execution allocates its own private root. */
  scratchDir: string
  supportedProfiles?: readonly ('native-sandbox' | 'wasm-sandbox')[]
  ambientEnvironment?: Readonly<Record<string, string | undefined>>
  readOnlyCacheDir?: string
}>

/** Portable default; OS-isolated calls require an actually registered host. */
export function createCompositeToolRunner(
  context: ToolchainExecutionContext,
  qualified?: QualifiedCompositeRunnerOptions,
): CompositeAdapterContext['runTool'] {
  const runTool: CompositeAdapterContext['runTool'] = async (call: CompositeToolCall) => {
    const maxOutputBytes = call.maxOutputBytes ?? 64 * 1024
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0)
      throw new Error('Composite output bounds must be positive integers.')
    if (call.requiredProfile === 'native-sandbox') {
      if (call.wasm)
        throw new Error('Native execution does not accept Wasm-only inputs.')
      if (!qualified)
        throw new Error(
          'Native composite execution requires a registered qualified host and private scratch parent.',
        )
      const identity = verifyCompositeExecutable(call.executable)
      const result = await executeQualifiedVerification({
        executable: identity.resolved,
        args: call.argv,
        cwd: call.cwd,
        inputRoot: call.inputRoot ?? call.cwd,
        includeFiles: call.includeFiles,
        scratchDir: qualified.scratchDir,
        host: qualified.qualifiedHost,
        effectClass: 'isolated-local',
        requiredProfile: 'native-sandbox',
        supportedProfiles: qualified.supportedProfiles ?? ['native-sandbox'],
        timeoutMs: call.timeoutMs,
        maxOutputBytes,
        toolchainIdentity: { executableDigest: identity.sha256 },
        ...(qualified.readOnlyCacheDir
          ? { readOnlyCacheDir: qualified.readOnlyCacheDir }
          : {}),
        ...(call.signal ? { signal: call.signal } : {}),
        ...(qualified.ambientEnvironment
          ? { ambientEnvironment: qualified.ambientEnvironment }
          : {}),
      })
      if (
        result.status !== 'completed' ||
        !result.eligibleForPropertyAnalysis
      ) {
        throw new Error(
          `Qualified native composite execution refused: ${JSON.stringify(result)}`,
        )
      }
      return {
        exitCode: result.exitCode ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
        executableSha256: result.identity.executableSha256,
      }
    }
    if (call.requiredProfile === 'wasm-sandbox') {
      if (!qualified)
        throw new Error(
          'Qualified Wasm composite execution requires a registered Wasm host and private scratch parent.',
        )
      if (!call.wasm)
        throw new Error(
          'Qualified Wasm composite execution requires its selected module and limits.',
        )
      const result = await executeQualifiedWasmVerification({
        cwd: call.cwd,
        inputRoot: call.inputRoot ?? call.cwd,
        includeFiles: call.includeFiles,
        scratchDir: qualified.scratchDir,
        host: qualified.qualifiedHost,
        effectClass: 'isolated-local',
        requiredProfile: 'wasm-sandbox',
        supportedProfiles: qualified.supportedProfiles ?? ['wasm-sandbox'],
        timeoutMs: call.timeoutMs,
        maxOutputBytes,
        ...(qualified.readOnlyCacheDir
          ? { readOnlyCacheDir: qualified.readOnlyCacheDir }
          : {}),
        ...(call.signal ? { signal: call.signal } : {}),
        ...(qualified.ambientEnvironment
          ? { ambientEnvironment: qualified.ambientEnvironment }
          : {}),
        wasm: call.wasm,
      })
      if (
        result.status !== 'completed' ||
        !result.eligibleForPropertyAnalysis
      ) {
        throw new Error(
          `Qualified Wasm composite execution refused: ${JSON.stringify(result)}`,
        )
      }
      return {
        exitCode: result.exitCode ?? -1,
        stdout: result.stdout,
        stderr: result.stderr,
        executableSha256: result.identity.executableSha256,
      }
    }
    if (call.requiredProfile !== undefined) {
      throw new Error(
        `Composite profile ${call.requiredProfile} has no registered qualified runner.`,
      )
    }
    const identity = verifyCompositeExecutable(call.executable)
    const run = await runToolchainNode({
      context: call.signal ? { ...context, signal: call.signal } : context,
      branchId: call.label,
      argv: [identity.resolved, ...call.argv],
      cwd: call.cwd,
      timeoutMs: call.timeoutMs,
      maxBufferBytes: maxOutputBytes,
      rejectTruncation: true,
    })
    return { ...run, executableSha256: identity.sha256 }
  }
  hostRunners.add(runTool)
  return runTool
}
