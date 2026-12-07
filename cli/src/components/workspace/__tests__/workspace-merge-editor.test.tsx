import { expect, test } from 'bun:test'
import React from 'react'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { WorkspaceMergeEditor } from '../workspace-merge-editor'
import { EditorLifecycle, type EditorLifecyclePersistence } from '../../../editor/editor-lifecycle'
import type { EditorServices } from '../editor-pane'
import type { WorkspaceMergeCapture, WorkspaceGitMergePort } from '../../../workspace/workspace-git-merge'
import type { WorkspaceChangeEntry } from '../../../workspace/workspace-git'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const entry: WorkspaceChangeEntry = { id: 'conflict:a.ts', path: 'a.ts', group: 'conflict', status: 'UU' }
const original = '<<<<<<< ours\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> theirs\r\n'
const capture: WorkspaceMergeCapture = { id: 'capture', path: entry.path, entry,
  base: { text: 'base\r\n', oid: 'a'.repeat(40) }, ours: { text: 'ours\r\n', oid: 'b'.repeat(40) }, theirs: { text: 'theirs\r\n', oid: 'c'.repeat(40) },
  result: { path: entry.path, text: original, kind: 'text', truncated: false, byteLength: Buffer.byteLength(original), revision: 'disk' },
  document: { parts: [{ kind: 'conflict', id: 'one', base: 'base\r\n', ours: 'ours\r\n', theirs: 'theirs\r\n', original }] },
}
async function fixture(width = 80, captured = capture) {
  const saved: string[] = [], journal: unknown[] = []
  let active = true, closed = 0
  const persistence = {
    initializeRecovery: async () => {}, listRecovery: async () => [], enqueueRecovery: (state: unknown) => { journal.push(state) },
    enqueueRecoveryBatch: (states: readonly unknown[]) => { journal.push(...states) }, flushRecovery: async () => {}, retainRecovery: (states: readonly unknown[]) => { journal.push(...states) },
    save: async () => { throw new Error('Use the merge service') }, writeRecovery: async () => {}, readRecovery: async () => undefined, clearRecovery: async () => {},
  } as unknown as EditorServices['persistence'] & EditorLifecyclePersistence
  const lifecycle = new EditorLifecycle(persistence)
  const port: WorkspaceGitMergePort = { capture: async () => captured, save: async (basis, text, signal, owns) => {
    expect(basis).toBe(captured); expect(signal?.aborted).toBe(false); expect(owns?.()).toBe(true)
    saved.push(text); return { status: 'saved', revision: 'post', receiptId: 'receipt' }
  } }
  const { testRender } = await import('@opentui/react/test-utils')
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { screen = await testRender(<WorkspaceMergeEditor port={port} entry={entry} services={{ persistence, lifecycle }} width={width} height={24} active={() => active} lifecycleActive={() => true} onClose={() => closed++} onSaved={() => {}} />, { width, height: 24, kittyKeyboard: true }) })
  const frame = async () => { await React.act(async () => { await screen.renderOnce() }); return screen.captureCharFrame() }
  const press = async (key: string) => { await React.act(async () => { if (key === 'escape') screen.mockInput.pressEscape(); else if (key === '\x13') screen.mockInput.pressKey('s', { ctrl: true }); else if (key === '\x1a') screen.mockInput.pressKey('z', { ctrl: true }); else screen.mockInput.pressKey(key) }); return frame() }
  const paste = async (text: string) => { await React.act(async () => { await screen.mockInput.pasteBracketedText(text) }); return frame() }
  const batch = async (...keys: string[]) => { await React.act(async () => { for (const key of keys) screen.mockInput.pressKey(key) }); return frame() }
  const pasteAndAccept = async (text: string) => { await React.act(async () => { await screen.mockInput.pasteBracketedText(text); screen.mockInput.pressEnter({ ctrl: true }) }); return frame() }
  return { frame, press, paste, pasteAndAccept, batch, saved, journal, lifecycle, setActive: (value: boolean) => { active = value }, closed: () => closed, close: () => React.act(async () => screen.renderer.destroy()) }
}

nativeTest.each([60, 140])('merge chooses exact CRLF text without writing until Save at width %s', async width => {
  const screen = await fixture(width)
  try {
    expect(await screen.frame()).toContain('1 unresolved')
    await screen.press('\x13'); expect(screen.saved).toEqual([])
    await screen.press('o'); expect(await screen.frame()).toContain('0 unresolved')
    expect(screen.saved).toEqual([])
    expect(screen.journal).toContainEqual(expect.objectContaining({ path: 'a.ts', text: 'ours\r\n', dirty: true }))
    await screen.press('\x1a'); expect(await screen.frame()).toContain('1 unresolved')
    await screen.press('t'); await screen.press('\x13')
    expect(screen.saved).toEqual(['theirs\r\n'])
    expect(await screen.frame()).toContain('Index remains unchanged')
  } finally { await screen.close() }
})

nativeTest('preemption blocks merge choices and dirty close offers lifecycle protection', async () => {
  const screen = await fixture()
  try {
    screen.setActive(false); await screen.press('a'); await screen.press('\x13')
    expect(screen.saved).toEqual([]); expect(screen.journal).toEqual([])
    screen.setActive(true); await screen.press('a'); await screen.press('escape')
    expect(screen.closed()).toBe(0)
    expect(screen.lifecycle.getSnapshot()).toMatchObject({ label: 'Close merge result', paths: ['a.ts'] })
    await React.act(async () => screen.lifecycle.choose('keep'))
    expect(screen.closed()).toBe(1); expect(screen.saved).toEqual([])
  } finally { await screen.close() }
})

nativeTest('a single input batch selects the new conflict before choosing a side', async () => {
  const first = capture.document.parts[0]!
  if (first.kind !== 'conflict') throw new Error('Expected conflict')
  const second = { ...first, id: 'two', ours: 'second ours\r\n', theirs: 'second theirs\r\n' }
  const screen = await fixture(80, { ...capture, result: { ...capture.result, text: original + original }, document: { parts: [first, second] } })
  try {
    await screen.frame(); await screen.batch('n', 't')
    expect(screen.journal).toContainEqual(expect.objectContaining({ text: original + 'second theirs\r\n' }))
    expect(await screen.frame()).toContain('block 2/2')
    expect(screen.saved).toEqual([])
  } finally { await screen.close() }
})

nativeTest('paste and accept in the same native batch retains the accepted custom bytes', async () => {
  const screen = await fixture()
  try {
    await screen.frame(); await screen.press('e'); await screen.pasteAndAccept('custom')
    await screen.press('\x13')
    expect(screen.saved).toEqual(['ours\r\ncustom'])
  } finally { await screen.close() }
})

nativeTest('custom result paste is journaled before accepting the block and Escape restores its prior choice', async () => {
  const screen = await fixture()
  try {
    await screen.frame(); await screen.press('e'); await screen.paste('custom')
    expect(screen.journal).toContainEqual(expect.objectContaining({ text: 'ours\r\ncustom', dirty: true }))
    expect(screen.saved).toEqual([])
    await screen.press('escape')
    expect(await screen.frame()).toContain('1 unresolved')
    await screen.press('o'); await screen.press('escape')
    screen.setActive(false) // The lifecycle prompt now owns keyboard input.
    await React.act(async () => screen.lifecycle.choose('save'))
    expect(screen.saved).toEqual(['ours\r\n'])
    expect(screen.closed()).toBe(1)
  } finally { await screen.close() }
})
