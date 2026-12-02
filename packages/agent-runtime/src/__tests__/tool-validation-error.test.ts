import z from 'zod/v4'

import { MAX_TRANSPORT_SAFE_PAYLOAD_BYTES } from '@codebuff/common/actions'
import { TEST_AGENT_RUNTIME_IMPL } from '@codebuff/common/testing/impl/agent-runtime'
import { committedMutationFixture } from '@codebuff/common/testing/fixtures/file-mutation'
import { createMockFs } from '@codebuff/common/testing/mocks/filesystem'
import { __resetReadFilesSelectorRepairStatsForTest } from '@codebuff/common/tools/params/tool/read-files'
import { MAX_TRUNCATION_RECOVERY_BYTES } from '@codebuff/common/tools/params/utils'
import {
  buildFileMutationResultFromReceiptV1,
  buildReadFilesResultV1,
  fileMutationResultV1Schema,
  getConfirmedAppliedActionsV1,
} from '@codebuff/common/tools/results/filesystem'
import { getInitialSessionState } from '@codebuff/common/types/session-state'
import { promptSuccess } from '@codebuff/common/util/error'
import {
  encodeReadCapabilityToken,
  getContentHash,
} from '@codebuff/common/util/content-hash'
import { jsonToolResult } from '@codebuff/common/util/messages'
import { beforeEach, describe, expect, it } from 'bun:test'
import { getCustomToolDefinition } from '../../../../sdk/src/custom-tool'
import { handleToolCall } from '../../../../sdk/src/run'

import { mockFileContext } from './test-utils'
import { processStream } from '../tools/stream-parser'
import {
  markEditRequiresFreshRead,
  strictEditAuthorizationError,
} from '../tools/handlers/tool/edit-read-state'
import type { FileProcessingState } from '../tools/handlers/tool/write-file'
import {
  __resetToolArgNormalizationStatsForTest,
  buildSpawnAgentsHandlerFailureOutput,
  buildUnavailableToolMessage,
  executeToolCall,
  getToolArgNormalizationStats,
  normalizeNativeToolOutput,
  parseRawCustomToolCall,
  parseRawToolCall,
} from '../tools/tool-executor'

import type { AgentTemplate } from '../templates/types'
import type {
  AgentRuntimeDeps,
  AgentRuntimeScopedDeps,
} from '@codebuff/common/types/contracts/agent-runtime'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { StreamChunk } from '@codebuff/common/types/contracts/llm'
import type {
  AssistantMessage,
  ToolMessage,
} from '@codebuff/common/types/messages/codebuff-message'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

// Minimal recording logger for asserting logger.debug telemetry emissions
// from parseRawToolCall (this file has no existing logger convention to
// reuse). Typed against the Logger contract — no `any` casts. Only debug
// payloads are recorded because that is the channel the repair diagnostics
// ride.
function createRecordingLogger(): {
  logger: Logger
  debugPayloads: unknown[]
} {
  const debugPayloads: unknown[] = []
  const logger: Logger = {
    debug: (data) => {
      debugPayloads.push(data)
    },
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  }
  return { logger, debugPayloads }
}

// Shape guard for the read_files selector-repair telemetry payload: other
// debug emissions on the same logger (e.g. recordUnserialize's
// { toolName, kind }) never carry `repairedKinds`, so filtering by this
// shape isolates the selector-repair diagnostic without counting unrelated
// debug calls.
function isSelectorRepairTelemetry(data: unknown): data is {
  toolName: string
  toolCallId: string
  repairedKinds: Record<string, number>
} {
  return (
    data !== null &&
    typeof data === 'object' &&
    !Array.isArray(data) &&
    'repairedKinds' in data
  )
}

