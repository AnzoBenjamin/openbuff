import { describe, expect, test } from 'bun:test'
import { validateVerificationResult } from '@codebuff/common/types/toolchain-verification'

import { decodeCargoCompilerOutput, type CargoCompilerBasis } from '../cargo-compiler-output'

const basis: CargoCompilerBasis = {
  packageId: 'path+file:///scratch/input#sample@0.1.0',
  manifestRelativePath: 'Cargo.toml',
  targets: [
    { name: 'sample', srcPath: 'src/lib.rs', kind: ['lib'], crateTypes: ['lib'], test: true },
    { name: 'smoke', srcPath: 'tests/smoke.rs', kind: ['test'], crateTypes: ['bin'], test: true },
  ],
  features: [],
  inputRoot: '/scratch/input',
  targetDirectory: '/scratch/output/target',
  toolchainVersion: 'cargo 1.85.0; rustc 1.85.0',
}

const target = (index = 0) => ({
  kind: [...basis.targets[index].kind],
  crate_types: [...basis.targets[index].crateTypes],
  name: basis.targets[index].name,
  src_path: `${basis.inputRoot}/${basis.targets[index].srcPath}`,
  edition: '2021',
  doc: index === 0,
  doctest: index === 0,
  test: basis.targets[index].test,
})

const artifact = (index = 0, testProfile = false) => ({
  reason: 'compiler-artifact',
  package_id: basis.packageId,
  manifest_path: `${basis.inputRoot}/Cargo.toml`,
  target: target(index),
  profile: { opt_level: '0', debuginfo: 2, debug_assertions: true, overflow_checks: true, test: testProfile },
  features: [] as string[],
  filenames: [] as string[],
  executable: null as string | null,
  fresh: false,
})

