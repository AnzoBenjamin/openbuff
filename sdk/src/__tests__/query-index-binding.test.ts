import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import { closeIndexStorage, closeRepositoryIntelligenceV2Sessions } from '@codebuff/indexer'
import type { SourceIndexReader } from '@codebuff/indexer/source-index'

import { OpenbuffClient } from '../client'
import { runServe } from '../serve/serve'
import { AcpSessionData } from '../services/acp/session-data'
import { findIndexedTestReferences } from '../tools/query-index'
import { expandIndexedTestReferences } from '../tools/query-index-datalog'
import type { runRustDatalogPlanner } from '../services/verification/native-datalog-runner'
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

const affectedAgent: AgentDefinition = {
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
const affectedTurn = { agent: affectedAgent, prompt: 'Find tests' }
const rustRoot = join(import.meta.dir, '../../../rust')
const binaryPath = join(rustRoot, 'target/debug/openbuff-datalog')
const rulesSha256 = createHash('sha256')
  .update(readFileSync(join(rustRoot, 'crates/openbuff-datalog/rules/impact_v1.dl')))
  .digest('hex')

test('affected-test discovery consumes host index references as advisory candidates', async () => {
  const fixture = makeSdkIndexFixture()
  try {
    writeFileSync(join(fixture.cwd, 'package.json'), JSON.stringify({
      packageManager: 'bun@1.4.4', scripts: { test: 'bun test' },
    }))
    writeFileSync(join(fixture.cwd, 'bun.lock'), '')
    writeFileSync(join(fixture.cwd, 'src/engine.ts'), 'export const engine = 1\n')
    writeFileSync(join(fixture.cwd, 'src/smoke.test.ts'), "import { engine } from './engine'\nconsole.log(engine)\n")
    const output = structuredOutput(await fixture.client.run(affectedTurn))
    expect(output).toContain('"graph":["src/smoke.test.ts"]')
    expect(output).not.toContain('"scope":"file"')
    expect(fixture.provider.requests).toHaveLength(0)
  } finally {
    await fixture.close()
  }
}, 15_000)

test.skipIf(!existsSync(binaryPath))('TV-29: pinned Rust planning adds only indexed transitive tests to SDK discovery', async () => {
  const fixture = makeSdkIndexFixture()
  try {
    const { cwd, client, provider } = fixture
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({
      packageManager: 'bun@1.4.4', scripts: { test: 'bun test' },
    }))
    writeFileSync(join(cwd, 'bun.lock'), '')
    writeFileSync(join(cwd, 'src/engine.ts'), 'export const engine = 1\n')
    writeFileSync(join(cwd, 'src/importer.ts'), "import { engine } from './engine'\nexport const run = engine\n")
    writeFileSync(join(cwd, 'src/direct.test.ts'), "import { engine } from './engine'\nconsole.log(engine)\n")
    writeFileSync(join(cwd, 'src/transitive.test.ts'), "import { run } from './importer'\nconsole.log(run)\n")
    writeFileSync(join(cwd, 'src/unrelated.ts'), 'export const other = 1\n')
    writeFileSync(join(cwd, 'src/other.test.ts'), "import { other } from './unrelated'\nconsole.log(other)\n")
    const discover = async (verificationDatalog?: RunOptions['verificationDatalog']) => {
      const output = structuredOutput(await client.run({ ...affectedTurn, verificationDatalog }))
      expect(output).not.toContain('"scope":"file"')
      expect(output).not.toContain(binaryPath)
      const [result] = toolParams.get_affected_tests.outputSchema.parse(JSON.parse(output).value.affected)
      expect(result.value.evidence).toBe('discovery-only')
      return result.value
    }
    const direct = await discover()
    expect(direct.impact?.[0]?.tiers.graph).toEqual(['src/direct.test.ts'])
    const supplied = structuredOutput(await client.run({
      prompt: 'Find tests', verificationDatalog: { binaryPath, rulesSha256 },
      agent: {
        ...affectedAgent,
        handleSteps: function* () {
          const result = yield {
            toolName: 'get_affected_tests',
            input: {
              files: ['src/engine.ts'],
              references: [{ source: 'src/engine.ts', path: 'src/unrelated.ts' }],
            },
          }
          yield { toolName: 'set_output', input: { affected: result.toolResult } }
        },
      },
    }))
    expect(supplied).toContain('src/transitive.test.ts')
    expect(supplied).not.toContain('src/other.test.ts')
    const expanded = await discover({ binaryPath, rulesSha256 })
    expect(expanded.impact?.[0]?.tiers.graph).toEqual(['src/direct.test.ts', 'src/transitive.test.ts'])
    expect(expanded.targets[0]?.candidates).toContain('src/transitive.test.ts')
    expect(expanded.targets[0]?.selectors).toEqual(direct.targets[0]?.selectors)
    for (const invalid of [
      { binaryPath, rulesSha256: '0'.repeat(64) },
      { binaryPath: join(cwd, 'missing-planner'), rulesSha256 },
    ]) {
      const fallback = await discover(invalid)
      expect(fallback.impact?.[0]?.tiers.graph).toEqual(['src/direct.test.ts'])
      expect(fallback.scan?.reasons).toContain('relationship-unavailable')
    }
    expect(provider.requests).toHaveLength(0)
  } finally {
    await fixture.close()
  }
}, 20_000)

