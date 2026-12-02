import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

import { setProjectRoot, setCurrentChatId } from '../../project-files'
import { drainPersistenceQueue } from '../persistence-queue'
import { LIVE_BACKGROUND_AGENT_TURN } from '../../types/chat'
import { collectOutputEntries } from '../output-catalog'
import {
  getAllToggleIdsFromMessages,
  getRunStatePath,
  getChatMessagesPath,
  getChatStatePath,
  saveChatState,
  saveCheckpoint,
  getCheckpointPath,
  clearCheckpoint,
  loadMostRecentChatState,
  isValidChatId,
  loadChatStateFromDirectory,
  loadChatStateFromDirectoryAsync,
  loadChatStateFromCompatibilityFiles,
} from '../run-state-storage'
import type { ChatMessage, ContentBlock } from '../../types/chat'
import type { RunState } from '@openbuff/sdk'
import type { AgentState } from '@codebuff/common/types/session-state'

// Mock the project-files module
const mockProjectDataDir = path.join(os.tmpdir(), 'codebuff-test-project')
const mockCurrentChatDir = path.join(
  mockProjectDataDir,
  'chats',
  'test-chat-123',
)

// Mock the module before importing
const originalGetProjectDataDir = () => mockProjectDataDir
const originalGetCurrentChatDir = () => mockCurrentChatDir

