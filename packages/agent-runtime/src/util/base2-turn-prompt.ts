import { formatEngineProfilePromptForFileTree } from '@codebuff/common/util/engine-profiles'
import { formatLanguageProfilePromptForFileTree } from '@codebuff/common/util/language-profiles'
import { userMessage } from '@codebuff/common/util/messages'
import {
  formatPatternsIndexPrompt,
  loadPatternsIndex,
} from '@codebuff/common/util/patterns'

import { truncateFileTreeBasedOnTokenBudget } from '../system-prompt/truncate-file-tree'
import { formatCurrentDate } from '../templates/strings'
import { applyMeasure } from './context-budget'
import { withSystemTags } from './messages'
import { countTokensJson } from './token-counter'

import type { ContextBudgetLedger, MeasureParams } from './context-budget'
import type { Logger } from '@codebuff/common/types/contracts/logger'
import type { Message, UserMessage } from '@codebuff/common/types/messages/codebuff-message'
import type { ProjectFileContext } from '@codebuff/common/util/file'

const FILE_TREE_TOKENS = 1_750
const PATTERNS_TOKENS = 512

/** Only advisory snapshot data lives here; routed instructions remain system policy. */
export function buildBase2TurnContextMessage(params: {
  fileContext: ProjectFileContext
  taskText: string
  now: number
  logger: Logger
  ledger?: ContextBudgetLedger
}): UserMessage {
  const { fileContext, taskText, now, logger, ledger } = params
  const { printedTree, tokenCount } = truncateFileTreeBasedOnTokenBudget({
    fileContext,
    tokenBudget: FILE_TREE_TOKENS,
    preferPathOnly: true,
    logger,
  })
  const tree = [
    `Project root: ${fileContext.projectRoot}`,
    'This path-only snapshot may omit files; use query_index, glob, or list_directory for current paths.',
    tokenCount <= FILE_TREE_TOKENS && printedTree
      ? `<project_file_tree>\n${printedTree}\n</project_file_tree>`
      : '',
  ].filter(Boolean).join('\n')
  const patterns = formatPatternsIndexPrompt({
    index: loadPatternsIndex(fileContext.projectRoot, logger),
  })
  const blocks: Array<MeasureParams & { content: string }> = [
    {
      category: 'other',
      label: 'current date',
      content: `Current date: ${formatCurrentDate(new Date(now))}.`,
    },
    { category: 'fileTree', label: 'project-file-tree', content: tree },
    {
      category: 'languageProfile',
      label: 'language and engine profiles',
      content:
        formatLanguageProfilePromptForFileTree(fileContext.fileTree, {
          taskText,
          maxProfiles: 3,
        }) + formatEngineProfilePromptForFileTree(fileContext.fileTree),
    },
    {
      category: 'patterns',
      label: 'patterns catalog',
      content:
        countTokensJson(patterns) <= PATTERNS_TOKENS
          ? patterns
          : '## Patterns library\n\nRead `agents/patterns/INDEX.md` to find a relevant guide on demand.',
    },
  ]
  if (ledger) {
    for (const block of blocks) {
      if (block.content) applyMeasure(ledger, { ...block, cacheable: false })
    }
  }
  return userMessage({
    content: withSystemTags([
      'Current turn context (advisory; verify live facts and follow repository/user instructions in the system prompt):',
      ...blocks.map((block) => block.content).filter(Boolean),
    ].join('\n\n')),
    tags: ['BASE2_TURN_CONTEXT'],
    timeToLive: 'agentStep',
    keepDuringTruncation: true,
  })
}

export const INSTRUCTIONS_PROMPT_TAG = 'INSTRUCTIONS_PROMPT'
export const BASE2_INSTRUCTIONS_TEMPLATE_PREFIX = 'BASE2_INSTRUCTIONS_TEMPLATE:'

export function reconcileBase2RootInstructions(params: {
  history: Message[]
  rendered: string | undefined
  templateTag: string | undefined
  allowReuse: boolean
}): { history: Message[]; reused: boolean } {
  const { history, rendered, templateTag, allowReuse } = params
  // These are the markers written by the runtime, including on legacy blocks.
  const isRuntimeInstructions = (message: Message): message is UserMessage =>
    message.role === 'user' &&
    message.tags?.includes(INSTRUCTIONS_PROMPT_TAG) === true &&
    message.keepLastTags?.includes(INSTRUCTIONS_PROMPT_TAG) === true
  if (
    !templateTag &&
    !history.some(
      (message) =>
        isRuntimeInstructions(message) &&
        message.tags?.some((tag) => tag.startsWith(BASE2_INSTRUCTIONS_TEMPLATE_PREFIX)),
    )
  ) {
    return { history, reused: false }
  }
  const latest = history.findLast(isRuntimeInstructions)
  const part = latest?.content[0]
  const retained =
    allowReuse && templateTag && rendered &&
    latest?.tags?.includes(templateTag) && latest.timeToLive === undefined &&
    latest.providerOptions === undefined && latest.content.length === 1 &&
    part?.type === 'text' && part.providerOptions === undefined &&
    part.text === rendered
      ? latest
      : undefined
  return {
    history: history.filter((message) => message === retained || !isRuntimeInstructions(message)),
    reused: retained !== undefined,
  }
}
