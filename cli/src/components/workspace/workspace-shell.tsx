import React, { type ReactNode } from 'react'
import { stripAnsiSequences, TextAttributes } from '@opentui/core'

import { useTheme } from '../../hooks/use-theme'
import { TerminalViewport } from '../../hooks/use-terminal-dimensions'
import { sliceTextCells } from '../../utils/text-boundaries'
import { measureWidth } from '../../utils/text-layout'
import { resolveAccessibleThemePolicy } from '../../workspace/workspace-release-hardening'
import { Button } from '../button'

export type WorkspaceDestination = 'chat' | 'files' | 'changes' | 'other'
export type WorkspacePane = 'chat' | 'content'
type PrimaryDestination = Exclude<WorkspaceDestination, 'other'>
type WorkspaceIdentity = { name: string; branch?: string | null }
type HeaderControl = { id: string; shortcut: string; label: string; selected: boolean; onClick(): void }

const NAVIGATION = [
  { destination: 'chat', shortcut: 'F4', label: 'Chat' },
  { destination: 'files', shortcut: 'F2', label: 'Files' },
  { destination: 'changes', shortcut: 'F3', label: 'Changes' },
] as const
const cleanLabel = (value: string) => stripAnsiSequences(value)
  .replace(/[\u0085\u2028\u2029]/gu, ' ')
  .replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').trim()

function fitIdentity(name: string, branch: string, width: number, ascii: boolean) {
  const separator = ascii ? ' / ' : ' · '
  function clipLabel(value: string, width: number) {
    if (width < 1) return ''
    if (measureWidth(value) <= width) return value
    return sliceTextCells(value, 0, width - 1).trimEnd() + (ascii ? '.' : '…')
  }
  if (!branch || branch === name) return clipLabel(name, width)
  if (!name || width < 10) return clipLabel(branch, width)
  // Keep the ref visible when a long worktree name would otherwise hide it.
  const fieldsWidth = width - separator.length
  const nameMinimum = Math.min(measureWidth(name), 5, Math.floor(fieldsWidth / 3))
  const shownBranch = clipLabel(branch, fieldsWidth - nameMinimum)
  return `${clipLabel(name, fieldsWidth - measureWidth(shownBranch))}${separator}${shownBranch}`
}

export function computeWorkspaceShellLayout(width: number, height: number, active: WorkspaceDestination) {
  const docked = width >= 150 && height >= 28 && (active === 'files' || active === 'changes')
  const chatWidth = docked ? Math.max(48, Math.floor(width * 0.32)) : width
  return { docked, chatWidth, contentWidth: docked ? width - chatWidth - 1 : width,
    contentHeight: Math.max(0, height - 1) }
}

