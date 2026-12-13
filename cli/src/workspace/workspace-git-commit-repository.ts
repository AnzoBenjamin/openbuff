import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdtemp, mkdir, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'

import { getGitCliEnvironment } from '../utils/env'
import { validateWindowsWorkspaceRelative } from './workspace-files-windows'
import { parseWorkspaceGitIndex } from './workspace-git-index-format'
import {
  fdPath, GIT_INDEX_LIMIT, gitNullDevice, holdGitDirectory, identity, readGitIndexFile,
  statOrMissing, verifyGitDirectory,
} from './workspace-git-index-io'
import { stagedValidation, type WorkspaceGitValidationEvidence } from './workspace-git-validation'
import { holdWindowsGitPath } from './workspace-git-windows'

import type { WorkspaceGitObjectFormat } from './workspace-git-index-format'
import type { GitHeldDirectory } from './workspace-git-index-io'

const MAX_PATCH = 512 * 1024
const MAX_PATHS = 1000
const MAX_ENTRIES = 20_000
const MAX_REVIEW_BLOB_BYTES = 4 * 1024 * 1024
const MAX_TOTAL_REVIEW_BLOB_BYTES = 16 * 1024 * 1024
const REF = /^refs\/heads\/[A-Za-z0-9._/-]+$/
const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const windows = process.platform === 'win32'
const checkoutPath = (path: string) => process.platform === 'darwin' ? path.normalize('NFD').toLowerCase() : path
const fromOutside = (root: string, path: string) => {
  const rel = relative(checkoutPath(root), checkoutPath(path))
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
}
export const gitPathArgument = (path: string) => windows ? path.replaceAll('\\', '/') : path
const gitLine = (output: string) => output.replace(/\r?\n$/, '')
export const gitCommitError = (error: unknown) => error instanceof Error ? error.message : 'Staged commit unavailable.'
export const checkCommitSignal = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new Error(signal.reason?.name === 'TimeoutError' ? 'Staged commit timed out.' : 'Staged commit cancelled or superseded.')
}
export function commitSignal(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(20_000)
  return signal ? AbortSignal.any([signal, deadline]) : deadline
}
const inaccessible = () => new Error('An ordinary local Git checkout with its own .git directory is required.')
const failPolicy = (reason: string) => new Error(`${reason} is unsupported for staged commit. Use your normal Git workflow.`)
const unsupportedMetadata = ['commondir', 'gitdir', 'worktrees', 'config.worktree', 'shallow', 'info/grafts',
  'objects/info/alternates', 'objects/info/http-alternates', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD',
  'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']

export interface CommitGitCommand {
  executable: string
  cwd: string
  env: Record<string, string | undefined>
  argv: string[]
}

export const safeGitOptions = (scratch: string) => [
  // An absolute missing path avoids interpreting a null-device name as a
  // hooks directory, particularly on Windows. Git's configured hooks are
  // independent of core.hooksPath: disable the entire transaction event too.
  '-c', `core.hooksPath=${gitPathArgument(join(scratch, 'disabled-hooks'))}`,
  '-c', 'hook.reference-transaction.enabled=false', '-c', 'core.fsmonitor=false',
  '-c', `core.attributesFile=${gitNullDevice}`, '-c', 'protocol.allow=never', '-c', 'gc.auto=0',
]

async function findGit(requested: string, root: string, hostPath: string | undefined) {
  for (const entry of (hostPath ?? (windows ? '' : '/usr/bin:/bin')).split(delimiter)) {
    const dir = windows ? entry.replace(/^"([^"]*)"$/, '$1') : entry
    if (windows ? !/^[a-z]:[\\/]/i.test(dir) : !isAbsolute(dir)) continue
    const candidate = join(dir, windows ? 'git.exe' : 'git')
    if (![requested, root].every(path => fromOutside(path, candidate))) continue
    try {
      const actual = await realpath(candidate)
      if (![requested, root].every(path => fromOutside(path, actual))) continue
      if (windows && !/^[a-z]:[\\/].*\.exe$/i.test(actual)) continue
      const s = await statOrMissing(actual)
      if (!s?.isFile()) continue
      if (!windows) await access(actual, constants.X_OK)
      const stamp = `${identity(s)}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}`
      return { actual, stamp }
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    }
  }
  throw new Error('No trusted Git executable was found outside the checkout.')
}

