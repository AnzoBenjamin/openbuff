import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalWorkspaceGit } from '../workspace-git'

const roots: string[] = []
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
}).trim()
const tmp = async () => {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-git-scopes-'))
  roots.push(root)
  return root
}
async function fixture(commit = true, format: 'sha1' | 'sha256' = 'sha1') {
  const root = await tmp()
  git(root, 'init', '--quiet', '--template=', `--object-format=${format}`)
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'user.name', 'Fixture')
  if (commit) {
    for (const path of ['tracked', 'reverted', 'deleted', 'recreated', 'replaced']) await writeFile(join(root, path), `HEAD ${path}\n`)
    git(root, 'add', '--all')
    git(root, 'commit', '--quiet', '-m', 'root')
  }
  return { root, port: createLocalWorkspaceGit(root) }
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })))
})

test('Combined compares HEAD to captured disk once per literal path, not index to disk', async () => {
  const { root, port } = await fixture()
  for (const path of ['tracked', 'reverted']) await writeFile(join(root, path), 'staged middle\n')
  git(root, 'add', '--', 'tracked', 'reverted')
  await writeFile(join(root, 'tracked'), 'working target\n')
  await writeFile(join(root, 'reverted'), 'HEAD reverted\n')
  git(root, 'rm', '--quiet', '--', 'deleted', 'recreated')
  await writeFile(join(root, 'recreated'), 'recreated on disk\n')
  await rm(join(root, 'replaced'))
  await mkdir(join(root, 'replaced'))
  await writeFile(join(root, 'replaced', 'child'), 'child bytes\n')
  const literal = process.platform === 'win32' ? '[odd].txt' : ':(glob)*[odd].txt'
  await writeFile(join(root, literal), 'untracked literal\n')
  await writeFile(join(root, '.gitignore'), 'ignored\nrecreated\n')
  await writeFile(join(root, 'ignored'), 'ignored data\n')
  await writeFile(join(root, 'intent'), 'intent files are on disk\n')
  git(root, 'add', '-N', '--', 'intent')
  await writeFile(join(root, 'staged-only'), 'staged and then removed\n')
  git(root, 'add', '--', 'staged-only')
  await rm(join(root, 'staged-only'))
  const before = await readFile(join(root, '.git/index'))
  const head = git(root, 'rev-parse', 'HEAD')
  const snapshot = await port.combined!()
  expect(snapshot).toMatchObject({ combined: { head } })
  expect(snapshot.notice).toBeUndefined()
  expect(Object.fromEntries(snapshot.entries.map(row => [row.path, row.status]))).toEqual({
    '.gitignore': 'A', deleted: 'D', intent: 'A', recreated: 'M', replaced: 'D', 'replaced/child': 'A', tracked: 'M', [literal]: 'A',
  })
  const rows = new Map(snapshot.entries.map(row => [row.path, row]))
  const tracked = rows.get('tracked')!
  const patch = await port.diff(tracked)
  expect(tracked).toMatchObject({ group: 'combined', basis: { kind: 'combined', head, before: { mode: '100644' }, worktree: { kind: 'file' } } })
  expect(patch).toMatchObject({ base: head, target: expect.stringMatching(/^sha256:/), revision: tracked.basis?.revision })
  expect(patch.text).toContain('-HEAD tracked\n+working target\n')
  expect(patch.text).not.toContain('staged middle')
  expect((await port.diff(rows.get('deleted')!)).text).toContain('-HEAD deleted')
  expect((await port.diff(rows.get('replaced')!)).text).not.toContain('child bytes')
  expect((await port.diff(rows.get(literal)!)).text).toContain('+untracked literal')
  expect((await port.diff(rows.get('recreated')!)).text).toContain('+recreated on disk')
  expect(await readFile(join(root, '.git/index'))).toEqual(before)
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head)
}, 20_000) // Multiple full Git observations and previews on native runners.

