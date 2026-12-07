import { createHash } from 'node:crypto'
import { lstat, open, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { gitCanonicalDirectoryPath } from './workspace-git-directory'
import { requireGitPath, checkAbort, decodeGit, digest, nulRecords, oidPattern, stale } from './workspace-git-observe'
import { captureGitWorktree, fdPath, GIT_INDEX_LIMIT, gitIndexCommand, holdGitDirectory,
  identity, readGitIndexFile, statOrMissing, unlinkGitIndexOwned, verifyGitDirectory } from './workspace-git-index-io'
import { parseWorkspaceGitIndex } from './workspace-git-index-format'
import { rowId } from './workspace-git-status'
import { holdWindowsGitPath } from './workspace-git-windows'

import type { GitHeldDirectory } from './workspace-git-index-io'
import type { WorkspaceChangeEntry, WorkspaceGitObject } from './workspace-git'
import type { WorkspaceFilesPort } from './workspace-files'

export const DISCARD_TEXT_LIMIT = 256 * 1024
export const rawHash = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const regularMode = (mode: unknown) => mode === '100644' || mode === '100755'
const message = 'Only ordinary, existing tracked files with unstaged text modifications can be discarded.'

export function discardPath(root: string, path: string) {
  requireGitPath(root, path)
  if (Buffer.byteLength(path) > 4096 || path.split('/').length > 64 || /[\\:\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some(part => /[. ]$/.test(part) || /^\.(?:gitattributes|gitmodules)$/i.test(part)))
    throw new Error('Unsupported Git discard path spelling or repository metadata file.')
  return path
}

export function discardCandidate(root: string, row: WorkspaceChangeEntry) {
  const path = discardPath(root, row.path)
  if (row.group !== 'unstaged' || row.status !== 'M' || row.previousPath !== undefined || row.notice ||
    row.id !== rowId('unstaged', path) || row.basis?.kind !== 'live' || row.basis.intentToAdd ||
    !regularMode(row.basis.headEntry?.mode) || !row.basis.head || !oidPattern.test(row.basis.head) ||
    row.basis.index.length !== 1 || row.basis.index[0]?.stage !== 0 ||
    !regularMode(row.basis.index[0]?.mode) || row.basis.worktree?.kind !== 'file') throw new Error(message)
  return { path, observed: row.basis }
}

type Checkout = { root: string; rootDir: GitHeldDirectory; gitDir: GitHeldDirectory; key: string; verify(): Promise<void>;
  verifyIndexLock?(): Promise<void> }
type LockedCheckout = Checkout & { verifyIndexLock(): Promise<void> }

export async function withDiscardCheckout<T>(requested: string, signal: AbortSignal, action: (checkout: Checkout) => Promise<T>) {
  checkAbort(signal)
  if (!['linux', 'darwin', 'win32'].includes(process.platform))
    throw new Error('Guarded Git discard is unavailable on this platform.')
  const windows = process.platform === 'win32'
  // A realpath before the Windows hold would hide junction or short-name aliases.
  const rootDir = await holdGitDirectory(windows ? requested : await realpath(requested))
  try {
    const root = gitCanonicalDirectoryPath(rootDir)
    await verifyGitDirectory(rootDir)
    const gitName = join(fdPath(rootDir), '.git')
    const gitDir = await holdGitDirectory(gitName).catch(() => {
      throw new Error('Git discard requires a repository root with an ordinary .git directory.')
    })
    try {
      const [rootStat, gitStat] = await Promise.all([rootDir.stat({ bigint: true }), gitDir.stat({ bigint: true })])
      const gitKey = `${join(root, '.git')}\0${gitStat.dev}\0${gitStat.ino}`
      const key = digest(JSON.stringify([`${root}\0${rootStat.dev}\0${rootStat.ino}`, gitKey, gitKey]))
      const verify = async () => {
        checkAbort(signal)
        const [canonical, common] = await Promise.all([
          realpath(requested), statOrMissing(join(fdPath(gitDir), 'commondir')),
          verifyGitDirectory(rootDir), verifyGitDirectory(gitDir),
        ])
        if (canonical !== root) throw stale()
        if (common) throw new Error('Separate and linked Git directories are unsupported for Git discard.')
        checkAbort(signal)
      }
      await verify()
      return await action({ root, rootDir, gitDir, key, verify })
    } finally { await gitDir.close().catch(() => {}) }
  } finally { await rootDir.close().catch(() => {}) }
}

export async function withDiscardIndexLock<T>(checkout: Checkout, expectedCheckout: string,
  action: (locked: LockedCheckout) => Promise<T>) {
  if (checkout.key !== expectedCheckout) throw stale()
  await checkout.verify()
  const location = join(fdPath(checkout.gitDir), 'index.lock')
  const lock = await open(location, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('Git index is locked by another operation.')
    throw error
  })
  try {
    const owned = await lock.stat({ bigint: true })
    const verifyIndexLock = async () => {
      await Promise.all([verifyGitDirectory(checkout.rootDir), verifyGitDirectory(checkout.gitDir)])
      const current = await statOrMissing(location)
      if (!owned.ino || !current?.isFile() || current.nlink !== 1n || identity(current) !== identity(owned))
        throw new Error('The Git index lock changed during discard.')
    }
    // This lock excludes cooperating writers without modifying the real index.
    // Never delete a lock we did not acquire and did not still own at inspection.
    try {
      await verifyIndexLock()
      return await action({ ...checkout, verifyIndexLock })
    } finally {
      // macOS uses its descriptor-relative cleanup; Windows revalidates the held directory.
      await unlinkGitIndexOwned(location, owned, checkout.gitDir).catch(() => {})
    }
  } finally { await lock.close().catch(() => {}) }
}

export function exactDiscardText(bytes: Buffer) {
  const text = bytes.length <= DISCARD_TEXT_LIMIT && !bytes.includes(0) ? decodeGit(bytes) : undefined
  if (text === undefined) throw new Error('Git discard requires complete UTF-8 text (at most 256 KiB on each side).')
  return text
}

function verifyGitConfig(config: Buffer) {
  // These plumbing commands do not call filters, hooks or an external diff.
  // Refuse the configuration nevertheless: raw blobs must be the checkout bytes.
  let autocrlf = false
  for (const record of nulRecords(config, 'discard configuration')) {
    const [rawKey, ...lines] = record.toString('utf8').split('\n')
    const key = rawKey!.toLowerCase()
    const value = lines.length ? lines.join('\n').toLowerCase() : 'true'
    const off = ['', 'false', 'no', 'off', '0'].includes(value)
    if (/^include(?:if)?\.|^extensions\.partialclone$|^remote\..*\.promisor$/.test(key))
      throw new Error('Included and partial-clone Git configuration are unsupported for discard.')
    // Configured drivers alone (e.g. the standard global LFS setup) are inert here.
    // Any applicable attribute, including `filter`, is refused separately, without executing it.
    if (key === 'core.eol') throw new Error('Git line-ending conversions are unsupported for discard.')
    if (key === 'core.autocrlf') autocrlf = !off
    if (/^core\.worktree$|^extensions\.worktreeconfig$/.test(key) ||
      (/^(core\.(bare|sparsecheckout|splitindex)|index\.sparse)$/.test(key) && !off))
      throw new Error('Unsupported Git checkout configuration for discard.')
  }
  // --list emits scopes in Git's precedence order (system before local).
  // A local autocrlf=false can override Git for Windows' system default.
  if (autocrlf) throw new Error('Git line-ending conversions are unsupported for discard.')
}

async function verifyWindowsDiscardFile(root: string, path: string, generation: string) {
  const held = await holdWindowsGitPath(join(root, path), false)
  try {
    const exactStat = () => {
      const stat = held.stat()
      if (`${stat.dev}:${stat.ino}:${stat.size}:${stat.mode}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.nlink}` !== generation)
        throw stale()
      return stat
    }
    const stat = exactStat()
    // A cooperative rename writes a new ordinary file. Only NORMAL and
    // ARCHIVE (backup bookkeeping set by writes) are safe to allow here.
    if ((stat.mode & ~0xa0n) !== 0n) throw new Error('Git discard cannot preserve nonordinary Windows file attributes.')
    held.requireUnnamedDataStream(stat.size)
    held.verify()
    exactStat()
  } finally { held.close() }
}

export async function captureDiscardDisk(checkout: Checkout, path: string, files: WorkspaceFilesPort, signal: AbortSignal) {
  await checkout.verify()
  discardPath(checkout.root, path)
  // The held parent walk rules out symlink ancestors, nested Git roots and hardlinks.
  const disk = await captureGitWorktree(checkout.rootDir, path, signal)
  if (!disk) throw stale()
  const before = exactDiscardText(disk.bytes)
  const windows = process.platform === 'win32'
  // This generation is the same native observation used by Changes and Files.
  // On Windows its mode field is FILE_ATTRIBUTE_*; permissions come from the
  // accompanying Node stat and are checked independently of Git's index mode.
  const statMode = Number(disk.generation.split(':')[3])
  if (windows) await verifyWindowsDiscardFile(checkout.root, path, disk.generation)
  else if (!Number.isSafeInteger(statMode) || (statMode & 0o7000) !== 0)
    throw new Error('Special worktree file modes are unsupported for discard.')
  const observed = await files.readFile(path, signal)
  if (windows && !observed.mutationBasis?.cooperative)
    throw new Error('Guarded Git discard requires a verified cooperative file identity on local NTFS.')
  const sha256 = rawHash(disk.bytes)
  const [dev, ino] = disk.generation.split(':')
  if (observed.kind !== 'text' || observed.truncated || observed.fileVersion !== disk.generation ||
    observed.text !== before || !observed.mutationBasis?.native || !observed.mutationBasis.cooperative ||
    observed.mutationBasis.native.dev !== dev || observed.mutationBasis.native.ino !== ino ||
    // The NTFS reader only issues a cooperative basis when Node's full file
    // index agrees with the handle. Its volume representation can be different.
    observed.mutationBasis.cooperative.ino !== ino || (!windows && observed.mutationBasis.cooperative.dev !== dev)) throw stale()
  await checkout.verify()
  const basis = { kind: 'file' as const, mode: !windows && (disk.mode & 0o100) ? '100755' : '100644', sha256, generation: disk.generation }
  return { before, basis, identity: observed.mutationBasis, permissions: disk.mode }
}

export async function captureDiscard(checkout: Checkout, path: string, files: WorkspaceFilesPort, signal: AbortSignal) {
  await checkout.verify()
  discardPath(checkout.root, path)
  let current = resolve(checkout.root, ...path.split('/').slice(0, -1))
  for (;;) {
    try { await lstat(join(current, '.gitattributes')); throw new Error('Git attributes and filters are unsupported for discard on this path.') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (current === checkout.root) break
    const parent = resolve(current, '..'); if (parent === current) break; current = parent
  }
  const dir = fdPath(checkout.gitDir)
  const metadata = join(dir, 'index')
  const verifyIndexLock = checkout.verifyIndexLock ?? (async () => {
    if (await statOrMissing(join(dir, 'index.lock'))) throw new Error('Git index is locked by another operation.')
  })
  await verifyIndexLock()
  const readIndex = () => readGitIndexFile(metadata, GIT_INDEX_LIMIT)
  const gitDir = await realpath(fdPath(checkout.gitDir))
  const git = (args: string[], options?: Parameters<typeof gitIndexCommand>[2]) =>
    gitIndexCommand(checkout.root, args, { ...options, gitDir, signal })
  const readConfig = async () => (await git(['config', '--null', '--list', '--no-includes'])).output
  const readHead = async () => {
    const [oid, ref] = await Promise.all([
      git(['rev-parse', '--verify', 'HEAD^{commit}']), git(['symbolic-ref', '--quiet', 'HEAD'], { acceptOne: true }),
    ])
    const head = oid.output.toString('ascii').trim()
    if (!oidPattern.test(head)) throw new Error('Git discard requires a valid HEAD commit.')
    const raw = ref.output
    const prefix = Buffer.from('refs/heads/')
    if (!ref.absent && (!raw.subarray(0, prefix.length).equals(prefix) || raw.length <= prefix.length + 1 || raw.at(-1) !== 10))
      throw new Error('Unsupported Git HEAD ref for discard.')
    const refBytes = ref.absent ? Buffer.from('(detached)') : raw.subarray(prefix.length, -1)
    return { head, ref: refBytes.toString('base64') }
  }
  const [config, physicalIndex, formatOutput] = await Promise.all([
    readConfig(), readIndex(), git(['rev-parse', '--show-object-format']),
  ])
  verifyGitConfig(config)
  const format = formatOutput.output.toString('ascii').trim()
  if (format !== 'sha1' && format !== 'sha256') throw new Error('Unsupported Git object format.')
  if (!physicalIndex) throw new Error('The current Git index is unavailable.')
  const indexEntries = parseWorkspaceGitIndex(physicalIndex.bytes, format)
  const selected = indexEntries.get(Buffer.from(path).toString('hex'))
  if (!selected || !regularMode(selected.mode) || (selected.flags & 0x8000) || selected.ext)
    throw new Error(message)
  const { head, ref } = await readHead()
  const verifyAttributes = async () => {
    const outputs = await Promise.all([[], ['--cached']].map(flags => git(['check-attr', ...flags, '--all', '-z', '--stdin'], { input: `${path}\0`, literalPaths: false })))
    if (outputs.some(({ output }) => output.length)) throw new Error('Git attributes and filters are unsupported for discard on this path.')
  }
  await verifyAttributes()
  const [tree, blob] = await Promise.all([
    git(['ls-tree', '-z', head, '--', path]), git(['cat-file', 'blob', selected.oid], { max: DISCARD_TEXT_LIMIT + 1 }),
  ])
  const tab = tree.output.indexOf(9)
  const [headMode, type, headOid] = tree.output.subarray(0, tab < 0 ? 0 : tab).toString('ascii').split(' ')
  if (tab < 0 || !tree.output.subarray(tab + 1).equals(Buffer.from(`${path}\0`)) ||
    !headMode || !regularMode(headMode) || type !== 'blob' || !headOid || !oidPattern.test(headOid)) throw new Error(message)
  const headEntry: WorkspaceGitObject = { mode: headMode, oid: headOid }
  const index = [{ stage: 0, mode: selected.mode, oid: selected.oid }]
  if (createHash(format).update(`blob ${blob.output.length}\0`).update(blob.output).digest('hex') !== selected.oid)
    throw new Error('Git returned bytes that do not match the index object ID.')
  const after = exactDiscardText(blob.output)
  const disk = await captureDiscardDisk(checkout, path, files, signal)
  // Git status deliberately records a neutral worktree mode on Windows; an
  // executable bit in its index says nothing about the NTFS worktree's permissions.
  if (process.platform !== 'win32' && disk.basis.mode !== selected.mode)
    throw new Error('Worktree mode changes are unsupported for discard.')
  const [latestConfig, latestIndex, latestHead] = await Promise.all([readConfig(), readIndex(), readHead(), verifyAttributes()])
  if (!config.equals(latestConfig) || !latestIndex?.bytes.equals(physicalIndex.bytes) ||
    latestIndex.generation !== physicalIndex.generation || head !== latestHead.head || ref !== latestHead.ref) throw stale()
  await checkout.verify()
  await verifyIndexLock()
  const gitVersion = digest(JSON.stringify([checkout.key, rawHash(config), rawHash(physicalIndex.bytes), physicalIndex.generation, head, ref]))
  const rowRevision = digest(JSON.stringify([
    checkout.key, rowId('unstaged', path), 'M', null, head, ref, headEntry, index, undefined, disk.basis, undefined,
  ]))
  return { gitVersion, rowRevision, disk, after }
}