/** The chat and retained destinations keep the same React owners across layouts. */
export function WorkspaceShell({ width, height, active, focus, blocked = false, attention = 0,
  identity, navigationKeys, keyHint, statusBadge, asciiFallback = false, onNavigate, onFocus, children, content, overlays }: {
  width: number; height: number; active: WorkspaceDestination; focus: WorkspacePane
  blocked?: boolean; attention?: number; identity?: WorkspaceIdentity
  navigationKeys?: Readonly<Record<PrimaryDestination, string>>
  keyHint?: string
  statusBadge?: string
  asciiFallback?: boolean
  onNavigate(destination: PrimaryDestination): void
  onFocus(pane: WorkspacePane): void
  children: ReactNode; content: ReactNode; overlays?: ReactNode
}) {
  const theme = useTheme()
  const accessible = resolveAccessibleThemePolicy({ asciiFallback })
  const visibleDestination = blocked ? 'chat' : active
  const layout = computeWorkspaceShellLayout(width, height, visibleDestination)
  const showChat = visibleDestination === 'chat' || layout.docked
  const enabled = () => !blocked
  const focusPane = (pane: WorkspacePane) => { if (!blocked && layout.docked) onFocus(pane) }
  const focusLabel = layout.docked ? `Focus ${focus === 'chat' ? active : 'chat'}` : ''
  const controls = NAVIGATION.map<HeaderControl>(({ destination, shortcut, label }) => {
    const binding = navigationKeys?.[destination]
    const shown = binding === 'off' ? '' : binding?.toUpperCase() ?? shortcut
    return { id: destination, shortcut: shown, label: width >= 42 || !shown ? label : '',
      selected: destination === visibleDestination, onClick: () => onNavigate(destination) }
  })
  if (focusLabel) controls.push({ id: 'focus', shortcut: 'F5', label: focusLabel, selected: false,
    onClick: () => focusPane(focus === 'chat' ? 'content' : 'chat') })

  const inset = width >= 10 ? 1 : 0
  const buttonPadding = width >= 80 ? 1 : 0
  const controlsWidth = controls.reduce((cells, { shortcut, label }) =>
    cells + measureWidth(shortcut) + (label ? (shortcut ? 1 : 0) + label.length : 0) + 2 * buttonPadding, controls.length - 1)
  // The divider occupies one cell, with a gap on either side.
  const identityWidth = width - 2 * inset - controlsWidth - 3
  const name = cleanLabel(identity?.name ?? '')
  const branch = cleanLabel(identity?.branch ?? '')
  const checkout = fitIdentity(cleanLabel(keyHint || name), keyHint ? '' : branch, identityWidth, asciiFallback)
  const notice = attention > 0 ? `Needs input ${attention}` : cleanLabel(statusBadge ?? '')
  const showNotice = notice && width >= 60 &&
    notice.length + 1 <= (checkout ? identityWidth - measureWidth(checkout) : identityWidth + 3)

  return <box width="100%" height="100%" flexDirection="column" minHeight={0} minWidth={0} position="relative" overflow="hidden">
    <box height={1} flexShrink={0} flexDirection="row" gap={1} paddingLeft={inset} paddingRight={inset}
      overflow="hidden" backgroundColor={theme.surface}>
      {controls.map(({ id, shortcut, label, selected, onClick }) => {
        const attributes = selected ? TextAttributes.BOLD | TextAttributes.UNDERLINE : undefined
        return <Button key={id} focusable={false} flexShrink={0} isInputActive={enabled} onClick={onClick}
          paddingX={buttonPadding} backgroundColor={selected ? theme.surfaceHover : theme.surface}>
          <text fg={blocked ? theme.muted : selected ? theme.primary : theme.foreground} attributes={attributes} wrapMode="none">
            {shortcut && <span fg={blocked ? theme.muted : theme.primary} attributes={attributes}>{shortcut}</span>}{label && (shortcut ? ` ${label}` : label)}
          </text>
        </Button>
      })}
      {checkout && <>
        <text fg={theme.border} wrapMode="none" flexShrink={0}>{accessible.borders.vertical}</text>
        <text fg={theme.foreground} wrapMode="none" flexShrink={0}>{checkout}</text>
      </>}
      {showNotice && <text fg={theme.warning} wrapMode="none" flexShrink={0}>{notice}</text>}
    </box>
    <box flexGrow={1} minHeight={0} minWidth={0} width="100%" position="relative" overflow="hidden">
      {/* The inactive pane stays mounted but cannot take space from its sibling.
          Bound the absolute viewports to the same cells we give their layouts. */}
      <box position="absolute" left={0} top={0} visible={active !== 'chat' && !blocked} width={layout.contentWidth} height={layout.contentHeight}
        minWidth={0} minHeight={0} flexDirection="column" overflow="hidden" onMouseDown={() => focusPane('content')}>
        <TerminalViewport.Provider value={{ width: layout.contentWidth, height: layout.contentHeight }}>{content}</TerminalViewport.Provider>
      </box>
      {layout.docked && <box position="absolute" left={layout.contentWidth} top={0} width={1} height={layout.contentHeight} backgroundColor={theme.border} />}
      <box position="absolute" left={layout.docked ? layout.contentWidth + 1 : 0} top={0} visible={showChat}
        width={layout.chatWidth} height={layout.contentHeight} minWidth={0} minHeight={0} flexDirection="column"
        overflow="hidden" onMouseDown={() => focusPane('chat')}>
        <TerminalViewport.Provider value={{ width: layout.chatWidth, height: layout.contentHeight }}>{children}</TerminalViewport.Provider>
      </box>
    </box>
    {overlays}
  </box>
}
