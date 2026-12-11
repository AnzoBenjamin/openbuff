import { expect, test } from 'bun:test'
import { NativeError, NativeStatus } from '@opentui/core'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'

import { WorkspaceTaskTerminalScreen } from '../workspace-task-terminal-screen'
import { initializeThemeStore } from '../../../hooks/use-theme'
import { canUseTaskTerminals, WorkspaceTaskTerminals } from '../../../workspace/task-terminals'

initializeThemeStore()
const mounted = test.skipIf(process.env.NODE_ENV === 'production')

mounted('real embedded terminal keeps the alternate screen on Back, routes input and paste, and resizes the same child', async () => {
  expect(canUseTaskTerminals()).toBe(true)
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ob-p8-mount-')))
  const program = `
    process.stdin.setRawMode(true);
    process.stdout.write('\x1b[?1049h\x1b[HPTY_OPEN');
    let text = '';
    process.stdin.on('data', data => {
      text = (text + data.toString()).slice(-64);
      if (text.endsWith('K')) process.stdout.write('\x1b[3;1HINPUT_OK');
      if (text.endsWith('PASTE_PROBE')) process.stdout.write('\x1b[4;1HPASTE_OK');
      if (text.endsWith('R')) process.stdout.write('\x1b[6;1HSIZE:' + new (require('node:tty').WriteStream)(1).getWindowSize().join('x'));
      if (text.endsWith('Q')) process.stdout.write('\x1b[?1049lFINAL_LINE\r\n', () => process.exit(19));
    });
  `.replaceAll('\x1b', '\\x1b').replace('\r\n', '\\r\\n')
  const owner = new WorkspaceTaskTerminals(root, { argv: [process.execPath, '--no-env-file', '--no-install', '-e', program] })
  const { testRender } = await import('@opentui/react/test-utils')
  let setVisible!: (value: boolean) => void
  let setPreempted!: (value: boolean) => void
  let active = true
  function TestPane() {
    const [visible, set] = React.useState(true)
    const [preempted, preempt] = React.useState(false)
    setVisible = set
    setPreempted = value => { active = !value; preempt(value) }
    return <box width="100%" height="100%">
      {!visible && <text>ORIGIN</text>}
      <box width="100%" height="100%" visible={visible}>
        <WorkspaceTaskTerminalScreen owner={owner} suspended={!visible || preempted}
          isInputActive={() => active && visible} onClose={() => set(false)} />
      </box>
    </box>
  }
  let setup: Awaited<ReturnType<typeof testRender>> | undefined
  try {
    await React.act(async () => { setup = await testRender(<TestPane />, { width: 84, height: 22 }) })
    const ui = setup!
    const see = async (value: string) => {
      let frame = ''
      for (let i = 0; i < 150; i++) {
        await React.act(async () => { await ui.renderOnce(); await Bun.sleep(20) })
        try { frame = ui.captureCharFrame() }
        catch (error) {
          // Retry only capture while the native output owns the frame; never resend terminal input.
          if (!(error instanceof NativeError) || error.status !== NativeStatus.OutputBusy ||
              error.operation !== 'ot_session_acquire_buffer_lease') throw error
          continue
        }
        if (frame.includes(value)) return frame
      }
      throw new Error(`Missing ${value}:\n${frame}`)
    }
    const key = async (value: string) => { await React.act(async () => { ui.mockInput.pressKey(value) }) }
    await see('N New terminal')
    expect(owner.getSnapshot()).toHaveLength(0)
    await key('n'); await see('Start a local interactive shell?')
    await React.act(async () => { setPreempted(true); ui.mockInput.pressEnter() })
    expect(owner.getSnapshot()).toHaveLength(0)
    await React.act(async () => setPreempted(false))
    await key('n'); await see('Start a local interactive shell?'); await key('\r'); await see('PTY_OPEN')
    const started = owner.getSnapshot()[0]!
    await key('K'); await see('INPUT_OK')
    await React.act(async () => { await ui.mockInput.pasteBracketedText('PASTE_PROBE') }); await see('PASTE_OK')
    await key('\x1b[17~'); await see('Task terminal controls')
    await key('\r'); await see('Task terminals · this Openbuff process') // First control: terminal list.
    await key('\x1b'); await see('ORIGIN')
    expect(owner.getSnapshot()).toMatchObject([{ id: started.id, generation: started.generation, state: 'running' }])
    await React.act(async () => setVisible(true)); await see('Enter Open'); await key('\r'); await see('PASTE_OK')
    await React.act(async () => ui.resize(100, 28)); await see('Task terminal · Local terminal')
    await key('R'); await see('SIZE:98x23')
    await key('Q'); await see('Exited (19)'); await see('FINAL_LINE')
    expect(owner.getSnapshot()).toMatchObject([{ id: started.id, generation: started.generation, exitCode: 19 }])
  } finally {
    await React.act(async () => setup?.renderer.destroy())
    await owner.close()
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)
