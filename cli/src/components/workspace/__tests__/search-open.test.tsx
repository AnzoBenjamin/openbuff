import { expect, test } from 'bun:test'
import React from 'react'
import { NativeError, NativeStatus } from '@opentui/core'

import { activateSearchOpen, prepareSearchOpen } from '../search-open'
import { searchWorkspace } from '../../../workspace/workspace-search'
import { EditorTabs, observeEditorSnapshot } from '../../../editor/editor-tabs'
import { initializeThemeStore } from '../../../hooks/use-theme'
import type { WorkspaceFilesPort, WorkspaceFileSnapshot } from '../../../workspace/workspace-files'
import { RepositoryBrowserScreen } from '../repository-browser-screen'
import type { EditorServices } from '../editor-pane'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const file = (path: string) => ({ path, name: path, kind: 'file' as const })
const snapshot = (path: string, text: string, fileVersion = 'v1'): WorkspaceFileSnapshot => ({
  path, text, kind: 'text', byteLength: Buffer.byteLength(text), revision: `revision-${fileVersion}`, fileVersion, truncated: false,
})
const services: EditorServices = { persistence: {
  save: async () => { throw new Error('Unexpected save') }, writeRecovery: async () => {},
  readRecovery: async () => undefined, clearRecovery: async () => {},
} }

async function browser(files: WorkspaceFilesPort) {
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await React.act(async () => testRender(<RepositoryBrowserScreen root="/fixture" mode="files"
    files={files} editorServices={services} onClose={() => {}} onModeChange={() => {}}
    observation={{ subscribe: () => () => {}, dispose: () => {} }} />, { width: 110, height: 30 }))
  const frame = async () => {
    await React.act(async () => { await setup.renderOnce() })
    for (let attempt = 1; ; attempt++) {
      try { return setup.captureCharFrame() }
      catch (error) {
        if (attempt >= 12 || !(error instanceof NativeError) || error.status !== NativeStatus.OutputBusy ||
          error.operation !== 'ot_session_acquire_buffer_lease') throw error
        await Bun.sleep(16)
      }
    }
  }
  const wait = async (target: string) => {
    for (let i = 0; i < 100; i++) {
      const text = await frame()
      if (text.includes(target)) return text
      await React.act(async () => { await Bun.sleep(10) })
    }
    const value = await frame()
    expect(value).toContain(target)
    return value
  }
  const press = async (key: string) => {
    await React.act(async () => { setup.mockInput.pressKey(key); await Bun.sleep(key === '\x1b' ? 55 : 5) })
    return frame()
  }
  await frame()
  return { press, frame, wait, search: async () => {
    await press('\x1b[102;6u')
    await React.act(async () => setup.mockInput.typeText('needle'))
    return wait('hit.txt:2:')
  }, close: () => React.act(async () => setup.renderer.destroy()) }
}

nativeTest.each(['disk', 'window', 'legacy'])('the browser refuses a changed %s after search without selecting the stale line', async kind => {
  const text = 'one\nneedle\n'
  let opening = false, reads = 0
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', truncated: false, entries: [file('hit.txt')] }),
    readFile: async path => {
      if (!opening) return snapshot(path, text)
      reads++
      if (kind === 'window') return { ...snapshot(path, 'one'), truncated: true, byteLength: text.length }
      return snapshot(path, 'one\nREPLACEMENT', 'v2')
    },
  }
  if (kind !== 'legacy') files.readRange = async (path, { offset, length }) => {
    const value = opening && length > 0 ? 'one\nREPLACEMENT' : text
    return { path, offset, nextOffset: Math.min(value.length, offset + length), byteLength: value.length,
      text: value.slice(offset, offset + length), kind: 'text', truncated: offset + length < value.length,
      version: value === text ? 'v1' : 'v2' }
  }
  const screen = await browser(files)
  try {
    await screen.search()
    opening = true
    await screen.press('\r')
    expect(await screen.wait('result is stale')).not.toContain('REPLACEMENT')
    expect(reads).toBe(1)
    expect(await screen.press('\x1b')).toContain('Select an entry')
  } finally { await screen.close() }
})

