import z from 'zod/v4'

import { terminalCommandOutputSchema } from './run-terminal-command'
import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'
import { executionRefusalSchema } from '../execution-refusal'

import type { $ToolParams } from '../../constants'

const toolName = 'run_file_change_hooks'
const endsAgentStep = true
const inputSchema = z.object({
  files: z
    .array(z.string())
    .describe(
      `List of file paths that were changed and should trigger file change hooks`,
    ),
})
const description = `
Purpose: Trigger client-configured and manifest-inferred native validation for the specified files. Results include normalized compiler/linter diagnostics with exact file/range/code fields when the underlying tool reports them.

Use cases:
- After making code changes, trigger the relevant tests and checks
- Ensure code quality by running configured linters and type checkers
- Validate that changes don't break the build

The client will run only the hooks whose filePattern matches the provided files.

When the opt-in OPENBUFF_DIAGNOSTIC_PREFLIGHT diagnostic-delta preflight runs, a diagnostic-delta entry retains command execution and coverage observations. Only a complete before/after check reports diagnostic_delta_passed. New errors report diagnostic_delta_rejected with newDiagnostics and fixIts; failed, cancelled, unavailable, incomplete and unknown observations retain their specific status even when optional validation permits work.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    files: ['src/components/Button.tsx', 'src/utils/helpers.ts'],
  },
  endsAgentStep,
})}
`.trim()

const diagnosticRootIdentitySchema = z.object({
  dev: z.string().regex(/^\d{1,32}$/),
  ino: z.string().regex(/^\d{1,32}$/),
}).strict()

const diagnosticPathProvenanceSchema = z.object({
  version: z.literal(1),
  basis: z.enum(['absolute-project', 'host-cargo-json']),
  sourceRoot: z.string().max(1024),
  rootIdentity: diagnosticRootIdentitySchema,
}).strict()

const diagnosticSchema = z.object({
  file: z.string().nullable(),
  range: z
    .object({
      start: z.object({
        line: z.number().int().positive(),
        column: z.number().int().positive(),
      }),
      end: z.object({
        line: z.number().int().positive(),
        column: z.number().int().positive(),
      }),
    })
    .nullable(),
  severity: z.enum(['error', 'warning', 'info', 'hint']),
  code: z.string().nullable(),
  message: z.string(),
  command: z.string(),
  source: z.string(),
  pathProvenance: diagnosticPathProvenanceSchema.optional(),
})

const diagnosticCoverageStatusSchema = z.enum(['complete', 'incomplete', 'unavailable', 'unknown'])
export const diagnosticCaptureSchema = z.object({
  diagnostics: z.array(diagnosticSchema),
  commands: z.array(z.object({
    command: z.string(),
    status: z.enum(['completed', 'failed', 'timed_out', 'cancelled', 'unavailable', 'unknown']),
    exitCode: z.number().optional(),
    errorMessage: z.string().optional(),
    phase: z.enum(['baseline', 'current', 'after']).optional(),
    executionRefusal: executionRefusalSchema.optional(),
    outputTruncated: z.boolean(),
    diagnosticCount: z.number().int().nonnegative(),
    coverageStatus: diagnosticCoverageStatusSchema,
  })),
  coverage: z.object({
    status: diagnosticCoverageStatusSchema,
    requestedFiles: z.array(z.string()),
    observedFiles: z.array(z.string()),
    unobservedFiles: z.array(z.string()),
    reasons: z.array(z.string()),
  }),
})

export const diagnosticObservationsSchema = z.object({
  basis: z.enum(['before_after', 'current_only', 'unknown']),
  before: diagnosticCaptureSchema.optional(),
  after: diagnosticCaptureSchema.optional(),
  reason: z.string().optional(),
})

/** Matches LanguageDiagnosticTextEdit from sdk/src/tools/language-diagnostics. */
const textEditSchema = z.object({
  file: z.string(),
  newText: z.string(),
  range: z.object({
    start: z.object({
      line: z.number().int().positive(),
      column: z.number().int().positive(),
    }),
    end: z.object({
      line: z.number().int().positive(),
      column: z.number().int().positive(),
    }),
  }),
  applicability: z
    .enum(['machineApplicable', 'maybeIncorrect', 'unspecified'])
    .optional(),
})

export const runFileChangeHooksParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(
    z
      .union([
        terminalCommandOutputSchema.and(
          z.object({
            hookName: z.string(),
            configuredCommandHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
            diagnostics: z.array(diagnosticSchema).optional(),
            projectRootIdentity: diagnosticRootIdentitySchema.optional(),
            validationRoot: z.string().optional(),
            validationRootIdentity: diagnosticRootIdentitySchema.optional(),
            contractGroup: z.string().optional(),
          }),
        ),
        z.object({
          errorMessage: z.string(),
          hookName: z.string().optional(),
          configuredCommandHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          projectRootIdentity: diagnosticRootIdentitySchema.optional(),
          validationRoot: z.string().optional(),
          validationRootIdentity: diagnosticRootIdentitySchema.optional(),
          contractGroup: z.string().optional(),
          executionRefusal: executionRefusalSchema.optional(),
          validationStatus: z.literal('hooks_unavailable').optional(),
        }),
        z.object({
          validationStatus: z.enum(['no_hooks_configured', 'hooks_skipped']),
          message: z.string(),
          configuredHookCount: z.number().optional(),
          changedFiles: z.array(z.string()).optional(),
        }),
        // Opt-in diagnostic-delta preflight result (requires
        // OPENBUFF_DIAGNOSTIC_PREFLIGHT and an injected diagnosticDelta hook).
        // Without this arm, schema-parsing consumers rejected or stripped the
        // delta entry runFileChangeHooks appends when the preflight runs: the
        // shape matches no terminal-command arm (no command) and no run-level
        // arm (different validationStatus, no message).
        z.object({
          hookName: z.literal('diagnostic-delta'),
          validationStatus: z.enum([
            'diagnostic_delta_rejected',
            'diagnostic_delta_passed',
            'diagnostic_delta_failed',
            'diagnostic_delta_cancelled',
            'diagnostic_delta_unavailable',
            'diagnostic_delta_incomplete',
            'diagnostic_delta_unknown',
          ]),
          diagnosticStatus: z.enum(['passed', 'new_errors', 'failed', 'cancelled', 'unavailable', 'incomplete', 'unknown']).optional(),
          observations: diagnosticObservationsSchema.optional(),
          executionRefusal: executionRefusalSchema.optional(),
          newDiagnostics: z.array(diagnosticSchema).optional(),
          fixIts: z.array(textEditSchema).optional(),
        }),
      ])
      .array(),
  ),
} satisfies $ToolParams
