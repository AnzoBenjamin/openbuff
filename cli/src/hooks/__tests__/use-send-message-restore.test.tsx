import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  mock,
  spyOn,
} from 'bun:test'
import React, { useRef } from 'react'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { useChatInput } from '../use-chat-input'
import { createLaunchIntent, type LaunchIntent } from '../../utils/launch-intent'
import type { RunOptions } from '@openbuff/sdk'

process.env.NEXT_PUBLIC_CB_ENVIRONMENT ??= 'test'
process.env.NEXT_PUBLIC_CODEBUFF_APP_URL ??= 'https://app.codebuff.test'
process.env.NEXT_PUBLIC_SUPPORT_EMAIL ??= 'support@codebuff.test'
process.env.NEXT_PUBLIC_POSTHOG_API_KEY ??= 'phc_test_key'
process.env.NEXT_PUBLIC_POSTHOG_HOST_URL ??= 'https://posthog.codebuff.test'

const { useSendMessage } = await import('../use-send-message')
const { useChatStore } = await import('../../state/chat-store')
const storage = await import('../../utils/run-state-storage')
const project = await import('../../project-files')
const { drainPersistenceQueue } = await import('../../utils/persistence-queue')
const { SessionRestoreScreen } =
  await import('../../components/session-restore-screen')
const { initializeThemeStore } = await import('../use-theme')
const { resetProjectMemoryV2Provider } =
  await import('../../services/memory-v2/provider')
const clients = await import('../../utils/codebuff-client')
const registries = await import('../../services/deferred-registries')
const agents = await import('../../utils/local-agent-registry')
const provider = await import('../../utils/openbuff-provider')
const coordination = await import('../../utils/coordination')
const snapshots = await import('../../utils/turn-snapshots')
const terminal = await import('../../utils/terminal-notify')
initializeThemeStore()

let owned: string,
  previousConfig: string | undefined,
  previousRoot: string | undefined,
  previousChat: string
let setup:
  | Awaited<ReturnType<typeof import('@opentui/react/test-utils').testRender>>
  | undefined
let hook: ReturnType<typeof useSendMessage> | undefined
let validations: number, clientEntries: number, pauses: number, attempts: number
const selected = 'selected-b13-session'
const launchPrompt = 'follow up in the selected chat'
let startupRestore: boolean
let continueChatId: string | undefined
let intent: LaunchIntent | undefined
const claimRecentChat = () => true

beforeEach(() => {
  owned = mkdtempSync(path.join(tmpdir(), 'openbuff-b13-restore-'))
  mkdirSync(path.join(owned, 'project'))
  mkdirSync(path.join(owned, 'config'))
  previousConfig = process.env.OPENBUFF_CONFIG_DIR
  try {
    previousRoot = project.getProjectRoot()
  } catch {
    previousRoot = undefined
  }
  previousChat = project.getCurrentChatId()
  process.env.OPENBUFF_CONFIG_DIR = path.join(owned, 'config')
  project.setProjectRoot(path.join(owned, 'project'))
  project.setCurrentChatId(selected)
  useChatStore.getState().reset()
  useChatStore.setState({
    inputValue: 'draft must survive',
    pendingAttachments: [
      {
        kind: 'text',
        id: 'attachment',
        content: 'retained context',
        preview: 'retained context',
        charCount: 16,
      },
    ] as never,
  })
  validations = 0
  clientEntries = 0
  pauses = 0
  attempts = 0
  startupRestore = false
  continueChatId = selected
  intent = undefined
  hook = undefined
  spyOn(registries, 'whenRegistriesReady').mockResolvedValue(undefined)
  spyOn(clients, 'getCodebuffClient').mockImplementation(async () => {
    clientEntries++
    throw new Error('Restore fixture forbids SDK/provider entry')
  })
})

