import { TextAttributes } from '@opentui/core'
import React, {
  memo,
  useCallback,
  useMemo,
  useRef,
  type ReactNode,
} from 'react'

import { AgentBlockGrid } from './agent-block-grid'
import { AgentBranchItem } from './agent-branch-item'
import { trimNewlines, sanitizePreview } from './block-helpers'

import { collapseHarnessTags } from '../../utils/output-hygiene'
import { ContentWithMarkdown } from './content-with-markdown'
import { ImplementorGroup } from './implementor-row'
import { ThinkingBlock } from './thinking-block'
import { ToolBlockGroup } from './tool-block-group'
import { SingleBlock } from './single-block'
import { useTheme } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { useOutputReaderStore } from '../../state/output-reader-store'
import { createTextDocument } from '../../utils/output-document'
import { documentForAgent, outputBlockScope, outputScopeId, type OutputScope } from '../../utils/output-catalog'
import { isTextBlock, LIVE_BACKGROUND_AGENT_TURN } from '../../types/chat'
import {
  getAgentDisplayPrompt,
  getAgentFinalResult,
  getAgentOutcomePreview,
  getAgentOutcomeVerdict,
  getAgentStateLabel,
  getRetainedAgentBlocks,
  getReviewTriageEvidence,
} from '../../utils/agent-display'
import { formatAgentTelemetryLines } from '../../utils/agent-telemetry'
import { getAgentStatusInfo } from '../../utils/agent-helpers'
import { classifyOutputOutcome } from '../../utils/output-outcome'
import { withAnnotationDisclosure } from './annotation-disclosure'
import {
  processBlocks,
  type BlockProcessorHandlers,
} from '../../utils/block-processor'
import { shouldRenderAsSimpleText } from '../../utils/constants'
import {
  isImplementorAgent,
  getImplementorIndex,
  getImplementationIdIndex,
  getImplementorPromptPreview,
} from '../../utils/implementor-helpers'
import { AGENT_CONTENT_HORIZONTAL_PADDING } from '../../utils/layout-helpers'
import { wrapTextPreservingNewlines } from '../../utils/text-layout'

import type {
  AgentContentBlock,
  ContentBlock,
  TextContentBlock,
  HtmlContentBlock,
  ToolContentBlock,
} from '../../types/chat'
import {
  hasMarkdown,
  type MarkdownPalette,
} from '../../utils/markdown-renderer'

/**
 * Compute preview text for collapsed agent display.
 * Returns empty string when preview shouldn't be shown (expanded state).
 */
function getCollapsedPreview(
  agentBlock: AgentContentBlock,
  isStreaming: boolean,
  isCollapsed: boolean,
  availableWidth: number,
  displayPrompt: string | undefined,
): string {
  // No preview needed if expanded and not streaming
  if (!isStreaming && !isCollapsed) {
    return ''
  }

  if (!isStreaming)
    return getAgentOutcomePreview(
      agentBlock,
      Math.max(24, Math.min(120, availableWidth - 4)),
    )
  if (displayPrompt)
    return sanitizePreview(displayPrompt.slice(0, Math.max(24, availableWidth * 2)))
  return getAgentOutcomePreview(
    agentBlock,
    Math.max(24, Math.min(120, availableWidth - 4)),
  )
}

interface AgentBodyProps {
  agentBlock: Extract<ContentBlock, { type: 'agent' }>
  keyPrefix: string
  outputScope: OutputScope
  parentIsStreaming: boolean
  availableWidth: number
  markdownPalette: MarkdownPalette
  onToggleCollapsed: (id: string) => void
  onBuildFast: () => void
  onInsertCommand: (command: string) => void
  isLastMessage?: boolean
}

/** Props stored in ref for stable handler access in AgentBody */
interface AgentBodyPropsRef {
  agentBlock: AgentContentBlock
  keyPrefix: string
  outputScope: OutputScope
  nestedBlocks: ContentBlock[]
  parentIsStreaming: boolean
  availableWidth: number
  markdownPalette: MarkdownPalette
  onToggleCollapsed: (id: string) => void
  onBuildFast: () => void
  onInsertCommand: (command: string) => void
  isLastMessage?: boolean
  theme: ReturnType<typeof useTheme>
  getAgentMarkdownOptions: (indent: number) => {
    codeBlockWidth: number
    palette: MarkdownPalette
  }
}

