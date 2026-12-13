import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRenderer } from '@opentui/react'
import { useShallow } from 'zustand/react/shallow'

import { requestEditorTransition } from './editor/editor-lifecycle'
import { Chat } from './chat'
import { ProjectPickerScreen } from './components/project-picker-screen'
import { TerminalLink } from './components/terminal-link'
import { useTerminalFocus } from './hooks/use-terminal-focus'
import { useTheme } from './hooks/use-theme'
import { getCurrentChatId, getProjectRoot, setCurrentChatId, startNewChat } from './project-files'
import { worktreeScope } from '@openbuff/sdk'
import { workspaceNavigation, type WorkspaceDraftTarget } from './utils/workspace-navigation'
import { useOutputReaderStore } from './state/output-reader-store'
import { useChatStore } from './state/chat-store'
import { usePermissionsStore } from './state/permissions-store'
import type { TopBannerType } from './types/store'
import { getAttachTarget } from './utils/codebuff-client'
import { findGitRoot } from './utils/git'
import { createLaunchIntent, type LaunchIntent } from './utils/launch-intent'
import { openFileAtPath } from './utils/open-file'
import { formatCwd } from './utils/path-helpers'
import { consumeCapturedEarlyInput } from './utils/early-input-capture'

import type { DockProjectFence } from './utils/project-transition'
import type { MultilineInputHandle } from './components/multiline-input'
import type { AgentMode } from './utils/constants'
import type { AuthStatus } from './utils/status-indicator-state'
import type { FileTreeNode } from '@codebuff/common/util/file'

interface AppProps {
  initialPrompt: string | null
  agentId?: string
  fileTree: FileTreeNode[]
  fileInventoryState?: 'loading' | 'loaded' | 'unavailable'
  continueChat: boolean
  continueChatId?: string
  initialMode?: AgentMode
  showProjectPicker: boolean
  onProjectChange: (projectPath: string, dock?: DockProjectFence) => void | Promise<void>
  dockReturn?: WorkspaceDraftTarget
  launchIntent?: LaunchIntent
  projectSwitchError?: string
  switchingProject?: boolean
}

