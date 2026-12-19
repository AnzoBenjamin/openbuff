import { expect, test } from 'bun:test'
import React, { useState } from 'react'

import { CoordinationPanel } from '../coordination-panel'
import { initializeThemeStore } from '../../hooks/use-theme'

import type {
  CoordinationControl,
  CoordinationItem,
  CoordinationSnapshot,
} from '@codebuff/common/types/agent-coordination'
import type { CoordinationTaskView } from '@codebuff/common/types/coordination-tasks'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

const mail = (id: string, text: string, from = 'peer') => ({
  id, kind: 'handoff', from: `session:${from}`, label: from, text,
  read: false, sequence: 1, createdAt: 1,
}) satisfies CoordinationItem

const offer = (id: string) => ({
  id, lead: 'peer', worker: 'own', title: `Assignment ${id}`,
  status: 'offered', createdAt: 1, updatedAt: 1,
}) satisfies CoordinationTaskView

const initial: CoordinationSnapshot = {
  id: 'own', label: 'Own session', role: 'orchestrator', revision: 1,
  peers: [
    { id: 'peer', label: 'Messenger', role: 'lead', grants: ['message', 'steer'] },
    { id: 'other', label: 'Another sender', role: 'lead', grants: ['message'] },
  ],
  inbox: [],
}

