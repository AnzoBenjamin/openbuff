import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { computeWorktreeSnapshotIdentity, getChangeReviewBundle } from '../tools/get-change-review-bundle'
import { runGitBounded } from '../tools/git-status'
import { runTargetedValidation } from '../tools/run-targeted-validation'
import { handleToolCall } from '../run'
import { createHostReadPolicy } from '@codebuff/common/util/project-path-containment'
import { bindHostFileSystem } from '../services/host-filesystem'
import { createNodeFileSystem } from '../tools/node-filesystem'
import { runTargetedValidationParams } from '@codebuff/common/tools/params/tool/run-targeted-validation'
import { runFileChangeHooks } from '../tools/file-change-hooks'
import { preflightDiagnosticDelta } from '../services/diagnostic-delta'
import {
  advanceWorkspaceState,
  createInitialWorkspaceState,
} from '@codebuff/common/types/workspace-state'

import type { SemgrepRunner } from '../services/semgrep-baseline'


import {
  createControlledExecutionClock,
  createExecutionProcessRecorder,
  createTerminalExecutionFixture,
  executionDeadlineMs,
} from './fixtures/b19-terminal-execution'
import { executionRefusal } from '../services/execution-launch'
import type { AsyncDecision } from '@codebuff/common/types/contracts/execution-context'

const executionHosts: ReturnType<typeof createTerminalExecutionFixture>[] = []
const capturedChildEnvironment: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' }
afterEach(() => { for (const host of executionHosts.splice(0)) host.dispose() })
function capturedExecution(cwd: string, signal?: AbortSignal) {
  const host = createTerminalExecutionFixture({ projectRoot: cwd, signal, environment: capturedChildEnvironment })
  executionHosts.push(host)
  return host.context
}

function getMediatedBundle(params: Parameters<typeof getChangeReviewBundle>[0]) {
  return getChangeReviewBundle({ ...params, executionContext: params.executionContext ?? capturedExecution(params.cwd, params.signal) })
}
function runMediatedValidation(params: Parameters<typeof runTargetedValidation>[0]) {
  return runTargetedValidation({
    ...params,
    executionContext: params.executionContext ?? capturedExecution(params.cwd, params.signal),
    capturedConfiguration: params.capturedConfiguration ?? { autoFileChangeHooks: false, fileChangeHooks: [] },
  })
}

function runMediatedGitBounded(
  args: Parameters<typeof runGitBounded>[0], cwd: string, signal: AbortSignal | undefined,
  options: Parameters<typeof runGitBounded>[3],
) {
  return runGitBounded(args, cwd, signal, {
    ...options, executionContext: options.executionContext ?? capturedExecution(cwd, signal),
    branchId: options.branchId ?? 'fixture.snapshot.raw',
  })
}

