import React from 'react'
import { expect, test } from 'bun:test'
import { EditorLifecycle } from '../editor-lifecycle'
import { EditorLifecyclePrompt } from '../editor-lifecycle-prompt'
import { initializeThemeStore } from '../../hooks/use-theme'

initializeThemeStore()
const uiTest = process.env.NODE_ENV === 'production' ? test.skip : test
uiTest('mounted lifecycle choices preserve drafts, own keys and retain failed Save', async () => {
  const state = { path: 'source.ts', baseHash: 'a'.repeat(64), baseText: 'base', text: 'draft', version: 1, dirty: true }
  let tracked = 0, retained = 0, proceeded = 0, saves = 0, blocked!: (value: boolean) => void
  const lifecycle = new EditorLifecycle({ initializeRecovery: async () => {},
    enqueueRecovery: () => { tracked++ }, retainRecovery: () => { retained++ }, flushRecovery: async () => {}, listRecovery: async () => [] })
  await lifecycle.ready
  lifecycle.track(state)
  lifecycle.register('source.ts', { snapshot: () => state, save: async () => { saves++; return false } })
  function Harness() {
    const [value, set] = React.useState(false); blocked = set
    return <EditorLifecyclePrompt lifecycle={lifecycle} blocked={value} />
  }
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await testRender(<Harness />, { width: 80, height: 24 })
  const frame = async () => { await React.act(async () => { await Bun.sleep(10); await setup.renderOnce() }); return setup.captureCharFrame() }
  const press = async (key: string) => { await React.act(async () => { setup.mockInput.pressKey(key); await Bun.sleep(10) }); return frame() }
  try {
    await React.act(async () => { lifecycle.request('Switch project', () => { proceeded++ }) })
    expect(await frame()).toContain('Modified editor buffers')
    expect(await frame()).toContain('Keep recovery')
    await press('s')
    expect(saves).toBe(1); expect(proceeded).toBe(0)
    expect(await frame()).toContain('Could not save')
    await React.act(async () => blocked(true))
    await press('k'); expect(proceeded).toBe(0)
    await React.act(async () => blocked(false))
    await press('c'); expect(proceeded).toBe(0)
    await React.act(async () => { lifecycle.request('Exit', () => { proceeded++ }) })
    await press('k'); expect(proceeded).toBe(1)
    expect([tracked, retained]).toEqual([1, 1])
    expect(await frame()).not.toContain('Modified editor buffers')
  } finally { await React.act(async () => setup.renderer.destroy()) }
})