async function mount(initialSnapshot: CoordinationSnapshot, initialPeerId?: string) {
  const { testRender } = await import('@opentui/react/test-utils')
  const requests: CoordinationControl[] = []
  let current = initialSnapshot
  let change!: (snapshot: CoordinationSnapshot) => void
  let suspend!: (suspended: boolean) => void
  function Harness() {
    const [snapshot, setSnapshot] = useState(current)
    const [suspended, setSuspended] = useState(false)
    change = setSnapshot
    suspend = setSuspended
    return <CoordinationPanel rows={[]} onClose={() => {}} initialPeerId={initialPeerId}
      suspended={suspended} coordination={{ snapshot, canLink: true, control: async (request) => {
        requests.push(request)
        if (request.op === 'read') {
          current = { ...current, revision: current.revision + 1,
            inbox: current.inbox.map((item) => request.ids.includes(item.id) ? { ...item, read: true } : item) }
        }
        if (request.op === 'task' && (request.command.action === 'accept' || request.command.action === 'cancel')) {
          const { id, action } = request.command
          current = { ...current, revision: current.revision + 1,
            tasks: current.tasks?.map((task) => task.id === id ? { ...task, status: action === 'accept' ? 'accepted' : 'cancelled' } : task) }
        }
        return { status: request.op === 'steer' ? 'applied' : 'ok', snapshot: current }
      } }} />
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  const frame = async () => {
    await React.act(async () => setup.renderOnce())
    return setup.captureCharFrame()
  }
  const keys = async (...keys: string[]) => {
    await React.act(async () => {
      for (const key of keys) {
        if (key === 'enter') setup.mockInput.pressEnter()
        else if (key === 'tab') setup.mockInput.pressTab()
        else if (key === 'escape') { setup.mockInput.pressEscape(); await Bun.sleep(70) }
        else if (key === 'up' || key === 'down') setup.mockInput.pressArrow(key)
        else setup.mockInput.pressKey(key)
      }
    })
    return frame()
  }
  const click = async (label: string, thenEnter = false) => {
    const rows = (await frame()).split('\n')
    const y = rows.findIndex((row) => row.includes(label))
    expect(y).toBeGreaterThanOrEqual(0)
    await React.act(async () => {
      await setup.mockMouse.click(rows[y]!.indexOf(label) + 1, y)
      if (thenEnter) setup.mockInput.pressEnter()
    })
    return frame()
  }
  return {
    requests, frame, keys, click,
    update: async (patch: Partial<CoordinationSnapshot>) => {
      current = { ...current, revision: current.revision + 1, ...patch }
      await React.act(async () => change(current))
      return frame()
    },
    suspend: (value: boolean) => React.act(async () => suspend(value)),
    type: (text: string) => React.act(async () => setup.mockInput.typeText(text)),
    destroy: () => React.act(async () => setup.renderer.destroy()),
  }
}

renderTest('Inbox batched Down/Enter and mouse/Enter open and mark read by ID', async () => {
  const first = mail('first', 'First handoff')
  const second = mail('second', 'Second handoff')
  const view = await mount({ ...initial, inbox: [first, second] })
  try {
    await view.keys('tab')
    const secondDetail = await view.keys('down', 'enter')
    expect(secondDetail).toContain('Second handoff')
    expect(secondDetail).not.toContain('First handoff')
    expect(view.requests).toEqual([{ op: 'read', ids: ['second'] }])
    await view.keys('escape')
    expect(await view.click('First handoff', true)).not.toContain('Second handoff')
    expect(view.requests.at(-1)).toEqual({ op: 'read', ids: ['first'] })
    await view.keys('escape')

    await view.update({ inbox: [second, mail('third', 'Third handoff')] })
    expect(await view.keys('enter', 'r')).toContain('Selected item is unavailable')
    expect(view.requests).toHaveLength(2)
    expect(await view.keys('down', 'enter')).toContain('Second handoff')
    expect(view.requests.at(-1)).toEqual({ op: 'read', ids: ['second'] })
  } finally {
    await view.destroy()
  }
})

renderTest('Tasks batched Down/Accept cannot accept a neighbor after removal or reordering', async () => {
  const first = offer('first')
  const second = offer('second')
  const view = await mount({ ...initial, tasks: [first, second] })
  try {
    await view.keys('tab', 'tab')
    await view.keys('down', 'a')
    const accept = (id: string): CoordinationControl => ({ op: 'task', command: { action: 'accept', id } })
    expect(view.requests).toEqual([accept('second')])
    await view.update({ tasks: [offer('third'), first] })
    expect(await view.keys('a', 'enter', 'x', 'r')).toContain('Selected task is unavailable')
    expect(view.requests).toEqual([accept('second')])
    await view.click('Assignment first')
    await view.update({ tasks: [second, first] })
    await view.keys('a')
    expect(view.requests).toEqual([accept('second'), accept('first')])
  } finally {
    await view.destroy()
  }
})

renderTest('revalidates cancellation after review and never dispatches to the remaining task', async () => {
  const view = await mount({ ...initial, tasks: [offer('first'), offer('second')] })
  try {
    await view.keys('tab', 'tab')
    expect(await view.keys('down', 'x', 'enter')).toContain('Cancel · offered · Assignment second')
    expect(view.requests).toEqual([]) // Confirmation has not been shown yet.
    await view.update({ tasks: [offer('first')] })
    expect(await view.keys('enter')).toContain('Task is unavailable')
    expect(view.requests).toEqual([])
    await view.keys('escape', 'down', 'x')
    await view.keys('enter')
    expect(view.requests).toEqual([{ op: 'task', command: { action: 'cancel', id: 'first' } }])
  } finally {
    await view.destroy()
  }
})

renderTest('Inbox stays scoped when a peer disappears until All senders is chosen', async () => {
  const ownMail = mail('scoped', 'Scoped handoff')
  const otherMail = mail('other-mail', 'Other sender handoff', 'other')
  const view = await mount({ ...initial, inbox: [ownMail, otherMail] }, 'peer')
  try {
    expect(await view.keys('tab')).toContain('Scoped handoff')
    expect(await view.update({ peers: [initial.peers[1]!] })).not.toContain('Other sender handoff')
    const unavailable = await view.keys('enter', 'r')
    expect(unavailable).not.toContain('Scoped handoff')
    expect(unavailable).toContain('All senders')
    expect(view.requests).toEqual([])
    expect(await view.click('All senders')).toContain('Other sender handoff')
    await view.keys('enter')
    expect(view.requests).toEqual([{ op: 'read', ids: ['other-mail'] }])
  } finally {
    await view.destroy()
  }
})

renderTest('suspension blocks linked guide input, preserves exact non-secret draft, and forgets invite text', async () => {
  const view = await mount(initial, 'peer')
  try {
    const steer = await view.keys('s')
    expect(steer).toContain('Operator steer → Messenger')
    expect(steer).toContain('current live run')
    await view.type('Keep this linked guidance')
    await view.suspend(true)
    await view.type('This belongs to the approval')
    await view.keys('enter', 'escape')
    expect(view.requests).toEqual([])
    await view.suspend(false)
    const resumed = await view.frame()
    expect(resumed).toContain('Keep this linked guidance')
    expect(resumed).not.toContain('This belongs to the approval')
    await view.update({ peers: [{ ...initial.peers[0]!, grants: ['message'] }, initial.peers[1]!] })
    expect(await view.keys('enter')).toContain('no longer grants this action')
    expect(view.requests).toEqual([])
    await view.update({ peers: initial.peers })
    expect(await view.keys('enter')).toContain('Steering applied.')
    expect(view.requests).toEqual([{ op: 'steer', peer: 'peer', text: 'Keep this linked guidance' }])

    await view.keys('k')
    await view.type('secret-invite-for-test')
    await view.suspend(true)
    await view.suspend(false)
    expect(await view.frame()).not.toContain('secret-invite-for-test')
    await view.keys('enter')
    expect(view.requests).toHaveLength(1)
  } finally {
    await view.destroy()
  }
})
