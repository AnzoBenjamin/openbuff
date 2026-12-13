import React, { useEffect, useRef, useState } from 'react'
import { useKeyboard } from '@opentui/react'
import type { WorkspaceViewRow } from '../../editor/editor-recovery-queue'
import type { createEditorPersistence } from '../../editor/editor-persistence'
import type { WorkspaceDraftTarget } from '../../utils/workspace-navigation'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { useTheme } from '../../hooks/use-theme'
import { viewTarget } from '../../hooks/use-workspace-views'
import { decodeWorkspaceView } from '../../workspace/workspace-view'
import { useWorkspaceChrome } from './workspace-chrome'

type Props = {
  root: string
  persistence: ReturnType<typeof createEditorPersistence>
  active(): boolean
  save(): void
  recover(target: WorkspaceDraftTarget): string | undefined
  close(): void
}
type Choice = { row: WorkspaceViewRow; label: string; target?: WorkspaceDraftTarget }

export function WorkspaceViewsScreen({ root, persistence, active, save, recover, close }: Props) {
  const theme = useTheme(), { t, selected } = useWorkspaceChrome()
  const { terminalHeight } = useTerminalDimensions()
  const [items, setItems] = useState<Choice[]>([])
  const [index, setIndex] = useState(0)
  const [message, setMessage] = useState('')
  const [discard, setDiscard] = useState<Choice>()
  const armed = useRef<Choice | undefined>(undefined)
  const refresh = () => {
    const rows = persistence.listWorkspaceViews().map(row => {
      try {
        const view = decodeWorkspaceView(row.content, root)
        const label = t('{0} · {1} tabs · {2} chars · {3} attachments · {4}', new Date(view.at).toISOString().slice(0, 19),
          view.tabs.length, view.draft.input.text.length, view.draft.attachments.length, view.chatId)
        return { row, label, target: viewTarget(view, row) }
      } catch { return { row, label: t('Unavailable workspace record') } }
    })
    setItems(rows); setIndex(0); setDiscard(undefined)
  }
  useEffect(() => {
    let live = true
    void persistence.initializeRecovery().then(() => { if (live) refresh() }).catch(() => { if (live) setMessage(t('Private storage unavailable.')) })
    return () => { live = false }
  }, [persistence])
  useEffect(() => { armed.current = discard; return () => { armed.current = undefined } }, [discard])
  const item = items[index]
  useKeyboard(key => {
    if (!active() || key.ctrl || key.meta || key.option || key.defaultPrevented) return
    key.preventDefault(); key.stopPropagation()
    try {
      if (key.name === 'escape') { if (discard) setDiscard(undefined); else close(); return }
      if (discard) {
        if (key.name === 'y' && armed.current === item && discard === item) {
          armed.current = undefined; persistence.discardWorkspaceView(discard.row); refresh(); setMessage(t('View removed. Editor recovery is unchanged.'))
        }
        return
      }
      if (key.name === 'r') { refresh(); setMessage('') }
      if (key.name === 's') { save(); refresh(); setMessage(t('Workspace view saved.')) }
      if (key.name === 'x' && item) setDiscard(item)
      if (key.name === 'up' || key.name === 'down') setIndex(i => Math.max(0, Math.min(items.length - 1, i + (key.name === 'up' ? -1 : 1))))
      if ((key.name === 'return' || key.name === 'enter') && item?.target) {
        if (!persistence.listWorkspaceViews().some(row => row.id === item.row.id && row.revision === item.row.revision)) throw new Error()
        setMessage(recover(item.target) ?? '')
      }
    } catch { setDiscard(undefined); setMessage(t('View changed or unavailable. Check recovery limits and refresh.')) }
  })
  const count = Math.max(1, terminalHeight - 9), start = Math.max(0, index - count + 1)
  return <box flexDirection="column" paddingX={1} width="100%" height="100%" backgroundColor={theme.surface}>
    <text fg={theme.primary}>{t('Saved workspace views')}</text>
    <text>{t('Enter Restore · S Save view · R Refresh · X Remove · Esc Back')}</text>
    <text fg={theme.muted}>{t('Restores private drafts and tabs. No commands or prompts run.')}</text>
    {!items.length && <text>{t('No saved views in this worktree.')}</text>}
    {items.slice(start, start + count).map((entry, offset) => <text key={entry.row.id} wrapMode="none"
      onMouseDown={() => { if (active() && !discard) setIndex(start + offset) }} fg={entry === item ? theme.primary : theme.foreground}>
      {entry === item ? selected : ' '} {entry.label}
    </text>)}
    {discard && <text fg={theme.warning}>{t('Remove this view and its unsent draft? Y Confirm · Esc Cancel')}</text>}
    {!!message && <text fg={theme.warning}>{message}</text>}
  </box>
}
