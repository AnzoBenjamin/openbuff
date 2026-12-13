import React, { useLayoutEffect, useRef, useState } from 'react'
import type { KeyEvent } from '@opentui/core'
import { createHash } from 'node:crypto'
import { EditorBuffer } from '../../editor/editor-buffer'
import type { EditorTabs, EditorTab } from '../../editor/editor-tabs'
import type { WorkspaceFilesPort } from '../../workspace/workspace-files'
import type { EditorProblemPublication, WorkspaceProblems } from '../../workspace/workspace-problems'
import type { EditorLanguagePort } from './editor-pane'
import { formatChangePreview } from '../../editor/editor-preview'
import { completionChoices, formatChoice, languageDiagnostics, languageLocations, renameChoice, codeActionChoices, languagePositionOffset, type LanguageDocumentVersion, type LanguageWorkspaceChoice } from '../../editor/editor-language-actions'
import { prepareWorkspaceEdits, type PreparedWorkspaceEdits } from '../../editor/editor-workspace-edits'
import { editorTabsSlotSource } from '../../editor/editor-project-edits'
import { sliceTextCells } from '../../utils/text-boundaries'
import { cleanActivityText } from '../../utils/agent-activity'
import { useTheme } from '../../hooks/use-theme'
import { useOutputReaderStore } from '../../state/output-reader-store'
import { createTextDocument } from '../../utils/output-document'
import { useWorkspaceChrome } from './workspace-chrome'
import { Button } from '../button'

