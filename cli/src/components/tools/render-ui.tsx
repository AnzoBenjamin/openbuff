import { TextAttributes, parseColor } from '@opentui/core'
import { renderUIButtonWidgetSchema } from '@codebuff/common/tools/params/tool/render-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { defineToolComponent } from './types'
import { useTheme } from '../../hooks/use-theme'
import { safeOpen } from '../../utils/open-url'
import { copyTextToClipboard } from '../../utils/clipboard'
import { LIVE_RENDER_UI_COMMIT } from '../../types/chat'
import { Button } from '../button'
import type { ToolRenderConfig } from './types'
import type { RenderUIButtonWidget } from '@codebuff/common/tools/params/tool/render-ui'
import type { BoxRenderable } from '@opentui/core'
import type { ChatTheme } from '../../types/theme-system'

type Variant = NonNullable<RenderUIButtonWidget['variant']>
export interface RenderUILinkDependencies {
  open: (url: string) => Promise<boolean>
  copy: (text: string) => Promise<void>
}
const dependencies: RenderUILinkDependencies = {
  open: safeOpen,
  copy: (text) => copyTextToClipboard(text, { suppressGlobalMessage: true }),
}

/** Choose the higher-contrast opaque foreground for a controlled primary fill. */
export function primaryButtonForeground(background: string): string {
  let color
  try {
    color = parseColor(background)
  } catch {
    return '#111827'
  }
  const channels = [color.r, color.g, color.b]
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    )
  const luminance =
    channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
  return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)
    ? '#000000'
    : '#ffffff'
}
export function getRenderUIButtonColors(
  theme: ChatTheme,
  variant: Variant,
  hovered: boolean,
) {
  return variant === 'secondary'
    ? {
        backgroundColor: hovered ? theme.surfaceHover : theme.surface,
        foregroundColor: theme.foreground,
      }
    : {
        backgroundColor: theme.primary,
        foregroundColor: primaryButtonForeground(theme.primary),
      }
}

export function RenderUIButton({
  widget,
  services = dependencies,
  onCommitted,
}: {
  widget: RenderUIButtonWidget
  services?: RenderUILinkDependencies
  onCommitted?: () => void
}) {
  const theme = useTheme()
  const [hovered, setHovered] = useState(false)
  const [state, setState] = useState<
    'idle' | 'opening' | 'launched' | 'failed' | 'copied' | 'copy_failed'
  >('idle')
  const button = useRef<BoxRenderable>(null)
  useEffect(() => {
    // Only an attached native button in a committed tree can confirm delivery.
    if (button.current) onCommitted?.()
  }, [onCommitted])
  const pending = useRef(false)
  const generation = useRef(0)
  const launchedAt = useRef(-Infinity)
  const colors = getRenderUIButtonColors(
    theme,
    widget.variant ?? 'primary',
    hovered,
  )
  useEffect(() => {
    generation.current++
    pending.current = false
    launchedAt.current = -Infinity
    setState('idle')
    return () => {
      generation.current++
    }
  }, [widget.link])
  const open = useCallback(async () => {
    if (pending.current || performance.now() - launchedAt.current < 300) return
    pending.current = true
    const attempt = generation.current
    setState('opening')
    try {
      const launched = await services.open(widget.link)
      if (attempt !== generation.current) return
      if (launched) launchedAt.current = performance.now()
      setState(launched ? 'launched' : 'failed')
    } catch {
      if (attempt === generation.current) setState('failed')
    } finally {
      if (attempt === generation.current) pending.current = false
    }
  }, [services, widget.link])
  const copy = useCallback(async () => {
    if (pending.current) return
    pending.current = true
    const attempt = generation.current
    try {
      await services.copy(widget.link)
      if (attempt === generation.current) setState('copied')
    } catch {
      if (attempt === generation.current) setState('copy_failed')
    } finally {
      if (attempt === generation.current) pending.current = false
    }
  }, [services, widget.link])
  const feedback =
    state === 'opening'
      ? 'Opening browser…'
      : state === 'launched'
        ? 'Browser launch requested'
        : state === 'failed'
          ? 'Browser launch unavailable · copy the address to open it manually'
          : state === 'copied'
            ? 'Address copied'
            : state === 'copy_failed'
              ? 'Copy failed · the address remains available for manual selection'
              : ''
  return (
    <box style={{ flexDirection: 'column', width: '100%' }}>
      <Button
        ref={button}
        onClick={open}
        onMouseOver={() => setHovered(true)}
        onMouseOut={() => setHovered(false)}
        style={{
          backgroundColor: colors.backgroundColor,
          paddingLeft: 1,
          paddingRight: 1,
          alignSelf: 'flex-start',
        }}
      >
        <text style={{ wrapMode: 'word' }}>
          <span
            fg={colors.foregroundColor}
            attributes={hovered ? TextAttributes.BOLD : undefined}
          >
            {widget.text}
          </span>
        </text>
      </Button>
      {feedback ? (
        <text
          fg={
            state === 'failed' || state === 'copy_failed'
              ? theme.warning
              : theme.muted
          }
          style={{ wrapMode: 'word' }}
        >
          {feedback}
        </text>
      ) : null}
      {state === 'failed' || state === 'copy_failed' || state === 'copied' ? (
        <box style={{ flexDirection: 'column' }}>
          <text fg={theme.foreground} style={{ wrapMode: 'word' }}>
            {widget.link.length > 220
              ? `${widget.link.slice(0, 220)}… · Inspect submitted input for the full address`
              : widget.link}
          </text>
          <Button onClick={copy}>
            <text fg={theme.link}>Copy address</text>
          </Button>
        </box>
      ) : null}
    </box>
  )
}
export const RenderUIComponent = defineToolComponent({
  toolName: 'render_ui',
  render(block): ToolRenderConfig {
    // Persisted and remote events are untrusted too. Only display safe buttons.
    const parsed = renderUIButtonWidgetSchema.safeParse(block.input?.widget)
    if (!parsed.success) return { content: null }
    const widget = parsed.data
    return {
      content: <RenderUIButton widget={widget} onCommitted={block[LIVE_RENDER_UI_COMMIT]} />,
      collapsedPreview: `${widget.text} -> ${widget.link}`,
    }
  },
})
