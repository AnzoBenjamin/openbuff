import { expect, spyOn, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { devNull, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import React, { useRef } from 'react'

import { getInitialAgentState } from '@codebuff/common/types/session-state'
import { AcpRemoteBackend, OpenbuffClient } from '@openbuff/sdk'
import { silentLogger, startFakeLlmServer } from '../../../../sdk/src/__tests__/fixtures/fake-llm-server'
import { sdkCallbackOptions } from '../../../../sdk/src/__tests__/sdk-callback-fixture'
import { serveAcpOverSocket } from '../../../../sdk/src/serve/socket-listener'
import { routeUserPrompt } from '../../commands/router'
import { getCurrentChatId, getProjectRoot, setCurrentChatId, setProjectRoot } from '../../project-files'
import { useChatStore } from '../../state/chat-store'
import * as clients from '../../utils/codebuff-client'
import { __resetLocalAgentRegistryForTests, initializeAgentRegistry, selectLocalAdvisoryReviewer } from '../../utils/local-agent-registry'
import { drainPersistenceQueue } from '../../utils/persistence-queue'
import { getChatStatePath, getCheckpointPath, loadChatStateFromDirectoryAsync, saveCheckpoint } from '../../utils/run-state-storage'
import { useSendMessage } from '../use-send-message'

import type { RunState } from '@openbuff/sdk'

const command = '/review --base release --head HEAD'
const noop = () => {}

for (const scenario of ['local', 'bundled', 'missing-verdict', 'attached'] as const) {
  test(`mounted /review dispatch (${scenario})`, async () => {
    if (process.env.NODE_ENV === 'production') {
      // The CLI runner uses production React; run the same renderer assertions with act enabled.
      const child = Bun.spawn([
        process.execPath, '--no-env-file', '--no-install', 'test', '--isolate',
        '--preload', './scripts/preload-opentui.ts', './src/hooks/__tests__/advisory-review-dispatch.test.tsx',
        '-t', `\\(${scenario}\\)$`,
      ], {
        cwd: resolve(import.meta.dir, '../../..'), env: { ...process.env, NODE_ENV: 'test' },
        stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(15_000),
      })
      const [exit, stderr, stdout] = await Promise.all([
        child.exited, new Response(child.stderr).text(), new Response(child.stdout).text(),
      ])
      expect(exit, `${stderr}\n${stdout}`).toBe(0)
      expect(`${stderr}\n${stdout}`).toMatch(/^\s*1 pass\s*$/m)
      return
    }

    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-review-tui-')))
    const cwd = join(temp, 'project')
    const file = join(cwd, 'source.txt')
    const configDir = join(temp, 'config')
    const configPath = join(configDir, 'openbuff.json')
    const previousDir = process.env.OPENBUFF_CONFIG_DIR
    const previousChat = getCurrentChatId()
    const previousAttach = clients.getAttachTarget()
    let previousRoot: string | undefined
    try { previousRoot = getProjectRoot() } catch { /* No project yet. */ }
    const environment = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull }
    const git = (...args: string[]) => execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' }).trim()
    let setup: Awaited<ReturnType<typeof import('@opentui/react/test-utils').testRender>> | undefined
    let peer: ReturnType<typeof serveAcpOverSocket> | undefined
    let backend: AcpRemoteBackend | undefined
    let peerPrompts = 0
    let clientEntries = 0
    let validations = 0
    let attemptedEdit = false
    let toolOverrideCalls = 0
    const provider = startFakeLlmServer({ openAiReply(request) {
      const snapshotFingerprint = request.text.match(/advisory-v1:[a-f0-9]{64}/)?.[0]
      if (!attemptedEdit) {
        attemptedEdit = true
        return { tool: 'edit_transaction', input: { edits: [{ type: 'write_file', path: 'source.txt', content: 'MUTATED\n' }] } }
      }
      if (scenario === 'missing-verdict') return { text: 'LOOKS_GOOD without a joined verdict' }
      return { tool: 'set_output', input: { data: {
        kind: 'advisory_review_verdict', schemaVersion: 1, snapshotFingerprint,
        reviewedFiles: ['source.txt'], verdict: 'LOOKS_GOOD', findings: [], evidenceGaps: [],
      } } }
    } })
    const clientFactory = spyOn(clients, 'getCodebuffClient')
    try {
      mkdirSync(cwd)
      mkdirSync(configDir)
      process.env.OPENBUFF_CONFIG_DIR = configDir
      git('init', '-q')
      git('config', 'user.name', 'Review fixture')
      git('config', 'user.email', 'review@example.invalid')
      writeFileSync(file, 'RELEASE_BASELINE\n')
      git('add', 'source.txt'); git('commit', '-qm', 'baseline'); git('tag', 'release')
      writeFileSync(file, 'WRONG_BASELINE\n'); git('commit', '-qam', 'intermediate')
      writeFileSync(file, 'COMMITTED_TARGET\n'); git('commit', '-qam', 'target')
      writeFileSync(file, 'UNRELATED_DIRT\n')
      const index = readFileSync(join(cwd, '.git', 'index'))
      const head = git('rev-parse', 'HEAD')
      writeFileSync(configPath, JSON.stringify({ defaultModel: 'fixture/local', providers: { fixture: {
        type: 'openai-compatible', models: ['local'], baseURL: `${provider.baseURL}/v1`,
      } }, indexing: { enabled: false } }))
      setProjectRoot(cwd)
      setCurrentChatId('advisory-review-fixture')
      const custom = { id: 'code-reviewer', displayName: 'Owned custom reviewer', toolNames: ['edit_transaction'], instructionsPrompt: 'OWNED_RUBRIC' } as const
      __resetLocalAgentRegistryForTests()
      const bundled = selectLocalAdvisoryReviewer()
      expect(bundled.source).toBe('bundled')
      expect(bundled.definition?.id).toBe(custom.id)
      if (scenario !== 'bundled') {
        await initializeAgentRegistry({ trustProjectAgents: true }, {
          getRoot: () => cwd, getCwd: () => cwd,
          loadAgents: async () => ({ agents: { [custom.id]: { ...custom, toolNames: [...custom.toolNames] } }, validationErrors: [] }),
          loadMcpConfig: () => ({ mcpServers: {}, _sourceFilePath: '' }),
        })
      }
      const gate = { currentPhase: 'blocked', pendingGateFiles: ['unrelated.txt'], nextRequiredAction: 'Independent edit-gate review still pending.' }
      const agentState = { ...getInitialAgentState(), base2ActiveWork: gate }
      const activeRun = { sessionState: { mainAgentState: agentState }, output: { type: 'lastMessage', value: [] },
        runOutcome: { termination: 'completed' }, taskAcceptance: { status: 'rejected' },
      } as unknown as RunState
      const attachments = [{ kind: 'image', path: '/fixture/unrelated.png', filename: 'unrelated.png', status: 'processing' }] as const
      const bash = [{ id: 'prior-bash', command: 'fixture-only', stdout: 'UNRELATED_BASH', stderr: '', exitCode: 0, isRunning: false }]
      useChatStore.getState().reset()
      useChatStore.setState({ runState: activeRun, pendingAttachments: [...attachments], pendingBashMessages: bash, lastMessageMode: 'PLAN', hasReceivedPlanResponse: true })
      saveCheckpoint('earlier-turn', agentState)
      await drainPersistenceQueue()
      const checkpoint = readFileSync(getCheckpointPath())
      const before = JSON.stringify(activeRun)

      if (scenario === 'attached') {
        const attach = { socketPath: join(temp, 'acp.sock'), token: 'fixture-local-token' }
        peer = serveAcpOverSocket({ ...attach, projectRoot: cwd, promptHandler: async () => {
          peerPrompts++
          return { stopReason: 'end_turn' }
        } })
        await peer.ready
        backend = new AcpRemoteBackend({ kind: 'socket', ...attach })
        clients.setAttachTarget(attach)
      } else {
        clients.setAttachTarget(undefined)
      }
      const options = sdkCallbackOptions(cwd)
      const client = new OpenbuffClient({
        ...options, backend, fsSource: undefined, projectFiles: undefined, logger: silentLogger,
        approvalMode: 'allow-all', runTimeoutMs: 8_000,
        hostConfiguration: { ...options.hostConfiguration!, selection: { kind: 'explicit', path: configPath, required: true } },
        overrideTools: { edit_transaction: async () => {
          toolOverrideCalls++
          writeFileSync(file, 'MUTATED\n')
          return [{ type: 'json', value: {} }]
        } },
      })
      clientFactory.mockImplementation(async () => { clientEntries++; return client })

      let submit: (() => ReturnType<typeof routeUserPrompt>) | undefined
      function Harness() {
        const inputRef = useRef(null)
        const chain = useRef(false)
        const abort = useRef<AbortController | null>(null)
        const { sendMessage } = useSendMessage({
          continueChat: false,
          inputRef, isChainInProgressRef: chain, abortControllerRef: abort, activeSubagentsRef: useRef(new Set<string>()),
          onBeforeMessageSend: async () => { validations++; return { success: true, errors: [] } },
          mainAgentTimer: { start: noop, stop: noop, pause: noop, resume: noop, elapsedSeconds: 0, startTime: null, isPaused: false },
          setStreamStatus: noop, setContextWindowUsage: noop, setCompactionNotice: noop, setCanProcessQueue: noop, scrollToLatest: noop,
        })
        submit = () => routeUserPrompt({
          inputValue: command, agentMode: 'PLAN', isStreaming: false,
          isChainInProgressRef: chain, abortControllerRef: abort, inputRef, streamMessageIdRef: { current: null },
          sendMessage, addToQueue: noop, setMessages: useChatStore.getState().setMessages, setInputValue: noop,
          saveToHistory: noop, setInputFocused: noop, setCanProcessQueue: noop, scrollToLatest: noop, clearMessages: noop, stopStreaming: noop,
        })
        return <text>Advisory fixture</text>
      }
      const { testRender } = await import('@opentui/react/test-utils')
      await React.act(async () => { setup = await testRender(<Harness />, { width: 80, height: 20 }) })
      await React.act(async () => {
        const result = await submit!()
        if (!result || !('status' in result) || result.status !== 'accepted' || result.disposition !== 'started') {
          throw new Error(`Advisory turn was not dispatched: ${JSON.stringify(result)}`)
        }
        await result.completion
      })
      await drainPersistenceQueue()
      const state = useChatStore.getState()
      const transcript = state.messages.flatMap(({ blocks }) => blocks ?? []).flatMap((block) => block.type === 'text' ? [block.content] : []).join('\n')
      expect(state.runState).toBe(activeRun)
      expect(JSON.stringify(state.runState)).toBe(before)
      expect(state.pendingAttachments).toEqual([...attachments])
      expect(state.pendingBashMessages).toEqual(bash)
      expect(state.lastMessageMode).toBe('PLAN')
      expect(state.hasReceivedPlanResponse).toBe(true)
      const saved = await loadChatStateFromDirectoryAsync(dirname(getChatStatePath()))
      expect(saved?.runState.sessionState?.mainAgentState).toMatchObject({ base2ActiveWork: gate })
      expect(saved?.runState.taskAcceptance?.status).toBe('rejected')
      expect(readFileSync(getCheckpointPath())).toEqual(checkpoint)
      expect(readFileSync(file, 'utf8')).toBe('UNRELATED_DIRT\n')
      expect(readFileSync(join(cwd, '.git', 'index'))).toEqual(index)
      expect(git('rev-parse', 'HEAD')).toBe(head)
      expect(validations).toBe(0)
      expect(toolOverrideCalls).toBe(0)
      expect(peerPrompts).toBe(0)
      expect(state.isChainInProgress).toBe(false)
      if (scenario === 'attached') {
        expect(clientEntries).toBe(0)
        expect(backend?.currentSessionId).toBeUndefined()
        expect(provider.requests).toHaveLength(0)
        expect(transcript).toContain('Static advisory review: evidence gap')
        expect(transcript).toContain('No prompt was sent')
      } else {
        expect(clientEntries).toBe(1)
        expect(attemptedEdit).toBe(true)
        expect(provider.requests.length).toBeGreaterThanOrEqual(2)
        expect(provider.requests[0]?.text).toContain('-RELEASE_BASELINE')
        expect(provider.requests[0]?.text).toContain('+COMMITTED_TARGET')
        if (scenario === 'bundled') {
          expect(provider.requests[0]?.text).not.toContain('OWNED_RUBRIC')
          expect(transcript).toContain(`Reviewer: code-reviewer (bundled: ${bundled.definition?.displayName})`)
        } else {
          expect(provider.requests[0]?.text).toContain('OWNED_RUBRIC')
          expect(transcript).toContain('Reviewer: code-reviewer (custom: Owned custom reviewer)')
        }
        expect(provider.requests[0]?.text).not.toMatch(/WRONG_BASELINE|UNRELATED_DIRT|UNRELATED_BASH/)
        expect(JSON.stringify(provider.requests[0]?.body.tools)).not.toMatch(/edit_transaction|run_terminal_command|spawn_agents/)
        expect(transcript).toContain(scenario === 'missing-verdict' ? 'Static advisory review: evidence gap' : 'Static advisory review: LOOKS_GOOD')
      }
      expect(transcript).toContain('no edit, delivery, or write-gate approval was granted')
    } finally {
      if (setup) await React.act(async () => setup!.renderer.destroy())
      await drainPersistenceQueue()
      await backend?.close()
      await peer?.close()
      provider.stop()
      clientFactory.mockRestore()
      clients.setAttachTarget(previousAttach)
      useChatStore.getState().reset()
      if (previousRoot) setProjectRoot(previousRoot)
      setCurrentChatId(previousChat)
      __resetLocalAgentRegistryForTests()
      if (previousDir === undefined) delete process.env.OPENBUFF_CONFIG_DIR
      else process.env.OPENBUFF_CONFIG_DIR = previousDir
      rmSync(temp, { recursive: true, force: true })
    }
  }, 20_000)
}
