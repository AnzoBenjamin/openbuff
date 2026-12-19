import { AnalyticsEvent } from '@codebuff/common/constants/analytics-events'
import { AskUserBridge } from '@codebuff/common/utils/ask-user-bridge'
import { AppContext, flushSync, useAppContext, useKeyboard, useRenderer } from '@opentui/react'
import type { FeedbackCategory } from '@codebuff/common/constants/feedback'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useShallow } from 'zustand/react/shallow'

import { routeUserPrompt, addBashMessageToHistory } from './commands/router'
import { AgentActivityLink, type AgentActivityTarget } from './components/agent-activity-link'
import { AgentActivityScreen } from './components/agent-activity-screen'
import { ChatHistoryScreen } from './components/chat-history-screen'
import { WorkspaceJobsScreen } from './components/workspace-jobs-screen'
import { WorkspaceTaskTerminalScreen, type TaskTerminalCapture } from './components/workspace/workspace-task-terminal-screen'
import { WorkspaceProblemsScreen } from './components/workspace/workspace-problems-screen'
import { WorkspaceProblems } from './workspace/workspace-problems'
import { canUseTaskTerminals, type WorkspaceTaskTerminals } from './workspace/task-terminals'
import { openTaskTerminalHost } from './workspace/task-terminal-host'
import { taskTerminalCaptureText, taskTerminalReader } from './workspace/task-terminal-reader'
import { getCliEnv } from './utils/env'
import { ExtensionsScreen } from './components/extensions-screen'
import { getProjectRoot as getExtensionsRoot } from './project-files'
import {
  getProjectAgentTrustStatus as getExtensionsAgentTrust,
  initializeAgentRegistry as reloadAgentRegistryForExtensions,
} from './utils/local-agent-registry'
import {
  getProjectSkillTrustStatus as getExtensionsSkillTrust,
  initializeSkillRegistry as reloadSkillRegistryForExtensions,
} from './utils/skill-registry'
import { WorkspaceViewsScreen } from './components/workspace/workspace-views-screen'
import { useWorkspaceViews } from './hooks/use-workspace-views'
import { WorkspaceScreen } from './components/workspace-screen'
import { WorkspaceWorkboardScreen } from './components/workspace/workspace-workboard-screen'
import { WorkspaceWorktreeDockScreen } from './components/workspace/workspace-worktree-dock-screen'
import { useWorktreeDock } from './hooks/use-worktree-dock'
import { isDockWorktreeCurrent, observeDockWorktree, openWorktreeDock, readDockWorktreeJob, type WorktreeDockEntry } from './workspace/worktree-dock'
import type { DockProjectFence } from './utils/project-transition'
import { WorkspacePreferencesScreen } from './components/workspace/workspace-preferences-screen'
import { useLocalWorkspaceJobs } from './hooks/use-local-workspace-jobs'
import { useWorkboardRecords } from './hooks/use-workboard-records'
import type { KeyEvent } from '@opentui/core'
import { useWorkspaceKeyRouter } from './hooks/use-workspace-key-router'
import { WorkspaceKeymapScreen } from './components/workspace/workspace-keymap-screen'
import { workspacePalette } from './utils/workspace-command-keymap'
import { useWorkspaceChrome } from './components/workspace/workspace-chrome'
import { mergeWorkboardScopes, projectWorkboard, sameWorkboardItem, type WorkboardItem } from './workspace/workboard'
import { createTextDocument } from './utils/output-document'
import { inspectWorkboardItem } from './workspace/workboard-evidence'
import { createWorkboardPins } from './workspace/workboard-pins'
import { RepositoryBrowserScreen } from './components/workspace/repository-browser-screen'
import { WorkspaceShell, computeWorkspaceShellLayout, useWorkspaceShellLayout } from './components/workspace/workspace-shell'
import { useTerminalDimensions } from './hooks/use-terminal-dimensions'
import { dispatchWorkspaceCommand, resolveWorkspaceFocus, type WorkspaceFrameState, type WorkspaceCommand } from './workspace/workspace-controller'
import { createWorkspaceSelectionAttachment } from './workspace/source-selection'
import { createEditorPersistence } from './editor/editor-persistence'
import { EditorLifecycle, activateEditorLifecycle, requestEditorTransition, editorTransitionPending } from './editor/editor-lifecycle'
import { EditorLifecyclePrompt } from './editor/editor-lifecycle-prompt'
import { createEditorLanguageService } from '@openbuff/sdk'
import { getConfigDir } from './utils/auth'
import { basename, join as joinEditorPath } from 'node:path'
import { createLocalWorkspaceFiles } from './workspace/workspace-files'
import { createLocalWorkspaceGit } from './workspace/workspace-git'
import { createLocalWorkspaceGitIndex } from './workspace/workspace-git-index'
import { createLocalWorkspaceGitCommit } from './workspace/workspace-git-commit'
import { createLocalWorkspaceGitMerge } from './workspace/workspace-git-merge'
import { createLocalWorkspaceGitDiscard } from './workspace/workspace-git-discard'
import { createWorkspaceReviewStore } from './workspace/workspace-review'
import { createWorkspaceReviewRunStore, workspaceReviewRunStateDir } from './workspace/workspace-review-run-links'
import { ManagedWorkersScreen, type ManagedWorkersScreenProps } from './components/managed-workers-screen'
import { useManagedWorkspaceWorkers } from './hooks/use-managed-workspace-workers'
import type { ManagedWorkerControlTarget } from './utils/managed-workspace-workers'
import { CoordinationPanel } from './components/coordination-panel'
import { getAllChatsAsync, type ChatHistoryEntry } from './utils/chat-history'
import {
  projectWorkspaceSessions,
  projectWorkspaceWorkers,
  workspaceActivityScope,
  workspaceNavigation,
  workspaceRouteKey,
  workspaceSelectionScope,
  type ComposerDestination,
  type WorkspaceDraftTarget,
  type WorkspaceRoute,
} from './utils/workspace-navigation'
import { ChatInputBar } from './components/chat-input-bar'
import { ComposerContext } from './components/composer-context'
import { ChatGptConnectBanner } from './components/chatgpt-connect-banner'
import { ProviderEditScreen, ProviderSetupModelScreen } from './components/provider-edit-screen'
import { Button } from './components/button'
import { CommandPaletteScreen } from './components/command-palette-screen'
import { AnswerCitationLink } from './components/answer-citation-link'
import { useAnswerCitationReader } from './hooks/use-answer-citation-reader'
import { OutputReaderScreen } from './components/output-reader-screen'
import { QueueScreen } from './components/queue-screen'
import { AttachmentRecoveryScreen } from './components/attachment-recovery-screen'
import { useOutputReaderStore } from './state/output-reader-store'
import { PromptHistorySearchScreen } from './components/prompt-history-search-screen'
import { ModelRoutePicker } from './components/model-route-picker'
import { PlanSessionPickerScreen } from './components/plan-session-picker-screen'
import { PermissionsScreen } from './components/permissions-screen'
import { SessionRestoreScreen } from './components/session-restore-screen'
import {
  ProviderPickerScreen,
  type ProviderPickerSelection,
} from './components/provider-picker-screen'
import { LoadPreviousButton } from './components/load-previous-button'
import { MessageListWindow } from './components/message-list-window'
import { ReviewScreen } from './components/review-screen'
import { PendingBashMessage } from './components/pending-bash-message'
import { PinnedTodos } from './components/pinned-todos'
import { StatusBar } from './components/status-bar'
import { TopBanner } from './components/top-banner'
import { getSlashCommandsWithSkills } from './data/slash-commands'
import { useAgentValidation } from './hooks/use-agent-validation'
import { useAskUserBridge } from './hooks/use-ask-user-bridge'
import { useChatInput } from './hooks/use-chat-input'
import {
  useChatKeyboard,
  type ChatKeyboardHandlers,
} from './hooks/use-chat-keyboard'
import { useChatMessages } from './hooks/use-chat-messages'
import { useChatState } from './hooks/use-chat-state'
import { useChatStreaming } from './hooks/use-chat-streaming'
import { useChatUI } from './hooks/use-chat-ui'
import { useCoordinationActivity } from './hooks/use-coordination-activity'
import { useServedActivity } from './hooks/use-served-activity'
import { useWorkspaceCheckpoint } from './hooks/use-workspace-checkpoint'
import { useClipboard } from './hooks/use-clipboard'
import { useEvent } from './hooks/use-event'

import { useInputHistory } from './hooks/use-input-history'
import { usePublishMutation } from './hooks/use-publish-mutation'
import { useSendMessage } from './hooks/use-send-message'
import {
  getMentionSuggestionStatus,
  useSuggestionEngine,
} from './hooks/use-suggestion-engine'
import { getCurrentChatId, getProjectRoot, setCurrentChatId } from './project-files'
import { useChatStore } from './state/chat-store'
import { useReviewStore } from './state/review-store'
import { usePermissionsStore } from './state/permissions-store'
import { useFeedbackStore } from './state/feedback-store'
import { useMessageBlockStore } from './state/message-block-store'
import { usePublishStore } from './state/publish-store'
import { getActiveTodoList } from './utils/active-todos'
import { activityComposerSummary, activityTargetKey, findServedActivityTarget, isLocalActivityTurn, projectLocalActivity, type ActivityDrafts } from './utils/agent-activity'
import { trackEvent } from './utils/analytics'
import { showClipboardMessage } from './utils/clipboard'
import { readClipboardImage } from './utils/clipboard-image'
import { consumeCapturedEarlyInput } from './utils/early-input-capture'
import type { LaunchIntent } from './utils/launch-intent'
import { getSystemMessage } from './utils/message-history'
import { createErrorMessage } from './utils/send-message-helpers'
import { forkConversationBeforeMessage } from './utils/conversation-fork'
import { isTurnBisectionRunning } from './utils/turn-snapshots'
import { getInputModeConfig } from './utils/input-modes'
import { getAttachTarget } from './utils/codebuff-client'
import {
  buildCustomProviderSetupDraft,
  buildPresetSetupDraft,
  createLocalAgentRouteInspector,
  displayModelId,
  formatAgentRouteReadiness,
  getModelRoutingRevision,
  loadProviderConfigSync,
  subscribeToModelRouting,
  type ProviderSetupDraft,
} from './utils/openbuff-provider'
import { describeProviderEditOutcome } from './utils/provider-setup'
import { getChatGptOAuthStatus } from './utils/chatgpt-oauth'
import { getDiffStatsAsync, type DiffStats } from './utils/git'
import {
  peekIndexStatus,
  shouldForceStatusLineForIndex,
  type IndexStatusPeek,
} from './utils/index-status'

import {
  type ChatKeyboardState,
  createDefaultChatKeyboardState,
} from './utils/keyboard-actions'
import { loadAdmittedMentionAgents, loadAgentDefinitions, resolveLocalRunAdmission } from './utils/local-agent-registry'
import { logger } from './utils/logger'
import {
  addClipboardPlaceholder,
  addPendingFileFromPath,
  addPendingFileMention,
  addPendingImageFromFile,
  validateAndAddImage,
  hasProcessingFiles,
  hasProcessingImages,
} from './utils/pending-attachments'
import { getLoadedSkills } from './utils/skill-registry'
import {
  getStatusIndicatorState,
  type AuthStatus,
} from './utils/status-indicator-state'
import { createPasteHandler, LONG_TEXT_THRESHOLD } from './utils/strings'
import { setTerminalTitle } from './utils/terminal-title'
import {
  computeInputLayoutMetrics,
  inputContentFit,
  inputWrapColumns,
  multilineInputMeasurementKey,
} from './utils/text-layout'

import type { CommandResult } from './commands/command-registry'
import { openLocalWorkspaceJobs, worktreeScope, type WorkspaceJobSummary } from '@openbuff/sdk'
import { getCodebuffClient } from './utils/codebuff-client'
import { getLocalCoordination } from './utils/coordination'
import { hasStandaloneCoordination } from './utils/local-coordination-relay'
import { sharedWorktreeJobsClient } from './utils/worktree-jobs'
import type { ProviderConfigEditScope } from '@openbuff/sdk'
import type { ProviderEditIntent } from './utils/provider-setup'
import type { InputValue, PendingAttachment } from './types/store'
import type { MultilineInputHandle } from './components/multiline-input'
import type { MatchedSlashCommand } from './hooks/use-suggestion-engine'
import { AGENT_MODE_TO_ID, ATTACHED_MODE_NOTICE, type AgentMode } from './utils/constants'
import {
  useComposerGitContext,
  useComposerModel,
  useComposerUsage,
} from './hooks/use-composer-context'
import type { FileTreeNode } from '@codebuff/common/util/file'
import type {
  CompactionNotice,
  StatusBarContextUsage,
} from './utils/sdk-event-handlers'
import type { BoxRenderable, Renderable } from '@opentui/core'
import {
  setExitStreamSignal,
  setQueuedPromptDrain,
} from './hooks/use-exit-handler'
import { createQueuedPromptDrainer } from './hooks/helpers/exit-queue-drain'
import { whenRegistriesReady } from './services/deferred-registries'
import { createJsonDocument } from './utils/output-document'
import { conversationUpdateKeys } from './utils/conversation-updates'
import { useConversationControls } from './hooks/use-conversation-controls'
import { retryPendingAttachment } from './utils/pending-attachments'

import {
  type MentionReplacement,
  resolveMentionReplacement,
  buildMentionReplacement,
} from './utils/mention-helpers'

/**
 * Policy for when the status-bar git diff-stats refresh may fork a git
 * subprocess across an isStreaming transition (wasStreaming → isStreaming).
 *
 * Pins the streaming hot-path invariant documented on the diff-stats effects
 * below: a stream never spawns git from this component. The steady-stream
 * half is enforced by the 10s interval poller gating on
 * `!isStreamingRef.current`; the falling edge applies this predicate
 * directly and refreshes exactly once. A regression that re-introduces
 * spawns during streaming must change this predicate's truth table or
 * bypass it, both reviewable in isolation.
 */
export function shouldSpawnDiffStatsForStreamingTransition(
  wasStreaming: boolean,
  isStreaming: boolean,
): boolean {
  return wasStreaming && !isStreaming
}

type ActivityNavigation = WorkspaceFrameState
const NO_WORKSPACE_ROUTES: readonly WorkspaceRoute[] = []

function isDecisionPending() {
  return Boolean(useChatStore.getState().askUserState || AskUserBridge.getPendingRequest())
}

function permissionsOwnsInput() {
  return usePermissionsStore.getState().isOpen && !isDecisionPending()
}

function retainedOverlayOwnsInput() {
  return !isDecisionPending() && !useChatStore.getState().sessionRestore && !usePermissionsStore.getState().isOpen
}

