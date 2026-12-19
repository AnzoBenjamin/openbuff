import { expect, test } from 'bun:test'
import React from 'react'

import { ChatInputBar } from '../chat-input-bar'
import { initializeThemeStore, useTheme } from '../../hooks/use-theme'
import type { MultilineInputHandle } from '../multiline-input'
import type { ComposerDestination } from '../../utils/workspace-navigation'
import type { InputValue } from '../../types/store'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest('composer destination selector keeps the selected destination visible and explicitly changeable', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  let destination: ComposerDestination = { kind: 'session' }
  let cycle!: () => void
  function Harness() {
    const theme = useTheme()
    const [label, setLabel] = React.useState<string>('Session')
    const inputRef = React.useRef<MultilineInputHandle | null>(null)
    cycle = () => {
      destination = destination.kind === 'session'
        ? { kind: 'guidance', turnId: 'turn-exact', agentId: 'worker-exact' }
        : { kind: 'session' }
      setLabel(destination.kind === 'session' ? 'Session' : 'Guidance → Reader')
    }
    return <ChatInputBar
      inputValue="keep this draft"
      cursorPosition={14}
      setInputValue={(_value: InputValue | ((previous: InputValue) => InputValue)) => {}}
      inputFocused
      inputRef={inputRef}
      inputPlaceholder="Message"
      lastEditDueToNav={false}
      agentMode={'DEFAULT' as never}
      toggleAgentMode={() => {}}
      setAgentMode={() => {}}
      hasSlashSuggestions={false}
      hasMentionSuggestions={false}
      hasSuggestionMenu={false}
      slashSuggestionItems={[]}
      agentSuggestionItems={[]}
      fileSuggestionItems={[]}
      slashSelectedIndex={0}
      agentSelectedIndex={0}
      theme={theme}
      terminalHeight={18}
      separatorWidth={60}
      shouldCenterInputVertically={false}
      inputBoxTitle="Session"
      composerDestinationLabel={label}
      onCycleComposerDestination={cycle}
      isCompactHeight={false}
      isNarrowWidth={false}
      inputWidth={52}
      feedbackMode={false}
      handleExitFeedback={() => {}}
      publishMode={false}
      handleExitPublish={() => {}}
      handlePublish={async () => {}}
      handleSubmit={async () => {}}
      onPaste={() => {}}
      onInterruptStream={() => {}}
    />
  }
  const setup = await testRender(<Harness />, { width: 60, height: 18 })
  try {
    await setup.renderOnce()
    const first = setup.captureCharFrame()
    expect(first).toContain('To: Session')
    const row = first.split('\n').findIndex((line) => line.includes('To: Session'))
    await React.act(async () => setup.mockMouse.click(first.split('\n')[row]!.indexOf('To: Session') + 2, row))
    await setup.renderOnce()
    const changed = setup.captureCharFrame()
    expect(changed).toContain('To: Guidance → Reader')
    expect(changed).toContain('keep this draft')
    expect(destination as ComposerDestination).toEqual({ kind: 'guidance', turnId: 'turn-exact', agentId: 'worker-exact' })
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})
