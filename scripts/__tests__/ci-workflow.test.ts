import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { agentPrE2e, discoverTestFiles, integrationWorkspaces, runSuites, selectSuites, unitWorkspaces } from '../run-workspace-tests'

const repoRoot = join(import.meta.dir, '..', '..')
const CI_WORKFLOW = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
let tmpRoot: string

afterEach(() => {
  if (tmpRoot && existsSync(tmpRoot)) rmSync(tmpRoot, { recursive: true, force: true })
})

describe('CI suite inventory', () => {
  test('unit/integration matrices and package scripts converge on the inventory', () => {
    const { jobs } = Bun.YAML.parse(CI_WORKFLOW) as {
      jobs: Record<string, { strategy: { matrix: { package: string[] } } }>
    }
    expect(jobs.test?.strategy.matrix.package).toEqual([...unitWorkspaces])
    expect(jobs['test-integration']?.strategy.matrix.package).toEqual([...integrationWorkspaces])
    expect(CI_WORKFLOW).toContain('bun --no-env-file --no-install run test\n')
    expect(CI_WORKFLOW).toContain('bun --no-env-file --no-install run test:integration')
    for (const workspace of unitWorkspaces) {
      const manifest = JSON.parse(readFileSync(join(repoRoot, workspace, 'package.json'), 'utf8'))
      expect(manifest.scripts.test).toMatch(/run-(workspace|cli)-tests\.ts .*unit$/)
      expect(selectSuites(workspace, 'unit').selected.length).toBeGreaterThan(0)
    }
    const nightly = readFileSync(join(repoRoot, '.github/workflows/nightly-e2e.yml'), 'utf8')
    expect(nightly).toContain('bun --no-env-file --no-install run test:e2e')
    expect(selectSuites('agents', 'unit').selected.filter((file) => file.startsWith('e2e/'))).toEqual([...agentPrE2e])
    expect(selectSuites('agents', 'e2e').omitted.map(({ file }) => file)).toContain('e2e/base-deep.e2e.test.ts')
  })

  test('every CI package entry point lists the exact local workspace/lane census', () => {
    const env = { ...process.env, OPENBUFF_TEST_RECEIPT: '' }
    const selections = [
      ...unitWorkspaces.map((workspace) => ({ workspace, lane: 'unit' as const, script: 'test' })),
      ...integrationWorkspaces.map((workspace) => ({ workspace, lane: 'integration' as const, script: 'test:integration' })),
      { workspace: 'agents', lane: 'e2e' as const, script: 'test:e2e' },
    ]
    for (const { workspace, lane, script } of selections) {
      const local = spawnSync(process.execPath, ['--no-env-file', '--no-install', 'run', script, '--list'], {
        cwd: join(repoRoot, workspace), env, encoding: 'utf8',
      })
      expect({ workspace, lane, code: local.status }).toEqual({ workspace, lane, code: 0 })
      expect(JSON.parse(local.stdout.trim().split('\n').at(-1)!)).toEqual({
        workspace, lane, status: 'inventory-only', ...selectSuites(workspace, lane),
      })
    }
  }, 15_000)

  test('an empty tree, failed partial read or missing explicit suite fails discovery', () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'ci-truth-'))
    expect(() => selectSuites('scripts', 'unit', tmpRoot)).toThrow('No test files found')
    mkdirSync(join(tmpRoot, 'existing'))
    writeFileSync(join(tmpRoot, 'existing/first.test.ts'), '')
    expect(() => discoverTestFiles(tmpRoot, ['existing', 'missing'])).toThrow('missing')
    expect(() => selectSuites('agents', 'unit', tmpRoot)).toThrow('e2e/gate-lifecycle.e2e.test.ts')
  })

  test('executes exact files and rejects failed or fully skipped cases', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'ci-truth-'))
    const file = join(tmpRoot, 'fixture with spaces.test.ts')
    writeFileSync(file, "import { expect, test } from 'bun:test'; test('case', () => expect(1).toBe(2))")
    expect(await runSuites('scripts', 'unit', [], { root: tmpRoot })).toBe(1)
    writeFileSync(file, "import { test } from 'bun:test'; test.skip('skipped', () => {})")
    expect(await runSuites('scripts', 'unit', [], { root: tmpRoot })).toBe(1)
    writeFileSync(file, "import { expect, test } from 'bun:test'; test('case', () => expect(1).toBe(1))")
    expect(await runSuites('scripts', 'unit', [], { root: tmpRoot })).toBe(0)
  })

  test('selects only exact inventory paths for case evidence and rejects aliases before dispatch', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'ci-selected-tests-'))
    const report = join(tmpRoot, 'cases.xml')
    const chosen = './selected case.test.ts'
    writeFileSync(join(tmpRoot, chosen), "import { expect, test } from 'bun:test'; test('selected criterion', () => expect(3).toBe(3))")
    writeFileSync(join(tmpRoot, 'unrelated.test.ts'), 'throw new Error("Unexpected unrelated test execution")')
    const command = (files: string[]) => runSuites('scripts', 'unit', ['--selected-cases-junit', report, ...files], { root: tmpRoot })
    expect(await command(['selected case'])).toBe(1)
    expect(await command([chosen, chosen])).toBe(1)
    expect(existsSync(report)).toBe(false)
    expect(await command([chosen])).toBe(0)
    const xml = readFileSync(report, 'utf8')
    expect(xml).toContain('name="selected criterion"')
    expect(xml).toContain('file="selected case.test.ts"')
    expect(xml).not.toContain('unrelated.test.ts')
  })

  test('Bun children cannot replace the parent test evidence path by inheritance', async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'ci-truth-'))
    const receipt = join(tmpRoot, 'parent-receipt.json')
    writeFileSync(join(tmpRoot, 'receipt.test.ts'), "import { expect, test } from 'bun:test'; test('parent-only receipt', () => expect(process.env.OPENBUFF_TEST_RECEIPT).toBeUndefined())")
    expect(await runSuites('scripts', 'unit', [], {
      root: tmpRoot, env: { ...process.env, OPENBUFF_TEST_RECEIPT: receipt },
    })).toBe(0)
    expect(existsSync(receipt)).toBe(false)
  })
})

