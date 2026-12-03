import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createNodeProcessScope } from '@codebuff/common/util/node-process-scope'

export type WorktreeValidationContract = readonly [executable: string, ...args: string[]]

export function parseWorktreeValidationContract(input: string | undefined): WorktreeValidationContract | undefined {
  if (!input || input.length > 16_384) return
  try {
    const args: unknown = JSON.parse(input)
    if (Array.isArray(args) && args.length > 0 && args.length <= 64 &&
        args.every(arg => typeof arg === 'string' && !arg.includes('\0')) && isAbsolute(args[0])) {
      return Object.freeze([...args]) as WorktreeValidationContract
    }
  } catch { /* An invalid host setting leaves validation unavailable. */ }
  return undefined
}

export async function validateWorktreeLane(cwd: string, command: WorktreeValidationContract) {
  const [requested, ...args] = command
  const executable = await realpath(requested)
  const info = await stat(executable, { bigint: true })
  if (!info.isFile() || info.size > 64n * 1024n * 1024n || (info.mode & 0o111n) === 0n) {
    throw new Error('The captured validation executable is unavailable.')
  }
  const handle = await open(executable, 'r')
  const hash = createHash('sha256')
  try {
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes)
  } finally { await handle.close() }
  const env = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', PWD: cwd }
  const contractDigest = createHash('sha256').update(JSON.stringify({
    version: 1, executable, executableDigest: hash.digest('hex'), args,
    environment: { PATH: env.PATH, LANG: env.LANG, LC_ALL: env.LC_ALL },
  })).digest('hex')
  const signal = AbortSignal.timeout(60_000)
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const scope = createNodeProcessScope(child, { detached: true })
  const stdoutHash = createHash('sha256')
  const stderrHash = createHash('sha256')
  child.stdout.on('data', bytes => stdoutHash.update(bytes))
  child.stderr.on('data', bytes => stderrHash.update(bytes))
  let stop: ReturnType<typeof scope.requestStop> | undefined
  let done = false
  let complete = false
  const terminate = () => { stop ??= scope.requestStop('deadline') }
  signal.addEventListener('abort', terminate, { once: true })
  try {
    const exit = await new Promise<number | null>((resolve) => {
      child.once('error', () => resolve(null))
      child.once('close', (code) => { done = true; resolve(code) })
      signal.addEventListener('abort', () => resolve(null), { once: true })
    })
    const cleanup = await (stop ?? scope.requestStop('owner-cancel'))
    complete = cleanup.status === 'complete' && cleanup.satisfiesSelectedTier
    const after = await stat(executable, { bigint: true })
    const unchanged = after.dev === info.dev && after.ino === info.ino &&
      after.ctimeNs === info.ctimeNs && after.size === info.size
    return {
      contractDigest, exitCode: exit,
      stdoutDigest: stdoutHash.digest('hex'), stderrDigest: stderrHash.digest('hex'),
      cleanupConfirmed: complete,
      passed: unchanged && done && complete && exit === 0 && !signal.aborted,
    }
  } finally {
    signal.removeEventListener('abort', terminate)
    if (!complete) await (stop ?? scope.requestStop('owner-cancel')).catch(() => {})
  }
}
