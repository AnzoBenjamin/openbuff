import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildReadFilesResultV1 } from '@codebuff/common/tools/results/filesystem'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import { OpenbuffClient } from '../client'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { createGateReadEvidence } from '../services/gate-read-evidence'
import { sdkCallbackOptions } from './sdk-callback-fixture'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { GateWorkspace } from '@codebuff/common/util/gate-workspace'

import type { ReadFilesItemV1 } from '@codebuff/common/tools/results/filesystem'

const path = 'pkg/check.test.ts'
const content = 'first\r\nsecond\n'
const digest = getExactContentHash(content)
const bytes = Buffer.byteLength(content)
const marker = `${digest}:${bytes}`
const actor = 'actor-in-first-worktree'

function range(startLine: 1 | 2, override?: { document?: string; checked?: boolean }): ReadFilesItemV1 {
  const first = 'first\r\n'
  const second = override?.document?.slice(first.length) ?? 'second\n'
  const raw = startLine === 1 ? first : second
  const display = raw.replaceAll('\r\n', '\n')
  return {
    requestIndex: 0, path, selector: 'range', status: 'ok', startLine,
    endLine: startLine, totalLines: 2, content: display, sourceContent: display,
    complete: true, metadataComplete: true,
    editAnchor: {
      startLine, endLine: startLine, contentHash: getExactContentHash(display), readCapability: 'fixture-capability',
      rawBasis: {
        version: 1, scope: 'lines', rawHash: getExactContentHash(raw),
        documentRawHash: getExactContentHash(override?.document ?? content), documentBytes: bytes,
        startByte: startLine === 1 ? 0 : first.length,
        endByteExclusive: startLine === 1 ? first.length : bytes,
        documentBom: 'none', includesBom: false, endTerminator: startLine === 1 ? 'crlf' : 'lf',
        view: 'descriptor', coherence: override?.checked === false ? 'observed' : 'checked', generation: 'fixture-inode-generation',
      },
    },
  }
}
const result = (...items: ReadFilesItemV1[]) => buildReadFilesResultV1(items)

test('retains a complete exact-byte cover only for one actor and one raw document', () => {
  const ledger = createGateReadEvidence()
  ledger.record(actor, result(range(2)))
  expect(ledger.covers(actor, path, marker)).toBe(false)
  ledger.record('other-actor', result(range(1)))
  expect(ledger.covers(actor, path, marker)).toBe(false)
  ledger.record(actor, result(range(1)))
  expect(ledger.covers(actor, path, marker)).toBe(true)
  expect(ledger.covers('other-actor', path, marker)).toBe(false)
  expect(createGateReadEvidence().covers(actor, path, marker)).toBe(false)
  expect(ledger.covers(actor, 'other/check.test.ts', marker)).toBe(false)

  const changed = 'first\r\nSECOND\n'
  ledger.record(actor, result(range(2, { document: changed })))
  expect(ledger.covers(actor, path, `${getExactContentHash(changed)}:${bytes}`)).toBe(false)
  expect(ledger.covers(actor, path, marker)).toBe(false)
  ledger.record(actor, result(range(1, { document: changed })))
  expect(ledger.covers(actor, path, `${getExactContentHash(changed)}:${bytes}`)).toBe(true)
})

test('an unchecked range, oversized item or generic I/O error supplies no credit; not-found is absence only', () => {
  const ledger = createGateReadEvidence()
  ledger.record(actor, result(range(1, { checked: false })))
  ledger.record(actor, result(range(2)))
  expect(ledger.covers(actor, path, marker)).toBe(false)
  ledger.record(actor, result({ requestIndex: 0, path, selector: 'file', status: 'error', error: { code: 'io_error', message: 'unavailable', retryable: false } }))
  expect(ledger.covers(actor, path, 'missing')).toBe(false)
  ledger.record(actor, result({ requestIndex: 0, path, selector: 'file', status: 'partial', content: 'first', complete: false, template: false }))
  expect(ledger.covers(actor, path, marker)).toBe(false)
  ledger.record(actor, result({ requestIndex: 0, path, selector: 'file', status: 'error', error: { code: 'not_found', message: 'absent', retryable: false } }))
  expect(ledger.covers(actor, path, marker)).toBe(false)
})