describe('tool validation error handling', () => {
  let agentRuntimeImpl: AgentRuntimeDeps & AgentRuntimeScopedDeps

  beforeEach(() => {
    agentRuntimeImpl = { ...TEST_AGENT_RUNTIME_IMPL, sendAction: () => {} }
  })

  it('builds terminal spawn reports when validation fails after publication', () => {
    // MIGRATION: the spawn-failure `errorMessage` contract changed. It no
    // longer interpolates the underlying handler error message (the retired
    // format was `Agent spawn failed: <error message>`); it is now the static,
    // leak-safe string asserted below. The underlying error is still logged
    // via logger.warn in executeToolCall. See the migration note on
    // buildSpawnAgentsHandlerFailureOutput in tool-executor.ts.
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'editor' }] },
      new Error('Editor agent requires a concrete implementation brief'),
    )

    expect(output[0]).toMatchObject({
      type: 'json',
      value: [
        {
          agentType: 'editor',
          agentName: 'editor',
          value: {
            errorMessage:
              'Agent spawn failed because the handler could not validate the request.',
          },
        },
      ],
    })
    // The underlying handler error message must NOT leak into the
    // agent-visible output (regression guard for the retired format).
    expect(JSON.stringify(output)).not.toContain('Original params value')
  })

  it('includes a sanitized per-agent recoveryHint alongside the static failure string', () => {
    const validationError = new Error(
      'Invalid params for agent basher: Missing required: command\n\nExact params contract (from the child agent schema): {"type":"object","required":["command"]}\nPreserve params field names exactly.\n\nRecovery: spawn Basher with { "agent_type": "basher", "params": { "command": "<shell command>" } }.\n\nOriginal params value:\n{"secret":"should-never-appear"}',
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'basher', params: {} }] },
      validationError,
    )

    // NOTE: do not use toMatchObject with asymmetric matchers here. Bun's
    // toMatchObject mutates the received object (replaces a matched string
    // with {}), which would flatten recoveryHint before the serialized
    // assertions below. Assert via direct property reads instead.
    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          agentType: string
          agentName: string
          value: { errorMessage: string; recoveryHint: unknown }
        }>
      }
    ).value[0]
    expect(report.agentType).toBe('basher')
    expect(report.agentName).toBe('basher')
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    expect(typeof report.value.recoveryHint).toBe('string')
    expect(report.value.recoveryHint as string).toContain(
      'Missing required: command',
    )
    const serialized = JSON.stringify(output)
    expect(serialized).toContain('Exact params contract')
    expect(serialized).toContain('Recovery:')
    // Raw internals never leak: original values and stack-adjacent detail stay log-only.
    expect(serialized).not.toContain('should-never-appear')
    expect(serialized).not.toContain('Original params value')
  })

  it('surfaces a bounded, sanitized validationIssues list from a Zod-shaped error', () => {
    // Spawn params actually fail as a Zod issue LIST, which the message-text
    // recoveryHint allowlist cannot see. The structural channel must carry the
    // failing field paths + messages so the parent learns WHICH field was
    // wrong instead of only the static failure string.
    const zodShaped = Object.assign(new Error('Validation failed'), {
      issues: [
        {
          path: ['agents', 0, 'params', 'command'],
          message: 'Invalid input: expected string, received undefined',
        },
        {
          path: [],
          message: 'Too small:\n  expected string to have >=1 characters',
        },
        // Non-string message and non-array path are dropped / defaulted, never
        // stringified into the payload.
        { path: ['agents', 0, 'params', 'secret'], message: 42 },
      ],
    })
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'basher', params: {} }] },
      zodShaped,
    )

    const report = (
      output[0] as unknown as {
        value: Array<{
          agentType: string
          agentName: string
          value: {
            errorMessage: string
            recoveryHint?: unknown
            validationIssues?: Array<{ path: string; message: string }>
          }
        }>
      }
    ).value[0]

    // The stable machine-readable marker is unchanged.
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    expect(report.value.validationIssues).toEqual([
      {
        path: 'agents.0.params.command',
        message: 'Invalid input: expected string, received undefined',
      },
      {
        path: '',
        message: 'Too small: expected string to have >=1 characters',
      },
    ])
    // Both diagnostic channels can ride together without clobbering the marker.
    expect(typeof report.value.recoveryHint).toBe('string')
    expect(report.value.recoveryHint as string).toContain('Validation failed')
  })

  it('omits validationIssues entirely when the error is not issue-shaped', () => {
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'editor' }] },
      new Error('terminal bridge disconnected'),
    )
    const report = (
      output[0] as unknown as {
        value: Array<{ value: Record<string, unknown> }>
      }
    ).value[0]

    // No `undefined` ever enters the JSON payload: the key is absent, not
    // present-with-undefined.
    expect(Object.hasOwn(report.value, 'validationIssues')).toBe(false)
    expect(Object.hasOwn(report.value, 'recoveryHint')).toBe(false)
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed while processing the request. The underlying error was logged.',
    )
    expect(JSON.stringify(output)).not.toContain('terminal bridge disconnected')
  })

  it('bounds the validationIssues entry count and per-string length', () => {
    const issues = Array.from({ length: 30 }, (_, index) => ({
      path: ['agents', 0, 'params', `field${index}`],
      message: `expected ${'x'.repeat(4_000)}`,
    }))
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'basher', params: {} }] },
      Object.assign(new Error('Validation failed'), { issues }),
    )
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: { validationIssues?: Array<{ path: string; message: string }> }
        }>
      }
    ).value[0]
    const reported = report.value.validationIssues ?? []

    // Small fixed count and a short per-string ceiling keep the payload bounded.
    expect(reported).toHaveLength(20)
    for (const issue of reported) {
      expect(typeof issue.path).toBe('string')
      expect(issue.message.length).toBeLessThanOrEqual(
        300 + '...[truncated]'.length,
      )
    }
  })

  it('extends the recovery-hint allowlist to Zod-style text without weakening redaction', () => {
    const validationError = new Error(
      'Unrecognized key: "expectedHash"\n\nOriginal params value:\n{"secret":"should-never-appear"}',
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: [{ agent_type: 'edit-transaction' }] },
      validationError,
    )
    const serialized = JSON.stringify(output)

    // The widened allowlist now qualifies plain Zod wording...
    expect(serialized).toContain('Unrecognized key')
    // ...while the security boundary still strips the raw params section.
    expect(serialized).not.toContain('should-never-appear')
    expect(serialized).not.toContain('Original params value')
  })

  it('flags a transport-truncated serialized agents string and keeps the zod guidance alongside the honest truncation hint', () => {
    // A serialized `agents` array cut in transport: the repair layer
    // fail-closed passes the string through, so zod's residue
    // ("expected object, received string") fires alongside the truncation
    // signature. The failure output must carry BOTH — the actionable zod
    // guidance the model can act on, plus the honest structural-incompleteness
    // classification — never a hint that claims the payload cannot be a
    // shape error.
    const zodShapedError = Object.assign(
      new Error('agents[0]: expected object, received string'),
      {
        issues: [
          {
            path: ['agents', 0],
            message: 'Invalid input: expected object, received string',
          },
        ],
      },
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      {
        agents:
          '[{"agent_type": "basher", "prompt": "Run tests", "params": {"command":',
      },
      zodShapedError,
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: {
            errorMessage: string
            recoveryHint?: string
            truncated?: boolean
            validationIssues?: Array<{ path: string; message: string }>
          }
        }>
      }
    ).value[0]

    expect(report.value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    expect(report.value.truncated).toBe(true)
    const hint = report.value.recoveryHint ?? ''
    // The error-derived zod guidance is PRESERVED, not replaced.
    expect(hint).toContain('agents[0]: expected object, received string')
    // The honest truncation classification is APPENDED after it.
    expect(hint).toContain('structurally incomplete')
    expect(hint).toContain('cut in transport')
    expect(hint).toContain(
      'resending the identical payload will fail identically',
    )
    expect(hint).toContain(
      'If the JSON is malformed, fix the structure per the issues above.',
    )
    // The truncation hint always survives in full at the tail of the combined
    // hint (the BASE hint is capped, never the combination).
    expect(
      hint.endsWith(
        'If the JSON is malformed, fix the structure per the issues above.',
      ),
    ).toBe(true)
    // The combined hint stays within SPAWN_RECOVERY_HINT_MAX_CHARS.
    expect(hint.length).toBeLessThanOrEqual(2_000)
    // validationIssues keep their existing contract alongside the new key.
    expect(report.value.validationIssues).toEqual([
      {
        path: 'agents.0',
        message: 'Invalid input: expected object, received string',
      },
    ])
    // No payload content leaks into the hint or anywhere else.
    expect(JSON.stringify(output)).not.toContain('Run tests')
  })

  it('keeps the zod guidance alongside the truncation hint for a malformed unbalanced fragment array', () => {
    // The truncation signature is shared by transport cuts AND genuinely
    // malformed payloads (missing/mismatched closers). A zod-shaped error on
    // the latter must still surface BOTH channels: the actionable zod guidance
    // and the honest truncation classification — the retired hint claimed the
    // payload was "NOT a shape error", steering the model away from the JSON
    // fix it could make.
    const fragments = JSON.stringify([
      { agent_type: 'basher', prompt: 'Run tests' },
    ])
      .slice(0, -2)
      .split(',')
    const zodShapedError = Object.assign(
      new Error('agents[0]: expected object, received string'),
      {
        issues: [
          {
            path: ['agents', 0],
            message: 'Invalid input: expected object, received string',
          },
        ],
      },
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: fragments },
      zodShapedError,
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: {
            recoveryHint?: string
            truncated?: boolean
            validationIssues?: Array<{ path: string; message: string }>
          }
        }>
      }
    ).value[0]

    expect(report.value.truncated).toBe(true)
    const hint = report.value.recoveryHint ?? ''
    // BOTH channels ride together: the zod guidance first...
    expect(hint).toContain('agents[0]: expected object, received string')
    // ...the honest truncation classification appended after it.
    expect(hint).toContain('structurally incomplete')
    expect(hint).toContain(
      'If the JSON is malformed, fix the structure per the issues above.',
    )
    expect(
      hint.indexOf('agents[0]: expected object, received string'),
    ).toBeLessThan(hint.indexOf('structurally incomplete'))
    // The combined hint stays bounded.
    expect(hint.length).toBeLessThanOrEqual(2_000)
    expect(report.value.validationIssues).toEqual([
      {
        path: 'agents.0',
        message: 'Invalid input: expected object, received string',
      },
    ])
    // No payload content leaks into the hint or anywhere else.
    expect(JSON.stringify(output)).not.toContain('Run tests')
  })

  it('flags a comma-split fragment array as transport truncation even without an error-derived hint', () => {
    // Transport tokenized a truncated stringified array on every comma; the
    // rejoined fragments carry the truncation signature (mirrors
    // repairCommaSplitFragments in common). The truncation hint fires even
    // though the non-validation error produced no error-derived hint.
    const fragments = JSON.stringify([
      {
        agent_type: 'file-picker',
        prompt: 'Find files about authentication and sessions',
      },
    ])
      .slice(0, -2)
      .split(',')
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: fragments },
      new Error('terminal bridge disconnected'),
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: {
            errorMessage: string
            recoveryHint?: string
            truncated?: boolean
          }
        }>
      }
    ).value[0]

    expect(report.value.truncated).toBe(true)
    expect(report.value.recoveryHint ?? '').toContain('cut in transport')
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    // Static hint only: no fragment content leaks into the output.
    expect(JSON.stringify(output)).not.toContain('authentication')
  })

  it('emits exactly one report for a multi-fragment truncated array instead of one per fragment', () => {
    // A comma-split fragment array classified 'transport-truncated' is ONE
    // serialized payload tokenized on commas, so the failure output must
    // carry EXACTLY ONE 'unknown'-typed report (not 12 identical copies each
    // carrying the same hint). Normal agent arrays keep one report per entry.
    const fragments = Array.from(
      { length: 12 },
      (_unused, index) => `{"agent_type": "agent-${index}"`,
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: fragments },
      new Error('terminal bridge disconnected'),
    )

    expect(output[0]?.type).toBe('json')
    const reports = (
      output[0] as unknown as {
        value: Array<{
          agentType: string
          agentName: string
          value: {
            errorMessage: string
            recoveryHint?: string
            truncated?: boolean
          }
        }>
      }
    ).value

    expect(reports).toHaveLength(1)
    expect(reports[0].agentType).toBe('unknown')
    expect(reports[0].agentName).toBe('unknown')
    expect(reports[0].value.truncated).toBe(true)
    expect(reports[0].value.recoveryHint ?? '').toContain(
      'structurally incomplete',
    )
    expect(reports[0].value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    // No fragment content leaks into the static hint or anywhere else.
    expect(JSON.stringify(output)).not.toContain('agent-0')
  })

  it('emits one combined report with both the zod guidance and the truncation hint for a malformed fragment array (F1+F2)', () => {
    // Combined coverage for the two truncation repairs (never previously
    // exercised together): a comma-split fragment array whose rejoined form
    // is unbalanced JSON, paired with a zod-shaped error. BOTH behaviors
    // must hold on the SAME failure output — the fragment array collapses to
    // EXACTLY ONE report (F2), and that single report keeps the actionable
    // zod guidance AND appends the honest structural-incompleteness
    // classification (F1) instead of discarding the zod guidance.
    const fragments = JSON.stringify([
      { agent_type: 'basher', prompt: 'Run tests' },
    ])
      .slice(0, -2)
      .split(',')
    const zodShapedError = Object.assign(
      new Error('agents[0]: expected object, received string'),
      {
        issues: [
          {
            path: ['agents', 0],
            message: 'Invalid input: expected object, received string',
          },
        ],
      },
    )
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: fragments },
      zodShapedError,
    )

    expect(output[0]?.type).toBe('json')
    const reports = (
      output[0] as unknown as {
        value: Array<{
          agentType: string
          agentName: string
          value: {
            errorMessage: string
            recoveryHint?: string
            truncated?: boolean
            validationIssues?: Array<{ path: string; message: string }>
          }
        }>
      }
    ).value

    // F2: ONE report for the whole tokenized payload, 'unknown'-typed.
    expect(reports).toHaveLength(1)
    expect(reports[0].agentType).toBe('unknown')
    expect(reports[0].agentName).toBe('unknown')
    expect(reports[0].value.truncated).toBe(true)
    expect(reports[0].value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    // F1: the zod guidance is PRESERVED and the truncation hint APPENDED
    // after it, so both channels ride on the single combined report.
    const hint = reports[0].value.recoveryHint ?? ''
    expect(hint).toContain('expected object, received string')
    expect(hint).toContain('structurally incomplete')
    expect(hint.indexOf('expected object, received string')).toBeLessThan(
      hint.indexOf('structurally incomplete'),
    )
    // The combined hint stays within SPAWN_RECOVERY_HINT_MAX_CHARS.
    expect(hint.length).toBeLessThanOrEqual(2_000)
    // validationIssues keep their existing contract on the combined shape.
    expect(reports[0].value.validationIssues).toEqual([
      {
        path: 'agents.0',
        message: 'Invalid input: expected object, received string',
      },
    ])
    // No fragment content leaks into the hint or anywhere else.
    expect(JSON.stringify(output)).not.toContain('Run tests')
  })

  it('classifies an over-cap fragment array without setting the truncation flag (pre-join length cap)', () => {
    // 64 entries of 2,000 chars each: the joined length (128,063) exceeds
    // MAX_TRUNCATION_REJOINED_LENGTH (65,536), so the pre-join length
    // accounting fails closed BEFORE join() ever allocates — no truncated
    // flag and no truncation hint, exactly like any other unclassifiable
    // payload.
    const fragments = Array.from({ length: 64 }, () => 'x'.repeat(2_000))
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: fragments },
      new Error('terminal bridge disconnected'),
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: {
            errorMessage: string
            recoveryHint?: string
            truncated?: boolean
          }
        }>
      }
    ).value[0]

    expect(report.value.truncated).toBeUndefined()
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed while processing the request. The underlying error was logged.',
    )
    // The non-validation error yields no error-derived hint, so the report
    // carries no recoveryHint at all for the unclassifiable array.
    expect(report.value.recoveryHint).toBeUndefined()
  })

  it('appends the auto-decode clarification to an existing hint for a decoded stringified array', () => {
    // The stringified array parses cleanly, so the preprocess layer
    // auto-decoded it before validation and the spawn failed for a real
    // params reason. The error-derived hint survives with one bounded
    // clarifying sentence appended, and no `truncated` key is added.
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: JSON.stringify([{ agent_type: 'basher', params: {} }]) },
      new Error(
        'Invalid params for agent basher: Missing required: command. Recovery: spawn Basher with a command param.',
      ),
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{
          value: { recoveryHint?: string; truncated?: boolean }
        }>
      }
    ).value[0]

    expect(Object.hasOwn(report.value, 'truncated')).toBe(false)
    const hint = report.value.recoveryHint ?? ''
    expect(hint).toContain('Missing required: command')
    expect(hint).toContain('Recovery:')
    expect(hint).toContain(
      'auto-decoded before validation and is not itself a failure cause',
    )
    expect(hint).toContain('the issues above are the real cause')
    // The combined hint stays bounded.
    expect(hint.length).toBeLessThanOrEqual(2_000 + '...[truncated]'.length)
  })

  it('keeps the auto-decode clarification when the error-derived hint is already at the cap', () => {
    // Regression (spawn-stringified-note-truncated-at-cap): the sanitized
    // base hint can already sit at exactly SPAWN_RECOVERY_HINT_MAX_CHARS —
    // the canonical long-zod-issue shape — and the branch used to cap the
    // COMBINED string, slicing the appended clarifying sentence off in
    // precisely the case it exists for. The base hint is capped instead, so
    // the note always survives within the same 2_000-char bound.
    const prefix = 'Validation failed '
    const atCap = `${prefix}${'a'.repeat(2_000 - prefix.length)}`
    expect(atCap.length).toBe(2_000)
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: JSON.stringify([{ agent_type: 'basher', params: {} }]) },
      new Error(atCap),
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{ value: { recoveryHint?: string } }>
      }
    ).value[0]

    const hint = report.value.recoveryHint ?? ''
    // The clarifying note survives at the tail of the capped hint, in full.
    expect(hint).toContain(
      'auto-decoded before validation and is not itself a failure cause',
    )
    expect(hint).toContain('the issues above are the real cause')
    expect(hint.endsWith('the issues above are the real cause.')).toBe(true)
    // The error-derived prefix and its truncation marker survive too...
    expect(hint).toContain('Validation failed')
    expect(hint).toContain('...[truncated]')
    // ...and the combined hint stays within the same bound as before.
    expect(hint.length).toBeLessThanOrEqual(2_000)
  })

  it('does not fabricate a hint for a decoded stringified array when the error has none', () => {
    const output = buildSpawnAgentsHandlerFailureOutput(
      { agents: JSON.stringify([{ agent_type: 'editor' }]) },
      new Error('terminal bridge disconnected'),
    )

    const report = (
      output[0] as unknown as {
        value: Array<{ value: Record<string, unknown> }>
      }
    ).value[0]

    // No `truncated` flag (nothing was cut) and no fabricated hint: the keys
    // stay absent, never present-with-undefined.
    expect(Object.hasOwn(report.value, 'truncated')).toBe(false)
    expect(Object.hasOwn(report.value, 'recoveryHint')).toBe(false)
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed while processing the request. The underlying error was logged.',
    )
  })

  it('does not flag legitimate string arrays as transport truncation', () => {
    // Legitimate string arrays (prompts-style prose, bracket-prefixed
    // labels) rejoin to balanced payloads, which detectTransportTruncation
    // rejects, so the classifier stays silent and the error-derived hint
    // passes through unchanged.
    for (const agents of [
      ['find the auth files', 'run the tests'],
      ['[draft]', '[final]'],
    ]) {
      const output = buildSpawnAgentsHandlerFailureOutput(
        { agents },
        new Error('agents[0]: expected object, received string'),
      )
      const report = (
        output[0] as unknown as {
          value: Array<{
            value: { recoveryHint?: string; truncated?: boolean }
          }>
        }
      ).value[0]

      expect(Object.hasOwn(report.value, 'truncated')).toBe(false)
      const hint = report.value.recoveryHint ?? ''
      expect(hint).toContain('expected object, received string')
      expect(hint).not.toContain('cut in transport')
    }
  })

  it('no-ops the truncation classifier when the agents field is absent', () => {
    const output = buildSpawnAgentsHandlerFailureOutput(
      {},
      new Error('terminal bridge disconnected'),
    )

    expect(output[0]?.type).toBe('json')
    const report = (
      output[0] as unknown as {
        value: Array<{ agentType: string; value: Record<string, unknown> }>
      }
    ).value[0]

    // The empty-agents `[{}]` fallback report carries only the static marker.
    expect(report.agentType).toBe('unknown')
    expect(Object.hasOwn(report.value, 'truncated')).toBe(false)
    expect(Object.hasOwn(report.value, 'recoveryHint')).toBe(false)
    expect(report.value.errorMessage).toBe(
      'Agent spawn failed while processing the request. The underlying error was logged.',
    )
  })

  it('preserves basher extractedLines as control-plane output', async () => {
    const { normalizeSpawnedAgentOutput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const extractedLines = Array.from(
      { length: 80 },
      (_, index) => `failure line ${index + 1}: Expected x Received y`,
    )
    const output = normalizeSpawnedAgentOutput(
      {
        type: 'structuredOutput',
        value: {
          command: 'bun test',
          requestedSummary: 'Report failures',
          message: extractedLines.join('\n'),
          extractedLines,
        },
      },
      'basher',
    )
    const serialized = JSON.stringify(output)
    // Control-plane extracts survive compaction verbatim within the 256k bound.
    expect(serialized.length).toBeLessThanOrEqual(256_000)
    const roundTripped =
      output?.value?.extractedLines ?? output?.extractedLines ?? []
    expect(Array.isArray(roundTripped)).toBe(true)
    expect(roundTripped).toHaveLength(80)
    expect(roundTripped[0]).toContain('failure line 1')
  })

  const testAgentTemplate: AgentTemplate = {
    id: 'test-agent',
    displayName: 'Test Agent',
    spawnerPrompt: 'Test agent',
    model: 'claude-3-5-sonnet-20241022',
    inputSchema: {},
    outputMode: 'structured_output',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: ['spawn_agents', 'end_turn'],
    spawnableAgents: [],
    systemPrompt: 'Test system prompt',
    instructionsPrompt: 'Test instructions',
    stepPrompt: 'Test step prompt',
  }

  it('preserves canonical output, translates legacy mutations, and rejects malformed output', () => {
    const validOutput = jsonToolResult(
      fileMutationResultV1Schema.parse({
        kind: 'file_mutation_result',
        version: 1,
        operationId: 'valid-operation',
        outcome: 'unconfirmed',
        actions: [],
        authorityTier: null,
        errors: [],
        freshCapabilities: [],
      }),
    )
    const valid = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'call-valid',
      output: validOutput,
    })
    expect(valid).toEqual({ valid: true, output: validOutput, issues: [] })

    const legacy = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'call-legacy',
      output: jsonToolResult({
        file: 'src/a.ts',
        message: 'Updated src/a.ts',
      }),
    })
    expect(legacy.valid).toBe(true)
    expect(legacy.output[0]).toEqual(
      expect.objectContaining({
        type: 'json',
        value: expect.objectContaining({
          kind: 'file_mutation_result',
          outcome: 'unconfirmed',
          actions: [expect.objectContaining({ path: 'src/a.ts' })],
        }),
      }),
    )

    const malformed = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'call-malformed',
      output: jsonToolResult({
        file: 'secret/path.ts',
        message: 42,
        content: 'must not leak',
      }) as never,
    })
    expect(malformed.valid).toBe(false)
    expect(malformed.output[0]).toEqual(
      expect.objectContaining({
        type: 'json',
        value: expect.objectContaining({
          kind: 'native_tool_result_error',
          toolName: 'write_file',
          lifecycle: expect.objectContaining({ state: 'failed' }),
        }),
      }),
    )
    expect(JSON.stringify(malformed.output)).not.toContain('secret/path.ts')
    expect(JSON.stringify(malformed.output)).not.toContain('must not leak')

    const canonicalReceipt = {
      kind: 'commit_receipt' as const,
      version: 1 as const,
      receiptId: 'receipt-id',
      operationId: 'receipt-operation',
      callId: 'call-receipt',
      authorityTier: 'portable_path' as const,
      status: 'committed' as const,
      actions: [
        {
          actionId: 'receipt-operation:0',
          index: 0,
          action: 'update' as const,
          path: 'src/recovered.ts',
          status: 'committed' as const,
          beforeHash: 'before',
          afterHash: 'after',
        },
      ],
      finalHashes: { 'src/recovered.ts': 'after' },
    }
    const malformedReceiptOutput = jsonToolResult({
      kind: 'file_mutation_result',
      version: 2,
      operationId: 'receipt-operation',
      outcome: 'applied',
      actions: 'malformed',
      authorityTier: 'portable_path',
      receiptId: 'receipt-id',
      errors: [],
      freshCapabilities: [],
      authorityReceipt: canonicalReceipt,
    }) as never

    const forgedOnly = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'call-receipt',
      output: malformedReceiptOutput,
    })
    expect(forgedOnly.valid).toBe(false)
    expect(forgedOnly.output[0]).toMatchObject({
      type: 'json',
      value: { kind: 'native_tool_result_error' },
    })

    const recovered = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'call-receipt',
      output: malformedReceiptOutput,
      canonicalReceipt,
    })
    expect(recovered.valid).toBe(false)
    expect(recovered.output[0]).toMatchObject({
      type: 'json',
      value: {
        kind: 'file_mutation_result',
        outcome: 'applied',
        actions: [
          expect.objectContaining({
            path: 'src/recovered.ts',
            outcome: 'applied',
          }),
        ],
      },
    })

    const mismatchedCall = normalizeNativeToolOutput({
      toolName: 'write_file',
      toolCallId: 'active-call',
      output: jsonToolResult(
        fileMutationResultV1Schema.parse({
          kind: 'file_mutation_result',
          version: 1,
          operationId: 'other-operation',
          outcome: 'applied',
          actions: [
            {
              actionId: 'other-operation:0',
              index: 0,
              action: 'update',
              path: 'src/other.ts',
              outcome: 'applied',
              beforeHash: 'before',
              afterHash: 'after',
            },
          ],
          authorityTier: 'portable_path',
          receiptId: 'other-receipt',
          authorityReceipt: {
            kind: 'commit_receipt',
            version: 1,
            receiptId: 'other-receipt',
            operationId: 'other-operation',
            callId: 'different-call',
            authorityTier: 'portable_path',
            status: 'committed',
            actions: [
              {
                actionId: 'other-operation:0',
                index: 0,
                action: 'update',
                path: 'src/other.ts',
                status: 'committed',
                beforeHash: 'before',
                afterHash: 'after',
              },
            ],
            finalHashes: { 'src/other.ts': 'after' },
          },
          errors: [],
          freshCapabilities: [],
        }),
      ),
      canonicalReceipt: {
        ...canonicalReceipt,
        receiptId: 'other-receipt',
        operationId: 'other-operation',
        callId: 'different-call',
        actions: [
          {
            ...canonicalReceipt.actions[0],
            actionId: 'other-operation:0',
            path: 'src/other.ts',
          },
        ],
        finalHashes: { 'src/other.ts': 'after' },
      },
    })
    expect(mismatchedCall.valid).toBe(false)
    expect(mismatchedCall.output[0]).toMatchObject({
      type: 'json',
      value: { kind: 'file_mutation_result', outcome: 'unconfirmed' },
    })
  })

  it('retains acknowledgement-pending effects only with the independent call receipt', () => {
    const { authorityReceipt: receipt } = committedMutationFixture([
      { path: 'src/changed.ts', content: 'after' },
    ])
    const mutation = buildFileMutationResultFromReceiptV1({
      ...receipt!,
      transactionId: 'pending-tx',
      status: 'acknowledgement_pending',
      actions: receipt!.actions.map((action) => ({
        ...action,
        status: 'forward_verified',
      })),
    })
    const params = {
      toolName: 'edit_transaction',
      toolCallId: receipt!.callId,
      output: jsonToolResult(mutation),
    } as const
    for (const canonicalReceipt of [
      mutation.authorityReceipt,
      { ...mutation.authorityReceipt, callId: 'another-call' },
      undefined,
    ]) {
      const result = normalizeNativeToolOutput({ ...params, canonicalReceipt })
      const part = result.output[0]
      const parsed = fileMutationResultV1Schema.parse(
        part?.type === 'json' ? part.value : null,
      )
      const backed = canonicalReceipt === mutation.authorityReceipt
      expect(result.valid).toBe(backed)
      expect(parsed.outcome).toBe('unconfirmed')
      expect(getConfirmedAppliedActionsV1(parsed).map(({ path }) => path))
        .toEqual(backed ? ['src/changed.ts'] : [])
      expect(parsed.freshCapabilities).toEqual([])
    }
  })

  it('should parse repeatedly stringified native tool input before validation', () => {
    const input = {
      path: 'test.ts',
      instructions: 'Writes a test file',
      content: 'console.log("test")\n',
    }

    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'write_file',
        toolCallId: 'double-stringified-tool-call-id',
        input: JSON.stringify(JSON.stringify(input)),
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual(input)
    }
  })

  it('repairs duplicate JSON separators in stringified read_files input', () => {
    const input = {
      paths: ['src/components/garden/GardenCanvas.tsx'],
      ranges: [
        {
          path: 'src/components/garden/GardenCanvas.tsx',
          startLine: 250,
          endLine: 348,
        },
      ],
    }
    const malformed = JSON.stringify(input).replace(
      '],"ranges"',
      '],, "ranges"',
    )

    for (const encoded of [malformed, JSON.stringify(malformed)]) {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'duplicate-json-separator-tool-call-id',
          input: encoded,
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input).toEqual(input)
      }
    }
  })

  it('repairs duplicate separators for custom and MCP tool inputs', () => {
    for (const toolName of ['custom_search', 'server__search']) {
      const result = parseRawCustomToolCall({
        customToolDefs: {
          [toolName]: {
            description: 'Search',
            endsAgentStep: false,
            inputSchema: z.object({
              query: z.string(),
              note: z.string(),
            }),
          },
        },
        rawToolCall: {
          toolName,
          toolCallId: `${toolName}-duplicate-separator`,
          input: '{"query":"garden",,"note":"keep,,literal"}',
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input).toEqual({
          query: 'garden',
          note: 'keep,,literal',
        })
      }
    }
  })

  it('rejects undiscovered MCP tools and inherited custom-tool names', () => {
    const definitions = Object.create({
      inherited_tool: { inputSchema: z.object({}) },
    })
    for (const toolName of ['server__undiscovered', 'inherited_tool']) {
      const result = parseRawCustomToolCall({
        customToolDefs: definitions,
        rawToolCall: { toolName, toolCallId: 'missing', input: {} },
      })
      expect('error' in result && result.error).toContain('not found')
    }
  })

  it('validates the actual external input root and returns errors for invalid roots', () => {
    for (const input of [
      [],
      [{ name: 'value' }],
      null,
      42,
      true,
      undefined,
      { value: Infinity },
    ]) {
      const result = parseRawCustomToolCall({
        customToolDefs: { external: { inputSchema: { type: 'object' } } },
        rawToolCall: {
          toolName: 'external',
          toolCallId: 'invalid-root',
          input,
        },
      })
      expect('error' in result).toBe(true)
    }
    for (const [inputSchema, input] of [
      [{ type: 'array', items: { type: 'integer' } }, [1, 2]],
      [{ type: 'null' }, null],
      [{ type: 'number' }, 42],
    ] as const) {
      const result = parseRawCustomToolCall({
        customToolDefs: { external: { inputSchema } },
        rawToolCall: { toolName: 'external', toolCallId: 'valid-root', input },
      })
      expect('error' in result).toBe(false)
      expect(result.input).toEqual(input)
    }
    const result = parseRawCustomToolCall({
      customToolDefs: {
        external: {
          inputSchema: { type: 'object', additionalProperties: false },
        },
      },
      rawToolCall: {
        toolName: 'external',
        toolCallId: 'step-metadata',
        input: { cb_easp: true },
      },
      autoInsertEndStepParam: true,
    })
    expect('error' in result).toBe(false)
    expect(result.input).toEqual({})
  })

  it('refuses reserved root declarations in legacy descriptors instead of stripping valid data', () => {
    for (const identity of [
      undefined,
      { kind: 'custom' as const, toolName: 'external' },
    ]) {
      for (const required of [undefined, ['cb_easp']]) {
        const result = parseRawCustomToolCall({
          customToolDefs: {
            external: {
              identity,
              inputSchema: {
                type: 'object',
                properties: { cb_easp: { type: 'boolean' } },
                ...(required ? { required } : {}),
              },
            },
          },
          rawToolCall: {
            toolName: 'external',
            toolCallId: 'reserved-root',
            input: { cb_easp: true },
          },
        })
        expect('error' in result).toBe(true)
        if ('error' in result)
          expect(result.error).toContain('reserved tool input field cb_easp')
      }
    }
    const nested = parseRawCustomToolCall({
      customToolDefs: {
        external: {
          inputSchema: {
            type: 'object',
            properties: {
              payload: {
                type: 'object',
                properties: { cb_easp: { type: 'boolean' } },
                required: ['cb_easp'],
              },
            },
            required: ['payload'],
            additionalProperties: false,
          },
        },
      },
      rawToolCall: {
        toolName: 'external',
        toolCallId: 'nested-data',
        input: { cb_easp: false, payload: { cb_easp: true } },
      },
    })
    expect('error' in nested).toBe(false)
    expect(nested.input).toEqual({ payload: { cb_easp: true } })
  })

  it('does not alter duplicate commas inside JSON string values', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'code_search',
        toolCallId: 'literal-duplicate-comma-tool-call-id',
        input: '{"pattern":"alpha,,beta"}',
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ pattern: 'alpha,,beta', maxResults: 15 })
    }
  })

  it('still rejects truncated JSON containing duplicate separators and classifies it payload_truncated', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'truncated-duplicate-separator-tool-call-id',
        input: '{"paths":["src/a.ts"],, "ranges":[',
      },
    })

    // Fail-closed even though a clean container-close prefix ({paths:[...]})
    // precedes the mid-`"ranges":[` cut: the recovered partial object is never
    // substituted for the input, so the truncated string lands on the
    // string-input error path and remains an error. The truncation classifier
    // still tags it payload_truncated so transport truncation stays
    // distinguishable from a genuine code-syntax abort (the recovery survives
    // only as a resumable cursor summary in the error, never as tool input).
    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Parsing as JSON failed:')
      expect(result.error).toContain('payload_truncated')
    }
  })

  it('classifies a balanced-but-unparseable payload as payload_truncated only when the provider reported the cut', () => {
    // Balanced and fully closed, with no duplicate separators to repair, so
    // neither the structural heuristic nor the separator repair fires: only
    // the provider-reported cut (finishReason === 'length') can flip the
    // classification.
    const balancedMalformed = '{"paths" "src/a.ts"}'

    const withoutFlag = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'provider-truncation-flag-absent-tool-call-id',
        input: balancedMalformed,
      },
    })
    expect('error' in withoutFlag).toBe(true)
    if ('error' in withoutFlag) {
      expect(withoutFlag.error).not.toContain('payload_truncated')
    }

    const withFlag = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'provider-truncation-flag-present-tool-call-id',
        input: balancedMalformed,
      },
      providerReportedTruncation: true,
    })
    expect('error' in withFlag).toBe(true)
    if ('error' in withFlag) {
      expect(withFlag.error).toContain('payload_truncated')
    }
  })

  it('classifies an over-band payload from the provider cut only, never from size', () => {
    // Companion to the small-payload test above, at the transport band: the
    // band (MAX_TRANSPORT_SAFE_PAYLOAD_BYTES) is config-side only and never
    // gates or sets the marker. A payload LARGER than the band that is
    // balanced-but-unparseable must behave exactly like the small one —
    // unclassified without the provider-reported cut, payload_truncated with
    // it — so size alone can never flip (or suppress) the classification.
    const oversizedMalformed =
      '{"paths" "' + 'x'.repeat(MAX_TRANSPORT_SAFE_PAYLOAD_BYTES) + '"}'

    const withoutFlag = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'oversized-truncation-flag-absent-tool-call-id',
        input: oversizedMalformed,
      },
    })
    expect('error' in withoutFlag).toBe(true)
    if ('error' in withoutFlag) {
      expect(withoutFlag.error).not.toContain('payload_truncated')
    }

    const withFlag = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'oversized-truncation-flag-present-tool-call-id',
        input: oversizedMalformed,
      },
      providerReportedTruncation: true,
    })
    expect('error' in withFlag).toBe(true)
    if ('error' in withFlag) {
      expect(withFlag.error).toContain('payload_truncated')
    }
  })

  describe('oversized truncation classification (>1 MiB)', () => {
    // ~1.1 MiB: past the 1 MiB recovery bound, well under the 8 MiB
    // detection ceiling. Before the detection band was split from the
    // recovery bound, a structural cut this large was invisible to the
    // classifier and the executor reported a plain parse error with no
    // payload_truncated code — the model could not tell a transport cut from
    // malformed input.
    const OVERSIZED = MAX_TRUNCATION_RECOVERY_BYTES + 105_000

    it('classifies an over-1-MiB cut mid-string and names the recovery bound (no cursor possible)', () => {
      const truncated = `{"edits":[{"type":"str_replace","path":"a.ts","replacements":[{"oldString":"x","newString":"${'y'.repeat(OVERSIZED)}`
      expect(truncated.length).toBeGreaterThan(MAX_TRUNCATION_RECOVERY_BYTES)

      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'edit_transaction',
          toolCallId: 'oversized-truncated-tool-call-id',
          input: truncated,
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('payload_truncated')
        // The honest oversized note names the exact byte count, the recovery
        // bound it exceeded, and the only actionable fix (split the call).
        expect(result.error).toContain(
          `The cut payload was ${truncated.length} bytes`,
        )
        expect(result.error).toContain(
          `beyond the ${MAX_TRUNCATION_RECOVERY_BYTES}-byte recovery scan bound`,
        )
        expect(result.error).toContain('split')
        // No cursor is claimed for a payload recovery never scanned.
        expect(result.error).not.toContain('Resume cursor:')
      }
    })

    it('explains the missing cursor for a sub-1-MiB cut with no clean container boundary', () => {
      const truncated =
        '{"edits":[{"type":"str_replace","path":"a.ts","replacements":[{"oldString":"x","newString":"yyy'
      expect(truncated.length).toBeLessThan(MAX_TRUNCATION_RECOVERY_BYTES)

      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'edit_transaction',
          toolCallId: 'mid-string-truncated-tool-call-id',
          input: truncated,
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('payload_truncated')
        expect(result.error).toContain(
          'The cut was not at a clean container boundary',
        )
        // The sub-boundary mid-string cut takes the boundary note, never the
        // oversized-bytes note or a cursor.
        expect(result.error).not.toContain('recovery scan bound')
        expect(result.error).not.toContain('Resume cursor:')
      }
    })
  })

  it('threads the streamed transportTruncated marker into the payload_truncated classification', async () => {
    // End-to-end companion to the parseRawToolCall-level test above: the
    // stream-only `transportTruncated` marker on a tool-call chunk is consumed
    // by tool-stream-parser and threaded through stream-parser's executor
    // context into `parseRawToolCall` as `providerReportedTruncation`. For a
    // balanced-but-malformed payload — where no structural truncation
    // heuristic fires — only the provider-reported fact may flip the
    // classification to payload_truncated.
    const balancedMalformed = '{"paths" "src/a.ts"}'
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    const runStream = async (transportTruncated: boolean) => {
      const chunk: StreamChunk = {
        type: 'tool-call',
        toolName: 'read_files',
        toolCallId: transportTruncated
          ? 'stream-marker-present-tool-call-id'
          : 'stream-marker-absent-tool-call-id',
        input: balancedMalformed as any,
        ...(transportTruncated ? { transportTruncated: true as const } : {}),
      }
      async function* mockStream() {
        yield chunk
        return promptSuccess('mock-message-id')
      }
      const sessionState = getInitialSessionState(mockFileContext)
      const responseChunks: (string | PrintModeEvent)[] = []
      const result = await processStream({
        ...agentRuntimeImpl,
        agentContext: {},
        agentState: sessionState.mainAgentState,
        agentStepId: 'test-step-id',
        agentTemplate: agentWithReadFiles,
        ancestorRunIds: [],
        clientSessionId: 'test-session',
        fileContext: mockFileContext,
        fingerprintId: 'test-fingerprint',
        fullResponse: '',
        localAgentTemplates: { 'test-agent': agentWithReadFiles },
        messages: [],
        prompt: 'test prompt',
        repoId: undefined,
        repoUrl: undefined,
        runId: 'test-run-id',
        signal: new AbortController().signal,
        stream: mockStream(),
        system: 'test system',
        tools: {},
        userId: 'test-user',
        userInputId: 'test-input-id',
        onCostCalculated: async () => {},
        onResponseChunk: (chunk) => responseChunks.push(chunk),
      })
      return { result, responseChunks }
    }

    const errorEvents = (chunks: (string | PrintModeEvent)[]) =>
      chunks.filter(
        (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
          typeof chunk !== 'string' && chunk.type === 'error',
      )

    const withMarker = await runStream(true)
    const withMarkerErrors = errorEvents(withMarker.responseChunks)
    expect(withMarkerErrors.length).toBe(1)
    expect(withMarkerErrors[0].message).toContain('payload_truncated')
    expect(withMarker.result.hadToolCallError).toBe(true)

    // Without the marker the same payload stays on the plain parse-failure
    // path: the structural heuristic alone never classifies it as truncated.
    const withoutMarker = await runStream(false)
    const withoutMarkerErrors = errorEvents(withoutMarker.responseChunks)
    expect(withoutMarkerErrors.length).toBe(1)
    expect(withoutMarkerErrors[0].message).not.toContain('payload_truncated')
  })

  it('strips the transportTruncated marker from published and persisted tool calls', async () => {
    // The marker is stream-only evidence: tool-stream-parser consumes it into
    // providerReportedTruncation and yields the stripped payload, so the
    // published tool_call event and the message-history tool-call part must
    // never carry `transportTruncated` — every boundary into history routes
    // through toToolCallStreamChunkPayload. Real payload fields (input,
    // providerOptions) must still round-trip unchanged.
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    const markedValidChunk: StreamChunk = {
      type: 'tool-call',
      toolName: 'read_files',
      toolCallId: 'stream-marker-stripped-tool-call-id',
      input: { paths: ['test.ts'] },
      transportTruncated: true,
      providerOptions: {
        openaiCompatible: {
          extra_content: {
            google: {
              thought_signature: 'sig-789',
            },
          },
        },
      },
    }

    async function* mockStream() {
      yield markedValidChunk
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState
    const responseChunks: (string | PrintModeEvent)[] = []

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    // A marked-but-valid call parses and executes without any error event.
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(0)

    const toolCallEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_call' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_call',
    )
    expect(toolCallEvents.length).toBe(1)
    expect(toolCallEvents[0].toolName).toBe('read_files')
    expect(toolCallEvents[0].input).toEqual({ paths: ['test.ts'] })
    // The stream-only marker never reaches the published event.
    expect(Object.hasOwn(toolCallEvents[0], 'transportTruncated')).toBe(false)

    // ...nor the persisted assistant tool-call part.
    const assistantToolCallMessage = agentState.messageHistory.find(
      (message): message is AssistantMessage =>
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'tool-call'),
    )
    const assistantToolCallPart = assistantToolCallMessage?.content.find(
      (part) => part.type === 'tool-call',
    )
    expect(assistantToolCallPart?.toolCallId).toBe(
      'stream-marker-stripped-tool-call-id',
    )
    expect(
      Object.hasOwn(assistantToolCallPart ?? {}, 'transportTruncated'),
    ).toBe(false)
    // Real payload fields still round-trip alongside the stripped marker.
    expect(assistantToolCallPart?.providerOptions).toEqual(
      markedValidChunk.providerOptions,
    )
  })

  it('should preserve provider options from parsed native tool calls', () => {
    const providerOptions = {
      openaiCompatible: {
        extra_content: {
          google: {
            thought_signature: 'sig-123',
          },
        },
      },
    }

    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'provider-metadata-tool-call-id',
        input: { paths: ['test.ts'] },
        providerOptions,
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.providerOptions).toEqual(providerOptions)
    }
  })

  it('should repair bare path values for list_directory string input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'list_directory',
        toolCallId: 'bare-path-tool-call-id',
        input: '{"path": app/src/api/agents}',
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ path: 'app/src/api/agents' })
    }
  })

  it('should repair bare pattern values for glob string input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'glob',
        toolCallId: 'bare-pattern-tool-call-id',
        input: '{"pattern": backend/src/templates/agents/git-committer.ts}',
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({
        pattern: 'backend/src/templates/agents/git-committer.ts',
      })
    }
  })

  it('should repair bare paths values for read_files string input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'bare-paths-tool-call-id',
        input: '{"paths": sdk/src/client.ts}',
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ paths: ['sdk/src/client.ts'] })
    }
  })

  it('should repair a singular path alias for read_files object input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'singular-path-alias-tool-call-id',
        input: { path: 'src/components/garden/scenes/LivingOrganism.tsx' },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({
        paths: ['src/components/garden/scenes/LivingOrganism.tsx'],
      })
    }
  })

  it('should not repair bare path values for unrelated tools', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'write_file',
        toolCallId: 'unrelated-bare-path-tool-call-id',
        input: '{"path": app/src/api/agents}',
      },
    })

    expect('error' in result).toBe(true)
  })

  it('should hint that atomic must be a boolean when str_replace receives a string (Fix D)', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'str-replace-atomic-string-tool-call-id',
        input: { path: 'f.ts', atomic: 'yes', replacements: [] },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('`atomic` must be a boolean')
    }
  })

  it('should hint that basedOnRead must be an authenticated token when str_replace receives a wrong shape (Fix D)', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'str-replace-basedonread-shape-tool-call-id',
        input: {
          path: 'f.ts',
          replacements: [
            {
              oldString: 'a',
              newString: 'b',
              allowMultiple: false,
              // Object forms are rejected; callers must copy the readCapability token.
              basedOnRead: { $text: 'cap.something' },
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('authenticated readCapability')
      expect(result.error).toContain('Object-form anchors')
      expect(result.error).not.toContain('OR an object')
    }
  })

  it('should hint that occurrenceIndex must be a positive integer when str_replace receives a string (Fix D)', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'str-replace-occurrenceindex-string-tool-call-id',
        input: {
          path: 'f.ts',
          replacements: [
            {
              oldString: 'a',
              newString: 'b',
              allowMultiple: false,
              occurrenceIndex: '0',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('`occurrenceIndex` must be')
    }
  })

  it('gives actionable recovery when get_build_targets receives no changed files', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'get_build_targets',
        toolCallId: 'get-build-targets-empty-files-tool-call-id',
        input: { files: [] },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Raw validation issues:')
      expect(result.error).toContain('"code": "too_small"')
      expect(result.error).toContain(
        '`files` must be a non-empty array of changed project-relative file paths',
      )
      expect(result.error).toContain(
        '{ "files": ["packages/agent-runtime/src/tools/tool-executor.ts"] }',
      )
      expect(result.error).toContain(
        'do not call `get_build_targets`; skip build-target discovery until a concrete changed-file list exists',
      )
      expect(result.formattedInput).toContain('<root>:')
      expect(result.formattedInput).toContain('"files": []')
    }
  })

  it('should parse stringified params for spawn_agents entries', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-stringified-params-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'basher',
              prompt: 'Run tests',
              params: '{"command":"bun test"}',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].params).toEqual({ command: 'bun test' })
    }
  })

  it('should repair provider-tagged Basher params before validation', () => {
    const command =
      'ls -la /tmp/garden-rose-evidence/ 2>/dev/null; echo "---"; ls -la assets/garden/ 2>/dev/null; echo "---"; ls -la public/models/ 2>/dev/null'
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-tagged-basher-params-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'basher',
              params: `command</arg_key><arg_value>${command}`,
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].params).toEqual({ command })
    }
  })

  it('should move an explicit top-level Basher command into params', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-top-level-command-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'basher',
              command: 'bun test',
              params: {},
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].params).toEqual({ command: 'bun test' })
    }
  })

  it('should recover an explicitly labelled specialist snapshot after compaction', () => {
    const snapshot = 'v3:' + 'e'.repeat(64)
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-specialist-snapshot-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'compatibility-reviewer',
              prompt: `Perform the routed review.\nSnapshot ID to verify: ${snapshot}`,
              params: { timeout_seconds: 300 },
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].params).toEqual({
        timeout_seconds: 300,
        snapshot_id: snapshot,
      })
    }
  })

  it('does not recover bare hex labelled Snapshot ID after compaction', () => {
    const bareHex = 'e'.repeat(64)
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-bare-hex-snapshot-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'compatibility-reviewer',
              prompt: `Perform the routed review.\nSnapshot ID to verify: ${bareHex}`,
              params: { timeout_seconds: 300 },
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].params).toEqual({
        timeout_seconds: 300,
      })
    }
  })

  it('repairs double-stringified spawn_agents lists and stringified entries', () => {
    const entry = {
      agent_type: 'basher',
      prompt: 'Run tests',
      params: { command: 'bun test' },
    }
    for (const agents of [
      JSON.stringify(JSON.stringify([entry])),
      [JSON.stringify(entry)],
    ]) {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'spawn-agents-deep-string-tool-call-id',
          input: { agents },
        },
      })
      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.agents).toEqual([entry])
      }
    }
  })

  it('normalizes a nested agentType alias at the runtime tool boundary', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-camel-case-agent',
        input: { agents: [{ agentType: 'thinker', prompt: 'Consider this' }] },
      },
    })
    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].agent_type).toBe('thinker')
    }
  })

  it('gives actionable recovery for a validation issue at agents.0.handoff', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-incomplete-handoff-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'repair-editor',
              handoff: {
                schemaVersion: 1,
                truncatedEvidence: 'authority-bearing-secret-fragment',
              },
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('agents[0].handoff')
      expect(result.error).toContain('"handoff"?: object')
      expect(result.error).toContain(
        'one complete compact canonical `AgentHandoff` object',
      )
      for (const field of [
        'schemaVersion',
        'taskId',
        'objective',
        'role',
        'requirements',
        'acceptanceCriteria',
        'context',
        'nonGoals',
        'findings',
        'permissions',
      ]) {
        expect(result.error).toContain(`\`${field}\``)
      }
      expect(result.error).toContain(
        'Truncated handoffs cannot be repaired safely',
      )
      expect(result.error).toContain('Keep evidence compact')
      expect(result.formattedInput).toContain('invalid handoff payload omitted')
      expect(result.formattedInput).not.toContain(
        'authority-bearing-secret-fragment',
      )
    }
  })

  it('rejects mis-braced serialized spawn payloads with field-placement guidance', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-misbraced-tool-call-id',
        // Two agent entries with a stray top-level `prompt`: it is ambiguous
        // which agent the sibling belongs to, so this stays fail-closed and
        // is not auto-repaired (unlike the single-agent fold case below).
        input:
          '{"agents":[{"agent_type":"thinker"},{"agent_type":"file-picker"}],"prompt":"outside-agent"}',
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        '`prompt`, `params`, and `handoff` must be inside each agent object',
      )
      expect(result.error).toContain('check every brace and bracket')
      expect(result.error).toContain('ambiguous brace nesting')
    }
  })

  it('gives targeted around-selector shape guidance for read_files', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-around-empty-match-tool-call-id',
        // An empty match fails min(1) and is NOT repaired (only plain-string
        // entries are wrapped), so validation fails and the hint appears.
        input: { around: [{ match: '' }] },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      // The base hint is always present; the around-specific hint appends.
      expect(result.error).toContain('combinable selectors `paths`')
      expect(result.error).toContain('`around` is an array of objects')
      expect(result.error).toContain('`match` is the literal anchor string')
      expect(result.error).toContain(
        'Example: { "paths": ["src/file.ts"], "around": [{ "match": "function handleSpawnAgents" }] }',
      )
    }
  })

  it('gives targeted symbols-selector shape guidance for read_files', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-symbols-nonstring-path-tool-call-id',
        input: { symbols: [{ path: 1 }] },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        '`symbols` entries are objects { "path": string, "names": string[] }',
      )
      expect(result.error).toContain('never bare strings')
      expect(result.error).toContain(
        'Example: { "symbols": [{ "path": "src/file.ts", "names": ["parseToolCallContent"] }] }',
      )
    }
  })

  it('gives targeted windows-index guidance for read_files', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-windows-negative-window-tool-call-id',
        // Only the exact integer 0 is clamped to 1; -1 still fails validation.
        input: { windows: [{ path: 'a.ts', window: -1 }] },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        '`windows` entries are objects { "path": string, "windowSize"?: number, "window"?: number }',
      )
      expect(result.error).toContain('1-indexed')
      expect(result.error).toContain('the first window is 1, not 0')
    }
  })

  it('emits one selector-repair telemetry debug diagnostic per repaired read_files call', () => {
    // The repair stats are module-global: reset so the per-call byKind delta
    // below is attributable to THIS parse alone (earlier read_files parses in
    // this file would otherwise pollute the delta).
    __resetReadFilesSelectorRepairStatsForTest()
    const { logger, debugPayloads } = createRecordingLogger()
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-selector-repair-telemetry-tool-call-id',
        // A bare-string `around` anchor is wrapped inside the read_files
        // preprocess during safeParse, so the parse SUCCEEDS while the stats
        // total increased across that safeParse — the runtime layer must emit
        // the counter-plus-diagnostic signal (a repair is never silent).
        input: { paths: ['a.ts'], around: 'anchor' },
      },
      logger,
    })

    expect('error' in result).toBe(false)
    // Match by the telemetry payload shape (repairedKinds present) rather
    // than total debug-call count, so unrelated debug emissions on the same
    // logger cannot break the assertion. Exactly one such diagnostic per
    // repaired call is the contract.
    const telemetryCalls = debugPayloads.filter(isSelectorRepairTelemetry)
    expect(telemetryCalls).toHaveLength(1)
    expect(telemetryCalls[0].toolName).toBe('read_files')
    expect(telemetryCalls[0].toolCallId).toBe(
      'read-files-selector-repair-telemetry-tool-call-id',
    )
    expect(telemetryCalls[0].repairedKinds).toEqual({ around_string: 1 })
  })

  it('emits no selector-repair telemetry for an already-valid read_files call', () => {
    __resetReadFilesSelectorRepairStatsForTest()
    const { logger, debugPayloads } = createRecordingLogger()
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-valid-no-repair-telemetry-tool-call-id',
        input: { paths: ['a.ts'] },
      },
      logger,
    })

    expect('error' in result).toBe(false)
    expect(debugPayloads.filter(isSelectorRepairTelemetry)).toHaveLength(0)
  })

  it('emits selector-repair telemetry even when the repaired read_files call still fails validation', () => {
    // The emission rides the stats delta, not result.success: a repaired
    // entry that still fails validation for another reason (no sole `paths`
    // entry to infer the selector path) must still signal.
    __resetReadFilesSelectorRepairStatsForTest()
    const { logger, debugPayloads } = createRecordingLogger()
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'read_files',
        toolCallId: 'read-files-repaired-still-invalid-tool-call-id',
        input: { around: 'anchor' },
      },
      logger,
    })

    expect('error' in result).toBe(true)
    const telemetryCalls = debugPayloads.filter(isSelectorRepairTelemetry)
    expect(telemetryCalls).toHaveLength(1)
    expect(telemetryCalls[0].toolName).toBe('read_files')
    expect(telemetryCalls[0].toolCallId).toBe(
      'read-files-repaired-still-invalid-tool-call-id',
    )
    expect(telemetryCalls[0].repairedKinds).toEqual({ around_string: 1 })
  })

  it('repairs a single-agent stray-sibling spawn payload by folding prompt into the entry', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-single-agent-fold-tool-call-id',
        input: {
          agents: [
            {
              agent_type: 'file-picker',
              params: { directories: ['src'] },
            },
          ],
          prompt: 'find x',
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].prompt).toBe('find x')
      expect(result.input.agents[0].params).toEqual({
        directories: ['src'],
      })
    }
  })

  it('still rejects a multi-entry spawn array with stray sibling fields', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-multi-entry-stray-sibling-tool-call-id',
        input: {
          agents: [{ agent_type: 'a' }, { agent_type: 'b' }],
          prompt: 'x',
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        '`prompt`, `params`, and `handoff` must be inside each agent object',
      )
    }
  })

  it('does not overwrite an existing in-entry prompt when folding a single-agent stray sibling', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-single-agent-no-overwrite-tool-call-id',
        input: {
          agents: [{ agent_type: 'file-picker', prompt: 'inner' }],
          prompt: 'outer',
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents[0].prompt).toBe('inner')
    }
  })

  it('shows the corrected spawn shape inline when agents is an invalid JSON string', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-corrected-shape-hint-tool-call-id',
        input: { agents: 'not valid json {' },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Corrected example:')
      expect(result.error).toContain('INSIDE each agent object')
    }
  })

  it('rejects the original stringified agents array with a mis-braced prompt and points at the corrected shape', () => {
    // Reproduces the exact real-world failure: the whole `agents` value was
    // emitted as a JSON string, and inside it a stray `"prompt": "..."` pair
    // floats as a sibling *array element* rather than a key inside the first
    // agent object. That inner text is not valid JSON, so it cannot be
    // auto-repaired and must fail closed with corrected-shape guidance.
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-stringified-misbraced-prompt-tool-call-id',
        input: {
          agents:
            '[{"agent_type": "file-picker", "params": {"directories": [{"pattern": "serialized handleSteps", "flags": "-g *.ts"}]}}, "prompt": "Find the test in the agents test suite."}]',
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Corrected example:')
      expect(result.error).toContain('INSIDE each agent object')
    }
  })

  it('gives spawn-specific recovery for truncated agent JSON', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-truncated-tool-call-id',
        input: { agents: '[{"agent_type":' },
      },
    })
    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Pass agents as an array of objects')
      expect(result.error).toContain('truncated JSON')
      expect(result.error).toContain('"handoff"?: object')
      expect(result.error).not.toContain('canonical `AgentHandoff`')
    }
  })

  it('recovers a comma-split fragment array for spawn_agents', () => {
    const agents = [
      {
        agent_type: 'basher',
        prompt: 'Run tests',
        params: { command: 'bun test' },
      },
      { agent_type: 'thinker', prompt: 'Think about architecture' },
    ]
    // Simulate a transport that stringified the array then split on commas.
    const fragments = JSON.stringify(agents).split(',')
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-comma-split-recovery-tool-call-id',
        input: { agents: fragments },
      },
    })
    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.agents).toEqual(agents)
    }
  })

  it('produces a single field-level error for unrecoverable comma-split fragments', () => {
    // 130+ comma-split fragments of a truncated stringified array.
    const fragments = JSON.stringify([
      {
        agent_type: 'file-picker',
        prompt:
          'Find files about authentication, sessions, tokens, cookies, JWT, OAuth, security, middleware, hashing, encryption, passwords, secrets, keys, vaults, crypto',
      },
    ])
      .slice(0, -2)
      .split(',')
    expect(fragments.length).toBeGreaterThan(10) // sanity: enough to be noisy
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agents',
        toolCallId: 'spawn-agents-comma-split-unrecoverable-tool-call-id',
        input: { agents: fragments },
      },
    })
    expect('error' in result).toBe(true)
    if ('error' in result) {
      // Must contain the actionable hint, not 130+ per-element issues.
      expect(result.error).toContain('Pass agents as an array of objects')
      // Must NOT contain per-element diagnostics (the whole point of the fix).
      expect(result.error).not.toContain('agents[0]')
      expect(result.error).not.toContain('agents[1]')
      expect(result.error).not.toContain('agents[10]')
      expect(result.error).not.toContain('expected object, received string')
    }
  })

  it('should parse stringified params for spawn_agent_inline', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'spawn_agent_inline',
        toolCallId: 'spawn-agent-inline-stringified-params-tool-call-id',
        input: {
          agent_type: 'basher',
          prompt: 'Run tests',
          params: '{"command":"bun test"}',
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.params).toEqual({ command: 'bun test' })
    }
  })

  it('should summarize missing native tool fields clearly', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'run_terminal_command',
        toolCallId: 'missing-command-tool-call-id',
        input: {},
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Missing required: command')
    }
  })

  describe('run_terminal_command scalar coercion', () => {
    it('coerces string "false"/"60" to boolean/number before validation', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-coerce-scalars-tool-call-id',
          input: {
            command: 'echo hi',
            detach: 'false',
            timeout_seconds: '60',
            process_type: 'SYNC',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.detach).toBe(false)
        expect(result.input.timeout_seconds).toBe(60)
      }
    })

    it('coerces string "true" detach to boolean true', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-coerce-detach-true-tool-call-id',
          input: { command: 'echo hi', detach: 'true' },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.detach).toBe(true)
      }
    })

    it('leaves already-correct scalar types untouched', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-correct-types-tool-call-id',
          input: { command: 'echo hi', detach: true, timeout_seconds: -1 },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.detach).toBe(true)
        expect(result.input.timeout_seconds).toBe(-1)
      }
    })

    it('fails closed and hints when timeout_seconds cannot be coerced', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-uncoercible-timeout-tool-call-id',
          input: { command: 'echo hi', timeout_seconds: 'soon' },
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('timeout_seconds')
        // The ambiguous string is never silently turned into a number.
        expect(result.error).not.toContain('timeout_seconds": 0')
      }
    })

    it('fails closed for an ambiguous detach string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-ambiguous-detach-tool-call-id',
          input: { command: 'echo hi', detach: 'yes' },
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('detach')
      }
    })

    it('coerces a negative timeout_seconds string via the tool-specific repair', () => {
      // Pins the documented gap on coerceInputScalarsBySchema: the generic
      // schema walk only coerces non-negative integer strings (/^\d+$/), so a
      // negative "-1" is intentionally NOT coerced there. Negative timeouts are
      // instead handled by repairTerminalCommandScalars (which allows a leading
      // minus), exactly as the comment on coerceInputScalarsBySchema states.
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'run_terminal_command',
          toolCallId: 'terminal-negative-timeout-tool-call-id',
          input: { command: 'echo hi', timeout_seconds: '-1' },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.timeout_seconds).toBe(-1)
      }
    })
  })

  describe('edit_transaction scalar coercion', () => {
    it('coerces stringified replacement scalars before validation', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'edit_transaction',
          toolCallId: 'transaction-coerce-scalars-tool-call-id',
          input: {
            edits: [
              {
                type: 'str_replace',
                path: 'src/a.ts',
                replacements: [
                  {
                    oldString: 'a',
                    newString: 'b',
                    allowMultiple: 'false',
                    occurrenceIndex: '1',
                  },
                ],
              },
            ],
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        const edit = result.input.edits[0]
        expect(edit.type).toBe('str_replace')
        if (edit.type === 'str_replace') {
          expect(edit.replacements[0].allowMultiple).toBe(false)
          expect(edit.replacements[0].occurrenceIndex).toBe(1)
        }
      }
    })

    it('fails closed for an ambiguous allowMultiple string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'edit_transaction',
          toolCallId: 'transaction-ambiguous-allowmultiple-tool-call-id',
          input: {
            edits: [
              {
                type: 'str_replace',
                path: 'src/a.ts',
                replacements: [
                  {
                    oldString: 'a',
                    newString: 'b',
                    allowMultiple: 'yes',
                  },
                ],
              },
            ],
          },
        },
      })

      expect('error' in result).toBe(true)
    })
  })

  describe('str_replace scalar coercion', () => {
    it('coerces stringified atomic and per-replacement scalars before validation', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'str_replace',
          toolCallId: 'str-replace-coerce-scalars-tool-call-id',
          input: {
            path: 'src/a.ts',
            atomic: 'true',
            replacements: [
              {
                oldString: 'a',
                newString: 'b',
                allowMultiple: 'false',
                occurrenceIndex: '1',
              },
              {
                oldString: 'c',
                newString: '',
                skipIfMissing: 'true',
              },
            ],
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.atomic).toBe(true)
        expect(result.input.replacements[0].allowMultiple).toBe(false)
        expect(result.input.replacements[0].occurrenceIndex).toBe(1)
        expect(result.input.replacements[1].skipIfMissing).toBe(true)
      }
    })

    it('fails closed for an ambiguous atomic string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'str_replace',
          toolCallId: 'str-replace-ambiguous-atomic-tool-call-id',
          input: {
            path: 'src/a.ts',
            atomic: 'yes',
            replacements: [{ oldString: 'a', newString: 'b' }],
          },
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('atomic')
      }
    })

    it('fails closed for a zero occurrenceIndex string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'str_replace',
          toolCallId: 'str-replace-zero-occurrenceindex-tool-call-id',
          input: {
            path: 'src/a.ts',
            replacements: [
              { oldString: 'a', newString: 'b', occurrenceIndex: '0' },
            ],
          },
        },
      })

      expect('error' in result).toBe(true)
    })

    it('never coerces content-bearing strings', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'str_replace',
          toolCallId: 'str-replace-content-untouched-tool-call-id',
          input: {
            path: 'src/a.ts',
            replacements: [{ oldString: 'true', newString: 'false' }],
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.replacements[0].oldString).toBe('true')
        expect(result.input.replacements[0].newString).toBe('false')
      }
    })
  })

  describe('replace_range scalar coercion', () => {
    const hash = getContentHash('line')
    const readCapability = encodeReadCapabilityToken({
      startLine: 100,
      endLine: 156,
      hash,
      scope: {
        projectId: mockFileContext.projectRoot,
        path: 'src/a.ts',
        runId: 'test-run-id',
      },
    })

    it('coerces stringified startLine/endLine before validation', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'replace_range',
          toolCallId: 'replace-range-coerce-lines-tool-call-id',
          input: {
            path: 'src/a.ts',
            readCapability,
            startLine: '105',
            endLine: '110',
            newContent: 'replacement',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.startLine).toBe(105)
        expect(result.input.endLine).toBe(110)
      }
    })

    it('coerces stringified occurrence.occurrence before validation', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'replace_range',
          toolCallId: 'replace-range-coerce-occurrence-tool-call-id',
          input: {
            path: 'src/a.ts',
            readCapability,
            occurrence: { match: 'literal block', occurrence: '2' },
            newContent: 'replacement',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.occurrence?.occurrence).toBe(2)
      }
    })

    it('fails closed for a non-integer startLine string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'replace_range',
          toolCallId: 'replace-range-ambiguous-startline-tool-call-id',
          input: {
            path: 'src/a.ts',
            readCapability,
            startLine: '1.5',
            endLine: '110',
            newContent: 'replacement',
          },
        },
      })

      expect('error' in result).toBe(true)
    })

    it('never coerces occurrence.match', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'replace_range',
          toolCallId: 'replace-range-match-untouched-tool-call-id',
          input: {
            path: 'src/a.ts',
            readCapability,
            occurrence: { match: '123', occurrence: '1' },
            newContent: 'replacement',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.occurrence?.match).toBe('123')
        expect(result.input.occurrence?.occurrence).toBe(1)
      }
    })
  })

  describe('generic schema-driven scalar coercion', () => {
    it('coerces a stringified integer limit for query_index', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'query_index',
          toolCallId: 'generic-coerce-limit-tool-call-id',
          input: { query: 'authentication', limit: '10' },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.limit).toBe(10)
      }
    })

    it('coerces stringified integer startLine/endLine in read_files ranges', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'generic-coerce-range-lines-tool-call-id',
          input: {
            ranges: [{ path: 'a.ts', startLine: '5', endLine: '10' }],
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        const range = result.input.ranges![0]
        expect(range.startLine).toBe(5)
        expect(range.endLine).toBe(10)
      }
    })

    it('fails closed for an uncoercible integer string', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'query_index',
          toolCallId: 'generic-coerce-fail-closed-tool-call-id',
          input: { query: 'authentication', limit: 'soon' },
        },
      })

      expect('error' in result).toBe(true)
    })

    it('never coerces string-typed fields that look numeric', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'glob',
          toolCallId: 'generic-coerce-string-untouched-tool-call-id',
          input: { pattern: '123' },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.pattern).toBe('123')
      }
    })

    it('leaves negative integer strings uncoerced on the generic path (fail closed)', () => {
      // Companion to the run_terminal_command negative-timeout test: the generic
      // schema-driven coercion (coerceIntString, /^\d+$/) intentionally skips
      // negative integer strings, and query_index has no tool-specific negative
      // repair. A "-1" limit string is therefore left untouched and fails closed
      // (the field's positive bound also rejects a coerced -1) rather than being
      // silently guessed into a number.
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'query_index',
          toolCallId: 'generic-negative-int-tool-call-id',
          input: { query: 'authentication', limit: '-1' },
        },
      })

      expect('error' in result).toBe(true)
    })
  })

  describe('generic schema-driven stringified array/object unserialize (D21 slice 1)', () => {
    beforeEach(() => {
      __resetToolArgNormalizationStatsForTest()
    })

    it('unserializes a stringified array field and recurses into the items schema', () => {
      // Snapshot primitives EAGERLY: getToolArgNormalizationStats returns the
      // live module-level stats object, so holding that reference and reading
      // `.total` inside a later assertion would observe the parse's own
      // increment (the object-aliasing trap).
      const beforeTotal = getToolArgNormalizationStats().total
      const beforeForTool =
        getToolArgNormalizationStats().byTool.read_files ?? 0
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'd21-unserialize-ranges-tool-call-id',
          input: {
            ranges: '[{"path":"a.ts","startLine":"5","endLine":"10"}]',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        // The parsed array flowed into the normal items traversal, so the
        // nested integer strings were coerced against the items schema too.
        expect(result.input.ranges).toEqual([
          { path: 'a.ts', startLine: 5, endLine: 10 },
        ])
      }
      // Every successful unserialize is counted per tool (never silent).
      const after = getToolArgNormalizationStats()
      expect(after.total).toBe(beforeTotal + 1)
      expect(after.byTool.read_files).toBe(beforeForTool + 1)
    })

    it('unserializes a fully stringified spawn_agents array including a nested stringified params object', () => {
      // D21 slice-2 closure pin (PR-T3, option A decision 2026-09-28): the
      // observed failure class — `agents[0]: expected object, received
      // string` — is repaired by the generic walker at the tool-input level,
      // so schema flattening of the published providerInputSchema is not
      // needed. This test pins the walker's recursion coverage in code: the
      // whole-array string unserializes against the declared array schema,
      // and the nested stringified `params` object unserializes via the
      // properties traversal (double-encoding covered by recursion, not just
      // one level).
      const beforeTotal = getToolArgNormalizationStats().total
      const beforeForTool =
        getToolArgNormalizationStats().byTool.spawn_agents ?? 0
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'd21-unserialize-agents-recursion-tool-call-id',
          input: {
            agents: JSON.stringify([
              {
                agent_type: 'basher',
                prompt: 'Run tests',
                params: JSON.stringify({ command: 'bun test' }),
              },
            ]),
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.agents).toEqual([
          {
            agent_type: 'basher',
            prompt: 'Run tests',
            params: { command: 'bun test' },
          },
        ])
      }
      // Both the whole-array and the nested-object unserializes count (the
      // exact delta is an implementation detail; at least one per tool is the
      // never-silent contract).
      const after = getToolArgNormalizationStats()
      expect(after.total).toBeGreaterThanOrEqual(beforeTotal + 1)
      expect(after.byTool.spawn_agents).toBeGreaterThanOrEqual(
        beforeForTool + 1,
      )
    })

    it('unserializes a stringified string-array field', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'd21-unserialize-paths-tool-call-id',
          input: { paths: '["src/a.ts"]' },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        expect(result.input.paths).toEqual(['src/a.ts'])
      }
    })

    it('unserializes a stringified object field and coerces its declared properties', () => {
      const hash = getContentHash('line')
      const readCapability = encodeReadCapabilityToken({
        startLine: 100,
        endLine: 156,
        hash,
        scope: {
          projectId: mockFileContext.projectRoot,
          path: 'src/a.ts',
          runId: 'test-run-id',
        },
      })
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'replace_range',
          toolCallId: 'd21-unserialize-occurrence-tool-call-id',
          input: {
            path: 'src/a.ts',
            readCapability,
            occurrence: '{"match":"literal block","occurrence":"2"}',
            newContent: 'replacement',
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        // `occurrence` is object-typed in the schema, so the string
        // unserialized; its properties were then visited, coercing the nested
        // integer string while the string-typed `match` stays verbatim.
        expect(result.input.occurrence?.match).toBe('literal block')
        expect(result.input.occurrence?.occurrence).toBe(2)
      }
    })

    it('fails closed when a declared-array field holds a non-JSON string', () => {
      const before = getToolArgNormalizationStats().total
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'd21-fail-closed-nonjson-tool-call-id',
          input: { ranges: 'not valid json {' },
        },
      })

      expect('error' in result).toBe(true)
      // A failed parse is never counted: only successful unserializes count.
      expect(getToolArgNormalizationStats().total).toBe(before)
    })

    it('fails closed when a declared-array field parses to a non-array', () => {
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'read_files',
          toolCallId: 'd21-fail-closed-nonarray-tool-call-id',
          input: { ranges: '{"path":"a.ts"}' },
        },
      })

      expect('error' in result).toBe(true)
    })

    it('never unserializes string-typed fields and does not count them', () => {
      const before = getToolArgNormalizationStats()
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'str_replace',
          toolCallId: 'd21-string-field-untouched-tool-call-id',
          input: {
            path: 'src/a.ts',
            replacements: [{ oldString: '[1, 2, 3]', newString: '{"a":1}' }],
          },
        },
      })

      expect('error' in result).toBe(false)
      if (!('error' in result)) {
        // oldString/newString are declared string-typed in the schema, so
        // JSON-looking content is never unserialized (schema-keyed guard).
        expect(result.input.replacements[0].oldString).toBe('[1, 2, 3]')
        expect(result.input.replacements[0].newString).toBe('{"a":1}')
      }
      const after = getToolArgNormalizationStats()
      expect(after.total).toBe(before.total)
    })

    it('repairs a double-encoded bare-string agent_type input for spawn_agent_inline', () => {
      // Same eager-snapshot harness as the unserialize cases above: the
      // bare-field repair is a separate mechanism from the schema-driven
      // unserialize, so the stats total must not move.
      const beforeTotal = getToolArgNormalizationStats().total
      // The fully-quoted literal parses as valid JSON, so it pins the
      // validate-only half; the bare (unquoted) values are unparseable JSON,
      // so only the allowlisted single-field repair can recover them (the
      // double-encoded variant reaches that repair on its second parse pass).
      for (const input of [
        '{"agent_type":"basher"}',
        '{"agent_type": basher}',
        JSON.stringify('{"agent_type": basher}'),
      ]) {
        const result = parseRawToolCall({
          rawToolCall: {
            toolName: 'spawn_agent_inline',
            toolCallId: 'bare-agent-type-spawn-inline-tool-call-id',
            input,
          },
        })

        expect('error' in result).toBe(false)
        if (!('error' in result)) {
          expect(result.input).toEqual({ agent_type: 'basher' })
        }
      }
      expect(getToolArgNormalizationStats().total).toBe(beforeTotal)
    })

    it('keeps a bracketed bare-string agents input for spawn_agents on the stringInputError path', () => {
      // Pins the deliberate spawn_agents exclusion: the allowlist has no
      // spawn_agents entry, and the bracketed array value is unmatchable by
      // the single-field regex anyway, so the payload stays a stringInputError.
      const result = parseRawToolCall({
        rawToolCall: {
          toolName: 'spawn_agents',
          toolCallId: 'bare-agents-string-spawn-tool-call-id',
          input: '{"agents": [{"agent_type": basher}]}',
        },
      })

      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain(
          'expected the tool arguments to be an object, but received a string',
        )
        expect(result.error).toContain('Parsing as JSON failed:')
      }
    })
  })

  it('should accept old_str/new_str aliases for str_replace replacements', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'alias-tool-call-id',
        input: {
          path: 'test.ts',
          replacements: [
            {
              old_str: 'before',
              new_str: 'after',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.replacements).toEqual([
        { oldString: 'before', newString: 'after', allowMultiple: false },
      ])
    }
  })

  it('should accept old/new aliases for str_replace replacements', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'short-alias-tool-call-id',
        input: {
          path: 'test.ts',
          replacements: [
            {
              old: 'before',
              new: 'after',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.replacements).toEqual([
        { oldString: 'before', newString: 'after', allowMultiple: false },
      ])
    }
  })

  it('should accept old_string/new_string aliases for str_replace replacements', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'long-alias-tool-call-id',
        input: {
          path: 'test.ts',
          replacements: [
            {
              old_string: 'before',
              new_string: 'after',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.replacements).toEqual([
        { oldString: 'before', newString: 'after', allowMultiple: false },
      ])
    }
  })

  it('should discard a trailing operation-less str_replace placeholder', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'trailing-placeholder-tool-call-id',
        input: {
          path: 'server/src/services/ip.ts',
          atomic: false,
          replacements: [
            { oldString: 'before one', newString: 'after one' },
            { oldString: 'before two', newString: 'after two' },
            {},
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.replacements).toEqual([
        {
          oldString: 'before one',
          newString: 'after one',
          allowMultiple: false,
        },
        {
          oldString: 'before two',
          newString: 'after two',
          allowMultiple: false,
        },
      ])
    }
  })

  it('should parse a JSON-stringified edit_transaction edits array', () => {
    const edits = [
      {
        id: 'sanitize-ip-package-filename',
        path: 'server/src/http/fileRoutes.ts',
        type: 'str_replace',
        replacements: [
          {
            oldString: 'const downloadName = title',
            newString: 'const downloadName = sanitize(title)',
          },
        ],
      },
    ]
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'stringified-transaction-edits-tool-call-id',
        input: { edits: JSON.stringify(edits) },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.edits).toMatchObject(edits)
    }
  })

  it('recovers a comma-split serialized edit_transaction array', () => {
    const edits = [
      {
        id: 'update-helper',
        path: 'src/helper.ts',
        type: 'str_replace',
        replacements: [
          {
            oldString: 'const value = 1',
            newString: 'const value = 2',
          },
        ],
      },
    ]
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'comma-split-transaction-edits-tool-call-id',
        input: { edits: JSON.stringify(edits).split(',') },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.edits).toMatchObject(edits)
    }
  })

  it('should infer str_replace for an edit_transaction entry with replacements and no type', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'missing-transaction-type-tool-call-id',
        input: {
          edits: [
            {
              id: 'upload-imports',
              path: 'client/src/routes/dashboard.upload.tsx',
              replacements: [
                {
                  oldString: 'import { Upload } from "lucide-react";',
                  newString: 'import { Upload, Info } from "lucide-react";',
                },
              ],
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input.edits[0]).toMatchObject({
        id: 'upload-imports',
        path: 'client/src/routes/dashboard.upload.tsx',
        type: 'str_replace',
      })
    }
  })

  it('gives field-level recovery for a truncated serialized edit_transaction array', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'truncated-transaction-edits-tool-call-id',
        input: {
          edits:
            '[{"id":"fix-tooltip","path":"Tooltip.tsx","type":"str_replace","replacements":[',
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('edits: Invalid input: expected array')
      expect(result.error).not.toContain('edits[0]')
      expect(result.error).toContain(
        'Pass `edits` as an actual array of objects',
      )
      expect(result.error).toContain('cannot be reconstructed')
    }
  })

  it('gives capability-specific transaction recovery and preserves the failing edit excerpt', () => {
    const hash = getContentHash('line')
    const readCapability = encodeReadCapabilityToken({
      startLine: 100,
      endLine: 156,
      hash,
      scope: {
        projectId: mockFileContext.projectRoot,
        path: 'agents/base2/base2.ts',
        runId: 'test-run-id',
      },
    })
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'mixed-range-target',
        input: {
          edits: [
            {
              type: 'replace_range',
              path: 'agents/base2/base2.ts',
              readCapability,
              startLine: 105,
              endLine: 105,
              expectedHash: hash,
              newContent: "      'run_targeted_validation',",
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Unrecognized key: "expectedHash"')
      expect(result.error).toContain(
        'provide both to target a contained sub-range',
      )
      expect(result.error).toContain('Never pass expectedHash')
      expect(result.error).not.toContain('re-read the exact target lines first')
      expect(result.error).not.toContain(
        'Pass `edits` as an actual array of objects',
      )
      expect(result.formattedInput).toContain('agents/base2/base2.ts')
      expect(result.formattedInput).toContain('run_targeted_validation')
    }
  })

  it('gives deletion-specific recovery for transaction skipIfMissing misuse', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'non-deletion-skip',
        input: {
          edits: [
            {
              type: 'str_replace',
              path: 'src/a.ts',
              replacements: [
                {
                  oldString: 'before',
                  newString: 'after',
                  skipIfMissing: true,
                },
              ],
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('deletion-only')
      expect(result.error).not.toContain(
        'Pass `edits` as an actual array of objects',
      )
      expect(result.formattedInput).toContain('"newString": "after"')
    }
  })

  it('should not infer ambiguous content-only edit_transaction types', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'ambiguous-transaction-type-tool-call-id',
        input: {
          edits: [{ path: 'src/new.ts', content: 'export const value = 1' }],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('edits[0].type')
      expect(result.error).toContain('No matching discriminator')
      expect(result.error).toContain('Valid types:')
      expect(result.error).toContain('set `type` explicitly')
    }
  })

  it('names the offending edit type in the edit_transaction discriminator hint', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'edit_transaction',
        toolCallId: 'named-bad-transaction-type-tool-call-id',
        input: {
          edits: [
            {
              path: 'src/x.ts',
              type: 'totally_wrong',
              content: 'export const v = 1',
            },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('edits[0].type')
      expect(result.error).toContain('"totally_wrong"')
      expect(result.error).toContain('is not a valid edit type')
      expect(result.error).toContain('Valid types:')
    }
  })

  it('should summarize missing replacement fields without implying deletion', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'missing-new-tool-call-id',
        input: {
          path: 'test.ts',
          replacements: [
            { oldString: 'before', newString: 'after' },
            { oldString: 'delete me' },
            { oldString: 'delete me too' },
          ],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Missing required replacement fields:')
      expect(result.error).toContain('- replacements[1].newString')
      expect(result.error).toContain('- replacements[2].newString')
      expect(result.error).toContain(
        'If the intent is deletion, set "newString": "" explicitly.',
      )
      expect(result.error).toContain('Raw validation issues:')
      expect(result.error).toContain(
        're-read the exact current lines with read_files',
      )
    }
  })

  it('rejects explicit edit placeholders before handler execution', () => {
    for (const rawToolCall of [
      {
        toolName: 'str_replace' as const,
        toolCallId: 'placeholder-str-replace',
        input: {
          path: 'src/a.ts',
          replacements: [
            { oldString: '[see patch above]', newString: 'const a = 1' },
          ],
        },
      },
      {
        toolName: 'edit_transaction' as const,
        toolCallId: 'placeholder-edit-transaction',
        input: {
          edits: [
            {
              type: 'str_replace' as const,
              path: 'src/a.ts',
              replacements: [
                { oldString: '[see patch above]', newString: 'const a = 1' },
              ],
            },
          ],
        },
      },
    ]) {
      const result = parseRawToolCall({ rawToolCall })
      expect('error' in result).toBe(true)
      if ('error' in result) {
        expect(result.error).toContain('explicit placeholder')
        expect(result.error).toContain('exact current')
      }
    }
  })

  it('should include failed-edit recovery guidance for invalid replacement shapes', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'str_replace',
        toolCallId: 'invalid-replacement-shape-tool-call-id',
        input: {
          path: 'test.ts',
          replacements: [{ oldString: 'before' }],
        },
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        'stop retrying from memory: re-read the exact current lines with read_files',
      )
    }
  })

  it('should include JSON parse details for incomplete stringified input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'write_file',
        toolCallId: 'incomplete-stringified-tool-call-id',
        input:
          '{"path": ".agents/deep-thinkers/meta-coordinator.ts", "instructions": "Creates a meta-coordinator"',
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        'expected the tool arguments to be an object, but received a string',
      )
      expect(result.error).toContain('Parsing as JSON failed:')
      expect(result.error).toContain(
        'The arguments may be malformed or incomplete',
      )
    }
  })

  it('gives set_output-specific recovery for incomplete stringified input', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'set_output',
        toolCallId: 'incomplete-set-output-tool-call-id',
        input: '{"data":{"schemaVersion":3,"findings":[',
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain('Pass the result as an object directly')
      expect(result.error).toContain('Do not JSON.stringify')
      expect(result.error).toContain('Keep findings and evidence compact')
    }
  })

  it('publishes set_output when data contains incomplete JSON so the handler can request a retry', () => {
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'set_output',
        toolCallId: 'string-data-set-output-tool-call-id',
        input: { data: '{"schemaVersion":3,"findings":[' },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input as unknown).toEqual({
        data: '{"schemaVersion":3,"findings":[',
      })
    }
  })

  it('returns a tool result instead of an error event for incomplete set_output data', async () => {
    const reviewer: AgentTemplate = {
      ...testAgentTemplate,
      id: 'reviewer-test',
      toolNames: ['set_output'],
      outputSchema: z.object({ verdict: z.string() }),
    }
    // Unrecoverable incomplete JSON that remains a string after decode (product
    // recovery may complete `{"verdict":"LOOKS_GOOD"` into a valid object).
    const invalidOutput: StreamChunk = {
      type: 'tool-call',
      toolName: 'set_output',
      toolCallId: 'incomplete-set-output-tool-call-id',
      input: { data: '{"verdict":' },
    }
    async function* mockStream() {
      yield invalidOutput
      return promptSuccess('mock-message-id')
    }
    const responseChunks: (string | PrintModeEvent)[] = []
    const sessionState = getInitialSessionState(mockFileContext)
    sessionState.mainAgentState.agentType = reviewer.id

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: reviewer,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { [reviewer.id]: reviewer },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const events = responseChunks.filter(
      (chunk): chunk is PrintModeEvent => typeof chunk !== 'string',
    )
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({
      type: 'tool_result',
      toolName: 'set_output',
      toolCallId: 'incomplete-set-output-tool-call-id',
      output: [
        {
          type: 'json',
          value: {
            message: expect.stringContaining(
              'malformed or incomplete JSON text',
            ),
          },
        },
      ],
    })
    expect(sessionState.mainAgentState.output).toBeUndefined()
  })

  it('repairs a complete JSON-stringified set_output data object', () => {
    const data = {
      schemaVersion: 3,
      family: 'reviewer',
      verdict: 'NON_BLOCKING',
    }
    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'set_output',
        toolCallId: 'string-data-set-output-tool-call-id',
        input: { data: JSON.stringify(data) },
      },
    })

    expect('error' in result).toBe(false)
    if (!('error' in result)) {
      expect(result.input).toEqual({ data })
    }
  })

  it('should explain when parsed tool input remains a string', () => {
    const input = JSON.stringify(
      JSON.stringify(
        JSON.stringify(
          JSON.stringify({
            path: 'test.ts',
            instructions: 'Writes a test file',
            content: 'console.log("test")\n',
          }),
        ),
      ),
    )

    const result = parseRawToolCall({
      rawToolCall: {
        toolName: 'write_file',
        toolCallId: 'over-encoded-tool-call-id',
        input,
      },
    })

    expect('error' in result).toBe(true)
    if ('error' in result) {
      expect(result.error).toContain(
        'expected the tool arguments to be an object, but received a string',
      )
      expect(result.error).toContain(
        'Parsing succeeded, but the parsed value was still a string',
      )
      expect(result.error).not.toContain('malformed or incomplete')
    }
  })

  it('should emit error event instead of tool result when spawn_agents receives invalid parameters', async () => {
    // This simulates what happens when the LLM passes a string instead of an array to spawn_agents
    // The error from Anthropic was: "Invalid parameters for spawn_agents: expected array, received string"
    const invalidToolCallChunk: StreamChunk = {
      type: 'tool-call',
      toolName: 'spawn_agents',
      toolCallId: 'test-tool-call-id',
      input: {
        agents: 'this should be an array not a string', // Invalid - should be array
      },
    }

    async function* mockStream() {
      yield invalidToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState

    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: testAgentTemplate,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': testAgentTemplate },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => {
        responseChunks.push(chunk)
      },
    })

    // Verify an error event was emitted (not a tool result)
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain(
      'Invalid parameters for spawn_agents',
    )
    expect(errorEvents[0].message).toContain('Relevant invalid input excerpts:')
    expect(errorEvents[0].message).toContain(
      'this should be an array not a string',
    )

    // The agent keeps the full detailed `message`; the concise `userMessage`
    // is a calm one-liner for the CLI banner that never carries the raw
    // validation wall.
    expect(typeof errorEvents[0].userMessage).toBe('string')
    expect((errorEvents[0].userMessage ?? '').length).toBeGreaterThan(0)
    expect(errorEvents[0].userMessage).not.toContain('Raw validation issues')
    expect(errorEvents[0].userMessage).not.toContain('Exact params contract')
    expect(errorEvents[0].autoRecovering).toBe(true)

    // Verify hadToolCallError is true so the agent loop continues
    expect(result.hadToolCallError).toBe(true)

    // Structured degeneration-guard signal (finding
    // invalid-call-guard-prose-coupling): the validation-failure error event
    // must carry the machine-readable `invalidArgumentsValidation` flag, and
    // processStream must arm `toolCallErrorSignature` from that flag — NOT
    // from matching `message` prose, which is free to reword or localize. If
    // this regresses to prose matching, the three-identical-invalid-calls
    // livelock break in loopAgentSteps silently disarms with no failure signal.
    expect(
      (errorEvents[0] as { invalidArgumentsValidation?: boolean })
        .invalidArgumentsValidation,
    ).toBe(true)
    expect(result.toolCallErrorSignature).toBeDefined()

    // Verify NO tool_call event was emitted (since validation failed before that point)
    const toolCallEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_call' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_call',
    )
    expect(toolCallEvents.length).toBe(0)

    // Verify NO tool_result event was emitted
    const toolResultEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_result' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_result',
    )
    expect(toolResultEvents.length).toBe(0)

    // Verify the message history doesn't contain orphan tool results
    // It should NOT have any tool messages since no tool call was made
    const toolMessages = agentState.messageHistory.filter(
      (m) => m.role === 'tool',
    )
    const assistantToolCalls = agentState.messageHistory.filter(
      (m) =>
        m.role === 'assistant' && m.content.some((c) => c.type === 'tool-call'),
    )

    // There should be no tool messages at all (the key fix!)
    expect(toolMessages.length).toBe(0)
    // And no assistant tool calls either
    expect(assistantToolCalls.length).toBe(0)

    // Verify error message was added to message history for the LLM to see
    const userMessages = agentState.messageHistory.filter(
      (m) => m.role === 'user',
    )
    const errorUserMessage = userMessages.find((m) => {
      const contentStr = Array.isArray(m.content)
        ? m.content.map((p) => ('text' in p ? p.text : '')).join('')
        : typeof m.content === 'string'
          ? m.content
          : ''
      return (
        contentStr.includes('Error during tool call') &&
        contentStr.includes('Invalid parameters for spawn_agents')
      )
    })
    expect(errorUserMessage).toBeDefined()
  })

  it('persists streaming XML parser errors into message history so the model can self-correct', async () => {
    // Class A gap
    // (.agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md):
    // emitParserErrors forwards a malformed codebuff_tool_call parse error ONLY
    // through the wrapper onResponseChunk callback — it is never yielded into
    // the stream, so the consumption loop's error branch never fired for it
    // and the wrapper's old `// do nothing` branch left the dropped call
    // indistinguishable from a successful one: no TOOL_CALL_ERROR transcript
    // entry, no hadToolCallError, no retry. The wrapper now records the failure
    // exactly as createResponseHandler and the loop branch do, so the finally
    // block persists it into the next model turn's prompt.
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    async function* mockStream() {
      yield {
        type: 'text' as const,
        text: '<codebuff_tool_call>\n{"cb_tool_name": "read_files",\n</codebuff_tool_call>',
      }
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState
    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    // The parser error still reaches the client, now carrying the bounded raw
    // excerpt composed at emitParserErrors so the model can diff its JSON. The
    // malformed block is the whole response, so the error is the only chunk.
    expect(responseChunks).toHaveLength(1)
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain('JSON parsing failed')
    expect(errorEvents[0].message).toContain(
      'Original tool call input (excerpt):',
    )

    // Fail-safe unchanged: the malformed bytes never execute.
    expect(
      responseChunks.filter(
        (chunk): chunk is PrintModeEvent =>
          typeof chunk !== 'string' &&
          (chunk.type === 'tool_call' || chunk.type === 'tool_result'),
      ).length,
    ).toBe(0)

    // The turn-control retry safety net is armed: a malformed-only response
    // now reports hadToolCallError exactly like an executor error, so
    // run-agent-step.ts hasNoToolResults forces a retry step.
    expect(result.hadToolCallError).toBe(true)

    // Negative guard for the structured degeneration signal: streaming parser
    // errors are NOT argument-validation failures, so they carry no
    // `invalidArgumentsValidation` flag. Signatures for malformed-call
    // retryability arm through the separate onParserError channel (structurally
    // keyed, not prose-keyed), so this assertion pins only the flag's absence
    // — the executor deduplication channel cannot leak onto a parser error.
    const parserErrorEvent = errorEvents[0] as {
      invalidArgumentsValidation?: boolean
    }
    expect(parserErrorEvent.invalidArgumentsValidation).toBeUndefined()

    // The failure is persisted as a TOOL_CALL_ERROR user message the next
    // model turn can see — the transcript channel executor errors already use.
    const toolCallErrorMessages = agentState.messageHistory.filter(
      (message) =>
        message.role === 'user' && message.tags?.includes('TOOL_CALL_ERROR'),
    )
    expect(toolCallErrorMessages).toHaveLength(1)
    const errorText = toolCallErrorMessages[0].content
      .map((part) => ('text' in part ? part.text : ''))
      .join('')
    expect(errorText).toContain('<system>Error during tool call: ')
    expect(errorText).toContain('JSON parsing failed')
    expect(errorText).toContain('Original tool call input (excerpt):')
    expect(errorText).toContain('{"cb_tool_name": "read_files",')
    expect(errorText).toContain(
      'Please check the tool name and arguments and try again.',
    )
    expect(errorText).toContain('</system>')
  })

  it('persists an unterminated end-of-stream tool call as a TOOL_CALL_ERROR so the model can retry', async () => {
    // EOF variant of the test above: a <codebuff_tool_call> that never gets
    // its closing tag used to be dropped with ZERO feedback unless it
    // overflowed the 64 KiB buffer. finalizeStreamParserState now reports it
    // through the same error channel, so the existing wrapper routing
    // (TOOL_CALL_ERROR persistence + hadToolCallError retry) applies with no
    // wrapper changes
    // (.agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md).
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    async function* mockStream() {
      yield {
        type: 'text' as const,
        text: '<codebuff_tool_call>\n{"cb_tool_name": "read_files",\n',
      }
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState
    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    // The EOF report is the only chunk: the unterminated payload was held
    // inside the parser state, never executed and never leaked as text.
    expect(responseChunks).toHaveLength(1)
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain('ended before the closing tag')
    expect(errorEvents[0].message).toContain(
      'Original tool call input (excerpt):',
    )
    expect(errorEvents[0].message).toContain('Re-emit the complete tool call')

    // Fail-safe unchanged: the EOF payload never executes.
    expect(
      responseChunks.filter(
        (chunk): chunk is PrintModeEvent =>
          typeof chunk !== 'string' &&
          (chunk.type === 'tool_call' || chunk.type === 'tool_result'),
      ).length,
    ).toBe(0)

    // The turn-control retry safety net is armed exactly like an executor
    // error, so run-agent-step.ts hasNoToolResults forces a retry step.
    expect(result.hadToolCallError).toBe(true)

    // The dropped call is persisted as a TOOL_CALL_ERROR user message the
    // next model turn can see — the transcript channel executor errors use.
    const toolCallErrorMessages = agentState.messageHistory.filter(
      (message) =>
        message.role === 'user' && message.tags?.includes('TOOL_CALL_ERROR'),
    )
    expect(toolCallErrorMessages).toHaveLength(1)
    const errorText = toolCallErrorMessages[0].content
      .map((part) => ('text' in part ? part.text : ''))
      .join('')
    expect(errorText).toContain('<system>Error during tool call: ')
    expect(errorText).toContain('ended before the closing tag')
    expect(errorText).toContain('Original tool call input (excerpt):')
    expect(errorText).toContain('{"cb_tool_name": "read_files",')
    expect(errorText).toContain('</system>')
  })

  it('persists the provider max-token cut into the TOOL_CALL_ERROR report when the finish chunk reports length', async () => {
    // Variant of the EOF persistence test above carrying the stream-only
    // `finish` marker: the provider reported the max-token cut
    // (finishReason === 'length'), so the EOF tool-call error report gains
    // the truncation annotation and the persisted TOOL_CALL_ERROR the next
    // model turn reads explains that the response was CUT at the token
    // limit — the model must finish the response, not shrink the payload
    // (.agents/sessions/degeneration-followups-2026-10/findings/error-feedback-loop.md).
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    async function* mockStream() {
      yield {
        type: 'text' as const,
        text: '<codebuff_tool_call>\n{"cb_tool_name": "read_files",\n',
      }
      yield { type: 'finish' as const, finishReason: 'length' as const }
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState
    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    // The EOF report is the only chunk and carries the truncation
    // annotation; the finish marker itself never reaches the response
    // channel.
    expect(responseChunks).toHaveLength(1)
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain('ended before the closing tag')
    expect(errorEvents[0].message).toContain('finish reason "length"')

    // Fail-safe unchanged: the EOF payload never executes.
    expect(
      responseChunks.filter(
        (chunk): chunk is PrintModeEvent =>
          typeof chunk !== 'string' &&
          (chunk.type === 'tool_call' || chunk.type === 'tool_result'),
      ).length,
    ).toBe(0)

    // The turn-control retry safety net is armed exactly like an executor
    // error, so run-agent-step.ts hasNoToolResults forces a retry step.
    expect(result.hadToolCallError).toBe(true)

    // The dropped call is persisted as a TOOL_CALL_ERROR user message and
    // the truncation fact survives into the transcript the next model turn
    // reads — the model learns the response was cut at the token limit.
    const toolCallErrorMessages = agentState.messageHistory.filter(
      (message) =>
        message.role === 'user' && message.tags?.includes('TOOL_CALL_ERROR'),
    )
    expect(toolCallErrorMessages).toHaveLength(1)
    const errorText = toolCallErrorMessages[0].content
      .map((part) => ('text' in part ? part.text : ''))
      .join('')
    expect(errorText).toContain('<system>Error during tool call: ')
    expect(errorText).toContain('ended before the closing tag')
    expect(errorText).toContain('finish reason "length"')
    expect(errorText).toContain('</system>')
  })

  it('should summarize missing spawned agent params clearly', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const agentTemplate = {
      ...testAgentTemplate,
      inputSchema: {
        params: z.object({ command: z.string() }),
      },
    }

    expect(() =>
      validateAgentInput(agentTemplate, 'basher', undefined, {}),
    ).toThrow('Missing required: command')
  })

  it('includes the exact declared params contract for a generic child', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const agentTemplate = {
      ...testAgentTemplate,
      id: 'generic-child',
      inputSchema: {
        params: z.object({
          source_path: z.string(),
          retry_count: z.number().int().optional(),
        }),
      },
    }

    let message = ''
    try {
      validateAgentInput(agentTemplate, 'generic-child', undefined, {})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain(
      'Exact params contract (from the child agent schema)',
    )
    expect(message).toContain('"required":["source_path"]')
    expect(message).toContain('"source_path":{"type":"string"}')
    expect(message).toContain('"retry_count":{"type":"integer"')
    expect(message).toContain('Preserve params field names exactly.')
  })

  it('gives reliability-reviewer snapshot_id recovery with its normalized ID', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const reliabilityReviewer = {
      ...testAgentTemplate,
      id: 'reliability-reviewer',
      inputSchema: {
        params: z.object({
          snapshot_id: z.string().regex(/^v3:[a-f0-9]{64}$/),
        }),
      },
    }

    // No snapshot_id key supplied: a single directive to omit the key and
    // wait for the runtime-owned gate — never 'set params.snapshot_id'.
    let message = ''
    try {
      validateAgentInput(
        reliabilityReviewer,
        'reliability-reviewer',
        undefined,
        {},
      )
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('Missing required: snapshot_id')
    expect(message).toContain(
      'manual spawns omit `params.snapshot_id` entirely',
    )
    expect(message).toContain('params.files')
    expect(message).toContain('wait for the gate')
    expect(message).not.toContain('set params.snapshot_id')
    expect(message).not.toContain('gate-assigned opaque v3:')
    // Must not tell the caller to source the attestation token from the bare
    // bundle snapshotId (evidence-only).
    expect(message).not.toMatch(/fingerprint from get_change_review_bundle/i)

    // Supplied-but-invalid: one directive — the token is minted only for
    // runtime-owned spawns, so a manual caller omits the key and waits for
    // the gate (no self-minting, no invented replacement).
    let suppliedMessage = ''
    try {
      validateAgentInput(
        reliabilityReviewer,
        'reliability-reviewer',
        undefined,
        { snapshot_id: 'v3:' + 'a'.repeat(63) },
      )
    } catch (error) {
      suppliedMessage = error instanceof Error ? error.message : String(error)
    }

    expect(suppliedMessage).toContain(
      'the supplied params.snapshot_id is invalid',
    )
    expect(suppliedMessage).toContain('gate-assigned opaque v3:')
    expect(suppliedMessage).toContain('evidence-only')
    expect(suppliedMessage).toContain('will fail attestation')
    expect(suppliedMessage).toContain(
      'never use a truncated 16-char display prefix',
    )
    // No-self-minting: the hint never names a caller-side recompute path.
    expect(suppliedMessage).not.toMatch(/hashGateSnapshotDetails/i)
    expect(suppliedMessage).not.toMatch(/recompute|re-mint/i)
    // A manual caller that supplied an invalid token is directed to the
    // omit-for-manual contract and the runtime-owned gate.
    expect(suppliedMessage).toContain('omit params.snapshot_id entirely')
    expect(suppliedMessage).toContain('wait for the runtime-owned gate')
    // Must not tell the caller to source the attestation token from the bare
    // bundle snapshotId (evidence-only).
    expect(suppliedMessage).not.toMatch(
      /fingerprint from get_change_review_bundle/i,
    )
  })

  it('spawn_agents tool description stops listing reviewer snapshot_id as a required manual param', async () => {
    const { spawnAgentsParams } =
      await import('@codebuff/common/tools/params/tool/spawn-agents')
    const description = spawnAgentsParams.description
    // The live tool description must not tell callers to supply snapshot_id
    // for reviewer specialists: manual spawns omit the key entirely (the
    // gate-assigned v3 token is minted only for runtime-owned spawns).
    expect(description).not.toContain('reviewer specialists `snapshot_id`')
    expect(description).toContain('manual spawns omit it entirely')
    expect(description).toContain('`params.files`')
    // A manual caller-facing surface must never instruct callers to hunt for a
    // gate-assigned v3 token they cannot obtain (omit-for-manual contract).
    expect(description).not.toMatch(/reviewer specialists? require/i)
  })

  it('validateAgentInput accepts attestable v3 snapshot_id and rejects bare hex', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const attestableSnapshotId = z.string().regex(/^v3:[a-f0-9]{64}$/)
    const v3Snapshot = 'v3:' + 'a'.repeat(64)
    const bareHex = 'a'.repeat(64)

    for (const id of [
      'reliability-reviewer',
      'compatibility-reviewer',
    ] as const) {
      const agentTemplate = {
        ...testAgentTemplate,
        id,
        inputSchema: {
          params: z.object({ snapshot_id: attestableSnapshotId }),
        },
      }

      expect(() =>
        validateAgentInput(agentTemplate, id, undefined, {
          snapshot_id: v3Snapshot,
        }),
      ).not.toThrow()

      expect(() =>
        validateAgentInput(agentTemplate, id, undefined, {
          snapshot_id: bareHex,
        }),
      ).toThrow()
    }
  })

  it('gives dependency-manager canonical manager and operation recovery', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const dependencyManager = {
      ...testAgentTemplate,
      id: 'dependency-manager',
      inputSchema: {
        params: z.object({
          manager: z.string(),
          operation: z.enum(['add', 'remove', 'sync', 'restore', 'update']),
        }),
      },
    }

    let message = ''
    try {
      validateAgentInput(dependencyManager, 'dependency-manager', undefined, {})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('manager:')
    expect(message).toContain('operation:')
    expect(message).toContain('"required":["manager","operation"]')
    expect(message).toContain('"manager": "npm"')
    expect(message).toContain('"operation": "add"')
    expect(message).toContain('repository manifest/environment evidence')
    expect(message).toContain('add, remove, sync, restore, or update')
    expect(message).toContain(
      'Do not infer dependency mutation authorization from a validation failure.',
    )
  })

  it('gives librarian canonical repoUrl recovery on empty params', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const librarian = {
      ...testAgentTemplate,
      id: 'librarian',
      inputSchema: {
        params: z.object({ repoUrl: z.string().url() }),
      },
    }

    let message = ''
    try {
      validateAgentInput(librarian, 'librarian', undefined, {})
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('Missing required: repoUrl')
    expect(message).toContain('params.repoUrl')
    expect(message).toContain('"repoUrl": "https://github.com/<owner>/<repo>"')
    expect(message).toContain('a URL only in prompt prose is not used')
  })

  it('rejects security-reviewer snapshot_id with canonical params recovery', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const securityReviewer = {
      ...testAgentTemplate,
      id: 'security-reviewer',
      inputSchema: {
        params: z
          .object({
            changed_files: z.array(z.string()),
            snapshot_fingerprint: z.string(),
          })
          .strict(),
      },
    }

    let message = ''
    try {
      validateAgentInput(securityReviewer, 'security-reviewer', undefined, {
        changed_files: ['src/auth.ts'],
        snapshot_id: 'wrong-alias',
      })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    expect(message).toContain('snapshot_fingerprint')
    expect(message).toContain(
      '"required":["changed_files","snapshot_fingerprint"]',
    )
    expect(message).toContain(
      'Exact params contract (from the child agent schema)',
    )
    expect(message).toContain(
      'Replace params.snapshot_id with params.snapshot_fingerprint',
    )
    expect(message).toContain('Retain params.changed_files')
    expect(message).toContain('Preserve params field names exactly.')
    // The hint must state the documented exception (schema-required
    // fingerprint on manual spawns too) rather than the reviewer-family
    // omit-both directive that deterministically fails this schema.
    expect(message).toContain(
      'documented exception to the omit-for-manual contract',
    )
    expect(message).toContain('imposes no v3: pattern on that key')
    expect(message).not.toContain('omit `params.snapshot_id` entirely')
  })

  it('accepts a manual security-reviewer spawn supplying both schema-required keys', async () => {
    const { validateAgentInput } =
      await import('../tools/handlers/tool/spawn-agent-utils')
    const securityReviewer = {
      ...testAgentTemplate,
      id: 'security-reviewer',
      inputSchema: {
        params: z
          .object({
            changed_files: z.array(z.string()),
            snapshot_fingerprint: z.string(),
          })
          .strict(),
      },
    }

    // The manual pre-edit path advertised in agents/guides/security-review.md:
    // the caller passes both schema-required keys and its own stable
    // fingerprint value (no v3 pattern is imposed on snapshot_fingerprint, so
    // no unobtainable gate-owned token is needed).
    expect(() =>
      validateAgentInput(securityReviewer, 'security-reviewer', undefined, {
        changed_files: ['src/auth/login.ts'],
        snapshot_fingerprint: 'pre-edit-review-fingerprint',
      }),
    ).not.toThrow()

    // Omitting the schema-required fingerprint still fails, and the recovery
    // hint must direct the caller to add the key (the exception), never to
    // the reviewer-family omit-both contract.
    let missingMessage = ''
    try {
      validateAgentInput(securityReviewer, 'security-reviewer', undefined, {
        changed_files: ['src/auth/login.ts'],
      })
    } catch (error) {
      missingMessage = error instanceof Error ? error.message : String(error)
    }
    expect(missingMessage).toContain('Missing required: snapshot_fingerprint')
    expect(missingMessage).toContain(
      'documented exception to the omit-for-manual contract',
    )
    expect(missingMessage).toContain('add params.snapshot_fingerprint')
    expect(missingMessage).not.toContain('omit `params.snapshot_id` entirely')
  })

  it('publishes a structured failure result when Basher is missing command', async () => {
    const parent: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['spawn_agents', 'end_turn'],
      spawnableAgents: ['basher'],
    }
    const basher: AgentTemplate = {
      ...testAgentTemplate,
      id: 'basher',
      inputSchema: { params: z.object({ command: z.string().min(1) }) },
      toolNames: ['run_terminal_command'],
      spawnableAgents: [],
    }
    const invalidSpawn: StreamChunk = {
      type: 'tool-call',
      toolName: 'spawn_agents',
      toolCallId: 'basher-missing-command-tool-call-id',
      input: { agents: [{ agent_type: 'basher', params: {} }] },
    }
    async function* mockStream() {
      yield invalidSpawn
      return promptSuccess('mock-message-id')
    }
    const responseChunks: (string | PrintModeEvent)[] = []
    const sessionState = getInitialSessionState(mockFileContext)

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: parent,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': parent, basher },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const events = responseChunks.filter(
      (chunk): chunk is PrintModeEvent => typeof chunk !== 'string',
    )
    const spawnErrors = events.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        chunk.type === 'error',
    )
    expect(spawnErrors.length).toBe(1)
    expect(spawnErrors[0].message).toContain('Missing required: command')
    expect(spawnErrors[0].message).toContain('Exact params contract')
    expect(spawnErrors[0].userMessage).toContain(
      'could not be spawned due to invalid parameters',
    )
    expect(spawnErrors[0].autoRecovering).toBe(true)
    expect(events.find((event) => event.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      toolName: 'spawn_agents',
      toolCallId: 'basher-missing-command-tool-call-id',
    })
    const toolResultEvent = events.find((event) => event.type === 'tool_result')
    // NOTE: do not use toMatchObject with asymmetric matchers on the live
    // event: Bun's toMatchObject mutates the received payload (matched
    // strings become {}), which would flatten recoveryHint before
    // stringification. Capture JSON first, then assert via direct reads.
    const toolResultJson = JSON.stringify(toolResultEvent)
    expect(toolResultEvent?.type).toBe('tool_result')
    const failureOutput = (
      toolResultEvent as unknown as {
        toolName: string
        toolCallId: string
        output: Array<{
          type: string
          value: Array<{
            agentType: string
            value: { errorMessage: string; recoveryHint: unknown }
          }>
        }>
      }
    ).output[0]?.value[0]
    expect((toolResultEvent as unknown as { toolName: string }).toolName).toBe(
      'spawn_agents',
    )
    expect(
      (toolResultEvent as unknown as { toolCallId: string }).toolCallId,
    ).toBe('basher-missing-command-tool-call-id')
    expect(failureOutput?.agentType).toBe('basher')
    // Static leak-safe string plus sanitized per-agent hint; raw internals
    // stay log-only via logger.warn.
    expect(failureOutput?.value.errorMessage).toBe(
      'Agent spawn failed because the handler could not validate the request.',
    )
    expect(typeof failureOutput?.value.recoveryHint).toBe('string')
    expect(failureOutput?.value.recoveryHint as string).toContain(
      'Missing required: command',
    )
    // Sanitized validation hint is agent-visible; raw sections never leak.
    expect(toolResultJson).toContain('Missing required: command')
    expect(toolResultJson).toContain('Exact params contract')
    expect(toolResultJson).not.toContain('Original params value')
  })

  it('emits a calm userMessage on partial spawn failures', async () => {
    // One valid + one invalid agent entry exercises the PARTIAL spawn_agents
    // failure path in executeToolCall. The detailed `message` for the agent is
    // unchanged; the CLI-facing `userMessage` is the calm one-liner and the
    // event is marked autoRecovering so the CLI suppresses the raw wall.
    const parent: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['spawn_agents', 'end_turn'],
      spawnableAgents: ['basher'],
    }
    const basher: AgentTemplate = {
      ...testAgentTemplate,
      id: 'basher',
      inputSchema: { params: z.object({ command: z.string().min(1) }) },
      toolNames: ['run_terminal_command'],
      spawnableAgents: [],
    }
    const partialSpawn: StreamChunk = {
      type: 'tool-call',
      toolName: 'spawn_agents',
      toolCallId: 'basher-partial-invalid-tool-call-id',
      input: {
        agents: [
          {
            agent_type: 'basher',
            prompt: 'Run the tests',
            params: { command: 'bun test' },
          },
          { agent_type: 'basher', params: {} },
        ],
      },
    }
    async function* mockStream() {
      yield partialSpawn
      return promptSuccess('mock-message-id')
    }
    const responseChunks: (string | PrintModeEvent)[] = []
    const sessionState = getInitialSessionState(mockFileContext)

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: parent,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': parent, basher },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    const spawnError = errorEvents.find((event) =>
      event.message.startsWith('Some agents could not be spawned'),
    )
    expect(spawnError).toBeDefined()
    // The detailed agent-facing message is unchanged (FIX A keeps `message`).
    expect(spawnError!.message).toContain('Missing required: command')
    // The calm CLI summary rides along and the event is auto-recovering.
    expect(spawnError!.userMessage).toContain(
      'could not be spawned due to invalid parameters',
    )
    expect(spawnError!.userMessage).not.toContain('Raw validation issues')
    expect(spawnError!.userMessage).not.toContain('Exact params contract')
    expect(spawnError!.autoRecovering).toBe(true)
  })

  it('repairs a single-agent mis-braced spawn payload and publishes it to the handler', async () => {
    const parent: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['spawn_agents', 'end_turn'],
      spawnableAgents: ['basher'],
    }
    const basher: AgentTemplate = {
      ...testAgentTemplate,
      id: 'basher',
      inputSchema: { params: z.object({ command: z.string().min(1) }) },
      toolNames: ['run_terminal_command'],
      spawnableAgents: [],
    }
    const misbracedSpawn: StreamChunk = {
      type: 'tool-call',
      toolName: 'spawn_agents',
      toolCallId: 'basher-misbraced-fold-tool-call-id',
      input: {
        agents: [{ agent_type: 'basher', params: { command: 'bun test' } }],
        prompt: 'Run the tests',
      },
    }
    async function* mockStream() {
      yield misbracedSpawn
      return promptSuccess('mock-message-id')
    }
    const responseChunks: (string | PrintModeEvent)[] = []
    const sessionState = getInitialSessionState(mockFileContext)

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: parent,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': parent, basher },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const events = responseChunks.filter(
      (chunk): chunk is PrintModeEvent => typeof chunk !== 'string',
    )
    // The payload was repaired (folded), not rejected, so no error event.
    expect(events.some((event) => event.type === 'error')).toBe(false)
    // A tool_call for spawn_agents was published to the handler.
    expect(events.find((event) => event.type === 'tool_call')).toMatchObject({
      type: 'tool_call',
      toolName: 'spawn_agents',
      toolCallId: 'basher-misbraced-fold-tool-call-id',
    })
  })

  it('should still emit tool_call and tool_result for valid tool calls', async () => {
    // Create an agent that has read_files tool
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    const validToolCallChunk: StreamChunk = {
      type: 'tool-call',
      toolName: 'read_files',
      toolCallId: 'valid-tool-call-id',
      input: {
        paths: ['test.ts'], // Valid array parameter
      },
      providerOptions: {
        openaiCompatible: {
          extra_content: {
            google: {
              thought_signature: 'sig-456',
            },
          },
        },
      },
    }

    async function* mockStream() {
      yield validToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState

    // Mock requestFiles to return a file
    agentRuntimeImpl.requestFiles = async () =>
      buildReadFilesResultV1([
        {
          selector: 'file',
          requestIndex: 0,
          path: 'test.ts',
          status: 'ok',
          content: 'console.log("test")',
          complete: true,
          template: false,
        },
      ])

    const responseChunks: (string | PrintModeEvent)[] = []

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => {
        responseChunks.push(chunk)
      },
    })

    // Verify tool_call event was emitted
    const toolCallEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_call' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_call',
    )
    expect(toolCallEvents.length).toBe(1)
    expect(toolCallEvents[0].toolName).toBe('read_files')

    // Verify tool_result event was emitted
    const toolResultEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_result' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_result',
    )
    expect(toolResultEvents.length).toBe(1)

    const assistantToolCallMessage = agentState.messageHistory.find(
      (message): message is AssistantMessage =>
        message.role === 'assistant' &&
        message.content.some((part) => part.type === 'tool-call'),
    )
    const assistantToolCallPart = assistantToolCallMessage?.content.find(
      (part) => part.type === 'tool-call',
    )
    expect(assistantToolCallPart?.providerOptions).toEqual(
      validToolCallChunk.providerOptions,
    )

    // Verify NO error events
    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(0)
  })

  it('emits a terminal tool_result when a published native handler rejects', async () => {
    const agentWithTerminal: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['run_terminal_command', 'end_turn'],
    }
    const toolCall: StreamChunk = {
      type: 'tool-call',
      toolName: 'run_terminal_command',
      toolCallId: 'rejecting-terminal-tool-call-id',
      input: { command: 'bun test' },
    }
    async function* mockStream() {
      yield toolCall
      return promptSuccess('mock-message-id')
    }

    agentRuntimeImpl.requestToolCall = async () => {
      throw new Error('terminal bridge disconnected')
    }
    const sessionState = getInitialSessionState(mockFileContext)
    const responseChunks: (string | PrintModeEvent)[] = []

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithTerminal,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithTerminal },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const events = responseChunks.filter(
      (chunk): chunk is PrintModeEvent => typeof chunk !== 'string',
    )
    expect(events.filter((event) => event.type === 'tool_call')).toHaveLength(1)
    const results = events.filter(
      (event): event is Extract<PrintModeEvent, { type: 'tool_result' }> =>
        event.type === 'tool_result',
    )
    expect(results).toHaveLength(1)
    expect(results[0].output[0]).toMatchObject({
      type: 'json',
      value: {
        kind: 'native_tool_result_error',
        lifecycle: { state: 'failed' },
        error: { message: expect.stringContaining('bridge disconnected') },
      },
    })
  })

  it('should repair malformed JSON string input from AI SDK before validation', async () => {
    // The AI SDK can emit tool-call chunks with `input` as a raw JSON string
    // when upstream schema validation fails and the repair function returns
    // the original tool call unchanged. The stream parser preserves malformed
    // strings so the shared executor can repair them before validation.
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    const stringInputToolCallChunk = {
      type: 'tool-call' as const,
      toolName: 'read_files',
      toolCallId: 'string-input-tool-call-id',
      input: '{"paths":["test.ts"],,}' as any,
    }

    async function* mockStream() {
      yield stringInputToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState

    agentRuntimeImpl.requestFiles = async () =>
      buildReadFilesResultV1([
        {
          selector: 'file',
          requestIndex: 0,
          path: 'test.ts',
          status: 'ok',
          content: 'console.log("test")',
          complete: true,
          template: false,
        },
      ])

    const responseChunks: (string | PrintModeEvent)[] = []

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => {
        responseChunks.push(chunk)
      },
    })

    const toolCallEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_call' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_call',
    )
    expect(toolCallEvents.length).toBe(1)
    expect(toolCallEvents[0].toolName).toBe('read_files')
    expect(toolCallEvents[0].input).toEqual({ paths: ['test.ts'] })

    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(0)
  })

  it('should emit a clear error when tool input is an unparseable string', async () => {
    const agentWithReadFiles: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: ['read_files', 'end_turn'],
    }

    const invalidStringToolCallChunk = {
      type: 'tool-call' as const,
      toolName: 'read_files',
      toolCallId: 'invalid-string-tool-call-id',
      input: '{"paths": ["test.ts"' as any, // truncated/malformed JSON
    }

    async function* mockStream() {
      yield invalidStringToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const sessionState = getInitialSessionState(mockFileContext)
    const agentState = sessionState.mainAgentState

    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithReadFiles,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithReadFiles },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => {
        responseChunks.push(chunk)
      },
    })

    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain(
      'expected the tool arguments to be an object, but received a string',
    )
    expect(errorEvents[0].message).toContain('Parsing as JSON failed:')
    expect(errorEvents[0].message).toContain('Original tool call input:')

    expect(result.hadToolCallError).toBe(true)

    const toolCallEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'tool_call' }> =>
        typeof chunk !== 'string' && chunk.type === 'tool_call',
    )
    expect(toolCallEvents.length).toBe(0)
  })

  it('should preserve tool_call/tool_result ordering when custom tool setup is async', async () => {
    const toolName = 'delayed_custom_tool'
    const agentWithCustomTool: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: [toolName, 'end_turn'],
    }

    const delayedToolCallChunk: StreamChunk = {
      type: 'tool-call',
      toolName,
      toolCallId: 'delayed-custom-tool-call-id',
      input: {
        query: 'test',
      },
    }

    async function* mockStream() {
      yield delayedToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const fileContextWithCustomTool = {
      ...mockFileContext,
      customToolDefinitions: {
        [toolName]: {
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
            },
            required: ['query'],
            additionalProperties: false,
          },
          endsAgentStep: false,
          description: 'A delayed custom tool for ordering tests',
        },
      },
    }

    const sessionState = getInitialSessionState(fileContextWithCustomTool)
    const agentState = sessionState.mainAgentState

    agentRuntimeImpl.requestMcpToolData = async () => {
      // Force an async gap so tool_call emission happens after stream completion.
      await new Promise((resolve) => setTimeout(resolve, 20))
      return []
    }
    const controller = new AbortController()
    let observedSignal: AbortSignal | undefined
    agentRuntimeImpl.requestToolCall = async ({ signal }) => {
      observedSignal = signal
      return {
        output: jsonToolResult({ ok: true }),
      }
    }

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithCustomTool,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: fileContextWithCustomTool,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithCustomTool },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: controller.signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: () => {},
    })

    expect(observedSignal).toBe(controller.signal)

    const assistantToolCallMessages = agentState.messageHistory.filter(
      (m): m is AssistantMessage =>
        m.role === 'assistant' &&
        m.content.some(
          (c) => c.type === 'tool-call' && c.toolName === toolName,
        ),
    )
    const toolMessages = agentState.messageHistory.filter(
      (m): m is ToolMessage => m.role === 'tool' && m.toolName === toolName,
    )

    expect(assistantToolCallMessages.length).toBe(1)
    expect(toolMessages.length).toBe(1)

    const assistantToolCallPart = assistantToolCallMessages[0].content.find(
      (
        c,
      ): c is Extract<
        AssistantMessage['content'][number],
        { type: 'tool-call' }
      > => c.type === 'tool-call' && c.toolName === toolName,
    )
    expect(assistantToolCallPart).toBeDefined()
    expect(toolMessages[0].toolCallId).toBe(assistantToolCallPart!.toolCallId)

    const assistantIndex = agentState.messageHistory.indexOf(
      assistantToolCallMessages[0],
    )
    const toolResultIndex = agentState.messageHistory.indexOf(toolMessages[0])
    expect(assistantIndex).toBeGreaterThanOrEqual(0)
    expect(toolResultIndex).toBeGreaterThan(assistantIndex)

    const assistantToolCallIds = new Set(
      agentState.messageHistory.flatMap((message) => {
        if (message.role !== 'assistant') {
          return []
        }
        return message.content.flatMap((part) =>
          part.type === 'tool-call' ? [part.toolCallId] : [],
        )
      }),
    )
    const orphanToolResults = agentState.messageHistory.filter(
      (message): message is ToolMessage =>
        message.role === 'tool' &&
        !assistantToolCallIds.has(message.toolCallId),
    )
    expect(orphanToolResults.length).toBe(0)
  })

  it('emits a concise userMessage on the error event when a custom tool call fails validation', async () => {
    // Covers the `userMessage` emission branch in executeCustomToolCall: a
    // granted custom tool that fails input validation publishes an error event
    // whose concise `userMessage` is a calm CLI-banner one-liner that never
    // carries the raw validation wall (mirrors the native-tool branch covered
    // by the spawn_agents test above).
    const toolName = 'custom_search'
    const agentWithCustomTool: AgentTemplate = {
      ...testAgentTemplate,
      toolNames: [toolName, 'end_turn'],
    }

    const invalidToolCallChunk: StreamChunk = {
      type: 'tool-call',
      toolName,
      toolCallId: 'invalid-custom-tool-call-id',
      input: {}, // missing required `query`
    }

    async function* mockStream() {
      yield invalidToolCallChunk
      return promptSuccess('mock-message-id')
    }

    const fileContextWithCustomTool = {
      ...mockFileContext,
      customToolDefinitions: {
        [toolName]: {
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string' },
            },
            required: ['query'],
            additionalProperties: false,
          },
          endsAgentStep: false,
          description: 'A custom tool for userMessage coverage',
        },
      },
    }

    const sessionState = getInitialSessionState(fileContextWithCustomTool)
    const agentState = sessionState.mainAgentState
    const responseChunks: (string | PrintModeEvent)[] = []

    const result = await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithCustomTool,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: fileContextWithCustomTool,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithCustomTool },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const errorEvents = responseChunks.filter(
      (chunk): chunk is Extract<PrintModeEvent, { type: 'error' }> =>
        typeof chunk !== 'string' && chunk.type === 'error',
    )
    expect(errorEvents.length).toBe(1)
    expect(errorEvents[0].message).toContain(
      `Invalid parameters for ${toolName}`,
    )
    // The concise `userMessage` is a calm one-liner for the CLI banner that
    // never carries the raw validation details.
    expect(typeof errorEvents[0].userMessage).toBe('string')
    expect((errorEvents[0].userMessage ?? '').length).toBeGreaterThan(0)
    expect(errorEvents[0].userMessage).toContain(toolName)

    // The agent loop continues and no tool_call/tool_result was published.
    expect(result.hadToolCallError).toBe(true)
    const toolEvents = responseChunks.filter(
      (chunk): chunk is PrintModeEvent =>
        typeof chunk !== 'string' &&
        (chunk.type === 'tool_call' || chunk.type === 'tool_result'),
    )
    expect(toolEvents.length).toBe(0)
  })
})

