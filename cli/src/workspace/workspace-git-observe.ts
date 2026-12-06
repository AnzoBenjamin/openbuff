import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { devNull } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { validateWindowsWorkspaceRelative } from './workspace-files-windows'
import { getCliEnv } from '../utils/env'

export const MAX_ENTRIES = 1000
export const METADATA_BYTES = 4 * 1024 * 1024
export const PREVIEW_BYTES = 128 * 1024
const CONFIG_BYTES = 64 * 1024
const TIMEOUT_MS = 5000
const OPERATION_TIMEOUT_MS = 10_000
const nullConfig = process.platform === 'win32' ? 'NUL' : devNull
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
export const oidPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
export const digest = (value: string | Uint8Array) => `sha256:${createHash('sha256').update(value).digest('hex')}`
export const fail = (error: unknown) => error instanceof Error ? error.message : 'Git observation unavailable.'
const abortError = (signal: AbortSignal) => new Error(signal.reason?.name === 'TimeoutError' ?
  'Git observation timed out.' : 'Git observation cancelled.')
export const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortError(signal)
}
export function gitDeadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(OPERATION_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}
export const stale = () => new Error('Change is stale or is not a current workspace change; refresh Changes.')

export function decodeGit(bytes: Uint8Array): string | undefined {
  try { return utf8.decode(bytes) } catch { return undefined }
}

export function nulRecords(bytes: Buffer, label: string): Buffer[] {
  const records: Buffer[] = []
  let start = 0
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    records.push(bytes.subarray(start, end))
    start = end + 1
  }
  if (start !== bytes.length) throw new Error(`Incomplete Git ${label}; observation unavailable.`)
  return records
}

export function safeGitPath(path: string): boolean {
  if (!path || path.length > 32760 || path.includes('\0') || isAbsolute(path) ||
      Buffer.from(path).toString('utf8') !== path) return false
  const parts = path.split('/')
  if (parts.length > 256 || parts.some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) return false
  if (process.platform === 'win32') {
    try { validateWindowsWorkspaceRelative(path) } catch { return false }
  }
  return true
}

export function requireGitPath(root: string, path: string): void {
  if (!safeGitPath(path)) throw new Error('Outside-project or invalid change path.')
  if (isMandatorySensitiveReadPath(path) || isMandatorySensitiveReadPath(resolve(root, path)))
    throw new Error('Sensitive file reads are refused in Git previews.')
}

export interface GitOutput { bytes: Buffer; truncated: boolean }

// A private CLI observation, like utils/git.ts; never fabricate an SDK agent action.
// Do not allow inherited Git configuration/paths or lazy partial-clone fetches.
export async function runGitRaw(root: string, args: readonly string[], cap: number, signal?: AbortSignal,
  absentCode?: number): Promise<GitOutput> {
  checkAbort(signal)
  const env: NodeJS.ProcessEnv = { ...getCliEnv() }
  for (const key of Object.keys(env)) if (/^git_/i.test(key)) delete env[key]
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullConfig,
    GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_PROTOCOL_FROM_USER: '0', LC_ALL: 'C',
  })
  return await new Promise((resolveResult, reject) => {
    execFile('git', [
      '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', `core.hooksPath=${nullConfig}`, '-c', 'core.untrackedCache=false',
      '-c', 'gc.auto=0', ...args,
    ], {
      cwd: root, env, encoding: 'buffer', shell: false, signal,
      timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: cap, windowsHide: true,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(abortError(signal))
      const code = error && 'code' in error ? error.code : undefined
      if (absentCode !== undefined && code === absentCode && !stdout.length && !stderr.length)
        return resolveResult({ bytes: Buffer.alloc(0), truncated: false })
      const overflow = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      if (error && (!overflow || stderr.length >= cap)) return reject(new Error(
        'killed' in error && error.killed && !overflow ? 'Git observation timed out.' : 'Git observation failed or Git is unavailable.',
      ))
      resolveResult({ bytes: stdout.subarray(0, cap), truncated: overflow || stdout.length > cap })
    })
  })
}

export function gitLine(result: GitOutput, label: string): string {
  const text = !result.truncated && decodeGit(result.bytes)
  if (!text || !text.endsWith('\n')) throw new Error(`Git ${label} is unavailable.`)
  return text.slice(0, -1).replace(/\r$/, '')
}

