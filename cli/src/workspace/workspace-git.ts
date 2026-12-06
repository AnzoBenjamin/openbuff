import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { createLocalWorkspaceFiles } from './workspace-files'
import { getCliEnv } from '../utils/env'

export interface WorkspaceChangeEntry {
  id: string
  path: string
  previousPath?: string
  group: 'staged' | 'unstaged' | 'untracked' | 'conflict'
  status: string
}
export interface WorkspaceChangesSnapshot {
  entries: WorkspaceChangeEntry[]
  notice?: string
  observedAt: number
}
export interface WorkspaceDiffSnapshot {
  text: string
  truncated: boolean
  notice?: string
}
export interface WorkspaceGitPort {
  status(signal?: AbortSignal): Promise<WorkspaceChangesSnapshot>
  diff(entry: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceDiffSnapshot>
}

const MAX_ENTRIES = 1000
const STATUS_BYTES = 4 * 1024 * 1024
const DIFF_BYTES = 128 * 1024
const TIMEOUT_MS = 5000
const safePath = (path: string) => path.length > 0 && !path.includes('\0') &&
  !isAbsolute(path) && !path.split('/').some(part => part === '..' || part === '.' || part === '') &&
  !path.includes('\ufffd')

// A private CLI observation, like utils/git.ts. SDK bootstrap authority permits
// only identity queries, not status/diff; do not fabricate an agent action or
// import the SDK's dist bundle to run these non-effectful local observations.
async function runGitRaw(root: string, args: string[], cap: number, signal?: AbortSignal, noMatchIsEmpty = false) {
  if (signal?.aborted) throw new Error('Git observation cancelled.')
  const env: NodeJS.ProcessEnv = { ...getCliEnv() }
  // Do not let inherited repository/config overrides redirect this observation.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key]
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_LITERAL_PATHSPECS: '1',
  })
  return await new Promise<{ text: string; truncated: boolean }>((resolveResult, reject) => {
    execFile('git', [
      '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null', ...args,
    ], {
      cwd: root, env, encoding: 'buffer', shell: false, signal,
      timeout: TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: cap,
    }, (error, stdout) => {
      if (signal?.aborted) return reject(new Error('Git observation cancelled.'))
      if (noMatchIsEmpty && error && 'code' in error && error.code === 1)
        return resolveResult({ text: '', truncated: false })
      const overflow = error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      if (error && !overflow) return reject(new Error(
        'killed' in error && error.killed ? 'Git observation timed out.' : 'Git observation failed or Git is unavailable.',
      ))
      const bytes = Buffer.from(stdout)
      resolveResult({ text: bytes.subarray(0, cap).toString('utf8'), truncated: !!overflow || bytes.length > cap })
    })
  })
}

// Status and worktree diff can invoke clean/process filters even without
// textconv. Override configured drivers for each observation, including user
// and included configuration; never launch those commands from navigation.
async function runGit(root: string, args: string[], cap: number, signal?: AbortSignal) {
  const overrides: string[] = []
  if (args[0] === 'status' || args[0] === 'diff') {
    const config = await runGitRaw(root, [
      'config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$',
    ], 64 * 1024, signal, true)
    if (config.truncated) throw new Error('Git filter configuration exceeded the observation limit.')
    const drivers = new Set<string>()
    for (const key of config.text.split('\0').filter(Boolean)) {
      const match = /^filter\.([\s\S]+)\.(?:clean|process|required)$/i.exec(key)
      if (!match) throw new Error('Git filter configuration is unavailable.')
      drivers.add(match[1]!)
    }
    for (const driver of drivers) overrides.push(
      '-c', `filter.${driver}.clean=`, '-c', `filter.${driver}.process=`, '-c', `filter.${driver}.required=false`,
    )
  }
  return runGitRaw(root, [...overrides, ...args], cap, signal)
}

