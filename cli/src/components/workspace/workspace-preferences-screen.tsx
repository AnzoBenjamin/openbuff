import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync, useKeyboard } from '@opentui/react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import {
  detectSystemTheme,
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
import { getAttachTarget } from '../../utils/codebuff-client'
import { buildTheme, themeConfig } from '../../utils/theme-config'
import { chatThemes, cloneChatTheme } from '../../utils/theme-system'
import { resolveWorkspaceKeymap, workspaceKeyLabel } from '../../utils/workspace-command-keymap'
import { readWorkspaceKeymapSettings } from '../../utils/workspace-keymap-settings'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { sliceTextCells } from '../../utils/text-boundaries'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'
import {
  cyclePreference,
  findPreferences,
  findWorkspaceShortcuts,
  PREFERENCE_ROWS,
  preferenceChanges,
  preferenceLabel,
  SHORTCUT_CATEGORIES,
} from './workspace-preferences-model'

import type { KeyEvent } from '@opentui/core'
import type { InputValue } from '../../types/store'
import type { UiPreferencePatch, UiPreferences, UiPreferenceScope } from '../../utils/settings'

export interface WorkspacePreferencesScreenProps {
  suspended?: boolean
  isInputActive?(): boolean
  onClose(): void
  onOpenKeymap?(): void
}

const emptyQuery: InputValue = { text: '', cursorPosition: 0, lastEditDueToNav: false }

