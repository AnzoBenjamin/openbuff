import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { buildMergeDocument, type MergeDocument } from '../editor/editor-merge'
import { createEditorPrivateStorage } from '../editor/editor-private-storage'
import { sameWorkspaceMutationBasis, type WorkspaceFilesPort, type WorkspaceFileSnapshot } from './workspace-files'
import { createGitCheckout, checkAbort, decodeGit, gitLine, nulRecords, oidPattern, requireGitPath, stale } from './workspace-git-observe'
import { GIT_INDEX_LIMIT, readGitIndexFile } from './workspace-git-index-io'
import { rowId } from './workspace-git-status'
import { getGitCliEnvironment } from '../utils/env'

import type { createEditorPersistence, EditorSaveResult } from '../editor/editor-persistence'
import type { WorkspaceChangeEntry, WorkspaceGitPort } from './workspace-git'
import type { GitCheckout } from './workspace-git-observe'

export interface WorkspaceMergeCapture {
  id: string
  path: string
  entry: WorkspaceChangeEntry
  base: { text: string; oid: string }
  ours: { text: string; oid: string }
  theirs: { text: string; oid: string }
  result: WorkspaceFileSnapshot
  document: MergeDocument
}
export interface WorkspaceGitMergePort {
  capture(entry: WorkspaceChangeEntry, signal?: AbortSignal): Promise<WorkspaceMergeCapture>
  save(capture: WorkspaceMergeCapture, text: string, signal?: AbortSignal, stillOwned?: () => boolean): Promise<EditorSaveResult>
}
export interface WorkspaceGitMergeOptions {
  git: WorkspaceGitPort
  files: WorkspaceFilesPort
  persistence: Pick<ReturnType<typeof createEditorPersistence>, 'save' | 'writeRecovery'>
  hasUnsavedBuffer(path: string): boolean
  canMutate(): boolean
}
const LIMIT = 256 * 1024, OUTPUT_LIMIT = 1024 * 1024
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
const note = (error: unknown) => error instanceof Error ? error.message : String(error)
// A full capture/save includes several independent status, object and identity
// checks; each Git child still has its own five-second deadline.
const deadline = (signal?: AbortSignal) => signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000)
const regular = (mode: string) => mode === '100644' || mode === '100755'
function exactText(bytes: Buffer): string {
  const text = bytes.length <= LIMIT && !bytes.includes(0) ? decodeGit(bytes) : undefined
  if (text === undefined) throw new Error('Merge requires complete UTF-8 text, at most 256 KiB per stage and worktree file.')
  return text
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) freeze(item)
    Object.freeze(value)
  }
  return value
}
function candidate(root: string, entry: WorkspaceChangeEntry) {
  requireGitPath(root, entry.path)
  if (/[\\:\x00-\x1f\x7f]/.test(entry.path) || entry.path.split('/').some(p => /[. ]$/.test(p)) ||
    entry.group !== 'conflict' || entry.status !== 'UU' || entry.previousPath !== undefined || entry.notice ||
    entry.id !== rowId('conflict', entry.path) || entry.basis?.kind !== 'live' || entry.basis.intentToAdd ||
    !entry.basis.head || !oidPattern.test(entry.basis.head) || entry.basis.headEntry !== null ||
    entry.basis.worktree?.kind !== 'file' || entry.basis.index.length !== 3 ||
    entry.basis.index.some((s, i) => s.stage !== i + 1 || !regular(s.mode) || !oidPattern.test(s.oid)))
    throw new Error('Merge supports ordinary full stage 1/2/3 text conflicts only; rename, deletion, symlink, binary and gitlink conflicts are unsupported.')
  return entry.basis
}
function sameEntry(a: WorkspaceChangeEntry, b: WorkspaceChangeEntry) {
  return a.id === b.id && a.path === b.path && a.group === b.group && a.status === b.status &&
    a.previousPath === b.previousPath && !b.notice && JSON.stringify(a.basis) === JSON.stringify(b.basis)
}

async function checkPolicy(checkout: GitCheckout, path: string, signal: AbortSignal) {
  const config = await checkout.run(['config', '--null', '--list', '--no-includes'], 64 * 1024, signal)
  if (config.truncated) throw new Error('Merge configuration exceeds the supported bound.')
  let autocrlf = false, renormalize = false
  for (const bytes of nulRecords(config.bytes, 'merge configuration')) {
    const text = decodeGit(bytes)
    if (text === undefined) throw new Error('Unsupported merge configuration encoding.')
    const at = text.indexOf('\n'), key = (at < 0 ? text : text.slice(0, at)).toLowerCase()
    const value = (at < 0 ? 'true' : text.slice(at + 1)).toLowerCase()
    const off = ['', 'false', 'no', 'off', '0'].includes(value)
    if (key === 'core.autocrlf') autocrlf = !off
    if (key === 'merge.renormalize') renormalize = !off
    if (key === 'core.eol' || key === 'merge.default' ||
      (/^(?:core\.(?:bare|sparsecheckout|splitindex)|index\.sparse)$/.test(key) && !off))
      throw new Error('Merge refuses checkout conversions, custom default drivers and sparse/split checkouts.')
  }
  if (autocrlf || renormalize) throw new Error('Merge refuses line-ending conversion or merge renormalization.')
  for (const flags of [[], ['--cached']]) {
    const attrs = await checkout.run(['check-attr', ...flags, '--all', '-z', '--', path], 64 * 1024, signal)
    if (attrs.truncated || attrs.bytes.length) throw new Error('Merge refuses applicable Git attributes, custom drivers and filters; exact stage bytes are required.')
  }
}

