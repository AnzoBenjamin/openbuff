import { resolveClientBackend } from './client/backend'
import { projectRunOutcomes } from './run-state'
import {
  prepareReplayableReads,
  type ReplayableReadsOptions,
} from './services/replayable-reads'

import type { ClientBackend } from './client/backend'
import type { RunOptions, OpenbuffClientOptions } from './run'
import type { RunState } from './run-state'
import type { ScopedAuditRequest, ScopedAuditResult } from './services/scoped-audit'

export class OpenbuffClient {
  public options: OpenbuffClientOptions & {
    apiKey: string
    fingerprintId: string
  }

  constructor(options: OpenbuffClientOptions) {
    this.options = {
      handleEvent: (event) => {
        if (event.type === 'error') {
          throw new Error(
            `Received error: ${event.message}.\n\nProvide a handleEvent function to handle this error.`,
          )
        }
      },
      fingerprintId: `openbuff-sdk-${Math.random().toString(36).substring(2, 15)}`,
      ...options,
      apiKey: options.apiKey ?? '',
    }
  }

  /**
   * The pluggable backend this client dispatches to. Defaults to the
   * in-process backend (today's `run()`); a host can substitute an
   * ACP-remote backend via `OpenbuffClientOptions.backend` (P1-T3). Exposed
   * so hosts can reach the detach/attach/close surface when one exists.
   */
  public get backend(): ClientBackend {
    return resolveClientBackend(this.options)
  }

  /**
   * Run an Openbuff agent with the specified options.
   *
   * @param agent - The agent to run. Use 'base' for the default agent, or specify a custom agent ID if you made your own agent config.
   * @param prompt - The user prompt describing what you want the agent to do.
   * @param params - (Optional) Additional parameters for the agent. Most agents don't use this, but some custom agents can take a JSON object as input in addition to the user prompt string.
   * @param handleEvent - (Optional) Callback function that receives every event during execution (assistant messages, tool calls, etc.). This allows you to stream the agent's progress in real-time. We will likely add a token-by-token streaming callback in the future.
   * @param previousRun - (Optional) JSON state returned from a previous run() call. Use this to continue a conversation or session with the agent, maintaining context from previous interactions.
   * @param projectFiles - (Optional) All the files in your project as a plain JavaScript object. Keys should be the full path from your current directory to each file, and values should be the string contents of the file. Example: { "src/index.ts": "console.log('hi')" }. This helps Openbuff pick good source files for context.
   * @param knowledgeFiles - (Optional) Knowledge files to inject into every run() call. Uses the same schema as projectFiles - keys are file paths and values are file contents. These files are added directly to the agent's context.
   * @param agentDefinitions - (Optional) Array of custom agent definitions. Each object should satisfy the AgentDefinition type. You can input the agent's id field into the agent parameter to run that agent.
   * @param customToolDefinitions - (Optional) Array of custom tool definitions that extend the agent's capabilities. Each tool definition includes a name, Zod schema for input validation, and a handler function. These tools can be called by the agent during execution.
   * @param skillsDir - (Optional) Path to a directory containing skills to load. Each skill should be in its own subdirectory with a SKILL.md file (e.g., `skillsDir/my-skill/SKILL.md`). When provided, skills are loaded from this directory instead of the default locations. The loaded skills will be listed in the `skill` tool's description and can be loaded by the agent.
   * @param maxAgentSteps - (Optional) Maximum number of steps the agent can take before stopping. Use this as a safety measure in case your agent starts going off the rails. A reasonable number is around 20.
   * @param env - (Optional) Environment variables to pass to terminal commands executed by the agent. These will be merged with the current process environment, with the custom values taking precedence. Can also be provided in individual run() calls to override.
   * @param inheritEnv - (Optional) Set false to give terminal commands only the supplied env. SDK/provider execution still uses the host process context.
   *
   * @returns A Promise that resolves to a RunState JSON object which you can pass to a subsequent run() call to continue the run. Use result.output to get the agent's output.
   */
  public async run(
    options: RunOptions & OpenbuffClientOptions,
  ): Promise<RunState> {
    // `overrideTools` intentionally replaces the client map. Per-run `{}`
    // and `undefined` still let hosts clear callbacks; integrations adding
    // a turn-local override must explicitly select any callbacks to retain.
    const merged = { ...this.options, ...options }
    // P1-T3 backend seam: an injected backend takes over execution entirely;
    // otherwise resolveClientBackend returns the in-process default.
    const backend = resolveClientBackend(merged)
    return projectRunOutcomes(await backend.run(merged))
  }

  /** Run a host-selected artifact-only audit. No agent or attached peer can
   * grant this lane; model workers get only data and set_output. */
  public async runScopedAudit(request: ScopedAuditRequest): Promise<ScopedAuditResult> {
    const { runScopedAudit } = await import('./run')
    return runScopedAudit(this.options, request)
  }

  /** Run or exactly resume an immutable, read-only plan on the local SDK. */
  public async runReplayableReads(
    request: ReplayableReadsOptions,
  ): Promise<RunState> {
    try {
      const client = { ...this.options }
      const options = {
        ...client,
        ...(await prepareReplayableReads(client, request)),
      }
      return projectRunOutcomes(
        await resolveClientBackend(options).run(options),
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return projectRunOutcomes(
        { output: { type: 'error', message } },
        {
          runOutcome: {
            termination: request.signal?.aborted ? 'cancelled' : 'failed',
            cause: {
              code: request.signal?.aborted
                ? 'run_cancelled'
                : 'replay_unavailable',
              message,
            },
          },
          taskAcceptance: { status: 'unknown' },
        },
      )
    }
  }
}

/**
 * Backward-compatibility alias for the legacy class name.
 * New code should use `OpenbuffClient` directly.
 */
export { OpenbuffClient as CodebuffClient }