describe('custom tool declared paths through the host dispatcher', () => {
  let agentRuntimeImpl: AgentRuntimeDeps & AgentRuntimeScopedDeps

  beforeEach(() => {
    agentRuntimeImpl = { ...TEST_AGENT_RUNTIME_IMPL, sendAction: () => {} }
  })

  const escapeTestAgentTemplate: AgentTemplate = {
    id: 'test-agent',
    displayName: 'Test Agent',
    spawnerPrompt: 'Test agent',
    model: 'claude-3-5-sonnet-20241022',
    inputSchema: {},
    outputMode: 'structured_output',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: ['custom_fs', 'end_turn'],
    spawnableAgents: [],
    systemPrompt: 'Test system prompt',
    instructionsPrompt: 'Test instructions',
    stepPrompt: 'Test step prompt',
  }

  const fsToolName = 'custom_fs'

  function buildFileContextWithFsTool() {
    return {
      ...mockFileContext,
      customToolDefinitions: {
        [fsToolName]: {
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              metadata: {
                type: 'object',
                properties: {
                  requestedPath: { type: 'string' },
                },
                additionalProperties: false,
              },
            },
            required: ['path'],
            additionalProperties: false,
          },
          endsAgentStep: false,
          description: 'A custom filesystem tool for escape-backstop tests',
          pathParameters: [
            { pointer: '/path', access: 'write' as const },
            { pointer: '/metadata/requestedPath', access: 'read' as const },
          ],
        },
      },
    }
  }

  async function runCustomFsTool(
    input: Record<string, unknown>,
    declarePaths = true,
  ) {
    const agentWithCustomTool: AgentTemplate = {
      ...escapeTestAgentTemplate,
      toolNames: [fsToolName, 'end_turn'],
    }

    const toolCallChunk: StreamChunk = {
      type: 'tool-call',
      toolName: fsToolName,
      toolCallId: 'custom-fs-escape-tool-call-id',
      input,
    }

    async function* mockStream() {
      yield toolCallChunk
      return promptSuccess('mock-message-id')
    }

    const fileContextWithCustomTool = buildFileContextWithFsTool()
    if (!declarePaths)
      fileContextWithCustomTool.customToolDefinitions[
        fsToolName
      ].pathParameters = []
    const sessionState = getInitialSessionState(fileContextWithCustomTool)
    const responseChunks: (string | PrintModeEvent)[] = []

    const executed: unknown[] = []
    const hostTool = getCustomToolDefinition({
      toolName: fsToolName,
      description: 'Declared filesystem input fixture',
      inputSchema: z
        .object({
          path: z.string(),
          metadata: z.object({ requestedPath: z.string() }).optional(),
        })
        .strict(),
      pathParameters:
        fileContextWithCustomTool.customToolDefinitions[fsToolName]
          .pathParameters,
      execute: (parsed) => {
        executed.push(parsed)
        return jsonToolResult({ ok: true })
      },
    })
    const fs = createMockFs({
      files: { '/test/src/a.ts': 'inside' },
      directories: { '/test': ['src'], '/test/src': ['a.ts'] },
    })
    // Runtime publishes the request; the actual host validates and governs
    // declared paths after parsing, then returns a truthful terminal result.
    agentRuntimeImpl.requestToolCall = ({
      userInputId,
      toolName,
      input,
      signal,
    }) =>
      handleToolCall({
        action: {
          type: 'tool-call-request',
          requestId: 'fixture-call',
          userInputId,
          toolName,
          input,
        },
        overrides: {},
        customToolDefinitions: { [fsToolName]: hostTool },
        cwd: fileContextWithCustomTool.projectRoot,
        fs,
        trustedJobOwner: {
          clientSessionId: 'test-session',
          rootRunId: 'test-run',
          parentRunId: 'test-run',
          parentAgentId: 'test-agent',
        },
        harnessStateDir: '/unused',
        approvalReceiptIds: [],
        approvalMode: 'balanced',
        approvalService: {} as Parameters<
          typeof handleToolCall
        >[0]['approvalService'],
        getWorkspaceState: () => undefined,
        setWorkspaceState: () => {},
        signal,
      })

    await processStream({
      ...agentRuntimeImpl,
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'test-step-id',
      agentTemplate: agentWithCustomTool,
      ancestorRunIds: [],
      clientSessionId: 'test-session',
      fileContext: fileContextWithCustomTool,
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { 'test-agent': agentWithCustomTool },
      messages: [],
      prompt: 'test prompt',
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      stream: mockStream(),
      system: 'test system',
      tools: {},
      userId: 'test-user',
      userInputId: 'test-input-id',
      onCostCalculated: async () => {},
      onResponseChunk: (chunk) => responseChunks.push(chunk),
    })

    const events = responseChunks.filter(
      (chunk): chunk is PrintModeEvent => typeof chunk !== 'string',
    )
    return { events, executed }
  }

  it('refuses a ../ escaping path before the host callback runs', async () => {
    const { events, executed } = await runCustomFsTool({
      path: '../escape.txt',
    })
    expect(executed).toEqual([])
    expect(
      events.filter((event) => event.type === 'tool_result'),
    ).toMatchObject([
      {
        output: [
          {
            type: 'json',
            value: {
              permissionDenied: true,
              errorMessage: expect.stringContaining('unsafe path form'),
            },
          },
        ],
      },
    ])
    expect(events.some((event) => event.type === 'tool_call')).toBe(true)
  })

  it('refuses an absolute path before the host callback runs', async () => {
    const { events, executed } = await runCustomFsTool({ path: '/etc/passwd' })
    expect(executed).toEqual([])
    expect(
      events.filter((event) => event.type === 'tool_result'),
    ).toMatchObject([
      {
        output: [
          {
            type: 'json',
            value: {
              permissionDenied: true,
              errorMessage: expect.stringContaining('path_outside_project'),
            },
          },
        ],
        actionOutcome: {
          outcome: 'refused',
          cause: { code: 'permission_denied' },
          effect: { status: 'unobserved', confirmedPaths: [] },
        },
      },
    ])
  })

  it('never echoes secret custom input values in containment errors', async () => {
    const secret = 'super-secret-token-should-never-appear'
    const { events, executed } = await runCustomFsTool({
      path: '../escape.txt',
      metadata: { requestedPath: secret },
    })
    expect(executed).toEqual([])
    const result = events.find((event) => event.type === 'tool_result')
    expect(result?.output).toMatchObject([
      { type: 'json', value: { permissionDenied: true } },
    ])
    const error = JSON.stringify(result?.output)
    expect(error).not.toContain(secret)
    expect(error).not.toContain('../escape.txt')
  })

  it('blocks a nested declared path that escapes the project', async () => {
    const { events, executed } = await runCustomFsTool({
      path: 'src/a.ts',
      metadata: { requestedPath: '../nested-escape.txt' },
    })

    expect(executed).toEqual([])
    expect(
      events.filter((event) => event.type === 'tool_result'),
    ).toMatchObject([
      { output: [{ type: 'json', value: { permissionDenied: true } }] },
    ])
  })

  it('preserves route and separator strings when the host declares no path effects', async () => {
    const { events, executed } = await runCustomFsTool(
      {
        path: '/api/v1',
        metadata: { requestedPath: '../literal-separator' },
      },
      false,
    )
    expect(events.some((event) => event.type === 'error')).toBe(false)
    expect(events.some((event) => event.type === 'tool_call')).toBe(true)
    expect(events.some((event) => event.type === 'tool_result')).toBe(true)
    expect(executed).toEqual([
      { path: '/api/v1', metadata: { requestedPath: '../literal-separator' } },
    ])
  })

  it('does not block a legitimate in-project relative path', async () => {
    const { events, executed } = await runCustomFsTool({ path: 'src/a.ts' })

    const outsideRootErrors = events.filter(
      (event) =>
        event.type === 'error' &&
        event.message.includes('outside the project root'),
    )
    expect(outsideRootErrors.length).toBe(0)

    expect(events.some((event) => event.type === 'tool_call')).toBe(true)
    expect(executed).toEqual([{ path: 'src/a.ts' }])
  })
})

