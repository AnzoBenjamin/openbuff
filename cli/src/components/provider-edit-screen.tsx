import { useKeyboard } from '@opentui/react'
import React, { useEffect, useMemo, useRef, useState } from 'react'

import { useTerminalLayout } from '../hooks/use-terminal-layout'
import { useTheme } from '../hooks/use-theme'
import {
  buildProviderSetupEdit,
  type ProviderSetupDraft,
} from '../utils/openbuff-provider'
import {
  describeProviderEditOutcome,
  providerEditDependencies,
  type ProviderEditDependencies,
  type ProviderEditIntent,
  type ProviderEditOutcome,
  type ProviderEditReview,
} from '../utils/provider-setup'
import { Button } from './button'
import { SelectableList } from './selectable-list'

import type { ProviderConfigEditScope } from '@openbuff/sdk'

const SCOPE_LABEL: Record<ProviderConfigEditScope, string> = {
  global: 'Global (recommended)',
  project: 'This project',
  explicit: 'Explicit active config (pinned)',
}

export function ProviderSetupModelScreen({
  draft,
  currentModel,
  onBack,
  onSelect,
}: {
  draft: ProviderSetupDraft
  currentModel?: string
  onBack: () => void
  onSelect: (intent: ProviderEditIntent) => void
}) {
  const theme = useTheme()
  const { terminalHeight } = useTerminalLayout()
  const [focus, setFocus] = useState(0)
  const models = draft.recommendedModel
    ? [
        draft.recommendedModel,
        ...draft.models.filter((id) => id !== draft.recommendedModel),
      ]
    : draft.models
  const items = [
    {
      id: 'keep',
      label: currentModel
        ? 'Keep existing default'
        : 'Add provider without routing',
      secondary: currentModel,
    },
    ...models.map((id) => ({
      id,
      label: `Set default → ${id}`,
      secondary:
        id === draft.recommendedModel ? 'Preset suggestion' : undefined,
    })),
  ]
  const choose = (index: number) =>
    onSelect(
      buildProviderSetupEdit(
        draft,
        index === 0 ? undefined : models[index - 1],
      ),
    )
  useKeyboard((key) => {
    if (key.name === 'escape') onBack()
    else if (key.name === 'up' || key.name === 'down')
      setFocus((old) =>
        Math.max(
          0,
          Math.min(items.length - 1, old + (key.name === 'up' ? -1 : 1)),
        ),
      )
    else if (key.name === 'return' || key.name === 'enter') choose(focus)
    else return
    key.preventDefault()
  })
  const size = Math.max(
    1,
    terminalHeight - 7 - Math.min(2, draft.credentialHints.length),
  )
  const start = Math.max(
    0,
    Math.min(focus - Math.floor(size / 2), items.length - size),
  )
  return (
    <box flexDirection="column" paddingLeft={1} paddingRight={1}>
      <text fg={theme.foreground}>{draft.title} · Choose a model</text>
      <text fg={theme.muted}>
        Credential availability (local only; no requests sent)
      </text>
      <text wrapMode="word" fg={theme.muted}>
        {draft.credentialHints.join(' · ')}
      </text>
      <SelectableList
        items={items.slice(start, start + size)}
        focusedIndex={focus - start}
        onFocusChange={(index) => setFocus(start + index)}
        onSelect={(_item, index) => choose(start + index)}
      />
      <text fg={theme.muted}>
        ↑↓ Choose · Enter Review destination · Esc Back
      </text>
      <Button onClick={onBack}>
        <text fg={theme.primary}>Back</text>
      </Button>
    </box>
  )
}

