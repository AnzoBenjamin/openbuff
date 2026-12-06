import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import { createConfiguredDirectHostExecution } from '@openbuff/sdk'

import { checkCommitSignal, gitCommitError } from './workspace-git-commit-repository'

import type { CommitGitCommand } from './workspace-git-commit-repository'
import type { ChildProcess } from 'node:child_process'

export type ConfigureCommitHost = typeof createConfiguredDirectHostExecution

/** The SDK admits argv/env/actor before launch; this small local adapter owns the
 * pipe protocol and joins the only child before releasing either repository lock. */
export async function openCommitHost(root: string, signal: AbortSignal, verify: () => Promise<void>,
  configure: ConfigureCommitHost = createConfiguredDirectHostExecution) {
  const setup = await configure({ cwd: root, projectRoot: root, mode: 'user', signal,
    inheritEnv: false, limit: { kind: 'finite', durationMs: 20_000 } })
  if (!setup.ok) throw new Error(setup.cause)
  const { executionContext, close } = setup.value
  return {
    close,
    async launch(command: CommitGitCommand, label: string, stillOwned: () => void) {
      checkCommitSignal(signal)
      const ctx = executionContext
      const prepared = ctx.execution.prepareTarget({ target: {
        executable: command.executable, argv: command.argv, cwd: command.cwd, environmentOverlay: command.env,
        projectRoot: ctx.projectRoot, allowedPaths: ctx.allowedPaths, profile: ctx.profile, mode: ctx.mode,
        processType: 'SYNC', family: 'sync-shell', branchId: `workspace.staged-commit.${label}`,
        adapterOptions: { runtime: 'node', stdio: 'pipe-pipe-pipe', shell: false, detached: false, windowsHide: true },
      } })
      if (!prepared.ok) throw new Error(prepared.cause)
      if (prepared.value.facts().profile?.selected?.backend !== 'portable-ts')
        throw new Error('The configured execution backend cannot run the staged commit transaction.')
      const decision = await prepared.value.admit(signal)
      if (!decision.ok) throw new Error(decision.cause)
      await verify()
      checkCommitSignal(signal)
      stillOwned()
      const launched = prepared.value.dispatchNow(decision.value.permit, (input, observer) => {
        const run = ctx.spawn ?? spawn
        const child = run(input.executable, [...input.argv], { cwd: input.cwd, env: input.env,
          stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: false, windowsHide: true })
        const owned = controlChild(child, signal, input.resourceSignal, input.resourceRemainingMs, () => { observer.cleanupCommitted() })
        child.once('spawn', () => {
          if (child.pid && !observer.spawnObserved({ source: 'node-spawn-event', pid: child.pid }).ok) owned.stop()
        })
        child.once('error', (error: NodeJS.ErrnoException) => {
          observer.failure({ source: 'node-error-event', errorCode: error.code, cause: error.message })
        })
        return owned
      })
      if (!launched.ok) throw new Error(launched.cause)
      return launched.value.handle
    },
  }
}

type ChildResult = { code: number | null; output: string; failure?: string; stderr: string }

const PREPARED = 'start: ok\nprepare: ok\n'
const COMMITTED = `${PREPARED}commit: ok\n`
const protocolText = (output: string) => output.replace(/\r\n/g, '\n')
export const commitAcknowledged = (result: ChildResult) => result.code === 0 && protocolText(result.output) === COMMITTED

