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

  test('packed SDK declaration surface smoke check validates real consumer usage', () => {
    // Representative declaration surface mirroring sdk/scripts/verify-installed.ts exports
    const dir = makeTempDir('tv07-sdk-surface-')
    const sdkDts = `export declare class CodebuffClient {
  constructor(options: { apiKey?: string; cwd?: string })
  run(options: { agent: string; prompt: string }): Promise<{ output: unknown }>
}
export declare const MAX_AGENT_STEPS_DEFAULT: number
export declare function loadLocalAgents(options: { agentsPath?: string }): Promise<Record<string, unknown>>
`
    fs.writeFileSync(path.join(dir, 'sdk-base.d.ts'), sdkDts, 'utf8')
    fs.writeFileSync(path.join(dir, 'sdk-cand.d.ts'), sdkDts, 'utf8')

    const out = runTsPublicApiPilot({
      planId: 'tv07-sdk-packed-surface',
      projectRoot: dir,
      packageName: '@openbuff/sdk',
      baselineEntryPath: 'sdk-base.d.ts',
      candidateEntryPath: 'sdk-cand.d.ts',
      consumers: [
        {
          name: 'sdk-installed-smoke-consumer',
          source: `import { CodebuffClient, MAX_AGENT_STEPS_DEFAULT, loadLocalAgents } from '@openbuff/sdk'

const client = new CodebuffClient({ cwd: '.' })
export const steps: number = MAX_AGENT_STEPS_DEFAULT
export const runPromise = client.run({ agent: 'base2', prompt: 'hi' })
export const agentsPromise = loadLocalAgents({})
`,
        },
      ],
    })

    expect(out.result.outcome).toBe('pass')
    expect(out.baselineExports.map((e) => e.symbol)).toEqual([
      'CodebuffClient',
      'loadLocalAgents',
      'MAX_AGENT_STEPS_DEFAULT',
    ])
    expect(out.consumerChecks[0]?.passed).toBe(true)
  })
})