function gitEnvironment({ childEnv: { HOME, XDG_CONFIG_HOME, EMAIL, USER, LOGNAME, USERPROFILE, APPDATA,
  SystemRoot, WINDIR, TEMP, TMP }, hasCommitOverrides }: ReturnType<typeof getGitCliEnvironment>) {
  if (hasCommitOverrides) throw failPolicy('Inherited Git configuration, checkout or identity overrides')
  return {
    HOME, XDG_CONFIG_HOME, EMAIL, USER, LOGNAME,
    ...(windows ? { USERPROFILE, APPDATA, SystemRoot, WINDIR, TEMP, TMP } : {}),
    PATH: windows ? (SystemRoot ? join(SystemRoot, 'System32') : '') : '/usr/bin:/bin', LC_ALL: 'C',
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0', GIT_PROTOCOL_FROM_USER: '0', GIT_ATTR_NOSYSTEM: '1',
    GIT_TRACE2: '0', GIT_TRACE2_PERF: '0', GIT_TRACE2_EVENT: '0',
  }
}

async function observe(command: CommitGitCommand, signal?: AbortSignal, max = 128 * 1024, absent = false, input?: string): Promise<Buffer> {
  checkCommitSignal(signal)
  return new Promise((done, fail) => {
    const child = execFile(command.executable, command.argv, { cwd: command.cwd, env: command.env, signal,
      shell: false, windowsHide: true, encoding: 'buffer', timeout: 5000, maxBuffer: max, killSignal: 'SIGKILL',
    }, (error, output, stderr) => {
      try { checkCommitSignal(signal) } catch (error) { return fail(error) }
      if (!error || (absent && error.code === 1 && !output.length && !stderr.length)) return done(output)
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return fail(new Error('Complete staged Git review exceeds its byte limit; commit unavailable.'))
      fail(new Error(error.killed ? 'Git commit observation timed out.' : 'Git commit observation failed or the Git state is unsupported.'))
    })
    child.stdin?.on('error', () => { /* Git reports malformed or incomplete input via its exit status. */ })
    child.stdin?.end(input)
  })
}

export interface CommitCheckout {
  root: string
  git: GitHeldDirectory
  checkout: string
  workspaceIdentity: string
  objectsPath: string
  command(args: string[], overlay?: CommitGitCommand['env']): CommitGitCommand
  verifyDirectories(): Promise<void>
  verify(): Promise<void>
}

export async function withCommitCheckout<T>(requested: string, signal: AbortSignal, run: (checkout: CommitCheckout) => Promise<T>): Promise<T> {
  checkCommitSignal(signal)
  const environment = getGitCliEnvironment()
  const env = gitEnvironment(environment)
  // Windows checks the original spelling with native no-reparse directory
  // handles; canonicalizing it first could hide a junction or DOS alias.
  const rootDir = await holdGitDirectory(windows ? requested : await realpath(requested))
  try {
    const root = await realpath(fdPath(rootDir))
    const gitPath = join(fdPath(rootDir), '.git')
    if (!(await statOrMissing(gitPath))?.isDirectory()) throw inaccessible()
    const git = await holdGitDirectory(gitPath)
    try {
      const objectsPath = join(fdPath(git), 'objects')
      const objects = await holdGitDirectory(objectsPath)
      try {
        const [gitChild, objectsChild, executable, ...stats] = await Promise.all([
          realpath(gitPath), realpath(fdPath(objects)), findGit(requested, root, environment.childEnv.PATH),
          ...[rootDir, git, objects].map(dir => dir.stat({ bigint: true })),
        ])
        const verifyDirectories = async () => {
          const actualRoot = await realpath(requested)
          if (relative(root, actualRoot) !== '') throw inaccessible()
          await Promise.all([rootDir, git, objects].map(verifyGitDirectory))
        }
        const verify = async () => {
          await verifyDirectories()
          const s = await statOrMissing(executable.actual)
          if (!s?.isFile() || `${identity(s)}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}` !== executable.stamp ||
            await realpath(executable.actual) !== executable.actual)
            throw new Error('The trusted Git executable changed during the operation.')
          for (const name of unsupportedMetadata) {
            if (await statOrMissing(join(fdPath(git), name)))
              throw failPolicy(`Git state ${name}`)
          }
        }
        const command = (args: string[], overlay?: CommitGitCommand['env']): CommitGitCommand => ({
          executable: executable.actual, cwd: root, env: { ...env, ...overlay },
          argv: ['--no-pager', '--no-optional-locks', `--git-dir=${gitPathArgument(gitChild)}`,
            `--work-tree=${gitPathArgument(root)}`, ...args],
        })
        await verify()
        return await run({ root, git, objectsPath: gitPathArgument(objectsChild),
          // Match captureGateWorkspace's physical identity using the already held root.
          workspaceIdentity: sha256(JSON.stringify([root, String(stats[0]!.dev), String(stats[0]!.ino)])),
          checkout: sha256(JSON.stringify([root, stats.map(identity), executable.actual, executable.stamp])), command, verifyDirectories, verify })
      } finally { await objects.close() }
    } finally { await git.close() }
  } finally { await rootDir.close() }
}

