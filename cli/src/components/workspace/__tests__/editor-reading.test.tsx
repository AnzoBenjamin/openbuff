import { expect, test } from 'bun:test'
import React from 'react'
import { EditorSourceView, sourceViewRows } from '../editor-source-view'
import { EditorReplacePanel } from '../editor-replace-panel'
import { EditorBuffer } from '../../../editor/editor-buffer'
import { initializeThemeStore, useTheme } from '../../../hooks/use-theme'
import { createMarkdownPalette } from '../../../utils/theme-system'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test

test('wrapped visual rows preserve source identities across widths and horizontal clipping preserves graphemes', () => {
  const lines = ['abcdefghijk', 'second', '界e\u0301😀end']
  const narrow = sourceViewRows(lines, 0, 10, 4, true)
  expect(narrow.slice(0, 3).map(row => row.line)).toEqual([0, 0, 0])
  expect(narrow.slice(0, 3).map(row => row.continuation)).toEqual([false, true, true])
  expect(sourceViewRows(lines, 0, 10, 30, true).map(row => row.line)).toEqual([0, 1, 2])
  expect(sourceViewRows(lines, 2, 1, 4, false, 2)[0]?.text).toBe('e\u0301😀e')
})

nativeTest('a narrow source inset keeps large line numbers and wrapped code rows aligned', async () => {
  function Source() {
    const theme = useTheme()
    return <EditorSourceView lines={['abcdefghij界', 'next']} scroll={0} count={4} width={16} wrap horizontal={0} startLine={24999} range={{ anchor: 0, line: 1 }} theme={theme} palette={createMarkdownPalette(theme)} path="sample.ts" />
  }
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await React.act(async () => testRender(<Source />, { width: 16, height: 5 }))
  try {
    await setup.renderOnce()
    const rows = setup.captureCharFrame().split('\n')
    expect(rows[0]).toBe('  24999  abcdefg')
    expect(rows[1]).toContain('↳  hij界')
    expect(rows[2]).toContain('› 25000  next')
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

nativeTest('literal replacement previews, explicitly applies and undoes exact buffer bytes without saving', async () => {
  const buffer = new EditorBuffer({ path: 'test.ts', text: 'alpha alpha\r\nlast', baseHash: 'fixture' })
  let applied = 0
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await React.act(async () => testRender(<EditorReplacePanel buffer={buffer} isInputActive={() => true} onClose={() => {}} onApplied={() => applied++} />, { width: 100, height: 30 }))
  const press = async (text: string) => React.act(async () => { setup.mockInput.pressKey(text); await Bun.sleep(15) })
  try {
    await React.act(async () => setup.mockInput.typeText('alpha'))
    await press('\t')
    await React.act(async () => setup.mockInput.typeText('界'))
    await press('\r')
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('2 replacements')
    expect(buffer.snapshot().text).toBe('alpha alpha\r\nlast')
    await press('y')
    expect(applied).toBe(1)
    expect(buffer.snapshot().text).toBe('界 界\r\nlast')
    expect(buffer.undo()).toBe(true)
    expect(buffer.snapshot().text).toBe('alpha alpha\r\nlast')
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

nativeTest.each(['other.ts', 'test.ts'])('replacement preview cannot mutate its old buffer after rerendering with %s', async path => {
  const original = new EditorBuffer({ path: 'test.ts', text: 'alpha', baseHash: 'fixture' })
  const replacement = new EditorBuffer({ path, text: 'alpha', baseHash: 'fixture' })
  const originalState = original.snapshot(), replacementState = replacement.snapshot()
  let changeBuffer!: (buffer: EditorBuffer) => void
  let applied = 0
  function Harness() {
    const [buffer, setBuffer] = React.useState(original)
    changeBuffer = setBuffer
    return <EditorReplacePanel buffer={buffer} isInputActive={() => true} onClose={() => {}} onApplied={() => applied++} />
  }
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await React.act(async () => testRender(<Harness />, { width: 100, height: 30 }))
  try {
    await React.act(async () => setup.mockInput.typeText('alpha'))
    await React.act(async () => setup.mockInput.pressKey('\t'))
    await React.act(async () => setup.mockInput.typeText('omega'))
    await React.act(async () => setup.mockInput.pressEnter())
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('test.ts · unsaved preview')
    expect(applied).toBe(0)

    await React.act(async () => changeBuffer(replacement))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain('unsaved preview')
    await React.act(async () => setup.mockInput.pressKey('y'))

    expect(applied).toBe(0)
    expect(original.snapshot()).toEqual(originalState)
    expect(replacement.snapshot()).toEqual(replacementState)
    expect(original.undo()).toBe(false)
    expect(replacement.undo()).toBe(false)
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

nativeTest('replacement preview refuses when an external edit changes its buffer basis', async () => {
  const buffer = new EditorBuffer({ path: 'test.ts', text: 'alpha', baseHash: 'fixture' })
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await React.act(async () => testRender(<EditorReplacePanel buffer={buffer} isInputActive={() => true} onClose={() => {}} onApplied={() => { throw new Error('stale apply') }} />, { width: 100, height: 30 }))
  try {
    await React.act(async () => setup.mockInput.typeText('alpha'))
    await React.act(async () => setup.mockInput.pressKey('\t'))
    await React.act(async () => setup.mockInput.typeText('omega'))
    await React.act(async () => setup.mockInput.pressEnter())
    buffer.insert('new ')
    await React.act(async () => setup.mockInput.pressKey('y'))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('Preview is stale')
    expect(buffer.snapshot().text).toBe('new alpha')
  } finally { await React.act(async () => setup.renderer.destroy()) }
})
