import { expect, test } from 'bun:test'
import React from 'react'

import { initializeThemeStore } from '../../../hooks/use-theme'
import { WorkspaceGitActionPanel, type GitActionPreview, type GitActionResult } from '../workspace-git-action-panel'

initializeThemeStore()
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
const ready: GitActionPreview = { kind: 'ready', token: 'one-use', facts: ['Tree abc · HEAD prior'], documents: [
  { label: 'Staged changes', text: '+first\n+second' }, { label: 'Staged paths', text: 'M file.ts' },
] }

async function render(options: {
  requiresMessage?: boolean
  active?(): boolean
  preview?(signal: AbortSignal): Promise<GitActionPreview>
  apply?(token: string, value: string, signal: AbortSignal, active: () => boolean): Promise<GitActionResult>
} = {}) {
  const { testRender } = await import('@opentui/react/test-utils')
  const events: string[] = []
  let ui!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { ui = await testRender(<WorkspaceGitActionPanel title="Staged commit" action="Commit" confirmLabel="Commit staged tree"
    width={72} height={20} active={options.active ?? (() => true)} requiresMessage={options.requiresMessage}
    preview={options.preview ?? (async () => { events.push('preview'); return ready })}
    apply={options.apply ?? (async (token, message) => { events.push(`${token}:${message}`); return { kind: 'applied', notice: 'Committed abc. Nothing was pushed.' } })}
    onApplied={notice => events.push(notice)} onClose={() => events.push('close')} />, { width: 72, height: 20 }) })
  const frame = async () => { await ui.renderOnce(); return ui.captureCharFrame() }
  return { ...ui, events, frame, press: async (key: string) => {
    await React.act(async () => {
      if (key === 'enter') ui.mockInput.pressEnter()
      else if (key === 'tab') ui.mockInput.pressKey('\t')
      else if (key === 'escape') { ui.mockInput.pressKey('\x1b'); await Bun.sleep(45) }
      else ui.mockInput.pressKey(key)
    })
    return frame()
  }, close: () => React.act(async () => ui.renderer.destroy()) }
}

renderTest('commit preview is read-only, includes all staged paths, and requires a separate message and confirmation', async () => {
  const screen = await render({ requiresMessage: true })
  try {
    expect(await screen.frame()).toContain('+first')
    expect(screen.events).toEqual(['preview'])
    expect(await screen.press('tab')).toContain('M file.ts')
    expect(await screen.press('y')).toContain('Set a commit message')
    expect(await screen.press('m')).toContain('Commit message')
    await React.act(async () => screen.mockInput.typeText('Review staged files'))
    expect(await screen.press('enter')).toContain('Message: Review staged files')
    expect(screen.events).toEqual(['preview'])
    expect(await screen.press('y')).toContain('Committed abc')
    await screen.press('y')
    await screen.press('r')
    expect(screen.events).toEqual(['preview', 'one-use:Review staged files', 'Committed abc. Nothing was pushed.'])
  } finally { await screen.close() }
})

renderTest('belongs to live input owner at dispatch and after awaits; cancellation is not acknowledgement', async () => {
  let active = true
  let signal: AbortSignal | undefined
  let guard: (() => boolean) | undefined
  let finish!: (result: GitActionResult) => void
  const hold = new Promise<GitActionResult>(resolve => { finish = resolve })
  const screen = await render({ active: () => active, apply: async (_, __, s, canApply) => { signal = s; guard = canApply; return hold } })
  try {
    active = false
    await screen.press('y')
    expect(signal).toBeUndefined()
    active = true
    await screen.press('y')
    expect(guard?.()).toBe(true)
    active = false
    expect(guard?.()).toBe(false)
    active = true
    expect(await screen.press('escape')).toContain('Cancellation requested')
    expect(signal?.aborted).toBe(true)
    expect(guard?.()).toBe(false)
    await React.act(async () => finish({ kind: 'uncertain', notice: 'Unknown outcome; inspect live Changes.' }))
    expect(await screen.frame()).toContain('Unknown outcome')
    await screen.press('y')
    expect(screen.events).toEqual(['preview'])
  } finally { await screen.close() }
})
