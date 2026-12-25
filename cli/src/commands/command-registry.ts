import { existsSync } from 'node:fs'
import { flushEditorRecovery, requestEditorTransition } from '../editor/editor-lifecycle'
import { closeTaskTerminalHosts } from '../workspace/task-terminal-host'

import { CHATGPT_OAUTH_ENABLED } from '@codebuff/common/constants/chatgpt-oauth'
import { isValidPlanSlug } from '@codebuff/common/util/plan-artifacts'

import { registerPlanTimelineCommand } from './plan-timeline'
import { SLASH_COMMANDS } from '../data/slash-commands'
import { handleUsageCommand } from './usage'
import { handleContextCommand } from './context'
import { createQueuedPromptDrainer } from '../hooks/helpers/exit-queue-drain'
import { handleIndexCommandBlocks } from './index-command'
import { handleVerifyCommandBlocks } from './verify-command'
import { handleHelpCommand } from './help'
import { handleImageCommand, parseImageCommandArgs } from './image'
import { handleInfoCommand } from './info'
import { handlePermissionsCommand } from './permissions'
import { buildUpdateStatus, buildUpdateStatusMessage } from './update-command'
import { handleMemoryCommandBlocks } from './memory-command'
import { handleSnapshotRestoreCommand } from './snapshot-commands'
import { runLocalCommandOperation } from './local-operation'
import { handleInitializationFlowLocally } from './init'
import { buildSafeGitCommand } from './git-command-args'
import {
  ACTIVE_SESSION_FILE_NAME,
  formatArtifactsForPrompt,
  formatPlanSessionListRowText,
  getActivePlanSessionSlug,
  hasAnyArtifact,
  hasPlanArtifactInDir,
  listPlanSessionsAsync,
  planCatalogWarning,
  readPlanArtifactPage,
  PLAN_ARTIFACT_NAMES,
  PLAN_SESSIONS_DIR_PREFIX,
  readPlanArtifacts,
  resolvePlanSessionDir,
  writeActivePlanSessionPointer,
  type PlanSessionSummary,
} from './plan-artifacts'
import {
  buildInterviewPrompt,
  buildLessonsPrompt,
  buildResumePlanPrompt,
  buildUpdatePlanPrompt,
  splitPlanCommandArgs,
} from './prompt-builders'
import { runBashCommand } from './router'
import { useThemeStore } from '../hooks/use-theme'
import { useChatStore } from '../state/chat-store'
import { usePermissionsStore } from '../state/permissions-store'
import { getProjectRoot } from '../project-files'
import {
  exportLocalFeedback,
  saveLocalFeedback,
} from '../utils/feedback-storage'
import {
  getAgentRegistryDiagnostics,
  getLoadedMCPServers,
  getMcpExtensionDiagnostics,
  getProjectAgentTrustStatus,
} from '../utils/local-agent-registry'
import { AGENT_MODES, ATTACHED_MODE_UNAVAILABLE } from '../utils/constants'
import { getSystemMessage, getUserMessage } from '../utils/message-history'
import {
  configureOpenbuffModelFromArgs,
  formatOpenbuffProviderStatus,
  handleOpenbuffProviderCommand,
  parseOpenbuffModelEdit,
  parseOpenbuffSetupArgs,
} from '../utils/openbuff-provider'
import { flushAnalytics } from '../utils/analytics'
import { logger } from '../utils/logger'
import {
  attachSession,
  detachOnExit,
  detachSession,
} from '../utils/attach-session'
import {
  cancelTurnBisection,
  isTurnBisectionRunning,
  listTurnSnapshots,
  runTurnBisection,
} from '../utils/turn-snapshots'
import { getAttachTarget } from '../utils/codebuff-client'
import {
  cancelAllBashCommands,
  hasActiveBashCommands,
} from '../utils/bash-command-controller'
import { withTimeout } from '../utils/terminal-color-detection'
import {
  capturePendingAttachments,
  getPromptAttachmentBlockReason,
  restorePendingAttachments,
} from '../utils/pending-attachments'
import { fuzzyMatch } from '../utils/fuzzy-match'
import {
  getProjectSkillTrustStatus,
  getSkillByName,
  getSkillCount,
} from '../utils/skill-registry'

import type { MultilineInputHandle } from '../components/multiline-input'
import type { InputValue, PendingAttachment } from '../types/store'
import type { QueuedMessage } from '../hooks/use-message-queue'
import type { ChatMessage, ContentBlock } from '../types/chat'
import type {
  PostUserMessageFn,
  PromptAdmissionResult,
  SendMessageFn,
} from '../types/contracts/send-message'
import type { AgentMode } from '../utils/constants'
import {
  buildCliCapabilityMapV1,
  buildDoctorCapabilityRows,
} from '../utils/capability-tiers'

export type RouterParams = {
  abortControllerRef: React.MutableRefObject<AbortController | null>
  agentMode: AgentMode
  inputRef: React.MutableRefObject<MultilineInputHandle | null>
  inputValue: string
  isChainInProgressRef: React.MutableRefObject<boolean>
  isStreaming: boolean
  streamMessageIdRef: React.MutableRefObject<string | null>
  /** Read turn ownership and backlog without waiting for the next render. */
  getPromptTurnState?: () => 'busy' | 'backlog' | 'idle'
  pauseQueue?: () => void
  /** Composer snapshot and ownership before a prompt-producing route clears it. */
  submittedDraft?: InputValue
  isSubmittedDraftCurrent?: () => boolean
  restoreComposerDraft?: (draft: InputValue, attachments: PendingAttachment[]) => void
  parkRejectedPrompt?: RouterParams['addToQueue']
  addToQueue: (
    message: string,
    attachments: PendingAttachment[],
    agentMode: AgentMode,
    compactionPlanSession?: string,
    reviewOnly?: true,
  ) => void
  /** Submit an action without consuming the composer's draft or attachments. */
  preserveInputValue?: boolean
  preservePromptWhitespace?: boolean
  onPromptAccepted?: () => void
  /**
   * Drains up to `count` prompts (all of them when `count` is omitted) from
   * the guarded-submit queue, returning them with their attachments. The
   * exit path drains one at a time so a partial persist failure leaves the
   * remaining prompts queued instead of dropped (reliability finding
   * exit-drain-partial-failure-drops-queue). Optional — the /exit handler
   * degrades to a no-op drain when a caller does not wire it.
   */
  clearQueue?: (count?: number) => QueuedMessage[]
  clearMessages: () => void
  saveToHistory: (message: string) => void
  scrollToLatest: () => void
  sendMessage: SendMessageFn
  setCanProcessQueue: (value: React.SetStateAction<boolean>) => void
  setInputFocused: (focused: boolean) => void
  setInputValue: (
    value: InputValue | ((prev: InputValue) => InputValue),
  ) => void
  setMessages: (
    value: ChatMessage[] | ((prev: ChatMessage[]) => ChatMessage[]),
  ) => void
  stopStreaming: () => void
}

const ATTACHED_PROVIDER_MESSAGE = 'Provider configuration and credentials belong to the attached server. Manage them on the server; this session does not edit local provider configuration.'

export type CommandResult =
  | {
      openFeedbackMode?: boolean
      openPublishMode?: boolean
      openChatHistory?: boolean
      openPromptHistorySearch?: boolean
      openReviewScreen?: boolean
      openModelRoutePicker?: boolean
      openProviderPicker?: boolean
      openWorkspaceJobs?: boolean
      openExtensions?: boolean
      openWorkspace?: boolean
      openRepositoryBrowser?: 'files' | 'changes'
      openCapturedChanges?: boolean
      providerSetup?: ReturnType<typeof parseOpenbuffSetupArgs>
      providerEdit?: ReturnType<typeof parseOpenbuffModelEdit>
      openPlanSessionPicker?: string
      preSelectAgents?: string[]
    }
  | PromptAdmissionResult
  | void

export type CommandHandler = (
  params: RouterParams,
  args: string,
) => Promise<CommandResult> | CommandResult

