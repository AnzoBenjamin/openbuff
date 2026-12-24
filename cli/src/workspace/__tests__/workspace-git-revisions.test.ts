import { afterEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLocalWorkspaceGit } from '../workspace-git'
import { createLocalWorkspaceGitIndex } from '../workspace-git-index'
import { createGitCheckout } from '../workspace-git-observe'
import { readStashes } from '../workspace-git-revisions'

import type { GitCheckout, GitOutput } from '../workspace-git-observe'

const roots: string[] = []
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_LITERAL_PATHSPECS: '1',
    GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
}).trim()
async function tmp() {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-git-revisions-'))
  roots.push(root)
  return root
}
const tracked = 'tracked [x].txt'
const untracked = process.platform === 'win32' ? 'untracked [x].txt' : ':(glob)*[x]\tline\n.txt'
async function fixture(format: 'sha1' | 'sha256' = 'sha1') {
  const root = await tmp()
  git(root, 'init', '--quiet', '--template=', `--object-format=${format}`)
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'user.name', 'Fixture')
  await writeFile(join(root, tracked), 'original bytes\n')
  await writeFile(join(root, 'tracked x.txt'), 'literal path decoy\n')
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '-m', 'root')
  return { root, port: createLocalWorkspaceGit(root), base: git(root, 'rev-parse', 'HEAD') }
}
async function stashFixture(format: 'sha1' | 'sha256' = 'sha1', includeUntracked = true) {
  const fixtureResult = await fixture(format)
  const { root } = fixtureResult
  await writeFile(join(root, tracked), 'stashed index bytes\n')
  git(root, 'add', '--', tracked)
  await writeFile(join(root, tracked), 'stashed worktree bytes\n')
  if (includeUntracked) await writeFile(join(root, untracked), 'stashed untracked bytes\n')
  git(root, 'stash', 'push', '--quiet', ...(includeUntracked ? ['--include-untracked'] : []), '-m', 'chosen café [label]')
  const oid = git(root, 'rev-parse', 'refs/stash')
  return { ...fixtureResult, oid, indexed: git(root, 'rev-parse', `${oid}^2`),
    third: includeUntracked ? git(root, 'rev-parse', `${oid}^3`) : undefined }
}
/** All repository and disk file bytes, including the index, objects, refs and reflogs. */
async function repositoryBytes(root: string, prefix = ''): Promise<Record<string, Buffer>> {
  const output: Record<string, Buffer> = {}
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) Object.assign(output, await repositoryBytes(root, path))
    else output[path] = await readFile(join(root, path))
  }
  return output
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 })))
})

for (const format of ['sha1', 'sha256'] as const) {
  test(`Stash pins and previews all ${format} components after refs move, without changing repository bytes`, async () => {
    const { root, port, base, oid, indexed, third } = await stashFixture(format)
    expect(await port.stash!(oid, 'worktree')).toMatchObject({ entries: [], notice: expect.stringContaining('previously fetched') })
    const list = await port.stashes!()
    expect(list.notice).toBeUndefined()
    expect(list.entries).toEqual([{ oid, label: expect.stringContaining('chosen café [label]'), date: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) }])
    const components = await Promise.all(['worktree', 'index', 'untracked'].map(component =>
      port.stash!(oid, component as 'worktree' | 'index' | 'untracked')))
    for (const snapshot of components) expect(snapshot.notice).toBeUndefined()
    const [worktree, index, other] = components
    expect(worktree!.comparison).toEqual({ kind: 'stash', stashComponent: 'worktree', ref: oid, refRevision: oid, base, target: oid })
    expect(index!.comparison).toMatchObject({ stashComponent: 'index', base, target: indexed })
    expect(other!.comparison).toMatchObject({ stashComponent: 'untracked', base: 'empty-tree', target: third })
    expect(worktree!.entries.map(row => row.path)).toEqual([tracked])
    expect(index!.entries.map(row => row.path)).toEqual([tracked])
    expect(other!.entries).toMatchObject([{ path: untracked, status: 'A', basis: { before: null } }])
    // Both refs/stash and HEAD move after selection; old immutable rows remain usable.
    await writeFile(join(root, tracked), 'newer stash bytes\n')
    git(root, 'stash', 'push', '--quiet', '-m', 'newer stash')
    git(root, 'commit', '--quiet', '--allow-empty', '-m', 'new HEAD')
    await writeFile(join(root, tracked), 'live staged bytes\n')
    git(root, 'add', '--', tracked)
    await writeFile(join(root, tracked), 'live worktree bytes\n')
    await writeFile(join(root, untracked), 'live untracked bytes\n')
    const before = await repositoryBytes(root)
    const patches = await Promise.all(components.map(snapshot => port.diff(snapshot.entries[0]!)))
    expect(patches[0]).toMatchObject({ base, target: oid, truncated: false })
    for (const patch of patches) expect(patch.notice).toBeUndefined()
    expect(patches[0]!.text).toContain('-original bytes\n+stashed worktree bytes\n')
    expect(patches[1]!.text).toContain('-original bytes\n+stashed index bytes\n')
    expect(patches[2]).toMatchObject({ base: 'empty-tree', target: third, truncated: false })
    expect(patches[2]!.text).toContain('--- /dev/null\n')
    expect(patches[2]!.text).toContain('+stashed untracked bytes\n')
    for (const patch of patches) expect(patch.text).not.toMatch(/live |newer stash|literal path decoy/)
    expect((await port.stash!(oid, 'index')).comparison).toEqual(index!.comparison)
    const currentList = await port.stashes!()
    expect(currentList.entries.map(entry => entry.oid)).toEqual([git(root, 'rev-parse', 'refs/stash'), oid])
    const service = createLocalWorkspaceGitIndex(root)
    for (const snapshot of components) {
      expect(await service.preview(snapshot.entries[0]!, { kind: 'file' })).toMatchObject({
        kind: 'unavailable', notice: expect.stringContaining('live change'),
      })
    }
    expect(await repositoryBytes(root)).toEqual(before)
  }, 20_000)
}

