import { spawn } from 'node:child_process'
import { authenticatedHostFixture } from './authenticated-host-fixture'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, test } from 'bun:test'

import { __getOffLoopFilesystemProbeCountForTest } from '../services/harness-intelligence'
import { maxFilesPerCall } from '../services/build-graph'
import { getAffectedTestsParams, routingInvocationSchema } from '@codebuff/common/tools/params/tool/get-affected-tests'
import { getBuildTargetsParams } from '@codebuff/common/tools/params/tool/get-build-targets'
import { getAffectedTests } from '../tools/get-affected-tests'
import { getBuildTargets } from '../tools/get-build-targets'
import { inspectEnvironment } from '../tools/inspect-environment'

const roots: string[] = []
const hosts: ReturnType<typeof authenticatedHostFixture>[] = []
afterEach(() => {
  for (const host of hosts.splice(0)) host.close()
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true })
})

function fixtureRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff routing ')))
  roots.push(root)
  return root
}

function write(root: string, relative: string, value = '') {
  const absolute = path.join(root, relative)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  fs.writeFileSync(absolute, value)
}

function discovery<T extends 'tests' | 'build'>(output: unknown, tool: T) {
  const schema = tool === 'tests' ? getAffectedTestsParams.outputSchema : getBuildTargetsParams.outputSchema
  return schema.parse(output)[0].value as T extends 'tests'
    ? ReturnType<typeof getAffectedTestsParams.outputSchema.parse>[0]['value']
    : ReturnType<typeof getBuildTargetsParams.outputSchema.parse>[0]['value']
}

