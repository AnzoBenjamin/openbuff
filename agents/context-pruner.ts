import { publisher } from './constants'

import type { AgentDefinition, ToolCall } from './types/agent-definition'
import type {
  FilePart,
  ImagePart,
  Message,
  TextPart,
  ToolMessage,
  UserMessage,
} from './types/util-types'

/**
 * Extractive context compaction (memory-context-05). This agent is purely
 * programmatic: `handleSteps` only yields `set_messages`. It makes no model
 * call. It keeps recent turns, caps each older item (user, assistant, tool
 * entry, agent result) at a fixed token budget, drops file bodies, and carries
 * reasoning forward only through the `<knowledge_memory>` skeleton. Prose that
 * does not survive the caps is lost; it is not paraphrased. Call it extractive
 * in comments and UI, never an "LLM summary".
 */
const definition: AgentDefinition = {
  id: 'context-pruner',
  publisher,
  displayName: 'Context Pruner',
  // This programmatic agent edits history and does not produce assistant text.
  // set_messages records its successful transaction as structured output.
  outputMode: 'structured_output',

  spawnerPrompt: `Spawn this agent between steps to prune context when it exceeds the limit. It condenses the conversation extractively (truncated excerpts plus a knowledge-memory skeleton); it does not write an LLM summary.`,

  inputSchema: {
    params: {
      type: 'object',
      properties: {
        maxContextLength: {
          type: 'number',
        },
        assistantToolBudget: {
          type: 'number',
        },
        userBudget: {
          type: 'number',
        },
        toolFactsBudget: {
          type: 'number',
        },
        cacheExpiryMs: {
          type: 'number',
        },
        semanticBudget: {
          type: 'object',
          properties: {
            triggerBudgetTokens: {
              type: 'number',
            },
            targetBudgetTokens: {
              type: 'number',
            },
          },
        },
        taskMemory: {
          type: 'object',
        },
        workspaceState: {
          type: 'object',
          properties: {
            revision: {
              type: 'number',
            },
            snapshotId: {
              type: 'string',
            },
          },
        },
        archivePointers: {
          type: 'array',
          items: {
            type: 'string',
          },
        },
      },
      required: [],
    },
  },

  inheritParentSystemPrompt: true,
  includeMessageHistory: true,
  messageHistoryMode: 'full',
  propagateMessageHistoryChanges: true,

  handleSteps: function* ({ agentState, params }) {
    // =============================================================================
    // Constants (must be inside handleSteps since it's serialized to a string)
    // =============================================================================

    /** Agent IDs whose output should be excluded from spawn_agents results */
    const SPAWN_AGENTS_OUTPUT_BLACKLIST = [
      'file-picker',
      'code-reviewer',
      'security-reviewer',
    ]
    const REVIEWER_AGENT_TYPES = ['code-reviewer', 'security-reviewer']

    /** Limits for truncating long messages in the summary (estimated tokens) */
    const USER_MESSAGE_LIMIT = 13_000
    const ASSISTANT_MESSAGE_LIMIT = 1_300
    const TOOL_ENTRY_LIMIT = 2_000 // Win2: reduced from 5000 (keep CHARS_PER_TOKEN=3 scale) for leaner lifecycle; postEditCapabilities preserved via knowledge_memory
    const SPAWN_PROMPT_LIMIT = 240
    const SPAWN_PARAMS_LIMIT = 240
    const AGENT_RESULT_LIMIT = 900
    const REVIEWER_RESULT_LIMIT = 1_200
    const MAX_TODO_TASKS_IN_SUMMARY = 8

    /** Approximate characters per token (matches estimateTokens heuristic) */
    const CHARS_PER_TOKEN = 3

    /**
     * Share of the model-aware summary target reserved for assistant text and
     * tool-call summaries. Tool results are tracked separately.
     */
    const ASSISTANT_TOOL_BUDGET_FRACTION = 0.4

    /**
     * Share reserved for user content. User goals are also protected in the
     * structured <knowledge_memory> block, reducing reliance on free text.
     */
    const USER_BUDGET_FRACTION = 0.3

    /**
     * Share reserved for tool-result entries ("facts learned from tools"),
     * independent of conversational role. Operational memory therefore does
     * not compete with assistant text or user text.
     */
    const TOOL_FACTS_BUDGET_FRACTION = 0.3

    /** Fudge factor for token count threshold to trigger pruning earlier */
    const TOKEN_COUNT_FUDGE_FACTOR = 1_000

    /**
     * Default pruning threshold for the extractive context-pruner agent. Keep
     * below provider hard limits because tool schemas and step prompts are
     * added after history.
     *
     * Unknown provider windows retain the conservative 140k/100k trigger and
     * target. Resolved windows scale with bounded ratios, leaving explicit
     * headroom for tools, system prompt, output, and provider accounting.
     *
     * SINGLE SOURCE OF TRUTH: `packages/agent-runtime/src/util/context-pruning.ts`
     * (getSemanticCompactionBudget / getModelContextReservedTokens).
     * The block below is GENERATED from that module by
     * `scripts/generate-pruner-budgets.ts` — do not hand-edit it. Change the
     * canonical constants there, then run
     * `bun run scripts/generate-pruner-budgets.ts --write agents/context-pruner.ts`
     * (or `bun --cwd cli run prebuild:agents`). Freshness is enforced
     * structurally by `agents/__tests__/pruner-budgets-freshness.test.ts`, so a
     * one-sided edit fails as a stale region instead of a value drift check.
     */
    // <pruner-budgets-generated> DO NOT EDIT — regenerate via: bun run scripts/generate-pruner-budgets.ts
    // Source of truth: packages/agent-runtime/src/util/context-pruning.ts
    // handleSteps is serialized (new Function) and cannot import the
    // canonical module, so these literals are generated, not hand-copied.
    const DEFAULT_MAX_CONTEXT_LENGTH = 140_000 // DEFAULT_SEMANTIC_COMPACTION_TRIGGER_TOKENS
    const DEFAULT_TARGET_CONTEXT_LENGTH = 100_000 // DEFAULT_SEMANTIC_COMPACTION_TARGET_TOKENS
    const SEMANTIC_TRIGGER_FRACTION = 0.78 // SEMANTIC_COMPACTION_TRIGGER_FRACTION
    const SEMANTIC_EVICTION_FRACTION = 0.7
    const SEMANTIC_TARGET_FRACTION = 0.4 // SEMANTIC_COMPACTION_TARGET_FRACTION
    const SEMANTIC_HEADROOM_FRACTION = 0.15 // SEMANTIC_COMPACTION_HEADROOM_FRACTION
    const SEMANTIC_MIN_HEADROOM_TOKENS = 32_000 // SEMANTIC_COMPACTION_MIN_HEADROOM_TOKENS
    const SEMANTIC_MAX_HEADROOM_TOKENS = 160_000 // SEMANTIC_COMPACTION_MAX_HEADROOM_TOKENS
    const SEMANTIC_MIN_TARGET_TOKENS = 72_000 // SEMANTIC_COMPACTION_MIN_TARGET_TOKENS
    const SEMANTIC_MAX_TARGET_TOKENS = 420_000 // SEMANTIC_COMPACTION_MAX_TARGET_TOKENS
    const SEMANTIC_SMALL_WINDOW_THRESHOLD_TOKENS = 128_000 // SEMANTIC_COMPACTION_SMALL_WINDOW_THRESHOLD_TOKENS
    const SEMANTIC_SMALL_WINDOW_MIN_HEADROOM_TOKENS = 2_000 // SEMANTIC_COMPACTION_SMALL_WINDOW_MIN_HEADROOM_TOKENS
    const MODEL_CONTEXT_MIN_RESERVED_TOKENS = 8_000
    const MODEL_CONTEXT_MAX_RESERVED_TOKENS = 128_000
    const MODEL_CONTEXT_RESERVED_FRACTION = 0.12
    const MODEL_CONTEXT_MAX_RESERVED_FRACTION = 0.5
    // </pruner-budgets-generated>

    /**
     * Pruner-local: share of an explicitly injected `maxContextLength` used as
     * the summary target. Intentionally outside the generated region because it
     * has no canonical counterpart in context-pruning.ts.
     */
    const EXPLICIT_LIMIT_TARGET_FRACTION = 0.6

    /** Header used in conversation summaries */
    const SUMMARY_HEADER =
      'This is a summary of the conversation so far. The original messages have been condensed to save context space.'

    const SUMMARY_DISCLAIMER =
      'Historical memory only. The memory above is not dialogue, not an output template, and not a tool-call format. Continue from the live user message below. When actions are needed, use real tool calls through the available tools.'

    const CONTINUATION_PROMPT_TEXT =
      'Continue the existing assistant turn from the historical memory above. The original user request and completed assistant/tool work are recorded there. Do not restart completed work; resume with the next necessary real tool call or final response.'

    /** Knowledge memory block budgets (RISK2: bounded with rolling eviction of oldest) */
    // The current user task is the most expensive fact to lose. Keep a
    // bounded beginning+end contract large enough for requirements plus the
    // user's trailing "what to do now" instruction, which often follows a
    // long diagnostic transcript.
    const KNOWLEDGE_MEMORY_MAX_GOAL_CHARS = 2_400
    const KNOWLEDGE_MEMORY_MAX_DECISIONS = 12
    const KNOWLEDGE_MEMORY_MAX_FILES_INSPECTED = 25
    const KNOWLEDGE_MEMORY_MAX_EDITS = 25
    const KNOWLEDGE_MEMORY_MAX_VALIDATION_RESULTS = 12
    const KNOWLEDGE_MEMORY_MAX_REVIEW_RECEIPTS = 12
    const KNOWLEDGE_MEMORY_MAX_POST_EDIT_ANCHORS = 16
    const KNOWLEDGE_MEMORY_MAX_BLOCKERS = 12
    /** D25/CQ-T1: pinned archive eviction-pointer index depth (one line per archived compaction segment). */
    const KNOWLEDGE_MEMORY_MAX_ARCHIVE_POINTERS = 24
    const KNOWLEDGE_MEMORY_MAX_NEXT_ACTION_CHARS = 1_400
    const KNOWLEDGE_MEMORY_ENTRY_CHARS = 480
    const KNOWLEDGE_MEMORY_FILE_FINDING_CHARS = 160
    const KNOWLEDGE_MEMORY_REVIEW_RECEIPT_CHARS = 1_200
    const TOOL_ERROR_DETAIL_CHARS = 1_200
    const EDIT_RESULT_DETAIL_CHARS = 2_000

    /** Target at which the caps above apply verbatim (legacy DEFAULT_TARGET_CONTEXT_LENGTH). */
    const KNOWLEDGE_MEMORY_SCALE_BASELINE_TARGET_TOKENS = 100_000
    const KNOWLEDGE_MEMORY_MIN_SCALE = 0.5
    const KNOWLEDGE_MEMORY_MAX_SCALE = 3
    /** The pinned block may not exceed this share of the summary target. */
    const KNOWLEDGE_MEMORY_MAX_BUDGET_FRACTION = 0.25
    /** Floor so a tiny window still keeps a usable task contract. */
    const KNOWLEDGE_MEMORY_MIN_BUDGET_TOKENS = 1_500
    const KNOWLEDGE_MEMORY_MIN_GOAL_CHARS = 480
    const KNOWLEDGE_MEMORY_MIN_NEXT_ACTION_CHARS = 240
    /** Share of a list dropped per ceiling-eviction pass (bounds re-render cost). */
    const KNOWLEDGE_MEMORY_EVICTION_CHUNK_FRACTION = 0.25

    /** Tool categories for knowledge memory extraction */
    const FILE_INSPECTION_TOOLS = [
      'read_files',
      'read_outline',
      'read_subtree',
      'read_image',
      'code_search',
      'query_index',
      'glob',
      'list_directory',
      'file_picker',
    ]
    const EDIT_TOOLS = [
      'str_replace',
      'write_file',
      'rewrite_symbol',
      'edit_transaction',
      'replace_range',
      'apply_patch',
      'apply_smart_patch',
    ]
    const VALIDATION_TOOLS = ['run_terminal_command', 'basher']

    // Canonical copies of operational-state patterns shared across parsing,
    // extraction, and sanitization. Keep them here so the serialized handler
    // remains self-contained. Only block-removal patterns are global; patterns
    // used with test()/match() stay stateless.
    const OPERATIONAL_STATE_PATTERNS = {
      pinnedBlock:
        /<pinned_active_work_state>[\s\S]*?<\/pinned_active_work_state>\n*/g,
      knowledgeMemoryBlock: /<knowledge_memory>[\s\S]*?<\/knowledge_memory>\n*/g,
      reviewerHeader:
        /^Reviewer findings from (?:code-reviewer|security-reviewer):/i,
      blockingQuestionsHeader: /^Open questions?\s*\(block/i,
      questionBullet: /^[-*]\s*Q\d+\b\s*[:\u2014-]/i,
      workflowHeader: /^Workflow todo progress \(authoritative resumable state\):/i,
      workflowCompleted: /^Completed \d+\/\d+\./i,
      workflowContinuation: /^Continue from this item;/i,
    }

    // =============================================================================
    // Helper Functions (must be inside handleSteps since it's serialized to a string)
    // =============================================================================

    /**
     * Truncates long text with 80% from the beginning and 20% from the end.
     */
    function truncateLongText(text: string, limit: number): string {
      if (text.length <= limit) {
        return text
      }
      const availableChars = limit - 50 // 50 chars for the truncation notice
      const prefixLength = Math.floor(availableChars * 0.8)
      const suffixLength = availableChars - prefixLength
      const prefix = text.slice(0, prefixLength)
      const suffix = text.slice(-suffixLength)
      const truncatedChars = text.length - prefixLength - suffixLength
      return `${prefix}\n\n[...truncated ${truncatedChars} chars...]\n\n${suffix}`
    }

    /**
     * Extracts text content from a message.
     */
    function getTextContent(message: Message): string {
      if (typeof message.content === 'string') {
        return message.content
      }
      if (Array.isArray(message.content)) {
        return message.content
          .filter(
            (part: Record<string, unknown>) =>
              part.type === 'text' && typeof part.text === 'string',
          )
          .map((part: Record<string, unknown>) => part.text as string)
          .join('\n')
      }
      return ''
    }

    /**
     * Summarizes a tool call into a human-readable description.
     */
    function summarizeToolCall(
      toolName: string,
      input: Record<string, unknown>,
    ): string {
      switch (toolName) {
        case 'read_files': {
          const paths = input.paths as string[] | undefined
          const ranges = input.ranges as
            | Array<{ path?: string; startLine?: number; endLine?: number }>
            | undefined
          const windows = input.windows as
            | Array<{ path?: string; window?: number }>
            | undefined
          const around = input.around as
            | Array<{ path?: string; match?: string; occurrence?: number }>
            | undefined
          const symbol = input.symbol as
            | Array<{ path?: string; name?: string; occurrence?: number }>
            | undefined
          const symbols = input.symbols as
            | Array<{ path?: string; names?: string[] }>
            | undefined
          const parts: string[] = []
          if (paths && paths.length > 0) {
            parts.push(`inspected files: ${paths.join(', ')}`)
          }
          if (ranges && ranges.length > 0) {
            parts.push(
              `ranges: ${ranges
                .map((r) => `${r.path}:${r.startLine ?? ''}-${r.endLine ?? ''}`)
                .join(', ')}`,
            )
          }
          if (windows && windows.length > 0) {
            parts.push(
              `windows: ${windows
                .map((w) => `${w.path}:win ${w.window ?? 1}`)
                .join(', ')}`,
            )
          }
          if (around && around.length > 0) {
            parts.push(
              `around: ${around
                .map(
                  (a) =>
                    `${a.path}@"${a.match ?? ''}"${a.occurrence ? `#${a.occurrence}` : ''}`,
                )
                .join(', ')}`,
            )
          }
          if (symbol && symbol.length > 0) {
            parts.push(
              `symbol: ${symbol
                .map(
                  (s) =>
                    `${s.path}#${s.name ?? ''}${s.occurrence ? `#${s.occurrence}` : ''}`,
                )
                .join(', ')}`,
            )
          }
          if (symbols && symbols.length > 0) {
            parts.push(
              `symbols: ${symbols
                .map((s) => `${s.path}#${(s.names ?? []).join('|')}`)
                .join(', ')}`,
            )
          }
          if (parts.length === 0) return 'inspected files'
          // File bodies are dropped from this summary; the path/range/symbol
          // pointer lets the agent cheaply re-fetch the exact content via
          // read_files (or read_outline) instead of relying on the lossy
          // summary.
          return `${parts.join('; ')} (re-fetch with read_files if needed)`
        }
        case 'write_file': {
          const path = input.path as string | undefined
          return path ? `wrote file: ${path}` : 'wrote a file'
        }
        case 'str_replace': {
          const path = input.path as string | undefined
          return path ? `edited file: ${path}` : 'edited a file'
        }
        case 'read_subtree': {
          const paths = input.paths as string[] | undefined
          if (paths && paths.length > 0) {
            return `inspected subtrees: ${paths.join(', ')}`
          }
          return 'inspected a subtree'
        }
        case 'code_search': {
          const pattern = input.pattern as string | undefined
          const flags = input.flags as string | undefined
          if (pattern && flags) {
            return `code search for "${pattern}" (${flags})`
          }
          return pattern ? `code search for "${pattern}"` : 'code search'
        }
        case 'glob': {
          const pattern = input.pattern as string | undefined
          return pattern ? `glob search for ${pattern}` : 'glob search'
        }
        case 'list_directory': {
          const path = input.path as string | undefined
          return path ? `listed directory: ${path}` : 'listed a directory'
        }
        case 'find_files': {
          const prompt = input.prompt as string | undefined
          return prompt
            ? `file-finding request: "${prompt}"`
            : 'file-finding request'
        }
        case 'run_terminal_command': {
          const command = input.command as string | undefined
          if (command) {
            const shortCmd =
              command.length > 50 ? command.slice(0, 50) + '...' : command
            return `ran command: ${shortCmd}`
          }
          return 'ran a terminal command'
        }
        case 'spawn_agents':
        case 'spawn_agent_inline': {
          const agents = input.agents as
            | Array<{
                agent_type: string
                prompt?: string
                params?: Record<string, unknown>
              }>
            | undefined
          const agentType = input.agent_type as string | undefined
          const prompt = input.prompt as string | undefined
          const agentParams = input.params as
            | Record<string, unknown>
            | undefined

          if (agents && agents.length > 0) {
            const agentDetails = agents.map((a) => {
              let detail = a.agent_type
              const extras: string[] = []
              if (a.prompt) {
                const truncatedPrompt =
                  a.prompt.length > SPAWN_PROMPT_LIMIT
                    ? a.prompt.slice(0, SPAWN_PROMPT_LIMIT) + '...'
                    : a.prompt
                extras.push(`prompt: "${truncatedPrompt}"`)
              }
              if (a.params && Object.keys(a.params).length > 0) {
                const paramsStr = JSON.stringify(a.params)
                const truncatedParams =
                  paramsStr.length > SPAWN_PARAMS_LIMIT
                    ? paramsStr.slice(0, SPAWN_PARAMS_LIMIT) + '...'
                    : paramsStr
                extras.push(`params: ${truncatedParams}`)
              }
              if (extras.length > 0) {
                detail += ` (${extras.join(', ')})`
              }
              return detail
            })
            return `delegated agents:\n${agentDetails.map((d) => `- ${d}`).join('\n')}`
          }
          if (agentType) {
            const extras: string[] = []
            if (prompt) {
              const truncatedPrompt =
                prompt.length > SPAWN_PROMPT_LIMIT
                  ? prompt.slice(0, SPAWN_PROMPT_LIMIT) + '...'
                  : prompt
              extras.push(`prompt: "${truncatedPrompt}"`)
            }
            if (agentParams && Object.keys(agentParams).length > 0) {
              const paramsStr = JSON.stringify(agentParams)
              const truncatedParams =
                paramsStr.length > SPAWN_PARAMS_LIMIT
                  ? paramsStr.slice(0, SPAWN_PARAMS_LIMIT) + '...'
                  : paramsStr
              extras.push(`params: ${truncatedParams}`)
            }
            if (extras.length > 0) {
              return `delegated agent ${agentType} (${extras.join(', ')})`
            }
            return `delegated agent ${agentType}`
          }
          return 'delegated agent work'
        }
        case 'write_todos': {
          const todos = input.todos as
            | Array<{ task: string; completed: boolean }>
            | undefined
          if (todos) {
            const completed = todos.filter((t) => t.completed).length
            const incomplete = todos.filter((t) => !t.completed)
            if (incomplete.length === 0) {
              return `Todos: ${completed}/${todos.length} complete (all done!)`
            }
            const visibleIncomplete = incomplete.slice(
              0,
              MAX_TODO_TASKS_IN_SUMMARY,
            )
            const remainingTasks = visibleIncomplete
              .map((t) => `- ${t.task}`)
              .join('\n')
            const omittedCount = incomplete.length - visibleIncomplete.length
            const omittedNote =
              omittedCount > 0 ? `\n- ...${omittedCount} more not shown` : ''
            return `Todos: ${completed}/${todos.length} complete. Remaining:\n${remainingTasks}${omittedNote}`
          }
          return 'Updated todos'
        }
        case 'ask_user': {
          const questions = input.questions as
            | Array<{ question: string }>
            | undefined
          if (questions && questions.length > 0) {
            const questionTexts = questions.map((q) => q.question).join('; ')
            const truncated =
              questionTexts.length > 200
                ? questionTexts.slice(0, 200) + '...'
                : questionTexts
            return `Asked user: ${truncated}`
          }
          return 'Asked user question'
        }
        case 'suggest_followups':
          return 'Suggested followups'
        case 'web_search': {
          const url = input.url as string | undefined
          const query = input.query as string | undefined
          if (url) return `web fetch: ${url}`
          return query ? `web search for "${query}"` : 'web search'
        }
        case 'read_docs': {
          const libraryTitle = input.libraryTitle as string | undefined
          const topic = input.topic as string | undefined
          if (libraryTitle && topic) {
            return `consulted docs: ${libraryTitle} - ${topic}`
          }
          return libraryTitle
            ? `consulted docs: ${libraryTitle}`
            : 'consulted docs'
        }
        case 'set_output':
          return 'set structured output'
        case 'set_messages':
          return 'updated message history'
        default:
          return `used tool ${toolName}`
      }
    }

    // =============================================================================
    // Main Logic
    // =============================================================================

    const messages = agentState.messageHistory
    const resolvedContextWindow = agentState.contextWindowTokens
    const hasResolvedContextWindow =
      typeof resolvedContextWindow === 'number' &&
      Number.isFinite(resolvedContextWindow) &&
      resolvedContextWindow > 0
    const injectedSemanticBudget =
      params?.semanticBudget && typeof params.semanticBudget === 'object'
        ? params.semanticBudget
        : undefined
    const injectedTrigger = injectedSemanticBudget?.triggerBudgetTokens
    const injectedTarget = injectedSemanticBudget?.targetBudgetTokens
    const hasInjectedSemanticBudget =
      typeof injectedTrigger === 'number' &&
      Number.isFinite(injectedTrigger) &&
      injectedTrigger > 0 &&
      typeof injectedTarget === 'number' &&
      Number.isFinite(injectedTarget) &&
      injectedTarget > 0

    // Compatibility fallback for direct template execution in tests/custom
    // runtimes. Production injects the authoritative runtime budget above.
    let fallbackTrigger = DEFAULT_MAX_CONTEXT_LENGTH
    let fallbackTarget = DEFAULT_TARGET_CONTEXT_LENGTH
    if (hasResolvedContextWindow) {
      if (resolvedContextWindow < SEMANTIC_SMALL_WINDOW_THRESHOLD_TOKENS) {
        const reservedTokens = Math.min(
          Math.max(
            1,
            Math.floor(
              resolvedContextWindow * MODEL_CONTEXT_MAX_RESERVED_FRACTION,
            ),
          ),
          Math.min(
            MODEL_CONTEXT_MAX_RESERVED_TOKENS,
            Math.max(
              MODEL_CONTEXT_MIN_RESERVED_TOKENS,
              Math.floor(
                resolvedContextWindow * MODEL_CONTEXT_RESERVED_FRACTION,
              ),
            ),
          ),
        )
        const providerSafeMessageLimit = Math.max(
          1,
          resolvedContextWindow - reservedTokens,
        )
        const semanticHeadroom = Math.max(
          1,
          Math.min(
            SEMANTIC_MIN_HEADROOM_TOKENS,
            Math.max(
              SEMANTIC_SMALL_WINDOW_MIN_HEADROOM_TOKENS,
              Math.floor(providerSafeMessageLimit * 0.25),
            ),
          ),
        )
        fallbackTrigger = Math.max(
          1,
          Math.min(
            Math.floor(providerSafeMessageLimit * SEMANTIC_TRIGGER_FRACTION),
            providerSafeMessageLimit - semanticHeadroom,
          ),
        )
        fallbackTarget = Math.max(
          1,
          Math.min(
            Math.floor(providerSafeMessageLimit * SEMANTIC_TARGET_FRACTION),
            fallbackTrigger - 1,
          ),
        )
      } else {
        const semanticHeadroom = Math.min(
          SEMANTIC_MAX_HEADROOM_TOKENS,
          Math.max(
            SEMANTIC_MIN_HEADROOM_TOKENS,
            Math.floor(resolvedContextWindow * SEMANTIC_HEADROOM_FRACTION),
          ),
        )
        fallbackTrigger = Math.max(
          1,
          Math.min(
            Math.floor(resolvedContextWindow * SEMANTIC_TRIGGER_FRACTION),
            resolvedContextWindow - semanticHeadroom,
          ),
        )
        fallbackTarget = Math.max(
          1,
          Math.min(
            Math.min(
              SEMANTIC_MAX_TARGET_TOKENS,
              Math.max(
                SEMANTIC_MIN_TARGET_TOKENS,
                Math.floor(resolvedContextWindow * SEMANTIC_TARGET_FRACTION),
              ),
            ),
            fallbackTrigger - 1,
          ),
        )
      }
    }
    const modelAwareDefaultContextLength = hasInjectedSemanticBudget
      ? injectedTrigger
      : fallbackTrigger
    const modelAwareTargetContextLength = hasInjectedSemanticBudget
      ? injectedTarget
      : fallbackTarget
    const maxContextLength: number =
      params?.maxContextLength ?? modelAwareDefaultContextLength
    const targetContextLength =
      params?.maxContextLength === undefined
        ? modelAwareTargetContextLength
        : Math.max(
            1,
            Math.min(
              modelAwareTargetContextLength,
              Math.floor(maxContextLength * EXPLICIT_LIMIT_TARGET_FRACTION),
            ),
          )

    // STEP 0: Always remove the last INSTRUCTIONS_PROMPT and SUBAGENT_SPAWN
    // (these are inserted for the context-pruner subagent itself)
    let currentMessages = [...messages]
    const lastInstructionsPromptIndex = currentMessages.findLastIndex(
      (message) => message.tags?.includes('INSTRUCTIONS_PROMPT'),
    )
    if (lastInstructionsPromptIndex !== -1) {
      currentMessages.splice(lastInstructionsPromptIndex, 1)
    }
    const lastSubagentSpawnIndex = currentMessages.findLastIndex((message) =>
      message.tags?.includes('SUBAGENT_SPAWN'),
    )
    if (lastSubagentSpawnIndex !== -1) {
      currentMessages.splice(lastSubagentSpawnIndex, 1)
    }

    // Also remove the params USER_PROMPT if params were provided to this agent
    // (this is the message like <user_message>{"cacheExpiryMs": 600000}</user_message>)
    if (params && Object.keys(params).length > 0) {
      const lastUserPromptIndex = currentMessages.findLastIndex((message) =>
        message.tags?.includes('USER_PROMPT'),
      )
      const candidate =
        lastUserPromptIndex !== -1
          ? currentMessages[lastUserPromptIndex]
          : undefined
      const candidateText = candidate
        ? getTextContent(candidate)
            .trim()
            .replace(/^<user_message>\s*/i, '')
            .replace(/\s*<\/user_message>$/i, '')
        : ''
      let isParamsPrompt = false
      if (candidateText) {
        try {
          const parsed = JSON.parse(candidateText)
          isParamsPrompt =
            parsed !== null &&
            typeof parsed === 'object' &&
            !Array.isArray(parsed) &&
            Object.keys(parsed).some((key) =>
              Object.prototype.hasOwnProperty.call(params, key),
            )
        } catch {
          isParamsPrompt = false
        }
      }
      if (lastUserPromptIndex !== -1 && isParamsPrompt) {
        currentMessages.splice(lastUserPromptIndex, 1)
      }
    }

    // Check if we need to prune at all.
    // Prune ONLY when context exceeds the token threshold.
    // Cache-TTL expiry (cacheWillMiss) no longer triggers summarization —
    // summarizing on every 5-min gap destroys stable cache prefixes and
    // causes rapid cache refill (the "cache fills up fast" symptom).
    // The provider simply re-writes the cache, which is cheaper than
    // regenerating a summary blob.
    const estimatedContextTokens = Math.ceil(
      currentMessages.reduce(
        (total, message) => total + getTextContent(message).length,
        0,
      ) / CHARS_PER_TOKEN,
    )
    const contextTokenCount = Math.max(
      agentState.contextTokenCount ?? 0,
      estimatedContextTokens,
    )
    if (!params?.forceCompaction && contextTokenCount + TOKEN_COUNT_FUDGE_FACTOR <= maxContextLength) {
      yield {
        toolName: 'set_messages',
        input: { messages: currentMessages },
        includeToolCall: false,
      }
      return
    }

    // === SUMMARIZATION MODE ===
    // Find and extract the last remaining INSTRUCTIONS_PROMPT message (for the parent agent)
    // to be preserved as the second message after the summary
    let instructionsPromptMessage: Message | null = null
    const lastRemainingInstructionsIndex = currentMessages.findLastIndex(
      (message) => message.tags?.includes('INSTRUCTIONS_PROMPT'),
    )
    if (lastRemainingInstructionsIndex !== -1) {
      instructionsPromptMessage =
        currentMessages[lastRemainingInstructionsIndex]
      currentMessages.splice(lastRemainingInstructionsIndex, 1)
    }

    // === SUMMARIZATION STRATEGY ===
    // 1. Summarize ALL messages (apply transformations: truncation, tool summaries, etc.)
    // 2. Walk backwards through summarized parts to apply token budgets
    // 3. Older summarized parts beyond the budgets are dropped

    const liveRequestIndex = currentMessages.findLastIndex((message) => {
      if (message.role !== 'user' || !message.tags?.includes('USER_PROMPT')) return false
      const text = getTextContent(message).trim().replace(/^<user_message>\s*/, '').replace(/\s*<\/user_message>$/, '').trim()
      return !/^\/compact(?:\s|$)|^compact$/i.test(text)
    })
    const candidateRequest = params?.activeRequest
    const protectedActiveRequest: UserMessage | undefined = candidateRequest?.role === 'user' && Array.isArray(candidateRequest.content)
      ? candidateRequest
      : liveRequestIndex !== -1 ? currentMessages[liveRequestIndex] as UserMessage : undefined
    const requestReserve = protectedActiveRequest
      ? Math.ceil(getTextContent(protectedActiveRequest).length / CHARS_PER_TOKEN)
      : 0
    const summaryTarget = Math.max(1, targetContextLength - requestReserve)
    const assistantToolBudget: number =
      params?.assistantToolBudget ??
      Math.floor(summaryTarget * ASSISTANT_TOOL_BUDGET_FRACTION)
    const userBudget: number =
      params?.userBudget ??
      Math.floor(summaryTarget * USER_BUDGET_FRACTION)
    const toolFactsBudget: number =
      params?.toolFactsBudget ??
      Math.floor(summaryTarget * TOOL_FACTS_BUDGET_FRACTION)

    function shouldExcludeMessage(message: Message): boolean {
      if (message.tags?.includes('INSTRUCTIONS_PROMPT')) return true
      if (message.tags?.includes('STEP_PROMPT')) return true
      if (message.tags?.includes('SUBAGENT_SPAWN')) return true
      return false
    }

    function isConversationSummary(message: Message): boolean {
      if (message.role !== 'user') return false
      if (message.tags?.includes('COMPACTED_CONVERSATION')) return true
      if (message.tags?.length) return false
      // Old runtime summaries were untagged. Only recognize the generated
      // envelope, not a user request that happens to mention its markup.
      const text = getTextContent(message).trimStart().replace(/^<system>\s*/, '')
      const opening = '<conversation_summary>'
      return text.startsWith(opening) && text.slice(opening.length).trimStart().startsWith(SUMMARY_HEADER) && text.includes('</conversation_summary>')
    }

    function extractSummaryContent(message: Message): string {
      const text = getTextContent(message)
      const match = text.match(
        /<conversation_summary>([\s\S]*?)<\/conversation_summary>/,
      )
      if (!match) {
        // A served checkpoint can explicitly mark a clipped historical recap.
        // Retain that text as evidence rather than interpreting it as a new request.
        return message.tags?.includes('COMPACTED_CONVERSATION') ? text.trim() : ''
      }
      let content = match[1].trim()
      if (content.startsWith(SUMMARY_HEADER)) {
        content = content.slice(SUMMARY_HEADER.length).trim()
      }
      const memoryMatch = content.match(
        /<historical_memory>([\s\S]*?)<\/historical_memory>/,
      )
      if (memoryMatch) {
        content = memoryMatch[1].trim()
      }
      return content
    }

    /**
     * Parses a previous summary text blob into role-tagged entries.
     * Splits on the --- separator and determines each chunk's role
     * based on its prefix marker.
     */
    function parseSummaryIntoEntries(summaryText: string): Array<{
      role: 'user' | 'assistant_tool' | 'tool_facts'
      parts: string[]
    }> {
      if (!summaryText.trim()) return []

      const withoutPinnedState = summaryText
        .replace(OPERATIONAL_STATE_PATTERNS.pinnedBlock, '')
        .replace(OPERATIONAL_STATE_PATTERNS.knowledgeMemoryBlock, '')
        .trim()
      if (!withoutPinnedState) return []

      const separator = '\n\n---\n\n'
      const chunks = withoutPinnedState.split(separator).filter((c) => c.trim())

      return chunks.map((chunk) => {
        const trimmed = sanitizeOperationalStateText(chunk.trim())
        const isUser =
          trimmed.startsWith('[USER]') ||
          trimmed.startsWith('User request') ||
          trimmed.startsWith('User message') ||
          trimmed.startsWith('Current unresolved user request')
        // M6 (SPEC R7): classify tool-facts entries by their known prefixes so
        // they consume the reserved tool-facts budget on re-pruning.
        const isToolFacts =
          trimmed.startsWith('Edit result from ') ||
          trimmed.startsWith('Tool error from ') ||
          trimmed.startsWith('Command failed with exit code:') ||
          trimmed.startsWith('User answered:') ||
          trimmed.startsWith('User skipped question') ||
          trimmed.startsWith('Agent results:')
        return {
          role: isUser
            ? ('user' as const)
            : isToolFacts
              ? ('tool_facts' as const)
              : ('assistant_tool' as const),
          parts: [trimmed],
        }
      })
    }

    /**
     * Normalize for dedupe comparison only (collapse internal whitespace,
     * lowercase) so near-duplicate repeats of the same decision/blocker/
     * validation line stop consuming retention budget. The original trimmed
     * text is what gets stored.
     */
    function normalizeDedupeKey(text: string): string {
      return text.replace(/\s+/g, ' ').trim().toLowerCase()
    }

    function addUniqueLine(lines: string[], line: string): void {
      const trimmed = line.trim()
      if (!trimmed) return
      const key = normalizeDedupeKey(trimmed)
      if (lines.some((existing) => normalizeDedupeKey(existing) === key)) return
      lines.push(trimmed)
    }

    function extractPinnedActiveWorkState(text: string): string[] {
      const pinned: string[] = []
      for (const match of text.matchAll(
        /<pinned_active_work_state>([\s\S]*?)<\/pinned_active_work_state>/g,
      )) {
        const lines = extractActiveWorkLines(match[1])
        for (const line of lines) {
          addUniqueLine(pinned, line)
        }
      }
      return pinned
    }

    // =========================================================================
    // Knowledge Memory (M5): structured operational memory pinned verbatim
    // across compaction, parallel to <pinned_active_work_state>. Preserves
    // Goal, Decisions, Files Inspected, Edits Made, Validation Results,
    // Blockers, Next Action — the facts the extractive summary loses.
    // =========================================================================

    interface KnowledgeMemory {
      goal: string
      decisions: string[]
      filesInspected: string[] // "path: finding"
      editsMade: string[] // "path: summary"
      validationResults: string[]
      reviewReceipts: string[]
      postEditAnchors: string[]
      blockers: string[]
      /** D25/CQ-T1: verbatim eviction pointers threaded in via params (one per archived compaction segment). */
      archivePointers: string[]
      nextAction: string
    }

    function createEmptyKnowledgeMemory(): KnowledgeMemory {
      return {
        goal: '',
        decisions: [],
        filesInspected: [],
        editsMade: [],
        validationResults: [],
        reviewReceipts: [],
        postEditAnchors: [],
        blockers: [],
        archivePointers: [],
        nextAction: '',
      }
    }

    function addUniqueEntry(lines: string[], entry: string): void {
      const trimmed = entry.trim()
      if (!trimmed) return
      const key = normalizeDedupeKey(trimmed)
      if (lines.some((existing) => normalizeDedupeKey(existing) === key)) return
      lines.push(trimmed)
    }

    /** Parse a previous <knowledge_memory> block back into the accumulator. */
    function extractKnowledgeMemoryFromText(text: string): KnowledgeMemory {
      const km = createEmptyKnowledgeMemory()
      const blockMatch = text.match(
        /<knowledge_memory>([\s\S]*?)<\/knowledge_memory>/,
      )
      if (!blockMatch) return km
      const block = blockMatch[1]

      const goalMatch = block.match(
        /Goal:\s*([\s\S]*?)(?=\nDecisions:|\nFiles Inspected:|\nEdits Made:|\nValidation Results:|\nReview Receipts:|\nPost-Edit Anchors:|\nBlockers:|\nNext Action:|\nArchive Pointers:|$)/,
      )
      if (goalMatch) km.goal = goalMatch[1].trim()

      // Capture every "Header:\n  - entry" list section in one pass.
      // NOTE: must use a regex literal (not `new RegExp(template)`) so that
      // \s/\S are interpreted as regex whitespace classes. In a template
      // literal, `\s` becomes a literal `s`, which silently breaks parsing
      // and causes structured fields to be lost on re-compaction.
      const SECTION_RE =
        /^(Goal|Decisions|Files Inspected|Edits Made|Validation Results|Review Receipts|Post-Edit Anchors|Blockers|Next Action|Archive Pointers):\s*([\s\S]*?)(?=\n(?:Goal|Decisions|Files Inspected|Edits Made|Validation Results|Review Receipts|Post-Edit Anchors|Blockers|Next Action|Archive Pointers):|(?![\s\S]))/gm
      let sectionMatch: RegExpExecArray | null
      while ((sectionMatch = SECTION_RE.exec(block)) !== null) {
        const header = sectionMatch[1]
        const rawBody = sectionMatch[2]
        const items = rawBody
          .split('\n')
          .map((l) => l.replace(/^\s*[-*]\s*/, '').trim())
          .filter((l) => l.length > 0)
        if (header === 'Goal') {
          km.goal = items.join(' ').trim()
        } else if (header === 'Next Action') {
          km.nextAction = rawBody.trim()
        } else if (header === 'Decisions') {
          km.decisions = items
        } else if (header === 'Files Inspected') {
          km.filesInspected = items
        } else if (header === 'Edits Made') {
          km.editsMade = items
        } else if (header === 'Validation Results') {
          km.validationResults = items
        } else if (header === 'Review Receipts') {
          km.reviewReceipts = items
        } else if (header === 'Post-Edit Anchors') {
          km.postEditAnchors = items
        } else if (header === 'Blockers') {
          km.blockers = items
        }
        // 'Archive Pointers' has no case on purpose: the runtime re-threads
        // the pointer list via params each pass, so it is not parsed back —
        // but its section must still terminate the Next Action match above.
      }

      return km
    }

    function extractPreviousKnowledgeMemory(): KnowledgeMemory {
      let km = createEmptyKnowledgeMemory()
      for (const message of currentMessages) {
        if (isConversationSummary(message)) {
          const text = getTextContent(message)
          km = extractKnowledgeMemoryFromText(text)
        }
      }
      return km
    }

    /** Extract a path-like string from a tool input, normalizing common shapes. */
    function extractPathFromInput(input: Record<string, unknown>): string {
      const pathRaw =
        (input.path as string | undefined) ||
        (input.filePath as string | undefined) ||
        (input.targetFile as string | undefined) ||
        (Array.isArray(input.paths) && input.paths.length > 0
          ? (input.paths[0] as string)
          : undefined)
      if (!pathRaw || typeof pathRaw !== 'string') return ''
      // For arrays of paths (read_files), include the first; others handled by repeated calls
      return pathRaw.replace(/^['"]|['"]$/g, '').trim()
    }

    function isRecord(value: unknown): value is Record<string, unknown> {
      return (
        Boolean(value) && typeof value === 'object' && !Array.isArray(value)
      )
    }

    function isReadFailureText(text: string): boolean {
      return /^\[(?:FILE_DOES_NOT_EXIST|BLOCKED|FILE_OUTSIDE_PROJECT|FILE_TOO_LARGE|FILE_READ_ERROR)\]/.test(
        text.trim(),
      )
    }

    function isEditFailureText(text: string): boolean {
      return (
        /\b(?:not|never)\s+(?:been\s+)?(?:applied|updated|created|written|edited|replaced|successful(?:ly)?)\b/i.test(
          text,
        ) ||
        /\b(?:could|can|did|was|were|is|are|has|have|had)\s+not\s+(?:been\s+)?(?:apply|applied|update|updated|create|created|write|written|edit|edited|replace|replaced|succeed|successful)/i.test(
          text,
        ) ||
        /\bfailed to (?:apply|update|create|write|edit|replace)\b/i.test(
          text,
        ) ||
        /\bno changes were (?:made|written)\b/i.test(text)
      )
    }

    function addUniqueText(texts: string[], text: string): void {
      const trimmed = text.trim()
      if (!trimmed) return
      const key = normalizeDedupeKey(trimmed)
      if (texts.some((existing) => normalizeDedupeKey(existing) === key)) return
      texts.push(trimmed)
    }

    function collectFailureTexts(
      value: unknown,
      texts: string[],
      depth = 0,
    ): void {
      if (depth > 8 || value === null || value === undefined) return
      if (typeof value === 'string') {
        if (
          isReadFailureText(value) ||
          /^(?:error|failed)\b/i.test(value.trim()) ||
          isEditFailureText(value)
        ) {
          addUniqueText(texts, value)
        }
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) collectFailureTexts(item, texts, depth + 1)
        return
      }
      if (!isRecord(value)) return

      if (
        value.kind === 'read_files_result' &&
        value.version === 1 &&
        Array.isArray(value.results)
      ) {
        for (const result of value.results) {
          if (!isRecord(result) || result.status !== 'error') continue
          if (
            isRecord(result.error) &&
            typeof result.error.message === 'string'
          ) {
            addUniqueText(texts, result.error.message)
          }
        }
      }

      const errorMessage = value.errorMessage
      if (typeof errorMessage === 'string') addUniqueText(texts, errorMessage)
      const error = value.error
      if (typeof error === 'string') addUniqueText(texts, error)
      else if (error !== undefined) collectFailureTexts(error, texts, depth + 1)

      const explicitlyFailed =
        value.success === false || value.applied === false
      if (explicitlyFailed && typeof value.message === 'string') {
        addUniqueText(texts, value.message)
      } else if (value.success === false) {
        addUniqueText(texts, 'success: false')
      } else if (value.applied === false) {
        addUniqueText(texts, 'applied: false')
      }
      if (
        typeof value.message === 'string' &&
        (/^(?:error|failed)\b/i.test(value.message.trim()) ||
          isEditFailureText(value.message))
      ) {
        addUniqueText(texts, value.message)
      }
      if (
        typeof value.status === 'string' &&
        /^(?:failed|error|blocked)$/i.test(value.status)
      ) {
        addUniqueText(texts, `status: ${value.status}`)
      }

      const summary = value.summary
      if (isRecord(summary)) {
        const failed = summary.failed
        const requested = summary.requested
        if (typeof failed === 'number' && failed > 0) {
          addUniqueText(
            texts,
            typeof requested === 'number'
              ? `${failed} of ${requested} requested read(s) failed.`
              : `${failed} requested read(s) failed.`,
          )
        }
      } else if (
        typeof value.failed === 'number' &&
        value.failed > 0 &&
        typeof value.requested === 'number'
      ) {
        addUniqueText(
          texts,
          `${value.failed} of ${value.requested} requested read(s) failed.`,
        )
      }

      for (const [key, nested] of Object.entries(value)) {
        if (key === 'errorMessage' || key === 'error' || key === 'message') {
          continue
        }
        collectFailureTexts(nested, texts, depth + 1)
      }
    }

    function summarizeToolFailure(values: unknown[]): string | null {
      const texts: string[] = []
      for (const value of values) collectFailureTexts(value, texts)
      if (texts.length === 0) return null
      return truncateLongText(texts.join('\n'), TOOL_ERROR_DETAIL_CHARS)
    }

    function hasFailureMarker(values: unknown[]): boolean {
      return summarizeToolFailure(values) !== null
    }

    function getInspectionPaths(
      toolName: string,
      input: Record<string, unknown>,
    ): string[] {
      const paths: string[] = []
      const addPath = (value: unknown) => {
        if (typeof value === 'string' && value.trim()) {
          addUniqueText(paths, value.trim())
        }
      }

      if (Array.isArray(input.paths)) {
        for (const path of input.paths) addPath(path)
      }
      if (toolName === 'read_files') {
        if (Array.isArray(input.ranges)) {
          for (const range of input.ranges) {
            if (isRecord(range)) addPath(range.path)
          }
        }
        if (Array.isArray(input.windows)) {
          for (const window of input.windows) {
            if (isRecord(window)) addPath(window.path)
          }
        }
        if (Array.isArray(input.around)) {
          for (const around of input.around) {
            if (isRecord(around)) addPath(around.path)
          }
        }
        if (Array.isArray(input.symbol)) {
          for (const symbolRequest of input.symbol) {
            if (isRecord(symbolRequest)) addPath(symbolRequest.path)
          }
        }
        if (Array.isArray(input.symbols)) {
          for (const symbolRequest of input.symbols) {
            if (isRecord(symbolRequest)) addPath(symbolRequest.path)
          }
        }
      }
      addPath(input.path)
      if (paths.length === 0 && typeof input.pattern === 'string') {
        paths.push(`glob: ${input.pattern}`)
      }
      if (paths.length === 0 && typeof input.query === 'string') {
        paths.push(`index: ${input.query}`)
      }
      return paths
    }

    function getEditPaths(input: Record<string, unknown>): string[] {
      const paths: string[] = []
      const addPath = (value: unknown) => {
        if (typeof value === 'string' && value.trim()) {
          addUniqueText(paths, value.trim())
        }
      }
      addPath(extractPathFromInput(input))
      if (isRecord(input.operation)) addPath(input.operation.path)
      if (Array.isArray(input.edits)) {
        for (const edit of input.edits) {
          if (isRecord(edit)) addPath(extractPathFromInput(edit))
        }
      }
      return paths
    }

    function getSuccessfulReadPaths(
      toolName: string,
      input: Record<string, unknown>,
      values: unknown[],
    ): string[] {
      const requestedPaths = getInspectionPaths(toolName, input)
      if (values.length === 0 || requestedPaths.length === 0) return []

      for (const value of values) {
        if (!isRecord(value) || value.kind !== 'read_files_result') continue
        if (value.version !== 1 || !Array.isArray(value.results)) return []
        const canonicalPaths: string[] = []
        for (const result of value.results) {
          if (
            isRecord(result) &&
            typeof result.path === 'string' &&
            (result.status === 'ok' || result.status === 'partial')
          ) {
            addUniqueText(canonicalPaths, result.path)
          }
        }
        const requestedPathSet = new Set(requestedPaths)
        return canonicalPaths.filter((path) => requestedPathSet.has(path))
      }

      const successfulPaths: string[] = []
      let sawStructuredEntry = false
      let summaryFailed: number | null = null
      let summaryOk: number | null = null
      let directContentSucceeded = false

      const inspect = (value: unknown, depth = 0): void => {
        if (depth > 5 || value === null || value === undefined) return
        if (Array.isArray(value)) {
          for (const item of value) inspect(item, depth + 1)
          return
        }
        if (!isRecord(value)) return

        if (isRecord(value.summary)) {
          const failed = value.summary.failed
          const ok = value.summary.ok
          if (typeof failed === 'number') summaryFailed = failed
          if (typeof ok === 'number') summaryOk = ok
        } else {
          if (typeof value.failed === 'number') summaryFailed = value.failed
          if (typeof value.ok === 'number') summaryOk = value.ok
        }

        const path = typeof value.path === 'string' ? value.path.trim() : ''
        if (path && typeof value.content === 'string') {
          sawStructuredEntry = true
          if (!isReadFailureText(value.content))
            addUniqueText(successfulPaths, path)
        } else if (path && Array.isArray(value.slices)) {
          sawStructuredEntry = true
          if (value.slices.length > 0) addUniqueText(successfulPaths, path)
        } else if (typeof value.content === 'string') {
          sawStructuredEntry = true
          directContentSucceeded = !isReadFailureText(value.content)
        }
      }

      for (const value of values) inspect(value)
      if (successfulPaths.length > 0) {
        const requestedPathSet = new Set(requestedPaths)
        return successfulPaths.filter((path) => requestedPathSet.has(path))
      }
      if (sawStructuredEntry) {
        return directContentSucceeded &&
          (summaryFailed === null || summaryFailed === 0)
          ? requestedPaths
          : []
      }
      if (summaryFailed !== null) {
        return summaryFailed === 0 && (summaryOk ?? 0) > 0 ? requestedPaths : []
      }
      return hasFailureMarker(values) ? [] : requestedPaths
    }

    function getEffectiveActionPath(
      action: Record<string, unknown>,
    ): string | null {
      const path =
        action.action === 'move' ? action.destinationPath : action.path
      return typeof path === 'string' && path.length > 0 ? path : null
    }

    function getCorrelatedReceiptAction(
      receiptActions: unknown[],
      action: Record<string, unknown>,
    ): Record<string, unknown> | null {
      if (
        !Number.isInteger(action.index) ||
        (action.index as number) < 0 ||
        typeof action.actionId !== 'string' ||
        action.actionId.length === 0
      ) {
        return null
      }
      const indexMatches = receiptActions.filter(
        (candidate) => isRecord(candidate) && candidate.index === action.index,
      )
      const actionIdMatches = receiptActions.filter(
        (candidate) =>
          isRecord(candidate) && candidate.actionId === action.actionId,
      )
      return indexMatches.length === 1 &&
        actionIdMatches.length === 1 &&
        indexMatches[0] === actionIdMatches[0]
        ? (indexMatches[0] as Record<string, unknown>)
        : null
    }

    function getConfirmedMutationPaths(values: unknown[]): string[] {
      const paths = new Set<string>()
      const inspect = (
        value: unknown,
        depth = 0,
        allowStandaloneReceipt = true,
      ): void => {
        if (depth > 6 || value === null || value === undefined) return
        if (Array.isArray(value)) {
          for (const item of value) inspect(item, depth + 1)
          return
        }
        if (!isRecord(value)) return

        const isStandaloneReceipt =
          allowStandaloneReceipt && value.kind === 'commit_receipt'
        const receipt = isStandaloneReceipt
          ? value
          : isRecord(value.authorityReceipt)
            ? value.authorityReceipt
            : null
        const actions = Array.isArray(value.actions) ? value.actions : []
        const receiptActions =
          receipt && Array.isArray(receipt.actions) ? receipt.actions : []
        const finalHashes =
          receipt && isRecord(receipt.finalHashes) ? receipt.finalHashes : null
        const validReceipt =
          receipt?.kind === 'commit_receipt' &&
          receipt.version === 1 &&
          receipt.status === 'committed' &&
          typeof receipt.operationId === 'string' &&
          receipt.operationId.length > 0 &&
          typeof receipt.receiptId === 'string' &&
          receipt.receiptId.length > 0 &&
          typeof receipt.callId === 'string' &&
          receipt.callId.length > 0 &&
          typeof receipt.authorityTier === 'string' &&
          receipt.authorityTier.length > 0 &&
          Array.isArray(receipt.actions) &&
          finalHashes !== null
        const validEnvelope =
          validReceipt &&
          (isStandaloneReceipt ||
            (value.kind === 'file_mutation_result' &&
              value.version === 1 &&
              (value.outcome === 'applied' || value.outcome === 'partial') &&
              value.operationId === receipt.operationId &&
              value.receiptId === receipt.receiptId &&
              value.authorityTier === receipt.authorityTier &&
              Array.isArray(value.errors) &&
              Array.isArray(value.freshCapabilities)))

        if (validEnvelope) {
          for (const action of actions) {
            if (
              !isRecord(action) ||
              (isStandaloneReceipt
                ? action.status !== 'committed'
                : action.outcome !== 'applied') ||
              typeof action.path !== 'string' ||
              typeof action.actionId !== 'string'
            ) {
              continue
            }
            const confirmed = getCorrelatedReceiptAction(receiptActions, action)
            const effectivePath = getEffectiveActionPath(action)
            const correlated =
              isRecord(confirmed) &&
              confirmed.status === 'committed' &&
              confirmed.actionId === action.actionId &&
              confirmed.action === action.action &&
              confirmed.path === action.path &&
              confirmed.destinationPath === action.destinationPath &&
              confirmed.afterHash === action.afterHash &&
              effectivePath !== null &&
              finalHashes[effectivePath] === action.afterHash
            if (!correlated || effectivePath === null) continue
            paths.add(effectivePath)
          }
        }
        for (const [key, nested] of Object.entries(value)) {
          inspect(nested, depth + 1, key !== 'authorityReceipt')
        }
      }
      for (const value of values) inspect(value)
      return [...paths]
    }

    function getConfirmedPostEditAnchorState(values: unknown[]): {
      anchors: string[]
      invalidatedPaths: Set<string>
    } {
      const anchors: string[] = []
      const invalidatedPaths = new Set<string>()
      const inspect = (value: unknown, depth = 0): void => {
        if (depth > 6 || value === null || value === undefined) return
        if (Array.isArray(value)) {
          for (const item of value) inspect(item, depth + 1)
          return
        }
        if (!isRecord(value)) return

        const receipt = isRecord(value.authorityReceipt)
          ? value.authorityReceipt
          : null
        const actions = Array.isArray(value.actions) ? value.actions : []
        const receiptActions =
          receipt && Array.isArray(receipt.actions) ? receipt.actions : []
        const finalHashes =
          receipt && isRecord(receipt.finalHashes) ? receipt.finalHashes : null
        const fullyCorrelated =
          value.kind === 'file_mutation_result' &&
          value.version === 1 &&
          value.outcome === 'applied' &&
          typeof value.operationId === 'string' &&
          value.operationId.length > 0 &&
          typeof value.receiptId === 'string' &&
          value.receiptId.length > 0 &&
          actions.length > 0 &&
          receipt?.kind === 'commit_receipt' &&
          receipt.version === 1 &&
          receipt.status === 'committed' &&
          receipt.operationId === value.operationId &&
          receipt.receiptId === value.receiptId &&
          typeof receipt.callId === 'string' &&
          receipt.callId.length > 0 &&
          typeof receipt.authorityTier === 'string' &&
          receipt.authorityTier.length > 0 &&
          value.authorityTier === receipt.authorityTier &&
          receiptActions.length === actions.length &&
          finalHashes !== null &&
          Array.isArray(value.errors) &&
          value.errors.length === 0 &&
          actions.every((action, index) => {
            if (
              !isRecord(action) ||
              action.outcome !== 'applied' ||
              action.index !== index
            ) {
              return false
            }
            const confirmed = getCorrelatedReceiptAction(receiptActions, action)
            const effectivePath = getEffectiveActionPath(action)
            return (
              confirmed !== null &&
              confirmed.status === 'committed' &&
              confirmed.index === action.index &&
              confirmed.actionId === action.actionId &&
              confirmed.action === action.action &&
              confirmed.path === action.path &&
              confirmed.destinationPath === action.destinationPath &&
              confirmed.afterHash === action.afterHash &&
              typeof action.path === 'string' &&
              effectivePath !== null &&
              finalHashes[effectivePath] === action.afterHash
            )
          })

        if (fullyCorrelated) {
          for (const action of actions) {
            if (!isRecord(action)) continue
            const effectivePath = getEffectiveActionPath(action)
            if (typeof action.path !== 'string' || effectivePath === null)
              continue
            invalidatedPaths.add(action.path)
            invalidatedPaths.add(effectivePath)
            if (!isRecord(action.editAnchor)) continue
            const anchor = action.editAnchor
            const validAnchor =
              Number.isInteger(anchor.startLine) &&
              (anchor.startLine as number) >= 1 &&
              Number.isInteger(anchor.endLine) &&
              (anchor.endLine as number) >= (anchor.startLine as number) &&
              typeof anchor.contentHash === 'string' &&
              /^sha256:[a-f0-9]{64}$/i.test(anchor.contentHash) &&
              anchor.contentHash === action.afterHash &&
              typeof anchor.readCapability === 'string' &&
              anchor.readCapability.startsWith('cap.v3.') &&
              anchor.readCapability.length <= 4096
            if (!validAnchor) continue
            anchors.push(
              JSON.stringify({
                path: effectivePath,
                contentHash: anchor.contentHash,
                startLine: anchor.startLine,
                endLine: anchor.endLine,
                readCapability: anchor.readCapability,
              }),
            )
          }
        }
        for (const nested of Object.values(value)) inspect(nested, depth + 1)
      }
      for (const value of values) inspect(value)
      return { anchors, invalidatedPaths }
    }

    function redactEditResult(value: unknown, depth = 0): unknown {
      if (depth > 8 || value === null || value === undefined) return value
      if (Array.isArray(value)) {
        return value.map((item) => redactEditResult(item, depth + 1))
      }
      if (!isRecord(value)) return value
      const redacted: Record<string, unknown> = {}
      for (const [key, nested] of Object.entries(value)) {
        if (
          key === 'editAnchor' ||
          key === 'readCapability' ||
          key === 'basedOnRead' ||
          key === 'afterContent'
        ) {
          continue
        }
        redacted[key] = redactEditResult(nested, depth + 1)
      }
      return redacted
    }

    function extractFindingsSummary(text: string): string {
      // Pull a one-line finding from tool result text: look for the first
      // non-empty line that looks like a finding, or truncate the whole thing.
      const lines = text
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('---') && !l.startsWith('```'))
      if (lines.length === 0) return ''
      const first = stripUnsafeTextChars(lines[0])
      if (first.length <= KNOWLEDGE_MEMORY_FILE_FINDING_CHARS) return first
      return first.slice(0, KNOWLEDGE_MEMORY_FILE_FINDING_CHARS - 3) + '...'
    }

    /**
     * Bounded scale for the per-field knowledge-memory caps. The legacy
     * default target (100k tokens) yields exactly 1.0, so the baseline cap
     * constants apply unscaled; note that those baseline constants were
     * themselves raised for decisions (8 -> 12), blockers (8 -> 12), and the
     * next action (1,000 -> 1,400 chars), so a 1.0 factor is not a
     * byte-identical replay of the previous retention. Larger model-aware
     * targets retain more recoverable evidence per pass and smaller ones
     * retain less.
     */
    function knowledgeMemoryScale(target: number): number {
      if (!Number.isFinite(target) || target <= 0) return 1
      const raw = target / KNOWLEDGE_MEMORY_SCALE_BASELINE_TARGET_TOKENS
      return Math.min(
        KNOWLEDGE_MEMORY_MAX_SCALE,
        Math.max(KNOWLEDGE_MEMORY_MIN_SCALE, raw),
      )
    }

    /** Estimated tokens of the emitted pinned block (same heuristic as elsewhere). */
    function estimateKnowledgeMemoryTokens(km: KnowledgeMemory): number {
      return Math.ceil(buildKnowledgeMemoryBlock(km).length / CHARS_PER_TOKEN)
    }

    /**
     * Apply per-field budgets with rolling eviction of oldest entries (RISK2),
     * scaled by the resolved summary target, then enforce a hard ceiling on the
     * whole pinned block. The block is emitted verbatim and is explicitly not
     * subject to the normal budget cutoff, so the ceiling is what keeps deeper
     * retention from crowding out the live working set on small windows.
     * Goal and Next Action are truncated toward a floor, never dropped.
     */
    function enforceKnowledgeMemoryBudgets(km: KnowledgeMemory): void {
      type KnowledgeMemoryListField =
        | 'postEditAnchors'
        | 'filesInspected'
        | 'decisions'
        | 'validationResults'
        | 'reviewReceipts'
        | 'editsMade'
        | 'blockers'

      const scale = knowledgeMemoryScale(targetContextLength)
      const scaleBudget = (base: number): number =>
        Math.max(1, Math.round(base * scale))
      const capTextPreservingEnds = (text: string, max: number): string =>
        truncateLongText(text, max)

      const maxDecisions = scaleBudget(KNOWLEDGE_MEMORY_MAX_DECISIONS)
      const maxFilesInspected = scaleBudget(
        KNOWLEDGE_MEMORY_MAX_FILES_INSPECTED,
      )
      const maxEdits = scaleBudget(KNOWLEDGE_MEMORY_MAX_EDITS)
      const maxValidationResults = scaleBudget(
        KNOWLEDGE_MEMORY_MAX_VALIDATION_RESULTS,
      )
      const maxReviewReceipts = scaleBudget(
        KNOWLEDGE_MEMORY_MAX_REVIEW_RECEIPTS,
      )
      const maxPostEditAnchors = scaleBudget(
        KNOWLEDGE_MEMORY_MAX_POST_EDIT_ANCHORS,
      )
      const maxBlockers = scaleBudget(KNOWLEDGE_MEMORY_MAX_BLOCKERS)
      const maxArchivePointers = scaleBudget(
        KNOWLEDGE_MEMORY_MAX_ARCHIVE_POINTERS,
      )

      km.goal = capTextPreservingEnds(
        km.goal,
        scaleBudget(KNOWLEDGE_MEMORY_MAX_GOAL_CHARS),
      )
      km.nextAction = capTextPreservingEnds(
        km.nextAction,
        scaleBudget(KNOWLEDGE_MEMORY_MAX_NEXT_ACTION_CHARS),
      )
      if (km.decisions.length > maxDecisions) {
        km.decisions = km.decisions.slice(-maxDecisions)
      }
      if (km.filesInspected.length > maxFilesInspected) {
        km.filesInspected = km.filesInspected.slice(-maxFilesInspected)
      }
      if (km.editsMade.length > maxEdits) {
        km.editsMade = km.editsMade.slice(-maxEdits)
      }
      if (km.validationResults.length > maxValidationResults) {
        km.validationResults = km.validationResults.slice(-maxValidationResults)
      }
      if (km.reviewReceipts.length > maxReviewReceipts) {
        km.reviewReceipts = km.reviewReceipts.slice(-maxReviewReceipts)
      }
      if (km.postEditAnchors.length > maxPostEditAnchors) {
        km.postEditAnchors = km.postEditAnchors.slice(-maxPostEditAnchors)
      }
      if (km.blockers.length > maxBlockers) {
        km.blockers = km.blockers.slice(-maxBlockers)
      }
      // D25/CQ-T1: archive eviction pointers are pinned (excluded from the
      // ceiling EVICTION_ORDER below, exactly like blockers/reviewReceipts)
      // but still bounded by this count cap and the per-line char cap.
      if (km.archivePointers.length > maxArchivePointers) {
        km.archivePointers = km.archivePointers.slice(-maxArchivePointers)
      }

      const capEntry = (entry: string, max: number): string =>
        capTextPreservingEnds(entry, scaleBudget(max))

      km.decisions = km.decisions.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_ENTRY_CHARS),
      )
      km.filesInspected = km.filesInspected.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_FILE_FINDING_CHARS + 200),
      )
      km.editsMade = km.editsMade.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_ENTRY_CHARS),
      )
      km.validationResults = km.validationResults.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_ENTRY_CHARS),
      )
      km.reviewReceipts = km.reviewReceipts.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_REVIEW_RECEIPT_CHARS),
      )
      km.blockers = km.blockers.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_ENTRY_CHARS),
      )
      km.archivePointers = km.archivePointers.map((e) =>
        capEntry(e, KNOWLEDGE_MEMORY_ENTRY_CHARS),
      )

      // Hard ceiling on the pinned block, computed from the post-compaction
      // history target (not the trigger). Evicted first -> last, oldest entries
      // first, mirroring the rolling-eviction policy of the caps above.
      const ceiling = Math.max(
        KNOWLEDGE_MEMORY_MIN_BUDGET_TOKENS,
        Math.floor(targetContextLength * KNOWLEDGE_MEMORY_MAX_BUDGET_FRACTION),
      )
      // D25 (CQ-T1): blockers, reviewReceipts, and archivePointers are
      // deliberately excluded from ceiling eviction. Open reviewer blockers,
      // reviewer attestation fingerprints, and the archive eviction-pointer
      // index are the run's key survival evidence, so the whole-block
      // ceiling loop never evicts them while any ordinary retention list still
      // has entries. Their per-field count caps (maxBlockers, maxReviewReceipts)
      // and per-entry text caps still bound them earlier in this function, and
      // once the ordinary lists drain the loop below reclaims superseded review
      // history (newest receipt and blocker per reviewer agent type) before
      // shrinking the task contract, so the hard ceiling stays an enforceable
      // upper bound — it is what keeps deeper retention from crowding out the
      // live working set on small windows.
      // Regression evidence (performance specialist): the exclusion, the
      // superseded-review collapse, and the ordinary-lists-first ordering are
      // pinned by evals/compaction-retention/scenario.test.ts S6/S7/S8/S9 —
      // small-window blocker/receipt survival, ceiling enforcement under a
      // worst-case pinned payload, resolved-review reclamation, and eviction
      // ordering under pressure.
      const EVICTION_ORDER: KnowledgeMemoryListField[] = [
        'postEditAnchors',
        'filesInspected',
        'decisions',
        'validationResults',
        'editsMade',
      ]
      // Superseded-review collapse: keep only the newest entry per reviewer
      // agent type. Receipts dedupe only on exact text and each carries a
      // distinct fingerprint/verdict line, so without this collapse a resolved
      // review's older receipts stay pinned verbatim forever and the
      // D25-excluded fields could never be reclaimed by the ceiling loop.
      // Entries without a recognizable `agentType: ` prefix share one bucket
      // and keep only their newest line.
      const reviewerEntryKey = (entry: string): string => {
        const match = entry.match(/^([^:]{1,64}):\s/)
        return match ? match[1] : '(unattributed)'
      }
      const collapseToNewestPerReviewer = (entries: string[]): boolean => {
        if (entries.length <= 1) return false
        const newestIndexByKey = new Map<string, number>()
        entries.forEach((entry, index) => {
          newestIndexByKey.set(reviewerEntryKey(entry), index)
        })
        if (newestIndexByKey.size === entries.length) return false
        const keptIndexes = [...newestIndexByKey.values()].sort((a, b) => a - b)
        entries.splice(
          0,
          entries.length,
          ...keptIndexes.map((index) => entries[index]),
        )
        return true
      }
      while (estimateKnowledgeMemoryTokens(km) > ceiling) {
        const field = EVICTION_ORDER.find((key) => km[key].length > 0)
        if (field) {
          const entries = km[field]
          entries.splice(
            0,
            Math.max(
              1,
              Math.floor(
                entries.length * KNOWLEDGE_MEMORY_EVICTION_CHUNK_FRACTION,
              ),
            ),
          )
          continue
        }
        // Before shrinking the task contract, reclaim superseded review
        // history: a newer receipt or blocker from the same reviewer agent
        // type supersedes the older ones, so resolved-review evidence stops
        // consuming pinned-block budget here (reviewReceipts previously had
        // zero eviction pressure at any budget level). At least one receipt
        // and one blocker per reviewer agent type survive, preserving the D25
        // survival evidence while keeping the ceiling enforceable.
        const collapsedReceipts = collapseToNewestPerReviewer(
          km.reviewReceipts,
        )
        const collapsedBlockers = collapseToNewestPerReviewer(km.blockers)
        if (collapsedReceipts || collapsedBlockers) continue
        // Every list is empty and no superseded review history remains: the
        // task contract itself is over the ceiling. Shrink it toward the floor
        // instead of dropping it, halving per pass.
        if (km.nextAction.length > KNOWLEDGE_MEMORY_MIN_NEXT_ACTION_CHARS) {
          km.nextAction = capTextPreservingEnds(
            km.nextAction,
            Math.max(
              KNOWLEDGE_MEMORY_MIN_NEXT_ACTION_CHARS,
              Math.floor(km.nextAction.length / 2),
            ),
          )
          continue
        }
        if (km.goal.length > KNOWLEDGE_MEMORY_MIN_GOAL_CHARS) {
          km.goal = capTextPreservingEnds(
            km.goal,
            Math.max(
              KNOWLEDGE_MEMORY_MIN_GOAL_CHARS,
              Math.floor(km.goal.length / 2),
            ),
          )
          continue
        }
        // Everything is at its floor/bound: keep it (R3) rather than looping.
        break
      }
    }

    /** Detect the latest substantive user request or override. */
    function extractGoalFromMessages(): string {
      function sanitizeUserGoalText(message: Message): string {
        // Unwrap SDK <user_message> wrappers before any tag-based skip so
        // combined live-prompt+params history is not treated as empty XML.
        let text = sanitizeOperationalStateText(getTextContent(message))
          .replace(/<user_message>([\s\S]*?)<\/user_message>/gi, '$1')
          .trim()
        if (!text) return ''

        // SDK buildUserMessageContent concatenates the live prompt with
        // pruner params JSON inside one user_message. Strip only a trailing
        // object that contains known pruner param keys.
        const trailingJson = text.match(/(\{[\s\S]*\})\s*$/)
        if (trailingJson) {
          try {
            const parsed = JSON.parse(trailingJson[1])
            const prunerParamKeys = [
              'maxContextLength',
              'assistantToolBudget',
              'userBudget',
              'toolFactsBudget',
              'cacheExpiryMs',
              'taskMemory',
              'archivePointers',
            ]
            if (
              parsed !== null &&
              typeof parsed === 'object' &&
              !Array.isArray(parsed) &&
              Object.keys(parsed).some((key) => prunerParamKeys.includes(key))
            ) {
              text = text.slice(0, text.length - trailingJson[0].length).trim()
            }
          } catch {
            // Keep the original text when the trailing blob is not valid JSON.
          }
        }

        if (!text) return ''
        // Skip tool-result-style user messages and system tags
        if (text.startsWith('[USER]')) return ''
        if (text.startsWith('<')) return ''
        if (text === CONTINUATION_PROMPT_TEXT) return ''
        if (/^(?:Reviewer|Verification|Harness) gate:/i.test(text)) return ''
        // Ephemeral live prompts must not replace the task goal.
        if (/^Say\s+["'].+["']\s+and nothing else\.?$/i.test(text)) return ''
        if (/^(OK|DONE|ACK|CAL|Continue\.?)$/i.test(text)) return ''
        // e2e makeLargeContent rounds are filler, not the task goal.
        if (/^Round\s+\d+:/i.test(text)) return ''
        return truncateLongText(text, KNOWLEDGE_MEMORY_MAX_GOAL_CHARS)
          .replace(/\[\.\.\.truncated \d+ chars\.\.\.\]\n*/g, ' ')
          .trim()
      }

      function isFilePickerDiscovery(message: Message): boolean {
        if (message.role === 'assistant' && Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part.type !== 'tool-call') continue
            if (String(part.toolName) !== 'spawn_agents') continue
            const input =
              part.input && typeof part.input === 'object'
                ? (part.input as Record<string, unknown>)
                : {}
            const agents = input.agents
            if (
              Array.isArray(agents) &&
              agents.some(
                (agent) =>
                  Boolean(agent) &&
                  typeof agent === 'object' &&
                  (agent as Record<string, unknown>).agent_type ===
                    'file-picker',
              )
            ) {
              return true
            }
          }
        }
        if (message.role !== 'tool') return false
        const toolMessage = message as ToolMessage
        if (toolMessage.toolName !== 'spawn_agents') return false
        if (!Array.isArray(toolMessage.content)) return false
        for (const part of toolMessage.content) {
          if (part.type !== 'json' || !Array.isArray(part.value)) continue
          if (
            part.value.some(
              (result) =>
                Boolean(result) &&
                typeof result === 'object' &&
                (result as { agentType?: string }).agentType === 'file-picker',
            )
          ) {
            return true
          }
        }
        return false
      }

      const promptCandidates = [
        ...(latestLiveUserPromptMessage ? [latestLiveUserPromptMessage] : []),
        ...messagesToSummarize,
      ].filter((message) => message.role === 'user')

      // 1. Newest tagged USER_PROMPT that is not empty/ephemeral.
      for (let index = promptCandidates.length - 1; index >= 0; index--) {
        const message = promptCandidates[index]
        if (!message.tags?.includes('USER_PROMPT')) continue
        const goal = sanitizeUserGoalText(message)
        if (goal) return goal
      }

      // 2. User request immediately preceding a file-picker discovery.
      let lastSanitizedUserText = ''
      let discoveryLinkedUserText = ''
      for (const message of messagesToSummarize) {
        if (message.role === 'user') {
          const text = sanitizeUserGoalText(message)
          if (text) lastSanitizedUserText = text
          continue
        }
        if (isFilePickerDiscovery(message) && lastSanitizedUserText) {
          discoveryLinkedUserText = lastSanitizedUserText
        }
      }
      if (discoveryLinkedUserText) return discoveryLinkedUserText

      // 3. Newest remaining untagged user message.
      for (let index = promptCandidates.length - 1; index >= 0; index--) {
        const message = promptCandidates[index]
        if (message.tags?.includes('USER_PROMPT')) continue
        const goal = sanitizeUserGoalText(message)
        if (goal) return goal
      }
      return ''
    }

    function extractNextActionFromRuntimeState(pinnedLines: string[]): string {
      const activeWork = agentState.base2ActiveWork
      if (activeWork && typeof activeWork === 'object') {
        const nextRequiredAction = activeWork.nextRequiredAction
        if (
          typeof nextRequiredAction === 'string' &&
          nextRequiredAction.trim()
        ) {
          return nextRequiredAction.trim()
        }
        const workflow = activeWork.workflowTodoProgress
        if (workflow && typeof workflow === 'object') {
          const nextWorkflowAction = (workflow as Record<string, unknown>)
            .nextWorkflowAction
          if (
            typeof nextWorkflowAction === 'string' &&
            nextWorkflowAction.trim()
          ) {
            return nextWorkflowAction.trim()
          }
        }
        // Runtime state is authoritative: an explicitly empty next action
        // clears stale action text retained in an older summary.
        return ''
      }
      for (let index = pinnedLines.length - 1; index >= 0; index--) {
        const match = pinnedLines[index].match(
          /^(?:Next required action|Next workflow action):\s*(.+)$/i,
        )
        if (match?.[1]) return match[1].trim()
      }
      return ''
    }

    function findStructuredReviewerOutput(
      value: unknown,
    ): Record<string, unknown> | null {
      if (!value) return null
      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index--) {
          const found = findStructuredReviewerOutput(value[index])
          if (found) return found
        }
        return null
      }
      if (typeof value !== 'object') return null
      const record = value as Record<string, unknown>
      if (record.type === 'json' && 'value' in record) {
        return findStructuredReviewerOutput(record.value)
      }
      if (
        typeof record.verdict === 'string' &&
        ['LOOKS_GOOD', 'NON_BLOCKING', 'BLOCKING'].includes(
          record.verdict.trim().toUpperCase(),
        )
      ) {
        return record
      }
      for (const nested of Object.values(record)) {
        const found = findStructuredReviewerOutput(nested)
        if (found) return found
      }
      return null
    }

    function normalizeStructuredFindings(
      record: Record<string, unknown>,
    ): Array<{ id: string; text: string }> {
      if (!Array.isArray(record.findings)) return []
      return record.findings.flatMap((finding) => {
        if (typeof finding === 'string') {
          // Findings text is pinned verbatim into knowledge memory blockers;
          // strip control/escape/invisible characters first.
          const text = stripUnsafeTextChars(finding).trim()
          return text ? [{ id: '', text: truncateLongText(text, 2_000) }] : []
        }
        if (!finding || typeof finding !== 'object') return []
        const findingRecord = finding as Record<string, unknown>
        const id =
          typeof findingRecord.id === 'string' ? findingRecord.id.trim() : ''
        const summary =
          typeof findingRecord.summary === 'string'
            ? stripUnsafeTextChars(findingRecord.summary).trim()
            : ''
        const correction =
          typeof findingRecord.correction === 'string'
            ? stripUnsafeTextChars(findingRecord.correction).trim()
            : ''
        const text = [summary, correction].filter(Boolean).join(' Correction: ')
        return id || text
          ? [{ id, text: truncateLongText(text || id, 2_000) }]
          : []
      })
    }

    function formatStructuredReviewReceipt(
      agentType: string,
      value: unknown,
    ): string {
      const record = findStructuredReviewerOutput(value)
      if (!record) return ''
      const verdict = isStaleSnapshotReviewerOutput(value)
        ? 'STALE_SNAPSHOT'
        : String(record.verdict).trim().toUpperCase()
      const rawFingerprint = record.snapshotFingerprint
      const fingerprint =
        typeof rawFingerprint === 'string'
          ? rawFingerprint.trim().length === 0
            ? // Manual spawns echo the documented omit-for-manual contract as an
              // empty string; that echo carries no attestation, so label it
              // instead of rendering a bare `snapshot=` a reader could mistake
              // for a gate-attested fingerprint.
              '(manual/unattested)'
            : stripUnsafeTextChars(rawFingerprint)
          : '(legacy/unattested)'
      const coverage =
        typeof record.coverage === 'string'
          ? stripUnsafeTextChars(record.coverage)
          : 'n/a'
      const findings = normalizeStructuredFindings(record)
      const findingIds = findings.map((finding) => finding.id).filter(Boolean)
      const findingTexts = findings
        .filter((finding) => !finding.id)
        .map((finding) => finding.text)
      return `${agentType}: verdict=${verdict}; snapshot=${fingerprint}; coverage=${coverage}; findingIds=${findingIds.join(',') || '(none)'}${findingTexts.length > 0 ? `; findings=${findingTexts.join(' | ')}` : ''}`
    }

    function isStaleSnapshotReviewerOutput(value: unknown): boolean {
      const record = findStructuredReviewerOutput(value)
      if (!record) return false
      return normalizeStructuredFindings(record).some((finding) => {
        const id = finding.id.toLowerCase()
        const text = finding.text.toLowerCase()
        return (
          id.endsWith(':stale-snapshot') ||
          (text.includes('snapshot') &&
            (text.includes('stale') || text.includes('does not match')))
        )
      })
    }

    /** Detect decision lines from assistant text (heuristic: lines starting with decision markers). */
    function extractDecisionsFromAssistantText(text: string): string[] {
      const decisions: string[] = []
      const withoutThink = text.replace(/<think>[\s\S]*?<\/think>/g, '')
      const lines = withoutThink.split('\n')
      for (const line of lines) {
        // Sanitize BEFORE extraction: the extracted decision text is pinned
        // verbatim into knowledge memory, so it must not carry control,
        // escape, or invisible characters from the raw model text.
        const trimmed = stripUnsafeTextChars(line).trim()
        // Match common decision markers in agent output
        if (
          /^(?:Decision|Decided|Chose|Using|Selected|Will use|Opted)[:)]?\s/i.test(
            trimmed,
          ) ||
          /^[-*]\s*(?:Decision|Decided|Chose|Using|Selected)[:)]?\s/i.test(
            trimmed,
          )
        ) {
          const cleaned = trimmed.replace(/^[-*]\s*/, '').trim()
          if (cleaned.length > 0) {
            addUniqueEntry(decisions, cleaned)
          }
        }
      }
      return decisions
    }

    function isActionableReviewerLine(line: string): boolean {
      return /^(?:[-*]\s*)?(?:BLOCKING|SECURITY|CRITICAL|HIGH|MEDIUM|LOW|FINDING|VULNERABILITY|ACTION_REQUIRED|REQUIRED_ACTION|REQUIRED FOLLOW-UP|FOLLOW-UP REQUIRED|NEXT REQUIRED ACTION|NEXT ACTION|Blocker|Finding|Security finding|Required follow-up|Required action)\b[:)]?\s/i.test(
        line,
      )
    }

    function extractActionableReviewerLines(text: string): string[] {
      const lines: string[] = []
      const withoutThink = text.replace(/<think>[\s\S]*?<\/think>/g, '')
      for (const line of withoutThink.split('\n')) {
        // Sanitize BEFORE extraction: these lines become pinned blockers.
        const trimmed = stripUnsafeTextChars(line)
          .trim()
          .replace(/^[-*]\s*/, '')
          .trim()
        if (!trimmed || trimmed.startsWith('```')) continue
        if (isActionableReviewerLine(trimmed)) {
          addUniqueEntry(lines, trimmed)
        }
      }
      return lines
    }

    function collectReviewerOutputText(value: unknown, lines: string[]): void {
      if (typeof value === 'string') {
        lines.push(value)
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          collectReviewerOutputText(item, lines)
        }
        return
      }
      if (value && typeof value === 'object') {
        for (const nestedValue of Object.values(value)) {
          collectReviewerOutputText(nestedValue, lines)
        }
      }
    }

    function reviewerOutputToText(value: unknown): string {
      if (value === undefined || value === null) return ''
      if (typeof value === 'string') return value
      const lines: string[] = []
      collectReviewerOutputText(value, lines)
      return lines.length > 0 ? lines.join('\n') : JSON.stringify(value)
    }

    function extractFilePickerFacts(
      value: unknown,
    ): Array<{ path: string; summary: string }> {
      const facts: Array<{ path: string; summary: string }> = []
      const visit = (candidate: unknown): void => {
        if (!candidate || typeof candidate !== 'object') return
        if (Array.isArray(candidate)) {
          for (const item of candidate) visit(item)
          return
        }
        const record = candidate as Record<string, unknown>
        if (Array.isArray(record.files)) {
          for (const file of record.files) {
            if (!file || typeof file !== 'object') continue
            const fileRecord = file as Record<string, unknown>
            const path =
              typeof fileRecord.path === 'string' ? fileRecord.path.trim() : ''
            const summary =
              typeof fileRecord.summary === 'string'
                ? fileRecord.summary.trim()
                : ''
            if (path && summary && !facts.some((fact) => fact.path === path)) {
              facts.push({ path, summary })
            }
          }
        }
        for (const nested of Object.values(record)) visit(nested)
      }
      visit(value)
      return facts.slice(0, 12)
    }

    function extractReviewerFindingSummary(value: unknown): string {
      const structured = findStructuredReviewerOutput(value)
      if (structured) {
        const findings = normalizeStructuredFindings(structured)
        if (findings.length > 0) {
          return findings
            .map((finding) =>
              finding.id ? `${finding.id}: ${finding.text}` : finding.text,
            )
            .join('\n')
        }
      }
      const reviewerOutput = reviewerOutputToText(value)
      const actionableLines = extractActionableReviewerLines(reviewerOutput)
      if (actionableLines.length > 0) {
        return actionableLines.join('\n')
      }
      return extractFindingsSummary(reviewerOutput)
    }

    function extractBlockersFromText(text: string): string[] {
      const blockers: string[] = []
      for (const line of extractActionableReviewerLines(text)) {
        addUniqueEntry(blockers, line)
      }
      return blockers
    }
    /** Build the final <knowledge_memory> block string. */
    function buildKnowledgeMemoryBlock(km: KnowledgeMemory): string {
      const sections: string[] = []
      // D25/CQ-T1: the Archive Pointers section is emitted FIRST (before
      // Goal:) so the block stays backward-parseable. An older parser of this
      // block (a pre-archive-pointers SECTION_RE) does not recognize the new
      // header: a trailing section after 'Next Action:' would be folded into
      // the persisted nextAction field (capped at 1,400 chars), while a
      // leading unknown section is simply skipped by a legacy reader and
      // every lazy section body still terminates at the next recognized
      // header. The runtime re-threads the pointer list via params each
      // pass, so dropping it on legacy re-parse is the correct behavior.
      if (km.archivePointers.length > 0) {
        sections.push(
          `Archive Pointers:\n${km.archivePointers
            .map((pointer) => `  - ${pointer}`)
            .join('\n')}`,
        )
      }
      if (km.goal) {
        sections.push(`Goal:\n  ${km.goal}`)
      }
      if (km.decisions.length > 0) {
        sections.push(
          `Decisions:\n${km.decisions.map((d) => `  - ${d}`).join('\n')}`,
        )
      }
      if (km.filesInspected.length > 0) {
        sections.push(
          `Files Inspected:\n${km.filesInspected
            .map((f) => `  - ${f}`)
            .join('\n')}`,
        )
      }
      if (km.editsMade.length > 0) {
        sections.push(
          `Edits Made:\n${km.editsMade.map((e) => `  - ${e}`).join('\n')}`,
        )
      }
      if (km.validationResults.length > 0) {
        sections.push(
          `Validation Results:\n${km.validationResults
            .map((v) => `  - ${v}`)
            .join('\n')}`,
        )
      }
      if (km.reviewReceipts.length > 0) {
        sections.push(
          `Review Receipts:\n${km.reviewReceipts
            .map((receipt) => `  - ${receipt}`)
            .join('\n')}`,
        )
      }
      if (km.postEditAnchors.length > 0) {
        sections.push(
          `Post-Edit Anchors:\n${km.postEditAnchors
            .map((anchor) => `  - ${anchor}`)
            .join('\n')}`,
        )
      }
      if (km.blockers.length > 0) {
        sections.push(
          `Blockers:\n${km.blockers.map((b) => `  - ${b}`).join('\n')}`,
        )
      }
      if (km.nextAction) {
        sections.push(`Next Action:\n  ${km.nextAction}`)
      }
      if (sections.length === 0) return ''
      return [
        '<knowledge_memory>',
        'Pinned structured knowledge memory. Preserve verbatim across compaction; this section is not subject to normal budget cutoff.',
        ...sections,
        '</knowledge_memory>',
      ].join('\n')
    }

    function hasSubstantiveKnowledgeMemory(km: KnowledgeMemory): boolean {
      return (
        km.goal.length > 0 ||
        km.decisions.length > 0 ||
        km.filesInspected.length > 0 ||
        km.editsMade.length > 0 ||
        km.validationResults.length > 0 ||
        km.reviewReceipts.length > 0 ||
        km.postEditAnchors.length > 0 ||
        km.blockers.length > 0 ||
        km.archivePointers.length > 0 ||
        km.nextAction.length > 0
      )
    }

    /**
     * CP-1: the control/invisible character class with ESC (\u001b)
     * deliberately excluded. ESC is held back for one pass so the ANSI/OSC
     * sequence regexes below can still remove an intact escape sequence whole
     * instead of degrading it into visible fragments like "[31m"; a bare ESC
     * that forms no sequence is removed by the final pass of the same
     * iteration. LF (\u000a) and tab (\u0009) are also excluded.
     */
    const UNSAFE_CONTROL_CHARS_EXCEPT_ESC_RE =
      /[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufffe\uffff]/g
    const ANSI_ESCAPE_SEQUENCE_RE = /\u001b\[[0-9;]*[A-Za-z]/g
    const OSC_ESCAPE_SEQUENCE_RE = /\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g
    const ESCAPE_CHAR_RE = /\u001b/g

    /**
     * Strips model-controlled control characters, ANSI/OSC escape sequences,
     * and bidi/zero-width/invisible characters from text BEFORE operational
     * extraction and pinning. Injected tool/assistant text must never be able
     * to disguise an operational line's shape or smuggle escape sequences into
     * state that is pinned verbatim across compaction. LF and tab are
     * preserved; every other C0/C1 control, escape sequence, and invisible
     * formatting character is removed.
     *
     * CP-1: the control/invisible character class is stripped FIRST, then the
     * ANSI/OSC sequence patterns, and both passes iterate to a small bounded
     * fixpoint. A control character embedded inside a would-be escape sequence
     * (e.g. ESC [ 2 NUL J) defeats the sequence regex on raw input, but
     * removing the control class first makes the assembled sequence matchable
     * on the sequence pass, so no assembled escape sequence can survive into
     * pinned/summarized operational state. Clean input converges on the first
     * pass and is returned byte-identical.
     */
    function stripUnsafeTextChars(text: string): string {
      let current = text
      for (let pass = 0; pass < 4; pass += 1) {
        const next = current
          .replace(UNSAFE_CONTROL_CHARS_EXCEPT_ESC_RE, '')
          .replace(ANSI_ESCAPE_SEQUENCE_RE, '')
          .replace(OSC_ESCAPE_SEQUENCE_RE, '')
          .replace(ESCAPE_CHAR_RE, '')
        if (next === current) return current
        current = next
      }
      return current
    }

    function extractActiveWorkLines(text: string): string[] {
      const pinned: string[] = []
      let isInFinalResponseAllowedState = false
      let finalResponseAllowedPhaseLine = ''
      let workflowTodoLines: string[] = []
      let workflowTodoHasNextAction = false

      function flushWorkflowTodoLines(): void {
        if (workflowTodoLines.length > 0 && workflowTodoHasNextAction) {
          if (finalResponseAllowedPhaseLine) {
            addUniqueLine(pinned, finalResponseAllowedPhaseLine)
          }
          for (const workflowLine of workflowTodoLines) {
            addUniqueLine(pinned, workflowLine)
          }
        }
        workflowTodoLines = []
        workflowTodoHasNextAction = false
      }

      for (const line of text.split('\n')) {
        // Sanitize BEFORE extraction: control/escape/invisible characters are
        // stripped first so an injected line can neither dodge the match by
        // hiding inside them nor smuggle them into the pinned state.
        const trimmed = stripUnsafeTextChars(line).trim()
        if (!trimmed) {
          flushWorkflowTodoLines()
          continue
        }

        if (OPERATIONAL_STATE_PATTERNS.workflowHeader.test(trimmed)) {
          flushWorkflowTodoLines()
          workflowTodoLines = [trimmed]
          workflowTodoHasNextAction = false
          continue
        }

        if (workflowTodoLines.length > 0) {
          if (OPERATIONAL_STATE_PATTERNS.workflowCompleted.test(trimmed)) {
            workflowTodoLines.push(trimmed)
            continue
          }
          const nextActionMatch = trimmed.match(
            /^Next workflow action:\s*(.+)$/i,
          )
          if (nextActionMatch) {
            workflowTodoLines.push(trimmed)
            workflowTodoHasNextAction = nextActionMatch[1].trim().length > 0
            continue
          }
          if (OPERATIONAL_STATE_PATTERNS.workflowContinuation.test(trimmed)) {
            workflowTodoLines.push(trimmed)
            continue
          }
          flushWorkflowTodoLines()
        }

        if (/^Harness pinned active-work state/i.test(trimmed)) {
          flushWorkflowTodoLines()
          pinned.length = 0
          isInFinalResponseAllowedState = false
          finalResponseAllowedPhaseLine = ''
          addUniqueLine(pinned, trimmed)
          continue
        }

        const phaseMatch = trimmed.match(/^Current phase:\s*(\S+)/i)
        if (phaseMatch) {
          isInFinalResponseAllowedState =
            phaseMatch[1].toLowerCase() === 'final_response_allowed'
          if (isInFinalResponseAllowedState) {
            pinned.length = 0
            finalResponseAllowedPhaseLine = trimmed
          } else {
            finalResponseAllowedPhaseLine = ''
            addUniqueLine(pinned, trimmed)
          }
          continue
        }

        if (isInFinalResponseAllowedState) continue

        if (OPERATIONAL_STATE_PATTERNS.reviewerHeader.test(trimmed)) {
          addUniqueLine(pinned, trimmed)
          continue
        }

        if (isActionableReviewerLine(trimmed)) {
          addUniqueLine(pinned, trimmed)
          continue
        }

        // Pin plan-declared blocking open questions (e.g. "Open questions (block Milestone 4)")
        // verbatim, plus their Q\d sub-bullets, so a resuming agent sees the controlling
        // fact without re-reading STATUS.md.
        if (OPERATIONAL_STATE_PATTERNS.blockingQuestionsHeader.test(trimmed)) {
          addUniqueLine(pinned, trimmed)
          continue
        }

        if (OPERATIONAL_STATE_PATTERNS.questionBullet.test(trimmed)) {
          addUniqueLine(pinned, trimmed)
          continue
        }

        if (isInFinalResponseAllowedState) continue

        if (
          /^(Open reviewer blockers\/feedback|Open reviewer finding records|RF-\d+-[a-f0-9]+\s+\[|Every repair edit must explicitly address|Role: root orchestrator|Pending validation\/reviewer gate files:|Last validation summary:|Next required action:)/i.test(
            trimmed,
          )
        ) {
          addUniqueLine(pinned, trimmed)
        }
      }
      flushWorkflowTodoLines()
      return pinned
    }

    function sanitizeOperationalStateText(text: string): string {
      // Strip control/escape/invisible characters BEFORE any line matching so
      // neither the skip rules nor the surviving summary lines carry them.
      const withoutUnsafeChars = stripUnsafeTextChars(text)
      const withoutPinnedState = withoutUnsafeChars
        .replace(OPERATIONAL_STATE_PATTERNS.pinnedBlock, '')
        .replace(OPERATIONAL_STATE_PATTERNS.knowledgeMemoryBlock, '')
      const withoutSystemReminders = withoutPinnedState.replace(
        /<system_reminder>[\s\S]*?<\/system_reminder>\n*/g,
        '',
      )
      if (withoutSystemReminders.trim() === CONTINUATION_PROMPT_TEXT) {
        return ''
      }
      const sanitizedLines: string[] = []
      let skippingTodoList = false
      let skippingWorkflowTodoProgress = false

      for (const line of withoutSystemReminders.split('\n')) {
        const trimmed = line.trim()
        const isWorkflowTodoProgressLine =
          OPERATIONAL_STATE_PATTERNS.workflowHeader.test(trimmed) ||
          OPERATIONAL_STATE_PATTERNS.workflowCompleted.test(trimmed) ||
          /^Next workflow action:/i.test(trimmed) ||
          OPERATIONAL_STATE_PATTERNS.workflowContinuation.test(trimmed)
        const isOperationalLine =
          /^(Harness pinned active-work state|Open reviewer blockers\/feedback|Open reviewer finding records|RF-\d+-[a-f0-9]+\s+\[|Every repair edit must explicitly address|Role: root orchestrator|Current phase:|Pending validation\/reviewer gate files:|Historical changed files:|Historical touched files:|Latest work summary:|Last validation summary:|Next required action:|Todos:|Remaining:)/i.test(
            trimmed,
          ) ||
          isActionableReviewerLine(trimmed) ||
          /^(?:[-*]\s*)?NON_BLOCKING\b/i.test(trimmed) ||
          OPERATIONAL_STATE_PATTERNS.reviewerHeader.test(trimmed) ||
          OPERATIONAL_STATE_PATTERNS.blockingQuestionsHeader.test(trimmed) ||
          OPERATIONAL_STATE_PATTERNS.questionBullet.test(trimmed)

        if (OPERATIONAL_STATE_PATTERNS.workflowHeader.test(trimmed)) {
          skippingTodoList = false
          skippingWorkflowTodoProgress = true
          continue
        }

        if (skippingWorkflowTodoProgress) {
          if (!trimmed || isWorkflowTodoProgressLine) {
            continue
          }
          skippingWorkflowTodoProgress = false
        }

        if (/^(Todos:|Remaining:)/i.test(trimmed)) {
          skippingTodoList = true
          continue
        }

        if (isOperationalLine) {
          skippingTodoList = false
          continue
        }

        if (skippingTodoList) {
          if (!trimmed || /^[-*•☐✓]/.test(trimmed)) {
            continue
          }
          skippingTodoList = false
        }

        sanitizedLines.push(line)
      }

      return sanitizedLines.join('\n').trim()
    }

    // Extract previous summary content from all messages
    let previousSummaryContent = ''
    for (const message of currentMessages) {
      if (isConversationSummary(message)) {
        previousSummaryContent = extractSummaryContent(message)
      }
    }

    // A live request remains authoritative both before and during execution.
    // Do not send it through the lossy history selection budget.
    const latestLiveUserPromptIndex = liveRequestIndex
    const latestLiveUserPromptMessage =
      latestLiveUserPromptIndex !== -1
        ? currentMessages[latestLiveUserPromptIndex]
        : null
    const isMidTurnPrune =
      latestLiveUserPromptIndex !== -1 &&
      currentMessages
        .slice(latestLiveUserPromptIndex + 1)
        .some(
          (message) =>
            !shouldExcludeMessage(message) && !isConversationSummary(message),
        )

    // Filter out excluded, conversation summary, and live-prompt messages for summarization
    const messagesToSummarize = currentMessages
      .filter((_message, index) => index !== latestLiveUserPromptIndex)
      .filter(
        (message) =>
          !shouldExcludeMessage(message) && !isConversationSummary(message),
      )

    // Find the last user message with images to preserve in the final output
    let lastUserImageParts: Array<Record<string, unknown>> = []
    for (let i = messagesToSummarize.length - 1; i >= 0; i--) {
      const msg = messagesToSummarize[i]
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        const imageParts = msg.content.filter(
          (part: Record<string, unknown>) =>
            part.type === 'image' || part.type === 'media',
        )
        if (imageParts.length > 0) {
          lastUserImageParts = imageParts
          break
        }
      }
    }

    // Phase 1: Summarize ALL messages into tagged entries
    const summarizedEntries: Array<{
      role: 'user' | 'assistant_tool' | 'tool_facts'
      parts: string[]
    }> = []
    const pinnedActiveWorkLines = extractPinnedActiveWorkState(
      previousSummaryContent,
    )

    // M5: Initialize structured knowledge memory from previous summary
    const knowledgeMemory = extractPreviousKnowledgeMemory()
    const persistedTaskMemory =
      params?.taskMemory &&
      typeof params.taskMemory === 'object' &&
      params.taskMemory.schemaVersion === 1
        ? params.taskMemory
        : undefined
    if (persistedTaskMemory) {
      if (typeof persistedTaskMemory.goal === 'string') {
        knowledgeMemory.goal = persistedTaskMemory.goal
      }
      for (const [source, target] of [
        [persistedTaskMemory.decisions, knowledgeMemory.decisions],
        [persistedTaskMemory.filesInspected, knowledgeMemory.filesInspected],
        [persistedTaskMemory.editsMade, knowledgeMemory.editsMade],
        [
          persistedTaskMemory.validationResults,
          knowledgeMemory.validationResults,
        ],
        [persistedTaskMemory.reviewReceipts, knowledgeMemory.reviewReceipts],
        [persistedTaskMemory.blockers, knowledgeMemory.blockers],
      ] as Array<[unknown, string[]]>) {
        if (!Array.isArray(source)) continue
        for (const entry of source) {
          if (typeof entry === 'string') addUniqueEntry(target, entry)
        }
      }
      if (
        Array.isArray(persistedTaskMemory.nextActions) &&
        typeof persistedTaskMemory.nextActions.at(-1) === 'string'
      ) {
        knowledgeMemory.nextAction = persistedTaskMemory.nextActions.at(-1)
      }
    }
    // D25/CQ-T1: thread the pre-compaction archive eviction pointers through
    // verbatim — the runtime derives one bounded line per compactionArchive
    // snapshot before this pass runs. Params are untrusted, so non-string
    // entries are dropped; the count/char caps run in
    // enforceKnowledgeMemoryBudgets.
    const archivePointersParam = params?.archivePointers
    knowledgeMemory.archivePointers = Array.isArray(archivePointersParam)
      ? archivePointersParam.filter(
          (entry): entry is string => typeof entry === 'string',
        )
      : []
    knowledgeMemory.goal = extractGoalFromMessages() || knowledgeMemory.goal
    knowledgeMemory.nextAction = extractNextActionFromRuntimeState(
      pinnedActiveWorkLines,
    )

    const toolResultValuesByCallId = new Map<string, unknown[]>()
    const toolInputsByCallId = new Map<
      string,
      { toolName: string; input: Record<string, unknown> }
    >()
    for (const message of messagesToSummarize) {
      if (message.role === 'assistant' && Array.isArray(message.content)) {
        for (const part of message.content) {
          if (
            part.type === 'tool-call' &&
            typeof part.toolCallId === 'string'
          ) {
            toolInputsByCallId.set(part.toolCallId, {
              toolName: String(part.toolName),
              input:
                part.input && typeof part.input === 'object'
                  ? (part.input as Record<string, unknown>)
                  : {},
            })
          }
        }
      }
      if (message.role !== 'tool') continue
      const toolMessage = message as ToolMessage
      const values = toolResultValuesByCallId.get(toolMessage.toolCallId) ?? []
      if (Array.isArray(toolMessage.content)) {
        for (const part of toolMessage.content) {
          if (part.type === 'json' && 'value' in part) values.push(part.value)
        }
      }
      toolResultValuesByCallId.set(toolMessage.toolCallId, values)
    }

    for (const message of messagesToSummarize) {
      if (message.role === 'user') {
        let text = getTextContent(message).trim()
        if (text) {
          for (const line of extractActiveWorkLines(text)) {
            addUniqueLine(pinnedActiveWorkLines, line)
          }
          text = sanitizeOperationalStateText(text)
          if (!text) continue
          text = truncateLongText(text, USER_MESSAGE_LIMIT * CHARS_PER_TOKEN)
          let hasImages = false
          if (Array.isArray(message.content)) {
            hasImages = message.content.some(
              (part: Record<string, unknown>) =>
                part.type === 'image' || part.type === 'media',
            )
          }
          const imageNote = hasImages ? ' [image(s) were attached]' : ''
          summarizedEntries.push({
            role: 'user',
            parts: [`[USER]${imageNote}\n${text}`],
          })
        }
      } else if (message.role === 'assistant') {
        const textParts: string[] = []
        const toolSummaries: string[] = []

        if (Array.isArray(message.content)) {
          for (const part of message.content) {
            if (part.type === 'text' && typeof part.text === 'string') {
              const rawTextWithoutThinkTags = (part.text as string).replace(
                /<think>[\s\S]*?<\/think>/g,
                '',
              )
              for (const line of extractActiveWorkLines(
                rawTextWithoutThinkTags,
              )) {
                addUniqueLine(pinnedActiveWorkLines, line)
              }
              // M5: Extract decisions and blockers from assistant text
              for (const decision of extractDecisionsFromAssistantText(
                rawTextWithoutThinkTags,
              )) {
                addUniqueEntry(knowledgeMemory.decisions, decision)
              }
              for (const blocker of extractBlockersFromText(
                rawTextWithoutThinkTags,
              )) {
                addUniqueEntry(knowledgeMemory.blockers, blocker)
              }
              const textWithoutThinkTags = sanitizeOperationalStateText(
                rawTextWithoutThinkTags,
              )
              if (textWithoutThinkTags) {
                textParts.push(textWithoutThinkTags)
              }
            } else if (part.type === 'tool-call') {
              const toolName = part.toolName as string
              const input = (part.input as Record<string, unknown>) || {}
              const resultValues =
                toolResultValuesByCallId.get(part.toolCallId as string) ?? []
              toolSummaries.push(summarizeToolCall(toolName, input))
              // M5: Record inspection facts only after the matching tool result
              // proves the call succeeded. Failed/missing results remain tool
              // facts below but must not become durable "Files Inspected" state.
              if (FILE_INSPECTION_TOOLS.includes(toolName)) {
                const paths =
                  toolName === 'read_files'
                    ? getSuccessfulReadPaths(toolName, input, resultValues)
                    : hasFailureMarker(resultValues) ||
                        resultValues.length === 0
                      ? []
                      : getInspectionPaths(toolName, input)
                for (const p of paths) {
                  if (typeof p === 'string' && p.trim()) {
                    addUniqueEntry(knowledgeMemory.filesInspected, p.trim())
                  }
                }
              }
              // M5: Likewise, an edit attempt is not an edit made. Require a
              // matching success result before persisting changed paths.
              if (EDIT_TOOLS.includes(toolName)) {
                for (const path of getConfirmedMutationPaths(resultValues)) {
                  addUniqueEntry(
                    knowledgeMemory.editsMade,
                    `${path}: ${toolName}`,
                  )
                }
                const postEditState =
                  getConfirmedPostEditAnchorState(resultValues)
                knowledgeMemory.postEditAnchors =
                  knowledgeMemory.postEditAnchors.filter((entry) => {
                    try {
                      return !postEditState.invalidatedPaths.has(
                        JSON.parse(entry).path,
                      )
                    } catch {
                      return false
                    }
                  })
                for (const anchor of postEditState.anchors) {
                  const path = JSON.parse(anchor).path
                  knowledgeMemory.postEditAnchors =
                    knowledgeMemory.postEditAnchors.filter((entry) => {
                      try {
                        return JSON.parse(entry).path !== path
                      } catch {
                        return false
                      }
                    })
                  knowledgeMemory.postEditAnchors.push(anchor)
                }
              }
            }
          }
        }

        const parts: string[] = []
        if (textParts.length > 0) {
          let combinedText = textParts.join('\n')
          combinedText = truncateLongText(
            combinedText,
            ASSISTANT_MESSAGE_LIMIT * CHARS_PER_TOKEN,
          )
          parts.push(`Progress note:\n${combinedText}`)
        }
        if (toolSummaries.length > 0) {
          parts.push(toolSummaries.join('\n'))
        }

        if (parts.length > 0) {
          summarizedEntries.push({
            role: 'assistant_tool',
            parts,
          })
        }
      } else if (message.role === 'tool') {
        const toolMessage = message as ToolMessage
        const entryParts: string[] = []
        const resultValues =
          toolResultValuesByCallId.get(toolMessage.toolCallId) ?? []
        const failureText = summarizeToolFailure(resultValues)
        if (failureText) {
          entryParts.push(
            `Tool error from ${toolMessage.toolName}: ${failureText}`,
          )
        }

        if (Array.isArray(toolMessage.content)) {
          for (const part of toolMessage.content) {
            // D24/PR-T6: a truthy primitive JSON part value (non-empty
            // string, non-zero number, or true) crashed the `in` checks
            // below with "Cannot use 'in' operator to search for
            // 'exitCode'/'answers' in <primitive>". Require a non-null
            // object here (legit JSON arrays still flow through) so every
            // subsequent `in` check is safe; falsy values (null, 0, '')
            // are still skipped exactly as before.
            if (
              part.type === 'json' &&
              part.value !== null &&
              typeof part.value === 'object'
            ) {
              const value = part.value as Record<string, unknown>

              if (
                toolMessage.toolName === 'run_terminal_command' &&
                'exitCode' in value
              ) {
                const exitCode = value.exitCode as number
                if (exitCode !== 0) {
                  entryParts.push(`Command failed with exit code: ${exitCode}`)
                }
                // M5: Record validation result
                const command =
                  typeof value.command === 'string' ? value.command : ''
                const commandSummary =
                  command.length > 80 ? command.slice(0, 77) + '...' : command
                addUniqueEntry(
                  knowledgeMemory.validationResults,
                  `${commandSummary || toolMessage.toolName}: exit ${exitCode}`,
                )
              }

              if (toolMessage.toolName === 'ask_user') {
                if (value.skipped) {
                  entryParts.push('User skipped question')
                } else if ('answers' in value) {
                  const answers = value.answers as
                    | Array<{
                        selectedOption?: string
                        selectedOptions?: string[]
                        otherText?: string
                      }>
                    | undefined
                  if (answers && answers.length > 0) {
                    const answerTexts = answers
                      .map((a) => {
                        if (a.otherText) return a.otherText
                        if (a.selectedOptions)
                          return a.selectedOptions.join(', ')
                        if (a.selectedOption) return a.selectedOption
                        return '(no answer)'
                      })
                      .join('; ')
                    const truncated =
                      answerTexts.length > 10_000
                        ? answerTexts.slice(0, 10_000) + '...'
                        : answerTexts
                    entryParts.push(`User answered: ${truncated}`)
                  }
                }
              }

              if (EDIT_TOOLS.includes(toolMessage.toolName)) {
                const resultStr = JSON.stringify(redactEditResult(value))
                const truncatedResult = truncateLongText(
                  resultStr,
                  EDIT_RESULT_DETAIL_CHARS,
                )
                entryParts.push(
                  `Edit result from ${toolMessage.toolName}:\n${truncatedResult}`,
                )
              }
            }
          }
        }

        if (
          toolMessage.toolName === 'spawn_agents' &&
          Array.isArray(toolMessage.content)
        ) {
          for (const part of toolMessage.content) {
            if (part.type === 'json' && Array.isArray(part.value)) {
              const agentResults = part.value as Array<{
                agentName?: string
                agentType?: string
                value?: {
                  type?: string
                  value?: unknown
                }
              }>
              const includedResults = agentResults.filter(
                (r) =>
                  r.agentType &&
                  !SPAWN_AGENTS_OUTPUT_BLACKLIST.includes(r.agentType),
              )
              const reviewerResults = agentResults.filter(
                (r) =>
                  r.agentType && REVIEWER_AGENT_TYPES.includes(r.agentType),
              )
              const filePickerFacts = agentResults
                .filter((result) => result.agentType === 'file-picker')
                .flatMap((result) =>
                  extractFilePickerFacts(result.value?.value),
                )
                .slice(0, 12)
              for (const fact of filePickerFacts) {
                addUniqueEntry(
                  knowledgeMemory.filesInspected,
                  `${fact.path}: ${truncateLongText(
                    fact.summary,
                    KNOWLEDGE_MEMORY_FILE_FINDING_CHARS,
                  )} (discovered by file-picker)`,
                )
              }
              if (filePickerFacts.length > 0) {
                entryParts.push(
                  `File-picker discoveries:\n${filePickerFacts
                    .map(
                      (fact) =>
                        `- ${fact.path}: ${truncateLongText(
                          fact.summary,
                          KNOWLEDGE_MEMORY_FILE_FINDING_CHARS,
                        )}`,
                    )
                    .join('\n')}`,
                )
              }
              for (const reviewerResult of reviewerResults) {
                const agentType = reviewerResult.agentType ?? 'reviewer'
                const receipt = formatStructuredReviewReceipt(
                  agentType,
                  reviewerResult.value?.value,
                )
                const findingSummary = extractReviewerFindingSummary(
                  reviewerResult.value?.value,
                )
                if (receipt) {
                  addUniqueEntry(knowledgeMemory.reviewReceipts, receipt)
                  entryParts.push(`Review receipt: ${receipt}`)
                }
                const structured = findStructuredReviewerOutput(
                  reviewerResult.value?.value,
                )
                const staleSnapshot = isStaleSnapshotReviewerOutput(
                  reviewerResult.value?.value,
                )
                const verdict =
                  typeof structured?.verdict === 'string'
                    ? structured.verdict.trim().toUpperCase()
                    : ''
                if (staleSnapshot) {
                  addUniqueEntry(
                    knowledgeMemory.validationResults,
                    `${agentType}: stale snapshot review discarded; refresh the review bundle before retrying.`,
                  )
                } else if (structured) {
                  const reviewerPrefix = `${agentType}: `
                  knowledgeMemory.blockers = knowledgeMemory.blockers.filter(
                    (blocker) => !blocker.startsWith(reviewerPrefix),
                  )
                }
                if (
                  findingSummary &&
                  !staleSnapshot &&
                  (verdict === 'BLOCKING' || structured === null)
                ) {
                  addUniqueEntry(
                    knowledgeMemory.blockers,
                    `${agentType}: ${findingSummary}`,
                  )
                  entryParts.push(
                    `Reviewer findings from ${agentType}:\n${truncateLongText(
                      findingSummary,
                      REVIEWER_RESULT_LIMIT,
                    )}`,
                  )
                }
              }
              if (includedResults.length > 0) {
                const resultSummaries = includedResults.map((r) => {
                  let outputStr = ''
                  if (r.value?.value !== undefined && r.value?.value !== null) {
                    if (typeof r.value.value === 'string') {
                      outputStr = r.value.value
                    } else {
                      outputStr = JSON.stringify(r.value.value)
                    }
                    outputStr = outputStr
                      .replace(/<think>[\s\S]*?<\/think>/g, '')
                      .trim()
                    if (
                      outputStr.length >
                      AGENT_RESULT_LIMIT * CHARS_PER_TOKEN
                    ) {
                      outputStr =
                        outputStr.slice(
                          0,
                          AGENT_RESULT_LIMIT * CHARS_PER_TOKEN,
                        ) + '...'
                    }
                  }
                  return `- ${r.agentType}: ${outputStr || '(no output)'}`
                })
                entryParts.push(`Agent results:\n${resultSummaries.join('\n')}`)
              }
            }
          }
        }

        if (toolMessage.toolName === 'spawn_agent_inline') {
          const spawnCall = toolInputsByCallId.get(toolMessage.toolCallId)
          const agentType =
            typeof spawnCall?.input.agent_type === 'string'
              ? spawnCall.input.agent_type
              : 'inline-reviewer'
          const receipt = formatStructuredReviewReceipt(agentType, resultValues)
          if (receipt) {
            addUniqueEntry(knowledgeMemory.reviewReceipts, receipt)
            entryParts.push(`Review receipt: ${receipt}`)
            const structured = findStructuredReviewerOutput(resultValues)
            const staleSnapshot = isStaleSnapshotReviewerOutput(resultValues)
            if (staleSnapshot) {
              addUniqueEntry(
                knowledgeMemory.validationResults,
                `${agentType}: stale snapshot review discarded; refresh the review bundle before retrying.`,
              )
            } else if (structured) {
              const reviewerPrefix = `${agentType}: `
              knowledgeMemory.blockers = knowledgeMemory.blockers.filter(
                (blocker) => !blocker.startsWith(reviewerPrefix),
              )
            }
            if (
              !staleSnapshot &&
              typeof structured?.verdict === 'string' &&
              structured.verdict.trim().toUpperCase() === 'BLOCKING'
            ) {
              const findingSummary = extractReviewerFindingSummary(resultValues)
              if (findingSummary) {
                addUniqueEntry(
                  knowledgeMemory.blockers,
                  `${agentType}: ${findingSummary}`,
                )
              }
            }
          }
        }

        if (entryParts.length > 0) {
          const joinedToolEntry = truncateLongText(
            entryParts.join('\n\n'),
            TOOL_ENTRY_LIMIT * CHARS_PER_TOKEN,
          )
          for (const line of extractActiveWorkLines(joinedToolEntry)) {
            addUniqueLine(pinnedActiveWorkLines, line)
          }
          // M6 (SPEC R7): tool results get a reserved 'tool_facts' budget
          // independent of role, so operational memory survives compaction.
          summarizedEntries.push({
            role: 'tool_facts',
            parts: [joinedToolEntry],
          })
        }
      }
    }

    // Parse previous summary into role-tagged entries and combine with new entries
    const allEntries = [
      ...parseSummaryIntoEntries(previousSummaryContent),
      ...summarizedEntries,
    ]

    // Phase 2: Walk backwards through all entries to apply token budgets.
    // M6 (SPEC R7): three independent budgets — user text, assistant text +
    // tool-call summaries, and a reserved tool-facts slice for tool results.
    let assistantToolTokens = 0
    let userTokens = 0
    let toolFactsTokens = 0
    const includeEntry = new Array(allEntries.length).fill(false)

    for (let i = allEntries.length - 1; i >= 0; i--) {
      const entry = allEntries[i]
      const entryText = entry.parts.join('\n\n---\n\n')
      const entryTokens = Math.ceil(entryText.length / CHARS_PER_TOKEN)

      if (entry.role === 'user') {
        if (userTokens + entryTokens > userBudget) {
          continue
        }
        userTokens += entryTokens
      } else if (entry.role === 'tool_facts') {
        if (toolFactsTokens + entryTokens > toolFactsBudget) {
          continue
        }
        toolFactsTokens += entryTokens
      } else {
        if (assistantToolTokens + entryTokens > assistantToolBudget) {
          continue
        }
        assistantToolTokens += entryTokens
      }
      includeEntry[i] = true
    }

    // Phase 3: Build final summary from included entries
    const summaryParts: string[] = []
    const hasSubstantivePinnedActiveWork = pinnedActiveWorkLines.some(
      (line) =>
        !/^(Harness pinned active-work state|Open reviewer blockers\/feedback|Last validation summary:)/i.test(
          line,
        ),
    )
    if (hasSubstantivePinnedActiveWork) {
      summaryParts.push(
        [
          '<pinned_active_work_state>',
          'Pinned active-work/reviewer state. Preserve verbatim across compaction; this section is not subject to normal budget cutoff.',
          ...pinnedActiveWorkLines,
          '</pinned_active_work_state>',
        ].join('\n'),
      )
    }

    // M5: Emit structured knowledge memory block, pinned verbatim across compaction
    enforceKnowledgeMemoryBudgets(knowledgeMemory)
    const knowledgeMemoryBlock = buildKnowledgeMemoryBlock(knowledgeMemory)
    if (knowledgeMemoryBlock) {
      summaryParts.push(knowledgeMemoryBlock)
    }

    for (let i = 0; i < allEntries.length; i++) {
      if (includeEntry[i]) summaryParts.push(...allEntries[i].parts)
    }

    // Fallback: if nothing fit within budgets, always include at least the newest entry
    if (summaryParts.length === 0 && allEntries.length > 0) {
      summaryParts.push(...allEntries[allEntries.length - 1].parts)
    }

    const summaryText = summaryParts.join('\n\n---\n\n')

    // Create the summarized message with fresh sentAt timestamp
    // Include any images from the last user message that had images
    const now = Date.now()
    const textPart: TextPart = {
      type: 'text',
      text: `<conversation_summary>
${SUMMARY_HEADER}

<historical_memory>
${summaryText}
</historical_memory>
</conversation_summary>

${SUMMARY_DISCLAIMER}`,
    }
    // Build content array with text and any preserved images
    const summaryContentParts: (TextPart | ImagePart | FilePart)[] = [textPart]
    // Append image parts (they're already typed correctly from the original message)
    for (const part of lastUserImageParts) {
      summaryContentParts.push(part as ImagePart | FilePart)
    }
    const summarizedMessage: UserMessage = {
      role: 'user',
      content: summaryContentParts,
      tags: ['COMPACTED_CONVERSATION'],
      sentAt: now,
      keepDuringTruncation:
        hasSubstantivePinnedActiveWork || knowledgeMemoryBlock.length > 0,
    }

    const continuationMessage: UserMessage = {
      role: 'user',
      content: [
        {
          type: 'text',
          text: CONTINUATION_PROMPT_TEXT,
        },
      ],
      sentAt: now,
    }

    // Build final messages array: summary first, then INSTRUCTIONS_PROMPT if it
    // exists, then either the live user prompt or a mid-turn continuation prompt.
    // Keeping a real user message last makes the next model step continue from
    // normal user input instead of the condensed memory format.
    const finalMessages: Message[] = [summarizedMessage]
    if (instructionsPromptMessage) {
      // Update sentAt to current time so future cache miss checks use fresh timestamps
      finalMessages.push({ ...instructionsPromptMessage, sentAt: now })
    }
    if (protectedActiveRequest) {
      finalMessages.push({ ...protectedActiveRequest, keepDuringTruncation: true })
    }
    if (isMidTurnPrune) finalMessages.push(continuationMessage)

    const memoryEvidence = Array.isArray(persistedTaskMemory?.evidence)
      ? persistedTaskMemory.evidence.slice(-192)
      : []
    const memoryEvidenceKeys = new Set(
      memoryEvidence
        .filter((entry: unknown) => entry && typeof entry === 'object')
        .map((entry: Record<string, unknown>) => String(entry.id ?? '')),
    )
    const addMemoryEvidence = (
      kind: string,
      summary: string,
      path?: string,
    ) => {
      const normalized = summary.trim()
      if (!normalized) return
      let hash = 2166136261
      const identity = `${kind}\n${path ?? ''}\n${normalized}`
      for (let index = 0; index < identity.length; index += 1) {
        hash ^= identity.charCodeAt(index)
        hash = Math.imul(hash, 16777619)
      }
      const id = `memory-${kind}-${(hash >>> 0).toString(16)}`
      if (memoryEvidenceKeys.has(id)) return
      memoryEvidenceKeys.add(id)
      memoryEvidence.push({
        id,
        kind,
        summary: truncateLongText(normalized, 2_000),
        ...(path ? { path } : {}),
        verifiedAt: now,
        ...(typeof params?.workspaceState?.revision === 'number'
          ? { workspaceRevision: params.workspaceState.revision }
          : {}),
      })
    }
    for (const value of knowledgeMemory.decisions) {
      addMemoryEvidence('decision', value)
    }
    for (const value of knowledgeMemory.filesInspected) {
      addMemoryEvidence('read', value, value.split(':')[0]?.trim())
    }
    for (const value of knowledgeMemory.editsMade) {
      addMemoryEvidence('edit', value, value.split(':')[0]?.trim())
    }
    for (const value of knowledgeMemory.validationResults) {
      addMemoryEvidence('validation', value)
    }
    for (const value of knowledgeMemory.reviewReceipts) {
      addMemoryEvidence('review', value)
    }
    for (const value of knowledgeMemory.blockers) {
      addMemoryEvidence('blocker', value)
    }

    yield {
      toolName: 'set_messages',
      input: {
        messages: finalMessages,
        expectedTaskMemoryRevision:
          typeof persistedTaskMemory?.revision === 'number'
            ? persistedTaskMemory.revision
            : -1,
        taskMemory: {
          schemaVersion: 1,
          goal: knowledgeMemory.goal,
          requirements: Array.isArray(persistedTaskMemory?.requirements)
            ? persistedTaskMemory.requirements
            : [],
          decisions: knowledgeMemory.decisions,
          filesInspected: knowledgeMemory.filesInspected,
          editsMade: knowledgeMemory.editsMade,
          validationResults: knowledgeMemory.validationResults,
          reviewReceipts: knowledgeMemory.reviewReceipts,
          blockers: knowledgeMemory.blockers,
          nextActions: knowledgeMemory.nextAction
            ? [knowledgeMemory.nextAction]
            : [],
          historicalSummary: truncateLongText(summaryText, 24_000),
          evidence: memoryEvidence.slice(-256),
          ...(typeof params?.workspaceState?.revision === 'number'
            ? { workspaceRevision: params.workspaceState.revision }
            : {}),
          ...(typeof params?.workspaceState?.snapshotId === 'string'
            ? { workspaceSnapshotId: params.workspaceState.snapshotId }
            : {}),
        },
      },
      includeToolCall: false,
    } satisfies ToolCall<'set_messages'>
  },
}

export default definition
