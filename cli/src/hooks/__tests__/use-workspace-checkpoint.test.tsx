import { expect, spyOn, test } from 'bun:test'
import React from 'react'

import { useWorkspaceCheckpoint } from '../use-workspace-checkpoint'
import { getProjectRoot, setProjectRoot } from '../../project-files'
import * as client from '../../utils/codebuff-client'

import type { ServedConversationStatus } from '@codebuff/common/types/served-conversation'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest('Workspace probes only while open and retains only the same attachment as last seen', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const originalRoot = (() => { try { return getProjectRoot() } catch { return undefined } })()
  const originalTarget = client.getAttachTarget()
  setProjectRoot('/tmp/workspace-checkpoint')
  client.setAttachTarget({ socketPath: '/tmp/workspace-checkpoint.sock' })
  const checkpoint = { phase: 'completed', hasCheckpoint: true, omitted: true, liveTurn: false } as const
  let result: ServedConversationStatus | undefined = checkpoint
  const calls: Array<{ cwd: string; signal: AbortSignal }> = []
  const getClient = spyOn(client, 'getCodebuffClient').mockResolvedValue({
    backend: { async conversationStatus(options: (typeof calls)[number]) {
      calls.push(options)
      return result
    } },
  } as Awaited<ReturnType<typeof client.getCodebuffClient>>)
  let configure!: React.Dispatch<React.SetStateAction<{ visible: boolean }>>
  let view!: ReturnType<typeof useWorkspaceCheckpoint>
  function Harness() {
    const [{ visible }, change] = React.useState({ visible: false })
    configure = change
    view = useWorkspaceCheckpoint(visible)
    return <text>{view?.freshness ?? 'hidden'}</text>
  }
  const setup = await testRender(<Harness />, { width: 65, height: 16 })
  try {
    expect(calls).toEqual([])
    await React.act(async () => configure({ visible: true }))
    expect(view).toEqual({ freshness: 'live', status: checkpoint })
    expect(calls[0]?.cwd).toBe('/tmp/workspace-checkpoint')

    result = undefined
    await React.act(async () => {
      const deadline = performance.now() + 2_500
      while (calls.length < 2 && performance.now() < deadline) await Bun.sleep(15)
    })
    expect(view).toEqual({ freshness: 'last-seen', status: checkpoint })
    await React.act(async () => configure({ visible: false }))
    expect(view).toBeUndefined()
    expect(calls[0]?.signal.aborted).toBe(true)

    await React.act(async () => configure({ visible: true }))
    expect(view?.freshness).toBe('last-seen')
    client.setAttachTarget({ socketPath: '/tmp/another-attachment.sock' })
    await React.act(async () => configure({ visible: true }))
    expect(view).toBeUndefined()
  } finally {
    await React.act(async () => setup.renderer.destroy())
    if (originalRoot) setProjectRoot(originalRoot)
    client.setAttachTarget(originalTarget)
    getClient.mockRestore()
  }
})
