import { expect, test } from 'bun:test'
import React from 'react'

import { EditorLifecycle, type EditorLifecyclePersistence } from '../../../editor/editor-lifecycle'
import { EditorTabs } from '../../../editor/editor-tabs'
import { initializeThemeStore } from '../../../hooks/use-theme'
import type { WorkspaceFilesPort, WorkspaceFileSnapshot } from '../../../workspace/workspace-files'
import { WorkspaceReplaceScreen } from '../workspace-replace-screen'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const snapshot = (path: string, text: string): WorkspaceFileSnapshot => ({ path, text, kind: 'text', byteLength: Buffer.byteLength(text), truncated: false, revision: text })
async function render(options: { active?: boolean; isInputActive?: () => boolean; files?: WorkspaceFilesPort;
  journal?: EditorLifecyclePersistence['enqueueRecoveryBatch'] } = {}) {
  const { testRender } = await import('@opentui/react/test-utils')
  const tabs = new EditorTabs(), disk = new Map([['a.ts', 'foo foo'], ['b.ts', 'foo']])
  const files: WorkspaceFilesPort = options.files ?? {
    listDirectory: async p => ({ path: p, truncated: false, entries: [...disk.keys()].map(path => ({ path, name: path, kind: 'file' as const })) }),
    readFile: async p => {
      if (!disk.has(p)) throw Object.assign(new Error('Missing'), { code: 'ENOENT' })
      return snapshot(p, disk.get(p)!)
    },
  }
  const lifecycle = new EditorLifecycle({ initializeRecovery: async () => {}, enqueueRecovery: () => {},
    enqueueRecoveryBatch: options.journal ?? (() => {}), flushRecovery: async () => {}, listRecovery: async () => [] })
  const services = { lifecycle, persistence: { save: async () => ({ status: 'unavailable' as const, message: 'Fixture' }) } }
  const applied: string[][] = [], closed: boolean[] = []
  const setup = await React.act(async () => await testRender(<WorkspaceReplaceScreen root="/fixture" files={files} tabs={tabs} services={services}
    active={options.active} isInputActive={options.isInputActive} onApplied={p => applied.push(p)} onClose={() => closed.push(true)} />,
  { width: 110, height: 24 }))
  const frame = async () => { await setup.renderOnce(); return setup.captureCharFrame() }
  const key = async (value: string) => React.act(async () => { setup.mockInput.pressKey(value); await new Promise(resolve => setTimeout(resolve, 60)) })
  const type = async (value: string) => React.act(async () => setup.mockInput.typeText(value))
  return { ...setup, files, tabs, disk, applied, closed, frame, key, type,
    enter: async () => React.act(async () => { setup.mockInput.pressEnter(); await new Promise(resolve => setTimeout(resolve, 20)) }),
    close: async () => React.act(async () => setup.renderer.destroy()) }
}

renderTest('mounted literal replacement previews path/count and before-after; explicit apply creates dirty undoable tabs without disk save', async () => {
  const screen = await render()
  try {
    await screen.type('foo')
    await screen.key('\t')
    await screen.type('longer')
    await screen.enter()
    const preview = await screen.frame()
    expect(preview).toContain('3 replacements in 2 files')
    expect(preview).toContain('a.ts · 2 replacements')
    expect(preview).toContain('Before: foo foo')
    expect(preview).toContain('After:  longer longer')
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
    await screen.key('\x01') // Explicit Ctrl+A apply, distinct from Enter preview.
    expect(screen.applied).toEqual([['a.ts', 'b.ts']])
    expect(await screen.frame()).toContain('Save each file separately')
    expect(screen.tabs.entries.get('a.ts')!.buffer.snapshot()).toMatchObject({ text: 'longer longer', dirty: true })
    expect([...screen.disk.values()]).toEqual(['foo foo', 'foo'])
    expect(screen.tabs.entries.get('a.ts')!.buffer.undo()).toBe(true)
    expect(screen.tabs.entries.get('a.ts')!.buffer.snapshot().text).toBe('foo foo')
    await screen.key('\x1b')
    expect(screen.closed).toEqual([true])
  } finally { await screen.close() }
})

