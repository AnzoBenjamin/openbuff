import { expect, test } from 'bun:test'
import React, { useState } from 'react'

import { ManagedWorkersScreen, type ManagedWorkersScreenProps } from '../managed-workers-screen'
import { initializeThemeStore } from '../../hooks/use-theme'

initializeThemeStore()

// The OpenTUI test renderer requires the development build of React.
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

type Snapshot = Pick<ManagedWorkersScreenProps, 'available' | 'workers' | 'grants' | 'agentIds' | 'worktrees'>
const alphaGrant = {
  id: 'grant-alpha',
  roster: ['editor'],
  mode: 'read-only',
  capUsdMicros: 250_000,
  maxConcurrent: 1,
  expiresAt: Date.UTC(2099, 0, 1),
} satisfies Snapshot['grants'][number]
const betaGrant = { ...alphaGrant, id: 'grant-beta', roster: ['reviewer'] }

function worker(id: string, overrides: Partial<Snapshot['workers'][number]> = {}): Snapshot['workers'][number] {
  return {
    sessionId: `worker-${id}`, runId: `run-${id}`, requestId: `request-${id}`, taskId: `task-${id}`,
    leadSessionId: 'lead', grantId: alphaGrant.id, agentId: 'editor', budgetUsdMicros: 100_000,
    createdAt: 1, phase: 'admitted', live: true, stopping: false, ...overrides,
  }
}

