import React, { useState } from 'react'
import { useKeyboard } from '@opentui/react'
import type { EditorRecoverySnapshot } from '../../editor/editor-persistence'
import { useTheme } from '../../hooks/use-theme'
import { useTerminalDimensions } from '../../hooks/use-terminal-dimensions'
import { sliceTextCells } from '../../utils/text-boundaries'
import { cleanActivityText } from '../../utils/agent-activity'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

/** Recovery records are inert text. Opening one never writes or replays an action. */
export function EditorRecoveryScreen({ records, isInputActive, onOpen, onClose }: {
  records: readonly EditorRecoverySnapshot[]; isInputActive(): boolean
  onOpen(record: EditorRecoverySnapshot): void; onClose(): void
}) {
  const theme = useTheme(), { terminalWidth, terminalHeight } = useTerminalDimensions()
  const { t, selected, separator } = useWorkspaceChrome()
  const [index, setIndex] = useState(0)
  const open = () => { if (isInputActive() && records[index]) onOpen(records[index]!) }
  useKeyboard(event => {
    if (!isInputActive() || event.defaultPrevented) return
    if (event.name === 'escape') onClose()
    else if (event.name === 'up' || event.name === 'down') setIndex(value => Math.max(0, Math.min(records.length - 1, value + (event.name === 'up' ? -1 : 1))))
    else if (event.name === 'return' || event.name === 'enter') open()
    else return
    event.preventDefault()
  })
  const count = Math.max(1, terminalHeight - 7), start = Math.max(0, index - count + 1)
  return <box width="100%" height="100%" backgroundColor={theme.surface} padding={1} flexDirection="column">
    <text fg={theme.primary}>{t('Recover editor drafts · {0} available', records.length)}</text>
    <text>{t('↑↓ Choose · Enter Open draft · Esc Back')}</text>
    <text>{t('Opening restores a buffer for inspection. Saving separately verifies the current disk basis.')}</text>
    {records.slice(start, start + count).map((record, i) => <text key={`${start + i}:${record.path}`} fg={start + i === index ? theme.primary : theme.foreground} wrapMode="none">{sliceTextCells(`${start + i === index ? selected : ' '} ${cleanActivityText(record.path)}${separator}${t('{0} bytes', Buffer.byteLength(record.text))}`, 0, terminalWidth - 2)}</text>)}
    <Button focusable={false} onClick={open}><text>{t('Open selected draft')}</text></Button>
    <Button focusable={false} onClick={() => { if (isInputActive()) onClose() }}><text>{t('Back')}</text></Button>
  </box>
}
