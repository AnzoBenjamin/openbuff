import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { WorkspaceTaskTerminals, canUseTaskTerminals } from '../task-terminals'

const initial = { cols: 72, rows: 18 }
const resized = { cols: 101, rows: 31 }
const supportedOS = ['linux', 'darwin', 'win32'].includes(process.platform)
const encoder = new TextEncoder()

function launch(root: string, program: string) {
  return new WorkspaceTaskTerminals(root, {
    argv: [process.execPath, '--no-env-file', '--no-install', '-e', program],
  })
}

async function until(check: () => boolean, failure: string) {
  const deadline = performance.now() + 4_000
  while (!check()) {
    if (performance.now() > deadline) throw new Error(failure)
    await Bun.sleep(10)
  }
}

// No shell, provider, or dependency: the test's exact Bun executable is the
// owned program. ConPTY may wrap the markers in VT control sequences.
test.skipIf(!supportedOS)('real Bun PTY: both TTY ends, exact cwd, input, resize, detach and final output', async () => {
  expect(canUseTaskTerminals()).toBe(true)
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'openbuff-task-pty-')))
  const store = launch(root, `
    const { isatty, WriteStream } = require('node:tty');
    const { realpathSync } = require('node:fs');
    const size = () => new WriteStream(1).getWindowSize().join('x');
    const ready = [ +isatty(0), +isatty(1), +!!process.stdin.isTTY,
      +!!process.stdout.isTTY, size(), +(realpathSync.native(process.cwd()) === ${JSON.stringify(root)}) ];
    process.stdin.setRawMode(true);
    process.stdout.write('P8_READY:' + ready.join(':') + '\\r\\n');
    process.stderr.write('P8_STDERR\\r\\n');
    const resized = setInterval(() => {
      if (size() !== '${resized.cols}x${resized.rows}') return;
      clearInterval(resized);
      process.stdout.write('P8_RESIZED:' + size() + '\\r\\n');
    }, 20);
    let input = '';
    process.stdin.on('data', chunk => {
      input = (input + Buffer.from(chunk).toString('ascii')).slice(-12);
      if (input !== 'P8_input_42!') return;
      process.stdout.write('P8_GOT:' + input + '\\r\\n');
      process.stdout.write(('01234567890123456789012345678901234567890123456789\\r\\n').repeat(600));
      process.stdout.write('P8_FINAL_DRAIN\\r\\n', () => process.exit(23));
    });
  `)
  try {
    const target = store.start(initial)
    let output = ''
    const decoder = new TextDecoder()
    const collect = (data: Uint8Array) => { output = (output + decoder.decode(data, { stream: true })).slice(-128 * 1024) }
    const detach = store.observe(target, collect)
    await until(() => output.includes('P8_READY:1:1:1:1:72x18:1') && output.includes('P8_STDERR'), 'child did not confirm PTY fds, size and root')
    detach()
    const wrong = { id: target.id, generation: 'a-stale-generation' }
    expect(store.send(wrong, encoder.encode('wrong'))).toBe(false)
    expect(store.resize(wrong, resized)).toBe(false)
    expect(store.stop(wrong)).toBe(false)
    expect(store.capture(wrong)).toBeUndefined()
    expect(store.resize(target, resized)).toBe(true)
    const captureText = () => new TextDecoder().decode(store.capture(target)?.bytes)
    await until(() => captureText().includes('P8_RESIZED:101x31'), 'child did not see exact resize')
    expect(store.getSnapshot()).toMatchObject([{ id: target.id, generation: target.generation, state: 'running' }])
    output = ''
    let firstHistorical: boolean | undefined
    const detachAgain = store.observe(target, (data, historical) => {
      firstHistorical ??= historical
      collect(data)
    })
    expect(firstHistorical).toBe(true)
    expect(output).toContain('P8_READY:1:1:1:1:72x18:1')
    expect(output).toContain('P8_RESIZED:101x31')
    expect(store.send(target, encoder.encode('P8_input_42!'))).toBe(true)
    await until(() => store.getSnapshot()[0]?.state === 'exited', 'real child did not exit')
    expect(store.getSnapshot()[0]).toMatchObject({ exitCode: 23, cleanup: 'confirmed' })
    expect(output).toContain('P8_GOT:P8_input_42!')
    expect(output).toContain('P8_FINAL_DRAIN')
    expect(captureText()).toContain('P8_FINAL_DRAIN')
    expect(store.stop(target)).toBe(false)
    expect(store.forget(target)).toBe(true)
    detachAgain()
  } finally {
    await store.close()
    rmSync(root, { force: true, recursive: true })
  }
}, 15_000)

test.skipIf(!supportedOS)('real Bun PTY: explicit Stop and owner close reap only their own children', async () => {
  expect(canUseTaskTerminals()).toBe(true)
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'openbuff-task-stop-')))
  const store = launch(root, `
    process.stdout.write('P8_WAITING\\r\\n');
    setInterval(() => {}, 1000);
  `)
  try {
    const first = store.start(initial)
    const second = store.start(initial)
    const started = () => [first, second].every((target) =>
      new TextDecoder().decode(store.capture(target)?.bytes).includes('P8_WAITING'))
    await until(started, 'owned children did not start')
    expect(store.stop({ id: first.id, generation: second.generation })).toBe(false)
    expect(store.stop(first)).toBe(true)
    await until(() => store.getSnapshot()[0]?.state === 'exited', 'explicit stop did not reap the first child')
    expect(store.getSnapshot()[0]).toMatchObject({ cleanup: 'confirmed', notice: expect.stringMatching(/descendants/i) })
    expect(store.getSnapshot()[1]).toMatchObject({ generation: second.generation, state: 'running' })
    await store.close()
    expect(store.getSnapshot()[1]).toMatchObject({ generation: second.generation, state: 'exited', cleanup: 'confirmed' })
  } finally {
    await store.close()
    rmSync(root, { force: true, recursive: true })
  }
}, 15_000)