function parseStatus(text: string) {
  if (text && !text.endsWith('\0')) throw new Error('Incomplete Git status; changes are unavailable.')
  const records = text ? text.slice(0, -1).split('\0') : []
  const entries: WorkspaceChangeEntry[] = []
  const submodules = new Set<string>()
  const add = (path: string, group: WorkspaceChangeEntry['group'], status: string, previousPath?: string) => {
    if (!safePath(path) || (previousPath !== undefined && !safePath(previousPath)))
      throw new Error('Git returned an unsupported or outside-project pathname.')
    entries.push({ id: JSON.stringify([group, path, previousPath ?? null, status]), path, group, status,
      ...(previousPath !== undefined ? { previousPath } : {}),
    })
  }
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    if (record.startsWith('? ')) { add(record.slice(2), 'untracked', '?'); continue }
    const columns = record[0] === '1' ? 8 : record[0] === '2' ? 9 : record[0] === 'u' ? 10 : 0
    if (!columns) throw new Error('Unrecognized Git status; changes are unavailable.')
    const fields = record.split(' ', columns)
    if (fields.length !== columns) throw new Error('Incomplete Git status metadata.')
    const path = record.slice(fields.join(' ').length + 1)
    if (fields[2]?.startsWith('S')) submodules.add(path)
    const xy = fields[1]!
    if (!/^[.MADRCUT]{2}$/.test(xy)) throw new Error('Invalid Git change status.')
    const previousPath = record[0] === '2' ? records[++i] : undefined
    if (record[0] === '2' && (!previousPath || !/^[RC]\d+$/.test(fields[8]!)))
      throw new Error('Incomplete Git rename status.')
    if (record[0] === 'u') add(path, 'conflict', xy)
    else {
      if (xy[0] !== '.') add(path, 'staged', xy[0]!, previousPath)
      if (xy[1] !== '.') add(path, 'unstaged', xy[1]!)
    }
  }
  return { entries, submodules }
}

// Git opens live worktree files itself. Check ancestors and single-link regular
// files before and after that read; this detects replacements but cannot make
// Git's own open atomic with these checks. Symlink leaves are metadata in Git.
async function validateLivePath(root: string, path: string) {
  const parts = path.split('/')
  for (let i = 0; i < parts.length; i++) {
    const absolute = resolve(root, ...parts.slice(0, i + 1))
    let info
    try { info = await lstat(absolute, { bigint: true }) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return // Deletion.
      throw error
    }
    const leaf = i === parts.length - 1
    if (!leaf && (!info.isDirectory() || await realpath(absolute) !== absolute))
      throw new Error('Symlink traversal is refused in Git previews.')
    if (leaf && !info.isSymbolicLink() && (!info.isFile() || info.nlink !== 1n))
      throw new Error('Git previews require regular single-link files; submodule previews are unsupported.')
  }
}