function decode(bytes: Buffer, label: string) {
  try { return DECODER.decode(bytes) } catch { throw failPolicy(`Non-UTF-8 ${label}`) }
}

function* records(bytes: Buffer) {
  let start = 0
  for (let end = bytes.indexOf(0); end !== -1; end = bytes.indexOf(0, start)) {
    yield bytes.subarray(start, end)
    start = end + 1
  }
  if (start !== bytes.length) throw new Error('Incomplete Git review records.')
}

async function capturePolicy(checkout: CommitCheckout, signal?: AbortSignal) {
  const local = await readGitIndexFile(join(fdPath(checkout.git), 'config'), 128 * 1024)
  if (!local) throw inaccessible()
  const config = await observe(checkout.command(['config', '--null', '--list', '--no-includes']), signal)
  let hooksDisabled = false
  for (const record of records(config)) {
    const [key, ...valueParts] = decode(record, 'Git configuration').split(/\r?\n/)
    const value = valueParts.join('\n')
    const name = key!.toLowerCase()
    const enabled = !valueParts.length || !/^(?:|false|no|off|0)$/i.test(value)
    if (/^include(?:if)?\./.test(name)) throw failPolicy('Included Git configuration')
    if (name === 'core.hookspath') {
      if (!(windows ? /^(?:nul|\/dev\/null)$/i.test(value) : value === gitNullDevice)) throw failPolicy('Custom Git hook paths')
      hooksDisabled = true
    }
    if (name.startsWith('hook.')) throw failPolicy('Configured Git hooks')
    if (name === 'commit.gpgsign' && enabled) throw failPolicy('Required Git commit signing')
    if (name === 'commit.cleanup' || name === 'commit.template' ||
      (name === 'i18n.commitencoding' && !/^utf-?8$/i.test(value))) throw failPolicy('Custom Git commit message policy')
    if (/^(?:extensions\.(?!objectformat$|refstorage$)|remote\..*\.promisor$)/.test(name))
      throw failPolicy('Extended or partial-clone Git configuration')
    if (name === 'extensions.refstorage' && value.toLowerCase() !== 'files') throw failPolicy('Non-files Git refs')
    if (name === 'core.worktree' || (['core.bare', 'core.sparsecheckout', 'core.splitindex', 'index.sparse'].includes(name) && enabled))
      throw failPolicy('Special Git checkout or index configuration')
  }
  if (!hooksDisabled) {
    const hookPath = join(fdPath(checkout.git), 'hooks')
    const dir = await statOrMissing(hookPath)
    if (dir) {
      const held = await holdGitDirectory(hookPath)
      try {
        let seen = 0
        for await (const entry of await opendir(fdPath(held))) {
          if (++seen > 256 || !entry.name.endsWith('.sample') || !entry.isFile())
            throw failPolicy('Installed Git hooks (including reference-transaction)')
        }
      } finally { await held.close() }
    }
  }
  return { policy: sha256(JSON.stringify([local.generation, sha256(local.bytes), sha256(config)])),
    configGeneration: local.generation }
}

