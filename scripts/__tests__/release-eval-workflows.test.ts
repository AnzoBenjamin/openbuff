/**
 * Structural guards for the N09 release packaging and N10 eval gate
 * workflows. These read the workflow YAML as text: they pin the wiring the
 * product audit found broken (no .scm in tarballs, nightly on a nonexistent
 * agent with no artifact or baseline, code-map missing from the CI matrix).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter as pathDelimiter, join } from 'node:path'

import { describe, expect, test } from 'bun:test'

const repoRoot = join(import.meta.dir, '..', '..')
const workflowsDir = join(repoRoot, '.github', 'workflows')
const read = (name: string) => readFileSync(join(workflowsDir, name), 'utf8')

/** Text of one `- name: <step>` block, up to the next step. */
function stepBlocks(workflow: string, name: string): string[] {
  const parts = workflow.split(/\n(?=\s+- name: )/)
  return parts.filter((part) => part.trim().startsWith(`- name: ${name}`))
}

describe('CI test matrix', () => {
  test('lists packages/code-map and every package with tests', () => {
    const ci = read('ci.yml')
    const matrix = ci.match(/package:\s*\n\s*\[([^\]]+)\]/)?.[1] ?? ''
    const entries = matrix
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
    expect(entries).toContain('packages/code-map')
    for (const dir of readdirSync(join(repoRoot, 'packages'))) {
      const pkgDir = join(repoRoot, 'packages', dir)
      const hasTests =
        spawnSync(
          'bash',
          [
            '-c',
            "find . -path ./node_modules -prune -o -name '*.test.ts' -print | head -1",
          ],
          {
            cwd: pkgDir,
            encoding: 'utf8',
          },
        ).stdout.trim() !== ''
      if (hasTests) expect(entries).toContain(`packages/${dir}`)
    }
  })
})

