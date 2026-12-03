import { expect, test } from 'bun:test'
import React, { useState } from 'react'

import { ManagedWorkersScreen, type ManagedWorkersScreenProps } from '../managed-workers-screen'
import { initializeThemeStore } from '../../hooks/use-theme'

initializeThemeStore()

// The OpenTUI test renderer requires the development build of React.
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

type Snapshot = Pick<ManagedWorkersScreenProps,
  'available' | 'workers' | 'grants' | 'agentIds' | 'worktrees' | 'suspended' | 'initialWorkerId' | 'availabilityNotice'>
const alphaGrant = {
  id: 'grant-alpha', roster: ['editor'], mode: 'read-only', capUsdMicros: 250_000, maxConcurrent: 1,
  expiresAt: Date.UTC(2099, 0, 1),
} satisfies Snapshot['grants'][number]
const betaGrant = { ...alphaGrant, id: 'grant-beta', roster: ['reviewer'] }

function worker(id: string, overrides: Partial<Snapshot['workers'][number]> = {}): Snapshot['workers'][number] {
  return {
    sessionId: `worker-${id}`, runId: `run-${id}`, requestId: `request-${id}`, taskId: `task-${id}`,
    leadSessionId: 'lead', grantId: alphaGrant.id, agentId: 'editor', budgetUsdMicros: 100_000,
    createdAt: 1, phase: 'admitted', live: true, stopping: false, label: id, ...overrides,
  }
}