test('prepared dirty matches never clear live disk conflicts or activate replacement owners', async () => {
  const tabs = new EditorTabs()
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', truncated: false, entries: [] }),
    readFile: async () => { throw new Error('Unexpected disk read') },
  }
  const seed = () => {
    const tab = tabs.open(snapshot('hit.txt', 'old')).tab!
    tab.buffer.insert('needle')
    observeEditorSnapshot(tab, snapshot('hit.txt', 'external', 'v2'))
    return tab
  }
  const first = seed()
  const { matches } = await searchWorkspace(files, 'needle', { kind: 'text', buffers: [{ ...first.buffer.snapshot(), owner: first.buffer.textView }] })
  const target = await prepareSearchOpen(files, tabs, matches[0]!, new AbortController().signal)
  activateSearchOpen(tabs, target)
  expect(first.buffer.snapshot().conflict?.text).toBe('external')
  first.buffer.restore({ ...first.buffer.snapshot(), text: 'restored without the hit' })
  expect(() => activateSearchOpen(tabs, target)).toThrow(/version changed/)
  tabs.close('hit.txt')
  const second = seed()
  expect(second.buffer.snapshot().version).toEqual(first.buffer.snapshot().version)
  expect(() => activateSearchOpen(tabs, target)).toThrow(/version changed/)
  expect(second.buffer.snapshot().conflict?.text).toBe('external')
})

nativeTest('Quick Open keeps a separate query and preserves the selected text hit on return', async () => {
  const screen = await browser({
    listDirectory: async () => ({ path: '', truncated: false, entries: [file('hit.txt'), file('next.txt')] }),
    readFile: async path => snapshot(path, 'first\nneedle'),
  })
  try {
    await screen.search()
    expect(await screen.press('\x1b[B')).toContain('› next.txt:2:')
    await screen.press('\x1b')
    expect(await screen.press('q')).toContain('Find a file by path')
    await screen.press('h')
    await screen.wait('› hit.txt')
    await screen.press('\x1b')
    expect(await screen.press('\x1b[102;6u')).toContain('› next.txt:2: needle')
  } finally { await screen.close() }
})

nativeTest('Enter rechecks the version of the visible Quick Open preview', async () => {
  let changed = false
  const screen = await browser({
    listDirectory: async () => ({ path: '', truncated: false, entries: [file('hit.txt')] }),
    readFile: async path => changed ? snapshot(path, 'REPLACEMENT', 'v2') : snapshot(path, 'first preview'),
  })
  try {
    await screen.press('q')
    await screen.wait('first preview')
    changed = true
    await screen.press('\r')
    expect(await screen.wait('result is stale')).not.toContain('REPLACEMENT')
  } finally { await screen.close() }
})

nativeTest('a deleted dirty tab opens its original live text and line with undo intact', async () => {
  let deleted = false
  const files: WorkspaceFilesPort = {
    listDirectory: async () => ({ path: '', truncated: false, entries: [...(deleted ? [] : [file('hit.txt')]), file('other.txt')] }),
    readFile: async path => {
      if (deleted && path === 'hit.txt') throw new Error('Removed from disk')
      return snapshot(path, path === 'hit.txt' ? 'first\nsecond' : 'other')
    },
  }
  const screen = await browser(files)
  try {
    await screen.press('\r')
    await screen.wait('Read-only · hit.txt')
    await screen.press('g'); await screen.press('2'); await screen.press('\r')
    await screen.press('e')
    for (const key of 'needle') await screen.press(key)
    await screen.press('\x1b'); await screen.press('\t'); await screen.press('\x1b[B'); await screen.press('\r')
    await screen.wait('Read-only · other.txt')
    deleted = true
    expect(await screen.search()).toContain('[unsaved]')
    await screen.press('\r')
    const frame = await screen.wait('Read-only · hit.txt')
    expect(frame).toContain('needlesecond')
    expect(frame).not.toContain('first')
    expect(await screen.press('\x1a')).not.toContain('needlesecond')
  } finally { await screen.close() }
})
