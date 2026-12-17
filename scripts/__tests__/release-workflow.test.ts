import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

const workflow = readFileSync(
  resolve(import.meta.dir, '../../.github/workflows/cli-release-prod.yml'),
  'utf8',
)

const buildWorkflow = readFileSync(
  resolve(import.meta.dir, '../../.github/workflows/cli-release-build.yml'),
  'utf8',
)

describe('manual release workflows', () => {
  for (const file of [
    'cli-release-prod.yml',
    'sdk-release.yml',
    'repository-intelligence-qualification.yml',
  ]) {
    test(`${file} requires dispatch and resolves runner paths only in steps`, () => {
      const source = readFileSync(
        resolve(import.meta.dir, '../../.github/workflows', file),
        'utf8',
      )
      const parsed = Bun.YAML.parse(source) as {
        on: Record<string, unknown>
        jobs: Record<string, { env?: Record<string, string> }>
      }
      expect(Object.keys(parsed.on)).toEqual(['workflow_dispatch'])
      for (const job of Object.values(parsed.jobs)) {
        for (const value of Object.values(job.env ?? {})) {
          expect(value).not.toMatch(/\$\{\{[^}]*\brunner\./)
        }
      }
    })
  }
})

describe('candidate source provenance', () => {
  test('CLI candidate source must equal both the checkout input and dispatch SHA', () => {
    const parsed = Bun.YAML.parse(buildWorkflow) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
    }
    const guard = parsed.jobs['prepare-intelligence-contracts']!.steps.find(
      (step) => step.name === 'Bind candidate source to its dispatched commit',
    )!.run!
    const cwd = resolve(import.meta.dir, '../..')
    const head = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
    }).stdout.trim()
    const execute = (mode: string, selected: string, dispatched: string) =>
      spawnSync('bash', ['-c', guard], {
        cwd,
        env: {
          PATH: process.env.PATH,
          QUALIFICATION_MODE: mode,
          SELECTED_COMMIT: selected,
          GITHUB_SHA: dispatched,
        },
      }).status
    expect(execute('candidate', head, head)).toBe(0)
    expect(execute('candidate', 'b'.repeat(40), head)).not.toBe(0)
    expect(execute('candidate', head, 'a'.repeat(40))).not.toBe(0)
    expect(execute('staging', 'b'.repeat(40), head)).toBe(0)
  })
  test('SDK native legs and assembly reject another checkout before compiling or packing', () => {
    const source = readFileSync(
      resolve(import.meta.dir, '../../.github/workflows/sdk-release.yml'),
      'utf8',
    )
    const parsed = Bun.YAML.parse(source) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
    }
    for (const [job, name] of [
      [
        'build-sdk-native-assets',
        'Build and stage revision-matched SDK intelligence sidecar',
      ],
      ['build-sdk-candidate', 'Build and verify the exact SDK candidate'],
    ]) {
      const script = parsed.jobs[job!]!.steps.find(
        (step) => step.name === name,
      )!.run!
      expect(script).toContain('test "$RELEASE_COMMIT" = "$GITHUB_SHA"')
      expect(script).toContain('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"')
      const result = spawnSync('bash', ['-c', script], {
        env: {
          PATH: '',
          RELEASE_COMMIT: 'b'.repeat(40),
          GITHUB_SHA: 'a'.repeat(40),
        },
        encoding: 'utf8',
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).not.toContain('not found')
    }
  })
})

