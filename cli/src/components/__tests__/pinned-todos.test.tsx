import { expect, test } from 'bun:test'
import React from 'react'

import { PinnedTodos } from '../pinned-todos'
import { initializeThemeStore } from '../../hooks/use-theme'
import { getActiveTodoList } from '../../utils/active-todos'
import { measureWidth } from '../../utils/text-layout'

import type {
  ChatMessage,
  ContentBlock,
  ToolContentBlock,
} from '../../types/chat'
import type { ScrollBoxRenderable } from '@opentui/core'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const list = {
  totalCount: 5,
  completedCount: 1,
  pendingTasks: [
    'Keep todos in view',
    'Check the prompt',
    'Verify scrolling',
    'Run the tests',
  ],
}

const task = (name: string, completed = false) => ({ task: name, completed })
const message = (id: string, ...blocks: ContentBlock[]): ChatMessage => ({
  id,
  variant: 'ai',
  content: '',
  timestamp: '',
  blocks,
})
const result = (
  value: object,
  overrides?: Partial<ToolContentBlock>,
): ToolContentBlock => ({
  type: 'tool',
  toolCallId: 'write-todos',
  toolName: 'write_todos',
  lifecycle: 'succeeded',
  input: { todos: [task('Unconfirmed input')] },
  outputRaw: [{ type: 'json', value }],
  ...overrides,
})

test('uses the newest successful main-agent result, not a subagent list', () => {
  const first = result({ currentTodos: [task('Old task')] })
  const updated = result({
    currentTodos: [task('Done', true), task('Next task')],
  })
  const nested = result({ currentTodos: [task('Child task')] })
  const messages = [
    message('first', first),
    message('second', updated, {
      type: 'agent',
      agentId: 'child',
      agentName: 'Child',
      agentType: 'researcher',
      content: '',
      status: 'complete',
      blocks: [nested],
    }),
  ]
  expect(getActiveTodoList(messages)).toEqual({
    totalCount: 2,
    completedCount: 1,
    pendingTasks: ['Next task'],
  })
})

test('unconfirmed updates leave the last known list; an explicit empty result clears it', () => {
  const prior = message(
    'prior',
    result({ currentTodos: [task('Still active')] }),
  )
  const empty = { currentTodos: [] }
  const messages = [
    prior,
    message(
      'other',
      result(empty, { lifecycle: 'running' }),
      result(empty, { lifecycle: 'cancelled' }),
      result(empty, { lifecycle: 'failed' }),
      result(empty, { lifecycle: undefined }),
      result({ ...empty, errorMessage: 'Not saved' }),
      result({ currentTodos: [null] }),
      result({}),
    ),
  ]
  expect(getActiveTodoList(messages)).toEqual({
    totalCount: 1,
    completedCount: 0,
    pendingTasks: ['Still active'],
  })
  expect(
    getActiveTodoList([...messages, message('clear', result(empty))]),
  ).toBeNull()
  expect(getActiveTodoList([])).toBeNull()
})

test('uses the confirmed summary when the result contains only the first 20 tasks', () => {
  const currentTodos = Array.from({ length: 20 }, (_, i) =>
    task(`Done ${i}`, true),
  )
  const next = task('First pending task past the cap')
  expect(
    getActiveTodoList([
      message(
        'long',
        result({
          currentTodos,
          todoSummary: {
            totalCount: 21,
            completedCount: 20,
            remainingCount: 1,
            remainingTodos: [next],
          },
        }),
      ),
    ]),
  ).toEqual({ totalCount: 21, completedCount: 20, pendingTasks: [next.task] })
})

async function renderChatFooter(
  props: React.ComponentProps<typeof PinnedTodos>,
  height: number,
) {
  initializeThemeStore()
  const { testRender } = await import('@opentui/react/test-utils')
  const scrollbox = React.createRef<ScrollBoxRenderable>()
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => {
    setup = await testRender(
      <box flexDirection="column" height="100%">
        <scrollbox
          ref={scrollbox}
          scrollX={false}
          scrollbarOptions={{ visible: false }}
          flexGrow={1}
          minHeight={0}
        >
          {Array.from({ length: 50 }, (_, index) => (
            <text height={1} flexShrink={0} key={index}>
              {`History row ${index}`}
            </text>
          ))}
        </scrollbox>
        <PinnedTodos {...props} />
        <text height={1} flexShrink={0}>
          Draft stays here
        </text>
      </box>,
      { width: props.width, height },
    )
  })
  return {
    async capture(scrollTop: number) {
      await React.act(async () => {
        scrollbox.current!.scrollTop = scrollTop
        await setup.renderOnce()
      })
      return setup
        .captureCharFrame()
        .split('\n')
        .slice(0, height)
        .map((row) => row.trimEnd())
    },
    dispose: () => React.act(async () => setup.renderer.destroy()),
  }
}

renderTest(
  'the bounded checklist stays next to the prompt when scrolling',
  async () => {
    const view = await renderChatFooter({ list, width: 80, compact: false }, 25)
    try {
      const before = await view.capture(0)
      const after = await view.capture(15)
      expect(before[0]).toBe('History row 0')
      expect(after[0]).toBe('History row 15')
      expect(after.slice(-5)).toEqual(before.slice(-5))
      expect(after.slice(-5).map((row) => row.trim())).toEqual([
        'TODOs · 1/5 done · +1 more',
        '☐ Keep todos in view',
        '☐ Check the prompt',
        '☐ Verify scrolling',
        'Draft stays here',
      ])
    } finally {
      await view.dispose()
    }
  },
)

renderTest(
  'a short terminal shows progress and a single safe next-task preview',
  async () => {
    const width = 42
    const view = await renderChatFooter(
      {
        list: {
          ...list,
          pendingTasks: [
            `\x1b[31mNext\x1b[0m\n${'界'.repeat(30)}`,
            ...list.pendingTasks.slice(1),
          ],
        },
        width,
        compact: true,
      },
      12,
    )
    try {
      const frame = await view.capture(0)
      const [progress, draft] = frame.slice(-2)
      expect(
        frame.filter((row) => !row.startsWith('History row ')),
      ).toHaveLength(2)
      expect(progress.trim()).toMatch(/^TODOs · 1\/5 done · Next: Next 界+…$/u)
      expect(measureWidth(progress)).toBeLessThanOrEqual(width - 1)
      expect(draft).toBe('Draft stays here')
    } finally {
      await view.dispose()
    }
  },
)

renderTest(
  'completed lists take one row and empty lists leave no panel',
  async () => {
    for (const [active, expected] of [
      [{ ...list, completedCount: 5, pendingTasks: [] }, ['TODOs · 5/5 done']],
      [null, []],
    ] as const) {
      const view = await renderChatFooter(
        { list: active, width: 80, compact: false },
        25,
      )
      try {
        const frame = await view.capture(0)
        expect(
          frame
            .filter((row) => !row.startsWith('History row '))
            .map((row) => row.trim()),
        ).toEqual([...expected, 'Draft stays here'])
      } finally {
        await view.dispose()
      }
    }
  },
)