describe('buildUnavailableToolMessage', () => {
  it('shows the spawn_agents call when a spawnable agent is called as a tool', () => {
    const message = buildUnavailableToolMessage({
      toolName: 'basher',
      agentId: 'base2',
      availableTools: ['spawn_agents', 'read_files'],
      spawnableAgents: ['codebuff/basher@0.0.1', 'file-picker'],
    })
    expect(message).toContain('`basher` is an agent, not a tool')
    expect(message).toContain('"agent_type": "basher"')
    expect(message).toContain('"params": { "command"')

    const aliased = buildUnavailableToolMessage({
      toolName: 'file_picker',
      agentId: 'base2',
      availableTools: ['spawn_agents'],
      spawnableAgents: ['file-picker'],
    })
    expect(aliased).toContain('"agent_type": "file-picker"')
  })

  it('does not suggest spawning when spawn_agents is unavailable or the agent is not spawnable', () => {
    for (const params of [
      { availableTools: ['read_files'], spawnableAgents: ['basher'] },
      { availableTools: ['spawn_agents'], spawnableAgents: ['file-picker'] },
    ]) {
      const message = buildUnavailableToolMessage({
        toolName: 'basher',
        agentId: 'base2',
        ...params,
      })
      expect(message).not.toContain('is an agent, not a tool')
    }
  })

  it('explains a known-but-ungranted tool without suggesting a near match', () => {
    const message = buildUnavailableToolMessage({
      toolName: 'run_terminal_command',
      agentId: 'base2',
      availableTools: ['query_index', 'read_files', 'glob'],
    })

    expect(message).toContain('is a registered tool but is not granted')
    expect(message).toContain('is not available for agent `base2`')
  })

  it('prefers direct code_search when that tool is already available', () => {
    for (const toolName of ['code_search', 'find_files_matching_content']) {
      const message = buildUnavailableToolMessage({
        toolName,
        agentId: 'base2',
        availableTools: ['read_files', 'code_search'],
      })

      expect(message).toContain('Use the granted `code_search` tool directly')
      expect(message).toContain('one `code_search` call per pattern')
      expect(message).not.toContain('code-searcher')
    }
  })

  it('falls back to generic not-granted guidance when code_search is unavailable', () => {
    for (const toolName of ['code_search', 'find_files_matching_content']) {
      const message = buildUnavailableToolMessage({
        toolName,
        agentId: 'base2',
        availableTools: ['read_files'],
      })

      expect(message).toContain(
        'is a registered tool but is not granted to this agent',
      )
      expect(message).not.toContain('code-searcher')
      expect(message).not.toContain('searchQueries')
    }
  })

  it('suggests the closest granted tool for a likely typo', () => {
    const message = buildUnavailableToolMessage({
      toolName: 'read_file',
      agentId: 'base2',
      availableTools: ['read_files', 'query_index'],
    })

    expect(message).toContain('Did you mean `read_files`?')
  })

  it('omits suggestions for an unknown tool with no near match', () => {
    const message = buildUnavailableToolMessage({
      toolName: 'zzzzzzzzzz',
      agentId: 'base2',
      availableTools: ['query_index'],
    })

    expect(message).not.toContain('Did you mean')
    expect(message).not.toContain('is a registered tool')
  })

  it('suggests a match for a single-substitution typo', () => {
    // Regression coverage for the two-row DP levenshtein helper: a substitution
    // (not just a trailing insertion) must still rank the granted tool closest.
    const message = buildUnavailableToolMessage({
      toolName: 'read_filex',
      agentId: 'base2',
      availableTools: ['read_files', 'query_index'],
    })

    expect(message).toContain('Did you mean `read_files`?')
  })

  it('suggests a match for a two-edit transposition typo within threshold', () => {
    // 'read_flies' is edit-distance 2 from 'read_files' (an adjacent
    // transposition counts as two edits in plain Levenshtein). The two-row DP
    // must still rank it closest and within the length-scaled threshold.
    const message = buildUnavailableToolMessage({
      toolName: 'read_flies',
      agentId: 'base2',
      availableTools: ['read_files'],
    })

    expect(message).toContain('Did you mean `read_files`?')
  })

  it('offers no suggestion when the available-tool list is empty', () => {
    const message = buildUnavailableToolMessage({
      toolName: 'read_file',
      agentId: 'base2',
      availableTools: [],
    })

    expect(message).toContain('(none)')
    expect(message).not.toContain('Did you mean')
  })
})