test('Stash refuses missing untracked components, mutable selectors and unlisted full IDs honestly', async () => {
  const { root, port, oid } = await stashFixture('sha1', false)
  await port.stashes!()
  expect(await port.stash!(oid, 'untracked')).toMatchObject({ entries: [], notice: expect.stringContaining('no untracked component') })
  for (const ref of ['refs/stash', 'stash@{0}', `${oid}^2`, oid.slice(0, 12), git(root, 'rev-parse', 'HEAD')]) {
    expect(await port.stash!(ref, 'worktree')).toMatchObject({ entries: [], notice: expect.stringContaining('full commit ID previously fetched') })
  }
  expect(await port.stash!(oid, 'other' as 'index')).toMatchObject({ entries: [], notice: expect.stringContaining('component must be') })
}, 20_000)

test('Stash lists at most 100 NUL-delimited pinned records and reports the bound', async () => {
  const { root, port, oid } = await stashFixture()
  const other = git(root, 'rev-parse', `${oid}^2`)
  for (let i = 0; i < 101; i++)
    git(root, 'update-ref', '-m', `record ${i} with spaces\tand brackets [x]`, 'refs/stash', i % 2 ? oid : other)
  const before = await repositoryBytes(root)
  const result = await port.stashes!()
  expect(result.notice).toContain('first 100 stashes')
  expect(result.entries).toHaveLength(100)
  expect(result.entries[0]).toMatchObject({ oid: other, label: 'record 100 with spaces and brackets [x]' })
  expect(result.entries.every(entry => entry.oid === oid || entry.oid === other)).toBe(true)
  expect(await repositoryBytes(root)).toEqual(before)
}, 20_000)

test('Stash validates actual raw parent topology rather than grafted or replaced revision walks', async () => {
  const { root, port, base, oid, indexed, third } = await stashFixture()
  const tree = git(root, 'rev-parse', `${oid}^{tree}`)
  const commit = (...parents: string[]) => git(root, 'commit-tree', tree, ...parents.flatMap(oid => ['-p', oid]), '-m', 'synthetic stash')
  const wrongBase = commit()
  const wrongIndex = commit(wrongBase)
  const nonRootThird = commit(base)
  const multiParentIndex = commit(base, wrongBase)
  const fakes = [commit(base), commit(base, wrongIndex), commit(base, multiParentIndex), commit(base, indexed, nonRootThird), commit(base, indexed, third!, wrongBase)]
  for (const fake of fakes) {
    git(root, 'update-ref', '-m', 'invalid stash', 'refs/stash', fake)
    expect((await port.stashes!()).entries[0]?.oid).toBe(fake)
    const result = await port.stash!(fake, 'worktree')
    expect(result.entries).toEqual([])
    expect(result.notice).toMatch(/topology|two or three parents/)
  }
  // A graft purporting to fix a malformed index commit must not authorize it.
  await mkdir(join(root, '.git', 'info'), { recursive: true })
  await writeFile(join(root, '.git', 'info', 'grafts'), `${wrongIndex} ${base}\n${third} ${base}\n`)
  git(root, 'config', 'advice.graftFileDeprecated', 'false')
  git(root, 'replace', wrongIndex, indexed)
  git(root, 'update-ref', '-m', 'invalid grafted stash', 'refs/stash', fakes[1]!)
  await port.stashes!()
  expect((await port.stash!(fakes[1]!, 'index')).notice).toContain('topology')
  // Conversely the original root third parent remains a valid empty-tree comparison.
  expect((await port.stash!(oid, 'untracked')).comparison).toMatchObject({ base: 'empty-tree', target: third })
  // Multiple real stash/Git probes can exceed Bun’s default five seconds on Windows runners.
}, 20_000)

