import * as fs from 'fs'
import path from 'path'

import { getProjectDataDir } from '../project-files'
import { logger } from './logger'
import { readSavedChatCapture, readSavedChatCaptureAsync } from './saved-chat-capture'

import type { ChatMessage } from '../types/chat'

export interface ChatHistoryEntry {
  chatId: string
  lastPrompt: string
  timestamp: Date
  messageCount: number
  messageCountKnown?: boolean
  captureUnavailable?: boolean
  terminalOutcome?: string
}

function getChatsDir(): string {
  return path.join(getProjectDataDir(), 'chats')
}

/**
 * Get the first user message from a list of chat messages
 */
function getFirstUserPrompt(messages: ChatMessage[]): string {
  for (const msg of messages) {
    if (msg?.variant === 'user' && typeof msg.content === 'string' && msg.content) {
      // Truncate long prompts
      const content = msg.content.trim()
      if (content.length > 100) {
        return content.slice(0, 97) + '...'
      }
      return content
    }
  }
  return '(empty chat)'
}

interface ChatDirInfo {
  chatId: string
  chatPath: string
  messagesPath: string
  mtime: Date
}

function unavailableEntry(info: ChatDirInfo): ChatHistoryEntry {
  return { chatId: info.chatId, lastPrompt: '(saved capture unavailable · Inspect for recovery)',
    timestamp: info.mtime, messageCount: 0, messageCountKnown: false, captureUnavailable: true }
}

async function mapInBatches<T, R>(
  items: T[],
  batchSize: number,
  mapper: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = []
  for (let index = 0; index < items.length; index += batchSize) {
    if (signal?.aborted) break
    results.push(
      ...(await Promise.all(items.slice(index, index + batchSize).map(mapper))),
    )
  }
  return results
}

/**
 * List all available chats sorted by most recent first
 * @param maxChats - Maximum number of chats to load (default: 500)
 */
export function getAllChats(maxChats: number = 500): ChatHistoryEntry[] {
  try {
    const chatsDir = getChatsDir()

    if (!fs.existsSync(chatsDir)) {
      return []
    }

    const chatDirs = fs.readdirSync(chatsDir)

    // First pass: get mtime for all chat directories (fast, no file reading)
    const chatDirInfos: ChatDirInfo[] = []
    for (const chatId of chatDirs) {
      const chatPath = path.join(chatsDir, chatId)
      try {
        const stat = fs.statSync(chatPath)
        if (!stat.isDirectory()) continue

        chatDirInfos.push({
          chatId,
          chatPath,
          messagesPath: path.join(chatPath, 'chat-messages.json'),
          mtime: stat.mtime,
        })
      } catch {
        // Skip directories we can't stat
      }
    }

    // Sort by mtime first (most recent first)
    chatDirInfos.sort((a, b) => b.mtime.getTime() - a.mtime.getTime())

    // Second pass: only read message content for the top N chats
    const chats: ChatHistoryEntry[] = []
    const chatsToLoad = chatDirInfos.slice(0, maxChats)

    for (const info of chatsToLoad) {
      try {
        const capture = readSavedChatCapture(info.chatPath)
        if (capture.state === 'saved') {
          chats.push({
            chatId: info.chatId,
            lastPrompt: getFirstUserPrompt(capture.messages),
            timestamp: info.mtime,
            messageCount: capture.messages.length,
          })
        } else if (capture.state === 'unavailable') {
          chats.push(unavailableEntry(info))
        }
      } catch (error) {
        logger.debug(
          {
            chatId: info.chatId,
            error: error instanceof Error ? error.message : String(error),
          },
          'Failed to read chat messages',
        )
      }
    }

    return chats
  } catch (error) {
    logger.error(
      { error: error instanceof Error ? error.message : String(error) },
      'Failed to list chats',
    )
    return []
  }
}

