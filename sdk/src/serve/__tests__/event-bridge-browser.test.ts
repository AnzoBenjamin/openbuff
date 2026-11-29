import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import type { SessionUpdate } from '@agentclientprotocol/sdk'
import { mcpToolResult } from '@codebuff/common/mcp/result'
import type { WebArtifact } from '@codebuff/common/types/browser-evidence'
import type { PrintModeToolResult } from '@codebuff/common/types/print-mode'

import { acpSessionUpdateToPrintModeEvents } from '../../client/acp-client'
import type { ActiveRun } from '../../client/acp-client'
import { printModeToSessionUpdates } from '../event-bridge'
import type { EventBridgeContext } from '../event-bridge'

type ToolUpdate = Extract<SessionUpdate, { sessionUpdate: 'tool_call_update' }>

const context: EventBridgeContext = {
  sessionId: 'fixture',
  runId: undefined,
  eventsMode: 'acp',
  projectRoot: '',
  toolKind: () => 'fetch',
}
const makeEvidence = (
  data: Buffer,
  mediaType: WebArtifact['mediaType'] = 'text/plain',
) => ({
  artifact: {
    path: `/host/private/${mediaType.replace('/', '.')}`,
    sha256: createHash('sha256').update(data).digest('hex'),
    bytes: data.length,
    mediaType,
    expiresAt: '2030-01-01T00:00:00.000Z',
  },
  status: 'inline' as const,
  data: data.toString('base64'),
})
const result = (fields: Partial<PrintModeToolResult> = {}): PrintModeToolResult => ({
  type: 'tool_result',
  toolName: 'web_search',
  toolCallId: 'browser',
  output: [{ type: 'json', value: { backend: 'agent-browser', status: 'ok' } }],
  ...fields,
})
const updateOf = (fields: Partial<PrintModeToolResult>, ctx = context) =>
  printModeToSessionUpdates(result(fields), ctx)[0] as ToolUpdate
const text = (update: ToolUpdate) => {
  const part = update.content?.[0]
  if (part?.type !== 'content' || part.content.type !== 'text')
    throw new Error('Expected a wrapped ACP text result')
  return part.content.text
}
const activeRun = (): ActiveRun => ({
  options: { agent: 'researcher-web', prompt: 'fixture' },
  text: '',
  totalCost: 0,
  toolNames: new Map([['browser', 'web_search']]),
  statuses: new Map(),
})

