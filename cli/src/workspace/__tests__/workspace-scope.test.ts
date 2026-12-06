import { afterEach, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createLocalWorkspaceFiles } from '../workspace-files'
import { createScopedWorkspaceFiles, workspacePathInScope, workspaceScopeOf } from '../workspace-scope'
import { searchWorkspace } from '../workspace-search'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))) })
async function fixture(entries: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openbuff-scope-')); roots.push(root)
  for (const [name, text] of Object.entries(entries)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await writeFile(path.join(root, name), text)
  }
  return { root, files: createLocalWorkspaceFiles(root) }
}

test('nested gitignore anchoring, negations, escaped spaces and ignored-parent semantics match shared listing/search scope', async () => {
  const { files } = await fixture({
    '.gitignore': '*.log\n/root-only\nblocked/\nspace\\ name.txt\n',
    'src/.gitignore': '!keep.log\n/local.txt\n',
    'src/drop.log': '', 'src/keep.log': '', 'root-only': '', 'src/root-only': '',
    'src/local.txt': '', 'src/deep/local.txt': '', 'src/regular.txt': '',
    'blocked/.gitignore': '!child.txt\n', 'blocked/child.txt': '',
    'space name.txt': '', '.hidden': '',
  })
  const scoped = createScopedWorkspaceFiles(files)
  expect(workspaceScopeOf(scoped)).toEqual({ hidden: false, ignored: false })
  expect((await scoped.listDirectory('')).entries.map(entry => entry.path)).toEqual(['src'])
  expect((await scoped.listDirectory('src')).entries.map(entry => entry.path)).toEqual(['src/deep', 'src/keep.log', 'src/regular.txt', 'src/root-only'])
  expect(await workspacePathInScope(scoped, 'blocked/child.txt')).toBe(false)
  expect(await workspacePathInScope(scoped, 'src/new.log')).toBe(false)
  const result = await searchWorkspace(scoped, '', { kind: 'path' })
  expect(result.matches.map(match => match.path).sort()).toEqual(['src/deep/local.txt', 'src/keep.log', 'src/regular.txt', 'src/root-only'])
})

test('hidden and ignored flags are independent; all-files removes legacy vendor/dist skips without widening safe reads', async () => {
  const { files } = await fixture({ '.gitignore': 'dist/\n', '.hidden': 'hit', 'dist/built': 'hit', 'vendor/source': 'hit', '.git/config': 'private' })
  const normal = createScopedWorkspaceFiles(files)
  expect((await searchWorkspace(normal, '', { kind: 'path' })).matches.map(match => match.path)).toEqual(['vendor/source'])
  const all = createScopedWorkspaceFiles(files, { hidden: true, ignored: true })
  const result = await searchWorkspace(all, '', { kind: 'path' })
  expect(result.matches.map(match => match.path).sort()).toEqual(['.gitignore', '.hidden', 'dist/built', 'vendor/source'])
  expect((await createScopedWorkspaceFiles(files, { hidden: true }).listDirectory('')).entries.map(entry => entry.path)).toEqual(['vendor', '.gitignore', '.hidden'])
  await expect(all.readFile('.git/config')).rejects.toThrow(/Git internals/)
})

test('filtered pages fill the requested limit and carry opaque raw offsets and ignore-generation revisions', async () => {
  const { root, files } = await fixture({ '.gitignore': 'a*\n', a0: '', a1: '', a2: '', b0: '', b1: '', b2: '', b3: '' })
  const scoped = createScopedWorkspaceFiles(files)
  const first = await scoped.listDirectory('', undefined, { limit: 2 })
  expect(first.entries.map(entry => entry.name)).toEqual(['b0', 'b1'])
  expect(first.nextOffset).toBeGreaterThan(2)
  const last = await scoped.listDirectory('', undefined, { limit: 2, offset: first.nextOffset, revision: first.revision })
  expect(last.entries.map(entry => entry.name)).toEqual(['b2', 'b3'])
  expect(last.truncated).toBe(false)
  await writeFile(path.join(root, '.gitignore'), 'b*\n')
  await expect(scoped.listDirectory('', undefined, { limit: 2, offset: first.nextOffset, revision: first.revision })).rejects.toThrow(/scope revision changed/)
})

test('ignore-file read failures and truncation cannot silently grant wider scope; cancellation rejects', async () => {
  const { files } = await fixture({ '.gitignore': 'x'.repeat(300000), file: '' })
  await expect(createScopedWorkspaceFiles(files).listDirectory('')).rejects.toThrow(/completely read/)
  await expect(createScopedWorkspaceFiles(files).listDirectory('', AbortSignal.abort())).rejects.toThrow()
})
