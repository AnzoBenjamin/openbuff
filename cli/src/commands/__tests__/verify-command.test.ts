import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import {
  createSqliteVerificationEvidenceStore,
  createToolchainVerificationService,
} from '@openbuff/sdk'

import { createVerificationAdapterRegistry } from '../../../../sdk/src/services/verification/adapter-registry'
import { createRustBorrowRepairAdapter } from '../../../../sdk/src/services/verification/pilots/rust-borrow-pilot'

import { parseCliArgs, isRendererCommand } from '../../cli-args'
import {
  handleVerifyCommandBlocks,
  runVerifyCheckCommand,
  runVerifyCompareCommand,
  runVerifyInspectCommand,
  runVerifyInvestigateCommand,
  VERIFY_CLI_EXIT_CODES,
} from '../verify-command'

const tempDirs: string[] = []
const makeTempDir = (prefix = 'openbuff-cli-verify-') => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeResult = (overrides: Partial<VerificationResult> = {}): VerificationResult => ({
  schemaVersion: TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  resultId: 'res-pass',
  planId: 'plan-1',
  adapterId: 'rust-cargo',
  adapterVersion: '1.0.0',
  toolchainVersion: 'rustc 1.85.0',
  projectRoot: '/repo',
  scope: 'crates/core',
  inputManifestHash: 'a'.repeat(64),
  outcome: 'pass',
  freshness: 'fresh',
  claimKind: 'check',
  parserComplete: true,
  payload: { kind: 'diagnostics', items: [], truncated: false },
  evidenceRefs: [],
  ...overrides,
})

