import { expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

import {
  ClientSideConnection,
  ndJsonStream,
  PROTOCOL_VERSION,
  type Client,
  type CreateElicitationRequest,
} from '@agentclientprotocol/sdk'

import { createMockFs } from '@codebuff/common/testing/mocks/filesystem'
import { toolParams } from '@codebuff/common/tools/list'
import { closeIndexStorage, closeRepositoryIntelligenceV2Sessions } from '@codebuff/indexer'

import { OpenbuffClient } from '../client'
import { runServe } from '../serve/serve'
import { AcpSessionData } from '../services/acp/session-data'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'

import type { OpenbuffClientOptions, RunOptions } from '../run'
import type { RunState } from '../run-state'
import type { PrintModeToolResult } from '@codebuff/common/types/print-mode'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

const leaf: AgentDefinition = {
  id: 'index-fixture-leaf',
  displayName: 'Index fixture leaf',
  toolNames: ['query_index', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const index = yield {
      toolName: 'query_index',
      input: { query: 'retrievalcanary', pathPrefixes: ['src'] },
    }
    yield { toolName: 'set_output', input: { index: index?.toolResult } }
  },
}

const root: AgentDefinition = {
  id: 'index-fixture-root',
  displayName: 'Index fixture root',
  toolNames: ['query_index', 'ask_user', 'spawn_agents', 'set_output'],
  spawnableAgents: ['index-fixture-leaf'],
  spawnableAgentToolMode: 'generic',
  outputMode: 'structured_output',
  handleSteps: function* () {
    const index = yield {
      toolName: 'query_index',
      input: { query: 'retrievalcanary' },
    }
    const answer = yield {
      toolName: 'ask_user',
      input: {
        questions: [
          {
            question: 'Choose a color',
            header: 'Color',
            multiSelect: false,
            options: [{ label: 'Blue' }, { label: 'Red' }],
          },
        ],
      },
    }
    const joined = yield {
      toolName: 'spawn_agents',
      input: {
        agents: [
          {
            agent_type: 'index-fixture-leaf',
            prompt: 'Query the workspace index.',
          },
        ],
      },
    }
    yield {
      toolName: 'set_output',
      input: {
        index: index?.toolResult,
        answer: answer?.toolResult,
        joined: joined?.toolResult,
      },
    }
  },
}

function fixtureClientOptions({
  dir,
  cwd,
  baseURL,
  enabled = true,
  semantic = false,
  backend,
}: {
  dir: string
  cwd: string
  baseURL: string
  enabled?: boolean
  semantic?: boolean
  backend?: 'embedded'
}): OpenbuffClientOptions {
  const configPath = join(dir, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      defaultModel: 'fixture/local',
      providers: {
        fixture: {
          type: 'openai-compatible',
          models: ['local'],
          baseURL: `${baseURL}/v1`,
        },
      },
      indexing: {
        enabled,
        ...(backend ? { backend, authorizedBackendMigration: true } : {}),
        exclude: ['retrievalcanary-excluded.md'],
        ...(semantic
          ? { semantic: { enabled: true, model: 'fixture/local' } }
          : {}),
      },
    }),
  )
  return {
    cwd,
    hostConfiguration: {
      environment: {
        PATH: process.env.PATH,
        OPENBUFF_PROCESS_SUPERVISION: '0',
        OPENBUFF_TELEMETRY: '0',
        DO_NOT_TRACK: '1',
      },
      invocationCwd: cwd,
      projectRoot: cwd,
      platform: process.platform,
      home: { kind: 'none' },
      globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: configPath, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
    harnessStateDir: join(dir, 'harness'),
    projectContextMode: 'paths',
    repositoryIntelligence: false,
    agentDefinitions: [root, leaf],
    runTimeoutMs: 10_000,
    logger: silentLogger,
  }
}

const testSocket = process.geteuid ? test : test.skip

