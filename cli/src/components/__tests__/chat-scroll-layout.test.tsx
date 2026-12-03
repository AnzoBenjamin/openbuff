import { expect, test } from 'bun:test'
import React, { useLayoutEffect, useState } from 'react'

import { MessageListWindow } from '../message-list-window'
import { useChatUI } from '../../hooks/use-chat-ui'
import { initializeThemeStore } from '../../hooks/use-theme'

import type { ChatMessage } from '../../types/chat'

const rendererTest = process.env.NODE_ENV === 'production' ? test.skip : test
const notCollapsing = () => false
const messages = Array.from({ length: 90 }, (_, index): ChatMessage => ({
  id: `saved-${index}`,
  variant: 'user',
  content: `Saved conversation message number ${index}`,
  timestamp: '',
}))

initializeThemeStore()

rendererTest('resume and early streaming keep the transcript tail reachable and respect reading intent', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  let update!: (state: { restored: boolean; stream: number; paused?: boolean }) => void
  let ui!: ReturnType<typeof useChatUI>
  function Harness() {
    const [state, setState] = useState({ restored: false, stream: 0, paused: false })
    update = (state) => setState({ paused: false, ...state })
    ui = useChatUI({ isUserCollapsing: notCollapsing, readingPaused: state.paused })
    useLayoutEffect(() => {
      if (state.restored) ui.scrollToLatest({ immediate: true })
    }, [state.restored])
    if (!state.restored) return <text>Restoring transcript</text>
    return (
      <scrollbox ref={ui.attachScrollbox} width="100%" height="100%" scrollX={false}
        contentOptions={{ flexDirection: 'column' }}>
        <MessageListWindow messages={messages} availableWidth={64} scrollRef={ui.scrollRef}
          hasLoadPrevious={false} scrollIntentRef={ui.scrollIntentRef}
          adjustScrollTop={ui.adjustScrollTop} isAtBottomNow={ui.isAtBottomNow}
          scrollToLatest={ui.scrollToLatest} />
        {Array.from({ length: state.stream }, (_, index) =>
          <text key={index}>Streaming result row {index}</text>)}
      </scrollbox>
    )
  }
  const setup = await testRender(<Harness />, { width: 72, height: 22 })
  async function settle() {
    // Native layout, virtual-window measurement, then the new window layout.
    for (let frame = 0; frame < 5; frame++) {
      await React.act(async () => {
        await setup.renderOnce()
        await Bun.sleep(18)
      })
    }
  }
  const offset = () => ui.scrollRef.current!.scrollTop
  const bottom = () => {
    const box = ui.scrollRef.current!
    return box.scrollHeight - box.viewport.height
  }
  try {
    await React.act(async () => update({ restored: true, stream: 0 }))
    await settle()
    expect(bottom()).toBeGreaterThan(100)
    expect(offset()).toBe(bottom())
    expect(setup.captureCharFrame()).toContain('Saved conversation message number 89')

    await React.act(async () => update({ restored: true, stream: 40 }))
    await settle()
    expect(offset()).toBe(bottom())
    expect(setup.captureCharFrame()).toContain('Streaming result row 39')

    await React.act(async () => ui.scrollRef.current!.scrollBy(-8))
    const reading = offset()
    await React.act(async () => update({ restored: true, stream: 45, paused: true }))
    await settle()
    await React.act(async () => update({ restored: true, stream: 48 }))
    await settle()
    expect(offset()).toBe(reading)

    await React.act(async () => ui.scrollToLatest())
    expect(offset()).toBe(bottom())
    await React.act(async () => update({ restored: true, stream: 54 }))
    await settle()
    expect(offset()).toBe(bottom())
    expect(setup.captureCharFrame()).toContain('Streaming result row 53')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})
