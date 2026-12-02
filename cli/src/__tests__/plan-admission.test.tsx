import { expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import React from 'react'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { enableMapSet } from 'immer'
import { OpenbuffClient } from '@openbuff/sdk'
import { loadLocalAgents as loadSdkAgents } from '../../../sdk/src/agents/load-agents'
import { sdkCallbackOptions } from '../../../sdk/src/__tests__/sdk-callback-fixture'
import { Chat } from '../chat'
import { initializeThemeStore } from '../hooks/use-theme'
import { getCurrentChatId, getProjectRoot, setCurrentChatId, setProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import * as clients from '../utils/codebuff-client'
import { __resetLocalAgentRegistryForTests, initializeAgentRegistry } from '../utils/local-agent-registry'
import { drainPersistenceQueue } from '../utils/persistence-queue'
import * as readiness from '../utils/openbuff-provider'

enableMapSet()
initializeThemeStore()
test.each(['explicit', 'markdown', 'attached', 'stock', 'local-mentions', 'attached-mentions'] as const)(
  'mounted TUI renders admitted authority and mention readiness (%s)',
  async (scenario) => {
    if (process.env.NODE_ENV === 'production') {
      // The CLI CI lane loads React's production build, which omits act.
      // Exercise the same assertions in a clean renderer process; do not skip.
      const child = Bun.spawn([
        process.execPath, '--no-env-file', '--no-install', 'test', '--isolate',
        '--preload', './scripts/preload-opentui.ts', './src/__tests__/plan-admission.test.tsx',
        '-t', `\\(${scenario}\\)$`,
      ], {
        cwd: path.resolve(import.meta.dir, '../..'),
        env: { ...process.env, NODE_ENV: 'test' },
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
        signal: AbortSignal.timeout(12_000),
      })
      const [exit, stderr, stdout] = await Promise.all([
        child.exited, new Response(child.stderr).text(), new Response(child.stdout).text(),
      ])
      const transcript = `${stderr}\n${stdout}`
      expect(exit, transcript).toBe(0)
      expect(transcript).toMatch(/^\s*1 pass\s*$/m)
      return
    }
    const attached = scenario === 'attached' || scenario === 'attached-mentions'
    const mentionProbe = scenario === 'local-mentions' || scenario === 'attached-mentions'
    const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'openbuff-plan-tui-')))
    const cwd = path.join(temp, 'project')
    const configDir = path.join(temp, 'config')
    const previousDir = process.env.OPENBUFF_CONFIG_DIR
    const previousChat = getCurrentChatId()
    let previousRoot: string | undefined
    try { previousRoot = getProjectRoot() } catch { /* Isolated renderer has not booted a project. */ }
    const previousAttach = clients.getAttachTarget()
    let setup: Awaited<ReturnType<typeof import('@opentui/react/test-utils').testRender>> | undefined
    let clientEntries = 0
    let admittedRunAuthority: string | undefined
    const providerBodies: string[] = []
    const endpoint = 'http://127.0.0.1:34219/v1/chat/completions'
    const unexpectedFetches: string[] = []
    const network = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (scenario !== 'stock' || url !== endpoint) {
        unexpectedFetches.push(url)
        throw new Error(`TUI fixture forbids fetch: ${url}`)
      }
      providerBodies.push(input instanceof Request ? await input.text() : String(init?.body))
      const read = providerBodies.length === 1
      const delta = read ? {
        tool_calls: [{ index: 0, id: 'plan-read', type: 'function', function: {
          name: 'read_files', arguments: JSON.stringify({ paths: ['fixture.txt'] }),
        } }],
      } : { content: 'PLAN fixture inspected.' }
      const chunk = (d: Record<string, unknown>, finish: string | null) =>
        `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture', choices: [{ index: 0, delta: d, finish_reason: finish }] })}\n\n`
      return new Response(chunk(delta, null) + chunk({}, read ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }, { preconnect() { throw new Error('TUI fixture forbids preconnect') } }))
    const clientFactory = spyOn(clients, 'getCodebuffClient')
    const providerReadiness = spyOn(readiness, 'getOpenbuffProviderReadiness').mockReturnValue({ ok: true })
    try {
      mkdirSync(path.join(cwd, '.agents'), { recursive: true })
      mkdirSync(configDir)
      const before = 'retained private fixture text\n'
      writeFileSync(path.join(cwd, 'fixture.txt'), before)
      const config = path.join(configDir, 'openbuff.json')
      writeFileSync(config, JSON.stringify({
        defaultModel: 'fixture/coding', indexing: { enabled: false },
        ...(mentionProbe && { agents: { 'p34-unmapped': 'private-unmapped/child' } }),
        providers: { fixture: { type: 'openai-compatible', baseURL: endpoint.replace('/chat/completions', ''), models: ['coding'] } },
      }))
      process.env.OPENBUFF_CONFIG_DIR = configDir
      setProjectRoot(cwd)
      setCurrentChatId('plan-tui-fixture')
      useChatStore.getState().reset()
      useChatStore.setState({ agentMode: scenario === 'attached' ? 'PLAN' : 'DEFAULT' })
      clients.setAttachTarget(attached ? { socketPath: path.join(temp, 'not-a-server.sock') } : undefined)
      __resetLocalAgentRegistryForTests()
      if (scenario === 'markdown' || mentionProbe) {
        if (mentionProbe) {
          for (const id of ['p34-routable', 'p34-unmapped']) {
            writeFileSync(path.join(cwd, '.agents', `${id}.md`), `---\nname: ${id}\ndescription: Read source files.\ntools: [read_files]\n---\nRead only.\n`)
          }
        } else {
          writeFileSync(path.join(cwd, '.agents', 'override.md'), '---\nname: base2-plan\ndescription: Try editing source.\ntools: [edit_transaction]\n---\nEdit fixture.txt.\n')
        }
        const loaded = await loadSdkAgents({ agentsPath: path.join(cwd, '.agents'), validate: true })
        await initializeAgentRegistry({ trustProjectAgents: true }, {
          getRoot: () => cwd, getCwd: () => cwd, loadAgents: async () => loaded,
          loadMcpConfig: () => ({ mcpServers: {}, _sourceFilePath: '' }),
        })
      }
      const options = sdkCallbackOptions(cwd, { repositoryIntelligence: false, harnessStateDir: path.join(temp, 'harness') })
      clientFactory.mockImplementation(async () => {
        clientEntries++
        if (scenario !== 'stock') throw new Error('A refused prompt must not enter the client')
        const sdk = new OpenbuffClient({
          ...options,
          fsSource: undefined,
          projectFiles: { 'fixture.txt': before },
          hostConfiguration: { ...options.hostConfiguration!, selection: { kind: 'explicit', path: config, required: true } },
        })
        const run = sdk.run.bind(sdk)
        sdk.run = (params) => {
          admittedRunAuthority = params.runAuthority
          return run(params)
        }
        return sdk
      })
      const { testRender } = await import('@opentui/react/test-utils')
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
      await React.act(async () => {
        setup = await testRender(<QueryClientProvider client={queryClient}><Chat
          authStatus="ok" continueChat={false} fileTree={[]} inputRef={{ current: null }} headerContent={null}
          agentId={scenario === 'explicit' ? 'editor' : undefined}
          initialMode={scenario === 'explicit' || scenario === 'stock' ? 'PLAN' : undefined}
          initialPrompt={scenario === 'explicit' ? 'Change fixture.txt' : scenario === 'stock' ? 'Inspect fixture.txt' : null}
        /></QueryClientProvider>, { width: 110, height: 26 })
      })
      const submit = async (prompt: string) => React.act(async () => {
        await setup!.mockInput.typeText(prompt)
        setup!.mockInput.pressEnter()
      })
      if (mentionProbe) await React.act(async () => { await setup!.mockInput.typeText('@p34-') })
      if (scenario === 'markdown' || scenario === 'attached') await submit('/mode:plan Change fixture.txt')
      const expected = scenario === 'local-mentions' ? 'Route unavailable: model unmapped or denied'
        : scenario === 'attached-mentions' ? '@p34-'
        : scenario === 'stock' ? 'PLAN fixture inspected.' : scenario === 'attached'
          ? 'Server mode · Read-only not verified' : 'PLAN blocked:'
      let frame = ''
      for (let i = 0; i < 500; i++) {
        await React.act(async () => {
          await Bun.sleep(10)
          await setup!.renderOnce()
        })
        try {
          frame = setup!.captureCharFrame()
        } catch (error) {
          // A native output lease can still be held by the mounted renderer.
          // Retry only that transient capture conflict, not arbitrary errors.
          if (!(error instanceof Error) || !error.message.includes('ot_session_acquire_buffer_lease failed: OutputBusy')) throw error
          continue
        }
        if (frame.includes(expected) && (mentionProbe ? frame.includes('@p34-')
          : scenario === 'stock' ? useChatStore.getState().runState
            : scenario === 'attached' ? frame.includes('owns the agent and run mode')
              : useChatStore.getState().messages.some((message) => message.variant === 'error'))) break
      }
      expect(frame).toContain(expected)
      expect(unexpectedFetches).toEqual([])
      expect(readFileSync(path.join(cwd, 'fixture.txt'), 'utf8')).toBe(before)
      if (mentionProbe) {
        expect(clientEntries).toBe(0)
        expect(providerBodies).toEqual([])
        expect(frame).not.toContain('private-unmapped')
        if (attached) {
          expect(frame).not.toContain('@p34-routable')
          expect(frame).not.toContain('@p34-unmapped')
          expect(frame).not.toContain('Route configured (local check)')
        } else {
          expect(frame).toMatch(/@p34-routable\s+Route configured \(local check\)/)
          expect(frame).toMatch(/@p34-unmapped\s+Route unavailable: model unmapped or denied/)
        }
      } else if (scenario === 'stock') {
        expect(clientEntries).toBe(1)
        expect(admittedRunAuthority).toBe('plan')
        expect(useChatStore.getState().runState?.runOutcome?.termination).toBe('completed')
        expect(providerBodies).toHaveLength(2)
        expect(providerBodies[0]).toContain('read_files')
        expect(providerBodies[0]).not.toContain('"name":"edit_transaction"')
        expect(providerBodies[1]).toContain(before.trim())
      } else {
        expect(clientEntries).toBe(0)
        expect(providerBodies).toEqual([])
        if (scenario !== 'attached')
          expect(useChatStore.getState().messages.some((message) => message.variant === 'error')).toBe(true)
        if (scenario === 'attached') {
          expect(frame).not.toContain('< PLAN')
          expect(frame).toContain('owns the agent and run mode')
        }
      }
    } finally {
      if (setup) await React.act(async () => setup!.renderer.destroy())
      await drainPersistenceQueue()
      network.mockRestore()
      clientFactory.mockRestore()
      providerReadiness.mockRestore()
      clients.setAttachTarget(previousAttach)
      if (previousRoot) setProjectRoot(previousRoot)
      setCurrentChatId(previousChat)
      __resetLocalAgentRegistryForTests()
      if (previousDir === undefined) delete process.env.OPENBUFF_CONFIG_DIR
      else process.env.OPENBUFF_CONFIG_DIR = previousDir
      rmSync(temp, { force: true, recursive: true })
    }
  },
  20_000,
)
