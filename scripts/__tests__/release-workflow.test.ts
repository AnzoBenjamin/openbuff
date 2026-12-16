import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const workflow = readFileSync(
  resolve(import.meta.dir, '../../.github/workflows/cli-release-prod.yml'),
  'utf8',
)

const buildWorkflow = readFileSync(
  resolve(import.meta.dir, '../../.github/workflows/cli-release-build.yml'),
  'utf8',
)

describe('production release workflow', () => {
  test('builds the committed release source before creating its tag', () => {
    const prepareStart = workflow.indexOf('  prepare-and-commit-prod:')
    const buildStart = workflow.indexOf('  build-prod-binaries:')
    const releaseStart = workflow.indexOf('  create-prod-release:')
    const tagStep = workflow.indexOf(
      '      - name: Create and push production tag',
    )

    expect(prepareStart).toBeGreaterThan(-1)
    expect(buildStart).toBeGreaterThan(prepareStart)
    expect(releaseStart).toBeGreaterThan(buildStart)
    expect(tagStep).toBeGreaterThan(releaseStart)
    expect(workflow.slice(prepareStart, buildStart)).not.toContain('git tag')
  })

  test('checks out the exact version-bump commit for binary builds', () => {
    expect(workflow).toContain(
      'release_commit: ${{ steps.commit_version.outputs.release_commit }}',
    )
    expect(workflow).toContain(
      'checkout-ref: ${{ needs.prepare-and-commit-prod.outputs.release_commit }}',
    )
    expect(workflow).not.toContain(
      'checkout-ref: v${{ needs.prepare-and-commit-prod.outputs.new_version }}',
    )
  })

  test('makes tag creation idempotent for safe job retries', () => {
    expect(workflow).toContain(
      'existing_commit=$(git ls-remote --tags origin "refs/tags/${tag}"',
    )
    expect(workflow).toContain('test "$existing_commit" = "$RELEASE_COMMIT"')
  })
})

describe('CLI release build workflow', () => {
  const { jobs } = Bun.YAML.parse(buildWorkflow) as { jobs: Record<string, {
    strategy?: { matrix: { include: Array<Record<string, string>> } }
    needs?: string | string[]
    outputs?: Record<string, string>
    steps: Array<{
      id?: string; name?: string; if?: string; run?: string; env?: Record<string, string>
      uses?: string; with?: Record<string, string>
    }>
  }> }

  test('all platform builds check out the commit that passed contracts', () => {
    const prepare = jobs['prepare-intelligence-contracts']!
    const checkout = prepare.steps.find(step => step.uses?.startsWith('actions/checkout@'))
    expect(checkout?.with?.ref).toBe('${{ inputs.checkout-ref || github.sha }}')
    expect(prepare.outputs?.revision).toBe('${{ steps.contracts.outputs.revision }}')
    const gate = prepare.steps.find(step => step.id === 'contracts')!.run!
    expect(gate).toContain('revision="$(git rev-parse HEAD)"')
    expect(gate).toContain('run intelligence:contracts --out-dir')
    expect(gate).toContain('run intelligence:gate --dir')
    expect(gate).toContain('--contracts-only --commit "$revision"')
    expect(gate.indexOf('echo "revision=$revision" >> "$GITHUB_OUTPUT"')).toBeGreaterThan(gate.indexOf('run intelligence:gate'))
    for (const name of ['build-binaries', 'build-windows-binary']) {
      const job = jobs[name]!
      expect(job.needs).toBe('prepare-intelligence-contracts')
      const source = job.steps.find(step => step.uses?.startsWith('actions/checkout@'))
      expect(source?.with?.ref).toBe('${{ needs.prepare-intelligence-contracts.outputs.revision }}')
    }
  })

  test('packages the Linux ARM64 service built for the emulated release target', () => {
    const job = jobs['build-binaries']!
    expect(job.strategy!.matrix.include.filter(row => row.target === 'linux-arm64')).toEqual([
      expect.objectContaining({ arch: 'arm64', platform: 'linux', intelligence_backend: 'rust-sqlite', smoke_test: 'emulated' }),
    ])
    const cross = job.steps.findIndex(step => step.name === 'Build Linux ARM64 intelligence service')
    const build = job.steps.findIndex(step => step.name === 'Build binary')
    expect(cross).toBeGreaterThan(-1)
    expect(cross).toBeLessThan(build)
    expect(job.steps[cross]!.if).toBe("matrix.target == 'linux-arm64'")
    expect(job.steps[cross]!.run).toContain('gcc-aarch64-linux-gnu')
    expect(job.steps[cross]!.run).toContain('rustup target add aarch64-unknown-linux-gnu')
    expect(job.steps[cross]!.run).toContain('--locked --release --target aarch64-unknown-linux-gnu -p openbuff-intelligence')
    expect(job.steps[cross]!.run).toContain('aarch64-unknown-linux-gnu/release/openbuff-intelligence')
    expect(job.steps[build]!.env?.OPENBUFF_INTELLIGENCE_BINARY).toBe('${{ steps.arm64-intelligence.outputs.binary }}')
    const smoke = job.steps.find(step => step.name === 'Smoke test Linux ARM64 binary')!.run!
    expect(smoke).toContain('unset OPENBUFF_INTELLIGENCE_BINARY')
    expect(smoke).toContain('run_check "$1" --smoke-intelligence')
    expect(smoke).toContain('grep -Fq "\\"backend\\":\\"$3\\"" /tmp/smoke.log')
  })

  test('retains observations from every release smoke mode and requires code-map evidence under QEMU', () => {
    expect(buildWorkflow).toContain('MODE=probe-only')
    expect(buildWorkflow).toContain('"${{ matrix.target }}" emulated "${{ matrix.intelligence_backend }}" | tee "$REPORT"')
    expect(buildWorkflow).toContain('win32-x64 full embedded | tee "$REPORT"')
    expect(buildWorkflow).toContain('grep -E "^code-map smoke ok \\(" /tmp/smoke.log')
    expect(buildWorkflow).toContain('timeout --kill-after=2s 30s "$@"')
    expect(buildWorkflow).toContain('name: release-smoke-${{ matrix.target }}')
    expect(buildWorkflow).toContain('name: release-smoke-win32-x64')
    expect(buildWorkflow.match(/if-no-files-found: error/g)?.length).toBeGreaterThanOrEqual(2)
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
