import type { EditorBuffer } from './editor-buffer'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

// Bound the controlled input around the caret even for a single enormous line.
// Only the view normalizes EOLs. CRLF and LF each count as one grapheme.
export function editorInputWindow(buffer: EditorBuffer, cursor: number, width: number, rows: number) {
  const { line, column } = buffer.positionAt(cursor)
  const index = buffer.graphemeIndexAt(cursor)
  const radius = Math.min(2048, Math.max(64, width * Math.max(1, Math.floor(rows / 2))))
  // Keep only the caret and its immediate neighbors in the controlled
  // widget. Context outside this band doesn't need a fresh cursor index.
  const first = Math.max(0, line - Math.min(2, Math.max(1, Math.floor(rows / 3))))
  const last = Math.min(buffer.lineCount - 1, line + 2)
  const start = Math.max(buffer.offsetAt(first, 0), buffer.graphemeOffsetAt(index - radius))
  const end = Math.min(buffer.offsetAt(last, Number.MAX_SAFE_INTEGER), buffer.graphemeOffsetAt(index + radius))
  const raw = buffer.slice(start, end)
  const cursorPosition = cursor - start - (raw.slice(0, cursor - start).match(/\r\n/g)?.length ?? 0)
  const from = buffer.positionAt(start).line, to = buffer.positionAt(end).line
  const partial = start > 0 || end < buffer.length
  const available = Math.max(1, rows - (partial ? 1 : 0))
  // An input clipped inside a long line needs the full viewport to wrap.
  const above = start === buffer.offsetAt(first, 0) && end === buffer.offsetAt(last, Number.MAX_SAFE_INTEGER)
    ? Math.min(from, Math.max(0, Math.floor(available / 3) - (line - from))) : 0
  return { text: raw.replace(/\r\n?/g, '\n'), cursorPosition, line, column, partial, from, to, above, available }
}

// A native batch can include navigation, Enter, undo or multicursor edits
// before React commits the next window. Translate movement relative to the
// live caret instead of retaining stale window offsets across those edits.
export function editorInputChanges(buffer: EditorBuffer, view: ReturnType<typeof editorInputWindow>) {
  let previous = view.text, caret = view.cursorPosition
  return ({ text, cursorPosition }: { text: string; cursorPosition: number }) => {
    const before = previous, oldCaret = caret
    previous = text; caret = cursorPosition
    const delta = text.length - before.length
    if (delta > 0 && caret === oldCaret + delta &&
      text.startsWith(before.slice(0, oldCaret)) && text.endsWith(before.slice(oldCaret))) {
      return buffer.insert(text.slice(oldCaret, caret)) ? 'edited' : 'refused'
    }
    const head = buffer.snapshot().selections[0]!.head
    const absolute = (offset: number) => {
      if (offset === oldCaret) return head
      const part = before.slice(Math.min(oldCaret, offset), Math.max(oldCaret, offset))
      const step = offset < oldCaret ? -1 : 1
      let index = buffer.graphemeIndexAt(head)
      for (const _ of graphemes.segment(part)) index += step
      return buffer.graphemeOffsetAt(index)
    }
    if (text === before) {
      const position = absolute(caret)
      buffer.setSelections([{ anchor: position, head: position }])
      return 'moved'
    }
    // The input places the caret immediately after its replacement. Anchor
    // the suffix there so deleting in a repeated run removes the right EOL.
    const right = caret - delta
    if (right < 0 || right > before.length || text.slice(caret) !== before.slice(right)) return 'refused'
    let left = 0
    while (left < Math.min(caret, right) && before[left] === text[left]) left++
    left = graphemes.segment(before).containing(left)?.index ?? left
    const span = { start: absolute(left), end: absolute(right) }
    return buffer.replaceFromInput(text.slice(left, caret), caret - left, span) ? 'edited' : 'refused'
  }
}
