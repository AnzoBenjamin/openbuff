import { expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { PNG } from 'pngjs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { mkdtemp, readFile, realpath, stat, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { executionFixture } from '../../../common/src/mcp/__tests__/execution-fixture'
import { OpenbuffClient } from '../client'
import { browserLogs, stopBrowserSessionsByOwner } from '../tools/browser-logs'
import { captureBrowserHostPolicy } from '../tools/browser-logs-policy'
import * as browserResearchModule from '../tools/browser-research'
import { createBrowserResearch } from '../tools/browser-research'
import { startBrowserResearchEgressForTests } from '../tools/browser-research-egress'

import type { BrowserAction } from '@codebuff/common/browser-actions'
import type { BrowserResearchResult } from '@codebuff/common/tools/params/tool/web-search'
import type { CodebuffToolCall } from '@codebuff/common/tools/list'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { AddressInfo } from 'node:net'

const pinned = process.env.OPENBUFF_AGENT_BROWSER_PATH
const chrome = process.env.CHROME_PATH
const available = Boolean(
  pinned && chrome && process.platform === 'linux' && process.arch === 'x64',
)
const origin = 'http://docs.openbuff-fixture.net'
const ARTICLE = 'The rendered article records 42 documented observations.'

// Real pinned daemon and real Chromium; only the SDK egress dial is routed
// to this local fixture after normal origin/port and public-address checks.
test.skipIf(!available)(
  'renders dynamic documentation, follows fresh refs, retains artifacts and isolates cancellation',
  async () => {
    const proxyRoutes: string[] = []
    const requests: string[] = []
    let docReads = 0
    const fixture = createServer((req, res) => {
      const pathname = req.url ?? ''
      requests.push(pathname)
      if (pathname === '/rate')
        return res.writeHead(429, { 'Retry-After': '15' }).end('rate limited')
      if (pathname === '/redirect')
        return res.writeHead(302, { Location: `${privateOrigin}/sink` }).end()
      if (pathname === '/activity')
        return res
          .writeHead(200, { 'Content-Type': 'text/event-stream' })
          .write('data: hello\n\n')
      res.setHeader('Content-Type', 'text/html')
      res.setHeader('Cache-Control', 'no-store')
      if (pathname === '/signin') return res.end('<title>Sign in</title><main>Authentication required.</main>')
      if (pathname === '/second')
        return res.end(
          `<title>Second chapter</title><main>Second chapter evidence, retrieval ${requests.filter(url => url === '/second').length}.</main>`,
        )
      docReads++
      res.end(`<title>Research fixture</title><main>Document generation ${docReads}<article id="article">Loading…</article>
      <a href="/second">Second chapter</a><img src="${privateOrigin}/sink"><script>
      new EventSource('/activity');
      setTimeout(() => document.querySelector('#article').textContent = ${JSON.stringify(ARTICLE)}, 140);
      </script></main>`)
    })
    await new Promise<void>((resolve) =>
      fixture.listen(0, '127.0.0.1', resolve),
    )
    const port = (fixture.address() as AddressInfo).port
    const privateOrigin = `http://127.0.0.1:${port}`
    const resolve = async (input: string) => {
      const url = new URL(input)
      proxyRoutes.push(url.href)
      if (url.origin !== origin)
        throw new Error('Fixture denied this destination.')
      return { url, address: '93.184.216.34' }
    }
    const host = executionFixture()
    const research = createBrowserResearch({
      environment: { OPENBUFF_AGENT_BROWSER_PATH: pinned },
      inheritedNames: [
        'PROJECT_VALUE',
        'OPENAI_API_KEY',
        'CUSTOM_PROVIDER_KEY',
      ],
      resolve,
      startEgress: () =>
        startBrowserResearchEgressForTests({
          resolve,
          dial: () => createConnection(port, '127.0.0.1'),
        }),
    })
    const launches: Array<{
      cwd: string
      pid: number
      args: readonly string[]
      home: string
    }> = []
    const defaultSpawn = (await import('node:child_process')).spawn
    const call = async (
      key: string,
      input: Partial<CodebuffToolCall<'web_search'>['input']>,
      signal?: AbortSignal,
    ) => {
      const result = await research.execute(
        key,
        { depth: 'standard', include_links: true, max_links: 40, ...input },
        {
          ...host.context(signal?.aborted ? undefined : signal),
          signal,
          resources: host.resources,
          chromePath: () => chrome!,
          spawn: (file, args, options) => {
            expect(options?.env).not.toHaveProperty('OPENAI_API_KEY')
            expect(options?.env).not.toHaveProperty('CUSTOM_PROVIDER_KEY')
            expect(options?.env).not.toHaveProperty('PROJECT_VALUE')
            const child = defaultSpawn(file, [...(args ?? [])], options ?? {})
            launches.push({
              cwd: String(options?.cwd),
              pid: child.pid!,
              args: args ?? [],
              home: options?.env?.HOME!,
            })
            return child
          },
        },
      )
      return result[0].value as BrowserResearchResult
    }
    const evidence = new Set<string>()
    const receipt = (value: BrowserResearchResult) => {
      if (value.artifact) evidence.add(path.dirname(value.artifact.path))
      if (value.source?.artifact)
        evidence.add(path.dirname(value.source.artifact.path))
      return value
    }
    try {
      expect(await call('A', { url: `${privateOrigin}/sink` })).toMatchObject({
        status: 'denied',
      })
      const denied = new AbortController()
      denied.abort()
      expect(
        await call('A', { url: `${origin}/doc` }, denied.signal),
      ).toMatchObject({ status: 'cancelled' })
      expect(launches).toHaveLength(0)
      const first = await call('A', {
        browser: { type: 'open', url: `${origin}/doc` },
      })
      if (first.status !== 'ok')
        throw new Error(
          JSON.stringify({ first, requests, proxyRoutes, launches }),
        )
      expect(first).toMatchObject({ status: 'ok', url: `${origin}/doc` })
      expect(
        await call('A', { browser: { type: 'wait_for_text', text: ARTICLE } }),
      ).toMatchObject({ status: 'ok' })
      const read = receipt(await call('A', { browser: { type: 'read' } }))
      expect(read.result).toContain(ARTICLE)
      expect(read.source).toMatchObject({
        url: `${origin}/doc`,
        coverage: 'complete',
      })
      expect(
        createHash('sha256')
          .update(await readFile(read.source!.artifact!.path))
          .digest('hex'),
      ).toBe(read.source!.textSha256)
      const snap = receipt(await call('A', { browser: { type: 'snapshot' } }))
      expect(snap.links).toContainEqual(
        expect.objectContaining({
          href: `${origin}/second`,
          text: 'Second chapter',
        }),
      )
      const link = snap.links!.find((link) => link.href === `${origin}/second`)
      const follow = {
        type: 'follow' as const,
        snapshotId: snap.snapshotId!,
        ref: link!.ref!,
      }
      expect(await call('A', { browser: follow })).toMatchObject({
        status: 'ok',
        url: `${origin}/second`,
      })
      expect(await call('A', { browser: follow })).toMatchObject({
        status: 'error',
        errorMessage: expect.stringContaining('fresh snapshot'),
      })
      const screenshot = receipt(
        await call('A', { browser: { type: 'screenshot' } }),
      )
      expect(screenshot).toMatchObject({
        status: 'ok',
        artifact: { mediaType: 'image/png', width: 1280 },
      })
      expect((await stat(screenshot.artifact!.path)).size).toBe(
        screenshot.artifact!.bytes,
      )
      const pdf = receipt(await call('A', { browser: { type: 'pdf' } }))
      expect(pdf).toMatchObject({
        status: 'ok',
        artifact: { mediaType: 'application/pdf' },
      })
      const tabs = await call('A', { browser: { type: 'tabs' } })
      const firstTab = tabs.tabs?.find((tab) => tab.active)?.id
      expect(firstTab).toBeDefined()
      expect(
        await call('A', { browser: { type: 'new_tab', url: `${origin}/doc` } }),
      ).toMatchObject({ status: 'ok' })
      expect(
        (await call('A', { browser: { type: 'tabs' } })).tabs,
      ).toHaveLength(2)
      expect(
        await call('A', { browser: { type: 'switch_tab', tab: firstTab! } }),
      ).toMatchObject({ status: 'ok', url: `${origin}/second` })
      const saved = receipt(await call('A', { url: `${origin}/second` }))
      const requestCount = requests.filter((url) => url === '/second').length
      expect(await call('A', { url: `${origin}/second` })).toMatchObject({
        cached: true,
        source: { sourceId: saved.source?.sourceId },
      })
      expect(requests.filter((url) => url === '/second')).toHaveLength(
        requestCount,
      )
      const refreshed = receipt(await call('A', { url: `${origin}/second`, refresh: true }))
      expect(refreshed).toMatchObject({ status: 'ok' })
      expect(refreshed.source?.textSha256).toBeDefined()
      expect(refreshed.source?.textSha256 === saved.source?.textSha256).toBe(false)
      expect(requests.filter((url) => url === '/second')).toHaveLength(
        requestCount + 1,
      )
      expect(
        await call('A', {
          browser: { type: 'open', url: `${origin}/redirect` },
        }),
      ).not.toHaveProperty('source')
      expect(requests).toContain('/redirect')
      const login = await call('A', { url: `${origin}/signin` })
      expect(login).toMatchObject({ status: 'blocked', errorMessage: 'Authentication required' })
      expect(login).not.toHaveProperty('source')

      const sibling = new AbortController()
      expect(
        await call(
          'B',
          { browser: { type: 'open', url: `${origin}/second` } },
          sibling.signal,
        ),
      ).toMatchObject({ status: 'ok' })
      const siblingWait = call(
        'B',
        { browser: { type: 'wait_for_text', text: 'will not appear' } },
        sibling.signal,
      )
      setTimeout(() => sibling.abort(), 100)
      expect(await siblingWait).toMatchObject({ status: 'cancelled' })
      expect(new Set(launches.map((launch) => launch.home)).size).toBe(2)
      expect(
        launches.slice(2).every((launch) => !existsSync(`/proc/${launch.pid}`)),
      ).toBe(true)
      expect(
        launches
          .slice(0, 2)
          .every((launch) => existsSync(`/proc/${launch.pid}`)),
      ).toBe(true)
      expect(
        await call('A', { browser: { type: 'open', url: `${origin}/second` } }),
      ).toMatchObject({ status: 'ok' })
      expect(await call('A', { url: `${origin}/rate` })).toMatchObject({
        status: 'blocked',
        retryAfterSeconds: 15,
      })
      expect(await call('A', { url: `${origin}/rate` })).toMatchObject({
        status: 'blocked',
      })
      expect(requests.filter((url) => url === '/rate')).toHaveLength(1)
      expect(
        await call('A', { url: `${origin}/doc`, refresh: true }),
      ).toMatchObject({ status: 'blocked' }) // same-host cooldown is honored
      const next = await call('A', {
        browser: { type: 'new_tab', url: `${origin}/second` },
      })
      expect(next.status).toBe('blocked')
      await research.close()
      expect(launches).toHaveLength(4)
      for (const { pid, home } of launches) {
        expect(existsSync(`/proc/${pid}`)).toBe(false)
        expect(existsSync(home)).toBe(false)
      }
      expect(requests).not.toContain('/sink')
      expect(existsSync(pdf.artifact!.path)).toBe(true)
    } finally {
      await research.close()
      host.close()
      fixture.closeAllConnections()
      await new Promise<void>((resolve) => fixture.close(() => resolve()))
      for (const dir of evidence)
        await rm(dir, { recursive: true, force: true })
    }
  },
  65_000,
)

// This drives the real SDK tool callback and set_output path through a
// serialized agent template, without needing a live model/provider.
test.skipIf(!available)(
  'headless SDK delivers an actual rendered research source and grounded citation',
  async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'openbuff-research-sdk-')),
    )
    const fixture = createServer((_req, res) => {
      res
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end(`<title>SDK browser evidence</title><main>${ARTICLE}</main>`)
    })
    await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done))
    const port = (fixture.address() as AddressInfo).port
    const resolve = async (input: string) => {
      const url = new URL(input)
      if (url.origin !== origin) throw new Error('Fixture denied destination')
      return { url, address: '93.184.216.34' }
    }
    const realService = browserResearchModule.createBrowserResearch
    const restore = spyOn(
      browserResearchModule,
      'createBrowserResearch',
    ).mockImplementation((options) =>
      realService({
        ...options,
        resolve,
        startEgress: () =>
          startBrowserResearchEgressForTests({
            resolve,
            dial: () => createConnection(port, '127.0.0.1'),
          }),
      }),
    )
    const agent: AgentDefinition = {
      id: 'researcher-web',
      displayName: 'Serialized research fixture',
      model: 'fixture/offline',
      toolNames: ['web_search', 'set_output'],
      outputMode: 'structured_output',
      handleSteps: function* () {
        const url = 'http://docs.openbuff-fixture.net/guide'
        const loaded = yield { toolName: 'web_search', input: { url } }
        const result = loaded.toolResult?.[0]
        const value =
          result?.type === 'json'
            ? (result.value as {
                source?: { url: string }
                errorMessage?: string
              })
            : undefined
        const citation = value?.source?.url
        yield {
          toolName: 'set_output',
          input: {
            questions: [
              {
                question: 'What was observed?',
                status: citation ? 'answered' : 'failed',
                answer: citation
                  ? 'The article records 42 observations.'
                  : (value?.errorMessage ?? 'No evidence'),
                citations: citation ? [citation] : [],
              },
            ],
            sources: citation
              ? [
                  {
                    url: citation,
                    title: 'must be replaced with observed title',
                  },
                ]
              : [],
            skippedQuestions: [],
          },
        }
      },
    }
    let evidenceDirectory: string | undefined
    try {
      const client = new OpenbuffClient({
        cwd: root,
        projectFiles: {},
        knowledgeFiles: {},
        repositoryIntelligence: false,
        harnessStateDir: path.join(root, 'harness'),
        hostConfiguration: {
          environment: {
            PATH: '/usr/bin:/bin',
            OPENBUFF_TELEMETRY: '0',
            DO_NOT_TRACK: '1',
            OPENBUFF_AGENT_BROWSER_PATH: pinned,
            CHROME_PATH: chrome,
          },
          platform: process.platform,
          invocationCwd: root,
          projectRoot: root,
          home: { kind: 'none' },
          globals: { kind: 'disabled' },
          selection: { kind: 'none' },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
      })
      const events: PrintModeEvent[] = []
      const result = await client.run({
        agent,
        prompt: 'Read the local guide fixture.',
        params: { backend: 'agent-browser' },
        browserEvidenceDelivery: 'inline',
        handleEvent: (event) => {
          events.push(event)
        },
      })
      expect(result.runOutcome?.termination).toBe('completed')
      const output =
        result.output.type === 'structuredOutput'
          ? result.output.value
          : undefined
      const expected = {
        url: `${origin}/guide`,
        title: 'SDK browser evidence',
        excerpt: expect.stringContaining(ARTICLE),
        backend: 'agent-browser',
        coverage: 'complete',
      }
      expect(output).toMatchObject({
        questions: [
          {
            status: 'answered',
            citations: [`${origin}/guide`],
            sourceIds: [expect.stringMatching(/^web:/)],
          },
        ],
        sources: [expected],
        skippedQuestions: [],
      })
      const source = (output?.sources as BrowserResearchResult['source'][])[0]!
      evidenceDirectory = path.dirname(source.artifact!.path)
      expect(await readFile(source.artifact!.path, 'utf8')).toContain(ARTICLE)
      expect(
        events.find(
          (event) =>
            event.type === 'tool_result' && event.toolName === 'web_search',
        ),
      ).toMatchObject({
        output: [{ type: 'json', value: { source: expected } }],
        browserEvidence: [
          {
            status: 'inline',
            artifact: source.artifact,
            data: (await readFile(source.artifact!.path)).toString('base64'),
          },
        ],
      })
    } finally {
      restore.mockRestore()
      fixture.closeAllConnections()
      await new Promise<void>((done) => fixture.close(() => done()))
      await rm(root, { recursive: true, force: true })
      if (evidenceDirectory)
        await rm(evidenceDirectory, { recursive: true, force: true })
    }
  },
  45_000,
)