async function requireOrdinaryRefPath(gitDir: string, path: string) {
  const parts = path.split('/')
  let current = gitDir
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const entry = await statOrMissing(current)
    const leaf = i === parts.length - 1
    if (entry && (leaf ? !entry.isFile() || entry.nlink !== 1n : !entry.isDirectory()))
      throw failPolicy('Symbolic or nonordinary Git ref or reflog paths')
    if (windows && (!entry || leaf)) {
      const held = await holdWindowsGitPath(entry ? current : join(current, '..'), !entry)
      try { if (entry) held.requireUnnamedDataStream(entry.size) }
      finally { held.close() }
    }
    if (!entry) return
  }
}

export async function readCommitHead(checkout: CommitCheckout, format: WorkspaceGitObjectFormat, signal?: AbortSignal) {
  const gitDir = fdPath(checkout.git)
  const headFile = await readGitIndexFile(join(gitDir, 'HEAD'), 4096)
  const pattern = format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/
  const branch = headFile && decode(headFile.bytes, 'HEAD').match(/^ref: (refs\/heads\/[^\r\n]+)\r?\n$/)?.[1]
  if (!branch || !REF.test(branch)) throw failPolicy('Detached HEAD or nonordinary branch names')
  if (windows) validateWindowsWorkspaceRelative(branch)
  await observe(checkout.command(['check-ref-format', branch]), signal)
  await Promise.all([branch, 'packed-refs', 'logs/HEAD', `logs/${branch}`].map(path => requireOrdinaryRefPath(gitDir, path)))
  const loose = await readGitIndexFile(join(gitDir, branch), 4096)
  const looseOid = loose && gitLine(decode(loose.bytes, 'branch ref'))
  if (loose && (!looseOid || !pattern.test(looseOid))) throw failPolicy('Symbolic or nonordinary branch targets')
  const head = (await observe(checkout.command(['rev-parse', '--verify', '--quiet', 'HEAD']), signal, 4096, true)).toString('ascii').trim() || null
  if ((head && !pattern.test(head)) || (looseOid && looseOid !== head)) throw new Error('Git HEAD changed during observation.')
  return { branch, head, headGeneration: headFile!.generation }
}

export async function observeCommitBranch(checkout: CommitCheckout, branch: string) {
  return (await observe(checkout.command(['rev-parse', '--verify', '--quiet', branch]), undefined, 4096, true)).toString('ascii').trim() || null
}

export async function captureCommitBasis(checkout: CommitCheckout, signal?: AbortSignal) {
  checkCommitSignal(signal)
  await checkout.verify()
  const { policy, configGeneration } = await capturePolicy(checkout, signal)
  const detected = gitLine((await observe(checkout.command(['rev-parse', '--show-object-format']), signal)).toString('ascii'))
  const format: WorkspaceGitObjectFormat | null = detected === 'sha1' || detected === 'sha256' ? detected : null
  if (!format) throw failPolicy('Git object format')
  const ref = await readCommitHead(checkout, format, signal)
  const index = await readGitIndexFile(join(fdPath(checkout.git), 'index'), GIT_INDEX_LIMIT)
  if (!index) throw new Error('No staged Git index exists.')
  await checkout.verify()
  checkCommitSignal(signal)
  const version = sha256(JSON.stringify([checkout.checkout, policy, format, ref, index.generation, sha256(index.bytes)]))
  return { ...ref, format, index, configGeneration, version }
}
export async function verifyCommitObject(checkout: CommitCheckout, basis: CommitBasis, oid: string, tree: string, message: Buffer, signal: AbortSignal) {
  if (!(basis.format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/).test(oid))
    throw new Error('Git did not write a valid commit identity.')
  const raw = await observe(checkout.command(['cat-file', 'commit', oid]), signal, 32 * 1024)
  const headerEnd = raw.indexOf('\n\n')
  const headers = raw.subarray(0, headerEnd).toString('utf8').split('\n')
  const parents = headers.filter(line => line.startsWith('parent '))
  if (headerEnd < 0 || headers[0] !== `tree ${tree}` || parents.length !== Number(!!basis.head) ||
    (basis.head && parents[0] !== `parent ${basis.head}`) || !raw.subarray(headerEnd + 2).equals(message) ||
    createHash(basis.format).update(`commit ${raw.length}\0`).update(raw).digest('hex') !== oid)
    throw new Error('The commit object did not preserve the exact tree, parent and explicit message.')
}