testSocket.each([
  { label: 'negotiated form', elicitation: true, matching: true },
  {
    label: 'legacy peer without elicitation',
    elicitation: false,
    matching: true,
  },
  {
    label: 'different contained session cwd',
    elicitation: true,
    matching: false,
  },
])(
  'ACP query override and ask_user: $label',
  async ({ elicitation, matching }) => {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), 'openbuff-index-wire-')),
    )
    const provider = startFakeLlmServer()
    let server: ReturnType<typeof runServe> | undefined
    try {
      const cwd = join(dir, 'repo')
      const subdir = join(cwd, 'src')
      mkdirSync(subdir, { recursive: true })
      // A non-matching session must not fall back to the host's enabled index.
      writeFileSync(
        join(cwd, 'retrievalcanary-parent.md'),
        '# retrievalcanary parent\n',
      )
      const socketPath = join(dir, 'serve.sock')
      const token = 'local-index-wire-token'
      const hits: Array<string | undefined> = []
      const forms: CreateElicitationRequest[] = []
      let localAskCalls = 0
      let result: RunState | undefined
      class CapturingClient extends OpenbuffClient {
        override async run(input: RunOptions & OpenbuffClientOptions) {
          // Transport should supply only turn-local ask_user and, when scoped
          // to the same workspace, the existing read-only query callback.
          expect(Object.keys(input.overrideTools ?? {}).sort()).toEqual(
            matching ? ['ask_user', 'query_index'] : ['ask_user'],
          )
          result = await super.run(input)
          return result
        }
      }
      const client = new CapturingClient({
        ...fixtureClientOptions({
          dir,
          cwd,
          baseURL: provider.baseURL,
          enabled: !matching,
        }),
        overrideTools: {
          ask_user: async () => {
            localAskCalls++
            throw new Error('ACP must not use the local UI callback')
          },
          query_index: async (input) => {
            const prefix = input.pathPrefixes?.[0]
            hits.push(prefix)
            return [
              {
                type: 'json',
                value: {
                  kind: 'query_index_result',
                  schemaVersion: 1,
                  totalIndexed: 1,
                  indexAge: 0,
                  results: [
                    {
                      path: 'src/retrievalcanary.md',
                      score: 1,
                      matchedOn: ['fixture'],
                    },
                  ],
                  message: prefix
                    ? 'captured-child-index'
                    : 'captured-root-index',
                },
              },
            ]
          },
          run_terminal_command: async () => {
            throw new Error('ACP must not inherit unrelated host callbacks')
          },
        },
      })
      server = runServe({
        client,
        projectRoot: cwd,
        sessionData: new AcpSessionData(),
        agentId: root.id,
        transport: { kind: 'socket', socketPath, token },
      })
      await server.ready
      const socket = connect(socketPath)
      try {
        socket.write(
          `${JSON.stringify({ type: 'openbuff.serve.auth', token })}\n`,
        )
        const implementation: Client = {
          requestPermission: async () => {
            throw new Error('Unexpected permission request')
          },
          sessionUpdate: async () => {},
          // ACP SDK 1.9 dispatches this as a standard method, not extMethod.
          createElicitation: async (request) => {
            forms.push(request)
            return { action: 'accept', content: { q0: 'Blue' } }
          },
        }
        const peer = new ClientSideConnection(
          () => implementation,
          ndJsonStream(
            Writable.toWeb(socket) as unknown as WritableStream<Uint8Array>,
            Readable.toWeb(socket) as unknown as ReadableStream<Uint8Array>,
          ),
        )
        await peer.initialize({
          protocolVersion: PROTOCOL_VERSION,
          ...(elicitation
            ? { clientCapabilities: { elicitation: { form: {} } } }
            : {}),
        })
        const { sessionId } = await peer.newSession({
          cwd: matching ? cwd : subdir,
          mcpServers: [],
        })
        const turn = await peer.prompt({
          sessionId,
          prompt: [{ type: 'text', text: 'Query and ask.' }],
        })
        expect(turn.stopReason).toBe('end_turn')
        expect(result?.runOutcome?.termination).toBe('completed')
        expect(result?.output).toMatchObject({
          type: 'structuredOutput',
          value: {
            answer: [
              {
                type: 'json',
                value: elicitation
                  ? { answers: [{ questionIndex: 0, selectedOption: 'Blue' }] }
                  : { skipped: true },
              },
            ],
          },
        })
        expect(forms).toEqual(
          elicitation
            ? [
                expect.objectContaining({
                  sessionId,
                  mode: 'form',
                  message: 'Choose a color',
                }),
              ]
            : [],
        )
        expect(localAskCalls).toBe(0)
        expect(hits).toEqual(matching ? [undefined, 'src'] : [])
        const output = JSON.stringify(result?.output)
        if (matching) {
          expect(output).toContain('captured-root-index')
          expect(output).toContain('captured-child-index')
        } else {
          expect(output).toContain('query_index_unavailable')
          expect(output).not.toContain('retrievalcanary-parent.md')
          expect(existsSync(join(cwd, '.codebuff-index'))).toBe(false)
        }
        expect(provider.requests).toHaveLength(0)
      } finally {
        socket.destroy()
      }
    } finally {
      await server?.close()
      provider.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  },
  15_000,
)

