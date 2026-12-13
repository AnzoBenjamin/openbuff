import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { PassThrough } from 'node:stream'

import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { getStubProjectFileContext } from '@codebuff/common/util/file'
import { captureGateWorkspace } from '@codebuff/common/util/gate-workspace'
import { createConfiguredDirectHostExecution } from '@openbuff/sdk'

import { captureWorkspaceGitValidation } from '../workspace-git-validation'

import { createLocalWorkspaceGitCommit, WORKSPACE_GIT_COMMIT_MESSAGE_BYTES } from '../workspace-git-commit'
import { gitNullDevice } from '../workspace-git-index-io'

import type { WorkspaceGitCommitPreview } from '../workspace-git-commit'
import type { ConfigureCommitHost } from '../workspace-git-commit-process'
import type { ChildProcess, SpawnOptions, SpawnSyncReturns } from 'node:child_process'

const roots: string[] = []
const windows = process.platform === 'win32'
const gitName = windows ? 'git.exe' : 'git'
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^git_/i.test(name))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNullDevice }
const git = (cwd: string, ...args: string[]) => execFileSync(gitName, ['--no-optional-locks', ...args], { cwd, env, windowsHide: true })
const text = (cwd: string, ...args: string[]) => git(cwd, ...args).toString().trim()
const metadata = (root: string, path: string) => join(root, '.git', path)
const head = (root: string) => text(root, 'rev-parse', 'HEAD')
const index = (root: string) => readFile(metadata(root, 'index'))
const status = (root: string) => git(root, 'status', '--porcelain=v1', '-z')
const markCommand = (path: string) => `touch '${(windows ? path.replaceAll('\\', '/') : path).replaceAll("'", "'\\''")}'`

function ready(value: WorkspaceGitCommitPreview) {
  if (value.kind !== 'ready') throw new Error(value.notice)
  return value
}

async function fixture(options: { unborn?: boolean; format?: 'sha1' | 'sha256'; pathListDelimiter?: boolean } = {}) {
  // Include a native Git path-list delimiter where the review must quote a
  // real object directory, as well as a space in argv on every platform.
  const root = await mkdtemp(join(await realpath(tmpdir()),
    options.pathListDelimiter ? `openbuff staged commit${delimiter}-` : 'openbuff staged commit-'))
  roots.push(root)
  git(root, 'init', '--quiet', '--template=', '--initial-branch=main', `--object-format=${options.format ?? 'sha1'}`)
  git(root, 'config', 'user.name', 'Openbuff Fixture')
  git(root, 'config', 'user.email', 'fixture@example.invalid')
  git(root, 'config', 'core.autocrlf', 'false')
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

afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true, maxRetries: 3 }))) })

function guidedHost(observe: (args: readonly string[], start: () => ChildProcess) => ChildProcess): ConfigureCommitHost {
  return options => createConfiguredDirectHostExecution({ ...options,
    spawn(executable, args = [], spawnOptions?: SpawnOptions) {
      return observe(args, () => spawn(executable, [...args], spawnOptions ?? {}))
    },
  })
}

function mapRefReplies(child: ChildProcess, map: (line: string) => string | undefined) {
  const output = new PassThrough()
  const original = child.stdout!
  let buffer = ''
  Object.defineProperty(child, 'stdout', { value: output })
  original.on('data', (bytes: Buffer) => {
    buffer += bytes.toString('ascii')
    for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
      const line = buffer.slice(0, newline).replace(/\r$/, '')
      buffer = buffer.slice(newline + 1)
      const reply = map(line)
      if (reply !== undefined) output.write(reply)
    }
  })
  original.once('end', () => output.end(buffer))
  return child
}

function dropCommitAcknowledgement(child: ChildProcess, after: () => void) {
  return mapRefReplies(child, line => {
    if (line !== 'commit: ok') return `${line}\n`
    after()
    return undefined
  })
}

