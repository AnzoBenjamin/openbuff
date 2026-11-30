import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { auditCoverageDomains } from '@codebuff/common/tools/params/tool/audit-intelligence'
import { getExactContentHash } from '@codebuff/common/util/content-hash'

import { OpenbuffClient } from '../client'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'

const relativeSessions = '.agents/sessions'
const inspected = 'export function exportFeature() { return 1 }\n'
const report = '# Bound audit\n\nSource inspection only. No release assessment.'
const approved = { lane: 'durable', approval: 'write-audit-artifacts', features: ['export'] } as const

for (const scenario of ['verified', 'source changed', 'mismatched shard'] as const) {
  test.skipIf(process.platform !== 'linux')(`configured SDK audit host uses bound, data-only workers: ${scenario}`, async () => {
    const temp = await realpath(await mkdtemp(path.join(tmpdir(), 'openbuff-scoped-audit-')))
    const cwd = path.join(temp, 'repo')
    const state = path.join(temp, 'state')
    const config = path.join(temp, 'openbuff.json')
    const source = path.join(cwd, 'sdk/export.ts')
    const providers: string[] = []
    const server = startFakeLlmServer({
      openAiReply({ body }) {
        const model = body.model as string
        const tools = (body.tools as Array<{ function: { name: string } }>).map(({ function: tool }) => tool.name)
        expect(tools).toEqual(['set_output'])
        const messages = (body.messages as Array<{ role: string; content: unknown }>)
        const subject = model === 'draft' ? 'Write one source inspection report' : 'Inspect the assigned files against all supplied domains.'
        const data = messages.flatMap(({ content }) => typeof content === 'string'
          ? [content]
          : Array.isArray(content) ? content.flatMap((part) => typeof part?.text === 'string' ? [part.text] : []) : [])
          .find((text) => text.includes(subject))
        expect(typeof data, JSON.stringify(messages).slice(-3_000)).toBe('string')
        providers.push(model)
        if (model === 'draft') {
          expect(data).toContain('No issues found across all 8 declared domains')
          expect(data).not.toContain(inspected.trim())
          return { tool: 'set_output', input: { markdown: report } }
        }
        expect(model).toBe('shard')
        expect(data).toContain(JSON.stringify(inspected))
        const packetBody = /<audit-packet>(\{[^\n]+\})<\/audit-packet>/.exec(data ?? '')?.[1]
        expect(packetBody, data).toBeDefined()
        const packet = JSON.parse(packetBody!) as { subsystemId: string; files: { path: string; content: string }[] }
        expect(packet.files).toEqual([{ path: `${packet.subsystemId}/export.ts`, content: inspected }])
        return { tool: 'set_output', input: {
          findings: [], noIssuesFound: true,
          coverage: { files: scenario === 'mismatched shard' ? ['foreign.ts'] : packet.files.map(({ path }) => path), domains: [...auditCoverageDomains] },
        } }
      },
    })
    const fetch = globalThis.fetch
    let fetched = 0
    const transport = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input)
        expect(url).toBe(`${server.baseURL}/v1/chat/completions`)
        expect(new Headers(init?.headers).get('authorization')).toBeNull()
        const response = await fetch(input, init)
        if (++fetched === 1) {
          // Changing configuration on disk between workers must not grant a
          // new route or widen egress for a packet already admitted.
          await writeFile(config, '{"defaultModel":"unavailable/other"}\n')
          if (scenario === 'source changed') await writeFile(source, inspected.replace('return 1', 'return 2'))
        }
        return response
      }, { preconnect() { throw new Error('No preconnect in audit fixture') } },
    ))
    try {
      await mkdir(path.join(cwd, relativeSessions), { recursive: true })
      await mkdir(state, { mode: 0o700 })
      for (const dir of ['agents', 'cli', 'sdk']) {
        await mkdir(path.join(cwd, dir))
        await writeFile(path.join(cwd, dir, 'export.ts'), inspected)
      }
      await writeFile(config, JSON.stringify({
        defaultModel: 'fixture/shard',
        agents: { 'general-agent': 'fixture/shard', synthesizer: 'fixture/draft' },
        providers: { fixture: { type: 'openai-compatible', baseURL: `${server.baseURL}/v1`, models: ['shard', 'draft'] } },
      }))
      const client = new OpenbuffClient({
        cwd, harnessStateDir: state, runTimeoutMs: 15_000, logger: silentLogger,
        hostConfiguration: {
          environment: { PATH: '/usr/bin:/bin', OPENBUFF_TELEMETRY: '0', OPENBUFF_PROCESS_SUPERVISION: '0' },
          platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
          home: { kind: 'none' }, globals: { kind: 'disabled' },
          selection: { kind: 'explicit', path: config, required: true },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
      })
      expect(await client.runScopedAudit({ lane: 'plan', features: ['export'] })).toMatchObject({ status: 'inline', lane: 'plan' })
      expect(await client.runScopedAudit({ lane: 'durable', features: ['export'] })).toMatchObject({ status: 'inline', reason: 'audit-artifact-approval-required' })
      expect(providers).toEqual([])
      expect(await readdir(state)).toEqual([])
      expect(await readdir(path.join(cwd, relativeSessions))).toEqual([])
      const outcome = await client.runScopedAudit({ ...approved, features: [...approved.features] })
      if (scenario === 'verified') {
        expect(providers).toEqual(['shard', 'shard', 'shard', 'draft'])
        expect(outcome).toMatchObject({ status: 'written', inspectionComplete: true, readinessComplete: false,
          reportReceipt: { contentHash: getExactContentHash(`${report}\n`) } })
        if (outcome.status !== 'written') throw new Error(outcome.reason)
        expect(await readFile(path.join(cwd, outcome.reportPath), 'utf8')).toBe(`${report}\n`)
        expect((await readdir(path.join(cwd, relativeSessions))).length).toBe(1)
        const session = path.join(cwd, relativeSessions, outcome.reportReceipt.sessionSlug)
        expect((await readdir(session)).sort()).toEqual(['AUDIT-REPORT.md', 'findings'])
        expect((await readdir(path.join(session, 'findings'))).sort()).toEqual(['shard-1.md', 'shard-2.md', 'shard-3.md'])
      } else {
        expect(outcome).toMatchObject({ status: 'inline', inspectionComplete: false })
        expect(providers).toEqual(scenario === 'source changed' ? ['shard', 'shard'] : ['shard'])
        if (scenario === 'source changed') expect(outcome).toMatchObject({ reason: 'source-basis-changed' })
        for (const session of await readdir(path.join(cwd, relativeSessions)))
          expect(await readdir(path.join(cwd, relativeSessions, session))).not.toContain('AUDIT-REPORT.md')
      }
      expect(await readFile(source, 'utf8')).toBe(scenario === 'source changed' ? inspected.replace('return 1', 'return 2') : inspected)
    } finally {
      transport.mockRestore()
      server.stop()
      await rm(temp, { recursive: true, force: true })
    }
  }, 30_000)
}