describe('B19 targeted validation execution controls', () => {
  let scratch: string
  let cwd: string
  beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'openbuff-validation-host-'))
    cwd = path.join(fs.realpathSync(scratch), 'fixture checkout')
    fs.mkdirSync(cwd)
  })
  afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }))

  const hook = { name: 'fixture', command: 'printf fixture-ready', filePattern: '**/*.md' }
  const legacyPass = { hookName: hook.name, command: hook.command, exitCode: 0 }
  const typedPass = {
    ...legacyPass,
    executionStatus: { version: 1, kind: 'exited', exitCode: 0, source: 'host' } as const,
  }

  function recorder(options: Parameters<typeof createExecutionProcessRecorder>[0] = {}) {
    return createExecutionProcessRecorder({ ...options, reply: (executable, argv) => {
      if (executable !== 'git') return options.reply?.(executable, argv) ?? { stdout: 'fixture-ready' }
      const revParse = argv.indexOf('rev-parse')
      if (revParse >= 0 && argv[revParse + 1] === '--show-toplevel') {
        return options.reply?.(executable, argv) ?? { stdout: `${cwd}\n` }
      }
      if (revParse >= 0 && argv[revParse + 1] === 'HEAD~1') return { exitCode: 128, stderr: 'initial commit has no parent' }
      if (revParse >= 0) return { stdout: `${'a'.repeat(40)}\n` }
      return { stdout: '' }
    } })
  }

  function host(options: Parameters<typeof createTerminalExecutionFixture>[0]) {
    const result = createTerminalExecutionFixture({ projectRoot: cwd, ...options })
    executionHosts.push(result)
    return result
  }

  async function seedSnapshot(captured: ReturnType<typeof createTerminalExecutionFixture>) {
    const result = await computeWorktreeSnapshotIdentity({ cwd: captured.context.projectRoot, executionContext: captured.context, phase: 'seed' })
    if ('errorMessage' in result) throw new Error(result.errorMessage)
    return result.snapshotId
  }

  const adapters = ['native', 'host-bound native', 'false', 'omitted', 'forged true', 'decorated native'] as const
  test.each(adapters)('the SDK dispatch binds the actual host adapter (%s)', async adapter => {
    const processes = recorder()
    const captured = host({ spawn: processes.spawn })
    const snapshotId = await seedSnapshot(captured)
    processes.calls.length = 0
    captured.policyInputs.length = 0
    let adapterProbes = 0
    let diagnosticCalls = 0
    const stat = () => { adapterProbes++; throw new Error('must not probe the custom filesystem') }
    const native = createNodeFileSystem()
    const readPolicy = createHostReadPolicy(cwd, [])
    const accepted = adapter === 'native' || adapter === 'host-bound native'
    // A genuine read policy or a copied hostProcessView flag doesn't
    // authenticate the adapter that supplied the visible files.
    const fileSystem = adapter === 'native' ? native
      : adapter === 'host-bound native' ? bindHostFileSystem(native, readPolicy)
      : adapter === 'decorated native' ? Object.assign(native, { stat })
      : Object.assign(Object.create(native), {
          stat, hostProcessView: adapter === 'omitted' ? undefined : adapter === 'forged true',
        })
    const result = await handleToolCall({
      action: {
        type: 'tool-call-request', requestId: 'validation-tool', userInputId: 'validation-input',
        toolName: 'run_targeted_validation',
        input: { snapshot_id: snapshotId, files: ['README.md'], artifact_kinds: ['tests'] },
      },
      overrides: {}, customToolDefinitions: {}, cwd,
      fs: adapter === 'forged true' ? bindHostFileSystem(fileSystem, readPolicy) : fileSystem,
      ...(adapter === 'host-bound native' ? { targetedValidationHostReadPolicy: readPolicy } : {}),
      approvalReceiptIds: [], approvalMode: 'allow-all',
      trustedJobOwner: { clientSessionId: 'session', rootRunId: 'root', parentRunId: 'root', parentAgentId: 'agent' },
      getWorkspaceState: () => undefined, setWorkspaceState: () => {},
      capturedHookConfiguration: { fileChangeHooks: [hook], autoFileChangeHooks: !accepted },
      diagnosticPreflightEnabled: !accepted,
      diagnosticDelta: async () => { diagnosticCalls++; return undefined },
      executionContext: captured.context,
    })
    const value = runTargetedValidationParams.outputSchema.parse(result.output)[0].value
    expect(adapterProbes).toBe(0)
    expect(diagnosticCalls).toBe(0)
    if (accepted) {
      const checks = [{ kind: 'hook', hookName: hook.name, command: hook.command, exitCode: 0 }]
      expect(value).toMatchObject({
        status: 'passed', assurance: 'full', artifactKinds: ['tests'], executedChecks: checks, attestedChecks: checks,
      })
      expect(processes.calls.filter(process => process.executable !== 'git')).toHaveLength(1)
    } else {
      expect(value).toMatchObject({
        status: 'failed', assurance: 'none', artifactKinds: ['tests'],
        executedChecks: [], attestedChecks: [], executionRefusal: { reason: 'invalid-context' },
        summary: expect.stringContaining('filesystem adapter'),
      })
      expect(captured.policyInputs).toHaveLength(0)
      expect(processes.calls).toHaveLength(0)
    }
  })

  test.each(['non-host filesystem', 'other checkout'] as const)('the direct validator refuses a mismatch (%s) before scheduling', async mismatch => {
    const processes = recorder()
    const captured = host({ spawn: processes.spawn })
    let hookCalls = 0
    const result = await runTargetedValidation({
      cwd: mismatch === 'other checkout' ? path.join(scratch, 'other') : cwd, snapshotId: 'fixture', files: ['README.md'],
      fileSystem: mismatch === 'non-host filesystem' ? Object.assign(createNodeFileSystem(), { hostProcessView: false }) : undefined,
      executionContext: captured.context,
      runHooks: async () => { hookCalls++; return [{ type: 'json', value: [typedPass] }] },
    })
    expect(result[0].value).toMatchObject({ status: 'failed', assurance: 'none', executionRefusal: { reason: 'invalid-context' } })
    expect(captured.policyInputs).toHaveLength(0)
    expect(processes.calls).toHaveLength(0)
    expect(hookCalls).toBe(0)
  })

  test('refuses a different Git-discovered checkout before status, inference, or hooks', async () => {
    const processes = recorder({ reply: (_executable, argv) => argv.includes('--show-toplevel')
      ? { stdout: `${path.dirname(cwd)}\n` } : {} })
    const captured = host({ spawn: processes.spawn })
    const snapshotId = await seedSnapshot(captured)
    processes.calls.length = 0
    let hooks = 0
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [hook] },
      runHooks: async () => { hooks++; return [{ type: 'json', value: [typedPass] }] },
    })
    expect(result[0].value).toMatchObject({ status: 'failed', assurance: 'none', executionRefusal: { reason: 'invalid-context' } })
    expect(hooks).toBe(0)
    expect(processes.calls.map(call => [call.executable, call.argv])).toEqual([['git', ['rev-parse', '--show-toplevel']]])
  })

  test('refuses when the physical root no longer matches the root admitted by the SDK', async () => {
    const processes = recorder()
    const original = path.join(scratch, 'original')
    fs.mkdirSync(original)
    const cwdAlias = path.join(scratch, 'checkout link')
    fs.symlinkSync(original, cwdAlias, 'junction')
    const readPolicy = createHostReadPolicy(cwdAlias, [])
    const aliased = host({ projectRoot: cwdAlias, spawn: processes.spawn })
    fs.unlinkSync(cwdAlias)
    fs.symlinkSync(cwd, cwdAlias, 'junction')
    const result = await handleToolCall({
      action: {
        type: 'tool-call-request', requestId: 'validation-tool', userInputId: 'validation-input',
        toolName: 'run_targeted_validation', input: { snapshot_id: 'original', files: ['README.md'] },
      },
      overrides: {}, customToolDefinitions: {}, cwd: cwdAlias,
      fs: bindHostFileSystem(createNodeFileSystem(), readPolicy), targetedValidationHostReadPolicy: readPolicy,
      approvalReceiptIds: [], approvalMode: 'allow-all',
      trustedJobOwner: { clientSessionId: 'session', rootRunId: 'root', parentRunId: 'root', parentAgentId: 'agent' },
      getWorkspaceState: () => undefined, setWorkspaceState: () => {},
      capturedHookConfiguration: { fileChangeHooks: [hook], autoFileChangeHooks: true },
      executionContext: aliased.context,
    })
    expect(result.output[0]).toMatchObject({ value: { status: 'failed', assurance: 'none', executionRefusal: { reason: 'invalid-context' } } })
    expect(aliased.policyInputs).toHaveLength(0)
    expect(processes.calls).toHaveLength(0)
  })

  test.each([
    ['missing terminal envelope', []],
    ['malformed terminal value', [{ type: 'json', value: {} }]],
    ['mismatched terminal command', [{ type: 'json', value: { command: 'printf other', exitCode: 0 } }]],
    ['a foreign terminal receipt cwd', [{ type: 'json', value: { exitCode: 0, startingCwd: '/foreign-checkout' } }]],
    ['an exit code attached to a skipped check', [{ type: 'json', value: { exitCode: 0, status: 'skipped' } }]],
    ['an exit code attached to a no-op', [{ type: 'json', value: { ...typedPass, status: 'no-op' } }]],
    ['unclassified terminal exit', [{ type: 'json', value: { exitCode: 0, executionStatus: { version: 1, kind: 'missing' } } }]],
  ] as const)('rejects %s through the real hook executor', async (_label, terminalOutput) => {
    const captured = host({ spawn: recorder().spawn })
    const snapshotId = await seedSnapshot(captured)
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
      runHooks: input => runFileChangeHooks({
        ...input,
        runCommand: async () => terminalOutput as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof runFileChangeHooks>[0]['runCommand']>>>,
      }),
    })
    expect(result[0].value).toMatchObject({ status: 'failed', assurance: 'none', executedChecks: [], attestedChecks: [] })
  })

  test('retains a real hook admission denial without a shell launch or attestation', async () => {
    const processes = recorder()
    const captured = host({ spawn: processes.spawn, authorize: input => input.facts.branchId === 'hook.configured.project'
      ? executionRefusal('denied', 'fixture policy denied this hook')
      : { ok: true, basis: 'explicit-policy', decisionId: 'fixture-allow-git' },
    })
    const snapshotId = await seedSnapshot(captured)
    let diagnosticCalls = 0
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
      diagnosticPreflightEnabled: true,
      diagnosticDelta: async () => { diagnosticCalls++; return undefined },
    })
    expect(diagnosticCalls).toBe(0)
    expect(result[0].value).toMatchObject({
      status: 'failed', assurance: 'none', executedChecks: [], attestedChecks: [], executionRefusal: { reason: 'denied' },
    })
    expect(captured.policyInputs.some(input => input.facts.branchId === 'hook.configured.project')).toBe(true)
    expect(processes.calls.every(process => process.executable === 'git')).toBe(true)
  })

  test.each([
    ['empty row', [{ type: 'json', value: [{}] }]],
    ['malformed row alongside passing evidence', [{ type: 'json', value: [typedPass, null] }]],
    ['unrecognized second envelope', [{ type: 'json', value: [typedPass] }, { type: 'text', text: 'other' }]],
    ['absent matching row', [{ type: 'json', value: [] }]],
    ['absent envelope', []],
    ['same hook name with wrong command', [{ type: 'json', value: [{ ...typedPass, command: 'printf unrelated' }] }]],
    ['duplicate hook results', [{ type: 'json', value: [typedPass, legacyPass] }]],
    ['conflicting execution status', [{ type: 'json', value: [{ ...typedPass, executionStatus: { ...typedPass.executionStatus, exitCode: 1 } }] }]],
    ['unverified legacy output', [{ type: 'json', value: [{ ...legacyPass, logComplete: false }] }]],
    ['diagnostics without affirmed status', [{ type: 'json', value: [typedPass, { hookName: 'diagnostic-delta', validationStatus: 'diagnostic_delta_passed' }] }]],
  ] as const)('rejects %s on the targeted evidence wire', async (_label, hookOutput) => {
    const captured = host({ spawn: recorder().spawn })
    const snapshotId = await seedSnapshot(captured)
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
      runHooks: async () => hookOutput as unknown as Awaited<ReturnType<typeof runFileChangeHooks>>,
    })
    expect(result[0].value).toMatchObject({ status: 'failed', assurance: 'none', attestedChecks: [] })
  })

  test('reports a confirmed failing hook as executed but not attested', async () => {
    const processes = recorder({ reply: executable => executable === 'git' ? { stdout: `${cwd}\n` } : { exitCode: 7 } })
    const captured = host({ spawn: processes.spawn })
    const snapshotId = await seedSnapshot(captured)
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
    })
    expect(result[0].value).toMatchObject({
      status: 'failed', assurance: 'none',
      executedChecks: [{ kind: 'hook', hookName: hook.name, command: hook.command, exitCode: 7 }],
      attestedChecks: [],
    })
    expect(processes.calls.filter(process => process.executable !== 'git')).toHaveLength(1)
  })

  test('caller cancellation while Git admission is pending does not allow late snapshot or hook launches', async () => {
    const processes = recorder()
    let observed!: () => void
    let allow!: (decision: AsyncDecision) => void
    const waiting = new Promise<void>(resolve => { observed = resolve })
    const gate = new Promise<AsyncDecision>(resolve => { allow = resolve })
    const decision = { ok: true, basis: 'explicit-policy', decisionId: 'validation-admission-control' } as const
    const captured = host({ spawn: processes.spawn, authorize: input => {
      if (input.target.adapterOptions.phase !== 'before') return decision
      observed()
      return gate
    } })
    const snapshotId = await seedSnapshot(captured)
    const beforeSpawns = processes.calls.length
    const caller = new AbortController()
    const pending = runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], signal: caller.signal, executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
    })
    await waiting
    caller.abort(new Error('cancel while waiting for Git policy'))
    try {
      expect(await pending).toMatchObject([{ value: {
        status: 'failed', assurance: 'none', executionRefusal: { reason: 'cancelled' },
      } }])
    } finally {
      allow(decision)
    }
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(processes.calls).toHaveLength(beforeSpawns)
  })

  test('cancellation during a running snapshot waits for Git cleanup and skips hooks', async () => {
    const seed = recorder()
    const snapshot = recorder({ autoClose: false, closeOnKill: false })
    let started!: () => void
    const waiting = new Promise<void>(resolve => { started = resolve })
    const stopped = Promise.withResolvers<void>()
    let seeding = true
    const captured = host({ spawn: (...input) => {
      if (seeding) return seed.spawn(...input)
      const child = snapshot.spawn(...input)
      child.once('spawn', started)
      const kill = child.kill.bind(child)
      child.kill = (signal) => {
        const delivered = kill(signal)
        if (signal === 'SIGTERM') stopped.resolve()
        return delivered
      }
      return child
    } })
    const snapshotId = await seedSnapshot(captured)
    seeding = false
    const caller = new AbortController()
    let settled = false
    const pending = runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], signal: caller.signal, executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
    }).finally(() => { settled = true })
    await waiting
    caller.abort(new Error('cancel after Git spawn'))
    const [child] = snapshot.calls
    try {
      await stopped.promise
      expect(child.signals).toContain('SIGTERM')
      expect(settled).toBe(false)
    } finally {
      child.finish(undefined, 'SIGTERM')
    }
    expect((await pending)[0].value).toMatchObject({
      status: 'failed', assurance: 'none', executionRefusal: { reason: 'cancelled' },
    })
    expect(snapshot.calls).toHaveLength(1)
  })

  test.each([legacyPass, typedPass])('attests a matched exit without treating requested labels as executed kinds', async receipt => {
    const captured = host({ spawn: recorder().spawn })
    const snapshotId = await seedSnapshot(captured)
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], artifactKinds: ['typecheck', 'tests'],
      executionContext: captured.context, capturedConfiguration: { fileChangeHooks: [hook] },
      runHooks: async () => [{ type: 'json', value: [receipt] }],
    })
    const checks = [{ kind: 'hook', hookName: hook.name, command: hook.command, exitCode: 0 }]
    expect(runTargetedValidationParams.outputSchema.parse(result)[0].value).toMatchObject({
      status: 'passed', assurance: 'full', artifactKinds: ['typecheck', 'tests'], executedChecks: checks, attestedChecks: checks,
    })
  })

  test.each([
    ['hooks_skipped', [hook]],
    ['no_hooks_configured', []],
  ] as const)('reports %s as reduced without launching hooks or repeating the snapshot', async (validationStatus, hooks) => {
    const processes = recorder()
    const captured = host({ spawn: processes.spawn })
    const snapshotId = await seedSnapshot(captured)
    let diagnosticCalls = 0
    const result = await runTargetedValidation({
      cwd, snapshotId, files: ['src/a.ts'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: hooks },
      diagnosticPreflightEnabled: true,
      diagnosticDelta: async () => { diagnosticCalls++; return undefined },
    })
    expect(diagnosticCalls).toBe(0)
    expect(result[0].value).toMatchObject({
      status: 'skipped', assurance: 'reduced', executedChecks: [], attestedChecks: [],
      results: [{ validationStatus }],
    })
    expect(captured.policyInputs.some(input => input.target.adapterOptions.phase === 'before')).toBe(true)
    expect(captured.policyInputs.some(input => input.target.adapterOptions.phase === 'after')).toBe(false)
    expect(processes.calls.every(process => process.executable === 'git')).toBe(true)
  })

  test.each(['caller', 'captured'] as const)('joins hook work on %s cancellation and does not start re-attestation', async source => {
    const processes = recorder()
    const caller = new AbortController()
    const owner = new AbortController()
    const captured = host({ spawn: processes.spawn, signal: owner.signal })
    const snapshotId = await seedSnapshot(captured)
    let observed!: () => void
    let cleanup!: () => void
    const hookEntered = new Promise<void>(resolve => { observed = resolve })
    const hookCleanup = new Promise<void>(resolve => { cleanup = resolve })
    let sawAbort = false
    let settled = false
    const pending = runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], signal: caller.signal, executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
      runHooks: async input => {
        input.signal?.addEventListener('abort', () => { sawAbort = true }, { once: true })
        observed()
        await hookCleanup
        return [{ type: 'json', value: [typedPass] }]
      },
    }).finally(() => { settled = true })
    await hookEntered
    ;(source === 'caller' ? caller : owner).abort(new Error('fixture canceled'))
    try {
      await Promise.resolve()
      expect(sawAbort).toBe(true)
      expect(settled).toBe(false)
    } finally {
      cleanup()
    }
    expect((await pending)[0].value).toMatchObject({ status: 'failed', assurance: 'none', attestedChecks: [], executionRefusal: { reason: 'cancelled' } })
    expect(captured.policyInputs.some(input => input.target.adapterOptions.phase === 'after')).toBe(false)
  })

  test('before and after snapshot caps are separate and both retain the original action cap', async () => {
    const manual = createControlledExecutionClock()
    const processes = recorder()
    const captured = host({
      ...manual, spawn: processes.spawn, actionLimit: { kind: 'finite', durationMs: 20_000 },
      authorize: input => {
        if (input.facts.branchId === 'bundle.snapshot-head' && input.target.adapterOptions.phase === 'before') manual.advance(9_000)
        return { ok: true, basis: 'explicit-policy', decisionId: 'validation-cap-control' }
      },
    })
    const snapshotId = await seedSnapshot(captured)
    const output = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
      runHooks: async () => {
        manual.advance(2_000)
        return [{ type: 'json', value: [legacyPass] }]
      },
    })
    expect(output[0].value).toMatchObject({ status: 'passed', assurance: 'full' })
    const heads = captured.policyInputs.filter(input => input.facts.branchId === 'bundle.snapshot-head')
    const before = heads.find(input => input.target.adapterOptions.phase === 'before')!
    const after = heads.find(input => input.target.adapterOptions.phase === 'after')!
    expect(executionDeadlineMs(before.facts.deadlines.resourceLifetime)).toBe(10_100)
    expect(executionDeadlineMs(after.facts.deadlines.resourceLifetime)).toBe(20_100)
    expect(before.facts.deadlines.resourceLifetime.limitId).not.toBe(after.facts.deadlines.resourceLifetime.limitId)
    expect(before.facts.correlation).toEqual(after.facts.correlation)
    expect(executionDeadlineMs(after.facts.deadlines.resourceLifetime)! - manual.clock.nowMs()).toBe(9_000)
  })

  test('validation scope, hook config, env and shell are captured before the first snapshot await', async () => {
    const processes = recorder()
    let entered!: () => void
    let allow!: (decision: AsyncDecision) => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<AsyncDecision>(resolve => { allow = resolve })
    const captured = host({ spawn: processes.spawn, authorize: input => {
      if (input.facts.branchId === 'bundle.snapshot-head' && input.target.adapterOptions.phase === 'before') {
        entered()
        return gate
      }
      return { ok: true, basis: 'explicit-policy', decisionId: 'validation-scope-control' }
    } })
    const snapshotId = await seedSnapshot(captured)
    let seen: Parameters<typeof runTargetedValidation>[0] | undefined
    const files = ['README.md']
    const artifactKinds = ['documentation']
    const env = { PROJECT_VALUE: 'before-snapshot' }
    const outputs = ['build/cache']
    const capturedConfiguration = { autoFileChangeHooks: false, fileChangeHooks: [{ command: 'printf original', sharedOutputs: outputs }] }
    const terminalShell = { executable: '/bin/bash', args: ['-c'] }
    const workspaceState = createInitialWorkspaceState()
    const workspaceSnapshotId = workspaceState.snapshotId
    const input: Parameters<typeof runTargetedValidation>[0] = {
      cwd, snapshotId, files, artifactKinds, env, capturedConfiguration, terminalShell, workspaceState,
      executionContext: captured.context,
      runHooks: async hookInput => { seen = { ...hookInput, snapshotId }; return [{ type: 'json', value: [{ command: 'printf original', hookName: 'printf original', exitCode: 0 }] }] },
    }
    const pending = runTargetedValidation(input)
    await waiting
    input.cwd = '/late-root'
    input.snapshotId = 'late-snapshot'
    files[0] = 'late.py'
    artifactKinds[0] = 'late-kind'
    env.PROJECT_VALUE = 'after-snapshot'
    capturedConfiguration.fileChangeHooks[0].command = 'printf late'
    capturedConfiguration.autoFileChangeHooks = true
    outputs[0] = 'build/late'
    terminalShell.executable = '/missing-shell'
    terminalShell.args[0] = '--late'
    workspaceState.revision++
    workspaceState.snapshotId = 'late-workspace-snapshot'
    allow({ ok: true, basis: 'explicit-policy', decisionId: 'validation-scope-allow' })
    const output = await pending
    expect(output[0].value).toMatchObject({
      snapshotId, workspaceRevision: 0, workspaceSnapshotId,
      files: ['README.md'], artifactKinds: ['documentation'], status: 'passed',
    })
    expect(seen).toMatchObject({
      cwd, files: ['README.md'], env: { PROJECT_VALUE: 'before-snapshot' },
      capturedConfiguration: { autoFileChangeHooks: false, fileChangeHooks: [{ command: 'printf original', sharedOutputs: ['build/cache'] }] },
      terminalShell: { executable: '/bin/bash', args: ['-c'] },
    })
    expect(Object.isFrozen(seen?.capturedConfiguration?.fileChangeHooks[0])).toBe(true)
    expect(Object.isFrozen(seen?.capturedConfiguration?.fileChangeHooks[0].sharedOutputs)).toBe(true)
    for (const actual of processes.calls) expect(actual.options.cwd).toBe(cwd)
  })

  test('missing execution context refuses before hooks with no process', async () => {
    const processes = recorder()
    let hookCalls = 0
    const output = await runTargetedValidation({
      cwd, snapshotId: 'unavailable', files: ['README.md'],
      runHooks: async () => { hookCalls++; return [{ type: 'json', value: [{ command: 'fixture validation', hookName: 'fixture', exitCode: 0 }] }] },
    })
    expect(output[0].value).toMatchObject({ status: 'failed', assurance: 'none', executionRefusal: { reason: 'unavailable' } })
    expect(hookCalls).toBe(0)
    expect(processes.calls).toHaveLength(0)
  })

  test('does not probe or launch when host hook configuration is unavailable', async () => {
    const processes = recorder()
    const captured = host({ spawn: processes.spawn })
    const result = await runTargetedValidation({ cwd, snapshotId: 'fixture', files: ['README.md'], executionContext: captured.context })
    expect(result[0].value).toMatchObject({ status: 'failed', assurance: 'none', executedChecks: [], executionRefusal: { reason: 'unavailable' } })
    expect(captured.policyInputs).toHaveLength(0)
    expect(processes.calls).toHaveLength(0)
  })

  test('a hook waiting for a shared output cannot enter a replacement checkout', async () => {
    const holderEntered = Promise.withResolvers<void>()
    const releaseHolder = Promise.withResolvers<void>()
    const holder = runFileChangeHooks({
      cwd, files: ['README.md'], executionContext: host({}).context,
      hooks: [{ command: 'holder', sharedOutputs: ['dist'] }],
      runCommand: async () => {
        holderEntered.resolve()
        await releaseHolder.promise
        return [{ type: 'json', value: { command: 'holder', exitCode: 0 } }]
      },
    })
    const processes = recorder()
    const marker = 'printf marker'
    const markerEntered = Promise.withResolvers<void>()
    const captured = host({ spawn: (...input) => {
      const child = processes.spawn(...input)
      if (input[1]?.includes(marker)) child.once('spawn', () => markerEntered.resolve())
      return child
    } })
    const snapshotId = await seedSnapshot(captured)
    await holderEntered.promise
    const validation = runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      terminalShell: { executable: '/bin/bash', args: ['-c'] },
      capturedConfiguration: { fileChangeHooks: [
        { ...hook, sharedOutputs: ['dist/index'] }, { command: marker },
      ] },
    })
    try {
      await markerEntered.promise
      fs.renameSync(cwd, path.join(scratch, 'old checkout'))
      fs.mkdirSync(cwd)
    } finally {
      releaseHolder.resolve()
      await holder
    }
    expect((await validation)[0].value).toMatchObject({
      status: 'failed', assurance: 'none', attestedChecks: [], executionRefusal: { reason: 'stale-authority' },
    })
    expect(processes.calls.filter(call => call.executable !== 'git').map(call => call.argv.at(-1))).toEqual([marker])
    expect(captured.policyInputs.some(input => input.target.adapterOptions.phase === 'after')).toBe(false)
  })

  test('does not reuse trusted manifest inference from an older snapshot', async () => {
    const processes = createExecutionProcessRecorder({ reply: (executable, argv) => {
      if (executable !== 'git') return {}
      if (argv.includes('--show-toplevel')) return { stdout: `${cwd}\n` }
      if (argv.includes('rev-parse')) return { stdout: `${'a'.repeat(40)}\n` }
      if (argv.includes('status')) return { stdout: '?? package.json\0' }
      return {}
    } })
    const validate = async (script: string) => {
      fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ packageManager: 'bun@1.4.4', scripts: { [script]: 'inert-fixture' } }))
      const captured = host({ spawn: processes.spawn })
      const snapshotId = await seedSnapshot(captured)
      const result = await runTargetedValidation({
        cwd, snapshotId, files: ['src/a.ts'], executionContext: captured.context,
        capturedConfiguration: { autoFileChangeHooks: true, fileChangeHooks: [] },
      })
      expect(result[0].value).toMatchObject({ status: 'passed', attestedChecks: [{ kind: 'hook', command: `bun run '${script}'`, exitCode: 0 }] })
      return snapshotId
    }
    expect(await validate('typecheck')).not.toBe(await validate('lint'))
    expect(processes.calls.filter(call => call.executable !== 'git').map(call => call.argv.at(-1))).toEqual(["bun run 'typecheck'", "bun run 'lint'"])
  })

  test('rejects a confirmed host hook after worktree bytes change while it runs', async () => {
    const file = path.join(cwd, 'README.md')
    fs.writeFileSync(file, 'before\n')
    // Report the same membership on both passes; the changed bytes must matter.
    const git = createExecutionProcessRecorder({ reply: (_executable, argv) => {
      if (argv.includes('status')) return { stdout: '?? README.md\0' }
      if (argv.includes('--show-toplevel')) return { stdout: `${cwd}\n` }
      if (argv.includes('rev-parse')) return { stdout: `${'a'.repeat(40)}\n` }
      return {}
    } })
    const shell = createExecutionProcessRecorder({ autoClose: false })
    const started = Promise.withResolvers<void>()
    const captured = host({ spawn: (executable, argv, options) => {
      if (executable === 'git') return git.spawn(executable, argv, options)
      const child = shell.spawn(executable, argv, options)
      child.once('spawn', () => started.resolve())
      return child
    } })
    const snapshotId = await seedSnapshot(captured)
    const pending = runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], artifactKinds: ['tests'], executionContext: captured.context,
      capturedConfiguration: { fileChangeHooks: [hook] },
    })
    await started.promise
    try {
      expect(shell.calls[0].options.cwd).toBe(cwd)
      fs.writeFileSync(file, 'after!\n')
    } finally {
      shell.calls[0].finish()
    }
    expect((await pending)[0].value).toMatchObject({
      status: 'failed', assurance: 'none', snapshotId, summary: expect.stringContaining('worktree changed'),
      executedChecks: [{ kind: 'hook', hookName: hook.name, command: hook.command, exitCode: 0 }], attestedChecks: [],
    })
  })

  test.each(['denied', 'deadline-exhausted'] as const)('after snapshot preserves %s refusal and rejects passing hooks', async reason => {
    const manual = createControlledExecutionClock()
    const processes = recorder()
    const captured = host({
      ...manual, spawn: processes.spawn, actionLimit: { kind: 'finite', durationMs: 200 },
      authorize: input => input.target.adapterOptions.phase === 'after' && reason === 'denied'
        ? executionRefusal('denied', 'after snapshot denied')
        : { ok: true, basis: 'explicit-policy', decisionId: 'validation-refusal-control' },
    })
    const snapshotId = await seedSnapshot(captured)
    const output = await runTargetedValidation({
      cwd, snapshotId, files: ['README.md'], executionContext: captured.context,
      runHooks: async () => {
        if (reason === 'deadline-exhausted') manual.advance(200)
        return [{ type: 'json', value: [{ command: 'fixture validation', hookName: 'fixture', exitCode: 0 }] }]
      },
    })
    expect(output[0].value).toMatchObject({ status: 'failed', assurance: 'none', executionRefusal: { reason } })
    expect(output[0].value).toHaveProperty('summary', expect.stringContaining('could not be re-attested'))
    expect(captured.events.filter(event => event.phase === 'dispatched' && event.facts.branchId === 'bundle.snapshot-head')).toHaveLength(2)
  })
})

