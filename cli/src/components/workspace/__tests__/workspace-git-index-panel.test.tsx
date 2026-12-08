import { expect, test } from 'bun:test'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import type { WorkspaceChangeEntry } from '../../../workspace/workspace-git'
import type { WorkspaceGitIndexApplyResult, WorkspaceGitIndexPort } from '../../../workspace/workspace-git-index'
import { WorkspaceGitIndexPanel } from '../workspace-git-index-panel'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const entry: WorkspaceChangeEntry = { id: 'tracked', path: 'a.ts', group: 'unstaged', status: 'M' }

renderTest('index confirmation tracks the live input owner and cannot be replayed after cancellation', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  let liveInput = true
  type Scope = 'active' | 'suspended' | 'closed'
  let setScope!: (scope: Scope) => void
  type Request = { token: string; signal?: AbortSignal; stillOwned?: () => boolean; finish(result: WorkspaceGitIndexApplyResult): void }
  const requests: Request[] = []
  const events: string[] = []
  const port: WorkspaceGitIndexPort = {
    preview: async () => ({ kind: 'ready', token: 'exact', path: entry.path, version: 'v1', action: 'stage', selection: 'file',
      head: null, staged: null, worktree: null, nextStaged: null, hunks: [], capabilities: { file: true, hunk: false, lines: false } }),
    apply: (token, signal, stillOwned) => new Promise(finish => { requests.push({ token, signal, stillOwned, finish }) }),
  }
  function Harness() {
    const [scope, update] = React.useState<Scope>('active')
    setScope = update
    return scope === 'closed' ? null : <WorkspaceGitIndexPanel port={port} entry={entry} width={72} height={20}
      active={() => liveInput && scope === 'active'} onApplied={() => events.push('applied')} onClose={() => events.push('close')} />
  }
  let ui!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { ui = await testRender(<Harness />, { width: 72, height: 20 }) })
  const press = (key: string) => React.act(async () => {
    ui.mockInput.pressKey(key === 'escape' ? '\x1b' : key)
    if (key === 'escape') await Bun.sleep(45)
  })
  try {
    liveInput = false
    await press('y')
    expect(requests).toHaveLength(0)
    liveInput = true
    await press('y')
    const first = requests[0]!
    expect(first.token).toBe('exact')
    expect(first.stillOwned?.()).toBe(true)
    liveInput = false // Same input batch, before the browser has rerendered.
    expect(first.stillOwned?.()).toBe(false)
    expect(first.signal?.aborted).toBe(false)
    await React.act(async () => setScope('suspended'))
    expect(first.signal?.aborted).toBe(true)
    liveInput = true
    await React.act(async () => setScope('active'))
    expect(first.stillOwned?.()).toBe(false)
    await React.act(async () => first.finish({ kind: 'refused', notice: 'No longer owns confirmation' }))
    await press('y')
    expect(requests).toHaveLength(1)

    await press('f')
    await press('y')
    const second = requests[1]!
    expect(second.stillOwned?.()).toBe(true)
    await press('escape')
    expect(second.signal?.aborted).toBe(true)
    expect(second.stillOwned?.()).toBe(false)
    expect(events).toEqual([])
    // If publication already happened, Escape isn't a refusal or a rollback.
    await React.act(async () => second.finish({ kind: 'applied', oid: 'new-blob' }))
    expect(events).toEqual(['applied'])

    await press('f')
    await press('y')
    const third = requests[2]!
    expect(third.stillOwned?.()).toBe(true)
    await React.act(async () => setScope('closed'))
    expect(third.signal?.aborted).toBe(true)
    expect(third.stillOwned?.()).toBe(false)
    await React.act(async () => third.finish({ kind: 'applied', oid: 'late-result' }))
    expect(events).toEqual(['applied'])
  } finally { await React.act(async () => ui.renderer.destroy()) }
})