describe('release tarball (N09)', () => {
  const release = read('cli-release-build.yml')

  test('every tarball step uses the shared file list and checks the query count', () => {
    const steps = stepBlocks(release, 'Create tarball')
    expect(steps).toHaveLength(2)
    for (const step of steps) {
      expect(step).toContain('cli/scripts/release-tarball-files.sh')
      expect(step).toContain('tree-sitter-queries/')
      expect(step).toContain('test "$QUERY_COUNT" -eq "$EXPECTED"')
    }
  })

  test('smoke steps run the extracted tarball, after it is created', () => {
    const smokes = [
      ...stepBlocks(release, 'Smoke test binary'),
      ...stepBlocks(release, 'Smoke test Linux ARM64 binary'),
    ]
    expect(smokes).toHaveLength(3)
    for (const smoke of smokes) {
      expect(smoke).toContain('tar -xzf')
      expect(smoke).toContain('--smoke-intelligence')
      expect(smoke).not.toContain('cp cli/bin/tree-sitter')
    }
    const firstTar = release.indexOf('- name: Create tarball')
    const firstSmoke = release.indexOf('- name: Smoke test binary')
    expect(firstTar).toBeGreaterThan(0)
    expect(firstTar).toBeLessThan(firstSmoke)
  })

  test('the smoke script requires the code-map probe', () => {
    const smoke = readFileSync(
      join(repoRoot, 'cli/scripts/smoke-binary.ts'),
      'utf8',
    )
    expect(smoke).toContain("'--smoke-code-map'")
    expect(smoke).toContain('/code-map smoke ok/')
  })

  test('the file list includes every query and refuses a bin dir without them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-files-'))
    try {
      writeFileSync(join(dir, 'openbuff'), 'bin')
      writeFileSync(join(dir, 'tree-sitter.wasm'), 'w')
      writeFileSync(join(dir, 'tree-sitter-manifest.json'), '{}')
      const script = join(repoRoot, 'cli/scripts/release-tarball-files.sh')
      const manifest = join(dir, 'repository-intelligence-manifest.json')
      const embedded = [script, dir, 'openbuff', 'linux-arm64', 'embedded']
      const native = [script, dir, 'openbuff', 'linux-x64', 'rust-sqlite']
      const missing = spawnSync('bash', embedded, {
        encoding: 'utf8',
      })
      expect(missing.status).toBe(1)
      expect(missing.stderr).toContain('no tree-sitter-queries/*.scm')

      const queriesSrc = join(
        repoRoot,
        'packages/code-map/src/tree-sitter-queries',
      )
      const queries = readdirSync(queriesSrc).filter((f) => f.endsWith('.scm'))
      mkdirSync(join(dir, 'tree-sitter-queries'))
      for (const q of queries)
        copyFileSync(join(queriesSrc, q), join(dir, 'tree-sitter-queries', q))
      expect(spawnSync('bash', embedded).status).toBe(1)
      writeFileSync(manifest, JSON.stringify({protocolVersion: 1, backend: 'embedded', platform: 'linux', arch: 'arm64'}))
      const ok = spawnSync('bash', embedded, {
        encoding: 'utf8',
      })
      expect(ok.status).toBe(0)
      const listed = ok.stdout.split('\n').filter((l) => l.endsWith('.scm'))
      expect(listed.sort()).toEqual(
        queries.map((q) => `tree-sitter-queries/${q}`).sort(),
      )

      writeFileSync(manifest, JSON.stringify({protocolVersion: 1, backend: 'embedded', platform: 'darwin', arch: 'x64'}))
      const legacy = spawnSync(
        'bash',
        [script, dir, 'openbuff', 'darwin-x64-legacy', 'embedded', '--legacy-macos'],
        { encoding: 'utf8' },
      )
      expect(legacy.status).toBe(1)
      expect(legacy.stderr).toContain('missing libopentui.dylib')

      const declaration = { protocolVersion: 2, backend: 'rust-sqlite', file: 'openbuff-intelligence',
        platform: 'linux', arch: 'x64', sha256: createHash('sha256').update('native-bin').digest('hex') }
      writeFileSync(manifest, JSON.stringify(declaration))
      const missingSidecar = spawnSync('bash', native, {
        encoding: 'utf8',
      })
      expect(missingSidecar.status).toBe(1)
      expect(missingSidecar.stderr).toContain('openbuff-intelligence sidecar')
      writeFileSync(join(dir, 'openbuff-intelligence'), 'native-bin', {mode: 0o755})
      const withSidecar = spawnSync('bash', native, {
        encoding: 'utf8',
      })
      expect(withSidecar.status).toBe(0)
      const withSidecarLines = withSidecar.stdout.trim().split('\n')
      expect(withSidecarLines).toContain('repository-intelligence-manifest.json')
      expect(withSidecarLines).toContain('openbuff-intelligence')
      for (const change of [{protocolVersion: 1}, {arch:'arm64'}, {sha256:'0'.repeat(64)}, {backend:'embedded'}]) {
        writeFileSync(manifest, JSON.stringify({...declaration, ...change}))
        expect(spawnSync('bash', native).status).toBe(1)
      }
      writeFileSync(manifest, JSON.stringify({protocolVersion: 1, backend: 'embedded', platform: 'linux', arch: 'arm64'}))
      expect(spawnSync('bash', embedded).status).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('eval gate workflows (N10)', () => {
  test('the [buffbench] commit-tag workflow is gone', () => {
    expect(existsSync(join(workflowsDir, 'evals.yml'))).toBe(false)
    for (const file of readdirSync(workflowsDir)) {
      expect(read(file)).not.toContain('run-eval-set')
    }
  })

  test('the same evidence fixtures select the PR and main-push eval workflow', () => {
    const pr = Bun.YAML.parse(read('eval-pr-subset.yml')) as {
      on: Record<'pull_request' | 'push', { paths: string[]; branches?: string[] }>
    }
    expect(pr.on.push.branches).toEqual(['main'])
    expect(pr.on.pull_request.paths).toEqual(pr.on.push.paths)
    const patterns = pr.on.pull_request.paths.map((pattern) => new Bun.Glob(pattern))
    for (const fixture of [
      'agents/e2e/gate-lifecycle.e2e.test.ts',
      'common/src/tools/params/tool/get-affected-tests.ts',
      'sdk/src/tools/run-targeted-validation.ts',
      'sdk/src/__tests__/plan-terminal-enforcement.test.ts',
      'packages/agent-runtime/src/tools/handlers/tool/recall-context.ts',
      'cli/src/__tests__/plan-admission.test.tsx',
      'cli/scripts/run-cli-tests.ts',
      'evals/scripts/download-eval-baseline.sh',
      'test/fixtures/body/local-render-ui.ts',
      'scripts/run-workspace-tests.ts',
      '.github/workflows/ci.yml',
      'bun.lock',
    ]) {
      expect({ fixture, matched: patterns.some((pattern) => pattern.match(fixture)) }).toEqual({ fixture, matched: true })
    }
    expect(patterns.some((pattern) => pattern.match('docs/testing.md'))).toBe(false)
  })

  for (const [file, subset, baseline] of [
    ['eval-pr-subset.yml', 'pr-subset', 'eval-pr-subset.yml main push'],
    ['nightly-evals.yml', 'nightly', 'nightly-evals.yml "$BASELINE_BRANCH" schedule'],
  ] as const) {
    test(`${file} keeps credentials step-local and never uses no-key/dry-run as a baseline`, () => {
      const source = read(file)
      const workflow = Bun.YAML.parse(source) as {
        env: Record<string, string>
        jobs: Record<string, { steps: Array<{
          id?: string; name?: string; env?: Record<string, string>; run?: string;
          if?: string; with?: Record<string, string>
        }> }>
      }
      expect(source).not.toMatch(/toJSON\(secrets\)|SECRETS_CONTEXT|GITHUB_ENV|generate-ci-env/)
      expect(JSON.stringify(workflow.env)).not.toContain('secrets.')
      const steps = Object.values(workflow.jobs)[0]!.steps
      const live = steps.find((step) => step.id === 'run')!
      const namedKeys = Object.entries(live.env ?? {}).filter(([, value]) => value.includes('secrets.'))
      expect(namedKeys.map(([name]) => name).sort()).toEqual([
        'ANTHROPIC_API_KEY', 'CANOPYWAVE_API_KEY', 'DEEPSEEK_API_KEY', 'FIREWORKS_API_KEY',
        'MOONSHOT_API_KEY', 'OPENAI_API_KEY', 'OPENCODE_API_KEY', 'OPENROUTER_API_KEY',
        'OPEN_ROUTER_API_KEY', 'SILICONFLOW_API_KEY',
      ])
      for (const [name, expression] of namedKeys) {
        expect(expression).toBe('${{ secrets.' + name + ' }}')
      }
      for (const step of steps) {
        expect(step.run ?? '').not.toContain('secrets.')
        if (step !== live) expect(JSON.stringify(step)).not.toContain('secrets.')
        if (step.run) expect(spawnSync('bash', ['-n'], { input: step.run }).status).toBe(0)
      }
      const dry = steps.find((step) => step.name?.startsWith('Validate '))!
      expect(dry.run).toContain(`run run-buffbench-${subset}`)
      expect(dry.run).toContain('--dry-run')
      expect(dry.run).toContain('DRY_RUN.json')
      expect(dry.if).toBeUndefined()
      expect(live.run).toContain('--skip-without-provider-key')
      expect(live.run).toContain('>/dev/null 2>&1')

      const download = steps.find((step) => step.run?.includes('download-eval-baseline.sh'))!
      const gate = steps.find((step) => step.id === 'gate')!
      expect(download.run).toContain(baseline)
      expect(download.env).toMatchObject({ GH_TOKEN: '${{ github.token }}' })
      expect(download.if).toBe("steps.run.outputs.status == 'live-measured'")
      expect(gate.if).toBe(download.if)
      expect(gate.run).toContain('run eval-gate')
      expect(gate.run).not.toContain('|| true')
      const results = steps.find((step) => step.with?.name === `buffbench-${subset}-results`)!
      const evidence = steps.find((step) => step.with?.name === `buffbench-${subset}-evidence`)!
      expect(results.if).toBe("steps.gate.outcome == 'success'")
      expect(results.with?.path).toEndWith('/FINAL_RESULTS.json')
      expect(evidence.if).toBe('always()')
      expect(evidence.with?.path).not.toContain('eval-results')
    })
  }

  test('baseline lookup skips a green run with no artifact but does not hide API/download failures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-baseline-control-'))
    try {
      const artifact = 'buffbench-pr-subset-results'
      const gh = join(dir, 'gh')
      writeFileSync(gh, [
        '#!/usr/bin/env bash',
        'set -eu',
        'if [[ "$1 $2" == "run list" ]]; then printf "200\\n199\\n"; exit 0; fi',
        'if [[ "$1" == api ]]; then',
        '  if [[ "$SCENARIO" == lookup-failed ]]; then exit 17; fi',
        '  if [[ "$4" == */199/artifacts && "$SCENARIO" != no-baseline ]]; then printf "%s\\n" "$ARTIFACT"; fi',
        '  exit 0',
        'fi',
        '[[ "$1 $2 $3" == "run download 199" ]] || exit 22',
        'if [[ "$SCENARIO" == download-failed ]]; then exit 18; fi',
        'printf "{}" > "$9/FINAL_RESULTS.json"',
      ].join('\n'), { mode: 0o700 })
      for (const [scenario, exit, downloaded] of [
        ['candidate', 0, true], ['no-baseline', 0, false],
        ['lookup-failed', 17, false], ['download-failed', 18, false],
      ] as const) {
        const destination = join(dir, scenario)
        const result = spawnSync('bash', [
          join(repoRoot, 'evals/scripts/download-eval-baseline.sh'), 'eval-pr-subset.yml',
          'main', 'push', artifact, destination,
        ], { env: { PATH: `${dir}${pathDelimiter}${process.env.PATH}`, GITHUB_REPOSITORY: 'fixture/repo', SCENARIO: scenario, ARTIFACT: artifact }, encoding: 'utf8' })
        expect({ scenario, status: result.status, downloaded: existsSync(join(destination, 'FINAL_RESULTS.json')) }).toEqual({ scenario, status: exit, downloaded })
        expect(result.stdout.includes('No unexpired baseline')).toBe(scenario === 'no-baseline')
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
