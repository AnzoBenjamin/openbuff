import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runTsPublicApiPilot, type TsConsumerFixture } from '../ts-api-runner'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const BASELINE_API = `export type ClientMode = 'fast' | 'strict'

export interface RunOptions {
  prompt: string
  mode?: ClientMode
}

export function runClient(options: RunOptions): Promise<string> {
  return Promise.resolve(options.prompt)
}
`

const COMPATIBLE_ADDITION_API = `export type ClientMode = 'fast' | 'strict'

export interface RunOptions {
  prompt: string
  mode?: ClientMode
}

export function runClient(options: RunOptions): Promise<string> {
  return Promise.resolve(options.prompt)
}

export function getClientVersion(): string {
  return '1.1.0'
}
`

// Narrowed type + removed optionality: breaks consumer passing mode: 'fast' or omitting timeout.
const BREAKING_NARROWED_API = `export type ClientMode = 'strict'

export interface RunOptions {
  prompt: string
  mode: ClientMode
}

export function runClient(options: RunOptions): Promise<string> {
  return Promise.resolve(options.prompt)
}
`

const BROKEN_SYNTAX_API = `export function runClient(options: {{{ broken syntax`

const CONSUMERS: readonly TsConsumerFixture[] = [
  {
    name: 'legacy-cli-consumer',
    primarySymbol: 'runClient',
    source: `import { runClient, type ClientMode } from '@openbuff/demo-pkg'

const mode: ClientMode = 'fast'
export const out: Promise<string> = runClient({ prompt: 'hello', mode })
`,
  },
  {
    name: 'minimal-consumer',
    primarySymbol: 'runClient',
    source: `import { runClient } from '@openbuff/demo-pkg'

export const out: Promise<string> = runClient({ prompt: 'minimal' })
`,
  },
]