test('trusted captures become embedded ACP resources and opaque receipt identities', () => {
  const items = [
    makeEvidence(Buffer.from('Browser observation: café')),
    makeEvidence(Buffer.from('%PDF-1.4\n%%EOF\n'), 'application/pdf'),
    makeEvidence(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/d1cAAAAASUVORK5CYII=', 'base64'), 'image/png'),
  ]
  const update = updateOf({
    browserEvidence: items,
    output: [{ type: 'json', value: { backend: 'agent-browser', status: 'ok', artifact: items[0].artifact } }],
  })
  expect(update.status).toBe('completed')
  expect(update.rawOutput).toBeUndefined()
  expect(update.content?.slice(1)).toEqual(items.map(({ artifact, data }) => ({
    type: 'content',
    content: { type: 'resource', resource: {
      uri: `openbuff://browser/${artifact.sha256}`,
      mimeType: artifact.mediaType,
      blob: data,
    } },
  })))
  expect(JSON.stringify(update)).not.toContain('/host/private')
  expect(update._meta?.['openbuff.dev']).toMatchObject({
    browserEvidence: items.map(({ artifact: { path: _path, ...artifact } }) => ({
      status: 'inline',
      artifact: { ...artifact, uri: `openbuff://browser/${artifact.sha256}` },
    })),
  })
  const events = acpSessionUpdateToPrintModeEvents(update, activeRun())
  expect(events).toMatchObject([{
    type: 'tool_result',
    browserEvidence: items.map((item) => ({ ...item, artifact: {
      ...item.artifact,
      path: `openbuff://browser/${item.artifact.sha256}`,
    } })),
  }])
})

test.each(['blocked', 'partial', 'denied', 'unavailable', 'cancelled'] as const)(
  'oversized %s output preserves parseable JSON and source identity in both directions',
  (status) => {
    const source = {
      sourceId: 'web:fixture',
      url: 'https://example.com/observed#source',
      title: 'Source title',
      observedAt: '2026-01-01T00:00:00.000Z',
      textSha256: 'a'.repeat(64),
      excerpt: 'A short excerpt.',
      coverage: 'partial',
      backend: 'agent-browser',
    }
    const update = updateOf({ output: [{ type: 'json', value: {
      backend: 'agent-browser', status, result: 'long page 😄'.repeat(12_000),
      source, retryAfterSeconds: 30, url: source.url,
    } }] })
    expect(update.status).toBe('failed')
    expect(Buffer.byteLength(text(update))).toBeLessThanOrEqual(64 * 1024)
    expect(JSON.parse(text(update))).toMatchObject({
      backend: 'agent-browser', status, source, retryAfterSeconds: 30, url: source.url,
      resultOmittedForLength: true,
    })
    expect(acpSessionUpdateToPrintModeEvents(update, activeRun())[0]).toMatchObject({
      type: 'tool_result',
      output: [{ type: 'json', value: { status, source } }, { type: 'json', value: { errorMessage: expect.any(String) } }],
    })
  },
)

test('browser text requiring redaction is unavailable, not a modified hashed resource', () => {
  for (const secret of ['OPENAI_API_KEY=shaped-secret', 'opaque configured credential', 'cap.v4.a.b.c']) {
    const evidence = makeEvidence(Buffer.from(`Rendered DOM: ${secret}`))
    const update = updateOf({
      browserEvidence: [evidence],
      output: [{ type: 'json', value: { backend: 'agent-browser', status: 'ok', artifact: evidence.artifact, result: secret } }],
    }, { ...context, credentialValues: ['opaque configured credential'] })
    expect(update.status).toBe('failed')
    expect(update.content).toHaveLength(1)
    expect(update._meta?.['openbuff.dev']).toMatchObject({
      browserEvidence: [{ status: 'unavailable', reason: expect.stringMatching(/redact/i) }],
    })
    const serialized = JSON.stringify(update)
    expect(serialized).not.toContain(secret)
    expect(serialized).not.toContain(evidence.data!)
    expect(serialized).not.toContain(evidence.artifact.path)
    expect(acpSessionUpdateToPrintModeEvents(update, activeRun())[0]).toMatchObject({
      browserEvidence: [{ status: 'unavailable' }],
    })
  }
})

test('unverified output receipts and MCP resources never authorize evidence delivery', () => {
  const evidence = makeEvidence(Buffer.from('never came from this call'))
  const spoof = { backend: 'agent-browser', status: 'ok', artifact: evidence.artifact }
  const update = updateOf({ output: [
    { type: 'json', value: spoof },
    { type: 'media', data: evidence.data!, mediaType: 'image/png' },
  ] })
  expect(update.status).toBe('failed')
  expect(update.content).toHaveLength(1)
  expect(update._meta?.['openbuff.dev']).toBeUndefined()
  expect(JSON.parse(text(update))).toMatchObject({ artifactError: expect.any(String) })
  expect(JSON.stringify(update)).not.toContain(evidence.artifact.path)
  const mcp = updateOf({ output: mcpToolResult({
    content: [{ type: 'resource', resource: { uri: 'file:///no-authority', blob: evidence.data! } }],
    structuredContent: { ...spoof, browserEvidence: [{ status: 'inline' }] },
  }) })
  expect(mcp.content).toHaveLength(1)
  expect(mcp._meta?.['openbuff.dev']).toBeUndefined()
  expect(JSON.stringify(mcp)).not.toContain(evidence.data!)
})

test('validates byte budget, hash and URI in both directions', () => {
  const exact = makeEvidence(Buffer.alloc(4 * 1024 * 1024, 'a'))
  const small = makeEvidence(Buffer.from('additional bytes'))
  const update = updateOf({ browserEvidence: [exact, small] })
  expect(update.content).toHaveLength(2)
  expect(update.status).toBe('failed')
  expect(update._meta?.['openbuff.dev']).toMatchObject({
    browserEvidence: [{ status: 'inline' }, { status: 'unavailable', reason: expect.stringMatching(/limit/i) }],
  })
  const updateSmall = updateOf({ browserEvidence: [small] })
  const [summary, part] = updateSmall.content ?? []
  if (part?.type !== 'content' || part.content.type !== 'resource')
    throw new Error('Expected a resource')
  const resource = part.content.resource
  for (const replacement of [
    { ...resource, uri: 'file:///remote-path' },
    { ...resource, blob: 'aW52YWxpZCBieXRlcw==' },
    { ...resource, mimeType: 'image/png' },
    { ...resource, blob: exact.data! + 'AAAA' },
  ]) {
    const [event] = acpSessionUpdateToPrintModeEvents({
      ...updateSmall,
      content: [summary, { type: 'content', content: { type: 'resource', resource: replacement } }],
    }, activeRun())
    expect(event).toMatchObject({
      type: 'tool_result',
      browserEvidence: [{ status: 'unavailable', artifact: { path: `openbuff://browser/${small.artifact.sha256}` } }],
    })
    expect(event.type === 'tool_result' && event.browserEvidence?.[0].data).toBeUndefined()
  }
})