describe('Offline lifecycle workflow guards', () => {
  test('source and release lanes test the relevant artifact before delivery', () => {
    expect(CI_WORKFLOW).toContain('bash scripts/run-offline-base2.sh')
    const lifecycle = readFileSync(join(repoRoot, 'scripts/run-offline-base2.sh'), 'utf8')
    expect(lifecycle).toContain("[[ ${1:-} == '--cargo' ]]")
    expect(lifecycle).toContain('--setenv OPENBUFF_TEST_SHIPPED_CARGO "$cargo"')
    expect(lifecycle).toContain('./sdk/src/__tests__/shipped-cargo-repair.integration.test.ts')
    expect(lifecycle).toContain('required_cases=21')
    expect(lifecycle).toContain('required_cases=24')
    expect(lifecycle).toContain('command -v cargo cargo-clippy')
    const candidate = readFileSync(join(repoRoot, 'sdk/scripts/verify.ts'), 'utf8')
    expect(candidate).toContain("'require-packed-cargo-lifecycle': { type: 'boolean' }")
    expect(candidate).toContain("options.requirePackedCargoLifecycle ? ['--cargo'] : []")
    const sdk = readFileSync(join(repoRoot, '.github/workflows/sdk-release.yml'), 'utf8')
    expect(sdk).toContain('scripts/verify.ts --require-packed-cargo-lifecycle --candidate-dir')
    expect(sdk).toContain('steps.candidate.outputs.sha256')
    expect(sdk).toContain('components: clippy, rustfmt')
    expect(sdk).toContain('echo "$(rustc --print sysroot)/bin" >> "$GITHUB_PATH"')
    expect(lifecycle).toContain('--ro-bind "$sysroot/bin" /rust/bin')
    expect(sdk).not.toContain('--host-candidate-dir')
    expect(sdk).not.toContain('--host-only')
    expect(sdk.indexOf('scripts/verify.ts --require-packed-cargo-lifecycle')).toBeLessThan(sdk.indexOf('scripts/verify-installed.ts'))
    expect(sdk).toContain('--require-pinned-node --fetch-locked-cache --require-packed-cargo-lifecycle')
    expect(readFileSync(join(repoRoot, 'sdk/scripts/verify-installed.ts'), 'utf8')).toContain('installed-esm-loopback-passed')
    expect(sdk.indexOf('scripts/verify-installed.ts')).toBeLessThan(sdk.indexOf('scripts/publish.ts --publish'))
    const cli = readFileSync(join(repoRoot, '.github/workflows/cli-release-build.yml'), 'utf8')
    const gate = cli.indexOf('test/fixtures/body/cli-release-candidate.ts')
    expect(gate).toBeGreaterThan(cli.indexOf('Create tarball'))
    expect(gate).toBeLessThan(cli.indexOf('Upload binary artifact'))
  })
})