describe('production release workflow', () => {
  test('promotes the committed qualified source and never changes its version or rebuilds', () => {
    expect(workflow).toContain('ref: ${{ inputs.release_commit }}')
    expect(workflow).toContain('environment: production')
    expect(workflow).not.toContain('version_type')
    expect(workflow).not.toMatch(
      /git commit|git pull|npm version|cli-release-build.yml|--contracts-only/,
    )
    expect(workflow).toContain('name: repository-intelligence-candidate-cli')
    expect(workflow).toContain(
      'name: repository-intelligence-qualification-cli',
    )
  })

  test('replays full qualification immediately before every production promotion', () => {
    const parsed = Bun.YAML.parse(workflow) as {
      jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
    }
    const steps = parsed.jobs['promote-qualified-cli']!.steps
    for (const name of [
      'Create and push production tag',
      'Create GitHub Release from qualified archives',
      'Publish qualified CLI wrapper archive to npm',
    ]) {
      const run = steps.find((step) => step.name === name)!.run!
      expect(run).toContain('release-verifier.ts')
      expect(run).toContain('--broker-public-key "$BROKER_KEY_PATH"')
      expect(run).toContain(
        '--commit "$RELEASE_COMMIT" --product cli --version "$RELEASE_VERSION"',
      )
      expect(run).toContain(
        '--artifact-root "$ARTIFACT_ROOT" --run-id "$QUALIFICATION_RUN_ID" --repository "$GITHUB_REPOSITORY"',
      )
      expect(run).not.toContain('|| true')
    }
    expect(workflow).toContain('test "$existing_commit" = "$RELEASE_COMMIT"')
    expect(workflow).toContain(
      'npm publish "$ARTIFACT_ROOT/cli-package.tgz" --ignore-scripts',
    )
  })

  for (const file of ['cli-release-prod.yml', 'sdk-release.yml']) {
    test(`${file} admits an exact trusted run and downloads that run's artifacts with an independent key`, () => {
      const source = readFileSync(
        resolve(import.meta.dir, '../../.github/workflows', file),
        'utf8',
      )
      expect(source).toContain('release-workflow.ts')
      expect(source).toContain(
        '--workflow-path .github/workflows/repository-intelligence-qualification.yml',
      )
      expect(source).not.toContain('INTELLIGENCE_QUALIFICATION_WORKFLOW_ID')
      expect(source).toContain('secrets.INTELLIGENCE_BROKER_PUBLIC_KEY')
      expect(source).toContain('test -n "$BROKER_PUBLIC_KEY"')
      expect(source).toContain('run-id: ${{ inputs.qualification_run_id }}')
      expect(source).not.toContain('--allow-dry-run')
      const workflow = Bun.YAML.parse(source) as {
        jobs: Record<string, { steps: Array<{ run?: string }> }>
      }
      for (const job of Object.values(workflow.jobs))
        for (const step of job.steps)
          if (step.run)
            expect(spawnSync('bash', ['-n'], { input: step.run }).status).toBe(
              0,
            )
    })
  }
  test('SDK candidate builds stay separate from promotion, which goes through the strict publisher', () => {
    const sdk = readFileSync(
      resolve(import.meta.dir, '../../.github/workflows/sdk-release.yml'),
      'utf8',
    )
    expect(sdk).toContain("if: inputs.mode == 'candidate'")
    expect(sdk).toContain("if: inputs.mode == 'promote'")
    expect(sdk).toContain('sdk/scripts/publish.ts --publish')
    expect(sdk).toContain(
      '--qualification-dir "$QUALIFICATION_DIR" --broker-public-key "$BROKER_KEY_PATH"',
    )
    expect(sdk).toContain(
      '--release-commit "$RELEASE_COMMIT" --qualification-run-id "$QUALIFICATION_RUN_ID"',
    )
    expect(sdk).not.toContain('npm publish')
  })
})