describe('exact local staged commit', () => {
  // The guard itself retains the production deadline. Some cases perform
  // several complete actions on a hosted runner with slower Git startup.
  setDefaultTimeout(30_000)
  test('previews and commits every staged path, binary/mode/delete changes, exact parent and message; leaves index and worktree unchanged', async () => {
    const root = await fixture({ pathListDelimiter: true })
    const parent = head(root)
    const odd = windows ? 'odd [x] utf-8 é' : 'odd [*]\nutf-8 é'
    const binary = Buffer.from([0, 255, 10, 13, 0, 128])
    await stage(root, 'selected staged\r\nwithout final newline')
    await writeFile(join(root, odd), binary)
    await rm(join(root, 'neighbor'))
    git(root, 'add', '--', 'tracked', 'neighbor', odd)
    git(root, 'update-index', '--chmod=+x', '--', 'tracked')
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

  test('compares retained gate evidence to the entire staged delta, modes, workspace and parent without running checks', async () => {
    const root = await fixture()
    await stage(root, 'validated\n')
    const workspace = captureGateWorkspace(root, undefined, { standaloneDelivery: true })!
    const file = workspace.observeDeliveryFile!('tracked')
    if (file.kind !== 'file' || !file.mode) throw new Error('Missing fixture marker')
    const marker = `sha256:${file.digest}:${file.byteLength}`
    const basis = `v3:${'a'.repeat(64)}`
    const fingerprint = (summary: string) => 'v3:' + createHash('sha256').update(
      `files-v4\nworkspace-basis:${basis}\ntracked\t${marker}\n--\n${summary}\ngit-modes:${JSON.stringify([['tracked', file.mode]])}`,
    ).digest('hex')
    const session = getInitialSessionState({ ...getStubProjectFileContext(), projectRoot: root, fileTreeSource: 'live' })
    const agent = session.mainAgentState
    const runId = 'gate-run'
    agent.runId = runId
    agent.base2GateVerification = { version: 1, runId, validation: 'passed', review: 'passed', workRemaining: false, snapshotFingerprint: fingerprint('') }
    agent.planExecutionClaim = { runId, taskId: 'task', session: 'plan', planDigest: 'b'.repeat(64) }
    agent.planExecutionProof = { version: 1, claim: agent.planExecutionClaim, receiptId: 'plan-gate:task:fixture',
      workspaceIdentity: workspace.identity, comparisonBasis: head(root), fingerprint: fingerprint(''), files: [{ path: 'tracked', marker }] }
    const receipt = { runId, files: ['tracked'], assurance: 'full', summary: 'checks passed',
      snapshotFingerprint: fingerprint('checks passed'), fileMarkers: { tracked: marker } }
    agent.base2ActiveWork = { gateWorkspaceBasis: basis, validationEvidence: [receipt], gatePassedFileModes: { tracked: file.mode } }
    const service = createLocalWorkspaceGitCommit(root, async () => { throw new Error('Preview requested an execution host') })
    const preview = async () => ready(await service.preview(undefined, captureWorkspaceGitValidation(session)))
    const before = await index(root)
    expect(ready(await service.preview()).validation).toBe('unavailable')
    const exact = await preview()
    expect(exact.validation).toBe('fresh')
    await writeFile(join(root, 'tracked'), 'disk only\n')
    expect(await preview()).toMatchObject({ tree: exact.tree, validation: 'fresh' })
    expect(await index(root)).toEqual(before)
    const proof = agent.planExecutionProof
    agent.planExecutionProof = { ...proof, workspaceIdentity: 'f'.repeat(64) }
    expect((await preview()).validation).toBe('unavailable')
    agent.planExecutionProof = undefined
    agent.planExecutionClaim = undefined
    expect((await preview()).validation).toBe('files-match')
    for (const override of [{ assurance: 'reduced' }, { runId: 'other' }, { files: ['tracked', 'tracked'] },
      { fileMarkers: {} }, { snapshotFingerprint: `v3:${'c'.repeat(64)}` }]) {
      agent.base2ActiveWork.validationEvidence = [{ ...receipt, ...override }]
      expect(captureWorkspaceGitValidation(session)).toBeUndefined()
    }
    agent.base2ActiveWork.validationEvidence = [receipt]
    agent.planExecutionProof = proof
    agent.planExecutionClaim = proof.claim
    await stage(root, 'different\n')
    expect((await preview()).validation).toBe('stale')
    await stage(root, 'validated\n')
    git(root, 'update-index', '--chmod=+x', '--', 'tracked')
    expect((await preview()).validation).toBe('stale')
    git(root, 'update-index', '--chmod=-x', '--', 'tracked')
    await writeFile(join(root, 'neighbor'), 'unrelated staged change\n')
    git(root, 'add', '--', 'neighbor')
    expect((await preview()).validation).toBe('stale')
    git(root, 'restore', '--staged', '--', 'neighbor')
    const parent = text(root, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'other parent')
    git(root, 'update-ref', 'HEAD', parent)
    expect(await preview()).toMatchObject({ tree: exact.tree, validation: 'stale' })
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
    for (const path of ['index.lock', 'config.lock', 'HEAD.lock', 'refs/heads/main.lock']) {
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

  test('protects the exact symbolic target even when both branches resolve to the same commit', async () => {
    const root = await fixture()
    const staged = 'next\n'
    await stage(root, staged)
    git(root, 'branch', 'other')
    const parent = head(root)
    const bytes = await index(root)
    let retarget: SpawnSyncReturns<string> | undefined
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) retarget = spawnSync(gitName, ['symbolic-ref', 'HEAD', 'refs/heads/other'], {
        cwd: root, env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', windowsHide: true,
      })
      return start()
    }))
    const preview = ready(await service.preview())
    // If the host prevented the competitor, withdraw confirmation before
    // publication so we can inspect the repository without committing.
    const result = await service.apply(preview.token, 'never follow new branch', undefined, () => !retarget || retarget.status === 0)
    expect(retarget?.error).toBeUndefined()
    if (windows && retarget?.status !== 0) {
      expect(retarget?.status).toBeGreaterThan(0)
      expect(retarget?.stderr).toMatch(/couldn't set 'HEAD'/)
      expect(result).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/no longer owns/) })
      expect(text(root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main')
      expect(head(root)).toBe(parent)
      expect(await index(root)).toEqual(bytes)
      // Without the Windows pin the retarget can succeed. A same-OID switch
      // must still invalidate the already reviewed symbolic target.
      const beforeSwitch = ready(await service.preview())
      git(root, 'symbolic-ref', 'HEAD', 'refs/heads/other')
      expect(await service.apply(beforeSwitch.token, 'retargeted before the hold')).toMatchObject({
        kind: 'refused', notice: expect.stringMatching(/stale/),
      })
    } else {
      expect(retarget?.status).toBe(0)
      expect(result).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    }
    expect(text(root, 'symbolic-ref', 'HEAD')).toBe('refs/heads/other')
    expect(text(root, 'rev-parse', 'main', 'other').split(/\r?\n/)).toEqual([parent, parent])
    expect(await index(root)).toEqual(bytes)
    expect(await readFile(join(root, 'tracked'), 'utf8')).toBe(staged)
  })

  test('refuses a competing index replacement without publishing the stale tree', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const bytes = await index(root)
    const competitor = metadata(root, 'their-index')
    const swap = () => renameSync(competitor, metadata(root, 'index'))
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (!windows && args.includes('update-ref')) swap()
      return start()
    }))
    const preview = ready(await service.preview())
    await writeFile(competitor, bytes)
    if (windows) swap() // Prove staleness after a successful replacement before native holds.
    expect(await service.apply(preview.token, 'never publish a stale index')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/stale/) })
    expect(existsSync(competitor)).toBe(false)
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
      return args.includes('update-ref') ? mapRefReplies(child, line => {
        if (line === 'prepare: ok') {
          expect(existsSync(metadata(root, 'HEAD.lock'))).toBe(true)
          expect(existsSync(metadata(root, 'refs/heads/main.lock'))).toBe(true)
          superseding = late.preview()
          controller.abort()
        }
        return `${line}\r\n`
      }) : child
    }))
    const prepared = ready(await late.preview())
    expect(await late.apply(prepared.token, 'cancelled', controller.signal)).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/cancelled|superseded/) })
    expect(await superseding).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/settling/) })
    expect(head(root)).toBe(parent)
    expect(existsSync(metadata(root, 'HEAD.lock'))).toBe(false)
    expect(existsSync(metadata(root, 'refs/heads/main.lock'))).toBe(false)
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
      await writeFile(script, `#!/bin/sh\n${markCommand(mark)}\n`)
      if (!windows) await chmod(script, 0o755)
      expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/hooks/) })
      await rm(script)
    }
    expect((await service.apply(initially.token, 'superseded')).kind).toBe('refused')
    const signing = ready(await service.preview())
    git(root, 'config', 'commit.gpgsign', 'true')
    expect(await service.apply(signing.token, 'would need signing')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/signing/) })
    git(root, 'config', '--unset', 'commit.gpgsign')
    git(root, 'config', 'hook.probe.event', 'reference-transaction')
    git(root, 'config', 'hook.probe.command', markCommand(mark))
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/configured git hooks/i) })
    git(root, 'config', '--remove-section', 'hook.probe')
    git(root, 'config', 'core.hookspath', 'custom-hooks')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/custom git hook paths/i) })
    git(root, 'config', '--unset', 'core.hookspath')
    git(root, 'config', 'include.path', 'unreviewed-config')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/included git configuration/i) })
    expect(existsSync(mark)).toBe(false)
    expect(await index(root)).toEqual(before)
    expect(head(root)).toBe(parent)
  })

  test('prevents index lock substitution or leaves the foreign replacement untouched', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const before = await index(root)
    const lock = metadata(root, 'index.lock')
    const movedLock = metadata(root, 'old-lock')
    let renameAttempted = false
    let renameError: NodeJS.ErrnoException | undefined
    const service = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) {
        renameAttempted = true
        try { renameSync(lock, movedLock) }
        catch (error) { renameError = error as NodeJS.ErrnoException }
        if (!renameError) writeFileSync(lock, 'foreign owner')
      }
      return start()
    }))
    const preview = ready(await service.preview())
    const result = await service.apply(preview.token, 'refuse replaced lock', undefined, () => !renameAttempted || !renameError)
    expect(renameAttempted).toBe(true)
    if (windows && renameError) {
      expect(renameError?.code).toBe('EBUSY')
      expect(result).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/no longer owns/) })
      expect(existsSync(movedLock)).toBe(false)
      expect(existsSync(lock)).toBe(false)
    } else {
      expect(renameError).toBeUndefined()
      expect(result).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/index.lock was replaced/) })
      expect(await readFile(lock, 'utf8')).toBe('foreign owner')
    }
    expect(head(root)).toBe(parent)
    expect(await index(root)).toEqual(before)
    expect(await readFile(join(root, 'tracked'), 'utf8')).toBe('next\n')
  })

  test('refuses publication after a late hook policy change without running the hook', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const parent = head(root)
    const before = await index(root)
    const marker = join(root, 'hook-ran')
    const checkPolicy = createLocalWorkspaceGitCommit(root, guidedHost((args, start) => {
      if (args.includes('update-ref')) {
        // Deliberately bypass Git's config lock to exercise the last policy check
        // and the no-hook backstop inside an already-admitted transaction.
        appendFileSync(metadata(root, 'config'), `\n[hook "probe"]\n\tevent = reference-transaction\n\tcommand = ${JSON.stringify(markCommand(marker))}\n`)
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
    git(root, 'config', 'diff.probe.command', markCommand(marker))
    git(root, 'config', 'diff.probe.textconv', markCommand(marker))
    git(root, 'config', 'filter.probe.clean', markCommand(marker))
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

  test('refuses checkout executables and linked ref directories before writing', async () => {
    const root = await fixture()
    await stage(root, 'next\n')
    const original = head(root)
    const before = await index(root)
    const service = createLocalWorkspaceGitCommit(root)
    const path = process.env.PATH
    const ownBin = join(root, 'bin')
    await mkdir(ownBin)
    await writeFile(join(ownBin, gitName), '#!/bin/sh\nexit 91\n', { mode: 0o755 })
    try {
      process.env.PATH = ownBin
      expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/no trusted git executable/i) })
      process.env.PATH = [ownBin, path].join(delimiter)
      expect(ready(await service.preview()).head).toBe(original)
    } finally {
      if (path === undefined) delete process.env.PATH
      else process.env.PATH = path
    }
    const heads = metadata(root, 'refs/heads')
    const actual = metadata(root, 'original-heads')
    await rename(heads, actual)
    await symlink(actual, heads, windows ? 'junction' : 'dir')
    expect(await service.preview()).toMatchObject({ kind: 'unavailable', notice: expect.stringMatching(/nonordinary|reparse/) })
    await rm(heads)
    await rename(actual, heads)
    expect(head(root)).toBe(original)
    expect(await index(root)).toEqual(before)
  })

  test('requires host admission for every write, including the conditional ref, and accepts CRLF replies', async () => {
    const root = await fixture()
    const parent = head(root)
    await stage(root, 'next\n')
    const bytes = await index(root)
    const dispatched: string[] = [], admitted: string[] = []
    let denyRef = true
    const service = createLocalWorkspaceGitCommit(root, async options => {
      expect(options.mode).toBe('user')
      const host = await createConfiguredDirectHostExecution({ ...options,
        record(event) { if (event.phase === 'admitted') admitted.push(event.facts.branchId) },
        spawn(executable, argv = [], spawnOptions) {
          expect(isAbsolute(executable)).toBe(true)
          if (windows) expect(executable).toMatch(/\.exe$/i)
          const ref = argv.includes('update-ref')
          dispatched.push(ref ? 'ref' : argv.includes('write-tree') ? 'tree' : 'object')
          const child = spawn(executable, [...argv], spawnOptions ?? {})
          return ref ? mapRefReplies(child, line => `${line}\r\n`) : child
        },
      })
      if (!host.ok || !denyRef) return host
      const ctx = host.value.executionContext
      return { ...host, value: { ...host.value, executionContext: { ...ctx, execution: { ...ctx.execution,
        prepareTarget(input) {
          const prepared = ctx.execution.prepareTarget(input)
          if (!prepared.ok || !input.target.argv.includes('update-ref')) return prepared
          return { ...prepared, value: { ...prepared.value, facts: prepared.value.facts.bind(prepared.value),
            async admit() { return { ok: false, reason: 'denied', cause: 'No admission for the ref transaction.' } },
          } }
        },
      } } } }
    })
    const preview = ready(await service.preview())
    expect(admitted).toEqual([])
    expect(dispatched).toEqual([])
    expect(await service.apply(preview.token, 'not admitted')).toMatchObject({ kind: 'refused', notice: expect.stringMatching(/no admission/i) })
    expect(dispatched).toEqual(['tree', 'object'])
    expect(admitted).toEqual(['workspace.staged-commit.tree', 'workspace.staged-commit.object'])
    expect(head(root)).toBe(parent)
    expect((await service.apply(preview.token, 'no replay')).kind).toBe('refused')
    denyRef = false
    admitted.length = dispatched.length = 0
    const next = ready(await service.preview())
    expect(await service.apply(next.token, 'admitted')).toEqual({ kind: 'applied', oid: head(root), branch: next.branch, tree: next.tree })
    expect(dispatched).toEqual(['tree', 'object', 'ref'])
    expect(admitted).toEqual(dispatched.map(label => `workspace.staged-commit.${label}`))
    expect(await index(root)).toEqual(bytes)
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