/** Local checkout only. Nested project roots are explicitly refused. */
export function createLocalWorkspaceGit(root: string): WorkspaceGitPort {
  const requestedRoot = resolve(root)
  let checkout: { root: string; dev: bigint; ino: bigint } | undefined
  const verifyCheckout = async (canonical: string) => {
    if (await realpath(requestedRoot) !== canonical) throw new Error('Git checkout changed during observation.')
    const current = await lstat(canonical, { bigint: true })
    if (!current.isDirectory() || (checkout && (checkout.root !== canonical || checkout.dev !== current.dev || checkout.ino !== current.ino)))
      throw new Error('Git checkout changed during observation.')
    checkout ??= { root: canonical, dev: current.dev, ino: current.ino }
  }
  const scope = async (signal?: AbortSignal) => {
    if (signal?.aborted) throw new Error('Git observation cancelled.')
    const canonical = await realpath(requestedRoot)
    await verifyCheckout(canonical)
    const result = await runGit(canonical, ['rev-parse', '--show-toplevel'], 16_384, signal)
    if (result.truncated) throw new Error('Git repository scope is unavailable.')
    // Strip only Git's terminating newline: directory names may contain whitespace.
    const top = result.text.replace(/\r?\n$/, '')
    if (await realpath(top) !== canonical)
      throw new Error('Git Changes requires the repository root; nested project scope is unsupported.')
    return canonical
  }
  const observe = async (signal?: AbortSignal) => {
    const cwd = await scope(signal)
    const output = await runGit(cwd, [
      'status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none',
    ], STATUS_BYTES, signal)
    if (output.truncated) throw new Error('Git status exceeded the output limit; changes are unavailable.')
    await verifyCheckout(cwd)
    return { cwd, ...parseStatus(output.text) }
  }
  const failure = (error: unknown) => error instanceof Error ? error.message : 'Git observation unavailable.'
  return {
    async status(signal) {
      try {
        const { entries, submodules } = await observe(signal)
        const notice = [
          entries.length > MAX_ENTRIES ? `Showing ${MAX_ENTRIES} of ${entries.length} changes.` : '',
          submodules.size ? 'Submodule changes are listed; submodule diff previews are unsupported.' : '',
        ].filter(Boolean).join(' ')
        return { entries: entries.slice(0, MAX_ENTRIES), observedAt: Date.now(),
          ...(notice ? { notice } : {}),
        }
      } catch (error) { return { entries: [], observedAt: Date.now(), notice: failure(error) } }
    },
    async diff(entry, signal) {
      try {
        // Capture caller data before any await and use only re-observed membership.
        const candidate = { ...entry }
        if (!safePath(candidate.path) || (candidate.previousPath !== undefined && !safePath(candidate.previousPath)))
          throw new Error('Outside-project or invalid change path.')
        for (const path of [candidate.path, candidate.previousPath].filter((path): path is string => path !== undefined)) {
          if (isMandatorySensitiveReadPath(path) || isMandatorySensitiveReadPath(resolve(requestedRoot, path)))
            throw new Error('Sensitive file reads are refused in Git previews.')
        }
        const { cwd, entries, submodules } = await observe(signal)
        const current = entries.find(row => row.id === candidate.id && row.path === candidate.path &&
          row.previousPath === candidate.previousPath && row.group === candidate.group && row.status === candidate.status)
        if (!current) throw new Error('Change is stale or is not a current workspace change.')
        for (const path of [current.path, current.previousPath].filter((path): path is string => path !== undefined)) {
          if (isMandatorySensitiveReadPath(resolve(cwd, path)))
            throw new Error('Sensitive file reads are refused in Git previews.')
        }
        if (submodules.has(current.path)) throw new Error('Submodule diff previews are unsupported.')
        if (current.group === 'untracked') {
          const preview = await createLocalWorkspaceFiles(cwd).readFile(current.path, signal)
          if (preview.kind === 'binary')
            return { text: '', truncated: false, notice: 'Binary untracked file; preview unavailable.' }
          const bytes = Buffer.from(preview.text)
          const truncated = preview.truncated || bytes.length > DIFF_BYTES
          const text = new TextDecoder().decode(bytes.subarray(0, DIFF_BYTES), { stream: truncated })
          return { text, truncated,
            notice: truncated ? 'Untracked file preview truncated at 128 KiB.' : 'Untracked file preview.',
          }
        }
        if (current.group !== 'staged') await validateLivePath(cwd, current.path)
        const output = await runGit(cwd, [
          'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--ignore-submodules=all',
          ...(current.group === 'staged' ? ['--cached'] : []), '--',
          current.path, ...(current.previousPath ? [current.previousPath] : []),
        ], DIFF_BYTES, signal)
        if (current.group !== 'staged') await validateLivePath(cwd, current.path)
        await verifyCheckout(cwd)
        return { text: output.text, truncated: output.truncated,
          ...(output.truncated ? { notice: 'Diff truncated at 128 KiB.' } : {}),
        }
      } catch (error) { return { text: '', truncated: false, notice: failure(error) } }
    },
  }
}
