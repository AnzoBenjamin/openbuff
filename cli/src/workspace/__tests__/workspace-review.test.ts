import { expect, test } from 'bun:test'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createReviewExport, createReviewSelection, createWorkspaceReviewStore,
  MAX_WORKSPACE_REVIEW_MESSAGE_BYTES, MAX_WORKSPACE_REVIEW_REPLIES,
  reanchorReviewNote, reviewAnchor, reviewComparisonKey, reviewHunkLines, reviewOverviewAnchor, reviewSide,
  type WorkspaceReviewCapture, type WorkspaceReviewNote,
} from '../workspace-review'
import { createWorkspaceSelectionAttachment, MAX_WORKSPACE_SELECTION_BYTES } from '../source-selection'

const patch = 'diff --git a/a.ts b/a.ts\n@@ -4,2 +4,2 @@\n before\n-old\n+new\n'
const selection = { root: '/example', kind: 'changes' as const, path: 'a.ts', startLine: 4, endLine: 5, text: '-old\n+new', revision: 'exact-revision', truncated: false }

test('overview binds the full inventory independently of its displayed order', () => {
  const rows = [
    { id: 'staged:a', path: 'a', basis: { checkout: 'repo', revision: 'one' } },
    { id: 'unstaged:b', path: 'b', basis: { checkout: 'repo', revision: 'two' } },
  ]
  const review = reviewOverviewAnchor('local', rows)!
  expect(review.overview).toBe(true)
  expect(reviewOverviewAnchor('local', [...rows].reverse())).toEqual(review)
  expect(reviewOverviewAnchor('staged', rows)!.rowKey).not.toBe(review.rowKey)
  expect(reviewOverviewAnchor('local', rows.slice(1))!.revision).not.toBe(review.revision)
  expect(reviewOverviewAnchor('local', [...rows, { id: 'other', path: 'c' }])).toBeUndefined()
})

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
    expect(note.replies).toBeUndefined()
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