test('real SDK roots separate identical bytes; an admitted content override changes the request basis', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-gate-basis-')))
  const config = join(dir, 'openbuff.json')
  const probe: AgentDefinition = {
    id: 'base2-identity-probe', displayName: 'Gate basis probe',
    toolNames: ['set_output'], outputMode: 'structured_output',
    programmaticConfig: { base2TurnContext: true },
    handleSteps: function* ({ params }) {
      const workspace = (params?.orchestrationControlPlane as { gateWorkspace?: GateWorkspace | null })?.gateWorkspace
      yield { toolName: 'set_output', input: { data: {
        workspace: workspace ? {
          identity: workspace.identity,
          request: workspace.requestFingerprint,
          file: workspace.observe('fixture.ts'),
        } : null,
      } } }
    },
  }
  const run = async (root: string, text: string, injected = false) => {
    const options = sdkCallbackOptions(root, { fsSource: injected ? createNodeFileSystem() : undefined })
    const result = await new OpenbuffClient({
      ...options, agentDefinitions: [probe], repositoryIntelligence: false,
      harnessStateDir: join(dir, 'harness'),
      hostConfiguration: { ...options.hostConfiguration!, selection: { kind: 'explicit', path: config, required: true } },
    }).run({ agent: probe.id, prompt: 'Identical prompt', content: [{ type: 'text', text }] })
    if (result.output.type !== 'structuredOutput') throw new Error(JSON.stringify(result.output))
    return (result.output.value as { workspace: { identity: string; request: string; file: unknown } | null }).workspace
  }
  try {
    writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/model',
      providers: { fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] } },
    }))
    const left = join(dir, 'left')
    const right = join(dir, 'right')
    for (const root of [left, right]) {
      mkdirSync(root)
      writeFileSync(join(root, 'fixture.ts'), 'export const value = 5\n')
    }
    const a = await run(left, 'first requirement')
    const b = await run(right, 'first requirement')
    const differentContent = await run(left, 'different requirement')
    expect(a).toMatchObject({ identity: expect.any(String), request: expect.any(String), file: { kind: 'file' } })
    expect(b).toMatchObject({ identity: expect.any(String), request: a!.request, file: a!.file })
    expect(b!.identity).not.toBe(a!.identity)
    expect(differentContent).toMatchObject({ identity: a!.identity, file: a!.file })
    expect(differentContent!.request).not.toBe(a!.request)
    expect(await run(left, 'first requirement', true)).toBeNull()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('span coverage credits exactly the lines read, of exactly these bytes', async () => {
  const { lineContentSpans } = await import('@codebuff/common/util/gate-line-spans')
  const [line1, line2] = lineContentSpans(content)
  const ledger = createGateReadEvidence()
  expect(ledger.coversSpans(actor, path, marker, [line2!])).toBe(false)
  ledger.record(actor, result(range(2)))
  expect(ledger.coversSpans(actor, path, marker, [line2!])).toBe(true)
  // An unread line is not covered, and neither is a span list that includes it.
  expect(ledger.coversSpans(actor, path, marker, [line1!])).toBe(false)
  expect(ledger.coversSpans(actor, path, marker, [line1!, line2!])).toBe(false)
  // Another actor's reads and other bytes never count; an empty request is not coverage.
  expect(ledger.coversSpans('other-actor', path, marker, [line2!])).toBe(false)
  expect(ledger.coversSpans(actor, path, `${getExactContentHash('x')}:1`, [line2!])).toBe(false)
  expect(ledger.coversSpans(actor, path, marker, [])).toBe(false)
  ledger.record(actor, result(range(1)))
  expect(ledger.coversSpans(actor, path, marker, [line1!, line2!])).toBe(true)
})

