import { expect, test } from 'bun:test'
import { useKeyboard } from '@opentui/react'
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

renderTest('shows live run cards in a grid and preserves the clicked run through resize', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  let publish!: (rows: ActivityRosterRow[]) => void
  function Harness() {
    const [rows, setRows] = useState(() => projectAgentActivity(message, true))
    publish = setRows
    return (
      <AgentActivityScreen
        rows={rows}
        drafts={{}}
        setDrafts={() => {}}
        canSteer={() => false}
        onSteer={() => ({ status: 'rejected', reason: 'unavailable' })}
        onClose={() => {}}
      />
    )
  }
  const setup = await testRender(<Harness />, { width: 152, height: 26 })
  const frame = async () => {
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  try {
    const initial = (await frame()).split('\n')
    const cardLine = initial.findIndex((line) => line.includes('Worker #er-one'))
    expect(initial[cardLine]).toMatch(/│ › Orchestrator.*│.*│.*Worker #er-one.*● Running/)
    expect(initial[cardLine + 2]).toContain('First worker output')
    await React.act(async () => setup.mockMouse.click(initial[cardLine].indexOf('Worker #er-one') + 1, cardLine))
    expect(await frame()).toContain('› Worker #er-one')

    const finalText = `Working through the changes\n${'verified '.repeat(10)}Ready for review`
    await React.act(async () => {
      publish(projectAgentActivity({
        ...message,
        blocks: [{ ...worker('worker-one', finalText), status: 'complete' }, worker('worker-two', 'Second worker output')],
      }, true))
    })
    const updated = (await frame()).split('\n')
    const selectedLine = updated.findIndex((line) => line.includes('› Worker #er-one'))
    expect(updated[selectedLine]).toContain('✓ Complete')
    expect(updated[selectedLine + 2].slice(40, 82)).toContain('Ready for review')
    expect(updated.join('\n')).toContain('1 running · 1 complete')

    await React.act(async () => setup.resize(60, 18))
    expect(await frame()).toMatch(/│ › Worker #er-one.*✓ Complete/)
    await React.act(async () => setup.mockInput.pressEnter())
    const detail = await frame()
    expect(detail).toContain('Activity · newest first')
    expect(detail).toContain('Ready for review')
    expect(detail).not.toContain('Second worker output')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('renders the selected brief and expandable native tool evidence without sibling content', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const { getSharedTreeSitterClient, resetTreeSitterClientStateForTests } =
    await import('../../utils/tree-sitter-client')
  const selected = worker('worker-one', '')
  const rows = projectAgentActivity({
    ...message,
    blocks: [{
      ...selected,
      initialPrompt: '## Verify the fix\n\nKeep the **existing** workflow.',
      blocks: [
        { type: 'tool', toolName: 'run_terminal_command', toolCallId: 'shared-call',
          input: { command: 'bun test selected' }, lifecycle: 'succeeded',
          outputRaw: [{ type: 'json', value: { stdout: 'Selected check passed\n', exitCode: 0 } }] },
        { type: 'text', textType: 'reasoning', content: 'Private reasoning marker' },
        worker('nested-child', 'Nested child evidence'),
        { type: 'text', content: '## Verification notes\n\nThe **checks** are ready.' },
      ],
    }, { ...worker('worker-two', 'Sibling-only evidence'), blocks: [
      { type: 'tool', toolName: 'run_terminal_command', toolCallId: 'shared-call',
        input: { command: 'bun test sibling' }, lifecycle: 'succeeded',
        output: 'Sibling-only tool log' },
      { type: 'text', content: 'Sibling-only evidence' },
    ] }],
  }, true)
  const setup = await testRender(<AgentActivityScreen
    rows={rows} detailOnOpen
    selectedKey={JSON.stringify([message.id, selected.agentId])} onSelectionChange={() => {}}
    drafts={{}} setDrafts={() => {}} onClose={() => {}} canSteer={() => false}
    onSteer={() => ({ status: 'rejected', reason: 'unavailable' })}
  />, { width: 152, height: 30 })
  const frame = async (rightOnly = false) => {
    await setup.renderOnce()
    const lines = setup.captureCharFrame().split('\n')
    return (rightOnly ? lines.map((line) => line.slice(82)) : lines).join('\n')
  }
  const click = async (label: string) => {
    const lines = (await frame()).split('\n')
    const y = lines.findIndex((line) => line.indexOf(label, 82) !== -1)
    expect(y).toBeGreaterThanOrEqual(0)
    await React.act(async () => setup.mockMouse.click(lines[y]!.indexOf(label, 82), y))
  }
  try {
    const wide = await frame(true)
    expect(wide).toContain('Task brief')
    expect(wide).toContain('Verify the fix')
    expect(wide).toContain('Keep the existing workflow.')
    expect(wide).toContain('Verification notes')
    expect(wide).toContain('The checks are ready.')
    expect(wide).not.toContain('## ')
    expect(wide).not.toContain('**')
    expect(wide).toContain('▸ Run terminal command')
    expect(wide).toContain('bun test selected')
    expect(wide).not.toContain('Selected check passed')
    expect(wide.indexOf('Verification notes')).toBeLessThan(wide.indexOf('Run terminal command'))
    await click('▸ Run terminal command')
    expect(await frame(true)).toContain('Selected check passed')

    await React.act(async () => setup.resize(62, 25))
    const narrow = await frame()
    expect(narrow).toContain('Selected check passed')
    expect(narrow).toContain('Verification notes')
    for (const excluded of ['Sibling-only', 'Nested child evidence', 'Private reasoning marker']) {
      expect(wide).not.toContain(excluded)
      expect(narrow).not.toContain(excluded)
    }
    let visible = narrow
    for (let step = 0; step < 6 && !visible.includes('Inspect captured output'); step++) {
      await React.act(async () => setup.mockInput.pressKey('j'))
      visible = await frame()
    }
    const visibleLines = visible.split('\n')
    const line = visibleLines.findIndex((text) => text.includes('Inspect captured output'))
    expect(visible).toContain('Inspect captured output')
    await React.act(async () => setup.mockMouse.click(visibleLines[line]!.indexOf('Inspect captured output'), line))
    const inspected = await frame()
    expect(inspected).toContain('Worker #er-one')
    expect(inspected).toContain('Selected check passed')
    expect(inspected).not.toContain('Sibling-only tool log')
    await React.act(async () => {
      setup.mockInput.pressEscape()
      await Bun.sleep(70)
    })
    await React.act(async () => setup.mockInput.pressKey('t'))
    const fullTask = await frame()
    expect(fullTask).toContain('Worker #er-one')
    expect(fullTask).toContain('Keep the **existing** workflow.')
  } finally {
    await React.act(async () => setup.dispose())
    await getSharedTreeSitterClient()?.destroy()
    resetTreeSitterClientStateForTests()
  }
})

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
      expect(roster).toContain('› Worker #er-one')
      expect(roster).toContain('New turn worker output')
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
      expect(focused).toContain('First worker output')
      expect(focused).toContain('› Worker #er-two')
      expect(focused).toContain('S Steer')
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
      await key('down') // The selected nudge was filtered out; reselect explicitly.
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
    state: 'failed' as const, args: '{}', result: `${line}\nSecond captured result line`, omitted: true }]
  const older = { id: 'prior', ordinal: 1, running: false, omittedActors: false,
    actors: [{ ...root, task: 'Older root task' }, parent,
      { ...actor, truncated: true, toolsOmitted: true, tools: evidence('Older worker result') }] }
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
    await setup.renderOnce()
    const page = await press('pagedown')
    expect(page).toMatch(/› Parent lead #xtra-\d/)
    expect(page).toContain('Disconnected')
    expect(await press('right')).toContain('Older root task')
    await press('down')
    await press('down')
    expect(await press('p')).toContain('Parent lead')
    await press('down')
    const collapsed = await press('return')
    expect(collapsed).toContain('Some output was not captured. Some tool calls were not captured.')
    expect(collapsed).toContain('▸ Read files · Failed')
    expect(collapsed).toContain('Older worker result')
    expect(collapsed).not.toContain('Second captured result line')
    const lines = collapsed.split('\n')
    const callLine = lines.findIndex((line) => line.includes('▸ Read files'))
    await React.act(async () => setup.mockMouse.click(lines[callLine]!.indexOf('▸ Read files'), callLine))
    await setup.renderOnce()
    const expanded = setup.captureCharFrame()
    expect(expanded).toContain('Second captured result line')
    expect(expanded).toContain('Some call details were withheld or limited.')
    expect(expanded).not.toContain('Current worker result')
    await press('escape')
    await press('escape')
    await React.act(async () => toggle())
    expect(await press('i')).toContain('Turn 1 · Nested worker')
    expect(await press('b')).toContain('read files')
    const call = await press('return')
    expect(call).toContain('Turn 1 · Nested worker #child · Last seen')
    expect(call).toContain('identical-call')
    expect(call).toContain('Older worker result')
    expect(call).not.toContain('Current worker result')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('uses the current actor for rapid Enter and holds the exact reader and guidance through suspension', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const rows = projectAgentActivity({ ...message, blocks: [
    worker('worker-one', 'First worker output\nSecond line of evidence'),
    worker('worker-two', 'Second worker output'),
  ] }, true)
  let suspend!: (value: boolean) => void
  const sends: unknown[][] = []
  const routes: string[] = []
  const activeKeys: string[] = []
  function ActiveKeys() {
    useKeyboard((key) => {
      if (!key.defaultPrevented && ['up', 'escape', 'return'].includes(key.name)) activeKeys.push(key.name)
    })
    return <text>Active approval</text>
  }
  function Harness() {
    const [suspended, setSuspended] = useState(false)
    const [drafts, setDrafts] = useState<ActivityDrafts>({})
    suspend = setSuspended
    return <><AgentActivityScreen rows={rows} suspended={suspended}
      drafts={drafts} setDrafts={setDrafts} canSteer={() => true}
      onClose={() => routes.push('close')} onOpenCoordination={() => routes.push('coordination')}
      onOpenManagedWorkers={() => routes.push('managed')}
      onSteer={(...target) => {
        sends.push(target)
        return { status: 'queued', id: 'test-receipt', settled: Promise.resolve('applied') }
      }} />{suspended && <ActiveKeys />}</>
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  const frame = async () => {
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  const escape = () => React.act(async () => { setup.mockInput.pressEscape(); await Bun.sleep(70) })
  try {
    await React.act(async () => {
      setup.mockInput.pressArrow('down')
      setup.mockInput.pressEnter()
    })
    expect(await frame()).toContain('First worker output')
    expect(await frame()).toContain('Activity · newest first')
    await React.act(async () => setup.mockInput.pressKey('i'))
    expect(await frame()).toContain('Line 1/2')
    expect(await frame()).toContain('Live at open')
    await React.act(async () => setup.mockInput.pressArrow('down'))
    expect(await frame()).toContain('Line 2/2')
    await React.act(async () => suspend(true))
    await React.act(async () => setup.mockInput.pressArrow('up'))
    await escape()
    await React.act(async () => suspend(false))
    expect(await frame()).toContain('Line 2/2')
    await React.act(async () => setup.mockInput.pressKey('/'))
    await React.act(async () => setup.mockInput.typeText('evid'))
    await React.act(async () => suspend(true))
    await React.act(async () => setup.mockInput.typeText('approval text'))
    await React.act(async () => suspend(false))
    expect(await frame()).toContain('evid▍')
    await React.act(async () => setup.mockInput.typeText('ence'))
    expect(await frame()).toContain('evidence▍')
    await escape() // search → reader
    await escape() // reader → activity
    await React.act(async () => setup.mockInput.pressKey('s'))
    expect(await frame()).toContain('Guidance → Worker #er-one')
    expect(await frame()).toContain('Turn')
    await React.act(async () => setup.mockInput.typeText('Guide the selected actor'))
    await React.act(async () => suspend(true))
    await React.act(async () => {
      await setup.mockInput.typeText('approval input')
      setup.mockInput.pressEnter()
      setup.mockInput.pressKey('c')
    })
    await escape()
    expect(sends).toEqual([])
    expect(routes).toEqual([])
    expect(activeKeys).toEqual(['up', 'escape', 'return', 'escape'])
    await React.act(async () => suspend(false))
    expect(await frame()).toContain('Guide the selected actor')
    expect(await frame()).not.toContain('approval input')
    await React.act(async () => setup.mockInput.pressEnter())
    expect(sends).toEqual([[message.id, 'worker-one', 'Guide the selected actor']])
    expect(await frame()).toContain('M This Lead')
    await React.act(async () => setup.mockInput.pressKey('m'))
    await React.act(async () => setup.mockInput.pressKey('c'))
    expect(routes).toEqual(['managed', 'coordination'])
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('distinguishes no snapshot, live empty, and retained empty; counts workers across turns', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const placeholder = projectAgentActivity(undefined, false)
  const rows = [
    ...projectAgentActivity({ ...message, blocks: [worker('worker-one', '')] }, true),
    ...projectAgentActivity({ ...message, id: 'prior-turn',
      blocks: [{ ...worker('worker-one', ''), status: 'complete' }] }, false).map((row) => ({ ...row, status: 'Complete' as const })),
  ]
  const snapshot: CoordinationSnapshot = { id: 'mine', label: 'Own', role: 'orchestrator', revision: 1, peers: [], inbox: [] }
  const props = { rows: placeholder, drafts: {}, setDrafts: () => {}, onClose: () => {}, canSteer: () => false,
    onSteer: () => ({ status: 'rejected', reason: 'unavailable' } as const) }
  const panel = { rows, onClose: () => {}, coordination: { snapshot, canLink: true, control: async () => ({ status: 'ok' } as const) } }
  let change!: (view: React.ReactNode) => void
  function Harness() {
    const [view, setView] = useState<React.ReactNode>(<AgentActivityScreen {...props} activityAvailable={false} />)
    change = setView
    return view
  }
  const setup = await testRender(<Harness />, { width: 66, height: 20 })
  const frame = async (view?: React.ReactNode) => {
    if (view) await React.act(async () => change(view))
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  try {
    expect(await frame()).toContain('No snapshot')
    expect(await frame()).not.toContain('Idle')
    const live = await frame(<AgentActivityScreen {...props} rows={[]} connection={{ status: 'live', lastSeen: 1 }} />)
    expect(live).toContain('Idle')
    const retained = await frame(<AgentActivityScreen {...props} rows={[]} connection={{ status: 'disconnected', lastSeen: 1, retrying: false }} />)
    expect(retained).toContain('Last seen')
    expect(retained).not.toContain('Idle')
    const counted = await frame(<CoordinationPanel {...panel} />)
    expect(counted).toContain('1 running · 1 complete')
    expect(counted).not.toContain('2 complete')
    const missing = await frame(<CoordinationPanel {...panel} rows={placeholder} connection={{ status: 'disconnected', retrying: false }} />)
    expect(missing).toContain('No snapshot')
    expect(missing).not.toContain('Idle')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('a worker scrolls the full assignment before a separate Start confirmation', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const task = { id: 'assignment', lead: 'lead', worker: 'mine', title: 'Short title', status: 'accepted', createdAt: 1, updatedAt: 2 } as const
  const snapshot: CoordinationSnapshot = { id: 'mine', label: 'Worker', role: 'orchestrator', revision: 3, peers: [], inbox: [], tasks: [task] }
  const detail = Promise.withResolvers<CoordinationControlReply>()
  const starts: string[] = []
  const requests: CoordinationControl[] = []
  let suspend!: (value: boolean) => void
  function Harness() {
    const [suspended, setSuspended] = useState(false)
    suspend = setSuspended
    return <CoordinationPanel rows={[]} suspended={suspended} onClose={() => {}} coordination={{
      snapshot, canLink: true,
      startTask: async (about) => { starts.push(about.id); return true },
      control: async (request) => {
        requests.push(request)
        return request.op === 'task' && request.command.action === 'detail'
          ? detail.promise : { status: 'ok', snapshot }
      },
    }} />
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  async function press(key: 'tab' | 'enter' | 's' | 'pagedown') {
    await React.act(async () => {
      if (key === 'tab') setup.mockInput.pressTab()
      else if (key === 'enter') setup.mockInput.pressEnter()
      else if (key === 'pagedown') setup.mockInput.pressKey('\x1b[6~')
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
    await React.act(async () => detail.resolve({
      status: 'ok', task,
      taskPrompt: ['Full instructions visible before confirmation.', ...Array.from({ length: 40 }, (_, i) => `Instruction ${i + 1}`), 'Final instruction at bottom.'].join('\n'),
    }))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('Full instructions visible before confirmation.')
    expect(setup.captureCharFrame()).not.toContain('Final instruction at bottom.')
    for (let i = 0; i < 4; i++) await press('pagedown')
    expect(setup.captureCharFrame()).toContain('Final instruction at bottom.')
    await press('enter')
    expect(starts).toEqual([])
    await press('s')
    expect(setup.captureCharFrame()).toContain('Enter start')
    expect(setup.captureCharFrame()).toContain('Final instruction at bottom.')

    await React.act(async () => suspend(true))
    await press('enter')
    await React.act(async () => suspend(false))
    await press('enter')
    expect(starts).toEqual([])
    expect(setup.captureCharFrame()).toContain('Final instruction at bottom.')
    await press('s')
    await press('enter')
    expect(starts).toEqual([task.id])
  } finally {
    detail.resolve({ status: 'unavailable' })
    await React.act(async () => setup.renderer.destroy())
  }
})
