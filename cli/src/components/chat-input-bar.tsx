import React from 'react'

import { AgentModeToggle } from './agent-mode-toggle'
import { Button } from './button'
import { MultipleChoiceForm } from './ask-user'
import { FeedbackContainer } from './feedback-container'
import { InputModeBanner } from './input-mode-banner'
import { MultilineInput, type MultilineInputHandle } from './multiline-input'
import { PublishContainer } from './publish-container'
import { SuggestionMenu, type SuggestionItem } from './suggestion-menu'
import { useAskUserBridge } from '../hooks/use-ask-user-bridge'
import { useEvent } from '../hooks/use-event'
import { useChatStore } from '../state/chat-store'
import { shouldInterceptChatInputKey } from '../utils/chat-input-key-intercept'
import { getInputModeConfig } from '../utils/input-modes'
import { sliceTextCells } from '../utils/text-boundaries'
import { BORDER_CHARS } from '../utils/ui-constants'

import type { useTheme } from '../hooks/use-theme'
import type { InputValue } from '../types/store'
import type { AgentMode } from '../utils/constants'
import type { PasteHandler } from '../utils/strings'
import type { FileTreeNode } from '@codebuff/common/util/file'

type Theme = ReturnType<typeof useTheme>

interface ChatInputBarProps {
  // Input state
  inputValue: string
  cursorPosition: number
  setInputValue: (
    value: InputValue | ((prev: InputValue) => InputValue),
  ) => void
  inputFocused: boolean
  inputRef: React.MutableRefObject<MultilineInputHandle | null>
  inputPlaceholder: string
  lastEditDueToNav: boolean

  // Agent mode
  agentMode: AgentMode
  toggleAgentMode: () => void
  setAgentMode: (mode: AgentMode) => void
  hideAgentModeToggle?: boolean
  onAgentModeMenuOpenChange?: (open: boolean) => void

  // Suggestion menus
  hasSlashSuggestions: boolean
  hasMentionSuggestions: boolean
  hasSuggestionMenu: boolean
  slashSuggestionItems: SuggestionItem[]
  agentSuggestionItems: SuggestionItem[]
  fileSuggestionItems: SuggestionItem[]
  slashSelectedIndex: number
  agentSelectedIndex: number
  onSlashItemClick?: (index: number) => void
  onMentionItemClick?: (index: number) => void
  mentionSuggestionStatus?: string
  mentionSuggestionStatusIsError?: boolean
  onRetryMentionSuggestions?: () => void

  // Layout
  theme: Theme
  terminalHeight: number
  separatorWidth: number
  shouldCenterInputVertically: boolean
  inputBoxTitle: string | undefined
  composerDestinationLabel?: string
  onCycleComposerDestination?(): void
  isCompactHeight: boolean
  isNarrowWidth: boolean
  // Columns reserved for the input row. Forwarded to MultilineInput so it
  // wraps its value at the width this bar actually lays out; measuring at a
  // different width is what let the box's height and the caller's centering
  // decision disagree.
  inputWidth: number
  inputMinHeight?: number
  /**
   * Wrapped row count the caller already measured for `inputValue` at the
   * columns this bar lays out. Forwarded to MultilineInput so the box takes its
   * height from that single measurement instead of re-wrapping the same value
   * on every keystroke of the render path. Omitted means the box measures the
   * value itself, so this stays optional for callers that do not measure.
   */
  inputTotalLines?: number
  /**
   * The caller's own effective cap on those rows, forwarded so the box derives
   * `isScrollable` from the same basis the CALLER's layout used. The forwarded
   * row count is a pre-clamp fact shared by both branches, so a box that
   * compared it only against its own `maxHeight` could report content as
   * fitting while the caller's layout had already clamped it to scroll.
   */
  inputInputCap?: number
  /**
   * Whether that measurement turned the trailing gutter row on. Forwarded
   * alongside `inputTotalLines` so the box's height is a pure function of the
   * caller's measurement instead of also consulting the text renderable's
   * lineInfo, which only exists after the first commit.
   */
  inputGutterEnabled?: boolean
  /**
   * The measurement's identity, produced by the CALLER over the same raw
   * `inputValue` and columns it measured at (via
   * `multilineInputMeasurementKey`). The box trusts `inputTotalLines` only
   * when this key matches the value and wrap columns IT is drawing at, so a
   * count measured for other content or another width falls back to a local
   * wrap pass instead of sizing the box for text it is not drawing. Supplier-
   * side, not fabricated here: a key the consumer derives from its own props
   * can only ever agree with itself, which is the stale-read hole this closes.
   */
  inputMeasurementKey?: string

