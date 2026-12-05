import React, { memo, useMemo, useState } from 'react'
import { TextAttributes } from '@opentui/core'

import { useTheme } from '../../hooks/use-theme'
import { wrapTextPreservingNewlines } from '../../utils/text-layout'
import { createMarkdownPalette } from '../../utils/theme-system'
import { hasMarkdown } from '../../utils/markdown-renderer'
import { Button } from '../button'
import { ContentWithMarkdown } from './content-with-markdown'

const PREVIEW_LINES = 12
const MAX_INLINE_CHARACTERS = 32_000

/** Keep final prose visible while the tool/thinking activity stays folded. */
export const AgentInlineResult = memo(({ text, width, onInspect }: {
  text: string
  width: number
  onInspect?: () => void
}) => {
  const theme = useTheme()
  const palette = useMemo(() => createMarkdownPalette(theme), [theme])
  const [expanded, setExpanded] = useState(false)
  const display = useMemo(() => {
    const bounded = text.slice(0, MAX_INLINE_CHARACTERS)
    const wrapped = wrapTextPreservingNewlines(bounded, Math.max(10, width))
    const lines = wrapped.split('\n')
    return {
      preview: lines.slice(0, PREVIEW_LINES).join('\n'),
      full: bounded,
      expandable: lines.length > PREVIEW_LINES,
      limited: bounded.length < text.length,
    }
  }, [text, width])
  const content = expanded ? display.full : display.preview
  return (
    <box flexDirection="column" minWidth={0} width="100%" paddingLeft={1} paddingRight={1}>
      <text fg={theme.muted} attributes={TextAttributes.BOLD}>Result</text>
      {hasMarkdown(content) ? (
        <ContentWithMarkdown content={content} isStreaming={false} codeBlockWidth={width} palette={palette} />
      ) : (
        <text fg={theme.foreground} wrapMode="word">{content}</text>
      )}
      {display.expandable && (
        <Button onClick={() => setExpanded((value) => !value)}>
          <text fg={theme.secondary}>{expanded ? 'Show less' : 'Show more result'}</text>
        </Button>
      )}
      {display.limited && expanded && onInspect && (
        <Button onClick={onInspect}>
          <text fg={theme.secondary}>Inspect full retained result</text>
        </Button>
      )}
    </box>
  )
})
