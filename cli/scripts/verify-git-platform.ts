import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { verifyGitP7 } from './verify-git-p7'
import { createLocalWorkspaceGit } from '../src/workspace/workspace-git'
import { createLocalWorkspaceGitIndex } from '../src/workspace/workspace-git-index'
import { createLocalWorkspaceGitCommit } from '../src/workspace/workspace-git-commit'
import { createLocalWorkspaceGitDiscard } from '../src/workspace/workspace-git-discard'
import { createEditorPersistence } from '../src/editor/editor-persistence'

function requireFact(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

/** Real Git, repository locks, mutation authority and files on the running OS. */
export async function verifyGitPlatform(evidence: string) {
  const platform = process.platform
  const expectedPlatform = process.env.OPENBUFF_GIT_EXPECT_PLATFORM
  if (expectedPlatform && expectedPlatform !== platform) throw new Error(`Expected ${expectedPlatform}, got ${platform}`)
  if (!['linux', 'darwin', 'win32'].includes(platform)) throw new Error(`No Git parity fixture for ${platform}`)
  const gitExecutable = Bun.which('git')
  if (!gitExecutable) throw new Error('Git executable not available on the native runner')

  const temp = await realpath(await mkdtemp(join(tmpdir(), 'openbuff-git-platform-')))
  const root = join(temp, 'fixture')
  const privateState = join(temp, 'private')
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: platform === 'win32' ? 'NUL' : '/dev/null' }
  const gitAt = (cwd: string, ...args: string[]) => execFileSync(gitExecutable, ['--no-optional-locks', ...args], { cwd, env,
    encoding: 'utf8', timeout: 10_000, maxBuffer: 512 * 1024, windowsHide: true })
  const git = (...args: string[]) => gitAt(root, ...args)
  const gitVersion = gitAt(temp, '--version').trim()
  const sourceHead = gitAt(resolve(import.meta.dir, '../..'), 'rev-parse', 'HEAD').trim()
  const checks: string[] = []
  const started = performance.now()
  const persistence = createEditorPersistence(root, privateState)
  let error: string | undefined
  try {
    await mkdir(root, { mode: 0o700 })
    git('init', '--quiet', '--template=', '-b', 'main')
    for (const [key, value] of [
      ['user.name', 'Openbuff Git platform fixture'], ['user.email', 'fixture@example.invalid'],
      ['core.autocrlf', 'false'], ['commit.gpgsign', 'false'],
    ]) git('config', '--local', key!, value!)
    const name = 'source with spaces.txt', neighbor = 'neighbor.txt'
    const gap = Array.from({ length: 12 }, (_, i) => `keep context ${i}\n`).join('')
    const initial = `before first\n${gap}before second\n`
    const disk = `after first\n${gap}after second\n`
    const first = `after first\n${gap}before second\n`
    const second = `before first\n${gap}after second\n`
    const other = 'neighbor original\n', otherEdited = 'neighbor unstaged\n'
    const source = join(root, name)
    await writeFile(source, initial)
    await writeFile(join(root, neighbor), other)
    const queue = 'queue.ts'
    const queueInitial = 'export const retries = 1\nexport const delay = 5\nexport const name = "queue"\n'
    const queueDisk = 'export const retries = 3\nexport const delay = 15\nexport const name = "queue"\n'
    await writeFile(join(root, queue), queueInitial)
    git('add', '--', name, neighbor, queue)
    git('commit', '--quiet', '-m', 'baseline')
    const oldHead = git('rev-parse', 'HEAD').trim()
    const changes = createLocalWorkspaceGit(root)
    const index = createLocalWorkspaceGitIndex(root)
    const indexFile = join(root, '.git', 'index')
    const indexed = (relative = name) => git('show', `:${relative}`)
    const row = async (group: 'staged' | 'unstaged') => {
      const view = await changes.status()
      const entry = view.entries.find(entry => entry.path === name && entry.group === group)
      requireFact(entry?.basis?.kind === 'live', `Missing ${group} file basis: ${view.notice ?? ''}`)
      return entry
    }
    await writeFile(source, disk)
    await writeFile(join(root, neighbor), otherEdited)
    const initialIndex = await readFile(indexFile)
    const stale = await index.preview(await row('unstaged'), { kind: 'file' })
    requireFact(stale.kind === 'ready', `Stage preview unavailable: ${JSON.stringify(stale)}`)
    requireFact((await readFile(indexFile)).equals(initialIndex), 'Preview wrote the index')
    await writeFile(source, `${disk}outside edit\n`)
    requireFact((await index.apply(stale.token)).kind === 'refused', 'Stale same-status preview was accepted')
    requireFact((await readFile(indexFile)).equals(initialIndex), 'Stale refusal changed the index')
    await writeFile(source, disk)
    const locked = await index.preview(await row('unstaged'), { kind: 'file' })
    requireFact(locked.kind === 'ready', `Foreign lock preview unavailable: ${JSON.stringify(locked)}`)
    const lock = `${indexFile}.lock`
    await writeFile(lock, 'other Git writer', { flag: 'wx' })
    requireFact((await index.apply(locked.token)).kind === 'refused', 'Competing index lock did not block apply')
    requireFact(await readFile(lock, 'utf8') === 'other Git writer', 'Another writer’s lock was modified')
    await rm(lock)
    checks.push('stale-preview-and-foreign-index-lock')

    const preempted = await index.preview(await row('unstaged'), { kind: 'file' })
    requireFact(preempted.kind === 'ready', `Confirmation ownership preview: ${JSON.stringify(preempted)}`)
    let checkedUnderLock = false
    const blocked = await index.apply(preempted.token, undefined, () => {
      if (!existsSync(lock)) return true
      checkedUnderLock = true
      return false
    })
    requireFact(checkedUnderLock && blocked.kind === 'refused' && !existsSync(lock) && (await readFile(indexFile)).equals(initialIndex),
      'A preempted confirmation must refuse under the index lock and preserve exact index bytes')
    checks.push('preempted-confirmation-refuses-under-index-lock')

    const whole = await index.preview(await row('unstaged'), { kind: 'file' })
    requireFact(whole.kind === 'ready', `Whole-file stage preview: ${JSON.stringify(whole)}`)
    const stageResult = await index.apply(whole.token)
    requireFact(stageResult.kind === 'applied' && indexed() === disk, `Whole-file stage did not stage the exact bytes: ${JSON.stringify(stageResult)}`)
    const unstage = await index.preview(await row('staged'), { kind: 'file' })
    requireFact(unstage.kind === 'ready', `Whole-file unstage preview: ${JSON.stringify(unstage)}`)
    const unstageResult = await index.apply(unstage.token)
    requireFact(unstageResult.kind === 'applied' && indexed() === initial, `Whole-file unstage did not restore the index: ${JSON.stringify(unstageResult)}`)
    requireFact(indexed(neighbor) === other && await readFile(source, 'utf8') === disk, 'Whole-file action changed the worktree or neighbor')
    checks.push('stage-and-unstage-exact-whole-file')

    const unstaged = await row('unstaged')
    const hunkBase = await index.preview(unstaged, { kind: 'file' })
    requireFact(hunkBase.kind === 'ready' && hunkBase.hunks.length === 2, 'Expected two independent exact hunks')
    const hunk = await index.preview(unstaged, { kind: 'hunk', version: hunkBase.version, hunkId: hunkBase.hunks[0]!.id })
    requireFact(hunk.kind === 'ready', `Hunk preview unavailable: ${JSON.stringify(hunk)}`)
    requireFact((await index.apply(hunk.token)).kind === 'applied' && indexed() === first, 'Unselected hunk changed')
    const lineRow = await row('unstaged')
    const lineBase = await index.preview(lineRow, { kind: 'file' })
    requireFact(lineBase.kind === 'ready' && lineBase.hunks.length === 1, 'Expected one remaining unstaged hunk')
    const selectedLines = lineBase.hunks[0]!.lines.map(line => line.id)
    const lineStage = await index.preview(lineRow, { kind: 'lines', version: lineBase.version, lineIds: selectedLines })
    requireFact(lineStage.kind === 'ready', `Line stage unavailable: ${JSON.stringify(lineStage)}`)
    requireFact((await index.apply(lineStage.token)).kind === 'applied' && indexed() === disk, 'Line stage did not publish the selected replacement')
    const staged = await row('staged')
    const reverse = await index.preview(staged, { kind: 'file' })
    requireFact(reverse.kind === 'ready' && reverse.hunks.length === 2, 'Expected two staged hunks')
    const lineUnstage = await index.preview(staged, { kind: 'lines', version: reverse.version, lineIds: reverse.hunks[0]!.lines.map(line => line.id) })
    requireFact(lineUnstage.kind === 'ready', `Line unstage unavailable: ${JSON.stringify(lineUnstage)}`)
    requireFact((await index.apply(lineUnstage.token)).kind === 'applied' && indexed() === second, 'Line unstage changed unselected bytes')
    const hunkRow = await row('staged')
    const stagedHunks = await index.preview(hunkRow, { kind: 'file' })
    requireFact(stagedHunks.kind === 'ready' && stagedHunks.hunks.length === 1, 'Expected one remaining staged hunk')
    const hunkUnstage = await index.preview(hunkRow, { kind: 'hunk', version: stagedHunks.version, hunkId: stagedHunks.hunks[0]!.id })
    requireFact(hunkUnstage.kind === 'ready', `Hunk unstage unavailable: ${JSON.stringify(hunkUnstage)}`)
    requireFact((await index.apply(hunkUnstage.token)).kind === 'applied' && indexed() === initial, 'Hunk unstage changed unselected bytes')
    requireFact(await readFile(source, 'utf8') === disk && indexed(neighbor) === other, 'Precise index action changed worktree or neighbor')
    checks.push('stage-and-unstage-exact-hunks-and-lines')

    await writeFile(join(root, queue), queueDisk)
    for (const group of ['unstaged', 'staged'] as const) {
      if (group === 'staged') git('add', '--', queue)
      const snapshot = await changes.status()
      const entry = snapshot.entries.find(entry => entry.path === queue && entry.group === group)
      requireFact(entry?.basis?.kind === 'live', `Missing ${group} study fixture`)
      const base = await index.preview(entry, { kind: 'file' })
      requireFact(base.kind === 'ready' && base.hunks.length === 1, 'Expected one adjacent study hunk')
      const lines = base.hunks[0]!.lines
      const atom = lines.find(line => line.text.includes('retries'))?.atomId
      const lineIds = lines.filter(line => line.atomId === atom).map(line => line.id)
      requireFact(lineIds.length === 2, 'Retry and delay edits cannot be selected independently')
      const pick = await index.preview(entry, { kind: 'lines', version: base.version, lineIds })
      requireFact(pick.kind === 'ready' && (await index.apply(pick.token)).kind === 'applied', `Failed ${group} study selection`)
      const expected = group === 'unstaged' ? queueInitial.replace('= 1\n', '= 3\n') : queueDisk.replace('= 3\n', '= 1\n')
      requireFact(indexed(queue) === expected && await readFile(join(root, queue), 'utf8') === queueDisk &&
        indexed(name) === initial && indexed(neighbor) === other, 'Retry selection changed neighboring bytes')
    }
    git('restore', '--staged', '--', queue)
    checks.push('stage-and-unstage-adjacent-retry-without-delay')

    git('add', '--', name)
    const commit = createLocalWorkspaceGitCommit(root)
    const stageBeforeCommit = await readFile(indexFile)
    const review = await commit.preview()
    requireFact(review.kind === 'ready', `Complete staged preview unavailable: ${JSON.stringify(review)}`)
    requireFact(review.head === oldHead && review.paths.length === 1 && review.paths[0] === name, 'Staged preview has wrong scope or parent')
    const done = await commit.apply(review.token, 'verified staged snapshot')
    requireFact(done.kind === 'applied', `Staged commit did not publish: ${JSON.stringify(done)}`)
    requireFact(git('rev-parse', 'HEAD').trim() === done.oid && git('rev-parse', 'HEAD^').trim() === oldHead &&
      git('rev-parse', 'HEAD^{tree}').trim() === review.tree, 'Commit did not publish the reviewed tree or parent')
    requireFact((await readFile(indexFile)).equals(stageBeforeCommit) && await readFile(join(root, neighbor), 'utf8') === otherEdited &&
      git('show', `HEAD:${neighbor}`) === other, 'Commit changed the index/worktree or included unstaged neighbor')
    checks.push('commit-reviewed-tree-without-index-or-worktree-write')

    const preimage = `${disk}recover me\n`
    await writeFile(source, preimage)
    let dirtyBuffer = false
    const discard = createLocalWorkspaceGitDiscard(root, { stateDir: join(privateState, 'discard'), persistence, hasUnsavedBuffer: () => dirtyBuffer })
    const rejected = await discard.preview(await row('unstaged'))
    requireFact(rejected.kind === 'ready', `Discard preview unavailable: ${JSON.stringify(rejected)}`)
    dirtyBuffer = true
    requireFact((await discard.apply(rejected.token)).kind === 'refused' && await readFile(source, 'utf8') === preimage, 'Dirty-buffer discard was accepted')
    dirtyBuffer = false
    const proposal = await discard.preview(await row('unstaged'))
    requireFact(proposal.kind === 'ready' && proposal.before === preimage && proposal.after === disk, 'Discard preview has wrong before or after bytes')
    const applied = await discard.apply(proposal.token)
    requireFact(applied.kind === 'applied' && await readFile(source, 'utf8') === disk, `Discard did not publish: ${JSON.stringify(applied)}`)
    const reopened = createLocalWorkspaceGitDiscard(root, { stateDir: join(privateState, 'discard'), persistence, hasUnsavedBuffer: () => dirtyBuffer })
    const recovery = await reopened.previewRecovery(applied.recoveryId)
    requireFact(recovery.kind === 'ready' && recovery.after === preimage, `Recovery preview unavailable: ${JSON.stringify(recovery)}`)
    requireFact((await reopened.apply(recovery.token)).kind === 'restored' && await readFile(source, 'utf8') === preimage, 'Recovery did not restore the exact discarded bytes')
    requireFact((await readFile(indexFile)).equals(stageBeforeCommit) && git('rev-parse', 'HEAD').trim() === done.oid, 'Discard or recovery changed HEAD/index')
    checks.push('discard-and-recover-exact-bytes-with-dirty-buffer-refusal')

    const again = await discard.preview(await row('unstaged'))
    requireFact(again.kind === 'ready', 'Second discard preview unavailable')
    const discardedAgain = await discard.apply(again.token)
    requireFact(discardedAgain.kind === 'applied', 'Second discard failed')
    const staleRecovery = await discard.previewRecovery(discardedAgain.recoveryId)
    requireFact(staleRecovery.kind === 'ready', 'Second recovery preview unavailable')
    await writeFile(source, 'newer external work\n')
    requireFact((await discard.apply(staleRecovery.token)).kind === 'refused' && await readFile(source, 'utf8') === 'newer external work\n', 'Stale recovery clobbered a newer edit')
    checks.push('recovery-refuses-stale-postimage')
    checks.push(...await verifyGitP7(temp))
  } catch (cause) { error = cause instanceof Error ? cause.stack ?? cause.message : String(cause) }
  finally {
    await persistence.dispose()
    await rm(temp, { recursive: true, force: true })
  }
  const receipt = { schema: 1, platform, arch: process.arch, bun: Bun.version, git: gitVersion, sourceHead,
    passed: !error, checks, elapsedMs: performance.now() - started, error: error ?? null }
  await mkdir(dirname(resolve(evidence)), { recursive: true })
  await writeFile(evidence, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
  if (error) throw new Error(error)
  console.log(JSON.stringify(receipt))
}

if (import.meta.main) {
  const output = process.argv[2] ?? process.env.OPENBUFF_GIT_PLATFORM_EVIDENCE
  if (!output) throw new Error('Usage: set OPENBUFF_GIT_PLATFORM_EVIDENCE or pass a new receipt path')
  await verifyGitPlatform(output)
}
