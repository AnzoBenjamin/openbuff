import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { link, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalWorkspaceGit } from '../workspace-git'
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
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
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
    const name = process.platform === 'win32' ? '*[odd].txt' : ':(glob)*[odd].txt'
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
  })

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
    await writeFile(join(root, 'module/tracked.txt'), 'dirty submodule\n')
    const port = createLocalWorkspaceGit(root)
    const snapshot = await port.status()
    expect(snapshot.notice).toContain('submodule diff previews are unsupported')
    const entry = snapshot.entries.find(row => row.path === 'module')!
    expect(entry).toBeDefined()
    expect((await port.diff(entry)).notice).toContain('Submodule')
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
