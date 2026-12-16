import { useKeyboard } from '@opentui/react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { useChatStore } from '../../state/chat-store'
import { usePermissionsStore } from '../../state/permissions-store'
import { settingsErrorMessage } from '../../utils/settings'
import { sliceTextCells, takeTextRow } from '../../utils/text-boundaries'
import {
  resolveWorkspaceKeymap,
  WORKSPACE_COMMANDS,
  workspaceCommandIds as commands,
  workspaceCommandInfo,
  workspaceKeyLabel as keyLabel,
  workspaceKeyStroke,
  type WorkspaceCommandId,
  type WorkspaceKeymapOverrides,
} from '../../utils/workspace-command-keymap'
import { readWorkspaceKeymapSettings, saveReviewedWorkspaceKeymap } from '../../utils/workspace-keymap-settings'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

export interface WorkspaceKeymapScreenProps {
  suspended?: boolean
  isInputActive?(): boolean
  onClose(): void
}

type Snapshot = ReturnType<typeof readWorkspaceKeymapSettings>
type Capture = { kind: 'capture'; id: WorkspaceCommandId; proposal?: string }
type Review = {
  kind: 'review'
  snapshot: Snapshot
  overrides: WorkspaceKeymapOverrides
  canSave: boolean
  lines: { text: string; warning?: boolean }[]
}
type View = {
  snapshot: Snapshot
  draft: WorkspaceKeymapOverrides
  selected: number
  scroll: number
  notice?: string
  mode?: Capture | Review
}

const clean = (text: string) => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
const blocked = () => {
  const chat = useChatStore.getState()
  return Boolean(chat.askUserState || chat.sessionRestore || usePermissionsStore.getState().isOpen)
}
const dirty = ({ snapshot, draft }: View) => commands.some(id => draft[id] !== snapshot.overrides[id])
const clamp = (value: number, max: number) => Math.max(0, Math.min(value, max))

function makeReview(view: View, t: (label: string) => string, binding: (key?: string) => string): Review | undefined {
  const { snapshot, draft } = view
  const changed = dirty(view)
  const proposed = resolveWorkspaceKeymap(draft, snapshot.legacy)
  const issues = [...(snapshot.issue ? [snapshot.issue] : []), ...(changed ? proposed.issues : snapshot.issues)]
  if (!changed && !issues.length) return
  const lines: Review['lines'] = issues.map(text => ({ text, warning: true }))
  for (const id of commands) {
    const before = snapshot.overrides[id], after = draft[id]
    const effective = snapshot.bindings[id], pending = proposed.bindings[id]
    if (before === after && (!changed || effective === pending)) continue
    const label = t(WORKSPACE_COMMANDS[id].label)
    lines.push({ text: before === after ? label : `${label}: ${binding(before)} ${t('→')} ${binding(after)}` })
    if (before === after || effective !== pending) {
      lines.push({ text: `  ${t('Effective')}: ${binding(effective)} ${t('→')} ${binding(pending)}` })
    }
  }
  return { kind: 'review', snapshot, overrides: draft, canSave: changed && !issues.length, lines }
}

