import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createReviewSelection, createWorkspaceReviewStore, reviewAnchor, reviewHunkLines } from '../workspace-review'

const patch = 'diff --git a/a.ts b/a.ts\n@@ -4,2 +4,2 @@\n before\n-old\n+new\n'
const selection = { root: '/example', kind: 'changes' as const, path: 'a.ts', startLine: 4, endLine: 5, text: '-old\n+new', revision: 'exact-revision', truncated: false }

test('diff comment binds actual patch text, hunk and old/new coordinates', () => {
  expect(reviewHunkLines(patch)).toEqual([2])
  expect(reviewAnchor(selection, patch)).toMatchObject({ oldLine: 5, patch: '@@ -4,2 +4,2 @@\n-old\n+new' })
  expect(reviewAnchor({ ...selection, text: '+different' }, patch)).toBeUndefined()
  expect(reviewAnchor({ ...selection, truncated: true }, patch)).toBeUndefined()
  expect(reviewAnchor({ ...selection, revision: undefined }, patch)).toBeUndefined()
})

test('private note survives reload, stages historical bytes, and resolves explicitly', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-notes-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private')
    await mkdir(root)
    const store = createWorkspaceReviewStore(root, state)
    expect(await store.list()).toEqual([])
    const note = await store.add(reviewAnchor(selection, patch)!, 'Please fix this line.')
    const reopened = createWorkspaceReviewStore(root, state)
    expect(await reopened.list()).toEqual([note])
    const attachment = createReviewSelection(root, note, 'different-revision')
    expect(attachment.revision).toEqual('exact-revision')
    expect(attachment.text).toContain('historical capture')
    expect(attachment.text).toContain('-old\n+new')
    expect((await reopened.resolve(note.id)).resolved).toBe(true)
    expect((await store.list())[0]?.resolved).toBe(true)
    const foreign = join(tmp, 'different-project'); await mkdir(foreign)
    expect(await createWorkspaceReviewStore(foreign, state).list()).toEqual([])
  } finally { await rm(tmp, { recursive: true, force: true }) }
})
