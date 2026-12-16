import { describe, expect, spyOn, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { toolParams } from '@codebuff/common/tools/list'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import {
  IndexManager,
  createSourceIndex,
  closeIndexStorage,
  closeRepositoryIntelligenceV2Sessions,
} from '@codebuff/indexer'

import { OpenbuffClient } from '../client'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'

import { publicIndexCoverage, runNativeQueryIndex } from '../tools/query-index'

import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { PrintModeToolResult } from '@codebuff/common/types/print-mode'

const repoRoot = resolve(import.meta.dir, '../../..')
const releaseBin = join(
  repoRoot,
  'rust',
  'target',
  'release',
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence',
)

const multiModeAgent: AgentDefinition = {
  id: 'native-v2-multi-mode',
  displayName: 'Native v2 multi-mode probe',
  toolNames: ['query_index', 'set_output'],
  outputMode: 'structured_output',
  handleSteps: function* () {
    const search = yield {
      toolName: 'query_index',
      input: { query: 'calculateInvoiceTotal', mode: 'search', limit: 5 },
    }
    const explain = yield {
      toolName: 'query_index',
      input: { query: 'calculateInvoiceTotal', mode: 'explain', limit: 5 },
    }
    const pathMode = yield {
      toolName: 'query_index',
      input: {
        query: '',
        mode: 'path',
        from: 'src/checkout.ts',
        to: 'src/invoice.ts',
      },
    }
    const neighbors = yield {
      toolName: 'query_index',
      input: { query: '', mode: 'neighbors', from: 'src/invoice.ts' },
    }
    const references = yield {
      toolName: 'query_index',
      input: { query: '', mode: 'references', from: 'src/invoice.ts' },
    }
    const commands = yield {
      toolName: 'query_index',
      input: { query: 'verify', mode: 'commands', limit: 5 },
    }
    yield {
      toolName: 'set_output',
      input: { search, explain, pathMode, neighbors, references, commands },
    }
  },
}

describe('SDK query_index native v2 engine integration', () => {
  test('public coverage reports watcher counts without disclosing repository paths', () => {
    const coverage = publicIndexCoverage({
      truncated: false,
      maxFiles: 100,
      skippedFiles: 0,
      skippedPrefixes: ['private-root'],
      watch: {
        active: true,
        complete: false,
        watchedDirectories: 3,
        uncoveredRoots: ['private-root/internal'],
      },
    })
    expect(JSON.stringify(coverage)).not.toContain('private-root')
    expect(coverage).toEqual({
      coverage: {
        truncated: false,
        maxFiles: 100,
        skippedFiles: 0,
        skippedPrefixes: [],
        watch: {
          active: true,
          complete: false,
          watchedDirectories: 3,
          uncoveredRootCount: 1,
        },
      },
    })
  })

  const skipNative = process.platform === 'win32' || (!existsSync(releaseBin) && process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1')

  test.skipIf(skipNative)(
    'preserves exact path provenance and the current hash through SDK search and explain',
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-path-')))
      const root = join(dir, 'source')
      const target = 'src/z/index.ts'
      const config = { backend: 'rust-sqlite' as const }
      const source = createSourceIndex({
        root,
        config,
        env: { OPENBUFF_INTELLIGENCE_BINARY: releaseBin, XDG_RUNTIME_DIR: dir },
      })
      try {
        for (const name of ['a', 'z']) mkdirSync(join(root, 'src', name), { recursive: true })
        writeFileSync(join(root, 'src/a/index.ts'), 'export const index = 1\n')
        const readPolicy = createHostReadPolicy(root, [])
        const ask = async (mode: 'search' | 'explain', pathPrefixes?: string[]) => {
          const output = await runNativeQueryIndex({
            callId: `path-${mode}`,
            cwd: root,
            readPolicy,
            input: { query: 'inspect `./src/z/index.ts` exports', mode, limit: 1, pathPrefixes },
            binding: { config, workspace: root, customView: false, sourceIndex: source },
          })
          return toolParams.query_index.outputSchema.parse(output)[0]!.value.results
        }
        for (const mode of ['search', 'explain'] as const) {
          const text = `export const ${mode}Version = 2\n`
          writeFileSync(join(root, target), text)
          const hits = await ask(mode)
          expect(hits).toHaveLength(1)
          expect(hits[0]).toMatchObject({
            path: target,
            indexedHash: `sha256:${createHash('sha256').update(text).digest('hex')}`,
            symbols: [`${mode}Version`],
          })
          expect(hits[0]!.matchedOn).toContain('path')
          if (mode === 'explain') expect(hits[0]!.provenance?.match).toContain('path')
        }
        expect((await ask('search', ['src/a'])).map((r) => r.path)).toEqual(['src/a/index.ts'])
        rmSync(join(root, target))
        expect((await ask('search')).map((r) => r.path)).not.toContain(target)
      } finally {
        await (await source.nativeClient!()).shutdown().finally(() => source.close())
        rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000,
  )

  test.skipIf(skipNative)('revalidates native answers against ignore changes before delivery', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-view-')))
    const config = { backend: 'rust-sqlite' as const }
    const source = createSourceIndex({root, config, env: { OPENBUFF_INTELLIGENCE_BINARY: releaseBin }})
    try {
      mkdirSync(join(root, 'src'))
      writeFileSync(join(root, 'src/hidden.ts'), 'export function FilteredDiscovery() {}\n')
      const answer = await source.query('FilteredDiscovery')
      expect(answer.results[0]?.path).toBe('src/hidden.ts')
      writeFileSync(join(root, 'src/.openbuffignore'), 'hidden.ts\n')
      const output = await runNativeQueryIndex({
        callId: 'policy-change', cwd: root, readPolicy: createHostReadPolicy(root, []),
        input: {query: 'FilteredDiscovery', mode: 'search', limit: 5},
        binding: {config, workspace: root, customView: false, sourceIndex: {
          root, status: source.status, query: async () => answer,
        }},
      })
      const value = toolParams.query_index.outputSchema.parse(output)[0]!.value
      expect(value.results).toEqual([])
      expect(value.status?.state).toBe('degraded')
      expect(JSON.stringify(value)).not.toContain('hidden.ts')
    } finally {
      await source.close()
      rmSync(root, {recursive:true,force:true})
    }
  })

  test.skipIf(skipNative)(
    'routes OpenbuffClient query_index through openbuff-intelligence v2 across search, explain, path, neighbors, references, and commands',
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-native-v2-')))
      const cwd = join(dir, 'workspace')
      mkdirSync(join(cwd, 'src'), { recursive: true })
      const provider = startFakeLlmServer()
      const manager = spyOn(IndexManager, 'getInstance')
      try {
        writeFileSync(
          join(cwd, 'package.json'),
          JSON.stringify({
            name: 'fixture-native-v2',
            scripts: { 'verify:all': 'bun test src/' },
          }),
        )
        writeFileSync(
          join(cwd, 'src/invoice.ts'),
          'export function calculateInvoiceTotal(subtotal: number, tax: number): number {\n  return subtotal + tax\n}\n',
        )
        writeFileSync(
          join(cwd, 'src/checkout.ts'),
          "import {\n  calculateInvoiceTotal,\n} from './invoice.js'\nexport function runCheckout(amount: number): number {\n  return calculateInvoiceTotal(amount, 2)\n}\n",
        )
        writeFileSync(
          join(cwd, 'src/ignored.ts'),
          'export const calculateInvoiceTotalIgnored = 1\n',
        )
        writeFileSync(join(cwd, '.gitignore'), 'src/ignored.ts\n')

        const configPath = join(dir, 'config.json')
        writeFileSync(
          configPath,
          JSON.stringify({
            defaultModel: 'fixture/local',
            providers: {
              fixture: {
                type: 'openai-compatible',
                models: ['local'],
                baseURL: `${provider.baseURL}/v1`,
              },
            },
            indexing: {
              enabled: true,
            },
            intelligence: {
              backend: 'rust-sqlite',
              authorizedMigration: true,
              watchBudget: { maxWatches: 512, coalesceWindowMs: 50 },
            },
          }),
        )

        const client = new OpenbuffClient({
          cwd,
          hostConfiguration: {
            environment: {
              PATH: process.env.PATH,
              OPENBUFF_INTELLIGENCE_BINARY: releaseBin,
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
          agentDefinitions: [multiModeAgent],
          runTimeoutMs: 15_000,
          logger: silentLogger,
        })

        const events: PrintModeToolResult[] = []
        const run = await client.run({
          agent: multiModeAgent.id,
          prompt: 'Run all query_index modes',
          handleEvent(ev) {
            if (ev.type === 'tool_result' && ev.toolName === 'query_index') {
              events.push(ev)
            }
          },
        })
        expect(run.output.type).toBe('structuredOutput')
        expect(events).toHaveLength(6)

        const parsed = events.map(
          (ev) => toolParams.query_index.outputSchema.parse(ev.output)[0]!.value,
        )
        const [searchRes, explainRes, pathRes, neighborsRes, refsRes, cmdRes] =
          parsed

        // Confirmed native v2 snapshot (`v2-...`) rather than embedded IndexManager (`idx-...`)
        expect(searchRes!.status?.backend).toBe('rust-sqlite')
        expect(manager).not.toHaveBeenCalled()
        expect(searchRes!.snapshot?.snapshotId.startsWith('v2-')).toBe(true)
        expect(
          searchRes!.results.some((r) => r.path === 'src/invoice.ts'),
        ).toBe(true)
        expect(
          searchRes!.results.some((r) => r.path === 'src/ignored.ts'),
        ).toBe(false)
        const invoiceHit = searchRes!.results.find(
          (r) => r.path === 'src/invoice.ts',
        )
        expect(invoiceHit?.indexedHash).toBeTruthy()
        expect(invoiceHit?.symbols).toContain('calculateInvoiceTotal')
        expect(
          invoiceHit?.relatedFiles?.some((rf) => rf.path === 'src/checkout.ts'),
        ).toBe(true)

        // Explain provenance
        const explainHit = explainRes!.results.find(
          (r) => r.path === 'src/invoice.ts',
        )
        expect(explainHit?.provenance?.eligibility).toBe('admitted')
        expect(explainHit?.explanation).toContain('Matched via')

        // Path mode (`src/checkout.ts` -> `src/invoice.ts` across multiline `./invoice.js` ESM import)
        expect(pathRes!.results.map((r) => r.path)).toEqual([
          'src/checkout.ts',
          'src/invoice.ts',
        ])

        // Neighbors & References modes
        expect(
          neighborsRes!.results.some((r) => r.path === 'src/checkout.ts'),
        ).toBe(true)
        expect(refsRes!.results.map((r) => r.path)).toEqual(['src/checkout.ts'])
        expect(refsRes!.results[0]?.matchedOn).toContain('graph')
        expect(refsRes!.results[0]?.relatedFiles?.[0]?.path).toBe(
          'src/invoice.ts',
        )

        // Commands mode
        expect(cmdRes!.results.some((r) => r.path === 'package.json')).toBe(
          true,
        )
        expect(cmdRes!.results[0]?.matchedSnippets?.[0]).toContain(
          'verify:all',
        )

        // Explicit `rust-sqlite` fails closed when binary path does not exist
        {
          const brokenConfigPath = join(dir, 'config-broken.json')
          writeFileSync(
            brokenConfigPath,
            JSON.stringify({
              defaultModel: 'fixture/local',
              providers: {
                fixture: {
                  type: 'openai-compatible',
                  models: ['local'],
                  baseURL: `${provider.baseURL}/v1`,
                },
              },
              indexing: { enabled: true },
              intelligence: {
                backend: 'rust-sqlite',
                authorizedMigration: true,
              },
            }),
          )
          const brokenClient = new OpenbuffClient({
            cwd,
            hostConfiguration: {
              environment: {
                PATH: process.env.PATH,
                OPENBUFF_INTELLIGENCE_BINARY: join(dir, 'missing-binary'),
                OPENBUFF_PROCESS_SUPERVISION: '0',
                OPENBUFF_TELEMETRY: '0',
                DO_NOT_TRACK: '1',
              },
              invocationCwd: cwd,
              projectRoot: cwd,
              platform: process.platform,
              home: { kind: 'none' },
              globals: { kind: 'disabled' },
              selection: {
                kind: 'explicit',
                path: brokenConfigPath,
                required: true,
              },
              trust: { ancestorConfig: false, projectReadableRoots: false },
            },
            harnessStateDir: join(dir, 'harness-broken'),
            projectContextMode: 'paths',
            repositoryIntelligence: false,
            agentDefinitions: [multiModeAgent],
            runTimeoutMs: 10_000,
            logger: silentLogger,
          })
          const brokenEvents: PrintModeToolResult[] = []
          await brokenClient.run({
            agent: multiModeAgent.id,
            prompt: 'Expect fail closed',
            handleEvent(ev) {
              if (ev.type === 'tool_result' && ev.toolName === 'query_index') {
                brokenEvents.push(ev)
              }
            },
          })
          expect(JSON.stringify(brokenEvents[0]?.output)).toContain(
            'query_index_unavailable',
          )
          expect(manager).not.toHaveBeenCalled()
        }
      } finally {
        manager.mockRestore()
        await closeRepositoryIntelligenceV2Sessions(cwd)
        await closeIndexStorage(cwd)
        provider.stop()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000,
  )
})