/** merge-file runs outside the repository, with owner-private inputs and no configured drivers. */
async function canonicalDiff3(root: string, stages: { base: string; ours: string; theirs: string }, signal: AbortSignal) {
  const state = join(await realpath(tmpdir()), `openbuff-merge-${randomUUID()}`)
  const privateStorage = createEditorPrivateStorage(root, state)
  let directory: Awaited<ReturnType<typeof privateStorage.openRecoveryDirectory>> | undefined
  try {
    directory = await privateStorage.openRecoveryDirectory(hash(root), true, signal)
    const names = ['ours', 'base', 'theirs'] as const
    for (const name of names) {
      checkAbort(signal)
      const file = await privateStorage.createPrivateFile(join(directory.location, name))
      try { await file.writeFile(stages[name], 'utf8') } finally { await file.close() }
      await privateStorage.verifyPrivateFile(join(directory.location, name))
    }
    await directory.verify()
    const location = await realpath(directory.location)
    const env = { ...getGitCliEnvironment().childEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }
    const output = await new Promise<{ bytes: Buffer; conflicts: number }>((accept, reject) => {
      execFile('git', ['--no-pager', 'merge-file', '--stdout', '--diff3', '-L', 'ours', '-L', 'base', '-L', 'theirs',
        ...names.map(name => join(location, name))], {
        cwd: location, env, encoding: 'buffer', shell: false, timeout: 5000,
        killSignal: 'SIGKILL', signal, maxBuffer: OUTPUT_LIMIT + 1, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (signal.aborted) return reject(new Error('Merge generation cancelled or timed out.'))
        // Git returns min(conflict count,127); negative errors appear as 128..255.
        const code = error ? error.code : 0
        if (stderr.length || stdout.length > OUTPUT_LIMIT || typeof code !== 'number' || code < 0 || code > 127 ||
          (error && (error.killed || error.signal))) return reject(new Error('Git merge-file failed, timed out or exceeded the 1 MiB output limit.'))
        accept({ bytes: stdout, conflicts: code })
      })
    })
    const text = decodeGit(output.bytes)
    if (text === undefined || !output.conflicts) throw new Error('Git did not produce a valid conflicting UTF-8 diff3 document.')
    return { text, conflicts: output.conflicts }
  } finally {
    try { await directory?.close() } finally { await rm(state, { recursive: true, force: true }) }
  }
}

