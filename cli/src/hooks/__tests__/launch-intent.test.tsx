import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import { createLaunchIntent, resolveInteractiveLaunchDefaults } from '../../utils/launch-intent'
import { loadLandingViewPreference } from '../../utils/settings'
import { useChatInput } from '../use-chat-input'
import { useChatStore } from '../../state/chat-store'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

test('New Chat discards both launch prompt and explicit continuation', () => {
  const intent = createLaunchIntent('launch', true, 'session-1')
  intent.discard()
  expect(intent.peekPrompt()).toBeNull()
  expect(intent.peekContinuation()).toEqual({ enabled: false, id: undefined })
  expect(intent.claimPrompt('launch')).toBe(false)
})

test('missing and invalid landing preferences default to Chat without writing settings', () => {
  const profile = mkdtempSync(join(tmpdir(), 'openbuff-launch-intent-'))
  const previous = process.env.OPENBUFF_CONFIG_DIR
  const file = join(profile, 'settings.json')
  process.env.OPENBUFF_CONFIG_DIR = profile
  try {
    expect(loadLandingViewPreference()).toBe('chat')
    expect(existsSync(file)).toBe(false)
    for (const [data, view] of [
      ['{}', 'chat'],
      ['{"landingView":"history"}', 'chat'],
      ['{malformed', 'chat'],
      ['{"landingView":"chat"}', 'chat'],
      ['{"landingView":"workspace"}', 'workspace'],
    ] as const) {
      writeFileSync(file, data)
      expect(loadLandingViewPreference()).toBe(view)
      expect(readFileSync(file, 'utf8')).toBe(data)
    }
  } finally {
    if (previous === undefined) delete process.env.OPENBUFF_CONFIG_DIR
    else process.env.OPENBUFF_CONFIG_DIR = previous
    rmSync(profile, { recursive: true, force: true })
  }
})

test('idle local launches resume once and honor the configured landing view', () => {
  const idle = { initialPrompt: null, continueChat: false, attached: false, customMode: false }
  expect(resolveInteractiveLaunchDefaults(idle)).toEqual({ resumeRecent: true, workspaceLanding: false })
  const input = { ...idle, landingView: 'workspace' as const }
  const defaults = resolveInteractiveLaunchDefaults(input)
  expect(defaults).toEqual({ resumeRecent: true, workspaceLanding: true })
  expect(resolveInteractiveLaunchDefaults({ ...input, landingView: 'chat' })).toEqual({ resumeRecent: true, workspaceLanding: false })
  for (const override of [{ initialPrompt: 'explicit launch' }, { continueChat: true }, { attached: true }, { customMode: true }])
    expect(resolveInteractiveLaunchDefaults({ ...input, ...override })).toEqual({ resumeRecent: false, workspaceLanding: false })
  const intent = createLaunchIntent(null, false, undefined, defaults)
  expect(intent.claimRecentChat()).toBe(true)
  expect(intent.claimRecentChat()).toBe(false)
  expect(intent.claimWorkspaceLanding()).toBe(true)
  expect(intent.claimWorkspaceLanding()).toBe(false)

  const discarded = createLaunchIntent(null, false, undefined, defaults)
  discarded.discard()
  expect(discarded.claimRecentChat()).toBe(false)
  expect(discarded.claimWorkspaceLanding()).toBe(false)
})

renderTest('launch retry waits for readiness, allows one in-flight attempt, and claims only on admission', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const prompt = 'launch exactly once'
  const intent = createLaunchIntent(prompt, false)
  const attempts: Array<{ mode: string; finish: (accepted: boolean) => void }> = []
  const sent: string[] = []
  let retry!: () => void
  let update!: React.Dispatch<React.SetStateAction<boolean>>

  function Input({ ready }: { ready: boolean }) {
    retry = useChatInput({
      // Deliberately keep the prop stale to test the live intent check.
      initialPrompt: prompt,
      initialPromptReady: ready,
      submitInitialPrompt: (text, mode) => {
        if (intent.peekPrompt() !== text) return
        const attempt = Promise.withResolvers<boolean>()
        attempts.push({ mode, finish: attempt.resolve })
        return attempt.promise.then((accepted) => {
          if (accepted && intent.claimPrompt(text)) sent.push(text)
        })
      },
      agentMode: 'PLAN',
      setAgentMode: () => {},
      separatorWidth: 78,
      isCompactHeight: false,
      isNarrowWidth: false,
      modeWidthAdjustment: 0,
      onSubmitPrompt: () => { throw new Error('Launch must use its own submission callback') },
    }).retryInitialPrompt
    return <text>Composer</text>
  }
  function Host() {
    const [ready, setReady] = React.useState(false)
    update = setReady
    return <Input ready={ready} />
  }
  const setup = await testRender(<Host />, { width: 80, height: 10 })
  try {
    await React.act(async () => retry())
    expect(attempts).toHaveLength(0)
    expect(intent.peekPrompt()).toBe(prompt)

    await React.act(async () => update(true))
    expect(attempts.map(({ mode }) => mode)).toEqual(['PLAN'])
    await React.act(async () => { retry(); retry() })
    expect(attempts).toHaveLength(1)
    await React.act(async () => attempts[0]!.finish(false))
    expect(intent.peekPrompt()).toBe(prompt)
    expect(sent).toEqual([])

    await React.act(async () => { retry(); retry() })
    expect(attempts.map(({ mode }) => mode)).toEqual(['PLAN', 'PLAN'])
    await React.act(async () => attempts[1]!.finish(true))
    expect(sent).toEqual([prompt])
    expect(intent.peekPrompt()).toBeNull()
    await React.act(async () => retry())
    expect(attempts).toHaveLength(2)
  } finally {
    await React.act(async () => setup.renderer.destroy())
    useChatStore.getState().reset()
  }
})

renderTest(
  'unmount before readiness retains launch intent; fallback dispatch claims it once across remounts',
  async () => {
    const { testRender } = await import('@opentui/react/test-utils')
    const intent = createLaunchIntent('launch exactly once', false)
    const sends: string[] = []
    const submit = (text: string) => {
      sends.push(text)
    }
    let setView!: React.Dispatch<
      React.SetStateAction<{ show: boolean; generation: number; ready: boolean }>
    >
    function Host() {
      const [{ show, generation, ready }, update] = React.useState({
        show: true,
        generation: 1,
        ready: false,
      })
      setView = update
      return show ? <Input key={generation} ready={ready} /> : <text>Project picker</text>
    }
    function Input({ ready }: { ready: boolean }) {
      useChatInput({
        initialPrompt: intent.peekPrompt(),
        initialPromptReady: ready,
        claimInitialPrompt: intent.claimPrompt,
        agentMode: 'DEFAULT',
        setAgentMode: () => {},
        separatorWidth: 78,
        isCompactHeight: false,
        isNarrowWidth: false,
        modeWidthAdjustment: 0,
        onSubmitPrompt: submit,
      })
      return <text>Composer</text>
    }
    const setup = await testRender(<Host />, { width: 80, height: 10 })
    try {
      await React.act(async () => setView({ show: false, generation: 1, ready: false }))
      expect(sends).toEqual([])
      expect(intent.peekPrompt()).toBe('launch exactly once')
      await React.act(async () => setView({ show: true, generation: 2, ready: true }))
      expect(sends).toEqual(['launch exactly once'])
      await React.act(async () => setView({ show: true, generation: 3, ready: true }))
      expect(sends).toEqual(['launch exactly once'])
    } finally {
      await React.act(async () => setup.renderer.destroy())
      useChatStore.getState().reset()
    }
  },
)
