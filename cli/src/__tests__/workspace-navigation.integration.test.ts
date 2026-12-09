import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { AcpSessionData, CoordinationHost, openServedConversationStore, runServe } from '@openbuff/sdk'

import { getProjectStorageKey } from '../project-files'

const tmux = Bun.which('tmux')
const terminalTest = test.skipIf(process.platform !== 'linux' || tmux === null)

async function waitFor<T>(read: () => T, matches: (value: T) => boolean, what: string) {
  const deadline = performance.now() + 7_000
  for (;;) {
    const value = read()
    if (matches(value)) return value
    if (performance.now() >= deadline) throw new Error(`Did not see ${what}:\n${value}`)
    await Bun.sleep(40)
  }
}

terminalTest.each(['dark', 'light'] as const)('Workspace switches and restores local chats without a provider request in %s theme', async (theme) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-workspace-')))
  const cwd = join(root, 'project')
  const foreignCwd = join(root, 'foreign')
  const profile = join(root, 'profile')
  const runtime = join(root, 'runtime')
  const home = join(root, 'home')
  const providerPath = join(root, 'provider.json')
  const artifacts = process.env.OPENBUFF_WORKSPACE_TERMINAL_ARTIFACT_DIR
  const socket = join(root, 'tmux.sock')
  const entry = resolve(import.meta.dir, '../index.tsx')
  const pane = 'workspace:0.0'
  const requests: string[] = []
  const provider = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch(request) {
      requests.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ error: 'Navigation must not use the provider.' }, { status: 500 })
    },
  })
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: home,
    XDG_RUNTIME_DIR: runtime,
    OPENBUFF_CONFIG_DIR: profile,
    OPENBUFF_PROVIDER_CONFIG: providerPath,
    OPENBUFF_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
    OPEN_TUI_THEME: theme,
    TERM: 'tmux-256color',
  }
  function tmuxCommand(args: string[], required = true) {
    const result = Bun.spawnSync([tmux!, '-f', '/dev/null', '-S', socket, ...args], { env })
    if (required && !result.success)
      throw new Error(`tmux ${args[0]} failed: ${result.stderr.toString()}`)
    return result.stdout.toString()
  }
  const capture = () => tmuxCommand(['capture-pane', '-p', '-t', pane])
  const start = (width: number, height: number, ...args: string[]) => tmuxCommand([
    'new-session', '-d', '-s', 'workspace', '-c', cwd, '-x', String(width), '-y', String(height),
    process.execPath, '--no-env-file', '--no-install', entry, ...args,
  ])
  const close = () => tmuxCommand(['kill-session', '-t', 'workspace'])
  const press = (...keys: string[]) => tmuxCommand(['send-keys', '-t', pane, ...keys])
  const see = (text: string, absent?: string) => waitFor(capture,
    (frame) => frame.includes(text) && (!absent || !frame.includes(absent)), text)
  const isWorkspace = 'Workspace ·'
  const first = 'Workspace fixture: alpha'
  const alphaTail = 'Restored alpha transcript tail'
  const second = 'Workspace fixture: beta'
  const foreign = 'Foreign-worktree conversation'
  const draft = 'Unsent alpha draft'
  let relay: ReturnType<typeof startRelay> | undefined
  function startRelay() {
    return Bun.spawn([process.execPath, '--no-env-file', '--no-install', entry, '--openbuff-local-coordination'],
      { cwd: profile, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  }
  try {
    for (const path of [cwd, foreignCwd, profile, runtime, home]) mkdirSync(path, { mode: 0o700 })
    if (artifacts) mkdirSync(artifacts, { recursive: true })
    writeFileSync(providerPath, JSON.stringify({
      defaultModel: 'fixture/test',
      providers: { fixture: { type: 'openai-compatible', models: ['test'], baseURL: `${provider.url}v1` } },
    }))
    for (const [worktree, id, content] of [[cwd, 'alpha', first], [cwd, 'beta', second], [foreignCwd, 'beta', foreign]]) {
      const dir = join(profile, 'projects', getProjectStorageKey(worktree), 'chats', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'chat-state.json'), JSON.stringify({
        version: 1,
        runState: { runOutcome: { termination: 'completed' } },
        messages: [{ id, variant: 'user', content, timestamp: new Date(0).toISOString() },
          ...(id === 'alpha' ? [
            { id: 'alpha-citation', variant: 'ai', content: 'See `browse-me.ts:1` for the workspace source.', isComplete: true, timestamp: new Date(0).toISOString() },
            ...Array.from({ length: 70 }, (_, index) => ({
              id: `old-${index}`, variant: 'user', content: `Older saved line ${index}`, timestamp: new Date(0).toISOString(),
            })),
            { id: 'alpha-tail', variant: 'user', content: alphaTail, timestamp: new Date(0).toISOString() },
          ] : [])],
      }))
    }
    // Directory modification time is the local saved-session recency order.
    const chats = join(profile, 'projects', getProjectStorageKey(cwd), 'chats')
    utimesSync(join(chats, 'beta'), new Date(1000), new Date(1000))
    utimesSync(join(chats, 'alpha'), new Date(2000), new Date(2000))
    mkdirSync(join(chats, 'newest-but-empty'))
    // Own the exact process rather than leaving a detached automatically started relay.
    relay = startRelay()
    const endpoint = join(profile, 'state', 'coordination', 'standalone', 'endpoint')
    await waitFor(() => existsSync(endpoint), Boolean, 'the relay endpoint')
    start(112, 26, '--continue', 'alpha')
    await see(alphaTail, isWorkspace)
    // The restored follow-to-bottom animation is asynchronous; wait for it
    // to settle before sending a manual paging key so CI cannot race the
    // initial follow intent.
    await Bun.sleep(250)
    press('PageUp')
    await see('Latest', alphaTail)
    await Bun.sleep(250) // Capture the settled manual-scroll anchor, not an animation frame.
    const reading = await see('Latest', alphaTail)
    const readingLines = reading.match(/Older saved line \d+/g)
    expect(readingLines?.length).toBeGreaterThan(0)
    press('F2')
    await see('Q Quick Open')
    press('F3')
    await see('Local Changes')
    press('F4')
    const returnedReading = await see('Latest', alphaTail)
    expect(returnedReading.match(/Older saved line \d+/g)).toEqual(readingLines)
    press('F8')
    await see('Agents ·')
    press('Escape')
    await waitFor(capture, (frame) => frame.includes('Latest') &&
      !frame.includes('Agents ·') && !frame.includes(alphaTail), 'the earlier transcript after Agents closes')
    press('PageDown')
    await see(alphaTail, isWorkspace)
    tmuxCommand(['send-keys', '-l', '-t', pane, '/workspace'])
    await see('/workspace')
    await Bun.sleep(120)
    press('Enter')
    await see(isWorkspace)
    expect(await see(second)).not.toContain(foreign)
    press('Escape')
    await see(alphaTail, isWorkspace)
    tmuxCommand(['send-keys', '-l', '-t', pane, draft])
    await see(draft)
    press('Left', 'Left', 'Left', 'Left', 'Left')
    // Exercise the new repository destinations with an unrelated draft intact.
    // Files opens one captured source and returns through the exact parent.
    writeFileSync(join(cwd, 'browse-me.ts'), 'export const WORKSPACE_SOURCE = 42\n')
    const initGit = Bun.spawnSync(['git', 'init', '--quiet', '--template='], { cwd })
    expect(initGit.exitCode).toBe(0)
    press('C-p'); await see('Search commands or files')
    tmuxCommand(['send-keys', '-l', '-t', pane, 'Answer citations'])
    await see('Inspect source locations'); press('Enter'); await see('Enter Preview source')
    press('Enter'); await see('WORKSPACE_SOURCE'); await see('Current source')
    press('Escape'); await see('Enter Preview source', 'WORKSPACE_SOURCE')
    press('Escape'); await see(draft, 'Enter Preview source')
    press('F7')
    await see(isWorkspace)
    press('f')
    await see('Q Quick Open')
    press('r') // The earlier Files visit is retained; observation refresh is explicit.
    await see('browse-me.ts')
    for (let attempt = 0; attempt < 12 && !capture().includes('› browse-me.ts'); attempt++) {
      press('Down')
      await Bun.sleep(50)
    }
    expect(capture()).toContain('› browse-me.ts')
    press('Enter')
    await see('WORKSPACE_SOURCE')
    press('v')
    await see('Selecting lines 1–1')
    press('a')
    press('Escape') // Cancel selection without dropping the captured attachment.
    await Bun.sleep(160)
    press('e')
    await see('Editing · browse-me.ts')
    tmuxCommand(['send-keys', '-l', '-t', pane, 'X'])
    await see('Modified')
    expect(readFileSync(join(cwd, 'browse-me.ts'), 'utf8')).toBe('export const WORKSPACE_SOURCE = 42\n')
    press('C-s')
    await waitFor(() => readFileSync(join(cwd, 'browse-me.ts'), 'utf8'), text => text === 'Xexport const WORKSPACE_SOURCE = 42\n', 'saved edited disk bytes')
    await see('Saved · exact disk basis verified')
    expect(readFileSync(join(cwd, 'browse-me.ts'), 'utf8')).toBe('Xexport const WORKSPACE_SOURCE = 42\n')
    press('C-z')
    await see('Modified')
    expect(readFileSync(join(cwd, 'browse-me.ts'), 'utf8')).toBe('Xexport const WORKSPACE_SOURCE = 42\n')
    press('C-s')
    await waitFor(() => readFileSync(join(cwd, 'browse-me.ts'), 'utf8'), text => text === 'export const WORKSPACE_SOURCE = 42\n', 'saved undo disk bytes')
    await see('Saved · exact disk basis verified')
    expect(readFileSync(join(cwd, 'browse-me.ts'), 'utf8')).toBe('export const WORKSPACE_SOURCE = 42\n')
    press('Escape') // Edit → read.
    await see('Read-only · browse-me.ts')
    // Search opens a retained tab; real terminal Alt-arrows restore exact file history.
    writeFileSync(join(cwd, 'history-next.ts'), 'export const HISTORY_NEXT = 7\n')
    press('Tab', 'q')
    await see('Quick Open')
    await see('Scanned') // Wait for the focused query input and initial inventory to settle.
    await Bun.sleep(120)
    tmuxCommand(['send-keys', '-l', '-t', pane, 'history-next.ts'])
    await see('› history-next.ts')
    press('Enter')
    await see('Read-only · history-next.ts')
    press('M-Left')
    await see('Read-only · browse-me.ts')
    press('M-Right')
    await see('Read-only · history-next.ts')
    press('C-w')
    await see('Read-only · browse-me.ts')
    press('Escape') // Detail → list.
    await Bun.sleep(160)
    press('Escape') // Files → Workspace.
    await see(isWorkspace)
    press('g')
    await see('Local Changes')
    press('r')
    await see('untracked · ? · browse-me.ts')
    for (let attempt = 0; attempt < 16 && !capture().includes('› untracked · ? · browse-me.ts'); attempt++) {
      press('Down')
      await Bun.sleep(50)
    }
    expect(capture()).toContain('› untracked · ? · browse-me.ts')
    press('Enter')
    await see('WORKSPACE_SOURCE')
    press('Escape')
    await Bun.sleep(160)
    press('Escape')
    await see(isWorkspace)
    press('Escape')
    await see(draft, isWorkspace)
    await see('1 attachments')
    tmuxCommand(['send-keys', '-l', '-t', pane, 'X'])
    await see(`${draft.slice(0, -5)}X${draft.slice(-5)}`)
    press('BSpace', 'End')
    await see(draft)
    for (const [width, height] of [[60, 18], [80, 24], [100, 30], [120, 32], [160, 40]]) {
      tmuxCommand(['resize-window', '-t', 'workspace:0', '-x', String(width), '-y', String(height)])
      press('F2')
      await see('browse-me.ts')
      if (width === 160) {
        await see('F5 Focus chat')
        press('F5')
        await see('F5 Focus files')
      }
      press('F4')
      const frame = await waitFor(capture, view => view.includes(draft) && view.includes('1 attachments') &&
        !view.includes('Browse ·') && !view.includes('F5 Focus'), `settled Chat frame at ${width}×${height}`)
      if (artifacts) writeFileSync(join(artifacts, `${theme}-${width}x${height}.txt`), frame)
    }
    tmuxCommand(['resize-window', '-t', 'workspace:0', '-x', '112', '-y', '26'])
    press('F7')
    await see(isWorkspace)
    await see(second)
    press('Down', 'Enter', 'Enter')
    expect(await see(second, isWorkspace)).not.toContain(draft)

    tmuxCommand(['resize-window', '-t', 'workspace:0', '-x', '66', '-y', '20'])
    press('F7')
    await see(first)
    press('Down', 'Enter')
    await see(draft, isWorkspace)
    press('F7')
    await see(isWorkspace)
    press('F8')
    await see('Agents ·', isWorkspace)
    press('Escape')
    await see(isWorkspace)
    press('F10')
    await see('Jobs ·', isWorkspace)
    press('Escape')
    await see(isWorkspace)
    await Bun.sleep(160) // Separate two terminal escape sequences at narrow width.
    press('Escape')
    await see(draft, isWorkspace)
    close()

    const settings = join(profile, 'settings.json')
    rmSync(settings, { force: true })
    start(112, 26)
    expect(await see(alphaTail, isWorkspace)).not.toContain(foreign)
    close()

    writeFileSync(settings, JSON.stringify({ landingView: 'workspace' }))
    start(66, 20)
    await see(isWorkspace)
    await see(second)
    press('Enter') // Open the already selected, restored conversation.
    await see(alphaTail, isWorkspace)
    expect(requests).toEqual([])
  } finally {
    tmuxCommand(['kill-server'], false)
    if (relay?.exitCode === null) {
      relay.kill('SIGTERM')
      if (await Promise.race([relay.exited.then(() => false), Bun.sleep(1_000).then(() => true)]))
        relay.kill('SIGKILL')
      await relay.exited
    }
    provider.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
}, 45_000)

