import React, { memo, type ReactNode } from 'react'

import { ToolBranch } from './tool-branch'

import type { ContentBlock } from '../../types/chat'
import type { OutputScope } from '../../utils/output-catalog'
import type { MarkdownPalette } from '../../utils/markdown-renderer'

interface ToolBlockGroupProps {
  toolBlocks: Extract<ContentBlock, { type: 'tool' }>[]
  keyPrefix: string
  outputScope?: OutputScope
  startIndex: number
  /** @deprecated No longer used for margin calculation */
  nextIndex: number
  /** @deprecated No longer used for margin calculation */
  siblingBlocks: ContentBlock[]
  availableWidth: number
  onToggleCollapsed: (id: string) => void
  markdownPalette: MarkdownPalette
}

export const ToolBlockGroup = memo(
  ({
    toolBlocks,
    keyPrefix,
    outputScope,
    siblingBlocks,
    startIndex,
    availableWidth,
    onToggleCollapsed,
    markdownPalette,
  }: ToolBlockGroupProps): ReactNode => {
    const groupNodes = toolBlocks
      .map((toolBlock) => (
        <ToolBranch
          key={`${keyPrefix}-tool-${toolBlock.toolCallId}`}
          toolBlock={toolBlock}
          messageId={outputScope?.messageId ?? keyPrefix}
          outputScope={outputScope ?? { messageId: keyPrefix, path: [] }}
          siblingBlocks={siblingBlocks}
          keyPrefix={`${keyPrefix}-tool-${toolBlock.toolCallId}`}
          availableWidth={availableWidth}
          onToggleCollapsed={onToggleCollapsed}
          markdownPalette={markdownPalette}
        />
      ))
      .filter(Boolean)

    if (groupNodes.length === 0) return null

    return (
      <box
        key={`${keyPrefix}-tool-group-${startIndex}`}
        style={{
          flexDirection: 'column',
          gap: 0,
          flexGrow: 1,
          flexShrink: 1,
          minWidth: 0,
        }}
      >
        {groupNodes}
      </box>
    )
  },
)