describe('runTargetedValidation', () => {
  const temporaryRoots: string[] = []

  afterEach(() => {
    for (const root of temporaryRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  const createRepository = (): string => {
    const cwd = fs.mkdtempSync(
      path.join(os.tmpdir(), 'openbuff-targeted-validation-'),
    )
    temporaryRoots.push(cwd)
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd, encoding: 'utf8' })
    expect(git('init').status).toBe(0)
    expect(git('config', 'user.email', 'test@example.com').status).toBe(0)
    expect(git('config', 'user.name', 'Openbuff Test').status).toBe(0)
    fs.writeFileSync(path.join(cwd, 'README.md'), '# Test\n')
    expect(git('add', '.').status).toBe(0)
    expect(git('commit', '-m', 'initial').status).toBe(0)
    return cwd
  }

  test('fails closed for a stale snapshot', async () => {
    const cwd = createRepository()
    const result = await runMediatedValidation({
      cwd,
      snapshotId: 'stale-snapshot',
      files: ['README.md'],
      artifactKinds: ['documentation'],
    })
    expect(result[0]).toMatchObject({
      type: 'json',
      value: { status: 'failed', assurance: 'none' },
    })
  })

  test('returns scoped evidence for the current snapshot', async () => {
    const cwd = createRepository()
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['README.md'],
      artifactKinds: ['documentation'],
    })
    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        schemaVersion: 1,
        snapshotId: bundleValue.snapshotId,
        files: ['README.md'],
        artifactKinds: ['documentation'],
      },
    })
  })

  test.skipIf(!fs.existsSync('/usr/bin/cc') || !fs.existsSync('/usr/bin/python3'))('joins a C producer and Python ABI consumer from their own roots', async () => {
    const cwd = createRepository()
    for (const dir of ['producer', 'consumer']) {
      fs.mkdirSync(path.join(cwd, dir))
      fs.writeFileSync(path.join(cwd, dir, 'abi-version'), '2\n')
    }
    fs.writeFileSync(path.join(cwd, 'producer', 'contract.c'),
      'int contract_version(void) { return 2; }\n')
    fs.writeFileSync(path.join(cwd, 'consumer', 'check.py'), [
      'import ctypes, subprocess, tempfile',
      'from pathlib import Path',
      'with tempfile.TemporaryDirectory() as directory:',
      '    library = Path(directory) / "contract.so"',
      '    subprocess.run(["/usr/bin/cc", "-shared", "-fPIC", "../producer/contract.c", "-o", str(library)], check=True)',
      '    assert ctypes.CDLL(str(library)).contract_version() == int(Path("abi-version").read_text())',
    ].join('\n'))
    const validate = async () => {
      const snapshot = await computeWorktreeSnapshotIdentity({ cwd, executionContext: capturedExecution(cwd) })
      if ('errorMessage' in snapshot) throw new Error(snapshot.errorMessage)
      return (await runMediatedValidation({
        cwd, snapshotId: snapshot.snapshotId,
        files: ['producer/abi-version'],
        capturedConfiguration: { fileChangeHooks: [
          { name: 'producer', root: 'producer', contractGroup: 'abi-v2', command: '/usr/bin/cc -fsyntax-only contract.c' },
          { name: 'consumer', root: 'consumer', contractGroup: 'abi-v2', command: '/usr/bin/python3 check.py' },
        ] },
      }))[0].value
    }
    expect(await validate()).toMatchObject({
      status: 'passed',
      contracts: [{ group: 'abi-v2', status: 'passed', checks: [
        { hookName: 'producer', validationRoot: 'producer', exitCode: 0 },
        { hookName: 'consumer', validationRoot: 'consumer', exitCode: 0 },
      ] }],
    })
    fs.writeFileSync(path.join(cwd, 'consumer', 'abi-version'), '1\n')
    expect(await validate()).toMatchObject({
      status: 'failed', attestedChecks: [], contracts: [{ group: 'abi-v2', status: 'failed' }],
    })
    fs.renameSync(path.join(cwd, 'consumer'), path.join(cwd, 'moved'))
    fs.symlinkSync('moved', path.join(cwd, 'consumer'), 'dir')
    expect(await validate()).toMatchObject({
      status: 'failed', attestedChecks: [], executionRefusal: { reason: 'unavailable' },
    })
  })

  test('accepts validation across a workspace-journal advance with no file change', async () => {
    // The snapshotId is content-keyed: a journal-only advance between the
    // bundle read and the validation call (the journal bumps on every
    // confirmed edit and conservatively on validation/hooks/terminal/
    // custom-tool calls) must NOT refuse the evidence — only real worktree
    // drift may.
    const cwd = createRepository()
    const initialWorkspace = createInitialWorkspaceState()
    const advancedWorkspace = advanceWorkspaceState(initialWorkspace, {
      source: 'test',
      actions: [
        {
          action: 'update',
          path: 'README.md',
          beforeHash: 'before',
          afterHash: 'after',
        },
      ],
    })
    const bundle = await getMediatedBundle({
      cwd,
      workspaceState: initialWorkspace,
    })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['README.md'],
      artifactKinds: ['documentation'],
      workspaceState: advancedWorkspace,
      runHooks: async () => [{ type: 'json', value: [] }],
    })
    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        snapshotId: bundleValue.snapshotId,
        workspaceRevision: advancedWorkspace.revision,
        workspaceSnapshotId: advancedWorkspace.snapshotId,
        status: 'skipped',
        assurance: 'reduced',
      },
    })
  })

  test('fails closed when a validation hook returns an execution error', async () => {
    const cwd = createRepository()
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }

    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['README.md'],
      runHooks: async () => [
        {
          type: 'json',
          value: [{ errorMessage: 'validator executable was unavailable' }],
        },
      ],
    })

    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        status: 'failed',
        assurance: 'none',
        summary: 'One or more targeted validation checks failed.',
      },
    })
  })

  test('forwards the diagnosticDelta injector to the hook executor', async () => {
    const cwd = createRepository()
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }
    let forwarded: unknown
    const diagnosticDelta = async () => ({ rejected: false as const })
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['README.md'],
      runHooks: async (hookParams) => {
        forwarded = hookParams.diagnosticDelta
        return [{ type: 'json', value: [] }]
      },
      diagnosticDelta,
    })
    expect(forwarded).toBe(diagnosticDelta)
    // An empty hook result classifies as skipped/reduced (the honest gate
    // semantics for zero executed checks), so the injector did not disturb
    // the existing status/assurance classification.
    expect(result[0]).toMatchObject({
      type: 'json',
      value: { status: 'skipped', assurance: 'reduced' },
    })
  })

  test('fails closed when the diagnostic-delta preflight rejects', async () => {
    const cwd = createRepository()
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }

    // The diagnostic_delta_rejected hook-result arm carries no
    // exitCode/errorMessage/permissionDenied — only the validationStatus — so
    // the failure predicate must match on the status itself.
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['src/index.ts'],
      runHooks: async () => [
        {
          type: 'json',
          value: [
            {
              hookName: 'diagnostic-delta',
              validationStatus: 'diagnostic_delta_rejected',
              newDiagnostics: [
                {
                  file: 'src/index.ts',
                  range: null,
                  severity: 'error',
                  code: '2304',
                  message: "Cannot find name 'foo'.",
                  command: 'tsc --noEmit',
                  source: 'typecheck',
                },
              ],
              fixIts: [],
            },
          ],
        },
      ],
    })

    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        status: 'failed',
        assurance: 'none',
        summary: 'One or more targeted validation checks failed.',
      },
    })
  })

  test.each([
    ['failed', 'failed', 'none'],
    ['cancelled', 'failed', 'none'],
    ['unavailable', 'failed', 'none'],
    ['incomplete', 'failed', 'none'],
    ['unknown', 'failed', 'none'],
  ] as const)(
    'retains diagnostic %s without inventing validation assurance',
    async (diagnosticStatus, status, assurance) => {
      const cwd = createRepository()
      const bundle = await getMediatedBundle({ cwd })
      const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
      if (!bundleValue || !('snapshotId' in bundleValue)) {
        throw new Error('Expected a change review bundle')
      }
      const diagnostic = {
        hookName: 'diagnostic-delta' as const,
        validationStatus: `diagnostic_delta_${diagnosticStatus}` as const,
        diagnosticStatus,
        observations: { basis: 'unknown' as const, reason: 'fixture' },
      }
      const result = await runMediatedValidation({
        cwd,
        snapshotId: bundleValue.snapshotId,
        files: ['README.md'],
        runHooks: async () => [
          {
            type: 'json',
            value: [
              { hookName: 'check', command: 'check', exitCode: 0 },
              diagnostic,
            ],
          },
        ],
      })

      expect(result[0]).toMatchObject({
        type: 'json',
        value: { status, assurance, results: [expect.anything(), diagnostic] },
      })
    },
  )

  test.each([
    [127, 'unavailable', 'failed', 'none'],
    [0, 'passed', 'passed', 'full'],
  ] as const)(
    'propagates actual hook diagnostic status for command exit %i',
    async (exitCode, diagnosticStatus, status, assurance) => {
      const cwd = createRepository()
      const bundle = await getMediatedBundle({ cwd })
      const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
      if (!bundleValue || !('snapshotId' in bundleValue)) {
        throw new Error('Expected a change review bundle')
      }
      const result = await runMediatedValidation({
        cwd,
        snapshotId: bundleValue.snapshotId,
        files: ['src/a.ts'],
        capturedConfiguration: {
          autoFileChangeHooks: false,
          fileChangeHooks: [{ name: 'check', command: 'check' }],
        },
        diagnosticPreflightEnabled: true,
        diagnosticDelta: (params) => preflightDiagnosticDelta({
          ...params,
          applyEdit: () => {},
          runCommand: async () => ({ exitCode }),
        }),
        runHooks: (params) => runFileChangeHooks({
          ...params,
          runCommand: async () => [{
            type: 'json',
            value: { command: 'check', exitCode: 0, stdout: '', stderr: '' },
          }],
        }),
      })
      expect(result[0]).toMatchObject({
        type: 'json',
        value: {
          status,
          assurance,
          executedChecks: [
            { kind: 'hook', hookName: 'check', command: 'check', exitCode: 0 },
            ...(exitCode === 0 ? [{ kind: 'diagnostic-delta' }] : []),
          ],
          attestedChecks: exitCode === 0 ? [
            { kind: 'hook', hookName: 'check', command: 'check', exitCode: 0 },
            { kind: 'diagnostic-delta' },
          ] : [],
          results: expect.arrayContaining([expect.objectContaining({
            hookName: 'diagnostic-delta',
            diagnosticStatus,
            validationStatus: `diagnostic_delta_${diagnosticStatus}`,
            observations: expect.objectContaining({ basis: 'before_after' }),
          })]),
        },
      })
    },
  )

  test('skips the after-bundle semgrep rescan when a securityScanRunner is provided', async () => {
    const cwd = createRepository()
    // A scannable source file with a baseline commit is required so the
    // before-bundle actually runs the semgrep scan (otherwise it is skipped
    // for no-source-files / no-baseline-commit and the assertion is vacuous).
    const git = (...args: string[]) =>
      spawnSync('git', args, { cwd, encoding: 'utf8' })
    fs.writeFileSync(path.join(cwd, 'app.py'), 'print("one")\n')
    expect(git('add', '.').status).toBe(0)
    expect(git('commit', '-m', 'add app').status).toBe(0)
    fs.writeFileSync(path.join(cwd, 'app.py'), 'print("two")\n')
    // A real scan already ran inside the before-bundle (through the injected
    // hermetic runner); the after-bundle must not re-run it (snapshot-drift
    // detection only consults the snapshotId).
    let scanCalls = 0
    const securityScanRunner: SemgrepRunner = async (argv) => {
      scanCalls += 1
      if (argv[0] === '--version') {
        return { exitCode: 0, stdout: '1.45.0\n', stderr: '' }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          version: '2.1.0',
          runs: [{ tool: { driver: { name: 'semgrep' } }, results: [] }],
        }),
        stderr: '',
      }
    }
    const bundle = await getMediatedBundle({ cwd, securityScanRunner })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }
    const runnerCallsAfterPreBundle = scanCalls
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['app.py'],
      runHooks: async () => [{ type: 'json', value: [] }],
    })
    expect(result[0]).toMatchObject({
      type: 'json',
      value: { status: 'skipped', assurance: 'reduced' },
    })
    // The after-bundle semgrep rescan was skipped: no runner invocations
    // beyond the pre-bundle call's own probe + scan (a re-scan would add at
    // least one more invocation, since the probe is cached per cwd).
    expect(scanCalls).toBe(runnerCallsAfterPreBundle)
  })

  test('rejects evidence with the drift summary for a genuine worktree change', async () => {
    const cwd = createRepository()
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }

    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundleValue.snapshotId,
      files: ['README.md'],
      runHooks: async () => {
        // REAL drift: a new untracked file changes the content-keyed
        // identity, so the drift arm — not the re-attestation arm — fires.
        fs.writeFileSync(path.join(cwd, 'drift.txt'), 'drift\n')
        return [{ type: 'json', value: [] }]
      },
    })

    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        status: 'failed',
        assurance: 'none',
        snapshotId: bundleValue.snapshotId,
        summary:
          'Validation evidence rejected because the worktree changed during validation.',
      },
    })
  })

  test('reports a post-validation identity failure as a re-attestation error, not drift', async () => {
    // (reliability: after-identity-error-reported-as-drift) The after-pass
    // identity recomputation can fail with NO worktree change — e.g. an
    // unreadable identity-listed file rejecting inside hashIdentityFileBytes
    // — and must not be reported as a worktree mutation. chmod-ing a mode-000
    // UNTRACKED file keeps every git spawn healthy (status never reads
    // untracked bytes), so only the identity read fails. POSIX-only (chmod is
    // a real permission gate there); skipped when running as root, which
    // opens mode-000 files regardless.
    if (process.platform === 'win32') return
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return
    }
    const cwd = createRepository()
    fs.writeFileSync(path.join(cwd, 'notes.txt'), 'notes\n')
    const bundle = await getMediatedBundle({ cwd })
    const bundleValue = bundle[0]?.type === 'json' ? bundle[0].value : undefined
    if (!bundleValue || !('snapshotId' in bundleValue)) {
      throw new Error('Expected a change review bundle')
    }
    const notes = path.join(cwd, 'notes.txt')
    try {
      const result = await runMediatedValidation({
        cwd,
        snapshotId: bundleValue.snapshotId,
        files: ['notes.txt'],
        runHooks: async () => {
          // Between the before/after identity passes: make the identity file
          // unreadable without touching any tracked content, so the after
          // recomputation fails over a byte-identical worktree.
          fs.chmodSync(notes, 0o000)
          return [{ type: 'json', value: [] }]
        },
      })
      const value = result[0]?.type === 'json' ? result[0].value : undefined
      expect(value).toMatchObject({
        status: 'failed',
        assurance: 'none',
        snapshotId: bundleValue.snapshotId,
      })
      const summary = (value as { summary: string }).summary
      // The failure is attributed to the failed re-attestation with the
      // reason surfaced — never to a worktree mutation that did not happen.
      expect(summary).toContain('could not be re-attested')
      expect(summary).toContain('EACCES')
      expect(summary).not.toContain('worktree changed')
    } finally {
      fs.chmodSync(notes, 0o644)
    }
  })

  test('rejects passing hook evidence after an equal-length untracked tail edit', async () => {
    const cwd = createRepository()
    const file = path.join(cwd, 'tail.txt')
    const prefix = 'x'.repeat(1024 * 1024 + 128)
    fs.writeFileSync(file, `${prefix}before\n`)
    const bundle = (await getMediatedBundle({ cwd }))[0]
    if (bundle?.type !== 'json' || !('snapshotId' in bundle.value)) {
      throw new Error('Expected complete before snapshot')
    }
    const beforeSize = fs.statSync(file).size
    let hooksRan = false
    const result = await runMediatedValidation({
      cwd,
      snapshotId: bundle.value.snapshotId,
      files: ['tail.txt'],
      runHooks: async () => {
        hooksRan = true
        fs.writeFileSync(file, `${prefix}after!\n`)
        return [
          {
            type: 'json',
            value: [{ exitCode: 0, command: 'true', hookName: 'test' }],
          },
        ]
      },
    })
    expect(hooksRan).toBe(true)
    expect(fs.statSync(file).size).toBe(beforeSize)
    expect(result[0]).toMatchObject({
      type: 'json',
      value: {
        status: 'failed',
        assurance: 'none',
        summary:
          'Validation evidence rejected because the worktree changed during validation.',
        results: [{ exitCode: 0, command: 'true', hookName: 'test' }],
      },
    })
  })

  test('refuses validation before hooks when status membership overflows', async () => {
    // Overflow is unavailable evidence, rather than a partial snapshot ID.
    // POSIX-only: the deep paths below exceed Windows MAX_PATH.
    if (process.platform === 'win32') return
    const cwd = createRepository()
    // One deep directory (a single recursive mkdir) stretches every
    // porcelain line to ~790 bytes, so 5500 untracked files push the
    // listing past the 4MB spawn cap while every path stays under the
    // common 1024-byte PATH_MAX.
    const deepDir = Array.from(
      { length: 4 },
      (_, i) => `d${'x'.repeat(190)}${i}`,
    ).join('/')
    fs.mkdirSync(path.join(cwd, deepDir), { recursive: true })
    const fileCount = 5500
    for (let i = 0; i < fileCount; i++) {
      fs.writeFileSync(
        path.join(cwd, deepDir, `f-${String(i).padStart(4, '0')}.txt`),
        'x\n',
      )
    }
    // Pin the regime: the listing exceeds the production spawn cap, so the
    // file deleted below falls past the retained identity prefix.
    const capped = await runMediatedGitBounded(
      ['status', '--porcelain', '-uall'],
      cwd,
      undefined,
      { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024 },
    )
    expect(capped.exitCode).toBe(0)
    expect(capped.stdoutTotalBytes).toBeGreaterThan(4 * 1024 * 1024)

    expect((await getMediatedBundle({ cwd }))[0]).toMatchObject({
      type: 'json',
      value: {
        errorMessage:
          'Git status exceeds identity membership limit; complete review files are unavailable.',
      },
    })
    let hooksRan = false
    const result = await runMediatedValidation({
      cwd,
      snapshotId: 'unavailable',
      files: ['README.md'],
      runHooks: async () => {
        hooksRan = true
        return [{ type: 'json', value: [] }]
      },
    })
    expect(hooksRan).toBe(false)
    expect(result[0]).toMatchObject({
      type: 'json',
      value: { status: 'failed', assurance: 'none' },
    })
  })
})
