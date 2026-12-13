import React, { useEffect, useRef, useState } from 'react'
import { useKeyboard } from '@opentui/react'
import type { EditorBuffer } from '../../editor/editor-buffer'
import { prepareWorkspaceEdits, type PreparedWorkspaceEdits } from '../../editor/editor-workspace-edits'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'
import { createTextPasteHandler } from '../../utils/strings'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'

export function EditorReplacePanel({ buffer, isInputActive, onClose, onApplied }: {
  buffer: EditorBuffer; isInputActive(): boolean; onClose(): void; onApplied(): void
}) {
  const theme = useTheme()
  const { t, separator } = useWorkspaceChrome()
  const liveBuffer = useRef(buffer); liveBuffer.current = buffer
  const [query, setQuery] = useState({ text: '', cursorPosition: 0 })
  const [replacement, setReplacement] = useState({ text: '', cursorPosition: 0 })
  const [field, setField] = useState<'query' | 'replacement'>('query')
  const fieldRef = useRef(field); fieldRef.current = field
  const [preview, setPreview] = useState<PreparedWorkspaceEdits>()
  const [notice, setNotice] = useState(t('Literal replacement · Tab changes field · Enter previews all · Y applies preview'))
  const build = (all: boolean) => {
    const basis = buffer.snapshot(), edits: { start: number; end: number; text: string }[] = []
    if (!query.text) { setNotice(t('Enter literal text to replace.')); return }
    let from = all ? 0 : basis.selections[0]?.head ?? 0
    for (;;) {
      const match = buffer.find(query.text, from)
      if (!match) break
      edits.push({ ...match, text: replacement.text })
      from = match.end
      if (!all || edits.length >= 10000) break
    }
    const plan = prepareWorkspaceEdits([{ path: basis.path, buffer, expectedVersion: basis.version, edits }], { get: path => liveBuffer.current === buffer && path === basis.path ? { buffer } : undefined })
    setPreview(plan)
    setNotice(plan ? t(edits.length === 1 ? '{0} replacement' : '{0} replacements', edits.length) + separator + t('Y apply to buffer · Esc cancel') : t('No change, no match, or edit budget exceeded.'))
  }
  useEffect(() => { setPreview(undefined) }, [buffer])
  const apply = () => {
    if (!preview?.apply()) { setPreview(undefined); setNotice(t('Preview is stale. Preview again before applying.')); return }
    setPreview(undefined); onApplied(); setNotice(t('Replacements applied · Ctrl+Z undoes in the buffer · save separately'))
  }
  useKeyboard(event => {
    if (!isInputActive() || event.defaultPrevented) return
    if (event.name === 'escape') { if (preview) setPreview(undefined); else onClose() }
    else if (event.name === 'tab') { const next = fieldRef.current === 'query' ? 'replacement' : 'query'; fieldRef.current = next; setField(next) }
    else if (preview && event.name === 'y' && !event.ctrl && !event.meta && !event.option) apply()
    else return
    event.preventDefault()
  })
  const input = (kind: 'query' | 'replacement', value: typeof query, change: typeof setQuery) => <MultilineInput value={value.text} cursorPosition={value.cursorPosition} focused={!preview && field === kind && isInputActive()} isInputActive={() => !preview && field === kind && isInputActive()} onChange={next => { change(next); setPreview(undefined) }} onPaste={createTextPasteHandler(value.text, value.cursorPosition, next => { change(next); setPreview(undefined) })} onSubmit={() => build(true)} onKeyIntercept={event => ['escape', 'tab'].includes(event.name)} placeholder={t(kind === 'query' ? 'Find literal text' : 'Replacement (empty deletes matches)')} minHeight={1} maxHeight={3} />
  return <box flexDirection="column" width="100%" height="100%" backgroundColor={theme.surface} padding={1}>
    <text fg={theme.primary}>{t('Replace in current buffer')}</text>
    <text>{cleanActivityText(notice)}</text>
    {input('query', query, setQuery)}{input('replacement', replacement, setReplacement)}
    <box flexDirection="row" gap={2}>
      <Button focusable={false} onClick={() => { if (isInputActive()) build(false) }}><text>{t('Preview next')}</text></Button>
      <Button focusable={false} onClick={() => { if (isInputActive()) build(true) }}><text>{t('Preview all')}</text></Button>
      {preview && <Button focusable={false} onClick={() => { if (isInputActive()) apply() }}><text>{t('Apply · Y')}</text></Button>}
      <Button focusable={false} onClick={() => { if (isInputActive()) onClose() }}><text>{t('Back')}</text></Button>
    </box>
    {preview?.documents.map(doc => <box key={doc.path} flexDirection="column" maxHeight={10} overflow="hidden"><text fg={theme.primary}>{doc.path}{separator}{t('unsaved preview')}</text><text fg={theme.error}>{cleanActivityText(doc.before.slice(0, 1000))}</text><text fg={theme.success}>{cleanActivityText(doc.after.slice(0, 1000))}</text></box>)}
  </box>
}