  // Feedback mode
  feedbackMode: boolean
  handleExitFeedback: () => void

  // Publish mode
  publishMode: boolean
  handleExitPublish: () => void
  handlePublish: (agentIds: string[]) => Promise<void>

  // File tree (for game-dev engine detection in the help banner)
  fileTree?: FileTreeNode[]

  // Handlers
  handleSubmit: (value?: InputValue) => Promise<void>
  onPaste: PasteHandler
  pasteEnabled?: boolean
  isInputActive?: () => boolean
  onManageAttachments?: () => void
  onInterruptStream: () => void
}

export const ChatInputBar = ({
  inputValue,
  cursorPosition,
  setInputValue,
  inputFocused,
  inputRef,
  inputPlaceholder,
  lastEditDueToNav,
  agentMode,
  toggleAgentMode,
  setAgentMode,
  hideAgentModeToggle,
  onAgentModeMenuOpenChange,
  hasSlashSuggestions,
  hasMentionSuggestions,
  hasSuggestionMenu,
  slashSuggestionItems,
  agentSuggestionItems,
  fileSuggestionItems,
  slashSelectedIndex,
  agentSelectedIndex,
  onSlashItemClick,
  onMentionItemClick,
  mentionSuggestionStatus,
  mentionSuggestionStatusIsError,
  onRetryMentionSuggestions,
  theme,
  terminalHeight,
  separatorWidth,
  shouldCenterInputVertically,
  inputBoxTitle,
  composerDestinationLabel,
  onCycleComposerDestination,
  isCompactHeight,
  isNarrowWidth,
  inputWidth,
  inputMinHeight,
  inputTotalLines,
  inputInputCap,
  inputGutterEnabled,
  inputMeasurementKey,
  feedbackMode,
  handleExitFeedback,
  publishMode,
  handleExitPublish,
  handlePublish,
  handleSubmit,
  onPaste,
  pasteEnabled,
  isInputActive,
  onManageAttachments,
  onInterruptStream,
  fileTree,
}: ChatInputBarProps) => {
  const inputMode = useChatStore((state) => state.inputMode)
  const setInputMode = useChatStore((state) => state.setInputMode)

  const modeConfig = getInputModeConfig(inputMode)
  const askUserState = useChatStore((state) => state.askUserState)
  const hasAnyPreview = hasSuggestionMenu

  // Increase menu size on larger screen heights
  const normalModeMaxVisible = terminalHeight > 35 ? 15 : 10
  const { submitAnswers, skip } = useAskUserBridge()
  const askUserTitle = ' Your input needed '

  // Shared key intercept handler for suggestion menu navigation and history navigation
  const handleKeyIntercept = useEvent(
    (key: {
      name?: string
      sequence?: string
      shift?: boolean
      ctrl?: boolean
      meta?: boolean
      option?: boolean
    }) => {
      return shouldInterceptChatInputKey(key, {
        hasSlashSuggestions,
        hasMentionSuggestions,
        lastEditDueToNav,
        cursorPosition,
        inputLength: inputValue.length,
      })
    },
  )

  if (feedbackMode) {
    return (
      <FeedbackContainer
        inputRef={inputRef}
        onExitFeedback={handleExitFeedback}
        width={separatorWidth}
      />
    )
  }

  if (publishMode) {
    return (
      <PublishContainer
        inputRef={inputRef}
        onExitPublish={handleExitPublish}
        onPublish={handlePublish}
        width={separatorWidth}
      />
    )
  }

  // ChatGPT connect mode: show only the connect panel (no input box)
  if (inputMode === 'connect:chatgpt') {
    return <InputModeBanner fileTree={fileTree} />
  }

  // Handle input changes with special mode entry detection
  const handleInputChange = (value: InputValue) => {
    // Detect entering bash mode: user typed exactly '!' when in default mode
    if (inputMode === 'default' && value.text === '!') {
      // Enter bash mode and clear input
      setInputMode('bash')
      setInputValue({
        text: '',
        cursorPosition: 0,
        lastEditDueToNav: value.lastEditDueToNav,
      })
      return
    }

    // Normal input handling
    setInputValue(value)
  }

  const handleFormSubmit = (
    answers: import('./ask-user/utils/structured-answer').StructuredFormAnswer[],
  ) => {
    if (!askUserState) return

    submitAnswers(answers)
  }

  const handleFormSkip = () => {
    if (!askUserState) return
    skip()
  }

  const effectivePlaceholder =
    inputMode === 'default' ? inputPlaceholder : modeConfig.placeholder
  const borderColor = inputFocused
    ? inputMode === 'default'
      ? theme.primary
      : theme[modeConfig.color]
    : theme.border

  if (askUserState) {
    return (
      <box
        title={askUserTitle}
        titleAlignment="left"
        style={{
          width: '100%',
          flexGrow: 0,
          flexShrink: 0,
          paddingLeft: 1,
          paddingRight: 1,
          flexDirection: 'column',
          borderStyle: 'single',
          borderColor: theme.primary,
          customBorderChars: BORDER_CHARS,
        }}
      >
        <MultipleChoiceForm
          key={askUserState.toolCallId}
          questions={askUserState.questions}
          onSubmit={handleFormSubmit}
          onSkip={handleFormSkip}
          onStop={() => {
            onInterruptStream()
            skip()
          }}
        />
      </box>
    )
  }

  // Compact mode: no border, minimal chrome, supports menus and multiline
  if (isCompactHeight) {
    const compactMaxHeight = Math.floor(terminalHeight / 2)
    return (
      <>
        {inputBoxTitle?.trim() ? (
          <text height={1} style={{ paddingLeft: 1, fg: theme.muted }}>
            {sliceTextCells(
              inputBoxTitle.trim(),
              0,
              Math.max(1, separatorWidth - 2),
            )}
          </text>
        ) : null}
        {composerDestinationLabel && onCycleComposerDestination && (
          <box paddingLeft={1} flexShrink={0}>
            <Button isInputActive={isInputActive} onClick={onCycleComposerDestination} focusable={false}>
              <text fg={theme.link} wrapMode="none">{sliceTextCells(`To: ${composerDestinationLabel} · change`, 0, Math.max(1, separatorWidth - 2))}</text>
            </Button>
          </box>
        )}
        {hasSlashSuggestions ? (
          <SuggestionMenu
            items={slashSuggestionItems}
            selectedIndex={slashSelectedIndex}
            maxVisible={5}
            prefix="/"
            onItemClick={onSlashItemClick}
          />
        ) : null}
        {hasMentionSuggestions ? (
          <SuggestionMenu
            items={[...agentSuggestionItems, ...fileSuggestionItems]}
            selectedIndex={agentSelectedIndex}
            maxVisible={5}
            prefix="@"
            onItemClick={onMentionItemClick}
            statusMessage={mentionSuggestionStatus}
            statusIsError={mentionSuggestionStatusIsError}
            onRetry={onRetryMentionSuggestions}
          />
        ) : null}
        <box
          style={{
            flexDirection: 'row',
            alignItems: 'flex-start',
            width: '100%',
            paddingLeft: 1,
            paddingRight: 1,
            backgroundColor: theme.surface,
          }}
        >
          {modeConfig.label && (
            <box style={{ flexShrink: 0, paddingRight: 1 }}>
              <text>
                <span
                  fg={theme[modeConfig.color]}
                >{` ${modeConfig.label} `}</span>
              </text>
            </box>
          )}
          {modeConfig.icon && (
            <box
              style={{
                flexShrink: 0,
                paddingRight: 1,
              }}
            >
              <text style={{ fg: theme[modeConfig.color] }}>
                {modeConfig.icon}
              </text>
            </box>
          )}
          <box style={{ flexGrow: 1, minWidth: 0 }}>
            <MultilineInput
              value={inputValue}
              historyContext={inputMode}
              onRestoreHistoryContext={(mode) =>
                useChatStore.getState().setInputMode(mode as typeof inputMode)
              }
              onChange={handleInputChange}
              onSubmit={handleSubmit}
              onPaste={onPaste}
              pasteEnabled={pasteEnabled}
              isInputActive={isInputActive}
              onKeyIntercept={handleKeyIntercept}
              placeholder={effectivePlaceholder}
              focused={inputFocused && !feedbackMode}
              maxHeight={compactMaxHeight}
              fitToContent
              wrapWidth={inputWidth}
              minHeight={inputMinHeight}
              measuredTotalLines={inputTotalLines}
              callerHeightCap={inputInputCap}
              measuredGutterEnabled={inputGutterEnabled}
              measurementKey={inputMeasurementKey}
              ref={inputRef}
              cursorPosition={cursorPosition}
            />
          </box>
        </box>
        <InputModeBanner fileTree={fileTree} />
      </>
    )
  }

  return (
    <>
      <box
        title={inputBoxTitle}
        titleAlignment="left"
        style={{
          width: '100%',
          overflow: 'visible',
          zIndex: 25,
          borderStyle: 'single',
          borderColor,
          customBorderChars: BORDER_CHARS,
          paddingLeft: 1,
          paddingRight: 1,
          paddingTop: 0,
          paddingBottom: 0,
          flexDirection: 'column',
          gap: hasAnyPreview ? 1 : 0,
        }}
      >
        {composerDestinationLabel && onCycleComposerDestination && (
          <box flexDirection="row" justifyContent="flex-end" paddingRight={1} flexShrink={0}>
            <Button isInputActive={isInputActive} onClick={onCycleComposerDestination} focusable={false}>
              <text fg={theme.link} wrapMode="none">{sliceTextCells(`To: ${composerDestinationLabel} · change`, 0, Math.max(1, separatorWidth - 2))}</text>
            </Button>
          </box>
        )}
        {hasSlashSuggestions ? (
          <SuggestionMenu
            items={slashSuggestionItems}
            selectedIndex={slashSelectedIndex}
            maxVisible={normalModeMaxVisible}
            prefix="/"
            onItemClick={onSlashItemClick}
          />
        ) : null}
        {hasMentionSuggestions ? (
          <SuggestionMenu
            items={[...agentSuggestionItems, ...fileSuggestionItems]}
            selectedIndex={agentSelectedIndex}
            maxVisible={normalModeMaxVisible}
            prefix="@"
            onItemClick={onMentionItemClick}
            statusMessage={mentionSuggestionStatus}
            statusIsError={mentionSuggestionStatusIsError}
            onRetry={onRetryMentionSuggestions}
          />
        ) : null}
        <box
          style={{
            flexDirection: 'column',
            justifyContent: shouldCenterInputVertically
              ? 'center'
              : 'flex-start',
            gap: 0,
          }}
        >
          <box
            style={{
              flexDirection: 'row',
              alignItems: shouldCenterInputVertically ? 'center' : 'flex-start',
              width: '100%',
            }}
          >
            {modeConfig.label && (
              <box style={{ flexShrink: 0, paddingRight: 1 }}>
                <text>
                  <span
                    fg={theme[modeConfig.color]}
                  >{` ${modeConfig.label} `}</span>
                </text>
              </box>
            )}
            {modeConfig.icon && (
              <box
                style={{
                  flexShrink: 0,
                  paddingRight: 1,
                }}
              >
                <text style={{ fg: theme[modeConfig.color] }}>
                  {modeConfig.icon}
                </text>
              </box>
            )}
            <box style={{ flexGrow: 1, minWidth: 0 }}>
              <MultilineInput
                value={inputValue}
                historyContext={inputMode}
                onRestoreHistoryContext={(mode) =>
                  useChatStore.getState().setInputMode(mode as typeof inputMode)
                }
                onChange={handleInputChange}
                onSubmit={handleSubmit}
                onPaste={onPaste}
                pasteEnabled={pasteEnabled}
                isInputActive={isInputActive}
                onKeyIntercept={handleKeyIntercept}
                placeholder={effectivePlaceholder}
                focused={inputFocused && !feedbackMode}
                maxHeight={Math.floor(terminalHeight / 2)}
                fitToContent
                wrapWidth={inputWidth}
                minHeight={inputMinHeight}
                measuredTotalLines={inputTotalLines}
                callerHeightCap={inputInputCap}
                measuredGutterEnabled={inputGutterEnabled}
                measurementKey={inputMeasurementKey}
                ref={inputRef}
                cursorPosition={cursorPosition}
              />
            </box>
            {!hideAgentModeToggle && modeConfig.showAgentModeToggle && !isNarrowWidth && (
              <box
                style={{
                  flexShrink: 0,
                  paddingLeft: 2,
                }}
              >
                <AgentModeToggle
                  mode={agentMode}
                  onToggle={toggleAgentMode}
                  onSelectMode={setAgentMode}
                  onOpenChange={onAgentModeMenuOpenChange}
                />
              </box>
            )}
          </box>
        </box>
      </box>
      <InputModeBanner
        fileTree={fileTree}
        onManageAttachments={onManageAttachments}
      />
    </>
  )
}