test('Combined binds exact worktree tail, HEAD, index and configuration even when status is unchanged', async () => {
  const { root, port } = await fixture()
  const observe = async () => (await port.combined!()).entries.find(row => row.path === 'tracked')!
  const expectStale = async (row: Awaited<ReturnType<typeof observe>>) => {
    expect((await port.diff(row)).notice).toContain('stale')
    const next = await observe()
    expect(next.id).toBe(row.id)
    expect(next.basis?.revision).not.toBe(row.basis?.revision)
  }
  const prefix = 'large working line\n'.repeat(12_000)
  await writeFile(join(root, 'tracked'), `${prefix}A`)
  const first = await observe()
  expect(await port.diff(first)).toMatchObject({ truncated: true, notice: expect.stringContaining('128 KiB') })
  await writeFile(join(root, 'tracked'), `${prefix}B`)
  await expectStale(first)
  const second = await observe()
  git(root, 'update-index', '--assume-unchanged', 'recreated')
  await expectStale(second)
  const third = await observe()
  git(root, 'config', 'core.quotePath', 'false')
  await expectStale(third)
  const fourth = await observe()
  git(root, 'commit', '--quiet', '--allow-empty', '-m', 'same tree, now a different HEAD')
  await expectStale(fourth)
}, 20_000)

test('Combined uses raw content and mode, not Git filters, ignore-stat flags or inherited Git settings', async () => {
  const { root, port } = await fixture()
  git(root, 'update-index', '--assume-unchanged', 'tracked')
  git(root, 'config', 'core.autocrlf', 'true')
  git(root, 'config', 'filter.probe.clean', 'echo EXECUTED > filter-ran; cat')
  await writeFile(join(root, '.gitattributes'), 'tracked filter=probe text\n')
  await writeFile(join(root, 'tracked'), 'HEAD tracked\r\n')
  await writeFile(join(root, '.env'), 'sensitive bytes\n')
  await writeFile(join(root, 'binary'), Buffer.from([0, 1, 2]))
  if (process.platform !== 'win32') await chmod(join(root, 'reverted'), 0o755)
  const old = process.env.GIT_INDEX_FILE
  process.env.GIT_INDEX_FILE = join(root, 'not-this-index')
  try {
    const snapshot = await port.combined!()
    expect(snapshot.notice).toContain('Sensitive')
    const tracked = snapshot.entries.find(row => row.path === 'tracked')!
    expect((await port.diff(tracked)).text).toContain('-HEAD tracked\n+HEAD tracked\r\n')
    const binary = snapshot.entries.find(row => row.path === 'binary')!
    expect((await port.diff(binary)).notice).toContain('Binary')
    if (process.platform !== 'win32') {
      const mode = snapshot.entries.find(row => row.path === 'reverted')!
      expect((await port.diff(mode)).text).toContain('old mode 100644\nnew mode 100755')
    }
    expect(snapshot.entries.some(row => row.path === '.env')).toBe(false)
  } finally {
    if (old === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = old
  }
  await expect(readFile(join(root, 'filter-ran'))).rejects.toThrow(/ENOENT/)
})

test('Combined identifies an unborn baseline and Commit refuses unborn HEAD', async () => {
  const { root, port } = await fixture(false)
  await writeFile(join(root, 'unborn'), 'empty baseline\n')
  const combined = await port.combined!()
  expect(combined).toMatchObject({ combined: { head: null }, entries: [{ path: 'unborn', group: 'combined', status: 'A' }] })
  expect((await port.diff(combined.entries[0]!)).base).toBe('empty-tree')
  expect(await port.commit!('HEAD')).toMatchObject({ entries: [], notice: expect.stringContaining('unborn') })
})

for (const format of ['sha1', 'sha256'] as const) {
  test(`Commit uses an immutable empty baseline for a ${format} root without writing objects or running filters`, async () => {
    const { root, port } = await fixture(false, format)
    const script = 'script [i].txt'
    const binary = 'binary data'
    await writeFile(join(root, script), 'initial contents\n')
    await writeFile(join(root, 'script i.txt'), 'different literal path\n')
    await writeFile(join(root, binary), Buffer.from([0, 1, 2]))
    await writeFile(join(root, '.gitattributes'), '*.txt diff=probe filter=probe\n')
    git(root, 'add', '--all')
    git(root, 'update-index', '--chmod=+x', '--', script)
    git(root, 'commit', '--quiet', '-m', 'initial')
    const target = git(root, 'rev-parse', 'HEAD')
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'later HEAD')
    const head = git(root, 'rev-parse', 'HEAD')
    // A graft must not turn a stored root into a parent-based diff.
    git(root, 'config', 'advice.graftFileDeprecated', 'false')
    await mkdir(join(root, '.git', 'info'), { recursive: true })
    await writeFile(join(root, '.git', 'info', 'grafts'), `${target} ${head}\n`)
    for (const [key, command] of [
      ['diff.probe.command', 'echo EXTERNAL > driver-ran'],
      ['diff.probe.textconv', 'echo TEXTCONV > driver-ran'],
      ['filter.probe.clean', 'echo CLEAN > driver-ran'],
      ['filter.probe.process', 'echo PROCESS > driver-ran'],
    ] as const) git(root, 'config', key, command)
    await writeFile(join(root, script), 'worktree only\n')
    const index = await readFile(join(root, '.git/index'))
    const objects = () => git(root, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)')
    const before = objects()
    const snapshot = await port.commit!(target)
    expect(snapshot.notice).toBeUndefined()
    expect(snapshot.comparison).toEqual({ kind: 'commit', ref: target, refRevision: target, base: 'empty-tree', target })
    expect(snapshot.entries.map(({ path, status }) => [path, status])).toEqual([
      ['.gitattributes', 'A'], [binary, 'A'], [script, 'A'], ['script i.txt', 'A'],
    ])
    const row = snapshot.entries.find(item => item.path === script)!
    expect(row.basis).toMatchObject({ kind: 'comparison', before: null, after: { mode: '100755' } })
    const patch = await port.diff(row)
    expect(patch).toMatchObject({ base: 'empty-tree', target, basis: row.basis, revision: row.basis?.revision, truncated: false })
    expect(patch.notice).toBeUndefined()
    expect(patch.text).toContain(`diff --git a/${script} b/${script}\nnew file mode 100755\n`)
    expect(patch.text).toContain('--- /dev/null\n')
    expect(patch.text).toContain('+initial contents\n')
    expect(patch.text).not.toMatch(/worktree only|different literal path/)
    const binaryPatch = await port.diff(snapshot.entries.find(item => item.path === binary)!)
    expect(binaryPatch.text).toContain(`Binary files /dev/null and b/${binary} differ`)
    expect(await port.commit!(target, undefined, 1)).toMatchObject({ entries: [], notice: expect.stringContaining('root commit') })
    expect(objects()).toBe(before)
    expect(await readFile(join(root, '.git/index'))).toEqual(index)
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head)
    expect(await readFile(join(root, script), 'utf8')).toBe('worktree only\n')
    await expect(readFile(join(root, 'driver-ran'))).rejects.toThrow(/ENOENT/)
  })
}

