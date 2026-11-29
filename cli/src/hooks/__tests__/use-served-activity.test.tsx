import { MAX_COORDINATION_TEXT } from '@codebuff/common/types/agent-coordination'
import { expect, mock, spyOn, test } from 'bun:test'
import React from 'react'

import { useServedActivity } from '../use-served-activity'
import { getCurrentChatId, setCurrentChatId, setProjectRoot } from '../../project-files'
import * as clientModule from '../../utils/codebuff-client'

import type { ServedActivity, ServedActivityReply, ServedActivityRequest } from '@openbuff/sdk'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest('projects exact served retained targets and revokes them on transport loss after root completion', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const originalChat = getCurrentChatId()
  setProjectRoot('/tmp')
  const next = Promise.withResolvers<ServedActivityReply>()
  const loss = Promise.withResolvers<ServedActivityReply>()
  const recovery = Promise.withResolvers<ServedActivityReply>()
  const recoveredWait = Promise.withResolvers<ServedActivityReply>()
  let snapshots = 0
  let disposition: ServedActivityReply['status'] = 'applied'
  const worker = {
    id: 'reused-actor', agentType: 'worker', label: 'Worker', parent: 'root',
    status: 'running', text: 'Older capture', truncated: false, steerable: true,
    tools: [{ id: 'same-call', name: 'run_terminal_command', state: 'completed',
      args: '{"command":"printf first"}', result: 'first result' }],
  } satisfies NonNullable<ServedActivity['turn']>['actors'][number]
  const root = {
    id: 'root', agentType: 'orchestrator', label: 'Orchestrator',
    status: 'completed', text: '', truncated: false, steerable: false,
  } as const
  const older = { id: 'older', running: false, omittedActors: false, actors: [root, worker] }
  const current: ServedActivity = {
    revision: 2,
    turn: {
      ...older,
      id: 'newer',
      actors: [root, { ...worker, text: 'Newer capture' }, { ...worker, id: 'observe-only', steerable: false }],
    },
    retainedTurns: [older],
  }
  const activity = mock(async (request: ServedActivityRequest): Promise<ServedActivityReply> => {
    switch (request.op) {
      case 'snapshot': return ++snapshots === 1
        ? { status: 'ok', activity: { revision: 1, turn: older } }
        : recovery.promise
      case 'wait': return request.revision === 1 ? next.promise : request.revision === 2 ? loss.promise : recoveredWait.promise
      case 'steer': return { status: disposition }
    }
  })
  spyOn(clientModule, 'getCodebuffClient').mockResolvedValue({ backend: { activity } } as any)
  let view!: ReturnType<typeof useServedActivity>
  function Harness() {
    view = useServedActivity(true)
    return <text>{view.rows.length} activity rows</text>
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  try {
    await React.act(async () => {})
    expect(view.canSteer('older')).toBe(false)
    expect(view.canSteer('older', worker.id)).toBe(true)
    await React.act(async () => next.resolve({ status: 'ok', activity: current }))
    expect(view.rows.filter((row) => row.agentId === worker.id).map(({ turnId, text }) => [turnId, text])).toEqual([
      ['newer', 'Newer capture'], ['older', 'Older capture'],
    ])
    expect(view.canSteer('newer', 'observe-only')).toBe(false)
    expect(view.rows.find((row) => row.agentId === undefined && row.turnId === 'older')).toBeDefined()
    expect(view.steer('newer', worker.id, 'x'.repeat(MAX_COORDINATION_TEXT + 1))).toEqual({ status: 'rejected', reason: 'invalid-text' })
    const receipt = view.steer('older', worker.id, 'For the retained worker')
    expect(receipt.status).toBe('queued')
    if (receipt.status === 'queued') expect(await receipt.settled).toBe('applied')
    expect(activity).toHaveBeenLastCalledWith(
      { op: 'steer', turnId: 'older', agentId: worker.id, text: 'For the retained worker' },
      expect.objectContaining({ cwd: '/tmp' }),
    )

    const staleView = view
    setCurrentChatId('different-conversation')
    expect(staleView.canSteer('older', worker.id)).toBe(false)
    setCurrentChatId(originalChat)
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    expect(staleView.canSteer('older', worker.id)).toBe(false)
    expect(staleView.steer('newer', worker.id, 'Do not send')).toEqual({ status: 'rejected', reason: 'unavailable' })
    expect(view.rows.filter((row) => row.agentId === worker.id).map(({ status, steerable }) => [status, steerable])).toEqual([
      ['Last seen running', false], ['Last seen running', false],
    ])
    expect(view.connection).toMatchObject({ status: 'disconnected', lastSeen: expect.any(Number) })
    expect(activity.mock.calls.filter(([request]) => request.op === 'steer')).toHaveLength(1)
    await React.act(async () => {
      for (let attempt = 0; attempt < 50 && snapshots < 2; attempt++) await Bun.sleep(10)
    })
    expect(snapshots).toBe(2)
    expect(view.canSteer('older', worker.id)).toBe(false)
    await React.act(async () => recovery.resolve({ status: 'ok', activity: { ...current, revision: 3 } }))
    expect(view.connection).toMatchObject({ status: 'live' })
    expect(view.canSteer('older', worker.id)).toBe(true)
    for (const status of ['full', 'not-delivered', 'unavailable'] as const) {
      disposition = status
      const failed = view.steer('older', worker.id, `Keep draft on ${status}`)
      expect(failed.status).toBe('queued')
      if (failed.status === 'queued') expect(await failed.settled).toBe(status)
    }
  } finally {
    await React.act(async () => setup.renderer.destroy())
    setCurrentChatId(originalChat)
    mock.restore()
  }
})
