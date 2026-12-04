import { AgentActivityLink } from '../agent-activity-link'
import { memo, useCallback, useContext } from 'react'

import { ContentWithMarkdown } from './content-with-markdown'
import { useTheme } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { shouldCollapseToolByDefault } from '../../utils/constants'
import {
  boundedFallbackOutput,
  hasFallbackInputValue,
} from '../../utils/fallback-input-summary'
import { renderToolComponent } from '../tools/registry'
import { StructuredResult } from '../tools/structured-result'
import {
  cleanPreviewText,
  humanizeFieldName,
  summarizeStructuredPreview,
} from '../../utils/structured-preview'
import { toolDisplayOutput } from '../../utils/tool-display-output'
import { sliceTextCells } from '../../utils/text-boundaries'
import { getStructuredErrorMessages } from '../../utils/tool-result-normalizer'
import { ToolCallItem } from '../tools/tool-call-item'
import { Button } from '../button'
import { InspectAction } from '../inspect-action'
import {
  blocksAtOutputScope,
  documentForAgent,
  documentForTool,
  outputBlockScope,
  outputScopeId,
  type OutputScope,
} from '../../utils/output-catalog'
import { createJsonDocument, type OutputDocument } from '../../utils/output-document'
import { useOutputReaderStore } from '../../state/output-reader-store'
import { InlineResultScope } from '../tools/inline-results'
import { copyTextToClipboard } from '../../utils/clipboard'

import type { ContentBlock } from '../../types/chat'
import {
  hasMarkdown,
  type MarkdownPalette,
} from '../../utils/markdown-renderer'

interface ToolBranchProps {
  toolBlock: Extract<ContentBlock, { type: 'tool' }>
  messageId?: string
  outputScope?: OutputScope
  siblingBlocks?: ContentBlock[]
  keyPrefix: string
  availableWidth: number
  onToggleCollapsed: (id: string) => void
  /** Use the owning workspace's reader and scoped key instead of chat's reader. */
  onInspectOutput?: (document: OutputDocument) => void
  markdownPalette: MarkdownPalette
}

