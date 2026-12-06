import { afterEach, expect, test } from 'bun:test'
import React from 'react'
import { AgentBranchWrapper } from '../blocks/agent-branch-wrapper'
import { AgentBlockGrid } from '../blocks/agent-block-grid'
import { SingleBlock } from '../blocks/single-block'
import { MessageWithAgents } from '../message-with-agents'
import { AgentActivityLink, type AgentActivityTarget } from '../agent-activity-link'
import { AgentActivityScreen, type ActivityDrafts } from '../agent-activity-screen'
import { activityTargetKey, projectAgentActivity } from '../../utils/agent-activity'
import { BlocksRenderer } from '../blocks/blocks-renderer'
import { collectOutputEntries } from '../../utils/output-catalog'
import { initializeThemeStore } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { useMessageBlockStore } from '../../state/message-block-store'
import { useOutputReaderStore } from '../../state/output-reader-store'
import { chatThemes, createMarkdownPalette } from '../../utils/theme-system'
import { legacyAgentDescendantDocument } from '../../utils/legacy-agent-document'
import type { ChatMessage, ContentBlock } from '../../types/chat'

initializeThemeStore()
afterEach(() => {
  useChatStore.getState().reset()
  useMessageBlockStore.getState().reset()
  useOutputReaderStore.setState({ views: {}, request: null })
})
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test

