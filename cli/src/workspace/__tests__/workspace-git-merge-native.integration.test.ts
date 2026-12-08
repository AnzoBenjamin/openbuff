import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startNativeRepositoryAuthority, nativeBinary } from '../../../../sdk/src/__tests__/fixtures/native-repository-authority'
import { createEditorPersistence } from '../../editor/editor-persistence'
import { createLocalWorkspaceFiles } from '../workspace-files'
import { createLocalWorkspaceGit } from '../workspace-git'
import { createLocalWorkspaceGitMerge } from '../workspace-git-merge'
import { applyMergeChoices } from '../../editor/editor-merge'

const nativeTest = test.skipIf(!nativeBinary || !['linux', 'darwin', 'win32'].includes(process.platform))
for (const change of ['none', 'stage', 'head', 'config', 'disk', 'dirty', 'owner', 'abort'] as const) {
  nativeTest(`native merge publication checkpoint rejects ${change} after staging`, async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), 'ob-native-merge-'))), root = join(temp, 'repo')
    await mkdir(root)
    const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
    git('init', '--quiet', '--template=', '-b', 'ours')
    git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'core.autocrlf', 'false'); git('config', 'commit.gpgsign', 'false')
    const source = join(root, 'source.txt')
    await writeFile(source, 'before\n'); git('add', '--all'); git('commit', '--quiet', '-m', 'base'); git('branch', 'theirs')
    await writeFile(source, 'ours\n'); git('commit', '--quiet', '-am', 'ours'); git('switch', '--quiet', 'theirs')
    await writeFile(source, 'theirs\n'); git('commit', '--quiet', '-am', 'theirs'); git('switch', '--quiet', 'ours')
    expect(spawnSync('git', ['merge', '--no-edit', 'theirs'], { cwd: root, env }).status).toBe(1)
    const prior = process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET
    const daemon = await startNativeRepositoryAuthority(root, join(temp, 'daemon'))
    process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = daemon.socketPath
    const persistence = createEditorPersistence(root, join(temp, 'private'))
    try {
      const disk = await readFile(source, 'utf8'), index = await readFile(join(root, '.git', 'index')), stages = git('ls-files', '--stage'), head = git('rev-parse', 'HEAD')
      const files = createLocalWorkspaceFiles(root), status = createLocalWorkspaceGit(root)
      const controller = new AbortController(); let dirty = false, owner = true, checks = 0
      const merge = createLocalWorkspaceGitMerge(root, { git: status, files, hasUnsavedBuffer: () => dirty, canMutate: () => true,
        persistence: { writeRecovery: (...args) => persistence.writeRecovery(...args), save: async (request, signal) => persistence.save({ ...request, beforePublish: async () => {
          checks++
          expect(await readFile(source, 'utf8')).toBe(disk)
          if (change === 'stage') git('add', '--', 'source.txt')
          if (change === 'head') { git('branch', 'retarget'); git('symbolic-ref', 'HEAD', 'refs/heads/retarget') }
          if (change === 'config') git('config', 'merge.conflictStyle', 'diff3')
          if (change === 'disk') await writeFile(source, 'foreign\n')
          if (change === 'dirty') dirty = true
          if (change === 'owner') owner = false
          if (change === 'abort') controller.abort()
          await request.beforePublish?.()
        } }, signal) } })
      const entry = (await status.status()).entries.find(entry => entry.group === 'conflict')!
      const capture = await merge.capture(entry)
      const text = applyMergeChoices(capture.document, { 'conflict-1': 'ours' })
      const result = await merge.save(capture, text, controller.signal, () => owner)
      expect(checks).toBe(1)
      if (change === 'none') {
        expect(result).toMatchObject({ status: 'saved', mutationBasis: { native: expect.any(Object) } })
        expect(await readFile(source, 'utf8')).toBe('ours\n')
      } else { expect(result.status).not.toBe('saved'); expect(await readFile(source, 'utf8')).toBe(change === 'disk' ? 'foreign\n' : disk) }
      if (change !== 'stage') { expect(await readFile(join(root, '.git', 'index'))).toEqual(index); expect(git('ls-files', '--stage')).toBe(stages) }
      expect(git('rev-parse', 'HEAD')).toBe(head)
      expect(await persistence.readRecovery('source.txt')).toMatchObject({ text: 'ours\n' })
    } finally {
      await persistence.dispose(); await daemon.stop()
      if (prior === undefined) delete process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET; else process.env.OPENBUFF_REPOSITORY_AUTHORITY_SOCKET = prior
      await rm(temp, { recursive: true, force: true })
    }
  }, 45_000)
}
