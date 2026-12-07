import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLocalWorkspaceGit } from '../src/workspace/workspace-git'
import { createLocalWorkspaceFiles } from '../src/workspace/workspace-files'
import { createLocalWorkspaceGitMerge } from '../src/workspace/workspace-git-merge'
import { createEditorPersistence } from '../src/editor/editor-persistence'
import { applyMergeChoices } from '../src/editor/editor-merge'

function fact(condition: unknown, reason: string): asserts condition { if (!condition) throw new Error(reason) }

/** Owned disposable repositories only; mutations assert exact disk and index postimages. */
export async function verifyGitP7(temp: string): Promise<string[]> {
  const root = join(temp, 'p7-project'), state = join(temp, 'p7-private')
  await mkdir(root)
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key))),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 10_000, windowsHide: true }).trim()
  git('init', '--quiet', '--template=', '-b', 'main')
  for (const [key, value] of [['user.name', 'P7 fixture'], ['user.email', 'fixture@example.invalid'], ['core.autocrlf', 'false'], ['commit.gpgsign', 'false']]) git('config', key!, value!)
  const oldPath = 'old source.txt', path = 'renamed source.txt'
  const baseText = 'header\nbase one\n' + 'keep\n'.repeat(10) + 'base two\nfooter\n'
  await writeFile(join(root, oldPath), baseText); git('add', '--all'); git('commit', '--quiet', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  git('mv', '--', oldPath, path); git('commit', '--quiet', '-m', 'rename')
  const renamed = git('rev-parse', 'HEAD'), port = createLocalWorkspaceGit(root)
  const history = await port.historyPage!(path)
  fact(history.entries.length === 2 && history.entries[1]!.path === oldPath, 'History failed to map the rename lineage')
  const blame = await port.blameLines!(path)
  fact(blame.lines[0]?.origin.path === oldPath && blame.lines[0]?.origin.commit === base, 'Blame did not retain original path and commit')
  const old = await port.revisionFile!(blame.lines[0]!.origin)
  fact(old.text === baseText && !old.truncated, 'Historical navigation did not return exact old blob')
  const range = await port.range!(base, renamed, 'direct')
  fact(range.entries[0]?.previousPath === oldPath && range.comparison?.target === renamed, 'Direct comparison lost its pinned rename')
  await writeFile(join(root, path), baseText + 'stash worktree\n')
  await writeFile(join(root, 'untracked.txt'), 'stash untracked\n')
  git('stash', 'push', '--quiet', '--include-untracked', '-m', 'P7 stash')
  const stash = (await port.stashes!()).entries[0]!
  for (const component of ['worktree', 'index', 'untracked'] as const) {
    const snapshot = await port.stash!(stash.oid, component)
    fact(snapshot.comparison?.kind === 'stash' && !snapshot.notice, `Stash ${component} snapshot failed: ${snapshot.notice}`)
  }
  fact((await port.stash!(stash.oid, 'untracked')).entries.some(entry => entry.path === 'untracked.txt'), 'Stash untracked component missing')
  const stashBefore = git('rev-parse', 'refs/stash')
  git('checkout', '--quiet', '-b', 'other')
  const theirs = baseText.replace('base one', 'their one').replace('base two', 'their two')
  await writeFile(join(root, path), theirs); git('add', '--all'); git('commit', '--quiet', '-m', 'theirs')
  git('checkout', '--quiet', 'main')
  const ours = baseText.replace('base one', 'our one').replace('base two', 'our two')
  await writeFile(join(root, path), ours); git('add', '--all'); git('commit', '--quiet', '-m', 'ours')
  try { git('merge', '--no-commit', 'other') } catch { /* Expected content conflicts, checked below. */ }
  const entry = (await port.status()).entries.find(entry => entry.path === path && entry.group === 'conflict')
  fact(entry, 'Expected real unmerged index stages')
  const beforeIndex = await readFile(join(root, '.git', 'index')), head = git('rev-parse', 'HEAD')
  const persistence = createEditorPersistence(root, state)
  let dirty = false
  try {
    const merge = createLocalWorkspaceGitMerge(root, { git: port, files: createLocalWorkspaceFiles(root), persistence,
      hasUnsavedBuffer: () => dirty, canMutate: () => true })
    const capture = await merge.capture(entry)
    const blocks = capture.document.parts.filter(part => part.kind === 'conflict')
    fact(blocks.length === 2, 'Two independent conflicts did not align to two blocks')
    const choices = new Map(blocks.map((part, index) => [part.id, index ? 'theirs' as const : 'ours' as const]))
    const result = applyMergeChoices(capture.document, choices)
    dirty = true
    fact((await merge.save(capture, result)).status !== 'saved', 'A competing dirty editor did not block merge save')
    dirty = false
    fact((await merge.save(capture, result, undefined, () => false)).status !== 'saved', 'Preempted merge save was accepted')
    const saved = await merge.save(capture, result)
    fact(saved.status === 'saved', `Merge save failed: ${JSON.stringify(saved)}`)
    fact(await readFile(join(root, path), 'utf8') === baseText.replace('base one', 'our one').replace('base two', 'their two'), 'Merge saved incorrect conflict selections')
    fact((await readFile(join(root, '.git', 'index'))).equals(beforeIndex), 'Merge save changed index bytes')
    fact(git('ls-files', '--unmerged').split('\n').length === 3 && git('rev-parse', 'HEAD') === head, 'Merge save resolved stages or changed HEAD')
    fact(git('rev-parse', 'refs/stash') === stashBefore, 'Read-only stash review changed stash refs')
  } finally { await persistence.dispose() }
  return ['rename-history-and-blame-map-to-exact-blob', 'pinned-range-and-stash-components-read-only',
    'two-conflicts-save-exact-worktree-without-staging', 'merge-dirty-buffer-and-input-preemption-refused']
}
