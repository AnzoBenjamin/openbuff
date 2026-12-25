import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { actualHost, metadataOnlyBench, parseArgs, runTestFiles } from '../lib/verification-runner'

const root = path.resolve(import.meta.dir, '../..')
const good = '\n 2 pass\n 0 fail\nRan 2 tests across 1 file. [12.00ms]\n'
const child = (stderr = good, extra = {}) => ({ stdout: '', stderr, status: 0, signal: null, ...extra })
const fake = (result = child()) => ({ isFile: () => true, spawn: () => result })
const invoke = (lane: string, args: string[]) => spawnSync(process.execPath,
  ['--no-env-file', '--no-install', path.join(root, `scripts/verify-${lane}.ts`), ...args],
  { cwd: root, encoding: 'utf8' })

describe('verification lane evidence (injected children; no ambient native tools)', () => {
  test('requires and captures successful stderr summary; uses current executable and exact files', () => {
    const result = runTestFiles(root, ['owned.test.ts'], { isFile: () => true, spawn: (exe, args, options) => {
      expect(exe).toBe(process.execPath)
      expect(args).toEqual(['--no-env-file', '--no-install', 'test', '--isolate', path.join(root, 'owned.test.ts')])
      expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe'])
      return child()
    } })
    expect(result.passed).toBe(true)
    expect(result.output).toContain(good)
    expect(result.runs[0]?.executed).toBe(2)
  })
  for (const [name, output] of [
    ['stderr skip', good.replace(' 0 fail', ' 1 skip\n 0 fail').replace('Ran 2', 'Ran 3')],
    ['stderr todo', good.replace(' 0 fail', ' 1 todo\n 0 fail').replace('Ran 2', 'Ran 3')],
    ['failure', good.replace('0 fail', '1 fail')],
    ['empty suite', '0 pass\n0 fail\nRan 0 tests across 1 file.'],
    ['no summary', 'all good'],
    ['missing completion', '2 pass\n0 fail'],
    ['inconsistent summary', good.replace('Ran 2', 'Ran 3')],
  ]) {
    test(`rejects ${name}`, () => expect(runTestFiles(root, ['a.test.ts'], fake(child(output))).passed).toBe(false))
  }
  test('exit, signal, launch and capture errors fail closed despite a pass summary', () => {
    for (const extra of [{ status: 1 }, { signal: 'SIGTERM' }, { status: null }, { error: new Error('ENOBUFS') }]) {
      expect(runTestFiles(root, ['a.test.ts'], fake(child(good, extra))).passed).toBe(false)
    }
    expect(runTestFiles(root, ['a.test.ts'], { isFile: () => true, spawn: () => { throw new Error('launch failed') } }).passed).toBe(false)
  })
  test('preflights ALL files and refuses empty selection before spawning', () => {
    let calls = 0
    const deps = { isFile: (file: string) => !file.endsWith('missing.test.ts'), spawn: () => { calls++; return child() } }
    expect(runTestFiles(root, [], deps).passed).toBe(false)
    const result = runTestFiles(root, ['a.test.ts', 'missing.test.ts'], deps)
    expect(result.errors.join()).toContain('missing.test.ts')
    expect(result.passed).toBe(false)
    expect(calls).toBe(0)
  })
  test('real owned Bun fixtures validate summary parsing without native toolchains', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-fixtures-'))
    try {
      const fixtures = [
        ['pass.test.ts', "import { test, expect } from 'bun:test'; test('owned pass', () => expect(1).toBe(1))", true],
        ['skip.test.ts', "import { test } from 'bun:test'; test.skip('owned skip', () => {})", false],
        ['empty.test.ts', 'export {}', false],
        ['fail.test.ts', "import { test, expect } from 'bun:test'; test('owned failure', () => expect(1).toBe(2))", false],
      ] as const
      for (const [file, source, expected] of fixtures) {
        fs.writeFileSync(path.join(dir, file), source)
        const result = runTestFiles(dir, [file])
        expect(result.passed).toBe(expected)
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
  test('a passing selected file cannot hide an empty second file', () => {
    let calls = 0
    expect(runTestFiles(root, ['a.test.ts', 'b.test.ts'], { isFile: () => true,
      spawn: () => child(calls++ === 0 ? good : '0 pass\n0 fail\nRan 0 tests across 1 file.') }).passed).toBe(false)
  })
  test('passes a bounded test-name pattern to the Bun child and records it', () => {
    const result = runTestFiles(root, [{ file: 'owned.test.ts', testNamePattern: 'structured handoff|Cargo origin' }], {
      isFile: () => true,
      spawn: (exe, args) => {
        expect(exe).toBe(process.execPath)
        expect(args).toEqual([
          '--no-env-file', '--no-install', 'test', '--isolate',
          path.join(root, 'owned.test.ts'), '--test-name-pattern', 'structured handoff|Cargo origin',
        ])
        return child()
      },
    })
    expect(result.passed).toBe(true)
    expect(result.runs[0]).toMatchObject({ file: 'owned.test.ts', testNamePattern: 'structured handoff|Cargo origin', executed: 2 })
  })
  test('rejects empty, control-character and oversized test-name patterns before spawning', () => {
    let calls = 0
    const spawn = () => { calls++; return child() }
    for (const testNamePattern of ['', ' \t ', 'bad\npattern', 'x'.repeat(513)]) {
      const result = runTestFiles(root, [{ file: 'owned.test.ts', testNamePattern }], { isFile: () => true, spawn })
      expect(result.passed).toBe(false)
      expect(result.errors.join('\n')).toContain('test-name pattern')
    }
    expect(calls).toBe(0)
  })
})

describe('strict arguments and metadata-only CLI', () => {
  test('rejects unknown, missing, duplicate args and false host claims', () => {
    for (const args of [['--wat'], ['positional'], ['--profile'], ['--receipt-out', '--json'], ['--host', 'other-host'], ['--json', '--json']]) {
      expect(() => parseArgs(args, 'linux-x64')).toThrow()
    }
    expect(parseArgs(['--host', 'linux-x64'], 'linux-x64').host).toBe('linux-x64')
    expect(parseArgs(['--json', '--receipt-out', 'out.json', '--profile', 'p']).profile).toBe('p')
  })
  test('metadata lint never passes a benchmark, even with no violations', () => {
    expect(metadataOnlyBench([])).toMatchObject({ passed: false, status: 'unavailable', metadataLintPassed: true, benchmarkExecuted: false, pairedTrials: 0 })
    expect(metadataOnlyBench(['missing field']).metadataLintPassed).toBe(false)
  })
  for (const lane of ['conformance', 'integration', 'bench']) {
    test(`${lane}: help has no receipt effects and rejects bad args / hosts / profiles`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-help-'))
      try {
        const out = path.join(dir, 'must-not-exist.json')
        const help = invoke(lane, ['--help', '--receipt-out', out])
        expect(help.status).toBe(0)
        expect(help.stdout).toContain('Usage:')
        expect(fs.existsSync(out)).toBe(false)
        expect(invoke(lane, ['--unknown']).status).toBe(2)
        expect(invoke(lane, ['--host', `not-${actualHost()}`]).status).toBe(2)
        expect(invoke(lane, ['--profile', 'unsupported']).status).toBe(2)
      } finally { fs.rmSync(dir, { recursive: true, force: true }) }
    })
  }
  test('qualified Cargo lane without native opt-in is incomplete, never green', () => {
    const env = { ...process.env }
    delete env.OPENBUFF_TEST_QUALIFIED_NATIVE
    const result = spawnSync(process.execPath,
      ['--no-env-file', '--no-install', path.join(root, 'scripts/verify-integration.ts'), '--profile', 'qualified-cargo-compiler', '--json'],
      { cwd: root, encoding: 'utf8', env })
    expect(result.status).toBe(1)
    const body = JSON.parse(result.stdout)
    expect(body.passed).toBe(false)
    expect(body.runs).toHaveLength(2)
    expect(body.runs.every((run: { passed: boolean; executed: number }) => !run.passed && run.executed === 0)).toBe(true)
    expect(body.evidenceScope).toContain('no release receipt')
  })
  test('bench JSON and receipt honestly report unavailable with nonzero exit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-bench-'))
    try {
      const out = path.join(dir, 'result.json')
      const result = invoke('bench', ['--json', '--receipt-out', out])
      expect(result.status).toBe(1)
      const body = JSON.parse(result.stdout)
      expect(body).toMatchObject({ mode: 'metadata-lint-only', passed: false, status: 'unavailable', benchmarkExecuted: false, host: actualHost() })
      expect(body.evidenceScope).toContain('no benchmark execution')
      expect(JSON.parse(fs.readFileSync(out, 'utf8'))).toEqual(body)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})