describe('concrete intelligence qualification workflow', () => {
  const source = readFileSync(
    resolve(
      import.meta.dir,
      '../../.github/workflows/repository-intelligence-qualification.yml',
    ),
    'utf8',
  )
  const workflow = Bun.YAML.parse(source) as {
    jobs: Record<
      string,
      {
        needs?: string[] | string
        environment?: string
        'runs-on'?: string
        steps: Array<{
          name?: string
          id?: string
          run?: string
          uses?: string
          env?: Record<string, string>
          with?: Record<string, string>
        }>
      }
    >
  }

  test('runs candidate contracts on real native hosts and consumes original signed harness outputs', () => {
    expect(source).toContain('"linux-arm64": "ubuntu-24.04-arm"')
    expect(source).toContain('"darwin-x64": "macos-15-intel"')
    expect(source).toContain('"darwin-arm64": "macos-15"')
    expect(source).toContain('"win32-x64": "windows-latest"')
    expect(source).toContain('test "$GITHUB_SHA" = "$RELEASE_COMMIT"')
    expect(source).toContain('--workflow-path "$workflow"')
    const contracts = workflow.jobs['platform-contracts']!
    expect(contracts.needs).toBe('admit')
    expect(contracts.steps.find((step) => step.run)?.run).toContain(
      'release-qualify.ts contracts',
    )
    expect(contracts.steps.find((step) => step.run)?.run).toContain(
      '--artifact-root "$CANDIDATE_DIR"',
    )
    expect(source).not.toMatch(
      /intelligence:paired|--opt-in|intelligence:bench|intelligence:train|--allow-dry-run|--contracts-only/,
    )
    expect(source).toContain('run-id: ${{ inputs.signed_evidence_run_id }}')
  })

  test('seals only behind the operator environment and emits evidence plus identical candidates from the qualifying run', () => {
    const seal = workflow.jobs.seal!
    expect(seal.needs).toEqual(['admit', 'platform-contracts'])
    expect(seal.environment).toBe('repository-intelligence-qualification')
    const sign = seal.steps.find((step) =>
      step.run?.includes('release-qualify.ts seal'),
    )!
    expect(sign.env?.BROKER_PRIVATE_KEY).toBe(
      '${{ secrets.INTELLIGENCE_BROKER_PRIVATE_KEY }}',
    )
    expect(sign.env?.BROKER_PUBLIC_KEY).toBe(
      '${{ secrets.INTELLIGENCE_BROKER_PUBLIC_KEY }}',
    )
    expect(sign.run).toContain('unset BROKER_PUBLIC_KEY BROKER_PRIVATE_KEY')
    expect(sign.run).toContain(
      '--run-id "$GITHUB_RUN_ID" --candidate-run-id "$CANDIDATE_RUN_ID"',
    )
    expect(sign.run).toContain('release-verifier.ts')
    expect(sign.run).toContain('trap \'rm -rf "$KEY_DIR"\' EXIT')
    const uploads = seal.steps.filter((step) =>
      step.uses?.startsWith('actions/upload-artifact'),
    )
    expect(uploads.map((step) => step.with?.name)).toEqual([
      'repository-intelligence-qualification-${{ inputs.product }}',
      'repository-intelligence-candidate-${{ inputs.product }}',
    ])
    expect(
      uploads.every((step) => step.with?.['if-no-files-found'] === 'error'),
    ).toBe(true)
    expect(JSON.stringify(uploads)).not.toMatch(/KEY_DIR|private.pem/)
  })

  test('actual workflow shell fails before network on wrong dispatch SHA and before signing on missing keys', () => {
    const root = mkdtempSync(
      resolve(tmpdir(), 'qualification-workflow-negative-'),
    )
    try {
      const admit = workflow.jobs.admit!.steps.find(
        (step) => step.id === 'admit',
      )!.run!
      const result = spawnSync('bash', ['-c', admit], {
        env: {
          PATH: '',
          GITHUB_SHA: 'a'.repeat(40),
          RELEASE_COMMIT: 'b'.repeat(40),
        },
        encoding: 'utf8',
      })
      expect(result.status).not.toBe(0)
      expect(result.stdout).toBe('')
      const sign = workflow.jobs.seal!.steps.find((step) =>
        step.run?.includes('release-qualify.ts seal'),
      )!.run!
      const missing = spawnSync('bash', ['-c', sign], {
        env: {
          PATH: '',
          BROKER_PUBLIC_KEY: '',
          BROKER_PRIVATE_KEY: '',
          KEY_DIR: root + '/keys',
          QUALIFICATION_DIR: root + '/qualification',
        },
        encoding: 'utf8',
      })
      expect(missing.status).not.toBe(0)
      expect(missing.stdout).toBe('')
      for (const job of Object.values(workflow.jobs))
        for (const step of job.steps)
          if (step.run)
            expect(spawnSync('bash', ['-n'], { input: step.run }).status).toBe(
              0,
            )
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('SDK candidate assembly requires all native build legs and feeds the production packaging API', () => {
    const source = readFileSync(
      resolve(import.meta.dir, '../../.github/workflows/sdk-release.yml'),
      'utf8',
    )
    const workflow = Bun.YAML.parse(source) as {
      jobs: Record<
        string,
        {
          needs?: string
          strategy?: {
            matrix: { include: Array<{ target: string; os: string }> }
          }
          steps: Array<{
            run?: string
            with?: Record<string, string | boolean>
            env?: Record<string, string>
          }>
        }
      >
    }
    expect(
      workflow.jobs['build-sdk-native-assets']!.strategy!.matrix.include.map(
        (row) => row.target,
      ).sort(),
    ).toEqual([
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ])
    const assembly = workflow.jobs['build-sdk-candidate']!
    expect(assembly.needs).toBe('build-sdk-native-assets')
    expect(source).toContain('packageSdkNativeTarget')
    expect(source).toContain(
      'archive="$RUNNER_TEMP/sdk-native-${NATIVE_TARGET}.tar.gz"',
    )
    expect(source).toContain(
      'tar -czf "$archive" -C "$native_root" "$NATIVE_TARGET"',
    )
    expect(source).toContain('archive="$(cygpath -u "$archive")"')
    expect(source).toContain(
      'path: ${{ runner.temp }}/sdk-native-${{ matrix.target }}.tar.gz',
    )
    expect(
      assembly.steps.find((step) => step.run?.includes('scripts/verify.ts'))
        ?.env?.OPENBUFF_SDK_NATIVE_MODE,
    ).toBe('production')
    expect(
      assembly.steps.find((step) => step.run?.includes('scripts/verify.ts'))
        ?.env?.OPENBUFF_SDK_NATIVE_ASSETS_DIR,
    ).toBe('${{ runner.temp }}/sdk-native-assets')
    expect(
      assembly.steps.find((step) => step.with?.pattern === 'sdk-native-*')
        ?.with?.['merge-multiple'],
    ).toBe(true)
  })
  test.skipIf(process.platform === 'win32')(
    'the real SDK archive extraction step preserves executable permissions after artifact download',
    () => {
      const source = readFileSync(
        resolve(import.meta.dir, '../../.github/workflows/sdk-release.yml'),
        'utf8',
      )
      const workflow = Bun.YAML.parse(source) as {
        jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }>
      }
      const extract = workflow.jobs['build-sdk-candidate']!.steps.find(
        (step) =>
          step.name ===
          'Extract all target packages with executable permissions preserved',
      )!.run!
      const root = mkdtempSync(
        resolve(tmpdir(), 'sdk-native-archive-permissions-'),
      )
      try {
        const archives = resolve(root, 'archives')
        const stage = resolve(root, 'stage')
        const output = resolve(root, 'output')
        mkdirSync(archives)
        mkdirSync(stage)
        for (const target of [
          'linux-x64',
          'linux-arm64',
          'darwin-x64',
          'darwin-arm64',
          'win32-x64',
        ]) {
          mkdirSync(resolve(stage, target))
          const native =
            target === 'win32-x64'
              ? 'openbuff-intelligence.exe'
              : 'openbuff-intelligence'
          writeFileSync(
            resolve(stage, target, native),
            'archive permission fixture',
            { mode: 0o755 },
          )
          const archive = resolve(archives, `sdk-native-${target}.tar.gz`)
          expect(
            spawnSync('tar', ['-czf', archive, '-C', stage, target]).status,
          ).toBe(0)
          chmodSync(archive, 0o644) // download-artifact normalizes the outer file mode.
        }
        expect(
          spawnSync('bash', ['-c', extract], {
            env: {
              PATH: process.env.PATH,
              NATIVE_ARCHIVES: archives,
              NATIVE_ASSET_ROOT: output,
            },
          }).status,
        ).toBe(0)
        for (const target of [
          'linux-x64',
          'linux-arm64',
          'darwin-x64',
          'darwin-arm64',
        ])
          expect(
            statSync(resolve(output, target, 'openbuff-intelligence')).mode &
              0o111,
          ).toBe(0o111)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  )
})

describe('CLI release build workflow', () => {
  const { jobs } = Bun.YAML.parse(buildWorkflow) as {
    jobs: Record<
      string,
      {
        strategy?: { matrix: { include: Array<Record<string, string>> } }
        needs?: string | string[]
        outputs?: Record<string, string>
        steps: Array<{
          id?: string
          name?: string
          if?: string
          run?: string
          env?: Record<string, string>
          uses?: string
          with?: Record<string, string>
        }>
      }
    >
  }

  test('all platform builds check out the commit that passed contracts', () => {
    const prepare = jobs['prepare-intelligence-contracts']!
    const checkout = prepare.steps.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    )
    expect(checkout?.with?.ref).toBe('${{ inputs.checkout-ref || github.sha }}')
    expect(prepare.outputs?.revision).toBe(
      '${{ steps.contracts.outputs.revision }}',
    )
    const gate = prepare.steps.find((step) => step.id === 'contracts')!.run!
    expect(gate).toContain('revision="$(git rev-parse HEAD)"')
    expect(gate).toContain('run intelligence:contracts --out-dir')
    expect(gate).toContain('run intelligence:gate --dir')
    expect(gate).toContain('--contracts-only --commit "$revision"')
    expect(
      gate.indexOf('echo "revision=$revision" >> "$GITHUB_OUTPUT"'),
    ).toBeGreaterThan(gate.indexOf('run intelligence:gate'))
    for (const name of ['build-binaries', 'build-windows-binary']) {
      const job = jobs[name]!
      expect(job.needs).toBe('prepare-intelligence-contracts')
      const source = job.steps.find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      )
      expect(source?.with?.ref).toBe(
        '${{ needs.prepare-intelligence-contracts.outputs.revision }}',
      )
    }
  })

  test('packages the Linux ARM64 service built for the emulated release target', () => {
    const job = jobs['build-binaries']!
    expect(
      job.strategy!.matrix.include.filter(
        (row) => row.target === 'linux-arm64',
      ),
    ).toEqual([
      expect.objectContaining({
        arch: 'arm64',
        platform: 'linux',
        intelligence_backend: 'rust-sqlite',
        smoke_test: 'emulated',
      }),
    ])
    const cross = job.steps.findIndex(
      (step) => step.name === 'Build Linux ARM64 intelligence service',
    )
    const build = job.steps.findIndex((step) => step.name === 'Build binary')
    expect(cross).toBeGreaterThan(-1)
    expect(cross).toBeLessThan(build)
    expect(job.steps[cross]!.if).toBe("matrix.target == 'linux-arm64'")
    expect(job.steps[cross]!.run).toContain('gcc-aarch64-linux-gnu')
    expect(job.steps[cross]!.run).toContain(
      'rustup target add aarch64-unknown-linux-gnu',
    )
    expect(job.steps[cross]!.run).toContain(
      '--locked --release --target aarch64-unknown-linux-gnu -p openbuff-intelligence',
    )
    expect(job.steps[cross]!.run).toContain(
      'aarch64-unknown-linux-gnu/release/openbuff-intelligence',
    )
    expect(job.steps[build]!.env?.OPENBUFF_INTELLIGENCE_BINARY).toBe(
      '${{ steps.arm64-intelligence.outputs.binary }}',
    )
    const smoke = job.steps.find(
      (step) => step.name === 'Smoke test Linux ARM64 binary',
    )!.run!
    expect(smoke).toContain('unset OPENBUFF_INTELLIGENCE_BINARY')
    expect(smoke).toContain('run_check "$1" --smoke-intelligence')
    expect(smoke).toContain('grep -Fq "\\"backend\\":\\"$3\\"" /tmp/smoke.log')
  })

  test('retains observations from every release smoke mode and requires code-map evidence under QEMU', () => {
    expect(buildWorkflow).toContain('MODE=probe-only')
    expect(buildWorkflow).toContain(
      '"${{ matrix.target }}" emulated "${{ matrix.intelligence_backend }}" | tee "$REPORT"',
    )
    expect(buildWorkflow).toContain(
      'win32-x64 full rust-sqlite | tee "$REPORT"',
    )
    expect(buildWorkflow).toContain(
      'grep -E "^code-map smoke ok \\(" /tmp/smoke.log',
    )
    expect(buildWorkflow).toContain('timeout --kill-after=2s 30s "$@"')
    expect(buildWorkflow).toContain('name: release-smoke-${{ matrix.target }}')
    expect(buildWorkflow).toContain('name: release-smoke-win32-x64')
    expect(
      buildWorkflow.match(/if-no-files-found: error/g)?.length,
    ).toBeGreaterThanOrEqual(2)
  })
  test('Windows packages and executes the native service on the Windows runner', () => {
    const steps = jobs['build-windows-binary']!.steps
    const native = steps.findIndex(
      (step) => step.name === 'Build Windows intelligence service',
    )
    const build = steps.findIndex((step) => step.name === 'Build binary')
    expect(native).toBeGreaterThan(-1)
    expect(native).toBeLessThan(build)
    expect(steps[native]!.run).toContain(
      'cargo build --manifest-path rust/Cargo.toml --locked --release -p openbuff-intelligence',
    )
    expect(steps[native]!.run).toContain('openbuff-intelligence.exe')
    expect(steps[build]!.env?.OPENBUFF_INTELLIGENCE_BINARY).toBe(
      '${{ steps.windows-intelligence.outputs.binary }}',
    )
    expect(steps.find((step) => step.name === 'Create tarball')!.run).toContain(
      'win32-x64 rust-sqlite',
    )
    const smoke = steps.find((step) => step.name === 'Smoke test binary')!
    expect(smoke.env?.OPENBUFF_REQUIRE_NATIVE_INTELLIGENCE).toBe('1')
    expect(smoke.run).toContain('unset OPENBUFF_INTELLIGENCE_BINARY')
    expect(smoke.run).toContain('"$BIN" --smoke-intelligence')
    expect(smoke.run).toContain('"backend":"rust-sqlite"')
  })

  test('contracts builds are explicitly candidate/staging only, without promotion authority', () => {
    expect(buildWorkflow).toContain(
      'case "$QUALIFICATION_MODE" in candidate|staging)',
    )
    expect(buildWorkflow).not.toMatch(/npm publish|gh release create|git push/)
    const staging = readFileSync(
      resolve(
        import.meta.dir,
        '../../.github/workflows/cli-release-staging.yml',
      ),
      'utf8',
    )
    expect(staging).toContain('qualification-mode: staging')
  })

  test('selects a usable Xcode before macOS cargo builds that need a C linker', () => {
    const legacyStep = 'Prepare macOS 11 legacy toolchain'
    const intelRipgrepStep = 'Rebuild Intel ripgrep for macOS 13'
    const legacyStart = buildWorkflow.indexOf(legacyStep)
    const intelStart = buildWorkflow.indexOf(intelRipgrepStep)
    const legacyCargo = buildWorkflow.indexOf(
      'MACOSX_DEPLOYMENT_TARGET=11.0 cargo build --release --locked',
    )
    const intelCargo = buildWorkflow.indexOf(
      'MACOSX_DEPLOYMENT_TARGET=13.0 cargo build --release --locked',
    )

    expect(legacyStart).toBeGreaterThan(-1)
    expect(intelStart).toBeGreaterThan(-1)
    expect(legacyCargo).toBeGreaterThan(legacyStart)
    expect(intelCargo).toBeGreaterThan(intelStart)

    const legacyBlock = buildWorkflow.slice(legacyStart, legacyCargo)
    const intelBlock = buildWorkflow.slice(intelStart, intelCargo)

    for (const block of [legacyBlock, intelBlock]) {
      expect(block).toContain('xcode-select -s')
      expect(block).toContain('export DEVELOPER_DIR')
      expect(block).toContain('xcrun --find clang')
    }
  })
})
