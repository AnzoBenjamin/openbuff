import { createHash } from 'node:crypto'

const STAT_SIZE_OFFSET = 36
const OID_OFFSET = 40

export type WorkspaceGitObjectFormat = 'sha1' | 'sha256'
export type WorkspaceGitFileMode = '100644' | '100755'
export type WorkspaceGitIndexRecord = { mode: string; oid: string; flags: number; ext: number; bytes: Buffer }
export type WorkspaceGitIndexEntries = Map<string, WorkspaceGitIndexRecord>

/** Read ordinary v2/v3 indexes without expanding sparse entries or following split-index links. */
export function parseWorkspaceGitIndex(bytes: Buffer | null, format: WorkspaceGitObjectFormat): WorkspaceGitIndexEntries {
  const entries: WorkspaceGitIndexEntries = new Map()
  if (!bytes) return entries
  const oidSize = format === 'sha1' ? 20 : 32
  const end = bytes.length - oidSize
  const invalid = () => new Error('Git index is invalid or incomplete.')
  if (end < 12 || bytes.toString('ascii', 0, 4) !== 'DIRC') throw invalid()
  const version = bytes.readUInt32BE(4)
  if (version !== 2 && version !== 3) throw new Error('Only Git index versions 2 and 3 are supported.')
  if (!createHash(format).update(bytes.subarray(0, end)).digest().equals(bytes.subarray(end))) throw invalid()
  const count = bytes.readUInt32BE(8)
  let offset = 12, splitPlaceholder = false
  for (let i = 0; i < count; i++) {
    const start = offset, fixed = 42 + oidSize
    if (offset + fixed >= end) throw invalid()
    const mode = bytes.readUInt32BE(offset + 24).toString(8).padStart(6, '0')
    const oid = bytes.toString('hex', offset + OID_OFFSET, offset + OID_OFFSET + oidSize)
    const flags = bytes.readUInt16BE(offset + fixed - 2)
    if (flags & 0x3000) throw new Error('Unmerged Git indexes are unsupported.')
    if (mode === '040000') throw new Error('Sparse Git indexes are unsupported.')
    offset += fixed
    if ((flags & 0x4000) && (version !== 3 || offset + 2 >= end)) throw invalid()
    const ext = flags & 0x4000 ? bytes.readUInt16BE(offset) : 0
    if (flags & 0x4000) offset += 2
    if (ext & 0x4000) throw new Error('Skip-worktree and sparse Git indexes are unsupported.')
    const nul = bytes.indexOf(0, offset)
    if (nul < offset || nul >= end || (flags & 0xfff) !== Math.min(0xfff, nul - offset)) throw invalid()
    const key = bytes.toString('hex', offset, nul)
    offset = start + Math.ceil((nul + 1 - start) / 8) * 8
    if (offset > end || entries.has(key)) throw invalid()
    // Split indexes may have replacement entries whose paths live in the
    // shared index. Continue only far enough to identify their link extension.
    if (!key) splitPlaceholder = true
    else entries.set(key, { mode, oid, flags, ext, bytes: bytes.subarray(start, offset) })
  }
  // These are regenerable lookup/tree caches only. Reject anything whose
  // semantics would be lost by Git's temporary-index rewrite (e.g. REUC).
  while (offset < end) {
    if (offset + 8 > end) throw invalid()
    const signature = bytes.toString('latin1', offset, offset + 4)
    if (signature === 'link') throw new Error('Split Git indexes are unsupported.')
    if (signature === 'sdir') throw new Error('Sparse Git indexes are unsupported.')
    if (!['TREE', 'EOIE', 'IEOT'].includes(signature)) throw new Error('Unsupported Git index extension.')
    offset += 8 + bytes.readUInt32BE(offset + 4)
    if (offset > end) throw invalid()
  }
  if (splitPlaceholder) throw invalid()
  return entries
}

export function verifyWorkspaceGitIndex(before: WorkspaceGitIndexEntries, after: WorkspaceGitIndexEntries,
  key: string, expected: Pick<WorkspaceGitIndexRecord, 'mode' | 'oid'> | null): void {
  const next = after.get(key)
  if (expected ? !next || next.mode !== expected.mode || next.oid !== expected.oid ||
    (next.flags & 0xf000) !== 0 || next.ext !== 0 : next !== undefined)
    throw new Error('Prepared Git index does not contain the selected result.')
  if (after.size - Number(!!next) !== before.size - Number(before.has(key)))
    throw new Error('Prepared Git index changed unrelated entries.')
  for (const [path, record] of before) {
    if (path === key) continue
    const updated = after.get(path)?.bytes
    if (updated?.equals(record.bytes)) continue
    // Git's index rewrite can zero the cached size of a racily clean entry
    // whose worktree bytes changed. Preserve that invalidation, but no other
    // field of an unrelated record may change (including its OID and flags).
    if (!updated || updated.readUInt32BE(STAT_SIZE_OFFSET) !== 0 ||
      !updated.subarray(0, STAT_SIZE_OFFSET).equals(record.bytes.subarray(0, STAT_SIZE_OFFSET)) ||
      !updated.subarray(OID_OFFSET).equals(record.bytes.subarray(OID_OFFSET)))
      throw new Error('Prepared Git index changed unrelated entries.')
  }
}
