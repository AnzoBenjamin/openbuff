import { afterEach, describe, expect, test } from 'bun:test'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  TOOLCHAIN_VERIFICATION_SCHEMA_VERSION,
  type VerificationResult,
} from '@codebuff/common/types/toolchain-verification'
import { createSqliteVerificationEvidenceStore } from '@openbuff/sdk'

import { parseCliArgs, isRendererCommand } from '../../cli-args'
import {
  handleVerifyCommandBlocks,
  runVerifyInspectCommand,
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
})
