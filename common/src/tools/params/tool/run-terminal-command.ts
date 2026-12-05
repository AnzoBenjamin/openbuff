import z from 'zod/v4'

import { $getNativeToolCallExampleString, jsonToolResultSchema } from '../utils'
import { executionRefusalSchema } from '../execution-refusal'
import { processCleanupSchema } from '../process-cleanup'
import { executionUsageSchema } from '../execution-usage'
import { nativeWaitStatusFields } from '../native-wait-status'

import { gitCommitGuidePrompt } from '../../../constants/git-discipline'

import type { $ToolParams } from '../../constants'

export const terminalExecutionStatusSchema = z.discriminatedUnion('kind', [
  z.object({
    version: z.literal(1),
    kind: z.literal('exited'),
    exitCode: z.number().int().nonnegative(),
    source: z.enum(['host', 'legacy-exit-code']),
  }),
  z.object({
    version: z.literal(1),
    kind: z.enum([
      'refused', 'failed-to-start', 'timed-out', 'cancelled', 'background-started',
      'cleanup-uncertain', 'output-limit', 'log-failed', 'signalled', 'missing',
      'malformed', 'legacy-unclassified',
    ]),
  }),
])
export type TerminalExecutionStatus = z.infer<typeof terminalExecutionStatusSchema>

const executionMetadata = {
  // Optional on the wire for older hosts and third-party adapters.
  executionStatus: terminalExecutionStatusSchema.optional(),
  ...nativeWaitStatusFields,
  executionSignal: z.number().int().positive().max(64).optional(),
  executionUsage: executionUsageSchema.optional(),
  processCleanup: processCleanupSchema.optional(),
  logComplete: z.boolean().optional(),
  /** Longest SYNC silence (ms), reported once it reaches the idle-output threshold (30 s). */
  idleOutputMs: z.number().optional(),
  /** "Waiting for input?" hint attached when a SYNC command went silent; the command was not stopped for it. */
  idleOutputHint: z.string().optional(),
  executionRefusal: executionRefusalSchema.optional(),
  dirtyObservationRefusal: executionRefusalSchema.optional(),
  executionBindingVersion: z.literal(2).optional(),
  executionBindingDigest: z.string().optional(),
  approvalReceiptId: z.string().optional(),
  harnessAction: z.string().optional(),
  harnessTarget: z.string().optional(),
  harnessEffects: z.array(z.object({
    action: z.string(),
    target: z.string(),
    branch: z.string().optional(),
    pushRisks: z.array(z.string()).optional(),
  })).optional(),
  harnessParseStatus: z.enum(['complete', 'unsupported', 'malformed']).optional(),
}