describe('structured diagnostic handoff cross-platform lane', () => {
  test('runs the focused receipt lane and uploads one artifact per editor platform', () => {
    const editorPlatform = CI_WORKFLOW.split('  editor-platform:')[1]!.split('  # Template for test jobs')[0]!
    expect(editorPlatform).toContain('Run structured diagnostic handoff qualification')
    expect(editorPlatform).toContain('--profile tv-05a')
    expect(editorPlatform).toContain('--receipt-out "${{ runner.temp }}/tv-05a-${{ matrix.platform }}.json"')
    expect(editorPlatform).toContain('name: structured-diagnostic-handoff-${{ matrix.platform }}')
    expect(editorPlatform).toContain('path: ${{ runner.temp }}/tv-05a-${{ matrix.platform }}.json')
    expect(editorPlatform).toContain('if-no-files-found: error')
    expect(editorPlatform).toContain('ubuntu-26.04')
    expect(editorPlatform).toContain('macos-26-intel')
    expect(editorPlatform).toContain('windows-latest')
  })
})

describe('CI gate-helpers drift gate (M4-T3)', () => {
  test('build-and-check runs generate-gate-helpers --check on the tracked region', () => {
    expect(CI_WORKFLOW).toContain(
      'bun run scripts/generate-gate-helpers.ts --check agents/base2/base2.ts',
    )
    expect(CI_WORKFLOW).toContain('Check generated gate helpers are current')
  })

  test('--check exits 0 for the tracked region (the command CI runs)', () => {
    const result = spawnSync(
      'bun',
      [
        'run',
        'scripts/generate-gate-helpers.ts',
        '--check',
        'agents/base2/base2.ts',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    expect(result.status).toBe(0)
  })

  test('--check exits 1 when the marker region drifted', () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'gate-helpers-check-'))
    const staleTarget = join(tmpRoot, 'base2.ts')
    writeFileSync(
      staleTarget,
      [
        '// <gate-helpers-generated> DO NOT EDIT — regenerate via: bun run scripts/generate-gate-helpers.ts',
        'function driftedHelper() {\n  return 1\n}',
        '// </gate-helpers-generated>',
        '',
      ].join('\n'),
      'utf8',
    )
    const result = spawnSync(
      'bun',
      ['run', 'scripts/generate-gate-helpers.ts', '--check', staleTarget],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    expect(result.status).toBe(1)
  })

  test('--check exits 1 when markers are missing or a path is required', () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'gate-helpers-check-'))
    const noMarkers = join(tmpRoot, 'no-markers.ts')
    writeFileSync(noMarkers, 'export const x = 1\n', 'utf8')
    const missing = spawnSync(
      'bun',
      ['run', 'scripts/generate-gate-helpers.ts', '--check', noMarkers],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    expect(missing.status).toBe(1)

    const noPath = spawnSync(
      'bun',
      ['run', 'scripts/generate-gate-helpers.ts', '--check'],
      { cwd: repoRoot, encoding: 'utf8' },
    )
    expect(noPath.status).toBe(1)
  })
})