function makeSdkIndexFixture(
  options: { enabled?: boolean; semantic?: boolean; backend?: 'embedded' } = {},
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'openbuff-sdk-index-')))
  const cwd = join(dir, 'repo')
  const provider = startFakeLlmServer()
  mkdirSync(join(cwd, 'src'), { recursive: true })
  return {
    cwd,
    provider,
    client: new OpenbuffClient(
      fixtureClientOptions({
        dir,
        cwd,
        baseURL: provider.baseURL,
        ...options,
      }),
    ),
    async close() {
      await closeRepositoryIntelligenceV2Sessions(cwd)
      await closeIndexStorage(cwd)
      provider.stop()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function structuredOutput(result: RunState): string {
  expect(result.runOutcome?.termination, JSON.stringify(result.output)).toBe(
    'completed',
  )
  expect(result.output.type).toBe('structuredOutput')
  return JSON.stringify(result.output)
}

const leafTurn = { agent: leaf.id, prompt: 'Query the fixture' }

test('affected-test discovery consumes host index references as advisory candidates', async () => {
  const fixture = makeSdkIndexFixture()
  try {
    const agent: AgentDefinition = {
      id: 'index-affected-tests',
      displayName: 'Affected tests fixture',
      toolNames: ['get_affected_tests', 'set_output'],
      outputMode: 'structured_output',
      handleSteps: function* () {
        const result = yield {
          toolName: 'get_affected_tests',
          input: { files: ['src/engine.ts'] },
        }
        yield { toolName: 'set_output', input: { affected: result.toolResult } }
      },
    }
    writeFileSync(join(fixture.cwd, 'package.json'), JSON.stringify({
      packageManager: 'bun@1.4.4', scripts: { test: 'bun test' },
    }))
    writeFileSync(join(fixture.cwd, 'bun.lock'), '')
    writeFileSync(join(fixture.cwd, 'src/engine.ts'), 'export const engine = 1\n')
    writeFileSync(join(fixture.cwd, 'src/smoke.test.ts'), "import { engine } from './engine'\nconsole.log(engine)\n")
    const output = structuredOutput(await fixture.client.run({ agent, prompt: 'Find tests' }))
    expect(output).toContain('"graph":["src/smoke.test.ts"]')
    expect(output).not.toContain('"scope":"file"')
    expect(fixture.provider.requests).toHaveLength(0)
  } finally {
    await fixture.close()
  }
}, 15_000)

test('bare SDK root and joined child query the admitted workspace and isolate a second cwd', async () => {
  const a = makeSdkIndexFixture({ semantic: true })
  const b = makeSdkIndexFixture()
  try {
    writeFileSync(
      join(a.cwd, 'src/retrievalcanary-a.ts'),
      'export const retrievalcanary = 1\n',
    )
    writeFileSync(
      join(a.cwd, 'src/caller.ts'),
      "import { retrievalcanary } from './retrievalcanary-a'\nexport const usesCanary = retrievalcanary\n",
    )
    writeFileSync(
      join(a.cwd, 'retrievalcanary-unscoped.md'),
      '# retrievalcanary outside src\n',
    )
    writeFileSync(
      join(a.cwd, 'retrievalcanary-excluded.md'),
      '# retrievalcanary config exclude\n',
    )
    writeFileSync(
      join(a.cwd, 'src/retrievalcanary-ignored.md'),
      '# retrievalcanary ignored\n',
    )
    writeFileSync(
      join(a.cwd, 'src/.openbuffignore'),
      'retrievalcanary-ignored.md\n',
    )
    writeFileSync(
      join(b.cwd, 'src/retrievalcanary-b.md'),
      '# retrievalcanary B\n',
    )
    const queries: PrintModeToolResult[] = []
    const run = await a.client.run({
      agent: root.id,
      prompt: 'Query the fixture',
      overrideTools: {
        ask_user: async () => [{ type: 'json', value: { skipped: true } }],
      },
      handleEvent(event) {
        if (event.type === 'tool_result' && event.toolName === 'query_index')
          queries.push(event)
      },
    })
    const text = structuredOutput(run)
    if (run.output.type !== 'structuredOutput')
      throw new Error('No index output')
    const { joined } = run.output.value as {
      joined: [
        { value: [{ agentId: string; agentReceipt: { status: string } }] },
      ]
    }
    const child = joined[0].value[0]
    expect(child.agentReceipt.status).toBe('completed')
    expect(queries).toHaveLength(2)
    const [rootQuery] = toolParams.query_index.outputSchema.parse(
      queries[0]?.output,
    )
    const [childQuery] = toolParams.query_index.outputSchema.parse(
      queries.find((event) => event.agentId === child.agentId)?.output,
    )
    expect(rootQuery.value.snapshot?.snapshotId).toBeDefined()
    expect(childQuery.value.snapshot?.snapshotId).toBe(
      rootQuery.value.snapshot?.snapshotId,
    )
    for (const payload of [rootQuery.value, childQuery.value]) {
      const hit = payload.results.find(
        (row) => row.path === 'src/retrievalcanary-a.ts',
      )
      expect(hit?.indexedHash).toBeTruthy()
      expect(payload.results.some((row) => row.relatedFiles?.length)).toBe(true)
      expect(payload.status?.semantic).toBe('unavailable')
    }
    expect(
      rootQuery.value.results.some(
        (row) => row.path === 'retrievalcanary-unscoped.md',
      ),
    ).toBe(true)
    expect(
      childQuery.value.results.every((row) => row.path.startsWith('src/')),
    ).toBe(true)
    expect(text).not.toMatch(/retrievalcanary-(ignored|excluded|b)\.md/)
    const second = structuredOutput(await b.client.run(leafTurn))
    expect(second).toContain('"path":"src/retrievalcanary-b.md"')
    expect(second).not.toContain('retrievalcanary-a.ts')
    expect(a.provider.requests).toHaveLength(0)
    expect(b.provider.requests).toHaveLength(0)
  } finally {
    await Promise.all([a.close(), b.close()])
  }
}, 15_000)

test('an explicit SDK query override still handles a host-supplied view', async () => {
  const fixture = makeSdkIndexFixture()
  try {
    const output = structuredOutput(
      await fixture.client.run({
        ...leafTurn,
        projectFiles: {},
        overrideTools: {
          query_index: async () => [
            {
              type: 'json',
              value: {
                kind: 'query_index_result',
                schemaVersion: 1,
                results: [],
                message: 'explicit host view',
                totalIndexed: 0,
                indexAge: 0,
              },
            },
          ],
        },
      }),
    )
    expect(output).toContain('explicit host view')
    expect(existsSync(join(fixture.cwd, '.codebuff-index'))).toBe(false)
    expect(fixture.provider.requests).toHaveLength(0)
  } finally {
    await fixture.close()
  }
}, 15_000)

test.each(['embedded', 'auto'] as const)('warm SDK %s index withholds newly ignored paths and symlinked paths', async (backend) => {
  const fixture = makeSdkIndexFixture(backend === 'embedded' ? {backend} : {})
  try {
    writeFileSync(
      join(fixture.cwd, 'src/retrievalcanary.md'),
      '# retrievalcanary warm\n',
    )
    const first = structuredOutput(await fixture.client.run(leafTurn))
    expect(first).toContain('"path":"src/retrievalcanary.md"')
    writeFileSync(join(fixture.cwd, 'src/.gitignore'), 'retrievalcanary.md\n')
    const ignored = structuredOutput(await fixture.client.run(leafTurn))
    expect(ignored).not.toContain('"path":"src/retrievalcanary.md"')
    if (ignored.includes('"backend":"rust-sqlite"')) {
      expect(backend).toBe('auto')
      expect(ignored).toContain('"freshness":"verified"')
      expect(ignored).toContain('"state":"ready"')
      expect(ignored).toContain('"indexMutationEpoch":2')
    } else {
      expect(ignored).toContain('"state":"degraded"')
    }
    rmSync(join(fixture.cwd, 'src/.gitignore'))
    rmSync(join(fixture.cwd, 'src/retrievalcanary.md'))
    symlinkSync(
      join(fixture.cwd, 'outside.md'),
      join(fixture.cwd, 'src/retrievalcanary.md'),
    )
    writeFileSync(join(fixture.cwd, 'outside.md'), 'No scope authority\n')
    const linked = structuredOutput(await fixture.client.run(leafTurn))
    expect(linked).not.toContain('"path":"src/retrievalcanary.md"')
    expect(fixture.provider.requests).toHaveLength(0)
  } finally {
    await fixture.close()
  }
}, 15_000)

test.each([
  'disabled',
  'virtual adapter',
  'supplied files',
  'filtered',
  'strict',
  'redirected git metadata',
] as const)(
  'bare SDK refuses raw indexing for %s',
  async (view) => {
    const fixture = makeSdkIndexFixture({ enabled: view !== 'disabled' })
    try {
      writeFileSync(
        join(fixture.cwd, 'src/retrievalcanary.md'),
        '# retrievalcanary disk\n',
      )
      if (view === 'redirected git metadata') {
        const outside = join(fixture.cwd, '..', 'outside-git')
        mkdirSync(outside)
        writeFileSync(join(fixture.cwd, '.git'), `gitdir: ${outside}\n`)
      }
      const result = await fixture.client.run({
        ...leafTurn,
        ...(view === 'virtual adapter'
          ? { fsSource: { ...createMockFs(), hostProcessView: true } }
          : {}),
        ...(view === 'supplied files' ? { projectFiles: {} } : {}),
        ...(view === 'filtered'
          ? { fileFilter: () => ({ status: 'blocked' as const }) }
          : {}),
        ...(view === 'strict'
          ? {
              agent: {
                ...leaf,
                programmaticConfig: { strictProjectReads: true },
              },
            }
          : {}),
      })
      if (view === 'strict') {
        expect(JSON.stringify(result)).toContain(
          'strict_project_reads_unavailable',
        )
      } else {
        const text = structuredOutput(result)
        if (view === 'disabled') expect(text).toContain('"state":"disabled"')
        else {
          expect(text).toContain('"code":"unsupported"')
          expect(text).toContain('query_index_unavailable')
        }
        expect(text).not.toContain('"path":"src/retrievalcanary.md"')
      }
      expect(existsSync(join(fixture.cwd, '.codebuff-index'))).toBe(false)
      expect(fixture.provider.requests).toHaveLength(0)
    } finally {
      await fixture.close()
    }
  },
  15_000,
)
