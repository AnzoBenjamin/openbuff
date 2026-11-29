import { afterEach, expect, test } from 'bun:test'
import React from 'react'
import { mkdirSync, writeFileSync } from 'node:fs'
import stringWidth from 'string-width'
import { OutputReaderScreen } from '../output-reader-screen'
import type { MultilineInputHandle } from '../multiline-input'
import type { AgentMode } from '../../utils/constants'
import { AgentBranchItem } from '../blocks/agent-branch-item'
import { MultipleChoiceForm } from '../ask-user'
import { ChatInputBar } from '../chat-input-bar'
import { CommandPaletteScreen } from '../command-palette-screen'
import { ProjectPickerScreen } from '../project-picker-screen'
import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { createJsonDocument } from '../../utils/output-document'
import {
  initializeThemeStore,
  useTheme,
  useThemeStore,
} from '../../hooks/use-theme'
import { estimatedAgentModeToggleWidth } from '../../hooks/use-chat-input'
import {
  HEIGHT_XS_BREAKPOINT,
  WIDTH_XS_BREAKPOINT,
} from '../../hooks/use-terminal-layout'
import { useChatStore } from '../../state/chat-store'
import { getInputModeConfig } from '../../utils/input-modes'
import {
  computeInputLayoutMetrics,
  inputContentFit,
  inputWrapColumns,
  multilineInputMeasurementKey,
} from '../../utils/text-layout'
import { useOutputReaderStore } from '../../state/output-reader-store'

initializeThemeStore()
const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const frames = '/tmp/openbuff-ui-polish-frames'
mkdirSync(frames, { recursive: true })
afterEach(() => {
  useChatStore.getState().reset()
  useOutputReaderStore.getState().close()
  useThemeStore.getState().setThemeName('dark')
})
async function mount(
  node: React.ReactNode,
  width = 80,
  height = 24,
  settleMs = 80,
) {
  const { testRender } = await import('@opentui/react/test-utils')
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => {
    setup = await testRender(node, { width, height })
  })
  await React.act(async () => {
    await setup.flush()
    if (settleMs) await Bun.sleep(settleMs)
  })
  await setup.renderOnce()
  return setup
}
function capture(setup: Awaited<ReturnType<typeof mount>>, name: string) {
  const frame = setup.captureCharFrame()
  writeFileSync(`${frames}/${name}.txt`, frame)
  writeFileSync(
    `${frames}/${name}.json`,
    JSON.stringify(
      setup.captureSpans().lines.map((line) =>
        line.spans.map((span) => ({
          text: span.text,
          width: stringWidth(span.text),
          fg: span.fg.toInts(),
          bg: span.bg.toInts(),
        })),
      ),
    ),
  )
  return frame
}