async function render(width: number, workers: Snapshot['workers'] = [], worktrees?: Snapshot['worktrees']) {
  const { testRender } = await import('@opentui/react/test-utils')
  const calls: unknown[][] = []
  let setSnapshot!: React.Dispatch<React.SetStateAction<Snapshot>>
  function Harness() {
    const [snapshot, update] = useState<Snapshot>({
      available: true, workers, grants: [alphaGrant, betaGrant], agentIds: ['editor', 'reviewer'], worktrees,
    })
    setSnapshot = update
    return <ManagedWorkersScreen {...snapshot}
      onClose={() => { calls.push(['close']) }}
      onGrant={(input) => { calls.push(['grant', input]); return 'Grant created.' }}
      onDelegate={(input) => { calls.push(['delegate', input]); return 'Worker started.' }}
      onCancel={(id) => { calls.push(['cancel', id]); return 'Cancellation requested.' }}
      onSteer={(id, text) => { calls.push(['steer', id, text]); return 'Guidance queued.' }}
      onGrantControl={(id, action) => { calls.push([action, id]); return 'Grant updated.' }} />
  }
  const setup = await testRender(<Harness />, { width, height: 18 })
  const frame = async () => {
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  return {
    calls,
    frame,
    async update(patch: Partial<Snapshot>) {
      await React.act(async () => setSnapshot((previous) => ({ ...previous, ...patch })))
      return frame()
    },
    async press(...keys: string[]) {
      await React.act(async () => {
        for (const key of keys) {
          if (key === 'enter') setup.mockInput.pressEnter()
          else if (key === 'tab') setup.mockInput.pressTab()
          else if (key === 'down' || key === 'up') setup.mockInput.pressArrow(key)
          else if (key === 'escape') {
            setup.mockInput.pressEscape()
            await Bun.sleep(70)
          } else setup.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    async type(text: string) {
      await React.act(async () => setup.mockInput.typeText(text))
    },
    close: () => React.act(async () => setup.renderer.destroy()),
  }
}

renderTest('narrow inspection is passive, bounded, and follows the exact selected run', async () => {
  const alpha = worker('alpha', { output: 'OTHER WORKER' })
  const beta = worker('beta', { output: `OMITTED PREFIX\n${'\x1b[31mLATEST\x1b[0m\n'}`.padEnd(4096 + 'OMITTED PREFIX\n'.length, '.') })
  const ui = await render(46, [alpha, beta])
  try {
    const inspected = await ui.press('down', 'enter')
    expect(inspected).toContain('LATEST')
    expect(inspected).not.toContain('OMITTED PREFIX')
    expect(inspected).not.toContain('OTHER WORKER')
    expect(await ui.update({ workers: [{ ...beta, output: 'NEW BETA' }, alpha] })).toContain('NEW BETA')
    expect(await ui.update({ workers: [alpha] })).toContain('no longer available')
    await ui.press('escape')
    await ui.press('x', 'y')
    expect(ui.calls).toEqual([])
  } finally { await ui.close() }
})

renderTest('cancel requires a visible confirmation and never retargets after a refresh', async () => {
  const alpha = worker('alpha')
  const beta = worker('beta')
  const ui = await render(50, [alpha, beta])
  try {
    expect(await ui.press('down', 'x', 'y')).toContain('Cancel worker?')
    expect(ui.calls).toEqual([])
    await ui.update({ workers: [beta, alpha] })
    expect(await ui.press('y', 'y')).toContain('Cancellation requested')
    expect(ui.calls).toEqual([['cancel', beta.sessionId]])
    await ui.press('x')
    await ui.update({ workers: [alpha] })
    await ui.press('y')
    expect(ui.calls).toHaveLength(1)
  } finally { await ui.close() }
})

renderTest('grant form is read-only by default and controls apply only to the focused grant', async () => {
  const ui = await render(108)
  try {
    expect(await ui.press('g')).toContain('editor read-only 100000 1 15')
    await ui.press('\x15') // Ctrl+U clears the prefilled line at this width.
    await ui.type('/other/worktree write 100000 1 15')
    await ui.press('enter')
    expect(ui.calls).toEqual([])
    await ui.press('escape')
    await ui.press('g')
    expect(await ui.press('enter')).toContain('Grant access?')
    expect(ui.calls).toEqual([])
    await ui.press('y', 'tab', 'down', 'p')
    expect(ui.calls).toEqual([
      ['grant', { agentId: 'editor', mode: 'read-only', capUsdMicros: 100_000, maxConcurrent: 1, ttlMinutes: 15 }],
      ['pause', betaGrant.id],
    ])
    await ui.update({ grants: [{ ...betaGrant, paused: true }, alphaGrant] })
    await ui.press('u')
    expect(await ui.press('v')).toContain('Revoke grant?')
    expect(ui.calls.at(-1)).toEqual(['resume', betaGrant.id])
    await ui.update({ grants: [alphaGrant, betaGrant] })
    await ui.press('y')
    expect(ui.calls.at(-1)).toEqual(['revoke', betaGrant.id])
  } finally { await ui.close() }
})

renderTest('steer and delegate use captured IDs; reassign requires a confirmed terminal receipt', async () => {
  const alpha = worker('alpha')
  const beta = worker('beta', { phase: 'cleanup-unconfirmed', live: false })
  const terminal = { ...beta, phase: 'settled', terminal: { outcome: 'failed', summary: 'TERMINAL RECEIPT' } } as const
  const ui = await render(100, [alpha, beta])
  try {
    await ui.press('s')
    await ui.update({ workers: [beta, alpha] })
    await ui.type('Guide the original worker')
    await ui.press('enter')
    expect(ui.calls).toEqual([['steer', alpha.sessionId, 'Guide the original worker']])
    await ui.press('up', 'r', 'enter')
    expect(ui.calls).toHaveLength(1)
    await ui.press('escape')
    await ui.update({ workers: [terminal, alpha] })
    expect(await ui.press('i')).toContain('TERMINAL RECEIPT')
    await ui.press('escape')
    await ui.press('r')
    await ui.type('Retry with a narrower task')
    await ui.press('enter')
    expect(ui.calls).toHaveLength(1)
    await ui.press('y')
    expect(ui.calls.at(-1)).toEqual(['delegate', {
      grantId: alphaGrant.id, agentId: 'editor', budgetUsdMicros: 100_000,
      prompt: 'Retry with a narrower task', retrySessionId: beta.sessionId,
    }])
    await ui.press('tab', 'd')
    await ui.type('A separate task')
    await ui.update({ grants: [betaGrant, { ...alphaGrant, paused: true }] })
    await ui.press('enter')
    expect(ui.calls).toHaveLength(2)
    await ui.update({ available: false })
    await ui.press('escape', 'v', 'y', 'g')
    expect(ui.calls).toHaveLength(2)
  } finally { await ui.close() }
})

renderTest('worktree preview needs a rendered confirmation in the exact local operator scope', async () => {
  const calls: unknown[][] = []
  const unavailable = () => ({ status: 'unavailable' as const, reason: 'fixture', alternative: 'Use a manually prepared local worktree.' })
  const source = { cwd: '/fixture/source  with spaces', ref: 'refs/heads/selected', commit: 'a'.repeat(40) }
  const operator: NonNullable<Snapshot['worktrees']> = {
    list: () => ({ status: 'listed', rows: [] }), receipt: unavailable, decide: unavailable, cleanup: unavailable, delegate: unavailable, cancel: unavailable,
    preview(input) {
      calls.push(['preview', input])
      return { status: 'previewed', source, approve: () => { calls.push(['approve', source]); return unavailable() } }
    },
  }
  const ui = await render(100, [], operator)
  try {
    expect(await ui.press('w')).toContain('N Preview allocation')
    expect(await ui.press('n')).toContain('refs/heads/<branch>')
    await ui.type('refs/heads/selected editor 100000 15 /other/project')
    await ui.press('enter')
    expect(calls).toEqual([])
    await ui.press('escape')
    await ui.press('n')
    await ui.type('refs/heads/selected editor 100000 15')
    const preview = await ui.press('enter', 'y')
    expect(preview).toContain('Approve allocation?')
    expect(preview).toContain(source.commit)
    expect(preview).toContain(source.cwd)
    expect(calls).toEqual([['preview', { ref: source.ref, agentId: 'editor', capUsdMicros: 100_000, ttlMinutes: 15 }]])
    await ui.update({ worktrees: { ...operator } })
    await ui.press('y')
    expect(calls).toHaveLength(1)
    await ui.update({ available: false })
    expect(await ui.press('n', 'd', 'a', 'k', 'c', 'y')).toContain('Use a manually prepared local worktree.')
    expect(calls).toHaveLength(1)
    expect(ui.calls).toEqual([])
    await ui.update({ available: true, worktrees: operator })
    await ui.press('n')
    await ui.type('refs/heads/selected editor 100000 15')
    await ui.press('enter')
    await ui.press('y', 'y')
    expect(calls.filter(([name]) => name === 'approve')).toEqual([['approve', source]])
  } finally { await ui.close() }
})
