import { createHash } from 'node:crypto'
import { EditorBuffer } from './editor-buffer'
import { sameWorkspaceMutationBasis, type WorkspaceFileSnapshot, type WorkspaceMutationBasis } from '../workspace/workspace-files'

export type EditorTab = {
  buffer: EditorBuffer
  pinned: boolean
  limited: boolean
  /** Capture of the accepted buffer base (or the displayed read-only window). */
  snapshot: WorkspaceFileSnapshot
  /** A full disk capture that has NOT been accepted as the buffer's save basis. */
  observedConflict?: WorkspaceFileSnapshot
  scroll: number
  wrap?: boolean
  startLine: number
  nextOffset: number
}

const isLimited = (disk: WorkspaceFileSnapshot) => disk.truncated || disk.kind !== 'text'
const hashText = (text: string) => createHash('sha256').update(text).digest('hex')
const capturedBuffer = (disk: WorkspaceFileSnapshot) => new EditorBuffer({ path: disk.path, text: disk.text,
  baseHash: hashText(disk.text), mutationBasis: isLimited(disk) ? undefined : disk.mutationBasis })

export function savedEditorSnapshot(path: string, text: string, hash: string, mutationBasis?: WorkspaceMutationBasis): WorkspaceFileSnapshot {
  const byteLength = Buffer.byteLength(text)
  return { path, text, kind: 'text', byteLength, truncated: false, revision: `sha256:${hash}:${byteLength}`, mutationBasis }
}

/** Observation alone must never relabel retained bytes or authorize saving against a replacement. */
export function observeEditorSnapshot(tab: EditorTab, disk: WorkspaceFileSnapshot) {
  if (tab.snapshot.path !== disk.path) throw new Error('Disk observation does not match the open tab')
  if (isLimited(disk) || tab.limited) {
    const base = tab.buffer.snapshot()
    // A verified full buffer can outgrow the browser preview after a save.
    if (!tab.limited && disk.truncated && disk.kind === 'text' && base.mutationBasis &&
      sameWorkspaceMutationBasis(base.mutationBasis, disk.mutationBasis)) return 'unchanged'
    if (base.dirty) return 'retained-dirty'
    if (tab.snapshot === disk || tab.limited && isLimited(disk) && disk.kind === tab.snapshot.kind &&
      disk.fileVersion !== undefined && disk.fileVersion === tab.snapshot.fileVersion) return 'unchanged'
    // A different bounded capture replaces its text AND its source coordinates together.
    tab.buffer = capturedBuffer(disk)
    tab.limited = isLimited(disk); tab.snapshot = disk; tab.observedConflict = undefined
    tab.scroll = 0; tab.startLine = 1; tab.nextOffset = Buffer.byteLength(disk.text)
    return 'reloaded'
  }
  const result = tab.buffer.observeDisk(disk.text, hashText(disk.text), disk.mutationBasis)
  tab.observedConflict = result === 'conflict' ? disk : undefined
  if (result !== 'conflict') tab.snapshot = disk
  return result
}

/** Install the exact observed basis only for a user-confirmed resolution. Neither action writes disk. */
export function resolveEditorConflict(tab: EditorTab, choice: 'use-disk' | 'rebase') {
  const conflict = tab.buffer.snapshot().conflict
  if (!conflict) return false
  const observed = tab.observedConflict
  if (choice === 'use-disk') tab.buffer.useDisk()
  else tab.buffer.rebaseOnDisk()
  tab.snapshot = observed && observed.text === conflict.text && sameWorkspaceMutationBasis(observed.mutationBasis, conflict.mutationBasis)
    ? observed : savedEditorSnapshot(tab.snapshot.path, conflict.text, conflict.hash, conflict.mutationBasis)
  tab.observedConflict = undefined
  return true
}

/** Explicitly retained tabs never make room for a preview. Dirty previews promote. */
export class EditorTabs {
  activePath?: string
  onViewChange?: () => void
  layout?: {
    direction: 'horizontal' | 'vertical'
    ratio: number
    secondary: string
    line: number
    secondFocused?: boolean
    wrap?: boolean
    horizontal?: number
  }
  private readonly closeListeners = new Set<(path: string, tab: EditorTab) => void>()

  constructor(readonly entries = new Map<string, EditorTab>()) {}

  onClose(listener: (path: string, tab: EditorTab) => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  close(path: string, expected = this.entries.get(path)): boolean {
    if (!expected || this.entries.get(path) !== expected) return false
    this.entries.delete(path)
    if (this.activePath === path) this.activePath = this.entries.keys().next().value
    this.onViewChange?.()
    for (const listener of this.closeListeners) listener(path, expected)
    return true
  }

  pin(path: string): void {
    const tab = this.entries.get(path)
    if (tab && !tab.pinned) { tab.pinned = true; this.onViewChange?.() }
  }

  move(path: string, direction: -1 | 1): boolean {
    const names = [...this.entries.keys()], index = names.indexOf(path), next = index + direction
    if (index < 0 || next < 0 || next >= names.length) return false
    ;[names[index], names[next]] = [names[next]!, names[index]!]
    const reordered = names.map(name => [name, this.entries.get(name)!] as const)
    this.entries.clear()
    for (const [name, tab] of reordered) this.entries.set(name, tab)
    this.onViewChange?.()
    return true
  }

  open(snapshot: WorkspaceFileSnapshot, preview = false): { tab?: EditorTab; reason?: string } {
    for (const tab of this.entries.values()) if (tab.buffer.snapshot().dirty) tab.pinned = true
    const existing = this.entries.get(snapshot.path)
    if (existing) {
      if (!preview) existing.pinned = true
      return { tab: existing }
    }
    const replaceable = [...this.entries].find(([, tab]) => !tab.pinned)
    if (this.entries.size >= 32 && !replaceable) return { reason: '32 retained tabs are open. Close a clean tab before opening another file.' }
    // Construct first: invalid input must not dispose the last usable preview.
    const tab: EditorTab = {
      buffer: capturedBuffer(snapshot), pinned: !preview, limited: isLimited(snapshot), snapshot,
      scroll: 0, startLine: 1, nextOffset: Buffer.byteLength(snapshot.text),
    }
    if (replaceable) this.close(...replaceable)
    this.entries.set(snapshot.path, tab)
    this.onViewChange?.()
    return { tab }
  }
}

export type EditorLocation = { path: string; line: number }
type HistoryTarget = { index: number; generation: number; location: EditorLocation }

/** History retains metadata only. Reopening a closed preview is an admitted read. */
export class EditorNavigationHistory {
  private entries: EditorLocation[] = []
  private index = -1
  private generation = 0

  update(location: EditorLocation): void {
    if (this.entries[this.index]?.path === location.path) this.entries[this.index] = { ...location }
  }

  visit(location: EditorLocation): void {
    const current = this.entries[this.index]
    if (current?.path === location.path && current.line === location.line) return
    this.entries.splice(this.index + 1)
    this.entries.push({ ...location })
    if (this.entries.length > 128) this.entries.shift()
    this.index = this.entries.length - 1
    this.generation++
  }

  target(direction: -1 | 1): HistoryTarget | undefined {
    const index = this.index + direction
    const location = this.entries[index]
    return location ? { index, generation: this.generation, location: { ...location } } : undefined
  }

  commit(target: HistoryTarget): boolean {
    if (target.generation !== this.generation || this.entries[target.index]?.path !== target.location.path) return false
    this.index = target.index
    this.generation++
    return true
  }
}
