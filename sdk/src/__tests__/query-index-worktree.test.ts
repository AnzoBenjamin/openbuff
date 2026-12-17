import { describe, expect, mock, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { toolParams } from '@codebuff/common/tools/list'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import {
  closeIndexStorage,
  createSourceIndex,
  getIndexStorageIdentity,
} from '@codebuff/indexer'
import type { SourceIndexReader } from '@codebuff/indexer/source-index'

import { OpenbuffClient } from '../client'
import { silentLogger, startFakeLlmServer } from './fixtures/fake-llm-server'
import type { AgentDefinition } from '@codebuff/common/templates/initial-agents-dir/types/agent-definition'

import { getAffectedTests } from '../tools/get-affected-tests'
import {
  findIndexedTestReferences,
  runNativeQueryIndex,
} from '../tools/query-index'

const releaseBin = resolve(
  import.meta.dir,
  '../../../rust/target/release',
  process.platform === 'win32'
    ? 'openbuff-intelligence.exe'
    : 'openbuff-intelligence',
)
const skipNative =
  process.platform === 'win32' ||
  (!existsSync(releaseBin) &&
    process.env.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE !== '1')

function gitFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sdk-linked-')))
  const main = join(base, 'main')
  const linked = join(base, 'linked')
  mkdirSync(join(main, 'src'), { recursive: true })
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        `core.hooksPath=${join(base, 'no-hooks')}`,
        '-c',
        'commit.gpgsign=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      {
        cwd: main,
        stdio: 'pipe',
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      },
    )
  git('-c', 'init.templateDir=', 'init', '--quiet')
  writeFileSync(
    join(main, 'package.json'),
    JSON.stringify({
      packageManager: 'bun@1.4.4',
      scripts: { test: 'bun test' },
    }),
  )
  writeFileSync(join(main, 'bun.lock'), '')
  writeFileSync(
    join(main, 'src/engine.ts'),
    'export function WorktreeDiscovery() { return 42 }\n',
  )
  writeFileSync(
    join(main, 'src/consumer.test.ts'),
    "import { WorktreeDiscovery } from './engine'\nconsole.log(WorktreeDiscovery())\n",
  )
  git('add', '.')
  git('commit', '--quiet', '-m', 'fixture')
  git('worktree', 'add', '--quiet', '--detach', linked, 'HEAD')
  const gitDir = readFileSync(join(linked, '.git'), 'utf8')
    .trim()
    .slice('gitdir: '.length)
  return { base, main, linked, gitDir }
}

function context(root: string, source?: SourceIndexReader) {
  return {
    callId: 'worktree-query',
    cwd: root,
    readPolicy: createHostReadPolicy(root, []),
    binding: {
      config: {},
      workspace: root,
      customView: false,
      ...(source ? { sourceIndex: source } : {}),
    },
  }
}

function unusedSource(root: string) {
  return {
    root,
    query: mock(async () => {
      throw new Error('unadmitted source must not run')
    }),
    status: mock(async () => {
      throw new Error('unadmitted source must not run')
    }),
  }
}