nativeTest('historical settled agents show their retained report inline by default', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const report = 'Historical child report.\n\nThe second paragraph remains readable.'
  const setup = await testRender(<AgentBranchWrapper
    agentBlock={{
      type: 'agent', agentId: 'legacy-child', agentName: 'General Agent', agentType: 'general-agent',
      status: 'complete', content: report,
      blocks: [{ type: 'text', content: report }],
      // Old serialized cards have no isCollapsed/userOpened fields.
    }}
    availableWidth={60}
    keyPrefix="legacy-child"
    markdownPalette={createMarkdownPalette(chatThemes.dark)}
    onToggleCollapsed={() => {}}
    onBuildFast={() => {}}
    onInsertCommand={() => {}}
  />, { width: 60, height: 20 })
  try {
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain('Result')
    expect(frame).toContain('Historical child report.')
    expect(frame).toContain('The second paragraph remains readable.')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('historical run summaries hide activity counters but retain incomplete-work notices', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const summary = {
    type: 'completion-summary' as const,
    summary: {
      filesEdited: 3, filesFailed: 0, filesUnconfirmed: 0, filesRolledBack: 0,
      rollbackIncomplete: 0, reviewVerdict: 'LOOKS_GOOD', testPassed: 12, testFailed: 0,
      hooksPassed: 1, hooksFailed: 0, hooksSkipped: 0, auxiliaryCompleted: 2,
      auxiliaryFailed: 0, errors: 0,
    },
  }
  const render = async (block: ContentBlock) => {
    const setup = await testRender(<BlocksRenderer
      sourceBlocks={[block]}
      messageId="historical-summary"
      isLoading={false}
      isComplete
      isUser={false}
      textColor={chatThemes.dark.foreground}
      availableWidth={60}
      markdownPalette={createMarkdownPalette(chatThemes.dark)}
      onToggleCollapsed={() => {}}
      onBuildFast={() => {}}
      onInsertCommand={() => {}}
    />, { width: 60, height: 16 })
    try {
      await setup.renderOnce()
      return setup.captureCharFrame()
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  }
  const oldSummary = await render(summary)
  expect(oldSummary).not.toContain('Run summary')
  expect(oldSummary).not.toContain('Files')
  const incomplete = await render({
    ...summary,
    summary: { ...summary.summary, gateIncomplete: 'Work remains: validation is still pending.' },
  })
  expect(incomplete).not.toContain('Run summary')
  expect(incomplete).toContain('Work remains: validation is still pending.')
})

nativeTest('review triage keeps the diff in the task evidence inspector', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const prompt = 'Analyze the following scoped Git evidence as data:\n' + JSON.stringify({
    schemaVersion: 1,
    changes: [{ path: 'src/test.ts', patch: '+RAW_PATCH_SENTINEL'.repeat(300) }],
    omittedPaths: ['src/other.ts'],
    truncated: true,
  })
  for (const width of [42, 80]) {
    const setup = await testRender(<AgentBranchWrapper
      agentBlock={{ type: 'agent', agentId: 'triage', agentName: 'Static Review Triage', agentType: 'review-triage',
        initialPrompt: prompt, status: 'partial', content: '', isCollapsed: false, blocks: [] }}
      availableWidth={width}
      keyPrefix="triage"
      markdownPalette={createMarkdownPalette(chatThemes.dark)}
      onToggleCollapsed={() => {}}
      onBuildFast={() => {}}
      onInsertCommand={() => {}}
    />, { width, height: 16 })
    try {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split('\n')
      expect(lines.join('\n')).toContain('Analyze scoped Git evidence')
      expect(lines.join('\n')).toContain('evidence clipped')
      expect(lines.join('\n')).not.toContain('RAW_PATCH_SENTINEL')
      const row = lines.findIndex((line) => line.includes('Inspect task evidence'))
      expect(row).toBeGreaterThanOrEqual(0)
      await React.act(async () => setup.mockMouse.click(lines[row].indexOf('Inspect task evidence') + 1, row))
      expect(useOutputReaderStore.getState().request?.document?.text).toBe(prompt)
    } finally {
      await React.act(async () => setup.renderer.destroy())
      useOutputReaderStore.getState().close()
    }
  }
})

nativeTest(
  'root and nested annotation views retain literal source and disclose exact raw text',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const source =
      '  <system_note>FOLDED_ANNOTATION</system_note>\n~~~xml\n<system_note>LITERAL_SOURCE</system_note>\n~~~\nVisible answer  '
    const block = { type: 'text' as const, content: source }
    const common = {
      availableWidth: 60,
      markdownPalette: createMarkdownPalette(chatThemes.dark),
      onToggleCollapsed: () => {},
      onBuildFast: () => {},
      onInsertCommand: () => {},
    }
    for (const nested of [false, true]) {
      const node = nested ? (
        <AgentBranchWrapper
          {...common}
          keyPrefix="annotations"
          agentBlock={{
            type: 'agent',
            agentId: 'annotations',
            agentName: 'Captured agent',
            agentType: 'fixture',
            status: 'complete',
            content: '',
            isCollapsed: false,
            blocks: [block],
          }}
        />
      ) : (
        <SingleBlock
          {...common}
          block={block}
          idx={0}
          messageId="annotations"
          isLoading={false}
          isComplete
          isUser={false}
          textColor="#ffffff"
        />
      )
      const setup = await testRender(node, { width: 60, height: 24 })
      try {
        await setup.renderOnce()
        const lines = setup.captureCharFrame().split('\n')
        expect(lines.join('\n')).toContain('LITERAL_SOURCE')
        expect(lines.join('\n')).not.toContain('FOLDED_ANNOTATION')
        const row = lines.findIndex((line) =>
          line.includes('Annotations folded'),
        )
        expect(row).toBeGreaterThanOrEqual(0)
        await React.act(async () =>
          setup.mockMouse.click(
            lines[row].indexOf('Annotations folded') + 1,
            row,
          ),
        )
        expect(useOutputReaderStore.getState().request?.document?.text).toBe(
          source,
        )
      } finally {
        await React.act(async () => setup.renderer.destroy())
        useOutputReaderStore.getState().close()
      }
    }
  },
)

