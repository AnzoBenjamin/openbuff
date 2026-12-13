import { useKeyboard } from '@opentui/react'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createHash } from 'node:crypto'

import { EditorBuffer } from '../../editor/editor-buffer'
import type { EditorServices } from './editor-pane'
import type { WorkspaceChangeEntry } from '../../workspace/workspace-git'
import type { WorkspaceGitMergePort, WorkspaceMergeCapture } from '../../workspace/workspace-git-merge'
import { useTheme } from '../../hooks/use-theme'
import { cleanActivityText } from '../../utils/agent-activity'
import { sliceTextCells } from '../../utils/text-boundaries'
import { createTextDocument, type OutputDocument } from '../../utils/output-document'
import { createTextPasteHandler } from '../../utils/strings'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'
import { MultilineInput } from '../multiline-input'

type Choices = Readonly<Record<string, string>>
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const render = (capture: WorkspaceMergeCapture, choices: Choices) => capture.document.parts.map(part =>
  part.kind === 'text' ? part.text : choices[part.id] ?? part.original).join('')

/** The result has one recoverable buffer; choosing a side does not write or stage. */
export function WorkspaceMergeEditor({ port, entry, services, width, height, active, lifecycleActive, onInspect, onClose, onSaved }: {
  port: WorkspaceGitMergePort; entry: WorkspaceChangeEntry; services: EditorServices
  width: number; height: number; active(): boolean; lifecycleActive?(): boolean; onInspect?(document: OutputDocument): void; onClose(): void; onSaved(): void
}) {
  const { t, asciiFallback } = useWorkspaceChrome()
  const theme = useTheme()
  const [capture, setCapture] = useState<WorkspaceMergeCapture>(), [notice, setNotice] = useState(t('Loading exact index stages and worktree…'))
  const selectedBlock = useRef(0)
  const [selected, setSelected] = useState(0), [source, setSource] = useState<'base' | 'ours' | 'theirs' | 'result'>('result')
  const [offset, setOffset] = useState(0), [, redraw] = useState(0), [editing, setEditing] = useState(false)
  const [input, setInput] = useState({ text: '', cursorPosition: 0, lastEditDueToNav: false })
  const inputRef = useRef(input)
  const alive = useRef(false), request = useRef<AbortController | undefined>(undefined), liveActive = useRef(active)
  const buffer = useRef<EditorBuffer | undefined>(undefined), currentCapture = useRef<WorkspaceMergeCapture | undefined>(undefined)
  const choices = useRef<Choices>({}), past = useRef<Choices[]>([]), future = useRef<Choices[]>([])
  const liveLifecycleActive = useRef(lifecycleActive); liveLifecycleActive.current = lifecycleActive
  const editBefore = useRef<Choices | undefined>(undefined)
  const editRef = useRef(false), saved = useRef(false)
  const owns = () => alive.current && liveActive.current()
  liveActive.current = active
  const conflicts = capture?.document.parts.filter(part => part.kind === 'conflict') ?? []
  const conflict = conflicts[selected]
  const chosenConflict = () => currentCapture.current?.document.parts.filter(part => part.kind === 'conflict')[selectedBlock.current]
  const unresolved = conflicts.filter(part => choices.current[part.id] === undefined).length
  const fit = (text: string, cells = width - 2) => sliceTextCells(cleanActivityText(text.replace(/\r/g, asciiFallback ? '\\r' : '␍')).replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' '), 0, Math.max(1, cells))
  const track = () => {
    if (buffer.current) services.lifecycle?.track(buffer.current.snapshot())
    redraw(n => n + 1)
  }
  const apply = (next: Choices, direction: 'edit' | 'undo' | 'redo' = 'edit'): boolean => {
    const current = currentCapture.current, draft = buffer.current
    if (!owns() || request.current || saved.current || !current || !draft) return false
    const text = render(current, next), before = draft.snapshot()
    try {
      const prepared = text !== before.text ? draft.prepareEdits([{ start: 0, end: draft.length, text }], draft.currentVersion) : undefined
      if (text !== before.text && !prepared) throw new Error('Result exceeded the bounded merge buffer or undo limit.')
      const state = { ...before, text, version: before.version + Number(!!prepared), dirty: text !== before.baseText }
      if (services.lifecycle) services.lifecycle.journalBatch([state])
      else if (services.persistence.enqueueRecoveryBatch) services.persistence.enqueueRecoveryBatch([state])
      else throw new Error('Durable merge recovery is unavailable.')
      if (prepared && !prepared.commit()) throw new Error('The merge result changed before apply.')
      if (direction === 'edit') { past.current.push(choices.current); future.current = [] }
      choices.current = next; track(); setNotice(t('Result updated in memory. Save writes only the worktree; index remains conflicted.')); return true
    } catch (error) { setNotice(String(error)); return false }
  }
  const choose = (side: 'base' | 'ours' | 'theirs' | 'both') => {
    const conflict = chosenConflict()
    if (!conflict || editRef.current) return
    apply({ ...choices.current, [conflict.id]: side === 'both' ? conflict.ours + conflict.theirs : conflict[side] })
  }
  const saveRef = useRef<(fromLifecycle?: boolean) => Promise<boolean>>(async () => false)
  saveRef.current = async (fromLifecycle = false) => {
    const current = currentCapture.current, draft = buffer.current
    const saveOwned = () => owns() || !!(fromLifecycle && alive.current && liveLifecycleActive.current?.() && services.lifecycle?.getSnapshot().busy && services.lifecycle.getSnapshot().paths.includes(entry.path))
    if (!saveOwned() || request.current || saved.current || !current || !draft || editRef.current) return false
    if (current.document.parts.some(part => part.kind === 'conflict' && choices.current[part.id] === undefined)) {
      setNotice(t('Choose or edit a result for every conflict before saving.')); return false
    }
    const controller = new AbortController(); request.current = controller
    const state = draft.snapshot(); setNotice(t('Revalidating Git stages and saving exact worktree bytes…'))
    try {
      const result = await port.save(current, state.text, controller.signal,
        () => saveOwned() && request.current === controller && !controller.signal.aborted && draft.currentVersion === state.version)
      if (!alive.current || request.current !== controller) return false
      if (result.status !== 'saved') { setNotice(result.message); return false }
      draft.markSaved({ version: state.version, text: state.text, hash: hash(state.text), mutationBasis: result.mutationBasis })
      saved.current = true; track(); onSaved()
      setNotice(t('Worktree saved. Index remains unchanged. Review the result, then stage separately.')); return true
    } catch (error) { if (alive.current) setNotice(String(error)); return false }
    finally { if (request.current === controller) request.current = undefined }
  }
  useEffect(() => {
    alive.current = true; saved.current = false; choices.current = {}; past.current = []; future.current = []
    const controller = new AbortController(); request.current = controller
    void port.capture(entry, controller.signal).then(value => {
      if (!owns() || controller.signal.aborted || request.current !== controller) return
      currentCapture.current = value
      buffer.current = new EditorBuffer({ path: value.path, text: value.result.text, baseHash: hash(value.result.text), mutationBasis: value.result.mutationBasis })
      setCapture(value); setNotice(t('Choose each conflict by its numbered block. Sources are captured; no changes staged.'))
    }).catch(error => { if (alive.current && request.current === controller) setNotice(String(error)) })
      .finally(() => { if (request.current === controller) request.current = undefined })
    return () => { alive.current = false; controller.abort(); request.current?.abort(); request.current = undefined }
  }, [port, entry])
  useEffect(() => {
    if (!capture || !services.lifecycle || !buffer.current) return
    return services.lifecycle.register(capture.path, { snapshot: () => buffer.current!.snapshot(), save: () => saveRef.current(true) })
  }, [capture, services])
  useLayoutEffect(() => { if (!owns() && !(services.lifecycle?.getSnapshot().busy && liveLifecycleActive.current?.())) request.current?.abort() })
  const close = () => {
    if (!owns()) return
    if (request.current) { request.current.abort(); setNotice(t('Cancellation requested. Waiting for the outcome…')); return }
    if (editRef.current) { editRef.current = false; setEditing(false); return }
    if (buffer.current?.snapshot().dirty) {
      if (services.lifecycle) services.lifecycle.request('Close merge result', onClose, [entry.path])
      else setNotice('Save the result before closing; the recovery lifecycle is unavailable.')
    } else onClose()
  }
  const beginEdit = () => {
    const conflict = chosenConflict()
    if (!owns() || request.current || saved.current || editRef.current || !conflict) return
    const text = choices.current[conflict.id] ?? conflict.ours
    editBefore.current = choices.current
    inputRef.current = { text, cursorPosition: text.length, lastEditDueToNav: false }
    setInput(inputRef.current); editRef.current = true; setEditing(true)
  }
  const changeInput = (value: typeof input) => {
    const conflict = chosenConflict()
    if (!owns() || !editRef.current || request.current || !conflict) return
    if (Buffer.byteLength(value.text) > 256 * 1024) { setNotice('Custom merge result exceeds 256 KiB.'); return }
    const next = { ...choices.current, [conflict.id]: value.text }
    if (choices.current[conflict.id] !== value.text) apply(next)
    if (currentCapture.current && buffer.current?.snapshot().text === render(currentCapture.current, next)) { inputRef.current = value; setInput(value) }
  }
  const cancelEdit = () => {
    if (!owns()) return
    if (editBefore.current) apply(editBefore.current)
    editRef.current = false; setEditing(false)
  }
  const submitEdit = () => {
    const conflict = chosenConflict()
    if (!owns() || !conflict) return
    apply({ ...choices.current, [conflict.id]: inputRef.current.text }); editRef.current = false; setEditing(false)
  }
  useKeyboard(event => {
    if (!owns() || event.defaultPrevented || event.meta || event.option) return
    if (editRef.current) return
    if (event.name === 'escape') close()
    else if (request.current) return
    else if (event.ctrl && event.name === 's') void saveRef.current()
    else if (!event.ctrl && ['o', 't', 'b', 'a'].includes(event.name)) choose(({ o: 'ours', t: 'theirs', b: 'base', a: 'both' } as const)[event.name as 'o'])
    else if (event.ctrl && ['z', 'y'].includes(event.name)) {
      const from = event.name === 'z' ? past : future, to = event.name === 'z' ? future : past
      const next = from.current.at(-1), previous = choices.current
      if (next && apply(next, event.name === 'z' ? 'undo' : 'redo')) { from.current.pop(); to.current.push(previous) }
    } else if (!event.ctrl && event.name === 'e') beginEdit()
    else if (!event.ctrl && ['n', 'p'].includes(event.name)) { selectedBlock.current = Math.max(0, Math.min(conflicts.length - 1, selectedBlock.current + (event.name === 'n' ? 1 : -1))); setSelected(selectedBlock.current); setOffset(0) }
    else if (!event.ctrl && event.name === 'tab') { setSource(side => ({ base: 'ours', ours: 'theirs', theirs: 'result', result: 'base' } as const)[side]); setOffset(0) }
    else if (!event.ctrl && ['up', 'down', 'pageup', 'pagedown'].includes(event.name)) setOffset(i => Math.max(0, Math.min(100_000, i + (event.name === 'up' || event.name === 'pageup' ? -1 : 1) * (event.name.startsWith('page') ? Math.max(1, height - 8) : 1))))
    else return
    event.preventDefault()
  })
  const page = Math.max(1, height - 8)
  const pane = (label: string, text: string, cells: number) => {
    const lines = text.split('\n'), start = Math.min(offset, Math.max(0, lines.length - page))
    return <box flexDirection="column" width={cells} minWidth={0} overflow="hidden"><text fg={theme.primary} wrapMode="none">{fit(t(label), cells)}</text>{lines.slice(start, start + page).map((line, i) => <text key={start + i} wrapMode="none">{fit(`${start + i + 1} ${line}`, cells)}</text>)}</box>
  }
  return <box width="100%" height="100%" flexDirection="column" paddingLeft={1} paddingRight={1} backgroundColor={theme.surface}>
    <text fg={theme.primary} wrapMode="none">{fit(t('Three-way merge · {0} · block {1}/{2} · {3} unresolved', entry.path, selected + 1, conflicts.length, unresolved))}</text>
    <text fg={theme.muted} wrapMode="none">{fit(t(editing ? 'Edit this block’s exact result · Ctrl+Enter Apply · Esc Cancel edit' : 'N/P Block · O Ours · T Theirs · B Base · A Both · E Edit · Tab View · Ctrl+Z/Y Undo/Redo'))}</text>
    <text fg={theme.warning} wrapMode="none">{fit(notice)}</text>
    {capture && conflict && (editing ? <MultilineInput value={input.text} cursorPosition={input.cursorPosition}
      focused={owns()} isInputActive={() => owns() && editRef.current && !request.current}
      onChange={changeInput}
      onPaste={createTextPasteHandler(input.text, input.cursorPosition, changeInput)}
      onSubmit={() => { if (!owns()) return; const value = inputRef.current, at = value.cursorPosition; changeInput({ ...value, text: value.text.slice(0, at) + '\n' + value.text.slice(at), cursorPosition: at + 1 }) }}
      onKeyIntercept={event => { if (event.name === 'escape') { cancelEdit(); return true }; if (event.ctrl && ['return', 'enter'].includes(event.name)) { submitEdit(); return true }; return false }} minHeight={1} maxHeight={page} />
      : width >= 120 ? <box flexDirection="row" gap={1} flexGrow={1} minHeight={0}>
        {pane('BASE', conflict.base, Math.floor((width - 5) / 4))}{pane('OURS', conflict.ours, Math.floor((width - 5) / 4))}{pane('THEIRS', conflict.theirs, Math.floor((width - 5) / 4))}{pane('RESULT', choices.current[conflict.id] ?? conflict.original, Math.floor((width - 5) / 4))}
      </box> : <box flexGrow={1} minHeight={0}>{pane(source.toUpperCase(), source === 'result' ? choices.current[conflict.id] ?? conflict.original : conflict[source], width - 2)}</box>)}
    <box flexDirection="row" gap={2} flexShrink={0}>
      <Button focusable={false} isInputActive={owns} onClick={close}><text>{t('Back')}</text></Button>
      {width >= 100 && <><Button focusable={false} isInputActive={owns} onClick={() => choose('ours')}><text>{t('Ours')}</text></Button>
      <Button focusable={false} isInputActive={owns} onClick={() => choose('theirs')}><text>{t('Theirs')}</text></Button>
      <Button focusable={false} isInputActive={owns} onClick={beginEdit}><text>{t('Edit result')}</text></Button></>}
      {onInspect && <Button focusable={false} isInputActive={owns} onClick={() => { const current = currentCapture.current, draft = buffer.current; if (owns() && current && draft) onInspect(createTextDocument({ id: `merge-result:${current.id}:${draft.currentVersion}`, title: `Merge result · ${entry.path}`, text: draft.snapshot().text, notice: `Captured result buffer ${draft.currentVersion} · ${unresolved} unresolved · no staging authority` })) }}><text>{t('Inspect result')}</text></Button>}
      <Button focusable={false} isInputActive={owns} onClick={() => { void saveRef.current() }}><text>{t('Save worktree · Ctrl+S')}</text></Button>
    </box>
  </box>
}
