import { posix } from 'node:path'

import { frontendSection } from '@codebuff/common/constants/prompt-sections'
import { formatEngineProfilePromptForFileTree } from '@codebuff/common/util/engine-profiles'
import { fileTreeHasFrontendFiles } from '@codebuff/common/util/file'
import { dedupeInstructionContents, isInstructionFileName } from '@codebuff/common/util/instruction-files'
import { formatLanguageProfilePromptForFileTree } from '@codebuff/common/util/language-profiles'
import { userMessage } from '@codebuff/common/util/messages'
import {
  formatPatternsIndexPrompt,
  loadPatternsIndex,
} from '@codebuff/common/util/patterns'
import {
  formatRoutedKnowledgeSection,
  inferKnowledgeTaskType,
  loadRoutedKnowledgeContents,
  loadRouterTable,
} from '@codebuff/common/util/router'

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
const ROUTED_REFERENCE_TOKENS = 1_750
const ROUTED_REFERENCE_MAX_FILES = 12

function buildRoutedReferences(params: {
  agentId?: string
  fileContext: ProjectFileContext
  taskText: string
  logger: Logger
}): string {
  const { agentId, fileContext, taskText, logger } = params
  if (!agentId) return ''
  const router = loadRouterTable(fileContext.projectRoot, logger)
  const route = [`${agentId}:${inferKnowledgeTaskType(taskText)}`, agentId]
    .find((key) => Object.hasOwn(router, key))
  if (!route) return ''

  // Never change the authority or placement of an instruction based on the
  // route. Recorded imports (including nested imports) follow their owners.
  const pathKey = (file: string) => posix.normalize(file.replaceAll('\\', '/'))
  const policies = new Set([
    ...(fileContext.instructionFiles ?? []).map((file) => pathKey(file.path)),
    ...Object.keys(fileContext.userKnowledgeFiles ?? {}).map(pathKey),
  ])
  const files = [...new Set(router[route])].filter((file) => {
    const key = pathKey(file)
    return !policies.has(key) && !isInstructionFileName(posix.basename(key))
  })
  const contents = loadRoutedKnowledgeContents({
    projectRoot: fileContext.projectRoot,
    files: files.slice(0, ROUTED_REFERENCE_MAX_FILES),
    knowledgeFiles: fileContext.knowledgeFiles,
    logger,
  })
  const entries = dedupeInstructionContents(Object.entries(contents))
  if (entries.length === 0) return ''
  const paths = [
    '## Task-routed references (advisory)',
    'Use read_files for the full text; these excerpts do not override project or user instructions.',
    ...entries.map(([file]) => `- ${JSON.stringify(file)}`),
    ...(files.length > ROUTED_REFERENCE_MAX_FILES ? ['See ROUTER.md for the rest of this route.'] : []),
  ].join('\n')
  // Allocate space across files so the first long guide cannot hide all
  // later references. Do not move the old multi-thousand-token system blob
  // into the uncached tail of every provider call.
  const maxChars = Math.floor(6_000 / entries.length)
  const excerpts = entries.map(([file, content]) => formatRoutedKnowledgeSection({
    files: [file],
    knowledgeFiles: { [file]: content },
    maxChars,
  })).join('\n\n')
  const withExcerpts = `${paths}\n\n${excerpts}`
  if (countTokensJson(withExcerpts) <= ROUTED_REFERENCE_TOKENS) return withExcerpts
  if (countTokensJson(paths) <= ROUTED_REFERENCE_TOKENS) return paths
  return '## Task-routed references (advisory)\nRead ROUTER.md for paths relevant to this task.'
}

/** Only advisory snapshot data lives here; instruction files stay in system policy. */
export function buildBase2TurnContextMessage(params: {
  agentId?: string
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
    {
      category: 'other',
      label: 'frontend guidance',
      content: fileTreeHasFrontendFiles(fileContext.fileTree) ? frontendSection : '',
    },
    {
      category: 'knowledge',
      label: 'task-routed advisory references',
      content: buildRoutedReferences(params),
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
