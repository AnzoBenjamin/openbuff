/**
 * Chat UI hook - scroll behavior, terminal dimensions, and theme.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useChatScrollbox } from './use-scroll-management'
import { useTerminalDimensions } from './use-terminal-dimensions'
import { computeTerminalLayout } from './use-terminal-layout'
import { useTheme } from './use-theme'
import { createChatScrollAcceleration } from '../utils/chat-scroll-accel'
import { createMarkdownPalette } from '../utils/theme-system'

import type { ChatTheme } from '../types/theme-system'
import type { MarkdownPalette } from '../utils/markdown-renderer'
import type { ScrollBoxRenderable } from '@opentui/core'

export interface UseChatUIOptions {
  isUserCollapsing: () => boolean
  readingPaused?: boolean
  viewport?: { width: number; height: number }
}

export interface UseChatUIReturn {
  // Scroll management
  scrollRef: React.RefObject<ScrollBoxRenderable | null>
  attachScrollbox: (box: ScrollBoxRenderable | null) => void
  scrollToLatest: (options?: { immediate?: boolean }) => void
  scrollUp: () => void
  scrollDown: () => void
  adjustScrollTop: (delta: number, opts?: { follow?: boolean }) => void
  isAtBottomNow: () => boolean
  scrollIntentRef: React.RefObject<number>
  pauseFollowing: () => void
  appliedScrollboxProps: Record<string, unknown>
  isAtBottom: boolean
  hasOverflow: boolean

  // Terminal dimensions
  terminalWidth: number
  terminalHeight: number
  separatorWidth: number
  messageAvailableWidth: number
  isCompactHeight: boolean
  isNarrowWidth: boolean

  // Theme
  theme: ChatTheme
  markdownPalette: MarkdownPalette
}

export function useChatUI({
  isUserCollapsing,
  readingPaused,
  viewport,
}: UseChatUIOptions): UseChatUIReturn {
  const scrollRef = useRef<ScrollBoxRenderable | null>(null)
  const [mountedScrollbox, setMountedScrollbox] = useState<ScrollBoxRenderable | null>(null)
  const attachScrollbox = useCallback((box: ScrollBoxRenderable | null) => {
    scrollRef.current = box
    setMountedScrollbox(box)
  }, [])
  const [hasOverflow, setHasOverflow] = useState(false)
  const hasOverflowRef = useRef(false)

  // Terminal dimensions
  const dimensions = useTerminalDimensions()
  const terminalWidth = viewport?.width ?? dimensions.terminalWidth
  const terminalHeight = viewport?.height ?? dimensions.terminalHeight
  const separatorWidth = Math.max(1, terminalWidth - 2)
  const { height: heightLayout, width: widthLayout } = computeTerminalLayout(terminalWidth, terminalHeight)
  const isCompactHeight = heightLayout.is('xs')
  const isNarrowWidth = widthLayout.is('xs')
  const messageAvailableWidth = separatorWidth

  // Theme
  const theme = useTheme()
  const markdownPalette = useMemo(() => createMarkdownPalette(theme), [theme])

  // Scroll management
  const {
    scrollToLatest,
    scrollUp,
    scrollDown,
    adjustScrollTop,
    scrollboxProps,
    isAtBottom,
    scrollIntentRef,
    isFollowing,
    pauseFollowing,
  } = useChatScrollbox(scrollRef, mountedScrollbox, isUserCollapsing, readingPaused)

  // Following is an intent, even while native layout is growing the range.
  const isAtBottomNow = isFollowing

  // Check if content has overflowed and needs scrolling
  useEffect(() => {
    const scrollbox = scrollRef.current
    if (!scrollbox) return

    const checkOverflow = () => {
      const contentHeight = scrollbox.scrollHeight
      const viewportHeight = scrollbox.viewport.height
      const isOverflowing = contentHeight > viewportHeight

      if (hasOverflowRef.current !== isOverflowing) {
        hasOverflowRef.current = isOverflowing
        setHasOverflow(isOverflowing)
      }
    }

    checkOverflow()
    scrollbox.content.on('resize', checkOverflow)
    scrollbox.viewport.on('resize', checkOverflow)

    return () => {
      scrollbox.content.off('resize', checkOverflow)
      scrollbox.viewport.off('resize', checkOverflow)
    }
  }, [mountedScrollbox])

  // Inertial scroll acceleration
  const inertialScrollAcceleration = useMemo(
    () => createChatScrollAcceleration(),
    [],
  )

  const appliedScrollboxProps = useMemo(
    () =>
      inertialScrollAcceleration
        ? { ...scrollboxProps, scrollAcceleration: inertialScrollAcceleration }
        : scrollboxProps,
    [scrollboxProps, inertialScrollAcceleration],
  )

  return {
    // Scroll management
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

    // Terminal dimensions
    terminalWidth,
    terminalHeight,
    separatorWidth,
    messageAvailableWidth,
    isCompactHeight,
    isNarrowWidth,

    // Theme
    theme,
    markdownPalette,
  }
}