nativeTest(
  'readable field view keeps exact search, raw paths, scalar details and scoped command help',
  async () => {
    const document = createJsonDocument('readable-fixture', 'Build result', {
      status: 'completed',
      agentResult: {
        summary: 'Tests passed\nFiles updated\nValidation complete',
        passedTests: 42,
      },
    })
    const setup = await mount(
      <OutputReaderScreen
        messages={[]}
        initialDocument={document}
        onClose={() => {}}
      />,
    )
    try {
      const frame = capture(setup, 'reader-80x24')
      expect(frame).toContain('agent result')
      expect(frame).toContain('passed tests: 42')
      expect(frame).not.toContain('$["agentResult"]')
      expect(frame).toContain('Enter opens full text')
      await React.act(async () => setup.mockInput.pressKey('v'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('$["agentResult"]')
      await React.act(async () => setup.mockInput.pressKey('v'))
      await React.act(async () => setup.mockInput.pressKey('/'))
      await React.act(async () => {
        await setup.mockInput.typeText('Files updated')
        setup.mockInput.pressEnter()
      })
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Match · line 4')
      await React.act(async () => setup.mockInput.pressEnter())
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Validation complete')
      await React.act(async () => {
        setup.mockInput.pressEscape()
        await Bun.sleep(80)
      })
      await React.act(async () => setup.mockInput.pressKey('v'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain(
        '$[\"agentResult\"][\"summary\"]',
      )
      await React.act(async () => setup.mockInput.pressKey('v'))
      await React.act(async () => setup.mockInput.pressKey('?'))
      await setup.renderOnce()
      expect(setup.captureCharFrame()).toContain('Reader keyboard commands')
      await React.act(async () => {
        setup.mockInput.pressEscape()
        await Bun.sleep(80)
      })
      await React.act(async () => setup.resize(60, 18))
      await setup.renderOnce()
      const narrow = capture(setup, 'reader-60x18')
      expect(narrow).toContain('Back (Esc)')
      expect(narrow).toContain('? Keys')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

nativeTest(
  'agent task instructions use native Markdown with readable hierarchy',
  async () => {
    const setup = await mount(
      <AgentBranchItem
        name="Researcher"
        isCollapsed={false}
        isStreaming={false}
        preview=""
        prompt={
          '## Investigate the CLI\n\nCheck **memory usage** and `resize` listeners.\n\n- Read the latest logs\n- Verify cleanup'
        }
        availableWidth={80}
      />,
      80,
      24,
      0,
    )
    try {
      const frame = capture(setup, 'agent-80x24')
      expect(frame).toContain('Task')
      expect(frame).toContain('Investigate the CLI')
      expect(frame).toContain('Check memory usage and resize listeners.')
      expect(frame).toContain('Read the latest logs')
      expect(frame).toContain('Verify cleanup')
      expect(frame).not.toContain('## Investigate')
      expect(frame).not.toContain('**memory usage**')
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  },
)

nativeTest(
  'decision panel fits content, windows many choices and keeps footer visible',
  async () => {
    for (const [width, height] of [
      [100, 32],
      [60, 18],
    ]) {
      const setup = await mount(
        <box width={width} height={height} flexDirection="column">
          <box flexGrow={1}>
            <text>Conversation remains visible</text>
          </box>
          <box
            width={width}
            border
            flexGrow={0}
            flexShrink={0}
            paddingLeft={1}
            paddingRight={1}
          >
            <MultipleChoiceForm
              questions={[
                {
                  question: 'Allow terminal command?\nbun test --filter memory',
                  options: Array.from({ length: 25 }, (_, index) => ({
                    label: `Choice ${index + 1}`,
                    description:
                      'An informative description that should stay on its own rows without overlapping neighboring choices.',
                  })),
                },
              ]}
              onSubmit={() => {}}
              onSkip={() => {}}
              onStop={() => {}}
            />
          </box>
        </box>,
        width,
        height,
      )
      try {
        const frame = capture(setup, `choices-${width}x${height}`)
        expect(frame).toContain('Conversation remains visible')
        expect(frame).toContain('bun test --filter memory')
        expect(frame).toContain('Submit')
        expect(frame).toContain('Choice 1')
        const firstBorder = frame
          .split('\n')
          .findIndex((row) => row.includes('┌'))
        expect(firstBorder).toBeGreaterThanOrEqual(4)
        await React.act(async () => {
          for (let index = 0; index < 24; index++)
            setup.mockInput.pressArrow('down')
        })
        await setup.renderOnce()
        const last = capture(setup, `choices-last-${width}x${height}`)
        expect(last).toContain('Choice 25')
        expect(last).toContain('Submit')
      } finally {
        await React.act(async () => setup.renderer.destroy())
      }
    }
  },
)

nativeTest('standard composer uses one editable row with or without the mode toggle', async () => {
  for (const width of [100, 48]) {
    const height = 28
    const setup = await mount(
      <ComposerFixture width={width} height={height} initialDraft="" />,
      width,
      height,
    )
    try {
      const idle = composerFrame(setup)
      expect(idle.bottom - idle.top).toBe(2)
      expect(idle.rows[idle.top + 1]).toContain('▍Enter a coding task')
      const text = 'A complete editable line stays visible.'.padEnd(width === 100 ? 78 : 41, '.')
      await React.act(async () => setup.mockInput.typeText(text))
      await setup.renderOnce()
      const typed = composerFrame(setup)
      expect(typed.bottom - typed.top).toBe(2)
      expect(typed.rows[typed.top + 1]).toContain(`${text}▍`)
      expect(typed.rows[typed.top + 1].includes('Default ▾')).toBe(width === 100)
    } finally {
      await React.act(async () => setup.renderer.destroy())
    }
  }
})

nativeTest('mode menu clears the compact composer border and supports hover, click and keyboard', async () => {
  let submitted = 0
  const setup = await mount(
    <box width={80} height={24} flexDirection="column">
      <box flexGrow={1}>
        <text>Conversation</text>
      </box>
      <ComposerFixture width={80} height={24} barProps={{ handleSubmit: async () => { submitted++ } }} />
    </box>,
  )
  try {
    const redraw = () => React.act(async () => setup.renderOnce())
    const closed = composerFrame(setup)
    const y = closed.top + 1
    const x = closed.rows[y].indexOf('Default ▾') + 2
    expect(x).toBeGreaterThan(2)
    const expectPopup = () => {
      const { rows, top, bottom } = composerFrame(setup)
      const popupTop = rows.findIndex((row) => row.includes('┌'))
      const popupBottom = rows.findIndex((row) => row.includes('└'))
      expect(popupTop).toBeGreaterThan(0)
      expect(rows[popupTop]).toMatch(/┌─+┐/)
      expect(rows[popupBottom]).toMatch(/└─+┘/)
      expect(popupBottom).toBe(top - 2)
      expect(rows[top - 1].trim()).toBe('')
      expect(top).toBe(closed.top)
      expect(bottom).toBe(closed.bottom)
      expect(rows.join('\n')).toContain('Execute plan')
    }
    await React.act(async () => {
      await setup.mockMouse.moveTo(x, y)
      await Bun.sleep(30)
    })
    await redraw()
    expectPopup()
    capture(setup, 'mode-80x24')

    await React.act(async () => {
      setup.mockInput.pressEscape()
      await Bun.sleep(80)
    })
    await redraw()
    expect(setup.captureCharFrame()).not.toContain('Execute plan')

    await React.act(async () => setup.mockMouse.click(x, y))
    await redraw()
    expectPopup()
    await React.act(async () => {
      setup.mockInput.pressArrow('down')
      setup.mockInput.pressEnter()
    })
    await redraw()
    expect(submitted).toBe(0)
    const restored = composerFrame(setup)
    expect(restored.rows.join('\n')).not.toContain('Execute plan')
    expect(restored.rows[y]).toContain('retained composer draft▍')
    expect(restored.rows[y]).toContain('Plan ▾')

    await React.act(async () => setup.mockMouse.click(restored.rows[y].indexOf('Plan ▾') + 2, y))
    await redraw()
    const openRows = composerFrame(setup).rows
    const executeRow = openRows.findIndex((row) => row.includes('Execute plan'))
    expect(executeRow).toBeGreaterThan(0)
    await React.act(async () => setup.mockMouse.click(openRows[executeRow].indexOf('Execute plan') + 2, executeRow))
    await redraw()
    expect(composerFrame(setup).rows[y]).toContain('Execute plan ▾')
    expect(submitted).toBe(0)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('composer grows for newlines and wrapping and shrinks back to a visible caret', async () => {
  const setup = await mount(<ComposerFixture width={100} height={28} initialDraft="First row" />, 100, 28)
  try {
    await React.act(async () => {
      setup.mockInput.pressKey('\\')
      setup.mockInput.pressEnter()
      await setup.mockInput.typeText('Second row')
    })
    await setup.renderOnce()
    const multiline = composerFrame(setup)
    expect(multiline.bottom - multiline.top).toBeGreaterThan(2)
    expect(multiline.rows[multiline.top + 1]).toContain('First row')
    expect(multiline.rows[multiline.top + 2]).toContain('Second row▍')

    await React.act(async () => {
      for (let i = 0; i < '\nSecond row'.length; i++) setup.mockInput.pressBackspace()
    })
    await setup.renderOnce()
    const collapsed = composerFrame(setup)
    expect(collapsed.bottom - collapsed.top).toBe(2)
    expect(collapsed.rows[collapsed.top + 1]).toContain('First row▍')

    await React.act(async () => setup.mockInput.typeText('x'.repeat(80) + ' wrapped tail'))
    await setup.renderOnce()
    const wrapped = composerFrame(setup)
    expect(wrapped.bottom - wrapped.top).toBeGreaterThan(2)
    expect(wrapped.rows[wrapped.top + 1]).toContain('First rowxxx')
    expect(wrapped.rows[wrapped.top + 2]).toContain('wrapped tail▍')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

for (const [width, height] of [[100, 28], [54, 17]]) {
  for (const [kind, initialDraft] of [
    ['explicit newline', 'First row\nFinal row'],
    ['automatic wrap', `First row${'x'.repeat(width - 20)} wrapped tail`],
  ]) {
    nativeTest(`${kind} fits the input box without a blank row at ${width}x${height}`, async () => {
      const setup = await mount(
        <box flexDirection="column">
          <text height={1}>Above composer</text>
          <ComposerFixture width={width} height={height} initialDraft={initialDraft} />
          <text height={1}>Below composer</text>
        </box>,
        width,
        height,
      )
      try {
        const rows = setup.captureCharFrame().split('\n')
        const compact = height < HEIGHT_XS_BREAKPOINT
        const top = rows.findIndex((row) => row.startsWith(compact ? 'Above composer' : '╭'))
        const bottom = rows.findIndex((row) => row.startsWith(compact ? 'Below composer' : '╰'))
        const first = rows.findIndex((row) => row.includes('First row'))
        const last = rows.findIndex((row) => row.includes('▍'))
        expect(top).toBeGreaterThanOrEqual(0)
        expect(first).toBe(top + 1)
        expect(last).toBe(first + 1)
        expect(rows[last]).toContain(kind === 'automatic wrap' ? 'tail▍' : 'Final row▍')
        expect(bottom).toBe(last + 1)
      } finally {
        await React.act(async () => setup.renderer.destroy())
      }
    })
  }
}

nativeTest('compact input adds a row only when the caret actually crosses the wrap boundary', async () => {
  const width = 54
  const height = 17
  const columns = width - 4 // no border; two columns of padding from each wrapper
  const setup = await mount(
    <box flexDirection="column">
      <ComposerFixture width={width} height={height} initialDraft={'x'.repeat(columns - 1)} />
      <text height={1}>Below composer</text>
    </box>,
    width,
    height,
  )
  try {
    const rows = () => setup.captureCharFrame().split('\n').map((row) => row.trim())
    const singleLine = ['x'.repeat(columns - 1) + '▍', 'Below composer']
    expect(rows().slice(0, 2)).toEqual(singleLine)

    await React.act(async () => setup.mockInput.typeText('x'))
    await setup.renderOnce()
    expect(rows().slice(0, 3)).toEqual(['x'.repeat(columns), '▍', 'Below composer'])

    await React.act(async () => setup.mockInput.pressBackspace())
    await setup.renderOnce()
    expect(rows().slice(0, 2)).toEqual(singleLine)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

nativeTest('suggestions and attachments remain visible and clickable around the editable row', async () => {
  useChatStore.getState().addPendingAttachment({
    kind: 'text', id: 'geometry-attachment', content: 'attached text', preview: 'attached text', charCount: 13,
  })
  const selected: number[] = []
  let managed = 0
  const setup = await mount(
    <ComposerFixture
      width={100}
      height={28}
      initialDraft="/fo"
      barProps={{
        slashSuggestionItems: [{ id: 'foo', label: 'foo', description: 'Suggested command' }],
        onSlashItemClick: (index) => selected.push(index),
        onManageAttachments: () => { managed++ },
      }}
    />,
    100,
    28,
  )
  try {
    const { rows, top, bottom } = composerFrame(setup)
    const suggested = rows.findIndex((row) => row.includes('/foo'))
    expect(suggested).toBeGreaterThan(top)
    expect(suggested).toBeLessThan(bottom - 1)
    expect(rows[bottom - 1]).toContain('/fo▍')
    expect(rows[bottom + 1]).toContain('1 attachments · Manage attachments')
    await React.act(async () => setup.mockMouse.click(rows[suggested].indexOf('/foo') + 1, suggested))
    await React.act(async () => setup.mockMouse.click(rows[bottom + 1].indexOf('Manage attachments'), bottom + 1))
    expect(selected).toEqual([0])
    expect(managed).toBe(1)
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

function composerFrame(setup: Awaited<ReturnType<typeof mount>>) {
  const rows = setup.captureCharFrame().split('\n')
  const top = rows.findIndex((row) => row.startsWith('╭'))
  const bottom = rows.findIndex((row) => row.startsWith('╰'))
  expect(top).toBeGreaterThanOrEqual(0)
  expect(bottom).toBeGreaterThan(top)
  return { rows, top, bottom }
}

function ComposerFixture({
  width,
  height,
  focused = true,
  initialDraft = 'retained composer draft',
  barProps,
}: {
  width: number
  height: number
  focused?: boolean
  initialDraft?: string
  barProps?: Partial<Pick<React.ComponentProps<typeof ChatInputBar>,
    'handleSubmit' | 'slashSuggestionItems' | 'onSlashItemClick' | 'onManageAttachments'
  >>
}) {
  const theme = useTheme()
  const inputRef = React.useRef<MultilineInputHandle | null>(null)
  const inputMode = useChatStore((state) => state.inputMode)
  const [agentMode, setAgentMode] = React.useState<AgentMode>('DEFAULT')
  const inputFocused = useChatStore((state) => state.inputFocused)
  const [draft, setDraft] = React.useState({
    text: initialDraft,
    cursorPosition: initialDraft.length,
    lastEditDueToNav: false,
  })
  const isCompactHeight = height < HEIGHT_XS_BREAKPOINT
  const isNarrowWidth = width < WIDTH_XS_BREAKPOINT
  const separatorWidth = width - 2
  const inputWidth = separatorWidth - (isCompactHeight ? 0 : 2) - getInputModeConfig(inputMode).widthAdjustment - estimatedAgentModeToggleWidth(inputMode, agentMode, isCompactHeight, isNarrowWidth)
  const cols = inputWrapColumns(inputWidth)
  const contentFit = inputContentFit(draft.text, draft.cursorPosition, focused && inputFocused)
  const metrics = computeInputLayoutMetrics({
    layoutContent: draft.text,
    cursorOffset: draft.cursorPosition,
    contentFit,
    cols,
    maxHeight: Math.floor(height / 2),
  })
  const hasSuggestions = !!barProps?.slashSuggestionItems?.length
  return (
    <ChatInputBar
      inputValue={draft.text}
      cursorPosition={draft.cursorPosition}
      setInputValue={setDraft}
      inputFocused={focused && inputFocused}
      inputRef={inputRef}
      inputPlaceholder="Enter a coding task"
      lastEditDueToNav={draft.lastEditDueToNav}
      agentMode={agentMode}
      toggleAgentMode={() => {}}
      setAgentMode={setAgentMode}
      onAgentModeMenuOpenChange={(open) => {
        useChatStore.getState().setInputFocused(!open)
        if (!open) inputRef.current?.focus()
      }}
      isInputActive={() => useChatStore.getState().inputFocused}
      hasSlashSuggestions={hasSuggestions}
      hasMentionSuggestions={false}
      hasSuggestionMenu={hasSuggestions}
      slashSuggestionItems={[]}
      agentSuggestionItems={[]}
      fileSuggestionItems={[]}
      slashSelectedIndex={0}
      agentSelectedIndex={0}
      theme={theme}
      terminalHeight={height}
      separatorWidth={separatorWidth}
      shouldCenterInputVertically={!hasSuggestions && metrics.totalLines === 1}
      inputBoxTitle={undefined}
      isCompactHeight={isCompactHeight}
      isNarrowWidth={isNarrowWidth}
      inputWidth={inputWidth}
      inputMinHeight={1}
      inputTotalLines={metrics.totalLines}
      inputGutterEnabled={metrics.gutterEnabled}
      inputInputCap={metrics.heightLines}
      inputMeasurementKey={multilineInputMeasurementKey(draft.text, cols, contentFit)}
      feedbackMode={false}
      handleExitFeedback={() => {}}
      publishMode={false}
      handleExitPublish={() => {}}
      handlePublish={async () => {}}
      handleSubmit={async () => {}}
      onPaste={() => {}}
      onInterruptStream={() => {}}
      {...barProps}
    />
  )
}

function rgb(hex: string): number[] {
  return [1, 3, 5].map((offset) => parseInt(hex.slice(offset, offset + 2), 16))
}

nativeTest(
  'idle project headers and composer focus visibly retain the green identity in both themes',
  async () => {
    for (const name of ['dark', 'light'] as const) {
      useThemeStore.getState().setThemeName(name)
      const theme = useThemeStore.getState().theme
      const primary = rgb(theme.primary)
      expect(primary[1]).toBeGreaterThan(primary[0]!)
      expect(primary[1]).toBeGreaterThan(primary[2]!)
      for (const width of [60, 100]) {
        useChatStore.getState().setInputMode('default')
        const picker = await mount(
          <ProjectPickerScreen
            initialPath="/tmp/openbuff-theme-fixture"
            recentProjects={[]}
            onSelectProject={() => {}}
            browserDependencies={{
              list: async () => ({ entries: [], state: 'ready', omitted: 0 }),
              git: async () => false,
              canonical: (value) => value,
              isDirectory: () => true,
            }}
          />,
          width,
          24,
        )
        try {
          const frame = capture(picker, `green-project-${name}-${width}x24`)
          expect(frame).toContain('Openbuff · Choose project')
          const spans = picker
            .captureSpans()
            .lines.flatMap((line) => line.spans)
          const brand = spans.find((span) => span.text.includes('Openbuff'))!
          const context = spans.find((span) =>
            span.text.includes('Choose project'),
          )!
          expect(brand.fg.toInts().slice(0, 3)).toEqual(primary)
          expect(context.fg.toInts().slice(0, 3)).toEqual(rgb(theme.foreground))
        } finally {
          await React.act(async () => picker.renderer.destroy())
        }

        for (const focused of [true, false]) {
          const composer = await mount(
            <box
              width={width}
              height={24}
              backgroundColor={theme.background}
              flexDirection="column"
            >
              <ComposerFixture width={width} height={24} focused={focused} />
            </box>,
            width,
            24,
          )
          try {
            const frame = capture(
              composer,
              `green-composer-${name}-${focused ? 'focused' : 'unfocused'}-${width}x24`,
            )
            expect(frame).toContain('retained composer draft')
            const border = composer
              .captureSpans()
              .lines.flatMap((line) => line.spans)
              .find((span) => span.text.includes('╭'))!
            expect(border.fg.toInts().slice(0, 3)).toEqual(
              rgb(focused ? theme.primary : theme.border),
            )
          } finally {
            await React.act(async () => composer.renderer.destroy())
          }
        }
      }

      useChatStore.getState().setInputMode('homeDir')
      const warning = await mount(
        <ComposerFixture width={100} height={24} />,
        100,
        24,
      )
      try {
        capture(warning, `green-composer-${name}-warning-100x24`)
        const border = warning
          .captureSpans()
          .lines.flatMap((line) => line.spans)
          .find((span) => span.text.includes('╭'))!
        expect(border.fg.toInts().slice(0, 3)).toEqual(rgb(theme.warning))
      } finally {
        await React.act(async () => warning.renderer.destroy())
      }
    }
  },
)

nativeTest(
  'help and commands use available width with readable light and dark themes',
  async () => {
    for (const name of ['dark', 'light'] as const) {
      useThemeStore.getState().setThemeName(name)
      const theme = useThemeStore.getState().theme
      for (const [width, height] of [
        [60, 18],
        [100, 24],
        [160, 32],
      ]) {
        useChatStore.getState().setInputMode('help')
        const help = await mount(
          <box
            width={width}
            height={height}
            backgroundColor={theme.background}
            flexDirection="column"
          >
            <box flexGrow={1}>
              <text fg={theme.foreground}>Conversation remains visible</text>
            </box>
            <ComposerFixture width={width} height={height} />
          </box>,
          width,
          height,
        )
        try {
          const frame = capture(help, `help-${name}-${width}x${height}`)
          expect(frame).toContain('Keyboard help')
          expect(frame).toContain('Conversation remains visible')
          const dismiss = frame
            .split('\n')
            .find((row) => row.includes('Dismiss'))!
          expect(dismiss.indexOf('Dismiss')).toBeGreaterThan(width - 16)
        } finally {
          await React.act(async () => help.renderer.destroy())
        }
        useChatStore.getState().setInputMode('default')
        const description =
          'Inspect captured evidence and commands '.repeat(2) +
          'wide-command-tail'
        const palette = await mount(
          <CommandPaletteScreen
            slashCommands={[{ id: 'memory', label: 'memory', description }]}
            fileTree={[]}
            onClose={() => {}}
            onExecuteCommand={() => {}}
            onSelectFile={() => {}}
          />,
          width,
          height,
        )
        try {
          const frame = capture(palette, `commands-${name}-${width}x${height}`)
          expect(frame).toContain('memory')
          if (width === 160) {
            const row = frame
              .split('\n')
              .find((row) => row.includes('wide-command-tail'))!
            expect(row).toBeDefined()
            expect(row.indexOf('wide-command-tail')).toBeGreaterThan(80)
          }
        } finally {
          await React.act(async () => palette.renderer.destroy())
        }
      }
    }
  },
)

nativeTest(
  'actual approval panel spans terminal width and uses that width for labels',
  async () => {
    for (const [width, height] of [
      [60, 18],
      [100, 24],
      [160, 32],
    ]) {
      const controller = new AbortController()
      const response = AskUserBridge.request(
        'approval-width-fixture',
        [
          {
            question:
              'Allow terminal command?\nbun run scripts/verify-runtime-memory-v2-lifecycle.ts --report approved-command-tail',
            multiSelect: false,
            options: [
              {
                label:
                  'Allow once — ' +
                  'reviewed target '.repeat(5) +
                  'approval label end',
                description:
                  'Apply the reviewed command once, using the available panel width for its complete description.',
              },
              { label: 'Deny', description: 'Keep the command from running.' },
            ],
          },
        ],
        controller.signal,
      )
      const setup = await mount(
        <box width={width} height={height} flexDirection="column">
          <box flexGrow={1}>
            <text>Conversation remains visible</text>
          </box>
          <box width="100%" flexShrink={0}>
            <ComposerFixture width={width} height={height} />
          </box>
        </box>,
        width,
        height,
      )
      try {
        const frame = capture(setup, `approval-full-width-${width}x${height}`)
        const rows = frame.split('\n')
        const border = rows.find((row) => row.includes('Your input needed'))!
        expect(border.indexOf('╭')).toBe(0)
        expect(border.lastIndexOf('╮')).toBe(width - 1)
        expect(frame).toContain('Conversation remains visible')
        expect(frame).toContain('Submit')
        expect(frame).toContain('Inspect (I)')
        if (width === 160) {
          expect(frame).toContain('approval label end')
          expect(
            rows.find((row) => row.includes('bun run scripts/verify-runtime')),
          ).toContain('approved-command-tail')
        }
        if (height >= 24) {
          const actions = rows.findIndex((row) =>
            row.includes('Skip questions'),
          )
          const question = rows.findIndex((row) =>
            row.includes('Allow terminal command?'),
          )
          expect(question - actions).toBeGreaterThanOrEqual(2)
        }
      } finally {
        await React.act(async () => {
          controller.abort()
          await response
          setup.renderer.destroy()
        })
      }
    }
  },
)
