import { expect, test } from 'bun:test'
import React from 'react'

import { WorkspaceScreen } from '../workspace-screen'
import { initializeThemeStore } from '../../hooks/use-theme'
import { workspaceNavigation, type WorkspaceSessionRow } from '../../utils/workspace-navigation'

initializeThemeStore()

// OpenTUI's renderer imports React.act, which is absent in the production build.
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

const rows: WorkspaceSessionRow[] = [
  { key: 'session:local', id: 'local', kind: 'current', title: 'Current task', status: 'Active', available: true },
  { key: 'session:saved', id: 'saved', kind: 'saved', title: 'Captured conversation', status: 'Finished', available: true },
  { key: 'linked:peer', id: 'peer', kind: 'linked', title: 'Linked observer', status: 'Last seen active', available: false },
]

async function render(scope: string, blocked?: string, attached = false) {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  const setup = await testRender(<WorkspaceScreen scope={scope} projectLabel="fixture-worktree" rows={rows} unread={2}
    sessionSwitchBlocked={blocked} onClose={() => actions.push('chat')} onJobs={() => actions.push('jobs')}
    onActivity={() => actions.push('activity')} onCoordination={(id) => actions.push(`inbox:${id ?? ''}`)}
    onRecoverSession={attached ? (id) => actions.push(`reattach:${id}`) : undefined}
    onSelectSession={(id) => { actions.push(`open:${id}`); return true }} />,
  { width: 68, height: 18 })
  const press = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) {
        if (key === 'enter') setup.mockInput.pressEnter()
        else if (key === 'down') setup.mockInput.pressKey('\x1b[B')
        else setup.mockInput.pressKey(key)
      }
    })
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  return { actions, press, close: () => React.act(async () => setup.renderer.destroy()) }
}

renderTest('Workspace opens exact saved rows and drills to existing jobs, inbox and activity', async () => {
  const screen = await render('open-scoped')
  try {
    expect(await screen.press('down')).toContain('Finished · Captured conversation')
    await screen.press('enter')
    expect(await screen.press('down')).toContain('Last seen active')
    expect(await screen.press('enter')).toContain('only a last-seen observation')
    await screen.press('c')
    await screen.press('j')
    await screen.press('a')
    expect(screen.actions).toEqual(['open:saved', 'inbox:', 'jobs', 'activity'])
  } finally { await screen.close() }
})

renderTest('explicit reattachment only targets the selected current attachment', async () => {
  const screen = await render('explicit-recovery', undefined, true)
  try {
    const attached = await screen.press('m')
    expect(attached).toContain('Attached worktree allocation is unavailable.')
    expect(attached).toContain('prepared local worktree.')
    expect(screen.actions).toEqual([])
    expect(await screen.press('r')).toContain('R Reattach')
    await screen.press('down', 'r')
    expect(screen.actions).toEqual(['reattach:local'])
  } finally { await screen.close() }
})

renderTest('batched terminal keys open only the most recently selected session', async () => {
  const screen = await render('batched-navigation')
  try {
    expect(await screen.press('down', 'down', 'enter')).toContain('only a last-seen observation')
    expect(screen.actions).toEqual([])
  } finally { await screen.close() }
})

renderTest('Workspace offers direct work actions without opening another row or starting a turn', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  const setup = await testRender(<WorkspaceScreen scope="fresh-actions" projectLabel="fixture" rows={[
    { ...rows[0]!, title: 'Current conversation', status: 'Ready' },
  ]} unread={0} onClose={() => actions.push('continue')} onJobs={() => actions.push('jobs')}
    onActivity={() => actions.push('activity')} onCoordination={() => actions.push('inbox')}
    onSelectSession={() => false} onNewChat={() => { actions.push('new'); return true }}
    onHistory={() => actions.push('history')} onSetLead={() => actions.push('lead')} />,
  { width: 60, height: 18 })
  try {
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain('Start a task')
    expect(frame).toContain('N New chat')
    expect(frame).toContain('H History')
    expect(frame).toContain('L Set up Lead')
    await React.act(async () => {
      setup.mockInput.pressKey('h')
      setup.mockInput.pressKey('l')
      setup.mockInput.pressKey('n')
    })
    expect(actions).toEqual(['history', 'lead', 'new'])
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

renderTest('Workspace opens Files and Changes as navigation and suspends their controls under a decision', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  const props = { scope: 'repository-actions', projectLabel: 'fixture', rows, unread: 0,
    onClose: () => {}, onJobs: () => {}, onActivity: () => {}, onCoordination: () => {}, onSelectSession: () => false,
    onFiles: () => { actions.push('files') }, onChanges: () => { actions.push('changes') } }
  let suspend = () => {}
  function Fixture() {
    const [suspended, setSuspended] = React.useState(false)
    suspend = () => setSuspended(true)
    return <WorkspaceScreen {...props} suspended={suspended} />
  }
  const setup = await testRender(<Fixture />, { width: 60, height: 18 })
  try {
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('F Files')
    expect(setup.captureCharFrame()).toContain('G Changes')
    await React.act(async () => { setup.mockInput.pressKey('f'); setup.mockInput.pressKey('g') })
    expect(actions).toEqual(['files', 'changes'])
    await React.act(async () => { suspend() })
    await React.act(async () => { setup.mockInput.pressKey('f'); setup.mockInput.pressKey('g') })
    expect(actions).toEqual(['files', 'changes'])
  } finally { await React.act(async () => setup.renderer.destroy()) }
})

renderTest('workspace never retargets a vanished selection or switches a busy chat', async () => {
  workspaceNavigation.select('no-retarget', 'linked:vanished')
  const screen = await render('no-retarget', 'Finish the current turn before switching sessions.')
  try {
    expect(await screen.press('enter')).toContain('Choose a session first')
    await screen.press('down')
    await screen.press('down')
    const blocked = await screen.press('enter')
    expect(blocked).toContain('Finish the current turn')
    expect(blocked).toContain('2 unread')
    expect(screen.actions).toEqual([])
    expect(workspaceNavigation.selection('no-retarget')).toBe('session:saved')
    expect(workspaceNavigation.selection('other-worktree')).toBeUndefined()
  } finally { await screen.close() }
})