export const App = ({
  initialPrompt,
  agentId,
  fileTree,
  fileInventoryState,
  continueChat,
  continueChatId,
  initialMode,
  showProjectPicker,
  onProjectChange,
  dockReturn,
  launchIntent,
  projectSwitchError,
  switchingProject,
}: AppProps) => {
  const [projectLaunchQuery, setProjectLaunchQuery] = useState(() =>
    showProjectPicker ? (consumeCapturedEarlyInput() ?? '') : '',
  )
  useEffect(() => {
    if (!showProjectPicker && projectLaunchQuery) setProjectLaunchQuery('')
  }, [showProjectPicker, projectLaunchQuery])
  const fallbackIntent = useRef<LaunchIntent | null>(null)
  if (!fallbackIntent.current)
    fallbackIntent.current = createLaunchIntent(
      initialPrompt,
      continueChat,
      continueChatId,
    )
  const intent = launchIntent ?? fallbackIntent.current
  const [continuation, setContinuation] = useState(intent.peekContinuation)
  useEffect(() => {
    if (!showProjectPicker) intent.consumeContinuation()
  }, [intent, showProjectPicker])
  const theme = useTheme()
  const renderer = useRenderer()
  useEffect(() => {
    // Alpha-zero backgrounds emit the terminal's default background (SGR 49).
    // Keep the canvas native to the terminal instead of painting an opaque fill.
    renderer.setBackgroundColor(theme.background)
  }, [renderer, theme.background])

  const inputRef = useRef<MultilineInputHandle | null>(null)
  const {
    setInputFocused,
    setIsFocusSupported,
    resetChatStore,
    activeTopBanner,
    setActiveTopBanner,
    closeTopBanner,
  } = useChatStore(
    useShallow((store) => ({
      setInputFocused: store.setInputFocused,
      setIsFocusSupported: store.setIsFocusSupported,
      resetChatStore: store.reset,
      activeTopBanner: store.activeTopBanner,
      setActiveTopBanner: store.setActiveTopBanner,
      closeTopBanner: store.closeTopBanner,
    })),
  )

  // Wrap in useCallback to prevent re-subscribing on every render
  const handleSupportDetected = useCallback(() => {
    setIsFocusSupported(true)
  }, [setIsFocusSupported])

  // Enable terminal focus detection to stop cursor blinking when window loses focus
  // Cursor starts visible but not blinking; blinking enabled once terminal support confirmed
  useTerminalFocus({
    onFocusChange: setInputFocused,
    onSupportDetected: handleSupportDetected,
  })

  const projectRoot = getProjectRoot()
  const gitRoot = useMemo(
    () => findGitRoot({ cwd: projectRoot }),
    [projectRoot],
  )
  const showGitRootBanner = Boolean(gitRoot && gitRoot !== projectRoot)
  const [gitRootBannerDismissed, setGitRootBannerDismissed] = useState(false)
  const prevTopBannerRef = useRef<TopBannerType | null>(null)

  useEffect(() => {
    setGitRootBannerDismissed(false)
  }, [projectRoot])

  useEffect(() => {
    const prevBanner = prevTopBannerRef.current
    if (
      prevBanner === 'gitRoot' &&
      activeTopBanner === null &&
      showGitRootBanner
    ) {
      setGitRootBannerDismissed(true)
    }
    prevTopBannerRef.current = activeTopBanner
  }, [activeTopBanner, showGitRootBanner])

  useEffect(() => {
    if (!showGitRootBanner) {
      if (activeTopBanner === 'gitRoot') {
        closeTopBanner()
      }
      return
    }
    if (!gitRootBannerDismissed && activeTopBanner === null) {
      setActiveTopBanner('gitRoot')
    }
  }, [
    activeTopBanner,
    closeTopBanner,
    gitRootBannerDismissed,
    setActiveTopBanner,
    showGitRootBanner,
  ])

  const guardedProjectChange = useCallback((projectPath: string) => {
    requestEditorTransition('Switch project', () => onProjectChange(projectPath))
  }, [onProjectChange])
  const handleSwitchToGitRoot = useCallback(() => {
    if (gitRoot) guardedProjectChange(gitRoot)
  }, [gitRoot, guardedProjectChange])

  const [resumeChatId, setResumeChatId] = useState<string | null>(() => dockReturn?.view?.savedChat ? dockReturn.chatId : null)
  const [workspaceRestore, setWorkspaceRestore] = useState<WorkspaceDraftTarget | undefined>(dockReturn)
  const [workspaceNavigationEpoch, bumpWorkspaceNavigationEpoch] = useState(0)

  const saveBeforeSwitch = useCallback((scope: string) => {
    try { if (worktreeScope(getProjectRoot()) !== scope) return false }
    catch { return false }
    const state = useChatStore.getState()
    if (getAttachTarget() || state.isChainInProgress || state.askUserState ||
        state.sessionRestore || usePermissionsStore.getState().isOpen) return false
    return workspaceNavigation.saveDraft({ scope, chatId: getCurrentChatId() }, {
      input: { text: state.inputValue, cursorPosition: state.cursorPosition, lastEditDueToNav: state.lastEditDueToNav },
      attachments: state.pendingAttachments,
    })
  }, [])

  const handleWorkspaceResume = useCallback((target: WorkspaceDraftTarget) => {
    if ((!target.view && getCurrentChatId() === target.chatId) || !saveBeforeSwitch(target.scope)) return false
    intent.discard()
    setContinuation({ enabled: false, id: undefined })
    resetChatStore()
    if (target.view && !target.view.savedChat) setCurrentChatId(target.chatId)
    setResumeChatId(target.view && !target.view.savedChat ? null : target.chatId)
    setWorkspaceRestore(target)
    bumpWorkspaceNavigationEpoch((value) => value + 1)
    return true
  }, [intent, resetChatStore, saveBeforeSwitch])

  const handleNewChat = useCallback((scope: string) => {
    if (!saveBeforeSwitch(scope)) return false
    setWorkspaceRestore(undefined)
    intent.discard()
    setContinuation({ enabled: false, id: undefined })
    startNewChat()
    useOutputReaderStore.getState().close()
    resetChatStore()
    setResumeChatId(null)
    bumpWorkspaceNavigationEpoch((value) => value + 1)
    return true
  }, [intent, resetChatStore, saveBeforeSwitch])

  // Determine effective continueChat values
  const effectiveContinueChat = continuation.enabled || resumeChatId !== null
  const effectiveContinueChatId = resumeChatId ?? continuation.id

  const headerContent = useMemo(() => {
    const displayPath = formatCwd(projectRoot)

    return (
      <box
        style={{
          flexDirection: 'column',
          gap: 0,
          paddingLeft: 1,
          paddingRight: 1,
          marginTop: 1,
          marginBottom: 1,
        }}
      >
        <text fg={theme.primary}>
          <b>Openbuff</b>
        </text>
        <text style={{ wrapMode: 'word', fg: theme.muted }}>
          Project{' '}
          <TerminalLink
            text={displayPath}
            color={theme.muted}
            inline={true}
            underlineOnHover={true}
            onActivate={() => openFileAtPath(projectRoot)}
          />
        </text>
      </box>
    )
  }, [projectRoot, theme])

  // Auth status is always 'ok' in local/BYOK mode — no cloud backend to query
  const authStatus: AuthStatus = 'ok'

  // Render project picker FIRST when at home directory or outside a project
  if (showProjectPicker) {
    return (
      <ProjectPickerScreen
        onSelectProject={guardedProjectChange}
        initialPath={projectRoot}
        initialQuery={projectLaunchQuery}
        error={projectSwitchError}
        busy={switchingProject}
      />
    )
  }

  // Use key to force remount when resuming a different chat from history
  const chatKey = workspaceNavigationEpoch ? `${resumeChatId ?? 'current'}:${workspaceNavigationEpoch}` : resumeChatId ?? 'current'

  return (
    <AuthedSurface
      chatKey={chatKey}
      headerContent={headerContent}
      initialPrompt={intent.peekPrompt()}
      peekInitialPrompt={intent.peekPrompt}
      claimInitialPrompt={intent.claimPrompt}
      startupIntent={intent}
      agentId={agentId}
      fileTree={fileTree}
      fileInventoryState={fileInventoryState}
      inputRef={inputRef}
      continueChat={effectiveContinueChat}
      continueChatId={effectiveContinueChatId}
      authStatus={authStatus}
      initialMode={initialMode}
      gitRoot={gitRoot}
      onSwitchToGitRoot={handleSwitchToGitRoot}
      onWorkspaceResume={handleWorkspaceResume}
      onWorkspaceSwitchRoot={onProjectChange}
      workspaceRestore={workspaceRestore}
      onNewChat={handleNewChat}
    />
  )
}

