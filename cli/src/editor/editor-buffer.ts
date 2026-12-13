import { EditorTextStore } from './editor-text-store'
import { sameWorkspaceMutationBasis, type WorkspaceMutationBasis } from '../workspace/workspace-files'
import { TEXT_LIMIT, HISTORY_LIMIT, TRANSACTION_LIMIT, textReader, prepareUndoHistory, reloadLineMap, size, validText } from './editor-buffer-types'
import type { EditorSelection, EditorEdit, PreparedEditorEdits, EditorTransaction as Transaction } from './editor-buffer-types'

export { EditorTextStore } from './editor-text-store'
export type { EditorSelection, EditorEdit, PreparedEditorEdits } from './editor-buffer-types'

const snapshots = new WeakMap<object, EditorTextStore>()
/** Only unmodified buffer snapshots have a matching immutable store. */
export const snapshotTextStore = (snapshot: object) => snapshots.get(snapshot)

const words = new Intl.Segmenter(undefined, { granularity: 'word' })
const clone = (selections: EditorSelection[]) => selections.map((s) => ({ ...s }))

/** Bounded in-memory document. Offsets are UTF-16; columns count graphemes.
 * Invalid void-method inputs throw RangeError; rejected edits return false.
 * Edits clear redo and retain the newest undo transactions that fit both
 * history limits. A single edit too large to undo is refused, not applied.
 */
export class EditorBuffer {
  private readonly path: string
  private store: EditorTextStore
  private readText: () => string
  private get text() { return this.readText() }
  private baseText: string
  private baseHash: string
  private mutationBasis?: WorkspaceMutationBasis
  private version = 0
  // Identity never resets, even when restore reuses a previous text version.
  private revision = {}
  private savedVersion = -1
  private selections: EditorSelection[] = [{ anchor: 0, head: 0 }]
  private conflict?: { text: string; hash: string; mutationBasis?: WorkspaceMutationBasis }
  private past: Transaction[] = []
  private future: Transaction[] = []

  constructor(input: { path: string; text: string; baseHash: string; mutationBasis?: WorkspaceMutationBasis }) {
    this.assertText(input.text)
    this.path = input.path
    this.store = EditorTextStore.from(input.text)
    this.readText = textReader(this.store, input.text)
    this.baseText = input.text
    this.baseHash = input.baseHash
    this.mutationBasis = input.mutationBasis
  }

  /** Editing is bounded independently of renderer or large-file range viewers. */
  static readonly capabilities = Object.freeze({ maxUtf8Bytes: TEXT_LIMIT, maxHistoryBytes: HISTORY_LIMIT, maxTransactions: TRANSACTION_LIMIT })
  get length() { return this.store.length }
  get byteLength() { return this.store.byteLength }
  get lineCount() { return this.store.lineCount }
  get currentVersion() { return this.version }
  get newline() { return this.store.chunks().some(chunk => chunk.includes('\r\n')) ? '\r\n' : '\n' }
  matchesText(text: string) { return this.store.equals(text) }
  // The immutable store stays stable while scrolling and changes even when
  // recovery restores different text with the same numeric version.
  get textView(): Pick<EditorTextStore, 'lineCount' | 'lineRange'> { return this.store }
  slice(start = 0, end = this.length) { return this.store.slice(start, end) }
  lineRange(startLine: number, endLine: number) { return this.store.lineRange(startLine, endLine) }
  line(line: number) { return this.store.line(line) }
  positionAt(offset: number) { return this.store.positionAt(offset) }
  offsetAt(line: number, column: number) { return this.store.offsetAt(line, column) }
  byteOffsetAt(offset: number) { return this.store.byteOffsetAt(offset) }
  offsetAtByte(offset: number) { return this.store.offsetAtByte(offset) }
  graphemeOffsetAt(index: number) { return this.store.graphemeOffsetAt(index) }
  graphemeIndexAt(offset: number) { return this.store.graphemeIndexAt(offset) }
  storageStats() {
    return { ...this.store.stats(), retained: EditorTextStore.retainedStats([
      this.store, ...[...this.past, ...this.future].flatMap(t => [t.beforeStore, t.afterStore]),
    ]) }
  }

