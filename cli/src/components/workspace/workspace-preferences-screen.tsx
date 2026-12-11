import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useKeyboard } from '@opentui/react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import {
  getThemeEnvironmentOverride,
  refreshThemeFromPreferences,
  useTheme,
} from '../../hooks/use-theme'
import {
  getEffectiveAutoCopySelection,
  readUiPreferences,
  saveReviewedUiPreferences,
  settingsErrorMessage,
  UI_PREFERENCE_DEFAULTS,
} from '../../utils/settings'
import { createTextPasteHandler } from '../../utils/strings'
import { effectiveWorkspaceNavigationKeys, workspaceNavigationConflict } from '../../utils/workspace-keybindings'
import { loadWorkspaceKeymap } from '../../utils/workspace-keymap-settings'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { sliceTextCells } from '../../utils/text-boundaries'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'
import {
  cyclePreference,
  findWorkspaceShortcuts,
  PREFERENCE_ROWS,
  preferenceChanges,
  preferenceLabel,
  SHORTCUT_CATEGORIES,
} from './workspace-preferences-model'

import type { KeyEvent } from '@opentui/core'
import type { InputValue } from '../../types/store'
import type { UiPreferences } from '../../utils/settings'

export interface WorkspacePreferencesScreenProps {
  suspended?: boolean
  isInputActive?(): boolean
  onClose(): void
  onOpenKeymap?(): void
}