describe('SDK linked-worktree source admission', () => {
  for (const backend of ['embedded', 'rust-sqlite'] as const) {
    test.skipIf(backend === 'rust-sqlite' && skipNative)(
      `main and linked worktree ${backend} queries feed affected-test discovery without sharing views`,
      async () => {
        const fixture = gitFixture()
        const sources = [fixture.main, fixture.linked].map((root) =>
          createSourceIndex({
            root,
            config: { backend },
            env: {
              OPENBUFF_INTELLIGENCE_BINARY: releaseBin,
              XDG_RUNTIME_DIR: fixture.base,
            },
          }),
        )
        try {
          writeFileSync(
            join(fixture.linked, 'src/engine.ts'),
            'export function LinkedWorktreeOnly() { return 43 }\n',
          )
          for (const [index, root] of [
            fixture.main,
            fixture.linked,
          ].entries()) {
            const source = sources[index]!
            const query =
              index === 0 ? 'WorktreeDiscovery' : 'LinkedWorktreeOnly'
            const direct = await source.query(query, { timeoutMs: 10_000 })
            expect(direct.results.map((row) => row.path)).toContain(
              'src/engine.ts',
            )
            const output = await runNativeQueryIndex({
              ...context(root, source),
              input: { query, mode: 'search', limit: 10 },
            })
            const parsed = toolParams.query_index.outputSchema.safeParse(output)
            expect(parsed.success, JSON.stringify(output)).toBe(true)
            if (!parsed.success) throw parsed.error
            const value = parsed.data[0]!.value
            expect(value.status?.backend).toBe(backend)
            expect(value.status?.ready).toBe(true)
            expect(value.status?.stale).toBe(false)
            expect(
              value.results.find((row) => row.path === 'src/engine.ts')
                ?.symbols,
            ).toContain(query)
            expect(
              value.results.find((row) => row.path === 'src/engine.ts')
                ?.symbols,
            ).not.toContain(
              index === 0 ? 'LinkedWorktreeOnly' : 'WorktreeDiscovery',
            )
            const references = await findIndexedTestReferences(
              ['src/engine.ts'],
              context(root, source),
            )
            expect(references.referencesUnavailable).toBe(false)
            expect(references.reverseDeps?.('src/engine.ts')).toContain(
              'src/consumer.test.ts',
            )
            const affected = await getAffectedTests(
              root,
              ['src/engine.ts'],
              undefined,
              references,
            )
            expect(JSON.stringify(affected)).toContain(
              '"graph":["src/consumer.test.ts"]',
            )
          }
          const [mainIdentity, linkedIdentity] = await Promise.all([
            getIndexStorageIdentity(fixture.main),
            getIndexStorageIdentity(fixture.linked),
          ])
          expect(mainIdentity.repositoryId).toBe(linkedIdentity.repositoryId)
          expect(mainIdentity.worktreeId).not.toBe(linkedIdentity.worktreeId)
        } finally {
          for (const source of sources) {
            if (backend === 'rust-sqlite')
              await (await source.nativeClient!()).shutdown().catch(() => {})
            await source.close()
          }
          await Promise.all([
            closeIndexStorage(fixture.main),
            closeIndexStorage(fixture.linked),
          ])
          rmSync(fixture.base, { recursive: true, force: true })
        }
      },
      30_000,
    )
  }

  test('OpenbuffClient routes linked-worktree query_index and get_affected_tests through its admitted host source', async () => {
    const fixture = gitFixture()
    const provider = startFakeLlmServer()
    const source = createSourceIndex({
      root: fixture.linked,
      config: { backend: 'embedded' },
      env: {},
    })
    const configPath = join(fixture.base, 'sdk-config.json')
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
          backend: 'embedded',
          authorizedBackendMigration: true,
        },
      }),
    )
    const agent: AgentDefinition = {
      id: 'linked-worktree-tools',
      displayName: 'Linked worktree tools',
      toolNames: ['query_index', 'get_affected_tests', 'set_output'],
      outputMode: 'structured_output',
      handleSteps: function* () {
        const discovery = yield {
          toolName: 'query_index',
          input: { query: 'WorktreeDiscovery' },
        }
        const affected = yield {
          toolName: 'get_affected_tests',
          input: { files: ['src/engine.ts'] },
        }
        yield {
          toolName: 'set_output',
          input: {
            discovery: discovery.toolResult,
            affected: affected.toolResult,
          },
        }
      },
    }
    try {
      const client = new OpenbuffClient({
        cwd: fixture.linked,
        sourceIndex: source,
        repositoryIntelligence: false,
        projectContextMode: 'paths',
        harnessStateDir: join(fixture.base, 'harness'),
        agentDefinitions: [agent],
        logger: silentLogger,
        runTimeoutMs: 10_000,
        hostConfiguration: {
          environment: {
            PATH: process.env.PATH,
            OPENBUFF_PROCESS_SUPERVISION: '0',
            OPENBUFF_TELEMETRY: '0',
            DO_NOT_TRACK: '1',
          },
          invocationCwd: fixture.linked,
          projectRoot: fixture.linked,
          platform: process.platform,
          home: { kind: 'none' },
          globals: { kind: 'disabled' },
          selection: { kind: 'explicit', path: configPath, required: true },
          trust: { ancestorConfig: false, projectReadableRoots: false },
        },
      })
      const run = await client.run({
        agent: agent.id,
        prompt: 'Find source and affected tests',
      })
      expect(run.runOutcome?.termination, JSON.stringify(run.output)).toBe(
        'completed',
      )
      expect(run.output.type).toBe('structuredOutput')
      const output = JSON.stringify(run.output)
      expect(output).toContain('"path":"src/engine.ts"')
      expect(output).toContain('"graph":["src/consumer.test.ts"]')
      expect(output).not.toContain('query_index_unavailable')
      expect(provider.requests).toHaveLength(0)
    } finally {
      await source.close()
      await closeIndexStorage(fixture.linked)
      provider.stop()
      rmSync(fixture.base, { recursive: true, force: true })
    }
  }, 15_000)

  test('default tool discovery never initializes identities outside its admitted root', async () => {
    const fixture = gitFixture()
    try {
      const output = await runNativeQueryIndex({
        ...context(fixture.linked),
        input: { query: 'WorktreeDiscovery', mode: 'search', limit: 10 },
      })
      expect(JSON.stringify(output)).toContain('query_index_unavailable')
      expect(
        existsSync(join(fixture.main, '.git/openbuff-repository-id')),
      ).toBe(false)
      expect(existsSync(join(fixture.gitDir, 'openbuff-worktree-id'))).toBe(
        false,
      )
      expect(existsSync(join(fixture.linked, '.codebuff-index'))).toBe(false)
    } finally {
      rmSync(fixture.base, { recursive: true, force: true })
    }
  })

  test.each([
    'foreign registration',
    'forged directory',
    'git file symlink',
    'gitdir symlink',
    'commondir symlink',
    'backlink symlink',
    'identity symlink',
    'identity hardlink',
    'metadata hardlink',
    'different source root',
  ] as const)(
    'refuses %s before invoking a supplied source or writing external state',
    async (kind) => {
      const fixture = gitFixture()
      let root = fixture.linked
      try {
        const outside = join(fixture.base, 'outside')
        mkdirSync(outside)
        const protectedFile = join(outside, 'protected')
        writeFileSync(protectedFile, 'outside must remain unchanged\n')
        if (kind === 'foreign registration') {
          root = join(fixture.base, 'forged')
          mkdirSync(root)
          writeFileSync(
            join(root, '.git'),
            readFileSync(join(fixture.linked, '.git')),
          )
        } else if (kind === 'forged directory') {
          writeFileSync(join(root, '.git'), `gitdir: ${outside}\n`)
        } else if (kind === 'git file symlink') {
          const original = join(fixture.base, 'git-pointer')
          renameSync(join(root, '.git'), original)
          symlinkSync(original, join(root, '.git'))
        } else if (kind === 'gitdir symlink') {
          const original = `${fixture.gitDir}-real`
          renameSync(fixture.gitDir, original)
          symlinkSync(original, fixture.gitDir, 'dir')
        } else if (
          kind === 'commondir symlink' ||
          kind === 'backlink symlink'
        ) {
          const name = kind === 'commondir symlink' ? 'commondir' : 'gitdir'
          const file = join(fixture.gitDir, name)
          const original = join(fixture.base, `${name}-original`)
          renameSync(file, original)
          symlinkSync(original, file)
        } else if (
          kind === 'identity symlink' ||
          kind === 'identity hardlink'
        ) {
          const file = join(fixture.main, '.git/openbuff-repository-id')
          if (kind === 'identity symlink') symlinkSync(protectedFile, file)
          else linkSync(protectedFile, file)
        } else if (kind === 'metadata hardlink') {
          const file = join(fixture.gitDir, 'commondir')
          linkSync(file, join(outside, 'metadata-alias'))
        }
        const source = unusedSource(
          kind === 'different source root' ? fixture.main : root,
        )
        const output = await runNativeQueryIndex({
          ...context(root, source),
          input: { query: 'WorktreeDiscovery', mode: 'search', limit: 10 },
        })
        expect(JSON.stringify(output)).toContain('query_index_unavailable')
        expect(source.query).not.toHaveBeenCalled()
        expect(source.status).not.toHaveBeenCalled()
        expect(readFileSync(protectedFile, 'utf8')).toBe(
          'outside must remain unchanged\n',
        )
        expect(existsSync(join(fixture.gitDir, 'openbuff-worktree-id'))).toBe(
          false,
        )
        expect(existsSync(join(root, '.codebuff-index'))).toBe(false)
      } finally {
        rmSync(fixture.base, { recursive: true, force: true })
      }
    },
    10_000,
  )
})