test('bounded replies survive reopening without changing the anchor or resolving the note', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-replies-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private')
    await mkdir(root)
    const store = createWorkspaceReviewStore(root, state)
    const note = await store.add(reviewAnchor(selection, patch)!, 'Original request')
    const reopened = createWorkspaceReviewStore(root, state)
    await expect(reopened.reply(note.id, '  \n  ')).rejects.toThrow('reply')
    await expect(reopened.reply(note.id, 'é'.repeat(MAX_WORKSPACE_REVIEW_MESSAGE_BYTES / 2 + 1))).rejects.toThrow('reply')
    const [first, second] = await Promise.all([store.reply(note.id, 'First\nreply'), store.reply(note.id, 'Second reply')])
    expect(first.replies?.map(reply => reply.message)).toEqual(['First\nreply'])
    expect(second.replies?.map(reply => reply.message)).toEqual(['First\nreply', 'Second reply'])
    for (let i = 2; i < MAX_WORKSPACE_REVIEW_REPLIES; i++) await reopened.reply(note.id, `Reply ${i + 1}`)
    const [retained] = await createWorkspaceReviewStore(root, state).list()
    expect(retained).toBeDefined()
    expect(retained).toEqual({ ...note, replies: retained!.replies })
    expect(retained!.replies).toHaveLength(MAX_WORKSPACE_REVIEW_REPLIES)
    const exported = createReviewExport([retained!], () => 'changed-revision', 'json', 'unresolved')
    expect(JSON.parse(exported.text).notes[0]).toMatchObject({ revision: note.revision, status: 'outdated', patch: note.patch, replies: retained!.replies })
    await expect(reopened.reply(note.id, 'Over the cap')).rejects.toThrow('limit')
    expect(await store.resolve(note.id)).toEqual({ ...retained, resolved: true })
    expect(await readdir(root)).toEqual([])
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

test('viewed state is private and matches only exact row and revision keys after reopening', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-viewed-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private'), foreign = join(tmp, 'other')
    await Promise.all([mkdir(root), mkdir(foreign)])
    const a = createWorkspaceReviewStore(root, state), b = createWorkspaceReviewStore(root, state)
    const row = 'unstaged:./x\t.ts', revision = 'exact-revision'
    expect(await a.isViewed(row, revision)).toBe(false)
    await Promise.all([a.markViewed(row, revision), b.markViewed('staged:x.ts', 'other-rev')])
    await a.markViewed(row, revision)
    const reopened = createWorkspaceReviewStore(root, state)
    expect(await reopened.isViewed(row, revision)).toBe(true)
    expect(await reopened.isViewed('staged:x.ts', 'other-rev')).toBe(true)
    expect(await reopened.isViewed(row, revision + '-new')).toBe(false)
    expect(await reopened.isViewed('unstaged:x\t.ts', revision)).toBe(false)
    expect(await createWorkspaceReviewStore(foreign, state).isViewed(row, revision)).toBe(false)
    expect(await reopened.list()).toEqual([])
    await expect(reopened.markViewed('', revision)).rejects.toThrow('viewed')
    await expect(reopened.markViewed('é'.repeat(4097), revision)).rejects.toThrow('viewed')
    expect(await readdir(root)).toEqual([])
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

test('viewed retention evicts the oldest entries rather than exceeding its serialized byte bound', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-viewed-limit-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private')
    await mkdir(root)
    const store = createWorkspaceReviewStore(root, state)
    const row = '\u001f'.repeat(8192) // Valid key; JSON escaping expands it to 48 KiB.
    for (const revision of ['first', 'second', 'third']) await store.markViewed(row, revision)
    const reopened = createWorkspaceReviewStore(root, state)
    expect(await reopened.isViewed(row, 'first')).toBe(false)
    expect(await reopened.isViewed(row, 'second')).toBe(true)
    expect(await reopened.isViewed(row, 'third')).toBe(true)
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

const exportNote = {
  ...reviewAnchor(selection, patch)!,
  id: 'fixture-note', rowKey: 'unstaged:a.ts',
  patch: '@@ -4,2 +4,2 @@\n-old  \r\n+new ``` \u001b[31mexact\u001b[0m  \r\n',
  message: 'Note\n```\ntext', createdAt: 123, resolved: false,
  replies: [{ message: 'Reply\n```\n  exact', createdAt: 456 }],
} satisfies WorkspaceReviewNote

test('both exports keep the exact patch and replies, range and side, and distinguish outdated from unknown', () => {
  const unknown = { ...exportNote, id: 'unknown', path: 'gone.ts', rowKey: undefined, resolved: true }
  const current = { ...exportNote, id: 'current' }
  const revision = (note: WorkspaceReviewNote) => note.id === exportNote.id ? 'live-revision' : note.id === current.id ? current.revision : undefined
  const notes = [exportNote, unknown, current]
  const json = createReviewExport(notes, revision, 'json', 'all')
  expect(json.kind).toBe('json')
  const report = JSON.parse(json.text)
  expect(report).toMatchObject({ version: 1, filter: 'all', notes: [
    { id: 'fixture-note', path: 'a.ts', rowKey: 'unstaged:a.ts', revision: 'exact-revision', liveRevision: 'live-revision', status: 'outdated', side: 'both', range: { startLine: 4, endLine: 5, oldLine: 5 }, resolved: false, patch: exportNote.patch, message: exportNote.message, replies: exportNote.replies },
    { id: 'unknown', status: 'unknown', liveRevision: null, resolved: true },
    { id: 'current', status: 'current', liveRevision: 'exact-revision' },
  ] })
  const markdown = createReviewExport(notes, revision, 'markdown', 'unresolved')
  expect(markdown.kind).toBe('markdown')
  expect(markdown.text).toContain(`\n${exportNote.patch}\n`)
  expect(markdown.text).toContain(`\n${exportNote.replies[0]!.message}\n`)
  expect(markdown.text).toContain('~~~diff')
  expect(markdown.copySection?.(markdown.landmarks[0]!.id)).toBe(markdown.text)
  expect(json.copySection?.(json.landmarks[0]!.id)).toBe(json.text)
  expect(markdown.text).toContain('outdated')
  expect(markdown.text).not.toContain('gone.ts')
  for (const [body, side] of [['-old', 'old'], ['+new', 'new'], [' both', 'both'], ['\\ No newline at end of file', 'unknown']] as const)
    expect(reviewSide(`@@ -3 +3 @@\n${body}`)).toBe(side)
})

const originalPatch = [
  'diff --git a/a.ts b/a.ts', 'index aaa..bbb 100644', '--- a/a.ts', '+++ b/a.ts',
  '@@ -4,3 +4,3 @@ example', ' before  \r', '-old', '+new', ' after', '',
].join('\n')
const originalRange = { ...selection, startLine: 6, endLine: 8, text: ' before  \r\n-old\n+new' }
const reanchorScope = { path: 'a.ts', rowKey: '["unstaged","a.ts"]', checkout: 'exact-checkout' }
const laterPatch = originalPatch.replace('@@ -4,3 +4,3 @@ example\n', '@@ -7,3 +7,4 @@ moved\n+inserted\n')
const capture: WorkspaceReviewCapture = { ...reanchorScope, revision: 'later-revision', patch: laterPatch, truncated: false }
const movingNote: WorkspaceReviewNote = Object.freeze({
  ...reviewAnchor(originalRange, originalPatch, reanchorScope)!,
  id: 'moving-note', message: 'Review this change', createdAt: 123, resolved: false,
})

test('reanchor finds the unique exact snippet with shifted diff offsets and source coordinates', () => {
  expect(reanchorReviewNote(movingNote, capture)).toEqual({
    path: movingNote.path, rowKey: reanchorScope.rowKey, revision: capture.revision, side: 'both',
    startLine: 7, endLine: 9, oldLine: 7, newLine: 8,
  })
  expect(movingNote).toMatchObject({ revision: selection.revision, startLine: 6, endLine: 8, oldLine: 4, newLine: 4, resolved: false })
  expect(movingNote.patch).toBe('@@ -4,3 +4,3 @@ example\n' + originalRange.text)
})

test('identical excerpts cannot move between comparison kinds, refs, parents or stash components after reload', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-scope-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private')
    await mkdir(root)
    const store = createWorkspaceReviewStore(root, state)
    const rowKey = '["comparison","a.ts"]'
    const base = { ref: 'main', refRevision: 'source', base: 'base', target: 'tip' }
    const comparisons = [base, { ...base, ref: 'other' }, { ...base, kind: 'range' },
      { ...base, kind: 'commit', parent: 1 }, { ...base, kind: 'commit', parent: 2 },
      { ...base, kind: 'stash', ref: 'oid1', stashComponent: 'worktree' },
      { ...base, kind: 'stash', ref: 'oid1', stashComponent: 'index' },
      { ...base, kind: 'stash', ref: 'oid2', stashComponent: 'index' }] as const
    for (const comparison of comparisons) {
      const comparisonKey = reviewComparisonKey(comparison)
      const note = await store.add(reviewAnchor(originalRange, originalPatch, { ...reanchorScope, rowKey, comparisonKey })!, 'retain scope')
      const retained = (await createWorkspaceReviewStore(root, state).list()).find(item => item.id === note.id)!
      expect(retained.comparisonKey).toBe(comparisonKey)
      for (const other of comparisons) {
        const candidate = { ...capture, rowKey, comparisonKey: reviewComparisonKey(other) }
        expect(!!reanchorReviewNote(retained, candidate)).toBe(comparison === other)
        expect(reanchorReviewNote({ ...retained, comparisonKey: undefined }, candidate)).toBeUndefined()
      }
    }
    expect(reanchorReviewNote({ ...movingNote, rowKey }, { ...capture, rowKey })).toBeUndefined()
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

test('reanchor refuses missing, flipped, inexact, duplicate, binary, or incomplete snippets and scopes', () => {
  const noMatch: Array<[string, Partial<WorkspaceReviewCapture>]> = [
    ['different path', { path: './a.ts' }], ['different checkout', { checkout: 'other-checkout' }],
    ['different row', { rowKey: '["staged","a.ts"]' }], ['same revision is not a mapping', { revision: movingNote.revision }],
    ['limited', { truncated: true }], ['absent', { patch: '' }],
    ['binary', { patch: 'diff --git a/a.ts b/a.ts\nGIT binary patch\nliteral 2\nfoo\n' }],
    ['duplicates across hunks', { patch: capture.patch + '@@ -20,3 +20,3 @@\n before  \r\n-old\n+new\n after\n' }],
    ['duplicates within one hunk', { patch: 'diff --git a/a.ts b/a.ts\n@@ -1,4 +1,4 @@\n before  \r\n-old\n+new\n before  \r\n-old\n+new\n' }],
    ['partial hunk', { patch: capture.patch.replace(' after\n', '') }],
    ['another file section', { patch: capture.patch + 'diff --git a/b.ts b/b.ts\n@@ -0,0 +1 @@\n+other\n' }],
    ['opposite signs', { patch: capture.patch.replace('-old\n+new', '+old\n-new') }],
    ['changed context', { patch: capture.patch.replace(' before  \r', ' before\r') }],
    ['same words are now context', { patch: 'diff --git a/a.ts b/a.ts\n@@ -1,3 +1,3 @@\n before  \r\n old\n new\n' }],
    ['missing side', { patch: capture.patch.replace('@@ -7,3 +7,4 @@', '@@ -7,3 +7,3 @@').replace('+new\n', '') }],
    ['lossy text', { patch: capture.patch.replace(' after', ' after\ufffd') }],
  ]
  for (const [label, override] of noMatch) expect(reanchorReviewNote(movingNote, { ...capture, ...override }), label).toBeUndefined()
  expect(reanchorReviewNote({ ...movingNote, rowKey: undefined }, capture)).toBeUndefined()
  expect(reanchorReviewNote({ ...movingNote, checkout: undefined }, capture)).toBeUndefined()

  const firstAddition = { ...movingNote, startLine: 8, endLine: 8, oldLine: undefined, newLine: 5, patch: '@@ -4,3 +4,3 @@ example\n+new' }
  expect(reanchorReviewNote(firstAddition, capture)).toMatchObject({ side: 'new', startLine: 9, endLine: 9, newLine: 9 })
  expect(reanchorReviewNote(firstAddition, { ...capture, patch: capture.patch.replace('+new', '-new').replace('@@ -7,3 +7,4 @@', '@@ -7,4 +7,3 @@') })).toBeUndefined()
})

test('reanchor requires the complete hunk when the retained selection includes the header', () => {
  const note = { ...movingNote, ...reviewAnchor({ ...originalRange, startLine: 5, endLine: 9,
    text: originalPatch.split('\n').slice(4, 9).join('\n'),
  }, originalPatch, reanchorScope)! }
  expect(reanchorReviewNote(note, capture)).toBeUndefined()
  const shifted = { ...capture, patch: originalPatch.replace('@@ -4,3 +4,3 @@ example', '@@ -7,3 +8,3 @@ shifted') }
  expect(reanchorReviewNote(note, shifted)).toEqual({
    path: movingNote.path, rowKey: reanchorScope.rowKey, revision: shifted.revision, side: 'both', startLine: 5, endLine: 9,
  })
})

test('scoped notes survive reload without ever storing candidate coordinates; multi-file origins stay unscoped', async () => {
  const multiFile = originalPatch + 'diff --git a/b.ts b/b.ts\n@@ -0,0 +1 @@\n+another file\n'
  const unsafeAnchor = reviewAnchor(originalRange, multiFile, reanchorScope)!
  expect(unsafeAnchor).toMatchObject({ rowKey: reanchorScope.rowKey, patch: movingNote.patch })
  expect(unsafeAnchor.checkout).toBeUndefined()
  expect(reanchorReviewNote({ ...movingNote, ...unsafeAnchor, checkout: unsafeAnchor.checkout }, capture)).toBeUndefined()

  const tmp = await mkdtemp(join(tmpdir(), 'ob-review-reanchor-'))
  try {
    const root = join(tmp, 'project'), state = join(tmp, 'private')
    await mkdir(root)
    const store = createWorkspaceReviewStore(root, state)
    const added = await store.add(reviewAnchor(originalRange, originalPatch, reanchorScope)!, movingNote.message)
    const [retained] = await createWorkspaceReviewStore(root, state).list()
    expect(retained).toEqual(added)
    expect(retained).toMatchObject({ checkout: reanchorScope.checkout, revision: movingNote.revision, patch: movingNote.patch })
    expect(reanchorReviewNote(retained!, capture)).toMatchObject({ startLine: 7, endLine: 9 })
    expect(await store.list()).toEqual([added])
  } finally { await rm(tmp, { recursive: true, force: true }) }
})

test('reanchor is separate from the exact original excerpt and range in Markdown and JSON', () => {
  const revision = () => capture.revision
  const mapped = reanchorReviewNote(movingNote, capture)
  const json = createReviewExport([movingNote], revision, 'json', 'all', capture)
  const report = JSON.parse(json.text).notes[0]
  expect(report).toMatchObject({
    revision: movingNote.revision, patch: movingNote.patch, status: 'outdated', resolved: false,
    range: { startLine: 6, endLine: 8, oldLine: 4, newLine: 4 }, reanchor: mapped,
  })
  const markdown = createReviewExport([movingNote], revision, 'markdown', 'all', capture)
  expect(markdown.text).toContain(`\n${movingNote.patch}\n`)
  expect(markdown.text).toContain('"reanchor": {')
  expect(markdown.text).toContain('"revision": "later-revision"')
  const later = createReviewExport([movingNote], () => 'not-the-loaded-revision', 'json', 'all', capture)
  expect(JSON.parse(later.text).notes[0]).not.toHaveProperty('reanchor')
  const limited = createReviewExport([movingNote], revision, 'json', 'all', { ...capture, truncated: true })
  expect(JSON.parse(limited.text).notes[0]).toMatchObject({ status: 'outdated', patch: movingNote.patch })
  expect(JSON.parse(limited.text).notes[0]).not.toHaveProperty('reanchor')
})

test('selected-note attachment fits whole replies under the full attachment cap and preserves the excerpt', () => {
  const replies = Array.from({ length: MAX_WORKSPACE_REVIEW_REPLIES }, (_, i) => ({
    message: `reply-${i + 1}-` + 'é'.repeat(1000), createdAt: i,
  }))
  const note = { ...exportNote, patch: '@@ -1 +1 @@\n+' + 'z'.repeat(20 * 1024 - 13), replies }
  const captured = createReviewSelection('/project', note, 'different-revision')
  const attachment = createWorkspaceSelectionAttachment(captured, 'fixture')!
  expect(captured).toMatchObject({ revision: note.revision, path: note.path, startLine: note.startLine, endLine: note.endLine, truncated: false })
  expect(captured.text).toContain(note.patch)
  expect(attachment.content).toContain(replies[0]!.message)
  expect(attachment.content).not.toContain('reply-8-')
  expect(attachment.content).toContain('omitted')
  expect(Buffer.byteLength(attachment.content)).toBeLessThanOrEqual(MAX_WORKSPACE_SELECTION_BYTES)
  const json = createReviewExport([note], () => undefined, 'json', 'all')
  expect(JSON.parse(json.text).notes[0]).toMatchObject({ patch: note.patch, replies })
})
