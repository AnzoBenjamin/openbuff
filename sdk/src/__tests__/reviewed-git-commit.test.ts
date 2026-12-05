import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { captureGateWorkspace } from '@codebuff/common/util/gate-workspace'

import {
  commitReviewedGitTree,
  observeDeliveryFile,
} from '../services/reviewed-git-commit'
import {
  createTerminalExecutionFixture,
  createRealExecutionProcessRecorder,
} from './fixtures/b19-terminal-execution'

const linuxTest = process.platform === 'linux' ? test : test.skip

async function withRepo(
  run: (fixture: {
    root: string
    git: (...args: string[]) => string
    approve: () => Parameters<typeof commitReviewedGitTree>[0]
  }) => Promise<void>,
) {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), 'openbuff-reviewed-commit-test-')),
  )
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const host = createTerminalExecutionFixture({
    projectRoot: root,
    policy: 'git-commit',
    spawn: createRealExecutionProcessRecorder().spawn,
    environment: { PATH: process.env.PATH },
  })
  try {
    git('init', '-q', '--template=', '-b', 'fixture')
    git('config', 'user.name', 'Fixture')
    git('config', 'user.email', 'fixture@example.invalid')
    for (const file of ['owned.ts', 'other.ts'])
      writeFileSync(join(root, file), 'export const value = 1\n')
    git('add', '--', 'owned.ts', 'other.ts')
    git('commit', '-qm', 'Initialize fixture')
    writeFileSync(join(root, 'owned.ts'), 'export const value = 2\n')
    const approve = () => {
      const workspace = captureGateWorkspace(root)!
      return {
        cwd: root,
        binding: {
          workspace,
          snapshot: {
            ...workspace.observeGitHead!()!,
            files: [observeDeliveryFile(workspace, 'owned.ts')!],
          },
          readDeliveryBytes: workspace.readDeliveryBytes,
        },
        ownedPaths: ['owned.ts'],
        messages: ['Update the owned fixture value'],
        executionContext: host.context,
        checkIndex: async () => undefined,
      }
    }
    await run({ root, git, approve })
  } finally {
    host.dispose()
    rmSync(root, { recursive: true, force: true })
  }
}

linuxTest(
  'publishes only the verified tree and preserves unrelated staging',
  () =>
    withRepo(async ({ root, git, approve }) => {
      writeFileSync(join(root, 'other.ts'), 'export const value = 3\n')
      git('add', '--', 'other.ts')
      const receipt = await commitReviewedGitTree(approve())
      expect(git('rev-parse', 'HEAD')).toBe(receipt.commit)
      expect(git('rev-parse', 'HEAD^{tree}')).toBe(receipt.tree)
      expect(git('show', 'HEAD:owned.ts')).toBe('export const value = 2')
      expect(git('show', 'HEAD:other.ts')).toBe('export const value = 1')
      expect(git('diff', '--cached', '--name-only')).toBe('other.ts')
      expect(git('diff', '--name-only')).toBe('')
    }),
)

linuxTest('rejects a mode-only change after approval', () =>
  withRepo(async ({ root, git, approve }) => {
    const input = approve()
    chmodSync(join(root, 'owned.ts'), 0o755)
    await expect(commitReviewedGitTree(input)).rejects.toThrow(
      'executable mode changed',
    )
    expect(git('rev-parse', 'HEAD')).toBe(input.binding.snapshot.head)
  }),
)

linuxTest(
  'rejects switching to another branch at the same commit after approval',
  () =>
    withRepo(async ({ git, approve }) => {
      const input = approve()
      git('switch', '-qc', 'other-branch')
      await expect(commitReviewedGitTree(input)).rejects.toThrow(
        'approved branch',
      )
      expect(git('rev-parse', 'HEAD')).toBe(input.binding.snapshot.head)
    }),
)

linuxTest('can deliver an exact tree to a detached HEAD', () =>
  withRepo(async ({ git, approve }) => {
    git('switch', '-q', '--detach')
    const input = approve()
    const receipt = await commitReviewedGitTree(input)
    expect(receipt.ref).toBeUndefined()
    expect(git('rev-parse', 'HEAD')).toBe(receipt.commit)
    expect(git('rev-parse', 'fixture')).toBe(input.binding.snapshot.head)
  }),
)

linuxTest(
  'rejects changes during preflight and preserves the user index byte for byte',
  () =>
    withRepo(async ({ root, git, approve }) => {
      const input = approve()
      const index = readFileSync(join(root, '.git', 'index'))
      input.checkIndex = async () => {
        writeFileSync(join(root, 'owned.ts'), 'export const value = 3\n')
        return undefined
      }
      await expect(commitReviewedGitTree(input)).rejects.toThrow(
        'file contents',
      )
      expect(git('rev-parse', 'HEAD')).toBe(input.binding.snapshot.head)
      expect(readFileSync(join(root, '.git', 'index'))).toEqual(index)
    }),
)

linuxTest('refuses to overwrite partial staging in an owned file', () =>
  withRepo(async ({ root, git, approve }) => {
    git('add', '--', 'owned.ts')
    writeFileSync(join(root, 'owned.ts'), 'export const value = 3\n')
    const input = approve()
    const index = readFileSync(join(root, '.git', 'index'))
    await expect(commitReviewedGitTree(input)).rejects.toThrow(
      'partial staging',
    )
    expect(git('rev-parse', 'HEAD')).toBe(input.binding.snapshot.head)
    expect(readFileSync(join(root, '.git', 'index'))).toEqual(index)
  }),
)
