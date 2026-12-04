import { AgentActivityLink } from './agent-activity-link'
import { InspectAction } from './inspect-action'
import { TextAttributes } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import { memo, useCallback, useContext, useMemo, type ReactNode } from 'react'
import React from 'react'
import { useShallow } from 'zustand/react/shallow'

import { Button } from './button'
import { ErrorBoundary } from './error-boundary'
import { GridLayout } from './grid-layout'
import { MessageBlock } from './message-block'
import { BlocksRenderer } from './blocks/blocks-renderer'
import { ModeDivider } from './mode-divider'
import { useChatStore } from '../state/chat-store'
import { useMessageBlockStore } from '../state/message-block-store'
import { splitByAgentSize } from '../utils/block-processor'
import { getCliEnv } from '../utils/env'
import { MAX_AGENT_DEPTH } from '../utils/layout-helpers'
import { logger } from '../utils/logger'
import { wrapTextPreservingNewlines } from '../utils/text-layout'

import type { ChatMessage } from '../types/chat'
import type { FeedbackCategory } from '@codebuff/common/constants/feedback'
import { hasMarkdown, type MarkdownPalette } from '../utils/markdown-renderer'
import { createMarkdownSyntaxStyle } from '../utils/opentui-syntax-style'
import { getSharedTreeSitterClient } from '../utils/tree-sitter-client'
import {
  legacyAgentDescendantDocument,
  legacyAgentStateLabel,
} from '../utils/legacy-agent-document'
import { documentForLegacyAgent } from '../utils/output-catalog'
import { clipEvidenceLine } from '../utils/bounded-evidence'
import { chatThemes, createMarkdownPalette } from '../utils/theme-system'
import { useOutputReaderStore } from '../state/output-reader-store'

interface AgentChildrenGridProps {
  agentChildren: ChatMessage[]
  depth: number
  availableWidth: number
}

const EMPTY_AGENT_CHILDREN: ChatMessage[] = []
const FALLBACK_AGENT_PALETTE = createMarkdownPalette(chatThemes.dark)

const AgentChildrenGrid = memo(
  ({ agentChildren, depth, availableWidth }: AgentChildrenGridProps) => {
    const theme = useMessageBlockStore((state) => state.context.theme)

    const getItemKey = useCallback((agent: ChatMessage) => agent.id, [])

    const renderAgentChild = useCallback(
      (agent: ChatMessage, _idx: number, columnWidth: number) => (
        <MessageWithAgents
          message={agent}
          depth={depth + 1}
          isLastMessage={false}
          availableWidth={columnWidth}
        />
      ),
      [depth],
    )

    const subGroups = useMemo(
      () => splitByAgentSize(agentChildren, (m) => m.agent?.agentType ?? ''),
      [agentChildren],
    )

    if (agentChildren.length === 0) return null

    if (depth >= MAX_AGENT_DEPTH) {
      if (getCliEnv().NODE_ENV === 'development') {
        console.warn(
          `[AgentChildrenGrid] Depth limit (${MAX_AGENT_DEPTH}) reached, truncating agent tree`,
        )
      }
      return (
        <box style={{ flexDirection: 'column', width: '100%' }}>
          <text fg={theme?.muted} attributes={TextAttributes.ITALIC}>
            {`${agentChildren.length} nested agent${agentChildren.length > 1 ? 's' : ''} not shown (depth limit)`}
          </text>
          <Button
            onClick={() =>
              useOutputReaderStore.getState().open({
                document: legacyAgentDescendantDocument(
                  agentChildren,
                  useMessageBlockStore.getState().context.messageTree,
                ),
              })
            }
          >
            <text fg={theme?.link}>Inspect captured descendants</text>
          </Button>
        </box>
      )
    }

    const errorFallback = (
      <text fg={theme?.error}>Error rendering agent children</text>
    )

    return (
      <ErrorBoundary fallback={errorFallback} componentName="AgentChildrenGrid">
        <box style={{ flexDirection: 'column', gap: 0, width: '100%' }}>
          {subGroups.map((group) => (
            <GridLayout
              key={getItemKey(group[0])}
              items={group}
              stableColumns
              availableWidth={availableWidth}
              getItemKey={getItemKey}
              renderItem={renderAgentChild}
            />
          ))}
        </box>
      </ErrorBoundary>
    )
  },
)

interface MessageWithAgentsProps {
  message: ChatMessage
  depth: number
  isLastMessage: boolean
  availableWidth: number
}