test('Stash refuses locally missing stored components without altering index or worktree', async () => {
  const { root, port, oid, indexed } = await stashFixture()
  await port.stashes!()
  await rm(join(root, '.git', 'objects', indexed.slice(0, 2), indexed.slice(2)))
  const before = await repositoryBytes(root)
  expect(await port.stash!(oid, 'index')).toMatchObject({ entries: [], notice: expect.stringContaining('unavailable locally') })
  expect(await repositoryBytes(root)).toEqual(before)
}, 20_000)

async function divergentFixture() {
  const result = await fixture()
  const { root } = result
  git(root, 'checkout', '--quiet', '-b', 'left')
  await writeFile(join(root, 'left only'), 'left endpoint\n')
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '-m', 'left')
  const left = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '--quiet', '-b', 'right', result.base)
  await writeFile(join(root, 'right [x]'), 'right endpoint\n')
  git(root, 'add', '--all')
  git(root, 'commit', '--quiet', '-m', 'right')
  return { ...result, left, right: git(root, 'rev-parse', 'HEAD') }
}

test('Range direct and merge-base scopes differ and preserve pinned endpoints after branch movement', async () => {
  const { root, port, base, left, right } = await divergentFixture()
  const [direct, merged] = await Promise.all([port.range!('left', 'right', 'direct'), port.range!('left', 'right', 'merge-base')])
  expect(direct.notice).toBeUndefined()
  expect(merged.notice).toBeUndefined()
  expect(direct.comparison).toEqual({ kind: 'range', ref: 'left..right', refRevision: left, base: left, target: right })
  expect(merged.comparison).toEqual({ kind: 'range', ref: 'left...right', refRevision: left, base, target: right })
  expect(direct.entries.map(row => [row.path, row.status])).toEqual([['left only', 'D'], ['right [x]', 'A']])
  expect(merged.entries.map(row => [row.path, row.status])).toEqual([['right [x]', 'A']])
  git(root, 'branch', '--force', 'left', right)
  git(root, 'commit', '--quiet', '--allow-empty', '-m', 'right moved')
  await writeFile(join(root, 'right [x]'), 'live index\n')
  git(root, 'add', '--all')
  await writeFile(join(root, 'right [x]'), 'live worktree\n')
  const before = await repositoryBytes(root)
  expect((await port.diff(direct.entries[0]!)).text).toContain('-left endpoint\n')
  const patch = await port.diff(merged.entries[0]!)
  expect(patch).toMatchObject({ base, target: right, truncated: false })
  expect(patch.text).toContain('+right endpoint\n')
  expect(patch.text).not.toContain('live ')
  expect((await port.range!(left, right, 'direct')).comparison).toMatchObject({ base: left, target: right })
  expect(await createLocalWorkspaceGitIndex(root).preview(merged.entries[0]!, { kind: 'file' })).toMatchObject({
    kind: 'unavailable', notice: expect.stringContaining('live change'),
  })
  expect(await repositoryBytes(root)).toEqual(before)
}, 20_000)

test('Range accepts merge-commit endpoints and explicit refs but refuses ambiguity and revision expressions', async () => {
  const { root, port, base, left, right } = await divergentFixture()
  const tree = git(root, 'rev-parse', `${right}^{tree}`)
  const merge = git(root, 'commit-tree', tree, '-p', left, '-p', right, '-m', 'merge endpoint')
  expect((await port.range!(base, merge, 'direct')).comparison).toMatchObject({ base, target: merge })
  git(root, 'tag', '-a', 'chosen', '-m', 'annotation', left)
  expect((await port.range!('chosen', right, 'direct')).comparison).toMatchObject({ base: left, target: right })
  git(root, 'branch', 'chosen', right)
  git(root, 'config', 'core.warnAmbiguousRefs', 'false')
  expect((await port.range!('chosen', right, 'direct')).notice).toContain('unambiguous')
  expect((await port.range!('refs/tags/chosen', 'refs/heads/chosen', 'direct')).comparison).toMatchObject({ base: left, target: right })
  for (const invalid of ['--help', 'HEAD~1', 'HEAD^{tree}', 'left..right', 'left...right', 'stash@{0}', left.slice(0, 10), 'missing', 'a b', 'a\0b', 'f'.repeat(40)]) {
    for (const side of ['base', 'target']) {
      const result = await port.range!(side === 'base' ? invalid : left, side === 'target' ? invalid : right, 'direct')
      expect(result).toMatchObject({ entries: [], notice: expect.any(String) })
    }
  }
  expect((await port.range!(left, right, 'invalid' as 'direct')).notice).toContain('mode must be')
  expect((await port.range!(git(root, 'rev-parse', 'refs/tags/chosen'), right, 'direct')).notice).toContain('tag object ID')
}, 20_000)

