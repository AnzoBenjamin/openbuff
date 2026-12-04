/**
 * Backend Agent Template Types
 *
 * This file provides backend-compatible agent template types with strict validation.
 * It imports base types from the user-facing template to eliminate duplication.
 */

import { z } from 'zod/v4'

import type { MCPConfig } from './mcp'
import type { Model } from '../old-constants'
import type { TrustedBundleRef } from '../templates/trusted-bundle'
import type { ToolResultOutput } from './messages/content-part'
import type { AgentState, AgentTemplateType } from './session-state'
import type {
  ToolCall,
  AgentState as PublicAgentState,
} from '../templates/initial-agents-dir/types/agent-definition'
import type { Logger } from '../templates/initial-agents-dir/types/util-types'
import type { ToolName } from '../tools/constants'

export type AgentId = `${string}/${string}@${number}.${number}.${number}`

export type OpenRouterReasoningOptions = {
  /**
   * https://openrouter.ai/docs/use-cases/reasoning-tokens
   * One of `max_tokens` or `effort` is required.
   * If `exclude` is true, reasoning will be removed from the response. Default is false.
   */
  enabled?: boolean
  exclude?: boolean
} & (
  | {
      max_tokens: number
    }
  | {
      effort: 'high' | 'medium' | 'low' | 'minimal' | 'none'
    }
)

export type OpenRouterProviderRoutingOptions = {
  /**
   * List of provider slugs to try in order (e.g. ["anthropic", "openai"])
   */
  order?: string[]
  /**
   * Whether to allow backup providers when primary is unavailable (default: true)
   */
  allow_fallbacks?: boolean
  /**
   * Only use providers that support all parameters in your request (default: false)
   */
  require_parameters?: boolean
  /**
   * Control whether to use providers that may store data
   */
  data_collection?: 'allow' | 'deny'
  /**
   * List of provider slugs to allow for this request
   */
  only?: string[]
  /**
   * List of provider slugs to skip for this request
   */
  ignore?: string[]
  /**
   * List of quantization levels to filter by (e.g. ["int4", "int8"])
   */
  quantizations?: Array<
    | 'int4'
    | 'int8'
    | 'fp4'
    | 'fp6'
    | 'fp8'
    | 'fp16'
    | 'bf16'
    | 'fp32'
    | 'unknown'
  >
  /**
   * Sort providers by price, throughput, or latency
   */
  sort?: 'price' | 'throughput' | 'latency'
  /**
   * Maximum pricing you want to pay for this request
   */
  max_price?: {
    prompt?: number | string
    completion?: number | string
    image?: number | string
    audio?: number | string
    request?: number | string
  }
}

export type OpenRouterProviderOptions = {
  models?: string[]
  reasoning?: OpenRouterReasoningOptions
  /**
   * A unique identifier representing your end-user, which can
   * help OpenRouter to monitor and detect abuse.
   */
  user?: string
}

/**
 * Backend agent template with strict validation and Zod schemas
 * Extends the user-facing AgentDefinition but with backend-specific requirements
 */
export type AgentTemplate<
  P = string | undefined,
  T = Record<string, any> | undefined,