export const MessageWithAgents = memo(
  ({
    message,
    depth,
    isLastMessage,
    availableWidth,
  }: MessageWithAgentsProps): ReactNode => {
    const SIDE_GUTTER = 1
    const isAgent = message.variant === 'agent'
    const openAgent = useContext(AgentActivityLink)

    // Use useShallow for grouped selectors to prevent unnecessary re-renders
    const { theme, markdownPalette, isWaitingForResponse, timerStartTime } =
      useMessageBlockStore(
        useShallow((state) => ({
          theme: state.context.theme,
          markdownPalette: state.context.markdownPalette,
          isWaitingForResponse: state.context.isWaitingForResponse,
          timerStartTime: state.context.timerStartTime,
        })),
      )

    const agentChildren = useMessageBlockStore(
      (state) =>
        state.context.messageTree?.get(message.id) ?? EMPTY_AGENT_CHILDREN,
    )

    const {
      onToggleCollapsed,
      onBuildFast,
      onFeedback,
      onCloseFeedback,
      onEditMessage,
      onInsertCommand,
    } = useMessageBlockStore(
      useShallow((state) => ({
        onToggleCollapsed: state.callbacks.onToggleCollapsed,
        onBuildFast: state.callbacks.onBuildFast,
        onFeedback: state.callbacks.onFeedback,
        onCloseFeedback: state.callbacks.onCloseFeedback,
        onEditMessage: state.callbacks.onEditMessage,
        onInsertCommand: state.callbacks.onInsertCommand,
      })),
    )

    // Memoize onOpenFeedback to prevent unnecessary re-renders
    const onOpenFeedback = useCallback(
      (options?: {
        category?: FeedbackCategory
        footerMessage?: string
        errors?: Array<{ id: string; message: string }>
      }) => {
        onFeedback(message.id, options)
      },
      [onFeedback, message.id],
    )

    const contentBoxStyle = useMemo(
      () => ({
        backgroundColor: theme?.background,
        padding: 0,
        paddingLeft: SIDE_GUTTER,
        paddingRight: SIDE_GUTTER,
        paddingTop: 0,
        paddingBottom: 0,
        gap: 0,
        width: '100%' as const,
        flexGrow: 1,
        justifyContent: 'center' as const,
      }),
      [theme?.background],
    )

    const isAi = message.variant === 'ai'
    const isUser = message.variant === 'user'
    const isError = message.variant === 'error'
    const isComplete = message.isComplete ?? isUser
    const content = useMemo(
      () =>
        message.content ||
        (isUser
          ? (message.blocks ?? [])
              .flatMap((block) =>
                block.type === 'text' ? [block.content] : [],
              )
              .join('\n\n')
          : ''),
      [message.content, message.blocks, isUser],
    )

    const lineColor = isError
      ? (theme?.error ?? 'red')
      : isAi
        ? (theme?.aiLine ?? 'white')
        : (theme?.userLine ?? 'white')
    const textColor = theme?.foreground ?? 'white'
    const timestampColor = isError
      ? (theme?.error ?? 'red')
      : isAi
        ? (theme?.muted ?? 'white')
        : (theme?.muted ?? 'white')

    const messageContentWidth = Math.max(
      10,
      availableWidth - SIDE_GUTTER * 2 - (isUser ? 1 : 0),
    )
    const codeBlockWidth = Math.max(10, messageContentWidth - 8)

    const paletteForMessage: MarkdownPalette | undefined = useMemo(
      () =>
        markdownPalette
          ? {
              ...markdownPalette,
              codeTextFg: textColor,
            }
          : undefined,
      [markdownPalette, textColor],
    )

    const markdownOptions = useMemo(
      () => ({ codeBlockWidth, palette: paletteForMessage! }),
      [codeBlockWidth, paletteForMessage],
    )

    if (isAgent) {
      return (
        <AgentMessage
          message={message}
          depth={depth}
          availableWidth={availableWidth}
        />
      )
    }

    if (
      message.blocks &&
      message.blocks.length === 1 &&
      message.blocks[0].type === 'mode-divider'
    ) {
      const dividerBlock = message.blocks[0]
      return (
        <ModeDivider
          key={message.id}
          mode={dividerBlock.mode}
          width={availableWidth}
        />
      )
    }

    const isLoading =
      isAi && message.content === '' && !message.blocks && isWaitingForResponse

    const hasAgentChildren = agentChildren.length > 0
    // Show vertical line for user messages (including bash commands which are now user messages)
    const showVerticalLine = isUser

    return (
      <box
        key={message.id}
        style={{
          width: '100%',
          flexDirection: 'column',
          gap: 0,
          paddingBottom: isLastMessage ? 0 : 1,
        }}
      >
        <box
          style={{
            width: '100%',
            flexDirection: 'row',
          }}
        >
          {showVerticalLine ? (
            <box
              style={{
                flexDirection: 'row',
                gap: 0,
                alignItems: 'stretch',
                width: '100%',
                flexGrow: 1,
              }}
            >
              <box
                style={{
                  width: 1,
                  backgroundColor: lineColor,
                  marginTop: 0,
                  marginBottom: 0,
                }}
              />
              <box style={contentBoxStyle}>
                <MessageBlock
                  messageId={message.id}
                  blocks={message.blocks}
                  content={content}
                  isUser={isUser}
                  isAi={isAi}
                  isLoading={isLoading}
                  timestamp={message.timestamp}
                  isComplete={isComplete}
                  completionTime={message.completionTime}
                  credits={message.credits}
                  cacheHitRate={message.cacheHitRate}
                  timerStartTime={timerStartTime}
                  textColor={textColor}
                  timestampColor={timestampColor}
                  markdownOptions={markdownOptions}
                  availableWidth={messageContentWidth}
                  markdownPalette={markdownPalette!}
                  onToggleCollapsed={onToggleCollapsed}
                  onBuildFast={onBuildFast}
                  onFeedback={onFeedback}
                  onCloseFeedback={onCloseFeedback}
                  onEditMessage={onEditMessage}
                  onInsertCommand={onInsertCommand}
                  validationErrors={message.validationErrors}
                  userError={message.userError}
                  onOpenFeedback={onOpenFeedback}
                  attachments={message.attachments}
                  textAttachments={message.textAttachments}
                  fileAttachments={message.fileAttachments}
                  metadata={message.metadata}
                  isLastMessage={isLastMessage}
                />
              </box>
            </box>
          ) : (
            <box style={contentBoxStyle}>
              <MessageBlock
                messageId={message.id}
                blocks={message.blocks}
                content={content}
                isUser={isUser}
                isAi={isAi}
                isLoading={isLoading}
                timestamp={message.timestamp}
                isComplete={isComplete}
                completionTime={message.completionTime}
                credits={message.credits}
                cacheHitRate={message.cacheHitRate}
                timerStartTime={timerStartTime}
                textColor={textColor}
                timestampColor={timestampColor}
                markdownOptions={markdownOptions}
                availableWidth={messageContentWidth}
                markdownPalette={markdownPalette!}
                onToggleCollapsed={onToggleCollapsed}
                onBuildFast={onBuildFast}
                onFeedback={onFeedback}
                onCloseFeedback={onCloseFeedback}
                onEditMessage={onEditMessage}
                onInsertCommand={onInsertCommand}
                validationErrors={message.validationErrors}
                userError={message.userError}
                onOpenFeedback={onOpenFeedback}
                attachments={message.attachments}
                textAttachments={message.textAttachments}
                fileAttachments={message.fileAttachments}
                metadata={message.metadata}
                isLastMessage={isLastMessage}
              />
            </box>
          )}
        </box>

        {openAgent && agentChildren.map((child) => <InspectAction key={child.id}
          label={`${child.agent?.agentName ?? 'Agent'} · View in Agents`}
          onClick={() => openAgent({ turnId: message.id, agentId: child.id })} />)}
        {!openAgent && hasAgentChildren && (
          <AgentChildrenGrid
            agentChildren={agentChildren}
            depth={depth}
            availableWidth={availableWidth}
          />
        )}
      </box>
    )
  },
)