renderTest('editing replacement invalidates preview; repeated submit rebuilds offsets on dirty live tabs', async () => {
  const screen = await render()
  try {
    await screen.type('foo'); await screen.key('\t'); await screen.type('bar'); await screen.enter()
    await screen.type('x')
    await screen.key('\x01')
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
    expect(await screen.frame()).toContain('Build a fresh preview')
    await screen.enter(); await screen.key('\x01')
    expect(screen.tabs.entries.get('a.ts')!.buffer.snapshot().text).toBe('barx barx')
    // The retained query no longer matches after apply: another Enter cannot replay stale offsets.
    await screen.enter(); await screen.key('\x01')
    expect(screen.applied).toHaveLength(1)
    expect(await screen.frame()).toContain('No changes')
  } finally { await screen.close() }
})

renderTest('same-frame input preemption refuses apply and Escape; suspended mount does not read', async () => {
  let active = true
  const screen = await render({ isInputActive: () => active })
  try {
    await screen.type('foo'); await screen.key('\t'); await screen.type('bar'); await screen.enter()
    active = false
    await screen.key('\x01'); await screen.key('\x1b')
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
    expect(screen.closed).toEqual([])
  } finally { await screen.close() }
  let reads = 0
  const inactive = await render({ active: false, files: {
    listDirectory: async () => { reads++; throw new Error('Unexpected read') },
    readFile: async () => { reads++; throw new Error('Unexpected read') },
  } })
  try {
    await inactive.enter(); await inactive.key('\x01')
    expect(reads).toBe(0)
  } finally { await inactive.close() }
})

renderTest('disk changes after preview report refusal and preserve zero partial changes', async () => {
  const screen = await render()
  try {
    await screen.type('foo'); await screen.key('\t'); await screen.type('bar'); await screen.enter()
    screen.disk.set('b.ts', 'external write')
    await screen.key('\x01')
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
    expect(await screen.frame()).toContain('disk changed since preview')
  } finally { await screen.close() }
})

renderTest('batch journal failure does not acknowledge or publish a replacement', async () => {
  let attempts = 0
  const screen = await render({ journal: states => { attempts++; expect(states).toHaveLength(2); throw new Error('disk full') } })
  try {
    await screen.type('foo'); await screen.key('\t'); await screen.type('bar'); await screen.enter()
    await screen.key('\x01')
    expect(attempts).toBe(1)
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
    expect(await screen.frame()).toContain('Recovery journal failed; nothing applied: disk full')
  } finally { await screen.close() }
})

renderTest('long preview opens at the change and paging reveals later text', async () => {
  const text = 'p'.repeat(300) + 'foo' + 's'.repeat(200) + 'TAIL'
  const screen = await render({ files: {
    listDirectory: async p => ({ path: p, truncated: false, entries: [{ path: 'long.ts', name: 'long.ts', kind: 'file' }] }),
    readFile: async p => {
      if (p === '.gitignore') throw Object.assign(new Error('Missing'), { code: 'ENOENT' })
      return snapshot(p, text)
    },
  } })
  try {
    await screen.type('foo'); await screen.key('\t'); await screen.type('bar'); await screen.enter()
    expect(await screen.frame()).toContain('bar')
    expect(await screen.frame()).toContain('Excerpt cells')
    for (let i = 0; i < 4; i++) await screen.key('\x1b[6~')
    expect(await screen.frame()).toContain('TAIL')
    expect(screen.tabs.entries.size).toBe(0)
  } finally { await screen.close() }
})

renderTest('cancel pending preview ignores delayed response and keeps registry empty', async () => {
  let release!: () => void
  const files: WorkspaceFilesPort = {
    listDirectory: async p => { await new Promise<void>(resolve => { release = resolve }); return { path: p, entries: [], truncated: false } },
    readFile: async () => { throw Object.assign(new Error('Missing'), { code: 'ENOENT' }) },
  }
  const screen = await render({ files })
  try {
    await screen.type('foo'); await screen.enter(); await screen.key('\x1b')
    expect(await screen.frame()).toContain('Cancelled; nothing applied')
    release()
    await React.act(async () => { await Promise.resolve() })
    expect(screen.tabs.entries.size).toBe(0)
    expect(screen.applied).toEqual([])
  } finally { await screen.close() }
})