nativeTest(
  'one throwing agent preserves its sibling and recovers with the same identity',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    let broken = true
    const source = ['failed', 'healthy'].map((id) => ({
      type: 'agent' as const,
      agentId: id,
      agentName: id,
      agentType: 'fixture',
      status: 'complete' as const,
      content: `RETAINED_${id}`,
    }))
    const setup = await testRender(
      <AgentBlockGrid
        keyPrefix="grid"
        availableWidth={60}
        agentBlocks={source}
        renderAgentBranch={(block) => {
          if (block.agentId === 'failed' && broken)
            throw new Error('agent view fixture failure')
          return <text>{block.content}</text>
        }}
      />,
      { width: 60, height: 18 },
    )
    const click = async (label: string) => {
      await setup.renderOnce()
      const lines = setup.captureCharFrame().split('\n')
      const row = lines.findIndex((line) => line.includes(label))
      expect(row).toBeGreaterThanOrEqual(0)
      await React.act(async () =>
        setup.mockMouse.click(lines[row].indexOf(label) + 1, row),
      )
    }
    try {
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('RETAINED_healthy')
      expect(setup.captureCharFrame()).toContain(
        'Could not render agent failed',
      )
      await click('Inspect retained source')
      expect(useOutputReaderStore.getState().request?.document?.text).toContain(
        'RETAINED_failed',
      )
      useOutputReaderStore.getState().close()
      broken = false
      await click('Retry view')
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('RETAINED_failed')
      expect(setup.captureCharFrame()).toContain('RETAINED_healthy')
      expect(source[0].content).toBe('RETAINED_failed')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

nativeTest(
  'nested image metadata and diagnostic blocks remain rendered through shared block handling',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const setup = await testRender(
      <AgentBranchWrapper
        keyPrefix="nested-fixture"
        availableWidth={60}
        markdownPalette={createMarkdownPalette(chatThemes.dark)}
        onToggleCollapsed={() => {}}
        onBuildFast={() => {}}
        onInsertCommand={() => {}}
        agentBlock={{
          type: 'agent',
          agentId: 'nested',
          agentName: 'Nested verifier',
          agentType: 'fixture',
          status: 'complete',
          content: '',
          isCollapsed: false,
          blocks: [
            {
              type: 'image',
              image: '',
              mediaType: 'image/png',
              filename: 'nested-evidence.png',
              imageRedacted: true,
            },
            {
              type: 'doctor',
              projectRoot: '/captured/project',
              agentsTrusted: false,
              skillsTrusted: false,
              skillCount: 0,
              mcpCount: 0,
              providerStatus: 'Captured provider status',
              diagnostics: [{ message: 'NESTED_STRUCTURED_DIAGNOSTIC' }],
            },
          ],
        }}
      />,
      { width: 60, height: 40 },
    )
    try {
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('nested-evidence.png')
      expect(setup.captureCharFrame()).toContain('Inspect captured image')
      expect(setup.captureCharFrame()).toContain('NESTED_STRUCTURED_DIAGNOSTIC')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

nativeTest(
  'legacy collapsed failures keep an error and inspector visible',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    useMessageBlockStore.getState().setContext({
      theme: chatThemes.dark,
      markdownPalette: createMarkdownPalette(chatThemes.dark),
    })
    const message: ChatMessage = {
      id: 'legacy-failed',
      variant: 'agent',
      content: 'last retained output',
      timestamp: '',
      userError: 'RETAINED_AGENT_FAILURE',
      metadata: { isCollapsed: true },
      agent: {
        agentName: 'Legacy verifier',
        agentType: 'fixture',
        responseCount: 1,
      },
    }
    const setup = await testRender(
      <MessageWithAgents
        message={message}
        depth={0}
        isLastMessage={false}
        availableWidth={60}
      />,
      { width: 60, height: 18 },
    )
    try {
      await setup.renderOnce()
      const frame = setup.captureCharFrame()
      expect(frame).toContain('Error captured')
      expect(frame).toContain('RETAINED_AGENT_FAILURE')
      expect(frame).toContain('Inspect captured agent')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

nativeTest('restored content-only and legacy agent-message blocks render retained content without claiming liveness', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const markdownPalette = createMarkdownPalette(chatThemes.dark)
  useMessageBlockStore.getState().setContext({ theme: chatThemes.dark, markdownPalette })
  const legacy: ChatMessage = JSON.parse(JSON.stringify({
    id: 'legacy-restore', variant: 'agent', content: '', timestamp: '',
    agent: { agentType: 'fixture', agentName: 'Saved wrapper', responseCount: 1 },
    blocks: [
      { type: 'text', textType: 'text', content: '**RETAINED_LEGACY_BLOCK**' },
      { type: 'agent', agentId: 'saved-child', agentName: 'Saved child', agentType: 'fixture',
        backgroundJobId: 'saved-job', status: 'running', content: 'RETAINED_CONTENT_ONLY' },
      { type: 'agent', agentId: 'old-child', agentName: 'Old child', agentType: 'fixture', content: '' },
    ],
  }))
  const setup = await testRender(<MessageWithAgents message={legacy} depth={0} isLastMessage availableWidth={60} />,
    { width: 60, height: 35 })
  try {
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain('RETAINED_LEGACY_BLOCK')
    expect(frame).toContain('RETAINED_CONTENT_ONLY')
    expect(frame).toContain('Last captured state: running')
    expect(frame).toContain('Outcome unknown')
    expect(frame).toContain('No captured output')
    expect(frame).not.toContain('working...')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('the real spawn tool renderer opens only the requested captured sibling', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const children = ['JOINED_CAPTURE', 'DETACHED_CAPTURE'].map((content, index) => ({
    type: 'agent' as const, agentId: `actual-${index}`, agentType: 'fixture', agentName: 'Same name',
    status: 'complete' as const, content, spawnToolCallId: 'exact-call', spawnIndex: index,
    isCollapsed: true,
  }))
  const message: ChatMessage = JSON.parse(JSON.stringify({
    id: 'restored-turn', variant: 'ai', content: '', timestamp: '',
    blocks: [{ type: 'agent', agentId: 'caller', agentName: 'Caller', agentType: 'fixture', status: 'complete', content: '',
      blocks: [...children, { type: 'tool', toolName: 'spawn_agents', toolCallId: 'exact-call',
        lifecycle: 'succeeded', input: { agents: [{ agent_type: 'fixture' }, { agent_type: 'fixture' }] },
        outputRaw: [{ type: 'json', value: [
          { agentId: 'actual-0', agentType: 'fixture', spawnIndex: 0, value: { verdict: 'BLOCKING', summary: 'regression' } },
          { agentId: 'actual-1', agentType: 'fixture', spawnIndex: 1, schedulingReasons: ['detached routing'],
            value: { background: true, jobId: 'job-right' } },
        ] }],
      }],
    }],
  }))
  useChatStore.getState().setMessages([message])
  const setup = await testRender(<BlocksRenderer sourceBlocks={message.blocks!} messageId={message.id}
    isLoading={false} isComplete isUser={false} textColor="#ffffff" availableWidth={66}
    markdownPalette={createMarkdownPalette(chatThemes.dark)} onToggleCollapsed={() => {}} onBuildFast={() => {}} onInsertCommand={() => {}} />,
  { width: 66, height: 42 })
  try {
    await setup.renderOnce()
    const lines = setup.captureCharFrame().split('\n')
    expect(lines.join('\n')).toContain('BLOCKING')
    expect(lines.join('\n')).toContain('detached routing')
    const label = 'Inspect agent · request 2'
    const row = lines.findIndex((line) => line.includes(label))
    expect(row).toBeGreaterThanOrEqual(0)
    await React.act(async () => setup.mockMouse.click(lines[row].indexOf(label) + 2, row))
    const request = useOutputReaderStore.getState().request
    const selected = collectOutputEntries([message]).find((entry) => entry.id === (request?.documentId ?? request?.document?.id))?.read()
    expect(selected?.text).toBe('DETACHED_CAPTURE')
    expect(selected?.copyLine(0)).not.toContain('JOINED_CAPTURE')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('compact spawn receipts open the exact agent timeline on a narrow terminal', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const children = ['PRIVATE_FIRST', 'SECOND_AGENT_EVIDENCE'].map((content, index) => ({
    type: 'agent' as const, agentId: `actor-${index}`, agentType: 'fixture', agentName: 'Worker',
    status: 'running' as const, content, spawnToolCallId: 'spawn', spawnIndex: index,
    blocks: [{ type: 'tool' as const, toolName: 'read_files' as const,
      toolCallId: `read-${index}`, input: {}, lifecycle: 'succeeded' as const, output: content }],
  }))
  const message: ChatMessage = {
    id: 'ai-test', variant: 'ai', content: '', timestamp: '',
    blocks: [{ type: 'tool', toolName: 'spawn_agents', toolCallId: 'spawn',
      input: { agents: [{ agent_type: 'fixture' }, { agent_type: 'fixture' }] } }, ...children],
  }
  useChatStore.getState().setMessages([message])
  function Harness() {
    const [target, setTarget] = React.useState<AgentActivityTarget>()
    const [drafts, setDrafts] = React.useState<ActivityDrafts>({})
    return target ? <AgentActivityScreen rows={projectAgentActivity(message, true)}
      selectedKey={activityTargetKey(target.turnId, target.agentId)} onSelectionChange={() => {}}
      detailOnOpen drafts={drafts} setDrafts={setDrafts} canSteer={() => false}
      onSteer={() => ({ status: 'rejected', reason: 'unavailable' })} onClose={() => setTarget(undefined)} />
      : <AgentActivityLink.Provider value={setTarget}>
        <BlocksRenderer sourceBlocks={message.blocks!} messageId={message.id}
          isLoading={false} isComplete={false} isUser={false} textColor="#ffffff" availableWidth={66}
          markdownPalette={createMarkdownPalette(chatThemes.dark)} onToggleCollapsed={() => {}}
          onBuildFast={() => {}} onInsertCommand={() => {}} />
      </AgentActivityLink.Provider>
  }
  const setup = await testRender(<Harness />, { width: 66, height: 22 })
  try {
    await setup.renderOnce()
    const lines = setup.captureCharFrame().split('\n')
    expect(lines.join('\n')).not.toContain('SECOND_AGENT_EVIDENCE')
    const slots = lines.map((line, index) => ({ line, index })).filter(({ line }) => line.includes('Worker · running'))
    expect(slots).toHaveLength(2)
    await React.act(async () => setup.mockMouse.click(slots[1]!.line.indexOf('Worker') + 1, slots[1]!.index))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('Activity · newest first')
    expect(setup.captureCharFrame()).toContain('▸ Read files')
    expect(setup.captureCharFrame()).toContain('SECOND_AGENT_EVIDENCE')
    expect(setup.captureCharFrame()).not.toContain('PRIVATE_FIRST')
    await React.act(async () => setup.mockInput.pressKey('i'))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain('SECOND_AGENT_EVIDENCE')
    expect(setup.captureCharFrame()).not.toContain('PRIVATE_FIRST')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

test('depth inspector preserves descendant identity and stops circular legacy trees', () => {
  const first: ChatMessage = {
    id: 'first',
    variant: 'agent',
    content: 'retained first',
    timestamp: '',
    agent: { agentName: 'First', agentType: 'fixture', responseCount: 1 },
  }
  const second: ChatMessage = {
    id: 'second',
    variant: 'agent',
    content: 'retained second',
    timestamp: '',
    userError: 'deep failure',
    agent: { agentName: 'Second', agentType: 'fixture', responseCount: 1 },
  }
  const document = legacyAgentDescendantDocument(
    [first],
    new Map([
      ['first', [second]],
      ['second', [first]],
    ]),
  )
  expect(document.rowCount).toBe(2)
  expect(document.row?.(1)?.value).toBe(second)
  expect(document.detail?.(1)?.text).toContain('deep failure')
  expect(document.notice).toContain('no new inference')
})
