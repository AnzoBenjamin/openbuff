import { AnalyticsEvent } from '@codebuff/common/constants/analytics-events'
import { CHATGPT_OAUTH_ENABLED } from '@codebuff/common/constants/chatgpt-oauth'
import {
  createConfiguredDirectHostExecution,
  runTerminalCommand,
} from '@openbuff/sdk'

import {
  findCommand,
  findCommandSuggestions,
  sendPromptCommand,
  type RouterParams,
  type CommandResult,
} from './command-registry'
import { isSlashCommand, parseCommandInput } from './router-utils'
import { handleChatGptAuthCode } from '../components/chatgpt-connect-banner'
import { buildInterviewPrompt } from './prompt-builders'
import { getProjectRoot } from '../project-files'
import { useChatStore } from '../state/chat-store'
import { createRevisionBoundInputWriter } from '../utils/draft-writer'
import { trackEvent } from '../utils/analytics'
import {
  buildBashHistoryMessages,
  createRunTerminalToolResult,
} from '../utils/bash-messages'
import { showClipboardMessage } from '../utils/clipboard'
import { getSystemProcessEnv } from '../utils/env'
import { getSystemMessage, getUserMessage } from '../utils/message-history'
import {} from '../utils/openbuff-provider'
import {
  getPromptAttachmentBlockReason,
  validateAndAddImage,
} from '../utils/pending-attachments'
import {
  finishBashCommand,
  registerBashCommand,
} from '../utils/bash-command-controller'
import * as turnSnapshots from '../utils/turn-snapshots'

/**
 * Run a bash command with automatic ghost/direct mode selection.
 * Uses ghost mode when streaming or chain in progress, otherwise adds directly to chat history.
 */