interface AuthedSurfaceProps {
  chatKey: string
  headerContent: React.ReactNode
  initialPrompt: string | null
  peekInitialPrompt?: () => string | null
  claimInitialPrompt?: (prompt: string) => boolean
  startupIntent: Pick<LaunchIntent, 'claimRecentChat' | 'claimWorkspaceLanding'>
  agentId?: string
  fileTree: FileTreeNode[]
  fileInventoryState?: 'loading' | 'loaded' | 'unavailable'
  inputRef: React.MutableRefObject<MultilineInputHandle | null>
  continueChat: boolean
  continueChatId: string | undefined
  authStatus: AuthStatus
  initialMode: AgentMode | undefined
  gitRoot: string | null | undefined
  onSwitchToGitRoot: () => void
  onWorkspaceResume: (target: WorkspaceDraftTarget) => boolean
  onWorkspaceSwitchRoot: (root: string, dock: DockProjectFence) => void | Promise<void>
  workspaceRestore?: WorkspaceDraftTarget
  onNewChat: (scope: string) => boolean
}

const AuthedSurface = ({
  chatKey,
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
  workspaceRestore,
  onNewChat,
}: AuthedSurfaceProps) => {
  return (
    <Chat
      key={chatKey}
      headerContent={headerContent}
      initialPrompt={initialPrompt}
      peekInitialPrompt={peekInitialPrompt}
      claimInitialPrompt={claimInitialPrompt}
      startupIntent={startupIntent}
      agentId={agentId}
      fileTree={fileTree}
      fileInventoryState={fileInventoryState}
      inputRef={inputRef}
      continueChat={continueChat}
      continueChatId={continueChatId}
      authStatus={authStatus}
      initialMode={initialMode}
      gitRoot={gitRoot}
      onSwitchToGitRoot={onSwitchToGitRoot}
      onWorkspaceResume={onWorkspaceResume}
      onWorkspaceSwitchRoot={onWorkspaceSwitchRoot}
      workspaceRestore={workspaceRestore}
      onWorkspaceNewChat={onNewChat}
    />
  )
}
