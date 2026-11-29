import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { PassThrough, Readable, Writable } from 'node:stream'

import { AgentSideConnection, ndJsonStream } from '@agentclientprotocol/sdk'
import type { Stream } from '@agentclientprotocol/sdk'
import type {
  PrintModeEvent,
  PrintModeToolResult,
} from '@codebuff/common/types/print-mode'

import { AcpRemoteBackend } from '../client/acp-client'
import { createServeBridge } from '../serve/bridge'
import { sanitizeOutboundStream } from '../serve/outbound'
import { createAcpAgent } from '../services/acp/acp-agent'
import { AcpSessionData } from '../services/acp/session-data'

const DONE = { output: { type: 'lastMessage' as const, value: [] } }
const captured = Buffer.from('%PDF-1.4\n% browser capture\n%%EOF\n')
const artifact = {
  path: '/host/browser/capture.pdf',
  sha256: createHash('sha256').update(captured).digest('hex'),
  bytes: captured.length,
  mediaType: 'application/pdf' as const,
  expiresAt: '2030-01-01T00:00:00.000Z',
}

function stream(
  output: PassThrough,
  input: PassThrough,
  agent = false,
): Stream {
  const writable = Writable.toWeb(
    output,
  ) as unknown as WritableStream<Uint8Array>
  return ndJsonStream(
    agent ? sanitizeOutboundStream(writable) : writable,
    Readable.toWeb(input) as unknown as ReadableStream<Uint8Array>,
  )
}