afterEach(async () => {
  if (setup) {
    await React.act(async () => setup!.renderer.destroy())
    setup = undefined
  }
  await drainPersistenceQueue()
  await resetProjectMemoryV2Provider()
  mock.restore()
  useChatStore.getState().reset()
  if (previousConfig === undefined) delete process.env.OPENBUFF_CONFIG_DIR
  else process.env.OPENBUFF_CONFIG_DIR = previousConfig
  if (previousRoot) project.setProjectRoot(previousRoot)
  project.setCurrentChatId(previousChat)
  rmSync(owned, { recursive: true, force: true })
})

function Harness() {
  const chain = useRef(false),
    paused = useRef(false),
    processing = useRef(false)
  const active = useRef(new Set<string>()),
    abort = useRef<AbortController | null>(null)
  hook = useSendMessage({
    inputRef: useRef(null),
    activeSubagentsRef: active,
    isChainInProgressRef: chain,
    setStreamStatus: () => {},
    setContextWindowUsage: () => {},
    setCompactionNotice: () => {},
    setCanProcessQueue: () => {},
    abortControllerRef: abort,
    onBeforeMessageSend: async () => {
      validations++
      return { success: true, errors: [] }
    },
    mainAgentTimer: {
      start: () => {},
      stop: () => {},
      pause: () => {},
      resume: () => {},
      elapsedSeconds: 0,
      startTime: null,
      isPaused: false,
    } as never,
    scrollToLatest: () => {},
    isQueuePausedRef: paused,
    isProcessingQueueRef: processing,
    pauseQueue: () => {
      pauses++
      paused.current = true
    },
    continueChat: !startupRestore,
    continueChatId: startupRestore ? undefined : continueChatId,
    claimRecentChat: startupRestore ? claimRecentChat : undefined,
  })
  useChatInput({
    initialPrompt: intent?.peekPrompt() ?? null,
    agentMode: 'DEFAULT',
    setAgentMode: () => {},
    separatorWidth: 78,
    isCompactHeight: false,
    isNarrowWidth: false,
    modeWidthAdjustment: 0,
    onSubmitPrompt: () => { attempts++ },
    submitInitialPrompt: async (prompt, mode) => {
      if (!hook!.isInitialPromptReady() || intent?.peekPrompt() !== prompt) return
      attempts++
      const admitted = await hook!.sendMessage({
        content: prompt,
        agentMode: mode,
        attachments: [],
        onAccepted: () => { intent?.claimPrompt(prompt) },
      })
      if (admitted.status === 'accepted' && admitted.disposition === 'started')
        await admitted.completion
    },
  })
  const state = useChatStore((value) => value.sessionRestore)
  return state ? (
    <SessionRestoreScreen
      state={state}
      onRetry={hook.retryRestore}
      onCancel={() => { intent?.discard(); hook!.cancelRestore() }}
    />
  ) : (
    <text>Conversation ready</text>
  )
}

async function mount() {
  const { testRender } = await import('@opentui/react/test-utils')
  await React.act(async () => {
    setup = await testRender(<Harness />, { width: 100, height: 20 })
  })
}
async function settle(predicate: () => boolean) {
  for (let attempt = 0; attempt < 150 && !predicate(); attempt++)
    await React.act(async () => {
      await Bun.sleep(5)
    })
  expect(predicate()).toBe(true)
  await setup!.renderOnce()
}

const savedMessages = [
  {
    id: 'original-message',
    variant: 'user' as const,
    content: 'original retained conversation',
    timestamp: '2026-11-25T00:00:00Z',
  },
]
const savedState = { output: { type: 'lastMessage' as const, value: [] } }

function beginDeferredRestore() {
  const reads: Array<{
    signal?: AbortSignal
    finish: (saved: Awaited<ReturnType<typeof storage.loadMostRecentChatStateAsync>>) => void
  }> = []
  spyOn(storage, 'loadMostRecentChatStateAsync').mockImplementation((_id, signal) => {
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof storage.loadMostRecentChatStateAsync>>>()
    reads.push({ signal, finish: pending.resolve })
    return pending.promise
  })
  return reads
}

