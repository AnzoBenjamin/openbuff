import React, { useSyncExternalStore } from 'react'
import { useKeyboard } from '@opentui/react'
import { Button } from '../components/button'
import { useTheme } from '../hooks/use-theme'
import { cleanActivityText } from '../utils/agent-activity'
import type { EditorLifecycle } from './editor-lifecycle'

export function EditorLifecyclePrompt({ lifecycle, blocked = false }: { lifecycle: EditorLifecycle; blocked?: boolean }) {
  const view = useSyncExternalStore(lifecycle.subscribe, lifecycle.getSnapshot)
  const theme = useTheme()
  const choose = (choice: 'save' | 'keep' | 'cancel') => {
    if (!blocked) void lifecycle.choose(choice)
  }
  useKeyboard(event => {
    if (!view.label || blocked || event.defaultPrevented) return
    // Own every key while a disposition is pending, including Ctrl+C.
    event.preventDefault(); event.stopPropagation()
    if (event.name === 'escape' || event.name === 'c') choose('cancel')
    else if (event.name === 's') choose('save')
    else if (event.name === 'k') choose('keep')
  })
  if (!view.label || blocked) return null
  return <box style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', zIndex: 350,
    backgroundColor: theme.surface, padding: 1, flexDirection: 'column' }}>
    <text fg={theme.primary}>Modified editor buffers · {view.label}</text>
    <text fg={theme.foreground}>{view.paths.map(cleanActivityText).join(', ')}</text>
    <text fg={theme.muted}>Save writes the verified disk basis. Keep recovery preserves drafts for the next visit.</text>
    {view.error && <text fg={theme.foreground}>{cleanActivityText(view.error)}</text>}
    {view.busy ? <text fg={theme.muted}>Preserving drafts…</text> : <box flexDirection="row" gap={2}>
      <Button onClick={() => choose('save')}><text fg={theme.primary}>S Save</text></Button>
      <Button onClick={() => choose('keep')}><text fg={theme.primary}>K Keep recovery</text></Button>
      <Button onClick={() => choose('cancel')}><text fg={theme.primary}>C Cancel</text></Button>
    </box>}
  </box>
}