/**
 * Renders agent markdown content through OpenTUI's native <markdown>
 * renderable. Native setup failures (syntax style construction or shared
 * tree-sitter client creation) degrade to a plain-text <text> element
 * (native wrapMode handles wrapping) instead of crashing the agent message
 * render, matching the degrade-to-plain-text contract documented for
 * ContentWithMarkdown.
 */
const renderAgentNativeMarkdown = (
  key: string,
  content: string,
  isStreaming: boolean,
  palette: MarkdownPalette | undefined,
  fallbackFg: string | undefined,
  owner: Parameters<typeof createMarkdownSyntaxStyle>[1],
): ReactNode => {
  try {
    return (
      <markdown
        key={key}
        width="100%"
        content={content}
        fg={fallbackFg ?? palette?.codeTextFg}
        syntaxStyle={createMarkdownSyntaxStyle(palette ?? {}, owner)}
        treeSitterClient={getSharedTreeSitterClient() ?? undefined}
        streaming={isStreaming}
        conceal
        concealCode={false}
      />
    )
  } catch (error) {
    logger.error(
      error,
      'Native markdown rendering failed to set up; degrading to plain text',
    )
    // D47 Stage 4: the <text> element's native wrapMode: 'word' handles
    // wrapping, so the raw content is passed through without JS pre-wrap.
    return (
      <text
        key={key}
        style={{ wrapMode: 'word', fg: fallbackFg ?? palette?.codeTextFg }}
      >
        {content}
      </text>
    )
  }
}

