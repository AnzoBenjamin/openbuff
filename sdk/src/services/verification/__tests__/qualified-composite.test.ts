import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  createQualifiedRealHost,
  qualifiedFixtureBinaries,
} from './fixtures/qualified-real-host'
import { createCompositeToolRunner } from '../composite-tool-runner'

const enabled =
  process.platform === 'linux' &&
  process.arch === 'x64' &&
  process.env.OPENBUFF_TEST_QUALIFIED_NATIVE === '1'
const fixtureRoot = path.join(import.meta.dir, 'fixtures')
const digest = (file: string) =>
  createHash('sha256').update(fs.readFileSync(file)).digest('hex')

async function fixture(wasm = false) {
  const scratchDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'tv02-qualified-composite-')),
  )
  const engine = qualifiedFixtureBinaries.wasmtime
  const host = await createQualifiedRealHost({
    artifact: qualifiedFixtureBinaries.native,
    bwrap: '/usr/bin/bwrap',
    projectRoot: fixtureRoot,
    runtimePaths: [
      fs.realpathSync(process.execPath),
      ...(wasm ? [engine] : []),
    ],
    ...(wasm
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
  const runner = createCompositeToolRunner(host.host.context, {
    qualifiedHost: host.host,
    scratchDir,
    supportedProfiles: wasm ? ['wasm-sandbox'] : ['native-sandbox'],
  })
  return { host, runner, scratchDir }
}

async function cleanup(
  root: string,
  host: Awaited<ReturnType<typeof createQualifiedRealHost>>,
) {
  await host.dispose()
  expect(host.retainedScopes()).toBe(0)
  fs.rmSync(root, { recursive: true, force: true })
}

describe('TV-02 composite execution authority', () => {
  test.skipIf(!enabled)(
    'routes native tools through the qualified runner and rejects the ordinary native fallback',
    async () => {
      const { host, runner, scratchDir } = await fixture()
      try {
        const result = await runner({
          executable: fs.realpathSync(process.execPath),
          argv: ['--no-env-file', 'qualified-target.mjs', 'success'],
          cwd: fixtureRoot,
          inputRoot: fixtureRoot,
          includeFiles: ['qualified-target.mjs'],
          label: 'qualified-native-composite',
          timeoutMs: 8_000,
          maxOutputBytes: 4096,
          requiredProfile: 'native-sandbox',
        })
        expect(result).toMatchObject({
          exitCode: 0,
          stdout: 'qualified-ok\n',
          stderr: '',
        })
        expect(result.executableSha256).toMatch(/^[a-f0-9]{64}$/)
        const ordinaryRunner = createCompositeToolRunner(host.host.context)
        await expect(
          ordinaryRunner({
            executable: fs.realpathSync(process.execPath),
            argv: ['-e', 'process.exit(0)'],
            cwd: fixtureRoot,
            label: 'forbidden-native-fallback',
            timeoutMs: 1000,
            maxOutputBytes: 4096,
          }),
        ).rejects.toThrow(/cannot dispatch a required native-exec profile/)
        expect(host.retainedScopes()).toBe(0)
      } finally {
        await cleanup(scratchDir, host)
      }
    },
    30_000,
  )

  test.skipIf(!enabled)(
    'uses the registered Wasm engine even if a call supplies a lookalike executable',
    async () => {
      const { host, runner, scratchDir } = await fixture(true)
      try {
        const moduleFile = 'modules/arithmetic.wasm'
        const result = await runner({
          // This is not an authority-bearing engine path for a Wasm profile.
          executable: path.join(fixtureRoot, 'not-an-engine.mjs'),
          argv: ['not-an-engine-argument'],
          cwd: path.join(fixtureRoot, 'wasm'),
          inputRoot: path.join(fixtureRoot, 'wasm'),
          includeFiles: [moduleFile],
          label: 'qualified-wasm-composite',
          timeoutMs: 20_000,
          maxOutputBytes: 4096,
          requiredProfile: 'wasm-sandbox',
          wasm: {
            moduleFile,
            moduleSha256: digest(path.join(fixtureRoot, 'wasm', moduleFile)),
            fuel: 100_000,
            maxMemoryBytes: 2 * 1024 * 1024,
          },
        })
        expect(result).toMatchObject({ exitCode: 0, stderr: '' })
        expect(JSON.parse(result.stdout)).toEqual({
          interfaceVersion: 'openbuff.wasm.core.v1',
          status: 'success',
          returnValue: 136,
        })
        expect(host.retainedScopes()).toBe(0)
      } finally {
        await cleanup(scratchDir, host)
      }
    },
    30_000,
  )
})