test('Range refuses multiple or absent merge bases instead of choosing one arbitrarily', async () => {
  const { root, port, left, right } = await divergentFixture()
  const tree = git(root, 'rev-parse', `${right}^{tree}`)
  const first = git(root, 'commit-tree', tree, '-p', left, '-p', right, '-m', 'criss-cross first')
  const second = git(root, 'commit-tree', tree, '-p', right, '-p', left, '-m', 'criss-cross second')
  const unrelated = git(root, 'commit-tree', tree, '-m', 'unrelated root')
  for (const [a, b] of [[first, second], [left, unrelated]]) {
    expect(await port.range!(a!, b!, 'merge-base')).toMatchObject({ entries: [], notice: expect.stringContaining('exactly one resolved merge base') })
    expect((await port.range!(a!, b!, 'direct')).notice).toBeUndefined()
  }
}, 20_000)

for (const format of ['sha1', 'sha256'] as const) {
  test(`Range handles ${format} roots, and shallow checkouts allow direct endpoints but refuse merge-base`, async () => {
    const { root, port, base } = await fixture(format)
    await writeFile(join(root, tracked), 'next commit bytes\n')
    git(root, 'commit', '--quiet', '-am', 'next')
    const target = git(root, 'rev-parse', 'HEAD')
    const range = await port.range!(base, target, 'direct')
    expect(range.comparison).toMatchObject({ kind: 'range', base, target })
    expect((await port.diff(range.entries[0]!)).text).toContain('-original bytes\n+next commit bytes\n')
    const clone = await tmp()
    git(clone, '-c', 'protocol.file.allow=always', 'clone', '--quiet', '--depth=1', '--no-local', root, '.')
    const shallow = createLocalWorkspaceGit(clone)
    const before = await repositoryBytes(clone)
    expect(await shallow.range!('HEAD', target, 'direct')).toMatchObject({ entries: [], comparison: { base: target, target } })
    expect(await shallow.range!('HEAD', target, 'merge-base')).toMatchObject({ entries: [], notice: expect.stringContaining('shallow') })
    expect(await shallow.range!(base, target, 'direct')).toMatchObject({ entries: [], notice: expect.stringContaining('unavailable locally') })
    expect(await repositoryBytes(clone)).toEqual(before)
  }, 20_000)
}

test('Stash list reports empty checkouts and fails closed on incomplete, invalid and oversized NUL records', async () => {
  const { root, port, base } = await fixture()
  expect(await port.stashes!()).toEqual({ entries: [] })
  const gitCheckout = await createGitCheckout(root)()
  // Inject only the bounded subprocess output boundary; parsing is exercised without module mocks.
  const observed = (bytes: Buffer, truncated = false): GitCheckout => ({ ...gitCheckout,
    run: async (args): Promise<GitOutput> => args[0] === 'reflog' ? { bytes, truncated } : { bytes: Buffer.from(`${base}\n`), truncated: false },
  })
  const records = (...fields: string[]) => Buffer.from(`${fields.join('\0')}\0`)
  for (const bytes of [Buffer.from(`${base}\0label\0` + '2024-01-01'), records(base, 'label', 'extra', '2024-01-01'),
    records('bad oid', 'label', '2024-01-01'), records(base, 'label', 'invalid date')]) {
    await expect(readStashes(observed(bytes))).rejects.toThrow(/Incomplete|Invalid/)
  }
  await expect(readStashes(observed(Buffer.alloc(0), true))).rejects.toThrow('output limit')
}, 20_000)

test('All revision operations honor cancellation and preserve repository and worktree bytes', async () => {
  const { root, port, oid, base } = await stashFixture()
  await port.stashes!()
  const row = (await port.stash!(oid, 'index')).entries[0]!
  const signal = AbortSignal.abort()
  const before = await repositoryBytes(root)
  for (const result of [await port.stashes!(signal), await port.stash!(oid, 'worktree', signal),
    await port.range!(base, oid, 'direct', signal), await port.range!(base, oid, 'merge-base', signal)]) {
    expect(result).toMatchObject({ entries: [], notice: expect.stringContaining('cancelled') })
  }
  expect(await port.diff(row, signal)).toMatchObject({ text: '', notice: expect.stringContaining('cancelled') })
  const midFlight = new AbortController()
  const pending = port.range!(base, oid, 'direct', midFlight.signal)
  midFlight.abort()
  expect(await pending).toMatchObject({ entries: [], notice: expect.stringContaining('cancelled') })
  expect(await repositoryBytes(root)).toEqual(before)
}, 20_000)
