import z from 'zod/v4'

import { MAX_SPAWN_BATCH_SIZE } from '../../../constants/agents'
import { agentHandoffSchema } from '../../../types/agent-handoff'
import { normalizeAgentIdForLookup } from '../../../util/agent-id-parsing'

import { jsonObjectSchema } from '../../../types/json'
import {
  $getNativeToolCallExampleString,
  coerceToObject,
  jsonToolResultSchema,
  normalizeSpawnAgentList,
} from '../utils'

import type { $ToolParams } from '../../constants'

export const spawnAgentsOutputSchema = z
  .object({
    agentType: z.string(),
  })
  .and(jsonObjectSchema)
  .array()

export { agentHandoffSchema }

export type { AgentHandoff } from '../../../types/agent-handoff'

const legacyUnversionedHandoffSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => value.schemaVersion === undefined, {
    message:
      'Versioned handoffs must satisfy the complete canonical AgentHandoff schema.',
  })
const spawnHandoffSchema = z.union([
  agentHandoffSchema,
  legacyUnversionedHandoffSchema,
])

const toolName = 'spawn_agents'
const endsAgentStep = true

function getSpawnAgentShortName(agentType: string): string {
  const withoutVersion = agentType.split('@')[0] ?? agentType
  const parts = withoutVersion.split('/')
  return parts[parts.length - 1] ?? agentType
}

export function spawnAgentTypeSelectors(visibleAgentTypes: readonly string[]): string[] {
  const unique = new Set<string>()
  for (const agentType of visibleAgentTypes) {
    const shortName = getSpawnAgentShortName(agentType)
    const canonicalShortName = shortName.replaceAll('_', '-')
    const underscoreShortName = canonicalShortName.replaceAll('-', '_')
    const canonicalId = normalizeAgentIdForLookup(agentType)
    // Only enumerate spelling aliases for this declared target: never drop its
    // pin from an explicitly qualified selector or accept an arbitrary publisher.
    const shortNameStart = canonicalId.lastIndexOf('/') + 1
    const underscoreId = canonicalId.slice(0, shortNameStart) + underscoreShortName +
      canonicalId.slice(shortNameStart + canonicalShortName.length)
    for (const value of [agentType, canonicalShortName, underscoreShortName, canonicalId, underscoreId]) {
      if (value) unique.add(value)
    }
  }
  return [...unique]
}

const spawnAgentTypeDescription =
  'Agent to spawn. Must be a name from the live "You can spawn the following agents" catalog (hyphenated ids; underscores accepted).'

const spawnAgentsInputDescription = `Spawn up to ${MAX_SPAWN_BATCH_SIZE} agents and send a prompt and/or parameters to each of them. These agents will run in parallel. Note that that means they will run independently. Split larger work into bounded waves. If you need to run agents sequentially, use spawn_agents with one agent at a time instead.`