describe('harness intelligence read tools', () => {
  test('finds the real detached CLI and SDK suites without substituting bare Bun', async () => {
    const root = path.resolve(import.meta.dir, '../../..')
    const output = await getAffectedTests(root, [
      'cli/scripts/run-cli-tests.ts', 'sdk/src/tools/run-targeted-validation.ts',
    ])
    expect(discovery(output, 'tests')).toMatchObject({
      evidence: 'discovery-only',
      targets: [
        {
          candidates: expect.arrayContaining(['cli/src/__tests__/run-cli-tests.test.ts']),
          workspace: { cwd: path.join(root, 'cli'), manifest: 'cli/package.json' },
          selectors: [{
            scope: 'workspace', cwd: path.join(root, 'cli'), executable: 'bun', argv: ['run', 'test'],
            basis: 'package-script', manifest: 'cli/package.json',
            evidencePaths: expect.arrayContaining(['cli/package.json', 'cli/scripts/run-cli-tests.ts', 'cli/scripts/preload-opentui.ts', 'scripts/run-workspace-tests.ts']),
          }],
        },
        {
          candidates: expect.arrayContaining(['sdk/src/__tests__/run-targeted-validation.test.ts']),
          workspace: { cwd: path.join(root, 'sdk'), manifest: 'sdk/package.json' },
          selectors: [{
            scope: 'workspace', cwd: path.join(root, 'sdk'), executable: 'bun', argv: ['run', 'test'],
            basis: 'package-script', manifest: 'sdk/package.json',
            evidencePaths: expect.arrayContaining(['sdk/package.json', 'scripts/run-workspace-tests.ts']),
          }],
        },
      ],
    })
    expect(discovery(await getBuildTargets(root, ['agents/base2/base2.ts', 'common/src/tools/list.ts']), 'build').targets).toMatchObject([
      { packageRoot: 'agents', checks: expect.arrayContaining([expect.objectContaining({ kind: 'test', argv: ['run', 'test'] })]) },
      { packageRoot: 'common', checks: expect.arrayContaining([expect.objectContaining({ kind: 'test', argv: ['run', 'test'] })]) },
    ])
  })

  test('separates polyglot ownership, cwd and literal selectors; does not grant test credit', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test' } }))
    write(root, 'bun.lock')
    write(root, 'web app/package.json', JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test --isolate', typecheck: 'tsc --noEmit' } }))
    write(root, 'web app/src/__tests__/route me.test.tsx')
    write(root, 'other/src/__tests__/route me.test.tsx')
    write(root, 'other/package.json', '{}')
    write(root, 'py lib/pyproject.toml', '[tool.pytest.ini_options]\n')
    // A nearer manifest of another language must not take ownership.
    write(root, 'py lib/src/package.json', '{}')
    write(root, 'py lib/tests/test_routes.py')
    write(root, 'go svc/go.mod', 'module example.com/service\n')
    write(root, 'go svc/api/pyproject.toml', '[project]\nname="another-owner"\n')
    write(root, 'go svc/api/routes_test.go')
    write(root, 'java lib/pom.xml', '<project/>')
    write(root, 'java lib/src/test/kotlin/org/example/RoutesTest.kt')
    write(root, 'java lib/src/test/java/other/pkg/RoutesTest.java')
    write(root, 'gradle app/build.gradle.kts', 'plugins { java }\n')
    write(root, 'gradle app/settings.gradle.kts', 'rootProject.name = "app"\n')
    write(root, 'gradle app/src/test/java/org/example/WorkerTest.java')
    write(root, 'gradle app/child/build.gradle.kts', 'plugins { java }\n')
    write(root, 'gradle app/child/src/test/java/org/example/WorkerTest.java')
    write(root, 'type only/package.json', JSON.stringify({ scripts: { test: 'tsc --noEmit', typecheck: 'tsc --noEmit' } }))
    const files = [
      'web app/src/route me.ts', 'py lib/src/api/routes.py', 'go svc/api/routes.go',
      'java lib/src/main/java/org/example/Routes.java', 'gradle app/src/main/java/org/example/Worker.java',
      'gradle app/child/src/main/java/org/example/Worker.java', 'type only/src/index.ts', 'scripts/unowned.rb',
    ]
    const [tests, build] = await Promise.all([getAffectedTests(root, files), getBuildTargets(root, files)])
    const affected = discovery(tests, 'tests')
    expect(affected).toMatchObject({
      evidence: 'discovery-only', scan: { status: 'complete' },
      targets: [
        { candidates: ['web app/src/__tests__/route me.test.tsx'], workspace: { cwd: path.join(root, 'web app') }, selectors: expect.arrayContaining([expect.objectContaining({ scope: 'file', executable: 'bun', argv: ['test', '--isolate', './src/__tests__/route me.test.tsx'], paths: ['web app/src/__tests__/route me.test.tsx'], basis: 'runner-path' })]) },
        { candidates: ['py lib/tests/test_routes.py'], workspace: { cwd: path.join(root, 'py lib') }, selectors: expect.arrayContaining([expect.objectContaining({ scope: 'file', executable: 'python', argv: ['-m', 'pytest', './tests/test_routes.py'], paths: ['py lib/tests/test_routes.py'], basis: 'runner-path' })]) },
        { candidates: ['go svc/api/routes_test.go'], workspace: { cwd: path.join(root, 'go svc') }, selectors: expect.arrayContaining([expect.objectContaining({ scope: 'package', executable: 'go', argv: ['test', './api'], paths: ['go svc/api/routes_test.go'], basis: 'go-package' })]) },
        { candidates: ['java lib/src/test/kotlin/org/example/RoutesTest.kt'], workspace: { cwd: path.join(root, 'java lib') }, selectors: [{ scope: 'workspace', executable: 'mvn', argv: ['test'], basis: 'workspace-manifest' }] },
        { candidates: ['gradle app/src/test/java/org/example/WorkerTest.java'], workspace: { cwd: path.join(root, 'gradle app') }, selectors: [{ scope: 'workspace', executable: 'gradle', argv: [':test'], evidencePaths: ['gradle app/build.gradle.kts', 'gradle app/settings.gradle.kts'] }] },
        { candidates: ['gradle app/child/src/test/java/org/example/WorkerTest.java'], status: 'unknown', selectors: [] },
        { candidates: [], status: 'unknown', selectors: [] },
        { candidates: [], status: 'unknown', selectors: [] },
      ],
    })
    expect(affected.impact?.find(({ source }) => source.startsWith('type only/'))?.tiers.buildTool).toEqual([])
    expect(discovery(build, 'build')).toMatchObject({
      evidence: 'discovery-only', scan: { status: 'complete' },
      targets: expect.arrayContaining([expect.objectContaining({
        packageRoot: 'type only', commands: ['bun run typecheck'], checks: [expect.objectContaining({ kind: 'typecheck', executable: 'bun', argv: ['run', 'typecheck'], basis: 'package-script' })],
      })]),
      owningTargets: [
        { ecosystem: 'javascript', targets: [{ root: 'web app' }] },
        { ecosystem: 'python', targets: [{ root: 'py lib' }] },
        { ecosystem: 'go', targets: [{ root: 'go svc' }] },
        { ecosystem: 'java', targets: [{ root: 'java lib' }] },
        { ecosystem: 'jvm', targets: [{ root: 'gradle app' }] },
        { ecosystem: 'jvm', targets: [{ root: 'gradle app/child' }] },
        { ecosystem: 'javascript', targets: [{ root: 'type only' }] },
        { ecosystem: 'unknown', confidence: 'unknown', targets: [] },
      ],
    })
  })

  test('unions indexed reference hints but rechecks the paths and does not upgrade them to test execution', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ scripts: { test: 'bun test' }, packageManager: 'bun@1.4.4' }))
    write(root, 'smoke/unrelated-name.test.ts')
    write(root, 'foreign/package.json', '{}')
    write(root, 'foreign/foreign.test.ts')
    fs.symlinkSync(path.join(root, 'smoke/unrelated-name.test.ts'), path.join(root, 'linked.test.ts'))
    const output = await getAffectedTests(root, ['src/app.ts'], undefined, {
      references: ['smoke/unrelated-name.test.ts', 'linked.test.ts', 'missing.test.ts', 'foreign/foreign.test.ts', '../outside.test.ts']
        .map((path) => ({ source: 'src/app.ts', path })),
    })
    expect(discovery(output, 'tests')).toMatchObject({
      evidence: 'discovery-only', targets: [{ candidates: ['smoke/unrelated-name.test.ts'] }],
      impact: [{ tiers: { graph: ['smoke/unrelated-name.test.ts'], coverage: [] } }],
    })
  })

  test('shares one bounded inventory, verifies a repeated workspace once, and marks scan gaps', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test' } }))
    write(root, 'src/__tests__/app.test.ts')
    write(root, `${'nested/'.repeat(14)}package.json`, '{}')
    const files = Array.from({ length: 100 }, () => 'src/app.ts')
    const before = __getOffLoopFilesystemProbeCountForTest()
    const [tests, build] = await Promise.all([getAffectedTests(root, files), getBuildTargets(root, files)])
    expect(__getOffLoopFilesystemProbeCountForTest() - before).toBeLessThan(20)
    for (const [tool, output] of [['tests', tests], ['build', build]] as const) {
      expect(discovery(output, tool)).toMatchObject({
        scan: { status: 'partial', reasons: expect.arrayContaining(['depth-limit']) },
        targets: [{ status: 'partial' }],
      })
    }
  })
  test('binds the documented CLI runner to its own package and refuses stale runner evidence', async () => {
    const root = fixtureRoot()
    const cliSuite = 'bun --no-env-file --no-install scripts/run-cli-tests.ts unit'
    const writePackage = (dir: string, script: string) => write(root, `${dir}/package.json`, JSON.stringify({
      packageManager: 'bun@1.4.4', scripts: { test: script },
    }))
    writePackage('cli', cliSuite)
    writePackage('clone', cliSuite)
    writePackage('wrong suite', 'bun --no-env-file --no-install ../scripts/run-workspace-tests.ts sdk unit')
    write(root, 'cli/scripts/run-cli-tests.ts')
    write(root, 'clone/scripts/run-cli-tests.ts')
    write(root, 'cli/scripts/preload-opentui.ts')
    write(root, 'scripts/run-workspace-tests.ts')
    const files = ['cli/src/router.ts', 'clone/src/router.ts', 'wrong suite/src/router.ts']
    expect(discovery(await getAffectedTests(root, files), 'tests').targets).toMatchObject([
      { selectors: [{ cwd: path.join(root, 'cli'), executable: 'bun', argv: ['run', 'test'], basis: 'package-script' }] },
      { selectors: [], status: 'unknown' },
      { selectors: [], status: 'unknown' },
    ])
    fs.unlinkSync(path.join(root, 'cli/scripts/preload-opentui.ts'))
    fs.symlinkSync(path.join(root, 'clone/scripts/run-cli-tests.ts'), path.join(root, 'cli/scripts/preload-opentui.ts'))
    const after = discovery(await getAffectedTests(root, [files[0]]), 'tests')
    expect(after.scan).toMatchObject({ status: 'partial', reasons: ['workspace-unavailable'] })
    expect(after.targets[0]?.selectors).toEqual([])
  })

  test('a rooted Bun file selector executes only the selected inert test in a space-bearing cwd', async () => {
    const root = fixtureRoot()
    const name = 'src/__tests__/route ; name.test.ts'
    const packageRoot = 'web app'
    write(root, `${packageRoot}/package.json`, JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test --isolate' } }))
    write(root, `${packageRoot}/${name}`, "import { test, expect } from 'bun:test'; test('selected', () => expect(true).toBe(true))")
    write(root, `${packageRoot}/other/${name}`, "throw new Error('similarly named test must not load')")
    const value = discovery(await getAffectedTests(root, [`${packageRoot}/src/route ; name.ts`]), 'tests')
    const selector = value.targets[0]?.selectors?.find(({ scope }) => scope === 'file')
    if (!selector || selector.executable !== 'bun') throw new Error('Missing rooted Bun test selector')
    expect(selector.argv).toEqual(['test', '--isolate', `./${name}`])
    for (const malformed of [
      { cwd: '../outside' }, { cwd: selector.cwd + '\n' }, { executable: '/bin/sh' },
      { argv: ['test\0'] }, { evidencePaths: [name] },
    ]) {
      expect(routingInvocationSchema.safeParse({ ...selector, ...malformed }).success).toBe(false)
    }
    const run = Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', ...selector.argv], {
      cwd: selector.cwd, env: { PATH: process.env.PATH },
    })
    expect(run.exitCode).toBe(0)
    expect(run.stderr.toString()).toContain('Ran 1 test across 1 file.')
    expect(value.evidence).toBe('discovery-only')
  })

  test('does not broaden stale source ownership or follow invalid source spellings', async () => {
    const root = fixtureRoot()
    write(root, 'pyproject.toml', '[tool.pytest.ini_options]\n')
    write(root, 'tests/test_routes.py')
    write(root, 'src/routes.py')
    const files = ['src/routes.py']
    expect(discovery(await getAffectedTests(root, files), 'tests').targets[0]).toMatchObject({
      status: 'candidate', candidates: ['tests/test_routes.py'],
    })
    // The cached workspace walk saw the root manifest, not this nested owner.
    write(root, 'src/setup.py')
    const stale = discovery(await getAffectedTests(root, files), 'tests')
    expect(stale.scan).toMatchObject({ status: 'partial', reasons: ['workspace-unavailable'] })
    expect(stale.targets[0]).toMatchObject({ candidates: [], selectors: [] })
    expect(stale.targets[0]).not.toHaveProperty('workspace')

    fs.unlinkSync(path.join(root, 'src/setup.py'))
    fs.unlinkSync(path.join(root, 'tests/test_routes.py'))
    fs.symlinkSync(path.join(root, 'missing.py'), path.join(root, 'src/alias.py'))
    const rejected = discovery(await getAffectedTests(root, [files[0], 'src/alias.py', 'src/../src/routes.py']), 'tests')
    expect(rejected.scan).toMatchObject({ status: 'partial', reasons: ['unverified-candidate', 'unverified-input'] })
    expect(rejected.targets.map(({ source, candidates }) => ({ source, candidates }))).toEqual([{ source: files[0], candidates: [] }])
    write(root, 'pyproject.toml', '[project]\nname="no-runner"\n')
    expect(discovery(await getAffectedTests(root, files), 'tests').targets[0]?.selectors).toEqual([])
  })

  test('uses current manager evidence and does not guess a winner for competing locks', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ scripts: { test: 'vitest run' } }))
    const targets = async () => discovery(await getBuildTargets(root, ['src/app.ts']), 'build').targets
    expect(await targets()).toMatchObject([{ manager: 'npm', confidence: 'inferred' }])
    write(root, 'pnpm-lock.yaml')
    expect(await targets()).toMatchObject([{ manager: 'pnpm', workspace: { managerEvidence: 'pnpm-lock.yaml' } }])
    write(root, 'bun.lock')
    expect(await targets()).toMatchObject([{ manager: 'unknown', status: 'unknown', checks: [], commands: [] }])
  })

  test('reuses checked candidates and caps aggregate candidate probes across distinct files', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test' } }))
    const files = Array.from({ length: 300 }, (_, index) => `src/module-${index}.ts`)
    for (const file of files) write(root, file)
    write(root, 'test/shared.test.ts')
    const before = __getOffLoopFilesystemProbeCountForTest()
    const result = discovery(await getAffectedTests(root, files, undefined, { reverseDeps: () => ['test/shared.test.ts'] }), 'tests')
    const probes = __getOffLoopFilesystemProbeCountForTest() - before
    expect(probes).toBeLessThan(1_325) // 300 sources, <=1000 total candidates, bounded shared route/ancestor reads.
    expect(result.scan).toMatchObject({ status: 'partial', reasons: ['candidate-limit'] })
    expect(result.targets).toHaveLength(files.length)
    expect(result.targets.at(-1)?.candidates).toEqual(['test/shared.test.ts'])
  })

  test('caps fresh ancestor reads for many missing inputs without guessing scope', async () => {
    const root = fixtureRoot()
    write(root, 'package.json', JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { test: 'bun test' } }))
    const files = Array.from({ length: maxFilesPerCall }, (_, index) => `missing-${index}/a/b/c/d/app.ts`)
    const before = __getOffLoopFilesystemProbeCountForTest()
    const result = discovery(await getBuildTargets(root, files), 'build')
    expect(__getOffLoopFilesystemProbeCountForTest() - before).toBeLessThan(2_510)
    expect(result.scan).toMatchObject({ status: 'partial', reasons: ['ownership-limit', 'unverified-input'] })
    expect(result.owningTargets?.length).toBeLessThan(files.length)
  })

  test('return JSON tool envelopes without executing project scripts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-read-tools-'))
    roots.push(root)
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'exit 99', build: 'exit 98' } }),
    )
    fs.writeFileSync(path.join(root, 'app.test.ts'), '')

    const launches: Array<{ command: string; argv: readonly string[] }> = []
    const host = authenticatedHostFixture(root, { spawn: (command, argv = [], options) => {
      launches.push({ command, argv: [...argv] })
      return spawn(command, [...argv], options ?? {})
    } })
    hosts.push(host)
    expect((await inspectEnvironment(root, undefined, host.context))[0]).toMatchObject({
      type: 'json',
      value: {
        manifests: ['package.json'],
        tools: { blender: { available: expect.any(Boolean) } },
      },
    })
    expect(launches.length).toBeGreaterThan(0)
    for (const launch of launches) {
      expect(launch.argv).toEqual([path.basename(launch.command) === 'go' ? 'version' : '--version'])
    }
    // The read tools are async now: they share the async discovery traversal
    // with inspect_environment instead of running their own sync walk.
    const affected = (await getAffectedTests(root, ['app.ts']))[0]
    // Keep the candidate/tier envelope without suggesting an opaque manifest
    // alias as a verified test runner.
    expect(affected).toMatchObject({
      type: 'json',
      value: { targets: [{ candidates: ['app.test.ts'] }] },
    })
    expect(affected).toMatchObject({
      value: {
        impact: [
          {
            source: 'app.ts',
            packageRoot: '.',
            tiers: {
              convention: ['app.test.ts'],
              graph: [],
              buildTool: [],
              coverage: [],
            },
            candidates: [{ path: 'app.test.ts', tier: 'convention', confidence: 'high' }],
          },
        ],
      },
    })
    expect((await getBuildTargets(root, ['app.ts']))[0]).toMatchObject({
      value: { targets: [{ scripts: ['test', 'build'] }] },
    })
    // Audit fix (J): the empty graph tier is explained honestly, not faked.
    const affectedValue = affected.type === 'json' ? affected.value : undefined
    expect(affectedValue).toMatchObject({
      impact: [
        {
          graphNote:
            'No indexed relationships were supplied; the graph tier has no evidence.',
        },
      ],
    })
    // Audit fix (I): owningTargets from the build-graph service rides along as
    // an additive optional field without displacing the existing `targets`.
    const buildTargets = (await getBuildTargets(root, ['app.ts']))[0]
    expect(buildTargets).toMatchObject({
      value: {
        targets: [{ scripts: ['test', 'build'] }],
        owningTargets: [
          {
            file: 'app.ts',
            ecosystem: 'javascript',
            targets: [{ kind: 'package' }],
          },
        ],
      },
    })
    // Audit fix (truncation honesty): under the per-call cap, `truncated` is
    // absent; over the cap, the tool reports honestly that files were not
    // considered.
    expect(
      (buildTargets as { value: Record<string, unknown> }).value,
    ).not.toHaveProperty('truncated')
    const overCapFiles = Array.from(
      { length: maxFilesPerCall + 1 },
      (_, index) => `f-${index}.ts`,
    )
    expect((await getBuildTargets(root, overCapFiles))[0]).toMatchObject({
      value: { truncated: true },
    })
  }, 15_000)
})