test('TV-29: a failed, mixed, stale or capped second hop preserves direct host hits', async () => {
  const fixture = makeSdkIndexFixture()
  const { cwd } = fixture
  try {
    for (const file of ['engine.ts', 'importer.ts', 'direct.test.ts', 'indirect.test.ts']) {
      writeFileSync(join(cwd, 'src', file), 'export {}\n')
    }
    const readPolicy = createHostReadPolicy(cwd, [])
    const status = {
      state: 'ready', backend: 'embedded', freshness: 'verified', activity: 'idle',
      ready: true, stale: false, refreshing: false, semantic: 'disabled',
      totalIndexed: 4, indexAge: 0, diagnostics: [], message: 'ready',
    } as const
    for (const mode of [
      'default', 'disabled', 'virtual', 'stale', 'missing', 'snapshot', 'generation',
      'epoch', 'worktree', 'dirty', 'capped', 'oversize', 'ignored', 'missing-identity',
    ]) {
      const calls: string[] = []
      const sourceIndex: SourceIndexReader = {
        root: cwd,
        async status() { return { ...status, diagnostics: [] } },
        async query(_, options) {
          const source = options!.from!
          calls.push(source)
          const second = source === 'src/importer.ts'
          if (second && mode === 'missing') throw new Error('unavailable')
          const paths = second
            ? Array<string>(mode === 'capped' ? options!.limit! : mode === 'oversize' ? 30 : 1)
                .fill(mode === 'ignored' ? 'src/not-on-disk.test.ts' : 'src/indirect.test.ts')
            : ['src/direct.test.ts', 'src/importer.ts']
          return {
            ready: true, totalIndexed: 4, indexAge: 0,
            status: {
              ...status, stale: second && mode === 'stale', diagnostics: [],
              freshness: second && mode === 'dirty' ? 'dirty' : 'verified',
            },
            snapshot: {
              schemaVersion: 1, indexVersion: '2', builtAt: 1,
              snapshotId: second && mode === 'snapshot' ? 'other' : 'basis',
              retrievalGenerationId: mode === 'missing-identity' ? undefined : second && mode === 'generation' ? 'new' : 'old',
              worktreeId: second && mode === 'worktree' ? 'other' : 'current',
            },
            indexMutationEpoch: second && mode === 'epoch' ? 2 : 1,
            results: paths.map((path) => ({
              path, matchedOn: ['graph'], score: 1,
              ...(second && mode === 'oversize' ? { symbols: Array(10).fill('x'.repeat(256)) } : {}),
              relatedFiles: [{ path: source, reason: 'references', score: 1 }],
            })),
          }
        },
      }
      const indexed = await findIndexedTestReferences(['src/engine.ts'], {
        callId: 'test', cwd, readPolicy,
        binding: {
          config: { enabled: mode !== 'disabled' }, customView: mode === 'virtual', sourceIndex,
          verificationDatalog: mode === 'default' ? undefined : { binaryPath, rulesSha256 },
        },
      })
      if (mode === 'disabled' || mode === 'virtual') {
        expect(calls).toEqual([])
        expect(indexed.reverseDeps).toBeUndefined()
        continue
      }
      const directOnly = mode === 'default' || mode === 'missing-identity'
      expect(calls).toEqual(directOnly ? ['src/engine.ts'] : ['src/engine.ts', 'src/importer.ts'])
      expect(indexed.reverseDeps?.('src/engine.ts')).toEqual(['src/direct.test.ts', 'src/importer.ts'])
      expect(indexed.referencesTruncated).toBe(mode === 'capped' || mode === 'oversize')
      expect(indexed.referencesUnavailable).toBe(mode !== 'default')
    }
  } finally {
    await fixture.close()
  }
})