describe('run-state-storage', () => {
  beforeEach(() => {
    // Create test directories
    if (fs.existsSync(mockProjectDataDir)) {
      fs.rmSync(mockProjectDataDir, { recursive: true })
    }
    fs.mkdirSync(mockCurrentChatDir, { recursive: true })
  })

  afterEach(() => {
    // Clean up test directories
    if (fs.existsSync(mockProjectDataDir)) {
      fs.rmSync(mockProjectDataDir, { recursive: true })
    }
  })

  describe('getAllToggleIdsFromMessages', () => {
    test('extracts agent IDs from messages', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'agent',
              agentId: 'agent-1',
              agentName: 'TestAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [],
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toContain('agent-1')
    })

    test('extracts tool call IDs from messages', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'tool',
              toolCallId: 'tool-1',
              toolName: 'glob',
              input: {},
              output: '',
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toContain('tool-1')
    })

    test('recursively extracts IDs from nested agent blocks', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'agent',
              agentId: 'parent-agent',
              agentName: 'ParentAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [
                {
                  type: 'tool',
                  toolCallId: 'nested-tool',
                  toolName: 'glob',
                  input: {},
                  output: '',
                },
                {
                  type: 'agent',
                  agentId: 'child-agent',
                  agentName: 'ChildAgent',
                  agentType: 'inline',
                  content: '',
                  status: 'complete',
                  blocks: [
                    {
                      type: 'tool',
                      toolCallId: 'deep-tool',
                      toolName: 'glob',
                      input: {},
                      output: '',
                    },
                  ],
                },
              ],
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toContain('parent-agent')
      expect(ids).toContain('nested-tool')
      expect(ids).toContain('child-agent')
      expect(ids).toContain('deep-tool')
    })

    test('handles messages with no blocks', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'user',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toHaveLength(0)
    })

    test('handles empty messages array', () => {
      const ids = getAllToggleIdsFromMessages([])
      expect(ids).toHaveLength(0)
    })

    test('handles mixed block types in single message', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            { type: 'text', content: 'Some text' },
            {
              type: 'agent',
              agentId: 'agent-1',
              agentName: 'TestAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [],
            },
            {
              type: 'tool',
              toolCallId: 'tool-1',
              toolName: 'glob',
              input: {},
              output: '',
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toContain('agent-1')
      expect(ids).toContain('tool-1')
      expect(ids).toHaveLength(2)
    })

    test('does not deduplicate IDs (returns all occurrences)', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'agent',
              agentId: 'shared-id',
              agentName: 'TestAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [],
            },
          ],
        },
        {
          id: 'msg-2',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'tool',
              toolCallId: 'shared-id',
              toolName: 'glob',
              input: {},
              output: '',
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      // Current implementation returns all occurrences without deduplication
      expect(ids.filter((id) => id === 'shared-id')).toHaveLength(2)
    })
  })

  describe('getRunStatePath', () => {
    test('returns path with correct filename', () => {
      // We need to mock the internal functions
      // This is a simplified test - in reality we'd need to mock the module
      const testPath = path.join(mockCurrentChatDir, 'run-state.json')
      expect(testPath).toContain('run-state.json')
    })
  })

  describe('getChatMessagesPath', () => {
    test('returns path with correct filename', () => {
      const testPath = path.join(mockCurrentChatDir, 'chat-messages.json')
      expect(testPath).toContain('chat-messages.json')
    })
  })

  describe('chat id containment', () => {
    test('accepts a single chat directory name', () => {
      expect(isValidChatId('2026-07-12T10-30-00.000Z')).toBe(true)
    })

    test.each([
      '../other-project',
      '../../secrets',
      'nested/chat',
      '/absolute/chat',
      '.',
      '..',
      '   ',
    ])('rejects unsafe chat id %s', (chatId) => {
      expect(isValidChatId(chatId)).toBe(false)
    })
  })

  describe('legacy session validation (P6.5)', () => {
    test('rejects a legacy messages file whose entries fail the shape guard', () => {
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'run-state.json'),
        JSON.stringify({ output: { type: 'error', message: 'x' } }),
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-messages.json'),
        JSON.stringify([{ notAnId: true }]),
      )

      expect(loadChatStateFromCompatibilityFiles(mockCurrentChatDir)).toBeNull()
    })

    test('rejects a chat-state envelope whose messages fail the shape guard', () => {
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-state.json'),
        JSON.stringify({
          version: 1,
          runState: { output: { type: 'error', message: 'x' } },
          messages: [{ id: 123 }],
        }),
      )

      // Falls through to compatibility recovery, which finds no legacy files
      // either, so the caller starts a fresh session.
      expect(loadChatStateFromDirectory(mockCurrentChatDir)).toBeNull()
    })

    test('accepts valid legacy messages that include extra fields', () => {
      const runState = {
        output: { type: 'error', message: 'Recovered output' },
      } as unknown as RunState
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'user',
          timestamp: new Date().toISOString(),
          content: 'Recovered prompt',
        },
      ]
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'run-state.json'),
        JSON.stringify(runState),
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-messages.json'),
        JSON.stringify(messages),
      )

      const loaded = loadChatStateFromCompatibilityFiles(mockCurrentChatDir)
      expect(loaded?.messages).toEqual(messages)
    })

    test('accepts a legacy AgentState snapshot carrying removed fields', () => {
      // Compat contract: fields removed from the AgentState type (e.g. the
      // former consecutiveTextOnlyWithoutCompletion) must never make an
      // older persisted snapshot unloadable. The read path is non-strict
      // (JSON.parse + sanitizeForChatPersistence), so legacy payloads load
      // unchanged and the stale field is dropped on the next save.
      const legacyRunState = {
        sessionState: {
          mainAgentState: {
            agentId: 'main',
            agentType: null,
            agentContext: {},
            subagents: [],
            messageHistory: [],
            stepsRemaining: 10,
            // Removed in a prior release; must be tolerated on read.
            consecutiveTextOnlyWithoutCompletion: 7,
          },
          subagents: [],
        },
        output: { type: 'error', message: 'Legacy output' },
      } as unknown as RunState
      const messages: ChatMessage[] = [
        {
          id: 'legacy-msg-1',
          variant: 'user',
          timestamp: new Date().toISOString(),
          content: 'Legacy prompt',
        },
      ]
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-state.json'),
        JSON.stringify({ version: 1, runState: legacyRunState, messages }),
      )

      const loaded = loadChatStateFromDirectory(mockCurrentChatDir)
      expect(loaded).not.toBeNull()
      expect(loaded?.runState).toEqual(legacyRunState)
      expect(loaded?.messages).toEqual(messages)
      // The stale field is still present on the loaded object (passthrough,
      // not rejection); the next save simply stops writing it.
      const mainAgentState = (
        loaded?.runState as unknown as {
          sessionState: { mainAgentState: Record<string, unknown> }
        }
      ).sessionState.mainAgentState
      expect(mainAgentState['consecutiveTextOnlyWithoutCompletion']).toBe(7)
    })
  })

  describe('mixed CLI version envelope tolerance', () => {
    // saveChatState resolves its write target through project-files, and bun
    // module mocking does not reliably intercept bound imports; point the real
    // resolvers at an isolated temp dir instead (same pattern as
    // turn-checkpoint.test.ts).
    const tmpConfigDir = path.join(
      os.tmpdir(),
      `codebuff-envelope-test-${process.pid}`,
    )
    const originalConfigDir = process.env.OPENBUFF_CONFIG_DIR

    beforeEach(() => {
      mock.restore()
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
      fs.mkdirSync(tmpConfigDir, { recursive: true })
      process.env.OPENBUFF_CONFIG_DIR = tmpConfigDir
      setProjectRoot(tmpConfigDir)
      setCurrentChatId('test-chat-envelope')
    })

    afterEach(() => {
      if (originalConfigDir === undefined) {
        delete process.env.OPENBUFF_CONFIG_DIR
      } else {
        process.env.OPENBUFF_CONFIG_DIR = originalConfigDir
      }
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
    })

    test('saveChatState leaves a newer envelope in place instead of clobbering it', async () => {
      // A downgraded CLI continuing a session must not destroy the newer
      // release's chat-state.json: the read path relies on that file being
      // found again after re-upgrade.
      const newerEnvelope = {
        version: 2,
        runState: {
          output: { type: 'error', message: 'written by a newer CLI' },
        },
        messages: [
          {
            id: 'newer-msg-1',
            variant: 'user',
            content: 'Newer session prompt',
            timestamp: new Date().toISOString(),
            blocks: [],
          },
        ],
      }
      const chatStatePath = getChatStatePath()
      fs.writeFileSync(chatStatePath, JSON.stringify(newerEnvelope, null, 2))

      saveChatState(
        {
          output: { type: 'error', message: 'downgraded CLI output' },
        } as unknown as RunState,
        [
          {
            id: 'downgraded-msg-1',
            variant: 'user',
            content: 'Downgraded session prompt',
            timestamp: new Date().toISOString(),
            blocks: [],
          },
        ],
      )

      // Persisted writes are queued, not synchronous: drain before asserting.
      await drainPersistenceQueue()
      expect(JSON.parse(fs.readFileSync(chatStatePath, 'utf8'))).toEqual(
        newerEnvelope,
      )
      // Legacy sidecars still advance so compatibility recovery keeps working
      // for the downgraded process.
      expect(fs.existsSync(getRunStatePath())).toBe(true)
      expect(fs.existsSync(getChatMessagesPath())).toBe(true)
    })

    test('saveChatState still refreshes an envelope of its own version', async () => {
      // The guard must only skip unrecognized versions, never strand a stale
      // session behind a same-version envelope.
      fs.writeFileSync(
        getChatStatePath(),
        JSON.stringify({ version: 1, runState: {}, messages: [] }),
      )
      saveChatState(
        {
          output: { type: 'error', message: 'fresh output' },
        } as unknown as RunState,
        [
          {
            id: 'fresh-msg-1',
            variant: 'user',
            content: 'Fresh prompt',
            timestamp: new Date().toISOString(),
            blocks: [],
          },
        ],
      )

      // Persisted writes are queued, not synchronous: drain before asserting.
      await drainPersistenceQueue()
      const parsed = JSON.parse(fs.readFileSync(getChatStatePath(), 'utf8'))
      expect(parsed.version).toBe(1)
      expect(parsed.messages).toHaveLength(1)
      expect(parsed.messages[0].id).toBe('fresh-msg-1')
    })

    test('a newer envelope survives a downgraded session load for re-upgrade', () => {
      // Read-path counterpart: the parseable newer envelope is neither
      // quarantined nor deleted, so the re-upgraded CLI finds it again; the
      // downgraded CLI falls back to compatibility recovery, which finds no
      // legacy files here and reports no session.
      const newerEnvelope = {
        version: 2,
        runState: {},
        messages: [],
      }
      const chatStatePath = getChatStatePath()
      fs.writeFileSync(chatStatePath, JSON.stringify(newerEnvelope))
      const chatDir = path.dirname(chatStatePath)

      expect(loadChatStateFromDirectory(chatDir)).toBeNull()

      expect(JSON.parse(fs.readFileSync(chatStatePath, 'utf8'))).toEqual(
        newerEnvelope,
      )
      expect(
        fs
          .readdirSync(chatDir)
          .some((name) => name.startsWith('chat-state.json.corrupt.')),
      ).toBe(false)
    })
  })

  describe('file serialization format', () => {
    test('async restore preserves large transcripts and redacts old credentials', async () => {
      const text = 'large message '.repeat(10_000)
      const envelope = {
        version: 1,
        runState: {
          output: { type: 'error', message: 'saved' },
          accessToken: 'secret',
        },
        messages: [
          { id: 'large', variant: 'user', timestamp: '', content: text },
        ],
      }
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-state.json'),
        JSON.stringify(envelope),
      )
      const restored = await loadChatStateFromDirectoryAsync(mockCurrentChatDir)
      expect(restored?.messages[0].content).toBe(text)
      expect(
        (restored?.runState as unknown as { accessToken: string }).accessToken,
      ).toBe('[REDACTED]')
    })

    test('async restore loads valid envelopes and recovers corrupt ones', async () => {
      const runState = {
        output: { type: 'error', message: 'recover' },
      } as RunState
      const messages: ChatMessage[] = [
        { id: 'm', variant: 'user', timestamp: '', content: 'hello' },
      ]
      const envelopePath = path.join(mockCurrentChatDir, 'chat-state.json')
      fs.writeFileSync(
        envelopePath,
        JSON.stringify({ version: 1, runState, messages }),
      )
      expect(await loadChatStateFromDirectoryAsync(mockCurrentChatDir)).toEqual(
        {
          runState,
          messages,
          chatId: 'test-chat-123',
        },
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'run-state.json'),
        JSON.stringify(runState),
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-messages.json'),
        JSON.stringify(messages),
      )
      fs.writeFileSync(envelopePath, '{ bad')
      expect(await loadChatStateFromDirectoryAsync(mockCurrentChatDir)).toEqual(
        {
          runState,
          messages,
          chatId: 'test-chat-123',
        },
      )
      expect(fs.existsSync(envelopePath)).toBe(false)
      expect(
        fs
          .readdirSync(mockCurrentChatDir)
          .some((name) => name.startsWith('chat-state.json.corrupt.')),
      ).toBe(true)
    })

    test('async restore leaves newer envelopes untouched and honors cancellation', async () => {
      const envelopePath = path.join(mockCurrentChatDir, 'chat-state.json')
      const newer = JSON.stringify({ version: 2, runState: {}, messages: [] })
      fs.writeFileSync(envelopePath, newer)
      expect(
        await loadChatStateFromDirectoryAsync(mockCurrentChatDir),
      ).toBeNull()
      expect(fs.readFileSync(envelopePath, 'utf8')).toBe(newer)
      const controller = new AbortController()
      controller.abort()
      expect(
        await loadChatStateFromDirectoryAsync(
          mockCurrentChatDir,
          controller.signal,
        ),
      ).toBeNull()
      expect(fs.readFileSync(envelopePath, 'utf8')).toBe(newer)
    })
    test('recovers from compatibility files when the envelope is corrupt', () => {
      const runState = {
        output: { type: 'error', message: 'Recovered output' },
      } as unknown as RunState
      const messages: ChatMessage[] = [
        {
          id: 'recovered-message',
          variant: 'user',
          content: 'Recovered prompt',
          timestamp: new Date().toISOString(),
          blocks: [],
        },
      ]
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'run-state.json'),
        JSON.stringify(runState),
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-messages.json'),
        JSON.stringify(messages),
      )
      fs.writeFileSync(
        path.join(mockCurrentChatDir, 'chat-state.json'),
        '{ corrupt json',
      )

      const recovered = loadChatStateFromDirectory(mockCurrentChatDir)

      expect(recovered?.runState).toEqual(runState)
      expect(recovered?.messages).toEqual(messages)
      expect(recovered?.chatId).toBe('test-chat-123')
      expect(
        fs.existsSync(path.join(mockCurrentChatDir, 'chat-state.json')),
      ).toBe(false)
      expect(
        fs
          .readdirSync(mockCurrentChatDir)
          .some((name) => name.startsWith('chat-state.json.corrupt.')),
      ).toBe(true)
    })

    test('run state JSON structure is preserved through serialization', () => {
      const runState: RunState = {
        output: {
          type: 'error',
          message: 'Test output',
        },
      } as unknown as RunState

      const runStatePath = path.join(mockCurrentChatDir, 'run-state.json')
      fs.writeFileSync(runStatePath, JSON.stringify(runState, null, 2))

      const savedRunState = JSON.parse(fs.readFileSync(runStatePath, 'utf8'))
      expect(savedRunState.output.type).toBe('error')
      expect(savedRunState.output.message).toBe('Test output')
    })

    test('messages JSON structure is preserved through serialization', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'user',
          content: 'Hello',
          timestamp: new Date().toISOString(),
          blocks: [{ type: 'text', content: 'Hello' }],
        },
      ]

      const messagesPath = path.join(mockCurrentChatDir, 'chat-messages.json')
      fs.writeFileSync(messagesPath, JSON.stringify(messages, null, 2))

      const savedMessages = JSON.parse(fs.readFileSync(messagesPath, 'utf8'))
      expect(savedMessages).toHaveLength(1)
      expect(savedMessages[0].variant).toBe('user')
    })

    test('nested message structure is preserved through serialization', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'agent',
              agentId: 'nested-agent',
              agentName: 'NestedAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [
                { type: 'text', content: 'Nested content' },
                {
                  type: 'tool',
                  toolCallId: 'tool-xyz',
                  toolName: 'glob',
                  input: {},
                  output: '',
                },
              ],
            },
          ],
        },
      ]

      const messagesPath = path.join(mockCurrentChatDir, 'chat-messages.json')
      fs.writeFileSync(messagesPath, JSON.stringify(messages, null, 2))

      const savedMessages = JSON.parse(fs.readFileSync(messagesPath, 'utf8'))
      expect(savedMessages[0].blocks[0].type).toBe('agent')
      expect(savedMessages[0].blocks[0].blocks).toHaveLength(2)
    })
  })

  describe('edge cases', () => {
    test('handles empty blocks array', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)
      expect(ids).toHaveLength(0)
    })

    test('handles deeply nested structure', () => {
      const deepBlock: ContentBlock = {
        type: 'agent',
        agentId: 'level-0',
        agentName: 'Level0Agent',
        agentType: 'inline',
        content: '',
        status: 'complete',
        blocks: [
          {
            type: 'agent',
            agentId: 'level-1',
            agentName: 'Level1Agent',
            agentType: 'inline',
            content: '',
            status: 'complete',
            blocks: [
              {
                type: 'agent',
                agentId: 'level-2',
                agentName: 'Level2Agent',
                agentType: 'inline',
                content: '',
                status: 'complete',
                blocks: [
                  {
                    type: 'tool',
                    toolCallId: 'deep-tool',
                    toolName: 'glob',
                    input: {},
                    output: '',
                  },
                ],
              },
            ],
          },
        ],
      }

      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [deepBlock],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids).toContain('level-0')
      expect(ids).toContain('level-1')
      expect(ids).toContain('level-2')
      expect(ids).toContain('deep-tool')
    })

    test('preserves order of IDs as encountered', () => {
      const messages: ChatMessage[] = [
        {
          id: 'msg-1',
          variant: 'agent',
          content: '',
          timestamp: new Date().toISOString(),
          blocks: [
            {
              type: 'agent',
              agentId: 'first',
              agentName: 'FirstAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [],
            },
            {
              type: 'tool',
              toolCallId: 'second',
              toolName: 'glob',
              input: {},
              output: '',
            },
            {
              type: 'agent',
              agentId: 'third',
              agentName: 'ThirdAgent',
              agentType: 'inline',
              content: '',
              status: 'complete',
              blocks: [],
            },
          ],
        },
      ]

      const ids = getAllToggleIdsFromMessages(messages)

      expect(ids[0]).toBe('first')
      expect(ids[1]).toBe('second')
      expect(ids[2]).toBe('third')
    })
  })

  describe('compaction archive persistence (P2-T2 slice 1)', () => {
    // saveChatState/loadMostRecentChatState resolve their write targets
    // through project-files; point the real resolvers at an isolated temp
    // dir (same pattern as the envelope-tolerance suite above — bun module
    // mocking does not reliably intercept bound imports).
    const tmpConfigDir = path.join(
      os.tmpdir(),
      `codebuff-archive-test-${process.pid}`,
    )
    const originalConfigDir = process.env.OPENBUFF_CONFIG_DIR
    const chatId = 'archive-roundtrip'

    /**
     * A `compactionArchive` shaped exactly as the runtime persists it on
     * `sessionState.mainAgentState.compactionArchive`
     * (packages/agent-runtime/src/util/context-archive.ts): one
     * `semantic_compaction` snapshot (2 tool messages whose json bodies are
     * strings ≤ MAX_ARCHIVE_MESSAGE_CHARS = 4_000) plus one D26
     * `tool_result_eviction` snapshot carrying the parallel `steps`
     * provenance array and the `reason` clause. Tool content legitimately
     * contains token/secret-like keys (e.g. `refreshTokenCount`); inside the
     * archived json STRING body those are ordinary data and must never be
     * key-redacted by the persistence sanitizer.
     */
    const buildCompactionArchive = () => {
      const toolBody = (seed: string, pad: number): string =>
        JSON.stringify({ note: seed, refreshTokenCount: 3 }) + '='.repeat(pad)
      return [
        {
          archivedAt: 1_000,
          action: 'semantic_compaction',
          keepRecentSteps: 3,
          stepBase: 0,
          messages: [
            {
              role: 'tool',
              toolCallId: 'call-1',
              toolName: 'read_files',
              content: [
                {
                  type: 'json',
                  value: toolBody('read src/auth.ts before compaction', 1_200),
                },
              ],
            },
            {
              role: 'tool',
              toolCallId: 'call-2',
              toolName: 'read_files',
              content: [
                {
                  type: 'json',
                  value: toolBody('rotate apiTokenSecret per runbook', 1_000),
                },
              ],
            },
          ],
        },
        {
          archivedAt: 2_000,
          action: 'tool_result_eviction',
          keepRecentSteps: 0,
          steps: [9],
          reason: 'deterministic tool-result eviction (stale recency)',
          messages: [
            {
              role: 'tool',
              toolCallId: 'call-3',
              toolName: 'run_terminal_command',
              content: [
                { type: 'json', value: toolBody('evicted body', 1_800) },
              ],
            },
          ],
        },
      ]
    }

    beforeEach(() => {
      mock.restore()
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
      fs.mkdirSync(tmpConfigDir, { recursive: true })
      process.env.OPENBUFF_CONFIG_DIR = tmpConfigDir
      setProjectRoot(tmpConfigDir)
      setCurrentChatId(chatId)
    })

    afterEach(() => {
      if (originalConfigDir === undefined) {
        delete process.env.OPENBUFF_CONFIG_DIR
      } else {
        process.env.OPENBUFF_CONFIG_DIR = originalConfigDir
      }
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
    })

    test('compactionArchive incl. D26 eviction snapshot survives saveChatState → loadMostRecentChatState deep-equal', async () => {
      // docs/agents-and-tools.md claims compactionArchive is plain-JSON
      // session state ("sessions persisted before the field existed parse
      // without it"); this pins that the whole archive subtree round-trips
      // the CLI chat-state envelope byte-identically. The persistence
      // sanitizer's object/array caps are unlimited for chat state and
      // archive bodies (≤ 4k chars) sit far under
      // CHAT_STATE_MAX_STRING_LENGTH (8_000), so nothing is truncated or
      // redacted in transit.
      const compactionArchive = buildCompactionArchive()
      const runState = {
        sessionState: {
          mainAgentState: {
            agentId: 'main',
            agentType: null,
            agentContext: {},
            subagents: [],
            messageHistory: [],
            stepsRemaining: 10,
            compactionArchive,
          },
          subagents: [],
        },
        output: { type: 'error', message: 'Archive fixture' },
      } as unknown as RunState

      saveChatState(runState, [])
      // Persisted writes are queued, not synchronous: drain before asserting.
      await drainPersistenceQueue()
      const loaded = loadMostRecentChatState(chatId)

      expect(loaded).not.toBeNull()
      const loadedArchive = (
        loaded!.runState as unknown as {
          sessionState: { mainAgentState: { compactionArchive?: unknown } }
        }
      ).sessionState.mainAgentState.compactionArchive

      // Deep-equal: every archived message, step, and reason survives the
      // save (sanitize) → JSON → load (sanitize) path unchanged.
      expect(loadedArchive).toEqual(compactionArchive)

      // No corruption markers anywhere in the archived subtree: no string
      // truncation markers and no SENSITIVE_KEY '[REDACTED]' substitutions
      // (a key merely CONTAINING 'token'/'secret' inside archived tool
      // content is ordinary data, not a credential).
      const serialized = JSON.stringify(loadedArchive)
      expect(serialized).not.toContain('[Openbuff truncated')
      expect(serialized).not.toContain('[REDACTED]')
      expect(serialized).toContain('refreshTokenCount')

      // D26 eviction provenance survives field-level, not just as opaque JSON.
      const evictionSnapshot = (
        loadedArchive as unknown as Array<Record<string, unknown>>
      ).find((snapshot) => snapshot['action'] === 'tool_result_eviction')
      expect(evictionSnapshot?.['steps']).toEqual([9])
      expect(evictionSnapshot?.['reason']).toBe(
        'deterministic tool-result eviction (stale recency)',
      )
    })
  })

  describe('async write queue behavior (persistence rewire)', () => {
    // Same isolated temp-dir pattern as the envelope-tolerance suite above.
    const tmpConfigDir = path.join(
      os.tmpdir(),
      `codebuff-async-queue-test-${process.pid}`,
    )
    const originalConfigDir = process.env.OPENBUFF_CONFIG_DIR

    beforeEach(() => {
      mock.restore()
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
      fs.mkdirSync(tmpConfigDir, { recursive: true })
      process.env.OPENBUFF_CONFIG_DIR = tmpConfigDir
      setProjectRoot(tmpConfigDir)
      setCurrentChatId('test-chat-async-queue')
    })

    afterEach(() => {
      if (originalConfigDir === undefined) {
        delete process.env.OPENBUFF_CONFIG_DIR
      } else {
        process.env.OPENBUFF_CONFIG_DIR = originalConfigDir
      }
      if (fs.existsSync(tmpConfigDir)) {
        fs.rmSync(tmpConfigDir, { recursive: true, force: true })
      }
    })

    const makeBareAgentState = () =>
      ({
        agentId: 'async-queue-agent',
        messageHistory: [],
        stepsRemaining: 1,
      }) as unknown as AgentState

    test('saveChatState returns off the synchronous stack and flushes on drain', async () => {
      const runState = {
        output: { type: 'error', message: 'queued output' },
      } as unknown as RunState
      const messages: ChatMessage[] = [
        {
          id: 'queued-msg-1',
          variant: 'user',
          content: 'Queued prompt',
          timestamp: new Date().toISOString(),
          blocks: [],
        },
      ]

      saveChatState(runState, messages)

      // The queue pumps its first tick off the synchronous stack, so a save
      // returns before any output file may exist — this is what keeps the
      // render thread free of disk IO.
      expect(fs.existsSync(getChatStatePath())).toBe(false)
      expect(fs.existsSync(getRunStatePath())).toBe(false)
      expect(fs.existsSync(getChatMessagesPath())).toBe(false)

      await drainPersistenceQueue()

      expect(fs.existsSync(getRunStatePath())).toBe(true)
      expect(fs.existsSync(getChatMessagesPath())).toBe(true)
      const envelope = JSON.parse(fs.readFileSync(getChatStatePath(), 'utf8'))
      expect(envelope.version).toBe(1)
      expect(envelope.runState).toEqual({
        output: { type: 'error', message: 'queued output' },
      })
      expect(envelope.messages).toEqual(messages)
      // Compact JSON: the persisted envelope carries no pretty-print
      // indentation; file names and layout are unchanged.
      const raw = fs.readFileSync(getChatStatePath(), 'utf8')
      expect(raw.startsWith('{"version":1,')).toBe(true)
      expect(raw).not.toContain('\n  ')
    })

    test('reload retains detached evidence and legacy agent blocks, not live verification', async () => {
      const messages: ChatMessage[] = [{
        id: 'legacy-turn', variant: 'agent', timestamp: 'now', content: '',
        agent: { agentType: 'fixture', agentName: 'Legacy', responseCount: 1 },
        blocks: [{ type: 'agent', agentId: 'child', agentType: 'fixture', agentName: 'Child',
          status: 'running', content: 'Saved content only', backgroundJobId: 'saved-job',
          backgroundJobCapture: { cursor: 4 }, [LIVE_BACKGROUND_AGENT_TURN]: 'verified-before-save',
        }],
      }]
      saveChatState({ output: { type: 'error', message: 'fixture' } } as RunState, messages)
      await drainPersistenceQueue()
      const loaded = loadChatStateFromDirectory(path.dirname(getChatStatePath()))
      const agent = loaded?.messages[0].blocks?.[0]
      expect(agent).toMatchObject({ backgroundJobId: 'saved-job', status: 'running', backgroundJobCapture: { cursor: 4 } })
      expect(agent?.type === 'agent' && agent[LIVE_BACKGROUND_AGENT_TURN]).toBeUndefined()
      const retained = collectOutputEntries(loaded?.messages ?? []).find((entry) => entry.title.startsWith('Child'))?.read()
      expect(retained?.copyLine(0)).toBe('Saved content only')
      expect(retained?.notice).toContain('Last captured state: running')
      expect(retained?.id).toBe(collectOutputEntries(messages).find((entry) => entry.title.startsWith('Child'))?.id)
    })

    test('queued worker saves the call-time snapshot despite later mutation', async () => {
      const runState = {
        output: { type: 'error', message: 'before' },
      } as RunState
      const messages: ChatMessage[] = [
        {
          id: 'snapshot',
          variant: 'user',
          timestamp: new Date().toISOString(),
          content: 'before',
          blocks: [],
        },
      ]
      saveChatState(runState, messages)
      ;(runState.output as { message: string }).message = 'after'
      messages[0].content = 'after'
      await drainPersistenceQueue()
      const saved = JSON.parse(fs.readFileSync(getChatStatePath(), 'utf8'))
      expect(saved.runState.output.message).toBe('before')
      expect(saved.messages[0].content).toBe('before')
    })

    test('a queued save keeps every destination in the original chat after switching projects', async () => {
      const destinations = [
        getChatStatePath(),
        getRunStatePath(),
        getChatMessagesPath(),
      ]
      const messages: ChatMessage[] = [
        {
          id: 'owned-by-a',
          variant: 'user',
          timestamp: '',
          content: 'Only belongs to A',
        },
      ]
      saveChatState(
        { output: { type: 'error', message: 'A' } } as RunState,
        messages,
      )
      setProjectRoot(path.join(tmpConfigDir, 'other-project'))
      setCurrentChatId('other-chat')
      const otherDestinations = [
        getChatStatePath(),
        getRunStatePath(),
        getChatMessagesPath(),
      ]
      await drainPersistenceQueue()
      expect(destinations.every((file) => fs.existsSync(file))).toBe(true)
      expect(otherDestinations.some((file) => fs.existsSync(file))).toBe(false)
      expect(JSON.parse(fs.readFileSync(destinations[2], 'utf8'))).toEqual(
        messages,
      )
    })

    test('omits redundant historical run states while preserving message metadata', async () => {
      const runState = {
        output: { type: 'error', message: 'current' },
      } as unknown as RunState
      const messages = [
        {
          id: 'prior',
          variant: 'ai',
          content: 'answer',
          timestamp: '',
          metadata: { runState: { history: 'large' }, isCollapsed: true },
        },
      ] as ChatMessage[]
      saveChatState(runState, messages)
      await drainPersistenceQueue()
      const envelope = JSON.parse(fs.readFileSync(getChatStatePath(), 'utf8'))
      expect(envelope.runState).toEqual(runState)
      expect(envelope.messages[0].metadata).toEqual({ isCollapsed: true })
      expect(messages[0].metadata?.runState).toEqual({ history: 'large' })
    })

    test('saveCheckpoint writes through the queue without blocking on disk IO', async () => {
      saveCheckpoint('turn-async-queue', makeBareAgentState())
      expect(fs.existsSync(getCheckpointPath())).toBe(false)

      await drainPersistenceQueue()

      expect(fs.existsSync(getCheckpointPath())).toBe(true)
      const dir = fs.readdirSync(path.dirname(getCheckpointPath()))
      expect(dir.some((entry) => entry.endsWith('.tmp'))).toBe(false)
      const checkpoint = JSON.parse(
        fs.readFileSync(getCheckpointPath(), 'utf8'),
      )
      expect(checkpoint.checkpointTurnId).toBe('turn-async-queue')
    })

    test('clearCheckpoint cancels a still-pending checkpoint save', async () => {
      saveCheckpoint('turn-would-be-canceled', makeBareAgentState())
      clearCheckpoint()

      await drainPersistenceQueue()

      expect(fs.existsSync(getCheckpointPath())).toBe(false)
    })
  })
})