export async function runBashCommand(command: string) {
  const {
    streamingAgents,
    isChainInProgress,
    setMessages,
    addPendingBashMessage,
    updatePendingBashMessage,
  } = useChatStore.getState()

  // Fail closed at the single execution choke point so every dispatch path
  // (routeUserPrompt bash mode, '!'-prefixed input, and the /bash <args>
  // slash command) is covered: a running bisection is rewriting the tracked
  // working tree, and a shell command mutating tracked files mid-probe would
  // be silently clobbered by the bisection's final restore.
  if (turnSnapshots.isTurnBisectionRunning()) {
    setMessages((prev) => [
      ...prev,
      getSystemMessage(
        '/bisect-turn: a bisection is rewriting the tracked working tree - wait for it to finish or run /bisect-turn stop before running a shell command.',
      ),
    ])
    return
  }

  const ghost = streamingAgents.size > 0 || isChainInProgress
  const id = crypto.randomUUID()
  const abortController = registerBashCommand(id)
  const commandCwd = process.cwd()
  const commandEnv = { ...getSystemProcessEnv() }
  const startTime = Date.now()

  if (ghost) {
    // Ghost mode: add to pending messages
    addPendingBashMessage({
      id,
      command,
      stdout: '',
      stderr: '',
      exitCode: 0,
      isRunning: true,
      startTime: Date.now(),
      cwd: commandCwd,
    })
  } else {
    // Direct mode: add to chat history with placeholder output (user + assistant)
    const { assistantMessage } = buildBashHistoryMessages({
      command,
      cwd: commandCwd,
      toolCallId: id,
      output: '...',
    })
    setMessages((prev) => [...prev, assistantMessage])
  }

  // Bounded pre-dispatch snapshot (finding a, p2-c-turn-snapshots): the
  // capture is AWAITED before dispatch so a fast mutating command (`rm
  // tracked-file`) cannot beat the snapshot's `git write-tree` and make the
  // 'shell' snapshot record the POST-mutation tree (which /undo-turn would
  // then restore). Shell commands are long-lived, so the bounded capture
  // (5s timeout inside capturePreDispatchSnapshot; on timeout it logs once
  // and the outcome is 'skipped' so dispatch proceeds) is acceptable
  // latency. Single choke point covering both ghost and direct modes;
  // The after-state is covered by the next turn's snapshot. Failures surface through
  // logTurnSnapshotFailure (finding b): one latched warning per distinct
  // error — never silent, never spammy.
  // An owned overlapping capture is different from a bounded timeout on
  // our own capture. A command must not mutate the tree ahead of the other
  // snapshot's git add -u and attribute its bytes to that earlier turn.
  const snapshot = await turnSnapshots
    .capturePreDispatchSnapshot({ label: 'shell' })
    .catch(() => undefined)
  if (snapshot) turnSnapshots.logTurnSnapshotFailure(snapshot, 'shell')

  return Promise.resolve()
    .then(() => {
      if (snapshot && (snapshot.status === 'skipped' || snapshot.status === 'error') && snapshot.dispatchBlocked) {
        const cause = snapshot.status === 'skipped' ? snapshot.reason : snapshot.message
        throw new Error(`Shell command not dispatched: ${cause}`)
      }
      return createConfiguredDirectHostExecution({
        cwd: commandCwd,
        projectRoot: getProjectRoot(),
        mode: 'user',
        limit: { kind: 'unbounded' },
        env: commandEnv,
        inheritEnv: false,
        signal: abortController.signal,
      })
    })
    .then(async (host) => {
      if (!host.ok) throw new Error(host.cause)
      let result: Awaited<ReturnType<typeof runTerminalCommand>> | undefined
      try {
        result = await runTerminalCommand({
          command,
          process_type: 'SYNC',
          cwd: commandCwd,
          timeoutPolicy: host.value.hostServices.terminalTimeoutPolicy,
          env: commandEnv,
          signal: abortController.signal,
          executionContext: host.value.executionContext,
          terminalShell: host.value.hostServices.terminalShell,
          getTerminalLaunchMetadata:
            host.value.hostServices.getTerminalLaunchMetadata,
        })
      } finally {
        try {
          const cleanup = await host.value.close()
          if (
            cleanup.some((observation) => observation.status !== 'complete')
          ) {
            throw new Error('Shell command process cleanup remains unconfirmed')
          }
        } catch (error) {
          if (!result) throw error
          const value = result[0].value
          const priorError =
            'errorMessage' in value ? value.errorMessage : undefined
          const cleanupError =
            error instanceof Error ? error.message : String(error)
          result = [
            {
              ...result[0],
              value: {
                ...value,
                errorMessage: [priorError, cleanupError]
                  .filter(Boolean)
                  .join('\n'),
              },
            },
          ]
        }
      }
      return result
    })
    .then(([{ value }]) => {
      const stdout = 'stdout' in value ? value.stdout || '' : ''
      let stderr = 'stderr' in value ? value.stderr || '' : ''
      const targetExitCode = 'exitCode' in value ? value.exitCode : undefined
      const hasExitCode =
        typeof targetExitCode === 'number' && Number.isFinite(targetExitCode)
      const refusal =
        'executionRefusal' in value ? value.executionRefusal : undefined
      const errorMessage =
        ('errorMessage' in value ? value.errorMessage : undefined) ||
        refusal?.cause ||
        (!hasExitCode ? 'Shell command returned no target exit status' : '')
      const exitCode =
        hasExitCode && !(errorMessage && targetExitCode === 0)
          ? targetExitCode
          : 1
      if (errorMessage && !stderr.includes(errorMessage)) {
        stderr = [stderr, errorMessage].filter(Boolean).join('\n')
      }

      // Track terminal command completion
      const durationMs = Date.now() - startTime
      trackEvent(AnalyticsEvent.TERMINAL_COMMAND_COMPLETED, {
        command: command.split(' ')[0], // Just the command name, not args
        exitCode,
        success: exitCode === 0,
        ghost,
        durationMs,
        hasStdout: stdout.length > 0,
        hasStderr: stderr.length > 0,
        stdoutLength: stdout.length,
        stderrLength: stderr.length,
      })

      if (ghost) {
        updatePendingBashMessage(id, {
          stdout,
          stderr,
          exitCode,
          isRunning: false,
        })
      } else {
        const toolResultOutput = createRunTerminalToolResult({
          command,
          cwd: commandCwd,
          stdout: stdout || null,
          stderr: stderr || null,
          exitCode,
        })
        const outputJson = JSON.stringify(toolResultOutput)

        setMessages((prev) =>
          prev.map((msg) => {
            if (!msg.blocks) return msg
            let didUpdate = false
            const blocks = msg.blocks.map((block) => {
              if ('toolCallId' in block && block.toolCallId === id) {
                didUpdate = true
                return { ...block, output: outputJson }
              }
              return block
            })
            return didUpdate ? { ...msg, blocks, isComplete: true } : msg
          }),
        )

        // Also add to pending bash messages so the next user message includes this context for the LLM
        // Mark as already added to history to avoid duplicate UI entries
        addPendingBashMessage({
          id,
          command,
          stdout,
          stderr,
          exitCode,
          isRunning: false,
          cwd: commandCwd,
          addedToHistory: true,
        })
      }
    })
    .finally(() => {
      finishBashCommand(id)
    })
    .catch((error) => {
      const errorMessage =
        error instanceof Error ? error.message : String(error)

      // Track terminal command completion with error
      const durationMs = Date.now() - startTime
      trackEvent(AnalyticsEvent.TERMINAL_COMMAND_COMPLETED, {
        command: command.split(' ')[0], // Just the command name, not args
        exitCode: 1,
        success: false,
        ghost,
        durationMs,
        hasStdout: false,
        hasStderr: true,
        stdoutLength: 0,
        stderrLength: errorMessage.length,
        isException: true,
      })

      if (ghost) {
        updatePendingBashMessage(id, {
          stdout: '',
          stderr: errorMessage,
          exitCode: 1,
          isRunning: false,
        })
      } else {
        const errorToolResultOutput = createRunTerminalToolResult({
          command,
          cwd: commandCwd,
          stdout: null,
          stderr: null,
          exitCode: 1,
          errorMessage,
        })
        const errorOutputJson = JSON.stringify(errorToolResultOutput)

        setMessages((prev) =>
          prev.map((msg) => {
            if (!msg.blocks) return msg
            let didUpdate = false
            const blocks = msg.blocks.map((block) => {
              if ('toolCallId' in block && block.toolCallId === id) {
                didUpdate = true
                return { ...block, output: errorOutputJson }
              }
              return block
            })
            return didUpdate ? { ...msg, blocks, isComplete: true } : msg
          }),
        )

        // Also add to pending bash messages so the next user message includes this context for the LLM
        // Mark as already added to history to avoid duplicate UI entries
        addPendingBashMessage({
          id,
          command,
          stdout: '',
          stderr: errorMessage,
          exitCode: 1,
          isRunning: false,
          cwd: commandCwd,
          addedToHistory: true,
        })
      }
    })
}

