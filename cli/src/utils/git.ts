import { existsSync } from 'fs'
import { basename, dirname, join } from 'path'
import { execSync, execFile } from 'child_process'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)

export function findGitRoot(params: { cwd: string }): string | null {
  const { cwd } = params

  let currentDir = cwd

  while (currentDir !== dirname(currentDir)) {
    if (existsSync(join(currentDir, '.git'))) {
      return currentDir
    }
    currentDir = dirname(currentDir)
  }

  return null
}

export interface GitCheckoutContext {
  worktree: string
  branch: string | null
  remoteRepo: string | null
}

const inlineGitLabel = (value: string) =>
  value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()

/** Show a repository identity, never an authenticated Git URL or full local path. */
export function formatGitRemoteRepository(remoteUrl: string): string | null {
  const url = inlineGitLabel(remoteUrl)
  if (!url || url.startsWith('ext::')) return null
  const cleanPath = (value: string) =>
    value
      .split(/[?#]/u, 1)[0]
      .replace(/^\/+|\/+$/gu, '')
      .replace(/\.git$/iu, '')
  if (/^\w[\w+-]*:\/\//u.test(url)) {
    try {
      const parsed = new URL(url)
      const repo = cleanPath(parsed.pathname)
      if (!repo) return null
      if (parsed.protocol === 'file:') return basename(repo) || null
      if (
        !['git:', 'http:', 'https:', 'ssh:'].includes(parsed.protocol) ||
        !parsed.host
      )
        return null
      return `${parsed.host}/${repo}`
    } catch {
      return null
    }
  }
  // Git's scp syntax (e.g. git@host:org/repo.git) is not a URL.
  const scp = /^(?:[^@/:\s]+@)?([A-Za-z0-9._-]+):([^:].*)$/u.exec(url)
  if (scp && !/^[A-Za-z]:[\\/]/u.test(url)) {
    const repo = cleanPath(scp[2])
    return repo ? `${scp[1]}/${repo}` : null
  }
  return basename(cleanPath(url)) || null
}

/** Read only local checkout/config state; nothing contacts the remote. */
export async function getGitCheckoutContextAsync(params: {
  cwd: string
  signal?: AbortSignal
}): Promise<GitCheckoutContext | null> {
  const { cwd, signal } = params
  const root = findGitRoot({ cwd })
  if (!root || signal?.aborted) return null
  const run = async (args: string[]): Promise<string> => {
    if (signal?.aborted) return ''
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd: root,
        encoding: 'utf-8',
        timeout: 2000,
        maxBuffer: 16_384,
        signal,
      })
      return stdout.trim()
    } catch {
      return ''
    }
  }
  const branch = await run(['symbolic-ref', '--quiet', '--short', 'HEAD'])
  const [head, upstream] = await Promise.all([
    branch ? '' : run(['rev-parse', '--short', 'HEAD']),
    branch ? run(['config', '--get', `branch.${branch}.remote`]) : '',
  ])
  if (!branch && !head) return null
  const remote = upstream && upstream !== '.' ? upstream : 'origin'
  let url = await run(['remote', 'get-url', '--', remote])
  if (!url && remote !== 'origin')
    url = await run(['remote', 'get-url', '--', 'origin'])
  if (signal?.aborted) return null
  return {
    worktree: inlineGitLabel(basename(root)),
    branch: branch
      ? inlineGitLabel(branch)
      : `Detached ${inlineGitLabel(head)}`,
    remoteRepo: formatGitRemoteRepository(url),
  }
}

export interface DiffStats {
  modified: number
  added: number
  deleted: number
}

/**
 * Parse `git status --short --porcelain` output into modified/added/deleted counts.
 * Untracked files (??) count as added. Renames (R) count as modified.
 */
export function parseDiffStatsPorcelain(output: string): DiffStats {
  const stats: DiffStats = { modified: 0, added: 0, deleted: 0 }
  for (const line of output.split('\n')) {
    if (!line.trim()) continue
    // Porcelain format: XY <path> where X = staged status, Y = working tree status
    const x = line[0]
    const y = line[1]
    const status = y === ' ' ? x : y // prefer working-tree status
    if (status === '?' || status === 'A') stats.added++
    else if (status === 'D') stats.deleted++
    else if (status !== ' ' && status !== '!') stats.modified++
  }

  return stats
}

/**
 * Synchronous diff-stats. Kept for non-UI callers; the TUI uses
 * getDiffStatsAsync to avoid blocking the render thread on a slow git call.
 * Returns null if not a git repo or git is unavailable.
 */
export function getDiffStats(params: { cwd: string }): DiffStats | null {
  const { cwd } = params
  const root = findGitRoot({ cwd })
  if (!root) return null

  let output: string
  try {
    output = execSync('git status --short --porcelain', {
      cwd: root,
      encoding: 'utf-8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  } catch {
    return null
  }

  return parseDiffStatsPorcelain(output)
}

/**
 * Async variant of getDiffStats that runs `git status` off the render thread
 * via execFile (no shell). Returns null if not a git repo, git is unavailable,
 * the call times out, or the request is aborted.
 */
export async function getDiffStatsAsync(params: {
  cwd: string
  signal?: AbortSignal
}): Promise<DiffStats | null> {
  const { cwd, signal } = params
  const root = findGitRoot({ cwd })
  if (!root) return null

  let output: string
  try {
    const result = await execFileAsync(
      'git',
      ['status', '--short', '--porcelain'],
      {
        cwd: root,
        encoding: 'utf-8',
        timeout: 5000,
        signal,
      },
    )
    output = result.stdout
  } catch {
    return null
  }

  return parseDiffStatsPorcelain(output)
}
