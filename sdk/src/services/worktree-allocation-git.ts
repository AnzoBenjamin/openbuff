import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readlinkSync,
  readSync, realpathSync, rmSync, type BigIntStats,
} from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { TextDecoder } from 'node:util'

import { z } from 'zod/v4'
import type { RepositoryLandingChange } from './repository-authority-client'

const MAX_ENTRIES = 4_096
const MAX_BYTES = 32 * 1024 * 1024
const MAX_CHANGES = 128
const canonicalPath = z.string().max(4096).refine((path) => isAbsolute(path) && resolve(path) === path && !/[\0\r\n]/.test(path))
const commitIdSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
export const sourceApprovalSchema = z.strictObject({
  cwd: canonicalPath,
  ref: z.string().regex(/^refs\/heads\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,155}$/),
  commit: commitIdSchema,
})
export type SourceApproval = z.infer<typeof sourceApprovalSchema>
const identitySchema = z.strictObject({ path: canonicalPath, dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
export const sourceBasisSchema = z.strictObject({ approval: sourceApprovalSchema, root: identitySchema, gitDir: identitySchema })
export const worktreeBindingSchema = z.strictObject({ slot: identitySchema, root: identitySchema, marker: identitySchema, gitDir: identitySchema })
export type SourceBasis = z.infer<typeof sourceBasisSchema>
export type WorktreeBinding = z.infer<typeof worktreeBindingSchema>
type Identity = z.infer<typeof identitySchema>
type Blob = { mode: '100644' | '100755' | '120000'; oid: string }
export type ObservedWorktreeChange = { path: string; before: Blob | null; after: Blob | null }

export const manualWorktree = 'Use a manually prepared local worktree; no fallback or automatic recovery is available.'
const at = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false })
const decode = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
function requireExact(condition: unknown): asserts condition {
  if (!condition) throw new Error('Could not verify the exact local worktree basis.')
}
export const contains = (parent: string, child: string) => {
  const name = relative(parent, child)
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`)
}
const identity = (path: string, stat: BigIntStats): Identity => ({ path, dev: String(stat.dev), ino: String(stat.ino) })
const same = (a: Identity, b: Identity) => a.path === b.path && a.dev === b.dev && a.ino === b.ino
const stable = (a: BigIntStats, b?: BigIntStats) => !!b && a.dev === b.dev && a.ino === b.ino &&
  a.mode === b.mode && a.size === b.size && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
function blobAt(path: string, stat: BigIntStats, maxBytes: number, oidLength: number): { blob: Blob; bytes: Buffer } {
  const link = stat.isSymbolicLink()
  const bytes = link ? readlinkSync(path, { encoding: 'buffer' }) : readExact(path, maxBytes, stat)
  requireExact(bytes.length <= maxBytes && stable(stat, at(path)))
  const mode = link ? '120000' : stat.mode & 0o100n ? '100755' : '100644'
  const oid = createHash(oidLength === 40 ? 'sha1' : 'sha256').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
  return { blob: { mode, oid }, bytes }
}
function capture(path: string, kind: 'directory' | 'private' | 'marker'): Identity {
  const stat = at(path)
  requireExact(stat && stat.uid === BigInt(process.geteuid!()) && realpathSync(path) === path)
  requireExact(kind === 'marker' ? stat.isFile() && stat.nlink === 1n : stat.isDirectory() && (kind !== 'private' || !(stat.mode & 0o077n)))
  return identity(path, stat)
}
function readExact(path: string, limit: number, stat = at(path)): Buffer {
  requireExact(stat && stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(limit))
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    requireExact(stable(stat, fstatSync(fd, { bigint: true })))
    const bytes = Buffer.alloc(Number(stat.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null)
      requireExact(count > 0)
      offset += count
    }
    requireExact(stable(stat, fstatSync(fd, { bigint: true })) && stable(stat, at(path)))
    return bytes
  } finally { closeSync(fd) }
}
const nulRecords = (output: string) => {
  requireExact(!output || output.endsWith('\0'))
  return output.split('\0').slice(0, -1)
}

function snapshot(root: string, oidLength: number) {
  const blobs = new Map<string, Blob>()
  let entries = 0
  let remaining = MAX_BYTES
  const addDirectory = (parent: string, depth: number) => {
    requireExact(depth <= 32)
    const dir = join(root, parent)
    const before = at(dir)
    requireExact(before && before.isDirectory() && realpathSync(dir) === dir)
    for (const component of readdirSync(dir, { encoding: 'buffer' })) {
      const name = decode(component)
      if (!parent && name === '.git') continue
      requireExact(++entries <= MAX_ENTRIES && name.toLowerCase() !== '.git')
      const path = parent ? `${parent}/${name}` : name
      const absolute = join(root, path)
      const stat = at(absolute)
      requireExact(stat)
      if (stat.isDirectory()) {
        const count = blobs.size
        addDirectory(path, depth + 1)
        requireExact(blobs.size > count) // Empty directories are not represented in Git; retain them.
      } else {
        const { blob, bytes } = blobAt(absolute, stat, remaining, oidLength)
        remaining -= bytes.length
        blobs.set(path, blob)
      }
    }
    requireExact(stable(before, at(dir)))
  }
  addDirectory('', 0)
  return blobs
}

const inProgress = ['index.lock', 'MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'AUTO_MERGE',
  'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']

/** A closed operator-only adapter: no ambient Git env, shell, remote or alternate runner. */
export function openWorktreeGit(executable: string) {
  let selected: BigIntStats | undefined
  try {
    if (canonicalPath.safeParse(executable).success && realpathSync(executable) === executable) selected = at(executable)
  } catch { /* No substitution for the executable. */ }
  if (!selected?.isFile() || !(selected.mode & 0o111n)) throw new Error(`Selected local Git is unavailable. ${manualWorktree}`)
  const runGit = (cwd: string, argv: string[], options?: { env: NodeJS.ProcessEnv; input?: Buffer }) => {
    requireExact(stable(selected, at(executable)))
    return decode(execFileSync(executable, [
      '--no-pager', '--no-optional-locks', '--no-replace-objects', '--no-lazy-fetch',
      '-c', `core.hooksPath=${devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.sparseCheckout=false',
      '-c', `core.attributesFile=${devNull}`, '-c', 'core.autocrlf=false', '-c', 'core.symlinks=true',
      '-c', 'submodule.recurse=false', '-c', 'worktree.useRelativePaths=false', ...argv,
    ], { cwd, input: options?.input, stdio: [options?.input ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_ATTR_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...options?.env } }))
  }
  const git = (cwd: string, ...argv: string[]) => runGit(cwd, argv)
  const verifySource = ({ root, gitDir }: Pick<SourceBasis, 'root' | 'gitDir'>) => {
    requireExact(same(root, capture(root.path, 'directory')) &&
      same(gitDir, capture(join(root.path, '.git'), 'directory')))
    // Conditional includes could activate a checkout driver only in the new
    // worktree. Refuse them, filters and external/per-worktree Git layouts.
    const keys = nulRecords(git(root.path, 'config', '--local', '--no-includes', '--null', '--name-only', '--list'))
    requireExact(!keys.some((key) => /^(?:include(?:if)?\.|filter\.|extensions\.(?!objectformat$)|core\.worktree$)/i.test(key)))
  }
  const exactRefCommit = (cwd: string, ref: string) => {
    git(cwd, 'check-ref-format', ref)
    const result = git(cwd, 'for-each-ref', '--count=1', '--format=%(refname)%09%(objectname)%09%(symref)', ref)
    const commit = commitIdSchema.parse(result.split('\t')[1])
    requireExact(result === `${ref}\t${commit}\t\n` && git(cwd, 'cat-file', '-t', commit) === 'commit\n')
    return commit
  }
  const verifyRef = (source: SourceBasis) => {
    verifySource(source)
    const { cwd, ref, commit } = source.approval
    requireExact(exactRefCommit(cwd, ref) === commit)
  }
  const baseTree = (source: SourceBasis) => {
    const { cwd, commit } = source.approval
    const records = nulRecords(git(cwd, 'ls-tree', '-r', '-z', '--full-tree', commit))
    requireExact(records.length <= MAX_ENTRIES)
    const base = new Map<string, Blob>()
    for (const record of records) {
      const match = /^(100644|100755|120000) blob ([a-f0-9]+)\t(.+)$/s.exec(record)
      requireExact(match && match[2]!.length === commit.length) // No submodules or unsupported Git entries.
      base.set(match[3]!, { mode: match[1] as Blob['mode'], oid: match[2]! })
    }
    return base
  }
  const owns = (source: SourceBasis, binding: WorktreeBinding): boolean => {
    try {
      const { root, slot, marker, gitDir } = binding
      return same(source.root, capture(source.approval.cwd, 'directory')) && same(source.gitDir, capture(source.gitDir.path, 'directory')) &&
        same(slot, capture(slot.path, 'private')) && same(root, capture(root.path, 'directory')) &&
        same(marker, capture(join(root.path, '.git'), 'marker')) && same(gitDir, capture(gitDir.path, 'directory')) &&
        dirname(gitDir.path) === join(source.gitDir.path, 'worktrees') &&
        decode(readExact(marker.path, 8192)) === `gitdir: ${gitDir.path}\n` &&
        decode(readExact(join(gitDir.path, 'gitdir'), 8192)) === `${marker.path}\n` &&
        decode(readExact(join(gitDir.path, 'commondir'), 16)) === '../..\n' &&
        decode(readExact(join(gitDir.path, 'HEAD'), 128)) === `${source.approval.commit}\n`
    } catch { return false }
  }
  return {
    select({ cwd, ref, commit: expected }: Omit<SourceApproval, 'commit'> & { commit?: string }): SourceBasis {
      const roots = { root: capture(cwd, 'directory'), gitDir: capture(join(cwd, '.git'), 'directory') }
      verifySource(roots)
      requireExact(git(cwd, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel') ===
        `${roots.gitDir.path}\n${roots.gitDir.path}\n${cwd}\n`)
      const commit = exactRefCommit(cwd, ref)
      requireExact(expected === undefined || expected === commit)
      const source = { approval: { cwd, ref, commit }, ...roots }
      baseTree(source)
      return source
    },
    verifyRef,
    integrationConflict(source: SourceBasis, changes: readonly ObservedWorktreeChange[]): string | undefined {
      verifyRef(source)
      const { cwd, commit } = source.approval
      requireExact(!inProgress.some(name => at(join(source.gitDir.path, name))))
      const stage = new Map<string, string[]>()
      for (const record of nulRecords(git(cwd, 'ls-files', '--stage', '-z'))) {
        const delimiter = record.indexOf('\t')
        requireExact(delimiter > 0)
        const path = record.slice(delimiter + 1)
        const entries = stage.get(path) ?? []
        entries.push(record.slice(0, delimiter))
        stage.set(path, entries)
      }
      const stagedPaths = [...stage.keys()]
      let remaining = MAX_BYTES
      for (const { path, before } of changes) {
        const expected = before ? `${before.mode} ${before.oid} 0` : undefined
        const entries = stage.get(path) ?? []
        if (expected ? entries.length !== 1 || entries[0] !== expected : entries.length > 0) return path
        if (!before && stagedPaths.some(staged =>
          staged.startsWith(`${path}/`) || path.startsWith(`${staged}/`))) return path
        const absolute = join(cwd, path)
        // Walk named ancestors before touching the leaf. A symlink or a file
        // where a directory is needed also conflicts with a new lane path.
        let ancestor = cwd
        for (const component of path.split('/').slice(0, -1)) {
          ancestor = join(ancestor, component)
          const metadata = at(ancestor)
          if (metadata && (!metadata.isDirectory() || realpathSync(ancestor) !== ancestor)) return path
        }
        const stat = at(absolute)
        if (!stat) {
          if (before) return path
          continue
        }
        if (!before || (!stat.isSymbolicLink() && !stat.isFile())) return path
        const { blob, bytes } = blobAt(absolute, stat, remaining, commit.length)
        remaining -= bytes.length
        if (blob.mode !== before.mode || blob.oid !== before.oid) return path
      }
      verifyRef(source)
      return undefined
    },
    previewMerge(source: SourceBasis, lanes: ReadonlyArray<{ binding: WorktreeBinding; changes: readonly ObservedWorktreeChange[] }>, landing?: RepositoryLandingChange[]) {
      verifyRef(source)
      const { cwd, commit } = source.approval
      const base = baseTree(source)
      const sourceObjects = capture(join(source.gitDir.path, 'objects'), 'directory').path
      // Git interprets the alternate object path as a list. Use a single
      // owned canonical path and refuse repositories with delegated objects.
      requireExact(!sourceObjects.includes(':') && !at(join(sourceObjects, 'info', 'alternates')))
      const scratch = mkdtempSync(join(tmpdir(), 'openbuff-merge-preview-'))
      try {
        const env = {
          GIT_INDEX_FILE: join(scratch, 'index'),
          GIT_OBJECT_DIRECTORY: join(scratch, 'objects'),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: sourceObjects,
        }
        mkdirSync(env.GIT_OBJECT_DIRECTORY, { mode: 0o700 })
        runGit(cwd, ['read-tree', commit], { env })
        const removals: string[] = []
        const updates: string[] = []
        const seen = new Set<string>()
        let remaining = MAX_BYTES
        for (const { binding, changes } of lanes) {
          requireExact(owns(source, binding))
          for (const change of changes) {
            const previous = base.get(change.path)
            requireExact(!seen.has(change.path) && previous?.oid === change.before?.oid && previous?.mode === change.before?.mode)
            seen.add(change.path)
            if (!change.after) {
              landing?.push({ path: change.path, mode: '0' })
              removals.push(`0 ${'0'.repeat(commit.length)}\t${change.path}\0`)
              continue
            }
            const file = join(binding.root.path, change.path)
            const folder = dirname(file)
            requireExact(realpathSync(folder) === folder)
            const stat = at(file)
            requireExact(stat)
            const { blob, bytes } = blobAt(file, stat, remaining, commit.length)
            remaining -= bytes.length
            requireExact(blob.mode === change.after.mode && blob.oid === change.after.oid)
            landing?.push({ path: change.path, mode: blob.mode, contentHex: bytes.toString('hex') })
            requireExact(runGit(cwd, ['hash-object', '-w', '--stdin'], { env, input: bytes }).trim() === blob.oid)
            updates.push(`${blob.mode} ${blob.oid}\t${change.path}\0`)
          }
          requireExact(owns(source, binding))
        }
        runGit(cwd, ['update-index', '-z', '--index-info'], {
          env, input: Buffer.from([...removals, ...updates].join('')),
        })
        const tree = commitIdSchema.parse(runGit(cwd, ['write-tree'], { env }).trim())
        verifyRef(source)
        return { tree, baseCommit: commit, changedPaths: seen.size }
      } finally {
        rmSync(scratch, { force: true, recursive: true })
      }
    },
    add(source: SourceBasis, slotPath: string, cwd: string): WorktreeBinding {
      const slot = capture(slotPath, 'private')
      verifyRef(source)
      requireExact(dirname(cwd) === slot.path && !at(cwd))
      git(source.root.path, 'worktree', 'add', '--quiet', '--detach', '--', cwd, source.approval.commit)
      const gitDir = git(cwd, 'rev-parse', '--absolute-git-dir').slice(0, -1)
      const binding = { slot, root: capture(cwd, 'directory'), marker: capture(join(cwd, '.git'), 'marker'), gitDir: capture(gitDir, 'directory') }
      requireExact(owns(source, binding))
      return binding
    },
    owns,
    changes(source: SourceBasis, binding: WorktreeBinding): ObservedWorktreeChange[] {
      requireExact(owns(source, binding) && !inProgress.some((name) => at(join(binding.gitDir.path, name))))
      verifySource(source)
      const base = baseTree(source)
      const actual = snapshot(binding.root.path, source.approval.commit.length)
      const index = nulRecords(git(binding.root.path, 'ls-files', '--stage', '-z')).sort()
      const expected = [...base].map(([path, { mode, oid }]) => `${mode} ${oid} 0\t${path}`).sort()
      requireExact(index.length === expected.length && index.every((record, i) => record === expected[i]) && owns(source, binding))
      const changes: ObservedWorktreeChange[] = []
      for (const path of [...new Set([...base.keys(), ...actual.keys()])].sort()) {
        const before = base.get(path) ?? null
        const after = actual.get(path) ?? null
        if (before?.mode === after?.mode && before?.oid === after?.oid) continue
        changes.push({ path, before, after })
        requireExact(changes.length <= MAX_CHANGES)
      }
      return changes
    },
    removeClean(source: SourceBasis, binding: WorktreeBinding) {
      requireExact(owns(source, binding))
      verifySource(source)
      git(source.root.path, 'worktree', 'remove', '--', binding.root.path)
      requireExact(!at(binding.root.path) && !at(binding.gitDir.path))
    },
  }
}