const AgentBody = memo(
  ({
    agentBlock,
    keyPrefix,
    outputScope,
    parentIsStreaming,
    availableWidth,
    markdownPalette,
    onToggleCollapsed,
    onBuildFast,
    onInsertCommand,
    isLastMessage,
  }: AgentBodyProps): ReactNode[] => {
    const theme = useTheme()
    const nestedBlocks = useMemo(() => getRetainedAgentBlocks(agentBlock), [agentBlock])

    const getAgentMarkdownOptions = useCallback(
      (indent: number) => {
        const indentationOffset = indent * 2
        return {
          codeBlockWidth: Math.max(
            10,
            availableWidth -
              AGENT_CONTENT_HORIZONTAL_PADDING -
              indentationOffset,
          ),
          palette: {
            ...markdownPalette,
            codeTextFg: theme.foreground,
          },
        }
      },
      [availableWidth, markdownPalette, theme.foreground],
    )

    // Store props in ref for stable handler access (avoids 12+ useMemo dependencies)
    const propsRef = useRef<AgentBodyPropsRef>(null!)
    propsRef.current = {
      agentBlock,
      keyPrefix,
      outputScope,
      nestedBlocks,
      parentIsStreaming,
      availableWidth,
      markdownPalette,
      onToggleCollapsed,
      onBuildFast,
      onInsertCommand,
      isLastMessage,
      theme,
      getAgentMarkdownOptions,
    }

    const renderKnownBlock = useCallback(
      (block: ContentBlock, index: number) => {
        const p = propsRef.current
        return (
          <SingleBlock
            key={`${p.keyPrefix}-block-${index}`}
            block={block}
            idx={index}
            messageId={p.keyPrefix}
            blocks={p.nestedBlocks}
            isLoading={p.parentIsStreaming}
            isComplete={!p.parentIsStreaming}
            isUser={false}
            textColor={p.theme.foreground}
            availableWidth={p.availableWidth}
            markdownPalette={p.markdownPalette}
            onToggleCollapsed={p.onToggleCollapsed}
            onBuildFast={p.onBuildFast}
            onInsertCommand={p.onInsertCommand}
            isLastMessage={p.isLastMessage}
          />
        )
      },
      [],
    )

    // Handlers are stable (empty deps) and read latest props from ref
    const handlers: BlockProcessorHandlers = useMemo(
      () => ({
        onImageBlock: renderKnownBlock,
        onReasoningGroup: (reasoningBlocks, startIndex) => {
          const p = propsRef.current
          return (
            <ThinkingBlock
              key={
                reasoningBlocks[0]?.thinkingId ??
                `${p.keyPrefix}-thinking-${startIndex}`
              }
              blocks={reasoningBlocks}
              onToggleCollapsed={p.onToggleCollapsed}
              availableWidth={p.availableWidth}
              isNested={true}
              isMessageComplete={p.agentBlock.status === 'complete'}
            />
          )
        },

        onToolGroup: (toolBlocks, startIndex, nextIndex) => {
          const p = propsRef.current
          return (
            <ToolBlockGroup
              key={`${p.keyPrefix}-tool-group-${startIndex}`}
              toolBlocks={toolBlocks}
              keyPrefix={p.keyPrefix}
              outputScope={p.outputScope}
              startIndex={startIndex}
              nextIndex={nextIndex}
              siblingBlocks={p.nestedBlocks}
              availableWidth={p.availableWidth}
              onToggleCollapsed={p.onToggleCollapsed}
              markdownPalette={p.markdownPalette}
            />
          )
        },

        onImplementorGroup: (implementors, startIndex) => {
          const p = propsRef.current
          return (
            <ImplementorGroup
              key={`${p.keyPrefix}-implementor-group-${startIndex}`}
              implementors={implementors}
              siblingBlocks={p.nestedBlocks}
              availableWidth={p.availableWidth}
            />
          )
        },

        onAgentGroup: (agentBlocks, startIndex) => {
          const p = propsRef.current
          return (
            <AgentBlockGrid
              key={`${p.keyPrefix}-agent-grid-${startIndex}`}
              agentBlocks={agentBlocks}
              keyPrefix={`${p.keyPrefix}-agent-grid-${startIndex}`}
              availableWidth={p.availableWidth}
              renderAgentBranch={(innerAgentBlock, prefix, width) => (
                <AgentBranchWrapper
                  agentBlock={innerAgentBlock}
                  outputScope={p.outputScope}
                  keyPrefix={prefix}
                  availableWidth={width}
                  markdownPalette={p.markdownPalette}
                  onToggleCollapsed={p.onToggleCollapsed}
                  onBuildFast={p.onBuildFast}
                  onInsertCommand={p.onInsertCommand}
                  siblingBlocks={p.nestedBlocks}
                  isLastMessage={p.isLastMessage}
                />
              )}
            />
          )
        },

        onSingleBlock: (block, index) => {
          const p = propsRef.current
          if (block.type === 'text') {
            const textBlock = block as TextContentBlock
            const nestedStatus = textBlock.status
            const isNestedStreamingText =
              p.parentIsStreaming || nestedStatus === 'running'
            // Display-only hygiene, mirroring single-block: harness-style
            // pseudo-XML echoed by the model is collapsed out of the nested
            // text render without touching the stored block.
            const sourceContent = isNestedStreamingText
              ? trimNewlines(textBlock.content)
              : textBlock.content.trim()
            const filteredNestedContent = collapseHarnessTags(sourceContent)
            const disclose = (node: ReactNode) =>
              sourceContent === filteredNestedContent
                ? node
                : withAnnotationDisclosure(
                    node,
                    textBlock.content,
                    filteredNestedContent,
                    `${p.keyPrefix}:text:${index}`,
                  )
            if (!filteredNestedContent) {
              return disclose(null)
            }
            const markdownOptionsForLevel = p.getAgentMarkdownOptions(0)
            const explicitColor = textBlock.color
            const nestedTextColor = explicitColor ?? p.theme.foreground

            // D47 Stage 2: a renderable cannot nest inside a text element.
            // When the content contains markdown, ContentWithMarkdown returns
            // a native <markdown> renderable, so render it at box level
            // (native wrapMode handles wrapping). Plain content degrades to a
            // plain string and keeps its <text> wrapper for the fg color path.
            if (hasMarkdown(filteredNestedContent)) {
              return disclose(
                <box
                  key={`${p.keyPrefix}-text-${index}`}
                  style={{ width: '100%' }}
                >
                  <ContentWithMarkdown
                    content={filteredNestedContent}
                    isStreaming={isNestedStreamingText}
                    codeBlockWidth={markdownOptionsForLevel.codeBlockWidth}
                    palette={markdownOptionsForLevel.palette}
                  />
                </box>,
              )
            }

            return disclose(
              <text
                key={`${p.keyPrefix}-text-${index}`}
                style={{
                  wrapMode: 'word',
                  fg: nestedTextColor,
                }}
              >
                <ContentWithMarkdown
                  content={filteredNestedContent}
                  isStreaming={isNestedStreamingText}
                  codeBlockWidth={markdownOptionsForLevel.codeBlockWidth}
                  palette={markdownOptionsForLevel.palette}
                />
              </text>,
            )
          }

          if (block.type === 'html') {
            const htmlBlock = block as HtmlContentBlock

            return (
              <box
                key={`${p.keyPrefix}-html-${index}`}
                style={{
                  flexDirection: 'column',
                  gap: 0,
                }}
              >
                {htmlBlock.render({
                  textColor: p.theme.foreground,
                  theme: p.theme,
                })}
              </box>
            )
          }

          return renderKnownBlock(block, index)
        },
      }),
      [renderKnownBlock], // Stable handlers read from propsRef.current.
    )

    return nestedBlocks.length
      ? processBlocks(nestedBlocks, handlers) as ReactNode[]
      : parentIsStreaming ? [] : [<text key="no-agent-output" fg={theme.muted}>No captured output</text>]
  },
)

