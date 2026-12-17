import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, watch } from 'node:fs'
import { chmod, link, lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalWorkspaceGit } from '../workspace-git'
import { createLocalWorkspaceGitIndex } from '../workspace-git-index'
import { parseWorkspaceGitIndex, verifyWorkspaceGitIndex } from '../workspace-git-index-format'

import type { WorkspaceChangeEntry } from '../workspace-git'
import type { WorkspaceGitIndexPreview } from '../workspace-git-index'

const roots: string[] = []
const windows = process.platform === 'win32'
const nullDevice = windows ? 'NUL' : devNull
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: nullDevice },
})
const blob = (root: string, path = 'tracked.txt') => git(root, 'show', `:${path}`)
const path = 'tracked.txt'
const row = (group: WorkspaceChangeEntry['group'], status: string, path = 'tracked.txt'): WorkspaceChangeEntry =>
  ({ id: `row:${group}:${path}`, group, path, status })
const index = (root: string) => readFile(join(root, '.git/index'))
function ready(result: WorkspaceGitIndexPreview) {
  if (result.kind !== 'ready') throw new Error(result.notice)
  return result
}
async function fixture(options: { initial?: string; format?: 'sha1' | 'sha256'; unborn?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'openbuff-git-index-test-')))
  roots.push(root)
  git(root, 'init', '--quiet', '--template=', `--object-format=${options.format ?? 'sha1'}`)
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'user.name', 'Fixture')
  git(root, 'config', 'core.hooksPath', nullDevice)
  git(root, 'config', 'core.autocrlf', 'false')
  if (!options.unborn) {
    await writeFile(join(root, path), options.initial ?? 'original\n')
    await writeFile(join(root, 'neighbor'), 'neighbor original\n')
    git(root, 'add', '--', path, 'neighbor')
    git(root, 'commit', '--quiet', '-m', 'initial')
  }
  return root
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 }))) })