interface AgentMessageProps {
  message: ChatMessage
  depth: number
  availableWidth: number
}

const AgentNativeMarkdown = ({
  content,
  isStreaming,
  palette,
  fallbackFg,
}: {
  content: string
  isStreaming: boolean
  palette?: MarkdownPalette
  fallbackFg?: string
}) => {
  const renderer = useRenderer()
  return renderAgentNativeMarkdown(
    'agent-native-content',
    content,
    isStreaming,
    palette,
    fallbackFg,
    renderer.nativeScene,
  )
}

const AgentMessage = memo(
  ({ message, depth, availableWidth }: AgentMessageProps): ReactNode => {
    // Use useShallow for grouped selectors to prevent unnecessary re-renders
    const { theme, markdownPalette, onToggleCollapsed, onBuildFast, onInsertCommand } = useMessageBlockStore(
      useShallow((state) => ({
        theme: state.context.theme,
        markdownPalette: state.context.markdownPalette,
        onToggleCollapsed: state.callbacks.onToggleCollapsed,
        onBuildFast: state.callbacks.onBuildFast,
        onInsertCommand: state.callbacks.onInsertCommand,
      })),
    )

    const agentChildren = useMessageBlockStore(
      (state) =>
        state.context.messageTree?.get(message.id) ?? EMPTY_AGENT_CHILDREN,
    )

    // Derive streaming boolean for this specific message to avoid re-renders when other agents change
    const isStreaming = useChatStore((state) =>
      state.streamingAgents.has(message.id),
    )
    const setFocusedAgentId = useChatStore((state) => state.setFocusedAgentId)
    const isFocused = useChatStore(
      (state) => state.focusedAgentId === message.id,
    )

    // Guard against missing agent info (should not happen for agent variant messages)
    if (!message.agent) {
      return (
        <text fg={theme?.error}>
          Error: Missing agent info for agent message
        </text>
      )
    }
    const agentInfo = message.agent

    // Get or initialize collapse state from message metadata
    const isCollapsed = message.metadata?.isCollapsed ?? false

    const bulletChar = '• '
    const fullPrefix = bulletChar
    const agentContentWidth = Math.max(10, availableWidth - fullPrefix.length)

    const retainedBlocks = message.blocks ?? []
    const capturedText = message.content || retainedBlocks.flatMap((block) =>
      block.type === 'text' && block.textType !== 'reasoning' ? [block.content] : [],
    ).join('\n\n')
    const lines = capturedText
      .split('\n')
      .filter((line) => line.trim() && !/^\s*(?:`{3,}|~{3,})/.test(line))
    const firstLine = lines[0] || ''
    const lastLine = lines[lines.length - 1] || firstLine
    const rawDisplayContent = isCollapsed ? lastLine : message.content
    const stateLabel = legacyAgentStateLabel(message, isStreaming)
    const capturedError =
      typeof message.userError === 'string' ? message.userError : undefined
    const stateColor =
      capturedError || ['Failed', 'Cancelled'].includes(stateLabel)
        ? theme?.error
        : theme?.muted

    const streamingPreview = isStreaming
      ? wrapTextPreservingNewlines(
          `${firstLine.replace(/[#*_`~\[\]()]/g, '').trim()}...`,
          agentContentWidth,
        )
      : ''

    const finishedPreview =
      !isStreaming && isCollapsed
        ? wrapTextPreservingNewlines(
            lastLine.replace(/[#*_`~\[\]()]/g, '').trim() ||
              (retainedBlocks.length ? 'Retained blocks available' : 'No captured output'),
            agentContentWidth,
          )
        : ''

    // D47 Stage 2: the legacy remark renderer was removed, so markdown agent
    // content renders through the native <markdown> renderable (with native
    // setup failures degrading to plain text). D47 Stage 4: plain text is
    // passed through unwrapped — the native wrapMode: 'word' on the <text>
    // element handles wrapping.
    const agentPalette: MarkdownPalette | undefined = markdownPalette
      ? {
          ...markdownPalette,
          codeTextFg: theme?.foreground ?? markdownPalette.codeTextFg,
        }
      : undefined
    const isMarkdownContent = hasMarkdown(rawDisplayContent)

    const handleTitleClick = (): void => {
      onToggleCollapsed(message.id)
      setFocusedAgentId(message.id)
    }

    const handleContentClick = (): void => {
      if (!isCollapsed) {
        return
      }

      onToggleCollapsed(message.id)
      setFocusedAgentId(message.id)
    }

    return (
      <box
        key={message.id}
        style={{
          flexDirection: 'column',
          gap: 0,
          flexShrink: 1,
          width: '100%',
          minWidth: 0,
        }}
      >
        <box
          style={{
            flexDirection: 'row',
            flexShrink: 1,
            width: '100%',
            minWidth: 0,
          }}
        >
          <text style={{ wrapMode: 'none' }}>
            <span fg={stateColor}>{fullPrefix}</span>
          </text>
          <box
            style={{
              flexDirection: 'column',
              gap: 0,
              flexShrink: 1,
              flexGrow: 1,
              minWidth: 0,
            }}
          >
            <Button
              id={`agent-title-control-${message.id}`}
              style={{
                flexDirection: 'row',
                alignSelf: 'flex-start',
                backgroundColor: isFocused
                  ? theme?.surfaceHover
                  : theme?.surface,
                paddingLeft: 1,
                paddingRight: 1,
              }}
              onClick={handleTitleClick}
            >
              <text
                id={`agent-title-${message.id}`}
                fg={theme?.foreground}
                style={{ wrapMode: 'word' }}
              >
                <span>{isCollapsed ? '▸ ' : '▾ '}</span>
                <span attributes={TextAttributes.BOLD}>
                  {agentInfo.agentName}
                </span>
              </text>
            </Button>
            <text fg={stateColor}>
              {stateLabel}
              {capturedError
                ? ` · ${clipEvidenceLine(capturedError, Math.max(24, agentContentWidth - 18))}`
                : ''}
            </text>
            <Button
              onClick={() =>
                useOutputReaderStore.getState().open({
                  document: documentForLegacyAgent(message),
                })
              }
            >
              <text fg={theme?.link}>Inspect captured agent</text>
            </Button>
            <Button
              style={{ flexShrink: 1, paddingBottom: isCollapsed ? 1 : 0 }}
              onClick={handleContentClick}
            >
              {isStreaming && isCollapsed && streamingPreview && (
                <text
                  style={{ wrapMode: 'word', fg: theme?.foreground }}
                  attributes={TextAttributes.ITALIC}
                >
                  {streamingPreview}
                </text>
              )}
              {!isStreaming && isCollapsed && finishedPreview && (
                <text
                  style={{ wrapMode: 'word', fg: theme?.muted }}
                  attributes={TextAttributes.ITALIC}
                >
                  {finishedPreview}
                </text>
              )}
              {!isCollapsed && !retainedBlocks.some((block) => block.type === 'text' && block.textType !== 'reasoning') &&
                (isMarkdownContent ? (
                  <AgentNativeMarkdown
                    key={`agent-content-${message.id}`}
                    content={rawDisplayContent}
                    isStreaming={isStreaming}
                    palette={agentPalette}
                    fallbackFg={theme?.foreground}
                  />
                ) : (
                  <text
                    key={`agent-content-${message.id}`}
                    style={{ wrapMode: 'word', fg: theme?.foreground }}
                  >
                    {rawDisplayContent}
                  </text>
                ))}
            </Button>
            {!isCollapsed && retainedBlocks.length > 0 && (
              <BlocksRenderer
                sourceBlocks={retainedBlocks}
                messageId={message.id}
                isLoading={isStreaming}
                isComplete={!isStreaming}
                isUser={false}
                textColor={theme?.foreground ?? 'white'}
                availableWidth={agentContentWidth}
                markdownPalette={agentPalette ?? FALLBACK_AGENT_PALETTE}
                onToggleCollapsed={onToggleCollapsed}
                onBuildFast={onBuildFast}
                onInsertCommand={onInsertCommand}
              />
            )}
          </box>
        </box>
        {agentChildren.length > 0 && (
          <AgentChildrenGrid
            agentChildren={agentChildren}
            depth={depth}
            availableWidth={availableWidth}
          />
        )}
      </box>
    )
  },
)