describe('executeToolCall queued → running transition', () => {
  const queuedAgentTemplate: AgentTemplate = {
    id: 'queued-test-agent',
    displayName: 'Queued Test Agent',
    spawnerPrompt: 'Test agent',
    model: 'claude-3-5-sonnet-20241022',
    inputSchema: {},
    outputMode: 'structured_output',
    includeMessageHistory: true,
    inheritParentSystemPrompt: false,
    mcpServers: {},
    toolNames: ['set_output', 'end_turn'],
    spawnableAgents: [],
    systemPrompt: 'Test system prompt',
    instructionsPrompt: 'Test instructions',
    stepPrompt: 'Test step prompt',
  }

  function buildQueuedParams(overrides: {
    queued?: boolean
    previousToolCallFinished: Promise<void>
    onResponseChunk: (chunk: unknown) => void
  }): Parameters<typeof executeToolCall>[0] {
    const agentRuntimeImpl = {
      ...TEST_AGENT_RUNTIME_IMPL,
      sendAction: () => {},
    }
    const sessionState = getInitialSessionState(mockFileContext)
    return {
      ...agentRuntimeImpl,
      toolName: 'set_output',
      input: { message: 'queued output' },
      agentContext: {},
      agentState: sessionState.mainAgentState,
      agentStepId: 'queued-step-id',
      ancestorRunIds: [],
      agentTemplate: queuedAgentTemplate,
      clientSessionId: 'test-session',
      fileContext: mockFileContext,
      fileProcessingState: { failedEditRequiresReadByPath: {} },
      fingerprintId: 'test-fingerprint',
      fullResponse: '',
      localAgentTemplates: { [queuedAgentTemplate.id]: queuedAgentTemplate },
      previousToolCallFinished: overrides.previousToolCallFinished,
      ...(overrides.queued !== undefined && { queued: overrides.queued }),
      prompt: undefined,
      repoId: undefined,
      repoUrl: undefined,
      runId: 'test-run-id',
      signal: new AbortController().signal,
      system: 'test system',
      tools: {},
      toolCallId: 'queued-tool-call-id',
      toolCalls: [],
      toolCallsToAddToMessageHistory: [],
      toolResults: [],
      toolResultsToAddToMessageHistory: [],
      userId: 'test-user',
      userInputId: 'test-input-id',
      fetch: globalThis.fetch,
      onCostCalculated: async () => {},
      onResponseChunk: overrides.onResponseChunk,
    } as unknown as Parameters<typeof executeToolCall>[0]
  }

  it('flags the tool_call as queued and emits tool_start only after the barrier resolves', async () => {
    const chunks: unknown[] = []
    const callPublished = Promise.withResolvers<void>()
    let resolveBarrier!: () => void
    const previousToolCallFinished = new Promise<void>((resolve) => {
      resolveBarrier = resolve
    })

    const promise = executeToolCall(
      buildQueuedParams({
        queued: true,
        previousToolCallFinished,
        onResponseChunk: (chunk) => {
          chunks.push(chunk)
          if ((chunk as { type?: string }).type === 'tool_call')
            callPublished.resolve()
        },
      }),
    )
    // Preflight can await before publishing the queued call.
    await Promise.race([callPublished.promise, promise])
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        toolCallId: 'queued-tool-call-id',
        queued: true,
      }),
    )
    // ...but the queued→running tool_start transition has NOT fired while the
    // prior-write barrier is still pending.
    expect(
      chunks.some(
        (chunk) => (chunk as { type?: string }).type === 'tool_start',
      ),
    ).toBe(false)

    resolveBarrier()
    await promise

    // Once the dependency resolves, the tool_start transition fires with the
    // same toolCallId so the CLI can flip the block from queued to pending.
    const startIdx = chunks.findIndex(
      (chunk) => (chunk as { type?: string }).type === 'tool_start',
    )
    expect(startIdx).toBeGreaterThan(-1)
    expect(chunks[startIdx]).toMatchObject({
      type: 'tool_start',
      toolCallId: 'queued-tool-call-id',
    })

    // The transition is ordered after the tool_call and before the tool_result.
    const callIdx = chunks.findIndex(
      (chunk) => (chunk as { type?: string }).type === 'tool_call',
    )
    expect(callIdx).toBeLessThan(startIdx)
    const resultIdx = chunks.findIndex(
      (chunk) => (chunk as { type?: string }).type === 'tool_result',
    )
    expect(resultIdx).toBeGreaterThan(-1)
    expect(startIdx).toBeLessThan(resultIdx)
  })

  it('does not emit a tool_start transition for a non-queued call', async () => {
    const chunks: unknown[] = []
    const callPublished = Promise.withResolvers<void>()
    let resolveBarrier!: () => void
    const previousToolCallFinished = new Promise<void>((resolve) => {
      resolveBarrier = resolve
    })

    const promise = executeToolCall(
      buildQueuedParams({
        previousToolCallFinished,
        onResponseChunk: (chunk) => {
          chunks.push(chunk)
          if ((chunk as { type?: string }).type === 'tool_call')
            callPublished.resolve()
        },
      }),
    )
    await Promise.race([callPublished.promise, promise])

    // A non-queued tool_call carries no queued flag...
    const toolCall = chunks.find(
      (chunk) => (chunk as { type?: string }).type === 'tool_call',
    ) as Record<string, unknown> | undefined
    expect(toolCall).toBeDefined()
    expect('queued' in (toolCall ?? {})).toBe(false)

    resolveBarrier()
    await promise

    // ...and never emits a tool_start transition.
    expect(
      chunks.some(
        (chunk) => (chunk as { type?: string }).type === 'tool_start',
      ),
    ).toBe(false)
  })
})