test.skipIf(!chrome || process.platform !== 'linux')(
  'legacy Chrome browser-use navigates, clicks and preserves diagnostic media',
  async () => {
    const fixture = createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html')
      res.end(
        req.url === '/next'
          ? '<title>Next page</title><style>@keyframes watch{from{color:coral}to{color:navy}} main{animation: watch 1s infinite alternate}</style><main>Reached the next page.</main>'
          : '<title>Start page</title><a id="next" href="/next">Next page</a>',
      )
    })
    await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done))
    const host = executionFixture()
    const owner = {
      clientSessionId: 'legacy-fixture',
      rootRunId: 'legacy-fixture',
      parentRunId: 'browser-use',
      parentAgentId: 'browser-use',
      projectRoot: process.cwd(),
    }
    const url = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`
    const policy = captureBrowserHostPolicy({ OPENBUFF_BROWSER_INTERACTION_ORIGINS: url })
    const act = (action: BrowserAction) =>
      browserLogs(action, owner, {
        ...host.context(),
        resources: host.resources,
        executablePath: chrome!,
        policy,
      })
    let evidenceDirectory: string | undefined
    try {
      expect((await act({ type: 'navigate', url }))[0]).toMatchObject({
        value: { success: true, title: 'Start page' },
      })
      expect((await act({ type: 'snapshot' }))[0]).toMatchObject({
        value: {
          success: true,
          elements: [expect.objectContaining({ selector: '#next' })],
        },
      })
      expect(
        (
          await act({
            type: 'click',
            selector: '#next',
            waitForNavigation: true,
          })
        )[0],
      ).toMatchObject({ value: { success: true, url: `${url}/next` } })
      expect(
        (
          await act({
            type: 'pixel_diff',
            expectedImageBase64: PNG.sync
              .write(new PNG({ width: 2, height: 2 }))
              .toString('base64'),
          })
        )[0],
      ).toMatchObject({
        value: {
          success: false,
          error: expect.stringContaining('dimensions differ'),
        },
      })
      expect(
        (await act({ type: 'recording', operation: 'start' }))[0],
      ).toMatchObject({ value: { success: true } })
      await new Promise((resolve) => setTimeout(resolve, 220))
      const result = await act({
        type: 'diagnose',
        steps: [
          {
            label: 'image capture',
            action: { type: 'screenshot', screenshotCompression: 'png' },
          },
          { label: 'print capture', action: { type: 'pdf' } },
          {
            label: 'recording capture',
            action: { type: 'recording', operation: 'stop' },
          },
          {
            label: 'missing log',
            action: { type: 'snapshot' },
            expectedLogs: ['not emitted'],
          },
        ],
      })
      expect(result[0]).toMatchObject({
        value: { success: false, result: { passedSteps: 3, omittedMedia: 0 } },
      })
      expect(result[1]).toMatchObject({ type: 'media', mediaType: 'image/png' })
      expect(result[2]).toMatchObject({
        type: 'media',
        mediaType: 'image/apng',
      })
      const payload =
        result[0]?.type === 'json'
          ? (result[0].value.result as {
              results: Array<{
                response: {
                  artifact?: {
                    path: string
                    bytes: number
                    sha256: string
                    width?: number
                    height?: number
                  }
                }
              }>
            })
          : undefined
      const pdf = payload?.results[1]?.response.artifact?.path
      const apng = payload?.results[2]?.response.artifact
      expect(pdf).toBeDefined()
      if (!apng) throw new Error('No retained APNG receipt.')
      expect(apng.width).toBeGreaterThan(0)
      expect(apng.height).toBeGreaterThan(0)
      evidenceDirectory = path.dirname(pdf!)
      const recording = await readFile(apng.path)
      expect(recording.includes('acTL')).toBe(true)
      expect(recording.length).toBe(apng.bytes)
      expect(createHash('sha256').update(recording).digest('hex')).toBe(
        apng.sha256,
      )
      expect((await readFile(pdf!)).subarray(0, 5).toString()).toBe('%PDF-')
    } finally {
      await stopBrowserSessionsByOwner(owner)
      host.close()
      fixture.closeAllConnections()
      await new Promise<void>((done) => fixture.close(() => done()))
      if (evidenceDirectory)
        await rm(evidenceDirectory, { recursive: true, force: true })
    }
  },
  50_000,
)