// Keep the React subtree and renderer alive. OpenTUI detaches useKeyboard
// and usePaste subscriptions when their context loses the key handler.
function PaneInput({ suspended, children }: { suspended: boolean; children: React.ReactNode }) {
  const context = useAppContext()
  const value = useMemo(() => suspended ? { ...context, keyHandler: null } : context, [context, suspended])
  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

// A hidden overlay keeps its view and original native focus, not its handlers.
function RetainedShellOverlay({ suspended, zIndex = 100, backgroundColor, children }: {
  suspended: boolean; zIndex?: number; backgroundColor: string; children: React.ReactNode
}) {
  const renderer = useRenderer()
  const root = useRef<BoxRenderable>(null)
  const previousFocus = useRef<Renderable | null>(null)
  useLayoutEffect(() => {
    if (suspended) {
      if (root.current?.hasFocusedDescendant) {
        previousFocus.current = renderer.currentFocusedRenderable
        previousFocus.current?.blur()
      }
    } else {
      const target = previousFocus.current
      previousFocus.current = null
      if (target && !target.isDestroyed) target.focus()
    }
  }, [renderer, suspended])
  return <box ref={root} visible={!suspended} position="absolute" top={0} left={0} width="100%" height="100%"
    zIndex={zIndex} backgroundColor={backgroundColor}>
    <PaneInput suspended={suspended}>{children}</PaneInput>
  </box>
}

export const Chat = ({
  headerContent,
  initialPrompt,
  peekInitialPrompt,
  claimInitialPrompt,
  startupIntent,
  agentId,
  fileTree,
  fileInventoryState,
  inputRef,

  continueChat,
  continueChatId,
  authStatus,
  initialMode,
  gitRoot,
  onSwitchToGitRoot,
  onWorkspaceResume,
  onWorkspaceSwitchRoot,
  onWorkspaceNewChat,
  workspaceRestore,
}: {
  headerContent: React.ReactNode
  initialPrompt: string | null
  peekInitialPrompt?: () => string | null
  claimInitialPrompt?: (prompt: string) => boolean
  startupIntent?: Pick<LaunchIntent, 'claimRecentChat' | 'claimWorkspaceLanding'>
  agentId?: string
  fileTree: FileTreeNode[]
  fileInventoryState?: 'loading' | 'loaded' | 'unavailable'
  inputRef: React.MutableRefObject<MultilineInputHandle | null>

  continueChat: boolean
  continueChatId?: string
  authStatus: AuthStatus
  initialMode?: AgentMode
  gitRoot?: string | null
  onSwitchToGitRoot?: () => void
  onWorkspaceResume?: (target: WorkspaceDraftTarget) => boolean
  onWorkspaceSwitchRoot?: (root: string, dock: DockProjectFence) => void | Promise<void>
  onWorkspaceNewChat?: (scope: string) => boolean
  workspaceRestore?: WorkspaceDraftTarget
}) => {
  const chrome = useWorkspaceChrome()
  const [forceFileOnlyMentions, setForceFileOnlyMentions] = useState(false)
  const [modelRoutePickerOpen, setModelRoutePickerOpen] = useState(false)
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false)
  const [activityNavigation, setActivityNavigation] = useState<ActivityNavigation | null>(null)
  const activityNavigationRef = useRef<ActivityNavigation | null>(null)
  const workspaceSwitching = useRef(false)
  const activityChatId = getCurrentChatId()
  const activityRoot = getProjectRoot()
  const agentActivity = activityNavigation?.chatId === activityChatId &&
    activityNavigation.cwd === activityRoot && activityNavigation.attachment === getAttachTarget()
    ? activityChatId : null
  const activityRoutes = agentActivity ? activityNavigation!.routes : NO_WORKSPACE_ROUTES
  const activityDestination = activityRoutes.at(-1)?.kind ?? 'activity'
  // Retain the two primary document panes even when Chat is maximized. Their
  // captured data is scoped to this exact session/backend and never serialized.
  const repositoryMounts = useRef({ chatId: activityChatId, cwd: activityRoot,
    attachment: getAttachTarget(), routes: [] as WorkspaceRoute[] })
  if (repositoryMounts.current.chatId !== activityChatId || repositoryMounts.current.cwd !== activityRoot ||
      repositoryMounts.current.attachment !== getAttachTarget())
    repositoryMounts.current = { chatId: activityChatId, cwd: activityRoot, attachment: getAttachTarget(), routes: [] }
  // Process custody is independent of this mount. Retain the viewport too when the same Chat goes Back.
  const viewKinds = ['files', 'changes', 'terminal', 'problems', 'workboard']
  for (const route of activityRoutes) {
    if (viewKinds.includes(route.kind) && !repositoryMounts.current.routes.some(item => item.kind === route.kind))
      repositoryMounts.current.routes.push({ kind: route.kind })
  }
  const mountedWorkspaceFrames = [...repositoryMounts.current.routes.filter(route => !activityRoutes.some(item => item.kind === route.kind)), ...activityRoutes]
  const agentActivityOpenRef = useRef(false)
  const [workspaceLeadNotice, setWorkspaceLeadNotice] = useState<string>()
  const [composerNotice, setComposerNotice] = useState<string>()
  const [editorDispositionOpen, setEditorDispositionOpen] = useState(false)
  const dirtyEditorPathsRef = useRef(new Set<string>())
  const [dirtyEditorPaths, setDirtyEditorPaths] = useState<Set<string>>(() => new Set())
  const onEditorDirtyChange = useEvent((path: string, dirty: boolean) => {
    if (dirtyEditorPathsRef.current.has(path) === dirty) return
    const next = new Set(dirtyEditorPathsRef.current)
    if (dirty) next.add(path)
    else next.delete(path)
    dirtyEditorPathsRef.current = next
    setDirtyEditorPaths(next)
  })
  const [promptHistoryOpen, setPromptHistoryOpen] = useState(false)
  const [queueScreenOpen, setQueueScreenOpen] = useState(false)
  const queueScreenOpenRef = useRef(false)
  const [attachmentManagerOpen, setAttachmentManagerOpen] = useState(false)
  const attachmentManagerOpenRef = useRef(false)
  const [modeMenuOpen, setModeMenuOpen] = useState(false)
  const modeMenuOpenRef = useRef(false)
  const readerRequest = useOutputReaderStore((state) => state.request)
  const permissionsOpen = usePermissionsStore((state) => state.isOpen)
  const sessionRestore = useChatStore((state) => state.sessionRestore)
  const askUserState = useChatStore((state) => state.askUserState)
  const [providerPickerOpen, setProviderPickerOpen] = useState(false)
  const [providerSetup, setProviderSetup] = useState<{ draft: ProviderSetupDraft; scope?: ProviderConfigEditScope } | null>(null)
  const [providerEdit, setProviderEdit] = useState<{ intent: ProviderEditIntent; scope?: ProviderConfigEditScope } | null>(null)
  const [codexSetupScope, setCodexSetupScope] = useState<ProviderConfigEditScope>()
  const [setupNoticeDismissed, dismissSetupNotice] = useState(false)
  const inputMode = useChatStore((state) => state.inputMode)
  const setInputMode = useChatStore((state) => state.setInputMode)
  const providerFlowOpen = providerPickerOpen || providerSetup !== null || providerEdit !== null || inputMode === 'connect:chatgpt'
  const [planSessionPickerCommand, setPlanSessionPickerCommand] = useState<
    string | null
  >(null)
  const reviewPaneOpen = useReviewStore((state) => state.reviewMode)
  const outerViewport = useTerminalDimensions()
  const primaryDestination = activityRoutes.length === 0 ? 'chat'
    : activityDestination === 'files' || activityDestination === 'changes' ? activityDestination : 'other'
  const workspacePreempted = !!askUserState || permissionsOpen || !!sessionRestore
  const shellLayout = useWorkspaceShellLayout(outerViewport.terminalWidth, outerViewport.terminalHeight,
    workspacePreempted ? 'chat' : primaryDestination)
  // Questions, review and the mode menu live inside Chat. The other panels
  // have their own input scope outside the retained Chat subtree.
  const shellModalOpen = editorDispositionOpen || !!readerRequest || queueScreenOpen ||
    attachmentManagerOpen || commandPaletteOpen || promptHistoryOpen || modelRoutePickerOpen ||
    providerFlowOpen || !!planSessionPickerCommand || !!sessionRestore
  const workspaceFocus = resolveWorkspaceFocus({ question: !!askUserState, approval: permissionsOpen,
    modal: shellModalOpen || modeMenuOpen || reviewPaneOpen,
    route: !!agentActivity, pane: activityNavigation?.focus ?? 'content', docked: shellLayout.docked })
  const chatInputSuspended = workspaceFocus === 'content' || workspaceFocus === 'approval' ||
    (workspaceFocus === 'modal' && shellModalOpen)
  const workspaceOwnsInput = workspaceFocus !== 'chat'
  const workspaceFocusRef = useRef(workspaceFocus)
  workspaceFocusRef.current = workspaceFocus
  const transcriptHeaderRef = useRef<BoxRenderable | null>(null)
  const [transcriptTarget, setTranscriptTarget] = useState<{
    messageId: string
    token: number
  } | null>(null)
  const [unreadUpdates, setUnreadUpdates] = useState(0)
  const observedUpdates = useRef<Set<string> | null>(null)
  const wasReading = useRef(false)
  useLayoutEffect(() => {
    if (
      readerRequest ||
      queueScreenOpen ||
      attachmentManagerOpen ||
      workspaceOwnsInput ||
      permissionsOpen
    ) {
      useChatStore.getState().setInputFocused(false)
      wasReading.current = true
    } else if (wasReading.current) {
      wasReading.current = false
      useChatStore.getState().setInputFocused(true)
      inputRef.current?.focus()
    }
  }, [
    readerRequest,
    queueScreenOpen,
    attachmentManagerOpen,
    workspaceOwnsInput,
    permissionsOpen,
    inputRef,
  ])
  useEffect(() => () => usePermissionsStore.getState().close(), [])
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null)
  const editOriginDraft = useRef<{
    input: InputValue
    attachments: PendingAttachment[]
  } | null>(null)
  const restoreEditDraft = useEvent(() => {
    const saved = editOriginDraft.current
    editOriginDraft.current = null
    setEditingMessageId(null)
    if (!saved) return
    const store = useChatStore.getState()
    store.setInputValue(saved.input)
    store.setInputFocused(true)
    const identity = (attachment: PendingAttachment) =>
      attachment.kind === 'image' ? attachment.path : attachment.id
    const existing = new Set(store.pendingAttachments.map(identity))
    for (const attachment of saved.attachments) {
      if (!existing.has(identity(attachment)))
        store.addPendingAttachment(attachment)
    }
    inputRef.current?.focus()
  })


  const { validate: validateAgents } = useAgentValidation()

  // Subscribe to ask_user bridge to trigger form display
  useAskUserBridge()

  // Get chat state from extracted hook
  const {
    inputValue,
    cursorPosition,
    lastEditDueToNav,
    setInputValue,
    inputFocused,
    setInputFocused,
    slashSelectedIndex,
    setSlashSelectedIndex,
    agentSelectedIndex,
    setAgentSelectedIndex,
    focusedAgentId,
    setFocusedAgentId,
    messages,
    setMessages,
    agentMode: selectedAgentMode,
    setAgentMode,
    toggleAgentMode,
    isRetrying,
    pendingBashMessages,
    refs: {
      activeAgentStreamsRef,
      isChainInProgressRef,
      activeSubagentsRef,
      abortControllerRef,
      sendMessageRef,
    },
  } = useChatState()

  const attachTarget = getAttachTarget()
  const attachedBackend = attachTarget !== undefined
  // DEFAULT is only the unqualified client request on ACP. It is never
  // displayed as the remote run's authority or taken from saved mode state.
  const agentMode = attachedBackend ? 'DEFAULT' : selectedAgentMode
  const lastMessageMode = useChatStore((state) => state.lastMessageMode)
  const { statusMessage } = useClipboard()
  const activeTodoList = useMemo(() => getActiveTodoList(messages), [messages])

  // A launcher-requested PLAN must be visible before the composer can submit.
  useLayoutEffect(() => {
    if (!attachedBackend && initialMode) {
      setAgentMode(initialMode)
    }
  }, [attachedBackend, initialMode, setAgentMode])

  // Boot-window keystroke replay: main() captures stdin bytes typed before the
  // renderer existed (see utils/early-input-capture.ts) and stops the capture
  // just before creating the renderer, so this is the first component that can
  // receive them. consumeCapturedEarlyInput() is a one-shot TAKE — the module
  // clears its text when it hands it over — so a Chat remount (chatKey change)
  // can never replay the same text twice, and when there is nothing to replay
  // it returns undefined and this effect is a no-op.
  //
  // APPEND only, and deliberately NOT submitted: the user typed this text
  // before the input was live, so it belongs in the input box exactly where
  // they left it. This stays independent of the initialPrompt auto-submit flow
  // in use-chat-input.ts — that flow submits the CLI-flag prompt on its own
  // timer and does not read the input value, so the two never interact.
  //
  // lastEditDueToNav stays false: the append is a plain text edit, so the
  // history-navigation guards in use-chat-input treat it as user typing.
  useEffect(() => {
    const captured = consumeCapturedEarlyInput()
    if (captured) {
      setInputValue((prev) => ({
        text: prev.text + captured,
        cursorPosition: prev.text.length + captured.length,
        lastEditDueToNav: false,
      }))
    }
  }, [setInputValue])

  // Additional selector for active agent types to derive phase-aware status labels
  const activeAgentTypes = useChatStore((state) => state.activeAgentTypes)

  // Use extracted chat messages hook for message tree and pagination
  const {
    messageTree,
    topLevelMessages,
    visibleTopLevelMessages,
    hiddenMessageCount,
    handleCollapseToggle,
    isUserCollapsing,
    handleLoadPreviousMessages,
    handleToggleAll,
    revealMessage,
  } = useChatMessages({ messages, setMessages })

  // Use extracted UI hook for scroll, terminal dimensions, and theme
  const {
    scrollRef,
    attachScrollbox,
    scrollToLatest,
    scrollUp,
    scrollDown,
    adjustScrollTop,
    isAtBottomNow,
    scrollIntentRef,
    pauseFollowing,
    appliedScrollboxProps,
    isAtBottom,
    hasOverflow,
    terminalWidth,
    terminalHeight,
    separatorWidth,
    messageAvailableWidth,
    isCompactHeight,
    isNarrowWidth,
    theme,
    markdownPalette,
  } = useChatUI({
    isUserCollapsing,
    viewport: { width: shellLayout.chatWidth, height: shellLayout.contentHeight },
    readingPaused:
      readerRequest !== null ||
      workspaceOwnsInput ||
      queueScreenOpen ||
      attachmentManagerOpen ||
      permissionsOpen,
  })
  const conversationControls = useConversationControls({
    scrollRef,
    enabled: () =>
      !agentActivityOpenRef.current &&
      !modeMenuOpenRef.current &&
      !attachmentManagerOpenRef.current &&
      !usePermissionsStore.getState().isOpen &&
      useOutputReaderStore.getState().request === null &&
      !queueScreenOpen &&
      !commandPaletteOpen &&
      !promptHistoryOpen &&
      !modelRoutePickerOpen &&
      !providerFlowOpen &&
      !askUserState &&
      !reviewMode,
    onEnter: () => {
      setInputFocused(false)
      pauseFollowing()
    },
    onLeave: () => {
      setInputFocused(true)
      inputRef.current?.focus()
    },
    onCommands: () => setCommandPaletteOpen(true),
    composerHasFocus: () => inputRef.current?.hasFocus?.() ?? true,
  })

  // P1-T9: the agent/skill registries load asynchronously after startup
  // (services/deferred-registries). The reads below happen once at mount, so
  // re-run them when the deferred loads settle — without this gate the
  // slash-command skill suggestions and the local agent list would observe
  // the (still-empty) registries and stay empty for the whole session.
  const [registriesLoaded, setRegistriesLoaded] = useState(false)
  useEffect(() => {
    let cancelled = false
    void whenRegistriesReady().then(() => {
      if (!cancelled) setRegistriesLoaded(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const localDefinitions = useMemo(
    () => attachedBackend ? [] : loadAgentDefinitions(),
    [attachedBackend, registriesLoaded],
  )
  const localAdmission = useMemo(
    () => attachedBackend ? undefined : resolveLocalRunAdmission(agentMode, agentId, localDefinitions),
    [attachedBackend, agentId, agentMode, localDefinitions],
  )
  const modeNotice = attachedBackend ? ATTACHED_MODE_NOTICE
    : (agentMode === 'PLAN' || agentId === AGENT_MODE_TO_ID.PLAN) && !registriesLoaded
      ? 'PLAN pending · Checking the root definition'
      : localAdmission?.ok === false ? localAdmission.reason
      : localAdmission?.mode === 'PLAN' && agentMode !== 'PLAN'
        ? 'Selected root runs in PLAN · Read-only'
        : undefined
  const localAgents = useMemo(
    () => loadAdmittedMentionAgents(localAdmission, localDefinitions),
    [localAdmission, localDefinitions],
  )
  const menuProjectRoot = attachedBackend ? undefined : (getProjectRoot() || process.cwd())
  const routingRevision = useSyncExternalStore(subscribeToModelRouting, getModelRoutingRevision)
  const getAgentMentionDescriptions = useCallback(() => {
    // ACP owns its own roster and routes. Without host evidence, only file
    // mentions are available; local configuration cannot speak for the host.
    if (!menuProjectRoot) return new Map<string, string>()
    const inspect = createLocalAgentRouteInspector(menuProjectRoot)
    const byId = new Map(localDefinitions.map((definition) => [definition.id, definition]))
    return new Map(localAgents.map(({ id }) => [id, formatAgentRouteReadiness(inspect(byId.get(id)))]))
  }, [menuProjectRoot, localDefinitions, localAgents, routingRevision])

  // Get loaded skills for slash commands (re-read once the deferred
  // registry loads settle — see the registriesLoaded gate above).
  const loadedSkills = useMemo(() => getLoadedSkills(), [registriesLoaded])

  // Merge skill commands and game-dev preset commands into the slash command list
  const filteredSlashCommands = useMemo(() => {
    const allCommands = getSlashCommandsWithSkills(loadedSkills, fileTree)
    return allCommands
  }, [loadedSkills, fileTree])

  const {
    slashContext,
    mentionContext,
    slashMatches,
    agentMatches,
    fileMatches,
    slashSuggestionItems,
    agentSuggestionItems,
    fileSuggestionItems,
    fileSuggestionStatus,
    retryFileSuggestions,
  } = useSuggestionEngine({
    disableAgentSuggestions: forceFileOnlyMentions || inputMode !== 'default',
    inputValue: inputMode === 'bash' ? '' : inputValue,
    cursorPosition,
    slashCommands: filteredSlashCommands,
    localAgents,
    getAgentDescriptions: getAgentMentionDescriptions,
    fileTree,
    currentAgentMode: agentMode,
  })

  useEffect(() => {
    if (!mentionContext.active) {
      setForceFileOnlyMentions(false)
    }
  }, [mentionContext.active])

  // Track when slash menu is activated
  const prevSlashActiveRef = useRef(false)
  useEffect(() => {
    if (slashContext.active && !prevSlashActiveRef.current) {
      trackEvent(AnalyticsEvent.SLASH_MENU_ACTIVATED, {
        queryLength: slashContext.query.length,
        matchCount: slashMatches.length,
        inputLength: inputValue.length,
      })
    }
    prevSlashActiveRef.current = slashContext.active
  }, [
    slashContext.active,
    slashContext.query,
    slashMatches.length,
    inputValue.length,
  ])

  // Reset suggestion menu indexes when context changes
  useEffect(() => {
    if (!slashContext.active) {
      setSlashSelectedIndex(0)
      return
    }
    setSlashSelectedIndex(0)
  }, [slashContext.active, slashContext.query, setSlashSelectedIndex])

  useEffect(() => {
    if (slashMatches.length > 0 && slashSelectedIndex >= slashMatches.length) {
      setSlashSelectedIndex(slashMatches.length - 1)
    }
    if (slashMatches.length === 0 && slashSelectedIndex !== 0) {
      setSlashSelectedIndex(0)
    }
  }, [slashMatches.length, slashSelectedIndex, setSlashSelectedIndex])

  useEffect(() => {
    if (!mentionContext.active) {
      setAgentSelectedIndex(0)
      return
    }
    setAgentSelectedIndex(0)
  }, [mentionContext.active, mentionContext.query, setAgentSelectedIndex])

  useEffect(() => {
    const totalMatches = agentMatches.length + fileMatches.length
    if (totalMatches > 0 && agentSelectedIndex >= totalMatches) {
      setAgentSelectedIndex(totalMatches - 1)
    }
    if (totalMatches === 0 && agentSelectedIndex !== 0) {
      setAgentSelectedIndex(0)
    }
  }, [
    agentMatches.length,
    fileMatches.length,
    agentSelectedIndex,
    setAgentSelectedIndex,
  ])

  const openFileMenuWithTab = useCallback(() => {
    const safeCursor = Math.max(0, Math.min(cursorPosition, inputValue.length))

    let wordStart = safeCursor
    while (wordStart > 0 && !/\s/.test(inputValue[wordStart - 1])) {
      wordStart--
    }

    const before = inputValue.slice(0, wordStart)
    const wordAtCursor = inputValue.slice(wordStart, safeCursor)
    const after = inputValue.slice(safeCursor)
    const mentionWord = wordAtCursor.startsWith('@')
      ? wordAtCursor
      : `@${wordAtCursor}`

    const text = `${before}${mentionWord}${after}`
    const nextCursor = before.length + mentionWord.length

    setInputValue({
      text,
      cursorPosition: nextCursor,
      lastEditDueToNav: false,
    })
    setForceFileOnlyMentions(true)
  }, [cursorPosition, inputValue, setInputValue])

  const { saveToHistory, navigateUp, navigateDown, resetHistoryNavigation } =
    useInputHistory(inputValue, setInputValue, { inputMode, setInputMode })

  // Use extracted streaming hook for connection, timer, queue, and exit handling
  const {
    isConnected,
    showReconnectionMessage,
    mainAgentTimer,
    timerStartTime,
    streamStatus,
    isWaitingForResponse,
    isStreaming,
    setStreamStatus,
    queuedMessages,
    queuePaused,
    streamMessageIdRef,
    queueError,
    queueAttachmentNotice,
    hasQueuedAttachmentReads,
    attachmentRemovalCount,
    getQueuedAttachmentRevision,
    updateQueuedAttachment,
    cancelQueuedAttachmentRetry,
    removeQueuedAttachment,
    undoQueuedAttachmentRemoval,
    queueRemovalCount,
    hasQueuedReview,
    cancelQueuedMessages,
    updateQueuedMessage,
    removeQueuedMessage,
    moveQueuedMessage,
    undoQueueRemoval,
    addToQueue,
    parkRejectedPrompt,
    stopStreaming,
    setCanProcessQueue,
    pauseQueue,
    interruptStreaming,
    resumeQueue,
    clearQueue,
    isQueuePausedRef,
    isProcessingQueueRef,
    queuedCount,
    shouldShowQueuePreview,
    queuePreviewTitle,
    pausedQueueText,
    inputPlaceholder,
    handleCtrlC,
    getPromptTurnState,
    nextCtrlCWillExit,
  } = useChatStreaming({
    agentMode,
    inputValue,
    setInputValue,
    terminalWidth,
    separatorWidth,
    isChainInProgressRef,
    activeAgentStreamsRef,
    sendMessageRef,
  })

  // Exit-path queue drain (reliability finding exit-handler-drops-queued-prompts):
  // the Ctrl-C/SIGINT path exits through use-exit-handler, which has no
  // access to the queue; register the same drain the /exit command runs so
  // prompts queued during an active stream persist to session history
  // instead of being dropped on that path too. The drain body lives in
  // hooks/helpers/exit-queue-drain.ts so its partial-failure semantics stay
  // unit-testable.
  useEffect(() => {
    setExitStreamSignal(() => abortControllerRef.current?.signal)
    setQueuedPromptDrain(
      createQueuedPromptDrainer({
        pushMessageSnapshot: () =>
          useChatStore.getState().pushMessageSnapshot(),
        clearQueue,
        saveToHistory,
      }),
    )
    return () => {
      setExitStreamSignal(undefined)
      setQueuedPromptDrain(undefined)
    }
  }, [clearQueue, saveToHistory, abortControllerRef])

  // M4.3: Context-window usage for the status bar (updated via context_window
  // PrintModeEvent from the agent runtime).
  // Canonical shape (StatusBarContextUsage): its optional
  // `compactionTriggerTokens` is only present once the runtime reports its
  // model-aware compaction trigger budget on the context_window event.
  const [contextWindowUsage, setContextWindowUsage] =
    useState<StatusBarContextUsage | null>(null)

  // Accumulated context-compaction notice for the turn in progress (reset to
  // null when a new run starts, inside useSendMessage). Drives the status-bar
  // compaction chip.
  const [compactionNotice, setCompactionNotice] =
    useState<CompactionNotice | null>(null)

  // M9.3: Session-cost accumulator (sum of per-turn cost in cents from
  // onTotalCost callbacks). Model name + git diff-stats for the status bar.
  const [sessionCostCents, setSessionCostCents] = useState<number>(0)
  const [diffStats, setDiffStats] = useState<DiffStats | null>(null)
  const [indexStatus, setIndexStatus] = useState<IndexStatusPeek>(null)

  // Present the configured route distinctly from observed usage: a failover
  // request need not have used the selected route or its configured effort.
  const composerModel = useComposerModel(
    agentMode,
    `${modelRoutePickerOpen}:${providerFlowOpen}:${registriesLoaded}`,
    agentId,
  )
  const modelName = displayModelId(composerModel?.route) ?? null
  const setupNeeded = useMemo(() => {
    if (!menuProjectRoot || !localAdmission?.ok || providerFlowOpen || setupNoticeDismissed) return false
    const { agent } = localAdmission
    const definition = typeof agent === 'string' ? localDefinitions.findLast(({ id }) => id === agent) : agent
    if (!definition) return false
    const readiness = createLocalAgentRouteInspector(menuProjectRoot)(definition)
    return readiness.status === 'unavailable' || readiness.reason === 'configuration-unavailable'
  }, [menuProjectRoot, localAdmission, localDefinitions, providerFlowOpen, setupNoticeDismissed, routingRevision, modelRoutePickerOpen])
  const workspaceGit = useComposerGitContext(attachedBackend ? null : activityRoot, isStreaming)
  const usageSessionId = useChatStore((state) => state.chatSessionId)
  const composerUsage = useComposerUsage(usageSessionId)

  // Current isStreaming value, readable from the effects below so they do
  // not have to re-subscribe when it changes.
  const isStreamingRef = useRef(false)

  // Poll git diff stats: on mount and periodically while idle. The git call
  // runs off the render thread (getDiffStatsAsync). A per-effect AbortController
  // + cancelled flag ensures a late-resolving result after unmount does not
  // call setState, and only the latest in-flight refresh wins. The interval
  // callback is a no-op while isStreaming is true, so no git subprocess is
  // forked on the streaming hot path; the falling-edge effect below refreshes
  // exactly once when the stream completes.
  //
  // Streaming-path spawn count, before → after (the streaming half is
  // pinned by shouldSpawnDiffStatsForStreamingTransition below; counting
  // getDiffStatsAsync invocations while a stream is active verifies the
  // rest): a stream that holds isStreaming true for T seconds previously
  // forked floor(T / 10) extra git subprocesses from this interval, on top
  // of the one per falling edge — e.g. a 60s stream forked ≥6 spawns during
  // streaming plus 1 after, vs exactly 1 spawn (after) now.
  useEffect(() => {
    const cwd = getProjectRoot() ?? process.cwd()
    let cancelled = false
    const controller = new AbortController()
    const refresh = () => {
      if (isStreamingRef.current) return
      getDiffStatsAsync({ cwd, signal: controller.signal })
        .then((stats) => {
          if (!cancelled) setDiffStats(stats)
        })
        .catch(() => {})
    }
    refresh()
    const interval = setInterval(refresh, 10_000)
    return () => {
      cancelled = true
      controller.abort()
      clearInterval(interval)
    }
  }, [])
  // Refresh diff stats only on the falling edge of isStreaming (stream just
  // completed) via the pinned shouldSpawnDiffStatsForStreamingTransition
  // predicate. The shared ref doubles as the previous-value tracker, so the
  // rising edge still does not spawn — and then immediately abort — a
  // subprocess.
  useEffect(() => {
    const wasStreaming = isStreamingRef.current
    isStreamingRef.current = isStreaming
    if (
      !shouldSpawnDiffStatsForStreamingTransition(wasStreaming, isStreaming)
    ) {
      return
    }
    const cwd = getProjectRoot() ?? process.cwd()
    let cancelled = false
    const controller = new AbortController()
    getDiffStatsAsync({ cwd, signal: controller.signal })
      .then((stats) => {
        if (!cancelled) setDiffStats(stats)
      })
      .catch(() => {})
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [isStreaming])

  // Peek index status from the existing singleton (~2s). Background
  // maintenance owns refresh scheduling; UI status reads stay read-only.
  // Keep failures visible during long streams. Attached sessions must not
  // display the local checkout's state.
  useEffect(() => {
    if (attachedBackend) {
      setIndexStatus(null)
      return
    }
    const refresh = () => setIndexStatus(peekIndexStatus())
    refresh()
    const interval = setInterval(refresh, 2_000)
    return () => clearInterval(interval)
  }, [attachedBackend])

  // When streaming completes, flush any pending bash commands into history (ghost mode only)
  // Non-ghost mode commands are already in history and will be cleared when user sends next message
  useEffect(() => {
    if (
      !isStreaming &&
      !streamMessageIdRef.current &&
      !isChainInProgressRef.current &&
      pendingBashMessages.length > 0
    ) {
      // Only flush ghost mode commands (those not already added to history) to UI
      const ghostModeMessages = pendingBashMessages.filter(
        (msg) => !msg.isRunning && !msg.addedToHistory,
      )

      // Add ghost mode messages to UI history
      for (const msg of ghostModeMessages) {
        addBashMessageToHistory({
          command: msg.command,
          stdout: msg.stdout,
          stderr: msg.stderr ?? null,
          exitCode: msg.exitCode,
          cwd: msg.cwd || process.cwd(),
          setMessages,
        })
      }

      // Mark ghost mode messages as added to history (so they don't show as ghost UI)
      // but keep them in pendingBashMessages so they get sent to LLM with next user message
      if (ghostModeMessages.length > 0) {
        const ghostIds = new Set(ghostModeMessages.map((m) => m.id))
        useChatStore.setState((state) => ({
          pendingBashMessages: state.pendingBashMessages.map((m) =>
            ghostIds.has(m.id) ? { ...m, addedToHistory: true } : m,
          ),
        }))
      }
    }
  }, [isStreaming, pendingBashMessages, setMessages])

  const {
    sendMessage,
    clearMessages,
    retryRestore,
    cancelRestore,
    isInitialPromptReady,
    getSteeringTurnId,
    getDetachedTurns,
    activityRevision,
    canSteerRun,
    steerRun,
  } = useSendMessage({
    inputRef,
    activeSubagentsRef,
    isChainInProgressRef,
    setStreamStatus,
    setContextWindowUsage,
    setCompactionNotice,
    setCanProcessQueue,
    abortControllerRef,
    agentId,
    onBeforeMessageSend: validateAgents,
    mainAgentTimer,
    scrollToLatest: (options) => {
      if (isProcessingQueueRef.current && !isAtBottomNow()) return
      scrollToLatest(options)
    },
    onTotalCost: (costCents) => setSessionCostCents((prev) => prev + costCents),
    onTimerEvent: () => {},
    isQueuePausedRef,
    pauseQueue,
    continueChat,
    continueChatId,
    claimRecentChat: startupIntent?.claimRecentChat,
  })

  const workspaceRoot = activityRoot
  const workspaceScope = useMemo(() => {
    try { return worktreeScope(workspaceRoot) } catch { return undefined }
  }, [workspaceRoot, activityChatId, workspaceRestore])
  const workspaceViewScope = workspaceSelectionScope(workspaceScope ?? workspaceRoot, attachTarget?.socketPath)
  const activityScope = workspaceActivityScope(workspaceViewScope, activityChatId)
  const [composerState, setComposerState] = useState(() => ({
    scope: activityScope,
    destination: workspaceNavigation.composerDestination(activityScope),
  }))
  const composerDestination = composerState.scope === activityScope
    ? composerState.destination
    : ({ kind: 'session' } as const)
  useEffect(() => {
    setComposerState({ scope: activityScope, destination: workspaceNavigation.composerDestination(activityScope) })
  }, [activityScope])
  const setComposerDestination = useCallback((destination: ComposerDestination) => {
    workspaceNavigation.setComposerDestination(activityScope, destination)
    setComposerState({ scope: activityScope, destination })
  }, [activityScope])
  const viewedAssignmentResults = useMemo(() => new Set<string>(), [activityScope])
  const [activityTarget, setActivityTarget] = useState<AgentActivityTarget>()
  const [activityTurnLimit, setActivityTurnLimit] = useState<number>()
  const [followActivityTarget, setFollowActivityTarget] = useState(false)
  const [activitySelection, setActivitySelection] = useState<{ scope: string; key: string | null }>()
  const readActivityDrafts = useCallback(() => workspaceNavigation.activityDrafts(activityScope), [activityScope])
  const activityDrafts = useSyncExternalStore(workspaceNavigation.subscribeActivityDrafts, readActivityDrafts)
  const setActivityDrafts = useCallback((update: ActivityDrafts | ((drafts: ActivityDrafts) => ActivityDrafts)) => {
    workspaceNavigation.updateActivityDrafts(activityScope, typeof update === 'function' ? update : () => update)
  }, [activityScope])
  const [workspaceSaved, setWorkspaceSaved] = useState<{ scope: string; rows: ChatHistoryEntry[]; notice?: string }>()
  useEffect(() => {
    if (!['workspace', 'history', 'jobs', 'workboard'].includes(activityDestination) || !agentActivity || !workspaceScope || attachedBackend) return
    const abort = new AbortController()
    const { signal } = abort
    const scope = workspaceScope
    setWorkspaceSaved((old) => ({ scope, rows: old?.scope === scope ? old.rows : [], notice: 'Loading scoped saved sessions…' }))
    let notice: string | undefined
    void getAllChatsAsync(64, signal, undefined, undefined, ({ state, omitted }) => {
      notice = state === 'unavailable' ? 'Saved session index is unavailable.' : state === 'partial' ? `Saved sessions: ${omitted ?? 0} omitted.` : undefined
    }).then((rows) => {
      if (!signal.aborted && getProjectRoot() === workspaceRoot) setWorkspaceSaved({ scope, rows, notice: notice ?? (!rows.length ? 'No saved sessions yet.' : undefined) })
    })
    return () => abort.abort()
  }, [activityDestination, agentActivity, workspaceScope, workspaceRoot, attachedBackend])
  useLayoutEffect(() => {
    if (!workspaceRestore || workspaceRestore.view || attachedBackend || sessionRestore || activityChatId !== workspaceRestore.chatId || workspaceScope !== workspaceRestore.scope) return
    const state = useChatStore.getState()
    if (state.inputValue || state.pendingAttachments.length) return
    const draft = workspaceNavigation.takeDraft(workspaceRestore)
    if (draft) state.setInputValue(draft.input, draft.attachments)
  }, [workspaceRestore, attachedBackend, sessionRestore, activityChatId, workspaceScope])
  const workspaceRunOutcome = useChatStore((state) => state.runState?.runOutcome?.termination)
  const workspaceAcceptance = useChatStore((state) => state.runState?.taskAcceptance?.status)
  const browsingWorkspace = activityRoutes.some(({ kind }) => kind === 'workspace')
  const watchedAttachedTurn = useRef<string | undefined>(undefined)
  const attachedRunInProgress = attachedBackend && isStreaming && getSteeringTurnId() !== null
  useEffect(() => {
    if (attachedRunInProgress) watchedAttachedTurn.current = activityScope
  }, [activityScope, attachedRunInProgress])
  const servedActivity = useServedActivity(
    attachedBackend && sessionRestore === null &&
      (attachedRunInProgress || watchedAttachedTurn.current === activityScope ||
        (agentActivity !== null && (activityDestination === 'activity' || activityDestination === 'coordination'))),
    true,
  )
  const [checkpointRefresh, refreshCheckpoint] = useState(0)
  const [workspaceRecoveryNotice, setWorkspaceRecoveryNotice] = useState<string>()
  const recoveryRequest = useRef<AbortController | undefined>(undefined)
  const checkpointOpen = attachedBackend && agentActivity !== null && activityDestination === 'workspace' && sessionRestore === null
  const workspaceCheckpoint = useWorkspaceCheckpoint(checkpointOpen, checkpointRefresh)
  useLayoutEffect(() => {
    if (!checkpointOpen) return
    return () => {
      recoveryRequest.current?.abort()
      recoveryRequest.current = undefined
    }
  }, [checkpointOpen, attachTarget, workspaceRoot, activityChatId])
  const jobsRoot = agentActivity && activityRoutes.some(({ kind }) => kind === 'jobs') ? workspaceRoot : null
  const workspaceJobs = useMemo(() => {
    if (!jobsRoot) return {}
    if (attachTarget) {
      return { served: {
        cwd: jobsRoot,
        existingOnly: browsingWorkspace,
        isCurrent: () => getCurrentChatId() === activityChatId && getProjectRoot() === jobsRoot && getAttachTarget() === attachTarget,
        getBackend: async () => (await getCodebuffClient()).backend,
      } }
    }
    try {
      const jobs = openLocalWorkspaceJobs(jobsRoot)
      if (!hasStandaloneCoordination()) return { jobs }
      const client = sharedWorktreeJobsClient(jobsRoot, undefined, true)
      return { jobs, shared: true, release: () => client.close(), served: {
        cwd: jobsRoot,
        isCurrent: () => getCurrentChatId() === activityChatId && getProjectRoot() === jobsRoot && !getAttachTarget(),
        getBackend: async () => client,
      } }
    } catch { return { unavailable: 'The current workspace is unavailable.' } }
  }, [jobsRoot, attachTarget, activityChatId, browsingWorkspace])
  useEffect(() => () => { void workspaceJobs.release?.() }, [workspaceJobs])
  const localActivity = useMemo(() => {
    if (attachedBackend && !activityTarget) return []
    return projectLocalActivity(topLevelMessages, getSteeringTurnId(), getDetachedTurns(), isStreaming, {
      legacyChildren: messageTree,
      turnLimit: agentActivity ? activityTurnLimit : undefined,
      revealTurnId: activityTarget?.turnId,
    })
  }, [agentActivity, attachedBackend, topLevelMessages, messageTree, activityRevision, isStreaming, getSteeringTurnId,
    getDetachedTurns, activityTurnLimit, activityTarget])
  const targetMatches = (row: (typeof localActivity)[number]) => row.turnId === activityTarget?.turnId &&
    (row.agentId === activityTarget?.agentId || (activityTarget?.spawnToolCallId !== undefined &&
      row.spawnToolCallId === activityTarget.spawnToolCallId && row.spawnIndex === activityTarget.spawnIndex))
  const localTarget = activityTarget ? localActivity.find(targetMatches) : undefined
  const servedTarget = attachedBackend && localTarget
    ? findServedActivityTarget(servedActivity.rows, localTarget)
    : undefined
  const linkedRow = servedTarget ?? localTarget
  const activityRows = attachedBackend
    ? localTarget && !servedTarget
      ? [...servedActivity.rows, ...localActivity.filter(({ turnId }) => turnId === localTarget.turnId &&
        !servedActivity.rows.some((row) => row.turnId === turnId)).map((row) => ({ ...row, capturedOnly: true, steerable: false }))]
      : servedActivity.rows
    : localActivity
  const agentStatus = activityComposerSummary(attachedBackend ? servedActivity.rows : localActivity)
  const hasEarlierAgents = useMemo(() => {
    if (attachedBackend || !agentActivity) return false
    const shown = new Set(localActivity.map(({ turnId }) => turnId))
    return topLevelMessages.some((message) => (isLocalActivityTurn(message) ||
      (message.variant === 'ai' && messageTree.has(message.id))) && !shown.has(message.id))
  }, [attachedBackend, agentActivity, localActivity, topLevelMessages, messageTree])
  const coordination = useCoordinationActivity({
    attached: attachedBackend,
    interested: isStreaming || (agentActivity !== null && (!attachedBackend ||
      activityDestination !== 'workspace' || workspaceCheckpoint?.freshness === 'live')),
    restoring: sessionRestore !== null,
    existingOnly: true,
  })
  const managedLead = !attachedBackend && coordination.canObserve && !coordination.error && coordination.snapshot?.role === 'lead'
    ? coordination.snapshot.id : undefined
  const isAuthenticatedManagedReader = useEvent((cwd: string, lead: string) =>
    !attachedBackend && cwd === workspaceRoot && lead === managedLead && coordination.canObserve && !coordination.error &&
    coordination.snapshot?.id === lead && coordination.snapshot.role === 'lead' &&
    getCurrentChatId() === activityChatId && getProjectRoot() === cwd && !getAttachTarget())
  const isManagedOperator = useEvent((cwd: string, lead: string) => {
    const state = useChatStore.getState()
    return cwd === workspaceRoot && lead === managedLead && coordination.canLink &&
      readActivityNavigation()?.routes.at(-1)?.kind === 'managed' &&
      getCurrentChatId() === activityChatId && getProjectRoot() === cwd && !getAttachTarget() &&
      !state.askUserState && !state.sessionRestore && !usePermissionsStore.getState().isOpen
  })
  const managed = useManagedWorkspaceWorkers(
    workspaceRoot, managedLead, activityRoutes.length > 0, isManagedOperator, isAuthenticatedManagedReader,
  )
  const managedWorkerControls = !!managed && managed.freshness !== 'unsupported' && coordination.canLink && !coordination.error
  const selectedActivityKey = activitySelection?.scope === activityScope && activitySelection.key !== null
    ? activitySelection.key
    : workspaceNavigation.selection(activityScope)
  const selectedGuidanceRow = selectedActivityKey
    ? activityRows.find((row) =>
        activityTargetKey(row.turnId, row.agentId) === selectedActivityKey && row.turnId !== null)
    : undefined
  const selectedGuidanceAvailable = !!selectedGuidanceRow && (attachedBackend
    ? servedActivity.canSteer(selectedGuidanceRow.turnId!, selectedGuidanceRow.agentId)
    : canSteerRun(selectedGuidanceRow.turnId!, selectedGuidanceRow.agentId))
  const cycleComposerDestination = useEvent(() => {
    const candidates: ComposerDestination[] = [{ kind: 'session' }]
    if (managedLead) candidates.push({ kind: 'lead', chatId: managedLead })
    if (selectedGuidanceAvailable && selectedGuidanceRow?.turnId) {
      candidates.push({
        kind: 'guidance', turnId: selectedGuidanceRow.turnId, agentId: selectedGuidanceRow.agentId,
      })
    }
    const currentKey = JSON.stringify(composerDestination)
    const current = candidates.findIndex((candidate) => JSON.stringify(candidate) === currentKey)
    setComposerNotice(undefined)
    setComposerDestination(candidates[(current + 1) % candidates.length]!)
  })
  const composerDestinationLabel = composerDestination.kind === 'session' ? 'Session'
    : composerDestination.kind === 'lead' ? managedLead === composerDestination.chatId ? 'Lead conversation' : 'Lead unavailable · draft kept'
    : `Guidance → ${activityRows.find((row) => row.turnId === composerDestination.turnId && row.agentId === composerDestination.agentId)?.label ?? 'selected agent'}${selectedGuidanceAvailable ? '' : ' · target unavailable'}`
  const managedNotice = attachedBackend ? 'Managed controls are not available in an attachment.'
    : process.platform !== 'linux' || managed?.freshness === 'unsupported' ? 'Managed workers need a supported local Linux host.'
    : coordination.error ? 'Lead coordination is disconnected. Reopen the private inbox or retry the connection.'
    : !managedLead && coordination.snapshot?.role !== 'lead' ? 'This conversation is not a Lead. Set up Lead here to enable worker grants.'
    : !managedLead ? 'No authenticated Lead is available in this conversation.'
    : !managed ? 'Loading authorized worker observations…'
    : managed.freshness === 'unavailable' ? 'The local worker grant host is unavailable. Retry the read from this Lead.'
    : !coordination.canLink ? 'Last seen observations only. The controlling Lead is in another instance.'
    : undefined
  type ManagedControlScope = NonNullable<ReturnType<NonNullable<typeof managed>['controlScope']>>
  const withManaged = useEvent((perform: (scope: ManagedControlScope, lead: string) => string, target?: ManagedWorkerControlTarget) => {
    if (!managed || !managedLead || !isManagedOperator(workspaceRoot, managedLead))
      return 'The local Lead or worker host is no longer available.'
    try {
      const scope = managed.controlScope(target)
      if (!scope) return 'The exact authorized worker host or target is unavailable.'
      const notice = perform(scope, managedLead)
      managed.refresh()
      return notice
    } catch { return 'The worker action could not be authorized.' }
  })
  const withExactLiveWorker = useEvent((id: string, perform: (scope: ManagedControlScope, lead: string) => string) => {
    const worker = managed?.workers.find((entry) => entry.sessionId === id && entry.live)
    return worker ? withManaged(perform, { sessionId: worker.sessionId, runId: worker.runId }) : 'The exact live worker is unavailable.'
  })
  const workerGrant = (input: Parameters<ManagedWorkersScreenProps['onGrant']>[0]) => withManaged(({ host, authority }, leadSessionId) => {
    if (!host.agentIds.includes(input.agentId)) return 'That worker is not in the local roster.'
    authority.approveGrant({ cwd: workspaceRoot, leadSessionId, roster: [input.agentId], mode: input.mode,
      approvalMode: 'strict', capUsdMicros: input.capUsdMicros, maxConcurrent: input.maxConcurrent,
      expiresAt: Date.now() + input.ttlMinutes * 60_000 })
    return 'Grant created.'
  })
  const workerDelegate = (input: Parameters<ManagedWorkersScreenProps['onDelegate']>[0]) => withManaged(({ host }, leadSessionId) => {
    const requestId = crypto.randomUUID()
    const decision = host.delegate({ leadSessionId, requestId, taskId: `managed:${requestId}`,
      grantId: input.grantId, agentId: input.agentId, budgetUsdMicros: input.budgetUsdMicros, prompt: input.prompt, label: input.label,
      ...(input.retrySessionId && { replacesSessionId: input.retrySessionId }) })
    return decision.status === 'started' ? 'Worker scheduled.' : `Worker not started (${decision.status}).`
  }, { grantId: input.grantId })
  const workerGrantControl = (grantId: string, action: 'pause' | 'resume' | 'revoke') => withManaged(({ host, authority }, leadSessionId) => {
    if (!host.list(leadSessionId).grants.some(({ id }) => id === grantId)) return 'The exact grant is not available.'
    const updated = action === 'revoke' ? authority.revokeGrant(grantId) : authority.setGrantPaused(grantId, action === 'pause')
    return updated ? 'Grant updated. Existing work remains owned.' : 'The grant is no longer available.'
  }, { grantId })
  const startCoordinationTask = useEvent(async (task: import('@codebuff/common/types/coordination-tasks').CoordinationTaskView) => {
    const admission = await sendMessage({
      content: `Assignment: ${task.title}`,
      agentMode,
      coordinationTaskId: task.id,
      attachments: [],
    })
    const started = admission.status === 'accepted' && admission.disposition === 'started'
    if (started) closeAgentActivity()
    return started
  })
  const openNewWorker = useEvent(() => {
    const state = useChatStore.getState()
    if (isChainInProgressRef.current || state.sessionRestore || state.askUserState || usePermissionsStore.getState().isOpen ||
        state.inputValue || state.pendingAttachments.length || state.pendingBashMessages.length || queuedMessages.length || editingMessageId !== null)
      return false
    // A distinct chat owns a fresh mailbox identity and its own run state.
    // Provisioning the local/served mailbox is lazy and never calls a model.
    pauseQueue()
    closeAgentActivity()
    clearMessages()
    setCurrentChatId(crypto.randomUUID())
    state.setMessages([])
    return true
  })
  const hasUnreadCoordination = coordination.snapshot?.inbox.some((item) => !item.read) === true
  sendMessageRef.current = sendMessage

  const readActivityNavigation = useEvent(() => {
    const nav = activityNavigationRef.current
    return nav?.chatId === getCurrentChatId() && nav.cwd === getProjectRoot() && nav.attachment === getAttachTarget() ? nav : null
  })
  const updateActivityNavigation = useEvent((next: ActivityNavigation | null) => {
    workspaceKeyRouter.cancel()
    activityNavigationRef.current = next
    agentActivityOpenRef.current = next !== null
    // Terminal events may be batched before React commits the new pane.
    const kind = next?.routes.at(-1)?.kind
    const docked = computeWorkspaceShellLayout(outerViewport.terminalWidth, outerViewport.terminalHeight,
      kind === 'files' || kind === 'changes' ? kind : 'other').docked
    workspaceFocusRef.current = resolveWorkspaceFocus({ question: !!useChatStore.getState().askUserState,
      approval: usePermissionsStore.getState().isOpen, modal: !!useOutputReaderStore.getState().request,
      route: !!next, pane: next?.focus ?? 'content', docked })
    setActivityNavigation(next)
  })
  const blockedOverlay = useEvent(() => {
    return Boolean(editorTransitionPending() || !retainedOverlayOwnsInput())
  })
  const dispatchWorkspace = useEvent((command: WorkspaceCommand) => {
    const barrier = blockedOverlay() ? 'Answer the current question or approval first.'
      : useOutputReaderStore.getState().request || modeMenuOpenRef.current || attachmentManagerOpenRef.current ||
        queueScreenOpenRef.current || feedbackMode || providerFlowOpen || promptHistoryOpen || modelRoutePickerOpen || planSessionPickerCommand
        ? 'Close the current panel before navigating.' : undefined
    const outcome = dispatchWorkspaceCommand(activityNavigationRef.current,
      { chatId: getCurrentChatId(), cwd: getProjectRoot(), attachment: getAttachTarget() }, command, barrier)
    if (!outcome.ok) return false
    updateActivityNavigation(outcome.state)
    return true
  })
  const openActivityOverlay = useEvent((route: WorkspaceRoute) => {
    if (!dispatchWorkspace({ type: readActivityNavigation() ? 'push' : 'open', route })) return false
    setWorkspaceRecoveryNotice(undefined)
    setWorkspaceLeadNotice(undefined)
    return true
  })
  const openAgentActivity = useEvent(() => {
    if (!openActivityOverlay({ kind: 'activity' })) return
    setActivityTarget(undefined)
    setFollowActivityTarget(false)
    setActivityTurnLimit(undefined)
    setActivitySelection({ scope: activityScope, key: null })
  })
  const openAgentFromTranscript = useEvent((target: AgentActivityTarget) => {
    if (!openActivityOverlay({ kind: 'activity' })) return
    setActivityTarget(target)
    setFollowActivityTarget(true)
    setActivityTurnLimit(undefined)
    setActivitySelection({ scope: activityScope, key: null })
  })
  const openWorkspaceJobs = useEvent(() => openActivityOverlay({ kind: 'jobs' }))
  const openProblems = useEvent(() => openActivityOverlay({ kind: 'problems' }))
  const openWorkboard = useEvent(() => openActivityOverlay({ kind: 'workboard' }))
  const openDockView = useEvent(() => openActivityOverlay({ kind: 'dock' }))
  const openWorkspacePreferences = useEvent(() => openActivityOverlay({ kind: 'preferences' }))
  const openWorkspaceKeymap = useEvent(() => openActivityOverlay({ kind: 'keymap' }))
  const workspaceKeyRouter = useWorkspaceKeyRouter(activityScope)
  const workspaceRenderer = useRenderer()
  const openExtensions = useEvent(() => openActivityOverlay({ kind: 'extensions' }))
  const reloadExtensionRegistries = useEvent(() => {
    void reloadAgentRegistryForExtensions({ trustProjectAgents: getExtensionsAgentTrust() })
    void reloadSkillRegistryForExtensions({ trustProjectSkills: getExtensionsSkillTrust() })
  })
  const openWorkspace = useEvent(() => openActivityOverlay({ kind: 'workspace' }))
  const openRepositoryBrowser = useEvent((kind: 'files' | 'changes') => {
    if (dispatchWorkspace({ type: 'push', route: { kind } }))
      dispatchWorkspace({ type: 'focus', pane: 'content' })
  })
  const routeWorkspaceChords = useEvent((event: KeyEvent) => {
    const ownsBareChat = () => !readActivityNavigation() && workspaceFocusRef.current === 'chat' && useChatStore.getState().inputMode === 'default' &&
      !commandPaletteOpen && !providerFlowOpen && !reviewMode && !feedbackMode && !blockedOverlay() &&
      !modeMenuOpenRef.current && !attachmentManagerOpenRef.current && !queueScreenOpenRef.current && !promptHistoryOpen &&
      !modelRoutePickerOpen && !planSessionPickerCommand && !useOutputReaderStore.getState().request
    if (workspaceKeyRouter.dispatch(event, ownsBareChat, id => {
      switch (id) {
        case 'chat': dispatchWorkspace({ type: 'chat' }); break
        case 'files': case 'changes': openRepositoryBrowser(id); break
        case 'workspace': openWorkspace(); break
        case 'activity': openAgentActivity(); break
        case 'extensions': openExtensions(); break
        case 'jobs': openWorkspaceJobs(); break
        case 'terminal': openTaskTerminals(); break
        case 'problems': openProblems(); break
        case 'workboard': openWorkboard(); break
        case 'preferences': openWorkspacePreferences(); break
        case 'dock': openDockView(); break
        case 'captured-changes': openCapturedChanges(); break
      }
    })) { event.preventDefault(); event.stopPropagation() }
  })
  useLayoutEffect(() => {
    // Before other global listeners (including the composer), not merely before native widgets.
    const input = workspaceRenderer.keyInput
    input.prependListener('keypress', routeWorkspaceChords)
    return () => { input.off('keypress', routeWorkspaceChords) }
  }, [workspaceRenderer, routeWorkspaceChords])
  useKeyboard(event => {
    const currentRoute = readActivityNavigation()?.routes.at(-1)?.kind
    // The keymap editor captures keys itself; normal global F keys remain in other panes.
    if (currentRoute === 'keymap' || event.defaultPrevented || event.ctrl || event.meta || event.option || event.shift) return
    if (!['f2', 'f3', 'f4', 'f5', 'f7', 'f8', 'f9', 'f10'].includes(event.name)) return
    // F9 opens Extensions only in bare Chat. Leave it unconsumed for readers
    // (including Jobs' embedded reader, which does not use the reader store).
    if (event.name === 'f9' && (currentRoute || workspaceFocusRef.current !== 'chat' || blockedOverlay() ||
        useOutputReaderStore.getState().request || attachmentManagerOpenRef.current || queueScreenOpenRef.current || modeMenuOpenRef.current)) return
    if ((event.name === 'f7' && currentRoute === 'workspace') ||
        (event.name === 'f8' && currentRoute === 'activity') ||
        (event.name === 'f10' && currentRoute === 'jobs')) return // Keep each destination's toggle/Back behavior.
    if (commandPaletteOpen || providerFlowOpen || reviewMode || feedbackMode ||
        promptHistoryOpen || modelRoutePickerOpen || planSessionPickerCommand) return
    if (event.name === 'f5' && !shellLayout.docked) return
    if (['f2', 'f3', 'f4', 'f5'].includes(event.name)) {
      // A single terminal read can include the next key after a pane switch.
      // Commit the new pane's subscriptions before dispatching that key.
      flushSync(() => {
        if (event.name === 'f5') dispatchWorkspace({ type: 'focus', pane: activityNavigationRef.current?.focus === 'chat' ? 'content' : 'chat' })
        else if (event.name === 'f4') dispatchWorkspace({ type: 'chat' })
        else openRepositoryBrowser(event.name === 'f2' ? 'files' : 'changes')
      })
    } else if (event.name === 'f7') openWorkspace()
    else if (event.name === 'f8') openAgentActivity()
    else if (event.name === 'f9') openExtensions()
    else if (event.name === 'f10') openWorkspaceJobs()
    event.preventDefault()
  })
  const openCapturedChanges = useEvent(() => {
    if (blockedOverlay() || modeMenuOpenRef.current || attachmentManagerOpenRef.current || queueScreenOpen || useOutputReaderStore.getState().request) return
    useOutputReaderStore.getState().open({ kindFilter: ['diff', 'receipt'] })
  })
  // Factories capture scope only; all filesystem and Git I/O starts in the view.
  // Attached sessions must never inspect a similarly named client-side checkout.
  const repositoryFiles = useMemo(() => attachedBackend ? undefined : createLocalWorkspaceFiles(workspaceRoot), [attachedBackend, workspaceRoot])
  const problems = useMemo(() => new WorkspaceProblems(workspaceRoot), [workspaceRoot, activityChatId, attachTarget])
  useEffect(() => {
    if (activityDestination !== 'problems') return
    // Reproject captures only while inspected; do not walk tool history on every streamed token in Chat.
    const timer = setTimeout(() => problems.observeMessages(messages), 80)
    return () => clearTimeout(timer)
  }, [problems, messages, activityDestination])
  const [taskTerminalView, setTaskTerminalView] = useState<{ root: string; owner?: WorkspaceTaskTerminals; error?: string }>()
  const terminalUnavailable = useEvent((): string | undefined => {
    if (getAttachTarget() || attachedBackend) return 'Attached host: interactive terminal unavailable. No local shell is opened.'
    if (getProjectRoot() !== workspaceRoot) return 'The worktree changed.'
    if (useChatStore.getState().agentMode === 'PLAN' || initialMode === 'PLAN' || agentId === AGENT_MODE_TO_ID.PLAN || (localAdmission?.ok && localAdmission.mode === 'PLAN'))
      return 'Interactive terminals are unavailable in PLAN.'
    if (!canUseTaskTerminals()) return 'This Bun runtime does not support native terminals.'
    return undefined
  })
  const openTaskTerminals = useEvent(() => {
    if (!openActivityOverlay({ kind: 'terminal' })) return
    if (terminalUnavailable()) { setTaskTerminalView(undefined); return }
    try { setTaskTerminalView({ root: workspaceRoot, owner: openTaskTerminalHost(workspaceRoot) }) }
    catch (error) { setTaskTerminalView({ root: workspaceRoot, error: error instanceof Error ? error.message : 'Terminal owner unavailable.' }) }
  })
  const captureTaskTerminal = useEvent((capture: TaskTerminalCapture, destination: 'output' | 'problems' | 'worktree-problems') => {
    if (blockedOverlay() || useOutputReaderStore.getState().request || readActivityNavigation()?.routes.at(-1)?.kind !== 'terminal' || !repositoryFiles || getAttachTarget()) return
    const owner = taskTerminalView?.root === workspaceRoot ? taskTerminalView.owner : undefined
    const isCurrent = () => getCurrentChatId() === activityChatId && getProjectRoot() === workspaceRoot && !getAttachTarget() &&
      !!owner?.getSnapshot().some(row => row.id === capture.id && row.generation === capture.generation) && owner.isCurrent()
    if (!isCurrent()) return
    if (destination === 'output') {
      useOutputReaderStore.getState().open(taskTerminalReader(capture, workspaceRoot, repositoryFiles, isCurrent))
    } else {
      problems.observeTaskOutput({ ...capture, text: taskTerminalCaptureText(capture.text),
        id: `${capture.id}:${capture.generation}${destination === 'worktree-problems' ? ':worktree-relative' : ''}`,
        ...(destination === 'worktree-problems' && { cwd: workspaceRoot }) })
      openProblems()
    }
  })
  useLayoutEffect(() => {
    if (readerRequest?.isCurrent?.() === false && useOutputReaderStore.getState().request === readerRequest) useOutputReaderStore.getState().close()
  })
  const { citations, openAnswerCitations, citationLink, citationControls } = useAnswerCitationReader({
    root: workspaceRoot, chatId: activityChatId, attachment: attachTarget, files: repositoryFiles, request: readerRequest,
    blocked: blockedOverlay, chatFocused: () => workspaceFocusRef.current === 'chat',
    openFile: location => dispatchWorkspace({ type: 'push', route: { kind: 'files', location } }),
  })
  const repositoryGit = useMemo(() => attachedBackend ? undefined : createLocalWorkspaceGit(workspaceRoot), [attachedBackend, workspaceRoot])
  const repositoryIndex = useMemo(() => attachedBackend ? undefined : createLocalWorkspaceGitIndex(workspaceRoot), [attachedBackend, workspaceRoot])
  const repositoryCommit = useMemo(() => attachedBackend ? undefined : createLocalWorkspaceGitCommit(workspaceRoot), [attachedBackend, workspaceRoot])
  const repositoryReview = useMemo(() => attachedBackend ? undefined : createWorkspaceReviewStore(workspaceRoot,
    joinEditorPath(getConfigDir(), 'state', 'review-notes')), [attachedBackend, workspaceRoot])
  const boardOpen = activityDestination === 'workboard' && agentActivity !== null
  const asciiFallback = useMemo(() => {
    const { OPENBUFF_ASCII, TERM } = getCliEnv()
    return OPENBUFF_ASCII === '1' || TERM === 'dumb'
  }, [])
  const boardProfile = getConfigDir()
  const dockUnavailable = attachedBackend ? 'Attached host: client worktrees are not read.'
    : !workspaceScope ? 'Local worktree identity is unavailable.'
      : agentMode === 'PLAN' || initialMode === 'PLAN' || agentId === AGENT_MODE_TO_ID.PLAN || (localAdmission?.ok && localAdmission.mode === 'PLAN')
        ? 'Other worktrees are not read in PLAN.' : undefined
  const dock = useWorktreeDock(boardProfile, !dockUnavailable && agentActivity !== null && (boardOpen || activityDestination === 'dock'), workspaceRoot)
  const dockScope = (entry: WorktreeDockEntry) => workspaceSelectionScope(entry.identity)
  const dockSources = [{ scope: workspaceViewScope, label: basename(workspaceRoot) || 'Current' }, ...dock.entries.filter(entry => entry.root !== workspaceRoot && entry.identity !== workspaceScope).map(entry => ({
    scope: dockScope(entry), label: `${entry.label} ${entry.identity.slice(0, 6)}`,
  }))]
  const dockLoadingNotice = dock.loading ? 'Reading admitted worktrees…' : dock.issue ||
    (dock.observations.some(observation => observation.unavailable) ? 'Some worktree sources are unavailable; D Dock for details.' : undefined)
  const pinStore = useMemo(() => attachedBackend || !workspaceScope ? undefined : createWorkboardPins(workspaceRoot,
    joinEditorPath(boardProfile, 'state', 'workboard')), [attachedBackend, workspaceScope, workspaceRoot, boardProfile])
  const boardRecords = useWorkboardRecords(boardOpen, JSON.stringify([boardProfile, workspaceViewScope]), workspaceScope ? repositoryReview : undefined, pinStore)
  const boardJobsPort = useMemo(() => {
    if (!boardOpen || attachedBackend || !workspaceScope) return undefined
    try { return openLocalWorkspaceJobs(workspaceRoot) } catch { return undefined }
  }, [boardOpen, attachedBackend, workspaceRoot, workspaceScope])
  const boardJobs = useLocalWorkspaceJobs(boardJobsPort)
  const [inspectedBoard, setInspectedBoard] = useState<{ owner: string; stamps: ReadonlySet<string> }>()
  const collectWorkspaceRows = () => [...projectWorkspaceSessions({
    current: { id: activityChatId, attached: attachedBackend, ...(managedLead && { title: 'Lead conversation' }),
      active: isStreaming || isChainInProgressRef.current || activityRows.some(row => row.status === 'Running' || row.status === 'Starting'),
      stopping: streamStatus === 'cancelling', waitingForInput: !!askUserState,
      blocked: !isStreaming && !isChainInProgressRef.current && workspaceAcceptance === 'rejected', termination: workspaceRunOutcome, checkpoint: workspaceCheckpoint },
    saved: workspaceScope && workspaceSaved?.scope === workspaceScope ? workspaceSaved.rows : undefined,
    peers: workspaceScope ? coordination.snapshot?.peers : undefined, peerPresenceStale: !!coordination.error,
  }), ...projectWorkspaceWorkers(managed?.workers ?? [])]
  const sessionTimes = () => {
    const at = new Map((workspaceSaved?.scope === workspaceScope ? workspaceSaved?.rows ?? [] : []).map(row => [`session:${row.chatId}`, row.timestamp.getTime()]))
    for (const worker of managed?.workers ?? []) at.set(JSON.stringify(['worker', worker.sessionId, worker.runId]), worker.createdAt)
    return at
  }
  const externalBoardRows = useMemo(() => dock.observations.filter(observation => observation.entry.identity !== workspaceScope).map(observation => projectWorkboard({
    scope: dockScope(observation.entry), sessions: [], assignments: { canObserve: false, canLink: false },
    jobs: observation.jobs, jobsLive: observation.jobs !== undefined, notes: observation.notes,
    viewed: inspectedBoard?.owner === activityScope ? inspectedBoard.stamps : undefined,
  })), [dock.observations, activityScope, inspectedBoard, workspaceScope])
  const boardRunId = useChatStore(state => state.runState?.sessionState?.mainAgentState?.runId)
  const boardRows = boardOpen ? mergeWorkboardScopes(projectWorkboard({ scope: workspaceViewScope, sessions: collectWorkspaceRows(), assignments: coordination,
    currentTurnId: JSON.stringify([boardRunId, topLevelMessages.findLast(message => message.variant === 'user' || message.variant === 'ai')?.id]),
    assignmentScope: activityScope, viewedAssignments: viewedAssignmentResults,
    jobs: boardJobs.snapshot?.jobs, jobsLive: boardJobs.live, notes: boardRecords.notes, sessionTimes: sessionTimes(),
    viewed: inspectedBoard?.owner === activityScope ? inspectedBoard.stamps : undefined }), ...externalBoardRows) : []
  const boardScopeCurrent = useEvent(() => {
    if (getProjectRoot() !== workspaceRoot || getCurrentChatId() !== activityChatId || getAttachTarget() !== attachTarget || getConfigDir() !== boardProfile) return false
    if (attachedBackend) return !!attachTarget
    try { return !!workspaceScope && worktreeScope(workspaceRoot) === workspaceScope } catch { return false }
  })
  const boardOwnsInput = useEvent(() => !blockedOverlay() && !useOutputReaderStore.getState().request &&
    readActivityNavigation()?.routes.at(-1)?.kind === 'workboard')
  const dockOwnsInput = useEvent(() => !blockedOverlay() && !useOutputReaderStore.getState().request &&
    readActivityNavigation()?.routes.at(-1)?.kind === 'dock')
  const dockMayWrite = useEvent(() => dockOwnsInput() && !dockUnavailable && boardScopeCurrent() && useChatStore.getState().agentMode !== 'PLAN')
  const boardActive = useEvent(() => boardScopeCurrent() && boardOwnsInput())
  const openBoardEvidence = useEvent(async (item: WorkboardItem, stillCurrent: () => boolean, next: boolean) => {
    const foreign = item.scope !== workspaceViewScope
    const entry = foreign && !dockUnavailable ? dock.entries.find(candidate => dockScope(candidate) === item.scope) : undefined
    const remainsScoped = () => getProjectRoot() === workspaceRoot && getCurrentChatId() === activityChatId &&
      getAttachTarget() === attachTarget && getConfigDir() === boardProfile && boardScopeCurrent() &&
      (!foreign || (!!entry && useChatStore.getState().agentMode !== 'PLAN' && dock.contains(entry) && isDockWorktreeCurrent(entry)))
    const current = () => remainsScoped() && boardActive() && stillCurrent()
    if (!current()) return false
    const pick = next ? 'next' : 'selected'
    // Inspection can finish before another panel takes focus. Publish view history only after opening the reader.
    const pendingViews = item.target.kind === 'assignment' && item.priority === 2 ? new Set(viewedAssignmentResults) : undefined
    const attention = { assignments: coordination, assignmentScope: activityScope, assignmentBoardScope: workspaceViewScope,
      viewedAssignments: pendingViews ?? viewedAssignmentResults, viewed: inspectedBoard?.owner === activityScope ? inspectedBoard.stamps : undefined }
    let document
    if (entry && item.target.kind === 'job') {
      const job = item.target.job
      document = await inspectWorkboardItem(item, { ...attention, readDockJob: () => {
        const report = readDockWorktreeJob(entry, boardProfile, job)
        if (!report) return
        return createTextDocument({ id: item.stamp, title: `${entry.label} · Job observation`,
          text: `${report.label}\n${entry.root}\nStatus: ${item.status}\nRun: ${report.runId}\nJob: ${report.jobId}\n${report.exitCode === undefined ? '' : `Exit code: ${report.exitCode}`}`,
          notice: 'Exact read-only observation in another worktree. No process control or log access.' })
      } }, current, pick)
    } else if (entry && item.target.kind === 'note') {
      const fresh = await observeDockWorktree(entry, boardProfile)
      if (!fresh.notes || !current()) return false
      document = await inspectWorkboardItem(item, { ...attention, review: { list: async () => [...fresh.notes!] } }, current, pick)
    } else if (!foreign) {
      document = await inspectWorkboardItem(item, { ...attention, jobs: boardJobsPort, review: repositoryReview }, current, pick)
    }
    if (!document || !current()) return false
    // A reader remains in this worktree and conversation. No approval or review state is set.
    useOutputReaderStore.getState().open({ document, isCurrent: remainsScoped })
    if (pendingViews) {
      viewedAssignmentResults.clear()
      for (const key of pendingViews) viewedAssignmentResults.add(key)
    }
    if (item.priority !== undefined && item.priority !== 0) setInspectedBoard(old => ({ owner: activityScope,
      stamps: new Set([...(old?.owner === activityScope ? [...old.stamps].slice(-255) : []), item.stamp]) }))
    return true
  })
  const repositoryReviewRuns = useMemo(() => attachedBackend ? undefined : createWorkspaceReviewRunStore(workspaceRoot,
    workspaceReviewRunStateDir(getConfigDir())), [attachedBackend, workspaceRoot])
  const repositoryEditor = useMemo(() => {
    if (attachedBackend) return undefined
    const stateDir = joinEditorPath(getConfigDir(), 'state', 'editor')
    const persistence = createEditorPersistence(workspaceRoot, stateDir)
    return { persistence, lifecycle: new EditorLifecycle(persistence), language: createEditorLanguageService({ cwd: workspaceRoot, stateDir }) }
  }, [attachedBackend, workspaceRoot])
  const views = useWorkspaceViews({
    root: workspaceRoot, profile: boardProfile, scope: workspaceScope, chatId: activityChatId,
    files: repositoryFiles, editor: repositoryEditor, target: workspaceRestore,
    route: agentActivity ? activityDestination : 'chat', blocked: workspacePreempted || providerFlowOpen || editingMessageId !== null,
    viaWorkspace: activityRoutes.some(route => route.kind === 'workspace'),
    onDirty: onEditorDirtyChange, notify: showClipboardMessage,
    onRestore: route => {
      if (route !== 'chat' && !readActivityNavigation()) dispatchWorkspace({ type: 'open', route: { kind: route } })
    },
  })
  const repositoryDiscard = useMemo(() => repositoryEditor && createLocalWorkspaceGitDiscard(workspaceRoot, {
    stateDir: joinEditorPath(getConfigDir(), 'state', 'git-discard'),
    persistence: repositoryEditor.persistence,
    hasUnsavedBuffer: path => dirtyEditorPathsRef.current.has(path),
    canMutate: () => getProjectRoot() === workspaceRoot && !getAttachTarget(),
  }), [repositoryEditor, workspaceRoot])
  const repositoryMerge = useMemo(() => repositoryEditor && repositoryGit && repositoryFiles ? createLocalWorkspaceGitMerge(workspaceRoot, {
    git: repositoryGit, files: repositoryFiles, persistence: repositoryEditor.persistence,
    hasUnsavedBuffer: path => dirtyEditorPathsRef.current.has(path),
    canMutate: () => getProjectRoot() === workspaceRoot && !getAttachTarget(),
  }) : undefined, [repositoryEditor, repositoryGit, repositoryFiles, workspaceRoot])
  useEffect(() => {
    if (!repositoryEditor) return
    const deactivate = activateEditorLifecycle(repositoryEditor.lifecycle)
    const unsubscribe = repositoryEditor.lifecycle.subscribe(() => setEditorDispositionOpen(!!repositoryEditor.lifecycle.getSnapshot().label))
    return () => { unsubscribe(); deactivate(); void repositoryEditor.persistence.dispose() }
  }, [repositoryEditor])
  useEffect(() => () => { void repositoryEditor?.language.dispose() }, [repositoryEditor])
  useEffect(() => {
    // The restore effect starts first. Check the live store on the initial commit.
    if (!sessionRestore && !useChatStore.getState().sessionRestore && startupIntent?.claimWorkspaceLanding())
      openWorkspace()
  }, [openWorkspace, sessionRestore, startupIntent])
  const closeAgentActivity = useEvent(() => {
    recoveryRequest.current?.abort()
    updateActivityNavigation(null)
    setActivityTarget(undefined)
    setFollowActivityTarget(false)
  })
  const pushActivityRoute = useEvent((route: WorkspaceRoute) => {
    const nav = readActivityNavigation()
    if (!nav || blockedOverlay() || !workspaceScope) return
    try { if (worktreeScope(nav.cwd) !== workspaceScope) return } catch { return }
    if (route.kind === 'coordination' && route.peerId && (coordination.error || !coordination.snapshot?.peers.some(({ id }) => id === route.peerId))) return
    recoveryRequest.current?.abort()
    setWorkspaceRecoveryNotice(undefined)
    if (!dispatchWorkspace({ type: 'push', route }))
      showClipboardMessage('This destination cannot be opened. Close a panel and try again.')
  })
  const openManagedWorkers = useEvent(() => {
    if (!getAttachTarget()) pushActivityRoute({ kind: 'managed' })
  })
  const openHistory = useEvent((chatId?: string) => {
    if (getAttachTarget()) {
      showClipboardMessage('Attached sessions do not open local history. Use Workspace to reattach.')
      return
    }
    const route: WorkspaceRoute = { kind: 'history', ...(chatId && { chatId }) }
    if (readActivityNavigation()) pushActivityRoute(route)
    else openActivityOverlay(route)
  })
  const closeWorkspaceDestination = useEvent((expected: WorkspaceRoute) => {
    const nav = readActivityNavigation()
    const top = nav?.routes.at(-1)
    if (!nav || !top || workspaceRouteKey(top) !== workspaceRouteKey(expected) || blockedOverlay()) return
    recoveryRequest.current?.abort()
    if (!dispatchWorkspace({ type: 'back', expected })) return
    if (top.kind === 'activity') {
      setActivityTarget(undefined)
      setFollowActivityTarget(false)
      setActivityTurnLimit(undefined)
      setActivitySelection({ scope: activityScope, key: null })
    }
  })
  const recoverFromWorkspace = useEvent(async (chatId: string) => {
    if (!attachTarget || !checkpointOpen || !workspaceScope || chatId !== agentActivity || recoveryRequest.current) return
    const ownerIsCurrent = () => readActivityNavigation()?.routes.at(-1)?.kind === 'workspace' &&
      getCurrentChatId() === chatId && getProjectRoot() === workspaceRoot && getAttachTarget() === attachTarget
    const canRecover = () => {
      const state = useChatStore.getState()
      return ownerIsCurrent() && !state.isChainInProgress && !isChainInProgressRef.current &&
        !state.askUserState && !state.sessionRestore && !usePermissionsStore.getState().isOpen
    }
    if (!canRecover()) {
      if (ownerIsCurrent()) setWorkspaceRecoveryNotice('Finish the current turn or approval before reattaching.')
      return
    }
    try { if (worktreeScope(workspaceRoot) !== workspaceScope) return } catch { return }
    const request = new AbortController()
    recoveryRequest.current = request
    const current = () => recoveryRequest.current === request && !request.signal.aborted && canRecover()
    setWorkspaceRecoveryNotice('Reattaching to the saved session…')
    try {
      const { backend } = await getCodebuffClient()
      if (!current()) return
      const recovered = await backend.recoverSavedConversation?.({ cwd: workspaceRoot, signal: request.signal })
      if (!current()) return
      setWorkspaceRecoveryNotice(recovered ? 'Reattached to the saved session.' : 'Saved session unavailable.')
      if (recovered) refreshCheckpoint((revision) => revision + 1)
    } catch {
      if (current()) setWorkspaceRecoveryNotice('Saved session unavailable.')
    } finally {
      if (recoveryRequest.current === request) recoveryRequest.current = undefined
    }
  })
  const workspaceSwitchBlocked = useEvent((dockSwitch = false) => {
    const state = useChatStore.getState()
    if (attachedBackend || !onWorkspaceResume) return 'This host does not open local saved sessions from Workspace.'
    if (workspaceSwitching.current) return 'A session switch is already in progress.'
    if (isStreaming || state.isChainInProgress || isChainInProgressRef.current || state.sessionRestore || state.askUserState || usePermissionsStore.getState().isOpen || isTurnBisectionRunning() ||
        getDetachedTurns().some((turn) => turn.workers.some((worker) => worker.active)))
      return 'Finish the current turn or worker before switching sessions.'
    if (queuedMessages.length || editingMessageId !== null) return 'Finish editing or resolve the prompt queue before switching sessions.'
    if (state.inputMode !== 'default' || state.pendingBashMessages.length) return 'Resolve pending terminal context or exit the current input mode before switching.'
    if (hasProcessingFiles() || hasProcessingImages()) return 'Wait for attachment processing before switching sessions.'
    if (!dockSwitch && (state.inputValue || state.pendingAttachments.length) && (workspaceSaved?.scope !== workspaceScope || !workspaceSaved?.rows.some((row) => row.chatId === getCurrentChatId() && !row.captureUnavailable)))
      return 'This draft has no saved session to return to. Copy or clear it before switching.'
    return undefined
  })
  const resumeFromWorkspace = useEvent((chatId: string, from: 'workspace' | 'history' | 'jobs' | 'workboard' = 'workspace') => {
    if (!workspaceScope || readActivityNavigation()?.routes.at(-1)?.kind !== from || blockedOverlay() || !onWorkspaceResume) return false
    try { if (worktreeScope(getProjectRoot()) !== workspaceScope) return false } catch { return false }
    if (chatId === getCurrentChatId()) { closeAgentActivity(); return true }
    if (workspaceSwitchBlocked()) return false
    // History has its own scoped capture list and can open older conversations.
    if (from !== 'history' && (workspaceSaved?.scope !== workspaceScope || !workspaceSaved.rows.some((row) => row.chatId === chatId && !row.captureUnavailable))) return false
    workspaceSwitching.current = true
    let switched = false
    try {
      requestEditorTransition('Switch conversation', () => {
        switched = onWorkspaceResume({ chatId, scope: workspaceScope })
      })
      return switched || editorTransitionPending()
    } finally {
      if (!switched) workspaceSwitching.current = false
    }
  })
  const newWorkspaceChat = useEvent(() => {
    const kind = readActivityNavigation()?.routes.at(-1)?.kind
    if (!workspaceScope || !onWorkspaceNewChat || (kind !== 'workspace' && kind !== 'history') || workspaceSwitchBlocked()) return false
    workspaceSwitching.current = true
    let switched = false
    requestEditorTransition('New conversation', () => { switched = onWorkspaceNewChat(workspaceScope) })
    if (!switched) workspaceSwitching.current = false
    return switched || editorTransitionPending()
  })
  const openWorkspaceMailbox = useEvent(async (asLead: boolean) => {
    const owner = readActivityNavigation()
    const kind = owner?.routes.at(-1)?.kind
    if (!owner || (kind !== 'workspace' && kind !== 'coordination') || owner.attachment || blockedOverlay()) return
    if (asLead && process.platform !== 'linux') {
      setWorkspaceLeadNotice('Lead setup is available on supported local Linux hosts only.')
      return
    }
    if (asLead && !hasStandaloneCoordination()) {
      setWorkspaceLeadNotice('Local coordination is unavailable. Start the private local relay before setting up Lead.')
      return
    }
    setWorkspaceLeadNotice(asLead ? 'Checking the current Lead role…' : 'Opening the current conversation’s private inbox…')
    try {
      const port = await getLocalCoordination(owner.chatId)
      if (readActivityNavigation() !== owner || blockedOverlay()) return
      const result = await port.control(asLead ? { op: 'role', role: 'lead' } : { op: 'snapshot' })
      if (readActivityNavigation() !== owner) return
      setWorkspaceLeadNotice(result.status === 'ok'
        ? asLead ? 'This conversation is now the Lead. Press M for workers and grants.' : 'Private inbox opened.'
        : asLead ? 'Lead setup was not applied. The private coordination host may be disconnected or unavailable.'
          : 'The private inbox is disconnected. Reopen it or retry from this conversation.')
    } catch {
      if (readActivityNavigation() === owner) setWorkspaceLeadNotice('The private coordination host is unavailable. Retry setup from this conversation.')
    }
  })
  const setUpWorkspaceLead = useEvent(() => openWorkspaceMailbox(true))
  useKeyboard((event) => {
    if (event.defaultPrevented || event.ctrl || event.meta || event.option || event.name !== 'o' || attachedBackend || coordination.snapshot || blockedOverlay()) return
    if (readActivityNavigation()?.routes.at(-1)?.kind !== 'coordination') return
    event.preventDefault()
    void openWorkspaceMailbox(false)
  })
  const openWorkspaceWorker = useEvent((sessionId: string, runId: string) => {
    if (managed?.workers.some((worker) => worker.sessionId === sessionId && worker.runId === runId))
      pushActivityRoute({ kind: 'managed', workerId: sessionId, runId })
  })
  const recoverView = useEvent((target: WorkspaceDraftTarget) => {
    const state = useChatStore.getState()
    if (state.inputValue || state.pendingAttachments.length || repositoryEditor?.lifecycle.hasDirty())
      return 'Clear or save the current draft and close modified tabs before restoring a view.'
    const reason = workspaceSwitchBlocked()
    if (reason) return reason
    if (!target.view || target.scope !== workspaceScope || !boardScopeCurrent() || blockedOverlay() ||
      readActivityNavigation()?.routes.at(-1)?.kind !== 'views' || !onWorkspaceResume?.(target)) return 'The workspace changed. Refresh and retry.'
    return undefined
  })
  const switchDockWorktree = useEvent((entry: WorktreeDockEntry) => {
    // Transitioning changes cwd before the new App mounts. The old dock's
    // visibility can change during that interval. Re-read its reviewed entry.
    const isTargetCurrent = () => {
      try {
        return getConfigDir() === boardProfile && !getAttachTarget() && isDockWorktreeCurrent(entry) &&
          openWorktreeDock(boardProfile).list().some(row => row.root === entry.root && row.identity === entry.identity)
      } catch { return false }
    }
    const refuse = () => workspaceSwitchBlocked(true)
    if (!onWorkspaceSwitchRoot || !dockMayWrite() || entry.root === workspaceRoot || !isTargetCurrent()) return 'Exact worktree is no longer available.'
    const reason = refuse()
    if (reason) return reason
    requestEditorTransition('Open dock worktree', () => {
      if (!dockMayWrite() || !isTargetCurrent() || refuse()) {
        showClipboardMessage('Worktree switch canceled: an owner, draft, or target changed.')
        return
      }
      let departure: WorkspaceDraftTarget
      try { departure = views.checkpoint() }
      catch { showClipboardMessage('Switch canceled. Private workspace recovery could not retain this draft or layout.'); return }
      return onWorkspaceSwitchRoot(entry.root, { isTargetCurrent, departure, targetScope: entry.identity, profile: boardProfile })
    })
    return undefined
  })
  const openBoardDestination = useEvent((item: WorkboardItem) => {
    if (!boardActive() || item.scope !== workspaceViewScope || item.target.kind !== 'session' || !sameWorkboardItem(item, boardRows.find(row => row.key === item.key))) return false
    const { session } = item.target
    if (session.kind === 'current') return dispatchWorkspace({ type: 'chat' })
    if (session.kind === 'saved') return resumeFromWorkspace(session.id, 'workboard')
    if (session.kind === 'linked' && session.available && !session.lastSeen && !coordination.error && coordination.snapshot?.peers.some(peer => peer.id === session.id))
      return dispatchWorkspace({ type: 'push', route: { kind: 'coordination', peerId: session.id } })
    if (session.kind === 'managed' && session.runId && managed?.workers.some(worker => worker.sessionId === session.id && worker.runId === session.runId))
      return dispatchWorkspace({ type: 'push', route: { kind: 'managed', workerId: session.id, runId: session.runId } })
    return false
  })
  const canOpenJobSession = useEvent((job: WorkspaceJobSummary) => {
    const id = job.sessionId
    if (!id || !workspaceScope || getAttachTarget()) return false
    if (id === activityChatId) return true
    return workspaceSaved?.scope === workspaceScope && workspaceSaved.rows.some((row) => row.chatId === id && !row.captureUnavailable)
  })
  const openJobSession = useEvent((job: WorkspaceJobSummary) => {
    if (readActivityNavigation()?.routes.at(-1)?.kind !== 'jobs' || blockedOverlay() || !job.sessionId || !canOpenJobSession(job)) return false
    return resumeFromWorkspace(job.sessionId, 'jobs')
  })
  useLayoutEffect(() => {
    if (activityNavigation && !agentActivity) closeAgentActivity()
    if (askUserState || permissionsOpen) recoveryRequest.current?.abort()
  }, [activityNavigation, agentActivity, askUserState, permissionsOpen, closeAgentActivity])

  const onSubmitPrompt = useEvent(
    async (
      content: string,
      mode: AgentMode,
      options?: {
        preserveInputValue?: boolean
        editMessageId?: string
        preservePromptWhitespace?: boolean
        onAccepted?: () => void
        propagateError?: boolean
      },
    ) => {
      if (useChatStore.getState().sessionRestore) {
        showClipboardMessage(
          'Resolve saved-session restoration with Retry or Cancel before submitting. Your draft is preserved.',
        )
        return
      }
      let preserveInput = options?.preserveInputValue === true
      const editId = options?.editMessageId
      if (
        editId &&
        (content.trim().startsWith('/') ||
          content.trim().startsWith('!') ||
          useChatStore.getState().inputMode !== 'default')
      ) {
        restoreEditDraft()
        preserveInput = true
      }
      let committedEdit = false
      if (editId && !preserveInput) {
        if (
          !content.trim() &&
          useChatStore.getState().pendingAttachments.length === 0
        )
          return
        if (
          isStreaming ||
          isChainInProgressRef.current ||
          streamMessageIdRef.current ||
          isTurnBisectionRunning() ||
          hasProcessingImages() ||
          hasProcessingFiles()
        ) {
          showClipboardMessage(
            'Wait for the current run and attachments, or stop the run before resending this edit.',
          )
          return
        }
        if (editId !== editingMessageId) return
        const current = useChatStore.getState()
        const fork = forkConversationBeforeMessage(
          current.runState,
          current.messages,
          editId,
        )
        if (fork.status !== 'ready') {
          showClipboardMessage(fork.reason, { durationMs: 5000 })
          return
        }
        current.pushMessageSnapshot()
        clearMessages(fork.runState)
        current.setMessages(fork.messages)
        setEditingMessageId(null)
        committedEdit = true
      }

      // P6.1: Guard the top-level submit path so an unexpected rejection is
      // caught, logged, and surfaced as a visible inline error message instead
      // of becoming an unhandled rejection that can crash the TUI. Action
      // submissions never write to the draft, even while awaiting a result.
      try {
        const submission = routeUserPrompt({
          abortControllerRef,
          agentMode: mode,
          inputRef,
          inputValue: content,
          preserveInputValue: preserveInput,
          preservePromptWhitespace: options?.preservePromptWhitespace,
          onPromptAccepted: options?.onAccepted,
          isChainInProgressRef,
          isStreaming,
          streamMessageIdRef,
          getPromptTurnState,
          addToQueue,
          parkRejectedPrompt,
          clearQueue,
          pauseQueue,
          clearMessages,
          saveToHistory,
          scrollToLatest,
          sendMessage,
          setCanProcessQueue,
          setInputFocused,
          setInputValue,
          restoreComposerDraft: useChatStore.getState().setInputValue,
          setMessages,
          stopStreaming,
        })
        // The send drains the edit's attachments before its first await.
        // Restore the earlier draft immediately; never restore after a run.
        if (committedEdit && useChatStore.getState().inputValue === '')
          restoreEditDraft()
        const result = await submission
        return result
      } catch (error) {
        logger.error(
          { error, contentLength: content.length, agentMode: mode },
          '[submit] Prompt submission failed with an unexpected error',
        )
        setMessages((prev) => [
          ...prev,
          createErrorMessage(
            '⚠️ Something went wrong while handling your message. Please try again.',
          ),
        ])
        scrollToLatest()
        if (options?.propagateError) throw error
        return undefined
      }
    },
  )

  const handleFollowupClick = useEvent((event: Event) => {
    const request = event as CustomEvent<
      import('./utils/followup-request').FollowupSubmissionDetail
    >
    const detail = request.detail
    if (!detail || typeof detail.complete !== 'function') return
    event.preventDefault()
    if (
      typeof detail.prompt !== 'string' ||
      !Number.isInteger(detail.index) ||
      typeof detail.toolCallId !== 'string'
    ) {
      detail.complete(false, 'This followup has invalid captured content.')
      return
    }
    if (
      modeMenuOpenRef.current ||
      attachmentManagerOpenRef.current ||
      conversationControls.activeRef.current ||
      useOutputReaderStore.getState().request !== null ||
      queueScreenOpen ||
      commandPaletteOpen ||
      promptHistoryOpen ||
      modelRoutePickerOpen ||
      providerFlowOpen ||
      askUserState ||
      reviewMode ||
      planSessionPickerCommand
    ) {
      detail.complete(
        false,
        'Return to the conversation before sending this followup.',
      )
      return
    }
    let accepted = false
    void onSubmitPrompt(detail.prompt, agentMode, {
      preserveInputValue: true,
      preservePromptWhitespace: true,
      propagateError: true,
      onAccepted: () => {
        if (accepted) return
        accepted = true
        useChatStore
          .getState()
          .markFollowupClicked(detail.toolCallId, detail.index)
        trackEvent(AnalyticsEvent.FOLLOWUP_CLICKED, {
          promptLength: detail.prompt.length,
          index: detail.index,
          agentMode,
        })
        detail.complete(true)
      },
    })
      .then(() => {
        if (!accepted)
          detail.complete(
            false,
            'The followup was not accepted. Check the conversation for the readiness or validation issue, then retry.',
          )
      })
      .catch((error) => {
        detail.complete(
          false,
          error instanceof Error
            ? error.message
            : 'Failed to send this followup. Try again.',
        )
      })
  })
  useEffect(() => {
    globalThis.addEventListener('codebuff:send-followup', handleFollowupClick)
    return () =>
      globalThis.removeEventListener(
        'codebuff:send-followup',
        handleFollowupClick,
      )
  }, [handleFollowupClick])

  // handleSlashItemClick is defined later after feedback/publish stores are available

  const handleMentionItemClick = useCallback(
    (index: number) => {
      if (mentionContext.startIndex < 0) return

      const resolved = resolveMentionReplacement(
        index,
        agentMatches,
        fileMatches,
        false,
      )
      if (!resolved) return
      if (resolved.selectedFile) {
        addPendingFileMention(
          resolved.selectedFile.filePath,
          resolved.selectedFile.isDirectory,
          getProjectRoot(),
        )
      }
      const { text, cursorPosition } = buildMentionReplacement(
        inputValue,
        mentionContext.startIndex,
        mentionContext.query,
        resolved.replacement,
      )
      setInputValue({ text, cursorPosition, lastEditDueToNav: false })
      setAgentSelectedIndex(0)
    },
    [
      mentionContext,
      agentMatches,
      fileMatches,
      inputValue,
      setInputValue,
      setAgentSelectedIndex,
    ],
  )

  const [launchPromptWaiting, setLaunchPromptWaiting] = useState(false)
  const launchConsumed = useRef(false)
  const launchPending = useEvent((prompt: string) => !launchConsumed.current &&
    (!peekInitialPrompt || peekInitialPrompt() === prompt))
  const consumeLaunchPrompt = useEvent((prompt: string) => {
    launchConsumed.current = true
    claimInitialPrompt?.(prompt)
    setLaunchPromptWaiting(false)
  })
  const submitInitialPrompt = useEvent(async (prompt: string, mode: AgentMode) => {
    if (!launchPending(prompt) || !isInitialPromptReady() || blockedOverlay()) return
    // Local slash/shell intents have no prompt admission callback. Attempt
    // those explicitly supplied commands once, only after restore is ready.
    if (/^\s*[!/]/.test(prompt)) {
      consumeLaunchPrompt(prompt)
      handleCommandResult(await onSubmitPrompt(prompt, mode, { preserveInputValue: true }))
      return
    }
    if (getPromptTurnState() !== 'idle') {
      setLaunchPromptWaiting(true)
      return
    }
    await onSubmitPrompt(prompt, mode, {
      preserveInputValue: true,
      onAccepted: () => consumeLaunchPrompt(prompt),
    })
    if (launchPending(prompt) && isInitialPromptReady()) setLaunchPromptWaiting(true)
  })
  const { inputWidth, handleBuildFast, retryInitialPrompt } = useChatInput({
    agentMode,
    setAgentMode: attachedBackend ? () => {} : setAgentMode,
    hideAgentModeToggle: attachedBackend,
    separatorWidth,
    initialPrompt,
    initialPromptReady: !providerFlowOpen && inputMode === 'default' &&
      (attachedBackend || !initialMode || agentMode === initialMode),
    submitInitialPrompt,
    onSubmitPrompt,
    isCompactHeight,
    isNarrowWidth,
    modeWidthAdjustment: getInputModeConfig(inputMode).widthAdjustment,
  })

  const {
    feedbackMode,
    feedbackText,
    openFeedbackForMessage,
    closeFeedback,
    saveCurrentInput,
    restoreSavedInput,
    setFeedbackText,
  } = useFeedbackStore(
    useShallow((state) => ({
      feedbackMode: state.feedbackMode,
      feedbackText: state.feedbackText,
      openFeedbackForMessage: state.openFeedbackForMessage,
      closeFeedback: state.closeFeedback,
      saveCurrentInput: state.saveCurrentInput,
      restoreSavedInput: state.restoreSavedInput,
      setFeedbackText: state.setFeedbackText,
    })),
  )

  const { publishMode, openPublishMode, closePublish, preSelectAgents } =
    usePublishStore(
      useShallow((state) => ({
        publishMode: state.publishMode,
        openPublishMode: state.openPublishMode,
        closePublish: state.closePublish,
        preSelectAgents: state.preSelectAgents,
      })),
    )

  const { reviewMode, closeReviewScreen } = useReviewStore(
    useShallow((state) => ({
      reviewMode: state.reviewMode,
      closeReviewScreen: state.closeReviewScreen,
    })),
  )

  const publishMutation = usePublishMutation()

  const beginPresetSetup = useCallback((preset: string, scope?: ProviderConfigEditScope) => {
    if (preset === 'codex' && !getChatGptOAuthStatus().connected) {
      setCodexSetupScope(scope)
      setProviderPickerOpen(false)
      setInputMode('connect:chatgpt')
      return
    }
    const draft = buildPresetSetupDraft(preset)
    setProviderSetup({ draft, scope })
    setProviderPickerOpen(false)
  }, [setInputMode])

  const handleCommandResult = useCallback(
    (result?: CommandResult) => {
      if (!result || 'status' in result) return

      if (result.openFeedbackMode) {
        // Save the feedback text that was set by the command handler before opening feedback mode
        const { feedbackText, feedbackCursor } = useFeedbackStore.getState()
        saveCurrentInput('', 0)
        openFeedbackForMessage(null)
        // Restore the prefilled text after openFeedbackForMessage resets it
        if (feedbackText) {
          useFeedbackStore.getState().setFeedbackText(feedbackText)
          useFeedbackStore.getState().setFeedbackCursor(feedbackCursor)
        }
      }

      if (result.openPublishMode) {
        if (result.preSelectAgents && result.preSelectAgents.length > 0) {
          // preSelectAgents already sets publishMode: true, so don't call openPublishMode
          // which would reset the selectedAgentIds
          preSelectAgents(result.preSelectAgents)
        } else {
          openPublishMode()
        }
      }

      if (result.openChatHistory) openHistory()

      if (result.openPromptHistorySearch) {
        setPromptHistoryOpen(true)
      }

      if (result.openModelRoutePicker) {
        setModelRoutePickerOpen(true)
      }

      if (result.openProviderPicker) setProviderPickerOpen(true)
      if (result.openWorkspaceJobs) openWorkspaceJobs()
      if (result.openExtensions) openExtensions()
      if (result.openWorkspace) openWorkspace()
      if (result.openRepositoryBrowser) openRepositoryBrowser(result.openRepositoryBrowser)
      if (result.openCapturedChanges) openCapturedChanges()
      if (result.providerEdit) setProviderEdit(result.providerEdit)
      if (result.providerSetup) {
        try { beginPresetSetup(result.providerSetup.preset, result.providerSetup.scope) }
        catch (error) {
          setMessages((prev) => [...prev, getSystemMessage(error instanceof Error ? error.message : 'Provider setup could not be opened.')])
        }
      }

      if (result.openPlanSessionPicker) {
        setPlanSessionPickerCommand(result.openPlanSessionPicker)
      }

      if (result.openReviewScreen) {
        useReviewStore.getState().openReviewScreen()
      }
    },
    [
      saveCurrentInput,
      openFeedbackForMessage,
      openPublishMode,
      preSelectAgents,
      setPromptHistoryOpen,
      beginPresetSetup,
      openHistory,
      openWorkspaceJobs,
      openExtensions,
      openWorkspace,
      openRepositoryBrowser,
      openCapturedChanges,
      setMessages,
    ],
  )

  // Helper to apply insertText for slash commands - returns true if handled
  const applySlashInsertText = useCallback(
    (selected: MatchedSlashCommand): boolean => {
      if (selected.insertText != null && slashContext.startIndex >= 0) {
        const before = inputValue.slice(0, slashContext.startIndex)
        const after = inputValue.slice(
          slashContext.startIndex + 1 + slashContext.query.length,
        )
        setInputValue({
          text: before + selected.insertText + after,
          cursorPosition: before.length + selected.insertText.length,
          lastEditDueToNav: false,
        })
        setSlashSelectedIndex(0)
        return true
      }
      return false
    },
    [slashContext, inputValue, setInputValue, setSlashSelectedIndex],
  )

  // Click handler for slash menu items - executes command or inserts text
  const handleSlashItemClick = useCallback(
    async (index: number) => {
      const selected = slashMatches[index]
      if (!selected) return

      // If the command has insertText, insert it instead of executing
      if (applySlashInsertText(selected)) return

      // Execute the selected slash command immediately
      const commandString = `/${selected.id}`
      setSlashSelectedIndex(0)

      const result = await onSubmitPrompt(commandString, agentMode)
      handleCommandResult(result)
    },
    [
      slashMatches,
      applySlashInsertText,
      setSlashSelectedIndex,
      onSubmitPrompt,
      agentMode,
      handleCommandResult,
    ],
  )

  const inputValueRef = useRef(inputValue)
  const cursorPositionRef = useRef(cursorPosition)
  // Sync refs synchronously during render — no useEffect needed, avoids
  // scheduling overhead on the hot keystroke path.
  inputValueRef.current = inputValue
  cursorPositionRef.current = cursorPosition

  const handleOpenFeedbackForMessage = useCallback(
    (
      id: string | null,
      options?: {
        category?: FeedbackCategory
        footerMessage?: string
        errors?: Array<{ id: string; message: string }>
      },
    ) => {
      saveCurrentInput(inputValueRef.current, cursorPositionRef.current)
      openFeedbackForMessage(id, options)
    },
    [saveCurrentInput, openFeedbackForMessage],
  )

  const handleMessageFeedback = useCallback(
    (
      id: string,
      options?: {
        category?: FeedbackCategory
        footerMessage?: string
        errors?: Array<{ id: string; message: string }>
      },
    ) => {
      handleOpenFeedbackForMessage(id, options)
    },
    [handleOpenFeedbackForMessage],
  )

  // Edit & resend: capture the edited message id at click time so a re-render
  // between click and submit cannot desync the truncation index lookup.
  const handleEditMessage = useCallback(
    (messageId: string, content: string) => {
      if (hasProcessingImages() || hasProcessingFiles()) {
        showClipboardMessage(
          'Wait for attachments to finish before editing an earlier prompt.',
        )
        return
      }
      if (!editOriginDraft.current) {
        const current = useChatStore.getState()
        editOriginDraft.current = {
          input: {
            text: current.inputValue,
            cursorPosition: current.cursorPosition,
            lastEditDueToNav: current.lastEditDueToNav,
          },
          attachments: [...current.pendingAttachments],
        }
        current.clearPendingAttachments()
      }
      setEditingMessageId(messageId)
      setInputValue({
        text: content,
        cursorPosition: content.length,
        lastEditDueToNav: false,
      })
      setInputFocused(true)
      inputRef.current?.focus()
    },
    [setInputValue, setInputFocused, inputRef],
  )

  // Insert a command (e.g. a plan block command) into the input without
  // submitting. Sets the text, positions the cursor at the end, and focuses
  // the input so the user can hit Enter to submit or edit the text first.
  const handleInsertCommand = useCallback(
    (command: string) => {
      restoreEditDraft()
      setInputValue({
        text: command,
        cursorPosition: command.length,
        lastEditDueToNav: false,
      })
      setInputFocused(true)
      inputRef.current?.focus()
    },
    [setInputValue, setInputFocused, inputRef, restoreEditDraft],
  )

  const handleExitFeedback = useCallback(() => {
    const { value, cursor } = restoreSavedInput()
    setInputValue({
      text: value,
      cursorPosition: cursor,
      lastEditDueToNav: false,
    })
    setInputFocused(true)
    resetHistoryNavigation()
  }, [
    restoreSavedInput,
    setInputValue,
    setInputFocused,
    resetHistoryNavigation,
  ])

  const handleCloseFeedback = useCallback(() => {
    closeFeedback()
    handleExitFeedback()
  }, [closeFeedback, handleExitFeedback])

  const handleExitPublish = useCallback(() => {
    closePublish()
    setInputFocused(true)
  }, [closePublish, setInputFocused])

  const handleReviewOptionSelect = useCallback(
    (reviewText: string) => {
      closeReviewScreen()
      setInputFocused(true)
      // Submit the review request
      onSubmitPrompt(reviewText, agentMode)
        .then((result) => handleCommandResult(result))
        .catch((error) => {
          logger.error({ error }, '[review] Failed to submit review prompt')
          showClipboardMessage('Failed to send review request', {
            durationMs: 3000,
          })
        })
    },
    [
      closeReviewScreen,
      setInputFocused,
      onSubmitPrompt,
      agentMode,
      handleCommandResult,
    ],
  )

  const handleCloseReviewScreen = useCallback(() => {
    closeReviewScreen()
    setInputFocused(true)
  }, [closeReviewScreen, setInputFocused])

  const handleReviewCustom = useCallback(() => {
    closeReviewScreen()
    setInputMode('review')
    setInputFocused(true)
  }, [closeReviewScreen, setInputMode, setInputFocused])

  const handlePublish = useCallback(
    async (agentIds: string[]) => {
      await publishMutation.mutateAsync(agentIds)
    },
    [publishMutation],
  )

  // Focus the composer only while its conversation scope is visible.
  useEffect(() => {
    if (
      permissionsOpen ||
      readerRequest ||
      workspaceOwnsInput ||
      queueScreenOpen ||
      attachmentManagerOpen ||
      commandPaletteOpen ||
      promptHistoryOpen ||
      modelRoutePickerOpen ||
      providerFlowOpen ||
      askUserState ||
      reviewMode ||
      planSessionPickerCommand ||
      modeMenuOpen ||
      conversationControls.activeRef.current
    )
      return
    inputRef.current?.focus()
  }, [
    feedbackMode,
    askUserState,
    permissionsOpen,
    readerRequest,
    workspaceOwnsInput,
    queueScreenOpen,
    attachmentManagerOpen,
    commandPaletteOpen,
    promptHistoryOpen,
    modelRoutePickerOpen,
    providerFlowOpen,
    reviewMode,
    planSessionPickerCommand,
    modeMenuOpen,
    inputRef,
  ])

  const handleSubmit = useCallback(
    async (latest?: InputValue) => {
      if (
        workspaceFocusRef.current !== 'chat' ||
        blockedOverlay() ||
        modeMenuOpenRef.current ||
        attachmentManagerOpenRef.current ||
        conversationControls.activeRef.current ||
        usePermissionsStore.getState().isOpen ||
        useOutputReaderStore.getState().request !== null
      )
        return
      const submittedText = latest?.text ?? useChatStore.getState().inputValue
      if (composerDestination.kind === 'lead' && (
        composerDestination.chatId !== getCurrentChatId() ||
        managedLead !== composerDestination.chatId || attachedBackend
      )) {
        setComposerNotice('The selected Lead is no longer the authenticated conversation. Your draft is kept; choose a destination again.')
        return
      }
      if (composerDestination.kind === 'guidance') {
        const target = activityRows.find((row) =>
          row.turnId === composerDestination.turnId && row.agentId === composerDestination.agentId)
        const canSend = !!target && target.turnId !== null && (attachedBackend
          ? servedActivity.canSteer(target.turnId, target.agentId)
          : canSteerRun(target.turnId, target.agentId))
        if (!canSend || !target || target.turnId === null) {
          setComposerNotice('The exact guidance target is no longer live. Your draft is kept; select a live agent again.')
          return
        }
        if (useChatStore.getState().pendingAttachments.length) {
          setComposerNotice('Guidance accepts text only. Your session attachments and draft are kept.')
          return
        }
        if (!submittedText.trim()) return
        const receipt = attachedBackend
          ? servedActivity.steer(target.turnId, target.agentId, submittedText)
          : steerRun(target.turnId, target.agentId, submittedText)
        if (receipt.status === 'rejected') {
          setComposerNotice(receipt.reason === 'full' ? 'Guidance queue is full. Your draft is kept.'
            : 'The exact guidance target is unavailable. Your draft is kept.')
          return
        }
        const sentDestination = JSON.stringify(composerDestination)
        const sentScope = activityScope
        setInputValue({ text: '', cursorPosition: 0, lastEditDueToNav: false })
        setComposerNotice(`Guidance queued for ${target.label}.`)
        void receipt.settled.then((settled) => {
          if (activityScope !== sentScope || JSON.stringify(workspaceNavigation.composerDestination(sentScope)) !== sentDestination) return
          setComposerNotice(settled === 'applied'
            ? `Guidance reached ${target.label}'s next step.`
            : `Guidance was not delivered to ${target.label}.`)
        })
        return
      }
      // Provider commands may contain credential-like arguments; never copy them into the terminal title.
      if (submittedText.trim() && !/^\s*\/(setup|provider|models)(?:\s|$)/i.test(submittedText)) {
        setTerminalTitle(submittedText)
      }
      const result = await onSubmitPrompt(
        submittedText,
        agentMode,
        {
          editMessageId: editingMessageId ?? undefined,
        },
      )
      handleCommandResult(result)
    },
    [
      onSubmitPrompt,
      agentMode,
      handleCommandResult,
      editingMessageId,
      setInputValue,
      canSteerRun,
      steerRun,
      composerDestination,
      activityScope,
      managedLead,
      attachedBackend,
      activityRows,
      servedActivity,
    ],
  )

  const totalMentionMatches = agentMatches.length + fileMatches.length
  const historyNavUpEnabled =
    lastEditDueToNav ||
    (cursorPosition === 0 &&
      ((slashContext.active && slashSelectedIndex === 0) ||
        (mentionContext.active && agentSelectedIndex === 0) ||
        (!slashContext.active && !mentionContext.active)))
  const historyNavDownEnabled =
    lastEditDueToNav ||
    (cursorPosition === inputValue.length &&
      ((slashContext.active &&
        slashSelectedIndex === slashMatches.length - 1) ||
        (mentionContext.active &&
          agentSelectedIndex === totalMentionMatches - 1) ||
        (!slashContext.active && !mentionContext.active)))

  // Build keyboard state from store values
  const chatKeyboardState: ChatKeyboardState = useMemo(
    () => ({
      ...createDefaultChatKeyboardState(),
      inputMode,
      inputValue: feedbackMode ? feedbackText : inputValue,
      cursorPosition,
      isStreaming,
      isWaitingForResponse,
      feedbackMode,
      focusedAgentId,
      slashMenuActive: slashContext.active,
      mentionMenuActive: mentionContext.active,
      slashSelectedIndex,
      agentSelectedIndex,
      slashMatchesLength: slashMatches.length,
      totalMentionMatches: agentMatches.length + fileMatches.length,
      disableSlashSuggestions:
        getInputModeConfig(inputMode).disableSlashSuggestions,
      historyNavUpEnabled,
      historyNavDownEnabled,
      nextCtrlCWillExit,
      queuePaused,
      queuedCount,
      editingMessageId,
    }),
    [
      inputMode,
      inputValue,
      feedbackText,
      cursorPosition,
      isStreaming,
      isWaitingForResponse,
      feedbackMode,
      focusedAgentId,
      slashContext.active,
      mentionContext.active,
      slashSelectedIndex,
      agentSelectedIndex,
      slashMatches.length,
      agentMatches.length,
      fileMatches.length,
      historyNavUpEnabled,
      historyNavDownEnabled,
      nextCtrlCWillExit,
      queuePaused,
      queuedCount,
      editingMessageId,
    ],
  )

  const handlePasteLongText = useCallback((pastedText: string) => {
    const id = crypto.randomUUID()
    const preview = pastedText.slice(0, 100).replace(/\n/g, ' ')
    useChatStore.getState().addPendingTextAttachment({
      id,
      content: pastedText,
      preview,
      charCount: pastedText.length,
    })
    showClipboardMessage(
      `📋 Pasted text (${pastedText.length.toLocaleString()} chars)`,
      { durationMs: 5000 },
    )
  }, [])

  // Keyboard handlers
  const chatKeyboardHandlers: ChatKeyboardHandlers = useMemo(
    () => ({
      onExitInputMode: () => setInputMode('default'),
      onExitFeedbackMode: handleCloseFeedback,
      onClearFeedbackInput: () => {
        setFeedbackText('')
        useFeedbackStore.getState().setFeedbackCursor(0)
      },
      onClearInput: () =>
        editingMessageId
          ? restoreEditDraft()
          : setInputValue({
              text: '',
              cursorPosition: 0,
              lastEditDueToNav: false,
            }),
      onCancelEdit: restoreEditDraft,
      onBackspaceExitMode: () => setInputMode('default'),
      onInterruptStream: () => interruptStreaming(abortControllerRef.current),
      onSlashMenuDown: () => setSlashSelectedIndex((prev) => prev + 1),
      onSlashMenuUp: () => setSlashSelectedIndex((prev) => prev - 1),
      onSlashMenuTab: () => {
        // Do nothing if there's only one match - user needs to press Enter to select
        if (slashMatches.length <= 1) return
        setSlashSelectedIndex((prev) => (prev + 1) % slashMatches.length)
      },
      onSlashMenuShiftTab: () =>
        setSlashSelectedIndex(
          (prev) => (slashMatches.length + prev - 1) % slashMatches.length,
        ),
      onSlashMenuSelect: async () => {
        const selected = slashMatches[slashSelectedIndex] || slashMatches[0]
        if (!selected) return

        // If the command has insertText, insert it instead of executing
        if (applySlashInsertText(selected)) return

        // Execute the selected slash command immediately
        const commandString = `/${selected.id}`
        setSlashSelectedIndex(0)

        const result = await onSubmitPrompt(commandString, agentMode)

        handleCommandResult(result)
      },
      onSlashMenuComplete: () => {
        // Complete the word without executing - same as clicking on the item
        const selected = slashMatches[slashSelectedIndex] || slashMatches[0]
        if (!selected || slashContext.startIndex < 0) return

        // If the command has insertText, insert it instead of the command
        if (applySlashInsertText(selected)) return

        const before = inputValue.slice(0, slashContext.startIndex)
        const after = inputValue.slice(
          slashContext.startIndex + 1 + slashContext.query.length,
        )
        const replacement = `/${selected.id} `
        setInputValue({
          text: before + replacement + after,
          cursorPosition: before.length + replacement.length,
          lastEditDueToNav: false,
        })
        setSlashSelectedIndex(0)
      },
      onMentionMenuDown: () => setAgentSelectedIndex((prev) => prev + 1),
      onMentionMenuUp: () => setAgentSelectedIndex((prev) => prev - 1),
      onMentionMenuTab: () => {
        const totalMatches = agentMatches.length + fileMatches.length
        if (totalMatches === 0) return
        setAgentSelectedIndex((prev) => (prev + 1) % totalMatches)
      },
      onMentionMenuShiftTab: () => {
        const totalMatches = agentMatches.length + fileMatches.length
        if (totalMatches === 0) return
        setAgentSelectedIndex(
          (prev) => (totalMatches + prev - 1) % totalMatches,
        )
      },
      onMentionMenuSelect: () => {
        if (mentionContext.startIndex < 0) return

        const trySelectAtIndex = (index: number): boolean => {
          const resolved = resolveMentionReplacement(
            index,
            agentMatches,
            fileMatches,
            false,
          )
          if (!resolved) return false
          if (resolved.selectedFile) {
            addPendingFileMention(
              resolved.selectedFile.filePath,
              resolved.selectedFile.isDirectory,
              getProjectRoot(),
            )
          }
          const { text, cursorPosition } = buildMentionReplacement(
            inputValue,
            mentionContext.startIndex,
            mentionContext.query,
            resolved.replacement,
          )
          setInputValue({ text, cursorPosition, lastEditDueToNav: false })
          setAgentSelectedIndex(0)
          return true
        }

        // Try current selection, fall back to first item
        trySelectAtIndex(agentSelectedIndex) || trySelectAtIndex(0)
      },
      onMentionMenuComplete: () => {
        // Complete the word without executing - same as select for mentions
        if (mentionContext.startIndex < 0) return

        const resolved = resolveMentionReplacement(
          agentSelectedIndex,
          agentMatches,
          fileMatches,
          true,
        )
        if (!resolved) return
        if (resolved.selectedFile) {
          addPendingFileMention(
            resolved.selectedFile.filePath,
            resolved.selectedFile.isDirectory,
            getProjectRoot(),
          )
        }
        const { text, cursorPosition } = buildMentionReplacement(
          inputValue,
          mentionContext.startIndex,
          mentionContext.query,
          resolved.replacement,
        )
        setInputValue({ text, cursorPosition, lastEditDueToNav: false })
        setAgentSelectedIndex(0)
      },
      onOpenFileMenuWithTab: () => {
        const safeCursor = Math.max(
          0,
          Math.min(cursorPosition, inputValue.length),
        )
        let wordStart = safeCursor
        while (wordStart > 0 && !/\s/.test(inputValue[wordStart - 1]!)) {
          wordStart--
        }
        if (wordStart < safeCursor) {
          openFileMenuWithTab()
          return true
        }
        return false
      },
      onHistoryUp: navigateUp,
      onHistoryDown: navigateDown,
      onToggleAgentMode: () => { if (!attachedBackend) toggleAgentMode() },
      onUnfocusAgent: () => {
        setFocusedAgentId(null)
        setInputFocused(true)
        inputRef.current?.focus()
      },
      onClearQueue: () => {
        if (hasQueuedReview()) handleCtrlC()
        else cancelQueuedMessages()
      },
      onExitAppWarning: () => handleCtrlC(),
      onExitApp: () => handleCtrlC(),
      onBashHistoryUp: navigateUp,
      onBashHistoryDown: navigateDown,
      onPasteImage: () => {
        const placeholderPath = addClipboardPlaceholder()

        // Process the image in the background
        setTimeout(() => {
          const result = readClipboardImage()
          if (!result.success || !result.imagePath) {
            useChatStore.getState().removePendingImage(placeholderPath)
            showClipboardMessage(result.error || 'Failed to paste image', {
              durationMs: 3000,
            })
            return
          }

          const cwd = getProjectRoot() ?? process.cwd()
          addPendingImageFromFile(result.imagePath, cwd, placeholderPath).catch(
            (error) => {
              logger.error({ error }, 'Failed to add pending image from file')
              showClipboardMessage('Failed to add image', { durationMs: 3000 })
            },
          )
        }, 0)
      },
      onPasteImagePath: (imagePath: string) => {
        const cwd = getProjectRoot() ?? process.cwd()
        validateAndAddImage(imagePath, cwd).catch((error) => {
          logger.error({ error, imagePath }, 'Failed to validate and add image')
          showClipboardMessage('Failed to add image', { durationMs: 3000 })
        })
      },
      onPasteFilePath: (filePath: string, isDirectory: boolean) => {
        addPendingFileFromPath(filePath, isDirectory)
      },
      onPasteText: (text: string) => {
        if (text.length > LONG_TEXT_THRESHOLD) {
          handlePasteLongText(text)
          return
        }

        setInputValue((prev) => {
          const before = prev.text.slice(0, prev.cursorPosition)
          const after = prev.text.slice(prev.cursorPosition)
          return {
            text: before + text + after,
            cursorPosition: before.length + text.length,
            lastEditDueToNav: false,
          }
        })
      },
      onScrollUp: scrollUp,
      onScrollDown: scrollDown,
      onToggleAll: handleToggleAll,
      onToggleCommandPalette: () => setCommandPaletteOpen((prev) => !prev),
      onOpenAgentActivity: openAgentActivity,
      onOpenWorkspaceJobs: openWorkspaceJobs,
      onOpenExtensions: openExtensions,
      onOpenWorkspace: openWorkspace,
      onTogglePromptHistory: () => setPromptHistoryOpen((prev) => !prev),
    }),
    [
      handleCloseFeedback,
      setFeedbackText,
      setInputValue,
      abortControllerRef,
      interruptStreaming,
      setSlashSelectedIndex,
      slashMatches,
      slashSelectedIndex,
      slashContext,
      inputValue,
      applySlashInsertText,
      onSubmitPrompt,
      agentMode,
      handleCommandResult,
      setAgentSelectedIndex,
      agentMatches,
      fileMatches,
      agentSelectedIndex,
      mentionContext,
      cursorPosition,
      openFileMenuWithTab,
      navigateUp,
      navigateDown,
      toggleAgentMode,
      setFocusedAgentId,
      setInputFocused,
      inputRef,
      handleCtrlC,
      hasQueuedReview,
      cancelQueuedMessages,
      scrollUp,
      scrollDown,
      handleToggleAll,
      editingMessageId,
      restoreEditDraft,
      handlePasteLongText,
      setPromptHistoryOpen,
      openAgentActivity,
      openWorkspaceJobs,
      openExtensions,
      openWorkspace,
    ],
  )

  // Use the chat keyboard hook
  useChatKeyboard({
    state: chatKeyboardState,
    handlers: chatKeyboardHandlers,
    isDisabled: () =>
      workspaceFocusRef.current !== 'chat' ||
      blockedOverlay() ||
      modeMenuOpenRef.current ||
      attachmentManagerOpenRef.current ||
      conversationControls.activeRef.current ||
      usePermissionsStore.getState().isOpen ||
      inputRef.current?.hasFocus?.() === false ||
      useOutputReaderStore.getState().request !== null,
    disabled:
      modeMenuOpen ||
      permissionsOpen ||
      attachmentManagerOpen ||
      conversationControls.active ||
      readerRequest !== null ||
      queueScreenOpen ||
      askUserState !== null ||
      reviewMode ||
      commandPaletteOpen ||
      promptHistoryOpen ||
      modelRoutePickerOpen ||
      providerFlowOpen ||
      planSessionPickerCommand !== null,
  })
  useLayoutEffect(() => {
    if (
      (permissionsOpen ||
        readerRequest ||
        agentActivity ||
        queueScreenOpen ||
        attachmentManagerOpen ||
        commandPaletteOpen ||
        promptHistoryOpen ||
        modelRoutePickerOpen ||
        providerFlowOpen ||
        askUserState ||
        reviewMode ||
        planSessionPickerCommand) &&
      conversationControls.activeRef.current
    )
      conversationControls.leave(false)
  }, [
    permissionsOpen,
    readerRequest,
    agentActivity,
    queueScreenOpen,
    attachmentManagerOpen,
    commandPaletteOpen,
    promptHistoryOpen,
    modelRoutePickerOpen,
    providerFlowOpen,
    askUserState,
    reviewMode,
    planSessionPickerCommand,
    conversationControls.leave,
  ])

  // Sync message block context to zustand store for child components
  const setMessageBlockContext = useMessageBlockStore(
    (state) => state.setContext,
  )
  const setMessageBlockCallbacks = useMessageBlockStore(
    (state) => state.setCallbacks,
  )
  useEffect(() => {
    useMessageBlockStore
      .getState()
      .pruneViews(messages.map((message) => message.id))
  }, [messages])

  // Update context when values change - useLayoutEffect ensures synchronous updates
  // to prevent message loss during rapid streaming (race condition fix)
  useLayoutEffect(() => {
    setMessageBlockContext({
      theme,
      markdownPalette,
      messageTree,
      isWaitingForResponse,
      timerStartTime,
      availableWidth: messageAvailableWidth,
    })
  }, [
    theme,
    markdownPalette,
    messageTree,
    isWaitingForResponse,
    timerStartTime,
    messageAvailableWidth,
    setMessageBlockContext,
  ])

  // Update callbacks once (they're stable)
  useEffect(() => {
    setMessageBlockCallbacks({
      onToggleCollapsed: handleCollapseToggle,
      onBuildFast: handleBuildFast,
      onFeedback: handleMessageFeedback,
      onCloseFeedback: handleCloseFeedback,
      onEditMessage: handleEditMessage,
      onInsertCommand: handleInsertCommand,
    })
  }, [
    handleCollapseToggle,
    handleBuildFast,
    handleMessageFeedback,
    handleCloseFeedback,
    handleEditMessage,
    handleInsertCommand,
    setMessageBlockCallbacks,
  ])

  const modeConfig = getInputModeConfig(inputMode)
  const hasSlashSuggestions =
    slashContext.active &&
    slashSuggestionItems.length > 0 &&
    !modeConfig.disableSlashSuggestions
  const hasMentionSuggestions =
    !slashContext.active &&
    mentionContext.active &&
    (agentSuggestionItems.length > 0 ||
      fileSuggestionItems.length > 0 ||
      fileSuggestionStatus !== 'idle')
  const hasSuggestionMenu = hasSlashSuggestions || hasMentionSuggestions
  const mentionSuggestionState = getMentionSuggestionStatus({
    active: mentionContext.active,
    fileStatus: fileSuggestionStatus,
    agentMatchCount: agentSuggestionItems.length,
    fileMatchCount: fileSuggestionItems.length,
  })

  const { metrics: inputLayoutMetrics, measurementKey: inputMeasurementKey } =
    useMemo(() => {
      const text = inputValue ?? ''
      const contentFit = inputContentFit(text, cursorPosition, inputFocused)
      // Measure at the columns the text actually wraps at. MultilineInput draws
      // inside its own 1-column horizontal wrapper padding, so measuring at the
      // outer inputWidth here would count fewer rows than the box renders — and
      // that disagreement is what let a wrapped value still be treated as
      // single-line (centered) while the box needed several rows.
      //
      // `inputWrapColumns` is the ONE definition of that subtraction: the box
      // derives the columns it checks the forwarded key against from the same
      // helper, so the two cannot drift by a column and the row count computed
      // here is exactly the one the box would compute — that equality is what
      // lets the box reuse this measurement instead of re-wrapping the same
      // value on every keystroke.
      const cols = inputWrapColumns(inputWidth)
      return {
        metrics: computeInputLayoutMetrics({
          layoutContent: text,
          cursorOffset: cursorPosition,
          contentFit,
          cols,
          // UNCAPPLED row measurement. The forwarded `totalLines` is a PRE-CLAMP row
          // fact: chat-input-bar forwards it to two MultilineInput mounts that are
          // given different `maxHeight`s, and each box derives its own height AND
          // its own `isScrollable` by comparing that row count against the cap it
          // actually draws with. Measuring to a cap here would saturate the count at
          // this caller's cap, and a box with a taller cap would then be told the
          // content fits on a frame where it must scroll. This caller's own
          // centering decision is clamped separately below.
          maxHeight: Number.MAX_SAFE_INTEGER,
        }),
        // Supplied to the box as the identity of the measurement: a producer-side
        // key over the same raw value and columns the box derives its own key
        // from. The box trusts the forwarded count only while the two keys
        // match, which is what turns a stale or wrong-width count into one extra
        // local wrap pass instead of a mis-sized box.
        measurementKey: multilineInputMeasurementKey(text, cols, contentFit),
      }
    }, [inputValue, cursorPosition, inputWidth, inputFocused])
  // The screen still owns a ceiling for its own layout decision ("is the input
  // taller than the box I give it"), applied to the uncapped row fact rather
  // than baked into the measurement the box consumes.
  const inputHeightCap = Math.floor(terminalHeight / 2)
  const inputHeightLines = Math.min(
    inputLayoutMetrics.heightLines,
    Math.max(1, inputHeightCap),
  )
  const isMultilineInput = inputLayoutMetrics.totalLines > 1
  const shouldCenterInputVertically = !hasSuggestionMenu && !isMultilineInput
  const statusIndicatorState = getStatusIndicatorState({
    statusMessage: null,
    streamStatus,
    nextCtrlCWillExit,
    isConnected,
    authStatus,
    showReconnectionMessage,
    isRetrying,
    isAskUserActive: askUserState !== null,
    activeAgentTypes,
  })
  const hasStatusIndicatorContent =
    statusIndicatorState.kind !== 'idle' || Boolean(statusMessage)

  const inputBoxTitle = useMemo(() => {
    const segments: string[] = []

    if (queuePreviewTitle) {
      segments.push(queuePreviewTitle)
    } else if (pausedQueueText) {
      segments.push(`⏸ ${pausedQueueText}`)
    }

    if (segments.length === 0) {
      return undefined
    }

    return ` ${segments.join('   ')} `
  }, [queuePreviewTitle, pausedQueueText])

  const shouldShowStatusLine =
    !feedbackMode &&
    (hasStatusIndicatorContent ||
      hasUnreadCoordination ||
      agentStatus.hasWorkers ||
      (!askUserState && terminalHeight >= 8) ||
      shouldShowQueuePreview ||
      shouldForceStatusLineForIndex(indexStatus) ||
      !isAtBottom)
  // The attached server owns its routing and checkout; don't show local
  // configuration as if it described that remote session.
  const showComposerContext = !attachedBackend && !feedbackMode && !reviewMode && terminalHeight >= 8
  useEffect(() => {
    const keys = conversationUpdateKeys(messages)
    const observed = observedUpdates.current
    const unseen = observed
      ? [...keys].filter((key) => !observed.has(key)).length
      : 0
    observedUpdates.current = keys
    if (isAtBottom && !readerRequest && !queueScreenOpen && !agentActivity)
      setUnreadUpdates(0)
    else if (unseen) setUnreadUpdates((previous) => previous + unseen)
  }, [messages, isAtBottom, readerRequest, queueScreenOpen, agentActivity])

  const handleCloseModelRoutePicker = useCallback(() => {
    setModelRoutePickerOpen(false)
    setInputFocused(true)
  }, [setInputFocused])

  const handleProviderPickerSelect = useCallback((selection: ProviderPickerSelection) => {
    if (selection.type === 'cancel') {
      setProviderPickerOpen(false)
      setInputFocused(true)
    } else if (selection.type === 'custom') {
      setProviderSetup({ draft: buildCustomProviderSetupDraft(selection.provider) })
      setProviderPickerOpen(false)
    } else if (selection.type === 'preset' || selection.type === 'connect-codex') {
      beginPresetSetup(selection.type === 'preset' ? selection.preset : 'codex')
    }
  }, [beginPresetSetup, setInputFocused])

  const handlePlanSessionPickerCancel = useCallback(() => {
    setPlanSessionPickerCommand(null)
    setInputFocused(true)
  }, [setInputFocused])

  const handlePlanSessionPickerSelect = useCallback(
    (sessionDir: string) => {
      const command = planSessionPickerCommand
      if (!command) return

      setPlanSessionPickerCommand(null)
      setInputFocused(true)

      // The registry switches mode only after the prompt passes preflight.
      // A picker selection is an action, not ownership of a newer draft.
      onSubmitPrompt(`/${command} ${sessionDir}`, agentMode, {
        preserveInputValue: true,
      })
        .then((result) => handleCommandResult(result))
        .catch((error) => {
          logger.error(
            { error, command, sessionDir },
            '[plan-session-picker] Failed to submit selected plan session',
          )
          showClipboardMessage('Failed to open plan session', {
            durationMs: 3000,
          })
        })
    },
    [
      planSessionPickerCommand,
      setInputFocused,
      onSubmitPrompt,
      agentMode,
      handleCommandResult,
    ],
  )

  const permissionsScreen = permissionsOpen ? (
    <RetainedShellOverlay suspended={!!askUserState} zIndex={200} backgroundColor={theme.surface}>
      <PermissionsScreen
        suspended={!!askUserState}
        isInputActive={permissionsOwnsInput}
        onClose={() => usePermissionsStore.getState().close()}
        onApplied={(message) => {
          setMessages((previous) => [...previous, getSystemMessage(message)])
          usePermissionsStore.getState().close()
          if (!agentActivityOpenRef.current) scrollToLatest()
        }}
      />
    </RetainedShellOverlay>
  ) : null

  const foregroundPanel = (() => {
  if (inputMode === 'connect:chatgpt' && !attachedBackend) {
    return <ChatGptConnectBanner
      onClose={() => { setCodexSetupScope(undefined); setInputFocused(true) }}
      onConfigure={() => {
        try { setProviderSetup({ draft: buildPresetSetupDraft('codex'), scope: codexSetupScope }) }
        catch (error) {
          setMessages((prev) => [...prev, getSystemMessage(error instanceof Error ? error.message : 'Codex setup could not be opened.')])
        }
        setCodexSetupScope(undefined)
        setInputMode('default')
        setInputFocused(true)
      }}
    />
  }
  if (providerEdit && !attachedBackend) {
    return <ProviderEditScreen
      intent={providerEdit.intent}
      preferredScope={providerEdit.scope}
      onBack={() => { setProviderEdit(null); setInputFocused(true) }}
      onApplied={(outcome) => {
        setProviderEdit(null)
        setProviderSetup(null)
        setInputFocused(true)
        setMessages((prev) => [...prev, getSystemMessage(describeProviderEditOutcome(outcome))])
      }}
    />
  }
  if (providerSetup && !attachedBackend) {
    return <ProviderSetupModelScreen
      draft={providerSetup.draft}
      currentModel={displayModelId(loadProviderConfigSync().config.defaultModel)}
      onBack={() => { setProviderSetup(null); setProviderPickerOpen(true) }}
      onSelect={(intent) => setProviderEdit({ intent, scope: providerSetup.scope })}
    />
  }

  // The model route picker owns keyboard focus while open.
  if (modelRoutePickerOpen && !attachedBackend) {
    return <ModelRoutePicker
      onClose={handleCloseModelRoutePicker}
      onOpenProviderSetup={() => {
        setModelRoutePickerOpen(false)
        setProviderPickerOpen(true)
      }}
    />
  }

  if (commandPaletteOpen) {
    return (
      <CommandPaletteScreen
        slashCommands={filteredSlashCommands}
        fileTree={fileTree}
        fileInventoryState={fileInventoryState}
        actions={[
          {
            id: 'attachments',
            label: 'Attachments',
            description: 'Inspect, retry and recover composer attachments',
            onSelect: () => {
              setCommandPaletteOpen(false)
              attachmentManagerOpenRef.current = true
              setAttachmentManagerOpen(true)
            },
          },
          {
            ...workspacePalette('activity', chrome.t),
            onSelect: () => {
              setCommandPaletteOpen(false)
              openAgentActivity()
            },
          },
          ...(!attachedBackend && !managedLead ? [{
            id: 'setup-workspace-lead',
            label: 'Set up Lead',
            description: 'Designate this conversation as the Lead for managed workers',
            onSelect: () => {
              setCommandPaletteOpen(false)
              openWorkspace()
              void setUpWorkspaceLead()
            },
          }] : []),
          {
            ...workspacePalette('files', chrome.t),
            onSelect: () => {
              setCommandPaletteOpen(false)
              openRepositoryBrowser('files')
            },
          },
          {
            ...workspacePalette('changes', chrome.t),
            onSelect: () => {
              setCommandPaletteOpen(false)
              openRepositoryBrowser('changes')
            },
          },
          {
            ...workspacePalette('captured-changes', chrome.t),
            onSelect: () => {
              setCommandPaletteOpen(false)
              openCapturedChanges()
            },
          },
          {
            id: 'session-details',
            label: 'Session details',
            description:
              'Inspect configured routing, context and source health',
            onSelect: () => {
              setCommandPaletteOpen(false)
              useOutputReaderStore.getState().open({
                document: createJsonDocument(
                  'session-details',
                  'Session details · captured now',
                  {
                    capturedAt: new Date().toISOString(),
                    workspace: getProjectRoot(),
                    authority: attachedBackend ? ATTACHED_MODE_NOTICE
                      : localAdmission?.ok ? localAdmission.mode : localAdmission?.reason,
                    ...(!attachedBackend && {
                      selectedMode: agentMode,
                      configuredModelForSelectedMode: modelName ?? 'Not resolved',
                    }),
                    run: statusIndicatorState.kind,
                    context: contextWindowUsage ?? 'Not reported',
                    compaction: compactionNotice ?? 'Not reported',
                    sessionCostCents,
                    index: indexStatus ?? 'No source status reported',
                    freshness:
                      'This is a retained UI snapshot; reopen Session details to refresh it.',
                  },
                ),
              })
            },
          },
          {
            id: 'work-queue',
            label: 'Work queue',
            description: 'Inspect, edit, reorder and recover queued prompts',
            onSelect: () => {
              setCommandPaletteOpen(false)
              pauseQueue()
              queueScreenOpenRef.current = true
              setQueueScreenOpen(true)
            },
          },
          {
            id: 'answer-citations', label: 'Answer citations', description: 'Inspect source locations in the latest completed answer',
            onSelect: () => { setCommandPaletteOpen(false); openAnswerCitations(undefined, true) },
          },
          {
            ...workspacePalette('terminal', chrome.t),
            onSelect: () => { setCommandPaletteOpen(false); openTaskTerminals() },
          },
          {
            ...workspacePalette('workboard', chrome.t),
            onSelect: () => { setCommandPaletteOpen(false); openWorkboard() },
          },
          {
            ...workspacePalette('dock', chrome.t),
            onSelect: () => { setCommandPaletteOpen(false); openDockView() },
          },
          {
            ...workspacePalette('preferences', chrome.t),
            onSelect: () => { setCommandPaletteOpen(false); openWorkspacePreferences() },
          },
          {
            id: 'navigation-keymap', label: 'Navigation keymap', description: 'Review custom bare-Chat shortcuts and two-key chords',
            onSelect: () => { setCommandPaletteOpen(false); openWorkspaceKeymap() },
          },
          {
            ...workspacePalette('problems', chrome.t),
            onSelect: () => { setCommandPaletteOpen(false); openProblems() },
          },
          {
            id: 'browse-output',
            label: 'Browse output',
            description: 'Inspect captured text, logs and tool results',
            onSelect: () => {
              setCommandPaletteOpen(false)
              useOutputReaderStore.getState().open()
            },
          },
          {
            id: 'find-conversation',
            label: 'Find in conversation',
            description: 'Search retained collapsed and offscreen output',
            onSelect: () => {
              setCommandPaletteOpen(false)
              useOutputReaderStore.getState().open({ findConversation: true })
            },
          },
        ]}
        onClose={() => setCommandPaletteOpen(false)}
        onInsertText={(text) => {
          setInputValue((previous) => ({
            text:
              previous.text.slice(0, previous.cursorPosition) +
              text +
              previous.text.slice(previous.cursorPosition),
            cursorPosition: previous.cursorPosition + text.length,
            lastEditDueToNav: false,
          }))
          setInputFocused(true)
        }}
        onExecuteCommand={async (commandString) => {
          setCommandPaletteOpen(false)
          const preserveInputValue = /^\/(setup|provider|models|workspace|jobs|history|files|captured-changes)(?:\s|$)/i.test(commandString) || /^\/changes\s*$/i.test(commandString)
          const result = await onSubmitPrompt(commandString, agentMode, { preserveInputValue })
          handleCommandResult(result)
        }}
        onSelectFile={(filePath, isDirectory) => {
          setCommandPaletteOpen(false)
          addPendingFileMention(filePath, isDirectory, getProjectRoot())
          setInputValue((prev) => ({
            text:
              prev.text.slice(0, prev.cursorPosition) +
              `@${filePath} ` +
              prev.text.slice(prev.cursorPosition),
            cursorPosition: prev.cursorPosition + filePath.length + 2,
            lastEditDueToNav: false,
          }))
          setInputFocused(true)
          inputRef.current?.focus()
        }}
      />
    )
  }

  if (promptHistoryOpen) {
    return (
      <PromptHistorySearchScreen
        onClose={() => {
          setPromptHistoryOpen(false)
          setInputFocused(true)
        }}
        onSelectPrompt={(text) => {
          setInputValue({
            text,
            cursorPosition: text.length,
            lastEditDueToNav: false,
          })
          setInputFocused(true)
          inputRef.current?.focus()
        }}
      />
    )
  }

  if (providerPickerOpen && !attachedBackend) {
    return <ProviderPickerScreen onSelect={handleProviderPickerSelect} />
  }

  if (planSessionPickerCommand) {
    return (
      <PlanSessionPickerScreen
        command={planSessionPickerCommand}
        onSelectSession={handlePlanSessionPickerSelect}
        onCancel={handlePlanSessionPickerCancel}
      />
    )
  }

    return null
  })()

  return (
    <WorkspaceShell asciiFallback={asciiFallback}
      width={outerViewport.terminalWidth} height={outerViewport.terminalHeight}
      active={primaryDestination} focus={activityNavigation?.focus ?? 'chat'}
      blocked={workspacePreempted} attention={workspacePreempted ? 1 : 0}
      navigationKeys={activityRoutes.length === 0 ? workspaceKeyRouter.bindings : undefined}
      keyHint={activityRoutes.length === 0 && !workspacePreempted ? workspaceKeyRouter.hint : undefined}
      identity={attachedBackend ? { name: 'Attached session' } : {
        name: workspaceGit?.worktree || basename(workspaceRoot) || workspaceRoot,
        branch: workspaceGit?.branch,
      }}
      onNavigate={(destination) => destination === 'chat' ? dispatchWorkspace({ type: 'chat' }) : openRepositoryBrowser(destination)}
      onFocus={(pane) => { dispatchWorkspace({ type: 'focus', pane }) }}
      content={mountedWorkspaceFrames.map((frame, index) => {
        const routeIndex = activityRoutes.findIndex(route => workspaceRouteKey(route) === workspaceRouteKey(frame))
        const hidden = routeIndex < 0 || routeIndex !== activityRoutes.length - 1 || workspacePreempted || !!readerRequest
        const suspended = hidden || workspaceFocus !== 'content'
        const close = () => closeWorkspaceDestination(frame)
        const repositoryFrame = frame.kind === 'files' || frame.kind === 'changes'
        const showBreadcrumb = routeIndex > 0 && shellLayout.contentWidth >= 100 && shellLayout.contentHeight >= 26
        const routeLabels: Record<WorkspaceRoute['kind'], string> = {
          views: 'Saved workspace views', workspace: 'Workspace', activity: 'Agents', coordination: 'Sessions & inbox',
          jobs: 'Jobs', history: 'History', managed: 'Managed workers',
          extensions: 'Extensions', files: 'Files', changes: 'Changes', terminal: 'Task terminals', problems: 'Problems', workboard: 'Workboard', preferences: 'Preferences', dock: 'Worktree dock', keymap: 'Navigation keymap',
        }
        return (
          <box key={workspaceRouteKey(frame)} visible={!hidden} style={{
            position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
            zIndex: 100 + index, backgroundColor: repositoryFrame ? theme.background : theme.surface,
            overflow: 'hidden', flexDirection: 'column',
          }}>
            {showBreadcrumb && (
              <text height={1} flexShrink={0} fg={theme.muted} wrapMode="none">
                {` ${activityRoutes.slice(0, routeIndex + 1).map(({ kind }) => chrome.t(routeLabels[kind])).join(chrome.asciiFallback ? ' > ' : ' › ')}`}
              </text>
            )}
            <box width="100%" minHeight={0} flexGrow={1} overflow="hidden">
            <PaneInput suspended={suspended}>
            {repositoryFrame ? (
              <RepositoryBrowserScreen key={`${activityScope}:${views.epoch}`}
                retainedTabs={frame.kind === 'files' ? views.tabs : undefined}
                embedded manageScope problems={problems} openLocation={routeIndex >= 0 && frame.kind === 'files' ? frame.location : undefined} editorServices={repositoryEditor} mode={frame.kind} root={workspaceRoot} files={repositoryFiles} git={repositoryGit}
                gitIndex={repositoryIndex} gitCommit={repositoryCommit} gitDiscard={repositoryDiscard} gitMerge={repositoryMerge} historyPort={repositoryGit} reviewStore={repositoryReview} reviewRuns={repositoryReviewRuns}
                unavailable={attachedBackend ? 'Files and live Changes are not available from this attached host. No client-side files are read.' : undefined}
                suspended={suspended} onClose={close} onModeChange={openRepositoryBrowser} onEditorDirtyChange={onEditorDirtyChange}
                isInputActive={() => workspaceFocusRef.current === 'content' && readActivityNavigation()?.routes.at(-1)?.kind === frame.kind && !blockedOverlay() && !useOutputReaderStore.getState().request}
                onInspect={(document) => { if (workspaceFocusRef.current === 'content' && !blockedOverlay()) useOutputReaderStore.getState().open({ document }) }}
                onAttachSelection={!attachedBackend ? (selection, review) => {
                  if (workspaceFocusRef.current !== 'content' || blockedOverlay() || useOutputReaderStore.getState().request || readActivityNavigation()?.routes.at(-1)?.kind !== frame.kind) return false
                  const attachment = createWorkspaceSelectionAttachment(selection, crypto.randomUUID(), review)
                  if (!attachment) {
                    showClipboardMessage('That selection could not be attached. Check its revision and 32 KiB limit.')
                    return false
                  }
                  useChatStore.getState().addPendingAttachment(attachment)
                  showClipboardMessage(`Added ${selection.path} lines ${selection.startLine}–${selection.endLine} to composer context. Nothing was sent.`)
                  return true
                } : undefined}
              />
            ) : frame.kind === 'workboard' ? (
              <WorkspaceWorkboardScreen key={activityScope} title={attachedBackend ? 'This attached session' : basename(workspaceRoot) || workspaceRoot} rows={boardRows}
                pins={boardRecords.pins} suspended={suspended} isInputActive={boardOwnsInput} worktrees={dockSources} onDock={openDockView}
                sourceNotice={([...(attachedBackend ? ['No client-side notes or jobs'] : !workspaceScope ? ['Worktree identity unavailable'] : []), ...boardRecords.notices,
                  ...(coordination.error ? ['Assignment source unavailable'] : []), dockLoadingNotice].filter(Boolean).join(' · ')) || undefined}
                onOpen={openBoardEvidence} onDestination={openBoardDestination} onPin={boardRecords.toggle ? async key => {
                  if (!boardActive() || !boardRows.some(row => row.key === key)) throw new Error('Workboard scope changed.')
                  await boardRecords.toggle!(key)
                } : undefined}
                onRefresh={() => { if (boardActive()) { boardRecords.refresh(); boardJobs.refresh(); managed?.refresh(); dock.refresh() } }}
                onChanges={!attachedBackend ? () => openRepositoryBrowser('changes') : undefined} onPreferences={openWorkspacePreferences} onClose={close} />
            ) : frame.kind === 'dock' ? (
              <WorkspaceWorktreeDockScreen suspended={suspended} isInputActive={dockOwnsInput}
                readOnly={dockUnavailable} issue={dockLoadingNotice} rows={dock.entries.map(entry => {
                  const current = entry.root === workspaceRoot && entry.identity === workspaceScope
                  const observed = dock.observations.find(value => value.entry.identity === entry.identity && value.entry.root === entry.root)
                  return { entry, current, status: current ? chrome.t('Current') : observed?.unavailable ?? (observed ? chrome.t('{0} local jobs · {1} unresolved notes', observed.jobs?.length ?? 0, observed.notes?.filter(note => !note.resolved).length ?? 0) : chrome.t('Not observed')) }
                })}
                onAdd={entry => { if (!dockMayWrite()) throw new Error('Dock is unavailable.'); dock.add(entry) }}
                onGroup={(entry, group) => { if (!dockMayWrite()) throw new Error('Dock is unavailable.'); dock.setGroup(entry, group) }}
                onRemove={entry => { if (!dockMayWrite()) throw new Error('Dock is unavailable.'); dock.remove(entry) }}
                onSwitch={onWorkspaceSwitchRoot ? switchDockWorktree : undefined} onRefresh={dock.refresh} onClose={close} />
            ) : frame.kind === 'keymap' ? (
              <WorkspaceKeymapScreen suspended={suspended} isInputActive={() => !blockedOverlay() && !useOutputReaderStore.getState().request &&
                readActivityNavigation()?.routes.at(-1)?.kind === 'keymap'} onClose={close} />
            ) : frame.kind === 'preferences' ? (
              <WorkspacePreferencesScreen suspended={suspended} isInputActive={() => !blockedOverlay() && !useOutputReaderStore.getState().request &&
                readActivityNavigation()?.routes.at(-1)?.kind === 'preferences'} onOpenKeymap={openWorkspaceKeymap} onClose={close} />
            ) : frame.kind === 'views' && repositoryEditor ? (
              <WorkspaceViewsScreen persistence={repositoryEditor.persistence} root={workspaceRoot}
                active={() => !suspended && boardScopeCurrent() && !blockedOverlay() && !useOutputReaderStore.getState().request && readActivityNavigation()?.routes.at(-1)?.kind === 'views'}
                save={views.checkpoint} recover={recoverView} close={close} />
            ) : frame.kind === 'workspace' ? (
              <WorkspaceScreen
                scope={workspaceViewScope}
                projectLabel={workspaceRoot}
                rows={collectWorkspaceRows()}
                onWorkboard={openWorkboard}
                historyNotice={!workspaceScope ? 'Worktree identity is unavailable.' : attachedBackend ? 'Attached history is not opened from the local index.' : workspaceSaved?.notice}
                inboxNotice={coordination.error && coordination.snapshot ? (attachedBackend ? 'Linked presence is last seen; reattach to refresh.' : 'Linked presence is last seen; inbox is reconnecting.') : undefined}
                unread={coordination.snapshot?.inbox.filter((item) => !item.read).length ?? 0}
                sessionSwitchBlocked={workspaceSwitchBlocked()}
                recoveryNotice={workspaceLeadNotice ?? workspaceRecoveryNotice ?? views.issue}
                onViews={repositoryEditor && workspaceScope ? () => pushActivityRoute({ kind: 'views' }) : undefined}
                suspended={suspended}
                isInputActive={() => workspaceFocusRef.current === 'content' && readActivityNavigation() === activityNavigation &&
                  activityNavigation?.routes.at(-1) === frame && !blockedOverlay() && !useOutputReaderStore.getState().request}
                nextAttention={{ scope: activityScope, source: coordination, viewed: viewedAssignmentResults,
                  open: document => useOutputReaderStore.getState().open({ document }) }}
                onRecoverSession={attachedBackend ? recoverFromWorkspace : undefined}
                onClose={close}
                onActivity={() => pushActivityRoute({ kind: 'activity' })}
                onJobs={() => pushActivityRoute({ kind: 'jobs' })}
                onFiles={() => pushActivityRoute({ kind: 'files' })}
                onChanges={() => pushActivityRoute({ kind: 'changes' })}
                onCoordination={(peerId) => pushActivityRoute({ kind: 'coordination', peerId })}
                onSelectSession={resumeFromWorkspace}
                onOpenWorker={openWorkspaceWorker}
                onHistory={!attachedBackend ? openHistory : undefined}
                onNewChat={!attachedBackend && onWorkspaceNewChat ? newWorkspaceChat : undefined}
                onSetLead={!attachedBackend && !managedLead ? setUpWorkspaceLead : undefined}
                onManagedWorkers={!attachedBackend ? openManagedWorkers : undefined}
              />
            ) : frame.kind === 'managed' ? (
              <ManagedWorkersScreen
                available={managedWorkerControls}
                availabilityNotice={managedNotice}
                agentIds={managed?.agentIds ?? []}
                grants={managed?.grants ?? []}
                workers={frame.runId ? managed?.workers.filter((worker) => worker.runId === frame.runId && worker.sessionId === frame.workerId) ?? [] : managed?.workers ?? []}
                worktrees={managed?.worktrees}
                initialWorkerId={frame.workerId}
                suspended={suspended}
                onClose={close}
                onGrant={workerGrant}
                onDelegate={workerDelegate}
                onGrantControl={workerGrantControl}
                onCancel={(id) => withExactLiveWorker(id, ({ host }, lead) => host.cancel(lead, id) ? 'Cancellation requested.' : 'The exact live worker is unavailable.')}
                onSteer={(id, message) => withExactLiveWorker(id, ({ host }, lead) => host.steer(lead, id, message).status === 'queued' ? 'Guidance queued.' : 'The exact live worker is unavailable.')}
              />
            ) : frame.kind === 'coordination' ? (
              <box width="100%" height="100%" flexDirection="column">
                {!attachedBackend && !coordination.snapshot && (
                  <Button onClick={() => { if (!suspended) void openWorkspaceMailbox(false) }}><text fg={theme.link}>O Open local inbox</text></Button>
                )}
                {!coordination.snapshot && workspaceLeadNotice && <text fg={theme.muted}>{workspaceLeadNotice}</text>}
                <box flexGrow={1} minHeight={0}>
                  <CoordinationPanel coordination={{ ...coordination, startTask: startCoordinationTask, newWorker: openNewWorker, openManagedWorkers: !attachedBackend ? openManagedWorkers : undefined }}
                    rows={activityRows} activityAvailable={!attachedBackend || servedActivity.connection.status === 'live'} connection={attachedBackend ? servedActivity.connection : undefined} initialPeerId={frame.peerId} suspended={suspended} onClose={close} />
                </box>
              </box>
            ) : frame.kind === 'extensions' ? (
              <ExtensionsScreen cwd={getExtensionsRoot() || process.cwd()} trustProject={getExtensionsAgentTrust()}
                workspace={attachedBackend ? undefined : {
                  directory: joinEditorPath(boardProfile, 'workspace-extensions'), asciiFallback,
                  isActive: () => workspaceFocusRef.current === 'content' && !blockedOverlay() &&
                    readActivityNavigation()?.routes.at(-1) === frame && !useOutputReaderStore.getState().request &&
                    getConfigDir() === boardProfile && !getAttachTarget(),
                  onInspect: document => useOutputReaderStore.getState().open({ document }),
                  onDiagnostics: (id, items) => { problems.observeExtension(id, items); openProblems() },
                }}
                suspended={suspended} onChanged={reloadExtensionRegistries} onClose={close} />
            ) : frame.kind === 'jobs' ? (
              <WorkspaceJobsScreen {...workspaceJobs} suspended={suspended} navigationScope={attachedBackend ? activityScope : workspaceViewScope}
                sourceRoot={!attachedBackend ? workspaceRoot : undefined} sourceFiles={repositoryFiles}
                isInputActive={() => workspaceFocusRef.current === 'content' && readActivityNavigation()?.routes.at(-1)?.kind === 'jobs' && !blockedOverlay() && !useOutputReaderStore.getState().request}
                canOpenSession={canOpenJobSession} onOpenSession={openJobSession} onTaskTerminals={openTaskTerminals} onProblems={openProblems} onClose={close} />
            ) : frame.kind === 'terminal' ? (
              <WorkspaceTaskTerminalScreen owner={taskTerminalView?.root === workspaceRoot ? taskTerminalView.owner : undefined}
                unavailable={terminalUnavailable() ?? (taskTerminalView?.root === workspaceRoot ? taskTerminalView.error : undefined)}
                suspended={suspended} isInputActive={() => readActivityNavigation()?.routes.at(-1)?.kind === 'terminal' && !blockedOverlay() && !useOutputReaderStore.getState().request}
                canControl={() => !terminalUnavailable()} onCapture={captureTaskTerminal} onClose={close} />
            ) : frame.kind === 'problems' ? (
              <WorkspaceProblemsScreen problems={problems} files={repositoryFiles} suspended={suspended}
                isInputActive={() => readActivityNavigation()?.routes.at(-1)?.kind === 'problems' && !blockedOverlay() && !useOutputReaderStore.getState().request}
                onInspect={document => useOutputReaderStore.getState().open({ document })}
                onOpenSource={location => {
                  if (repositoryFiles && problems.canOpenEditor(location)) dispatchWorkspace({ type: 'push', route: { kind: 'files', location } })
                }} onClose={close} />
            ) : frame.kind === 'history' ? (
              <ChatHistoryScreen suspended={suspended} inspectChatId={frame.chatId} switchBlocked={workspaceSwitchBlocked()}
                onSelectChat={(id) => { if (!resumeFromWorkspace(id, 'history')) showClipboardMessage(workspaceSwitchBlocked() ?? 'The saved conversation is no longer available.') }}
                onNewChat={newWorkspaceChat} onCancel={close} />
            ) : (
              <AgentActivityScreen
                activityAvailable={!attachedBackend || servedActivity.connection.status === 'live' || !!localTarget}
                rows={activityRows}
                omittedActors={attachedBackend && servedActivity.omittedActors}
                selectedKey={followActivityTarget && activityTarget
                  ? activityTargetKey(linkedRow?.turnId ?? activityTarget.turnId, linkedRow?.agentId ?? activityTarget.agentId)
                  : activitySelection?.scope === activityScope ? activitySelection.key : workspaceNavigation.selection(activityScope)}
                detailOnOpen={followActivityTarget}
                onLoadEarlier={hasEarlierAgents ? () => setActivityTurnLimit((limit) => (limit ?? 5) + 10) : undefined}
                onSelectionChange={(key) => {
                  setFollowActivityTarget(false)
                  workspaceNavigation.select(activityScope, key)
                  setActivitySelection({ scope: activityScope, key })
                }}
                connection={attachedBackend ? servedActivity.connection : undefined}
                onRetry={attachedBackend ? servedActivity.retry : undefined}
                suspended={suspended}
                onClose={close}
                onOpenCoordination={() => pushActivityRoute({ kind: 'coordination' })}
                onOpenManagedWorkers={!attachedBackend && managedLead ? openManagedWorkers : undefined}
                canSteer={attachedBackend ? servedActivity.canSteer : canSteerRun}
                onSteer={attachedBackend ? servedActivity.steer : steerRun}
                drafts={activityDrafts}
                setDrafts={setActivityDrafts}
                canRetainDraft={() => workspaceNavigation.canRetainActivityDraft(activityScope)}
                coordination={coordination}
              />
            )}
            </PaneInput>
            </box>
          </box>
        )
      })}
      overlays={<>
        {repositoryEditor && <EditorLifecyclePrompt lifecycle={repositoryEditor.lifecycle} blocked={workspacePreempted} />}
          {sessionRestore && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={400} backgroundColor={theme.surface}>
          <SessionRestoreScreen state={sessionRestore} onRetry={retryRestore} onCancel={() => {
            if (initialPrompt && launchPending(initialPrompt)) consumeLaunchPrompt(initialPrompt)
            cancelRestore()
          }} />
        </box>}
        {!workspacePreempted && foregroundPanel && <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={300} backgroundColor={theme.surface}>{foregroundPanel}</box>}
      {permissionsScreen}
      {readerRequest && readerRequest.isCurrent?.() !== false && (!citations || citations.isCurrent()) && (
        <RetainedShellOverlay suspended={workspacePreempted} backgroundColor={theme.surface}>
          <OutputReaderScreen
            suspended={workspacePreempted}
            isInputActive={() => retainedOverlayOwnsInput() && useOutputReaderStore.getState().request === readerRequest && readerRequest.isCurrent?.() !== false}
            messages={citations || readerRequest.captureControls ? [] : messages}
            captureControls={citationControls ?? readerRequest.captureControls}
            documentId={readerRequest.documentId}
            initialDocument={readerRequest.document}
            findConversation={readerRequest.findConversation}
            kindFilter={readerRequest.kindFilter}
            onReturnToMessage={(messageId) => {
              const rootId = revealMessage(messageId)
              if (!rootId) return
              setTranscriptTarget({ messageId: rootId, token: Date.now() })
              useOutputReaderStore.getState().close()
            }}
            onClose={() => useOutputReaderStore.getState().close()}
          />
        </RetainedShellOverlay>
      )}
      {attachmentManagerOpen && (
        <RetainedShellOverlay suspended={workspacePreempted} backgroundColor={theme.surface}>
          <AttachmentRecoveryScreen
            suspended={workspacePreempted}
            isInputActive={() => retainedOverlayOwnsInput() && attachmentManagerOpenRef.current}
            onClose={() => {
              attachmentManagerOpenRef.current = false
              setAttachmentManagerOpen(false)
            }}
          />
        </RetainedShellOverlay>
      )}
      {queueScreenOpen && (
        <RetainedShellOverlay suspended={workspacePreempted} backgroundColor={theme.surface}>
          <QueueScreen
            suspended={workspacePreempted}
            isInputActive={() => retainedOverlayOwnsInput() && queueScreenOpenRef.current}
            queuedMessages={queuedMessages}
            queuePaused={queuePaused}
            queueError={queueError}
            queueAttachmentNotice={queueAttachmentNotice}
            hasQueuedAttachmentReads={hasQueuedAttachmentReads}
            attachmentRemovalCount={attachmentRemovalCount}
            getQueuedAttachmentRevision={getQueuedAttachmentRevision}
            updateQueuedAttachment={updateQueuedAttachment}
            cancelQueuedAttachmentRetry={cancelQueuedAttachmentRetry}
            removeQueuedAttachment={removeQueuedAttachment}
            undoQueuedAttachmentRemoval={undoQueuedAttachmentRemoval}
            retryAttachment={(_id, attachment, signal) =>
              retryPendingAttachment(
                attachment,
                ('sourceRoot' in attachment
                  ? attachment.sourceRoot
                  : undefined) ?? getProjectRoot(),
                signal,
              )
            }
            queueRemovalCount={queueRemovalCount}
            cancelQueuedMessages={cancelQueuedMessages}
            updateQueuedMessage={updateQueuedMessage}
            removeQueuedMessage={removeQueuedMessage}
            moveQueuedMessage={moveQueuedMessage}
            undoQueueRemoval={undoQueueRemoval}
            pauseQueue={pauseQueue}
            resumeQueue={resumeQueue}
            onClose={() => {
              queueScreenOpenRef.current = false
              setQueueScreenOpen(false)
            }}
            onRestore={(message) => {
              if (attachedBackend && message.agentMode !== 'DEFAULT') return false
              const store = useChatStore.getState()
              if (store.inputValue.trim() || store.pendingAttachments.length)
                return false
              store.setInputValue({
                text: message.content,
                cursorPosition: message.content.length,
                lastEditDueToNav: false,
              })
              store.setAgentMode(message.agentMode)
              useChatStore.setState({
                pendingAttachments: [...message.attachments],
              })
              return true
            }}
          />
        </RetainedShellOverlay>
      )}
      </>}
    >
      <PaneInput suspended={chatInputSuspended}>
      {/* Follow and manual navigation share the chat scroll controller. */}
      <scrollbox
        ref={attachScrollbox}
        scrollX={false}
        scrollbarOptions={{ visible: false }}
        verticalScrollbarOptions={{
          // Visibility depends only on hasOverflow: the scrollbar track is a
          // layout SIBLING of the message content column, so toggling
          // visibility with streaming state would shift the message wrap
          // width on every agent-response start AND end while availableWidth
          // (terminal-derived) stays fixed — silently staling every
          // width-tagged measured height exactly when a response completes.
          // Keeping the track in layout whenever content overflows keeps the
          // content width stable for those measurements.
          visible: hasOverflow,
          trackOptions: { width: 1 },
        }}
        {...appliedScrollboxProps}
        style={{
          flexGrow: 1,
          minHeight: 0,
          rootOptions: {
            flexGrow: 1,
            flexShrink: 1,
            minHeight: 0,
            padding: 0,
            gap: 0,
            flexDirection: 'row',
            shouldFill: true,
            backgroundColor: 'transparent',
          },
          wrapperOptions: {
            flexGrow: 1,
            border: false,
            shouldFill: true,
            backgroundColor: 'transparent',
            flexDirection: 'column',
          },
          contentOptions: {
            flexDirection: 'column',
            gap: 0,
            shouldFill: true,
            justifyContent: 'flex-end',
            backgroundColor: 'transparent',
            paddingLeft: 1,
            paddingRight: 2,
          },
        }}
      >
        <box
          ref={transcriptHeaderRef}
          style={{ flexDirection: 'column', flexShrink: 0, width: '100%' }}
        >
          <TopBanner gitRoot={gitRoot} onSwitchToGitRoot={onSwitchToGitRoot} />
          {headerContent}
          {hiddenMessageCount > 0 && (
            <LoadPreviousButton
              hiddenCount={hiddenMessageCount}
              onLoadMore={handleLoadPreviousMessages}
            />
          )}
        </box>
        {/* P1-T10: viewport-windowed message list. Only the messages
            intersecting the current scroll viewport (plus a small overscan)
            mount real MessageWithAgents components; off-screen messages
            collapse into fixed spacer boxes that preserve total scroll height
            and scroll position. Keys stay on the message ids so per-message
            state survives the window moving as the user scrolls. The scroll
            subscription is confined to MessageListWindow so scrolling does not
            re-render the rest of the chat screen. */}
        <AnswerCitationLink.Provider value={citationLink}>
        <AgentActivityLink.Provider value={openAgentFromTranscript}>
          <MessageListWindow
            messages={visibleTopLevelMessages}
            scrollRef={scrollRef}
            availableWidth={messageAvailableWidth}
            hasLoadPrevious={hiddenMessageCount > 0}
            headerRef={transcriptHeaderRef}
            scrollTarget={transcriptTarget}
            scrollIntentRef={scrollIntentRef}
            adjustScrollTop={adjustScrollTop}
            isAtBottomNow={isAtBottomNow}
            scrollToLatest={scrollToLatest}
          />
        </AgentActivityLink.Provider>
        </AnswerCitationLink.Provider>
        {/* Pending bash messages as ghost messages (only show those not already in history) */}
        {pendingBashMessages
          .filter((msg) => !msg.addedToHistory)
          .map((msg) => (
            <PendingBashMessage key={`pending-bash-${msg.id}`} message={msg} />
          ))}
      </scrollbox>

      <box
        style={{
          flexShrink: 0,
          backgroundColor: 'transparent',
        }}
      >
        {editingMessageId && (
          <box flexDirection="row" gap={1}>
            <text fg={theme.secondary}>
              Editing earlier prompt · forks conversation
            </text>
            <Button onClick={restoreEditDraft}>
              <text fg={theme.foreground}>Cancel (Esc)</text>
            </Button>
          </box>
        )}
        {shouldShowStatusLine && (
          <StatusBar
            timerStartTime={timerStartTime}
            isAtBottom={isAtBottom}
            unreadUpdates={unreadUpdates}
            scrollToLatest={() => {
              if (conversationControls.activeRef.current)
                conversationControls.leave()
              scrollToLatest()
            }}
            statusIndicatorState={statusIndicatorState}
            notice={statusMessage}
            runActive={isStreaming || isChainInProgressRef.current}
            contextWindowUsage={contextWindowUsage}
            compactionNotice={compactionNotice}
            sessionCostCents={sessionCostCents}
            modelName={attachedBackend || showComposerContext ? null : modelName}
            diffStats={diffStats}
            indexStatus={indexStatus}
            onStop={chatKeyboardHandlers.onInterruptStream}
            onAgentActivity={askUserState ? undefined : openAgentActivity}
            agentActivityLabel={agentStatus}
            unreadCoordination={hasUnreadCoordination}
          />
        )}

        {/* Keep the active checklist outside the transcript's scrollbox. */}
        {!reviewMode && !feedbackMode && terminalHeight >= 8 && (
          <PinnedTodos
            list={activeTodoList}
            width={terminalWidth}
            compact={
              isCompactHeight || hasSuggestionMenu || inputHeightLines > 4
            }
          />
        )}
        {launchPromptWaiting && initialPrompt && launchPending(initialPrompt) && (
          <box flexDirection="row" gap={1}>
            <text fg={theme.warning}>Launch prompt not sent.</text>
            <Button onClick={retryInitialPrompt}><text fg={theme.link}>Retry prompt</text></Button>
            <Button onClick={() => consumeLaunchPrompt(initialPrompt)}><text fg={theme.muted}>Discard</text></Button>
          </box>
        )}
        {modeNotice && <text fg={theme.secondary}>{modeNotice}</text>}
        {composerNotice && <text fg={theme.muted}>{composerNotice}</text>}
        {!attachedBackend && isStreaming && lastMessageMode && lastMessageMode !== (localAdmission?.ok ? localAdmission.mode : agentMode) && (
          <text fg={theme.secondary}>Running {lastMessageMode} · Selector applies to the next prompt</text>
        )}
        {reviewMode ? (
          <ReviewScreen
            onSelectOption={handleReviewOptionSelect}
            onCustom={handleReviewCustom}
            onCancel={handleCloseReviewScreen}
          />
        ) : (
          <ChatInputBar
            inputValue={inputValue}
            cursorPosition={cursorPosition}
            setInputValue={setInputValue}
            inputFocused={inputFocused && !workspaceOwnsInput && !permissionsOpen}
            inputRef={inputRef}
            inputPlaceholder={inputPlaceholder}
            lastEditDueToNav={lastEditDueToNav}
            agentMode={agentMode}
            hideAgentModeToggle={attachedBackend}
            toggleAgentMode={toggleAgentMode}
            setAgentMode={setAgentMode}
            onAgentModeMenuOpenChange={(open) => {
              modeMenuOpenRef.current = open
              setModeMenuOpen(open)
              setInputFocused(!open)
              if (!open) inputRef.current?.focus()
            }}
            hasSlashSuggestions={hasSlashSuggestions}
            hasMentionSuggestions={hasMentionSuggestions}
            hasSuggestionMenu={hasSuggestionMenu}
            slashSuggestionItems={slashSuggestionItems}
            agentSuggestionItems={agentSuggestionItems}
            fileSuggestionItems={fileSuggestionItems}
            slashSelectedIndex={slashSelectedIndex}
            agentSelectedIndex={agentSelectedIndex}
            onSlashItemClick={handleSlashItemClick}
            onMentionItemClick={handleMentionItemClick}
            mentionSuggestionStatus={mentionSuggestionState.message}
            mentionSuggestionStatusIsError={mentionSuggestionState.isError}
            onRetryMentionSuggestions={
              mentionSuggestionState.canRetry ? retryFileSuggestions : undefined
            }
            theme={theme}
            terminalHeight={terminalHeight}
            separatorWidth={separatorWidth}
            shouldCenterInputVertically={shouldCenterInputVertically}
            inputBoxTitle={composerDestination.kind === 'lead' ? 'Send to Lead conversation'
              : composerDestination.kind === 'guidance' ? `Guidance to ${composerDestinationLabel.replace(/^Guidance → /, '')}`
                : inputBoxTitle ?? 'Session'}
            composerDestinationLabel={composerDestinationLabel}
            onCycleComposerDestination={cycleComposerDestination}
            isCompactHeight={isCompactHeight}
            isNarrowWidth={isNarrowWidth}
            inputWidth={inputWidth}
            inputMinHeight={1}
            inputTotalLines={inputLayoutMetrics.totalLines}
            inputMeasurementKey={inputMeasurementKey}
            inputInputCap={inputHeightLines}
            inputGutterEnabled={inputLayoutMetrics.gutterEnabled}
            feedbackMode={feedbackMode}
            handleExitFeedback={handleExitFeedback}
            publishMode={publishMode}
            handleExitPublish={handleExitPublish}
            handlePublish={handlePublish}
            handleSubmit={handleSubmit}
            onManageAttachments={() => {
              attachmentManagerOpenRef.current = true
              setAttachmentManagerOpen(true)
            }}
            pasteEnabled={
              !permissionsOpen &&
              !workspaceOwnsInput &&
              !readerRequest &&
              !queueScreenOpen &&
              !modeMenuOpen &&
              !attachmentManagerOpen
            }
            isInputActive={() =>
              workspaceFocusRef.current === 'chat' &&
              !blockedOverlay() &&
              !usePermissionsStore.getState().isOpen &&
              !modeMenuOpenRef.current &&
              !attachmentManagerOpenRef.current &&
              !conversationControls.activeRef.current &&
              useOutputReaderStore.getState().request === null &&
              !queueScreenOpen
            }
            onPaste={createPasteHandler({
              text: inputValue,
              cursorPosition,
              onChange: setInputValue,
              onPasteImage: chatKeyboardHandlers.onPasteImage,
              onPasteImagePath: chatKeyboardHandlers.onPasteImagePath,
              onPasteFilePath: chatKeyboardHandlers.onPasteFilePath,
              onPasteLongText: handlePasteLongText,
              cwd: getProjectRoot() ?? process.cwd(),
            })}
            onInterruptStream={chatKeyboardHandlers.onInterruptStream}
            fileTree={fileTree}
          />
        )}
        {showComposerContext && (
          <ComposerContext
            width={terminalWidth}
            compact={isCompactHeight}
            model={composerModel?.model ?? null}
            provider={composerModel?.provider ?? null}
            effort={composerModel?.effort ?? null}
            remoteRepo={workspaceGit?.remoteRepo ?? null}
            usage={composerUsage}
            onSetup={setupNeeded && !askUserState && inputMode === 'default' && !agentActivity && !readerRequest && !queueScreenOpen && !attachmentManagerOpen ? () => setProviderPickerOpen(true) : undefined}
            onDismissSetup={() => dismissSetupNotice(true)}
          />
        )}
      </box>
      </PaneInput>
    </WorkspaceShell>
  )
}