function allowSyntheticRun() {
  spyOn(agents, 'loadAgentDefinitions').mockReturnValue([])
  spyOn(provider, 'getOpenbuffProviderReadiness').mockReturnValue({ ok: true })
  spyOn(coordination, 'getLocalCoordination').mockRejectedValue(new Error('No relay in this fixture'))
  spyOn(snapshots, 'createTurnSnapshot').mockResolvedValue({ status: 'unavailable' })
  spyOn(terminal, 'notifyTerminal').mockImplementation(() => {})
  const run = mock(async (_request: RunOptions) => savedState)
  spyOn(clients, 'getCodebuffClient').mockImplementation(async () => {
    clientEntries++
    return { run, options: { cwd: project.getProjectRoot() } } as never
  })
  return run
}

const renderIt = process.env.NODE_ENV === 'production' ? it.skip : it

describe('B13 mounted selected-session recovery', () => {
  renderIt('idle startup restores a usable capture without modifying a newer corrupt capture or sending a turn', async () => {
    startupRestore = true
    storage.saveChatState(savedState, savedMessages)
    await drainPersistenceQueue()
    const savedDir = path.dirname(storage.getChatStatePath())
    utimesSync(savedDir, new Date(0), new Date(0))
    project.setCurrentChatId('corrupt-newer')
    const brokenPath = storage.getChatStatePath()
    writeFileSync(brokenPath, '{broken')
    project.setCurrentChatId('fresh-launch')
    await mount()
    await settle(() => useChatStore.getState().runState !== null)
    expect(project.getCurrentChatId()).toBe(selected)
    expect(existsSync(brokenPath)).toBe(true)
    expect(useChatStore.getState().sessionRestore).toBeNull()
    expect(useChatStore.getState().messages).toEqual(savedMessages)
    expect(useChatStore.getState().inputValue).toBe('draft must survive')
    expect(useChatStore.getState().pendingAttachments).toHaveLength(1)
    expect(validations).toBe(0)
    expect(clientEntries).toBe(0)
  })

  renderIt('idle startup with no capture opens an empty chat instead of a restore error', async () => {
    startupRestore = true
    await mount()
    await settle(() => useChatStore.getState().sessionRestore === null)
    expect(project.getCurrentChatId()).toBe(selected)
    expect(useChatStore.getState().runState).toBeNull()
    expect(useChatStore.getState().inputValue).toBe('draft must survive')
    expect(clientEntries).toBe(0)
  })

  renderIt('bare local continuation skips unusable newer captures without modifying them or sending a turn', async () => {
    continueChatId = undefined
    storage.saveChatState(savedState, savedMessages)
    await drainPersistenceQueue()
    utimesSync(path.dirname(storage.getChatStatePath()), new Date(0), new Date(0))
    project.setCurrentChatId('unusable-newer')
    const brokenPath = storage.getChatStatePath()
    writeFileSync(brokenPath, '{broken')
    project.setCurrentChatId('empty-newer')
    storage.saveChatState(savedState, [])
    await drainPersistenceQueue()
    utimesSync(path.dirname(brokenPath), new Date(1000), new Date(1000))
    utimesSync(path.dirname(storage.getChatStatePath()), new Date(2000), new Date(2000))
    expect(await storage.loadMostRecentChatStateAsync()).toMatchObject({ chatId: 'empty-newer' })
    expect(await storage.loadMostRecentChatStateAsync('')).toBeNull()
    project.setCurrentChatId('fresh-launch')
    await mount()
    await settle(() => useChatStore.getState().runState !== null)
    expect(project.getCurrentChatId()).toBe(selected)
    expect(existsSync(brokenPath)).toBe(true)
    expect(useChatStore.getState().messages).toEqual(savedMessages)
    expect(useChatStore.getState().sessionRestore).toBeNull()
    expect(validations).toBe(0)
    expect(clientEntries).toBe(0)
  })

  renderIt('attached continuation never selects a local capture', async () => {
    spyOn(clients, 'getAttachTarget').mockReturnValue({ socketPath: '/fixture/owned.sock', savedChatId: selected })
    storage.saveChatState(savedState, savedMessages)
    await drainPersistenceQueue()
    await mount()
    await settle(() => useChatStore.getState().sessionRestore === null)
    expect(useChatStore.getState().runState).toBeNull()
    expect(useChatStore.getState().messages).toEqual([])
    expect(project.getCurrentChatId()).toBe(selected)
    expect(clientEntries).toBe(0)
  })

  for (const kind of ['missing', 'corrupt'] as const) {
    renderIt(
      `${kind} selection blocks send before draft/attachment drain and retry restores the actual saved file`,
      async () => {
        project.setCurrentChatId('healthy-neighbor')
        storage.saveChatState(savedState, savedMessages)
        await drainPersistenceQueue()
        project.setCurrentChatId(selected)
        if (kind === 'corrupt') {
          const dir = path.dirname(storage.getChatStatePath())
          for (const file of [
            'chat-state.json',
            'run-state.json',
            'chat-messages.json',
          ])
            writeFileSync(path.join(dir, file), '{invalid')
        }
        await mount()
        await settle(
          () => useChatStore.getState().sessionRestore?.status === 'error',
        )
        const frame = setup!.captureCharFrame()
        expect(frame).toContain('Could not restore the selected session')
        expect(frame).toContain('Retry')
        expect(frame).toContain('Cancel')
        await React.act(async () => {
          await hook!.sendMessage({
            content: 'draft must survive',
            agentMode: 'DEFAULT' as never,
          })
        })
        expect(validations).toBe(0)
        expect(clientEntries).toBe(0)
        expect(useChatStore.getState().messages).toEqual([])
        expect(useChatStore.getState().inputValue).toBe('draft must survive')
        expect(useChatStore.getState().pendingAttachments).toHaveLength(1)
        storage.saveChatState(savedState, savedMessages)
        await drainPersistenceQueue()
        await React.act(async () => setup!.mockInput.pressKey('r'))
        await settle(
          () =>
            useChatStore.getState().sessionRestore === null &&
            useChatStore.getState().runState !== null,
        )
        expect(useChatStore.getState().messages).toEqual(savedMessages)
        expect(useChatStore.getState().runState).toEqual(savedState)
        expect(useChatStore.getState().inputValue).toBe('draft must survive')
        expect(clientEntries).toBe(0)
        expect(project.getCurrentChatId()).toBe(selected)
        expect(setup!.captureCharFrame()).toContain('Conversation ready')
      },
      10_000,
    )
  }

  renderIt('a slow restore keeps the launch prompt pending through failure, and Retry admits it once to the restored chat', async () => {
    const bootstrapChat = 'fresh-launch'
    continueChatId = undefined
    project.setCurrentChatId(bootstrapChat)
    intent = createLaunchIntent(launchPrompt, true)
    const reads = beginDeferredRestore()
    const run = allowSyntheticRun()
    await mount()
    await settle(() => reads.length === 1)
    await React.act(async () => { await Bun.sleep(120) }) // Longer than the old 100 ms launch timer.
    expect(attempts).toBe(0)
    expect(intent.peekPrompt()).toBe(launchPrompt)
    expect(clientEntries).toBe(0)
    await React.act(async () => reads[0]!.finish(null))
    await settle(() => useChatStore.getState().sessionRestore?.status === 'error')
    expect(project.getCurrentChatId()).toBe(bootstrapChat)
    expect(attempts).toBe(0)
    expect(intent.peekPrompt()).toBe(launchPrompt)
    await React.act(async () => setup!.mockInput.pressKey('r'))
    await settle(() => reads.length === 2)
    expect(attempts).toBe(0)
    await React.act(async () => reads[1]!.finish({ runState: savedState, messages: savedMessages, chatId: selected }))
    await settle(() => run.mock.calls.length === 1 && !useChatStore.getState().isChainInProgress)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      workspaceSessionId: selected,
      prompt: launchPrompt,
      previousRun: savedState,
    }))
    expect(project.getCurrentChatId()).toBe(selected)
    expect(useChatStore.getState().messages[0]).toEqual(savedMessages[0])
    expect(useChatStore.getState().pendingAttachments).toHaveLength(1)
    expect(intent.peekPrompt()).toBeNull()
    expect(attempts).toBe(1)
    expect(validations).toBe(1)
    expect(clientEntries).toBe(1)
  }, 10_000)

  renderIt('a completion for a replaced owner cannot overwrite the new chat or start its pending prompt', async () => {
    intent = createLaunchIntent(launchPrompt, true, selected)
    const reads = beginDeferredRestore()
    await mount()
    await settle(() => reads.length === 1)
    await React.act(async () => {
      project.setCurrentChatId('replaced-owner')
      useChatStore.getState().setMessages([{ ...savedMessages[0]!, content: 'new owner transcript' }])
      reads[0]!.finish({ runState: savedState, messages: savedMessages, chatId: selected })
    })
    await settle(() => useChatStore.getState().sessionRestore === null)
    expect(project.getCurrentChatId()).toBe('replaced-owner')
    expect(useChatStore.getState().messages[0]?.content).toBe('new owner transcript')
    expect(useChatStore.getState().runState).toBeNull()
    expect(hook!.isInitialPromptReady()).toBe(false)
    expect(attempts).toBe(0)
    expect(clientEntries).toBe(0)
  })

  renderIt('cancel leaves a fresh composer usable while the discarded capture read is still pending', async () => {
    const reads = beginDeferredRestore()
    await mount()
    await settle(() => reads.length === 1)
    const read = reads[0]!
    try {
      await React.act(async () => setup!.mockInput.pressEscape())
      await settle(() => read.signal?.aborted === true && useChatStore.getState().sessionRestore === null)
      const activeChatId = project.getCurrentChatId()
      expect(activeChatId).not.toBe(selected)
      expect(read.signal?.aborted).toBe(true)
      // The synthetic client deliberately refuses admission once we reach it.
      await React.act(async () => {
        void hook!.sendMessage({ content: 'manual after cancel', agentMode: 'DEFAULT', attachments: [] })
      })
      await settle(() => clientEntries === 1)
      expect(project.getCurrentChatId()).toBe(activeChatId)
      expect(useChatStore.getState().sessionRestore).toBeNull()
    } finally {
      await React.act(async () => {
        read.finish({ runState: savedState, messages: savedMessages, chatId: selected })
      })
    }
  }, 10_000)

  renderIt(
    'cancel aborts an in-flight restore, preserves draft/queue and ignores the late old result',
    async () => {
      intent = createLaunchIntent(launchPrompt, true, selected)
      const reads = beginDeferredRestore()
      await mount()
      await settle(
        () => useChatStore.getState().sessionRestore?.status === 'loading',
      )
      expect(setup!.captureCharFrame()).toContain('Restoring saved session')
      expect(intent.peekPrompt()).toBe(launchPrompt)
      const read = reads[0]!
      await React.act(async () => setup!.mockInput.pressEscape())
      await settle(
        () =>
          read.signal?.aborted === true &&
          useChatStore.getState().sessionRestore === null,
      )
      expect(read.signal?.aborted).toBe(true)
      expect(useChatStore.getState().sessionRestore).toBeNull()
      expect(project.getCurrentChatId()).not.toBe(selected)
      expect(useChatStore.getState().inputValue).toBe('draft must survive')
      expect(useChatStore.getState().pendingAttachments).toHaveLength(1)
      expect(pauses).toBe(1)
      await React.act(async () => {
        read.finish({
          runState: savedState,
          messages: savedMessages,
          chatId: selected,
        })
      })
      expect(useChatStore.getState().messages).toEqual([])
      expect(useChatStore.getState().runState).toBeNull()
      expect(project.getCurrentChatId()).not.toBe(selected)
      expect(intent.peekPrompt()).toBeNull()
      expect(hook!.isInitialPromptReady()).toBe(false)
      expect(attempts).toBe(0)
      expect(clientEntries).toBe(0)
    },
    10_000,
  )
})
