import { expect, spyOn, test } from 'bun:test'
import React from 'react'

import { useCoordinationActivity } from '../use-coordination-activity'
import { getCurrentChatId, setCurrentChatId, setProjectRoot } from '../../project-files'
import * as clientModule from '../../utils/codebuff-client'

import type {
  CoordinationControl,
  CoordinationControlReply,
  CoordinationSnapshot,
} from '@codebuff/common/types/agent-coordination'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest('linked presence stays visible but controls cannot use a stale or different attachment', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const originalChat = getCurrentChatId()
  const originalTarget = clientModule.getAttachTarget()
  setProjectRoot('/tmp')
  const ownedTarget = { socketPath: '/tmp/test-original.sock' }
  clientModule.setAttachTarget(ownedTarget)
  const loss = Promise.withResolvers<CoordinationControlReply>()
  const recovering = Promise.withResolvers<CoordinationControlReply>()
  const recoveredWait = Promise.withResolvers<CoordinationControlReply>()
  const snapshot: CoordinationSnapshot = {
    id: 'inbox', label: 'My session', role: 'orchestrator', revision: 1,
    inbox: [], peers: [{ id: 'lead', label: 'Linked lead', role: 'lead', grants: ['observe', 'message'], active: true }],
  }
  let snapshots = 0
  const watchSignals: AbortSignal[] = []
  const mutations: CoordinationControl[] = []
  const getClient = spyOn(clientModule, 'getCodebuffClient').mockResolvedValue({
    backend: {
      async coordinate(control: CoordinationControl, options: { cwd: string; signal?: AbortSignal }): Promise<CoordinationControlReply> {
        expect(options.cwd).toBe('/tmp')
        if (control.op === 'snapshot') return ++snapshots === 1 ? { status: 'ok', snapshot } : recovering.promise
        if (control.op === 'wait') {
          if (options.signal) watchSignals.push(options.signal)
          return control.revision === 1 ? loss.promise : recoveredWait.promise
        }
        mutations.push(control)
        return { status: 'queued' }
      },
    },
  } as Awaited<ReturnType<typeof clientModule.getCodebuffClient>>)
  let view!: ReturnType<typeof useCoordinationActivity>
  let focus!: (interested: boolean) => void
  function Harness() {
    const [interested, setInterested] = React.useState(true)
    focus = setInterested
    view = useCoordinationActivity({ attached: true, restoring: false, interested })
    return <text>{view.snapshot?.peers[0]?.label ?? 'Loading'}</text>
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  try {
    await React.act(async () => {})
    const send = { op: 'send', peer: 'lead', kind: 'handoff', text: 'An explicit handoff' } as const
    expect(view.canLink).toBe(true)
    expect(await view.control(send)).toEqual({ status: 'queued' })
    const connectedView = view
    clientModule.setAttachTarget({ socketPath: '/tmp/test-other.sock' })
    expect(await connectedView.control(send)).toEqual({ status: 'unavailable' })
    clientModule.setAttachTarget(ownedTarget)
    await React.act(async () => focus(false))
    expect(watchSignals[0]?.aborted).toBe(false)
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    expect(view.snapshot).toEqual(snapshot)
    expect(view.error).toBeDefined()
    expect(view.canLink).toBe(false)
    expect(await connectedView.control(send)).toEqual({ status: 'unavailable' })
    expect(await view.control({ op: 'read', ids: ['not-acknowledged'] })).toEqual({ status: 'unavailable' })
    expect(mutations).toEqual([send])

    await React.act(async () => {
      for (let attempt = 0; attempt < 40 && snapshots < 2; attempt++) await Bun.sleep(10)
    })
    expect(snapshots).toBe(2)
    const resumed = { ...snapshot, revision: 2 }
    await React.act(async () => recovering.resolve({ status: 'ok', snapshot: resumed }))
    expect(view.snapshot).toEqual(resumed)
    expect(view.canLink).toBe(true)
    expect(await view.control(send)).toEqual({ status: 'queued' })
    expect(mutations).toEqual([send, send])
  } finally {
    await React.act(async () => setup.renderer.destroy())
    clientModule.setAttachTarget(originalTarget)
    setCurrentChatId(originalChat)
    getClient.mockRestore()
  }
  expect(watchSignals.at(-1)?.aborted).toBe(true)
})
