import { expect, test } from 'bun:test'
import React, { useState } from 'react'

import {
  AgentActivityScreen,
  type ActivityDrafts,
} from '../agent-activity-screen'
import { CoordinationPanel } from '../coordination-panel'
import { initializeThemeStore } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'

import { projectAgentActivity } from '../../utils/agent-activity'
import { projectServedActivity } from '../../hooks/use-served-activity'

import type { AgentContentBlock, ChatMessage } from '../../types/chat'
import type { ActivityRosterRow } from '../../utils/agent-activity'
import type {
  CoordinationControl,
  CoordinationControlReply,
  CoordinationSnapshot,
} from '@codebuff/common/types/agent-coordination'

initializeThemeStore()

const worker = (agentId: string, output: string): AgentContentBlock => ({
  type: 'agent',
  agentId,
  agentName: 'Worker',
  agentType: 'test-worker',
  status: 'running',
  content: '',
  initialPrompt: `Task for ${agentId}`,
  blocks: [{ type: 'text', content: output }],
})
const message: ChatMessage = {
  id: 'ai-turn-bound',
  variant: 'ai',
  timestamp: '',
  content: 'root output',
  blocks: [
    worker('worker-one', 'First worker output'),
    worker('worker-two', 'Second worker output'),
  ],
}

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest(
  'keeps inspection and guidance on the retained worker when a new turn reuses its actor ID',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const actorId = 'worker-one'
    const oldRows = projectAgentActivity(message, true)
    const retained: ActivityRosterRow = { ...oldRows[1]!, steerable: true }
    const nextTurn = {
      ...message,
      id: 'ai-next-turn',
      blocks: [worker(actorId, 'New turn worker output')],
    }
    let updateRows!: (rows: ActivityRosterRow[]) => void
    const sends: unknown[][] = []
    function Harness() {
      const [rows, setRows] = useState(oldRows)
      const [drafts, setDrafts] = useState<ActivityDrafts>({})
      updateRows = setRows
      return (
        <AgentActivityScreen
          rows={rows}
          drafts={drafts}
          setDrafts={setDrafts}
          canSteer={(turnId, agentId) =>
            rows.some(
              (row) =>
                row.turnId === turnId &&
                row.agentId === agentId &&
                row.steerable,
            )
          }
          onSteer={(...target) => {
            sends.push(target)
            return {
              status: 'queued',
              id: 'retained',
              settled: Promise.resolve('applied'),
            }
          }}
          onClose={() => {}}
        />
      )
    }
    const setup = await testRender(<Harness />, { width: 60, height: 18 })
    const frame = async () => {
      await setup.renderOnce()
      return setup.captureCharFrame()
    }
    const escape = () =>
      React.act(async () => {
        setup.mockInput.pressEscape()
        await Bun.sleep(70)
      })
    try {
      await React.act(async () => setup.mockInput.pressArrow('down'))
      await React.act(async () => setup.mockInput.pressKey('s'))
      await React.act(async () =>
        setup.mockInput.typeText('Guide the original worker'),
      )
      await escape()
      await React.act(async () => setup.mockInput.pressKey('i'))
      expect(await frame()).toContain('First worker output')
      await React.act(async () =>
        updateRows([...projectAgentActivity(nextTurn, true), retained]),
      )
      expect(await frame()).not.toContain('New turn worker output')
      await escape()
      const roster = await frame()
      expect(roster).toContain('First worker output')
      expect(roster).toContain('earlier turn')
      expect(roster).not.toContain('New turn worker output')
      await React.act(async () => setup.mockInput.pressKey('s'))
      expect(await frame()).toContain('Guide the original worker')
      await React.act(async () => setup.mockInput.pressEnter())
      expect(sends).toEqual([
        [message.id, actorId, 'Guide the original worker'],
      ])

      await React.act(async () =>
        updateRows(projectAgentActivity(nextTurn, true)),
      )
      await React.act(async () => setup.mockInput.pressKey('s'))
      expect(await frame()).toContain('Selected agent changed')
      expect(sends).toHaveLength(1)
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

renderTest(
  'switches same-type workers at 60×18, sends once, and retains undelivered guidance',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const receipt = Promise.withResolvers<'applied' | 'not-delivered'>()
    const rootReceipt = Promise.withResolvers<'applied' | 'not-delivered'>()
    const sends: unknown[][] = []
    let closed = false
    let savedDrafts: ActivityDrafts = {}
    function Harness() {
      const [drafts, setDrafts] = useState<ActivityDrafts>({})
      savedDrafts = drafts
      return (
        <AgentActivityScreen
          rows={projectAgentActivity(message, true)}
          drafts={drafts}
          setDrafts={setDrafts}
          canSteer={(turn) => turn === message.id}
          onClose={() => {
            closed = true
          }}
          onSteer={(turn, agent, text) => {
            sends.push([turn, agent, text])
            return agent === undefined
              ? {
                  status: 'queued',
                  id: 'root-receipt',
                  settled: rootReceipt.promise,
                }
              : {
                  status: 'queued',
                  id: 'activity-receipt',
                  settled: receipt.promise,
                }
          }}
        />
      )
    }
    const store = useChatStore.getState()
    store.setInputValue({
      text: 'Keep this composer draft',
      cursorPosition: 4,
      lastEditDueToNav: false,
    })
    const setup = await testRender(<Harness />, { width: 60, height: 18 })
    try {
      await React.act(async () => setup.mockInput.pressKey('s'))
      await React.act(async () => {
        await setup.mockInput.typeText('Coordinate these workers')
        setup.mockInput.pressEnter()
      })
      await React.act(async () => {
        setup.mockInput.pressArrow('down')
        setup.mockInput.pressArrow('down')
      })
      await setup.renderOnce()
      const focused = setup.captureCharFrame()
      expect(focused).toContain('Second worker output')
      expect(focused).not.toContain('First worker output')
      expect(focused).toContain('S steer')
      await React.act(async () => setup.mockInput.pressKey('s'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Guidance → Worker #er-two')
      await React.act(async () => {
        await setup.mockInput.typeText('Please focus on edge cases')
        setup.mockInput.pressEnter()
        setup.mockInput.pressEnter()
      })
      expect(sends).toEqual([
        [message.id, undefined, 'Coordinate these workers'],
        [message.id, 'worker-two', 'Please focus on edge cases'],
      ])
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('2 guidance queued')
      expect(setup.captureCharFrame()).toContain('Queued for Worker #er-two')
      await React.act(async () => receipt.resolve('not-delivered'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain(
        'Not delivered to Worker #er-two',
      )
      await React.act(async () => setup.mockInput.pressKey('s'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Please focus on edge cases')
      await React.act(async () => {
        setup.mockInput.pressEscape()
        await Bun.sleep(70)
      })
      expect(closed).toBe(false)
      expect(Object.values(savedDrafts)).toContainEqual(
        expect.objectContaining({
          phase: 'not-delivered',
          input: expect.objectContaining({
            text: 'Please focus on edge cases',
          }),
        }),
      )
      await React.act(async () => {
        setup.mockInput.pressEscape()
        await Bun.sleep(70)
      })
      expect(closed).toBe(true)
      expect(useChatStore.getState().inputValue).toBe(
        'Keep this composer draft',
      )
      expect(useChatStore.getState().cursorPosition).toBe(4)
    } finally {
      await React.act(async () => rootReceipt.resolve('applied'))
      await React.act(async () => setup.renderer.destroy())
      store.reset()
    }
  },
)

renderTest(
  'scopes inspection and coordination at 60×18 without losing local guidance',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const longOutput = `Earliest second worker output\n${'Later output\n'.repeat(400)}`
    const current = {
      ...message,
      blocks: [message.blocks![0]!, worker('worker-two', longOutput)],
    }
    let snapshot: CoordinationSnapshot = {
      id: 'own',
      label: 'Main',
      role: 'orchestrator',
      revision: 1,
      peers: [
        {
          id: 'observer',
          label: 'Observer',
          role: 'lead',
          grants: ['observe'],
          active: true,
        },
        {
          id: 'messenger',
          label: 'Messenger',
          role: 'orchestrator',
          grants: ['message'],
          active: true,
        },
      ],
      inbox: [
        {
          id: 'hidden',
          kind: 'blocker',
          from: 'session:observer',
          label: 'Observer',
          text: 'Not shared',
          read: false,
          createdAt: 0,
          sequence: 1,
        },
        {
          id: 'nudge',
          kind: 'nudge',
          from: 'session:messenger',
          label: 'Messenger',
          text: 'Ordinary update',
          read: false,
          createdAt: 0,
          sequence: 2,
        },
        {
          id: 'blocker',
          kind: 'blocker',
          from: 'session:messenger',
          label: 'Messenger',
          text: 'Waiting on a decision',
          read: false,
          createdAt: 0,
          sequence: 3,
        },
      ],
    }
    const requests: CoordinationControl[] = []
    const control = async (
      request: CoordinationControl,
    ): Promise<CoordinationControlReply> => {
      requests.push(request)
      if (request.op === 'read') {
        snapshot = {
          ...snapshot,
          revision: 2,
          inbox: snapshot.inbox.map((item) =>
            request.ids.includes(item.id) ? { ...item, read: true } : item,
          ),
        }
      }
      if (request.op === 'snapshot') return { status: 'ok', snapshot }
      if (request.op === 'send') return { status: 'queued' }
      if (request.op === 'invite')
        return { status: 'ok', code: 'test-invite-code' }
      return { status: 'ok' }
    }
    let closed = false
    function Harness() {
      const [drafts, setDrafts] = useState<ActivityDrafts>({})
      return (
        <AgentActivityScreen
          rows={projectAgentActivity(current, true)}
          drafts={drafts}
          setDrafts={setDrafts}
          coordination={{ snapshot, control, canLink: true }}
          canSteer={() => true}
          onClose={() => {
            closed = true
          }}
          onSteer={() => {
            throw new Error('Local steering should not be submitted')
          }}
        />
      )
    }
    const setup = await testRender(<Harness />, { width: 60, height: 18 })
    const key = async (name: string) => {
      await React.act(async () => {
        if (name === 'down' || name === 'up') setup.mockInput.pressArrow(name)
        else if (name === 'escape') setup.mockInput.pressEscape()
        else if (name === 'return') setup.mockInput.pressEnter()
        else if (name === 'tab') setup.mockInput.pressTab()
        else setup.mockInput.pressKey(name)
        if (name === 'escape') await Bun.sleep(70)
      })
      await setup.renderOnce()
      return setup.captureCharFrame()
    }
    try {
      await key('down')
      await key('down')
      await key('s')
      await React.act(async () =>
        setup.mockInput.typeText('Keep local guidance'),
      )
      expect(await key('escape')).not.toContain('Earliest second worker output')
      const inspected = await key('i')
      expect(inspected).toContain('Earliest second worker output')
      expect(inspected).not.toContain('First worker output')
      expect(inspected).not.toContain('root output')
      await key('down')
      expect(await key('escape')).toContain('Draft for Worker #er-two')
      expect(closed).toBe(false)

      const sessions = await key('c')
      expect(sessions).toContain('Sessions + inbox')
      expect(sessions).toContain('2 unread')
      expect(sessions).toContain('2 running')
      expect(await key('down')).toContain('Peer status: Active')
      await key('h')
      expect(requests).toEqual([])
      expect(await key('down')).toContain('Peer status: Not shared')
      expect(await key('s')).not.toContain('Operator steer →')
      expect(await key('h')).toContain('Handoff → Messenger')
      await React.act(async () => {
        await setup.mockInput.typeText('Please review this change')
        setup.mockInput.pressEnter()
      })
      expect(requests).toEqual([
        {
          op: 'send',
          peer: 'messenger',
          kind: 'handoff',
          text: 'Please review this change',
        },
      ])
      const inbox = await key('tab')
      expect(inbox).toContain('Ordinary update')
      expect(inbox).not.toContain('Not shared')
      const attention = await key('t')
      expect(attention).not.toContain('Ordinary update')
      expect(attention).toContain('Waiting on a decision')
      expect(await key('return')).toContain('Waiting on a decision')
      expect(requests.filter(({ op }) => op === 'read')).toEqual([
        { op: 'read', ids: ['blocker'] },
      ])
      await key('escape')
      await key('tab') // inbox → tasks
      await key('tab') // tasks → sessions
      await key('g')
      await key('return')
      expect(requests.some(({ op }) => op === 'invite')).toBe(false)
      await React.act(async () => {
        setup.mockInput.pressKey('2')
        setup.mockInput.pressEnter()
      })
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('test-invite-code')
      expect(requests.filter(({ op }) => op === 'invite')).toEqual([
        { op: 'invite', grants: ['message'] },
      ])
      await key('escape')
      await key('escape')
      expect(await key('s')).toContain('Keep local guidance')
      expect(closed).toBe(false)
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

renderTest('navigates retained turns and exact parents and browses private attached call captures', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const root = { id: 'root', agentType: 'orchestrator', label: 'Orchestrator',
    status: 'completed', text: '', truncated: false, steerable: false } as const
  const parent = { ...root, id: 'lead', parent: 'root', label: 'Parent lead' }
  const actor = { ...root, id: 'child', label: 'Nested worker', parent: 'lead' }
  const evidence = (line: string) => [{ id: 'identical-call', name: 'read_files',
    state: 'completed' as const, args: '{}', result: line }]
  const older = { id: 'prior', ordinal: 1, running: false, omittedActors: false,
    actors: [{ ...root, task: 'Older root task' }, parent,
      { ...actor, tools: evidence('Older worker result') }] }
  const rows = projectServedActivity({ revision: 1, turn: { ...older, id: 'current', ordinal: 2,
    actors: [root, parent, { ...actor, tools: evidence('Current worker result') },
      ...Array.from({ length: 5 }, (_, index) => ({ ...parent, id: `extra-${index}` }))] },
    retainedTurns: [older] }, false)
  let toggle!: () => void
  function Harness() {
    const [open, setOpen] = useState(true)
    const [selection, setSelection] = useState<string | null>(null)
    const [drafts, setDrafts] = useState<ActivityDrafts>({})
    toggle = () => setOpen((was) => !was)
    return open ? <AgentActivityScreen
      rows={rows} connection={{ status: 'disconnected', lastSeen: 1, retrying: true }}
      selectedKey={selection} onSelectionChange={setSelection}
      drafts={drafts} setDrafts={setDrafts} onClose={toggle} canSteer={() => false}
      onSteer={() => { throw new Error('No live target') }}
    /> : <text>Closed</text>
  }
  const setup = await testRender(<Harness />, { width: 75, height: 20 })
  const press = async (name: string) => {
    await React.act(async () => {
      if (name === 'escape') { setup.mockInput.pressEscape(); await Bun.sleep(70) }
      else if (name === 'return') setup.mockInput.pressEnter()
      else if (name === 'pagedown') setup.mockInput.pressKey('\x1b[6~')
      else if (name === 'right') setup.mockInput.pressKey('\x1b[C')
      else if (name === 'down') setup.mockInput.pressKey('\x1b[B')
      else setup.mockInput.pressKey(name)
    })
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  try {
    const page = await press('pagedown')
    expect(page).toContain('xtra-3')
    expect(page).toContain('Disconnected')
    expect(await press('right')).toContain('Older root task')
    await press('down')
    await press('down')
    expect(await press('p')).toContain('Parent lead')
    await press('down')
    await press('escape')
    await React.act(async () => toggle())
    expect(await press('i')).toContain('Nested worker')
    expect(await press('b')).toContain('read files')
    const call = await press('return')
    expect(call).toContain('identical-call')
    expect(call).toContain('Older worker result')
    expect(call).not.toContain('Current worker result')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('a worker previews the full assignment before an explicit start', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const task = { id: 'assignment', lead: 'lead', worker: 'mine', title: 'Short title', status: 'accepted', createdAt: 1, updatedAt: 2 } as const
  const snapshot: CoordinationSnapshot = { id: 'mine', label: 'Worker', role: 'orchestrator', revision: 3, peers: [], inbox: [], tasks: [task] }
  const detail = Promise.withResolvers<CoordinationControlReply>()
  const starts: string[] = []
  const requests: CoordinationControl[] = []
  const setup = await testRender(<CoordinationPanel rows={[]} onClose={() => {}} coordination={{
    snapshot, canLink: true,
    startTask: async (about) => { starts.push(about.id); return true },
    control: async (request) => {
      requests.push(request)
      return request.op === 'task' && request.command.action === 'detail'
        ? detail.promise : { status: 'ok', snapshot }
    },
  }} />, { width: 80, height: 24 })
  async function press(key: 'tab' | 'enter' | 's') {
    await React.act(async () => {
      if (key === 'tab') setup.mockInput.pressTab()
      else if (key === 'enter') setup.mockInput.pressEnter()
      else setup.mockInput.pressKey(key)
    })
    await setup.renderOnce()
  }
  try {
    await press('tab')
    await press('tab')
    expect(setup.captureCharFrame()).toContain('Short title')
    await press('s')
    await press('enter')
    expect(starts).toEqual([])
    expect(requests).toEqual([{ op: 'task', command: { action: 'detail', id: task.id } }])
    await React.act(async () => detail.resolve({ status: 'ok', task, taskPrompt: 'Full instructions visible before confirmation.' }))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('Full instructions visible before confirmation.')
    await press('enter')
    expect(starts).toEqual([task.id])
  } finally {
    detail.resolve({ status: 'unavailable' })
    await React.act(async () => setup.renderer.destroy())
  }
})
