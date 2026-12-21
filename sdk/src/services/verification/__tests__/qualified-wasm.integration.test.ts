import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'
import { executeQualifiedWasmVerification } from '../qualified-wasm'

import type { QualifiedWasmExecutionRequest } from '../qualified-types'

const enabled =
  process.platform === 'linux' &&
  process.arch === 'x64' &&
  process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
const fixtureRoot = path.join(import.meta.dir, 'fixtures', 'wasm')
const engine = qualifiedFixtureBinaries.wasmtime
const digest = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex')

async function fixture(withEngine = true) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'tv02-qualified-wasm-')),
  )
  const scratchDir = path.join(root, 'attempts')
  fs.mkdirSync(scratchDir, { mode: 0o700 })
  const host = await createQualifiedRealHost({
    artifact: qualifiedFixtureBinaries.native,
    bwrap: '/usr/bin/bwrap',
    projectRoot: fixtureRoot,
    ...(withEngine
      ? {
          wasmEngine: {
            executable: engine,
            sha256: digest(engine),
            implementation: 'wasmtime',
            version: '40.0.0',
            interfaceVersion: 'openbuff.wasm.core.v1',
          } as const,
        }
      : {}),
  })
  const run = (
    moduleFile: string,
    options: Partial<QualifiedWasmExecutionRequest['wasm']> = {},
    hostOverride?: QualifiedWasmExecutionRequest['host'],
  ) =>
    executeQualifiedWasmVerification({
      cwd: fixtureRoot,
      inputRoot: fixtureRoot,
      scratchDir,
      includeFiles: [
        moduleFile,
        ...(options.inputFile ? [options.inputFile] : []),
      ],
      host: hostOverride ?? host.host,
      effectClass: 'isolated-local',
      requiredProfile: 'wasm-sandbox',
      supportedProfiles: ['wasm-sandbox'],
      timeoutMs: 120_000,
      maxOutputBytes: 4096,
      ambientEnvironment: {
        OPENAI_API_KEY: 'never-inherit',
        HOME: '/never/inherited',
      },
      wasm: {
        moduleFile,
        moduleSha256: digest(path.join(fixtureRoot, moduleFile)),
        fuel: 100_000,
        maxMemoryBytes: 2 * 1024 * 1024,
        ...options,
      },
    })
  const dispose = async () => {
    expect(host.retainedScopes()).toBe(0)
    await host.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
  return { host, run, dispose }
}

// Actual guest semantics from the checked-in Rust source, not remembered output.
const arithmetic = fs.readFileSync(
  path.join(fixtureRoot, 'guests/arithmetic.rs'),
  'utf8',
)
const expectedArithmetic = /1\.\.=16/.test(arithmetic) ? '136' : null
if (!expectedArithmetic)
  throw new Error('Arithmetic fixture no longer sums one through sixteen')

