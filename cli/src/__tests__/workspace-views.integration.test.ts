import { expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { inspectDockWorktree, openWorktreeDock } from '../workspace/worktree-dock'
import { getProjectStorageKey } from '../project-files'

const tmux = Bun.which('tmux')

test.skipIf(process.platform !== 'linux' || !tmux)('dock round trip and process restart retain the exact workspace without submitting a request', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ob-retain-')))
  const [a, b, profile, home] = ['alpha-project', 'beta-project', 'profile', 'home'].map(part => join(dir, part)) as [string,string,string,string]
  for (const path of [a, b, profile, home]) mkdirSync(path, { mode: 0o700 })
  const socket = join(dir, 'session.sock'), pane = 'journey:0.0'
  const entry = resolve(import.meta.dir, '../binary-entry.ts')
  const command = process.env.OPENBUFF_WORKSPACE_TEST_BINARY ? [process.env.OPENBUFF_WORKSPACE_TEST_BINARY] : [process.execPath, '--no-env-file', '--no-install', entry]
  let requests = 0
  const provider = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { requests++; return new Response(null, { status: 500 }) } })
  const env = { HOME: home, PATH: process.env.PATH!, TERM: 'tmux-256color', OPENBUFF_TELEMETRY: '0',
    OPENBUFF_CONFIG_DIR: profile, OPENBUFF_PROVIDER_CONFIG: join(profile, 'openbuff.json'), XDG_RUNTIME_DIR: home }
  const run = (...args: string[]) => {
    const result = Bun.spawnSync([tmux!, '-S', socket, '-f', '/dev/null', ...args], { env })
    if (!result.success) throw new Error(result.stderr.toString())
    return result.stdout.toString()
  }
  const press = (...keys: string[]) => run('send-keys', '-t', pane, ...keys)
  const text = (value: string) => run('send-keys', '-l', '-t', pane, value)
  const frame = () => run('capture-pane', '-p', '-t', pane)
  async function see(...tokens: string[]) {
    const until = performance.now() + 10000
    do {
      const screen = frame()
      if (tokens.every(token => screen.includes(token))) return screen
      await Bun.sleep(50)
    } while (performance.now() < until)
    throw new Error(`Expected ${tokens.join(', ')} in frame\n${frame()}`)
  }
  const launch = (program = command) => run('new-session', '-d', '-s', 'journey', '-c', a, '-x', '128', '-y', '34', ...program, '--cwd', a)
  async function switchRoot(label: string) {
    press('F7'); await see('B Workboard'); press('b'); await see('D Dock'); press('d'); await see('Worktree dock', label)
    press('Down'); if (label === 'beta-project') press('Down')
    await see('› ' + label); press('Enter'); await see('Open this exact worktree?', label); press('y')
  }
  let relay: ReturnType<typeof Bun.spawn> | undefined
  try {
    writeFileSync(env.OPENBUFF_PROVIDER_CONFIG, JSON.stringify({ indexing: { enabled: false }, defaultModel: 'fixture/test',
      providers: { fixture: { type: 'openai-compatible', models: ['test'], baseURL: `${provider.url}v1` } } }))
    writeFileSync(join(a, 'example.ts'), 'const FIRST = 1\nconst SECOND = 2\n')
    const chat = join(profile, 'projects', getProjectStorageKey(a), 'chats', 'alpha-chat')
    mkdirSync(chat, { recursive: true })
    writeFileSync(join(chat, 'chat-state.json'), JSON.stringify({ version: 1, runState: { runOutcome: { termination: 'completed' } },
      messages: [{ id: 'saved', variant: 'user', content: 'original transcript', timestamp: new Date(0).toISOString() }] }))
    const dock = openWorktreeDock(profile)
    dock.add(inspectDockWorktree(a)); dock.add(inspectDockWorktree(b))
    relay = Bun.spawn([...command, '--openbuff-local-coordination'], { cwd: profile, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    const deadline = performance.now() + 8000
    while (!existsSync(join(profile, 'state', 'coordination', 'standalone', 'endpoint')) && performance.now() < deadline) await Bun.sleep(40)
    launch(); await see('original transcript', 'F2 Files')
    text('keep this'); await see('keep this'); press('Left','Left','Left','Left')
    press('F2'); await see('example.ts')
    for (let step = 0; step < 12 && !frame().includes('› example.ts'); step++) { press('Down'); await Bun.sleep(60) }
    await see('› example.ts'); press('Enter'); await see('const SECOND')
    press('Down', 'v'); await see('Selecting lines 2'); press('a'); press('Escape'); await Bun.sleep(150)
    press('e'); await see('Editing'); text('X'); await see('Modified'); press('Escape'); await see('Read-only')
    press('F4'); await see('1 attachments', 'keep this')
    await switchRoot('beta-project'); await see('Modified editor buffers'); press('k')
    const beta = await see('beta-project', 'F2 Files', 'Agents (F8)')
    expect(beta).not.toContain('keep this'); expect(beta).not.toContain('original transcript')
    text('separate draft'); await see('separate draft')
    await switchRoot('alpha-project'); await see('original transcript', 'keep this', '1 attachments')
    text('Y'); await see('keep Ythis'); press('F2'); await see('example.ts', 'Modified', 'SECOND')
    press('F7'); await see('R Saved views'); press('r'); await see('Saved workspace views'); press('s'); await see('Workspace view saved.', '1 tabs')
    // Simulate losing the UI process, then recover explicitly in a fresh process.
    const pid = Number(run('display-message', '-p', '-t', pane, '#{pane_pid}').trim())
    expect(pid).toBeGreaterThan(1); process.kill(pid, 'SIGKILL')
    const until = performance.now() + 5000
    while (Bun.spawnSync([tmux!, '-S', socket, 'has-session', '-t', 'journey'], { env }).success && performance.now() < until) await Bun.sleep(50)
    // An older CLI can read its original editor drafts without knowing the
    // additive workspace view table. Do not accept a restore or save on it.
    const rollback = process.env.OPENBUFF_WORKSPACE_ROLLBACK_BINARY
    if (rollback) {
      launch([rollback]); await see('original transcript', 'F2 Files')
      press('F2'); await see('example.ts'); press('F6'); await see('Files actions', 'Recover drafts (')
      for (let step = 0; step < 30 && !frame().includes('› Recover drafts'); step++) {
        press('Down'); await Bun.sleep(70)
      }
      await see('› Recover drafts'); press('Enter')
      await see('Recover editor drafts', 'example.ts')
      expect(readFileSync(join(a, 'example.ts'), 'utf8')).toBe('const FIRST = 1\nconst SECOND = 2\n')
      run('kill-session', '-t', 'journey')
    }
    writeFileSync(join(a, 'example.ts'), 'external revision\n')
    launch(); await see('original transcript'); press('F7'); await see('R Saved views'); press('r'); await see('1 tabs', '1 attachments'); press('Enter')
    await see('example.ts', 'Modified', 'Disk changed', 'SECOND'); press('F4'); await see('keep Ythis', '1 attachments')
    text('Z'); await see('keep YZthis'); expect(readFileSync(join(a, 'example.ts'), 'utf8')).toBe('external revision\n')
    expect(requests).toBe(0)
  } finally {
    Bun.spawnSync([tmux!, '-S', socket, 'kill-server'], { env })
    relay?.kill(); await relay?.exited; provider.stop(true)
    rmSync(dir, { recursive: true, force: true })
  }
}, 90000)