describe('getToolSet provider schema compaction', () => {
  it('preserves schema descriptions for mutation tools and read_files, strips them for other read-only tools', async () => {
    const { getToolSet } = await import('../tools/prompts')

    const toolSet = await getToolSet({
      toolNames: ['edit_transaction', 'read_files', 'glob'],
      additionalToolDefinitions: async () => ({}),
      agentTools: {},
      skills: {},
    })

    const schemaJson = (toolName: string): string => {
      const inputSchema = (toolSet[toolName] as { inputSchema?: unknown })
        .inputSchema as { jsonSchema?: unknown } | undefined
      return JSON.stringify(inputSchema?.jsonSchema ?? inputSchema)
    }

    // Mutation tools (edit_transaction) keep per-field descriptions so the
    // model still sees guidance for the bare discriminated union; this asserts
    // the mutation-keyed `preserveDescriptions` wiring end-to-end via getToolSet.
    expect(schemaJson('edit_transaction')).toContain('description')
    // read_files is the deliberate read-only exception (its selector fields
    // are the empirically highest shape-failure surface — see
    // prompts-schema-handling.test.ts 'getToolSet keeps read_files selector
    // field descriptions after compaction'); its per-field guidance survives.
    expect(schemaJson('read_files')).toContain('description')
    // Every other read-only tool stays fully compacted: no description
    // annotations survive.
    expect(schemaJson('glob')).not.toContain('description')
  })
})