test.skipIf(process.platform !== 'linux')('the filesystem root is not an audit workspace', async () => {
  const client = new OpenbuffClient({ cwd: '/', logger: silentLogger })
  expect(await client.runScopedAudit({ ...approved, features: ['export'] })).toMatchObject({
    status: 'inline', lane: 'unwritable', reason: 'unsafe-audit-root',
  })
})

test.skipIf(process.platform !== 'linux')('an audit ledger cannot alias the checkout root', async () => {
  const state = await realpath(await mkdtemp(path.join(tmpdir(), 'openbuff-audit-disjoint-')))
  const cwd = path.join(state, 'audit-artifacts-v1')
  const config = path.join(state, 'openbuff.json')
  try {
    await mkdir(path.join(cwd, relativeSessions), { recursive: true })
    await writeFile(config, '{}\n')
    const client = new OpenbuffClient({ cwd, harnessStateDir: state, logger: silentLogger,
      hostConfiguration: {
        environment: {}, platform: process.platform, invocationCwd: cwd, projectRoot: cwd,
        home: { kind: 'none' }, globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: config, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    expect(await client.runScopedAudit({ ...approved, features: ['export'] })).toMatchObject({ status: 'inline' })
    expect(await readdir(cwd)).toEqual(['.agents'])
    expect(await readdir(path.join(cwd, relativeSessions))).toEqual([])
  } finally { await rm(state, { recursive: true, force: true }) }
})