test('ACP transport delivers root and authorized child browser results, not hidden child tools', async () => {
  const toAgent = new PassThrough()
  const toClient = new PassThrough()
  const wire: Buffer[] = []
  toClient.on('data', (chunk: Buffer) => wire.push(chunk))
  const sessionData = new AcpSessionData()
  const start = {
    type: 'subagent_start' as const,
    agentId: 'researcher-child',
    parentAgentId: 'root',
    agentType: 'researcher-web',
    displayName: 'Researcher',
    onlyChild: true,
    spawnToolCallId: 'spawn',
  }
  const { promptHandler } = createServeBridge({
    sessionData,
    agentId: 'researcher-web',
    client: {
      async run(options) {
        expect(options.browserEvidenceDelivery).toBe('inline')
        const emit = options.handleEvent!
        await emit({
          type: 'tool_call',
          toolCallId: 'root-pdf',
          toolName: 'web_search',
          input: { browser: { type: 'pdf' } },
        })
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'root-pdf',
          output: [
            {
              type: 'json',
              value: { backend: 'agent-browser', status: 'ok', artifact },
            },
          ],
          browserEvidence: [
            { status: 'inline', artifact, data: captured.toString('base64') },
          ],
        })
        // A registration from this spawn event is required for child delivery.
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'not-spawned',
          agentId: 'unregistered',
          parentAgentId: 'root',
          output: [
            {
              type: 'json',
              value: {
                status: 'blocked',
                errorMessage: 'HIDDEN_BROWSER_ACTION',
              },
            },
          ],
        })
        await emit({
          type: 'tool_call',
          toolCallId: 'root-hidden',
          toolName: 'read_files',
          input: {},
        })
        await emit({
          type: 'tool_result',
          toolCallId: 'root-hidden',
          toolName: 'read_files',
          output: [{ type: 'json', value: 'UNRELATED_ROOT_RESULT' }],
        })
        await emit(start)
        await emit({
          type: 'tool_result',
          toolName: 'read_files',
          toolCallId: 'child-read',
          agentId: start.agentId,
          parentAgentId: 'root',
          output: [{ type: 'json', value: { result: 'HIDDEN_CHILD_RESULT' } }],
        })
        const child = { agentId: start.agentId, parentAgentId: 'root' }
        await emit({
          type: 'tool_call',
          toolCallId: 'child-blocked',
          toolName: 'web_search',
          input: {},
          ...child,
        })
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'child-blocked',
          ...child,
          output: [
            {
              type: 'json',
              value: {
                backend: 'agent-browser',
                status: 'blocked',
                retryAfterSeconds: 45,
                errorMessage: 'OPENAI_API_KEY=secret-at-end',
              },
            },
          ],
        })
        await emit({
          type: 'tool_call',
          toolCallId: 'child-pdf',
          toolName: 'web_search',
          input: {},
          ...child,
        })
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'child-pdf',
          ...child,
          output: [
            {
              type: 'json',
              value: { backend: 'agent-browser', status: 'ok', artifact },
            },
          ],
          browserEvidence: [
            {
              status: 'unavailable',
              artifact,
              reason: 'Browser evidence expired.',
            },
          ],
        })
        await emit({
          type: 'tool_call',
          toolCallId: 'child-inline',
          toolName: 'web_search',
          input: {},
          ...child,
        })
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'child-inline',
          ...child,
          output: [
            {
              type: 'json',
              value: { backend: 'agent-browser', status: 'ok', artifact },
            },
          ],
          browserEvidence: [
            { status: 'inline', artifact, data: captured.toString('base64') },
          ],
        })
        await emit({ ...start, type: 'subagent_finish' })
        await emit({
          type: 'tool_result',
          toolName: 'web_search',
          toolCallId: 'after-finish',
          ...child,
          output: [
            {
              type: 'json',
              value: {
                status: 'blocked',
                errorMessage: 'HIDDEN_SETTLED_CHILD_ACTION',
              },
            },
          ],
        })
        return DONE
      },
    },
  })
  new AgentSideConnection(
    (connection) =>
      createAcpAgent({
        connection,
        sessionData,
        promptHandler: (input) =>
          promptHandler({
            ...input,
            onSessionUpdate: (update) =>
              connection.sessionUpdate({ sessionId: input.sessionId, update }),
          }),
      }),
    stream(toClient, toAgent, true),
  )
  const backend = new AcpRemoteBackend({
    kind: 'stream',
    stream: stream(toAgent, toClient),
  })
  try {
    const events: PrintModeEvent[] = []
    const run = await backend.run({
      agent: 'researcher-web',
      prompt: 'capture the page',
      handleEvent(event) {
        events.push(event)
      },
    })
    if (run.output.type === 'error') throw new Error(run.output.message)
    expect(run.output.type).toBe('lastMessage')
    const tools = events.filter(
      (event): event is PrintModeToolResult => event.type === 'tool_result',
    )
    expect(tools.map((tool) => tool.toolCallId)).toEqual([
      'root-pdf',
      'child-blocked',
      'child-pdf',
      'child-inline',
    ])
    const uri = `openbuff://browser/${artifact.sha256}`
    expect(tools[0]?.browserEvidence).toEqual([
      {
        status: 'inline',
        artifact: { ...artifact, path: uri },
        data: captured.toString('base64'),
      },
    ])
    expect(tools[1]).toMatchObject({
      agentId: start.agentId,
      parentAgentId: 'root',
      output: [
        {
          type: 'json',
          value: {
            backend: 'agent-browser',
            status: 'blocked',
            retryAfterSeconds: 45,
            errorMessage: expect.stringContaining('[REDACTED_SECRET]'),
          },
        },
      ],
    })
    expect(tools[2]?.browserEvidence).toEqual([
      {
        status: 'unavailable',
        artifact: { ...artifact, path: uri },
        reason: 'Browser evidence expired.',
      },
    ])
    expect(tools[3]).toMatchObject({
      agentId: start.agentId,
      browserEvidence: tools[0]?.browserEvidence,
    })
    expect(
      events.find((event) => event.type === 'subagent_start'),
    ).toMatchObject(start)
    expect(
      events.find((event) => event.type === 'subagent_finish'),
    ).toMatchObject({ agentId: start.agentId })
    const raw = Buffer.concat(wire).toString('utf8')
    for (const denied of [
      artifact.path,
      'secret-at-end',
      'HIDDEN_CHILD_RESULT',
      'HIDDEN_BROWSER_ACTION',
      'UNRELATED_ROOT_RESULT',
      'HIDDEN_SETTLED_CHILD_ACTION',
    ]) {
      expect(raw).not.toContain(denied)
    }
    const frames = raw
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    const resultUpdate = frames.find(
      (frame) =>
        frame.params?.update?.toolCallId === 'root-pdf' &&
        frame.params.update.status === 'completed',
    )?.params.update
    expect(resultUpdate?.content?.[1]).toEqual({
      type: 'content',
      content: {
        type: 'resource',
        resource: {
          uri,
          mimeType: 'application/pdf',
          blob: captured.toString('base64'),
        },
      },
    })
  } finally {
    toAgent.destroy()
    toClient.destroy()
    await backend.close()
  }
})
