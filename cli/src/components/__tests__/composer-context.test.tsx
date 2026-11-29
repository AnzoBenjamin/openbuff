import { expect, test } from 'bun:test'
import React from 'react'

import { ComposerContext, type ComposerContextProps } from '../composer-context'
import { initializeThemeStore } from '../../hooks/use-theme'
import { measureWidth } from '../../utils/text-layout'

const nativeTest = process.env.NODE_ENV === 'production' ? test.skip : test
const populated: ComposerContextProps = {
  width: 100,
  compact: false,
  model: 'gpt-5.4',
  provider: 'OpenAI',
  effort: 'High',
  branch: 'feat/composer',
  worktree: 'openbuff-ui',
  remoteRepo: 'org/openbuff',
  usage: { cachePercent: 50, inputTokens: 12_400, outputTokens: 620 },
}
const missing = {
  model: null,
  provider: null,
  effort: null,
  branch: null,
  worktree: null,
  remoteRepo: null,
  usage: null,
}

nativeTest('first-run setup is reachable by keyboard and can be dismissed without hiding the model rail', async () => {
  initializeThemeStore()
  const { testRender } = await import('@opentui/react/test-utils')
  let opened = 0
  function Fixture() {
    const [visible, setVisible] = React.useState(true)
    return <ComposerContext {...populated} {...missing} onSetup={visible ? () => { opened++ } : undefined} onDismissSetup={() => setVisible(false)} />
  }
  let screen!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { screen = await testRender(<Fixture />, { width: 100, height: 9 }) })
  try {
    await screen.renderOnce()
    expect(screen.captureCharFrame()).toContain('Set up a provider (F9)')
    await React.act(async () => screen.mockInput.pressKey('F9'))
    expect(opened).toBe(1)
    const lines = screen.captureCharFrame().split('\n')
    const index = lines.findIndex((line) => line.includes('Dismiss'))
    await React.act(async () => screen.mockMouse.click(lines[index].indexOf('Dismiss'), index))
    await screen.renderOnce()
    expect(screen.captureCharFrame()).not.toContain('Set up a provider')
    expect(screen.captureCharFrame()).toContain('Model not set')
  } finally {
    await React.act(async () => screen.renderer.destroy())
  }
})

async function renderRails(overrides: Partial<ComposerContextProps> = {}) {
  initializeThemeStore()
  const props = { ...populated, ...overrides }
  const { testRender } = await import('@opentui/react/test-utils')
  let setup!: Awaited<ReturnType<typeof testRender>>
  try {
    await React.act(async () => {
      setup = await testRender(
        <box flexDirection="column">
          <ComposerContext {...props} />
          <text height={1}>After</text>
        </box>,
        { width: Math.max(12, props.width), height: 6 },
      )
      await setup.flush()
    })
    await setup.renderOnce()
    const rows = setup
      .captureCharFrame()
      .split('\n')
      .map((row) => row.trimEnd())
    // The sibling marks the occupied height, including any accidental blank row.
    const after = rows.indexOf('After')
    expect(after).toBeGreaterThanOrEqual(0)
    expect(rows.slice(after + 1).every((row) => row === '')).toBe(true)
    const rails = rows.slice(0, after)
    for (const row of rails) {
      expect(row).toMatch(/^ \S/)
      expect(measureWidth(row)).toBeLessThanOrEqual(props.width - 1)
      expect(row).not.toMatch(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u)
    }
    return rails
  } finally {
    if (setup) await React.act(async () => setup.renderer.destroy())
  }
}

nativeTest('shows route and session telemetry above Git', async () => {
  expect(await renderRails()).toEqual([
    ' gpt-5.4 · OpenAI · Effort High · Session cache 50% · Session tokens 12.4k in / 620 out',
    ' Branch feat/composer · Worktree openbuff-ui · Remote org/openbuff',
  ])
})

nativeTest('fits two rails at 54 columns', async () => {
  expect(await renderRails({ width: 54 })).toEqual([
    ' gpt-5.4 · OpenAI · Effort High · Session cache 50%',
    ' Branch feat/composer · Worktree openbuff-ui',
  ])
})

nativeTest('shows a measured 0% in compact mode', async () => {
  expect(
    await renderRails({ width: 54, compact: true, usage: { cachePercent: 0 } }),
  ).toEqual([' gpt-5.4 · OpenAI · Effort High · Cache 0%'])
})

nativeTest('falls back to the branch in compact mode', async () => {
  expect(
    await renderRails({
      width: 54,
      compact: true,
      branch: 'main',
      usage: {},
    }),
  ).toEqual([' gpt-5.4 · OpenAI · Effort High · Branch main'])
  expect(
    await renderRails({
      width: 44,
      compact: true,
      branch: 'ab',
      usage: { cachePercent: 100 },
    }),
  ).toEqual([' gpt-5.4 · OpenAI · Effort High · Branch ab'])
})

nativeTest('distinguishes missing values without blank rails', async () => {
  expect(await renderRails({ width: 54, ...missing })).toEqual([
    ' Model not set',
  ])
  expect(
    await renderRails({
      ...missing,
      model: 'local-model',
      remoteRepo: 'org/project',
      usage: { outputTokens: 0 },
    }),
  ).toEqual([' local-model · Session tokens 0 out', ' Remote org/project'])
})

nativeTest('clips graphemes and strips terminal controls', async () => {
  const emoji = '\u{1F469}\u200D\u{1F4BB}'
  const prefix = `client/${'界'.repeat(21)}${emoji}`
  expect(
    await renderRails({
      width: 54,
      model: `\x1b[35m${prefix}${emoji}/latest\x1b[0m`,
      branch:
        'topic/\x1b]0;do-not-draw\x07\x1b[31mwork\x1b[0m\r\nitem\u2028next\u0085note\u007f\u0007\u202e',
      worktree: '\x00\u2029\t',
      remoteRepo: null,
    }),
  ).toEqual([` ${prefix}…`, ' Branch topic/work item next note'])
})

nativeTest('hides rails with no content cells', async () => {
  expect(await renderRails({ width: 2 })).toEqual([])
})