// Discover all effective local/worktree driver names, but do not admit arbitrary
// included files or platform-specific driver names into the subprocess argv.
// Run again after worktree commands so concurrent config changes invalidate observations.
async function readConfig(cwd: string, signal?: AbortSignal) {
  const result = await runGitRaw(cwd, ['config', '--null', '--list', '--no-includes'], CONFIG_BYTES, signal)
  if (result.truncated) throw new Error('Git configuration exceeded the observation limit.')
  const overrides: string[] = []
  const drivers = new Set<string>()
  for (const record of nulRecords(result.bytes, 'configuration')) {
    const newline = record.indexOf(10)
    const key = decodeGit(newline < 0 ? record : record.subarray(0, newline))
    if (!key || /[\x00-\x1f\x7f=]/.test(key)) throw new Error('Unsupported Git observation configuration.')
    if (/^include(?:if)?\./i.test(key)) throw new Error('Included Git configuration is not admitted for workspace observations.')
    if (/^filter\./i.test(key)) {
      const driver = /^filter\.([A-Za-z0-9._-]{1,100})\.(?:clean|process|required|smudge)$/i.exec(key)
      if (!driver) throw new Error('Unsupported Git filter configuration; observation refused.')
      drivers.add(driver[1]!)
    }
    if (/^(?:extensions\.partialclone|remote\..*\.promisor)$/i.test(key))
      throw new Error('Partial-clone Git configuration is not admitted for workspace observations.')
  }
  if (drivers.size > 32) throw new Error('Git filter configuration exceeded the observation limit.')
  for (const driver of drivers) overrides.push(
    '-c', `filter.${driver}.clean=`, '-c', `filter.${driver}.process=`, '-c', `filter.${driver}.required=false`,
  )
  return { overrides, revision: digest(result.bytes) }
}

const directoryKey = async (path: string) => {
  const s = await lstat(path, { bigint: true })
  if (!s.isDirectory()) throw new Error('Git checkout changed during observation.')
  return `${path}\0${s.dev}\0${s.ino}`
}

export interface GitCheckout {
  cwd: string
  gitDir: string
  identity: string
  configRevision: string
  run(args: readonly string[], cap: number, signal?: AbortSignal, absentCode?: number): Promise<GitOutput>
  verify(signal?: AbortSignal): Promise<void>
}

/** Local checkout only. Nested project roots are explicitly refused. */
export function createGitCheckout(root: string) {
  const requestedRoot = resolve(root)
  let initial: string | undefined
  return async (signal?: AbortSignal): Promise<GitCheckout> => {
    checkAbort(signal)
    const cwd = await realpath(requestedRoot)
    const rootKey = await directoryKey(cwd)
    // Resolve Git's reported root before pinning either worktree or metadata paths.
    const [top, dir, common] = await Promise.all([
      runGitRaw(cwd, ['rev-parse', '--show-toplevel'], 64 * 1024, signal),
      runGitRaw(cwd, ['rev-parse', '--absolute-git-dir'], 64 * 1024, signal),
      runGitRaw(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 64 * 1024, signal),
    ])
    if (await realpath(gitLine(top, 'repository scope')) !== cwd)
      throw new Error('Git Changes requires the repository root; nested project scope is unsupported.')
    const gitDir = await realpath(gitLine(dir, 'metadata directory'))
    const commonDir = await realpath(gitLine(common, 'common metadata directory'))
    const [dirKey, commonKey, config] = await Promise.all([
      directoryKey(gitDir), directoryKey(commonDir), readConfig(cwd, signal),
    ])
    const identity = digest(JSON.stringify([rootKey, dirKey, commonKey]))
    if (initial !== undefined && identity !== initial) throw new Error('Git checkout changed during observation.')
    initial ??= identity
    const verify = async (signal?: AbortSignal) => {
      checkAbort(signal)
      const [now, shared, actualRoot, actualDir, actualCommon] = await Promise.all([
        runGitRaw(cwd, ['rev-parse', '--absolute-git-dir'], 64 * 1024, signal),
        runGitRaw(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 64 * 1024, signal),
        directoryKey(await realpath(requestedRoot)), directoryKey(gitDir), directoryKey(commonDir),
      ])
      if (actualRoot !== rootKey || actualDir !== dirKey || actualCommon !== commonKey ||
          await realpath(gitLine(now, 'metadata directory')) !== gitDir ||
          await realpath(gitLine(shared, 'common metadata directory')) !== commonDir)
        throw new Error('Git checkout changed during observation.')
      if ((await readConfig(cwd, signal)).revision !== config.revision)
        throw new Error('Git configuration changed during observation; refresh Changes.')
    }
    return {
      cwd, gitDir, identity, configRevision: config.revision, verify,
      run: (args, cap, signal, absentCode) => runGitRaw(cwd, [
        `--git-dir=${gitDir}`, `--work-tree=${cwd}`, ...config.overrides, ...args,
      ], cap, signal, absentCode),
    }
  }
}

export const diffFlags = [
  '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/',
] as const