/** Draft display changes stay local to this surface until review. */
export function WorkspacePreferencesScreen({
  suspended = false,
  isInputActive,
  onClose,
  onOpenKeymap,
}: WorkspacePreferencesScreenProps) {
  const currentTheme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const valueLabel = (value: UiPreferencePatch[keyof UiPreferences]) => t(preferenceLabel(value))
  const { terminalHeight: height, terminalWidth: width } = useTerminalDimensions()
  const [snapshot, setSnapshot] = useState(readUiPreferences)
  const [scope, setScope] = useState<UiPreferenceScope>('profile')
  const [draft, setDraft] = useState(snapshot.values)
  const [filter, setFilter] = useState(emptyQuery)
  const [searching, setSearching] = useState(false)
  const [review, renderReview] = useState<UiPreferencePatch>()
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
  const [query, setQuery] = useState(emptyQuery)
  const active = () => {
    const state = useChatStore.getState()
    return !suspended && !state.askUserState && !state.sessionRestore && !usePermissionsStore.getState().isOpen && (isInputActive?.() ?? true)
  }
  const canSearch = () => active() && tab === 'shortcuts'
  const editing = () => active() && tab === 'preferences' && !searching && !armed.current
  const fit = (value: string) => sliceTextCells(value, 0, Math.max(1, width - 2))
  const rows = findPreferences(filter.text, scope, t)
  const session = scope === 'session'
  const inherited: Partial<UiPreferences> = session ? snapshot.values : {}
  const saved = session ? snapshot.session : snapshot.values
  const pending = preferenceChanges(saved, draft)
  const dirty = Object.keys(pending).length > 0
  const profile = session ? snapshot.values : draft
  const temporary = session ? draft : snapshot.session
  const preview = { ...UI_PREFERENCE_DEFAULTS, ...profile, ...temporary }
  const navigation = useMemo(readWorkspaceKeymapSettings, [snapshot, suspended])
  const proposed = resolveWorkspaceKeymap(snapshot.basis?.values.workspaceKeymap, profile)
  const conflict = session ? undefined : proposed.issues[0]
  const override = getThemeEnvironmentOverride()
  const previewName = useMemo(() => pending.theme === undefined ? currentTheme.name : detectSystemTheme(preview.theme),
    [pending.theme, preview.theme, currentTheme.name, override?.value])
  const theme = useMemo(() => previewName === currentTheme.name ? currentTheme :
    buildTheme(cloneChatTheme(chatThemes[previewName]), previewName, themeConfig.customColors, themeConfig.plugins),
  [previewName, currentTheme])
  const origin = (key: keyof UiPreferences) => temporary[key] !== undefined ? 'session' : profile[key] !== undefined ? 'profile' : 'default'
  const effective = (key: keyof UiPreferences) => {
    let source: string = origin(key)
    let label = valueLabel(preview[key])
    if (key === 'theme') {
      label = valueLabel(previewName)
      if (override) source = 'environment'
      else if (preview.theme === 'system') source = 'system'
      else if (preview.theme !== previewName) source = 'session'
    } else if (key === 'autoCopySelection' && pending[key] === undefined) {
      const live = getEffectiveAutoCopySelection()
      if (live !== undefined && live !== preview[key]) { source = 'session'; label = valueLabel(live) }
    } else if (key === 'workboardShortcut' || key === 'problemsShortcut') {
      const id = key === 'workboardShortcut' ? 'workboard' : 'problems'
      const binding = dirty ? proposed.bindings[id] : navigation.bindings[id]
      label = binding === 'off' ? t('Off') : workspaceKeyLabel(binding)
      if (navigation.overrides[id] !== undefined && !proposed.issues.length) source = 'keymap'
      if (proposed.issues.length) source = 'fallback'
    }
    return `${t(pending[key] === undefined ? 'Effective' : 'Preview')}: ${label}${separator}${t('Default')}: ${valueLabel(UI_PREFERENCE_DEFAULTS[key])}${separator}${t(source)}`
  }
  const overrideLabel = override
    ? `${t('Theme override')}: ${override.variable}=${override.value}`
    : ''
  const shortcuts = findWorkspaceShortcuts(
    query.text,
    SHORTCUT_CATEGORIES[category],
    t,
    navigation.bindings,
  )
  const lines = shortcuts.flatMap((entry, i) => {
    const binding = [entry.keys === 'Off' ? t('Off') : entry.keys, entry.command].filter(Boolean).join(' ')
    const palette = entry.palette ? `${separator}Ctrl+P ${entry.palette}` : ''
    const text = `${binding}  ${t(entry.label)}${entry.context ? ` (${t(entry.context)})` : ''}${palette}`
    return [
      ...(entry.category === shortcuts[i - 1]?.category
        ? []
        : [{ text: t(entry.category), heading: true }]),
      { text, heading: false },
    ]
  })
  const page = Math.max(1, height - 7)
  const maxScroll = Math.max(0, lines.length - page)
  const offset = Math.min(scroll, maxScroll)
  const chooseTab = (next: typeof tab) => {
    if (active() && !armed.current) flushSync(() => { setSearching(false); setTab(next) })
  }
  const cycleCategory = () => {
    if (!canSearch()) return
    setCategory((index) => (index + 1) % SHORTCUT_CATEGORIES.length)
    setScroll(0)
  }
  const editQuery = (input: InputValue) => {
    if (!active() || (!searching && !canSearch())) return
    const clean = (text: string) =>
      text.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').slice(0, 120)
    const update = searching ? setFilter : setQuery
    update({
      ...input,
      text: clean(input.text),
      cursorPosition: clean(input.text.slice(0, input.cursorPosition)).length,
    })
    if (searching) setSelected(0)
    setScroll(0)
  }
  const changeScope = () => {
    if (!editing()) return
    if (dirty) { setNotice(t('Save or reload before changing scope.')); return }
    setScope(session ? 'profile' : 'session')
    setDraft(session ? snapshot.values : snapshot.session)
    setSelected(0); setNotice('')
  }
  const stageSetup = (text: '/setup' | '/models') => {
    if (!editing()) return
    if (getAttachTarget()) { setNotice(t('Attached host owns provider setup.')); return }
    const state = useChatStore.getState()
    if (state.inputMode !== 'default' || state.isChainInProgress || state.inputValue || state.pendingAttachments.length || state.pendingBashMessages.length) {
      setNotice(t('Setup needs an idle, empty composer. Draft preserved.')); return
    }
    state.setInputValue({ text, cursorPosition: text.length, lastEditDueToNav: false })
    setNotice(t('{0} staged. Return to Chat to submit.', text))
  }
  const reload = () => {
    if (!editing()) return
    const next = readUiPreferences()
    setSnapshot(next)
    setDraft(session ? next.session : next.values)
    setNotice(next.issue ?? t('Profile reloaded; unsaved changes cleared.'))
    setReview(undefined)
  }
  const adjust = (index: number, step: number | 'inherit' | 'reset') => {
    if (!editing() || snapshot.issue) return
    const row = rows[index]
    if (!row) return
    setSelected(index)
    setDraft(value => {
      if (typeof step === 'number') return cyclePreference(value, row, step, inherited)
      if (step === 'reset') return { ...value, [row.key]: UI_PREFERENCE_DEFAULTS[row.key] }
      const next = { ...value }
      delete next[row.key]
      return next
    })
    setNotice('')
  }
  const beginReview = () => {
    if (editing() && !snapshot.issue && dirty) {
      if (conflict) { setNotice(conflict); return }
      setReview(pending)
      setNotice('')
    }
  }
  const save = () => {
    if (!active() || !review || armed.current !== review) return
    armed.current = undefined
    try {
      const next = saveReviewedUiPreferences(snapshot, review, scope)
      if (review.theme !== undefined) refreshThemeFromPreferences()
      setSnapshot(next)
      setDraft(session ? next.session : next.values)
      setNotice(session ? t('Session updated. No file written.') :
        review.landingView === undefined
          ? t('Preferences saved.')
          : t('Saved. Startup applies on the next idle local launch.'),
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
    if (!active() || event.defaultPrevented || event.meta || event.option || event.eventType === 'release')
      return false
    const key = event.name
    if (event.ctrl) {
      if (tab !== 'shortcuts' || key !== 'g') return false
      cycleCategory()
    } else if (review) {
      if (key === 'escape') setReview(undefined)
      else if (key === 'y' && !event.repeated && event.eventType !== 'repeat') save()
      else return false
    } else if (searching) {
      if (key === 'escape') { setFilter(emptyQuery); setSelected(0) }
      else if (key !== 'return' && key !== 'enter') return false
      setSearching(false)
    } else if (tab === 'preferences' && key === 'k' && onOpenKeymap) onOpenKeymap()
    else if (key === 'escape' && tab === 'preferences' && filter.text) { setFilter(emptyQuery); setSelected(0) }
    else if (key === 'escape') onClose()
    else if (key === 'tab')
      chooseTab(tab === 'preferences' ? 'shortcuts' : 'preferences')
    else if (tab === 'shortcuts') {
      if (['up', 'down', 'pageup', 'pagedown'].includes(key)) {
        const direction = key.endsWith('up') ? -1 : 1
        const step = key.startsWith('page') ? page : 1
        setScroll(previous => Math.max(0, Math.min(maxScroll, Math.min(previous, maxScroll) + direction * step)))
      } else if (key !== 'return' && key !== 'enter') return false
    } else if (key === 'up' || key === 'down') {
      setSelected(
        (index) =>
          (index + rows.length + 1 + (key === 'up' ? -1 : 1)) % (rows.length + 1),
      )
    } else if (key === 'return' || key === 'enter' || key === 'space') {
      if (selected === rows.length) beginReview()
      else adjust(selected, 1)
    } else if (key === 'left' || key === 'right')
      adjust(selected, key === 'left' ? -1 : 1)
    // A single terminal read can contain '/' and the whole query. Transfer input ownership now.
    else if (key === '/') flushSync(() => setSearching(true))
    else if (key === 'g') changeScope()
    else if (key === 'i' || key === 'd') adjust(selected, key === 'i' ? 'inherit' : 'reset')
    else if (key === 's') beginReview()
    else if (key === 'p' || key === 'm') stageSetup(key === 'p' ? '/setup' : '/models')
    else if (key === 'r') reload()
    else return false
    event.preventDefault()
    event.stopPropagation()
    return true
  }
  useKeyboard(handleKey)

  const message = notice || snapshot.issue || conflict
  const count = Math.max(1, Math.floor((height - 7 - Number(!!overrideLabel) - Number(!!message)) / 2))
  const start = Math.max(0, Math.min(selected - count + 1, rows.length - count))
  const control = (label: string, perform: () => void) => <Button focusable={false} isInputActive={editing} onClick={perform}>
    <text wrapMode="none" fg={theme.link}>{t(label)}</text>
  </Button>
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
        {t('UI Preferences')}{separator}{t(session ? 'Session' : 'Profile')}
        {dirty && `${separator}${t('Preview')} ${valueLabel(previewName)} / ${preview.workspaceChatPercent}% / ${t('Wrap')} ${valueLabel(preview.editorWrap)}`}
      </text>
      <box height={1} flexShrink={0} flexDirection="row" gap={2}>
        <Button
          focusable={false}
          isInputActive={active}
          onClick={() => chooseTab('preferences')}
        >
          <text fg={tab === 'preferences' ? theme.primary : theme.link}>
            {t('Preferences')}{dirty ? ' *' : ''}
          </text>
        </Button>
        <Button
          focusable={false}
          isInputActive={active}
          onClick={() => chooseTab('shortcuts')}
        >
          <text fg={tab === 'shortcuts' ? theme.primary : theme.link}>
            {t('Shortcuts')}
          </text>
        </Button>
        {onOpenKeymap && <Button focusable={false} isInputActive={() => active() && !armed.current} onClick={onOpenKeymap}>
          <text fg={theme.link} wrapMode="none">{t('K Navigation keymap')}</text>
        </Button>}
      </box>
      {review ? (
        <>
          <text wrapMode="none" fg={theme.primary}>
            {t(session ? 'Review session changes' : 'Review changes to settings.json')}
          </text>
          {PREFERENCE_ROWS.map(
            ({ key, label }) =>
              review[key] !== undefined && (
                <text key={key} fg={theme.foreground} wrapMode="none">
                  {fit(
                    `${t(label)}: ${valueLabel(saved[key] ?? inherited[key] ?? UI_PREFERENCE_DEFAULTS[key])} ${t('→')} ${valueLabel(review[key])}${saved[key] === undefined ? ` (${t('was inherited')})` : ''}`,
                  )}
                </text>
              ),
          )}
          {!session && PREFERENCE_ROWS.some(({ key }) => review[key] !== undefined && snapshot.session[key] !== undefined) && (
            <text fg={theme.warning}>{t('Session overrides remain active.')}</text>
          )}
          {!session && ((review.workboardShortcut !== undefined && navigation.overrides.workboard !== undefined) ||
            (review.problemsShortcut !== undefined && navigation.overrides.problems !== undefined)) && (
            <text fg={theme.warning}>{t('Keymap overrides remain active.')}</text>
          )}
          {review.theme !== undefined && override && (
            <text fg={theme.warning} wrapMode="none">
              {fit(overrideLabel)}
            </text>
          )}
          {review.landingView !== undefined && (
            <text fg={theme.muted} wrapMode="none">
              {fit(t('Startup applies on the next idle local launch.'))}
            </text>
          )}
          <box height={1} flexShrink={0} flexDirection="row" gap={2}>
            <Button focusable={false} isInputActive={active} onClick={save}>
              <text fg={theme.primary}>{t('Y Save changes')}</text>
            </Button>
            <Button
              focusable={false}
              isInputActive={active}
              onClick={() => setReview(undefined)}
            >
              <text fg={theme.link}>{t('Esc Edit')}</text>
            </Button>
          </box>
        </>
      ) : tab === 'shortcuts' ? (
        <>
          <text fg={theme.muted} wrapMode="none">
            {fit(t('Tab Preferences · ↑↓ Browse · Esc Back'))}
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
            placeholder={t('Search keys, actions, or commands…')}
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
                `${t('Ctrl+G Category')}: ${t(SHORTCUT_CATEGORIES[category]!)}${separator}${shortcuts.length} ${t(shortcuts.length === 1 ? 'match' : 'matches')}`,
              )}
            </text>
          </Button>
          {!lines.length && <text fg={theme.muted}>{t('No shortcuts match.')}</text>}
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
              {t('{0}–{1} of {2} lines', offset + 1, Math.min(lines.length, offset + page), lines.length)}
            </text>
          )}
        </>
      ) : (
        <>
          {searching ? <MultilineInput value={filter.text} cursorPosition={filter.cursorPosition}
            placeholder={t('Search preferences…')} minHeight={1} maxHeight={1} focused={active()}
            isInputActive={active} pasteEnabled={active()} onChange={editQuery} onKeyIntercept={handleKey}
            onPaste={createTextPasteHandler(filter.text, filter.cursorPosition, editQuery)} onSubmit={() => setSearching(false)} /> :
            <box height={1} flexDirection="row" gap={2}>
              {control('/ Search', () => setSearching(true))}{control('G Scope', changeScope)}
              {control('I Inherit', () => adjust(selected, 'inherit'))}{control('D Reset', () => adjust(selected, 'reset'))}
            </box>}
          <text fg={theme.muted} wrapMode="none">
            {fit(searching ? t('Enter Apply · Esc Clear') : filter.text ? `/${filter.text}${separator}${t('Esc Clear')}` : t('Tab Shortcuts · ↑↓ Select · Enter Change · Esc Back'))}
          </text>
          {!rows.length && <text fg={theme.muted}>{t('No preferences match.')}</text>}
          {rows.slice(start, start + count).map(({ key, label }, offset) => {
            const i = start + offset
            const source = pending[key] !== undefined ? 'pending' : saved[key] !== undefined ? scope : inherited[key] !== undefined ? 'profile' : 'default'
            return <box key={key} flexDirection="column" flexShrink={0}>
              <Button
                focusable={false}
                isInputActive={() => editing() && !snapshot.issue}
                onClick={() => adjust(i, 1)}
              >
                <text fg={i === selected ? theme.primary : theme.foreground} wrapMode="none">
                  {fit(`${i === selected ? marker : ' '} ${t(label)}: ${valueLabel(pending[key] ?? draft[key] ?? inherited[key] ?? UI_PREFERENCE_DEFAULTS[key])} (${t(source)})`)}
                </text>
              </Button>
              <text fg={theme.muted} wrapMode="none">{fit(`  ${effective(key)}`)}</text>
            </box>
          })}
          <box height={1} flexDirection="row" gap={2}>
            {control('P Stage /setup', () => stageSetup('/setup'))}{control('M Stage /models', () => stageSetup('/models'))}
            {rows.length > count && <text fg={theme.muted}>{start + 1}-{start + count}/{rows.length}</text>}
          </box>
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
                {selected === rows.length ? marker + ' ' : '  '}S {t('Review changes')}
              </text>
            </Button>
            {control('R Reload', reload)}{control('Esc Back', onClose)}
          </box>
          {message && (
            <text fg={theme.warning} wrapMode="none">
              {fit(message)}
            </text>
          )}
        </>
      )}
    </box>
  )
}
