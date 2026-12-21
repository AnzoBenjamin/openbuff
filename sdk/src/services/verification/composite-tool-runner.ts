import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'

import { runToolchainNode, type ToolchainExecutionContext } from '../toolchain-execution'
import type { CompositeAdapterContext, CompositeToolCall } from './composite-executor'

const MAX_EXECUTABLE_BYTES = 256 * 1024 * 1024
const hostRunners = new WeakSet<CompositeAdapterContext['runTool']>()

/** Host process launch is not proof that a particular artifact was used. */
export const isCompositeHostRunner = (runTool?: CompositeAdapterContext['runTool']): boolean =>
  runTool !== undefined && hostRunners.has(runTool)

/** Resolve and hash the current executable on each launch, outside project metadata. */
export function verifyCompositeExecutable(executable: string): { resolved: string; sha256: string; version?: string } {
  if (!path.isAbsolute(executable) || /[\u0000-\u001f\u007f]/.test(executable)) throw new Error('Composite tool executable must be an absolute path.')
  const resolved = fs.realpathSync(executable)
  const stat = fs.statSync(resolved)
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_EXECUTABLE_BYTES || (stat.mode & 0o111) === 0) {
    throw new Error('Composite tool executable is not a bounded, runnable regular file.')
  }
  return {
    resolved,
    sha256: createHash('sha256').update(fs.readFileSync(resolved)).digest('hex'),
  }
}

/** Injected host capability. Search paths and manifest commands are not accepted. */
export function createCompositeToolRunner(context: ToolchainExecutionContext): CompositeAdapterContext['runTool'] {
  const runTool = async (call: CompositeToolCall) => {
    const maxOutputBytes = call.maxOutputBytes ?? 64 * 1024
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) throw new Error('Composite output bounds must be positive integers.')
    const identity = verifyCompositeExecutable(call.executable)
    const run = await runToolchainNode({
      context: call.signal && context.signal ? { ...context, signal: AbortSignal.any([call.signal, context.signal]) }
        : call.signal ? { ...context, signal: call.signal } : context,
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