export async function getAllChatsAsync(
  maxChats: number = 500,
  signal?: AbortSignal,
  onInitial?: (entries: ChatHistoryEntry[]) => void,
  initialCount = 25,
  onState?: (state: {
    state: 'loaded' | 'partial' | 'unavailable'
    omitted?: number
  }) => void,
): Promise<ChatHistoryEntry[]> {
  const chatsDir = getChatsDir()
  let omitted = 0
  try {
    const chatIds = await fs.promises.readdir(chatsDir)
    const infos = (
      await mapInBatches(
        chatIds,
        32,
        async (chatId): Promise<ChatDirInfo | null> => {
          const chatPath = path.join(chatsDir, chatId)
          try {
            const stat = await fs.promises.stat(chatPath)
            return stat.isDirectory()
              ? {
                  chatId,
                  chatPath,
                  messagesPath: path.join(chatPath, 'chat-messages.json'),
                  mtime: stat.mtime,
                }
              : null
          } catch {
            omitted++
            return null
          }
        },
        signal,
      )
    )
      .filter((info): info is ChatDirInfo => info !== null)
      .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
      .slice(0, maxChats)

    const loadEntries = (items: ChatDirInfo[]) =>
      mapInBatches(
        items,
        16,
        async (info): Promise<ChatHistoryEntry | null> => {
          try {
            const capture = await readSavedChatCaptureAsync(info.chatPath, signal)
            if (capture.state === 'empty') return null
            if (capture.state === 'unavailable') { omitted++; return unavailableEntry(info) }
            const messages = capture.messages
            const lastTurn = messages.findLast((message) => message.variant === 'ai' || message.variant === 'user')
            const terminalOutcome = lastTurn?.variant === 'ai' ? lastTurn.runOutcome?.termination : undefined
            return {
              chatId: info.chatId,
              lastPrompt: getFirstUserPrompt(messages),
              timestamp: info.mtime,
              messageCount: messages.length,
              ...(terminalOutcome && { terminalOutcome }),
            }
          } catch {
            if (signal?.aborted) return null
            omitted++
            return unavailableEntry(info)
          }
        },
        signal,
      )
    const first = onInitial ? infos.slice(0, initialCount) : []
    const initial = await loadEntries(first)
    const valid = (entry: ChatHistoryEntry | null): entry is ChatHistoryEntry =>
      entry !== null
    if (onInitial && !signal?.aborted) onInitial(initial.filter(valid))
    const remaining = await loadEntries(
      onInitial ? infos.slice(initialCount) : infos,
    )
    if (!signal?.aborted)
      onState?.({ state: omitted ? 'partial' : 'loaded', omitted })
    return [...initial, ...remaining].filter(valid)
  } catch (error) {
    // A new profile need not have a chats directory until its first saved turn.
    const missing = (error as NodeJS.ErrnoException)?.code === 'ENOENT'
    if (!signal?.aborted) onState?.({ state: missing ? 'loaded' : 'unavailable' })
    return []
  }
}

/**
 * Delete a saved chat session from local history.
 */
export function deleteChatSession(chatId: string): boolean {
  try {
    const safeChatId = chatId.trim()
    if (
      !safeChatId ||
      safeChatId === '.' ||
      safeChatId === '..' ||
      path.basename(safeChatId) !== safeChatId
    ) {
      logger.warn({ chatId }, 'Refusing to delete invalid chat id')
      return false
    }

    const chatsDir = getChatsDir()
    const chatPath = path.join(chatsDir, safeChatId)

    if (!fs.existsSync(chatPath)) {
      return false
    }

    const stat = fs.statSync(chatPath)
    if (!stat.isDirectory()) {
      logger.warn(
        { chatId, chatPath },
        'Refusing to delete non-directory chat path',
      )
      return false
    }

    fs.rmSync(chatPath, { recursive: true, force: false })
    return true
  } catch (error) {
    logger.error(
      { chatId, error: error instanceof Error ? error.message : String(error) },
      'Failed to delete chat session',
    )
    return false
  }
}

/**
 * Format a timestamp relative to now (e.g., "2 hours ago", "yesterday")
 */
export function formatRelativeTime(date: Date): string {
  const now = new Date()
  const diffMs = now.getTime() - date.getTime()
  const diffSecs = Math.floor(diffMs / 1000)
  const diffMins = Math.floor(diffSecs / 60)
  const diffHours = Math.floor(diffMins / 60)
  const diffDays = Math.floor(diffHours / 24)

  if (diffSecs < 60) {
    return 'just now'
  } else if (diffMins < 60) {
    return `${diffMins}m ago`
  } else if (diffHours < 24) {
    return `${diffHours}h ago`
  } else if (diffDays === 1) {
    return 'yesterday'
  } else if (diffDays < 7) {
    return `${diffDays}d ago`
  } else {
    return date.toLocaleDateString()
  }
}