export function ProviderEditScreen({
  intent,
  preferredScope,
  onBack,
  onApplied,
  dependencies = providerEditDependencies,
}: {
  intent: ProviderEditIntent
  preferredScope?: ProviderConfigEditScope
  onBack: () => void
  onApplied: (outcome: ProviderEditOutcome) => void
  dependencies?: ProviderEditDependencies
}) {
  const theme = useTheme()
  const { terminalHeight } = useTerminalLayout()
  const destination = useMemo(() => {
    try {
      return { targets: dependencies.targets(), error: null }
    } catch {
      return {
        targets: [],
        error: 'Could not inspect provider configuration destinations.',
      }
    }
  }, [dependencies])
  const [focus, setFocus] = useState(() =>
    Math.max(
      0,
      destination.targets.findIndex(({ scope }) => scope === preferredScope),
    ),
  )
  const [review, setReview] = useState<ProviderEditReview | null>(null)
  const [error, setError] = useState<string | null>(destination.error)
  const [detailOffset, setDetailOffset] = useState(0)
  const [busy, setBusy] = useState<'preview' | 'apply' | null>(null)
  const operation = useRef<{ type: 'preview' | 'apply' } | null>(null)
  useEffect(
    () => () => {
      operation.current = null
    },
    [],
  )
  const selectTarget = async (index: number) => {
    const target = destination.targets[index]
    if (
      operation.current ||
      !target ||
      (preferredScope && target.scope !== preferredScope)
    )
      return
    const token = { type: 'preview' as const }
    operation.current = token
    setBusy('preview')
    setError(null)
    try {
      const proposed = await dependencies.preview(intent, target)
      if (operation.current !== token) return
      setReview(proposed)
      setDetailOffset(0)
    } catch (cause) {
      if (operation.current === token)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Could not preview the configuration edit.',
        )
    } finally {
      if (operation.current === token) {
        operation.current = null
        setBusy(null)
      }
    }
  }
  const apply = async () => {
    if (!review || operation.current) return
    const token = { type: 'apply' as const }
    operation.current = token
    setBusy('apply')
    setError(null)
    try {
      const outcome = await dependencies.apply(review)
      if (operation.current === token) onApplied(outcome)
    } catch (cause) {
      if (operation.current === token)
        setError(
          cause instanceof Error
            ? cause.message
            : 'Could not apply the configuration edit.',
        )
    } finally {
      if (operation.current === token) {
        operation.current = null
        setBusy(null)
      }
    }
  }
  const rows = review
    ? [
        ...review.patch.map(
          ({ op, path }) =>
            `${op === 'set' ? 'Set' : 'Unset'} ${path.join(' → ')}`,
        ),
        ...review.warnings,
      ]
    : []
  const visible = Math.max(1, terminalHeight - 9)
  const move = (delta: number) => {
    if (review)
      setDetailOffset((old) =>
        Math.max(0, Math.min(Math.max(0, rows.length - visible), old + delta)),
      )
    else if (!preferredScope)
      setFocus((old) =>
        Math.max(0, Math.min(destination.targets.length - 1, old + delta)),
      )
  }
  const back = () => {
    if (operation.current?.type === 'apply') return
    if (operation.current?.type === 'preview') {
      operation.current = null
      setBusy(null)
      return
    }
    if (review) {
      setReview(null)
      setError(null)
    } else onBack()
  }
  useKeyboard((key) => {
    if (key.name === 'escape') back()
    else if (key.name === 'up') move(-1)
    else if (key.name === 'down') move(1)
    else if (key.name === 'return' || key.name === 'enter') {
      if (review) void apply()
      else void selectTarget(focus)
    } else return
    key.preventDefault()
  })
  const visibleTargets = preferredScope
    ? destination.targets.filter(({ scope }) => scope === preferredScope)
    : destination.targets
  const unavailable = preferredScope && !visibleTargets.length
  return (
    <box flexDirection="column" paddingLeft={1} paddingRight={1}>
      <text fg={theme.foreground}>
        {review ? 'Review provider change' : 'Choose configuration destination'}
      </text>
      <text fg={theme.foreground} wrapMode="word">
        {intent.title}
      </text>
      {review ? (
        <>
          <text fg={theme.primary} wrapMode="word">
            {SCOPE_LABEL[review.target.scope]}: {review.target.path}
          </text>
          <text fg={theme.muted}>
            {review.changed
              ? 'Only the listed settings will be edited.'
              : 'Unchanged; no file write is needed.'}
          </text>
          {rows
            .slice(detailOffset, detailOffset + visible)
            .map((line, index) => (
              <text key={index} fg={theme.muted} wrapMode="word">
                {line}
              </text>
            ))}
          <text fg={theme.muted}>
            {rows.length > visible ? '↑↓ Details · ' : ''}Enter{' '}
            {review.changed ? 'Apply reviewed edit' : 'Done'} · Esc Back
          </text>
        </>
      ) : unavailable ? (
        <text fg={theme.error}>
          Requested {preferredScope} destination is not active. Check
          OPENBUFF_PROVIDER_CONFIG or omit --scope to choose another
          destination.
        </text>
      ) : (
        <>
          <SelectableList
            items={visibleTargets.map(({ scope, path }) => ({
              id: scope,
              label: SCOPE_LABEL[scope],
              secondary: path,
            }))}
            focusedIndex={preferredScope ? 0 : focus}
            onFocusChange={(index) => {
              if (!preferredScope) setFocus(index)
            }}
            onSelect={(item) =>
              void selectTarget(
                destination.targets.findIndex(({ scope }) => item.id === scope),
              )
            }
          />
          <text fg={theme.muted}>Enter Preview · Esc Cancel</text>
        </>
      )}
      {busy && (
        <text fg={theme.muted}>
          {busy === 'preview' ? 'Previewing…' : 'Applying…'}
        </text>
      )}
      {error ? (
        <text fg={theme.error} wrapMode="word">
          {error}
        </text>
      ) : null}
      <box flexDirection="row" gap={2}>
        {review ? (
          <Button onClick={apply}>
            <text fg={theme.primary}>{review.changed ? 'Apply' : 'Done'}</text>
          </Button>
        ) : null}
        <Button onClick={back}>
          <text fg={theme.primary}>{review ? 'Back' : 'Cancel'}</text>
        </Button>
      </box>
    </box>
  )
}

export { describeProviderEditOutcome }
