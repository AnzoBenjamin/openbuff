import { stripAnsiSequences, TextAttributes } from '@opentui/core'
import { useKeyboard } from '@opentui/react'
import React from 'react'

import { useTheme } from '../hooks/use-theme'
import { Button } from './button'
import { formatStatusTokenCount } from '../utils/status-bar-chips'
import { sliceTextCells } from '../utils/text-boundaries'
import { measureWidth } from '../utils/text-layout'

import type { ChatTheme } from '../types/theme-system'

export interface ComposerContextProps {
  width: number
  compact: boolean
  model: string | null
  provider: string | null
  effort: string | null
  branch: string | null
  worktree: string | null
  remoteRepo: string | null
  onSetup?: () => void
  onDismissSetup?: () => void
  usage?: {
    cachePercent?: number
    inputTokens?: number
    outputTokens?: number
  } | null
}

type RailItem = {
  value: string
  label?: string
  emphasis?: 'model' | 'git'
}

const INSET = 1
const SEPARATOR = ' · '
const ELLIPSIS = '…'
const MODEL_UNSET = 'Model not set'

function cleanLabel(value: string | null): string {
  const label = stripAnsiSequences(value ?? '')
    .replace(/[\t-\r\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '')
    .trim()
  return measureWidth(label) > 0 ? label : ''
}

function clipValue(value: string, width: number): string {
  const prefix = sliceTextCells(
    value,
    0,
    width - measureWidth(ELLIPSIS),
  ).trimEnd()
  // At the smallest widths, prefer a whole glyph to an ellipsis on its own.
  return prefix ? `${prefix}${ELLIPSIS}` : sliceTextCells(value, 0, width)
}

function createRail(width: number) {
  const items: RailItem[] = []
  let remaining = width
  return {
    items,
    append(item: RailItem, allowTruncation = false): boolean {
      if (!item.value) return false
      const overhead =
        (items.length > 0 ? measureWidth(SEPARATOR) : 0) +
        (item.label ? measureWidth(item.label) + 1 : 0)
      const budget = remaining - overhead
      if (budget <= 0) return false

      const valueWidth = measureWidth(item.value)
      let value = item.value
      if (valueWidth > budget) {
        if (!allowTruncation) return false
        value = clipValue(value, budget)
        if (!value) return false
      }
      items.push({ ...item, value })
      remaining -=
        overhead + (value === item.value ? valueWidth : measureWidth(value))
      return true
    },
  }
}

function tokenCount(tokens: number | undefined, direction: 'in' | 'out') {
  return tokens !== undefined && Number.isSafeInteger(tokens) && tokens >= 0
    ? `${formatStatusTokenCount(tokens)} ${direction}`
    : ''
}

function ContextRail({
  items,
  theme,
}: {
  items: RailItem[]
  theme: ChatTheme
}) {
  return (
    <text
      width="100%"
      height={1}
      wrapMode="none"
      fg={theme.muted}
      style={{ flexShrink: 0, overflow: 'hidden' }}
    >
      {items.map(({ label, value, emphasis }, index) => (
        <React.Fragment key={index}>
          {index > 0 ? SEPARATOR : null}
          {label ? `${label} ` : null}
          <span
            fg={emphasis ? theme.foreground : theme.muted}
            attributes={emphasis === 'model' ? TextAttributes.BOLD : undefined}
          >
            {value}
          </span>
        </React.Fragment>
      ))}
    </text>
  )
}

export function ComposerContext({
  width,
  compact,
  model,
  provider,
  effort,
  branch,
  worktree,
  remoteRepo,
  usage,
  onSetup,
  onDismissSetup,
}: ComposerContextProps) {
  const theme = useTheme()
  useKeyboard((key) => {
    if (!onSetup || key.name !== 'f9' || key.ctrl || key.shift || key.meta || key.defaultPrevented) return
    key.preventDefault()
    onSetup()
  })
  const columns = Math.floor(width)
  const railWidth = columns - 2 * INSET
  if (!Number.isFinite(columns) || railWidth < 1) return null

  const route = createRail(railWidth)
  const git = createRail(railWidth)
  const modelName = cleanLabel(model)
  const unsetLabel =
    railWidth < measureWidth(MODEL_UNSET) ? 'No model' : MODEL_UNSET
  const modelItem: RailItem = {
    value: modelName || unsetLabel,
    emphasis: modelName ? 'model' : undefined,
  }
  // Optional context never takes space away from the configured model.
  if (!route.append(modelItem, true)) {
    route.append({ ...modelItem, value: ELLIPSIS })
  }
  route.append({
    value: cleanLabel(provider),
    label: modelName ? undefined : 'Provider',
  })
  route.append({ label: 'Effort', value: cleanLabel(effort) })

  const rate = usage?.cachePercent
  const cache =
    rate !== undefined && Number.isInteger(rate) && rate >= 0 && rate <= 100
      ? `${rate}%`
      : ''
  const branchItem: RailItem = {
    label: 'Branch',
    value: cleanLabel(branch),
    emphasis: 'git',
  }
  if (compact) {
    if (!route.append({ label: 'Cache', value: cache })) {
      route.append(branchItem, true)
    }
  } else {
    if (!route.append({ label: 'Session cache', value: cache })) {
      route.append({ label: 'Cache', value: cache })
    }
    const tokens = [
      tokenCount(usage?.inputTokens, 'in'),
      tokenCount(usage?.outputTokens, 'out'),
    ]
      .filter(Boolean)
      .join(' / ')
    route.append({ label: 'Session tokens', value: tokens })
    const gitItems: RailItem[] = [
      branchItem,
      { label: 'Worktree', value: cleanLabel(worktree), emphasis: 'git' },
      { label: 'Remote', value: cleanLabel(remoteRepo), emphasis: 'git' },
    ]
    for (const item of gitItems) {
      git.append(item, git.items.length === 0)
    }
  }

  const hasGit = git.items.length > 0
  return (
    <box
      width={columns}
      height={(hasGit ? 2 : 1) + (onSetup ? 1 : 0)}
      flexDirection="column"
      flexShrink={0}
      paddingLeft={INSET}
      paddingRight={INSET}
    >
      {onSetup && (
        <box flexDirection="row" gap={2} flexShrink={0}>
          <Button onClick={onSetup}><text fg={theme.primary} wrapMode="none">{railWidth >= 32 ? 'Set up a provider (F9)' : 'Setup (F9)'}</text></Button>
          {onDismissSetup && railWidth >= 22 && <Button onClick={onDismissSetup}><text fg={theme.muted}>Dismiss</text></Button>}
        </box>
      )}
      <ContextRail items={route.items} theme={theme} />
      {hasGit ? <ContextRail items={git.items} theme={theme} /> : null}
    </box>
  )
}