export type CommitBasis = Awaited<ReturnType<typeof captureCommitBasis>>

function ordinaryPath(bytes: Buffer) {
  const path = decode(bytes, 'Git paths')
  if (!path || bytes.length > 4096 || path.split('/').some(part => ['', '.', '..', '.git'].includes(part.toLowerCase())))
    throw failPolicy('Nonordinary Git paths')
  if (windows) validateWindowsWorkspaceRelative(path)
  return path
}

export async function withCommitScratch<T>(root: string, run: (directory: string) => Promise<T>, cleanupIssue: (error: unknown) => void) {
  const temporaryRoot = await realpath(tmpdir())
  if (!fromOutside(root, temporaryRoot)) throw new Error('Staged commit needs a temporary directory outside the checkout.')
  const directory = await mkdtemp(join(temporaryRoot, 'openbuff-git-commit-'))
  try { return await run(directory) }
  finally { await rm(directory, { recursive: true, force: true }).catch(cleanupIssue) }
}

async function reviewTree(run: (args: string[], max?: number) => Promise<Buffer>, oid: string, length: number) {
  const listing = new Map<string, string>()
  const bytes = await run(['ls-tree', '-rz', oid], GIT_INDEX_LIMIT)
  for (const record of records(bytes)) {
    if (listing.size >= MAX_ENTRIES) throw failPolicy('Git tree beyond the entry limit')
    const split = record.indexOf(9)
    const meta = record.subarray(0, split).toString('ascii').match(/^(100644|100755) blob ([a-f0-9]+)$/)
    if (!meta || meta[2]!.length !== length) throw failPolicy('Nonordinary Git tree entries')
    const path = ordinaryPath(record.subarray(split + 1))
    if (listing.has(path)) throw failPolicy('Duplicate Git tree paths')
    listing.set(path, `${meta[1]} ${meta[2]}`)
  }
  return listing
}

