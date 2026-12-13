import React, { useRef, useState } from 'react'
import { TextAttributes } from '@opentui/core'
import { useKeyboard } from '@opentui/react'
import stringWidth from 'string-width'

import { useTheme } from '../../hooks/use-theme'
import { sliceTextCells } from '../../utils/text-boundaries'
import { Button } from '../button'
import { ShortcutLine } from '../shortcut-line'
import { useWorkspaceChrome } from './workspace-chrome'

export interface WorkspaceAction {
  id: string
  label: string
  shortcut?: string
  group?: string
  invoke: () => void
  disabled?: boolean
  tone?: 'primary' | 'warning'
}

const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
function displayAction(action: WorkspaceAction, t: (label: string) => string): WorkspaceAction {
  return { ...action, label: t(action.label), group: action.group && t(action.group),
    shortcut: action.shortcut?.replace(/←/g, t('←')).replace(/→/g, t('→')) }
}

const labelWidth = (action: WorkspaceAction) => stringWidth(clean(`${action.shortcut ? `${action.shortcut} ` : ''}${action.label}`))

export function WorkspaceActionButton({ action, active }: { action: WorkspaceAction; active: () => boolean }) {
  const theme = useTheme()
  return <Button focusable={false} flexShrink={0} height={1} overflow="hidden" isInputActive={active} onClick={() => { if (!action.disabled && active()) action.invoke() }}>
    <text wrapMode="none" fg={action.disabled ? theme.muted : action.tone === 'primary' ? theme.primary : action.tone === 'warning' ? theme.warning : theme.foreground}>
      {action.shortcut && <span fg={action.disabled ? theme.muted : theme.primary}>{clean(action.shortcut)} </span>}
      {clean(action.label)}
    </text>
  </Button>
}

/** Keep whole labels and one stable entry into the complete action list. */
export function WorkspaceActionBar({ width, actions, active, onMore }: {
  width: number; actions: readonly WorkspaceAction[]; active: () => boolean; onMore: () => void
}) {
  const theme = useTheme()
  const { t } = useWorkspaceChrome()
  const more: WorkspaceAction = { id: 'more', shortcut: 'F6', label: width >= 12 ? t('Actions') : '', invoke: onMore }
  const widthBudget = Math.max(0, Math.floor(width))
  const fittingMore = widthBudget >= labelWidth(more)
  const shown: WorkspaceAction[] = []
  let remaining = widthBudget - labelWidth(more) - 2
  for (const action of actions) {
    if (action.disabled) continue
    const displayed = displayAction(action, t)
    const needed = labelWidth(displayed) + 2
    if (needed > remaining) continue
    shown.push(displayed); remaining -= needed
  }
  return <box flexDirection="row" height={1} flexShrink={0} width={widthBudget} maxWidth="100%" minWidth={0} gap={2} overflow="hidden" backgroundColor={theme.surface}>
    {shown.map(action => <WorkspaceActionButton key={action.id} action={action} active={active} />)}
    {!!shown.length && <box flexGrow={1} minWidth={0} />}
    {fittingMore && <WorkspaceActionButton action={more} active={active} />}
  </box>
}

/** The picker does not own, replay, or synthesize the underlying view's keys. */
export function WorkspaceActionsMenu({ title, width, height, actions, active, onClose }: {
  title: string; width: number; height: number; actions: readonly WorkspaceAction[]; active: () => boolean; onClose: () => void
}) {
  const theme = useTheme()
  const chrome = useWorkspaceChrome()
  const { t } = chrome
  const enabled = actions.filter(action => !action.disabled)
  const [selected, setSelected] = useState<string>()
  const current = useRef<string | undefined>(undefined)
  const selectedId = enabled.find(action => action.id === selected)?.id ?? enabled[0]?.id
  const set = (id: string) => { current.current = id; setSelected(id) }
  const invoke = (action: WorkspaceAction) => {
    if (!active() || action.disabled) return
    onClose()
    action.invoke()
  }
  const count = Math.max(1, height - 3)
  useKeyboard(event => {
    if (!active() || event.defaultPrevented || event.ctrl || event.meta || event.option) return
    if (event.name === 'escape' || event.name === 'f6') onClose()
    else if (event.name === 'return' || event.name === 'enter') {
      const action = enabled.find(action => action.id === current.current) ?? enabled[0]
      if (action) invoke(action)
    } else if (['up', 'down', 'pageup', 'pagedown'].includes(event.name)) {
      const direction = event.name === 'up' || event.name === 'pageup' ? -1 : 1
      const index = Math.max(0, enabled.findIndex(action => action.id === current.current))
      const next = enabled[Math.max(0, Math.min(enabled.length - 1, index + direction * (event.name.startsWith('page') ? count : 1)))]
      if (next) set(next.id)
    } else return
    event.preventDefault()
  })
  const rows = actions.flatMap<{ kind: 'group'; heading: string } | { kind: 'action'; action: WorkspaceAction }>((action, index) => [
    ...(action.group && action.group !== actions[index - 1]?.group ? [{ kind: 'group', heading: action.group } as const] : []),
    { kind: 'action', action },
  ])
  const index = Math.max(0, rows.findIndex(row => row.kind === 'action' && row.action.id === selectedId))
  const top = Math.max(0, Math.min(index - Math.floor(count / 2), rows.length - count))
  const inner = Math.max(1, width - 4)
  return <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={30} flexDirection="column" paddingLeft={2} paddingRight={2} backgroundColor={theme.surface} overflow="hidden">
    <text fg={theme.primary} attributes={TextAttributes.BOLD} wrapMode="none">{sliceTextCells(clean(t(title)), 0, inner)}</text>
    <ShortcutLine text={t('↑↓ Select · Enter Run action · Esc Back')} separator={chrome.separator} width={inner} />
    {rows.slice(top, top + count).map((row, i) => {
      if (row.kind === 'group') return <text key={`heading:${top + i}`} fg={theme.muted} wrapMode="none">{sliceTextCells(clean(t(row.heading)), 0, inner)}</text>
      const action = displayAction(row.action, t)
      const chosen = action.id === selectedId
      const shortcut = action.shortcut ? `  ${clean(action.shortcut)}` : ''
      const showShortcut = stringWidth(shortcut) < inner - 4
      const label = sliceTextCells(clean(action.label), 0, Math.max(0, inner - 2 - (showShortcut ? stringWidth(shortcut) : 0)))
      return <Button key={action.id} focusable={false} isInputActive={active} onClick={() => invoke(action)} backgroundColor={chosen ? theme.surfaceHover : theme.surface}>
        <text wrapMode="none" fg={action.disabled ? theme.muted : chosen ? theme.primary : theme.foreground}>
          {chosen ? `${chrome.selected} ` : '  '}{label}{showShortcut && <span fg={action.disabled ? theme.muted : theme.primary}>{shortcut}</span>}
        </text>
      </Button>
    })}
  </box>
}