  snapshot() {
    const read = this.readText
    const snapshot = Object.freeze({
      path: this.path, get text() { return read() }, baseText: this.baseText,
      baseHash: this.baseHash, version: this.version,
      dirty: !this.store.equals(this.baseText), selections: clone(this.selections),
      ...(this.mutationBasis ? { mutationBasis: this.mutationBasis } : {}),
      ...(this.conflict ? { conflict: { ...this.conflict } } : {}),
    })
    snapshots.set(snapshot, this.store)
    return snapshot
  }

  setSelections(selections: EditorSelection[]): void {
    if (!selections.length || selections.some((s) =>
      !this.store.isBoundary(s.anchor) || !this.store.isBoundary(s.head))) {
      throw new RangeError('Selections must be nonempty and on grapheme boundaries')
    }
    const seen = new Set<string>()
    this.selections = clone(selections).filter(({ anchor, head }) => {
      const key = `${anchor}:${head}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    this.revision = {}
  }

  applyEdits(edits: readonly EditorEdit[], expectedVersion?: number): boolean {
    return this.prepareEdits(edits, expectedVersion === undefined ? this.version : expectedVersion)?.commit() ?? false
  }

  /** Stage without mutation. Exact-version previews are single-use and also
   * invalidate on selection, history, conflict, or saved-basis changes. */
  prepareEdits(edits: readonly EditorEdit[], expectedVersion: number): PreparedEditorEdits | undefined {
    return this.stageEdits(edits, expectedVersion)
  }

  private stageEdits(edits: readonly EditorEdit[], expectedVersion: number, inputText?: string): PreparedEditorEdits | undefined {
    if (expectedVersion !== this.version || !edits.length) return undefined
    const beforeStore = this.store
    const sorted = edits.map((edit) => ({ ...edit })).sort((a, b) => a.start - b.start || a.end - b.end)
    for (let i = 0; i < sorted.length; i++) {
      const edit = sorted[i]!
      const previous = sorted[i - 1]
      if (!Number.isInteger(edit.start) || !Number.isInteger(edit.end) ||
        edit.start > edit.end || !beforeStore.isBoundary(edit.start) || !beforeStore.isBoundary(edit.end) ||
        !validText(edit.text) || (previous &&
          (previous.end > edit.start || previous.start === edit.start))) return undefined
    }
    // Bound the assembled string before allocating it, including batches whose
    // individual replacement strings fit but whose combined result does not.
    const nextLength = sorted.reduce((length, edit) => length + edit.text.length - (edit.end - edit.start), beforeStore.length)
    const nextBytes = sorted.reduce((bytes, edit) => bytes + size(edit.text) -
      (beforeStore.byteOffsetAt(edit.end) - beforeStore.byteOffsetAt(edit.start)), beforeStore.byteLength)
    if (nextLength > TEXT_LIMIT || nextBytes > TEXT_LIMIT) return undefined
    let nextStore = beforeStore
    for (let i = sorted.length - 1; i >= 0; i--) {
      const edit = sorted[i]!
      nextStore = nextStore.replace(edit.start, edit.end, edit.text)
    }
    if (nextStore.byteLength > TEXT_LIMIT) return undefined
    if (nextLength === beforeStore.length) {
      // Check only the changed hull, streaming bounded slices. Adjacent edits can
      // cancel even when their individual replacement spans differ.
      let equal = true
      for (let at = sorted[0]!.start; at < sorted[sorted.length - 1]!.end; at += 1024) {
        const end = Math.min(at + 1024, sorted[sorted.length - 1]!.end)
        if (beforeStore.slice(at, end) !== nextStore.slice(at, end)) { equal = false; break }
      }
      if (equal) return undefined
    }
    const map = (offset: number) => {
      let delta = 0
      for (const edit of sorted) {
        if (offset < edit.start) break
        if (offset <= edit.end) return nextStore.snap(edit.start + delta + edit.text.length)
        delta += edit.text.length - (edit.end - edit.start)
      }
      return nextStore.snap(offset + delta)
    }
    const afterSelections = this.selections.map((s) => ({ anchor: map(s.anchor), head: map(s.head) }))
    const past = prepareUndoHistory(this.past, {
      forward: sorted, beforeStore, afterStore: nextStore, beforeSelections: clone(this.selections), afterSelections,
    })
    if (!past) return undefined
    const future: Transaction[] = []
    const selections = clone(afterSelections)
    const revision = this.revision
    const nextRevision = {}
    const isCurrent = () => this.revision === revision && this.version === expectedVersion
    const before = this.readText, after = textReader(nextStore, inputText)
    return Object.freeze({
      buffer: this, path: this.path, expectedVersion,
      get before() { return before() },
      get after() { return after() },
      isCurrent,
      commit: () => {
        if (!isCurrent()) return false
        // All validation and allocation is done; only private assignments remain.
        this.past = past
        this.future = future
        this.store = nextStore
        this.readText = after
        this.selections = selections
        this.version++
        this.revision = nextRevision
        return true
      },
    })
  }

  insert(text: string): boolean {
    const edits = this.selections.map((s) => ({
      start: Math.min(s.anchor, s.head), end: Math.max(s.anchor, s.head), text,
    }))
    const ordered = [...edits].sort((a, b) => a.start - b.start)
    let delta = 0
    const cursors = new Map<number, number>()
    for (const edit of ordered) {
      cursors.set(edit.start, edit.start + delta + text.length)
      delta += text.length - (edit.end - edit.start)
    }
    if (!this.applyEdits(edits)) return false
    this.selections = edits.map((edit) => {
      const offset = this.store.snap(cursors.get(edit.start)!)
      return { anchor: offset, head: offset }
    })
    this.past[this.past.length - 1]!.afterSelections = clone(this.selections)
    return true
  }

  delete(direction: 'backward' | 'forward'): boolean {
    const selections = this.selections.map(selection => {
      if (selection.anchor !== selection.head) return selection
      const index = this.store.graphemeIndexAt(selection.head)
      const adjacent = this.store.graphemeOffsetAt(index + (direction === 'backward' ? -1 : 1))
      return { anchor: adjacent, head: selection.head }
    })
    return this.applyEdits(selections.map(selection => ({
      start: Math.min(selection.anchor, selection.head),
      end: Math.max(selection.anchor, selection.head), text: '',
    })).filter(edit => edit.start !== edit.end))
  }

  undo(): boolean {
    const transaction = this.past.pop()
    if (!transaction) return false
    this.future.push(transaction)
    this.store = transaction.beforeStore
    this.readText = textReader(this.store)
    this.selections = clone(transaction.beforeSelections)
    this.version++
    this.revision = {}
    return true
  }

  redo(): boolean {
    const transaction = this.future.pop()
    if (!transaction) return false
    this.past.push(transaction)
    this.store = transaction.afterStore
    this.readText = textReader(this.store)
    this.selections = clone(transaction.afterSelections)
    this.version++
    this.revision = {}
    return true
  }

  find(query: string, from?: number, direction: 'forward' | 'backward' | 1 | -1 = 'forward'):
    { start: number; end: number } | undefined {
    const backward = direction === 'backward' || direction === -1
    from ??= backward ? this.text.length : 0
    if (!query || !Number.isFinite(from)) return undefined
    let at = Math.max(0, Math.min(this.store.length, Math.trunc(from)))
    while (at >= 0 && at <= this.text.length) {
      const start = backward ? this.text.lastIndexOf(query, at) : this.text.indexOf(query, at)
      if (start < 0) return undefined
      const end = start + query.length
      if (this.store.isBoundary(start) && this.store.isBoundary(end)) return { start, end }
      at = start + (backward ? -1 : 1)
    }
    return undefined
  }

  findNext(query: string, from = this.selections[this.selections.length - 1]!.head) {
    return this.find(query, from, 'forward')
  }

  findPrevious(query: string, from = this.selections[this.selections.length - 1]!.head - 1) {
    return from < 0 ? undefined : this.find(query, from, 'backward')
  }

  /** Exact-version literal replacement; one/all matches form a single undo step. */
  replaceLiteral(query: string, replacement: string, expectedVersion: number, all = false, from = 0): boolean {
    if (expectedVersion !== this.version || !query || !validText(replacement)) return false
    const edits: EditorEdit[] = []
    let found = this.find(query, from)
    while (found) {
      edits.push({ ...found, text: replacement })
      if (!all) break
      found = this.find(query, found.end)
    }
    return this.applyEdits(edits, expectedVersion)
  }

  /** Inclusive line span. One transaction, preserving each source terminator. */
  indentLines(first: number, last: number, indent = '  ', remove = false, expectedVersion = this.version): boolean {
    if (!indent || !/^[\t ]+$/.test(indent)) return false
    return this.editLines(first, last, expectedVersion, line => {
      if (!remove) return { start: line.start, end: line.start, text: indent }
      const prefix = line.text.startsWith('\t') ? 1 : Math.min(indent.length, /^[ ]*/.exec(line.text)![0].length)
      return prefix ? { start: line.start, end: line.start + prefix, text: '' } : undefined
    })
  }

  /** Tab/Shift-Tab: edit each touched line once; an exclusive endpoint at
   * the next line's start does not include that line. Two spaces per level. */
  indentSelection(unindent = false): boolean {
    const edits: EditorEdit[] = []
    for (const lineNumber of this.selectedLineNumbers()) {
      const line = this.store.line(lineNumber)
      const length = line.text.startsWith('\t') ? 1 : Math.min(2, /^[ ]*/.exec(line.text)![0].length)
      if (!unindent || length) edits.push({ start: line.start, end: line.start + (unindent ? length : 0), text: unindent ? '' : '  ' })
    }
    return this.applyEdits(edits, this.version)
  }

  toggleLineComment(prefix = '//'): boolean {
    return this.commentLines(this.selectedLineNumbers(), prefix, this.version)
  }

  toggleLineComments(first: number, last: number, marker: string, expectedVersion = this.version): boolean {
    const lines = this.sourceLines(first, last)
    return lines ? this.commentLines(lines.map(line => line.line), marker, expectedVersion) : false
  }

  private selectedLineNumbers(): number[] {
    const lines = new Set<number>()
    for (const selection of this.selections) {
      const start = Math.min(selection.anchor, selection.head), end = Math.max(selection.anchor, selection.head)
      const first = this.store.positionAt(start).line
      let last = this.store.positionAt(end).line
      if (end > start && end === this.store.lineStart(last)) last--
      for (let line = first; line <= last; line++) lines.add(line)
    }
    return [...lines].sort((a, b) => a - b)
  }

  private commentLines(lineNumbers: number[], marker: string, expectedVersion: number): boolean {
    if (!marker || /[\r\n]/.test(marker) || !validText(marker)) return false
    const lines = lineNumbers.map(line => this.store.line(line))
    const nonblank = lines.filter(line => line.text.trim().length > 0)
    const remove = nonblank.length > 0 && nonblank.every(line => line.text.trimStart().startsWith(marker))
    const edits = nonblank.map(line => {
      const start = line.start + /^[\t ]*/.exec(line.text)![0].length
      const trailingSpace = this.store.slice(start + marker.length, start + marker.length + 1) === ' '
      return { start, end: remove ? start + marker.length + (trailingSpace ? 1 : 0) : start, text: remove ? '' : marker + ' ' }
    })
    return this.applyEdits(edits, expectedVersion)
  }

  private sourceLines(first: number, last: number) {
    if (![first, last].every(Number.isInteger) || first < 0 || first > last || last >= this.lineCount) return undefined
    return Array.from({ length: last - first + 1 }, (_, index) => this.store.line(first + index))
  }

  private editLines(first: number, last: number, expectedVersion: number,
    edit: (line: ReturnType<EditorTextStore['line']>) => EditorEdit | undefined): boolean {
    const lines = this.sourceLines(first, last)
    if (!lines) return false
    return this.applyEdits(lines.map(edit).filter((value): value is EditorEdit => value !== undefined), expectedVersion)
  }

  selectNextOccurrence(): boolean {
    const primary = this.selections[this.selections.length - 1]!
    let start = Math.min(primary.anchor, primary.head)
    let end = Math.max(primary.anchor, primary.head)
    if (start === end) {
      const line = this.store.line(this.store.positionAt(start).line)
      const word = [...words.segment(line.text)].find((part) =>
        part.isWordLike && part.index <= start - line.start && start - line.start < part.index + part.segment.length)
      if (!word) return false
      this.setSelections([{ anchor: line.start + word.index, head: line.start + word.index + word.segment.length }])
      return true
    }
    const query = this.text.slice(start, end)
    for (const range of [[end, this.text.length], [0, start]] as const) {
      let from = range[0]
      while (from <= range[1]) {
        const found = this.find(query, from)
        if (!found || found.end > range[1]) break
        if (!this.selections.some((s) => {
          const a = Math.min(s.anchor, s.head), b = Math.max(s.anchor, s.head)
          return a === b ? a >= found.start && a <= found.end : a < found.end && b > found.start
        })) {
          this.setSelections([...this.selections, { anchor: found.start, head: found.end }])
          return true
        }
        from = found.start + 1
      }
    }
    return false
  }

  /** Apply a controlled snapshot or a document-relative input span. */
  replaceFromInput(nextText: string, cursor: number, span?: { start: number; end: number }): boolean {
    if (typeof nextText !== 'string' || nextText.length > TEXT_LIMIT || !Number.isInteger(cursor)) return false
    const startOffset = span?.start ?? 0, endOffset = span?.end ?? this.length
    if (!this.store.isBoundary(startOffset) || !this.store.isBoundary(endOffset) || endOffset < startOffset) return false
    const before = span ? this.store.slice(startOffset, endOffset) : this.text
    if (cursor < 0 || cursor > nextText.length) return false
    if (nextText === before) {
      const position = this.store.snap(startOffset + cursor)
      this.setSelections([{ anchor: position, head: position }])
      return true
    }
    // Changed spans are validated by stageEdits, including the document-wide
    // UTF-8 budget. Unchanged portions already belong to the validated rope.
    let start = 0
    while (start < before.length && start < nextText.length && before[start] === nextText[start]) start++
    start = this.store.graphemeOffsetAt(this.store.graphemeIndexAt(start + startOffset)) - startOffset
    let suffix = 0
    while (suffix < before.length - start && suffix < nextText.length - start &&
      before[before.length - suffix - 1] === nextText[nextText.length - suffix - 1]) suffix++
    const end = this.store.snap(endOffset - suffix)
    const edit = { start: startOffset + start, end, text: nextText.slice(start, nextText.length - (endOffset - end)) }
    if (!this.stageEdits([edit], this.version, span ? undefined : nextText)?.commit()) return false
    const position = this.store.snap(startOffset + cursor)
    this.selections = [{ anchor: position, head: position }]
    this.past[this.past.length - 1]!.afterSelections = clone(this.selections)
    return true
  }

  /** Zero-based source lines and grapheme columns; tabs count as one column. */
  blockSelect(startLine: number, endLine: number, startColumn: number, endColumn: number): void {
    if (![startLine, endLine, startColumn, endColumn].every(Number.isFinite)) throw new RangeError('Invalid coordinates')
    const clampLine = (n: number) => Math.max(0, Math.min(this.store.lineCount - 1, Math.trunc(n)))
    const first = Math.min(clampLine(startLine), clampLine(endLine))
    const last = Math.max(clampLine(startLine), clampLine(endLine))
    const selections: EditorSelection[] = []
    for (let line = first; line <= last; line++) {
      const column = (n: number) => this.store.offsetAt(line, n)
      selections.push({ anchor: column(startColumn), head: column(endColumn) })
    }
    this.setSelections(selections)
  }

  observeDisk(text: string, hash: string, mutationBasis?: WorkspaceMutationBasis): 'unchanged' | 'reloaded' | 'conflict' {
    this.assertText(text)
    const equalBytes = text === this.baseText && hash === this.baseHash
    const replaced = this.mutationBasis && mutationBasis && !sameWorkspaceMutationBasis(this.mutationBasis, mutationBasis)
    if (equalBytes && !replaced) {
      if (!this.mutationBasis && mutationBasis) this.mutationBasis = mutationBasis
      if (this.conflict) this.revision = {}
      this.conflict = undefined
      return 'unchanged'
    }
    // Do not quietly authorize a different file when the user has seen only
    // the old incarnation, even if the replacement has byte-identical content.
    if (replaced || !this.store.equals(this.baseText)) {
      if (this.conflict?.text !== text || this.conflict.hash !== hash ||
        !sameWorkspaceMutationBasis(this.conflict.mutationBasis, mutationBasis)) {
        this.conflict = { text, hash, ...(mutationBasis ? { mutationBasis } : {}) }
        this.revision = {}
      }
      return 'conflict'
    }
    const previous = this.store, selections = this.selections
    const lineAt = reloadLineMap(this.baseText, text)
    this.replaceBasis(text, hash, mutationBasis)
    const remap = (offset: number) => {
      const { line, column } = previous.positionAt(offset)
      return this.store.offsetAt(lineAt(line), column)
    }
    this.setSelections(selections.map(({ anchor, head }) => ({ anchor: remap(anchor), head: remap(head) })))
    return 'reloaded'
  }

  discardLocal(): void {
    this.replaceBasis(this.baseText, this.baseHash, this.mutationBasis)
  }

  useDisk(): void {
    if (this.conflict) this.replaceBasis(this.conflict.text, this.conflict.hash, this.conflict.mutationBasis)
  }

  /** After inspecting base/local/disk, explicitly adopt the observed disk as
   * the next CAS save basis while retaining local bytes for a later Save. */
  rebaseOnDisk(): boolean {
    if (!this.conflict) return false
    const disk = this.conflict
    this.baseText = disk.text
    this.baseHash = disk.hash
    this.mutationBasis = disk.mutationBasis
    this.conflict = undefined
    this.version++
    this.savedVersion = this.text === this.baseText ? this.version : -1
    this.revision = {}
    return true
  }

  markSaved(input: { version: number; text: string; hash: string; mutationBasis?: WorkspaceMutationBasis }): void {
    this.assertText(input.text)
    if (!Number.isSafeInteger(input.version) || input.version < 0 || input.version > this.version)
      throw new RangeError('Invalid saved version')
    if (input.version < this.savedVersion) return
    this.baseText = input.text
    this.baseHash = input.hash
    this.mutationBasis = input.mutationBasis
    this.savedVersion = input.version
    if (this.conflict?.text === input.text && this.conflict.hash === input.hash &&
      sameWorkspaceMutationBasis(this.conflict.mutationBasis, input.mutationBasis)) this.conflict = undefined
    this.revision = {}
  }

  restore(input: { baseText: string; baseHash: string; text: string; version: number }): void {
    this.assertText(input.text)
    this.assertText(input.baseText)
    if (!Number.isSafeInteger(input.version) || input.version < 0) throw new RangeError('Invalid recovery version')
    const store = EditorTextStore.from(input.text)
    this.store = store
    this.readText = textReader(store, input.text)
    this.baseText = input.baseText
    this.baseHash = input.baseHash
    this.version = input.version
    this.savedVersion = -1
    this.selections = [{ anchor: 0, head: 0 }]
    this.conflict = undefined
    this.past = []
    this.future = []
    this.revision = {}
  }

  private assertText(text: string): void {
    if (!validText(text)) throw new RangeError('Text must be valid UTF-16 and at most 1 MiB UTF-8')
  }

  private replaceBasis(text: string, hash: string, mutationBasis?: WorkspaceMutationBasis): void {
    const store = EditorTextStore.from(text)
    this.store = store
    this.readText = textReader(store, text)
    this.baseText = text
    this.baseHash = hash
    this.mutationBasis = mutationBasis
    this.version++
    this.savedVersion = this.version
    this.conflict = undefined
    this.past = []
    this.future = []
    this.selections = [{ anchor: 0, head: 0 }]
    this.revision = {}
  }
}