/** Profile-local preferences and read-only shortcut discovery. No command dispatch. */
export function WorkspacePreferencesScreen({
  suspended = false,
  isInputActive,
  onClose,
  onOpenKeymap,
}: WorkspacePreferencesScreenProps) {
  const theme = useTheme()
  const { terminalHeight: height, terminalWidth: width } =
    useTerminalDimensions()
  const [snapshot, setSnapshot] = useState(readUiPreferences)
  const [draft, setDraft] = useState<UiPreferences>(() => ({
    ...UI_PREFERENCE_DEFAULTS,
    ...snapshot.values,
  }))
  const [review, renderReview] = useState<Partial<UiPreferences>>()
  const armed = useRef<typeof review>(undefined)
  const setReview = (changes: typeof review) => { armed.current = changes; renderReview(changes) }
  useLayoutEffect(() => {
    const cancel = () => { if (armed.current) setReview(undefined) }
    if (suspended) cancel()
    const stops = [
      useChatStore.subscribe(state => { if (state.askUserState || state.sessionRestore) cancel() }),
      usePermissionsStore.subscribe(state => { if (state.isOpen) cancel() }),
    ]
    return () => stops.forEach(stop => stop())
  }, [suspended])
  const [notice, setNotice] = useState('')
  const [tab, setTab] = useState<'preferences' | 'shortcuts'>('preferences')
  const [selected, setSelected] = useState(0)
  const [category, setCategory] = useState(0)
  const [scroll, setScroll] = useState(0)
  const [query, setQuery] = useState<InputValue>({
    text: '',
    cursorPosition: 0,
    lastEditDueToNav: false,
  })
  const active = () => !suspended && (isInputActive?.() ?? true)
  const canSearch = () => active() && tab === 'shortcuts'
  const fit = (value: string) =>
    sliceTextCells(value, 0, Math.max(1, width - 2))
  const saved = { ...UI_PREFERENCE_DEFAULTS, ...snapshot.values }
  const effective: UiPreferences = {
    ...saved,
    ...effectiveWorkspaceNavigationKeys(saved),
    theme: theme.name,
    autoCopySelection:
      getEffectiveAutoCopySelection() ?? saved.autoCopySelection,
  }
  const navigation = useMemo(loadWorkspaceKeymap, [snapshot, suspended])
  const pending = preferenceChanges(snapshot.values, draft)
  const dirty = Object.keys(pending).length > 0
  const conflict = workspaceNavigationConflict(draft)
  const override = getThemeEnvironmentOverride()
  const overrideLabel = override
    ? `Theme override: ${override.variable}=${override.value}`
    : ''
  const shortcuts = findWorkspaceShortcuts(
    query.text,
    SHORTCUT_CATEGORIES[category],
  )
  const lines = shortcuts.flatMap((entry, i) => {
    const binding = [entry.keys, entry.command].filter(Boolean).join(' ')
    const text = `${binding}  ${entry.label}${entry.context ? ` (${entry.context})` : ''}`
    return [
      ...(entry.category === shortcuts[i - 1]?.category
        ? []
        : [{ text: entry.category, heading: true }]),
      { text, heading: false },
    ]
  })
  const page = Math.max(1, height - 7)
  const maxScroll = Math.max(0, lines.length - page)
  const offset = Math.min(scroll, maxScroll)
  const chooseTab = (next: typeof tab) => {
    if (active() && !review) setTab(next)
  }
  const cycleCategory = () => {
    if (!canSearch()) return
    setCategory((index) => (index + 1) % SHORTCUT_CATEGORIES.length)
    setScroll(0)
  }
  const editQuery = (input: InputValue) => {
    if (!canSearch()) return
    const clean = (text: string) =>
      text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').slice(0, 120)
    setQuery({
      ...input,
      text: clean(input.text),
      cursorPosition: clean(input.text.slice(0, input.cursorPosition)).length,
    })
    setScroll(0)
  }
  const reload = () => {
    if (!active()) return
    const next = readUiPreferences()
    setSnapshot(next)
    setDraft({ ...UI_PREFERENCE_DEFAULTS, ...next.values })
    setNotice(next.issue ?? 'Profile reloaded; unsaved changes cleared.')
    setReview(undefined)
  }
  const adjust = (index: number, step: number) => {
    if (!active() || review || snapshot.issue) return
    const row = PREFERENCE_ROWS[index]
    if (!row) return
    setSelected(index)
    setDraft((value) => cyclePreference(value, row, step))
    setNotice('')
  }
  const beginReview = () => {
    if (active() && !snapshot.issue && dirty) {
      if (conflict) { setNotice(conflict); return }
      setReview(pending)
      setNotice('')
    }
  }
  const save = () => {
    if (!active() || !review || armed.current !== review) return
    armed.current = undefined
    try {
      const next = saveReviewedUiPreferences(snapshot, review)
      if (review.theme !== undefined) refreshThemeFromPreferences()
      setSnapshot(next)
      setDraft({ ...UI_PREFERENCE_DEFAULTS, ...next.values })
      setNotice(
        review.landingView === undefined
          ? 'Preferences saved.'
          : 'Saved. Startup applies on the next idle local launch.',
      )
    } catch (error) {
      setNotice(
        settingsErrorMessage(
          error,
          'Settings could not be saved. Reload and review again.',
        ),
      )
    }
    setReview(undefined)
  }

  const handleKey = (event: KeyEvent) => {
    if (!active() || event.defaultPrevented || event.meta || event.option)
      return false
    const key = event.name
    if (event.ctrl) {
      if (tab !== 'shortcuts' || key !== 'g') return false
      cycleCategory()
    } else if (review) {
      if (key === 'escape') setReview(undefined)
      else if (key === 'y') save()
      else return false
    } else if (tab === 'preferences' && key === 'k' && onOpenKeymap) onOpenKeymap()
    else if (key === 'escape') onClose()
    else if (key === 'tab')
      chooseTab(tab === 'preferences' ? 'shortcuts' : 'preferences')
    else if (tab === 'shortcuts') {
      if (
        key === 'up' ||
        key === 'down' ||
        key === 'pageup' ||
        key === 'pagedown'
      ) {
        const direction = key.endsWith('up') ? -1 : 1
        const step = key.startsWith('page') ? page : 1
        setScroll((previous) =>
          Math.max(
            0,
            Math.min(
              maxScroll,
              Math.min(previous, maxScroll) + direction * step,
            ),
          ),
        )
      } else if (key !== 'return' && key !== 'enter') return false
    } else if (key === 'up' || key === 'down') {
      setSelected(
        (index) =>
          (index + PREFERENCE_ROWS.length + 1 + (key === 'up' ? -1 : 1)) %
          (PREFERENCE_ROWS.length + 1),
      )
    } else if (key === 'return' || key === 'enter' || key === 'space') {
      if (selected === PREFERENCE_ROWS.length) beginReview()
      else adjust(selected, 1)
    } else if (key === 'left' || key === 'right')
      adjust(selected, key === 'left' ? -1 : 1)
    else if (key === 'r') reload()
    else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  useKeyboard(handleKey)

  return (
    <box
      width="100%"
      height="100%"
      minHeight={0}
      paddingLeft={1}
      paddingRight={1}
      flexDirection="column"
      backgroundColor={theme.surface}
      overflow="hidden"
    >
      <text wrapMode="none" fg={theme.primary}>
        UI Preferences
      </text>
      <box height={1} flexShrink={0} flexDirection="row" gap={2}>
        <Button
          focusable={false}
          isInputActive={active}
          onClick={() => chooseTab('preferences')}
        >
          <text fg={tab === 'preferences' ? theme.primary : theme.link}>
            Preferences{dirty ? ' *' : ''}
          </text>
        </Button>
        <Button
          focusable={false}
          isInputActive={active}
          onClick={() => chooseTab('shortcuts')}
        >
          <text fg={tab === 'shortcuts' ? theme.primary : theme.link}>
            Shortcuts
          </text>
        </Button>
        {onOpenKeymap && <Button focusable={false} isInputActive={() => active() && !armed.current} onClick={onOpenKeymap}>
          <text fg={theme.link} wrapMode="none">K Navigation keymap</text>
        </Button>}
      </box>
      {review ? (
        <>
          <text wrapMode="none" fg={theme.primary}>
            Review changes to settings.json
          </text>
          {PREFERENCE_ROWS.map(
            ({ key, label }) =>
              review[key] !== undefined && (
                <text key={key} fg={theme.foreground} wrapMode="none">
                  {fit(
                    `${label}: ${preferenceLabel(saved[key])} → ${preferenceLabel(review[key])}`,
                  )}
                </text>
              ),
          )}
          {review.theme !== undefined && override && (
            <text fg={theme.warning} wrapMode="none">
              {fit(overrideLabel)}
            </text>
          )}
          {review.landingView !== undefined && (
            <text fg={theme.muted} wrapMode="none">
              {fit('Startup applies on the next idle local launch.')}
            </text>
          )}
          <box height={1} flexShrink={0} flexDirection="row" gap={2}>
            <Button focusable={false} isInputActive={active} onClick={save}>
              <text fg={theme.primary}>Y Save changes</text>
            </Button>
            <Button
              focusable={false}
              isInputActive={active}
              onClick={() => setReview(undefined)}
            >
              <text fg={theme.link}>Esc Edit</text>
            </Button>
          </box>
        </>
      ) : tab === 'shortcuts' ? (
        <>
          <text fg={theme.muted} wrapMode="none">
            {fit('Tab Preferences · ↑↓ Browse · Esc Back')}
          </text>
          <MultilineInput
            value={query.text}
            cursorPosition={query.cursorPosition}
            onChange={editQuery}
            onSubmit={() => {}}
            onPaste={createTextPasteHandler(
              query.text,
              query.cursorPosition,
              editQuery,
            )}
            onKeyIntercept={handleKey}
            placeholder="Search keys, actions, or commands…"
            minHeight={1}
            maxHeight={1}
            focused={canSearch()}
            pasteEnabled={canSearch()}
            isInputActive={canSearch}
          />
          <Button
            focusable={false}
            isInputActive={canSearch}
            onClick={cycleCategory}
          >
            <text fg={theme.link} wrapMode="none">
              {fit(
                `Ctrl+G Category: ${SHORTCUT_CATEGORIES[category]} · ${shortcuts.length} ${shortcuts.length === 1 ? 'match' : 'matches'}`,
              )}
            </text>
          </Button>
          {!lines.length && <text fg={theme.muted}>No shortcuts match.</text>}
          {lines.slice(offset, offset + page).map(({ text, heading }, i) => (
            <text
              key={offset + i}
              wrapMode="none"
              fg={heading ? theme.primary : theme.foreground}
            >
              {fit(heading ? text : `  ${text}`)}
            </text>
          ))}
          {maxScroll > 0 && (
            <text fg={theme.muted} wrapMode="none">
              {offset + 1}–{Math.min(lines.length, offset + page)} of{' '}
              {lines.length} lines
            </text>
          )}
        </>
      ) : (
        <>
          <text fg={theme.muted} wrapMode="none">
            {fit('Tab Shortcuts · ↑↓ Select · Enter Change · Esc Back')}
          </text>
          {PREFERENCE_ROWS.map(({ key, label }, i) => (
            <box key={key} flexDirection="column" flexShrink={0}>
              <Button
                focusable={false}
                isInputActive={() => active() && !snapshot.issue}
                onClick={() => adjust(i, 1)}
              >
                <text
                  fg={i === selected ? theme.primary : theme.foreground}
                  wrapMode="none"
                >
                  {fit(
                    `${i === selected ? '›' : ' '} ${label}: ${preferenceLabel(draft[key])}${pending[key] === undefined ? (snapshot.values[key] === undefined ? ' (default)' : ' (profile)') : ' (pending)'}`,
                  )}
                </text>
              </Button>
              <text fg={theme.muted} wrapMode="none">
                {fit(
                  `  Effective: ${key === 'workboardShortcut' || key === 'problemsShortcut' ? (navigation[key === 'workboardShortcut' ? 'workboard' : 'problems'] === 'off' ? 'Off' : navigation[key === 'workboardShortcut' ? 'workboard' : 'problems'].toUpperCase()) + ' · Legacy fallback' : preferenceLabel(effective[key])} · Default: ${preferenceLabel(UI_PREFERENCE_DEFAULTS[key])}`,
                )}
              </text>
            </box>
          ))}
          {!!overrideLabel && (
            <text fg={theme.warning} wrapMode="none">
              {fit(overrideLabel)}
            </text>
          )}
          <box height={1} flexShrink={0} flexDirection="row" gap={2}>
            <Button
              focusable={false}
              isInputActive={() => active() && dirty}
              onClick={beginReview}
            >
              <text fg={dirty ? theme.primary : theme.muted} wrapMode="none">
                {selected === PREFERENCE_ROWS.length ? '› ' : '  '}Review
                changes
              </text>
            </Button>
            <Button focusable={false} isInputActive={active} onClick={reload}>
              <text fg={theme.link} wrapMode="none">
                R Reload
              </text>
            </Button>
            <Button focusable={false} isInputActive={active} onClick={onClose}>
              <text fg={theme.link} wrapMode="none">
                Esc Back
              </text>
            </Button>
          </box>
          {(notice || snapshot.issue || conflict) && (
            <text fg={theme.warning} wrapMode="none">
              {fit(notice || snapshot.issue || conflict || '')}
            </text>
          )}
        </>
      )}
    </box>
  )
}