describe('local Git index previews', () => {
  test('whole stage captures exact staged/worktree bytes and verifies raw binary LF/CRLF/EOF', async () => {
    const root = await fixture()
    const staged = Buffer.from('already staged\r\nno final LF')
    await writeFile(join(root, path), staged)
    const neighborStaged = 'neighbor deliberately staged\n'
    await writeFile(join(root, 'neighbor'), neighborStaged)
    git(root, 'add', '--', path, 'neighbor')
    const neighbor = git(root, 'ls-files', '-svz', '--', 'neighbor')
    // A same-size edit can make Git invalidate the neighbor's cached stat size
    // during a rewrite. Its staged content must still be exactly preserved.
    const neighborDisk = Buffer.from(neighborStaged.replace('staged', 'edited'))
    await writeFile(join(root, 'neighbor'), neighborDisk)
    const before = await index(root)
    const disk = Buffer.from([97, 13, 10, 0, 255, 122])
    await writeFile(join(root, path), disk)
    const service = createLocalWorkspaceGitIndex(root)
    const preview = ready(await service.preview(row('unstaged', 'M'), { kind: 'file' }))
    expect(preview.action).toBe('stage')
    expect(preview.capabilities).toMatchObject({ file: true, hunk: false, lines: false })
    expect(preview.staged?.bytes).toEqual(Uint8Array.from(staged))
    expect(preview.worktree?.bytes).toEqual(Uint8Array.from(disk))
    expect(preview.nextStaged?.bytes).toEqual(Uint8Array.from(disk))
    expect(await index(root)).toEqual(before)
    // UI-facing bytes are not mutation input or a handle into service memory.
    preview.nextStaged!.bytes[0] = 0
    expect((await service.apply(preview.token)).kind).toBe('applied')
    expect(blob(root)).toEqual(disk)
    expect(git(root, 'ls-files', '-svz', '--', 'neighbor')).toEqual(neighbor)
    expect(await readFile(join(root, path))).toEqual(disk)
    expect(await readFile(join(root, 'neighbor'))).toEqual(neighborDisk)
    expect((await service.apply(preview.token)).kind).toBe('refused')
    await expect(readFile(join(root, '.git/index.lock'))).rejects.toThrow(/ENOENT/)
  }, 20_000)

  test('allows Git to invalidate an unrelated cached size, but rejects any unrelated staged content change', async () => {
    const root = await fixture()
    const before = parseWorkspaceGitIndex(await index(root), 'sha1')
    const selectedKey = Buffer.from(path).toString('hex')
    const neighborKey = Buffer.from('neighbor').toString('hex')
    const expected = before.get(selectedKey)!
    const neighbor = before.get(neighborKey)!
    const bytes = Buffer.from(neighbor.bytes)
    expect(bytes.readUInt32BE(36)).toBeGreaterThan(0)
    const after = new Map(before).set(neighborKey, { ...neighbor, bytes })
    bytes.writeUInt32BE(0, 36)
    expect(() => verifyWorkspaceGitIndex(before, after, selectedKey, expected)).not.toThrow()
    bytes[40] = bytes[40]! ^ 1
    expect(() => verifyWorkspaceGitIndex(before, after, selectedKey, expected)).toThrow(/unrelated entries/)
  }, 20_000)

  test('whole unstage restores the HEAD blob, never the worktree; add/delete and unborn SHA-256 work', async () => {
    const root = await fixture({ format: 'sha256', unborn: true })
    const service = createLocalWorkspaceGitIndex(root)
    const odd = windows ? "[literal] d'été.txt" : ':(glob)* [file]\nnewline'
    const disk = Buffer.from('new\n')
    await writeFile(join(root, odd), disk)
    const addition = ready(await service.preview(row('untracked', '?', odd), { kind: 'file' }))
    expect(addition.head).toBeNull()
    expect(addition.staged).toBeNull()
    expect(addition.nextStaged?.bytes).toEqual(Uint8Array.from(disk))
    const applied = await service.apply(addition.token)
    expect(applied).toMatchObject({ kind: 'applied', oid: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(blob(root, odd)).toEqual(disk)
    const undo = ready(await service.preview(row('staged', 'A', odd), { kind: 'file' }))
    expect(undo.nextStaged).toBeNull()
    expect(await service.apply(undo.token)).toEqual({ kind: 'applied', oid: null })
    expect(git(root, 'ls-files', '-z')).toEqual(Buffer.alloc(0))
    expect(await readFile(join(root, odd))).toEqual(disk)

    const trackedRoot = await fixture()
    const tracked = createLocalWorkspaceGitIndex(trackedRoot)
    await rm(join(trackedRoot, path))
    const deletion = ready(await tracked.preview(row('unstaged', 'D'), { kind: 'file' }))
    expect(deletion.worktree).toBeNull()
    expect(await tracked.apply(deletion.token)).toEqual({ kind: 'applied', oid: null })
    expect(git(trackedRoot, 'ls-files', '-z', '--', path)).toEqual(Buffer.alloc(0))
    const restore = ready(await tracked.preview(row('staged', 'D'), { kind: 'file' }))
    expect(restore.nextStaged?.bytes).toEqual(Uint8Array.from(Buffer.from('original\n')))
    expect((await tracked.apply(restore.token)).kind).toBe('applied')
    expect(blob(trackedRoot).toString()).toBe('original\n')
    await expect(readFile(join(trackedRoot, path))).rejects.toThrow(/ENOENT/)
  }, 20_000)

  test('stages and unstages exact hunks and line selections without changing worktree', async () => {
    const gap = Array.from({ length: 9 }, (_, n) => `context ${n}\n`).join('')
    const original = `old one\n${gap}old two\nanchor\nold three\n`
    const disk = `new one\n${gap}new two\nanchor\nnew three\n`
    const root = await fixture({ initial: original })
    await writeFile(join(root, path), disk)
    const service = createLocalWorkspaceGitIndex(root)
    const unstaged = row('unstaged', 'M')
    const preview = ready(await service.preview(unstaged, { kind: 'file' }))
    expect(preview.hunks).toHaveLength(2)
    const oneHunk = ready(await service.preview(unstaged, {
      kind: 'hunk', hunkId: preview.hunks[1]!.id, version: preview.version,
    }))
    expect((await service.apply(preview.token)).kind).toBe('refused')
    expect((await service.apply(oneHunk.token)).kind).toBe('applied')
    expect(blob(root).toString()).toBe(`old one\n${gap}new two\nanchor\nnew three\n`)
    const staged = row('staged', 'M')
    const reverse = ready(await service.preview(staged, { kind: 'file' }))
    expect(reverse.hunks).toHaveLength(1)
    const lines = reverse.hunks[0]!.lines.filter(line => line.text.endsWith('two\n'))
    expect(lines).toHaveLength(2)
    expect((await service.preview(staged, { kind: 'lines', version: reverse.version, lineIds: [lines[0]!.id] })).kind)
      .toBe('unavailable')
    const precise = ready(await service.preview(staged, {
      kind: 'lines', version: reverse.version, lineIds: lines.map(line => line.id),
    }))
    expect((await service.apply(precise.token)).kind).toBe('applied')
    expect(blob(root).toString()).toBe(`old one\n${gap}old two\nanchor\nnew three\n`)

    const rest = ready(await service.preview(unstaged, { kind: 'file' }))
    const firstAtom = rest.hunks[0]!.lines.map(line => line.id)
    const stageLines = ready(await service.preview(unstaged, { kind: 'lines', version: rest.version, lineIds: firstAtom }))
    expect((await service.apply(stageLines.token)).kind).toBe('applied')
    expect(blob(root).toString()).toBe(`new one\n${gap}old two\nanchor\nnew three\n`)
    const mixed = ready(await service.preview(staged, { kind: 'file' }))
    const unstageHunk = ready(await service.preview(staged, {
      kind: 'hunk', hunkId: mixed.hunks[1]!.id, version: mixed.version,
    }))
    expect((await service.apply(unstageHunk.token)).kind).toBe('applied')
    expect(blob(root).toString()).toBe(`new one\n${gap}old two\nanchor\nold three\n`)
    expect((await readFile(join(root, path))).toString()).toBe(disk)
  }, 20_000)

  test('stages and unstages only retries beside the delay edit in the study fixture', async () => {
    const initial = 'export const retries = 1\nexport const delay = 5\nexport const name = "queue"\n'
    const disk = 'export const retries = 3\nexport const delay = 15\nexport const name = "queue"\n'
    const root = await fixture({ initial })
    await writeFile(join(root, path), disk)
    const service = createLocalWorkspaceGitIndex(root)
    const changes = createLocalWorkspaceGit(root)
    for (const group of ['unstaged', 'staged'] as const) {
      if (group === 'staged') git(root, 'add', '--', path)
      const entry = (await changes.status()).entries.find(entry => entry.group === group && entry.path === path)!
      const { version, hunks } = ready(await service.preview(entry, { kind: 'file' }))
      const lines = hunks[0]!.lines
      const atom = lines.find(line => line.text.includes('retries'))!.atomId
      const lineIds = lines.filter(line => line.atomId === atom).map(line => line.id)
      expect(lineIds).toEqual(['-1', '+1'])
      const pick = ready(await service.preview(entry, { kind: 'lines', version, lineIds }))
      expect((await service.apply(pick.token)).kind).toBe('applied')
      expect(blob(root).toString()).toBe(group === 'unstaged' ? initial.replace('= 1\n', '= 3\n') : disk.replace('= 3\n', '= 1\n'))
      expect(await readFile(join(root, path), 'utf8')).toBe(disk)
    }
  }, 30_000)

  test('guards exact versions against same-XY edits, HEAD changes and competing unrelated index changes', async () => {
    const root = await fixture()
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    await writeFile(join(root, path), 'first working\n')
    const first = ready(await service.preview(entry, { kind: 'file' }))
    await writeFile(join(root, path), 'other working\n')
    expect(await service.apply(first.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect((await service.preview(entry, { kind: 'hunk', version: first.version, hunkId: 'h1' })).kind).toBe('unavailable')
    const second = ready(await service.preview(entry, { kind: 'file' }))
    await writeFile(join(root, 'neighbor'), 'competing staged change\n')
    git(root, 'add', '--', 'neighbor')
    const before = await index(root)
    expect((await service.apply(second.token)).kind).toBe('refused')
    expect(await index(root)).toEqual(before)
    const third = ready(await service.preview(entry, { kind: 'file' }))
    const newHead = git(root, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'different head').toString().trim()
    git(root, 'update-ref', 'HEAD', newHead)
    expect((await service.apply(third.token)).kind).toBe('refused')
    expect(await index(root)).toEqual(before)
    expect(blob(root).toString()).toBe('original\n')
  }, 20_000)

  test('never removes another Git lock and cancels an in-flight confirmation without publishing', async () => {
    const root = await fixture()
    await writeFile(join(root, path), 'disk\n')
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    const first = ready(await service.preview(entry, { kind: 'file' }))
    const lock = join(root, '.git/index.lock')
    await writeFile(lock, 'other owner')
    expect(await service.apply(first.token)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/locked/) })
    expect((await readFile(lock)).toString()).toBe('other owner')
    await rm(lock)
    const second = ready(await service.preview(entry, { kind: 'file' }))
    const controller = new AbortController()
    const watcher = watch(join(root, '.git'), (_event, file) => {
      if (file === 'index.lock') controller.abort()
    })
    try {
      expect(await service.apply(second.token, controller.signal)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/cancelled/) })
    } finally { watcher.close() }
    expect(blob(root).toString()).toBe('original\n')
    await expect(readFile(lock)).rejects.toThrow(/ENOENT/)
    expect((await service.preview(entry, { kind: 'file' }, AbortSignal.abort())).kind).toBe('unavailable')
  }, 20_000)

  test('requires live confirmation ownership while holding the real index lock', async () => {
    const root = await fixture()
    const disk = Buffer.from('new worktree bytes\n')
    await writeFile(join(root, path), disk)
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    const lock = join(root, '.git/index.lock')
    const indexPath = join(root, '.git/index')
    const before = await index(root)
    const oid = git(root, 'hash-object', '--', path).toString().trim()
    const object = join(root, '.git/objects', oid.slice(0, 2), oid.slice(2))
    const signal = new AbortController().signal
    const preview = ready(await service.preview(entry, { kind: 'file' }))
    expect(existsSync(object)).toBe(false)
    let lostOwner = false
    expect(await service.apply(preview.token, signal, () => {
      // Keep consent until confirmation actually holds the lock and finishes
      // writing its new blob. The signal itself stays live throughout.
      if (existsSync(lock) && existsSync(object)) lostOwner = true
      return !lostOwner
    })).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/no longer owns/) })
    expect(lostOwner).toBe(true)
    expect(signal.aborted).toBe(false)
    expect(await index(root)).toEqual(before)
    expect(blob(root).toString()).toBe('original\n')
    expect(await readFile(join(root, path))).toEqual(disk)
    await expect(readFile(lock)).rejects.toThrow(/ENOENT/)
    expect((await service.apply(preview.token, signal, () => true)).kind).toBe('refused')

    const locked = ready(await service.preview(entry, { kind: 'file' }))
    await writeFile(lock, 'foreign index lock', { flag: 'wx' })
    expect(await service.apply(locked.token, signal, () => true)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/locked/) })
    expect(await readFile(lock, 'utf8')).toBe('foreign index lock')
    expect(await index(root)).toEqual(before)
    await rm(lock)

    const retry = ready(await service.preview(entry, { kind: 'file' }))
    const ownsUntilPublication = () => readFileSync(indexPath).equals(before)
    expect(await service.apply(retry.token, signal, ownsUntilPublication)).toEqual({ kind: 'applied', oid })
    expect(ownsUntilPublication()).toBe(false)
    expect(blob(root)).toEqual(disk)
  }, 20_000)

  test('refuses attributes, filters, ignored paths, sparse and split configurations; never runs hooks', async () => {
    const root = await fixture()
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    const before = await index(root)
    await writeFile(join(root, path), 'disk\n')
    git(root, 'config', 'filter.probe.clean', 'touch filter-ran; cat')
    git(root, 'config', 'filter.probe.process', 'touch process-ran; exit 1')
    await writeFile(join(root, '.gitattributes'), `${path} filter=probe\n`)
    expect(await service.preview(entry, { kind: 'file' })).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/attributes/) })
    await rm(join(root, '.gitattributes'))
    await writeFile(join(root, '.gitignore'), 'ignored\n')
    await writeFile(join(root, 'ignored'), 'ignored disk\n')
    expect((await service.preview(row('untracked', '?', 'ignored'), { kind: 'file' })).kind).toBe('unavailable')
    for (const key of ['core.sparseCheckout', 'core.splitIndex']) {
      git(root, 'config', key, 'true')
      expect((await service.preview(entry, { kind: 'file' })).kind).toBe('unavailable')
      git(root, 'config', '--unset', key)
    }
    for (const autocrlf of ['true', 'input']) {
      git(root, 'config', '--add', 'core.autocrlf', autocrlf)
      expect(await service.preview(entry, { kind: 'file' })).toMatchObject({
        kind: 'unavailable', notice: expect.stringMatching(/line-ending conversion/),
      })
    }
    // An effective local false overrides a lower-priority configuration (notably Git for Windows' system default).
    git(root, 'config', '--add', 'core.autocrlf', 'false')
    expect(await index(root)).toEqual(before)
    git(root, 'config', 'core.hooksPath', 'hooks-fixture')
    await mkdir(join(root, 'hooks-fixture'))
    for (const hook of ['post-index-change', 'pre-commit', 'post-commit']) {
      const script = join(root, 'hooks-fixture', hook)
      await writeFile(script, '#!/bin/sh\ntouch hook-ran\n')
      if (!windows) await chmod(script, 0o755)
    }
    const preview = ready(await service.preview(entry, { kind: 'file' }))
    expect((await service.apply(preview.token)).kind).toBe('applied')
    for (const marker of ['filter-ran', 'process-ran', 'hook-ran'])
      await expect(readFile(join(root, marker))).rejects.toThrow(/ENOENT/)
  }, 20_000)

  test('refuses cached filters, included config and nonordinary repository scope', async () => {
    const root = await fixture()
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    await writeFile(join(root, '.gitattributes'), `${path} filter=probe\n`)
    git(root, 'add', '--', '.gitattributes')
    await rm(join(root, '.gitattributes'))
    await writeFile(join(root, path), 'disk\n')
    const before = await index(root)
    expect(await service.preview(entry, { kind: 'file' })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/attributes/),
    })
    git(root, 'config', 'include.path', 'unavailable-config')
    expect(await service.preview(entry, { kind: 'file' })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/included/i),
    })
    git(root, 'config', '--unset', 'include.path')
    expect(await index(root)).toEqual(before)
    const linked = join(root, 'linked-checkout')
    git(root, 'worktree', 'add', '--quiet', '--detach', linked)
    const nested = join(root, 'subdir')
    await mkdir(nested)
    for (const dir of [linked, nested]) {
      expect(await createLocalWorkspaceGitIndex(dir).preview(entry, { kind: 'file' })).toMatchObject({
        kind: 'unavailable', notice: expect.stringMatching(/ordinary \.git/),
      })
    }
  }, 20_000)

  test.skipIf(windows)('preserves POSIX index permissions and disallows precise executable-mode changes', async () => {
    const root = await fixture()
    git(root, 'config', 'core.filemode', 'true')
    const indexPath = join(root, '.git/index')
    await chmod(indexPath, 0o640)
    await chmod(join(root, path), 0o755)
    const service = createLocalWorkspaceGitIndex(root)
    const modeChange = ready(await service.preview(row('unstaged', 'M'), { kind: 'file' }))
    expect(modeChange.staged?.mode).toBe('100644')
    expect(modeChange.nextStaged?.mode).toBe('100755')
    expect(modeChange.capabilities).toMatchObject({ hunk: false, lines: false })
    expect((await service.apply(modeChange.token)).kind).toBe('applied')
    expect(git(root, 'ls-files', '--stage', '--', path).toString()).toMatch(/^100755 /)
    expect((await lstat(indexPath)).mode & 0o777).toBe(0o640)
    expect(blob(root).toString()).toBe('original\n')
  })

  test('ignores disk executability for the stage target when core.filemode is false, not for row matching', async () => {
    const root = await fixture()
    git(root, 'config', 'core.filemode', 'false')
    git(root, 'update-index', '--chmod=+x', '--', path)
    git(root, 'commit', '--quiet', '-m', 'executable index entry')
    if (!windows) await chmod(join(root, path), 0o644)
    const disk = 'changed\n'
    await writeFile(join(root, path), disk)
    const observer = createLocalWorkspaceGit(root)
    const entry = (await observer.status()).entries.find(entry => entry.path === path && entry.group === 'unstaged')!
    expect(entry?.basis).toMatchObject({ kind: 'live', worktree: { kind: 'file', mode: '100644' } })
    const service = createLocalWorkspaceGitIndex(root)
    const preview = ready(await service.preview(entry, { kind: 'file' }))
    expect(preview.worktree?.mode).toBe('100644')
    expect(preview.staged?.mode).toBe('100755')
    expect(preview.nextStaged?.mode).toBe('100755')
    expect(preview.capabilities).toMatchObject({ hunk: true, lines: true })
    const selected = ready(await service.preview(entry, {
      kind: 'hunk', hunkId: preview.hunks[0]!.id, version: preview.version,
    }))
    expect(await service.apply(selected.token)).toMatchObject({ kind: 'applied' })
    expect(git(root, 'ls-files', '--stage', '--', path).toString()).toMatch(/^100755 /)
    expect(blob(root).toString()).toBe(disk)

    const newPath = 'new.txt'
    await writeFile(join(root, newPath), 'new content\n')
    if (!windows) await chmod(join(root, newPath), 0o755)
    const newEntry = (await observer.status()).entries.find(entry => entry.path === newPath)!
    const addition = ready(await service.preview(newEntry, { kind: 'file' }))
    expect(addition.nextStaged?.mode).toBe('100644')
    expect(await service.apply(addition.token)).toMatchObject({ kind: 'applied' })
    expect(git(root, 'ls-files', '--stage', '--', newPath).toString()).toMatch(/^100644 /)
  }, 20_000)

  test('detects actual split and skip-worktree index data independently of config', async () => {
    const serviceFor = async () => {
      const root = await fixture()
      await writeFile(join(root, path), 'disk\n')
      return { root, service: createLocalWorkspaceGitIndex(root) }
    }
    const split = await serviceFor()
    git(split.root, 'update-index', '--split-index')
    const splitBefore = await index(split.root)
    expect(await split.service.preview(row('unstaged', 'M'), { kind: 'file' })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/split/i),
    })
    expect(await index(split.root)).toEqual(splitBefore)
    const sparse = await serviceFor()
    git(sparse.root, 'update-index', '--skip-worktree', 'neighbor')
    expect(await sparse.service.preview(row('unstaged', 'M'), { kind: 'file' })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/skip-worktree/i),
    })
  }, 20_000)

  test('binds a real observation row to exact bytes even if row ID and XY remain the same', async () => {
    const root = await fixture()
    const observer = createLocalWorkspaceGit(root)
    const service = createLocalWorkspaceGitIndex(root)
    await writeFile(join(root, path), 'first disk\n')
    const stale = (await observer.status()).entries.find(entry => entry.path === path)!
    expect(stale.basis?.kind).toBe('live')
    await writeFile(join(root, path), 'other disk\n')
    const live = (await observer.status()).entries.find(entry => entry.path === path)!
    expect(live.id).toBe(stale.id)
    expect(live.status).toBe(stale.status)
    expect(await service.preview(stale, { kind: 'file' })).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/stale/) })
    const preview = ready(await service.preview(live, { kind: 'file' }))
    expect((await service.apply(preview.token)).kind).toBe('applied')
    const staged = (await observer.status()).entries.find(entry => entry.path === path)!
    const reverse = ready(await service.preview(staged, { kind: 'file' }))
    expect((await service.apply(reverse.token)).kind).toBe('applied')
    expect(blob(root).toString()).toBe('original\n')
    expect((await readFile(join(root, path))).toString()).toBe('other disk\n')
  }, 20_000)

  test('rejects a real unmerged index even for a different path', async () => {
    const root = await fixture()
    const branch = git(root, 'branch', '--show-current').toString().trim()
    git(root, 'switch', '--quiet', '-c', 'other')
    await writeFile(join(root, 'neighbor'), 'theirs\n')
    git(root, 'commit', '--quiet', '-am', 'other')
    git(root, 'switch', '--quiet', branch)
    await writeFile(join(root, 'neighbor'), 'ours\n')
    git(root, 'commit', '--quiet', '-am', 'main')
    expect(() => git(root, 'merge', '--no-edit', 'other')).toThrow()
    await writeFile(join(root, path), 'disk\n')
    const before = await index(root)
    const service = createLocalWorkspaceGitIndex(root)
    expect(await service.preview(row('unstaged', 'M'), { kind: 'file' })).toMatchObject({
      kind: 'unavailable', notice: expect.stringMatching(/unmerged/i),
    })
    expect(await index(root)).toEqual(before)
  }, 20_000)

  test('refuses intent-to-add, path traversal, symlink/hardlink and replacement checkout', async () => {
    const root = await fixture()
    const service = createLocalWorkspaceGitIndex(root)
    const entry = row('unstaged', 'M')
    await writeFile(join(root, path), 'disk\n')
    const original = ready(await service.preview(entry, { kind: 'file' }))
    expect((await service.preview({ ...entry, path: '../outside' }, { kind: 'file' })).kind).toBe('unavailable')
    if (!windows) {
      await symlink(join(root, path), join(root, 'alias'))
      expect((await service.preview(row('untracked', '?', 'alias'), { kind: 'file' })).kind).toBe('unavailable')
      await rm(join(root, 'alias'))
    }
    // On Windows, a junction tests reparse traversal without requiring file symlink privileges.
    await mkdir(join(root, 'dir'))
    await writeFile(join(root, 'dir', 'nested.txt'), 'nested\n')
    await symlink(join(root, 'dir'), join(root, 'dir-alias'), windows ? 'junction' : 'dir')
    expect((await service.preview(row('untracked', '?', 'dir-alias/nested.txt'), { kind: 'file' })).kind).toBe('unavailable')
    await rm(join(root, 'dir-alias'))
    await link(join(root, path), join(root, 'hard'))
    expect((await service.preview(row('untracked', '?', 'hard'), { kind: 'file' })).kind).toBe('unavailable')
    await rm(join(root, 'hard'))
    await writeFile(join(root, 'intent'), 'intent\n')
    git(root, 'add', '-N', 'intent')
    expect((await service.preview(row('unstaged', 'A', 'intent'), { kind: 'file' })).kind).toBe('unavailable')
    const old = `${root}-replaced`
    roots.push(old)
    await rename(root, old)
    await mkdir(root)
    git(root, 'init', '--quiet', '--template=')
    expect((await service.preview(entry, { kind: 'file' })).kind).toBe('unavailable')
    expect((await service.apply(original.token)).kind).toBe('refused')
  }, 20_000)
})
