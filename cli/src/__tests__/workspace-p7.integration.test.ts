import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { getProjectStorageKey } from '../project-files'

// Run: OPENBUFF_TEST_WORKSPACE_P7=1 bun --no-env-file --no-install test ./cli/src/__tests__/workspace-p7.integration.test.ts
// CI discovers integration files too: no server, profile, or Git side effects without opt-in.
const tmux = Bun.which('tmux')
const terminalTest = test.skipIf(process.env.OPENBUFF_TEST_WORKSPACE_P7 !== '1' ||
  process.platform !== 'linux' || tmux === null || Bun.which('git') === null)

async function waitFor<T>(read: () => T, matches: (value: T) => boolean, what: string) {
  const deadline = performance.now() + 7_000
  for (;;) {
    const value = read()
    if (matches(value)) return value
    if (performance.now() >= deadline) throw new Error(`Did not see ${what}:\n${value}`)
    await Bun.sleep(40)
  }
}

terminalTest.each(['dark', 'light'] as const)('P7 real terminal saves independent merge choices without staging in %s theme', async theme => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-p7-')))
  // Evidence deliberately survives disposal of the repository and account directories.
  const artifacts = realpathSync(mkdtempSync(join(tmpdir(), `ob-p7-${theme}-evidence-`)))
  console.log(`P7 ${theme} artifacts: ${artifacts}`)
  const cwd = join(root, 'project'), profile = join(root, 'profile')
  const home = join(root, 'home'), runtime = join(root, 'runtime')
  const providerPath = join(root, 'provider.json'), preload = join(root, 'loopback-only.ts')
  const blockedPath = join(root, 'blocked-http.txt'), socket = join(root, 'tmux.sock')
  const entry = resolve(import.meta.dir, '../index.tsx'), pane = 'p7:0.0'
  const file = 'merge.txt', source = join(cwd, file)
  const draft = 'Unsent P7 draft'
  const gap = Array.from({ length: 10 }, (_, i) => `unchanged separator ${i}\n`).join('')
  const text = (first: string, second: string) => `start\n${first}\n${gap}${second}\nend\n`
  const expected = text('OURS FIRST', 'THEIRS SECOND')
  const requests: string[] = []
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ error: 'P7 browsing and merging must never request a model.' }, { status: 500 })
    },
  })
  // Explicit environment: no inherited provider credentials, native authority, Git settings or real account paths.
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home,
    XDG_CONFIG_HOME: home, XDG_RUNTIME_DIR: runtime, TMPDIR: root,
    OPENBUFF_CONFIG_DIR: profile, OPENBUFF_PROVIDER_CONFIG: providerPath,
    OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1', OPEN_TUI_THEME: theme,
    TERM: 'tmux-256color', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
  }
  function git(...args: string[]) {
    const result = Bun.spawnSync(['git', ...args], { cwd, env, timeout: 3_000 })
    if (!result.success) throw new Error(`fixture git ${args[0]}: ${result.stderr.toString()}`)
    return result.stdout
  }
  function tmuxCommand(args: string[], required = true) {
    const result = Bun.spawnSync([tmux!, '-f', '/dev/null', '-S', socket, ...args], { env, timeout: 2_000 })
    if (required && !result.success) throw new Error(`tmux ${args[0]}: ${result.stderr.toString()}`)
    return result.stdout.toString()
  }
  const capture = () => tmuxCommand(['capture-pane', '-p', '-t', pane])
  const press = (...keys: string[]) => tmuxCommand(['send-keys', '-t', pane, ...keys])
  const see = (...labels: string[]) => waitFor(capture, frame => labels.every(label => frame.includes(label)), labels.join(' / '))
  const literal = (value: string) => tmuxCommand(['send-keys', '-l', '-t', pane, value])
  const record = (name: string, frame = capture()) => writeFileSync(join(artifacts, `${name}.txt`), frame)
  async function resize(width: number, height: number) {
    tmuxCommand(['resize-window', '-t', 'p7:0', '-x', String(width), '-y', String(height)])
    // SIGWINCH is asynchronous; the old title can still match before React lays out the new frame.
    await Bun.sleep(200)
    expect(tmuxCommand(['display-message', '-p', '-t', pane, '#{pane_width}x#{pane_height}']).trim()).toBe(`${width}x${height}`)
  }
  async function selectAction(label: string) {
    press('F6')
    await see('Changes actions')
    // This picker has no search. Observe the actual selected row after each arrow.
    const deadline = performance.now() + 7_000
    for (let step = 0; step < 50; step++) {
      const frame = capture()
      if (frame.includes(`› ${label}`)) {
        record('resolve-action', frame)
        press('Enter')
        return
      }
      if (performance.now() >= deadline) break
      press('Down')
      await Bun.sleep(60)
    }
    throw new Error(`Action never selected: ${label}\n${capture()}`)
  }
  let relay: ReturnType<typeof Bun.spawn> | undefined
  let cliPid: number | undefined
  let outcome = 'failed', failure: string | undefined
  let beforeIndex: Buffer | undefined, beforeStages: Buffer | undefined
  try {
    for (const directory of [cwd, profile, home, runtime]) mkdirSync(directory, { mode: 0o700 })
    const origin = `http://127.0.0.1:${provider.port}`
    writeFileSync(providerPath, JSON.stringify({ defaultModel: 'fixture/test', providers: {
      fixture: { type: 'openai-compatible', models: ['test'], baseURL: `${origin}/v1` },
    } }))
    writeFileSync(blockedPath, '')
    writeFileSync(preload, `
      import { appendFileSync } from 'node:fs'
      globalThis.fetch = new Proxy(fetch, { apply(target, self, args) {
        const input = args[0]
        const url = new URL(input instanceof Request ? input.url : input)
        if (url.origin !== ${JSON.stringify(origin)}) {
          appendFileSync(${JSON.stringify(blockedPath)}, url.origin + '\\n')
          throw new Error('Non-fixture HTTP request blocked.')
        }
        return Reflect.apply(target, self, args)
      } })
    `)
    git('init', '--quiet', '--template=', '--initial-branch=ours')
    git('config', 'user.name', 'P7 Fixture')
    git('config', 'user.email', 'p7@example.invalid')
    git('config', 'core.hooksPath', '/dev/null')
    git('config', 'core.autocrlf', 'false')
    git('config', 'commit.gpgsign', 'false')
    git('config', 'merge.conflictStyle', 'diff3')
    writeFileSync(source, text('BASE FIRST', 'BASE SECOND'))
    writeFileSync(join(cwd, 'context.txt'), 'P7 attachment context\n')
    git('add', '--', file, 'context.txt')
    git('commit', '--quiet', '-m', 'base')
    git('branch', 'theirs')
    writeFileSync(source, text('OURS FIRST', 'OURS SECOND'))
    git('commit', '--quiet', '-am', 'ours')
    git('switch', '--quiet', 'theirs')
    writeFileSync(source, text('THEIRS FIRST', 'THEIRS SECOND'))
    git('commit', '--quiet', '-am', 'theirs')
    git('switch', '--quiet', 'ours')
    const merge = Bun.spawnSync(['git', 'merge', '--no-edit', 'theirs'], { cwd, env, timeout: 3_000 })
    expect(merge.exitCode).toBe(1)
    const conflictBytes = readFileSync(source)
    expect(conflictBytes.toString().match(/^<<<<<<< /gm)).toHaveLength(2)
    beforeIndex = readFileSync(join(cwd, '.git/index'))
    beforeStages = git('ls-files', '--stage', '-z')
    const beforeUnmerged = git('ls-files', '--unmerged', '-z')
    const beforeHead = git('rev-parse', 'HEAD')
    expect(beforeUnmerged.toString().split('\0').filter(Boolean)).toHaveLength(3)
    record('conflict-before', conflictBytes.toString())
    record('stages-before', beforeStages.toString().replaceAll('\0', '\n'))
    const chat = join(profile, 'projects', getProjectStorageKey(cwd), 'chats', 'p7')
    mkdirSync(chat, { recursive: true })
    writeFileSync(join(chat, 'chat-state.json'), JSON.stringify({
      version: 1, runState: { runOutcome: { termination: 'completed' } },
      messages: [{ id: 'p7', variant: 'user', content: 'P7 local merge fixture', timestamp: new Date(0).toISOString() }],
    }))
    relay = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '--preload', preload,
      entry, '--openbuff-local-coordination'], { cwd: profile, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
    await waitFor(() => existsSync(join(profile, 'state/coordination/standalone/endpoint')), Boolean, 'owned relay endpoint')
    tmuxCommand(['new-session', '-d', '-s', 'p7', '-c', cwd, '-x', '120', '-y', '32',
      process.execPath, '--no-env-file', '--no-install', '--preload', preload, entry, '--continue', 'p7'])
    cliPid = Number(tmuxCommand(['display-message', '-p', '-t', pane, '#{pane_pid}']).trim())
    await see('P7 local merge fixture')
    literal(draft)
    await see(draft)
    // Capture a real file attachment before leaving the composer.
    press('F2')
    await see('context.txt')
    for (let step = 0; step < 8 && !capture().includes('› context.txt'); step++) {
      press('Down'); await Bun.sleep(60)
    }
    expect(capture()).toContain('› context.txt')
    press('Enter')
    await see('P7 attachment context')
    press('v')
    await see('Selecting lines 1–1')
    press('a')
    press('Escape')
    await Bun.sleep(160)
    press('F4')
    await see(draft, '1 attachments')

    press('F3')
    await see('Local Changes', 'merge.txt')
    for (const [width, height] of [[60, 18], [80, 24], [100, 30], [160, 40], [120, 32]] as const) {
      await resize(width, height)
      const frame = await see('Local Changes', 'merge.txt')
      record(`changes-${width}x${height}`, frame)
    }
    await selectAction('Resolve three-way conflict')
    await see('Three-way merge', 'block 1/2', '2 unresolved', 'Choose each conflict')
    await waitFor(capture, frame => /^ BASE\s+OURS\s+THEIRS\s+RESULT\s*$/m.test(frame), 'four merge panes at 120×32')
    record('merge-120x32')
    for (const [width, height] of [[80, 24], [100, 30], [160, 40]] as const) {
      await resize(width, height)
      // At 160 columns the shared Chat dock reduces the merge pane below its
      // four-source threshold. Layout follows allocated pane width.
      await waitFor(capture, frame => frame.includes('block 1/2') && /^ RESULT(?:\s|$)/m.test(frame), `merge panes at ${width}×${height}`)
      record(`merge-${width}x${height}`)
    }
    await resize(60, 18)
    await waitFor(capture, frame => frame.includes('block 1/2') && /^ RESULT\s*$/m.test(frame) && !/^ BASE\s+OURS/m.test(frame), 'single result pane at 60×18')
    record('merge-60x18')
    press('o')
    await see('Result updated in memory')
    expect(readFileSync(source)).toEqual(conflictBytes)
    press('n')
    await see('block 2/2')
    press('t')
    await see('THEIRS SECOND')
    expect(readFileSync(source)).toEqual(conflictBytes)
    expect(readFileSync(join(cwd, '.git/index'))).toEqual(beforeIndex)
    await resize(120, 32)
    await see('block 2/2', '0 unresolved')
    record('chosen-120x32')
    press('C-s')
    await waitFor(() => readFileSync(source, 'utf8'), value => value === expected, 'exact Ours-first/Theirs-second saved bytes')
    await see('Worktree saved. Index remains unchanged.')
    expect(readFileSync(source)).toEqual(Buffer.from(expected))
    expect(readFileSync(join(cwd, '.git/index'))).toEqual(beforeIndex)
    expect(git('ls-files', '--stage', '-z')).toEqual(beforeStages)
    expect(git('ls-files', '--unmerged', '-z')).toEqual(beforeUnmerged)
    expect(git('rev-parse', 'HEAD')).toEqual(beforeHead)
    record('saved-120x32')
    record('result', readFileSync(source, 'utf8'))
    await resize(60, 18)
    await see('Worktree saved. Index remains unchanged.', 'THEIRS SECOND')
    await waitFor(capture, frame => /^ RESULT\s*$/m.test(frame), 'saved single result pane')
    record('saved-60x18')
    press('Escape')
    await see('Local Changes')
    press('r')
    await see('conflict', 'merge.txt')
    record('still-unmerged-60x18')
    press('F4')
    await see(draft, '1 attachments')
    literal('X')
    await see(`${draft}X`, '1 attachments')
    press('BSpace')
    await see(draft, '1 attachments')
    record('draft-60x18')
    expect(requests).toEqual([])
    expect(readFileSync(blockedPath, 'utf8')).toBe('')
    outcome = 'passed'
  } catch (error) {
    failure = String(error)
    record('failure', tmuxCommand(['capture-pane', '-p', '-t', pane], false))
    throw error
  } finally {
    tmuxCommand(['kill-server'], false)
    if (cliPid && Number.isSafeInteger(cliPid)) {
      try { process.kill(cliPid, 'SIGTERM') } catch { /* Already reaped by tmux. */ }
    }
    if (relay?.exitCode === null) {
      relay.kill('SIGTERM')
      if (await Promise.race([relay.exited.then(() => false), Bun.sleep(1_000).then(() => true)])) relay.kill('SIGKILL')
      await relay.exited
    }
    provider.stop(true)
    writeFileSync(join(artifacts, 'outcome.json'), JSON.stringify({ theme, outcome, failure, requests,
      blockedHttp: existsSync(blockedPath) ? readFileSync(blockedPath, 'utf8') : '',
      indexUnchanged: beforeIndex && existsSync(join(cwd, '.git/index')) ? readFileSync(join(cwd, '.git/index')).equals(beforeIndex) : null,
      stagesUnchanged: beforeStages ? git('ls-files', '--stage', '-z').equals(beforeStages) : null,
    }, null, 2))
    rmSync(root, { recursive: true, force: true })
    expect(requests).toEqual([])
  }
}, 60_000)
