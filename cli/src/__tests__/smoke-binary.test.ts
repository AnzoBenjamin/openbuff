import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(
  new URL('../../scripts/smoke-binary.ts', import.meta.url),
)
const fixture = fileURLToPath(
  new URL('./fixtures/smoke-binary-fixture.ts', import.meta.url),
)
const probeFlags = [
  '--smoke-tree-sitter',
  '--smoke-code-map',
  '--smoke-intelligence',
  '--smoke-opentui',
]
const bootFlag = '--smoke-bootscreen'

describe('release smoke process', () => {
  let directory: string
  let binary: string

  beforeAll(async () => {
    directory = mkdtempSync(join(tmpdir(), 'openbuff-smoke-fixture-'))
    binary = join(
      directory,
      process.platform === 'win32' ? 'fixture.exe' : 'fixture',
    )
    const build = await Bun.build({
      entrypoints: [fixture],
      compile: { outfile: binary },
    })
    expect(build.success).toBe(true)
  }, 20_000)

  afterAll(() => {
    if (directory) rmSync(directory, { recursive: true, force: true })
  })

  function smoke(flag?: string, scenario?: string, probeOnly = false) {
    return Bun.spawnSync({
      cmd: [
        process.execPath,
        script,
        binary,
        '0.5',
        ...(probeOnly ? ['--probe-only'] : []),
      ],
      cwd: directory,
      env: {
        ...process.env,
        SMOKE_FIXTURE_FLAG: flag,
        SMOKE_FIXTURE_SCENARIO: scenario,
      },
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 16_000,
    })
  }

  test.each([false, true])(
    'passes clean probes (probe-only: %s)',
    (probeOnly) => {
      const result = smoke(undefined, undefined, probeOnly)
      expect({
        code: result.exitCode,
        stderr: result.stderr.toString(),
      }).toEqual({ code: 0, stderr: '' })
    },
  )

  test.each(probeFlags)(
    'rejects a success marker followed by a fatal in %s',
    (flag) => {
      const result = smoke(flag, 'fatal', true)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain('stream fatal')
    },
  )

  test.each([probeFlags[0]!, bootFlag])(
    'detects a late split fatal on one stream in %s',
    (flag) => {
      const result = smoke(flag, 'late-split-fatal', flag !== bootFlag)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain('stream-scanned')
    },
  )

  test.each([probeFlags[0]!, bootFlag])(
    'waits for fatal output after child exit in %s',
    (flag) => {
      const result = smoke(flag, 'drain-fatal', flag !== bootFlag)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString()).toContain(
        'Unhandled rejection: inherited pipe',
      )
    },
  )

  test.each([probeFlags[0]!, bootFlag])(
    'does not stitch a success marker across streams in %s',
    (flag) => {
      const result = smoke(flag, 'split-between-streams', flag !== bootFlag)
      expect(result.exitCode).not.toBe(0)
    },
  )

  test.each([probeFlags[0]!, bootFlag])(
    'rejects missing markers and nonzero exit in %s',
    (flag) => {
      const missing = smoke(flag, 'missing', flag !== bootFlag)
      expect(missing.exitCode).not.toBe(0)
      const nonzero = smoke(flag, 'nonzero', flag !== bootFlag)
      expect(nonzero.exitCode).not.toBe(0)
      expect(nonzero.stderr.toString()).toContain('exit code 7')
    },
  )

  test('stops a live TUI after observing a boot marker', () => {
    const result = smoke(bootFlag, 'hang')
    expect({ code: result.exitCode, stderr: result.stderr.toString() }).toEqual(
      { code: 0, stderr: '' },
    )
  })

  test('rejects a silent TUI at the end of the observation window', () => {
    const result = smoke(bootFlag, 'silent-hang')
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain(
      'binary never reached a known boot screen',
    )
  })

  test('rejects a probe that prints its marker but never exits', () => {
    const result = smoke(probeFlags[0], 'hang', true)
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr.toString()).toContain('timed out')
  }, 18_000)
})