test('Commit recognizes an empty root as a valid historical scope with no changes', async () => {
  const { root, port } = await fixture(false)
  git(root, 'commit', '--quiet', '--allow-empty', '-m', 'empty initial commit')
  const target = git(root, 'rev-parse', 'HEAD')
  const snapshot = await port.commit!('HEAD')
  expect(snapshot.notice).toBeUndefined()
  expect(snapshot).toMatchObject({ entries: [], comparison: { kind: 'commit', base: 'empty-tree', target } })
})

test('Commit pins its single parent and selected commit rather than using current HEAD or the index', async () => {
  const { root, port } = await fixture()
  const base = git(root, 'rev-parse', 'HEAD')
  await writeFile(join(root, 'tracked'), 'historical contents\n')
  git(root, 'commit', '--quiet', '-am', 'historical')
  const target = git(root, 'rev-parse', 'HEAD')
  git(root, 'tag', '-a', 'selected', '-m', 'annotation')
  await writeFile(join(root, 'tracked'), 'later HEAD contents\n')
  git(root, 'commit', '--quiet', '-am', 'later')
  await writeFile(join(root, 'tracked'), 'staged contents\n')
  git(root, 'add', '--', 'tracked')
  await writeFile(join(root, 'tracked'), 'worktree contents\n')
  const snapshot = await port.commit!('selected')
  expect(snapshot.notice).toBeUndefined()
  expect(snapshot.comparison).toEqual({ kind: 'commit', ref: 'selected', refRevision: target, base, target })
  expect((await port.commit!(target)).comparison).toMatchObject({ base, target })
  expect((await port.commit!(target, undefined, 1)).comparison).toMatchObject({ base, target, parent: 1 })
  expect((await port.commit!(target, undefined, 2)).notice).toContain('out of range')
  const row = snapshot.entries[0]!
  expect(row).toMatchObject({ path: 'tracked', group: 'comparison', basis: { kind: 'comparison' } })
  git(root, 'tag', '-f', 'selected', 'HEAD')
  const patch = await port.diff(row)
  expect(patch).toMatchObject({ base, target, basis: row.basis, revision: row.basis?.revision })
  expect(patch.text).toContain('-HEAD tracked\n+historical contents\n')
  expect(patch.text).not.toMatch(/later HEAD|staged contents|worktree contents/)
  for (const ref of ['--help', 'HEAD~1', 'HEAD^{tree}', 'missing'])
    expect(await port.commit!(ref)).toMatchObject({ entries: [], notice: expect.any(String) })
  git(root, 'branch', 'selected', target)
  git(root, 'config', 'core.warnAmbiguousRefs', 'false')
  expect(await port.commit!('selected')).toMatchObject({ entries: [], notice: expect.stringContaining('unambiguous') })
  expect((await port.commit!('refs/heads/selected')).comparison).toMatchObject({ base, target })
})

