import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { appendFile, link, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalWorkspaceGit } from '../workspace-git'
import { MAX_ENTRIES } from '../workspace-git-observe'
import { supportsWorkspaceFileSymlinks } from './fixtures/workspace-files-capabilities'

const roots: string[] = []
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
})
async function fixture(commit = true) {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-workspace-git-'))
  roots.push(root)
  git(root, 'init', '--quiet', '--template=')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'user.name', 'Fixture')
  await writeFile(join(root, 'tracked.txt'), 'original\n')
  if (commit) {
    git(root, 'add', '--', 'tracked.txt')
    git(root, 'commit', '--quiet', '-m', 'initial')
  }
  return root
}
afterEach(async () => {
  // Git and the Windows filesystem may briefly retain handles after a checkout.
  // Retry cleanup as in the sibling Git fixtures; persistent failures still fail.
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })))
})

describe('local workspace Git observations', () => {
  test('neutralizes configured clean/process filters during navigation', async () => {
    const root = await fixture()
    await writeFile(join(root, '.gitattributes'), 'tracked.txt filter=probe\n')
    git(root, 'config', 'filter.probe.clean', 'echo EXECUTED > filter-ran; cat')
    git(root, 'config', 'filter.probe.process', 'echo EXECUTED > process-ran; exit 1')
    git(root, 'config', 'filter.probe.required', 'true')
    await writeFile(join(root, 'tracked.txt'), 'modified without execution\n')
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toBeUndefined()
    const entry = snapshot.entries.find(row => row.path === 'tracked.txt')!
    expect((await port.diff(entry)).text).toContain('+modified without execution')
    await expect(readFile(join(root, 'filter-ran'))).rejects.toThrow(/ENOENT/)
    await expect(readFile(join(root, 'process-ran'))).rejects.toThrow(/ENOENT/)
  })

  test('refuses a replacement checkout after its first observation', async () => {
    const root = await fixture()
    const port = createLocalWorkspaceGit(root)
    expect((await port.status()).notice).toBeUndefined()
    const original = `${root}-original`
    roots.push(original)
    await rename(root, original)
    await mkdir(root)
    git(root, 'init', '--quiet', '--template=')
    await writeFile(join(root, 'imposter'), 'different checkout')
    const result = await port.status()
    expect(result.entries).toEqual([])
    expect(result.notice).toContain('checkout changed')
  })

  test('constructs lazily before the project directory exists', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'openbuff-lazy-git-'))
    roots.push(parent)
    const root = join(parent, 'not-created-yet')
    const port = createLocalWorkspaceGit(root)
    await mkdir(root)
    git(root, 'init', '--quiet', '--template=')
    const snapshot = await port.status()
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.entries).toEqual([])
  })

  test('separates staged and unstaged versions and leaves the index unchanged', async () => {
    const root = await fixture()
    await writeFile(join(root, 'tracked.txt'), 'staged\n')
    git(root, 'add', '--', 'tracked.txt')
    await writeFile(join(root, 'tracked.txt'), 'working\n')
    const index = await readFile(join(root, '.git/index'))
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.observedAt).toBeGreaterThan(0)
    expect(snapshot.entries.map(row => row.group).sort()).toEqual(['staged', 'unstaged'])
    const staged = snapshot.entries.find(row => row.group === 'staged')!
    const unstaged = snapshot.entries.find(row => row.group === 'unstaged')!
    expect(staged.id).not.toBe(unstaged.id)
    expect((await port.diff(staged)).text).toContain('+staged')
    expect((await port.diff(unstaged)).text).toContain('+working')
    expect(await readFile(join(root, '.git/index'))).toEqual(index)
  })

  test('refuses a same-status re-stage while retaining the selection id', async () => {
    const root = await fixture()
    const port = createLocalWorkspaceGit(root)
    await writeFile(join(root, 'tracked.txt'), 'staged A\n')
    git(root, 'add', '--', 'tracked.txt')
    const first = (await port.status()).entries[0]!
    const firstDiff = await port.diff(first)
    expect(firstDiff.text).toContain('+staged A')
    expect(firstDiff.revision).toBe(first.basis?.revision)
    expect(firstDiff.basis).toEqual(first.basis)
    await writeFile(join(root, 'tracked.txt'), 'staged B\n')
    git(root, 'add', '--', 'tracked.txt')
    const stale = await port.diff(first)
    expect(stale).toEqual({ text: '', truncated: false, notice: expect.stringContaining('stale') })
    const next = (await port.status()).entries[0]!
    expect(next.id).toBe(first.id)
    expect(next.basis?.revision).not.toBe(first.basis?.revision)
    expect((await port.diff(next)).text).toContain('+staged B')
  })

  test('binds both unstaged sides, untracked bytes beyond the preview, and HEAD', async () => {
    const root = await fixture()
    const port = createLocalWorkspaceGit(root)
    const path = join(root, 'tracked.txt')
    const extra = join(root, 'extra.txt')
    const prefix = 'x'.repeat(300_000)
    await writeFile(path, 'working A\n')
    await writeFile(extra, `${prefix}A`)
    let snapshot = await port.status()
    const work = snapshot.entries.find(row => row.group === 'unstaged')!
    const untracked = snapshot.entries.find(row => row.group === 'untracked')!
    await writeFile(path, 'working B\n')
    await writeFile(extra, `${prefix}B`)
    expect((await port.diff(work)).notice).toContain('stale')
    expect((await port.diff(untracked)).notice).toContain('stale')
    await writeFile(path, 'indexed A\n')
    git(root, 'add', '--', 'tracked.txt')
    await writeFile(path, 'working C\n')
    snapshot = await port.status()
    const unstaged = snapshot.entries.find(row => row.group === 'unstaged')!
    await writeFile(path, 'indexed B\n')
    git(root, 'add', '--', 'tracked.txt')
    await writeFile(path, 'working C\n')
    expect((await port.diff(unstaged)).notice).toContain('stale')
    const staged = (await port.status()).entries.find(row => row.group === 'staged')!
    git(root, 'commit', '--quiet', '--only', '--allow-empty', '-m', 'move HEAD without changing its tree or index')
    const moved = (await port.status()).entries.find(row => row.group === 'staged')!
    expect(moved).toMatchObject({ id: staged.id, status: staged.status })
    expect(moved.basis?.revision).not.toBe(staged.basis?.revision)
    expect((await port.diff(staged)).notice).toContain('stale')
  })

  test('keeps intent-to-add as an unstaged row with its actual index entry', async () => {
    const root = await fixture()
    const path = 'intent.txt'
    await writeFile(join(root, path), 'intent contents\n')
    git(root, 'add', '-N', '--', path)
    const port = createLocalWorkspaceGit(root)
    const row = (await port.status()).entries.find(entry => entry.path === path)!
    const [, oid] = git(root, 'ls-files', '--stage', '--', path).split(' ')
    expect(row).toMatchObject({ group: 'unstaged', status: 'A', basis: { intentToAdd: true, index: [{ stage: 0, oid }] } })
    expect((await port.diff(row)).text).toContain('+intent contents')
    git(root, 'add', '--', path)
    expect((await port.diff(row)).notice).toContain('stale')
  })

  test('compares the explicit ref merge base to captured HEAD, without following moving refs', async () => {
    const root = await fixture()
    const port = createLocalWorkspaceGit(root)
    const base = git(root, 'rev-parse', 'HEAD').trim()
    git(root, 'checkout', '--quiet', '-b', 'comparison-ref')
    await writeFile(join(root, 'ref-only.txt'), 'not on HEAD\n')
    git(root, 'add', '--', 'ref-only.txt')
    git(root, 'commit', '--quiet', '-m', 'ref side')
    const refRevision = git(root, 'rev-parse', 'HEAD').trim()
    git(root, 'checkout', '--quiet', '-b', 'captured-head', base)
    git(root, 'mv', '--', 'tracked.txt', 'renamed.txt')
    git(root, 'commit', '--quiet', '-m', 'HEAD side')
    const target = git(root, 'rev-parse', 'HEAD').trim()
    await writeFile(join(root, 'renamed.txt'), 'never include worktree bytes\n')
    const snapshot = await port.compare!('comparison-ref')
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.comparison).toEqual({ ref: 'comparison-ref', refRevision, base, target })
    expect(snapshot.entries).toHaveLength(1)
    const entry = snapshot.entries[0]!
    expect(entry).toMatchObject({ group: 'comparison', path: 'renamed.txt', previousPath: 'tracked.txt' })
    git(root, 'branch', '-f', 'comparison-ref', 'HEAD')
    git(root, 'commit', '--quiet', '-am', 'HEAD moves again')
    const diff = await port.diff(entry)
    expect(diff.notice).toBeUndefined()
    expect(diff.text).toContain('rename from tracked.txt')
    expect(diff.text).not.toContain('never include')
    expect(diff).toMatchObject({ base, target, revision: entry.basis?.revision, basis: entry.basis })
    for (const ref of ['--help', 'HEAD~1', '@{-1}', 'comparison-ref^{tree}', 'missing']) {
      expect((await port.compare!(ref)).entries).toEqual([])
      expect((await port.compare!(ref)).notice).toBeTruthy()
    }
  })

  test('does not include a sensitive descendant when a comparison path changed to a directory', async () => {
    const root = await fixture()
    git(root, 'branch', 'comparison-base')
    await rm(join(root, 'tracked.txt'))
    await mkdir(join(root, 'tracked.txt'))
    await writeFile(join(root, 'tracked.txt/.env'), 'sensitive descendant\n')
    git(root, 'add', '-Af', '--', 'tracked.txt')
    git(root, 'commit', '--quiet', '-m', 'replace file with directory')
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.compare!('comparison-base')
    const row = snapshot.entries.find(entry => entry.path === 'tracked.txt')!
    expect(row.status).toBe('D')
    expect((await port.diff(row)).text).not.toContain('sensitive descendant')
    const protectedRow = snapshot.entries.find(entry => entry.path === 'tracked.txt/.env')!
    expect((await port.diff(protectedRow)).notice).toContain('Sensitive')
  })

  test('reads bounded rename-following history and blame from HEAD, not from disk', async () => {
    const root = await fixture()
    const port = createLocalWorkspaceGit(root)
    const original = git(root, 'rev-parse', 'HEAD').trim()
    git(root, 'mv', '--', 'tracked.txt', 'renamed.txt')
    git(root, 'commit', '--quiet', '-m', 'rename tracked file')
    const head = git(root, 'rev-parse', 'HEAD').trim()
    await writeFile(join(root, 'renamed.txt'), 'unsaved to HEAD\n')
    const history = await port.history!('renamed.txt')
    expect(history).toMatchObject({ revision: head, truncated: false })
    expect(history.notice).toBeUndefined()
    expect(history.text).toContain('rename tracked file')
    expect(history.text).toContain(original)
    const blame = await port.blame!('renamed.txt')
    expect(blame).toMatchObject({ revision: head, truncated: false })
    expect(blame.notice).toBeUndefined()
    expect(blame.text).toContain(original.slice(0, 12))
    expect(blame.text).toContain('original')
    expect(blame.text).not.toContain('unsaved to HEAD')
    expect((await port.blame!('../external')).notice).toContain('invalid change path')
  })

  test('caps blame by line count and refuses binary committed contents', async () => {
    const root = await fixture()
    await writeFile(join(root, 'tracked.txt'), 'a\n'.repeat(2000) + 'last line\n')
    await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]))
    git(root, 'add', '--', 'tracked.txt', 'binary')
    git(root, 'commit', '--quiet', '-m', 'bounded blame fixtures')
    const port = createLocalWorkspaceGit(root)
    const blame = await port.blame!('tracked.txt')
    expect(blame).toMatchObject({ truncated: true, notice: expect.stringContaining('2000') })
    expect(blame.text).not.toContain('last line')
    expect((await port.blame!('binary')).notice).toContain('binary')
  })

  test('a capped status marks the entire inventory incomplete while the selected diff remains readable', { timeout: 15_000 }, async () => {
    const root = await fixture()
    await writeFile(join(root, 'tracked.txt'), 'staged\n')
    git(root, 'add', '--', 'tracked.txt')
    const port = createLocalWorkspaceGit(root)
    expect((await port.status()).incomplete).toBe(false)
    for (let first = 0; first < MAX_ENTRIES; first += 40) {
      await Promise.all(Array.from({ length: Math.min(40, MAX_ENTRIES - first) }, (_, n) =>
        writeFile(join(root, `untracked-${first + n}.txt`), '')))
    }
    const snapshot = await port.status()
    expect(snapshot.entries).toHaveLength(MAX_ENTRIES)
    expect(snapshot.incomplete).toBe(true)
    expect(snapshot.notice).toContain(`Showing ${MAX_ENTRIES} of ${MAX_ENTRIES + 1}`)
    const diff = await port.diff(snapshot.entries.find(entry => entry.path === 'tracked.txt')!)
    expect(diff.truncated).toBe(false)
    expect(diff.text).toContain('+staged')
  })

  test('accepts real U+FFFD names and isolates unsupported pathname bytes', async () => {
    const root = await fixture()
    const valid = 'real-\ufffd.txt'
    await writeFile(join(root, valid), 'valid UTF-8\n')
    if (process.platform === 'linux') {
      await writeFile(Buffer.concat([Buffer.from(`${root}/bad-`), Buffer.from([0xff]), Buffer.from('.txt')]), 'unsupported\n')
    }
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.entries.map(row => row.path)).toEqual([valid])
    expect((await port.diff(snapshot.entries[0]!)).text).toBe('valid UTF-8\n')
    if (process.platform === 'linux') {
      expect(snapshot.notice).toContain('unsupported pathname')
      expect(snapshot.incomplete).toBe(true)
    }
  })

  test('refuses incomplete repository configuration before status', async () => {
    const root = await fixture()
    await appendFile(join(root, '.git/config'), `\n[filter "probe"]\n\tclean = ${'x'.repeat(70_000)}\n`)
    await writeFile(join(root, 'tracked.txt'), 'working\n')
    const status = await createLocalWorkspaceGit(root).status()
    expect(status.entries).toEqual([])
    expect(status.notice).toContain('configuration exceeded')
  })

  test('parses rename pairs with spaces and newlines without losing the following untracked entry', async () => {
    const root = await fixture()
    const old = process.platform === 'win32' ? 'old name with newline.txt' : 'old name\nwith newline.txt'
    const next = process.platform === 'win32' ? 'new name with newline.txt' : 'new name\nwith newline.txt'
    await writeFile(join(root, old), 'rename content\n')
    git(root, 'add', '--', old)
    git(root, 'commit', '--quiet', '-m', 'odd name')
    git(root, 'mv', '--', old, next)
    await writeFile(join(root, next), 'changed after rename\n')
    const untrackedName = process.platform === 'win32' ? 'untracked name' : 'untracked\nname'
    await writeFile(join(root, untrackedName), 'preview\n')
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.entries).toContainEqual(expect.objectContaining({ path: next, previousPath: old, group: 'staged', status: 'R' }))
    expect(snapshot.entries).toContainEqual(expect.objectContaining({ path: next, group: 'unstaged', status: 'M' }))
    const untracked = snapshot.entries.find(row => row.group === 'untracked')!
    expect(untracked.path).toBe(untrackedName)
    expect((await port.diff(untracked)).text).toBe('preview\n')
    const renameDiff = await port.diff(snapshot.entries.find(row => row.group === 'staged')!)
    expect(renameDiff.text).toContain('rename content')
  })

  test('handles unborn HEAD and literal Git pathspec metacharacters', async () => {
    const root = await fixture(false)
    const name = process.platform === 'win32' ? '[odd].txt' : ':(glob)*[odd].txt'
    await writeFile(join(root, name), 'literal content\n')
    git(root, '--literal-pathspecs', 'add', '--', name)
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toBeUndefined()
    const entry = snapshot.entries.find(row => row.path === name)!
    expect(entry.group).toBe('staged')
    const diff = await port.diff(entry)
    expect(diff.notice).toBeUndefined()
    expect(diff.text).toContain('+literal content')
    expect(diff.text).not.toContain('original')
  })

  test('supports a linked worktree and refuses a nested project scope', async () => {
    const root = await fixture()
    const linked = join(root, 'linked')
    git(root, 'worktree', 'add', '--quiet', '-b', 'linked-test', linked)
    await writeFile(join(linked, 'tracked.txt'), 'linked change\n')
    const snapshot = await createLocalWorkspaceGit(linked).status()
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.entries[0]?.path).toBe('tracked.txt')
    await mkdir(join(root, 'nested'))
    await writeFile(join(root, 'outside.txt'), 'outside\n')
    const nested = await createLocalWorkspaceGit(join(root, 'nested')).status()
    expect(nested.entries).toEqual([])
    expect(nested.notice).toContain('nested project scope')
  })

  test('rejects forged, stale and outside-project entries', async () => {
    const root = await fixture()
    await writeFile(join(root, 'new.txt'), 'new\n')
    const port = createLocalWorkspaceGit(root)
    const entry = (await port.status()).entries[0]!
    for (const path of ['../secret', '/etc/passwd', 'folder/../../secret']) {
      expect((await port.diff({ ...entry, path })).notice).toContain('invalid change path')
    }
    expect((await port.diff({ ...entry, status: 'A' })).notice).toContain('stale')
    expect((await port.diff({ ...entry, id: 'forged' })).text).toBe('')
    await rm(join(root, 'new.txt'))
    expect((await port.diff(entry)).notice).toContain('stale')
  })

  test.skipIf(!supportsWorkspaceFileSymlinks)('does not preview an untracked symlink outside the project', async () => {
    const root = await fixture()
    const outside = await mkdtemp(join(tmpdir(), 'openbuff-git-outside-'))
    roots.push(outside)
    await writeFile(join(outside, 'secret'), 'private bytes')
    await symlink(join(outside, 'secret'), join(root, 'link'))
    const port = createLocalWorkspaceGit(root)
    const entry = (await port.status()).entries.find(row => row.path === 'link')!
    const result = await port.diff(entry)
    expect(result.text).toBe('')
    expect(result.notice).toBeTruthy()
  })

  test('reports conflicts separately', async () => {
    const root = await fixture()
    const branch = git(root, 'branch', '--show-current').trim()
    git(root, 'checkout', '--quiet', '-b', 'other')
    await writeFile(join(root, 'tracked.txt'), 'other\n')
    git(root, 'commit', '--quiet', '-am', 'other')
    git(root, 'checkout', '--quiet', branch)
    await writeFile(join(root, 'tracked.txt'), 'main\n')
    git(root, 'commit', '--quiet', '-am', 'main')
    try { git(root, 'merge', '--no-edit', 'other') } catch { /* Expected conflict. */ }
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.entries).toHaveLength(1)
    expect(snapshot.entries[0]?.group).toBe('conflict')
    expect((await port.diff(snapshot.entries[0]!)).text).toContain('tracked.txt')
  })

  test('labels bounded diff and untracked previews', async () => {
    const root = await fixture()
    await writeFile(join(root, 'tracked.txt'), 'large line\n'.repeat(30_000))
    await writeFile(join(root, 'large.txt'), 'preview line\n'.repeat(30_000))
    const port = createLocalWorkspaceGit(root)
    for (const entry of (await port.status()).entries) {
      const result = await port.diff(entry)
      expect(result.truncated).toBe(true)
      expect(result.notice).toContain('truncated')
      expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(128 * 1024)
    }
  })

  test('labels binary untracked files and caps entries', async () => {
    const root = await fixture()
    await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]))
    const port = createLocalWorkspaceGit(root)
    expect((await port.diff((await port.status()).entries[0]!)).notice).toContain('Binary')
    await Promise.all(Array.from({ length: 1001 }, (_, i) => writeFile(join(root, `file-${i}`), 'x')))
    const snapshot = await port.status()
    expect(snapshot.entries).toHaveLength(1000)
    expect(snapshot.notice).toContain('1002')
  }, 20_000) // Includes creating and observing 1,001 real files on native runners.

  test('returns notices for failed Git and pre-aborted requests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openbuff-not-git-'))
    roots.push(root)
    const failed = await createLocalWorkspaceGit(root).status()
    expect(failed.entries).toEqual([])
    expect(failed.notice).toContain('failed')
    const controller = new AbortController()
    controller.abort()
    const port = createLocalWorkspaceGit(await fixture())
    expect((await port.status(controller.signal)).notice).toContain('cancelled')
    expect((await port.diff({ id: 'fake', path: 'tracked.txt', group: 'unstaged', status: 'M' }, controller.signal)).notice).toContain('cancelled')
  })

  test('cancels an observation after it starts', async () => {
    const root = await fixture()
    const controller = new AbortController()
    const pending = createLocalWorkspaceGit(root).status(controller.signal)
    controller.abort()
    expect((await pending).notice).toContain('cancelled')
  })

  test('refuses tracked secrets, including rename sources, but allows environment templates', async () => {
    const root = await fixture()
    for (const name of ['.env', 'credentials.json', '.env.example'])
      await writeFile(join(root, name), 'initial\n')
    git(root, 'add', '-f', '--', '.env', 'credentials.json', '.env.example')
    git(root, 'commit', '--quiet', '-m', 'fixtures')
    for (const name of ['.env', 'credentials.json', '.env.example'])
      await writeFile(join(root, name), 'changed\n')
    const port = createLocalWorkspaceGit(root)
    for (const entry of (await port.status()).entries) {
      const result = await port.diff(entry)
      if (entry.path === '.env.example') expect(result.text).toContain('+changed')
      else {
        expect(result.text).toBe('')
        expect(result.notice).toContain('Sensitive')
      }
    }
    git(root, 'add', '-f', '--', '.env', 'credentials.json')
    for (const entry of (await port.status()).entries.filter(row => row.group === 'staged'))
      expect((await port.diff(entry)).notice).toContain('Sensitive')
    git(root, 'reset', '--hard', '--quiet', 'HEAD')
    git(root, 'mv', '--', '.env', 'ordinary.txt')
    const renamed = (await port.status()).entries.find(row => row.path === 'ordinary.txt')!
    expect(renamed.previousPath).toBe('.env')
    expect((await port.diff(renamed)).notice).toContain('Sensitive')
  })

  test('refuses tracked hardlinks, allows deletions, and reports symlink metadata when supported', async () => {
    const root = await fixture()
    await writeFile(join(root, 'alias'), 'linked bytes\n')
    await rm(join(root, 'tracked.txt'))
    await link(join(root, 'alias'), join(root, 'tracked.txt'))
    const port = createLocalWorkspaceGit(root)
    let entry = (await port.status()).entries.find(row => row.path === 'tracked.txt')!
    expect((await port.diff(entry)).notice).toContain('single-link')
    await rm(join(root, 'tracked.txt'))
    entry = (await port.status()).entries.find(row => row.path === 'tracked.txt')!
    expect((await port.diff(entry)).text).toContain('-original')
    if (supportsWorkspaceFileSymlinks) {
      await symlink('missing-target', join(root, 'tracked.txt'))
      entry = (await port.status()).entries.find(row => row.path === 'tracked.txt')!
      const metadata = await port.diff(entry)
      expect(metadata.notice).toBeUndefined()
      expect(metadata.text).toContain('missing-target')
    }
  })

  test('lists dirty submodules and labels unsupported previews', async () => {
    const root = await fixture()
    const source = await fixture()
    git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', source, 'module')
    git(root, 'commit', '--quiet', '-am', 'submodule')
    const moduleRoot = join(root, 'module')
    await writeFile(join(moduleRoot, '.gitattributes'), 'tracked.txt filter=module-probe\n')
    git(moduleRoot, 'config', 'filter.module-probe.clean', 'echo EXECUTED > module-filter-ran; cat')
    await writeFile(join(moduleRoot, 'tracked.txt'), 'dirty submodule\n')
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toContain('submodule diff previews are unsupported')
    const entry = snapshot.entries.find(row => row.path === 'module')!
    expect(entry).toBeDefined()
    expect((await port.diff(entry)).notice).toContain('Submodule')
    await expect(readFile(join(moduleRoot, 'module-filter-ran'))).rejects.toThrow(/ENOENT/)
  })

  test('ignores configured external diff and text conversion commands', async () => {
    const root = await fixture()
    await writeFile(join(root, '.gitattributes'), '*.txt diff=unsafe\n')
    git(root, 'config', 'diff.unsafe.command', 'nonexistent-external-diff')
    git(root, 'config', 'diff.unsafe.textconv', 'nonexistent-textconv')
    git(root, 'config', 'core.fsmonitor', 'nonexistent-fsmonitor')
    await writeFile(join(root, 'tracked.txt'), 'safe built-in diff\n')
    const port = createLocalWorkspaceGit(root)
    const entry = (await port.status()).entries.find(row => row.path === 'tracked.txt')!
    const result = await port.diff(entry)
    expect(result.notice).toBeUndefined()
    expect(result.text).toContain('+safe built-in diff')
  })
})
