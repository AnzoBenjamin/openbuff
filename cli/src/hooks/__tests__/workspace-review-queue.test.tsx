import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import React from 'react'

import * as project from '../../project-files'
import { useChatStore } from '../../state/chat-store'
import * as auth from '../../utils/auth'
import * as runConfigs from '../../utils/create-run-config'
import * as storage from '../../utils/run-state-storage'
import { createWorkspaceSelectionAttachment } from '../../workspace/source-selection'
import { openWorkspaceReviewQueue } from '../../workspace/workspace-review-queue'
import { createWorkspaceReviewRunStore, workspaceReviewRunStateDir } from '../../workspace/workspace-review-run-links'
import { setQueuedPromptDrain } from '../use-exit-handler'
import { createQueuedPromptDrainer } from '../helpers/exit-queue-drain'
import { completedRun, mountRealSend, type Client } from './fixtures/mount-send-queue'

const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test
let owner: string, root: string, profile: string, chatId: string, originalChat: string
let host: Awaited<ReturnType<typeof mountRealSend>>
const revision = 'original-revision', noteId = crypto.randomUUID()
const stored = () => openWorkspaceReviewQueue({ root, profile, chatId }).entries
const capture = () => createWorkspaceSelectionAttachment({
  root, kind: 'changes', revision, text: 'original\r\n+ saved 界\r\n', path: 'file.ts',
  startLine: 1, endLine: 2, truncated: false,
}, 'capture', { root, noteId, revision })!
const run = mock(async (request: Parameters<Client['run']>[0]) => {
  request.onRootRunRegistered?.('sdk-run')
  return completedRun
})

beforeEach(() => {
  originalChat = project.getCurrentChatId()
  owner = mkdtempSync(path.join(tmpdir(), 'openbuff-review-queue-chat-'))
  root = path.join(owner, 'root'); profile = path.join(owner, 'profile'); chatId = 'review-chat'
  mkdirSync(root); mkdirSync(profile)
  project.setCurrentChatId(chatId)
  spyOn(auth, 'getConfigDir').mockReturnValue(profile)
  useChatStore.getState().reset()
  run.mockClear()
})
afterEach(async () => {
  await host?.destroy()
  mock.restore()
  project.setCurrentChatId(originalChat)
  useChatStore.getState().reset()
  rmSync(owner, { recursive: true, force: true })
})

for (const exit of ['abrupt unmount', 'Ctrl-C', '/exit']) {
  renderTest(`${exit} keeps typed review work paused and drains only ordinary history`, async () => {
    host = await mountRealSend(run, undefined, root)
    const original = capture(), history: string[] = []
    await React.act(async () => {
      host.streaming.pauseQueue()
      host.streaming.addToQueue('ordinary first', [], 'DEFAULT')
      expect(host.streaming.hasQueuedReview()).toBe(false)
      host.streaming.addToQueue('  frozen request\n', [original], 'PLAN')
      expect(host.streaming.hasQueuedReview()).toBe(true)
      host.streaming.addToQueue('ordinary last', [], 'DEFAULT')
    })
    const entry = host.streaming.queuedMessages[1]!
    expect(stored()).toEqual([entry])
    const saveToHistory = (value: string) => { history.push(value) }
    if (exit !== 'abrupt unmount') {
      const exited = Promise.withResolvers<void>()
      const stub = spyOn(process, 'exit').mockImplementation((): never => { exited.resolve(); return undefined as never })
      try {
        if (exit === 'Ctrl-C') {
          setQueuedPromptDrain(createQueuedPromptDrainer({
            clearQueue: host.streaming.clearQueue, pushMessageSnapshot() {}, saveToHistory,
          }))
          await React.act(async () => { host.streaming.handleCtrlC() })
          expect(host.streaming.nextCtrlCWillExit).toBe(true)
          expect(host.streaming.queuedMessages).toHaveLength(3)
          await React.act(async () => { host.streaming.handleCtrlC(); await exited.promise })
        } else {
          await React.act(async () => { await host.route('/exit', { saveToHistory }); await exited.promise })
        }
        expect(host.streaming.hasQueuedReview()).toBe(false)
      } finally { setQueuedPromptDrain(undefined); stub.mockRestore() }
    }
    expect(history).toEqual(exit === 'abrupt unmount' ? [] : ['ordinary first', 'ordinary last'])
    await host.destroy()
    useChatStore.getState().reset()
    host = await mountRealSend(run, undefined, root)
    expect(host.streaming.queuePaused).toBe(true)
    expect(host.streaming.hasQueuedReview()).toBe(true)
    expect(host.streaming.queuedMessages).toEqual([entry])
    expect(host.streaming.pausedQueueText).toContain('Resume')
    await React.act(async () => { host.streaming.stopStreaming(); host.streaming.setCanProcessQueue(true) })
    expect(run).not.toHaveBeenCalled()
    expect(stored()).toEqual([entry])
    host.getClient.mockResolvedValue({ options: { cwd: root }, run } as unknown as Client)
    spyOn(runConfigs, 'createRunConfig').mockImplementation(params => ({
      prompt: params.prompt, runAuthority: params.runAuthority, onRootRunRegistered: params.onRootRunRegistered,
    }) as ReturnType<typeof runConfigs.createRunConfig>)
    await React.act(async () => { host.streaming.resumeQueue() })
    for (let i = 0; i < 100 && (!run.mock.calls.length || host.chain.current); i++)
      await React.act(async () => { await Bun.sleep(10) })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[0].prompt).toContain(`  frozen request\n\n\n[Pasted Text]\n${original.content}`)
    expect(run.mock.calls[0]?.[0].prompt).not.toContain(noteId)
    expect(run.mock.calls[0]?.[0]).toHaveProperty('runAuthority', 'plan')
    expect(host.streaming.hasQueuedReview()).toBe(false)
    expect(stored()).toEqual([])
    const links = await createWorkspaceReviewRunStore(root, workspaceReviewRunStateDir(profile)).list(noteId, revision)
    expect(links).toMatchObject([{ kind: 'run', chatId, runId: 'sdk-run', contentDigest: original.reviewProvenance!.contentDigest }])
  })
}