const spawnAgentEntryFields = {
  prompt: z.string().optional().describe('Prompt to send to the agent'),
  background: z
    .boolean()
    .optional()
    .describe(
      'If true, return jobId immediately. Continue independent work; the completion arrives through the agent inbox. Defaults to false (joined).',
    ),
  handoff: spawnHandoffSchema
    .optional()
    .describe(
      'Optional structured handoff; additive — non-consumers still get prompt/params.',
    ),
  params: z
    .preprocess(
      coerceToObject,
      z
        .object({
          // Common agent fields (all optional hints — each agent validates its own required fields)
          command: z
            .string()
            .optional()
            .describe('Terminal command to run (basher, tmux-cli)'),
          what_to_summarize: z
            .string()
            .optional()
            .describe(
              'What information from the command output is desired (basher)',
            ),
          timeout_seconds: z
            .number()
            .optional()
            .describe(
              'Timeout for command in seconds. Omit or -1 for no timeout (default).',
            ),
          save_full_log: z
            .boolean()
            .optional()
            .describe(
              'Save full command output to a /tmp log and extract failure lines for long SYNC command output (basher)',
            ),
          failure_pattern: z
            .string()
            .optional()
            .describe(
              'grep -E failure extraction pattern used with save_full_log (basher)',
            ),
          max_failure_lines: z
            .number()
            .optional()
            .describe(
              'Maximum extracted failure lines to return with save_full_log (basher)',
            ),
          filePaths: z
            .array(z.string())
            .optional()
            .describe('Relevant file paths to read (general-agent)'),
          directoryPaths: z
            .array(z.string())
            .optional()
            .describe('Relevant directory paths to inventory (general-agent)'),
          directories: z
            .array(z.string())
            .optional()
            .describe('Directories to search within (file-picker)'),
          url: z
            .string()
            .optional()
            .describe('Starting URL to navigate to (browser-use)'),
          owned_paths: z
            .array(z.string())
            .optional()
            .describe(
              'Exact task-owned paths eligible for staging (git-committer)',
            ),
          branch_name: z
            .string()
            .optional()
            .describe('Optional branch to create or switch to (git-committer)'),
          branch_switch: z
            .boolean()
            .optional()
            .describe(
              'Create and switch to branch_name when true (git-committer)',
            ),
          allow_dirty_branch: z
            .boolean()
            .optional()
            .describe(
              'Allow branch create/switch on a dirty worktree (git-committer)',
            ),
          push: z
            .boolean()
            .optional()
            .describe(
              'Push the resulting feature branch when authorized (git-committer)',
            ),
          remote: z
            .string()
            .optional()
            .describe('Remote used for fetch/push (git-committer)'),
          snapshot_id: z
            .string()
            .optional()
            .describe(
              'Optional gate-assigned snapshot token (reviewer specialists). Runtime-owned spawns pass the gate-assigned v3:… token; manual spawns omit this key entirely.',
            ),
          changed_files: z
            .array(z.string())
            .optional()
            .describe('Changed file paths to review (security-reviewer)'),
          snapshot_fingerprint: z
            .string()
            .optional()
            .describe('Opaque snapshot token to echo (security-reviewer)'),
          manager: z
            .string()
            .optional()
            .describe(
              'Package manager selected from repository manifests (dependency-manager)',
            ),
          operation: z
            .string()
            .optional()
            .describe(
              'Dependency operation: add, remove, sync, restore, or update (dependency-manager)',
            ),
          packages: z
            .array(z.string())
            .optional()
            .describe('Exact package specifications (dependency-manager)'),
          workspace: z
            .string()
            .optional()
            .describe('Optional workspace selector (dependency-manager)'),
          repoUrl: z
            .string()
            .optional()
            .describe('GitHub repository URL to clone (librarian)'),
          retainClone: z
            .boolean()
            .optional()
            .describe(
              'Retain the owned /tmp clone after completion (librarian)',
            ),
          patterns: z
            .array(z.string())
            .optional()
            .describe('Optional search or path patterns'),
          files: z
            .array(z.string())
            .optional()
            .describe('Exact files in scope (reviewer specialists)'),
          prompts: z
            .array(z.string())
            .optional()
            .describe('Optional agent-specific prompts'),
        })
        .catchall(z.any()),
    )
    .optional()
    .describe('Parameters object for the agent'),
}

// Provider-facing projection of one spawn entry. Runtime validation still runs
// the full `spawnAgentEntryFields` (canonical AgentHandoff, params coercion);
// this copy only shapes what the model is shown. The versioned handoff schema
// alone cost ~1.1k tokens on every request, so its shape is documented once in
// the tool description, and per-agent params come from the spawnable-agent
// catalog's required/optional param hints instead of a merged property list.
const spawnAgentProviderEntryFields = {
  prompt: spawnAgentEntryFields.prompt,
  background: spawnAgentEntryFields.background,
  handoff: z.record(z.string(), z.unknown()).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
}

function spawnAgentsAgentsArraySchema(agentTypeSchema: z.ZodTypeAny) {
  return z
    .object({
      agent_type: agentTypeSchema,
      ...spawnAgentProviderEntryFields,
    })
    .array()
    .min(1)
    .max(
      MAX_SPAWN_BATCH_SIZE,
      `A spawn batch can contain at most ${MAX_SPAWN_BATCH_SIZE} agents. Split larger work into bounded waves.`,
    )
}

