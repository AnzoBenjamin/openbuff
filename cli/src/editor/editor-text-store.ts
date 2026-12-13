const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const CHUNK = 1024
const upper = (points: readonly number[], value: number) => {
  let lo = 0, hi = points.length
  while (lo < hi) { const mid = (lo + hi) >>> 1; if (points[mid]! <= value) lo = mid + 1; else hi = mid }
  return lo
}
const clamp = (value: number, max: number) => {
  if (!Number.isFinite(value)) throw new RangeError('Invalid text coordinate')
  return Math.max(0, Math.min(max, Math.trunc(value)))
}
type Node = {
  left?: Node; right?: Node; text?: string
  points?: number[]; breaks?: number[]; scalars?: number[]; bytePoints?: number[]
  length: number; bytes: number; lines: number; count: number; height: number; leaves: number
}
type Work = { segmentedUnits: number; createdNodes: number }
const height = (node?: Node) => node?.height ?? 0
function branch(left: Node, right: Node, work: Work): Node {
  work.createdNodes++
  return { left, right, length: left.length + right.length, bytes: left.bytes + right.bytes,
    lines: left.lines + right.lines, count: left.count + right.count,
    height: 1 + Math.max(left.height, right.height), leaves: left.leaves + right.leaves }
}
function balance(left: Node, right: Node, work: Work): Node {
  if (left.height > right.height + 1) {
    const a = left.left!, b = left.right!
    if (height(a) >= height(b)) return branch(a, branch(b, right, work), work)
    return branch(branch(a, b.left!, work), branch(b.right!, right, work), work)
  }
  if (right.height > left.height + 1) {
    const a = right.left!, b = right.right!
    if (height(b) >= height(a)) return branch(branch(left, a, work), b, work)
    return branch(branch(left, a.left!, work), branch(a.right!, b, work), work)
  }
  return branch(left, right, work)
}
function join(left: Node | undefined, right: Node | undefined, work: Work): Node | undefined {
  if (!left) return right
  if (!right) return left
  if (left.height > right.height + 1) return balance(left.left!, join(left.right, right, work)!, work)
  if (right.height > left.height + 1) return balance(join(left, right.left, work)!, right.right!, work)
  return branch(left, right, work)
}
function leaf(text: string, points: number[], work: Work): Node {
  work.createdNodes++
  const breaks: number[] = [], scalars = [0], bytePoints = [0]
  let bytes = 0
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!
    const units = code > 0xffff ? 2 : 1
    if ((code >= 0xd800 && code <= 0xdfff)) throw new RangeError('Invalid UTF-16')
    if (code === 13) { if (text[i + 1] === '\n') breaks.push(i + 2); else breaks.push(i + 1) }
    else if (code === 10 && text[i - 1] !== '\r') breaks.push(i + 1)
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    i += units; scalars.push(i); bytePoints.push(bytes)
  }
  return { text, points, breaks, scalars, bytePoints, length: text.length, bytes,
    lines: breaks.length, count: points.length - 1, height: 1, leaves: 1 }
}
function build(text: string, work: Work): Node | undefined {
  if (!text) return undefined
  work.segmentedUnits += text.length
  const leaves: Node[] = []
  let start = 0, points = [0]
  for (const part of segmenter.segment(text)) {
    if (part.index - start >= CHUNK) {
      points.push(part.index - start)
      leaves.push(leaf(text.slice(start, part.index), points, work))
      start = part.index; points = [0]
    } else if (part.index !== start) points.push(part.index - start)
  }
  points.push(text.length - start)
  leaves.push(leaf(text.slice(start), points, work))
  const assemble = (lo: number, hi: number): Node => hi - lo === 1 ? leaves[lo]! :
    branch(assemble(lo, (lo + hi) >>> 1), assemble((lo + hi) >>> 1, hi), work)
  return assemble(0, leaves.length)
}
function locate(root: Node, offset: number): { node: Node; start: number; bytes: number; lines: number; count: number } {
  let node = root, start = 0, bytes = 0, lines = 0, count = 0
  while (node.left) {
    const left = node.left
    if (offset < start + left.length) node = left
    else { start += left.length; bytes += left.bytes; lines += left.lines; count += left.count; node = node.right! }
  }
  return { node, start, bytes, lines, count }
}
// Split only at existing leaf boundaries; no resegmentation or copying.
function split(root: Node | undefined, offset: number, work: Work): [Node | undefined, Node | undefined] {
  if (!root || offset === 0) return [undefined, root]
  if (offset === root.length) return [root, undefined]
  if (!root.left) throw new RangeError('Internal split must be at a chunk boundary')
  if (offset <= root.left.length) {
    const [a, b] = split(root.left, offset, work)
    return [a, join(b, root.right, work)]
  }
  const [a, b] = split(root.right, offset - root.left.length, work)
  return [join(root.left, a, work), b]
}
function slices(root: Node | undefined, start: number, end: number, output: string[]): void {
  if (!root || start >= end) return
  if (root.text !== undefined) { output.push(root.text.slice(start, end)); return }
  const length = root.left!.length
  if (start < length) slices(root.left, start, Math.min(end, length), output)
  if (end > length) slices(root.right, Math.max(0, start - length), end - length, output)
}