type Action = Parameters<EditorLanguagePort['request']>[0]['action']
type Symbol = { name: string; line: number; character: number; depth: number }
type Choice = { label: string; choose(): void | Promise<void> }
type Proposal = { label: string; plan: PreparedWorkspaceEdits; previews: string[] }
type LanguageOwner = { tab: EditorTab; buffer: EditorBuffer; owner: symbol; version: number; text: string; diagnostics?: EditorProblemPublication }
const languageVersionClock = new WeakMap<EditorLanguagePort, number>()
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const symbolsFrom = (value: unknown, depth = 0): Symbol[] => {
  if (!Array.isArray(value) || depth > 32) return []
  const result: Symbol[] = []
  for (const raw of value.slice(0, 1000)) {
    if (!raw || typeof raw !== 'object') continue
    const symbol = raw as { name?: unknown; selectionRange?: { start?: { line?: unknown; character?: unknown } }; range?: { start?: { line?: unknown; character?: unknown } }; children?: unknown }
    const start = symbol.selectionRange?.start ?? symbol.range?.start
    if (typeof symbol.name === 'string' && Number.isSafeInteger(start?.line) && Number.isSafeInteger(start?.character) && (start!.line as number) >= 0 && (start!.character as number) >= 0) result.push({ name: symbol.name, line: start!.line as number, character: start!.character as number, depth })
    result.push(...symbolsFrom(symbol.children, depth + 1))
    if (result.length >= 1000) break
  }
  return result.slice(0, 1000)
}
export function useEditorLanguage(input: {
  root: string; files: WorkspaceFilesPort; tabs: EditorTabs; service?: EditorLanguagePort; problems?: WorkspaceProblems
  current(): EditorTab | undefined; path(): string; enabled(): boolean; canMutate(): boolean; notice(text: string): void
  update(): void; changed(paths: string[]): void; jump(line: number): void; open(path: string, line?: number): void; width: number; height: number
}) {
  const { t, separator, selected: marker } = useWorkspaceChrome()
  const theme = useTheme(), request = useRef<AbortController | undefined>(undefined)
  const live = useRef(input); live.current = input
  const versions = useRef(new Map<string, LanguageOwner>()).current
  const { tabs, service, problems } = input
  const release = (path: string, tracked: LanguageOwner) => {
    versions.delete(path)
    tracked.diagnostics?.retire()
    void service?.releaseDocument?.({ path, owner: tracked.owner }).catch(() => undefined)
  }
  const releaseReplaced = () => {
    for (const [path, tracked] of versions) {
      const tab = tabs.entries.get(path)
      if (tab !== tracked.tab || tab.buffer !== tracked.buffer || tab.limited) release(path, tracked)
    }
  }
  useLayoutEffect(() => {
    const stop = tabs.onClose((path, tab) => {
      const tracked = versions.get(path)
      if (tracked?.tab === tab) release(path, tracked)
    })
    return () => {
      stop()
      request.current?.abort()
      for (const [path, tracked] of versions) release(path, tracked)
    }
  }, [tabs, service, problems])
  // The shared registry can also lose or replace buffers outside this pane.
  useLayoutEffect(() => { releaseReplaced(); problems?.refreshEditor() })
  const [choices, setChoices] = useState<Choice[]>([]), [index, setIndex] = useState(0)
  const [result, setResult] = useState(''), [proposal, setProposal] = useState<Proposal>()
  const [proposalIndex, setProposalIndex] = useState(0)
  const clear = () => { request.current?.abort(); setChoices([]); setIndex(0); setResult(''); setProposal(undefined) }
  const stage = (choice: LanguageWorkspaceChoice) => {
    if (!live.current.canMutate()) { input.notice('Durable recovery is not ready; language edits are disabled.'); return }
    const plan = prepareWorkspaceEdits(choice.documents, editorTabsSlotSource(input.tabs))
    if (!plan) { input.notice('Language edit basis changed or exceeded the edit budget. Request again.'); return }
    setChoices([]); setProposalIndex(0); setResult(''); setProposal({ label: choice.label, plan, previews: plan.documents.map(doc => `${doc.path}\n${formatChangePreview(doc.before, doc.after)}`) })
    input.notice(t('{0} preview · {1} file(s) · Y apply to buffers · save separately', choice.label, plan.documents.length))
  }
  const apply = async () => {
    const currentProposal = proposal
    if (!currentProposal || !live.current.enabled() || !live.current.canMutate()) return
    const controller = new AbortController(); request.current?.abort(); request.current = controller
    try {
      for (const document of currentProposal.plan.documents) {
        const disk = await input.files.readFile(document.path, controller.signal), basis = document.buffer.snapshot()
        if (disk.kind !== 'text' || disk.truncated || disk.text !== basis.baseText || hash(disk.text) !== basis.baseHash) throw new Error(`${document.path}: disk changed; request a fresh preview`)
      }
      if (controller.signal.aborted || !live.current.enabled() || !live.current.canMutate()) return
      if (!currentProposal.plan.apply()) throw new Error('Language preview became stale; request again')
      live.current.changed(currentProposal.plan.documents.map(doc => doc.path))
      setProposal(undefined); setChoices([]); input.notice(t('Language edits applied to buffers · Undo per file · Ctrl+S saves separately'))
    } catch (error) { if (!controller.signal.aborted) { setProposal(undefined); input.notice(error instanceof Error ? error.message : String(error)) } }
  }
  const run = async (action: Action, newName?: string) => {
    const tab = input.current(), service = input.service
    if (!tab || !service) { input.notice('Language service unavailable on this host.'); return }
    if (tab.limited) { input.notice('Language actions require a complete file. Open the full file before requesting symbols or edits.'); return }
    releaseReplaced()
    const capture = (tab: EditorTab, state: ReturnType<EditorBuffer['snapshot']>) => {
      const previous = versions.get(state.path)
      if (previous?.text === state.text) return previous
      const version = Math.max((languageVersionClock.get(service) ?? -1) + 1, state.version)
      languageVersionClock.set(service, version)
      const tracked: LanguageOwner = { tab, buffer: tab.buffer, owner: previous?.owner ?? Symbol(), version, text: state.text, diagnostics: previous?.diagnostics }
      versions.set(state.path, tracked)
      return tracked
    }
    const buffer = tab.buffer, basis = buffer.snapshot(), cursor = basis.selections[0]?.head ?? 0
    const tracked = capture(tab, basis)
    const { version, owner } = tracked
    const capturedOwners = new Map([[basis.path, tracked]])
    const synchronized = new Map<string, LanguageDocumentVersion>([[basis.path, { version, bufferVersion: basis.version, text: basis.text }]])
    const before = basis.text.slice(0, cursor).split(/\r\n|\r|\n/)
    request.current?.abort(); const controller = new AbortController(); request.current = controller
    setChoices([]); setIndex(0); setProposal(undefined); setResult(''); input.notice(t('Language service: {0}…', t(action)))
    const bufferIsCurrent = () => live.current.tabs.entries.get(basis.path) === tab && tab.buffer === buffer && !tab.limited &&
      buffer.currentVersion === basis.version && buffer.snapshot().text === basis.text
    const current = () => !controller.signal.aborted && live.current.current() === tab && bufferIsCurrent() &&
      [...capturedOwners].every(([path, tracked]) => { const tab = live.current.tabs.entries.get(path); return tab === tracked.tab && tab.buffer === tracked.buffer && !tab.limited })
    const publication = action === 'diagnostics' ? problems?.beginEditor({ path: basis.path, revision: version,
      bufferVersion: basis.version, owner, isCurrent: bufferIsCurrent }) : undefined
    if (publication) tracked.diagnostics = publication
    let published = false
    try {
      // Synchronize every other dirty tab before a workspace edit request. Each
      // version remains bound to its exact request-time text and buffer owner.
      const captures: { path: string; text: string; version: number; owner: symbol }[] = []
      if (action === 'rename' || action === 'codeActions') {
        for (const [path, other] of input.tabs.entries) {
          if (other === tab || other.limited) continue
          const state = other.buffer.snapshot(), tracked = capture(other, state)
          capturedOwners.set(path, tracked)
          synchronized.set(path, { version: tracked.version, bufferVersion: state.version, text: state.text })
          captures.push({ path, text: state.text, version: tracked.version, owner: tracked.owner })
        }
      }
      const reply = await service.request({ path: basis.path, text: basis.text, version, owner, action, documents: captures, line: before.length - 1, character: before.at(-1)!.length, ...(newName === undefined ? {} : { newName }) }, controller.signal)
      if (!current() || reply.version !== version) { if (!controller.signal.aborted) input.notice('Language result is outdated. Request it again.'); return }
      if (reply.unavailable) { input.notice(reply.unavailable); return }
      const selected = (label: string, choose: Choice['choose']): Choice => ({ label, choose: () => { if (!current()) { input.notice('Language result is stale. Request again.'); clear(); return }; return choose() } })
      let next: Choice[] = []
      if (action === 'symbols') {
        next = symbolsFrom(reply.result).map(row => selected(`${'  '.repeat(Math.min(8, row.depth))}${row.name}${separator}${row.line + 1}`, () => {
          const offset = languagePositionOffset(basis.text, row)
          if (offset === undefined) { input.notice('Symbol is outside the current document. Request symbols again.'); setChoices([]); return }
          input.jump(row.line); tab.buffer.setSelections([{ anchor: offset, head: offset }]); setChoices([]); input.notice(t('At {0} · line {1}', row.name, row.line + 1))
        }))
      } else if (action === 'format') {
        const choice = formatChoice(reply.result, { ...basis, offset: cursor })
        if (!choice) { input.notice('Formatter returned an overlapping or invalid edit set.'); return }
        stage({ label: 'Formatting', documents: [{ path: basis.path, buffer: tab.buffer, expectedVersion: basis.version, edits: choice.edits }] }); return
      } else if (action === 'completion') {
        next = completionChoices(reply.result, { ...basis, offset: cursor }).map(choice => selected(choice.label, () => stage({ label: `Completion: ${choice.label}`, documents: [{ path: choice.path, buffer: tab.buffer, expectedVersion: choice.expectedVersion, edits: choice.edits }] })))
      } else if (action === 'definition' || action === 'references') {
        next = languageLocations(reply.result, input.root).map(location => selected(`${location.path}:${location.line}`, () => { setChoices([]); input.open(location.path, location.line) }))
      } else if (action === 'diagnostics') {
        if (!live.current.enabled()) return
        const report = reply.result as { items?: unknown; pending?: boolean } | undefined
        if (report?.pending === true) { input.notice('Diagnostics pending. Request them again after the language server publishes.'); return }
        const items = Array.isArray(report) ? report : report?.items
        const diagnostics = languageDiagnostics(report, basis)
        if (Array.isArray(items) && (!items.length || diagnostics.length))
          published = publication?.publish(diagnostics, items.length !== diagnostics.length) ?? false
        next = diagnostics.map(diagnostic => selected(`${diagnostic.line}:${diagnostic.character + 1} ${diagnostic.message}`, () => {
          input.jump(diagnostic.line - 1); tab.buffer.setSelections([{ anchor: diagnostic.start, head: diagnostic.end }]); setChoices([]); input.notice(diagnostic.message)
        }))
      } else if (action === 'rename') {
        const choice = renameChoice(reply.result, input.root, input.tabs, synchronized)
        if (!choice) { input.notice('Rename targets unavailable or stale. Open affected files and request again.'); return }
        stage(choice); return
      } else if (action === 'codeActions') {
        next = codeActionChoices(reply.result, input.root, input.tabs, synchronized).map(choice => selected(choice.label, () => stage(choice)))
      } else { setResult(JSON.stringify(reply.result, null, 2)?.slice(0, 16 * 1024) ?? 'No results.'); input.notice(t('{0} · captured for document version {1}', t(action), basis.version)); return }
      setChoices(next); setIndex(0); input.notice(next.length ? t('{0} {1} · ↑↓ choose · Enter inspect/jump · Esc close', next.length, t(action)) : t('No available {0} for this version.', t(action)))
    } catch (error) { if (!controller.signal.aborted) input.notice(error instanceof Error ? error.message : String(error)) }
    finally { if (!published) publication?.retire() }
  }
  const handle = (event: KeyEvent): boolean => {
    if (!input.enabled()) return false
    if (event.name === 'escape' && (choices.length || result || proposal)) { clear(); input.notice(''); return true }
    if (choices.length) {
      if (event.name === 'up' || event.name === 'down') { setIndex(i => Math.max(0, Math.min(choices.length - 1, i + (event.name === 'up' ? -1 : 1)))); return true }
      if (event.name === 'return' || event.name === 'enter') { void choices[index]?.choose(); return true }
    }
    if (proposal && !event.ctrl && !event.meta && !event.option) {
      if (event.name === 'up' || event.name === 'down') { setProposalIndex(index => Math.max(0, Math.min(proposal.plan.documents.length - 1, index + (event.name === 'up' ? -1 : 1)))); return true }
      if (event.name === 'i') {
        const document = proposal.plan.documents[proposalIndex]
        if (document) useOutputReaderStore.getState().open({ document: createTextDocument({ id: `language-preview:${document.path}:${document.expectedVersion}`, title: `${proposal.label}${separator}${document.path}`, text: `BEFORE\n${document.before}\n\nAFTER\n${document.after}`, notice: 'Captured language proposal · applying requires the original live version and disk basis' }) })
        return true
      }
    }
    if (event.name === 'y' && proposal && !event.ctrl && !event.meta && !event.option) { void apply(); return true }
    return false
  }
  const clean = (text: string) => cleanActivityText(text).replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
  const panel = <>
    {proposal && <box flexDirection="column" maxHeight={Math.max(4, Math.min(12, input.height - 8))} overflow="hidden"><text fg={theme.primary}>{t('{0} preview · Y apply to buffer · I inspect · ↑↓ file · {1}/{2} · Esc cancel', proposal.label, proposalIndex + 1, proposal.plan.documents.length)}</text>{(proposal.previews[proposalIndex] ?? '').split('\n').slice(0, 8).map((line, i) => <text key={i} fg={line.startsWith('+') ? theme.success : line.startsWith('-') ? theme.error : theme.muted} wrapMode="none">{sliceTextCells(clean(line), 0, input.width - 2)}</text>)}<Button focusable={false} onClick={() => { void apply() }}><text>{t('Apply to buffers · Y')}</text></Button></box>}
    {!!choices.length && <box flexDirection="column" maxHeight={8} overflow="hidden">{choices.slice(Math.max(0, index - 4), Math.max(0, index - 4) + 8).map((row, i) => <text key={i} fg={choices[index] === row ? theme.primary : theme.foreground} wrapMode="none">{`${choices[index] === row ? marker : ' '} ${sliceTextCells(clean(row.label), 0, input.width - 2)}`}</text>)}</box>}
    {!!result && <text fg={theme.foreground} wrapMode="word">{sliceTextCells(clean(result), 0, Math.max(60, input.width * 5))}</text>}
  </>
  return { run, handle, clear, panel }
}
