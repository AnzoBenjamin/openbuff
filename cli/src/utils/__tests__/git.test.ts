import { describe, test, expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  parseDiffStatsPorcelain,
  getDiffStats,
  getDiffStatsAsync,
  getGitCheckoutContextAsync,
  formatGitRemoteRepository,
} from '../git'

describe('formatGitRemoteRepository', () => {
  test('retains host and repository, not URL credentials, suffixes or queries', () => {
    expect(
      formatGitRemoteRepository(
        'https://name:private@git.example.invalid/team/repo.git?secret=private#x',
      ),
    ).toBe('git.example.invalid/team/repo')
    expect(
      formatGitRemoteRepository('git@git.example.invalid:team/sub/repo.git'),
    ).toBe('git.example.invalid/team/sub/repo')
    expect(
      formatGitRemoteRepository(
        'ssh://git@git.example.invalid:2222/team/repo.git',
      ),
    ).toBe('git.example.invalid:2222/team/repo')
    expect(formatGitRemoteRepository('/local/private/checkout.git')).toBe(
      'checkout',
    )
    expect(
      formatGitRemoteRepository(
        'ext::ssh -o ConnectTimeout=1 git.example.invalid',
      ),
    ).toBeNull()
  })
})

describe('getGitCheckoutContextAsync', () => {
  test('names the linked worktree, branch and tracked remote without credentials', async () => {
    const sandbox = mkdtempSync(path.join(tmpdir(), 'openbuff-composer-git-'))
    const repo = path.join(sandbox, 'main-tree')
    const linked = path.join(sandbox, 'review-tree')
    const git = (cwd: string, ...args: string[]) =>
      execFileSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-C', cwd, ...args],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
          },
        },
      ).trim()
    try {
      git(
        sandbox,
        'init',
        '--quiet',
        '--initial-branch=main',
        '--template=',
        repo,
      )
      git(
        repo,
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'fixture',
      )
      git(
        repo,
        'remote',
        'add',
        'origin',
        'https://git.example.invalid/team/original.git',
      )
      git(
        repo,
        'remote',
        'add',
        'fork',
        'https://user:private@git.example.invalid/team/fork.git?token=private',
      )
      git(repo, 'worktree', 'add', '--quiet', '-b', 'feat/context', linked)
      git(linked, 'config', 'branch.feat/context.remote', 'fork')
      expect(await getGitCheckoutContextAsync({ cwd: linked })).toEqual({
        worktree: 'review-tree',
        branch: 'feat/context',
        remoteRepo: 'git.example.invalid/team/fork',
      })
      git(linked, 'checkout', '--quiet', '--detach')
      expect(await getGitCheckoutContextAsync({ cwd: linked })).toEqual({
        worktree: 'review-tree',
        branch: `Detached ${git(linked, 'rev-parse', '--short', 'HEAD')}`,
        remoteRepo: 'git.example.invalid/team/original',
      })
      expect(
        await getGitCheckoutContextAsync({
          cwd: linked,
          signal: AbortSignal.abort(),
        }),
      ).toBeNull()
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})

describe('parseDiffStatsPorcelain', () => {
  test('returns zeroed counts for empty output', () => {
    expect(parseDiffStatsPorcelain('')).toEqual({
      modified: 0,
      added: 0,
      deleted: 0,
    })
  })

  test('skips blank and whitespace-only lines', () => {
    const output = '\n   \n M a.ts\n\n'
    expect(parseDiffStatsPorcelain(output)).toEqual({
      modified: 1,
      added: 0,
      deleted: 0,
    })
  })

  describe('single status codes', () => {
    test('working-tree modified (" M") counts as modified', () => {
      expect(parseDiffStatsPorcelain(' M a.ts')).toEqual({
        modified: 1,
        added: 0,
        deleted: 0,
      })
    })

    test('staged modified ("M ") counts as modified via staged fallback', () => {
      expect(parseDiffStatsPorcelain('M  a.ts')).toEqual({
        modified: 1,
        added: 0,
        deleted: 0,
      })
    })

    test('staged added ("A ") counts as added', () => {
      expect(parseDiffStatsPorcelain('A  a.ts')).toEqual({
        modified: 0,
        added: 1,
        deleted: 0,
      })
    })

    test('working-tree deleted (" D") counts as deleted', () => {
      expect(parseDiffStatsPorcelain(' D a.ts')).toEqual({
        modified: 0,
        added: 0,
        deleted: 1,
      })
    })

    test('staged deleted ("D ") counts as deleted', () => {
      expect(parseDiffStatsPorcelain('D  a.ts')).toEqual({
        modified: 0,
        added: 0,
        deleted: 1,
      })
    })
  })

  describe('untracked and rename/copy mapping', () => {
    test('untracked ("??") counts as added', () => {
      expect(parseDiffStatsPorcelain('?? new.ts')).toEqual({
        modified: 0,
        added: 1,
        deleted: 0,
      })
    })

    test('rename ("R ") counts as modified', () => {
      expect(parseDiffStatsPorcelain('R  old.ts -> new.ts')).toEqual({
        modified: 1,
        added: 0,
        deleted: 0,
      })
    })

    test('copy ("C ") counts as modified', () => {
      expect(parseDiffStatsPorcelain('C  src.ts -> copy.ts')).toEqual({
        modified: 1,
        added: 0,
        deleted: 0,
      })
    })
  })

  describe('working-tree vs staged status precedence', () => {
    test('prefers working-tree status when present ("AM" -> modified)', () => {
      // staged added, working-tree modified: working-tree wins
      expect(parseDiffStatsPorcelain('AM a.ts')).toEqual({
        modified: 1,
        added: 0,
        deleted: 0,
      })
    })

    test('prefers working-tree status when present ("AD" -> deleted)', () => {
      // staged added, working-tree deleted: working-tree wins
      expect(parseDiffStatsPorcelain('AD a.ts')).toEqual({
        modified: 0,
        added: 0,
        deleted: 1,
      })
    })

    test('falls back to staged status when working-tree is clean (" ")', () => {
      expect(parseDiffStatsPorcelain('A  a.ts')).toEqual({
        modified: 0,
        added: 1,
        deleted: 0,
      })
    })
  })

  describe('excluded statuses', () => {
    test('ignored ("!!") is excluded from all counts', () => {
      expect(parseDiffStatsPorcelain('!! ignored.ts')).toEqual({
        modified: 0,
        added: 0,
        deleted: 0,
      })
    })

    test('clean status (both space) is excluded from all counts', () => {
      expect(parseDiffStatsPorcelain('   clean.ts')).toEqual({
        modified: 0,
        added: 0,
        deleted: 0,
      })
    })
  })

  test('aggregates mixed statuses across multiple lines', () => {
    const output = [
      ' M modified.ts',
      'A  added.ts',
      '?? untracked.ts',
      ' D deleted.ts',
      'R  old.ts -> renamed.ts',
      '!! ignored.ts',
    ].join('\n')

    expect(parseDiffStatsPorcelain(output)).toEqual({
      modified: 2, // modified.ts + renamed.ts
      added: 2, // added.ts + untracked.ts
      deleted: 1, // deleted.ts
    })
  })
})

describe('getDiffStats', () => {
  test('returns null when cwd is not inside a git repository', () => {
    expect(getDiffStats({ cwd: '/nonexistent-path-for-git-test' })).toBeNull()
  })
})

describe('getDiffStatsAsync', () => {
  test('returns null when cwd is not inside a git repository', async () => {
    const result = await getDiffStatsAsync({
      cwd: '/nonexistent-path-for-git-test',
    })
    expect(result).toBeNull()
  })
})