> = {
  /** Runtime provenance used to enforce executable-template trust boundaries. */
  executionSource?: 'bundled' | 'local' | 'database'
  /**
   * Opaque process-local reference to the live generator behind a string
   * `handleSteps` (see templates/trusted-handle-steps). Resolves only in the
   * process that registered it and only while the source still matches.
   */
  trustedHandleStepsRef?: string
  /**
   * Content address of a built bundle holding this agent's generator together
   * with its imports (see templates/trusted-bundle). Unlike
   * `trustedHandleStepsRef` it is plain data and crosses process boundaries;
   * the consumer resolves it from its own bundle store and refuses a hash
   * mismatch. Never honoured for database-sourced templates.
   */
  trustedBundleRef?: TrustedBundleRef
  id: AgentTemplateType
  displayName: string
  /**
   * Documentation-only default model for this agent. NOT read at runtime —
   * model resolution is driven entirely by openbuff.json / routes.json
   * (defaultModel, modes, agents[]). Retained on the type so definitions can
   * declare their intended model, but it is never used as a fallback when a
   * route is missing (a missing route is a hard error in this BYOK CLI).
   */
  model?: Model
  reasoningOptions?: OpenRouterReasoningOptions
  providerOptions?: OpenRouterProviderRoutingOptions

  /**
   * Optional per-run cost cap in US cents. When set, runAgentStep lazy-inits
   * this onto agentState on the first step, then enforces after each step's
   * cost accumulation: if creditsUsed exceeds this cap, the turn ends.
   * Undefined = no cap. Mirrors DynamicAgentDefinitionSchema.maxCostCents.
   */
  maxCostCents?: number
  /**
   * Optional per-turn input token cap. When set, runAgentStep ends the turn
   * if a single step's total input tokens exceed this threshold.
   * Undefined = no cap.
   */
  maxTokensPerTurn?: number

  /**
   * Optional per-response output token ceiling forwarded to the provider as
   * maxOutputTokens. When unset, providers apply their own defaults (the
   * Anthropic path defaults to a small ~4k cap), which can truncate large
   * tool-call payloads such as multi-edit transactions mid-JSON. Mirrors
   * DynamicAgentDefinitionSchema.maxOutputTokens.
   */
  /** Optional inference-step ceiling. Omitted/-1 adds no default cap and never refills a tighter remaining budget. */
  maxSteps?: number
  maxOutputTokens?: number

  /**
   * Optional maximum nesting depth for this agent when spawned as a subagent.
   * The root orchestrator runs at depth 0; each spawn increments depth by 1.
   * When a spawn would exceed this depth, executeSubagent rejects it with an
   * actionable error before any work begins, preventing unbounded recursion.
   * Undefined falls back to MAX_SPAWN_DEPTH_DEFAULT (3). Set to a higher value
   * for agents that legitimately need deeper nesting.
   */
  maxSpawnDepth?: number

  mcpServers: Record<string, MCPConfig>
  /** Attached servers granted model-facing all-tools compatibility. [] is selected-only. */
  mcpAllTools?: string[]
  /** Opaque per-server references verified by the originating host. */
  mcpServerReferences?: Record<string, string>
  toolNames: (ToolName | (string & {}))[]
  /** Hidden capabilities callable only from the trusted `handleSteps` generator. */
  programmaticToolNames?: (ToolName | (string & {}))[]
  /**
   * How spawnable agents are exposed to the model. `direct` creates one native
   * tool schema per agent. `generic` keeps the compact agent catalog and routes
   * all spawns through the single `spawn_agents` tool.
   */
  spawnableAgentToolMode?: 'direct' | 'generic'
  terminalPermissionProfile?:
    | 'read-only'
    | 'librarian-read-only'
    | 'git-commit'
    | 'dependency-mutation'
    | 'validation-diagnosis'
    | 'tmux-test'
    | 'workspace-write'
    | 'full-access'
  /** Advisory project-relative glob hints, not a mutation or read authorization boundary. */
  filesystemScope?: {
    read?: string[]
    write?: string[]
  }
  /** Serializable configuration supplied to trusted handleSteps generators. */
  programmaticConfig?: Record<string, unknown>
  spawnableAgents: AgentTemplateType[]

  spawnerPrompt?: string
  systemPrompt: string
  instructionsPrompt: string
  stepPrompt: string
  parentInstructions?: Record<string, string>

  // Required parameters for spawning this agent.
  inputSchema: {
    prompt?: z.ZodSchema<P>
    params?: z.ZodSchema<T>
  }
  includeMessageHistory: boolean
  /**
   * Fine-grained parent-history transfer policy for spawned agents.
   * `none` transfers no parent messages, `pinned` transfers only bounded
   * operational memory blocks, and `full` preserves legacy full-history
   * inheritance. When omitted, includeMessageHistory maps to full/none.
   */
  messageHistoryMode?: 'none' | 'pinned' | 'full'
  /** Allow an inline programmatic agent to replace the parent's message history. */
  propagateMessageHistoryChanges?: boolean
  /**
   * Whether to append model reasoning chunks to this agent's message history.
   * Defaults to false to keep cache-sensitive histories stable.
   */
  includeReasoningInMessageHistory?: boolean
  inheritParentSystemPrompt: boolean
  outputMode: 'last_message' | 'all_messages' | 'structured_output'
  outputSchema?: z.ZodSchema<any>

  handleSteps?: StepHandler<P, T> | string // Function or string of the generator code for running in a sandbox
}

export type StepText = { type: 'STEP_TEXT'; text: string }
export type GenerateN = { type: 'GENERATE_N'; n: number }

// Zod schemas for handleSteps yield values
export const StepTextSchema = z.object({
  type: z.literal('STEP_TEXT'),
  text: z.string(),
  blocked: z.object({ code: z.string().min(1).max(128), message: z.string().min(1).max(4_000) }).optional(),
})

export const GenerateNSchema = z.object({
  type: z.literal('GENERATE_N'),
  n: z.number().int().positive(),
})

export const HandleStepsToolCallSchema = z.object({
  toolName: z.string().min(1),
  input: z.record(z.string(), z.any()),
  includeToolCall: z.boolean().optional(),
})

export const HandleStepsYieldValueSchema = z.union([
  z.literal('STEP'),
  z.literal('STEP_ALL'),
  StepTextSchema,
  GenerateNSchema,
  HandleStepsToolCallSchema,
])

export type HandleStepsYieldValue = z.infer<typeof HandleStepsYieldValueSchema>

export type StepGenerator = Generator<
  Omit<ToolCall, 'toolCallId'> | 'STEP' | 'STEP_ALL' | StepText | GenerateN, // Generic tool call type
  void,
  {
    agentState: PublicAgentState
    toolResult: ToolResultOutput[]
    stepsComplete: boolean
    // True when stepsComplete is due to an explicit fixed step cap
    // (stepsRemaining === 0),
    // not a natural turn end. Orchestrators use this to break out of their loop
    // instead of falling through to the validation/reviewer gate, which would
    // re-yield STEP and re-trigger the step-cap, causing an infinite loop.
    hitStepCap?: boolean
    nResponses?: string[]
  }
>

export type StepHandler<
  P = string | undefined,
  T = Record<string, any> | undefined,
> = (context: {
  agentState: AgentState
  prompt: P
  params: T
  logger: Logger
  config?: Record<string, unknown>
}) => StepGenerator

export { Logger, PublicAgentState }