describe('edit-read-state focused unit cases', () => {
  function createFileProcessingState(): FileProcessingState {
    return {
      promisesByPath: {},
      allPromises: [],
      fileChangeErrors: [],
      fileChanges: [],
      firstFileProcessed: false,
      failedEditRequiresReadByPath: {},
      consecutiveStrReplaceFailuresByPath: {},
    }
  }

  it('markEditRequiresFreshRead does not downgrade context_compacted to a weaker reason', () => {
    const path = 'src/compacted.ts'
    const fileProcessingState = createFileProcessingState()
    markEditRequiresFreshRead({
      fileProcessingState,
      path,
      reason: 'context_compacted',
      sourceTool: 'compaction',
    })
    expect(fileProcessingState.editRereadRequirementsByPath?.[path]).toEqual({
      reason: 'context_compacted',
      sourceTool: 'compaction',
    })

    markEditRequiresFreshRead({
      fileProcessingState,
      path,
      reason: 'preflight_failed',
      sourceTool: 'str_replace',
    })
    expect(fileProcessingState.editRereadRequirementsByPath?.[path]).toEqual({
      reason: 'context_compacted',
      sourceTool: 'compaction',
    })
    expect(fileProcessingState.failedEditRequiresReadByPath[path]).toBe(true)
  })

  it('strictEditAuthorizationError uses capability-first basedOnRead recovery when a token is present', () => {
    const path = 'src/auth-miss.ts'
    const fileProcessingState = createFileProcessingState()
    fileProcessingState.strictReadBeforeEdit = true
    const capability =
      'cap.v3.1.1.test-whole-file-capability-token-for-recovery-message'

    const withCap = strictEditAuthorizationError({
      fileProcessingState,
      path,
      toolName: 'write_file',
      hasFreshWholeFileAuthorization: false,
      freshReadCapability: capability,
    })
    expect(withCap).toBeDefined()
    expect(String(withCap?.errorMessage)).toContain(
      'Next: retry with basedOnRead',
    )
    expect(String(withCap?.errorMessage)).toContain(
      `basedOnRead="${capability}"`,
    )
    expect(String(withCap?.errorMessage)).not.toMatch(/Next: call read_files/)
    // Primary machine-readable signal is preferredStrategy + basedOnRead;
    // tool remains the documented fallback only.
    expect(withCap?.recovery.preferredStrategy).toBe('basedOnRead')
    expect(withCap?.recovery.basedOnRead).toBe(capability)
    expect(withCap?.recovery.tool).toBe('read_files')

    const withoutCap = strictEditAuthorizationError({
      fileProcessingState,
      path,
      toolName: 'write_file',
      hasFreshWholeFileAuthorization: false,
    })
    expect(String(withoutCap?.errorMessage)).toContain('Next: call read_files')
    expect(withoutCap?.recovery.preferredStrategy).toBe('read_files')
    expect(withoutCap?.recovery.basedOnRead).toBeUndefined()
    expect(withoutCap?.recovery.tool).toBe('read_files')
  })
})
