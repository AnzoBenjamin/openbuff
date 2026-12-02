import { memo } from 'react'
import { useRenderer } from '@opentui/react'

import { logger } from '../../utils/logger'
import {
  hasMarkdown,
  type MarkdownPalette,
} from '../../utils/markdown-renderer'
import { createMarkdownSyntaxStyle } from '../../utils/opentui-syntax-style'
import { wrapTextPreservingNewlines } from '../../utils/text-layout'
import { getSharedTreeSitterClient } from '../../utils/tree-sitter-client'

interface ContentWithMarkdownProps {
  content: string
  isStreaming: boolean
  codeBlockWidth: number
  palette: MarkdownPalette
}

/** OpenTUI lays out prose immediately; only code highlighting needs its worker. */
function NativeMarkdown({
  content,
  isStreaming,
  palette,
}: Omit<ContentWithMarkdownProps, 'codeBlockWidth'>) {
  const { nativeScene } = useRenderer()
  try {
    // The shared factory caches equivalent palettes within the renderer.
    const syntaxStyle = createMarkdownSyntaxStyle(palette, nativeScene)
    const treeSitterClient = getSharedTreeSitterClient()
    // treeSitterClient is optional on MarkdownOptions, so a null client still
    // renders (code fences just lose tree-sitter highlighting). conceal=true
    // hides markdown markers while concealCode={false} keeps fenced code
    // visible, matching the removed legacy renderer's output style.
    return (
      <markdown
        width="100%"
        content={content}
        fg={palette?.codeTextFg}
        syntaxStyle={syntaxStyle}
        treeSitterClient={treeSitterClient ?? undefined}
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
    // D47 Stage 4: degrade contract kept — no <markdown> element and the raw
    // content stays visible — but the <text> element's native wrapMode:
    // 'word' handles wrapping instead of JS pre-wrap.
    return (
      <text fg={palette?.codeTextFg} style={{ wrapMode: 'word' }}>
        {content}
      </text>
    )
  }
}

export const ContentWithMarkdown = memo(
  ({
    content,
    isStreaming,
    codeBlockWidth,
    palette,
  }: ContentWithMarkdownProps) => {
    if (!hasMarkdown(content)) {
      return wrapTextPreservingNewlines(content, Math.max(10, codeBlockWidth))
    }

    return (
      <NativeMarkdown
        content={content}
        isStreaming={isStreaming}
        palette={palette}
      />
    )
  },
)
