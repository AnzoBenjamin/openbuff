import type { AgentContentBlock, ContentBlock } from '../../types/chat'
import type { ChatTheme } from '../../types/theme-system'
import type { ToolName } from '@openbuff/sdk'
import type { ReactNode } from 'react'

export type ToolBlock = Extract<ContentBlock, { type: 'tool' }>

export type ToolRenderOptions = {
  availableWidth: number
  indentationOffset: number
  previewPrefix?: string
  labelWidth: number
  /** Scoped output catalog identity; rendering without a transcript can omit it. */
  outputId?: string
  compactSpawn?: boolean
  spawnChildren?: readonly AgentContentBlock[]
  inspectSpawnChild?: (index: number, agentId?: string) => (() => void) | undefined
}

export type ToolRenderConfig = {
  /** Human-facing heading; the persisted tool name remains unchanged. */
  displayName?: string
  /** Optional path to display in the tool header */
  path?: string
  /** Custom content to render in the tool body */
  content?: ReactNode
  /** Preview text to show when the tool is collapsed */
  collapsedPreview?: string
  /** Override the collapsed preview while the tool is still running. */
  streamingPreview?: string
}

/**
 * Base interface for tool-specific UI components.
 * Implement this interface to create a custom renderer for a specific tool.
 */
export interface ToolComponent<T extends ToolName = ToolName> {
  /** The tool name this component handles */
  toolName: T

  /**
   * Render function that returns configuration for how to display this tool.
   *
   * @param toolBlock - The tool block data containing input/output
   * @param theme - The current chat theme
   * @param options - Rendering options like width and indentation
   * @returns Configuration for rendering the tool, or null to use default rendering
   */
  render(
    toolBlock: ToolBlock & { toolName: T },
    theme: ChatTheme,
    options: ToolRenderOptions,
  ): ToolRenderConfig
}

/**
 * Type-safe tool component definition.
 * Use this helper to create tool components with full type inference.
 */
export function defineToolComponent<T extends ToolName>(
  component: ToolComponent<T>,
): ToolComponent<T> {
  return component
}