/** Edits profile-local navigation only. Captured input is never dispatched. */
export function WorkspaceKeymapScreen(props: WorkspaceKeymapScreenProps) {
  const theme = useTheme()
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const binding = (key?: string) => key && key !== 'off' ? keyLabel(key) : t(keyLabel(key))
  const { terminalWidth, terminalHeight } = useTerminalDimensions()
  const width = Math.max(1, terminalWidth - 2)
  const bodyHeight = Math.max(2, terminalHeight - 6)
  const page = Math.floor(bodyHeight / 2)
  const [view, renderView] = useState<View>(() => {
    const snapshot = readWorkspaceKeymapSettings()
    return { snapshot, draft: { ...snapshot.overrides }, selected: 0, scroll: 0 }
  })
  const state = useRef(view)
  const owner = useRef(props)
  owner.current = props
  const active = () => !owner.current.suspended && !blocked() && owner.current.isInputActive?.() !== false
  const update = useCallback((patch: Partial<View>) => {
    state.current = { ...state.current, ...patch }
    renderView(state.current)
  }, [])
  const interrupt = useCallback(() => {
    if (!state.current.mode) return
    const notice = t(state.current.mode.kind === 'review' ? 'Input interrupted. Review again before saving.' : 'Key capture interrupted.')
    update({ mode: undefined, notice })
  }, [t, update])

  // Zustand listeners run during the actual ownership transition, even when
  // opening and closing the blocking overlay produces no intermediate render.
  useLayoutEffect(() => {
    const check = () => { if (blocked()) interrupt() }
    const stops = [useChatStore.subscribe(check), usePermissionsStore.subscribe(check)]
    check()
    return () => {
      state.current = { ...state.current, mode: undefined }
      stops.forEach(stop => stop())
    }
  }, [interrupt])
  useLayoutEffect(() => {
    if (props.suspended || props.isInputActive?.() === false) interrupt()
  }, [props.suspended, props.isInputActive, interrupt])

  const { snapshot, draft, selected, mode } = view
  const start = Math.floor(selected / page) * page
  const rows = mode?.kind === 'review' ? mode.lines.flatMap(({ text, warning }) => {
    const source = clean(text)
    const wrapped: Review['lines'] = []
    for (let offset = 0; offset < source.length;) {
      const row = takeTextRow(source, offset, width)
      wrapped.push({ text: row.text, warning })
      offset = row.end
    }
    return wrapped
  }) : []
  const maxScroll = Math.max(0, rows.length - bodyHeight)
  const scroll = clamp(view.scroll, maxScroll)
  const editing = () => active() && !state.current.mode
  const canStage = () => editing() && !state.current.snapshot.issue
  const currentId = () => commands[state.current.selected]!
  const select = (index: number) => { if (editing()) update({ selected: index, notice: undefined }) }
  const capture = () => {
    if (canStage()) update({ mode: { kind: 'capture', id: currentId() }, notice: undefined })
  }
  const stage = (id: WorkspaceCommandId, key?: string) => {
    const next = { ...state.current.draft }
    if (key === undefined) delete next[id]
    else next[id] = key
    update({ draft: next, mode: undefined, notice: undefined })
  }
  const setOverride = (key?: string) => { if (canStage()) stage(currentId(), key) }
  const accept = () => {
    const current = state.current.mode
    if (active() && current?.kind === 'capture' && current.proposal) stage(current.id, current.proposal)
  }
  const clear = () => {
    const current = state.current.mode
    if (active() && current?.kind === 'capture') update({ mode: { ...current, proposal: undefined }, notice: undefined })
  }
  const back = () => {
    if (!active()) return
    if (state.current.mode) update({ mode: undefined, notice: undefined })
    else owner.current.onClose()
  }
  const reload = () => {
    if (!editing()) return
    const next = readWorkspaceKeymapSettings()
    update({ snapshot: next, draft: { ...next.overrides }, notice: next.issue ?? t('Reloaded; pending changes cleared.') })
  }
  const beginReview = () => {
    if (!editing()) return
    const next = makeReview(state.current, t, binding)
    update({ mode: next, scroll: 0, notice: next ? undefined : t('No pending changes.') })
  }
  const save = (review: Review) => {
    // The exact preview must have been rendered and still be armed at activation.
    if (!active() || mode !== review || state.current.mode !== review || !review.canSave) return
    update({ mode: undefined })
    try {
      const next = saveReviewedWorkspaceKeymap(review.snapshot, review.overrides)
      update({ snapshot: next, draft: { ...next.overrides }, notice: next.issue ?? t('Keymap saved.') })
    } catch (error) {
      update({ notice: settingsErrorMessage(error, t('Could not save keymap. Reload and review again.')) })
    }
  }
  const move = (key: string) => {
    if (!active()) return
    const current = state.current
    const sign = key.endsWith('up') ? -1 : 1
    const paged = key.startsWith('page')
    const position = (index: number, max: number, step: number) =>
      clamp(key === 'home' ? 0 : key === 'end' ? max : index + sign * (paged ? step : 1), max)
    if (current.mode?.kind === 'review') update({ scroll: position(clamp(current.scroll, maxScroll), maxScroll, bodyHeight) })
    else if (!current.mode) select(position(current.selected, commands.length - 1, page))
  }

  useKeyboard(event => {
    if (!active()) { interrupt(); return }
    if (event.defaultPrevented || event.eventType === 'release') return
    const current = state.current.mode
    const key = event.name.toLowerCase()
    const plain = !(event.ctrl || event.meta || event.shift || event.option || event.super || event.hyper)
    const repeat = event.eventType === 'repeat' || event.repeated
    const enter = key === 'return' || key === 'enter'
    if (plain && key === 'escape') { if (!repeat) back() }
    else if (current?.kind === 'capture') {
      if (!repeat) {
        if (plain && enter) accept()
        else if (plain && key === 'backspace') clear()
        else {
          // Also preview reserved function keys so the resolver can explain the refusal.
          const stroke = plain ? workspaceKeyStroke(event) : undefined
          if (plain && /^f[1-9]\d*$/.test(key)) update({ mode: { ...current, proposal: key }, notice: undefined })
          else if (stroke && /^f\d+$/.test(current.proposal ?? '')) {
            update({ mode: { ...current, proposal: `${current.proposal} ${stroke}` }, notice: undefined })
          } else update({ notice: t('Use an F-key and at most one printable non-space key.') })
        }
      }
    } else if (!plain) return
    else if (['up', 'down', 'pageup', 'pagedown', 'home', 'end'].includes(key)) move(key)
    else if (current?.kind === 'review') { if (key === 'y' && !repeat) save(current) }
    else if (enter && !repeat) capture()
    else if (key === 'o' && !repeat) setOverride('off')
    else if (key === 'i' && !repeat) setOverride()
    else if (key === 'r' && !repeat) beginReview()
    else if (key === 'l' && !repeat) reload()
    else return
    event.preventDefault()
    event.stopPropagation()
  })

  const line = (text: string, fg = theme.muted) => <text height={1} flexShrink={0} wrapMode="none" fg={fg}>{sliceTextCells(clean(text), 0, width)}</text>
  const action = (name: string, run: () => void, enabled = true) => <Button height={1} flexShrink={0} focusable={false}
    isInputActive={() => enabled && active()} onClick={run}>{line(t(name), enabled ? theme.link : theme.muted)}</Button>
  const commandLabel = (id: WorkspaceCommandId) => {
    const { label, slash, palette } = workspaceCommandInfo(id)
    return [t(label), slash, palette && `Ctrl+P ${palette.label}`].filter(Boolean).join(separator)
  }
  const selection = commands[selected]!
  const issues = dirty(view) ? resolveWorkspaceKeymap(draft, snapshot.legacy).issues : snapshot.issues
  const status = view.notice || (mode?.kind === 'capture' ? t('Accept stages the proposal; it does not save.') : mode?.kind === 'review'
    ? t(mode.canSave ? 'Nothing is written until you confirm.' : 'Fix the issues before saving.')
    : snapshot.issue || (issues.length ? t('{0} keymap issue(s) · Review changes for details', issues.length) : t(WORKSPACE_COMMANDS[selection].description)))
  const range = mode?.kind === 'review' ? t('{0}–{1} of {2} lines', scroll + 1, Math.min(scroll + bodyHeight, rows.length), rows.length)
    : t('{0}–{1} of {2} commands', start + 1, Math.min(start + page, commands.length), commands.length)

  return <box width="100%" height="100%" minHeight={0} paddingX={1} flexDirection="column" overflow="hidden" backgroundColor={theme.surface}>
    {line(mode?.kind === 'capture' ? `${t('Capture')}: ${t(WORKSPACE_COMMANDS[mode.id].label)}`
      : t(mode?.kind === 'review' ? 'Review changes to settings.json' : 'Workspace keymap'), theme.primary)}
    {line(t('Bare Chat only · Navigation shortcuts'))}
    <box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden" flexDirection="column">
      {mode?.kind === 'capture' ? <>
        {line(t('Press an F-key, then optionally one printable non-space key.'))}
        {line(`${t('Proposal')}: ${mode.proposal ? keyLabel(mode.proposal) : t('Waiting for an F-key')}`, theme.foreground)}
      </> : mode?.kind === 'review' ? rows.slice(scroll, scroll + bodyHeight).map(({ text, warning }, i) =>
        <box key={scroll + i} height={1} flexShrink={0}>{line(text, warning ? theme.warning : theme.foreground)}</box>,
      ) : commands.slice(start, start + page).map((id, i) => <Button key={id} height={2} flexShrink={0} focusable={false}
        flexDirection="column" isInputActive={editing} onClick={() => select(start + i)}>
        {line(`${id === selection ? marker : ' '} ${commandLabel(id)}`, id === selection ? theme.primary : theme.foreground)}
        {line(`  ${t('Effective')}: ${binding(snapshot.bindings[id])}${separator}${t('Default')}: ${binding(WORKSPACE_COMMANDS[id].defaultKey)}${separator}${t('Pending')}: ${draft[id] === snapshot.overrides[id] ? t('—') : binding(draft[id])}`)}
      </Button>)}
    </box>
    {line(status, snapshot.issue || issues.length ? theme.warning : theme.muted)}
    {mode?.kind !== 'capture' && <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {action('PgUp Prev', () => move('pageup'), mode ? scroll > 0 : start > 0)}
      {action('PgDn Next', () => move('pagedown'), mode ? scroll < maxScroll : start + page < commands.length)}
      {line(range)}
    </box>}
    <box key={mode?.kind ?? 'list'} height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {mode?.kind === 'capture' ? <>
        {action('Enter Accept', accept, !!mode.proposal)}{action('Backspace Clear', clear, !!mode.proposal)}{action('Esc Cancel', back)}
      </> : mode?.kind === 'review' ? <>
        {mode.canSave && action('Y Save changes', () => save(mode))}{action('Esc Edit', back)}
      </> : <>
        {action('Enter Capture', capture, !snapshot.issue)}{action('O Off', () => setOverride('off'), !snapshot.issue)}
        {action('I Inherit', () => setOverride(), !snapshot.issue)}{action('Esc Back', back)}
      </>}
    </box>
    {!mode && <box height={1} flexShrink={0} flexDirection="row" gap={2} overflow="hidden">
      {action('R Review changes', beginReview)}{action('L Reload (discard draft)', reload)}
    </box>}
  </box>
}