describe('TV-02 registered Wasmtime execution', () => {
  test.skipIf(!enabled)(
    'runs arithmetic and byte-input guests deterministically in the native isolation',
    async () => {
      const { host, run, dispose } = await fixture()
      try {
        const first = await run('modules/arithmetic.wasm')
        const repeated = await run('modules/arithmetic.wasm')
        expect(first, JSON.stringify(first)).toMatchObject({
          status: 'completed',
          exitCode: 0,
          profile: 'wasm-sandbox',
          eligibleForPropertyAnalysis: true,
          cleanupConfirmed: true,
          guest: { status: 'returned', returnValue: expectedArithmetic },
        })
        if (first.status === 'refused' || repeated.status === 'refused') {
          throw new Error(
            `Arithmetic guest did not execute: ${JSON.stringify({ first, repeated })}`,
          )
        }
        expect(first.identity.wasm?.engine).toMatchObject({
          executable: engine,
          version: '40.0.0',
        })
        expect(first.identity.postRunInputDigest).toBe(
          first.identity.inputDigest,
        )
        expect(first.output.stdout.text).toBe(repeated.output.stdout.text)
        expect(first.output.stdout.sha256).toBe(repeated.output.stdout.sha256)
        expect(first.enforcedCapabilities).toEqual(
          expect.arrayContaining([
            'exact-env',
            'filesystem-isolation',
            'network-isolation',
            'deadline-termination',
            'bounded-output',
            'deterministic-fuel',
            'memory-limit',
            'capability-only-imports',
          ]),
        )
        const input = await run('modules/input_sum.wasm', {
          inputFile: 'input.bin',
          inputSha256: digest(path.join(fixtureRoot, 'input.bin')),
        })
        const expected = [
          ...fs.readFileSync(path.join(fixtureRoot, 'input.bin')),
        ].reduce((sum, byte) => sum + byte, 0)
        expect(input.status).toBe('completed')
        if (input.status === 'refused') throw new Error('Input guest refused')
        expect(input.guest).toMatchObject({
          status: 'returned',
          returnValue: String(expected),
        })
        expect(host.retainedScopes()).toBe(0)
      } finally {
        await dispose()
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'preserves fuel, traps, memory limits, and interface rejections as typed guest outcomes',
    async () => {
      const { run, dispose } = await fixture()
      try {
        const trap = await run('modules/trap.wasm')
        expect(trap).toMatchObject({
          status: 'completed',
          exitCode: 3,
          guest: { status: 'guest-trap', errorCode: 'GuestTrap' },
          eligibleForPropertyAnalysis: true,
        })
        const fuel = await run('modules/infinite_loop.wasm', { fuel: 1_000 })
        expect(fuel).toMatchObject({
          status: 'completed',
          exitCode: 4,
          guest: { status: 'out-of-fuel', errorCode: 'OutOfFuel' },
          eligibleForPropertyAnalysis: true,
        })
        const growth = await run('modules/memory_growth.wasm', {
          maxMemoryBytes: 16 * 65_536,
        })
        if (growth.status === 'refused')
          throw new Error('Memory-growth guest refused')
        expect(growth.guest).toMatchObject({
          status: 'returned',
          returnValue: '-1',
        })
        const oob = await run('modules/memory_oob.wasm', {
          maxMemoryBytes: 16 * 65_536,
        })
        if (oob.status === 'refused')
          throw new Error('Out-of-bounds guest refused')
        expect(oob.guest).toMatchObject({
          status: 'resource-limit',
          errorCode: 'ResourceLimit',
        })
        const forbidden = await run('modules/forbidden_wasi.wasm')
        expect(forbidden).toMatchObject({
          exitCode: 6,
          guest: {
            status: 'unsupported-interface',
            errorCode: 'UnsupportedInterface',
          },
          eligibleForPropertyAnalysis: false,
        })
        const missing = await run('modules/missing_run.wasm')
        if (missing.status === 'refused')
          throw new Error(
            'Missing-run guest was refused before interface analysis',
          )
        expect(missing.guest).toMatchObject({
          status: 'unsupported-interface',
          errorCode: 'UnsupportedInterface',
        })
      } finally {
        await dispose()
      }
    },
    60_000,
  )

  test.skipIf(!enabled)(
    'refuses wrong hashes, unregistered engines, weak budgets, and lookalike host objects without evidence credit',
    async () => {
      const { host, run, dispose } = await fixture()
      const nativeHost = await fixture(false)
      try {
        const mismatch = await run('modules/arithmetic.wasm', {
          moduleSha256: '0'.repeat(64),
        })
        expect(mismatch.status).toBe('refused')
        expect(mismatch.cleanupConfirmed).toBe(true)
        const counterfeit = await run(
          'modules/arithmetic.wasm',
          {},
          { ...host.host },
        )
        expect(counterfeit.status).toBe('refused')
        if (counterfeit.status !== 'refused')
          throw new Error('Counterfeit host was not refused')
        expect(
          'eligibleForPropertyAnalysis' in counterfeit
            ? counterfeit.eligibleForPropertyAnalysis
            : undefined,
        ).toBeUndefined()
        for (const wasm of [
          { fuel: 0 },
          { fuel: 1_000_000_001 },
          { maxMemoryBytes: 0 },
          { maxMemoryBytes: 64 * 1024 * 1024 + 1 },
        ]) {
          const blocked = await run('modules/arithmetic.wasm', wasm)
          expect(blocked.status).toBe('refused')
        }
        const refused = await run(
          'modules/arithmetic.wasm',
          {},
          nativeHost.host.host,
        )
        expect(refused.status).toBe('refused')
        const badEngine = await createQualifiedRealHost({
          artifact: qualifiedFixtureBinaries.native,
          bwrap: '/usr/bin/bwrap',
          projectRoot: fixtureRoot,
          wasmEngine: {
            executable: engine,
            sha256: '0'.repeat(64),
            implementation: 'wasmtime',
            version: '40.0.0',
            interfaceVersion: 'openbuff.wasm.core.v1',
          },
        }).then(
          () => null,
          (error) => error,
        )
        expect(badEngine).toBeInstanceOf(Error)
      } finally {
        await dispose()
        await nativeHost.dispose()
      }
    },
    60_000,
  )
})