export const terminalCommandOutputSchema = z.union([
  z.object({
    ...executionMetadata,
    command: z.string(),
    errorMessage: z.string(),
    timedOut: z.boolean().optional(),
    spawnFailed: z.boolean().optional(),
    permissionDenied: z.boolean().optional(),
    /**
     * The git-commit safety preflight could not inspect the staged diff
     * (spawn/timeout/output-budget/header-decode failure). Distinct from
     * permissionDenied: the commit was never judged, so a retry on transient
     * failure is reasonable.
     */
    safetyPreflightFailed: z.boolean().optional(),
    permissionProfile: z
      .enum([
        'read-only',
        'librarian-read-only',
        'git-commit',
        'dependency-mutation',
        'validation-diagnosis',
        'tmux-test',
        'workspace-write',
        'full-access',
      ])
      .optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    exitCode: z.number().optional(),
    startingCwd: z.string().optional(),
    /** Project-relative paths newly dirtied before timeout/spawn failure (best-effort). */
    touchedPaths: z.array(z.string()).optional(),
    /** Full streamed output persisted to a scratch file when the inline result was truncated; read with read_logs/read_files. */
    fullLogPath: z.string().optional(),
    /** Byte length of the persisted full-output artifact. */
    logBytes: z.number().optional(),
    logPersisted: z.boolean().optional(),
    logError: z.string().optional(),
  }),  z.object({
    ...executionMetadata,
    command: z.string(),
    startingCwd: z.string().optional(),
    status: z.enum(['passed', 'failed', 'unknown']).optional(),
    message: z.string().optional(),
    stderr: z.string().optional(),
    stderrExcerpt: z.string().optional(),
    stdoutExcerpt: z.string().optional(),
    stdoutOmittedForLength: z.literal(true),
    exitCode: z.number().optional(),
    touchedPaths: z.array(z.string()).optional(),
    /** Full untruncated output persisted to a scratch file when the inline result was truncated; read with read_logs/read_files. */
    fullLogPath: z.string().optional(),
    /** Byte length of the persisted full-output artifact. */
    logBytes: z.number().optional(),
    logPersisted: z.boolean().optional(),
    logError: z.string().optional(),
  }),
  z.object({
    ...executionMetadata,
    command: z.string(),
    processId: z.number(),
    startingCwd: z.string().optional(),
    backgroundProcessStatus: z.enum([
      'running',
      'completed',
      'error',
      'lost',
      'stopped',
    ]),
    detached: z.boolean().optional(),
    /** Job id to poll/follow with the check_job tool. */
    jobId: z.string().optional(),
    /** Temp file the background job streams its combined output to. */
    logFile: z.string().optional(),
  }),
  z.object({
    ...executionMetadata,
    command: z.string(),
    startingCwd: z.string().optional(),
    message: z.string().optional(),
    reusedValidationReceiptId: z.string().optional(),
    stderr: z.string().optional(),
    stdout: z.string().optional(),
    exitCode: z.number().optional(),
    /** Project-relative paths newly dirtied by a SYNC command (post − pre git status). */
    touchedPaths: z.array(z.string()).optional(),
    /** Full streamed output persisted to a scratch file when the inline result was truncated; read with read_logs/read_files. */
    fullLogPath: z.string().optional(),
    /** Byte length of the persisted full-output artifact. */
    logBytes: z.number().optional(),
    logPersisted: z.boolean().optional(),
    logError: z.string().optional(),
  }),

])

const toolName = 'run_terminal_command'
const endsAgentStep = true
const inputSchema = z
  .object({
    // Can be empty to use it for a timeout.
    command: z
      .string()
      .min(1, 'Command cannot be empty')
      .describe(`CLI command valid for user's OS.`),
    process_type: z
      .enum(['SYNC', 'BACKGROUND'])
      .default('SYNC')
      .describe(
        `SYNC (default) for finite commands that exit: waits and returns output. BACKGROUND only for long-running or never-exiting processes (dev servers, watchers, log tails): starts a detached job and returns a jobId immediately so the turn is not blocked. Live job_update already drives the user UI; use check_job for agent-side readiness/exitCode/join, not solely for user progress.`,
      ),
    detach: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        `For BACKGROUND commands only: transfer the job to the registered session receiver so request cancellation does not stop it. A finite timeout remains in force. Defaults to false.`,
      ),
    cwd: z
      .string()
      .optional()
      .describe(
        `The working directory to run the command in. Default is the project root.`,
      ),
    save_full_log: z.boolean().optional().describe(
      'For SYNC commands, request a host-owned output log even when the inline output fits. Logging does not change the command or its exit code. Use only a returned, verified path.',
    ),
    reuse_validation: z.boolean().optional().describe(
      'Accept a matching successful validation receipt if the host can confirm the current inputs. Base2 defaults to reuse for recognized local checks. Set false when a fresh execution is requested.',
    ),
    timeout_seconds: z
      .number()
      .optional()
      .describe(
        `Wall-clock bound in seconds, including startup and approval waits. Omitted or -1 adds no local timeout unless the host explicitly configures a default or cap. Cancellation and any finite parent/run deadline always apply.`,
      ),
    owner: z
      .object({
        clientSessionId: z.string(),
        rootRunId: z.string(),
        parentRunId: z.string(),
        parentAgentId: z.string(),
      })
      .optional()
      .describe('Runtime-managed background job owner; agents must omit.'),
  })
  .describe(
    `Execute a CLI command from the **project root** (different from the user's cwd).`,
  )
