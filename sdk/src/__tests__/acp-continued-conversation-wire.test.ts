import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'bun:test'

import { AcpRemoteBackend } from '../client/acp-client'
import { OpenbuffClient } from '../client'
import { runServe } from '../serve/serve'
import { openServedConversationStore } from '../serve/conversation-store'
import { AcpSessionData } from '../services/acp/session-data'
import { CoordinationHost } from '../services/coordination-session'
import { silentLogger } from './fixtures/fake-llm-server'

import type { AcpCoordinationOwnerRecord } from '../client/acp-client'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const agent: AgentDefinition = {
  id: 'continuation-fixture',
  displayName: 'Continuation fixture',
  model: 'fixture/local',
  toolNames: [],
}

test.skipIf(!process.geteuid)(
  'authenticated served turns continue model context after restart without replaying inference',
  async () => {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-continued-acp-')),
    )
    const history = join(dir, 'history')
    mkdirSync(history, { mode: 0o700 })
    const configPath = join(dir, 'provider.json')
    const socketPath = join(dir, 'openbuff.sock')
    const token = 'local-fixture-socket-token'
    const requests: string[] = []
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        requests.push(await request.text())
        const sse = (delta: object, finish_reason: string | null) =>
          `data: ${JSON.stringify({ id: `fixture-${requests.length}`, choices: [{ index: 0, delta, finish_reason }] })}\n\n`
        return new Response(
          sse(
            {
              role: 'assistant',
              content: `ASSISTANT-CANARY-${requests.length}`,
            },
            null,
          ) +
            sse({}, 'stop') +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    writeFileSync(
      configPath,
      JSON.stringify({
        defaultModel: agent.model,
        providers: {
          fixture: {
            type: 'openai-compatible',
            models: ['local'],
            baseURL: `http://127.0.0.1:${server.port}/v1`,
          },
        },
      }),
    )
    const client = new OpenbuffClient({
      cwd: dir,
      agentDefinitions: [agent],
      projectFiles: {},
      repositoryIntelligence: false,
      runTimeoutMs: 8_000,
      harnessStateDir: join(dir, 'harness'),
      logger: silentLogger,
      hostConfiguration: {
        environment: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          OPENBUFF_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        },
        platform: process.platform,
        invocationCwd: dir,
        projectRoot: dir,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: configPath, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    const startDaemon = () =>
      runServe({
        client,
        sessionData: new AcpSessionData(),
        agentId: agent.id,
        projectRoot: dir,
        transport: { kind: 'socket', socketPath, token },
        openCoordinationHost: () =>
          new CoordinationHost({ path: join(dir, 'mailbox.json') }),
        openConversationStore: () => openServedConversationStore(history),
      })
    let owner: AcpCoordinationOwnerRecord | undefined
    const attachment = (options?: { requireExisting?: boolean; read?: () => AcpCoordinationOwnerRecord | undefined }) =>
      new AcpRemoteBackend({
        kind: 'socket',
        socketPath,
        token,
        coordinationOwnerStore: () => ({
          key: 'fixture-chat',
          read: options?.read ?? (() => owner),
          ...(options?.requireExisting ? { requireExisting: true } : {}),
          save: (record) => {
            owner = record
          },
        }),
      })
    let listening = startDaemon()
    let remote = attachment()
    const turn = (prompt: string) =>
      remote.run({ agent: agent.id, prompt, cwd: dir, handleEvent() {} })
    try {
      expect(await remote.conversationStatus({ cwd: dir })).toBeUndefined()
      expect(remote.currentSessionId).toBeUndefined()
      expect(owner).toBeUndefined()
      expect(requests).toEqual([])
      expect(await remote.recoverSavedConversation({ cwd: dir })).toBe(false)
      const missing = attachment({ requireExisting: true, read: () => undefined })
      try {
        await expect(missing.prepareSession({ cwd: dir })).rejects.toThrow('No saved session')
        expect((await missing.coordinate({ op: 'snapshot' }, { cwd: dir })).status).toBe('unavailable')
        expect(missing.currentSessionId).toBeUndefined()
        expect(owner).toBeUndefined()
      } finally { await missing.close() }
      expect((await turn('USER-CANARY-ONE')).runOutcome?.termination).toBe(
        'completed',
      )
      expect((await turn('USER-CANARY-TWO')).runOutcome?.termination).toBe(
        'completed',
      )
      expect(requests[1]).toContain('USER-CANARY-ONE')
      expect(requests[1]).toContain('ASSISTANT-CANARY-1')
      const status = { phase: 'completed', hasCheckpoint: true, omitted: false, liveTurn: false } as const
      expect(await remote.conversationStatus({ cwd: dir })).toEqual(status)
      expect(await remote.conversationStatus({ cwd: join(dir, 'foreign') })).toBeUndefined()
      const id = remote.currentSessionId
      await remote.close()
      await listening.close()
      listening = startDaemon()
      remote = attachment()
      expect(await remote.conversationStatus({ cwd: dir })).toBeUndefined()
      expect(remote.currentSessionId).toBeUndefined()
      expect((await remote.coordinate({ op: 'snapshot' }, { cwd: dir, existingOnly: true })).status).toBe('unavailable')
      expect((await remote.activity({ op: 'snapshot' }, { cwd: dir, existingOnly: true })).status).toBe('unavailable')
      expect((await remote.jobs({ op: 'snapshot' }, { cwd: dir, existingOnly: true })).status).toBe('unavailable')
      expect(remote.currentSessionId).toBeUndefined()
      const originalOwner = owner!
      const wrongProof = attachment({ requireExisting: true, read: () => ({ ...originalOwner, proof: 'f'.repeat(64) }) })
      try {
        expect(await wrongProof.recoverSavedConversation({ cwd: dir })).toBe(false)
        expect(await wrongProof.conversationStatus({ cwd: dir })).toBeUndefined()
        expect(owner).toEqual(originalOwner)
        expect(requests).toHaveLength(2)
      } finally { await wrongProof.close() }
      expect(await remote.recoverSavedConversation({ cwd: dir })).toBe(true)
      expect(remote.currentSessionId).toBe(id)
      expect(owner).toEqual(originalOwner)
      expect(await remote.conversationStatus({ cwd: dir })).toEqual(status)
      expect(requests).toHaveLength(2)
      expect((await turn('USER-CANARY-THREE')).runOutcome?.termination).toBe(
        'completed',
      )
      expect(requests).toHaveLength(3)
      expect(requests[2]).toContain('USER-CANARY-ONE')
      expect(requests[2]).toContain('USER-CANARY-TWO')
      expect(requests[2]).toContain('ASSISTANT-CANARY-2')

      const next = attachment()
      try {
        await next.prepareSession({ cwd: dir })
        expect(next.currentSessionId).toBe(id)
        expect(await next.conversationStatus({ cwd: dir })).toEqual(status)
        expect(await remote.conversationStatus({ cwd: dir })).toBeUndefined()
        expect(requests).toHaveLength(3)
      } finally { await next.close() }
    } finally {
      await remote.close()
      await listening.close()
      server.stop(true)
      rmSync(dir, { recursive: true, force: true })
    }
  },
  20_000,
)
