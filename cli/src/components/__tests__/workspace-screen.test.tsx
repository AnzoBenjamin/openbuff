import { expect, test } from 'bun:test'
import React from 'react'

import { WorkspaceScreen } from '../workspace-screen'
import { initializeThemeStore } from '../../hooks/use-theme'
import { projectWorkspaceSessions, projectWorkspaceWorkers, workspaceNavigation, type WorkspaceSessionRow } from '../../utils/workspace-navigation'

import type { WorkspaceAttentionProps } from '../workspace-next-attention'
import type { CoordinationSnapshot } from '@codebuff/common/types/agent-coordination'
import type { WorkspaceWorkerView } from '@openbuff/sdk'

initializeThemeStore()

// OpenTUI's renderer imports React.act, which is absent in the production build.
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

const rows: WorkspaceSessionRow[] = [
  { key: 'session:local', id: 'local', kind: 'current', title: 'Current task', status: 'Active', available: true },
  { key: 'session:saved', id: 'saved', kind: 'saved', title: 'Captured conversation', status: 'Finished', available: true },
  { key: 'linked:peer', id: 'peer', kind: 'linked', title: 'Linked observer', status: 'Last seen active', available: false },
]

async function render(scope: string, blocked?: string, attached = false, nextAttention?: WorkspaceAttentionProps) {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  const setup = await testRender(<WorkspaceScreen scope={scope} projectLabel="fixture-worktree" rows={rows} unread={2} nextAttention={nextAttention}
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

renderTest('native Workspace inspects a reported assignment read-only, and never invents one for a host without task support', async () => {
  const base: CoordinationSnapshot = { id: 'mine', label: 'Workspace', role: 'lead', revision: 1, peers: [], inbox: [] }
  const task = { id: 'result-1', lead: 'mine', worker: 'worker', status: 'completed' as const, title: 'Check result', summary: 'Report from worker', createdAt: 1, updatedAt: 2 }
  for (const supported of [false, true]) {
    const snapshot = supported ? { ...base, tasks: [task] } : base
    const opened: string[] = [], calls: string[] = []
    const scope = `attached-task-${supported}`
    const ui = await render(scope, undefined, true, { scope, viewed: new Set(),
      source: { snapshot, canObserve: true, canLink: false, control: async request => { calls.push(request.op); return { status: 'ok', snapshot } } },
      open: document => { opened.push(document.text) },
    })
    try {
      const frame = await ui.press()
      expect(frame).toContain(supported ? 'Next needs me · Result: Check result' : 'Host does not report assignments')
      await ui.press('t')
      expect(calls).toEqual(supported ? ['snapshot'] : [])
      expect(opened).toHaveLength(supported ? 1 : 0)
      if (supported) expect(opened[0]).toContain('Task: result-1')
      expect(ui.actions).toEqual([])
    } finally { await ui.close() }
  }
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

const current = { id: 'local', attached: false, active: false, stopping: false, waitingForInput: false, blocked: false }
const failedWorker: WorkspaceWorkerView = {
  grantId: 'grant', leadSessionId: 'lead', taskId: 'task', requestId: 'request',
  sessionId: 'worker', runId: 'run-a', agentId: 'agent', phase: 'settled', createdAt: 0, budgetUsdMicros: 10,
  terminal: { outcome: 'failed', summary: 'Failed' }, live: false, stopping: false, freshness: 'retained',
  label: 'Assignment A',
}
const unclearWorker: WorkspaceWorkerView = {
  ...failedWorker, runId: 'run-b', label: 'Assignment B', terminal: undefined,
  phase: 'cleanup-unconfirmed', cleanup: 'unconfirmed', freshness: 'last-seen',
}

async function renderAttention(scope: string, initial: readonly WorkspaceSessionRow[]) {
  const { testRender } = await import('@opentui/react/test-utils')
  const actions: string[] = []
  let updateRows!: (rows: readonly WorkspaceSessionRow[]) => void
  function Fixture() {
    const [rows, setRows] = React.useState(initial)
    updateRows = setRows
    return <WorkspaceScreen scope={scope} projectLabel="fixture" rows={rows} unread={0}
      onClose={() => actions.push('chat')} onActivity={() => actions.push('activity')}
      onJobs={() => actions.push('jobs')} onCoordination={(id) => actions.push(`inbox:${id ?? ''}`)}
      onSelectSession={(id) => { actions.push(`session:${id}`); return true }}
      onOpenWorker={(id, runId) => actions.push(`worker:${id}:${runId}`)}
      onFiles={() => actions.push('files')} onChanges={() => actions.push('changes')}
      onNewChat={() => { actions.push('new'); return true }} onHistory={(id) => actions.push(`history:${id ?? ''}`)}
      onSetLead={() => actions.push('lead')} onManagedWorkers={() => actions.push('manage')} />
  }
  const setup = await testRender(<Fixture />, { width: 60, height: 18 })
  const frame = async () => { await setup.renderOnce(); return setup.captureCharFrame() }
  return {
    actions, frame,
    update: async (rows: readonly WorkspaceSessionRow[]) => { await React.act(async () => updateRows(rows)); return frame() },
    press: async (...keys: string[]) => {
      await React.act(async () => {
        for (const key of keys) {
          if (key === 'enter') setup.mockInput.pressEnter()
          else if (key === 'down' || key === 'up') setup.mockInput.pressArrow(key)
          else setup.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    click: async (label: string) => {
      const lines = (await frame()).split('\n')
      const y = lines.findIndex((line) => line.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () => setup.mockMouse.click(lines[y]!.indexOf(label), y))
      return frame()
    },
    close: () => React.act(async () => setup.renderer.destroy()),
  }
}

renderTest('Needs attention groups exact current issues and worker outcomes in the compact Workspace', async () => {
  const [session, stalePeer] = projectWorkspaceSessions({
    current: { ...current, waitingForInput: true },
    peers: [{ id: 'peer', label: 'Unshared peer', role: 'lead', grants: [] }], peerPresenceStale: true,
  })
  const saved = { ...rows[1]!, status: 'Blocked' as const, title: 'Historical failure' }
  const [failed, unclear] = projectWorkspaceWorkers([failedWorker, unclearWorker])
  const screen = await renderAttention('attention-compact', [session!, saved, failed!, unclear!, stalePeer!])
  try {
    const frame = await screen.frame()
    expect(frame).toContain('Needs attention · 3')
    expect(frame).toContain('› Current · Waiting for input')
    expect(frame).toContain('Worker · Failed · Assignment A')
    expect(frame).toContain('Worker · Last seen · Cleanup unconfirmed · Assignment B')
    expect(frame).toContain('Linked · Last seen · Presence not shared')
    expect(frame).toContain('F Files')
    expect(frame).toContain('Enter Open')
    expect(frame.indexOf('Needs attention')).toBeLessThan(frame.indexOf('Assignment A'))
    expect(frame.indexOf('Other sessions')).toBeGreaterThan(frame.indexOf('Assignment B'))
    expect(frame.indexOf('Other sessions')).toBeLessThan(frame.indexOf('Historical failure'))
    expect(frame.match(/Assignment B/g)).toHaveLength(1)
    expect(await screen.click('Assignment B')).toContain('› Worker · Last seen · Cleanup unconfirmed')
    expect(workspaceNavigation.selection('attention-compact')).toBe(JSON.stringify(['worker', 'worker', 'run-b']))
    expect(screen.actions).toEqual([])
    await screen.press('enter')
    await screen.press('up', 'enter')
    expect(screen.actions).toEqual(['worker:worker:run-b', 'worker:worker:run-a'])
  } finally { await screen.close() }
})

renderTest('Needs attention follows the current session by key across blocked, interrupted and stale refreshes', async () => {
  const [worker] = projectWorkspaceWorkers([failedWorker])
  const screen = await renderAttention('attention-current', [{ ...rows[0]!, status: 'Waiting for input' }, worker!])
  try {
    expect(await screen.update([...projectWorkspaceSessions({ current: { ...current, blocked: true } }), worker!]))
      .toContain('› Current · Blocked')
    const status = { phase: 'running' as const, hasCheckpoint: true, omitted: false, liveTurn: false }
    const attached = { ...current, attached: true }
    expect(await screen.update([...projectWorkspaceSessions({ current: { ...attached, checkpoint: { status, freshness: 'live' } } }), worker!]))
      .toContain('› Current · Interrupted')
    const stale = await screen.update([...projectWorkspaceSessions({ current: { ...attached, checkpoint: { status, freshness: 'last-seen' } } }), worker!])
    expect(stale).toContain('Needs attention · 1')
    expect(stale).toContain('› Current · Last seen')
    expect(screen.actions).toEqual([])
    await screen.press('enter')
    expect(screen.actions).toEqual(['chat'])
  } finally { await screen.close() }
})

renderTest('a vanished exact run cannot open a sibling run or be replaced by a new default', async () => {
  const [failed, unclear] = projectWorkspaceWorkers([failedWorker, { ...unclearWorker, label: failedWorker.label }])
  const screen = await renderAttention('attention-vanished', [rows[0]!, failed!, unclear!])
  try {
    expect(await screen.frame()).toContain('› Worker · Failed · Assignment A')
    await screen.update([rows[0]!, unclear!])
    expect(await screen.press('enter')).toContain('Choose a session first')
    expect(screen.actions).toEqual([])
    await screen.press('down', 'enter')
    expect(screen.actions).toEqual(['worker:worker:run-b'])
    // The same exact stale row can disappear without Enter falling through to Chat.
    await screen.update([rows[0]!])
    expect(await screen.press('enter')).toContain('Choose a session first')
    expect(screen.actions).toEqual(['worker:worker:run-b'])
  } finally { await screen.close() }
})