/** Local draft publication only: never resolves the index, stages, or invokes a filter. */
export function createLocalWorkspaceGitMerge(root: string, options: WorkspaceGitMergeOptions): WorkspaceGitMergePort {
  const requested = resolve(root), open = createGitCheckout(requested)
  const issued = new WeakMap<WorkspaceMergeCapture, { epoch: number; capture: WorkspaceMergeCapture; metadata: string }>()
  let epoch = 0, capturing: AbortController | undefined, saving = false
  const guard = (path: string, signal: AbortSignal, owned?: () => boolean) => {
    checkAbort(signal)
    if (!options.canMutate() || (owned && !owned())) throw new Error('The merge owner or local workspace scope is no longer active.')
    if (options.hasUnsavedBuffer(path)) throw new Error('A competing unsaved editor buffer owns this file; save or close it first.')
    checkAbort(signal)
  }
  async function observe(checkout: GitCheckout, entry: WorkspaceChangeEntry, signal: AbortSignal) {
    const basis = candidate(requested, entry)
    if (checkout.identity !== basis.checkout) throw stale()
    const snapshot = await options.git.status(signal)
    if (!snapshot.entries.some(row => sameEntry(entry, row))) throw stale()
    await checkPolicy(checkout, entry.path, signal)
    const [result, index, head, ref, stages] = await Promise.all([
      options.files.readFile(entry.path, signal),
      readGitIndexFile(join(checkout.gitDir, 'index'), GIT_INDEX_LIMIT),
      checkout.run(['rev-parse', '--verify', 'HEAD^{commit}'], 1024, signal),
      checkout.run(['symbolic-ref', '--quiet', 'HEAD'], 4096, signal, 1),
      checkout.run(['ls-files', '--stage', '-z', '--', entry.path], 64 * 1024, signal),
    ])
    if (!index || gitLine(head, 'merge HEAD') !== basis.head || stages.truncated || ref.truncated ||
      !stages.bytes.equals(Buffer.from(basis.index.map(s => `${s.mode} ${s.oid} ${s.stage}\t${entry.path}\0`).join('')))) throw stale()
    if (result.path !== entry.path || result.kind !== 'text' || result.truncated || result.byteLength > LIMIT ||
      !result.mutationBasis || (!result.mutationBasis.native && !result.mutationBasis.cooperative) ||
      result.byteLength !== Buffer.byteLength(result.text) || exactText(Buffer.from(result.text)) !== result.text ||
      basis.worktree?.kind !== 'file' || result.fileVersion !== basis.worktree.generation || hash(result.text) !== basis.worktree.sha256)
      throw new Error('Merge worktree bytes or identity changed, or full bounded UTF-8 mutation authority is unavailable.')
    await checkout.verify(signal)
    const after = await options.git.status(signal)
    if (!after.entries.some(row => sameEntry(entry, row))) throw stale()
    checkAbort(signal)
    return { result, metadata: hash(JSON.stringify([checkout.identity, checkout.configRevision, hash(index.bytes), index.generation,
      basis.head, ref.bytes.toString('base64'), stages.bytes.toString('base64')])) }
  }
  return {
    async capture(source, cancellation) {
      const entry = structuredClone(source)
      candidate(requested, entry)
      if (saving) throw new Error('Another merge save is already in progress.')
      const request = ++epoch
      capturing?.abort(); capturing = new AbortController()
      const signal = deadline(cancellation ? AbortSignal.any([cancellation, capturing.signal]) : capturing.signal)
      guard(entry.path, signal)
      const checkout = await open(signal)
      const before = await observe(checkout, entry, signal)
      const basis = candidate(requested, entry)
      const objects = await Promise.all(basis.index.map(async object => {
        const output = await checkout.run(['cat-file', 'blob', object.oid], LIMIT + 1, signal)
        if (output.truncated || output.bytes.length > LIMIT) throw new Error('Merge stage exceeds 256 KiB.')
        const format = object.oid.length === 64 ? 'sha256' : 'sha1'
        if (createHash(format).update(`blob ${output.bytes.length}\0`).update(output.bytes).digest('hex') !== object.oid)
          throw new Error('Merge stage bytes do not match the exact index object ID.')
        return { oid: object.oid, text: exactText(output.bytes) }
      }))
      const [base, ours, theirs] = objects as [typeof objects[number], typeof objects[number], typeof objects[number]]
      const stages = { base: base.text, ours: ours.text, theirs: theirs.text }
      const canonical = await canonicalDiff3(checkout.cwd, stages, signal)
      const document = buildMergeDocument(canonical.text, before.result.text, stages)
      const count = document.parts.filter(p => p.kind === 'conflict').length
      if (Math.min(count, 127) !== canonical.conflicts) throw new Error('Git conflict count does not match the canonical diff3 document.')
      const after = await observe(checkout, entry, signal)
      if (after.metadata !== before.metadata || after.result.text !== before.result.text ||
        !sameWorkspaceMutationBasis(after.result.mutationBasis, before.result.mutationBasis)) throw stale()
      guard(entry.path, signal)
      if (request !== epoch) throw new Error('Merge capture was superseded.')
      const capture = freeze(structuredClone({ id: randomUUID(), path: entry.path, entry, base, ours, theirs, result: before.result, document }))
      issued.set(capture, { epoch: request, capture, metadata: before.metadata })
      return capture
    },
    async save(capture, text, cancellation, stillOwned) {
      const pinned = issued.get(capture)
      if (!pinned || pinned.epoch !== epoch || saving) return { status: 'conflict', message: 'Merge capture is foreign, superseded or already saving; reopen it.' }
      const privateCapture = pinned.capture, signal = deadline(cancellation)
      const { path, entry, result } = privateCapture
      saving = true
      try {
        guard(path, signal, stillOwned)
        if (typeof text !== 'string' || exactText(Buffer.from(text)) !== text) throw new Error('Merge save requires bounded full UTF-8 text.')
        const checkout = await open(signal)
        const revalidate = async () => {
          guard(path, signal, stillOwned)
          if (pinned.epoch !== epoch) throw stale()
          const now = await observe(checkout, entry, signal)
          if (now.metadata !== pinned.metadata || now.result.text !== result.text || now.result.fileVersion !== result.fileVersion ||
            !sameWorkspaceMutationBasis(now.result.mutationBasis, result.mutationBasis)) throw stale()
          guard(path, signal, stillOwned)
        }
        await revalidate()
        await options.persistence.writeRecovery({ path, baseText: result.text, baseHash: hash(result.text), text, version: 0 }, signal)
        guard(path, signal, stillOwned)
        const outcome = await options.persistence.save({ path, beforeHash: hash(result.text), expectedIdentity: result.mutationBasis,
          text, beforePublish: revalidate }, signal)
        // Receipt wins over cancellation after publication. Recovery is intentionally retained.
        if (outcome.status === 'saved') issued.delete(capture)
        return outcome
      } catch (error) {
        return { status: 'conflict', message: note(error) }
      } finally { saving = false }
    },
  }
}
