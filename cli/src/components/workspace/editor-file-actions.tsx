import React, { useState } from 'react'
import { useKeyboard } from '@opentui/react'
import type { EditorServices } from './editor-pane'
import { sameWorkspaceMutationBasis } from '../../workspace/workspace-files'
import type { WorkspaceMutationBasis } from '../../workspace/workspace-files'
import type { EditorTabs } from '../../editor/editor-tabs'
import { MultilineInput } from '../multiline-input'
import { Button } from '../button'
import { createTextPasteHandler } from '../../utils/strings'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'

export function EditorFileActions({ tabs, path, services, isInputActive, onClose, onOpen, onRemoved }: {
  tabs: EditorTabs; path?: string; services: EditorServices; isInputActive(): boolean
  onClose(): void; onOpen(path: string): void; onRemoved(path: string): void
}) {
  const theme = useTheme()
  const [kind, setKind] = useState<'create' | 'saveAs' | 'move' | 'delete'>('create')
  const [value, setValue] = useState({ text: '', cursorPosition: 0 })
  const [notice, setNotice] = useState('Choose an operation, enter a relative path, then preview.')
  const [proposal, setProposal] = useState<{ path: string; destination: string; text: string; version: number; beforeHash: string; buffer: unknown; expectedIdentity?: WorkspaceMutationBasis }>()
  const [busy, setBusy] = useState(false)
  const tab = path ? tabs.entries.get(path) : undefined
  const preview = () => {
    if (!isInputActive()) return
    const state = tab?.buffer.snapshot()
    if (kind !== 'create' && (!state || tab?.limited)) { setNotice('Open a complete file first.'); return }
    if ((kind === 'move' || kind === 'delete') && state?.dirty) { setNotice('Save the modified source before moving or deleting it.'); return }
    if ((kind === 'move' || kind === 'delete') && (!state?.mutationBasis || state.conflict)) { setNotice('Reopen or resolve changes to the source before previewing this operation.'); return }
    if (kind === 'delete' && value.text !== path) { setNotice('Type the exact source path to confirm deletion. Recovery is retained.'); return }
    if (kind !== 'delete' && !value.text.trim()) { setNotice('Enter the relative destination path. Parent directories must exist.'); return }
    setProposal({ path: path ?? value.text, destination: value.text, text: kind === 'create' ? '' : state!.text, version: state?.version ?? 0, beforeHash: state?.baseHash ?? '', buffer: tab?.buffer,
      expectedIdentity: state?.mutationBasis })
    setNotice(`Preview ${kind}: ${kind === 'create' ? value.text : path}${kind === 'move' || kind === 'saveAs' ? ` → ${value.text}` : ''} · explicit Apply required`)
  }
  const apply = async () => {
    if (!proposal || !isInputActive() || busy) return
    const current = path ? tabs.entries.get(path) : undefined
    const basis = current?.buffer.snapshot()
    if (kind !== 'create' && (current?.buffer !== proposal.buffer || basis?.version !== proposal.version ||
      basis.baseHash !== proposal.beforeHash || !sameWorkspaceMutationBasis(basis.mutationBasis, proposal.expectedIdentity) ||
      ((kind === 'move' || kind === 'delete') && basis.conflict))) {
      setProposal(undefined); setNotice('Source buffer or disk basis changed; preview again.'); return
    }
    setBusy(true)
    try {
      const p = services.persistence
      const result = kind === 'create' ? await p.createFile?.({ path: proposal.destination, text: '' })
        : kind === 'saveAs' ? await p.saveAs?.({ path: proposal.destination, text: proposal.text })
        : kind === 'move' ? await p.moveFile?.({ path: proposal.path, destination: proposal.destination, beforeHash: proposal.beforeHash, expectedIdentity: proposal.expectedIdentity })
        : await p.deleteFile?.({ path: proposal.path, beforeHash: proposal.beforeHash, expectedIdentity: proposal.expectedIdentity })
      if (!result || result.status !== 'saved') { setNotice(result ? result.message : 'File operation unavailable on this host.'); setProposal(undefined); return }
      if (kind === 'move' || kind === 'delete') onRemoved(proposal.path)
      setProposal(undefined); onClose()
      if (kind !== 'delete') onOpen(proposal.destination)
    } catch (error) { setNotice(String(error)) } finally { setBusy(false) }
  }
  useKeyboard(event => {
    if (!isInputActive() || event.defaultPrevented) return
    if (event.name === 'escape' && !busy) { if (proposal) setProposal(undefined); else onClose() }
    else if (proposal && !busy && event.name === 'y' && !event.ctrl && !event.meta && !event.option) { void apply() }
    else if (event.name === 'tab' && !busy) { const kinds = ['create', 'saveAs', 'move', 'delete'] as const; setKind(kinds[(kinds.indexOf(kind) + (event.shift ? 3 : 1)) % 4]!); setProposal(undefined) }
    else return
    event.preventDefault()
  })
  return <box width="100%" height="100%" backgroundColor={theme.surface} padding={1} flexDirection="column">
    <text fg={theme.primary}>File operations · {path ?? 'workspace'}</text>
    <text>Tab chooses operation · Enter previews · Y applies · Esc Back. New creates an empty file; destinations never overwrite.</text>
    <box flexDirection="row" gap={2}>{(['create', 'saveAs', 'move', 'delete'] as const).map(action => <Button key={action} focusable={false} onClick={() => { if (isInputActive() && !busy) { setKind(action); setProposal(undefined) } }}><text fg={kind === action ? theme.primary : theme.link}>{action === 'create' ? 'New' : action === 'saveAs' ? 'Save As' : action === 'move' ? 'Move/Rename' : 'Delete'}</text></Button>)}</box>
    <MultilineInput value={value.text} cursorPosition={value.cursorPosition} focused={isInputActive() && !busy && !proposal} isInputActive={() => isInputActive() && !busy && !proposal} onChange={next => { setValue(next); setProposal(undefined) }} onPaste={createTextPasteHandler(value.text, value.cursorPosition, setValue)} onSubmit={preview} onKeyIntercept={event => ['escape', 'tab'].includes(event.name)} placeholder={kind === 'delete' ? 'Exact source path to confirm delete' : 'Relative destination path'} minHeight={1} maxHeight={2} />
    <text fg={theme.warning}>{cleanActivityText(notice)}</text>
    {proposal && <text>Content: {Buffer.byteLength(proposal.text)} bytes · recovery retained · verified disk mutation</text>}
    <box flexDirection="row" gap={2}><Button focusable={false} onClick={() => { if (!busy) preview() }}><text>Preview</text></Button>{proposal && <Button focusable={false} onClick={() => { void apply() }}><text>Apply {kind}</text></Button>}<Button focusable={false} onClick={() => { if (isInputActive() && !busy) onClose() }}><text>Back</text></Button></box>
  </box>
}
