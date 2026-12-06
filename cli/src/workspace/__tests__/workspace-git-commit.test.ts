import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { createConfiguredDirectHostExecution } from '@openbuff/sdk'

import { createLocalWorkspaceGitCommit, WORKSPACE_GIT_COMMIT_MESSAGE_BYTES } from '../workspace-git-commit'

import type { WorkspaceGitCommitPreview } from '../workspace-git-commit'
import type { ConfigureCommitHost } from '../workspace-git-commit-process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'

const roots: string[] = []
const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], { cwd, env })
const text = (cwd: string, ...args: string[]) => git(cwd, ...args).toString().trim()
const metadata = (root: string, path: string) => join(root, '.git', path)
const head = (root: string) => text(root, 'rev-parse', 'HEAD')
const index = (root: string) => readFile(metadata(root, 'index'))
const status = (root: string) => git(root, 'status', '--porcelain=v1', '-z')

function ready(value: WorkspaceGitCommitPreview) {
  if (value.kind !== 'ready') throw new Error(value.notice)
  return value
}

async function fixture(options: { unborn?: boolean; format?: 'sha1' | 'sha256' } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'openbuff-staged-commit-test-'))
  roots.push(root)
  git(root, 'init', '--quiet', '--template=', '--initial-branch=main', `--object-format=${options.format ?? 'sha1'}`)
  git(root, 'config', 'user.name', 'Openbuff Fixture')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  if (!options.unborn) {
    await writeFile(join(root, 'tracked'), 'old\n')
    await writeFile(join(root, 'neighbor'), 'neighbor old\n')
    git(root, 'add', '--', 'tracked', 'neighbor')
    git(root, 'commit', '--quiet', '-m', 'initial')
  }
  return root
}

async function stage(root: string, value: string) {
  await writeFile(join(root, 'tracked'), value)
  git(root, 'add', '--', 'tracked')
}

afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })

function guidedHost(observe: (args: readonly string[], start: () => ChildProcess) => ChildProcess): ConfigureCommitHost {
  return options => createConfiguredDirectHostExecution({ ...options,
    spawn(executable, args = [], spawnOptions?: SpawnOptions) {
      return observe(args, () => spawn(executable, [...args], spawnOptions ?? {}))
    },
  })
}

function dropCommitAcknowledgement(child: ChildProcess, after: () => void) {
  const output = new PassThrough()
  const original = child.stdout!
  let buffer = ''
  Object.defineProperty(child, 'stdout', { value: output })
  original.on('data', (bytes: Buffer) => {
    buffer += bytes.toString('ascii')
    for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline + 1)
      buffer = buffer.slice(newline + 1)
      if (line !== 'commit: ok\n') output.write(line)
      else after()
    }
  })
  original.once('end', () => output.end(buffer))
  return child
}