function buildSpawnAgentsProviderSchema(agentTypeSchema: z.ZodTypeAny) {
  return z
    .object({
      agents: z.preprocess(
        (value) => normalizeSpawnAgentList(value),
        spawnAgentsAgentsArraySchema(agentTypeSchema),
      ),
    })
    .describe(spawnAgentsInputDescription)
}

export function buildSpawnAgentsProviderInputSchema(
  visibleAgentTypes: string[],
) {
  const uniqueValues = spawnAgentTypeSelectors(visibleAgentTypes)
  if (uniqueValues.length === 0) {
    return buildSpawnAgentsProviderSchema(
      z.string().describe(spawnAgentTypeDescription),
    )
  }

  return buildSpawnAgentsProviderSchema(
    z
      .enum(uniqueValues as [string, ...string[]])
      .describe(
        `Agent to spawn from the live catalog: ${uniqueValues.join(', ')}. Must be a name from the live "You can spawn the following agents" catalog (hyphenated ids; underscores accepted).`,
      ),
  )
}

const inputSchema = z
  .object({
    agents: z.preprocess(
      (value) => normalizeSpawnAgentList(value),
      z
        .object({
          agent_type: z.string().describe(spawnAgentTypeDescription),
          ...spawnAgentEntryFields,
        })
        .array()
        .min(1)
        .max(
          MAX_SPAWN_BATCH_SIZE,
          `A spawn batch can contain at most ${MAX_SPAWN_BATCH_SIZE} agents. Split larger work into bounded waves.`,
        ),
    ),
  })
  .describe(spawnAgentsInputDescription)
const description = `
Spawn up to ${MAX_SPAWN_BATCH_SIZE} agents in parallel. Pass \`agents\` as a real array of objects, not JSON strings.

- \`agent_type\` is an agent name from the live "You can spawn the following agents" catalog (hyphenated ids; underscores accepted), **not a tool name**: call tools such as read_files directly instead of wrapping them in spawn_agents. Prefer spawn_agents over single-agent tool aliases so agents run in parallel.
- Put agent-specific fields in \`params\`, not only the prompt; the catalog lists each agent's required and optional params. Reviewer-family \`snapshot_id\` is not a manual param: manual spawns omit it entirely (the runtime mints it only for its own spawns); put scoped files in \`params.files\` and the question in the prompt.
- \`handoff\` is optional except for repair-editor, but any handoff must be a complete versioned envelope: { schemaVersion: 1, taskId, role (e.g. "repair-editor"), objective, requirements: [{ id, text, required }], acceptanceCriteria: [{ id, behavior, verification }], context, nonGoals: [], findings: [{ id, text, files, snapshotFingerprint }] (at least one), permissions: { readablePaths, writablePaths, allowedTools } }. Optional fields include currentBehavior, desiredBehavior, invariants, risks, unknowns, constraints, and successCriteria.
- \`background: true\` returns a jobId immediately; results arrive via the agent inbox on a later step. When blocked, use \`agent_inbox\` with \`op: 'wait'\` instead of polling.

Example:
${$getNativeToolCallExampleString({
  toolName,
  inputSchema,
  input: {
    agents: [
      {
        agent_type: 'basher',
        prompt: 'Check if tests pass',
        params: { command: 'npm test' },
      },
      {
        agent_type: 'file-picker',
        prompt: 'Find the auth-related files',
        params: { directories: ['src'] },
      },
      {
        agent_type: 'git-committer',
        prompt: 'Commit the task-owned changes',
        params: { owned_paths: ['src/runtime.ts'] },
      },
    ],
  },
  endsAgentStep,
})}
`.trim()

export const spawnAgentsParams = {
  toolName,
  endsAgentStep,
  description,
  inputSchema,
  outputSchema: jsonToolResultSchema(spawnAgentsOutputSchema),
} satisfies $ToolParams