async function render(width: number, initial: Partial<Snapshot> = {}, delegateResult = 'Worker started.') {
  const { testRender } = await import('@opentui/react/test-utils')
  const calls: unknown[][] = []
  let setSnapshot!: React.Dispatch<React.SetStateAction<Snapshot>>
  function Harness() {
    const [snapshot, update] = useState<Snapshot>({
      available: true, workers: [], grants: [alphaGrant, betaGrant], agentIds: ['editor', 'reviewer'], ...initial,
    })
    setSnapshot = update
    return <ManagedWorkersScreen {...snapshot}
      onClose={() => { calls.push(['close']) }}
      onGrant={(input) => { calls.push(['grant', input]); return 'Grant created.' }}
      onDelegate={(input) => { calls.push(['delegate', input]); return delegateResult }}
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
          else if (key === 'backspace') setup.mockInput.pressBackspace()
          else if (key === 'space') setup.mockInput.pressKey(' ')
          else if (key === 'down' || key === 'up' || key === 'left' || key === 'right') setup.mockInput.pressArrow(key)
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

renderTest('read-only routes open the exact named worker and its retained evidence, not another worker', async () => {
  const alpha = worker('alpha', { label: 'First assignment', output: 'OTHER WORKER' })
  const beta = worker('beta', {
    label: 'Index cleanup', phase: 'settled', freshness: 'retained', live: false,
    terminal: { outcome: 'failed', summary: 'Exact failure receipt' },
    output: `EARLIEST RETAINED\n${'.'.repeat(4300)}\n\x1b[31mLATEST\x1b[0m`,
  })
  const ui = await render(60, { initialWorkerId: beta.sessionId, available: false, availabilityNotice: 'Attached · controls unavailable.', workers: [alpha, beta] })
  try {
    const detail = await ui.frame()
    expect(detail).toContain('Index cleanup')
    expect(detail).toContain('Run failed')
    expect(detail).toContain('Retained')
    expect(detail).toContain('Exact failure receipt')
    expect(detail).toContain('Attached · controls unavailable.')
    expect(detail).not.toContain(beta.sessionId)
    const evidence = await ui.press('o')
    expect(evidence).toContain('Back (Esc)')
    expect(evidence).toContain('EARLIEST RETAINED')
    expect(evidence).not.toContain('OTHER WORKER')
    expect(await ui.press('escape')).toContain('Index cleanup')
    expect(await ui.press('i')).toContain(beta.runId)
    await ui.press('escape')
    await ui.update({ workers: [alpha] })
    expect(await ui.frame()).toContain('no longer available')
    await ui.press('x', 'y', 's', 'd')
    expect(ui.calls).toEqual([])
    await ui.press('escape')
    expect(ui.calls).toEqual([['close']]) // The route's parent is Workspace/Activity, not a synthetic list.
  } finally { await ui.close() }
})

renderTest('typed progress distinguishes admission, edit approval, stale freshness, and unconfirmed cleanup', async () => {
  const active = worker('active', { label: 'Refactor bindings', freshness: 'live', execution: 'running', blockedOnApproval: true, detailsOmitted: true, omittedEvents: 2,
    events: [
      { id: '1', kind: 'phase', label: 'Gathering context' },
      { id: '2', kind: 'tool', label: 'read_files · succeeded' },
      { id: '2', kind: 'tool', label: 'read_files · succeeded' }, // An older adapter can repeat an event.
      { id: '3', kind: 'approval', label: 'Edit awaiting approval' },
      { id: '4', kind: 'guidance', label: 'Guidance applied' },
    ],
  })
  const unconfirmed = worker('unconfirmed', { phase: 'cleanup-unconfirmed', live: false })
  const cancelled = worker('cancelled', { phase: 'settled', live: false, terminal: { outcome: 'cancelled', summary: 'Joined.' } })
  const ui = await render(66, { workers: [active, unconfirmed, cancelled] })
  try {
    const list = await ui.frame()
    expect(list).toContain('Waiting for approval')
    expect(list).toContain('Cleanup unconfirmed')
    expect(list).toContain('Run cancelled')
    expect(list).not.toContain(active.sessionId)
    const detail = await ui.press('enter')
    expect(detail).toContain('Gathering context')
    expect(detail.match(/read_files · succeeded/g)).toHaveLength(1)
    expect(detail).toContain('Edit awaiting approval')
    expect(detail).toContain('Guidance applied')
    expect(detail).toContain('2 older events omitted')
    expect(detail).toContain('Model text and tool payloads were not captured.')
    expect(await ui.update({ workers: [{ ...active, blockedOnApproval: false, omittedEvents: 0 }, unconfirmed, cancelled] })).toContain('Running · Live')
    expect(await ui.update({ workers: [{ ...active, blockedOnApproval: false, freshness: 'last-seen' }, unconfirmed, cancelled] })).toContain('Running · Last seen')
    await ui.press('x', 'y', 's')
    expect(ui.calls).toEqual([])
    await ui.press('escape', 'down', 'r', 'y')
    expect(ui.calls).toEqual([])
  } finally { await ui.close() }
})

renderTest('cancel requires a rendered confirmation and never retargets a replacement run', async () => {
  const alpha = worker('alpha')
  const beta = worker('beta')
  const ui = await render(50, { workers: [alpha, beta] })
  try {
    const pending = await ui.press('down', 'x', 'y')
    expect(pending).toContain('Cancel worker?')
    expect(pending).toContain(beta.runId)
    expect(ui.calls).toEqual([])
    await ui.update({ workers: [beta, alpha] })
    expect(await ui.press('y', 'y')).toContain('Cancellation requested')
    expect(ui.calls).toEqual([['cancel', beta.sessionId]])
    await ui.press('x')
    await ui.update({ workers: [{ ...beta, runId: 'replacement' }, alpha] })
    expect(await ui.press('y')).toContain('no longer available')
    expect(ui.calls).toHaveLength(1)
  } finally { await ui.close() }
})

renderTest('grant fields show exact micros, preserve edits on Back, and confirm the selected grant control', async () => {
  const ui = await render(66)
  try {
    const form = await ui.press('g')
    expect(form).toContain('Read-only')
    expect(form).toContain('100000 USD-micros')
    await ui.press('tab', 'right', 'tab')
    await ui.press('\x15') // Ctrl+U clears only the selected field.
    await ui.type('0.123456')
    const review = await ui.press('enter')
    expect(review).toContain('Grant access?')
    expect(review).toContain('$0.123456')
    expect(review).toContain('123456 USD-micros')
    expect(review).toContain('Each edit requires approval')
    expect(ui.calls).toEqual([])
    expect(await ui.press('escape')).toContain('0.123456')
    await ui.press('y', 'backspace') // Y is ordinary text after going Back, never a confirmation.
    expect(ui.calls).toEqual([])
    await ui.press('enter')
    await ui.press('y')
    await ui.press('tab')
    await ui.press('down', 'p')
    expect(await ui.frame()).toContain(betaGrant.id)
    expect(ui.calls).toEqual([
      ['grant', { agentId: 'editor', mode: 'write', capUsdMicros: 123_456, maxConcurrent: 1, ttlMinutes: 15 }],
    ])
    await ui.update({ grants: [betaGrant, alphaGrant] })
    await ui.press('y', 'y')
    expect(ui.calls.at(-1)).toEqual(['pause', betaGrant.id])
    expect(ui.calls).toHaveLength(2)
  } finally { await ui.close() }
})

renderTest('guidance draft survives suspension, but a suspended confirmation cannot be replayed', async () => {
  const alpha = worker('alpha', { label: 'Repair docs' })
  const beta = worker('beta')
  const ui = await render(60, { workers: [alpha, beta] })
  try {
    expect(await ui.press('s')).toContain('Repair docs')
    await ui.type('Guide the original worker')
    await ui.update({ suspended: true, workers: [beta, alpha] })
    await ui.type('WRONG FOCUS')
    await ui.press('enter', 'escape', 'y')
    expect(ui.calls).toEqual([])
    const resumed = await ui.update({ suspended: false })
    expect(resumed).toContain('Guide the original worker')
    expect(resumed).not.toContain('WRONG FOCUS')
    expect(await ui.press('enter')).toContain(alpha.runId)
    await ui.update({ suspended: true })
    await ui.press('y')
    await ui.update({ suspended: false })
    await ui.press('y', 'backspace')
    expect(ui.calls).toEqual([])
    expect(await ui.press('enter')).toContain('Send guidance?')
    await ui.press('y')
    expect(ui.calls).toEqual([['steer', alpha.sessionId, 'Guide the original worker']])
  } finally { await ui.close() }
})

renderTest('delegation requires an explicit grant and task name; reassign stays pinned to the predecessor', async () => {
  const beta = worker('beta', { phase: 'cleanup-unconfirmed', live: false })
  const terminal = { ...beta, phase: 'settled', terminal: { outcome: 'failed', summary: 'TERMINAL RECEIPT' } } as const
  const ui = await render(66, { workers: [beta] }, 'Worker not started (budget).')
  try {
    await ui.press('r', 'y')
    expect(ui.calls).toEqual([])
    await ui.update({ workers: [terminal] })
    expect(await ui.press('r')).toContain('Reassign')
    await ui.type('Retry schema check')
    await ui.press('tab')
    await ui.type('Use a narrower task')
    const review = await ui.press('enter')
    expect(review).toContain('Reassign worker?')
    expect(review).toContain(beta.runId)
    expect(review).toContain(alphaGrant.id)
    expect(ui.calls).toEqual([])
    const refused = await ui.press('y')
    expect(refused).toContain('budget')
    expect(ui.calls.at(-1)).toEqual(['delegate', {
      grantId: alphaGrant.id, agentId: 'editor', budgetUsdMicros: 100_000,
      label: 'Retry schema check', prompt: 'Use a narrower task', retrySessionId: beta.sessionId,
    }])
    await ui.press('escape')
    expect(await ui.press('d')).toContain('Choose a grant')
    await ui.press('down', 'down', 'enter')
    expect(await ui.frame()).toContain(betaGrant.id)
    await ui.type('Review schema')
    await ui.press('tab')
    await ui.type('A separate task')
    await ui.press('enter')
    await ui.update({ grants: [alphaGrant, { ...betaGrant, paused: true }] })
    await ui.press('y')
    expect(ui.calls).toHaveLength(1)
  } finally { await ui.close() }
})

renderTest('choosing a grant and completing a delegation returns to its original Workers tab', async () => {
  const ui = await render(60)
  try {
    await ui.press('d')
    await ui.press('enter')
    expect(ui.calls).toEqual([])
    await ui.press('down', 'enter')
    await ui.type('Check the index')
    await ui.press('tab')
    await ui.type('Check the index only')
    expect(await ui.press('enter')).toContain('Delegate and start worker?')
    const done = await ui.press('y', 'y')
    expect(done).toContain('[Workers]')
    expect(done).toContain('Worker started.')
    expect(ui.calls).toEqual([['delegate', { grantId: alphaGrant.id, agentId: 'editor', budgetUsdMicros: 100_000,
      label: 'Check the index', prompt: 'Check the index only' }]])
  } finally { await ui.close() }
})

renderTest('allocation fields retain their exact ref and tab; approval rechecks the local operator', async () => {
  const calls: unknown[][] = []
  const unavailable = () => ({ status: 'unavailable' as const, reason: 'fixture', alternative: 'Use a manually prepared local worktree.' })
  const source = { cwd: '/fixture/source  with spaces', ref: 'refs/heads/selected', commit: 'a'.repeat(40) }
  const operator: NonNullable<Snapshot['worktrees']> = {
    landingAvailable: false, land: async () => unavailable(),
    list: () => ({ status: 'listed', rows: [] }), receipt: unavailable, decide: unavailable, cleanup: unavailable, delegate: unavailable, cancel: unavailable,
    preview(input) {
      calls.push(['preview', input])
      return { status: 'previewed', source, approve: () => { calls.push(['approve', source]); return unavailable() } }
    },
  }
  const ui = await render(66, { worktrees: operator })
  try {
    await ui.press('tab')
    await ui.press('w')
    await ui.press('n')
    expect(await ui.frame()).toContain('Exact ref')
    await ui.type('HEAD')
    await ui.press('enter')
    expect(calls).toEqual([])
    await ui.press('\x15')
    await ui.type(source.ref)
    const preview = await ui.press('enter', 'y')
    expect(preview).toContain('Approve allocation?')
    expect(preview).toContain(source.commit)
    expect(preview).toContain(source.cwd)
    expect(calls).toEqual([['preview', { ref: source.ref, agentId: 'editor', capUsdMicros: 100_000, ttlMinutes: 15 }]])
    expect(await ui.press('escape')).toContain(source.ref)
    await ui.press('enter')
    await ui.update({ worktrees: { ...operator } })
    await ui.press('y')
    expect(calls.filter(([name]) => name === 'approve')).toEqual([])
    await ui.press('escape')
    await ui.update({ available: false })
    const readOnly = await ui.frame()
    expect(readOnly).toContain('Worktrees')
    await ui.press('n', 'd', 'a', 'k', 'c', 'y')
    expect(calls).toHaveLength(2)
    expect(ui.calls).toEqual([])
    await ui.press('escape')
    expect(await ui.press('enter')).toContain(alphaGrant.id) // exact grant from the original tab
  } finally { await ui.close() }
})

renderTest('Worktree observation is passive; retained evidence and mutually exact receipts stay separate from cleanup', async () => {
  const calls: unknown[][] = []
  const unavailable = () => ({ status: 'unavailable' as const, reason: 'fixture', alternative: 'Use a manually prepared local worktree.' })
  type Operator = NonNullable<Snapshot['worktrees']>
  type Row = Extract<ReturnType<Operator['list']>, { status: 'listed' }>['rows'][number]
  const checkout = (name: string, task?: Snapshot['workers'][number]): Row => {
    const cwd = `/fixture/checkouts/${name}`
    return { id: `allocation-${name}`, cwd, source: { cwd: '/fixture/source', ref: `refs/heads/${name}`, commit: 'a'.repeat(40) },
      phase: 'allocated', worker: task, grant: { ...alphaGrant, id: `grant-${name}`, roster: ['editor'], mode: 'write', approvalMode: 'strict',
        approvedAt: 1, leadSessionId: 'lead', worktree: { cwd, dev: '1', ino: '2' } } }
  }
  const red = checkout('red', worker('red', { label: 'Isolated red', phase: 'settled', live: false, terminal: { outcome: 'completed', summary: 'Joined.' } }))
  const blue = checkout('blue')
  let rows = [red, blue]
  const selection = (row: Row) => ({ allocationId: row.id, receiptId: (row.id === red.id ? 'b' : 'c').repeat(64) })
  const operator: Operator = {
    landingAvailable: true,
    async land(input) {
      calls.push(['land', input])
      return { status: 'landed', ref: 'refs/openbuff/landings/sample', commit: 'e'.repeat(40),
        tree: input.expectedTree, epoch: 2, alreadyPublished: false, validations: [] }
    },
    list() { calls.push(['list']); return { status: 'listed', rows } },
    receipt(id) {
      calls.push(['receipt', id])
      const row = rows.find((r) => r.id === id)
      if (!row) return unavailable()
      return { status: 'observed', receipt: { ...selection(row), cwd: row.cwd, grantId: row.grant!.id,
        source: row.source, head: { kind: 'detached', commit: row.source.commit }, reviewCredit: 'none', jobs: [],
        changes: id === red.id ? [{ path: 'changed.txt', before: null, after: { mode: '100644', oid: 'd'.repeat(40) } }] : [] } }
    },
    decide(input) {
      calls.push(['decide', input])
      const receipt = { reviewCredit: 'none' as const, receipts: input.receipts }
      return input.decision === 'keep-separate'
        ? { status: 'kept-separate', ...receipt }
        : { status: 'manual-review-required', ...receipt, merge: { baseCommit: 'a'.repeat(40), tree: 'f'.repeat(40), changedPaths: 1 } }
    },
    cleanup(input) { calls.push(['cleanup', input]); return { status: 'retained', reason: 'stale-receipt' } },
    preview: unavailable, delegate: unavailable, cancel: unavailable,
  }
  const ui = await render(66, { worktrees: operator })
  try {
    expect(await ui.press('w')).toContain('R Read local allocations')
    expect(calls).toEqual([])
    await ui.press('r')
    const redDetail = await ui.press('enter')
    expect(redDetail).toContain('Isolated red')
    expect(redDetail).toContain('changed.txt')
    expect(await ui.press('c')).toContain('No cleanup was attempted') // no destructive path for a dirty receipt
    expect(await ui.press('space')).toContain('Receipt selected')
    const readOnly = await ui.update({ available: false })
    expect(readOnly).toContain('Last seen receipt')
    expect(await ui.press('o')).toContain('changed.txt')
    await ui.press('escape')
    await ui.press('escape')
    await ui.press('r')
    expect(calls).toEqual([['list'], ['receipt', red.id], ['list']])
    await ui.update({ available: true })
    await ui.press('down', 'enter')
    await ui.press('space', 'escape')
    expect(await ui.press('k')).toContain('No merge')
    await ui.press('y', 'y')
    expect(calls.filter(([op]) => op === 'decide')).toEqual([['decide', { decision: 'keep-separate', receipts: [selection(red), selection(blue)] }]])
    expect(await ui.press('l')).toContain('Publish this worktree landing?')
    expect(calls.filter(([op]) => op === 'land')).toEqual([])
    await ui.press('y')
    expect(calls.filter(([op]) => op === 'land')).toEqual([['land', {
      receipts: [selection(red), selection(blue)], expectedTree: 'f'.repeat(40),
    }]])
    expect(await ui.frame()).toContain('Published refs/openbuff/landings/sample')
    expect(await ui.press('enter')).toContain('No changes')
    expect(await ui.press('c')).toContain('Remove clean worktree?')
    rows = [blue, red]
    expect(await ui.press('y')).toContain('stale-receipt')
    expect(calls.filter(([op]) => op === 'cleanup')).toEqual([['cleanup', selection(blue)]])
    expect(await ui.press('escape')).toContain('refs/heads/blue')
  } finally { await ui.close() }
})