export const ToolBranch = memo(
  ({
    toolBlock,
    messageId,
    outputScope,
    siblingBlocks,
    keyPrefix,
    availableWidth,
    onToggleCollapsed,
    onInspectOutput,
    markdownPalette,
  }: ToolBranchProps) => {
    const theme = useTheme()
    // A workspace capture uses its own lifecycle, not a same-ID call in live chat.
    const isStreaming = useChatStore((state) => onInspectOutput
      ? toolBlock.lifecycle === 'running'
      : state.streamingAgents.has(toolBlock.toolCallId))
    const inspectOutput = (document: OutputDocument) => {
      if (onInspectOutput) onInspectOutput(document)
      else useOutputReaderStore.getState().open({ document })
    }

    const sanitizePreview = (value: string): string => {
      const text = cleanPreviewText(value)
        .replace(/[#*_`~\[\]()]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
      const width = Math.max(1, Math.min(140, availableWidth - 4))
      const shown = sliceTextCells(text, 0, Math.max(0, width - 1))
      return shown.length < text.length ? `${shown}…` : text
    }

    const openActivity = useContext(AgentActivityLink)
    if (toolBlock.toolName === 'end_turn') {
      return null
    }
    if (toolBlock.toolName === 'ask_user') {
      return null
    }
    if ('includeToolCall' in toolBlock && toolBlock.includeToolCall === false) {
      return null
    }

    const displayInfo = { name: toolBlock.toolName }
    const outputId = outputScope && siblingBlocks
      ? outputScopeId(outputBlockScope(outputScope, siblingBlocks, toolBlock))
      : `tool:${onInspectOutput ? keyPrefix : toolBlock.toolCallId}`
    const children = siblingBlocks?.filter((block): block is Extract<ContentBlock, { type: 'agent' }> => block.type === 'agent' && block.spawnToolCallId === toolBlock.toolCallId)
    const inspectSpawnChild = outputScope && siblingBlocks && toolBlock.toolName === 'spawn_agents'
      ? (spawnIndex: number, agentId?: string) => {
          const findChild = (blocks: ContentBlock[]) => {
            const matches = blocks.filter((block) => block.type === 'agent' && block.spawnToolCallId === toolBlock.toolCallId &&
              block.spawnIndex === spawnIndex && (agentId === undefined || agentId === block.agentId))
            return matches.length === 1 && matches[0].type === 'agent' ? matches[0] : undefined
          }
          if (!findChild(siblingBlocks)) return undefined
          const chatSessionId = useChatStore.getState().chatSessionId
          return () => {
            const state = useChatStore.getState()
            if (state.chatSessionId !== chatSessionId) return
            const source = state.messages.find((message) => message.id === outputScope.messageId)
            const latest = source ? blocksAtOutputScope(source, outputScope) : undefined
            if (!latest?.some((block) => block.type === 'tool' && block.toolName === 'spawn_agents' &&
              outputScopeId(outputBlockScope(outputScope, latest, block)) === outputId)) return
            const target = findChild(latest)
            if (!target) return
            if (openActivity) {
              openActivity({ turnId: outputScope.messageId, agentId: target.agentId,
                spawnToolCallId: target.spawnToolCallId, spawnIndex: target.spawnIndex })
              return
            }
            const document = documentForAgent(target, outputBlockScope(outputScope, latest, target))
            useOutputReaderStore.getState().open({ document })
          }
        } : undefined

    // Check if there's a registered custom component for this tool
    const toolRenderConfig = renderToolComponent(toolBlock, theme, {
      availableWidth,
      indentationOffset: 0,
      previewPrefix: '',
      labelWidth: 0,
      outputId,
      inspectSpawnChild,
      compactSpawn: !!openActivity,
      spawnChildren: children,
    })

    // Tools without a registered component (fallback rendering) should be collapsed by default
    const hasRegisteredComponent = toolRenderConfig !== undefined
    const isCollapsed =
      toolBlock.isCollapsed ??
      (hasRegisteredComponent
        ? shouldCollapseToolByDefault(toolBlock.toolName)
        : true)

    // Custom and MCP tools get the same disclosure hierarchy as shipped tools.
    // Avoid projecting their fallback data at all when a bespoke renderer exists.
    const inputContent =
      !hasRegisteredComponent && hasFallbackInputValue(toolBlock.input)
        ? toolBlock.input
        : undefined
    const displayOutput = !hasRegisteredComponent
      ? toolDisplayOutput(toolBlock.outputRaw, toolBlock.output)
      : {}
    const fallbackError = !hasRegisteredComponent
      ? getStructuredErrorMessages(toolBlock.outputRaw)[0]
      : undefined
    const fallbackFailure =
      !hasRegisteredComponent &&
      (fallbackError ||
        toolBlock.lifecycle === 'failed' ||
        toolBlock.lifecycle === 'cancelled')
        ? `${toolBlock.lifecycle === 'cancelled' ? 'Cancelled' : 'Failed'}${fallbackError ? ` · ${cleanPreviewText(boundedFallbackOutput(fallbackError))}` : ''}`
        : undefined
    const structuredOutput = displayOutput.value
    const fullContent = cleanPreviewText(
      boundedFallbackOutput(displayOutput.text ?? ''),
    )

    const lines = fullContent.split('\n').filter((line) => line.trim())
    const firstLine =
      displayOutput.preview ??
      (structuredOutput !== undefined
        ? summarizeStructuredPreview(structuredOutput)
        : lines[0] || '')
    const lastLine = lines[lines.length - 1] || firstLine
    const commandPreview =
      toolBlock.toolName === 'run_terminal_command' &&
      toolBlock.input &&
      typeof toolBlock.input === 'object' &&
      'command' in toolBlock.input &&
      typeof toolBlock.input.command === 'string'
        ? `$ ${toolBlock.input.command.trim()}`
        : null

    const streamingPreview = isStreaming
      ? (toolRenderConfig?.streamingPreview ??
        commandPreview ?? (firstLine ? `${sanitizePreview(firstLine)}…` : ''))
      : ''

    const getToolFinishedPreview = useCallback(
      (commandPrev: string | null, lastLn: string): string => {
        if (commandPrev) {
          return commandPrev
        }

        if (toolBlock.toolName === 'run_terminal_command' && toolBlock.output) {
          const outputLines = toolBlock.output
            .split('\n')
            .filter((line) => line.trim())
          const lastThreeLines = outputLines.slice(-3)
          const hasMoreLines = outputLines.length > 3
          const preview = lastThreeLines.join('\n')
          return hasMoreLines ? `...\n${preview}` : preview
        }

        return sanitizePreview(lastLn)
      },
      [toolBlock],
    )

    const finishedPreview = !isStreaming
      ? (toolRenderConfig?.collapsedPreview ??
        sanitizePreview(
          fallbackFailure ??
            getToolFinishedPreview(
              commandPreview,
              displayOutput.preview ??
                (structuredOutput !== undefined ? firstLine : lastLine),
            ),
        ))
      : ''

    const agentMarkdownOptions = {
      codeBlockWidth: Math.max(10, availableWidth - 12),
      palette: {
        ...markdownPalette,
        codeTextFg: theme.foreground,
      },
    }

    const resultContent = fullContent ? (
      hasMarkdown(fullContent) ? (
        <ContentWithMarkdown
          content={fullContent}
          isStreaming={false}
          codeBlockWidth={agentMarkdownOptions.codeBlockWidth}
          palette={agentMarkdownOptions.palette}
        />
      ) : (
        <text fg={theme.foreground} style={{ wrapMode: 'word' }}>
          {fullContent}
        </text>
      )
    ) : null
    const renderableDisplayContent = (
      <box style={{ flexDirection: 'column', width: '100%', gap: 1 }}>
        {fallbackFailure ? (
          <text fg={theme.error} style={{ wrapMode: 'word' }}>
            {fallbackFailure}
          </text>
        ) : null}
        {resultContent}
        {structuredOutput !== undefined ? (
          <StructuredResult value={structuredOutput} />
        ) : null}
        {inputContent !== undefined ? (
          <box style={{ flexDirection: 'column', width: '100%' }}>
            <text fg={theme.muted}>Input</text>
            <StructuredResult value={inputContent} />
            <Button
              onClick={() => inspectOutput(createJsonDocument(
                `${outputId}:input`,
                'Submitted input · captured request',
                inputContent,
              ))}
            >
              <text fg={theme.muted}>Inspect input</text>
            </Button>
          </box>
        ) : null}
      </box>
    )

    const readableName = cleanPreviewText(
      humanizeFieldName(displayInfo.name),
    ).replace(/\s+/g, ' ')
    const headerName =
      readableName.charAt(0).toUpperCase() + readableName.slice(1)

    const handleToggle = useCallback(() => {
      onToggleCollapsed(toolBlock.toolCallId)
    }, [onToggleCollapsed, toolBlock.toolCallId])

    return (
      <box
        key={keyPrefix}
        style={{
          flexDirection: 'column',
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        <ToolCallItem
          name={toolRenderConfig?.displayName ?? headerName}
          content={
            <InlineResultScope
              messageId={messageId ?? keyPrefix}
              scope={outputId}
            >
              {toolRenderConfig?.content ?? renderableDisplayContent}
              {toolBlock.browserEvidence
                ?.slice(0, 12)
                .map(({ artifact, status, reason }, index) => (
                  <box
                    key={`${artifact.sha256}:${index}`}
                    style={{ flexDirection: 'column', width: '100%' }}
                  >
                    <text fg={theme.muted} style={{ wrapMode: 'word' }}>
                      {`Browser evidence · ${artifact.mediaType} · ${artifact.bytes} bytes${artifact.width && artifact.height ? ` · ${artifact.width}×${artifact.height}` : ''}`}
                    </text>
                    {status === 'local' ? (
                      <>
                        <text
                          fg={theme.foreground}
                          style={{ wrapMode: 'word' }}
                        >
                          {cleanPreviewText(artifact.path)}
                        </text>
                        <Button
                          onClick={() =>
                            void copyTextToClipboard(artifact.path)
                          }
                        >
                          <text fg={theme.link}>Copy artifact path</text>
                        </Button>
                      </>
                    ) : (
                      <text
                        fg={
                          status === 'unavailable' ? theme.warning : theme.muted
                        }
                        style={{ wrapMode: 'word' }}
                      >
                        {status === 'inline'
                          ? 'Delivered by the remote host'
                          : cleanPreviewText(reason ?? 'Evidence unavailable')}
                      </text>
                    )}
                  </box>
                ))}
              {(toolBlock.browserEvidence?.length ?? 0) > 12 ? (
                <text fg={theme.muted}>
                  Additional evidence is listed in the captured output.
                </text>
              ) : null}
            </InlineResultScope>
          }
          isCollapsed={isCollapsed}
          isStreaming={isStreaming}
          streamingPreview={streamingPreview}
          finishedPreview={
            toolRenderConfig?.collapsedPreview ?? finishedPreview
          }
          onToggle={handleToggle}
          titleSuffix={undefined}
          availableWidth={availableWidth}
        />
        {!isCollapsed &&
          (toolBlock.outputRaw !== undefined ||
            toolBlock.output !== undefined) && (
            <InspectAction
              label="Inspect captured output"
              onClick={() => inspectOutput(documentForTool(toolBlock, outputId))}
            />
          )}
      </box>
    )
  },
)
