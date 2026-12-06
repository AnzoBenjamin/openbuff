import { createHash } from 'node:crypto'
import { EditorBuffer } from './editor-buffer'
import type { WorkspaceFileSnapshot } from '../workspace/workspace-files'

export type EditorTab = {
  buffer: EditorBuffer
  pinned: boolean
  limited: boolean
  snapshot: WorkspaceFileSnapshot
  scroll: number
  startLine: number
  nextOffset: number
}

/** Explicitly retained tabs never make room for a preview. Dirty previews promote. */
export class EditorTabs {
  private readonly closeListeners = new Set<(path: string, tab: EditorTab) => void>()

  constructor(readonly entries = new Map<string, EditorTab>()) {}

  onClose(listener: (path: string, tab: EditorTab) => void): () => void {
    this.closeListeners.add(listener)
    return () => { this.closeListeners.delete(listener) }
  }

  close(path: string, expected = this.entries.get(path)): boolean {
    if (!expected || this.entries.get(path) !== expected) return false
    this.entries.delete(path)
    for (const listener of this.closeListeners) listener(path, expected)
    return true
  }

  pin(path: string): void {
    const tab = this.entries.get(path)
    if (tab) tab.pinned = true
  }

  move(path: string, direction: -1 | 1): boolean {
    const names = [...this.entries.keys()], index = names.indexOf(path), next = index + direction
    if (index < 0 || next < 0 || next >= names.length) return false
    ;[names[index], names[next]] = [names[next]!, names[index]!]
    const reordered = names.map(name => [name, this.entries.get(name)!] as const)
    this.entries.clear()
    for (const [name, tab] of reordered) this.entries.set(name, tab)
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
      buffer: new EditorBuffer({ path: snapshot.path, text: snapshot.text, baseHash: createHash('sha256').update(snapshot.text).digest('hex'),
        mutationBasis: snapshot.truncated || snapshot.kind !== 'text' ? undefined : snapshot.mutationBasis }),
      pinned: !preview, limited: snapshot.truncated || snapshot.kind === 'binary', snapshot,
      scroll: 0, startLine: 1, nextOffset: Buffer.byteLength(snapshot.text),
    }
    if (replaceable) this.close(...replaceable)
    this.entries.set(snapshot.path, tab)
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