export interface AgentBranchWrapperProps {
  agentBlock: Extract<ContentBlock, { type: 'agent' }>
  keyPrefix: string
  availableWidth: number
  markdownPalette: MarkdownPalette
  onToggleCollapsed: (id: string) => void
  onBuildFast: () => void
  onInsertCommand: (command: string) => void
  siblingBlocks?: ContentBlock[]
  /** The parent address shared by this branch, its siblings, and their tools. */
  outputScope?: OutputScope
  isLastMessage?: boolean
}

export const AgentBranchWrapper = memo(
  ({
    agentBlock,
    keyPrefix,
    availableWidth,
    markdownPalette,
    onToggleCollapsed,
    onBuildFast,
    onInsertCommand,
    siblingBlocks,
    outputScope,
    isLastMessage,
  }: AgentBranchWrapperProps) => {
    const theme = useTheme()
    const liveTurn = agentBlock[LIVE_BACKGROUND_AGENT_TURN]
    const hasLiveObservation = useChatStore((state) => agentBlock.backgroundJobId
      ? liveTurn !== undefined && state.messages.some((message) => message.id === liveTurn && !message.isComplete)
      : state.streamingAgents.has(agentBlock.agentId),
    )
    const isStreaming = hasLiveObservation && (agentBlock.status === 'running' || agentBlock.status === 'stopping')
    const displayPrompt = useMemo(
      () => getAgentDisplayPrompt(agentBlock),
      [agentBlock.agentType, agentBlock.initialPrompt, agentBlock.params],
    )

    if (shouldRenderAsSimpleText(agentBlock.agentType)) {
      const effectiveStatus = agentBlock.status
      const { indicator: statusIndicator, color: statusColor } =
        getAgentStatusInfo(effectiveStatus, theme)

      let statusText = 'Selecting best'
      let reason: string | undefined

      const isComplete = agentBlock.status === 'complete'
      if (isComplete && siblingBlocks) {
        const blocks = agentBlock.blocks ?? []
        // Find the set_output tool call block (not necessarily the last block)
        const setOutputBlock = blocks.find(
          (b): b is ToolContentBlock =>
            b.type === 'tool' && b.toolName === 'set_output',
        )
        // set_output wraps data in a 'data' property, so we need to access input.data
        const outputData = (
          setOutputBlock?.input as { data?: Record<string, unknown> }
        )?.data
        const implementationId = outputData?.implementationId as
          | string
          | undefined
        if (implementationId) {
          statusText = 'Selected'
          const implementors = siblingBlocks.filter(
            (b): b is AgentContentBlock =>
              b.type === 'agent' && isImplementorAgent(b),
          )

          reason = outputData?.reason as string | undefined

          const selectorCandidates = Array.isArray(
            agentBlock.params?.implementations,
          )
            ? (agentBlock.params.implementations as Array<
                Record<string, unknown>
              >)
            : []
          const selectedCandidate = selectorCandidates.find(
            (candidate) => candidate.id === implementationId,
          )
          const selectedStrategy =
            typeof selectedCandidate?.strategy === 'string'
              ? selectedCandidate.strategy
              : undefined
          const selectedByStrategy = selectedStrategy
            ? implementors.find(
                (implementor) =>
                  getImplementorPromptPreview(implementor) === selectedStrategy,
              )
            : undefined
          const canUsePositionalFallback = !/^candidate-\d+$/i.test(
            implementationId,
          )
          const implementationIndex = canUsePositionalFallback
            ? getImplementationIdIndex(implementationId)
            : undefined
          const selectedAgent =
            selectedByStrategy ??
            (implementationIndex === undefined
              ? undefined
              : implementors[implementationIndex])
          if (selectedAgent) {
            const index = getImplementorIndex(selectedAgent, siblingBlocks)
            statusText =
              index !== undefined
                ? `Selected Strategy #${index + 1}`
                : 'Selected'
          }
        }
      }

      const wrappedReason = reason
        ? wrapTextPreservingNewlines(reason, Math.max(10, availableWidth - 2))
        : undefined

      return (
        <box
          key={keyPrefix}
          style={{
            flexDirection: 'column',
            gap: 0,
            width: '100%',
            minWidth: 0,
            flexShrink: 0,
          }}
        >
          <text style={{ wrapMode: 'word' }}>
            <span fg={statusColor}>{statusIndicator}</span>
            <span fg={theme.foreground} attributes={TextAttributes.BOLD}>
              {' '}
              {statusText}
            </span>
          </text>
          {wrappedReason && (
            <text
              style={{
                wrapMode: 'word',
                fg: theme.foreground,
                marginLeft: 2,
              }}
            >
              {wrappedReason}
            </text>
          )}
        </box>
      )
    }

    const finalResult = getAgentFinalResult(agentBlock)
    const isCollapsed = agentBlock.isCollapsed ?? (
      finalResult !== undefined &&
      ['complete', 'partial', 'failed', 'cancelled'].includes(agentBlock.status) &&
      !agentBlock.userOpened
    )
    const evidenceScope = outputBlockScope(outputScope ?? { messageId: keyPrefix, path: [] }, siblingBlocks ?? [agentBlock], agentBlock)

    const triageEvidence = getReviewTriageEvidence(agentBlock)
    const preview = finalResult ? '' : getCollapsedPreview(
      agentBlock,
      isStreaming,
      isCollapsed,
      availableWidth,
      displayPrompt,
    )

    const effectiveStatus = agentBlock.status
    const stateLabel = getAgentStateLabel(agentBlock, hasLiveObservation)
    const {
      indicator: statusIndicator,
      label: statusLabel,
      color: statusColor,
    } = getAgentStatusInfo(effectiveStatus, theme)
    const verdict = getAgentOutcomeVerdict(agentBlock)
    const verdictTone = classifyOutputOutcome(verdict ?? undefined)

    const onToggle = useCallback(() => {
      onToggleCollapsed(agentBlock.agentId)
    }, [onToggleCollapsed, agentBlock.agentId])

    const agentBodyAvailableWidth = Math.max(10, availableWidth - 4)

    return (
      <box
        key={keyPrefix}
        style={{
          flexDirection: 'column',
          gap: 0,
          width: '100%',
          minWidth: 0,
          flexShrink: 0,
        }}
      >
        <AgentBranchItem
          name={agentBlock.agentName}
          prompt={displayPrompt}
          onInspectPrompt={triageEvidence ? () => {
            useOutputReaderStore.getState().open({
              document: createTextDocument({
                id: `${outputScopeId(evidenceScope)}:task-evidence`,
                title: 'Review triage task evidence',
                text: triageEvidence,
              }),
            })
          } : undefined}
          onInspectAgent={() => useOutputReaderStore.getState().open({ document: documentForAgent(agentBlock, evidenceScope) })}
          agentId={agentBlock.agentId}
          isCollapsed={isCollapsed}
          isStreaming={isStreaming}
          preview={preview}
          finalResult={finalResult}
          telemetry={agentBlock.telemetry ? (
            <box flexDirection="column" paddingLeft={1} paddingRight={1} minWidth={0}>
              {formatAgentTelemetryLines(agentBlock.telemetry).map((line) => (
                <text key={line} fg={theme.muted} wrapMode="word">{line}</text>
              ))}
            </box>
          ) : undefined}
          statusLabel={stateLabel.startsWith('Last captured') || stateLabel === 'Outcome unknown'
            ? [stateLabel, verdict].filter(Boolean).join(' · ') : verdict ?? statusLabel ?? stateLabel}
          statusColor={
            verdict
              ? verdictTone === 'bad'
                ? theme.error
                : verdictTone === 'warn'
                  ? theme.warning
                  : theme.success
              : statusColor
          }
          statusIndicator={
            verdict
              ? verdictTone === 'bad'
                ? '✗'
                : verdictTone === 'warn'
                  ? '◐'
                  : '✓'
              : statusIndicator
          }
          onToggle={onToggle}
          availableWidth={availableWidth}
        >
          <AgentBody
            agentBlock={agentBlock}
            keyPrefix={keyPrefix}
            outputScope={evidenceScope}
            parentIsStreaming={isStreaming}
            availableWidth={agentBodyAvailableWidth}
            markdownPalette={markdownPalette}
            onToggleCollapsed={onToggleCollapsed}
            onBuildFast={onBuildFast}
            onInsertCommand={onInsertCommand}
            isLastMessage={isLastMessage}
          />
        </AgentBranchItem>
      </box>
    )
  },
)