describe('TV-07 TypeScript public API compatibility pilot (real TypeScript Compiler API)', () => {
  test('no-op comparison passes with policy-driven patch/none semver and scoped claim', () => {
    const dir = makeTempDir('tv07-noop-')
    fs.writeFileSync(path.join(dir, 'base.ts'), BASELINE_API, 'utf8')
    fs.writeFileSync(path.join(dir, 'cand.ts'), BASELINE_API, 'utf8')

    const out = runTsPublicApiPilot({
      planId: 'tv07-noop',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
      semverPolicy: { onNoApiChange: 'none' },
    })

    expect(out.result.outcome).toBe('pass')
    expect(out.result.parserComplete).toBe(true)
    expect(out.recommendedSemver).toBe('none')
    expect(out.consumerChecks.every((c) => c.passed)).toBe(true)
    expect(out.result.notice).toContain('not universal consumer compatibility')
  })

  test('compatible addition passes and follows configured project semver policy (1.x vs 0.x)', () => {
    const dir = makeTempDir('tv07-add-')
    fs.writeFileSync(path.join(dir, 'base.ts'), BASELINE_API, 'utf8')
    fs.writeFileSync(path.join(dir, 'cand.ts'), COMPATIBLE_ADDITION_API, 'utf8')

    const semver1x = runTsPublicApiPilot({
      planId: 'tv07-add-1x',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
    })
    expect(semver1x.result.outcome).toBe('pass')
    expect(semver1x.recommendedSemver).toBe('minor')
    expect(semver1x.result.payload.kind).toBe('compatibility')
    if (semver1x.result.payload.kind === 'compatibility') {
      expect(semver1x.result.payload.compatibleAdditions).toBe(1)
      expect(semver1x.result.payload.breakingChanges).toHaveLength(0)
    }

    const semver0x = runTsPublicApiPilot({
      planId: 'tv07-add-0x',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
      semverPolicy: { zeroMajorMode: true },
    })
    expect(semver0x.result.outcome).toBe('pass')
    expect(semver0x.recommendedSemver).toBe('patch')
  })

  test('narrowed type fails and reports exact broken symbol and named consumers', () => {
    const dir = makeTempDir('tv07-break-')
    fs.writeFileSync(path.join(dir, 'base.ts'), BASELINE_API, 'utf8')
    fs.writeFileSync(path.join(dir, 'cand.ts'), BREAKING_NARROWED_API, 'utf8')

    const out = runTsPublicApiPilot({
      planId: 'tv07-break',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
    })

    expect(out.result.outcome).toBe('fail')
    expect(out.recommendedSemver).toBe('major')
    expect(out.result.payload.kind).toBe('compatibility')
    if (out.result.payload.kind === 'compatibility') {
      const consumersBroken = out.result.payload.breakingChanges
        .map((b) => b.consumer)
        .filter(Boolean)
      expect(consumersBroken).toContain('legacy-cli-consumer')
      expect(consumersBroken).toContain('minimal-consumer')
      expect(
        out.result.payload.breakingChanges.some((b) => b.symbol === 'ClientMode'),
      ).toBe(true)
    }
  })

  test('failed extraction or broken baseline consumer fixture is inconclusive (never passes)', () => {
    const dir = makeTempDir('tv07-inconclusive-')
    fs.writeFileSync(path.join(dir, 'base.ts'), BASELINE_API, 'utf8')
    fs.writeFileSync(path.join(dir, 'broken.ts'), BROKEN_SYNTAX_API, 'utf8')

    const badExtraction = runTsPublicApiPilot({
      planId: 'tv07-bad-extract',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'broken.ts',
      consumers: CONSUMERS,
    })
    expect(badExtraction.result.outcome).toBe('inconclusive')
    expect(badExtraction.result.parserComplete).toBe(false)
    expect(badExtraction.recommendedSemver).toBe('unknown')

    const brokenBaselineConsumer = runTsPublicApiPilot({
      planId: 'tv07-bad-consumer',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'base.ts',
      consumers: [
        {
          name: 'invalid-baseline-consumer',
          source: `import { doesNotExist } from '@openbuff/demo-pkg'\nexport const x = doesNotExist()\n`,
        },
      ],
    })
    expect(brokenBaselineConsumer.result.outcome).toBe('inconclusive')
    expect(brokenBaselineConsumer.result.parserComplete).toBe(false)
  })

  test('emitted declaration build digests and byte/config manifest identity change on content or option drift', () => {
    const dir = makeTempDir('tv07-identity-')
    fs.writeFileSync(path.join(dir, 'base.ts'), BASELINE_API, 'utf8')
    fs.writeFileSync(path.join(dir, 'cand.ts'), COMPATIBLE_ADDITION_API, 'utf8')

    const runA = runTsPublicApiPilot({
      planId: 'tv07-id',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
      compilerOptions: { strict: true },
    })
    expect(runA.declarationDigests?.baselineSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(runA.declarationDigests?.candidateSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(runA.declarationDigests?.baselineSha256).not.toBe(
      runA.declarationDigests?.candidateSha256,
    )

    // Changing compilerOptions changes manifestHash even with identical files
    const runB = runTsPublicApiPilot({
      planId: 'tv07-id',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
      compilerOptions: { strict: true, exactOptionalPropertyTypes: true },
    })
    expect(runB.result.inputManifestHash).not.toBe(runA.result.inputManifestHash)

    // Changing file bytes in place changes manifestHash
    fs.writeFileSync(
      path.join(dir, 'cand.ts'),
      `${COMPATIBLE_ADDITION_API}\nexport const EXTRA_FLAG = true\n`,
      'utf8',
    )
    const runC = runTsPublicApiPilot({
      planId: 'tv07-id',
      projectRoot: dir,
      packageName: '@openbuff/demo-pkg',
      baselineEntryPath: 'base.ts',
      candidateEntryPath: 'cand.ts',
      consumers: CONSUMERS,
      compilerOptions: { strict: true },
    })
    expect(runC.result.inputManifestHash).not.toBe(runA.result.inputManifestHash)
  })

  test('real built @openbuff/sdk dist/index.d.ts consumer check (passes on noop, fails on removed export)', () => {
    const repoRoot = path.resolve(import.meta.dir, '../../../../../..')
    const builtSdkDts = path.join(repoRoot, 'sdk/dist/index.d.ts')
    if (!fs.existsSync(builtSdkDts)) {
      throw new Error(
        `Missing built SDK declarations at ${builtSdkDts}; run 'bun run --cwd sdk build' before TV-07 real SDK consumer verification.`,
      )
    }

    const dir = makeTempDir('tv07-real-sdk-')
    const baselineDts = path.join(dir, 'sdk-baseline.d.ts')
    const candidateDts = path.join(dir, 'sdk-candidate-broken.d.ts')
    const realContent = fs.readFileSync(builtSdkDts, 'utf8')
    fs.writeFileSync(baselineDts, realContent, 'utf8')
    // Plant a breaking removal of VERIFICATION_STORE_SCHEMA_VERSION in candidate copy
    const brokenContent = realContent.replace(
      /export\s+declare\s+const\s+VERIFICATION_STORE_SCHEMA_VERSION[^\n]*\n/,
      '',
    )
    expect(brokenContent).not.toBe(realContent)
    fs.writeFileSync(candidateDts, brokenContent, 'utf8')

    const sdkConsumers: readonly TsConsumerFixture[] = [
      {
        name: 'real-sdk-installed-consumer',
        primarySymbol: 'VERIFICATION_STORE_SCHEMA_VERSION',
        source: `import { OpenbuffClient, VERIFICATION_STORE_SCHEMA_VERSION, loadLocalAgents } from '@openbuff/sdk'

const client = new OpenbuffClient({ cwd: '.' })
export const storeVersion: number = VERIFICATION_STORE_SCHEMA_VERSION
export const runFn = client.run
export const loadFn = loadLocalAgents
`,
      },
    ]

    const noop = runTsPublicApiPilot({
      planId: 'tv07-real-sdk-noop',
      projectRoot: dir,
      packageName: '@openbuff/sdk',
      baselineEntryPath: 'sdk-baseline.d.ts',
      candidateEntryPath: 'sdk-baseline.d.ts',
      consumers: sdkConsumers,
      compilerOptions: { skipLibCheck: true, moduleResolution: 100 },
    })
    expect(noop.result.outcome).toBe('pass')
    expect(noop.baselineExports.length).toBeGreaterThan(20)
    expect(noop.consumerChecks[0]?.passed).toBe(true)

    const broken = runTsPublicApiPilot({
      planId: 'tv07-real-sdk-broken',
      projectRoot: dir,
      packageName: '@openbuff/sdk',
      baselineEntryPath: 'sdk-baseline.d.ts',
      candidateEntryPath: 'sdk-candidate-broken.d.ts',
      consumers: sdkConsumers,
      compilerOptions: { skipLibCheck: true, moduleResolution: 100 },
    })
    expect(broken.result.outcome).toBe('fail')
    expect(broken.recommendedSemver).toBe('major')
    expect(broken.consumerChecks[0]?.passed).toBe(false)
    expect(broken.result.payload.kind).toBe('compatibility')
    if (broken.result.payload.kind === 'compatibility') {
      expect(
        broken.result.payload.breakingChanges.some(
          (b) => b.consumer === 'real-sdk-installed-consumer',
        ),
      ).toBe(true)
    }
  }, 30_000)
})
