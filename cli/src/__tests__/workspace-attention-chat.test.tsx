import { expect, spyOn, test } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { enableMapSet } from 'immer'
import React from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CoordinationHost, type CoordinationControl } from '@openbuff/sdk'

import { Chat } from '../chat'
import { initializeThemeStore } from '../hooks/use-theme'
import { getCurrentChatId, getProjectRoot, setCurrentChatId, setProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { useOutputReaderStore } from '../state/output-reader-store'
import { usePermissionsStore } from '../state/permissions-store'
import * as clients from '../utils/codebuff-client'
import * as coordination from '../utils/coordination'
import * as readiness from '../utils/openbuff-provider'
import { drainPersistenceQueue } from '../utils/persistence-queue'

enableMapSet()
initializeThemeStore()
const mounted = test.skipIf(process.env.NODE_ENV === 'production' || process.platform === 'win32') // Real durable POSIX coordination host.

mounted('F7 → Next needs me inspects the exact ledger offer/result and returns to the original row, route and draft without dispatch', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'ob-attention-'))), root = join(temp, 'checkout'), profile = join(temp, 'profile')
  mkdirSync(root); mkdirSync(profile, { mode: 0o700 })
  const config = join(profile, 'openbuff.json')
  writeFileSync(config, JSON.stringify({ indexing: { enabled: false } }))
  const file = join(profile, 'ledger.json'), host = new CoordinationHost({ path: file })
  const mine = host.open('my-mailbox', 'My mailbox'), peer = host.open('other-mailbox', 'Peer mailbox')
  for (const port of [mine, peer]) await port.control({ op: 'role', role: 'lead' })
  const invite = await mine.control({ op: 'invite', grants: ['assign'] })
  expect((await peer.control({ op: 'link', code: invite.code! })).status).toBe('ok')
  const offer = async (from: typeof mine, to: typeof peer, text: string) => {
    const response = await from.control({ op: 'task', command: { action: 'offer', peer: to.id, requestId: crypto.randomUUID(), text } })
    expect(response.status).toBe('queued')
    return response.task!.id
  }
  const complete = async (title: string) => {
    const id = await offer(mine, peer, title)
    await peer.control({ op: 'task', command: { action: 'accept', id } })
    const claim = await peer.control({ op: 'task', command: { action: 'claim', id } })
    expect((await peer.control({ op: 'task', command: { action: 'finish', id, token: claim.taskRun!.token, outcome: 'completed', summary: 'Worker report canary' } })).status).toBe('ok')
    return id
  }
  const done = await complete('Check the manifest')
  await Bun.sleep(5) // Distinct completion timestamps even when the ledger is on tmpfs.
  const second = await complete('Check the lockfile')
  const pending = await offer(peer, mine, 'Inspect the import rules\n\nFull offer instructions')
  const before = readFileSync(file)

  const previous = { config: process.env.OPENBUFF_CONFIG_DIR, provider: process.env.OPENBUFF_PROVIDER_CONFIG,
    chat: getCurrentChatId(), attach: clients.getAttachTarget() }
  let previousRoot: string | undefined
  try { previousRoot = getProjectRoot() } catch { /* project not yet initialized */ }
  process.env.OPENBUFF_CONFIG_DIR = profile; process.env.OPENBUFF_PROVIDER_CONFIG = config
  setProjectRoot(root); setCurrentChatId('chat-attention-only'); clients.setAttachTarget(undefined)
  usePermissionsStore.getState().close(); useOutputReaderStore.getState().close(); useChatStore.getState().reset()
  const calls: CoordinationControl[] = []
  let delayDetail: Promise<void> | undefined
  let insertOfferOnSnapshot = false
  let pauseSnapshot: Promise<void> | undefined
  const access = spyOn(coordination, 'observeLocalCoordination').mockImplementation(async chat => {
    expect(chat).toBe('chat-attention-only')
    return { readOnly: false, port: { ...mine, async control(req, signal) {
      calls.push(req)
      if (req.op === 'task' && req.command.action === 'detail' && delayDetail) await delayDetail
      const result = await mine.control(req, signal)
      if (req.op === 'snapshot' && pauseSnapshot) await pauseSnapshot
      if (insertOfferOnSnapshot && req.op === 'snapshot' && result.snapshot) {
        const offered = result.snapshot.tasks!.find(task => task.id === pending)!
        return { ...result, snapshot: { ...result.snapshot, tasks: [...result.snapshot.tasks!,
          { ...offered, id: 'later-offer', status: 'offered' as const }] } }
      }
      return result
    } } }
  })
  const standalone = spyOn(coordination, 'hasStandaloneCoordination').mockReturnValue(true)
  const setupMailbox = spyOn(coordination, 'getLocalCoordination').mockRejectedValue(new Error('No fresh mailbox during navigation'))
  const client = spyOn(clients, 'getCodebuffClient').mockRejectedValue(new Error('No model dispatch during navigation'))
  const ready = spyOn(readiness, 'getOpenbuffProviderReadiness').mockReturnValue({ ok: true })
  const query = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  let setup: Awaited<ReturnType<typeof testRender>> | undefined
  try {
    await React.act(async () => {
      setup = await testRender(<QueryClientProvider client={query}><Chat authStatus="ok" continueChat={false} initialPrompt={null}
        inputRef={{ current: null }} headerContent={null} fileTree={[]} /></QueryClientProvider>, { width: 90, height: 24 })
      useChatStore.getState().setInputValue({ text: 'unsent choice', cursorPosition: 5, lastEditDueToNav: false })
      useChatStore.getState().addPendingAttachment({ id: 'kept', kind: 'text', content: 'keep', charCount: 4, preview: 'keep' })
    })
    const ui = setup!
    const press = (...keys: string[]) => React.act(async () => { for (const key of keys) ui.mockInput.pressKey(key); await Bun.sleep(35) })
    const see = async (label: string) => {
      let frame = ''
      for (let attempt = 0; attempt < 60; attempt++) {
        await React.act(async () => { await Bun.sleep(15); await ui.renderOnce() })
        frame = ui.captureCharFrame()
        if (frame.includes(label)) return frame
      }
      throw new Error(`Missing ${label}:\n${frame}`)
    }
    const f7 = '\x1b[18~', f8 = '\x1b[19~', esc = '\x1b'
    await press(f8); await see('Agents ·')
    await press(f7); await see('T Next needs me · Offer: Inspect the import rules')
    await press('\x1b[B'); await see('› Linked ·')
    const detailCount = () => calls.filter(req => req.op === 'task').length
    await React.act(async () => {
      useChatStore.getState().setAskUserState({ toolCallId: 'preemption', questions: [{ question: 'Interrupt attention?', options: ['Yes', 'No'] }], selectedAnswers: [-1], otherTexts: [''] })
      ui.mockInput.pressKey('t'); ui.mockInput.pressArrow('up')
    })
    await see('Interrupt attention?')
    expect(useOutputReaderStore.getState().request).toBeNull()
    expect(detailCount()).toBe(0)
    await React.act(async () => useChatStore.getState().setAskUserState(null))
    await see('› Linked ·')

    // Let the exact read finish after navigating away and back. No late reader appears.
    const release = Promise.withResolvers<void>()
    delayDetail = release.promise
    // Checking owns Workspace input immediately. Batched Enter/selection cannot operate the old session list.
    await press('t', '\x1b[A', '\r'); expect(detailCount()).toBe(1)
    await see('› Linked ·')
    await press(esc); await see('Agents ·'); await press(f7); await see('T Next needs me · Offer')
    await React.act(async () => { delayDetail = undefined; release.resolve() })
    expect(useOutputReaderStore.getState().request).toBeNull()

    // Even a decision which opens and closes before React paints invalidates a pending jump.
    const interrupted = Promise.withResolvers<void>()
    delayDetail = interrupted.promise
    await press('t'); expect(detailCount()).toBe(2)
    await React.act(async () => {
      usePermissionsStore.getState().open()
      usePermissionsStore.getState().close()
      delayDetail = undefined; interrupted.resolve()
    })
    expect(useOutputReaderStore.getState().request).toBeNull()
    await press('t', 't'); await see('Incoming assignment offer')
    expect(detailCount()).toBe(3)
    expect(useOutputReaderStore.getState().request?.document?.text).toContain(`Task: ${pending}`)
    expect(await see('Full offer instructions')).toContain('Status at open: offered')
    await press(esc); await see('› Linked ·')
    expect(readFileSync(file)).toEqual(before)

    // A mouse press begun on the offer cannot open the result that replaces it.
    const position = (frame: string, label: string) => {
      const lines = frame.split('\n'), y = lines.findIndex(line => line.includes(label))
      expect(y).toBeGreaterThanOrEqual(0)
      return [lines[y]!.indexOf(label), y] as const
    }
    const point = position(await see('T Next needs me · Offer'), 'T Next')
    await React.act(async () => ui.mockMouse.pressDown(...point))
    // Only this explicit fixture action changes the offer. Inspecting it did not.
    await React.act(async () => { await mine.control({ op: 'task', command: { action: 'accept', id: pending } }) })
    const accepted = readFileSync(file)
    await see('T Next needs me · Result: Check the manifest')
    await React.act(async () => ui.mockMouse.release(...point))
    expect(useOutputReaderStore.getState().request).toBeNull()
    await press('b'); await see('T Next needs me · Assignment: Check the manifest')
    insertOfferOnSnapshot = true
    await press('t'); await see('This observation changed')
    expect(useOutputReaderStore.getState().request).toBeNull()
    insertOfferOnSnapshot = false
    const paused = Promise.withResolvers<void>()
    pauseSnapshot = paused.promise
    await press('t')
    await see('Checking exact evidence')
    await React.act(async () => {
      usePermissionsStore.getState().open()
      usePermissionsStore.getState().close()
      pauseSnapshot = undefined
      paused.resolve()
    })
    expect(useOutputReaderStore.getState().request).toBeNull()
    await press(esc); await see('T Next needs me · Result: Check the manifest')
    await press('b'); await see('T Next needs me · Assignment: Check the manifest')
    await press('t'); await see('Completed assignment report')
    expect(useOutputReaderStore.getState().request?.document?.text).toContain(`Task: ${done}`)
    await press(esc); await see('T Next needs me · Assignment: Check the lockfile')
    await press(esc)
    const frame = await see('T Next needs me · Result: Check the lockfile')
    await React.act(async () => ui.mockMouse.click(...position(frame, 'T Next')))
    expect(await see('Completed assignment report')).toContain('Worker report canary')
    expect(useOutputReaderStore.getState().request?.document?.text).toContain(`Task: ${second}`)
    await press(esc); await see('No new assignment results or waiting offers')
    await press(esc); await see('Agents ·'); await press(f7); await see('No new assignment results or waiting offers')
    await press('t'); expect(useOutputReaderStore.getState().request).toBeNull()
    await press(esc); await see('Agents ·'); await press(esc)
    expect(useChatStore.getState()).toMatchObject({ inputValue: 'unsent choice', cursorPosition: 5, pendingAttachments: [{ id: 'kept' }] })
    expect(readFileSync(file)).toEqual(accepted)
    expect(calls.every(req => req.op === 'wait' || req.op === 'snapshot' || req.op === 'task' && req.command.action === 'detail' && req.command.id === pending)).toBe(true)
    expect(setupMailbox).not.toHaveBeenCalled()
    expect(client).not.toHaveBeenCalled()
  } finally {
    if (setup) await React.act(async () => setup!.renderer.destroy())
    query.clear(); await drainPersistenceQueue()
    ready.mockRestore(); client.mockRestore(); setupMailbox.mockRestore(); standalone.mockRestore(); access.mockRestore()
    clients.setAttachTarget(previous.attach); setCurrentChatId(previous.chat); if (previousRoot) setProjectRoot(previousRoot)
    useOutputReaderStore.getState().close(); usePermissionsStore.getState().close(); useChatStore.getState().reset()
    if (previous.config === undefined) delete process.env.OPENBUFF_CONFIG_DIR; else process.env.OPENBUFF_CONFIG_DIR = previous.config
    if (previous.provider === undefined) delete process.env.OPENBUFF_PROVIDER_CONFIG; else process.env.OPENBUFF_PROVIDER_CONFIG = previous.provider
    rmSync(temp, { recursive: true, force: true })
  }
}, 15_000)