test('the real SDK gate workspace retains approved content, describes later changes and keeps the text reader host-side', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-gate-delta-')))
  const config = join(dir, 'openbuff.json')
  const root = join(dir, 'root')
  const fixture = join(root, 'fixture.ts')
  const probe: AgentDefinition = {
    id: 'base2-delta-probe', displayName: 'Gate delta probe',
    toolNames: ['set_output'], outputMode: 'structured_output',
    programmaticConfig: { base2TurnContext: true },
    handleSteps: function* ({ params }) {
      const workspace = (params?.orchestrationControlPlane as { gateWorkspace?: GateWorkspace | null })?.gateWorkspace
      const fixturePath = (globalThis as { __gateDeltaFixture?: string }).__gateDeltaFixture!
      const fs = (globalThis as any).process.getBuiltinModule('node:fs')
      const observe = () => {
        const observed = workspace!.observe('fixture.ts')
        return observed.kind === 'file' ? `sha256:${observed.digest}:${observed.byteLength}` : 'none'
      }
      const approved = observe()
      const staleRetained = workspace?.retainReviewedContent?.('fixture.ts', `sha256:${'0'.repeat(64)}:1`)
      const retained = workspace?.retainReviewedContent?.('fixture.ts', approved)
      const query = { path: 'fixture.ts', priorMarker: approved, contextLines: 1, maxPatchChars: 1_000 }
      const unchanged = workspace?.describeChangesSince?.(query)
      fs.writeFileSync(fixturePath, 'alpha = 1\nbeta = 20\ngamma = 3\ndelta = 4\n')
      const changed = workspace?.describeChangesSince?.(query)
      yield { toolName: 'set_output', input: { data: {
        exposesReader: !!workspace && 'readReviewedText' in workspace,
        staleRetained,
        retained,
        unchanged,
        changed,
        currentMarker: observe(),
        strangerRead: workspace?.hasChildReadLines?.({
          agentId: 'not-a-child', agentType: 'reliability-reviewer', path: 'fixture.ts',
          marker: observe(), lines: [[2, 2]],
        }),
      } } }
    },
  }
  try {
    writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/model',
      providers: { fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] } },
    }))
    mkdirSync(root)
    writeFileSync(fixture, 'alpha = 1\nbeta = 2\ngamma = 3\ndelta = 4\n')
    ;(globalThis as { __gateDeltaFixture?: string }).__gateDeltaFixture = fixture
    // A native filesystem: the host refuses a gate workspace over an injected one.
    const options = sdkCallbackOptions(root, { fsSource: undefined })
    const result = await new OpenbuffClient({
      ...options, agentDefinitions: [probe], repositoryIntelligence: false,
      harnessStateDir: join(dir, 'harness'),
      hostConfiguration: { ...options.hostConfiguration!, selection: { kind: 'explicit', path: config, required: true } },
    }).run({ agent: probe.id, prompt: 'Probe the gate delta capability', content: [{ type: 'text', text: 'delta probe' }] })
    if (result.output.type !== 'structuredOutput') throw new Error(JSON.stringify(result.output))
    const value = result.output.value as Record<string, any>
    expect(value.exposesReader).toBe(false)
    expect(value.staleRetained).toBe(false)
    expect(value.retained).toBe(true)
    expect(value.unchanged).toEqual({ status: 'unchanged', reason: 'same-bytes' })
    expect(value.changed).toMatchObject({
      status: 'changed',
      marker: value.currentMarker,
      totalLines: 4,
      changedLines: 2,
      declarationChanged: false,
      regions: [[1, 3]],
    })
    expect(value.changed.patch).toContain('-beta = 2')
    expect(value.changed.patch).toContain('+beta = 20')
    expect(value.strangerRead).toBe(false)
  } finally {
    delete (globalThis as { __gateDeltaFixture?: string }).__gateDeltaFixture
    rmSync(dir, { recursive: true, force: true })
  }
})