describe('CI project-root guard gate', () => {
  test('build-and-check runs the project-root guard', () => {
    // The guard tripwire must run in an automated gate, not only exist as a
    // `guard:project-root` script in scripts/package.json.
    const ciLines = CI_WORKFLOW.split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    expect(ciLines).toContain('bun --cwd=scripts run guard:project-root')
  })

  test('build-and-check runs the byok-wording guard', () => {
    const ciLines = CI_WORKFLOW.split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    expect(ciLines).toContain('bun --cwd=scripts run guard:byok-wording')
  })

  test('build-and-check runs the dependency-provenance guard', () => {
    // Provenance reconciliation is only a real gate if CI runs it; a guard
    // that exists solely as a `guard:dependency-provenance` script in
    // scripts/package.json never blocks a merge.
    const ciLines = CI_WORKFLOW.split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    expect(ciLines).toContain(
      'bun --cwd=scripts run guard:dependency-provenance',
    )
  })

  test('build-and-check runs the models.dev catalog drift guard', () => {
    const ciLines = CI_WORKFLOW.split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    expect(ciLines).toContain('bun --cwd=scripts run guard:model-catalog')
  })

  test('build-and-check runs the types-declaration guard', () => {
    // The co-declaration invariant (an untyped runtime dependency must declare
    // its @types sibling in the same manifest) only blocks a merge if CI runs
    // it; a lone `guard:types-declaration` script in scripts/package.json
    // never fails a build. Invoked through the script like its sibling guards,
    // so the guard's own package manifest stays the single source of the
    // command.
    expect(CI_WORKFLOW).toContain(
      'run: bun --cwd=scripts run guard:types-declaration',
    )
  })

  test('build-and-check checks append-only provenance over immutable whole-event ranges', () => {
    const step = CI_WORKFLOW.split(
      '- name: Check append-only provenance changes and dedicated commits',
    )[1]!.split('- name: Types declaration guard')[0]!
    expect(step).toContain(
      'PROVENANCE_BASE_SHA: ${{ github.event.pull_request.base.sha }}',
    )
    expect(step).toContain(
      'PROVENANCE_HEAD_SHA: ${{ github.event.pull_request.head.sha || github.sha }}',
    )
    expect(step).toContain('PROVENANCE_BEFORE_SHA: ${{ github.event.before }}')
    expect(step).toContain('git fetch --no-tags --unshallow origin')
    expect(step).toContain(
      'bun scripts/provenance-change-guard.ts --event pull_request --base "$PROVENANCE_BASE_SHA" --head "$PROVENANCE_HEAD_SHA"',
    )
    expect(step).toContain(
      'bun scripts/provenance-change-guard.ts --event push --before "$PROVENANCE_BEFORE_SHA" --head "$PROVENANCE_HEAD_SHA"',
    )
    expect(step).toContain(
      'PROVENANCE_DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}',
    )
    expect(step).toContain(
      'git fetch --no-tags origin "refs/heads/$PROVENANCE_DEFAULT_BRANCH"',
    )
    expect(step).toContain('--default-base "$default_base"')
    expect(step).toContain(
      'if [ "$PROVENANCE_REF_NAME" = "$PROVENANCE_DEFAULT_BRANCH" ]; then',
    )
    expect(step).toContain('--initial-history')
    expect(step).not.toContain('HEAD~1')
    expect(step).not.toContain('github.base_ref')
    expect(step).not.toContain('exit 0')
  })

  test('the PR check warns against squashing a provenance change', () => {
    expect(CI_WORKFLOW).toContain(
      'git --no-replace-objects diff --name-only "$PROVENANCE_BASE_SHA...$PROVENANCE_HEAD_SHA" -- scripts/dependency-provenance.json',
    )
    expect(CI_WORKFLOW).toContain('Use "Create a merge commit" for this PR')
    expect(CI_WORKFLOW).toContain('>> "$GITHUB_STEP_SUMMARY"')
  })
})

describe('CI flake ledger wiring (M4-T3)', () => {
  test('retry step records total_attempts into the checked-in ledger', () => {
    expect(CI_WORKFLOW).toContain('id: tests')
    expect(CI_WORKFLOW).toContain('steps.tests.outputs.total_attempts')
    expect(CI_WORKFLOW).toContain('scripts/flake-ledger.json')
  })
})