const observation = (source: string, ...paths: string[]) => ({
  source, paths, basis: 'snapshot-A', capped: false, partial: false,
})
const pin = { binaryPath, rulesSha256 }

test('TV-29: require matching positive planner output and preserve per-source membership', async () => {
  const direct = [
    observation('a.ts', 'middle.ts', 'middle.ts'),
    observation('b.ts', 'shared.test.ts', 'other.test.ts'),
    observation('not-indexed.ts'),
  ]
  const query = async (file: string) => observation(file, 'shared.test.ts', 'not-a-test.ts')
  const requests: Parameters<typeof runRustDatalogPlanner>[0][] = []
  for (const mode of ['valid', 'reordered', 'generation', 'changed', 'parity', 'negative', 'foreign', 'stale']) {
    const result = await expandIndexedTestReferences(
      mode === 'reordered' ? [...direct].reverse() : direct, pin, query, undefined,
      (request) => {
        requests.push(request)
        return {
          ok: true, oracleParity: mode !== 'parity',
          decision: {
            backend: 'rust-incremental-datalog', ruleVersion: 1, rulesSha256,
            changedEntities: mode === 'changed' ? ['b.ts'] : request.changedEntities,
            generation: request.expectedGeneration + Number(mode === 'generation'),
            status: mode === 'stale' ? 'unknown-stale-generation' : 'complete',
            selectedTests: ['other.test.ts', 'shared.test.ts', ...(mode === 'foreign' ? ['fake.test.ts'] : [])],
            affectedContractConsumers: [], blockingArchitectureViolations: [],
          },
          snapshot: {
            dependsTc: [['middle.ts', 'a.ts']], architectureViolation: [], contractConsumer: [],
            untestedEntity: mode === 'negative' ? [] : null,
            affectedTest: [
              ['shared.test.ts', 'middle.ts'], ['shared.test.ts', 'a.ts'],
              ['shared.test.ts', 'b.ts'], ['other.test.ts', 'b.ts'],
            ],
          },
        }
      },
    )
    if (mode === 'valid' || mode === 'reordered') {
      expect(result.unavailable).toBe(false)
      expect([...result.additions!.get('a.ts')!]).toEqual(['shared.test.ts'])
      expect(result.additions!.has('not-indexed.ts')).toBe(false)
    } else {
      expect(result.unavailable).toBe(true)
      expect(result.additions).toBeUndefined()
    }
  }
  const request = requests[0]!
  expect(request).toEqual(requests[1]!)
  expect(request.domainComplete).toBe(false)
  expect(request.changedEntities).toEqual(['a.ts', 'b.ts'])
  expect(request.addFacts).toHaveLength(4)
  expect(new Set(request.addFacts.map(fact => fact.factId)).size).toBe(4)
  expect(request.expectedGeneration).toBe(request.initialGeneration! + 4)
  expect(request.timeoutMs).toBeGreaterThan(0)
})

test('TV-29: bound importer fanout and fact bytes before spawning; propagate host cancellation', async () => {
  let queries = 0
  let plans = 0
  const query = async (file: string) => {
    queries++
    return observation(file, 'shared.test.ts')
  }
  const plan = () => {
    plans++
    return { ok: false as const, reason: 'unexpected planner' }
  }
  const large = Array.from({ length: 40 }, (_, i) => `${'x'.repeat(980)}${i}.test.ts`)
  const fanout = observation('a.ts', ...Array.from({ length: 20 }, (_, i) => `${i}.ts`))
  const oversized = [observation('a.ts', 'middle.ts', ...large), observation('b.ts', ...large)]
  for (const rows of [[fanout], oversized]) {
    const result = await expandIndexedTestReferences(rows, pin, query, undefined, plan)
    expect(result).toMatchObject({ unavailable: true, truncated: true })
  }
  expect(queries).toBe(1)
  const controller = new AbortController()
  const pending = expandIndexedTestReferences(
    [observation('a.ts', 'middle.ts')], pin, () => new Promise(() => {}), controller.signal, plan,
  )
  controller.abort(new Error('cancelled by host'))
  await expect(pending).rejects.toThrow('cancelled by host')
  expect(plans).toBe(0)
})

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