/**
 * Add a completed bash command result to the chat message history.
 * Note: This is UI-only; we no longer send these commands to the AI context.
 */
export function addBashMessageToHistory(params: {
  command: string
  stdout: string
  stderr: string | null
  exitCode: number
  cwd: string
  setMessages: RouterParams['setMessages']
}) {
  const { command, stdout, stderr, exitCode, cwd, setMessages } = params
  const toolResultOutput = createRunTerminalToolResult({
    command,
    cwd,
    stdout: stdout || null,
    stderr: stderr ?? null,
    exitCode,
  })
  const toolCallId = crypto.randomUUID()
  const outputJson = JSON.stringify(toolResultOutput)
  const { assistantMessage } = buildBashHistoryMessages({
    command,
    cwd,
    toolCallId,
    output: outputJson,
    isComplete: true,
  })

  setMessages((prev) => [...prev, assistantMessage])
}

export async function routeUserPrompt(
  params: RouterParams,
): Promise<CommandResult> {
  if (params.preserveInputValue) {
    params = { ...params, setInputValue: () => {} }
  } else {
    const draft = useChatStore.getState()
    const setInputValue = createRevisionBoundInputWriter(
      params.setInputValue,
      () => useChatStore.getState().inputRevision,
    )
    params = {
      ...params,
      submittedDraft:
        draft.inputValue === params.inputValue
          ? {
              text: draft.inputValue,
              cursorPosition: draft.cursorPosition,
              lastEditDueToNav: draft.lastEditDueToNav,
            }
          : undefined,
      setInputValue,
      isSubmittedDraftCurrent: setInputValue.isCurrent,
    }
  }
  const {
    agentMode,
    inputRef,
    inputValue,
    saveToHistory,
    setInputFocused,
    setInputValue,
    setMessages,
  } = params

  const inputMode = params.preserveInputValue
    ? 'default'
    : useChatStore.getState().inputMode
  const setInputMode = useChatStore.getState().setInputMode
  const pendingAttachments = params.preserveInputValue
    ? []
    : useChatStore.getState().pendingAttachments
  const pendingImages = pendingAttachments.filter((a) => a.kind === 'image')
  const pendingTextAttachments = pendingAttachments.filter(
    (a) => a.kind === 'text',
  )

  const hasReviewCapture = pendingTextAttachments.some(item => item.reviewProvenance !== undefined)
  const trimmed = inputValue.trim()
  // Allow empty messages if there are pending attachments (images or text)
  const hasAttachments = pendingAttachments.length > 0
  if (!trimmed && !hasAttachments) return

  // Track user input complete
  // Count @ mentions (simple pattern match - more accurate than nothing)
  const mentionMatches = trimmed.match(/@\S+/g) || []
  trackEvent(AnalyticsEvent.USER_INPUT_COMPLETE, {
    inputLength: trimmed.length,
    mode: agentMode,
    inputMode,
    hasImages: pendingImages.length > 0,
    imageCount: pendingImages.length,
    hasTextAttachments: pendingTextAttachments.length > 0,
    textAttachmentCount: pendingTextAttachments.length,
    isSlashCommand: isSlashCommand(trimmed),
    isBashCommand: trimmed.startsWith('!'),
    hasMentions: mentionMatches.length > 0,
    mentionCount: mentionMatches.length,
  })

  // A running bisection is rewriting the tracked working tree. A user shell
  // command dispatched now would mutate tracked files mid-probe that the
  // bisection's final restore silently clobbers (and its own 'shell'
  // snapshot would chain onto a probed tree mid-run), so bash dispatch
  // fails closed exactly like agent dispatch. This must sit BEFORE the
  // bash-mode and '!' dispatch paths below so both are covered.
  if (
    (inputMode === 'bash' || trimmed.startsWith('!')) &&
    turnSnapshots.isTurnBisectionRunning()
  ) {
    if (inputMode === 'bash') {
      saveToHistory('!' + trimmed)
      setInputMode('default')
      setInputFocused(true)
      inputRef.current?.focus()
    } else {
      saveToHistory(trimmed)
    }
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setMessages((prev) => [
      ...prev,
      getUserMessage(trimmed),
      getSystemMessage(
        '/bisect-turn: a bisection is rewriting the tracked working tree - wait for it to finish or run /bisect-turn stop before running a shell command.',
      ),
    ])
    return
  }

  // Handle bash mode commands
  if (inputMode === 'bash') {
    const commandWithBang = '!' + trimmed
    saveToHistory(commandWithBang)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setInputMode('default')
    setInputFocused(true)
    inputRef.current?.focus()

    void runBashCommand(trimmed)
    return
  }

  // Handle interview mode input
  if (inputMode === 'interview') {
    if (!trimmed) return
    const attachmentBlock = getPromptAttachmentBlockReason(pendingAttachments)
    if (attachmentBlock) {
      showClipboardMessage(attachmentBlock, { durationMs: 3000 })
      return { status: 'not-started', reason: attachmentBlock }
    }
    if (turnSnapshots.isTurnBisectionRunning()) {
      return { status: 'not-started', reason: 'bisection-active' }
    }
    if (!hasReviewCapture) saveToHistory(trimmed)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setInputMode('default')
    setInputFocused(true)
    inputRef.current?.focus()

    return sendPromptCommand(params, buildInterviewPrompt(trimmed))
  }

  // Review never borrows the composer attachments, even if one is pending.
  if (inputMode === 'review') {
    if (!trimmed) return
    if (turnSnapshots.isTurnBisectionRunning()) {
      return { status: 'not-started', reason: 'bisection-active' }
    }
    saveToHistory(`/review ${trimmed}`)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setInputMode('default')
    setInputFocused(true)
    inputRef.current?.focus()

    return sendPromptCommand(params, `/review ${trimmed}`, params.agentMode, { reviewOnly: true })
  }

  // Handle bash commands from queue (starts with '!')
  if (trimmed.startsWith('!') && trimmed.length > 1) {
    const command = trimmed.slice(1)
    saveToHistory(trimmed)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    void runBashCommand(command)
    return
  }

  // Handle image mode input
  if (inputMode === 'image') {
    const imagePath = trimmed
    const projectRoot = getProjectRoot()

    // Validate and add the image (handles path resolution, format check, and processing)
    const result = await validateAndAddImage(imagePath, projectRoot)
    if (!result.success) {
      setMessages((prev) => [
        ...prev,
        getUserMessage(trimmed),
        getSystemMessage(`❌ ${result.error}`),
      ])
    }

    // Note: No system message added here - the PendingImagesBanner shows attached images
    saveToHistory(trimmed)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setInputMode('default')
    return
  }

  // Handle connect:chatgpt mode input (authorization code)
  if (inputMode === 'connect:chatgpt') {
    if (!CHATGPT_OAUTH_ENABLED) {
      setInputMode('default')
      return
    }

    const code = trimmed
    if (code) {
      const result = await handleChatGptAuthCode(code)
      // Authorization input and upstream errors may carry credentials.
      // Persist only the connection outcome in this legacy dispatch path.
      setMessages((prev) => [
        ...prev,
        getSystemMessage(
          result.success
            ? 'ChatGPT connection completed. Open Providers & models to review routing.'
            : 'ChatGPT connection failed. Start the connection again from Providers & models.',
        ),
      ])
    }

    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setInputMode('default')
    return
  }

  // Handle slash commands or configured slashless exact commands.
  const parsedCommand = parseCommandInput(trimmed)
  if (parsedCommand) {
    const commandDef = findCommand(parsedCommand.command)
    if (commandDef) {
      if (commandDef.producesPrompt(parsedCommand.args)) {
        if (hasReviewCapture && commandDef.name !== 'review') {
          params = { ...params, saveToHistory: () => {} }
        }
        const attachmentBlock = commandDef.name === 'review' ? undefined : getPromptAttachmentBlockReason(pendingAttachments)
        if (attachmentBlock) {
          showClipboardMessage(attachmentBlock, { durationMs: 3000 })
          return { status: 'not-started', reason: attachmentBlock }
        }
        if (turnSnapshots.isTurnBisectionRunning()) {
          return { status: 'not-started', reason: 'bisection-active' }
        }
      }
      const argsLength = parsedCommand.args.length
      const analyticsPayload = {
        command: commandDef.name,
        hasArgs: argsLength > 0,
        argsLength,
        agentMode,
        ...(parsedCommand.implicitCommand ? { implicitCommand: true } : {}),
      }

      trackEvent(AnalyticsEvent.SLASH_COMMAND_USED, analyticsPayload)

      // The command handler (via defineCommand/defineCommandWithArgs factories)
      // is responsible for validating and handling args
      return await commandDef.handler(params, parsedCommand.args)
    }
  }

  // Unknown commands are input errors, even while an agent is running.
  if (isSlashCommand(trimmed)) {
    // Track invalid/unknown command (only log command name, not full input for privacy)
    const attemptedCmd = trimmed.slice(1).split(/\s+/)[0]?.toLowerCase() || ''
    trackEvent(AnalyticsEvent.INVALID_COMMAND, {
      attemptedCommand: attemptedCmd,
      inputLength: trimmed.length,
      agentMode,
    })

    const suggestions = findCommandSuggestions(attemptedCmd)
    const suggestionText =
      suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : ''

    saveToHistory(trimmed)
    setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
    setMessages((prev) => [
      ...prev,
      getUserMessage(trimmed),
      getSystemMessage(
        `Command not found: ${JSON.stringify(trimmed)}${suggestionText}`,
      ),
    ])
    return
  }

  const attachmentBlock = getPromptAttachmentBlockReason(pendingAttachments)
  if (attachmentBlock) {
    showClipboardMessage(attachmentBlock, { durationMs: 3000 })
    return { status: 'not-started', reason: attachmentBlock }
  }

  if (turnSnapshots.isTurnBisectionRunning()) {
    return { status: 'not-started', reason: 'bisection-active' }
  }

  const prompt = params.preservePromptWhitespace ? inputValue : trimmed
  // The private review queue validates the full request on admission. Never
  // journal its prompt separately, including when storage refuses admission.
  if (!hasReviewCapture) saveToHistory(prompt)
  setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
  return sendPromptCommand(params, prompt)
}