export type CommandDefinition = {
  name: string
  aliases: string[]
  handler: CommandHandler
  /** Whether this command accepts arguments. Set automatically by the factory functions. */
  acceptsArgs: boolean
  /** Whether this invocation can admit an agent prompt. */
  producesPrompt: (args: string) => boolean
}

/**
 * Handler type for commands that don't accept arguments.
 */
type CommandHandlerNoArgs = (
  params: RouterParams,
) => Promise<CommandResult> | CommandResult

/**
 * Handler type for commands that accept arguments.
 */
type CommandHandlerWithArgs = (
  params: RouterParams,
  args: string,
) => Promise<CommandResult> | CommandResult

/**
 * Configuration for defining a command that does NOT accept arguments.
 */
type CommandConfig = {
  name: string
  aliases?: string[]
  producesPrompt?: boolean
  handler: CommandHandlerNoArgs
}

/**
 * Configuration for defining a command that accepts arguments.
 */
type CommandWithArgsConfig = {
  name: string
  aliases?: string[]
  producesPrompt?: boolean | ((args: string) => boolean)
  handler: CommandHandlerWithArgs
}

/**
 * Factory for commands that do NOT accept arguments.
 * Any args passed are gracefully ignored.
 */
export function defineCommand(config: CommandConfig): CommandDefinition {
  return {
    name: config.name,
    aliases: config.aliases ?? [],
    acceptsArgs: false,
    producesPrompt: () => config.producesPrompt === true,
    handler: (params, args) => {
      if (args.trim())
        appendLocalMessage(
          params,
          `/${config.name} does not accept arguments; executing /${config.name} without ${JSON.stringify(args.trim())}. Use /help for supported forms.`,
        )
      if (['exit', 'attach', 'detach'].includes(config.name)) {
        let result: ReturnType<CommandHandlerNoArgs> = undefined
        if (!requestEditorTransition(`/${config.name}`, () => { result = config.handler(params); return result }))
          return { status: 'not-started', reason: 'editor-disposition-pending' }
        return result
      }
      return config.handler(params)
    },
  }
}

/**
 * Factory for commands that accept arguments.
 * The handler receives both params and args.
 */
export function defineCommandWithArgs(
  config: CommandWithArgsConfig,
): CommandDefinition {
  return {
    name: config.name,
    aliases: config.aliases ?? [],
    acceptsArgs: true,
    producesPrompt: (args) =>
      typeof config.producesPrompt === 'function'
        ? config.producesPrompt(args)
        : config.producesPrompt === true,
    handler: config.name === 'new' ? (params, args) => {
      let result: ReturnType<CommandHandlerWithArgs> = undefined
      if (!requestEditorTransition('/new', () => { result = config.handler(params, args); return result }))
        return { status: 'not-started', reason: 'editor-disposition-pending' }
      return result
    } : config.handler,
  }
}

const clearInput = (params: RouterParams) => {
  if (params.preserveInputValue) return
  params.setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
}

// Bounded analytics flush followed by a deterministic process.exit, mirroring
// the Ctrl-C exit path in use-exit-handler. The /exit command exits directly
// instead of raising SIGINT: signalling our own PID depends on whatever SIGINT
// handler happens to be installed to actually terminate the process, which can
// leave async resources (in-flight tool subprocesses, open file handles,
// timers) half torn down when that handler defers or swallows the signal.
const EXIT_FLUSH_TIMEOUT_MS = 1000
const exitWithAnalyticsFlush = (
  signal?: AbortSignal,
  beforeExit?: Promise<unknown>,
): void => {
  // The flush window is bounded by withTimeout (reliability finding
  // exit-flush-not-tied-to-timeout): the /exit handler aborts the stream
  // controller before calling this, and withTimeout only honors aborts that
  // fire while the window is open — so this pre-aborted signal never
  // collapses the documented EXIT_FLUSH_TIMEOUT_MS flush bound (reliability
  // finding exit-flush-window-collapsed-by-pre-aborted-signal).
  const flush = withTimeout(
    flushAnalytics(),
    EXIT_FLUSH_TIMEOUT_MS,
    undefined,
    signal,
  )
  // The optional beforeExit step (the attach-mode detach) runs alongside the
  // flush and is awaited bounded inside the chain, so process.exit can never
  // race the async detach; a detach rejection or timeout never blocks or
  // delays the exit beyond the same EXIT_FLUSH_TIMEOUT_MS bound.
  const boundedBeforeExit = beforeExit
    ? withTimeout(beforeExit, EXIT_FLUSH_TIMEOUT_MS, undefined).catch(
        () => undefined,
      )
    : undefined
  const exitChain = Promise.resolve(boundedBeforeExit
    ? Promise.all([flush, boundedBeforeExit])
    : flush).catch(() => undefined)
  void flushEditorRecovery().then(async () => { await Promise.all([exitChain, closeTaskTerminalHosts()]) }).then(() => {
    process.exit(0)
  }).catch(() => undefined)
}

function getPromptTurnState(params: RouterParams): 'busy' | 'backlog' | 'idle' {
  return (
    params.getPromptTurnState?.() ??
    (params.isStreaming ||
    params.streamMessageIdRef.current ||
    params.isChainInProgressRef.current
      ? 'busy'
      : 'idle')
  )
}

export const sendPromptCommand = async (
  params: RouterParams,
  prompt: string,
  mode: AgentMode = params.agentMode,
  { postUserMessage, compactionPlanSession, reviewOnly }: {
    postUserMessage?: PostUserMessageFn
    compactionPlanSession?: string
    reviewOnly?: true
  } = {},
): Promise<PromptAdmissionResult> => {
  // This defensive gate mirrors the router's pre-handler preflight. It also
  // covers picker/action and future direct callers that do not traverse the
  // textual slash router.
  if (isTurnBisectionRunning()) {
    return { status: 'not-started', reason: 'bisection-active' }
  }

  const preserveAttachments = params.preserveInputValue || reviewOnly
  const composerAttachments = preserveAttachments
    ? []
    : useChatStore.getState().pendingAttachments
  const attachmentBlock = getPromptAttachmentBlockReason(composerAttachments)
  if (attachmentBlock) {
    return { status: 'not-started', reason: attachmentBlock }
  }

  // Capture only after every non-destructive preflight passes. Rejected direct
  // submissions restore this exact set; accepted queue/run admission consumes
  // it once. preserveInputValue actions intentionally leave the draft context
  // untouched and send no composer attachments.
  const capturedAttachments = preserveAttachments
    ? []
    : capturePendingAttachments()
  const composerAfterCapture = useChatStore.getState().pendingAttachments
  const queueArgs: [string?, true?] = reviewOnly
    ? [undefined, true]
    : compactionPlanSession === undefined ? [] : [compactionPlanSession]
  const restoreRejectedInput = (
    refusal: Exclude<PromptAdmissionResult, { status: 'accepted' }>,
    allowPark: boolean,
  ) => {
    // A replaced conversation must not recover a delayed submission.
    if (params.preserveInputValue || refusal.reason === 'superseded-owner') return
    const draft = params.submittedDraft ?? {
      text: params.inputValue,
      cursorPosition: params.inputValue.length,
      lastEditDueToNav: false,
    }
    if (
      params.isSubmittedDraftCurrent?.() !== false &&
      composerAfterCapture.length === 0 &&
      useChatStore.getState().pendingAttachments === composerAfterCapture
    ) {
      if (params.restoreComposerDraft) {
        params.restoreComposerDraft(draft, capturedAttachments)
      } else {
        params.setInputValue(draft)
        restorePendingAttachments(capturedAttachments)
      }
    } else if (
      allowPark &&
      !postUserMessage &&
      (refusal.status === 'not-started' || refusal.retryable) &&
      (prompt.trim() || capturedAttachments.length)
    ) {
      // Queue the complete payload, but do not accept/auto-retry it or replay
      // a command that also requires local transcript effects.
      try {
        params.parkRejectedPrompt?.(prompt, capturedAttachments, mode, ...queueArgs)
      } catch (error) {
        logger.warn({ error }, '[prompt-admission] failed to park rejected prompt')
        params.setMessages((previous) => [
          ...previous,
          getSystemMessage(
            `Rejected prompt could not be parked in the review queue (${error instanceof Error ? error.message : String(error)}).`,
          ),
        ])
        return false
      }
    }
    return true
  }

  // A live turn or an open backlog gets priority; a parked backlog is not
  // permission to retry refused work. Queue insertion is distinct from start.
  if (getPromptTurnState(params) !== 'idle') {
    try {
      params.addToQueue(prompt, capturedAttachments, mode, ...queueArgs)
    } catch (error) {
      const refusal = {
        status: 'rejected',
        reason: error instanceof Error ? error.message : String(error),
        retryable: true,
      } as const
      restoreRejectedInput(refusal, false)
      return refusal
    }
    try {
      params.onPromptAccepted?.()
    } catch (error) {
      // Queue insertion already decided admission. Compatibility observers
      // cannot revoke it or cause a retry/duplicate when they throw.
      logger.warn(
        { error },
        '[prompt-admission] queued acceptance callback failed',
      )
    }
    params.setInputFocused(true)
    params.inputRef.current?.focus()
    return { status: 'accepted', disposition: 'queued' }
  }

  let result: PromptAdmissionResult
  try {
    result = await params.sendMessage({
      content: prompt,
      agentMode: mode,
      ...(postUserMessage ? { postUserMessage } : {}),
      ...(compactionPlanSession !== undefined && { compactionPlanSession }),
      ...(reviewOnly && { reviewOnly }),
      attachments: capturedAttachments,
      ...(params.onPromptAccepted
        ? { onAccepted: params.onPromptAccepted }
        : {}),
    })
  } catch (error) {
    result = {
      status: 'rejected',
      reason: error instanceof Error ? error.message : String(error),
      retryable: true,
    }
  }
  if (result.status !== 'accepted' && !restoreRejectedInput(result, true)) {
    result = {
      status: 'rejected',
      reason: 'review-queue-refused',
      retryable: false,
    }
  }
  setTimeout(() => params.scrollToLatest(), 0)
  return result
}