describe('TV-05b openbuff verify inspect CLI and /verify TUI command', () => {
  test('parses `openbuff verify inspect` outside renderer mode and validates manifest hash', () => {
    const parsed = parseCliArgs(
      [
        'bun',
        'openbuff',
        'verify',
        'inspect',
        'res-1',
        '--evidence-dir',
        '/tmp/ev',
        '--worktree-scope',
        '/repo',
        '--session-id',
        'sess-1',
        '--manifest-hash',
        'a'.repeat(64),
        '--json',
      ],
      { version: '0.0.0-test', exitOverride: true },
    )
    expect(isRendererCommand(parsed)).toBe(false)
    expect(parsed.verifyInspect).toEqual({
      resultId: 'res-1',
      evidenceDir: '/tmp/ev',
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      currentManifestHash: 'a'.repeat(64),
      currentToolchainVersion: undefined,
      json: true,
    })

    expect(() =>
      parseCliArgs(
        [
          'bun',
          'openbuff',
          'verify',
          'inspect',
          'res-1',
          '--evidence-dir',
          '/tmp/ev',
          '--worktree-scope',
          '/repo',
          '--session-id',
          'sess-1',
          '--manifest-hash',
          'not-a-sha',
        ],
        { version: '0.0.0-test', exitOverride: true },
      ),
    ).toThrow()
  })

  test('maps satisfied, failed, stale/incomplete, refused, cancelled, and unavailable outcomes to stable exit codes without executing code', async () => {
    const dir = makeTempDir()
    const scope = { worktreeScope: '/repo', sessionId: 'sess-1' }
    const store = createSqliteVerificationEvidenceStore({ storageDir: dir })
    store.save({
      scope,
      result: makeResult({ resultId: 'res-pass', outcome: 'pass' }),
      artifacts: [{ artifactId: 'art-1', kind: 'log', content: 'Authorization: Bearer secret_token_xyz123456' }],
    })
    store.save({
      scope,
      result: makeResult({ resultId: 'res-fail', outcome: 'fail' }),
    })
    store.save({
      scope,
      result: makeResult({ resultId: 'res-cancel', outcome: 'cancelled' }),
    })
    store.close()

    const run = async (args: Parameters<typeof runVerifyInspectCommand>[0]) => {
      let out = ''
      const code = await runVerifyInspectCommand(args, { write: (s) => { out += s } })
      return { code, out }
    }

    // 1. Satisfied (exit 0) in JSON mode, redacted & executed: false
    const passJson = await run({
      resultId: 'res-pass',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      currentManifestHash: 'a'.repeat(64),
      json: true,
    })
    expect(passJson.code).toBe(VERIFY_CLI_EXIT_CODES.satisfied)
    const parsed = JSON.parse(passJson.out)
    expect(parsed.status).toBe('satisfied')
    expect(parsed.executed).toBe(false)
    expect(parsed.advisoryOnly).toBe(true)
    expect(parsed.redactedEvidenceLinks).toHaveLength(1)
    expect(passJson.out).not.toContain('secret_token_xyz123456')

    // 2. Human output separates cleanly from JSON
    const passHuman = await run({
      resultId: 'res-pass',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      json: false,
    })
    expect(passHuman.code).toBe(0)
    expect(passHuman.out).toContain('Verification inspection: satisfied')
    expect(passHuman.out).toContain('Read-only inspection. No tools executed')

    // 3. Failed (exit 1)
    const failed = await run({
      resultId: 'res-fail',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      json: true,
    })
    expect(failed.code).toBe(VERIFY_CLI_EXIT_CODES.failed)

    // 4. Stale manifest -> incomplete (exit 2)
    const stale = await run({
      resultId: 'res-pass',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      currentManifestHash: 'b'.repeat(64),
      json: true,
    })
    expect(stale.code).toBe(VERIFY_CLI_EXIT_CODES.incomplete)
    expect(JSON.parse(stale.out).effectiveFreshness).toBe('stale')

    // 5. Cross-session access -> refused (exit 3)
    const refused = await run({
      resultId: 'res-pass',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-other',
      json: true,
    })
    expect(refused.code).toBe(VERIFY_CLI_EXIT_CODES.refused)

    // 6. Cancelled -> exit 130
    const cancelled = await run({
      resultId: 'res-cancel',
      evidenceDir: dir,
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      json: true,
    })
    expect(cancelled.code).toBe(VERIFY_CLI_EXIT_CODES.cancelled)

    // 7. Missing store -> unavailable (exit 2)
    const missing = await run({
      resultId: 'res-pass',
      evidenceDir: path.join(dir, 'does-not-exist'),
      worktreeScope: '/repo',
      sessionId: 'sess-1',
      json: true,
    })
    expect(missing.code).toBe(VERIFY_CLI_EXIT_CODES.unavailable)
  })

  test('/verify TUI command renders read-only help and inspects stored results without launching tools', async () => {
    const dir = makeTempDir()
    const evidenceDir = path.join(dir, '.openbuff', 'verification')
    const store = createSqliteVerificationEvidenceStore({ storageDir: evidenceDir })
    store.save({
      scope: { worktreeScope: dir, sessionId: 'chat-42' },
      result: makeResult({ resultId: 'res-tui', projectRoot: dir }),
    })
    store.close()

    const helpResult = await handleVerifyCommandBlocks('')
    expect(helpResult.blocks[0]?.type).toBe('text')
    expect(helpResult.content).toContain('/verify discover')
    expect(helpResult.content).toContain('/verify inspect')

    const inspectResult = await handleVerifyCommandBlocks('inspect res-tui', {
      projectRoot: dir,
      sessionId: 'chat-42',
    })
    expect(inspectResult.blocks[0]?.type).toBe('text')
    expect(inspectResult.content).toContain('Verification inspection: satisfied')
    expect(inspectResult.content).toContain('No tools executed')
  })

  test('parses and runs `openbuff verify check`, `compare`, and `investigate` in CLI and /verify TUI', async () => {
    const dir = makeTempDir('openbuff-cli-verify-ops-')
    const evidenceDir = path.join(dir, 'evidence')

    // 1. CLI argument parsing outside renderer mode
    const parsedCheck = parseCliArgs(
      ['bun', 'openbuff', 'verify', 'check', 'ts-public-api', '--baseline', 'a.ts', '--candidate', 'b.ts', '--json'],
      { version: '0.0.0-test', exitOverride: true },
    )
    expect(isRendererCommand(parsedCheck)).toBe(false)
    expect(parsedCheck.verifyCheck?.profile).toBe('ts-public-api')

    const parsedCompare = parseCliArgs(
      ['bun', 'openbuff', 'verify', 'compare', 'r1', 'r2', '--evidence-dir', evidenceDir, '--worktree-scope', dir, '--session-id', 's1', '--json'],
      { version: '0.0.0-test', exitOverride: true },
    )
    expect(isRendererCommand(parsedCompare)).toBe(false)
    expect(parsedCompare.verifyCompare?.baselineResultId).toBe('r1')

    const parsedInv = parseCliArgs(
      ['bun', 'openbuff', 'verify', 'investigate', 'spec.json', '--json'],
      { version: '0.0.0-test', exitOverride: true },
    )
    expect(isRendererCommand(parsedInv)).toBe(false)
    expect(parsedInv.verifyInvestigate?.specPath).toBe('spec.json')

    // 2. `verify check ts-public-api` pass + fail + persistence
    fs.writeFileSync(path.join(dir, 'base.ts'), 'export function hi(x: string): string { return x }\n')
    fs.writeFileSync(path.join(dir, 'ok.ts'), 'export function hi(x: string): string { return x }\nexport const V = 2\n')
    fs.writeFileSync(path.join(dir, 'break.ts'), 'export function hi(x: number): string { return String(x) }\n')

    let checkPassOut = ''
    const checkPassCode = await runVerifyCheckCommand(
      {
        profile: 'ts-public-api',
        projectRoot: dir,
        baselinePath: 'base.ts',
        candidatePath: 'ok.ts',
        packageName: 'demo',
        evidenceDir,
        worktreeScope: dir,
        sessionId: 'sess-ops',
        json: true,
      },
      { write: (s) => { checkPassOut += s } },
    )
    expect(checkPassCode).toBe(VERIFY_CLI_EXIT_CODES.satisfied)
    const passBody = JSON.parse(checkPassOut)
    expect(passBody.advisoryOnly).toBe(true)
    expect(passBody.resultId).toBeTruthy()

    let checkFailOut = ''
    const checkFailCode = await runVerifyCheckCommand(
      {
        profile: 'ts-public-api',
        projectRoot: dir,
        baselinePath: 'base.ts',
        candidatePath: 'break.ts',
        packageName: 'demo',
        evidenceDir,
        worktreeScope: dir,
        sessionId: 'sess-ops',
        json: true,
      },
      { write: (s) => { checkFailOut += s } },
    )
    expect(checkFailCode).toBe(VERIFY_CLI_EXIT_CODES.failed)
    const failBody = JSON.parse(checkFailOut)

    // 3. `verify compare` (fail -> pass = improved => exit 0; pass -> fail = regressed => exit 1; cross-session => exit 3)
    let cmpImprovedOut = ''
    const cmpImprovedCode = await runVerifyCompareCommand(
      {
        baselineResultId: failBody.resultId,
        candidateResultId: passBody.resultId,
        evidenceDir,
        worktreeScope: dir,
        sessionId: 'sess-ops',
        json: true,
      },
      { write: (s) => { cmpImprovedOut += s } },
    )
    expect(cmpImprovedCode).toBe(VERIFY_CLI_EXIT_CODES.satisfied)
    expect(JSON.parse(cmpImprovedOut).executed).toBe(false)

    let cmpRefusedOut = ''
    const cmpRefusedCode = await runVerifyCompareCommand(
      {
        baselineResultId: failBody.resultId,
        candidateResultId: passBody.resultId,
        evidenceDir,
        worktreeScope: dir,
        sessionId: 'wrong-session',
        json: true,
      },
      { write: (s) => { cmpRefusedOut += s } },
    )
    expect(cmpRefusedCode).toBe(VERIFY_CLI_EXIT_CODES.refused)

    // 4. `verify investigate` deterministic model-free spec
    const specPath = path.join(dir, 'inv-spec.json')
    fs.writeFileSync(
      specPath,
      JSON.stringify({
        taskId: 'cli-inv-1',
        basisId: 'c'.repeat(64),
        failureSignature: 'E0382',
        candidates: [
          { candidateId: 'cand-1', hypothesis: 'bad attempt', postimageKey: 'p1', outcome: 'fail', diagnosticCode: 'E0502' },
          { candidateId: 'cand-2', hypothesis: 'narrow borrow', postimageKey: 'p2', outcome: 'pass' },
        ],
      }),
    )
    let invOut = ''
    const invCode = await runVerifyInvestigateCommand(
      { specPath, json: true },
      { write: (s) => { invOut += s } },
    )
    expect(invCode).toBe(VERIFY_CLI_EXIT_CODES.satisfied)
    const invBody = JSON.parse(invOut)
    expect(invBody.details.winnerCandidateId).toContain('cand-2')
    expect(invBody.advisoryOnly).toBe(true)

    // 5. `/verify` TUI parity for check, compare, and investigate
    const tuiCheck = await handleVerifyCommandBlocks(
      'check ts-public-api --baseline base.ts --candidate ok.ts --package-name demo',
      { projectRoot: dir, sessionId: 'sess-ops' },
    )
    expect(tuiCheck.content).toContain('Verification check: satisfied')

    const tuiCompare = await handleVerifyCommandBlocks(
      `compare ${failBody.resultId} ${passBody.resultId} --evidence-dir evidence`,
      { projectRoot: dir, sessionId: 'sess-ops' },
    )
    expect(tuiCompare.content).toContain('Verification compare: satisfied')

    const tuiInv = await handleVerifyCommandBlocks('investigate inv-spec.json', {
      projectRoot: dir,
      sessionId: 'sess-ops',
    })
    expect(tuiInv.content).toContain('Verification investigate: satisfied')
  })

  test('TV-05b SDK, headless CLI, and TUI produce identical canonical verdicts on a real TV-06 Rust receipt without re-running Cargo', async () => {
    const dir = makeTempDir('openbuff-tv05b-rust-parity-')
    const evidenceDir = path.join(dir, 'evidence')
    const crateDir = path.join(dir, 'crate-parity')
    fs.mkdirSync(path.join(crateDir, 'src'), { recursive: true })
    fs.writeFileSync(
      path.join(crateDir, 'Cargo.toml'),
      '[package]\nname = "parity_demo"\nversion = "0.1.0"\nedition = "2021"\n',
    )
    const brokenSrc = `pub fn broken_borrow() -> usize {\n  let s = String::from("hi");\n  let moved = s;\n  let _ = moved;\n  s.len()\n}\n`
    fs.writeFileSync(path.join(crateDir, 'src/lib.rs'), brokenSrc)

    const adapter = createRustBorrowRepairAdapter({ requiredTests: 0 })
    let cargoStdout = ''
    let cargoExitCode = 0
    try {
      cargoStdout = execFileSync(
        'cargo',
        ['check', '--offline', '--message-format=json'],
        {
          cwd: crateDir,
          encoding: 'utf8',
          env: { ...process.env, CARGO_TARGET_DIR: path.join(dir, 'cargo-target') },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
    } catch (err: any) {
      cargoStdout = typeof err?.stdout === 'string' ? err.stdout : String(err?.stdout ?? '')
      cargoExitCode = typeof err?.status === 'number' ? err.status : 1
    }
    const manifestHash = 'e'.repeat(64)
    const baselineResult = adapter.decodeOutput({
      planId: 'plan-tv05b-rust-parity',
      projectRoot: crateDir,
      scope: 'src/lib.rs',
      inputManifestHash: manifestHash,
      stdout: cargoStdout,
      stderr: '',
      exitCode: cargoExitCode,
    })
    expect(baselineResult.outcome).toBe('fail')
    expect(baselineResult.payload.kind).toBe('diagnostics')
    const baselineCodes =
      baselineResult.payload.kind === 'diagnostics'
        ? baselineResult.payload.items.map((d) => d.code).filter(Boolean)
        : []
    expect(baselineCodes).toContain('E0382')

    const scope = { worktreeScope: crateDir, sessionId: 'sess-rust-parity' }
    const store = createSqliteVerificationEvidenceStore({ storageDir: evidenceDir })
    store.save({ scope, result: baselineResult })

    // 1. SDK readVerificationResult
    const service = createToolchainVerificationService({
      registry: createVerificationAdapterRegistry(),
      evidenceDir,
      scratchRoot: path.join(dir, 'scratch'),
      supportedProfiles: ['native-sandbox'],
    })
    const sdkRead = service.readVerificationResult({
      resultId: baselineResult.resultId,
      worktreeScope: scope.worktreeScope,
      sessionId: scope.sessionId,
      currentManifestHash: baselineResult.inputManifestHash,
    })
    expect(sdkRead.ok).toBe(true)
    if (!sdkRead.ok) return

    // 2. Headless CLI inspect --json
    let cliOut = ''
    const cliCode = await runVerifyInspectCommand(
      {
        resultId: baselineResult.resultId,
        evidenceDir,
        worktreeScope: crateDir,
        sessionId: 'sess-rust-parity',
        currentManifestHash: baselineResult.inputManifestHash,
        json: true,
      },
      { write: (s) => { cliOut += s } },
    )
    expect(cliCode).toBe(VERIFY_CLI_EXIT_CODES.failed)
    const cliBody = JSON.parse(cliOut)

    // 3. TUI /verify inspect
    const tuiOut = await handleVerifyCommandBlocks(
      `inspect ${baselineResult.resultId} --evidence-dir ${evidenceDir} --manifest-hash ${baselineResult.inputManifestHash}`,
      { projectRoot: crateDir, sessionId: 'sess-rust-parity' },
    )

    // Parity assertions across SDK, CLI, and TUI
    const sdkResult = 'record' in sdkRead ? sdkRead.record.result : undefined
    expect(sdkResult).toBeDefined()
    if (!sdkResult) return
    expect(sdkResult.outcome).toBe('fail')
    expect(cliBody.outcome).toBe('fail')
    expect(cliBody.executed).toBe(false)
    expect(cliBody.resultId).toBe(sdkResult.resultId)
    expect(cliBody.adapterId).toBe(sdkResult.adapterId)
    const sdkFreshness =
      'effectiveFreshness' in sdkRead ? sdkRead.effectiveFreshness : sdkResult.freshness
    expect(cliBody.effectiveFreshness).toBe(sdkFreshness)
    expect(cliBody.immutableBasis.inputManifestHash).toBe(sdkResult.inputManifestHash)
    expect(tuiOut.content).toContain(sdkResult.resultId)
    expect(tuiOut.content).toContain('Verification inspection: failed (exit 1)')
    expect(tuiOut.content).toContain('Adapter: rust-borrow-pilot')
    expect(tuiOut.content).toContain('Outcome: fail (fresh, check)')
    expect(tuiOut.content).toContain('No tools executed')
  }, 30_000)
})
