import { expect, test } from 'bun:test'
import React from 'react'
import { WorkspaceWorkboardScreen } from '../workspace-workboard-screen'
import { projectWorkboard, type WorkboardItem } from '../../../workspace/workboard'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { usePermissionsStore } from '../../../state/permissions-store'
import type { WorkspaceSessionRow } from '../../../utils/workspace-navigation'

initializeThemeStore()
const mounted = process.env.NODE_ENV === 'production' ? test.skip : test
const rows = (...ids: string[]) => projectWorkboard({ scope: 'checkout', assignments: { canLink: false, canObserve: false },
  sessions: ids.map((id): WorkspaceSessionRow => ({ id, kind: 'managed', key: `worker:${id}`, title: 'Same worker label', status: 'Failed', available: true, runId: id })) })

mounted('Workboard retains exact targets on Tab, filters pins, and never substitutes a vanished selection', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  let update!: (items: WorkboardItem[]) => void
  const calls: string[] = []
  function Fixture() {
    const [items, setItems] = React.useState(rows('a', 'b'))
    const [pins, setPins] = React.useState<string[]>([])
    update = setItems
    return <WorkspaceWorkboardScreen title="checkout" rows={items} pins={pins} onRefresh={() => {}} onClose={() => {}}
      onPin={async key => { setPins([key]) }} onOpen={(item, current) => { if (current() && item.target.kind === 'session') calls.push(item.target.session.id); return current() }} />
  }
  const ui = await testRender(<Fixture />, { width: 80, height: 24 })
  const press = async (...keys: string[]) => {
    await React.act(async () => { for (const key of keys) { if (key === '\r') ui.mockInput.pressEnter(); else ui.mockInput.pressKey(key) }; await Bun.sleep(12) })
    await ui.renderOnce()
    return ui.captureCharFrame()
  }
  try {
    expect(await press('\r')).toContain('Choose an exact item first')
    await press('\x1b[B', '\x1b[B', 'p')
    expect(await press('3')).toContain('1 results')
    await press('\r'); expect(calls).toEqual(['b'])
    await React.act(async () => update(rows('a')))
    await press('2', '\r'); expect(calls).toEqual(['b'])
    expect(await press('\x1b[B', '\r')).toContain('Same worker label')
    expect(calls).toEqual(['b', 'a'])
  } finally { await React.act(async () => ui.renderer.destroy()) }
})

mounted('a same-frame decision interrupts an exact Workboard read without retargeting Next', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const latch = Promise.withResolvers<void>()
  const opened: string[] = []
  const ui = await testRender(<WorkspaceWorkboardScreen title="checkout" rows={rows('a', 'b')} pins={[]} onRefresh={() => {}} onClose={() => {}}
    onOpen={async (item, current) => { await latch.promise; if (current() && item.target.kind === 'session') opened.push(item.target.session.id); return current() }} />,
    { width: 65, height: 18 })
  try {
    await React.act(async () => ui.mockInput.pressKey('t'))
    await React.act(async () => { usePermissionsStore.getState().open(); usePermissionsStore.getState().close(); latch.resolve(); await latch.promise })
    expect(opened).toEqual([])
    await React.act(async () => { ui.mockInput.pressKey('t'); await Bun.sleep(10) })
    expect(opened).toEqual(['a'])
  } finally { usePermissionsStore.getState().close(); await React.act(async () => ui.renderer.destroy()) }
})
