import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { join } from 'node:path'

import { gitStatus } from '../tools/git-status'
import { createRealExecutionProcessRecorder, createTerminalExecutionFixture } from './fixtures/b19-terminal-execution'

const environment = {
  PATH: process.env.PATH,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: devNull,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ALLOW_PROTOCOL: '',
}
const git = (root: string, ...args: string[]) =>
  execFileSync('git', args, { cwd: root, env: environment, encoding: 'utf8' }).trim()
const commit = (root: string, message: string, ...args: string[]) =>
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message, ...args)

async function withRepo(run: (root: string) => Promise<void>) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-git-workspace-basis-')))
  try {
    git(root, 'init', '-q', '--template=')
    await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

type HostOptions = NonNullable<Parameters<typeof createTerminalExecutionFixture>[0]>
async function observe(cwd: string, options: Pick<HostOptions, 'environment' | 'spawn'> & { captureBasis?: boolean } = {}) {
  const host = createTerminalExecutionFixture({
    projectRoot: cwd,
    policy: 'read-only',
    spawn: options.spawn ?? createRealExecutionProcessRecorder().spawn,
    environment: { ...environment, ...options.environment },
  })
  try {
    return (await gitStatus({ cwd, capture_basis: options.captureBasis ?? true, executionContext: host.context }))[0]?.value
  } finally {
    host.dispose()
  }
}

test('gate Git evidence binds exact HEAD and differentiates both sides of a rename', () => withRepo(async root => {
  const before = 'old -> path.ts'
  const after = 'new name.ts'
  writeFileSync(join(root, before), 'export const oldValue = 1\n')
  git(root, 'add', '--', before)
  expect(await observe(root)).toMatchObject({
    comparisonBasis: 'unborn',
    workspaceBasis: { kind: 'missing', reason: 'unborn-head', checkoutRoot: root },
  })
  commit(root, 'initial')
  const initial = git(root, 'rev-parse', 'HEAD')
  renameSync(join(root, before), join(root, after))
  git(root, 'add', '-A')
  writeFileSync(join(root, 'untracked -> work.ts'), 'new file\n')
  expect(await observe(root)).toMatchObject({
    comparisonBasis: initial,
    changes: expect.arrayContaining([
      { path: before, xy: 'D ' }, { path: after, xy: 'R ' },
      { path: 'untracked -> work.ts', xy: '??' },
    ]),
    workspaceBasis: { kind: 'observed', checkoutRoot: root, headCommit: initial, confirmedDeletions: [before] },
  })
  commit(root, 'rename')
  const current = git(root, 'rev-parse', 'HEAD')
  expect(current).not.toBe(initial)
  expect(await observe(root)).toMatchObject({
    comparisonBasis: current,
    changes: [{ path: 'untracked -> work.ts', xy: '??' }],
    workspaceBasis: { kind: 'observed', checkoutRoot: root, headCommit: current, confirmedDeletions: [] },
  })
  expect(readFileSync(join(root, after), 'utf8')).toBe('export const oldValue = 1\n')
}))

test('HEAD-backed staged and unstaged removals are confirmed, but a staged addition removed from disk is not', () => withRepo(async root => {
  const staged = 'staged deletion.ts'
  const unstaged = 'unstaged deletion.ts'
  const transient = 'staged only.ts'
  for (const file of [staged, unstaged]) writeFileSync(join(root, file), `${file}\n`)
  git(root, 'add', '--', staged, unstaged)
  commit(root, 'track both files')
  const head = git(root, 'rev-parse', 'HEAD')
  git(root, 'rm', '--', staged)
  rmSync(join(root, unstaged))
  writeFileSync(join(root, transient), 'only in index\n')
  git(root, 'add', '--', transient)
  rmSync(join(root, transient))

  expect(await observe(root)).toMatchObject({
    comparisonBasis: head,
    changes: expect.arrayContaining([
      { path: staged, xy: 'D ' }, { path: unstaged, xy: ' D' }, { path: transient, xy: 'AD' },
    ]),
    workspaceBasis: { kind: 'observed', checkoutRoot: root, headCommit: head, confirmedDeletions: [staged, unstaged] },
  })
}))

test('gate mode refuses ancestor checkout discovery without changing ordinary subdir status', () => withRepo(async root => {
  const nested = join(root, 'nested')
  const file = 'same.ts'
  mkdirSync(nested)
  writeFileSync(join(root, file), 'ancestor bytes\n')
  writeFileSync(join(nested, file), 'nested bytes\n')
  git(root, 'add', '--', file, `nested/${file}`)
  commit(root, 'track same relative path')
  const head = git(root, 'rev-parse', 'HEAD')
  rmSync(join(root, file))

  expect(await observe(root)).toMatchObject({
    workspaceBasis: { kind: 'observed', checkoutRoot: root, headCommit: head, confirmedDeletions: [file] },
  })
  const refused = await observe(nested)
  expect(refused).toMatchObject({
    errorMessage: expect.any(String),
    workspaceBasis: { kind: 'unavailable', reason: 'checkout-root-mismatch' },
  })
  expect(refused).not.toHaveProperty('comparisonBasis')
  expect(refused).not.toHaveProperty('changes')
  const ordinary = await observe(nested, { captureBasis: false })
  expect(ordinary).toMatchObject({ status: expect.stringContaining(file) })
  expect(ordinary).not.toHaveProperty('workspaceBasis')
  expect(ordinary).not.toHaveProperty('comparisonBasis')
}))

test('a HEAD change after porcelain exits cannot mint a workspace basis', () => withRepo(async root => {
  commit(root, 'initial', '--allow-empty')
  const initial = git(root, 'rev-parse', 'HEAD')
  const processes = createRealExecutionProcessRecorder()
  const observed = await observe(root, {
    spawn(executable, argv, options) {
      const child = processes.spawn(executable, argv, options)
      if (argv?.includes('--porcelain=v2')) child.once('exit', code => {
        if (code === 0) commit(root, 'new HEAD', '--allow-empty')
      })
      return child
    },
  })
  expect(git(root, 'rev-parse', 'HEAD')).not.toBe(initial)
  expect(observed).toMatchObject({
    errorMessage: expect.any(String),
    workspaceBasis: { kind: 'unavailable', reason: 'head-changed' },
  })
  expect(observed).not.toHaveProperty('comparisonBasis')
}))

test('captured Git environment cannot pair this checkout with another repository index or HEAD', () => withRepo(async root => withRepo(async foreign => {
  commit(root, 'local baseline', '--allow-empty')
  const localHead = git(root, 'rev-parse', 'HEAD')
  writeFileSync(join(foreign, 'foreign.ts'), 'tracked in the foreign repo\n')
  git(foreign, 'add', '--', 'foreign.ts')
  commit(foreign, 'foreign baseline')
  expect(git(foreign, 'rev-parse', 'HEAD')).not.toBe(localHead)

  expect(await observe(root, { environment: { GIT_DIR: join(foreign, '.git'), GIT_WORK_TREE: root, GIT_INDEX_FILE: join(foreign, '.git', 'index') } })).toMatchObject({
    comparisonBasis: localHead,
    changes: [],
    workspaceBasis: { kind: 'observed', checkoutRoot: root, headCommit: localHead, confirmedDeletions: [] },
  })
})))