describe.skipIf(process.platform !== 'linux')('exact local staged commit', () => {
  test('previews and commits every staged path, binary/mode/delete changes, exact parent and message; leaves index and worktree unchanged', async () => {
    const root = await fixture()
    const parent = head(root)
    const odd = 'odd [*]\nutf-8 é'
    const binary = Buffer.from([0, 255, 10, 13, 0, 128])
    await stage(root, 'selected staged\r\nwithout final newline')
    await chmod(join(root, 'tracked'), 0o755)
    await writeFile(join(root, odd), binary)
    await rm(join(root, 'neighbor'))
    git(root, 'add', '--', 'tracked', 'neighbor', odd)
    await writeFile(join(root, 'tracked'), 'selected later worktree only\n')
    await writeFile(join(root, 'untracked'), 'not staged\n')
    const before = await index(root)
    const service = createLocalWorkspaceGitCommit(root)
    const preview = ready(await service.preview())
    expect(preview).toMatchObject({ branch: 'refs/heads/main', head: parent, paths: ['neighbor', odd, 'tracked'] })
    expect(preview.diff).toContain('+selected staged\r\n')
    expect(preview.diff).toContain('\\ No newline at end of file')
    expect(preview.diff).toContain('GIT binary patch')
    expect(preview.diff).toContain('deleted file mode')
    expect(preview.diff).toContain('new mode 100755')
    expect(preview.diff).not.toContain('worktree only')
    expect(preview.diff).not.toContain('untracked')
    expect(await index(root)).toEqual(before)
    expect(head(root)).toBe(parent)
    expect(existsSync(metadata(root, `objects/${preview.tree.slice(0, 2)}/${preview.tree.slice(2)}`))).toBe(false)
    // Presentation arrays are not used to construct or narrow the actual tree.
    ;(preview.paths as string[]).splice(0, 2)
    const message = 'Review all staged changes\n\nPreserve this exact trailing whitespace.  '
    const result = await service.apply(preview.token, message)
    expect(result).toEqual({ kind: 'applied', oid: head(root), branch: preview.branch, tree: preview.tree })
    expect(text(root, 'rev-parse', 'HEAD^{tree}')).toBe(preview.tree)
    expect(text(root, 'rev-parse', 'HEAD^')).toBe(parent)
    expect(git(root, 'cat-file', 'commit', 'HEAD').toString().split('\n\n').slice(1).join('\n\n')).toBe(message)
    expect(git(root, 'show', `HEAD:${odd}`)).toEqual(binary)
    expect(git(root, 'show', 'HEAD:tracked').toString()).toBe('selected staged\r\nwithout final newline')
    expect(text(root, 'ls-tree', '--name-only', 'HEAD', 'neighbor')).toBe('')
    expect(await index(root)).toEqual(before)
    expect(await readFile(join(root, 'tracked'), 'utf8')).toBe('selected later worktree only\n')
    expect(await readFile(join(root, 'untracked'), 'utf8')).toBe('not staged\n')
    expect(existsSync(join(root, 'neighbor'))).toBe(false)
    expect(existsSync(metadata(root, 'index.lock'))).toBe(false)
    expect((await service.apply(preview.token, message)).kind).toBe('refused')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/no staged/i) })
  })

  test('publishes an unborn SHA-256 branch only after a complete root preview', async () => {
    const root = await fixture({ unborn: true, format: 'sha256' })
    await stage(root, 'root commit\n')
    const service = createLocalWorkspaceGitCommit(root)
    const preview = ready(await service.preview())
    expect(preview).toMatchObject({ head: null, branch: 'refs/heads/main', paths: ['tracked'], tree: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(preview.diff).toContain('+root commit\n')
    const before = await index(root)
    expect(await service.apply(preview.token, 'root')).toMatchObject({ kind: 'applied', oid: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(text(root, 'rev-list', '--parents', '-n', '1', 'HEAD')).toBe(head(root))
    expect(await index(root)).toEqual(before)
  })

  test('refuses same-status index revisions and byte-identical index replacement, or a changed parent', async () => {
    const root = await fixture()
    const service = createLocalWorkspaceGitCommit(root)
    const parent = head(root)
    await stage(root, 'first staged\n')
    const statusBefore = status(root)
    const first = ready(await service.preview())
    await stage(root, 'second staged\n')
    expect(status(root)).toEqual(statusBefore)
    expect(await service.apply(first.token, 'first')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    const second = ready(await service.preview())
    const bytes = await index(root)
    await writeFile(metadata(root, 'competitor'), bytes)
    await rename(metadata(root, 'competitor'), metadata(root, 'index'))
    expect(await service.apply(second.token, 'second')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    const third = ready(await service.preview())
    const other = text(root, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'competing head')
    git(root, 'update-ref', 'HEAD', other, parent)
    expect(await service.apply(third.token, 'third')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect(head(root)).toBe(other)
    expect(await index(root)).toEqual(bytes)
  })

  test('protects foreign locks, and Git refuses an independently moved HEAD during transaction prepare', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const service = createLocalWorkspaceGitCommit(root)
    for (const path of ['index.lock', 'config.lock', 'HEAD.lock']) {
      const preview = ready(await service.preview())
      await writeFile(metadata(root, path), 'other owner')
      expect(await service.apply(preview.token, 'attempt')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/lock/i) })
      expect(await readFile(metadata(root, path), 'utf8')).toBe('other owner')
      await rm(metadata(root, path))
      expect(head(root)).toBe(parent)
    }
    const competitor = text(root, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other')
    const competing = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) git(root, 'update-ref', 'HEAD', competitor, parent)
      return start()
    }))
    const preview = ready(await competing.preview())
    expect(await competing.apply(preview.token, 'attempt')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/lock/i) })
    expect(head(root)).toBe(competitor)
  })

  test('checks the exact symbolic target even if another branch has the same HEAD; detects an index swap under lock', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    git(root, 'branch', 'other')
    const parent = head(root)
    const competingSwitch = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) git(root, 'symbolic-ref', 'HEAD', 'refs/heads/other')
      return start()
    }))
    const switching = ready(await competingSwitch.preview())
    expect(await competingSwitch.apply(switching.token, 'never follow new branch')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect(text(root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/other')
    expect(text(root, 'rev-parse', 'main', 'other')).toBe(`${parent}\n${parent}`)
    const bytes = await index(root)
    const competingIndex = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) {
        const competitor = metadata(root, 'their-index')
        writeFileSync(competitor, bytes)
        renameSync(competitor, metadata(root, 'index'))
      }
      return start()
    }))
    const swapping = ready(await competingIndex.preview())
    expect(await competingIndex.apply(swapping.token, 'never publish a stale index')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect(head(root)).toBe(parent)
    expect(await index(root)).toEqual(bytes)
  })

  test('requires explicit bounded messages and uses each confirmation at most once, including on refusal', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const service = createLocalWorkspaceGitCommit(root)
    const parent = head(root)
    for (const message of ['', ' \n\t', 'oops\0', 'é'.repeat(WORKSPACE_GIT_COMMIT_MESSAGE_BYTES)]) {
      const preview = ready(await service.preview())
      expect(await service.apply(preview.token, message)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/explicit UTF-8/) })
      expect((await service.apply(preview.token, 'valid')).kind).toBe('refused')
    }
    const superseded = ready(await service.preview())
    const current = ready(await service.preview())
    expect((await service.apply(superseded.token, 'valid')).kind).toBe('refused')
    expect((await service.apply(current.token, 'valid', AbortSignal.abort())).kind).toBe('refused')
    expect(head(root)).toBe(parent)
  })

  test('revokes ownership during object work and cancels/supersedes after Git prepares but before publication', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    let owned = true
    const commands: string[] = []
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      const command = args.find(arg => ['write-tree', 'commit-tree', 'update-ref'].includes(arg))!
      commands.push(command)
      const child = start()
      if (command === 'write-tree') child.prependOnceListener('close', () => { owned = false })
      return child
    }))
    const preview = ready(await service.preview())
    expect(await service.apply(preview.token, 'lost view', undefined, () => owned)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/owns/) })
    expect(commands).toEqual(['write-tree'])
    const controller = new AbortController()
    let superseding: Promise<WorkspaceGitCommitPreview> | undefined
    const late = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      const child = start()
      if (args.includes('update-ref')) child.stdout!.prependOnceListener('data', () => {
        superseding = late.preview()
        controller.abort()
      })
      return child
    }))
    const prepared = ready(await late.preview())
    expect(await late.apply(prepared.token, 'cancelled', controller.signal)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/cancelled|superseded/) })
    expect(await superseding).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/settling/) })
    expect(head(root)).toBe(parent)
    expect(existsSync(metadata(root, 'HEAD.lock'))).toBe(false)
    expect(existsSync(metadata(root, 'index.lock'))).toBe(false)
    expect((await late.apply(prepared.token, 'never replay')).kind).toBe('refused')
  })

  test('reconciles cancellation and lost acknowledgement against the actual published ref', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const controller = new AbortController()
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      const child = start()
      return args.includes('update-ref') ? dropCommitAcknowledgement(child, () => controller.abort()) : child
    }))
    const preview = ready(await service.preview())
    const result = await service.apply(preview.token, 'committed before cancellation', controller.signal)
    expect(result).toMatchObject({ kind: 'applied', oid: head(root), notice: expect.stringMatching(/confirmed/) })
    expect((await service.apply(preview.token, 'no replay')).kind).toBe('refused')
  })

  test('on lost acknowledgement and a subsequent ref move returns unknown rather than inviting retry', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    let published: string | undefined
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      const child = start()
      if (!args.includes('update-ref')) return child
      child.prependOnceListener('close', () => {
        published = head(root)
        git(root, 'update-ref', '-m', 'competitor moved branch back', 'HEAD', parent, published)
      })
      return dropCommitAcknowledgement(child, () => {})
    }))
    const preview = ready(await service.preview())
    const result = await service.apply(preview.token, 'uncertain outcome')
    expect(published).toBeDefined()
    expect(published).not.toBe(parent)
    expect(head(root)).toBe(parent)
    expect(result).toMatchObject({ kind: 'unknown', oid: published, notice: expect.stringMatching(/do not retry/) })
    expect(text(root, 'reflog', '--format=%H')).toContain(published!)
  })

  test('reports cleanup failure after publication without disguising it as a refusal', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const service = createLocalWorkspaceGitCommit(root, async options => {
      const host = await createConfiguredDirectHostExecution(options)
      if (!host.ok) return host
      return { ...host, value: { ...host.value, async close() {
        await host.value.close()
        throw new Error('fixture cleanup receipt missing')
      } } }
    })
    const preview = ready(await service.preview())
    expect(await service.apply(preview.token, 'success with cleanup warning')).toMatchObject({
      kind: 'applied', oid: head(root), notice: expect.stringMatching(/cleanup receipt missing/),
    })
    expect(existsSync(metadata(root, 'index.lock'))).toBe(false)
  })

  test('refuses installed/configured/ref transaction hooks, signing requirements and policy drift without running them', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const before = await index(root)
    const service = createLocalWorkspaceGitCommit(root)
    const initially = ready(await service.preview())
    await mkdir(metadata(root, 'hooks'))
    const mark = join(root, 'hook-ran')
    for (const name of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit', 'reference-transaction']) {
      const script = metadata(root, `hooks/${name}`)
      await writeFile(script, `#!/bin/sh\ntouch '${mark}'\n`)
      await chmod(script, 0o755)
      expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/hooks/) })
      await rm(script)
    }
    expect((await service.apply(initially.token, 'superseded')).kind).toBe('refused')
    const signing = ready(await service.preview())
    git(root, 'config', 'commit.gpgsign', 'true')
    expect(await service.apply(signing.token, 'would need signing')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/signing/) })
    git(root, 'config', '--unset', 'commit.gpgsign')
    git(root, 'config', 'hook.probe.event', 'reference-transaction')
    git(root, 'config', 'hook.probe.command', `touch '${mark}'`)
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/configured git hooks/i) })
    git(root, 'config', '--remove-section', 'hook.probe')
    git(root, 'config', 'core.hookspath', 'custom-hooks')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/custom git hook paths/i) })
    expect(existsSync(mark)).toBe(false)
    expect(await index(root)).toEqual(before)
    expect(head(root)).toBe(parent)
  })

  test('does not clean up a substituted index lock or let publication cross a late hook policy change', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const before = await index(root)
    const lock = metadata(root, 'index.lock')
    const checkLock = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) {
        renameSync(lock, metadata(root, 'old-lock'))
        writeFileSync(lock, 'foreign owner')
      }
      return start()
    }))
    const first = ready(await checkLock.preview())
    expect(await checkLock.apply(first.token, 'refuse replaced lock')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/index.lock was replaced/) })
    expect(await readFile(lock, 'utf8')).toBe('foreign owner')
    await rm(lock)

    const marker = join(root, 'hook-ran')
    const checkPolicy = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) {
        // Deliberately bypass Git's config lock to exercise the last policy check
        // and the no-hook backstop inside an already-admitted transaction.
        appendFileSync(metadata(root, 'config'), `\n[hook "probe"]\n\tevent = reference-transaction\n\tcommand = touch '${marker}'\n`)
      }
      return start()
    }))
    const second = ready(await checkPolicy.preview())
    expect(await checkPolicy.apply(second.token, 'refuse late hook policy')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/configured git hooks/i) })
    expect(existsSync(marker)).toBe(false)
    expect(head(root)).toBe(parent)
    expect(await index(root)).toEqual(before)
  })

  test('does not execute diff drivers or filters and refuses an over-budget patch instead of issuing a token', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const service = createLocalWorkspaceGitCommit(root)
    const marker = join(root, 'driver-ran')
    git(root, 'config', 'diff.probe.command', `touch '${marker}'`)
    git(root, 'config', 'diff.probe.textconv', `touch '${marker}'`)
    git(root, 'config', 'filter.probe.clean', `touch '${marker}'`)
    await writeFile(join(root, '.gitattributes'), 'tracked diff=probe filter=probe\n')
    expect(ready(await service.preview()).diff).toContain('+next\n')
    expect(existsSync(marker)).toBe(false)
    await rm(join(root, '.gitattributes'))
    await stage(root, 'long line\n'.repeat(70_000))
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/byte limit/) })
    await stage(root, 'a'.repeat(5 * 1024 * 1024))
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/blob data beyond/) })
    expect(existsSync(marker)).toBe(false)
  })

  test('fails closed in unsupported Git states or paths', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const service = createLocalWorkspaceGitCommit(root)
    for (const key of ['core.splitIndex', 'core.sparseCheckout']) {
      git(root, 'config', key, 'true')
      expect((await service.preview()).kind).toBe('unavailable')
      git(root, 'config', '--unset', key)
    }
    await writeFile(metadata(root, 'MERGE_HEAD'), `${head(root)}\n`)
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/MERGE_HEAD/) })
    await rm(metadata(root, 'MERGE_HEAD'))
    await writeFile(join(root, 'intent'), 'intent\n')
    git(root, 'add', '--intent-to-add', 'intent')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/intent-to-add/) })
    git(root, 'reset', '--quiet', '--', 'intent')
    git(root, 'checkout', '--quiet', '--detach')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/Detached HEAD/) })
  })
})
