import { expect, test } from 'bun:test'
import React from 'react'
import { EditorFileActions } from '../editor-file-actions'
import { EditorTabs } from '../../../editor/editor-tabs'
import { initializeThemeStore } from '../../../hooks/use-theme'
import type { EditorServices } from '../editor-pane'
initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
nativeTest('file actions require a keyboard preview before guarded Save As', async () => {
  const tabs = new EditorTabs(), calls: unknown[] = [], opened: string[] = []
  tabs.open({ path: 'source.ts', text: 'content\r\n', kind: 'text', byteLength: 9, truncated: false, revision: 'fixture' })
  const services: EditorServices = { persistence: {
    save: async () => { throw new Error('unexpected save') }, writeRecovery: async () => {}, readRecovery: async () => undefined, clearRecovery: async () => {},
    saveAs: async value => { calls.push(value); return { status: 'saved', revision: 'hash', receiptId: 'receipt' } },
  } }
  const { testRender } = await import('@opentui/react/test-utils')
  const screen = await React.act(async () => testRender(<EditorFileActions tabs={tabs} path="source.ts" services={services} isInputActive={() => true} onClose={() => {}} onOpen={path => opened.push(path)} onRemoved={() => { throw new Error('Save As cannot remove original') }} />, { width: 100, height: 30 }))
  try {
    await React.act(async () => screen.mockInput.pressKey('\t'))
    await React.act(async () => screen.mockInput.typeText('copy.ts'))
    await React.act(async () => screen.mockInput.pressEnter())
    await screen.renderOnce()
    expect(screen.captureCharFrame()).toContain('Preview saveAs: source.ts → copy.ts')
    expect(calls).toEqual([])
    await React.act(async () => { screen.mockInput.pressKey('y'); await Promise.resolve() })
    expect(calls).toEqual([{ path: 'copy.ts', text: 'content\r\n' }])
    expect(opened).toEqual(['copy.ts'])
    expect(tabs.entries.has('source.ts')).toBe(true)
  } finally { await React.act(async () => screen.renderer.destroy()) }
})
