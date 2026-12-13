import { describe, expect, test } from 'bun:test'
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
import {
  closeIndexStorage,
  closeRepositoryIntelligenceV2Sessions,
} from '@codebuff/indexer'

import { OpenbuffClient } from '../client'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'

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
  const skipNative = process.platform === 'win32' || !existsSync(releaseBin)

  test.skipIf(skipNative)(
    'routes OpenbuffClient query_index through openbuff-intelligence v2 across search, explain, path, neighbors, references, and commands',
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-native-v2-')))
      const cwd = join(dir, 'workspace')
      mkdirSync(join(cwd, 'src'), { recursive: true })
      const provider = startFakeLlmServer()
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
          repositoryIntelligence: false,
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
        const prevBinEnv = process.env.OPENBUFF_INTELLIGENCE_BINARY
        process.env.OPENBUFF_INTELLIGENCE_BINARY = join(dir, 'missing-binary')
        try {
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
        } finally {
          if (prevBinEnv === undefined) {
            delete process.env.OPENBUFF_INTELLIGENCE_BINARY
          } else {
            process.env.OPENBUFF_INTELLIGENCE_BINARY = prevBinEnv
          }
        }
      } finally {
        await closeRepositoryIntelligenceV2Sessions(cwd)
        await closeIndexStorage(cwd)
        provider.stop()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    20_000,
  )
})
