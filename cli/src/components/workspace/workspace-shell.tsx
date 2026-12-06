import React, { type ReactNode } from 'react'

import { useTheme } from '../../hooks/use-theme'
import { TerminalViewport } from '../../hooks/use-terminal-dimensions'
import { sliceTextCells } from '../../utils/text-boundaries'
import { Button } from '../button'

export type WorkspaceDestination = 'chat' | 'files' | 'changes' | 'other'
export type WorkspacePane = 'chat' | 'content'

export function computeWorkspaceShellLayout(width: number, height: number, active: WorkspaceDestination) {
  const docked = width >= 150 && height >= 28 && (active === 'files' || active === 'changes')
  const chatWidth = docked ? Math.max(48, Math.floor(width * 0.32)) : width
  return { docked, chatWidth, contentWidth: docked ? width - chatWidth - 1 : width,
    contentHeight: Math.max(1, height - 1) }
}

/** The chat and retained destinations keep the same React owners across layouts. */
export function WorkspaceShell({ width, height, active, focus, blocked = false, attention = 0,
  identity, onNavigate, onFocus, children, content, overlays }: {
  width: number; height: number; active: WorkspaceDestination; focus: WorkspacePane
  blocked?: boolean; attention?: number; identity?: string
  onNavigate(destination: 'chat' | 'files' | 'changes'): void
  onFocus(pane: WorkspacePane): void
  children: ReactNode; content: ReactNode; overlays?: ReactNode
}) {
  const theme = useTheme()
  const layout = computeWorkspaceShellLayout(width, height, blocked ? 'chat' : active)
  const showChat = blocked || active === 'chat' || layout.docked
  const navigate = (destination: 'chat' | 'files' | 'changes') => { if (!blocked) onNavigate(destination) }
  const focusPane = (pane: WorkspacePane) => { if (!blocked && layout.docked) onFocus(pane) }
  return <box width="100%" height="100%" flexDirection="column" minHeight={0}>
    <box height={1} flexShrink={0} flexDirection="row" gap={1} paddingLeft={1} overflow="hidden">
      {(['chat', 'files', 'changes'] as const).map((destination, index) =>
        <Button key={destination} focusable={false} onClick={() => navigate(destination)}>
          <text fg={active === destination ? theme.primary : theme.link} wrapMode="none">
            {`F${[4, 2, 3][index]} ${destination[0]!.toUpperCase()}${destination.slice(1)}`}
          </text>
        </Button>)}
      {layout.docked && <Button focusable={false} onClick={() => focusPane(focus === 'chat' ? 'content' : 'chat')}>
        <text fg={theme.link} wrapMode="none">{`F5 Focus ${focus === 'chat' ? active : 'chat'}`}</text>
      </Button>}
      {attention > 0 && width >= 60 && <text fg={theme.warning} wrapMode="none">{`Needs input ${attention}`}</text>}
      {identity && width >= 100 && <text fg={theme.muted} wrapMode="none">{sliceTextCells(identity.replace(/[\p{Cc}\p{Cf}]/gu, ''), 0, Math.max(0, width - (layout.docked ? 78 : 56)))}</text>}
    </box>
    <box flexDirection="row" flexGrow={1} minHeight={0} width="100%" overflow="hidden">
      <box visible={active !== 'chat' && !blocked} width={layout.contentWidth} height="100%" minHeight={0}
        flexDirection="column" position="relative" overflow="hidden" onMouseDown={() => focusPane('content')}>
        <TerminalViewport.Provider value={{ width: layout.contentWidth, height: layout.contentHeight }}>{content}</TerminalViewport.Provider>
      </box>
      <box visible={layout.docked} width={1} height="100%" backgroundColor={theme.border} />
      <box visible={showChat} width={layout.chatWidth} height="100%" minHeight={0} flexDirection="column"
        overflow="hidden" onMouseDown={() => focusPane('chat')}>
        <TerminalViewport.Provider value={{ width: layout.chatWidth, height: layout.contentHeight }}>{children}</TerminalViewport.Provider>
      </box>
    </box>
    {overlays}
  </box>
}