describe('CI bun toolchain alignment', () => {
  test('setup-bun installs the version engines/packageManager declare', () => {
    // The reproducibility fields promise the toolchain CI executes; the
    // provenance and declaration guards are only valid when both agree.
    // Every manifest declaring a bun engine must declare the CI toolchain;
    // only the root also carries the `packageManager` corepack-style field.
    const manifests = [
      'package.json',
      'cli/package.json',
      'scripts/package.json',
    ]
    for (const manifest of manifests) {
      const parsed = JSON.parse(
        readFileSync(join(repoRoot, manifest), 'utf8'),
      ) as {
        engines?: { bun?: string }
        packageManager?: string
      }
      expect(parsed.engines?.bun).toBe('1.4.4')
      if (parsed.packageManager !== undefined) {
        expect(manifest).toBe('package.json')
        expect(parsed.packageManager).toBe('bun@1.4.4')
      }
    }

    // Every setup-bun step in the workflow must pin the declared toolchain.
    const ciVersions = [
      ...CI_WORKFLOW.matchAll(/bun-version:\s*'([^']+)'/g),
    ].map((match) => match[1]!)
    expect(ciVersions.length).toBeGreaterThan(0)
    expect(new Set(ciVersions)).toEqual(new Set(['1.4.4']))
  })
})

describe('CI sdk dist build gating', () => {
  test('runs the isolated startup gate and retains its CLI measurement samples', () => {
    const gate = CI_WORKFLOW.indexOf('id: cli-baseline')
    const upload = CI_WORKFLOW.indexOf('name: Upload CLI baseline samples')
    expect(gate).toBeGreaterThan(-1)
    expect(upload).toBeGreaterThan(gate)
    const steps = CI_WORKFLOW.slice(gate)
    expect(steps).toContain("if: matrix.package == 'cli'")
    expect(steps).toContain('bash scripts/run-cli-baseline.sh --gate --output .tmp/cli-baseline.json')
    expect(steps).toContain("steps.cli-baseline.outcome == 'failure'")
    expect(steps).toContain('if-no-files-found: error')
    expect(steps).not.toContain('continue-on-error')
  })
  test('sdk dist builds are limited to CLI imports and code-map grammar coverage', () => {
    // CLI tests import @openbuff/sdk through the ESM import condition, which
    // resolves the dist bundle. SDK tests also launch the CLI source entry;
    // code-map unit tests need the packaged grammars.
    const lines = CI_WORKFLOW.split('\n')
    const buildIndexes = lines
      .map((line, index) =>
        line.trim() === 'run: cd sdk && bun run build' ? index : -1,
      )
      .filter((index) => index !== -1)
    // Exactly one gated build per test job: `test` and `test-integration`.
    expect(buildIndexes.length).toBe(2)
    const expectedSteps = [
      {
        name: 'Build SDK dist for CLI, agents and packaged code-map grammars',
        condition:
          "matrix.package == 'cli' || matrix.package == 'sdk' || matrix.package == 'agents' || matrix.package == 'packages/code-map'",
      },
      {
        name: 'Build SDK dist for CLI and SDK integration tests',
        condition: "matrix.package == 'cli' || matrix.package == 'sdk'",
      },
    ]
    for (const [position, index] of buildIndexes.entries()) {
      const expectedStep = expectedSteps[position]!
      const stepLines = lines.slice(index - 2, index)
      expect(
        stepLines.some(
          (line) => line.trim() === `if: ${expectedStep.condition}`,
        ),
      ).toBe(true)
      expect(
        stepLines.some(
          (line) => line.trim() === `- name: ${expectedStep.name}`,
        ),
      ).toBe(true)
    }
  })

  test('CLI and SDK unit tests prebuild the bundled CLI agents', () => {
    expect(CI_WORKFLOW).toContain(
      "      - name: Prebuild CLI agents\n        if: matrix.package == 'cli' || matrix.package == 'sdk'\n        run: cd cli && bun run prebuild:agents",
    )
  })

  test('code-map tests select the packaged grammars through the job environment', () => {
    expect(CI_WORKFLOW).toContain(
      `      - name: Use packaged grammars for code-map tests
        if: matrix.package == 'packages/code-map'
        run: echo "CODEBUFF_WASM_DIR=$GITHUB_WORKSPACE/sdk/dist/wasm" >> "$GITHUB_ENV"`,
    )
  })
})