export async function prepareCommitReview(checkout: CommitCheckout, basis: CommitBasis, scratch: string, signal: AbortSignal,
  evidence?: WorkspaceGitValidationEvidence) {
  const entries = parseWorkspaceGitIndex(basis.index.bytes, basis.format)
  if (entries.size > MAX_ENTRIES) throw failPolicy('Git index beyond the entry limit')
  const indexRecords: Buffer[] = []
  const staged = new Map<string, string>()
  for (const [hex, entry] of entries) {
    if ((entry.flags & 0xf000) !== 0 || entry.ext !== 0 || !['100644', '100755'].includes(entry.mode) || !/[1-9a-f]/.test(entry.oid))
      throw failPolicy('Special Git index entries (including intent-to-add, submodules or symlinks)')
    staged.set(ordinaryPath(Buffer.from(hex, 'hex')), `${entry.mode} ${entry.oid}`)
    indexRecords.push(entry.bytes)
  }
  // Strip optional cache/extensions, in particular TREE. Git must derive the
  // complete tree from these entries, not trust a cached tree in the live index.
  const indexData = Buffer.concat([basis.index.bytes.subarray(0, 12), ...indexRecords])
  const indexBytes = Buffer.concat([indexData, createHash(basis.format).update(indexData).digest()])
  const tempIndex = join(scratch, 'frozen-index')
  await writeFile(tempIndex, indexBytes, { mode: 0o600 })

  // Private object, configuration, index and attribute namespace. Preview never
  // opens a writable path in the checkout. Its only input is the existing ODB.
  const metadata = join(scratch, 'git')
  const emptyWorktree = join(scratch, 'worktree')
  await mkdir(join(metadata, 'objects'), { recursive: true })
  await Promise.all([mkdir(join(metadata, 'refs')), mkdir(emptyWorktree),
    writeFile(join(metadata, 'HEAD'), 'ref: refs/heads/preview\n'),
    writeFile(join(metadata, 'config'), basis.format === 'sha1' ? '[core]\nrepositoryFormatVersion = 0\n' :
      '[core]\nrepositoryFormatVersion = 1\n[extensions]\nobjectFormat = sha256\n')])
  const run = (args: string[], max?: number, index?: string, input?: string) => {
    // Git uses its own path-list parser here, including C-style quoting.
    // Always quote the one object directory so native PATH delimiters in a
    // checkout name cannot add an unintended object database to the review.
    const alternate = `"${checkout.objectsPath.replace(/["\\\x00-\x1f\x7f]/g, char =>
      char === '"' || char === '\\' ? `\\${char}` : `\\${char.charCodeAt(0).toString(8).padStart(3, '0')}`)}"`
    const app = checkout.command([], { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNullDevice,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: alternate, GIT_INDEX_FILE: index && gitPathArgument(index) })
    return observe({ ...app, cwd: emptyWorktree, argv: ['--no-pager', '--no-optional-locks',
      `--git-dir=${gitPathArgument(metadata)}`, `--work-tree=${gitPathArgument(emptyWorktree)}`, ...safeGitOptions(scratch), ...args] }, signal, max, false, input)
  }
  const tree = (await run(['write-tree'], 4096, tempIndex)).toString('ascii').trim()
  if (!(basis.format === 'sha1' ? /^[a-f0-9]{40}$/ : /^[a-f0-9]{64}$/).test(tree))
    throw new Error('Could not derive the exact staged tree.')
  const actual = await reviewTree(run, tree, tree.length)
  if (actual.size !== staged.size || [...staged].some(([path, entry]) => actual.get(path) !== entry))
    throw new Error('The prepared tree does not exactly match the complete Git index.')
  const before = basis.head ? await reviewTree(run, basis.head, tree.length) : new Map<string, string>()
  const changed = new Set<string>()
  for (const [path, entry] of staged) if (before.get(path) !== entry) changed.add(path)
  for (const path of before.keys()) if (!staged.has(path)) changed.add(path)
  const paths = [...changed].sort()
  if (!paths.length) throw new Error('There are no staged changes to commit.')
  if (paths.length > MAX_PATHS) throw failPolicy('Staged Git review beyond the path limit')
  if (paths.some(path => isMandatorySensitiveReadPath(path) || isMandatorySensitiveReadPath(resolve(checkout.root, path))))
    throw failPolicy('Staged sensitive paths')
  // Bound raw input work as well as rendered output: even a tiny binary patch
  // can otherwise require Git to inflate and compare very large blobs.
  const blobs = [...new Set(paths.flatMap(path => [before.get(path), staged.get(path)]
    .filter((entry): entry is string => !!entry).map(entry => entry.slice(7))))]
  let total = 0
  for (const blob of blobs) {
    const type = (await run(['cat-file', '-t', blob], 256)).toString('ascii').trim()
    const rawSize = (await run(['cat-file', '-s', blob], 64)).toString('ascii').trim()
    if (type !== 'blob' || !/^\d+$/.test(rawSize)) throw new Error('A required staged review blob is missing or invalid.')
    const size = Number(rawSize)
    total += size
    if (size > MAX_REVIEW_BLOB_BYTES || total > MAX_TOTAL_REVIEW_BLOB_BYTES)
      throw failPolicy('Staged Git blob data beyond the complete review byte limit')
  }
  const base = basis.head ?? createHash(basis.format).update('tree 0\0').digest('hex')
  const patch = await run(['-c', 'core.quotePath=true', 'diff-tree', '--no-commit-id', '--no-ext-diff', '--no-textconv',
    '--no-renames', '--no-color', '--no-relative', '--binary', '--full-index', '-r', '-p', base, tree], MAX_PATCH)
  const diff = decode(patch, 'staged patch output')
  if (!diff) throw new Error('Could not present the complete staged Git patch.')
  const validation = await stagedValidation(evidence, checkout, basis.head, paths, staged,
    oid => run(['cat-file', 'blob', oid], MAX_REVIEW_BLOB_BYTES))
  return { tree, paths, diff, indexBytes, validation }
}