const description = `
Stick to these use cases:
1. Typechecking the project or running build (e.g., "npm run build"). Reading the output can help you edit code to fix build errors. If possible, use an option that performs checks but doesn't emit files, e.g. \`tsc --noEmit\`.
2. Running tests (e.g., "npm test"). Reading the output can help you edit code to fix failing tests. Or, you could write new unit tests and then run them.
3. Moving, renaming, or deleting files and directories. These actions can be vital for refactoring requests. Use commands like \`mv\`/\`move\` or \`rm\`/\`del\`.

The harness supports three host-controlled approval modes. Balanced mode allows routine project-local dependency changes, validation, and feature-branch work while pausing genuinely risky effects for an exact one-time approval. Strict mode asks for every classified package, Git, remote, or destructive effect. Allow-all suppresses prompts without disabling non-negotiable containment and secret safeguards. A static agent profile can still deny commands outside that agent's role; use the dedicated dependency or Git workflow when applicable.

DO NOT do any of the following:
1. Run commands that can modify files outside of the project directory, install packages globally, install virtual environments, or have significant side effects outside of the project directory, unless you have explicit permission from the user. Treat anything outside of the project directory as read-only.
2. Run \`git push\` because it can break production (!) if the user was not expecting it. Don't run \`git commit\`, \`git rebase\`, or related commands unless you get explicit permission. If a user asks to commit changes, you can do so, but you should not invoke any further git commands beyond the git commit command.
3. Run scripts without asking. Especially don't run scripts that could run against the production environment or have permanent effects without explicit permission from the user.
4. Be careful with any command that has big or irreversible effects. Anything that touches a production environment, servers, the database, or other systems that could be affected by a command should be run with explicit permission from the user.
5. Use the run_terminal_command tool to create or edit files. Do not use \`cat\` or \`echo\` to create or edit files. You should instead use other tools for creating or editing files.
6. Use the wrong package manager for the project. For example, if the project uses \`pnpm\` or \`bun\` or \`yarn\`, you should not use \`npm\`. Similarly not everyone uses \`pip\` for python, etc.

Do:
- If there's an opportunity to use "-y" or "--yes" flags, use them. stdin is closed (reads get EOF), so a command that prompts for confirmation fails or stalls without them. A SYNC result with idleOutputHint means the command went 30 s without output; it may be waiting on a terminal prompt.
- Terminal commands have no automatic local timeout. Select timeout_seconds when you need a bound; configured host caps and parent deadlines still apply. Timeouts and cancellation retain partial output.

Notes:
- If the user references a specific file, it could be either from their cwd or from the project root. You **must** determine which they are referring to (either infer or ask). Then, you must specify the path relative to the project root (or use the cwd parameter)
- Commands can succeed without giving any output, e.g. if no type errors were found.
- A reused validation receipt reports an earlier successful check on matching inputs. Set reuse_validation to false when the task calls for a new execution.
- Use SYNC for finite commands. For long-running or never-exiting commands (dev servers, watchers, \`tail -f\`), set process_type: BACKGROUND — fire-and-forget start that returns a jobId immediately. Live job_update streams progress to the user; call check_job only when you need agent-side readiness/exitCode/join (e.g. wait_for a pattern), not to poll solely for user progress.
- When a SYNC command's output is truncated, the result includes fullLogPath — read the full output with read_logs (it accepts a path) instead of re-running the command.

${gitCommitGuidePrompt}

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    command: 'echo "hello world"',
  },
  endsAgentStep,
})}

${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    command: `git commit -m "Your commit message here."`,
  },
  endsAgentStep,
})}
    `.trim()

export const runTerminalCommandParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(terminalCommandOutputSchema),
} satisfies $ToolParams