test.skipIf(process.platform !== 'linux' || tmux === null || !process.geteuid)(
  'Attached Workspace reattaches only the exact saved seat across a listener restart', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'ob-attached-')))
    const cwd = join(root, 'project')
    const profile = join(root, 'profile')
    const home = join(root, 'home')
    const runtime = join(root, 'runtime')
    const history = join(profile, 'served')
    const socket = join(root, 'serve.sock')
    const tmuxSocket = join(root, 'tmux.sock')
    const providerPath = join(root, 'provider.json')
    const preload = join(root, 'loopback-only.js')
    const entry = resolve(import.meta.dir, '../index.tsx')
    const ownerModule = resolve(import.meta.dir, '../utils/coordination.ts')
    const pane = 'attached:0.0'
    const token = 'attached-workspace-fixture-token'
    const chatId = 'fixture-chat'
    const otherChatId = 'other-chat'
    const decoys = ['Wrong local transcript', 'Wrong other transcript']
    const draft = 'Unsent attached draft'
    const draftInComposer = new RegExp(`^\\s*(?:│ )?${draft}(?:[▍█▏│ ]|$)`, 'm')
    const workspace = 'Workspace ·'
    const reattached = 'Reattached to the saved session.'
    const env = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_RUNTIME_DIR: runtime,
      TMPDIR: root,
      OPENBUFF_CONFIG_DIR: profile,
      OPENBUFF_PROVIDER_CONFIG: providerPath,
      OPENBUFF_TELEMETRY: '0',
      DO_NOT_TRACK: '1',
      TERM: 'tmux-256color',
    }
    let providerRequests = 0
    let modelRuns = 0
    const provider = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch() {
        providerRequests++
        return Response.json({ error: 'Workspace navigation must not use a provider.' }, { status: 500 })
      },
    })
    const opened: string[] = []
    // The real host uses open() both when provisioning a seat and when it
    // loads a saved seat with valid proof. Record IDs only, not credentials.
    class ObservedHost extends CoordinationHost {
      override open(id: string, label?: string) {
        const seat = super.open(id, label)
        opened.push(seat.id)
        return seat
      }
    }
    const start = () => runServe({
      client: { async run() { modelRuns++; throw new Error('Unexpected navigation turn.') } },
      sessionData: new AcpSessionData(),
      projectRoot: cwd,
      transport: { kind: 'socket', socketPath: socket, token },
      openCoordinationHost: () => new ObservedHost({ path: join(profile, 'mailbox.json') }),
      openConversationStore: () => openServedConversationStore(history),
    })
    const ownerRecords = async (...expectedIds: string[]) => {
      // Run in the isolated profile without mutating the test runner's env or
      // moving the possession proof across child stdio (even on failure).
      const child = Bun.spawn([process.execPath, '--no-env-file', '--no-install', '-e', `
        import { AcpRemoteBackend } from '@openbuff/sdk'
        import { coordinationOwnerStore } from ${JSON.stringify(ownerModule)}
        const [socketPath, token, cwd, first, second, ...expected] = process.argv.slice(1)
        for (const [index, chatId] of [first, second].entries()) {
          const store = coordinationOwnerStore(socketPath, cwd, chatId)
          if (expected.length) {
            if (store.read()?.sessionId !== expected[index]) throw new Error('Owner ID changed')
            continue
          }
          const backend = new AcpRemoteBackend({ kind: 'socket', socketPath, token,
            coordinationOwnerStore: () => store, timeoutMs: 2_000 })
          try {
            await backend.prepareSession({ cwd })
            const status = await backend.conversationStatus({ cwd })
            if (!status || status.hasCheckpoint || !backend.currentSessionId ||
                store.read()?.sessionId !== backend.currentSessionId) throw new Error('Expected an owned empty seat')
          } finally { await backend.close() }
        }
      `, '--', socket, token, cwd, chatId, otherChatId, ...expectedIds], {
        cwd: import.meta.dir, env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore',
        timeout: 7_000, killSignal: 'SIGKILL',
      })
      const result = await child.exited
      if (result !== 0) throw new Error(`Could not ${expectedIds.length ? 'verify' : 'seed'} fixture owners (exit ${result}).`)
    }
    const tmuxCommand = (args: string[], required = true) => {
      const result = Bun.spawnSync([tmux!, '-f', '/dev/null', '-S', tmuxSocket, ...args], { env, timeout: 2_000 })
      if (required && !result.success) throw new Error(`tmux ${args[0]} failed: ${result.stderr.toString()}`)
      return result.stdout.toString()
    }
    const capture = () => tmuxCommand(['capture-pane', '-p', '-t', pane]).replace(/[a-f0-9]{64}/gi, '[redacted]')
    const press = (...keys: string[]) => tmuxCommand(['send-keys', '-t', pane, ...keys])
    const checkNoDecoys = (frame: string) => {
      for (const decoy of decoys) expect(frame).not.toContain(decoy)
    }
    const see = async (...labels: string[]) => {
      const frame = await waitFor(capture, (frame) => labels.every((label) => frame.includes(label)), labels.join(' / '))
      checkNoDecoys(frame)
      return frame
    }
    const seeDraft = async () => {
      const frame = await waitFor(capture, (frame) => !frame.includes(workspace) &&
        draftInComposer.test(frame), 'the unchanged unsent draft in chat')
      checkNoDecoys(frame)
    }
    let listener: ReturnType<typeof start> | undefined
    try {
      for (const path of [cwd, profile, home, runtime, history]) mkdirSync(path, { mode: 0o700 })
      const origin = `http://127.0.0.1:${provider.port}`
      writeFileSync(providerPath, JSON.stringify({
        defaultModel: 'fixture/test',
        providers: { fixture: { type: 'openai-compatible', models: ['test'], baseURL: `${origin}/v1` } },
      }))
      writeFileSync(preload, `
        globalThis.fetch = new Proxy(fetch, { apply(target, self, args) {
          const input = args[0]
          const url = new URL(input instanceof Request ? input.url : input)
          if (url.origin !== ${JSON.stringify(origin)}) throw new Error('Non-fixture HTTP request blocked.')
          return Reflect.apply(target, self, args)
        } })
      `)
      for (const [index, id] of [chatId, otherChatId].entries()) {
        const dir = join(profile, 'projects', getProjectStorageKey(cwd), 'chats', id)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'chat-state.json'), JSON.stringify({
          version: 1,
          runState: { runOutcome: { termination: 'completed' } },
          messages: [{ id, variant: 'user', content: decoys[index], timestamp: new Date(0).toISOString() }],
        }))
      }
      listener = start()
      await listener.ready
      await ownerRecords()
      expect(opened).toHaveLength(2)
      const [ownedId, otherId] = opened as [string, string]
      expect(ownedId).not.toBe(otherId)

      tmuxCommand(['new-session', '-d', '-s', 'attached', '-c', cwd, '-x', '112', '-y', '26',
        process.execPath, '--no-env-file', '--no-install', '--preload', preload, entry,
        '--attach', '--serve-socket', socket, '--serve-token', token, '--continue', chatId,
        ';', 'set-option', '-w', '-t', 'attached:0', 'remain-on-exit', 'on'])
      await see('Enter a coding task') // Wait for the chat renderer before sending keys.
      tmuxCommand(['send-keys', '-l', '-t', pane, draft])
      await seeDraft()
      press('F7')
      await see(workspace, 'Current · Unavailable')
      await Bun.sleep(1_200) // Keep browsing across a status polling interval.
      await see(workspace, 'Current · Unavailable')
      expect(opened).toEqual([ownedId, otherId])
      press('r')
      await see(workspace, reattached, 'Current · Ready', 'empty session · no checkpoint')
      expect(opened).toEqual([ownedId, otherId, ownedId])

      // Keep the same TUI (and its draft) open; only the Unix host restarts.
      await listener.close()
      await see(workspace, 'Current · Last seen')
      press('r')
      await see(workspace, 'Saved session unavailable.')
      listener = start()
      await listener.ready
      tmuxCommand(['resize-window', '-t', 'attached:0', '-x', '66', '-y', '20'])
      await see(workspace, 'Current · Last seen')
      await Bun.sleep(1_200)
      await see(workspace, 'Current · Last seen')
      expect(opened).toEqual([ownedId, otherId, ownedId])
      press('r')
      await see(workspace, reattached, 'Current · Ready', 'empty session · no checkpoint')
      press('Escape')
      await seeDraft()
      expect(opened).toEqual([ownedId, otherId, ownedId, ownedId])
      await ownerRecords(ownedId, otherId)
      expect(modelRuns).toBe(0)
      expect(providerRequests).toBe(0)
    } finally {
      try {
        tmuxCommand(['kill-server'], false)
        await listener?.close()
      } finally {
        provider.stop(true)
        rmSync(root, { recursive: true, force: true })
      }
    }
  }, 45_000,
)
