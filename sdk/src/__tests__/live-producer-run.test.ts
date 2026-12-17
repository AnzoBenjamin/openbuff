import { expect, spyOn, test } from 'bun:test'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSourceIndex } from '@codebuff/indexer/source-index'
import { OpenbuffClient } from '../client'
import { generateInitialRunState } from '../run-state'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { nodeConfigReadFs } from '../host-config'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'
import type { CodebuffSpawn } from '@codebuff/common/types/spawn'

const executable = fileURLToPath(
  new URL('../../../rust/target/debug/openbuff-intelligence', import.meta.url),
)
const protocol = fileURLToPath(
  new URL(
    '../../../packages/indexer/src/__tests__/fixtures/producer-lsp.mjs',
    import.meta.url,
  ),
)
test.skipIf(!fs.existsSync(executable) || process.platform === 'win32')(
  'actual SDK run attaches a registered root execution host to its injected source',
  async () => {
    const temporary = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-producer-run-')),
    )
    const root = path.join(temporary, 'project'),
      bin = path.join(temporary, 'bin')
    fs.mkdirSync(path.join(root, 'src'), { recursive: true })
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"producer-run"}')
    fs.writeFileSync(
      path.join(root, 'src/main.ts'),
      'export function invoice() {}\n',
    )
    fs.writeFileSync(
      path.join(root, 'src/helper.ts'),
      'export const helper = 1\n',
    )
    fs.writeFileSync(
      path.join(bin, 'typescript-language-server'),
      `#!${process.execPath}\nimport ${JSON.stringify(protocol)}\n`,
      { mode: 0o700 },
    )
    const source = createSourceIndex({
      root,
      config: { backend: 'rust-sqlite' },
      env: { OPENBUFF_INTELLIGENCE_BINARY: executable },
    })
    const launches: string[] = []
    let attachments = 0,
      releases = 0
    const injected = {
      ...source,
      query: async (...args: Parameters<typeof source.query>) => {
        const first = await source.query(...args)
        const deadline = performance.now() + 4_000
        while (
          source.producerCapabilities().find((c) => c.language === 'typescript')
            ?.activeTier !== 'precise'
        ) {
          if (performance.now() > deadline)
            throw Error(JSON.stringify(source.producerCapabilities()))
          await Bun.sleep(20)
          await source.query(...args)
        }
        return first
      },
      attachProducerHost: (
        host: Parameters<typeof source.attachProducerHost>[0],
      ) => {
        attachments++
        const release = source.attachProducerHost(host)
        return async () => {
          releases++
          await release()
        }
      },
    }
    const spawnSource: CodebuffSpawn = (command, argv, options) => {
      launches.push(command)
      return spawn(command, argv ?? [], options ?? {})
    }
    const agent: AgentDefinition = {
      id: 'live-producer-run',
      displayName: 'Producer run regression',
      model: 'offline-fixture',
      toolNames: ['query_index', 'set_output'],
      outputMode: 'structured_output',
      handleSteps: function* () {
        // The real SDK registers the root before this generator can query.
        yield {
          toolName: 'query_index',
          input: { query: 'invoice', mode: 'search' },
        }
        yield {
          toolName: 'set_output',
          input: {
            precise:
              source
                .producerCapabilities()
                .find((c) => c.language === 'typescript')?.activeTier ===
              'precise',
          },
        }
      },
    }
    const forbid = () => {
      throw Error(
        'Live producer run regression must not make provider requests',
      )
    }
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(async () => forbid(), { preconnect: forbid }),
    )
    try {
      const previousRun = await generateInitialRunState({
        cwd: root,
        fs: createNodeFileSystem(),
        homeDir: null,
        includeGlobalSkills: false,
        projectFiles: {},
        knowledgeFiles: {},
        agentDefinitions: [agent],
        persistentMemory: false,
      })
      const result = await new OpenbuffClient({
        apiKey: '',
        cwd: root,
        sourceIndex: injected,
        knowledgeFiles: {},
        hostConfiguration: {
          environment: {
            PATH: `${bin}${path.delimiter}/usr/bin:/bin`,
            HOME: os.homedir(),
            OPENBUFF_PROCESS_SUPERVISION: '0',
            OPENBUFF_TELEMETRY: '0',
          },
          platform: process.platform,
          invocationCwd: root,
          projectRoot: root,
          home: { kind: 'none' },
          globals: { kind: 'disabled' },
          selection: { kind: 'none' },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
        configReadFs: nodeConfigReadFs,
        spawnSource,
        repositoryIntelligence: false,
        approvalMode: 'allow-all',
        executionProfile: {
          policy: 'full-access',
          preferredBackend: 'portable-ts',
          required: ['exact-env'],
          allowBackendFallback: false,
        },
        handleEvent() {},
      }).run({ agent, prompt: 'query invoice', previousRun })
      if (result.output.type === 'error') throw Error(result.output.message)
      expect(result.runOutcome?.termination).toBe('completed')
      expect(result.output).toEqual({
        type: 'structuredOutput',
        value: { precise: true },
      })
      expect(attachments).toBe(1)
      expect(releases).toBe(1)
      expect(
        launches.filter((command) => command === 'typescript-language-server'),
      ).toHaveLength(1)
      expect(source.producerCapabilities()).toEqual([])
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
      await source.close()
      fs.rmSync(temporary, { recursive: true, force: true })
    }
  },
  20_000,
)