const appendLocalMessage = (params: RouterParams, body: string) => {
  params.setMessages((prev) => [
    ...prev,
    getUserMessage(params.inputValue.trim()),
    getSystemMessage(body),
  ])
}

export type FeedbackCommandStorage = {
  save: typeof saveLocalFeedback
  export: typeof exportLocalFeedback
}

function appendFeedbackStatus(params: RouterParams, body: string): void {
  params.setMessages((previous) => [...previous, getSystemMessage(body)])
}

export async function handleFeedbackCommand(
  params: RouterParams,
  args: string,
  storage: FeedbackCommandStorage = {
    save: saveLocalFeedback,
    export: exportLocalFeedback,
  },
): Promise<void> {
  const trimmedArgs = args.trim()
  if (/^export(?:\s|$)/i.test(trimmedArgs)) {
    const destination = trimmedArgs.replace(/^export\s*/i, '').trim()
    if (!destination) {
      clearInput(params)
      appendFeedbackStatus(
        params,
        'Usage: /feedback export <new-path>. Existing files are never overwritten.',
      )
      return
    }
    try {
      const outputPath = await storage.export(destination, {
        cwd: getProjectRoot() ?? process.cwd(),
      })
      clearInput(params)
      appendFeedbackStatus(params, `Local feedback exported to ${outputPath}.`)
    } catch (error) {
      appendFeedbackStatus(
        params,
        `Could not export local feedback: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return
  }

  if (!trimmedArgs) {
    clearInput(params)
    appendFeedbackStatus(
      params,
      'Usage: /feedback <text> to save feedback locally, or /feedback export <new-path> to export it. Nothing is sent to a provider.',
    )
    return
  }

  try {
    const { filePath } = await storage.save({
      category: 'other',
      text: trimmedArgs,
    })
    clearInput(params)
    appendFeedbackStatus(
      params,
      `Feedback saved locally to ${filePath}. Export with /feedback export <new-path>; nothing was sent remotely.`,
    )
  } catch (error) {
    appendFeedbackStatus(
      params,
      `Could not save feedback locally: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

const appendLocalBlocks = (
  params: RouterParams,
  blocksLike: ContentBlock[],
  userInput?: string,
  legacyContent?: string,
) => {
  const input = userInput ?? params.inputValue.trim()
  params.setMessages((prev) => [
    ...prev,
    getUserMessage(input),
    legacyContent !== undefined
      ? getSystemMessage(blocksLike, legacyContent)
      : getSystemMessage(blocksLike),
  ])
}

const showMissingArtifactsMessage = (
  params: RouterParams,
  command: string,
  sessionDir: string,
) => {
  appendLocalMessage(
    params,
    `/${command}: no plan artifacts found under ${sessionDir}. Expected one of: ${PLAN_ARTIFACT_NAMES.join(', ')}.`,
  )
}

/**
 * Agent state directory holding the active-session pointer file. The plan
 * session prefix the `/plan-use` containment check uses is imported from
 * plan-artifacts.ts (PLAN_SESSIONS_DIR_PREFIX) so the resolver and this check
 * cannot drift.
 */
const AGENTS_DIR = '.agents'

/** The active-session pointer path, as shown to the user. */
const ACTIVE_SESSION_POINTER_PATH = `${AGENTS_DIR}/${ACTIVE_SESSION_FILE_NAME}`

const openPlanSessionPicker = (
  params: RouterParams,
  command: string,
): CommandResult => {
  clearInput(params)
  return { openPlanSessionPicker: command }
}

export const formatPlanStatusReport = (
  sessionDir: string,
  artifacts: ReturnType<typeof readPlanArtifacts>,
): string => {
  if (!artifacts) {
    return `/plan-status: session directory ${sessionDir} not found.`
  }
  const lines: string[] = [`Plan status for ${artifacts.sessionDir}:`]
  const present = PLAN_ARTIFACT_NAMES.filter(
    (name) => artifacts.presentPaths[name],
  )
  if (present.length === 0) {
    lines.push('  (no plan artifacts found)')
  } else {
    lines.push('Artifacts found:')
    for (const name of present) {
      lines.push(
        `  - ${artifacts.presentPaths[name]} · inspect: /plan-artifact ${artifacts.sessionDir} ${name}`,
      )
    }
  }
  if (artifacts.missing.length > 0) {
    lines.push(`Missing: ${artifacts.missing.join(', ')}`)
  }
  const status = artifacts.files['STATUS.md']
  if (status) {
    lines.push('', 'STATUS.md:', status.trimEnd())
  }
  return lines.join('\n')
}

/** The active row's slug plus the stale-pointer note for one `/plans` scan. */
export type PlanListActiveState = {
  activeSlug: string | null
  staleNote: string | null
}

/**
 * The active slug from the already-scanned rows, plus a note when the pointer
 * names a session `/plans` does not list. The pointer stores bare slugs and is
 * read only when no scanned row claims to be active.
 */
export const planListActiveState = (
  sessions: PlanSessionSummary[],
): PlanListActiveState => {
  const activeSlug = sessions.find((session) => session.isActive)?.slug ?? null
  const pointerSlug = activeSlug ? null : getActivePlanSessionSlug()
  return {
    activeSlug,
    staleNote: pointerSlug
      ? `Stale active session: ${pointerSlug} (no listed plan session matches ${ACTIVE_SESSION_POINTER_PATH}). Use /plan-use <slug> to point at an existing session.`
      : null,
  }
}

/**
 * Text fallback for the `/plans` block, formatted from the already-scanned rows
 * and the active state the handler derived once. `/plans` also carries
 * `staleNote` as its own block when rows exist, because the rendered box shows
 * the rows instead of this text then.
 */
export const formatPlanListReport = (
  sessions: PlanSessionSummary[],
  active: PlanListActiveState,
): string => {
  const { activeSlug, staleNote } = active

  if (sessions.length === 0) {
    const emptyLines = [
      'No plan sessions found under .agents/sessions/.',
      'Use /mode:plan to start one.',
      ...(planCatalogWarning(sessions)
        ? ['', planCatalogWarning(sessions)!]
        : []),
    ]
    if (staleNote) {
      emptyLines.push('', staleNote)
    }
    return emptyLines.join('\n')
  }

  const lines: string[] = [`Plan sessions (${sessions.length}):`]
  const partialNotice = planCatalogWarning(sessions)
  if (partialNotice) lines.push(partialNotice)
  for (const session of sessions) {
    lines.push(formatPlanSessionListRowText(session))
  }
  if (activeSlug) {
    lines.push('', `Active session: ${activeSlug}`)
  } else if (staleNote) {
    lines.push('', staleNote)
  }
  return lines.join('\n')
}

/**
 * Point `.agents/ACTIVE_SESSION` at `input` — a bare slug or the
 * `.agents/sessions/<slug>` path form — and return the message to show. The
 * pointer stores bare slugs, so the resolved directory must be exactly
 * `.agents/sessions/<slug>`.
 */
const setPlanUse = (input: string): string => {
  const resolved = resolvePlanSessionDir(input)
  if (!resolved.ok) {
    return `/plan-use: ${resolved.error}`
  }
  // resolvePlanSessionDir only guarantees the path stays inside the project
  // root, so `src/foo` (or `.agents/sessions/../src/foo`) would otherwise be
  // validated at src/foo while the pointer named `foo` — pointing at
  // .agents/sessions/foo, the exact stale pointer the checks below prevent.
  const slug = resolved.sessionDir.startsWith(PLAN_SESSIONS_DIR_PREFIX)
    ? resolved.sessionDir.slice(PLAN_SESSIONS_DIR_PREFIX.length)
    : null
  if (slug === null || slug.includes('/')) {
    return `/plan-use: ${resolved.sessionDir} is not a plan session directory. Use a bare slug or ${PLAN_SESSIONS_DIR_PREFIX}<slug>.`
  }
  if (!isValidPlanSlug(slug)) {
    return `/plan-use: invalid slug "${slug}". Slugs may contain letters, digits, dots, underscores, and dashes.`
  }
  // Reject slugs whose session directory does not exist on disk; otherwise the
  // active-session pointer becomes stale and the next agent run silently "uses"
  // a session that does not exist.
  if (!existsSync(resolved.absSessionDir)) {
    return `/plan-use: no plan session found at ${resolved.sessionDir}. Use /plans to list existing sessions, or /mode:plan to start one.`
  }
  // An existing but artifact-less directory is not listed by /plans, so pointing
  // at it would leave a pointer naming a session the user cannot see.
  if (!hasPlanArtifactInDir(resolved.absSessionDir)) {
    return `/plan-use: no plan artifacts found under ${resolved.sessionDir}. Expected one of: ${PLAN_ARTIFACT_NAMES.join(', ')}. Use /plans to list existing sessions, or /mode:plan to start one.`
  }
  const written = writeActivePlanSessionPointer(slug)
  if (!written) {
    return '/plan-use: failed to write .agents/ACTIVE_SESSION (project root not set?).'
  }
  return `Active session set to ${slug} (${resolved.sessionDir}).`
}

const COMMAND_HANDLER_BINDINGS: CommandDefinition[] = [
  defineCommandWithArgs({
    name: 'permissions',
    handler: (params, args) => {
      if (args.trim())
        appendLocalMessage(params, handlePermissionsCommand(args))
      else usePermissionsStore.getState().open()
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'help',
    handler: async (params) => {
      const { postUserMessage } = await handleHelpCommand()
      params.setMessages((prev) => postUserMessage(prev))
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommandWithArgs({
    name: 'feedback',
    handler: (params, args) => handleFeedbackCommand(params, args),
  }),
  defineCommandWithArgs({
    name: 'bash',
    handler: (params, args) => {
      const trimmedArgs = args.trim()

      // If user provided a command directly, execute it immediately
      if (trimmedArgs) {
        const commandWithBang = '!' + trimmedArgs
        params.saveToHistory(commandWithBang)
        clearInput(params)
        void runBashCommand(trimmedArgs)
        return
      }

      // Otherwise enter bash mode
      useChatStore.getState().setInputMode('bash')
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommandWithArgs({
    name: 'diff',
    handler: (params, args) => {
      const trimmedArgs = args.trim()
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      try {
        void runBashCommand(buildSafeGitCommand('diff', trimmedArgs))
      } catch (error) {
        appendLocalMessage(
          params,
          `/diff: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    },
  }),
  defineCommand({
    name: 'files',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openRepositoryBrowser: 'files' }
    },
  }),
  defineCommand({
    name: 'captured-changes',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openCapturedChanges: true }
    },
  }),
  defineCommandWithArgs({
    name: 'git-status',
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      try { void runBashCommand(buildSafeGitCommand('status', args.trim(), ['--short'])) }
      catch (error) { appendLocalMessage(params, `/git-status: ${error instanceof Error ? error.message : String(error)}`) }
    },
  }),
  defineCommandWithArgs({
    name: 'changes',
    handler: (params, args) => {
      const trimmedArgs = args.trim()
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      if (!trimmedArgs) return { openRepositoryBrowser: 'changes' }
      try {
        void runBashCommand(
          buildSafeGitCommand('status', trimmedArgs, ['--short']),
        )
      } catch (error) {
        appendLocalMessage(
          params,
          `/changes: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return
    },
  }),
  defineCommand({
    name: 'exit',
    handler: (params) => {
      // Flush state before exiting: snapshot the conversation so an in-flight
      // turn's blocks persist for /undo, drain the guarded-submit queue so
      // prompts queued while a stream was active are persisted to the session
      // history instead of being dropped by the restart, cancel in-flight
      // resources (stream abort controller, bash subprocesses), stop any
      // active stream, and only then exit.
      createQueuedPromptDrainer({
        pushMessageSnapshot: () => useChatStore.getState().pushMessageSnapshot(),
        clearQueue: (count) => params.clearQueue?.(count) ?? [],
        saveToHistory: params.saveToHistory,
      })()
      // Attach mode: detach instead of aborting so the remote run KEEPS
      // RUNNING after the CLI exits. The detach is kicked off here and
      // awaited bounded inside the exit chain (never fire-and-forget:
      // process.exit must not race it).
      const attachTarget = getAttachTarget()
      const beforeExit = attachTarget ? detachOnExit() : undefined
      if (!attachTarget) {
        // Non-attach mode keeps the existing abort behavior.
        params.abortControllerRef.current?.abort()
      }
      cancelAllBashCommands()
      params.stopStreaming()
      exitWithAnalyticsFlush(
        params.abortControllerRef.current?.signal,
        beforeExit,
      )
    },
  }),
  defineCommand({
    name: 'detach',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      // Between-turns only: an in-flight run must never be aborted by /detach.
      // RouterParams has no single in-flight flag, so gate on the same
      // busy-check the guarded-submit path (sendPromptCommand) uses.
      if (
        params.isStreaming ||
        params.streamMessageIdRef.current ||
        params.isChainInProgressRef.current
      ) {
        appendLocalMessage(
          params,
          '/detach: a turn is in progress - wait for it to finish, then run /detach again.',
        )
        return
      }
      // Fire-and-forget and fail-closed: detachSession never rejects (every
      // failure is a structured outcome), so nothing here can throw out of the
      // handler and crash the TUI.
      void detachSession().then((outcome) => {
        switch (outcome.status) {
          case 'detached':
            appendLocalMessage(
              params,
              `/detach: detached session ${outcome.sessionId}. It keeps running; run /attach to reattach (the next message resumes the detached session).`,
            )
            break
          case 'no-session':
            appendLocalMessage(
              params,
              '/detach: no live session to detach from.',
            )
            break
          case 'unavailable':
            appendLocalMessage(
              params,
              '/detach: detach is unavailable - only sessions started in attach mode (--attach) can be detached.',
            )
            break
          case 'error':
            appendLocalMessage(params, `/detach: ${outcome.message}`)
            break
        }
      })
    },
  }),
  defineCommand({
    name: 'attach',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      // Fire-and-forget and fail-closed, like /detach: attachSession never
      // rejects. The NEXT run() auto-resumes the detached session, so /attach
      // only re-establishes the connection/session binding.
      void attachSession().then((outcome) => {
        switch (outcome.status) {
          case 'attached':
            appendLocalMessage(
              params,
              `/attach: reattached to session ${outcome.sessionId}.`,
            )
            break
          case 'no-session-id':
            appendLocalMessage(
              params,
              '/attach: no detached session to attach to - run /detach first.',
            )
            break
          case 'unavailable':
            appendLocalMessage(
              params,
              '/attach: attach is unavailable - only sessions started in attach mode (--attach) can be reattached.',
            )
            break
          case 'error':
            appendLocalMessage(params, `/attach: ${outcome.message}`)
            break
        }
      })
    },
  }),
  defineCommandWithArgs({
    name: 'undo-turn',
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return handleSnapshotRestoreCommand(params, args, true)
    },
  }),
  defineCommandWithArgs({
    name: 'restore',
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return handleSnapshotRestoreCommand(params, args)
    },
  }),
  defineCommandWithArgs({
    name: 'bisect-turn',
    handler: (params, args) => {
      const target = args.trim()
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      // `stop` and `list` MUST stay reachable while a bisection is running:
      // `stop` is the only escape hatch from a run that can hold the tracked
      // tree for many 10-minute-bounded probes, and `list` is read-only.
      // Both therefore precede the busy-check by contract.
      if (target === 'stop') {
        cancelTurnBisection()
        appendLocalMessage(
          params,
          '/bisect-turn: cancellation requested - the running bisection stops after its current probe and restores the newest snapshot.',
        )
        return
      }
      if (target === 'list') {
        void listTurnSnapshots().then((snapshots) => {
          if (snapshots.length === 0) {
            appendLocalMessage(
              params,
              '/bisect-turn: no turn snapshots yet - snapshots are taken after each successful turn.',
            )
            return
          }
          const lines = snapshots.map(
            (entry, i) =>
              `${i + 1}. ${entry.sha.slice(0, 12)} ${entry.label || '(unlabeled)'}`,
          )
          appendLocalMessage(
            params,
            `/bisect-turn: ${snapshots.length} captured snapshots, newest first (reader retains every listed target; archive walk limited to 100):\n${lines.join('\n')}\nInspect any target: /restore <index or SHA>`,
          )
        })
        return
      }
      // The bisection RUN is the only mutating path: same busy-check as
      // /undo-turn and /restore, plus isTurnBisectionRunning so a second
      // bisection can never interleave checkout rewrites.
      if (getPromptTurnState(params) === 'busy') {
        appendLocalMessage(
          params,
          '/bisect-turn: a turn is in progress - wait for it to finish, then run /bisect-turn again.',
        )
        return
      }
      if (isTurnBisectionRunning()) {
        appendLocalMessage(
          params,
          '/bisect-turn: a bisection is already in flight - run /bisect-turn stop to cancel it before starting another.',
        )
        return
      }
      // Anything else is the test command (empty => the default suite).
      // `--keep-best` (anywhere in the args) opts into leaving the tracked
      // tree at the last passing snapshot after a 'found' outcome, instead
      // of restoring the newest. The flag is stripped before the remainder
      // becomes the test command.
      const keepBestState = target.includes('--keep-best')
      const command =
        target.replace(/(^|\s)--keep-best(\s|$)/g, ' ').trim() || 'bun test'
      void (async () => {
        const snapshots = await listTurnSnapshots()
        // Snapshot discovery awaits Git; a prompt can claim the chain during
        // that gap. Recheck the shared live owner immediately at the mutation
        // boundary, then let runTurnBisection claim its lock synchronously.
        if (
          // Some callers capture an older render of `isStreaming`; use the
          // synchronous owners at the actual checkout admission boundary.
          params.getPromptTurnState?.() === 'busy' ||
          params.streamMessageIdRef.current ||
          params.isChainInProgressRef.current ||
          useChatStore.getState().isChainInProgress
        ) {
          return {
            status: 'error',
            message: 'a turn is in progress - wait for it to finish, then run /bisect-turn again.',
          } as const
        }
        if (hasActiveBashCommands()) {
          return {
            status: 'error',
            message: 'a shell command is in progress - wait for it to finish before starting a bisection.',
          } as const
        }
        const running = runTurnBisection({ command, keepBestState })
        appendLocalMessage(
          params,
          `/bisect-turn: bisecting ${snapshots.length} snapshots with '${command}'${keepBestState ? ' (--keep-best: stays at the last passing snapshot on success)' : ''} - the tracked working tree is temporarily rewritten during each probe (HEAD, the real index, and untracked files are untouched) and restored to the newest snapshot afterward.`,
        )
        return running
      })()
        .then((outcome) => {
          switch (outcome.status) {
            case 'found': {
              const failingName = outcome.failingLabel || '(unlabeled snapshot)'
              const bestSha12 = outcome.bestSha?.slice(0, 12)
              const tail =
                outcome.bestSha !== undefined
                  ? keepBestState
                    ? `; the tracked tree is now at the last passing snapshot ${bestSha12}.`
                    : `; the last passing snapshot is ${bestSha12} - run /restore ${bestSha12} to go back to it.`
                  : '.'
              appendLocalMessage(
                params,
                `/bisect-turn: first failing turn is ${failingName} (${outcome.failingSha.slice(0, 12)}) after ${outcome.probesRun} probes${tail}`,
              )
              break
            }
            case 'inconclusive':
              appendLocalMessage(
                params,
                outcome.reason === 'baseline-fails'
                  ? '/bisect-turn: inconclusive - the test suite already fails at the OLDEST snapshot, so bisection cannot localize the breakage.'
                  : '/bisect-turn: inconclusive - the test suite passed at every snapshot, so no failing turn was found.',
              )
              break
            case 'no-snapshots':
              appendLocalMessage(
                params,
                '/bisect-turn: no turn snapshots yet - snapshots are taken after each successful turn.',
              )
              break
            case 'too-few-snapshots':
              appendLocalMessage(
                params,
                `/bisect-turn: only ${outcome.count} snapshot${outcome.count === 1 ? '' : 's'} - at least 3 are needed to bisect.`,
              )
              break
            case 'cancelled':
              appendLocalMessage(
                params,
                '/bisect-turn: cancelled - the newest snapshot was restored.',
              )
              break
            case 'unavailable':
              appendLocalMessage(
                params,
                '/bisect-turn: turn snapshots are unavailable - this project is not a git repository with commits.',
              )
              break
            case 'error':
              appendLocalMessage(params, `/bisect-turn: ${outcome.message}`)
              break
          }
        })
        .catch(() => {
          appendLocalMessage(
            params,
            '/bisect-turn: bisection failed unexpectedly.',
          )
        })
    },
  }),
  defineCommandWithArgs({
    name: 'new',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      const trimmedArgs = args.trim()
      const turnState = getPromptTurnState(params)
      if (trimmedArgs && turnState === 'busy') {
        const reason =
          'Wait for the current turn to settle before starting a new chat with a prompt.'
        params.setMessages((prev) => [...prev, getSystemMessage(reason)])
        return { status: 'not-started', reason }
      }

      // Bare /new can reset an active turn, but must not admit older queued
      // work into the new conversation as that turn settles.
      if (turnState !== 'idle') params.pauseQueue?.()
      useChatStore.getState().pushMessageSnapshot()
      params.setMessages(() => [])
      params.clearMessages()
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      params.stopStreaming()

      if (trimmedArgs) {
        if (!params.pauseQueue) params.setCanProcessQueue(true)
        return sendPromptCommand(params, trimmedArgs)
      }
      if (!params.pauseQueue) params.setCanProcessQueue(false)
      return undefined
    },
  }),
  defineCommand({
    name: 'undo',
    handler: (params) => {
      const hadSnapshot =
        useChatStore.getState().pastMessageSnapshots.length > 0
      useChatStore.getState().undoMessages()
      const message = hadSnapshot
        ? 'Reverted conversation/message history. Files were not changed.'
        : 'Nothing to undo in conversation/message history. Files were not changed.'
      params.setMessages((prev) => [...prev, getSystemMessage(message)])
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'redo',
    handler: (params) => {
      const hadSnapshot =
        useChatStore.getState().futureMessageSnapshots.length > 0
      useChatStore.getState().redoMessages()
      const message = hadSnapshot
        ? 'Re-applied conversation/message history. Files were not changed.'
        : 'Nothing to redo in conversation/message history. Files were not changed.'
      params.setMessages((prev) => [...prev, getSystemMessage(message)])
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'init',
    producesPrompt: true,
    handler: async (params) => {
      const { postUserMessage } = handleInitializationFlowLocally()
      const trimmed = params.inputValue.trim()

      params.saveToHistory(trimmed)
      clearInput(params)

      return sendPromptCommand(params, trimmed, params.agentMode, { postUserMessage })
    },
  }),
  defineCommandWithArgs({
    name: 'setup',
    handler: (params, args) => {
      params.saveToHistory('/setup')
      clearInput(params)
      if (getAttachTarget()) {
        params.setMessages((prev) => [...prev, getSystemMessage(ATTACHED_PROVIDER_MESSAGE)])
        return
      }
      if (!args.trim()) return { openProviderPicker: true }
      try { return { providerSetup: parseOpenbuffSetupArgs(args) } }
      catch (error) {
        params.setMessages((prev) => [...prev, getSystemMessage(error instanceof Error ? error.message : 'Invalid setup command.')])
        return
      }
    },
  }),
  defineCommandWithArgs({
    name: 'models',
    handler: (params, args) => {
      const trimmed = args.trim()
      params.saveToHistory('/models')
      clearInput(params)
      if (getAttachTarget()) {
        params.setMessages((prev) => [...prev, getSystemMessage(ATTACHED_PROVIDER_MESSAGE)])
        return
      }
      if (!trimmed || /^(configure|wizard)$/.test(trimmed)) return { openModelRoutePicker: true }
      let message: string
      try {
        if (/^set(?:\s|$)/.test(trimmed)) return { providerEdit: parseOpenbuffModelEdit(trimmed) }
        message = configureOpenbuffModelFromArgs(trimmed)
      } catch (error) {
        message = error instanceof Error ? error.message : 'Invalid models command.'
      }
      params.setMessages((prev) => [...prev, getSystemMessage(message)])
      return
    },
  }),
  defineCommandWithArgs({
    name: 'provider',
    handler: async (params, args) => {
      const trimmed = args.trim()
      // Never record setup arguments: a user might have pasted a key by mistake.
      params.saveToHistory('/provider')
      clearInput(params)
      if (getAttachTarget()) {
        params.setMessages((prev) => [...prev, getSystemMessage(ATTACHED_PROVIDER_MESSAGE)])
        return
      }
      if (!trimmed || /^(add|wizard)$/.test(trimmed)) return { openProviderPicker: true }
      try {
        const result = await handleOpenbuffProviderCommand(trimmed)
        if (result.setup) return { providerSetup: result.setup }
        if (result.edit) return { providerEdit: result.edit }
        if (result.connectCodex) useChatStore.getState().setInputMode('connect:chatgpt')
        params.setMessages((prev) => [...prev, getSystemMessage(result.message)])
      } catch (error) {
        params.setMessages((prev) => [...prev, getSystemMessage(error instanceof Error ? error.message : 'Invalid provider command.')])
      }
      return
    },
  }),
  defineCommand({
    name: 'info',
    handler: (params) => {
      try {
        const { postUserMessage } = handleInfoCommand()
        params.setMessages((prev) => postUserMessage(prev))
      } catch (error) {
        params.setMessages((prev) => [
          ...prev,
          getSystemMessage(
            `Failed to gather info: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ])
      }
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'context',
    handler: (params) => {
      try {
        const { postUserMessage } = handleContextCommand()
        params.setMessages((prev) => postUserMessage(prev))
      } catch (error) {
        params.setMessages((prev) => [
          ...prev,
          getSystemMessage(
            `Failed to gather context budget: ${error instanceof Error ? error.message : String(error)}`,
          ),
        ])
      }
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'usage',
    handler: (params) => {
      const { postUserMessage } = handleUsageCommand()
      params.setMessages((previous) => postUserMessage(previous))
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'workspace',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openWorkspace: true }
    },
  }),
  defineCommand({
    name: 'jobs',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openWorkspaceJobs: true }
    },
  }),
  defineCommand({
    name: 'extensions',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openExtensions: true }
    },
  }),
  defineCommandWithArgs({
    // N08: `/compact [focus]` reaches the runtime's manual compaction handler
    // (run-agent-step parseCompactCommand) with the focus text intact. While
    // a turn is running, sendPromptCommand queues it like any other prompt.
    name: 'compact',
    producesPrompt: true,
    handler: (params, args) => {
      const focus = args.trim()
      const prompt = focus ? `/compact ${focus}` : '/compact'
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return sendPromptCommand(params, prompt)
    },
  }),
  defineCommand({
    name: 'update',
    handler: (params) => {
      const status = buildUpdateStatus()
      const block: ContentBlock = {
        type: 'update',
        updateStatus: status.status,
        current: status.current,
        pending: status.pending,
        lines: status.lines,
      }
      appendLocalBlocks(params, [block], undefined, buildUpdateStatusMessage())
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'doctor',
    handler: (params) => {
      const diagnostics = getAgentRegistryDiagnostics()
      let providerStatus: string
      try {
        providerStatus = getAttachTarget() ? ATTACHED_PROVIDER_MESSAGE : formatOpenbuffProviderStatus()
      } catch (error) {
        providerStatus = `Provider configuration error: ${
          error instanceof Error ? error.message : String(error)
        }`
      }
      const block: ContentBlock = {
        type: 'doctor',
        projectRoot: getProjectRoot(),
        agentsTrusted: getProjectAgentTrustStatus(),
        skillsTrusted: getProjectSkillTrustStatus(),
        skillCount: getSkillCount(),
        mcpCount: Object.keys(getLoadedMCPServers()).length,
        mcpGrantNeeded: getMcpExtensionDiagnostics().filter((d) => d.code === 'grant_needed').length,
        diagnostics: diagnostics.slice(0, 1000).map((diagnostic) => ({
          filePath: diagnostic.filePath,
          agentId: diagnostic.agentId,
          message: diagnostic.message,
        })),
        providerStatus:
          providerStatus +
          `\nDiagnostics: ${diagnostics.length} total; ${Math.min(diagnostics.length, 1000)} captured${diagnostics.length > 1000 ? `; ${diagnostics.length - 1000} omitted by the command capture limit` : ''}. Inspect captured output for all retained entries.`,
        capabilities: buildDoctorCapabilityRows(buildCliCapabilityMapV1()),
      }
      appendLocalBlocks(params, [block])
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  defineCommandWithArgs({
    name: 'index',
    handler: (params, args) =>
      runLocalCommandOperation(
        params,
        params.inputValue.trim() || '/index',
        'Index',
        () => handleIndexCommandBlocks(args),
      ),
  }),
  defineCommandWithArgs({
    name: 'memory',
    handler: (params, args) =>
      runLocalCommandOperation(
        params,
        params.inputValue.trim() || '/memory',
        'Memory',
        () => handleMemoryCommandBlocks(args),
      ),
  }),
  defineCommandWithArgs({
    name: 'verify',
    handler: (params, args) =>
      runLocalCommandOperation(
        params,
        params.inputValue.trim() || '/verify',
        'Verify',
        () => handleVerifyCommandBlocks(args),
      ),
  }),
  defineCommandWithArgs({
    name: 'image',
    handler: async (params, args) => {
      const trimmedArgs = args.trim()

      // If user provided a path directly, process it immediately
      if (trimmedArgs) {
        const parsed = parseImageCommandArgs(trimmedArgs)
        params.saveToHistory(params.inputValue.trim())
        clearInput(params)
        // Put the instruction into the draft before awaiting image validation.
        if (parsed.message && !params.preserveInputValue)
          params.setInputValue({
            text: parsed.message,
            cursorPosition: parsed.message.length,
            lastEditDueToNav: false,
          })
        await handleImageCommand(trimmedArgs)
        return
      }

      // Otherwise enter image mode
      useChatStore.getState().setInputMode('image')
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
    },
  }),
  // Mode commands generated from AGENT_MODES
  ...AGENT_MODES.map((mode) =>
    defineCommandWithArgs({
      name: `mode:${mode.toLowerCase()}`,
      producesPrompt: (args) => args.trim().length > 0,
      handler: (params, args) => {
        if (getAttachTarget()) {
          appendLocalMessage(params, ATTACHED_MODE_UNAVAILABLE)
          return undefined
        }
        const trimmedArgs = args.trim()

        useChatStore.getState().setAgentMode(mode)
        params.setMessages((prev) => [
          ...prev,
          getUserMessage(params.inputValue.trim()),
          getSystemMessage(mode === 'PLAN'
            ? 'Selected PLAN. The root must pass read-only admission before a prompt can run.'
            : `Switched to ${mode} mode.`),
        ])
        params.saveToHistory(params.inputValue.trim())
        clearInput(params)

        // If user provided a message, send it in the new mode
        if (trimmedArgs) {
          return sendPromptCommand(params, trimmedArgs, mode)
        }
        return undefined
      },
    }),
  ),
  defineCommandWithArgs({
    name: 'publish',
    handler: (params) => {
      appendLocalMessage(
        params,
        'Remote agent publishing is unavailable in this local/BYOK build. Agent templates remain local under .agents/. Your draft remains available.',
      )
    },
  }),
  defineCommand({
    name: 'general-agent',
    handler: (params) => {
      // Insert @ General Agent into the input field (UI shortcut, not a real command)
      params.setInputValue({
        text: '@General Agent ',
        cursorPosition: '@General Agent '.length,
        lastEditDueToNav: false,
      })
      params.inputRef.current?.focus()
      // Don't save to history - this is just a UI shortcut
    },
  }),
  ...(CHATGPT_OAUTH_ENABLED
    ? [
        defineCommand({
          name: 'connect',
          handler: (params) => {
            useChatStore.getState().setInputMode('connect:chatgpt')
            params.saveToHistory(params.inputValue.trim())
            clearInput(params)
          },
        }),
      ]
    : []),
  defineCommand({
    name: 'history',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openChatHistory: true }
    },
  }),
  defineCommand({
    name: 'prompts',
    handler: (params) => {
      params.saveToHistory(params.inputValue.trim())
      clearInput(params)
      return { openPromptHistorySearch: true }
    },
  }),
  defineCommandWithArgs({
    name: 'interview',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      const trimmedArgs = args.trim()

      params.saveToHistory(params.inputValue.trim())
      clearInput(params)

      // If user provided text directly, send it immediately
      if (trimmedArgs) {
        return sendPromptCommand(params, buildInterviewPrompt(trimmedArgs))
      }

      // Otherwise enter interview mode
      useChatStore.getState().setInputMode('interview')
      return undefined
    },
  }),
  defineCommandWithArgs({
    name: 'resume-plan',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      if (getAttachTarget()) {
        appendLocalMessage(params, `/resume-plan: ${ATTACHED_MODE_UNAVAILABLE}`)
        return undefined
      }
      params.saveToHistory(params.inputValue.trim())
      const parsed = splitPlanCommandArgs(args)
      if (!parsed) {
        return openPlanSessionPicker(params, 'resume-plan')
      }
      const resolved = resolvePlanSessionDir(parsed.target)
      if (!resolved.ok) {
        appendLocalMessage(params, `/resume-plan: ${resolved.error}`)
        clearInput(params)
        return
      }
      const session = resolved.sessionDir.slice(PLAN_SESSIONS_DIR_PREFIX.length)
      if (
        !resolved.sessionDir.startsWith(PLAN_SESSIONS_DIR_PREFIX) ||
        !isValidPlanSlug(session)
      ) {
        appendLocalMessage(params, '/resume-plan: expected a valid plan session slug under .agents/sessions/.')
        clearInput(params)
        return
      }
      const artifacts = readPlanArtifacts(parsed.target)
      if (!artifacts || !hasAnyArtifact(artifacts)) {
        showMissingArtifactsMessage(params, 'resume-plan', resolved.sessionDir)
        clearInput(params)
        return
      }
      clearInput(params)
      // Resuming a plan drops the user into execute-plan mode so the persistent
      // toggle matches the turn being sent (mirrors the mode:* commands).
      useChatStore.getState().setAgentMode('EXECUTE_PLAN')
      return sendPromptCommand(
        params,
        buildResumePlanPrompt({
          target: artifacts.sessionDir,
          artifactsText: formatArtifactsForPrompt(artifacts),
        }),
        'EXECUTE_PLAN',
        { compactionPlanSession: session },
      )
    },
  }),
  defineCommandWithArgs({
    name: 'update-plan',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      const parsed = splitPlanCommandArgs(args)
      if (!parsed) {
        return openPlanSessionPicker(params, 'update-plan')
      }
      const resolved = resolvePlanSessionDir(parsed.target)
      if (!resolved.ok) {
        appendLocalMessage(params, `/update-plan: ${resolved.error}`)
        clearInput(params)
        return
      }
      const artifacts = readPlanArtifacts(parsed.target)
      if (!hasAnyArtifact(artifacts)) {
        showMissingArtifactsMessage(params, 'update-plan', resolved.sessionDir)
        clearInput(params)
        return
      }
      clearInput(params)
      return sendPromptCommand(
        params,
        buildUpdatePlanPrompt({
          target: artifacts!.sessionDir,
          artifactsText: formatArtifactsForPrompt(artifacts!),
          note: parsed.note,
        }),
        'PLAN',
      )
    },
  }),
  defineCommandWithArgs({
    name: 'plan-status',
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      const parsed = splitPlanCommandArgs(args)
      if (!parsed) {
        return openPlanSessionPicker(params, 'plan-status')
      }
      const resolved = resolvePlanSessionDir(parsed.target)
      if (!resolved.ok) {
        appendLocalMessage(params, `/plan-status: ${resolved.error}`)
        clearInput(params)
        return
      }
      const artifacts = readPlanArtifacts(parsed.target)
      const reportText = formatPlanStatusReport(resolved.sessionDir, artifacts)
      const block: ContentBlock = {
        type: 'plan-status',
        mode: 'status',
        reportText,
        isStatusReport: true,
      }
      appendLocalBlocks(params, [block], undefined, reportText)
      clearInput(params)
    },
  }),
  defineCommand({
    name: 'plans',
    handler: (params) =>
      runLocalCommandOperation(
        params,
        params.inputValue.trim() || '/plans',
        'Plan sessions',
        async () => {
          const sessions = await listPlanSessionsAsync()
          const active = planListActiveState(sessions)
          const reportText = formatPlanListReport(sessions, active)
          const blocks: ContentBlock[] = [
            {
              type: 'plan-status-list',
              mode: 'list',
              reportText,
              sessions,
              isStatusReport: false,
            },
          ]
          const partialNotice = planCatalogWarning(sessions)
          if (partialNotice && sessions.length > 0)
            blocks.push({ type: 'text', content: partialNotice })
          if (active.staleNote && sessions.length > 0)
            blocks.push({ type: 'text', content: active.staleNote })
          return { blocks, content: reportText }
        },
      ),
  }),
  defineCommandWithArgs({
    name: 'plan-artifact',
    handler: (params, args) =>
      runLocalCommandOperation(
        params,
        params.inputValue.trim() || '/plan-artifact',
        'Plan artifact',
        async () => {
          const tokens = args.trim().split(/\s+/).filter(Boolean)
          if (
            (tokens.length !== 2 && tokens.length !== 4) ||
            (tokens.length === 4 &&
              (tokens[2] !== '--page' || !/^\d+$/.test(tokens[3] ?? '')))
          )
            return 'Usage: /plan-artifact <session-slug> <artifact-name> [--page <n>]. Use /plan-status <slug> for available artifacts.'
          return readPlanArtifactPage(
            tokens[0]!,
            tokens[1]!,
            tokens.length === 4 ? Number(tokens[3]) : 1,
          )
        },
      ),
  }),
  defineCommandWithArgs({
    name: 'plan-use',
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      const trimmed = args.trim()
      // A missing target opens the shared plan session picker, like every other
      // plan command. The picker submits the `.agents/sessions/<slug>` path
      // form, which setPlanUse accepts, and it only lists sessions that have
      // plan artifacts — exactly the sessions setPlanUse allows.
      if (!trimmed) {
        return openPlanSessionPicker(params, 'plan-use')
      }
      appendLocalMessage(params, setPlanUse(trimmed))
      clearInput(params)
    },
  }),
  defineCommandWithArgs({
    name: 'lessons',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      params.saveToHistory(params.inputValue.trim())
      const parsed = splitPlanCommandArgs(args)
      if (!parsed) {
        return openPlanSessionPicker(params, 'lessons')
      }
      const resolved = resolvePlanSessionDir(parsed.target)
      if (!resolved.ok) {
        appendLocalMessage(params, `/lessons: ${resolved.error}`)
        clearInput(params)
        return
      }
      const artifacts = readPlanArtifacts(parsed.target)
      if (!hasAnyArtifact(artifacts)) {
        showMissingArtifactsMessage(params, 'lessons', resolved.sessionDir)
        clearInput(params)
        return
      }
      clearInput(params)
      return sendPromptCommand(
        params,
        buildLessonsPrompt({
          target: artifacts!.sessionDir,
          artifactsText: formatArtifactsForPrompt(artifacts!),
          note: parsed.note,
        }),
        'PLAN',
      )
    },
  }),
  defineCommandWithArgs({
    name: 'review',
    producesPrompt: (args) => args.trim().length > 0,
    handler: (params, args) => {
      const trimmedArgs = args.trim()

      params.saveToHistory(params.inputValue.trim())
      clearInput(params)

      // If user provided review text directly, send it immediately without showing the screen
      if (trimmedArgs) {
        return sendPromptCommand(params, `/review ${trimmedArgs}`, params.agentMode, { reviewOnly: true })
      }

      // Otherwise open the selection UI
      return { openReviewScreen: true }
    },
  }),
  registerPlanTimelineCommand(),
  defineCommand({
    name: 'theme:toggle',
    handler: (params) => {
      const { theme, setThemeName } = useThemeStore.getState()
      const newTheme = theme.name === 'dark' ? 'light' : 'dark'
      setThemeName(newTheme)
      params.setMessages((prev) => [
        ...prev,
        getUserMessage(params.inputValue.trim()),
        getSystemMessage(`Switched to ${newTheme} theme.`),
      ])
      clearInput(params)
    },
  }),
]

// Register names, ordering and aliases from the same metadata consumed by
// inline completion, the palette and help. Handler bindings do not create an
// executable route by themselves. The two intentionally hidden routes have
// no discoverable metadata and are admitted explicitly below.
const HIDDEN_COMMAND_ROUTES = new Set(['general-agent', 'publish'])
function bindCommandRegistry(): CommandDefinition[] {
  const bindings = new Map<string, CommandDefinition>()
  for (const handler of COMMAND_HANDLER_BINDINGS) {
    if (bindings.has(handler.name)) throw new Error(`Duplicate command handler: ${handler.name}`)
    bindings.set(handler.name, handler)
  }
  const registry = SLASH_COMMANDS.flatMap((metadata) => {
    if (metadata.insertText) return []
    const handler = bindings.get(metadata.id)
    if (!handler) throw new Error(`Missing command handler: ${metadata.id}`)
    bindings.delete(metadata.id)
    return [{ ...handler, name: metadata.id, aliases: [...(metadata.aliases ?? [])] }]
  })
  for (const [id, handler] of bindings) {
    if (!HIDDEN_COMMAND_ROUTES.has(id)) throw new Error(`Command handler lacks discoverable metadata: ${id}`)
    registry.push(handler)
  }
  return registry
}

export const COMMAND_REGISTRY = bindCommandRegistry()

export function findCommand(cmd: string): CommandDefinition | undefined {
  const lowerCmd = cmd.toLowerCase()

  // First check the static command registry
  const staticCommand = COMMAND_REGISTRY.find(
    (def) => def.name === lowerCmd || def.aliases.includes(lowerCmd),
  )
  if (staticCommand) {
    return staticCommand
  }

  // Check if this is a skill command (prefixed with "skill:")
  if (lowerCmd.startsWith('skill:')) {
    const skillName = lowerCmd.slice('skill:'.length)
    const skill = getSkillByName(skillName)
    if (skill) {
      return createSkillCommand(skill.name)
    }
  }

  return undefined
}

/**
 * Suggests the closest known slash commands for a user's attempted (but
 * unknown) command. Uses fuzzy matching against every command name and alias.
 *
 * Returns up to `limit` (default 3) candidates, each prefixed with `/` and
 * sorted best-first. Returns an empty array when `attempted` is empty or no
 * candidate scores within `maxScore` (default 30, lower=better in fuzzyMatch).
 */
export function findCommandSuggestions(
  attempted: string,
  opts?: { limit?: number; maxScore?: number },
): string[] {
  const query = attempted.trim()
  if (query.length === 0) {
    return []
  }

  const limit = opts?.limit ?? 3
  const maxScore = opts?.maxScore ?? 30

  // Enumerate every command id (name + each alias) and dedupe.
  const seen = new Set<string>()
  const candidates: string[] = []
  for (const command of COMMAND_REGISTRY) {
    for (const candidate of [command.name, ...command.aliases]) {
      if (seen.has(candidate)) {
        continue
      }
      seen.add(candidate)
      candidates.push(candidate)
    }
  }

  const scored: { candidate: string; score: number }[] = []
  for (const candidate of candidates) {
    const match = fuzzyMatch(candidate, query)
    if (match === null) {
      continue
    }
    if (match.score <= maxScore) {
      scored.push({ candidate, score: match.score })
    }
  }

  scored.sort((a, b) => {
    if (a.score !== b.score) {
      return a.score - b.score
    }
    return a.candidate < b.candidate ? -1 : a.candidate > b.candidate ? 1 : 0
  })

  return scored.slice(0, limit).map((entry) => `/${entry.candidate}`)
}

/**
 * Creates a dynamic command definition for a skill.
 * When invoked, the skill's content is sent to the agent.
 */
function createSkillCommand(skillName: string): CommandDefinition {
  return defineCommandWithArgs({
    name: skillName,
    producesPrompt: true,
    handler: (params, args) => {
      const skill = getSkillByName(skillName)
      if (!skill) {
        params.setMessages((prev) => [
          ...prev,
          getUserMessage(params.inputValue.trim()),
          getSystemMessage(`Skill not found: ${skillName}`),
        ])
        params.saveToHistory(params.inputValue.trim())
        params.setInputValue({
          text: '',
          cursorPosition: 0,
          lastEditDueToNav: false,
        })
        return
      }

      const trimmed = params.inputValue.trim()
      params.saveToHistory(trimmed)
      params.setInputValue({
        text: '',
        cursorPosition: 0,
        lastEditDueToNav: false,
      })

      // Build the message content with skill context and optional user args
      const skillContext = `<skill name="${skill.name}">
${skill.content}
</skill>`

      const userPrompt =
        `I invoke the following skill:\n\n${skillContext}\n\n` +
        (args.trim() ? `User request: ${args.trim()}` : '')

      return sendPromptCommand(params, userPrompt)
    },
  })
}