renderTest('a chat switch during validation revokes admission and keeps the original review', async () => {
  const validating = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  host = await mountRealSend(run, async () => {
    validating.resolve()
    await resume.promise
    return { success: true, errors: [] }
  }, root)
  await React.act(async () => { host.streaming.addToQueue('first chat', [capture()], 'PLAN') })
  await validating.promise
  const saved = stored()
  expect(saved).toHaveLength(1)
  await React.act(async () => {
    project.setCurrentChatId('different-chat')
    resume.resolve()
    await Bun.sleep(10)
  })
  expect(host.streaming.queuedMessages).toEqual([])
  expect(stored()).toEqual(saved)
  expect(run).not.toHaveBeenCalled()
  expect(host.getClient).not.toHaveBeenCalled()
})

renderTest('a matching interrupted turn keeps its checkpoint and the recovered review stays paused', async () => {
  const attachment = capture(), content = 'matching review'
  openWorkspaceReviewQueue({ root, profile, chatId }).replace([{
    id: crypto.randomUUID(), content, agentMode: 'PLAN', attachments: [attachment],
  }])
  const original = stored()
  const prompt = `${content}\n\n[Pasted Text]\n${attachment.content}`
  spyOn(storage, 'loadMostRecentChatStateAsync').mockResolvedValue({
    chatId, runState: completedRun, messages: [{ id: 'previous', variant: 'user', content: prompt }],
  } as NonNullable<Awaited<ReturnType<typeof storage.loadMostRecentChatStateAsync>>>)
  spyOn(storage, 'loadCheckpoint').mockReturnValue({
    checkpointTurnId: 'previous', checkpointTime: 1,
    mainAgentState: { messageHistory: [{ role: 'user', content: prompt }] },
  } as unknown as storage.TurnCheckpoint)
  project.setCurrentChatId('bootstrap')
  host = await mountRealSend(run, undefined, root, true)
  host.getClient.mockResolvedValue({ options: { cwd: root }, run } as unknown as Client)
  expect(host.streaming.queuedMessages).toEqual(original)
  expect(host.streaming.queuePaused).toBe(true)
  await React.act(async () => { host.streaming.resumeQueue() })
  for (let i = 0; i < 50 && !host.streaming.queuePaused; i++) await React.act(async () => { await Bun.sleep(5) })
  expect(host.streaming.queueError).toContain('interrupted turn')
  expect(host.streaming.queuePaused).toBe(true)
  expect(host.streaming.queuedMessages).toEqual(original)
  expect(stored()).toEqual(original)
  expect(storage.clearCheckpoint).not.toHaveBeenCalled()
  expect(run).not.toHaveBeenCalled()
})

renderTest('a refused private prompt stays in the composer and out of ordinary history', async () => {
  host = await mountRealSend(run, undefined, root)
  const inputValue = 'API_KEY=sensitive', attachment = capture()
  const saveToHistory = mock((_text: string) => {})
  host.chain.current = true
  await React.act(async () => {
    useChatStore.getState().setInputValue({ text: inputValue, cursorPosition: inputValue.length, lastEditDueToNav: false }, [attachment])
    expect(await host.route(inputValue, { saveToHistory })).toMatchObject({ status: 'rejected' })
  })
  expect(saveToHistory).not.toHaveBeenCalled()
  expect(useChatStore.getState().inputValue).toBe(inputValue)
  expect(useChatStore.getState().pendingAttachments).toEqual([attachment])
  expect(stored()).toEqual([])
  expect(host.streaming.hasQueuedReview()).toBe(false)
  expect(run).not.toHaveBeenCalled()
})

