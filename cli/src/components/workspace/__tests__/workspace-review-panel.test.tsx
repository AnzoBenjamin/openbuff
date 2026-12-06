import { expect, test } from 'bun:test'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import type { OutputDocument } from '../../../utils/output-document'
import type { WorkspaceReviewCapture, WorkspaceReviewNote, WorkspaceReviewPort } from '../../../workspace/workspace-review'
import { WorkspaceReviewNotes } from '../workspace-review-panel'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const note: WorkspaceReviewNote = {
  id: 'first', path: 'a.ts', rowKey: 'unstaged:a.ts', checkout: 'same-checkout', revision: 'captured-revision',
  startLine: 3, endLine: 3, newLine: 1, patch: '@@ -0,0 +1 @@\n+exact source',
  message: 'Original message', createdAt: 1, resolved: false,
}
const resolved = { ...note, id: 'resolved', path: 'b.ts', rowKey: undefined, resolved: true }

async function render({ exports = true, replies = true, currentCapture }: { exports?: boolean; replies?: boolean; currentCapture?: WorkspaceReviewCapture } = {}) {
  const { testRender } = await import('@opentui/react/test-utils')
  const notes = [note, resolved]
  const effects: string[] = [], documents: OutputDocument[] = [], attached: WorkspaceReviewNote[] = []
  const store: WorkspaceReviewPort = {
    list: async () => notes.slice(),
    add: async () => { throw new Error('Unexpected note creation') },
    resolve: async id => {
      effects.push(`resolve:${id}`)
      return update(id, item => ({ ...item, resolved: true }))
    },
    ...(replies ? { reply: async (id, message) => {
      effects.push(`reply:${id}`)
      return update(id, item => ({ ...item, replies: [...(item.replies ?? []), { message, createdAt: 2 }] }))
    } } : {}),
  }
  function update(id: string, change: (note: WorkspaceReviewNote) => WorkspaceReviewNote) {
    const index = notes.findIndex(item => item.id === id)
    return notes[index] = change(notes[index]!)
  }
  let setup!: Awaited<ReturnType<typeof testRender>>
  // Kitty encodes Escape as a complete CSI-u sequence, so this fixture tests
  // key ownership without depending on the terminal's bare-Escape timer.
  await React.act(async () => { setup = await testRender(<WorkspaceReviewNotes
    store={store} width={80} height={20} active={() => true}
    revision={item => item.rowKey ? 'known-different' : undefined} currentCapture={currentCapture}
    onAttach={item => attached.push(item)} onClose={() => effects.push('close')}
    onInspectExport={exports ? document => documents.push(document) : undefined}
  />, { width: 80, height: 20, kittyKeyboard: true }) })
  const frame = async () => {
    await React.act(async () => { await setup.renderOnce() })
    return setup.captureCharFrame()
  }
  const press = async (key: string) => {
    await React.act(async () => {
      if (key === 'enter') setup.mockInput.pressEnter()
      else if (key === 'escape') setup.mockInput.pressEscape()
      else setup.mockInput.pressKey(key)
    })
    return frame()
  }
  return { ...setup, press, frame, attached, documents, effects,
    close: () => React.act(async () => setup.renderer.destroy()) }
}

renderTest('review panel filters resolved notes and exports the visible scope without writing or attaching', async () => {
  const screen = await render()
  try {
    const initial = await screen.frame()
    expect(initial).toContain('Unresolved')
    expect(initial).toContain('outdated')
    expect(initial).not.toContain('b.ts')
    await screen.press('j')
    expect(JSON.parse(screen.documents[0]!.text)).toMatchObject({ filter: 'unresolved', notes: [{ id: note.id }] })
    expect(await screen.press('f')).toContain('b.ts')
    await screen.press('j')
    expect(JSON.parse(screen.documents[1]!.text)).toMatchObject({ filter: 'all', notes: [
      { id: note.id, status: 'outdated' }, { id: resolved.id, status: 'unknown' },
    ] })
    await screen.press('m')
    expect(screen.documents[2]).toMatchObject({ kind: 'markdown' })
    expect(screen.documents[2]!.text).toContain(note.patch)
    expect(screen.effects).toEqual([])
    expect(screen.attached).toEqual([])
  } finally { await screen.close() }
})

renderTest('review panel replies and inspects retained text; A attaches and X requires two presses', async () => {
  const screen = await render()
  try {
    expect(await screen.press('enter')).toContain('+exact source')
    expect(await screen.press('p')).toContain('Reply to review note')
    await React.act(async () => screen.mockInput.typeText('Abandoned reply'))
    expect(await screen.press('escape')).toContain('+exact source')
    expect(screen.effects).toEqual([])
    expect(await screen.press('p')).toContain('Reply to review note')
    await React.act(async () => screen.mockInput.typeText('Keep this reply'))
    expect(await screen.press('enter')).toContain('Keep this reply')
    expect(screen.effects).toEqual(['reply:first'])
    await screen.press('a')
    expect(screen.attached).toMatchObject([{ id: note.id, replies: [{ message: 'Keep this reply' }] }])
    expect(await screen.press('x')).toContain('Press X again')
    expect(screen.effects).toEqual(['reply:first'])
    await screen.press('enter')
    expect(await screen.press('x')).toContain('Press X again')
    expect(screen.effects).toEqual(['reply:first'])
    expect(await screen.press('x')).toContain('No unresolved review notes')
    expect(screen.effects).toEqual(['reply:first', 'resolve:first'])
  } finally { await screen.close() }
})

renderTest('a candidate is shown separately, without changing attachment, excerpt or resolution', async () => {
  const screen = await render({ currentCapture: {
    checkout: 'same-checkout', path: note.path, rowKey: note.rowKey!, revision: 'known-different',
    patch: 'diff --git a/a.ts b/a.ts\n@@ -0,0 +1,2 @@\n+inserted\n+exact source\n', truncated: false,
  } })
  try {
    expect(await screen.frame()).toContain('outdated · mapped')
    const detail = await screen.press('enter')
    expect(detail).toContain('Captured diff lines 3–3')
    expect(detail).toContain('Mapped candidate · diff lines 4–4')
    expect(detail).toContain('+exact source')
    await screen.press('a')
    await screen.press('j')
    expect(screen.attached).toEqual([note])
    expect(screen.effects).toEqual([])
    expect(JSON.parse(screen.documents[0]!.text).notes[0]).toMatchObject({
      status: 'outdated', resolved: false, patch: note.patch, reanchor: { revision: 'known-different', newLine: 2, startLine: 4 },
    })
  } finally { await screen.close() }
})

renderTest('older fake ports still inspect and attach without reply or export controls', async () => {
  const screen = await render({ exports: false, replies: false })
  try {
    const initial = await screen.frame()
    expect(initial).not.toContain('P Reply')
    expect(initial).not.toContain('Export MD')
    expect(await screen.press('enter')).toContain('+exact source')
    await screen.press('j')
    await screen.press('p')
    await screen.press('a')
    expect(screen.attached).toEqual([note])
    expect(screen.documents).toEqual([])
    expect(screen.effects).toEqual([])
  } finally { await screen.close() }
})