const IO_LIMIT = 8192
function controlChild(child: ChildProcess, signal: AbortSignal, resourceSignal: AbortSignal, remaining: number | null,
  cleanupCommitted: () => void) {
  const decoder = new StringDecoder('utf8')
  let output = '', stderr = '', failure: string | undefined, exited = false, stopping = false
  let escalation: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  let commitSent = false
  const limit = setTimeout(() => { failure ??= 'Git commit plumbing timed out.'; stop() }, Math.min(10_000, remaining ?? 10_000))
  const notify = () => { const next = wake; wake = undefined; next?.() }
  function stop() {
    if (stopping || exited) return
    stopping = true
    cleanupCommitted()
    child.stdin?.end() // An uncommitted update-ref transaction aborts on EOF.
    escalation = setTimeout(() => {
      if (exited) return
      child.kill('SIGTERM')
      escalation = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, 500)
    }, 250)
    notify()
  }
  const abort = () => {
    failure ??= 'Staged commit cancelled or superseded.'
    // Once the commit command is in the pipe, let Git report the outcome.
    // The independent process timer still bounds a stuck Git.
    if (!commitSent) stop()
  }
  signal.addEventListener('abort', abort)
  resourceSignal.addEventListener('abort', abort)
  child.stdout?.on('data', (chunk: Buffer) => {
    if (output.length + chunk.length > IO_LIMIT) { failure ??= 'Git commit output exceeded the limit.'; stop() }
    else output += decoder.write(chunk)
    notify()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length + chunk.length > IO_LIMIT) { failure ??= 'Git commit error output exceeded the limit.'; stop() }
    else stderr += chunk.toString('utf8')
  })
  child.stdin?.on('error', () => { failure ??= 'The Git commit pipe closed unexpectedly.'; notify() })
  child.once('error', () => { failure ??= 'Could not start Git commit plumbing.'; stop() })
  const done = new Promise<ChildResult>(resolve => {
    child.once('close', code => {
      exited = true
      clearTimeout(limit)
      clearTimeout(escalation)
      signal.removeEventListener('abort', abort)
      resourceSignal.removeEventListener('abort', abort)
      output += decoder.end()
      notify()
      resolve({ code, output, failure, stderr })
    })
  })
  if (signal.aborted || resourceSignal.aborted) abort()
  return {
    stop, done,
    async prepare(oid: string, old: string) {
      if (stopping || !child.stdin) throw new Error(failure ?? 'Git ref transaction is unavailable.')
      child.stdin.write(`start\nupdate HEAD ${oid} ${old}\nprepare\n`)
      while (!exited && !failure && protocolText(output) !== PREPARED) {
        // Git control replies may use CRLF. A trailing CR can be a partial
        // line terminator, but never a complete acknowledgement by itself.
        const text = protocolText(output)
        const prefix = text.endsWith('\r') ? `${text.slice(0, -1)}\n` : text
        if (!PREPARED.startsWith(prefix)) throw new Error('Unexpected Git ref transaction response.')
        await new Promise<void>(resolve => { wake = resolve })
      }
      if (protocolText(output) !== PREPARED || exited || failure) {
        if (exited && stderr.includes('cannot lock ref')) throw new Error('Git HEAD or branch is locked or changed; refresh before committing.')
        throw new Error(failure ?? 'Git could not lock the previewed HEAD and branch; refresh before committing.')
      }
    },
    async finish() { child.stdin?.end(); return done },
    commit(markDispatched: () => void) {
      checkCommitSignal(signal)
      checkCommitSignal(resourceSignal)
      if (exited || stopping || failure || !child.stdin?.writable) throw new Error(failure ?? 'Git ref transaction ended before commit.')
      commitSent = true
      markDispatched()
      child.stdin.end('commit\n')
      return done
    },
  }
}

export type CommitHost = Awaited<ReturnType<typeof openCommitHost>>
export function commitCommandOutput(result: ChildResult, label: string) {
  if (result.failure) throw new Error(result.failure)
  if (result.code !== 0) throw new Error(`Git could not ${label}. Verify the repository and Git author/committer identity.`)
  return result.output
}

export async function closeCommitHost(host: CommitHost, note: (value: string) => void) {
  try {
    const result = await host.close()
    if (result.some(item => item.status !== 'complete' || !item.satisfiesSelectedTier))
      note('Git execution cleanup was not fully confirmed.')
  } catch (error) { note(`Git execution cleanup failed: ${gitCommitError(error)}`) }
}