renderTest('a rejected direct send after composer edits catches park refusal cleanly without crashing or pausing an empty queue', async () => {
  let rejectValidate!: () => void
  const gate = new Promise<void>(resolve => { rejectValidate = resolve })
  host = await mountRealSend(run, async () => {
    await gate
    return { success: false, errors: [{ id: 'blocked', message: 'blocked' }] }
  }, root)
  const inputValue = 'API_KEY=sensitive', attachment = capture()
  let pendingRoute!: ReturnType<typeof host.route>
  await React.act(async () => {
    useChatStore.getState().setInputValue({ text: inputValue, cursorPosition: inputValue.length, lastEditDueToNav: false }, [attachment])
    pendingRoute = host.route(inputValue)
  })
  await React.act(async () => {
    useChatStore.getState().setInputValue({ text: 'follow-up draft', cursorPosition: 15, lastEditDueToNav: false })
  })
  rejectValidate()
  let result!: Awaited<typeof pendingRoute>
  await React.act(async () => { result = await pendingRoute })
  expect(result).toEqual({ status: 'rejected', reason: 'review-queue-refused', retryable: false })
  expect(useChatStore.getState().inputValue).toBe('follow-up draft')
  expect(host.streaming.queuePaused).toBe(false)
  expect(stored()).toEqual([])
  expect(useChatStore.getState().messages.some(m => m.content.includes('Rejected prompt could not be parked'))).toBe(true)
})

renderTest('a refused retry and a failed edit restore settled bytes without sending or dropping the request', async () => {
  host = await mountRealSend(run, undefined, root)
  const file = { kind: 'file' as const, id: 'file', path: 'file.ts', filename: 'file.ts',
    isDirectory: false, content: 'previous capture', status: 'ready' as const }
  await React.act(async () => {
    host.streaming.pauseQueue()
    host.streaming.addToQueue('preserved', [capture(), file], 'PLAN')
  })
  const saved = stored(), id = saved[0]!.id!
  await React.act(async () => {
    expect(host.streaming.updateQueuedAttachment(id, file.id, { ...file, status: 'processing' })).toBe(true)
    expect(host.streaming.updateQueuedAttachment(id, file.id, { ...file, content: 'API_KEY=sensitive' })).toBe(false)
    expect(host.streaming.hasQueuedAttachmentReads()).toBe(false)
    expect(host.streaming.updateQueuedMessage(id, { content: 'API_KEY=sensitive' })).toBe(false)
  })
  expect(host.streaming.queueError).toContain('could not be saved')
  expect(host.streaming.queuedMessages).toEqual(saved)
  expect(stored()).toEqual(saved)
  expect(run).not.toHaveBeenCalled()
})

renderTest('edits, cancellation, undo, retry and refusal keep the exact surviving revisions', async () => {
  host = await mountRealSend(run, async () => ({ success: false, errors: [] }), root)
  const file = { kind: 'file' as const, id: 'file', path: 'file.ts', filename: 'file.ts',
    isDirectory: false, content: 'file bytes', status: 'ready' as const }
  await React.act(async () => {
    host.streaming.pauseQueue()
    host.streaming.addToQueue('first', [capture(), file], 'DEFAULT')
    host.streaming.addToQueue('second', [capture()], 'PLAN')
  })
  const [first, second] = host.streaming.queuedMessages
  await React.act(async () => {
    host.streaming.updateQueuedMessage(first!.id!, { content: 'edited', agentMode: 'PLAN' })
    host.streaming.moveQueuedMessage(first!.id!, 1)
    host.streaming.cancelQueuedMessages([second!.id!])
    expect(stored()).toMatchObject([{ content: 'edited', agentMode: 'PLAN' }])
    host.streaming.undoQueueRemoval()
    host.streaming.updateQueuedAttachment(first!.id!, file.id, { ...file, status: 'processing' })
    expect(stored()[1]!.attachments[1]).toEqual(file)
    host.streaming.cancelQueuedAttachmentRetry(first!.id!, file.id, host.streaming.getQueuedAttachmentRevision(first!.id!, file.id))
    host.streaming.removeQueuedAttachment(second!.id!, 'capture')
    expect(stored()).toHaveLength(1)
    host.streaming.undoQueuedAttachmentRemoval()
    host.streaming.resumeQueue()
  })
  for (let i = 0; i < 50 && !host.streaming.queuePaused; i++) await React.act(async () => { await Bun.sleep(5) })
  expect(host.streaming.queuePaused).toBe(true)
  expect(stored()).toEqual(host.streaming.queuedMessages)
  expect(stored().map(item => item.content)).toEqual(['second', 'edited'])
  expect(run).not.toHaveBeenCalled()
  project.setCurrentChatId('another')
  await React.act(async () => { host.streaming.resumeQueue() })
  expect(host.streaming.queuedMessages).toEqual([])
  expect(stored()).toHaveLength(2)
})