async function mergeFixture() {
  const { root, port } = await fixture(false)
  const middle = 'middle\n'.repeat(8)
  await writeFile(join(root, 'tracked'), `original first\n${middle}original last\n`)
  await writeFile(join(root, 'old name'), 'renamed bytes\n')
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '-m', 'root')
  const branch = git(root, 'branch', '--show-current')
  git(root, 'checkout', '--quiet', '-b', 'other')
  await writeFile(join(root, 'tracked'), `original first\n${middle}other last\n`)
  git(root, 'mv', '--', 'old name', 'new name')
  git(root, 'commit', '--quiet', '-am', 'other branch')
  const second = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '--quiet', branch)
  await writeFile(join(root, 'tracked'), `main first\n${middle}original last\n`)
  git(root, 'commit', '--quiet', '-am', 'main branch')
  const first = git(root, 'rev-parse', 'HEAD')
  git(root, 'merge', '--quiet', '--no-edit', 'other')
  return { root, port, branch, first, second, target: git(root, 'rev-parse', 'HEAD') }
}

test('Commit requires an explicit direct merge parent and binds previews to that selection', async () => {
  const { root, port, first, second, target } = await mergeFixture()
  expect(await port.commit!('HEAD')).toMatchObject({ entries: [], notice: expect.stringMatching(/explicit parent number.*merge commit/) })
  for (const parent of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    expect(await port.commit!('HEAD', undefined, parent)).toMatchObject({ entries: [], notice: expect.stringContaining('1-based integer') })
  expect(await port.commit!('HEAD', undefined, 3)).toMatchObject({ entries: [], notice: expect.stringContaining('out of range') })
  const [one, two] = await Promise.all([port.commit!('HEAD', undefined, 1), port.commit!('HEAD', undefined, 2)])
  expect(one.comparison).toEqual({ kind: 'commit', ref: 'HEAD', refRevision: target, base: first, target, parent: 1 })
  expect(two.comparison).toEqual({ kind: 'commit', ref: 'HEAD', refRevision: target, base: second, target, parent: 2 })
  expect(one.entries.map(({ path, status }) => [path, status])).toEqual([['new name', 'R'], ['tracked', 'M']])
  expect(two.entries.map(({ path, status }) => [path, status])).toEqual([['tracked', 'M']])
  const [rowOne, rowTwo] = [one.entries[1]!, two.entries[0]!]
  expect(rowOne.id).toBe(rowTwo.id)
  expect(rowOne.basis?.revision).not.toBe(rowTwo.basis?.revision)
  git(root, 'commit', '--quiet', '--allow-empty', '-m', 'move the selected ref')
  const [patchOne, patchTwo, rename] = await Promise.all([port.diff(rowOne), port.diff(rowTwo), port.diff(one.entries[0]!)])
  expect(patchOne).toMatchObject({ base: first, target, basis: rowOne.basis })
  expect(patchOne.text).toContain('-original last\n+other last\n')
  expect(patchTwo).toMatchObject({ base: second, target, basis: rowTwo.basis })
  expect(patchTwo.text).toContain('-original first\n+main first\n')
  expect(rename.text).toContain('rename from old name\nrename to new name\n')
  const basis = rowOne.basis!
  if (basis.kind !== 'comparison') throw new Error('Expected comparison basis')
  const forged = { ...rowOne, basis: { ...basis, comparison: { ...basis.comparison, parent: 2 } } }
  expect(await port.diff(forged)).toMatchObject({ text: '', notice: expect.stringContaining('stale') })
  git(root, 'config', 'core.quotePath', 'false')
  expect(await port.diff(rowTwo)).toMatchObject({ text: '', notice: expect.stringContaining('stale') })
}, 30_000) // Windows creates the merge fixture and inspects history through real Git processes.

test('Commit distinguishes unavailable shallow parents from roots and only needs the selected parent', async () => {
  const { root, branch, second, target } = await mergeFixture()
  const clone = await tmp()
  git(clone, '-c', 'protocol.file.allow=always', 'clone', '--quiet', '--depth=1', '--no-single-branch', '--branch', branch, '--no-local', root, '.')
  const port = createLocalWorkspaceGit(clone)
  expect(await port.commit!('HEAD')).toMatchObject({ entries: [], notice: expect.stringContaining('merge commit') })
  expect(await port.commit!('HEAD', undefined, 1)).toMatchObject({ entries: [], notice: expect.stringContaining('parent is unavailable locally') })
  const snapshot = await port.commit!('HEAD', undefined, 2)
  expect(snapshot.comparison).toMatchObject({ base: second, target, parent: 2 })
  expect((await port.diff(snapshot.entries[0]!)).text).toContain('-original first\n+main first\n')
  expect(await port.commit!('refs/remotes/origin/other')).toMatchObject({
    entries: [], notice: expect.stringContaining('parent is unavailable locally'),
  })
}, 30_000) // Windows creates the merge fixture, shallow clone and inspect history through real Git processes.

test('Combined refuses split-index scope and cannot mistake an unavailable HEAD object for unborn', async () => {
  const { root, port } = await fixture()
  git(root, 'update-index', '--split-index')
  expect(await port.combined!()).toMatchObject({ entries: [], notice: expect.stringContaining('Split indexes') })
  git(root, 'update-index', '--no-split-index')
  const actual = git(root, 'rev-parse', 'HEAD')
  const unavailable = 'f'.repeat(actual.length)
  await writeFile(join(root, '.git', 'HEAD'), `${unavailable}\n`)
  for (const result of [await port.combined!(), await port.commit!('HEAD')]) {
    expect(result.entries).toEqual([])
    expect(result.notice).toBeTruthy()
    expect(result.notice).not.toContain('unborn')
  }
})

test('both observations honor cancellation, nested scope and checked configuration refusal', async () => {
  const { root, port } = await fixture()
  const signal = AbortSignal.abort()
  expect((await port.combined!(signal)).notice).toContain('cancelled')
  expect((await port.commit!('HEAD', signal)).notice).toContain('cancelled')
  const nested = join(root, 'nested')
  await mkdir(nested)
  const nestedPort = createLocalWorkspaceGit(nested)
  expect((await nestedPort.combined!()).notice).toContain('nested project')
  expect((await nestedPort.commit!('HEAD')).notice).toContain('nested project')
  git(root, 'config', 'include.path', 'unsupported-include')
  expect((await port.combined!()).notice).toContain('Included Git configuration')
  expect((await port.commit!('HEAD')).notice).toContain('Included Git configuration')
})