/** Persistent renderer-neutral indexed rope. UTF-16 offsets; zero-based lines and
 * grapheme columns. Coordinate reads clamp, byte reads floor to scalar starts.
 * Edits copy tree paths and resegment adjacent chunks, extending through joins
 * (including arbitrarily long RI/combining runs) until the suffix is stable.
 * Explicit toString() is the only whole-document materialization operation.
 */
export class EditorTextStore {
  private materializedUnits = 0
  private constructor(private readonly root: Node | undefined, private readonly work: Work) {}

  static from(text: string): EditorTextStore {
    const work = { segmentedUnits: 0, createdNodes: 0 }
    return new EditorTextStore(build(text, work), work)
  }
  get length() { return this.root?.length ?? 0 }
  get byteLength() { return this.root?.bytes ?? 0 }
  get lineCount() { return (this.root?.lines ?? 0) + 1 }
  get graphemeCount() { return this.root?.count ?? 0 }
  slice(start = 0, end = this.length): string {
    const output: string[] = []
    slices(this.root, clamp(start, this.length), clamp(end, this.length), output)
    return output.join('')
  }
  /** Each leaf ends at a grapheme boundary. Consumers such as recovery can
   * encode pieces independently without first constructing a document string. */
  chunks(): readonly string[] {
    const chunks: string[] = []
    slices(this.root, 0, this.length, chunks)
    return chunks
  }
  equals(text: string): boolean {
    if (text.length !== this.length) return false
    let offset = 0
    for (const chunk of this.chunks()) {
      if (!text.startsWith(chunk, offset)) return false
      offset += chunk.length
    }
    return true
  }
  toString(): string {
    this.materializedUnits += this.length
    return this.slice()
  }
  isBoundary(offset: number): boolean {
    if (!Number.isInteger(offset) || offset < 0 || offset > this.length) return false
    if (!this.root || offset === this.length) return true
    const { node, start } = locate(this.root, offset)
    const index = upper(node.points!, offset - start) - 1
    return node.points![index] === offset - start
  }
  graphemeIndexAt(offset: number): number {
    offset = clamp(offset, this.length)
    if (!this.root || offset === this.length) return this.graphemeCount
    const { node, start, count } = locate(this.root, offset)
    return count + upper(node.points!, offset - start) - 1
  }
  graphemeOffsetAt(index: number): number {
    index = clamp(index, this.graphemeCount)
    if (!this.root || index === this.graphemeCount) return this.length
    let node = this.root, start = 0
    while (node.left) {
      if (index < node.left.count) node = node.left
      else { index -= node.left.count; start += node.left.length; node = node.right! }
    }
    return start + node.points![index]!
  }
  snap(offset: number): number {
    offset = clamp(offset, this.length)
    return this.graphemeOffsetAt(this.graphemeIndexAt(offset) + (this.isBoundary(offset) ? 0 : 1))
  }
  byteOffsetAt(offset: number): number {
    offset = clamp(offset, this.length)
    if (!this.root || offset === this.length) return this.byteLength
    const { node, start, bytes } = locate(this.root, offset)
    return bytes + node.bytePoints![upper(node.scalars!, offset - start) - 1]!
  }
  offsetAtByte(offset: number): number {
    offset = clamp(offset, this.byteLength)
    if (!this.root || offset === this.byteLength) return this.length
    let node = this.root, start = 0
    while (node.left) {
      if (offset < node.left.bytes) node = node.left
      else { offset -= node.left.bytes; start += node.left.length; node = node.right! }
    }
    return start + node.scalars![upper(node.bytePoints!, offset) - 1]!
  }
  lineStart(line: number): number {
    line = clamp(line, this.lineCount - 1)
    if (!line || !this.root) return 0
    let node = this.root, start = 0
    while (node.left) {
      if (line <= node.left.lines) node = node.left
      else { line -= node.left.lines; start += node.left.length; node = node.right! }
    }
    return start + node.breaks![line - 1]!
  }
  line(line: number) {
    line = clamp(line, this.lineCount - 1)
    const start = this.lineStart(line), breakEnd = line + 1 < this.lineCount ? this.lineStart(line + 1) : this.length
    const tail = this.slice(Math.max(start, breakEnd - 2), breakEnd)
    const eol = /(?:\r\n|\r|\n)$/.exec(tail)?.[0] ?? ''
    const end = breakEnd - eol.length
    return { line, start, end, breakEnd, text: this.slice(start, end) }
  }
  /** End-exclusive source line window, preserving exact terminators in text. */
  lineRange(startLine: number, endLine: number) {
    startLine = clamp(startLine, this.lineCount)
    endLine = Math.max(startLine, clamp(endLine, this.lineCount))
    const startOffset = startLine === this.lineCount ? this.length : this.lineStart(startLine)
    const endOffset = endLine === this.lineCount ? this.length : this.lineStart(endLine)
    const text = this.slice(startOffset, endOffset)
    const lines = text.split(/\r\n|\r|\n/)
    if (endLine < this.lineCount) lines.pop()
    if (startLine === endLine) lines.length = 0
    return { startLine, endLine, totalLines: this.lineCount, startOffset, endOffset, text, lines }
  }
  positionAt(offset: number) {
    offset = clamp(offset, this.length)
    let line = 0
    if (this.root && offset === this.length) line = this.root.lines
    else if (this.root) {
      const at = locate(this.root, offset)
      line = at.lines + upper(at.node.breaks!, offset - at.start)
    }
    const start = this.lineStart(line)
    return { line, column: this.graphemeIndexAt(offset) - this.graphemeIndexAt(start), character: offset - start }
  }
  offsetAt(line: number, column: number): number {
    line = clamp(line, this.lineCount - 1)
    const start = this.lineStart(line)
    const next = line + 1 < this.lineCount ? this.lineStart(line + 1) : this.length
    const last = this.graphemeIndexAt(next) - (line + 1 < this.lineCount ? 1 : 0)
    return this.graphemeOffsetAt(this.graphemeIndexAt(start) + clamp(column, last - this.graphemeIndexAt(start)))
  }
  replace(start: number, end: number, text: string): EditorTextStore {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end > this.length)
      throw new RangeError('Invalid edit range')
    const work = { segmentedUnits: 0, createdNodes: 0 }
    if (!this.root) return new EditorTextStore(build(text, work), work)
    // Include left context even at a chunk boundary, and a complete right chunk.
    const first = locate(this.root, Math.max(0, start - 1))
    const last = locate(this.root, Math.min(end, this.length - 1))
    const windowStart = first.start
    let windowEnd = last.start + last.node.length
    const window = this.slice(windowStart, start) + text + this.slice(end, windowEnd)
    let replacement = build(window, work)
    while (replacement && windowEnd < this.length) {
      const next = locate(this.root, windowEnd)
      const tailAt = locate(replacement, replacement.length - 1)
      const tail = tailAt.node
      const lastStart = tail.points![tail.points!.length - 2]!
      const a = tail.text!.slice(lastStart), b = next.node.text!.slice(0, next.node.points![1])
      work.segmentedUnits += a.length + b.length
      if (segmenter.segment(a + b).containing(a.length)?.index === a.length) break
      // Repair only the current tail and next chunk. Long RI runs can propagate
      // to EOF; do not repeatedly resegment the already repaired prefix.
      const [prefix] = split(replacement, tailAt.start, work)
      replacement = join(prefix, build(tail.text! + next.node.text!, work), work)
      windowEnd += next.node.length
    }
    // Empty deletion can expose a join between the left and suffix. Left context
    // is included above, so replacement is empty only when no prefix remains.
    const [left] = split(this.root, windowStart, work)
    const [, right] = split(this.root, windowEnd, work)
    return new EditorTextStore(join(join(left, replacement, work), right, work), work)
  }
  stats() {
    return { length: this.length, byteLength: this.byteLength, graphemes: this.graphemeCount,
      lines: this.lineCount, height: height(this.root), leaves: this.root?.leaves ?? 0,
      ...this.work, materializedUnits: this.materializedUnits }
  }
  /** Deduplicated retained payload/index accounting across persistent history. */
  static retainedStats(stores: readonly EditorTextStore[]) {
    const seen = new Set<Node>()
    let textUnits = 0, indexEntries = 0
    const visit = (node?: Node): void => {
      if (!node || seen.has(node)) return
      seen.add(node)
      if (node.text !== undefined) {
        textUnits += node.length
        indexEntries += node.points!.length + node.breaks!.length + node.scalars!.length + node.bytePoints!.length
      } else { visit(node.left); visit(node.right) }
    }
    for (const store of stores) visit(store.root)
    return { nodes: seen.size, textUnits, indexEntries, estimatedBytes: 2 * textUnits + 8 * indexEntries + 128 * seen.size }
  }
}