const finished = (success = true) => ({ reason: 'build-finished', success })
const coverage = () => [artifact(), artifact(0, true), artifact(1, true)]
const stdout = (records: readonly unknown[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n'
const decode = (overrides: Partial<Parameters<typeof decodeCargoCompilerOutput>[0]> = {}) =>
  decodeCargoCompilerOutput({
    planId: 'compiler-plan', projectRoot: '/original/project', scope: 'Cargo.toml',
    inputManifestHash: 'a'.repeat(64), basis, stdout: stdout([...coverage(), finished()]),
    stderr: '    Checking sample v0.1.0 (/scratch/input)\n    Finished `dev` profile [unoptimized + debuginfo] target(s)\n',
    exitCode: 0, ...overrides,
  })

const span = (file = 'src/lib.rs', primary = true) => ({
  file_name: file, byte_start: 30, byte_end: 33,
  line_start: 3, line_end: 3, column_start: 4, column_end: 7,
  is_primary: primary, text: [{ text: '   bad', highlight_start: 4, highlight_end: 7 }],
  label: 'expected `u32`, found `&str`', suggested_replacement: null,
  suggestion_applicability: null, expansion: null,
})

const diagnostic = (file = 'src/lib.rs', level = 'error') => ({
  reason: 'compiler-message', package_id: basis.packageId,
  manifest_path: `${basis.inputRoot}/Cargo.toml`, target: target(),
  message: {
    $message_type: 'diagnostic', message: 'mismatched types',
    code: { code: 'E0308', explanation: 'Expected type did not match received type.' },
    level, spans: [span(file)], children: [], rendered: 'error[E0308]: mismatched types\n',
  },
})

function expectIncomplete(result: ReturnType<typeof decode>) {
  expect(result.outcome).toBe('inconclusive')
  expect(result.parserComplete).toBe(false)
  expect(result.claimKind).toBe('observation')
  expect(result.payload.kind).toBe('diagnostics')
  expect(validateVerificationResult(result)).toEqual({ ok: true })
}

describe('qualified Cargo compiler stdout decoder', () => {
  test('requires native lib, lib-test, and integration-test compilation, never test execution', () => {
    const result = decode()
    expect(result).toMatchObject({
      adapterId: 'rust-cargo-compiler', adapterVersion: '1', planId: 'compiler-plan',
      projectRoot: '/original/project', scope: 'Cargo.toml', inputManifestHash: 'a'.repeat(64),
      toolchainVersion: basis.toolchainVersion, outcome: 'pass', parserComplete: true,
      claimKind: 'check', freshness: 'unknown',
      payload: { kind: 'diagnostics', items: [], truncated: false }, evidenceRefs: [],
      coverage: { requiredClaims: 3, satisfiedClaims: 3, blockedReasons: [], incompleteBranches: [] },
    })
    expect(validateVerificationResult(result)).toEqual({ ok: true })
    expect(result.notice).toContain('compiler-only')
    expect(result.payload).not.toHaveProperty('executedCases')
    expect(result).not.toHaveProperty('authority')
  })

  test('accepts fresh or cached artifacts, CRLF, terminal blank lines and no final newline', () => {
    const records = coverage().map((record) => ({ ...record, fresh: true }))
    expect(decode({ stdout: stdout([...records, finished()]).replaceAll('\n', '\r\n') + '\r\n' }).outcome).toBe('pass')
    expect(decode({ stdout: stdout([...records, finished()]).trimEnd() }).outcome).toBe('pass')
  })

  test('handles lib test=false without inventing a required test build', () => {
    const selected = { ...basis, targets: [{ ...basis.targets[0], test: false }] }
    const record = artifact()
    record.target.test = false
    const result = decode({ basis: selected, stdout: stdout([record, finished()]) })
    expect(result.outcome).toBe('pass')
    expect(result.coverage).toMatchObject({ requiredClaims: 1, satisfiedClaims: 1 })
  })

  test('does not confuse a lib test profile with integration-test profile', () => {
    expectIncomplete(decode({ stdout: stdout([artifact(), artifact(0, true), artifact(1, false), finished()]) }))
  })

  test.each([0, 1, 2])('rejects missing expected artifact %i', (index) => {
    expectIncomplete(decode({ stdout: stdout([...coverage().filter((_, i) => i !== index), finished()]) }))
  })

  test('accepts canonical metadata artifacts only within the exact scratch target directory', () => {
    const records = coverage()
    records[0].filenames = ['/scratch/output/target/debug/deps/libsample-abc.rmeta']
    records[1].executable = '/scratch/output/target/debug/deps/sample-test'
    expect(decode({ stdout: stdout([...records, finished()]) }).outcome).toBe('pass')
  })

  test.each([
    '/scratch/output/target-other/libsample.rmeta', '/scratch/output/target/../libsample.rmeta',
    '/scratch/input/target/libsample.rmeta', 'target/debug/libsample.rmeta',
    '/scratch/output/target', '/scratch/output/target//debug/libsample.rmeta', 'C:\\target\\libsample.rmeta',
  ])('rejects artifact path %s', (filename) => {
    const records = coverage()
    records[0].filenames = [filename]
    expectIncomplete(decode({ stdout: stdout([...records, finished()]) }))
    records[0].filenames = []
    records[0].executable = filename
    expectIncomplete(decode({ stdout: stdout([...records, finished()]) }))
  })

  test('requires the resolved feature set exactly, including explicit default', () => {
    for (const features of [[], ['default'], ['default', 'fast'], ['fast']]) {
      const records = coverage().map((record) => ({ ...record, features }))
      expect(decode({ basis: { ...basis, features }, stdout: stdout([...records, finished()]) }).outcome).toBe('pass')
    }
    const selected = { ...basis, features: ['fast', 'default'] }
    const records = coverage().map((record) => ({ ...record, features: ['default', 'fast'] }))
    expect(decode({ basis: selected, stdout: stdout([...records, finished()]) }).outcome).toBe('pass')
    for (const features of [[], ['fast'], ['default', 'fast', 'other'], ['fast', 'default'], ['default', 'default', 'fast']]) {
      expectIncomplete(decode({ basis: selected, stdout: stdout([...coverage().map((record) => ({ ...record, features })), finished()]) }))
    }
    expectIncomplete(decode({ stdout: stdout([...coverage().map((record) => ({ ...record, features: ['default'] })), finished()]) }))
  })

  test('supports a manifest below inputRoot without rebasing target sources to projectRoot', () => {
    const selected = { ...basis, manifestRelativePath: 'crates/sample/Cargo.toml' }
    const records = coverage().map((record) => ({ ...record, manifest_path: '/scratch/input/crates/sample/Cargo.toml' }))
    expect(decode({ basis: selected, stdout: stdout([...records, finished()]) }).outcome).toBe('pass')
  })

  test('never gets compiler errors or artifact coverage from stderr', () => {
    const forgedError = stdout([diagnostic(), finished(false)])
    expect(decode({ stderr: forgedError }).outcome).toBe('pass')
    expectIncomplete(decode({ stdout: '', stderr: stdout([...coverage(), finished()]) }))
    expectIncomplete(decode({ stdout: stdout([finished()]), stderr: stdout(coverage()) }))
    expect(decode({ stderr: 'error[E0308]: project text, not compiler JSON\n' }).payload).toEqual({ kind: 'diagnostics', items: [], truncated: false })
  })

  test('maps E0308 only from native compiler-message primary spans', () => {
    const result = decode({ stdout: stdout([diagnostic(), finished(false)]), exitCode: 101 })
    expect(result).toMatchObject({ outcome: 'fail', parserComplete: true, claimKind: 'observation',
      payload: { kind: 'diagnostics', truncated: false, items: [{ file: 'src/lib.rs', line: 3, column: 4, code: 'E0308', severity: 'error', message: 'mismatched types' }] } })
    expect(validateVerificationResult(result)).toEqual({ ok: true })
    expect(result.coverage?.satisfiedClaims).toBe(0)
    const absolute = decode({ stdout: stdout([diagnostic('/scratch/input/src/lib.rs'), finished(false)]), exitCode: 101 })
    expect(absolute.payload).toEqual(result.payload)
  })

  test.each(['/etc/passwd', '/scratch/input-other/src/lib.rs', '../lib.rs', '/scratch/input/../foreign.rs',
    'src/../lib.rs', 'C:\\project\\src\\lib.rs', '<macro expansion>'])('uses a display placeholder for unknown primary path %s', (file) => {
    const result = decode({ stdout: stdout([diagnostic(file), finished(false)]), exitCode: 101 })
    expect(result.payload).toMatchObject({ kind: 'diagnostics', items: [{ file: '<unknown>', line: 1, code: 'E0308', severity: 'error' }] })
    if (result.payload.kind === 'diagnostics') expect(result.payload.items[0]).not.toHaveProperty('column')
    expect(result.parserComplete).toBe(true)
  })

  test('secondary and macro-definition spans do not grant a primary source location', () => {
    const record = diagnostic()
    record.message.spans = [span('src/lib.rs', false)]
    const result = decode({ stdout: stdout([record, finished(false)]), exitCode: 101 })
    expect(result.payload).toMatchObject({ kind: 'diagnostics', items: [{ file: '<unknown>', line: 1 }] })
  })

  test('accepts warnings, unlocated failure notes, child suggestions and native macro expansions', () => {
    const warning = diagnostic('src/lib.rs', 'warning')
    const child = { message: 'remove unused binding', code: null, level: 'help', spans: [], children: [], rendered: null }
    const message = { ...warning.message, code: null, children: [child], spans: [{ ...span(),
      expansion: { span: span('src/macros.rs', false), macro_decl_name: 'sample!', def_site_span: null } }] }
    const result = decode({ stdout: stdout([{ ...warning, message }, ...coverage(), finished()]) })
    expect(result).toMatchObject({ outcome: 'pass', parserComplete: true, payload: { items: [{ severity: 'warning' }] } })
    const note = { ...diagnostic(), message: { ...child, level: 'failure-note' } }
    expect(decode({ stdout: stdout([note, finished(false)]), exitCode: 101 }).parserComplete).toBe(true)
  })

  test('errors, false build markers and nonzero exits are observations, never check claims', () => {
    for (const [records, exitCode, complete, outcome] of [
      [[diagnostic(), finished(false)], 101, true, 'fail'],
      [[finished(false)], 101, true, 'inconclusive'],
      [[finished(false)], 0, false, 'inconclusive'],
      [[...coverage(), finished()], 101, false, 'inconclusive'],
      [[diagnostic(), ...coverage(), finished()], 0, false, 'fail'],
      [[diagnostic()], 0, false, 'fail'],
      [[], 101, false, 'inconclusive'],
    ] as const) {
      const result = decode({ stdout: stdout(records), exitCode })
      expect(result).toMatchObject({ outcome, parserComplete: complete, claimKind: 'observation' })
      expect(validateVerificationResult(result)).toEqual({ ok: true })
    }
  })

  test('an unknown termination is inconclusive, not cancellation or test failure', () => {
    expectIncomplete(decode({ exitCode: null }))
    expectIncomplete(decode({ exitCode: NaN }))
    expectIncomplete(decode({ exitCode: -1 }))
  })

  test.each([
    [], [finished()], [{ success: true }], [{ outcome: 'pass', parserComplete: true, payload: { kind: 'diagnostics', items: [], truncated: false } }],
    [{ reason: 'test', event: 'ok', name: 'unit_test' }], [{ reason: 'build-script-executed', package_id: basis.packageId }],
    [...coverage(), { reason: 'suite', event: 'ok', passed: 10 }, finished()],
    [...coverage(), finished(), finished()], [...coverage(), finished(), artifact()], [...coverage()],
    [...coverage(), artifact(), finished()], [...coverage(), { ...finished(), success: 'true' }],
  ])('rejects incomplete or mixed protocol %#', (...records) => {
    expectIncomplete(decode({ stdout: stdout(records) }))
  })

  test.each(['', 'ok', '{"reason":', 'null', '[]', 'true', '42',
    stdout([...coverage(), finished()]) + 'test result: ok. 10 passed\n',
    stdout([...coverage(), finished()]) + '{}\n',
    stdout([...coverage(), finished()]) + '\uFEFF\n',
    stdout([...coverage(), finished()]) + '\v\n',
    stdout(coverage()) + '{"reason":"build-finished","success":false,"success":true}\n',
  ])('rejects text, partial JSON, primitives, trailing text, and duplicate JSON keys %#', (output) => {
    expectIncomplete(decode({ stdout: output }))
  })

  test('requires complete native artifact, target and profile fields', () => {
    const original = artifact()
    for (const key of Object.keys(original)) {
      const changed = { ...original } as Record<string, unknown>
      delete changed[key]
      expectIncomplete(decode({ stdout: stdout([changed, artifact(0, true), artifact(1, true), finished()]) }))
    }
    for (const field of ['target', 'profile'] as const) {
      for (const key of Object.keys(original[field])) {
        const changed = { ...original, [field]: { ...original[field] } } as Record<string, unknown>
        delete (changed[field] as Record<string, unknown>)[key]
        expectIncomplete(decode({ stdout: stdout([changed, artifact(0, true), artifact(1, true), finished()]) }))
      }
    }
  })

  test('rejects wrong identity, unsupported target kinds and type-confused artifact fields', () => {
    const original = artifact()
    const wrong = [
      { ...original, package_id: 'foreign' }, { ...original, manifest_path: '/original/project/Cargo.toml' },
      { ...original, manifest_path: '/scratch/input/./Cargo.toml' }, { ...original, manifest_path: '/scratch/input-other/Cargo.toml' },
      ...[{ name: 'other' }, { src_path: '/original/project/src/lib.rs' }, { src_path: '/scratch/input/src/../lib.rs' },
        { kind: ['bin'] }, { kind: ['example'] }, { kind: ['bench'] }, { crate_types: ['rlib'] }, { test: false },
        { edition: 2021 }, { doc: 'true' }, { doctest: undefined }].map((patch) => ({ ...original, target: { ...original.target, ...patch } })),
      { ...original, fresh: 'false' }, { ...original, filenames: '[]' }, { ...original, executable: 42 },
      { ...original, profile: { ...original.profile, test: 'false' } },
      { ...original, profile: { ...original.profile, debug_assertions: 1 } },
      { ...original, profile: { ...original.profile, debuginfo: -1 } },
      { ...original, outcome: 'pass', parserComplete: true },
    ]
    for (const record of wrong) expectIncomplete(decode({ stdout: stdout([record, artifact(0, true), artifact(1, true), finished()]) }))
  })

  test('compiler messages also require exact package, manifest and target and full native diagnostics', () => {
    const record = diagnostic()
    for (const changed of [
      { ...record, package_id: 'foreign' }, { ...record, manifest_path: '/elsewhere/Cargo.toml' },
      { ...record, target: { ...record.target, name: 'other' } },
      { ...record, message: { message: 'error[E0308]', level: 'error' } },
      { ...record, message: { ...record.message, spans: [{ ...span(), line_start: 0 }] } },
      { ...record, message: { ...record.message, level: 'success' } },
      { ...record, message: { ...record.message, level: ['error'] } },
      { ...record, message: { ...record.message, spans: [{ ...span(), suggestion_applicability: ['MachineApplicable'] }] } },
    ]) expectIncomplete(decode({ stdout: stdout([changed, ...coverage(), finished()]) }))
  })

  test('requires string diagnostic enums and recognizes native compiler internal errors', () => {
    const ice = diagnostic('src/lib.rs', 'ice')
    expect(decode({ stdout: stdout([ice, finished(false)]), exitCode: 101 })).toMatchObject({
      outcome: 'fail', claimKind: 'observation', parserComplete: true, payload: { items: [{ severity: 'error' }] },
    })
    const child = { ...diagnostic().message, children: [] }
    const record = { ...diagnostic(), message: { ...diagnostic('src/lib.rs', 'warning').message, children: [child] } }
    expect(decode({ stdout: stdout([record, ...coverage(), finished()]) })).toMatchObject({ outcome: 'fail', parserComplete: false })
  })

  test('rejects invalid or ambiguous basis instead of accepting empty coverage', () => {
    for (const selected of [
      { ...basis, targets: [] }, { ...basis, targets: [basis.targets[1]] },
      { ...basis, targets: [basis.targets[0], basis.targets[0]] },
      { ...basis, targets: [{ ...basis.targets[0], kind: ['bin'] }] },
      { ...basis, targets: [{ ...basis.targets[0], srcPath: '../src/lib.rs' }] },
      { ...basis, features: ['default', 'default'] }, { ...basis, manifestRelativePath: '../Cargo.toml' },
      { ...basis, manifestRelativePath: 'package.json' }, { ...basis, inputRoot: '/scratch/input/..' },
      { ...basis, targetDirectory: '/scratch/input/target' },
    ]) expectIncomplete(decode({ basis: selected }))
  })

  test('enforces byte, line, record, item and depth budgets without slice-and-pass', () => {
    const good = stdout([...coverage(), finished()])
    const hugeMessage = diagnostic('src/lib.rs', 'warning')
    hugeMessage.message.message = 'é'.repeat(530_000)
    expectIncomplete(decode({ stdout: stdout([hugeMessage, ...coverage(), finished()]) }))
    expectIncomplete(decode({ stdout: good + ' '.repeat(1_048_577) }))
    expectIncomplete(decode({ stdout: good + ' '.repeat(262_145) }))
    expectIncomplete(decode({ stderr: 'x'.repeat(1_048_577) }))
    expectIncomplete(decode({ stdout: good + '\n'.repeat(4096) }))
    expectIncomplete(decode({ stdout: stdout([...Array.from({ length: 256 }, () => diagnostic('src/lib.rs', 'warning')), ...coverage(), finished()]) }))
    const many = artifact()
    many.filenames = Array.from({ length: 257 }, (_, i) => `/scratch/output/target/${i}.rmeta`)
    expectIncomplete(decode({ stdout: stdout([many, artifact(0, true), artifact(1, true), finished()]) }))
    expectIncomplete(decode({ stdout: stdout(coverage()) + '{"reason":"build-finished","success":true,"nested":' + '['.repeat(1000) + '0' + ']'.repeat(1000) + '}\n' }))
  })
})
