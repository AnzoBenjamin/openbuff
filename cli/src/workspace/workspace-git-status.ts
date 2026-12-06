import { decodeGit, nulRecords, oidPattern, safeGitPath } from './workspace-git-observe'

import type { WorkspaceChangeEntry, WorkspaceGitIndexEntry, WorkspaceGitObject } from './workspace-git'

export type LiveRow = Omit<WorkspaceChangeEntry, 'group' | 'basis'> & {
  group: Exclude<WorkspaceChangeEntry['group'], 'comparison' | 'combined'>
  headEntry: WorkspaceGitObject | null
  index: readonly WorkspaceGitIndexEntry[]
  submodule?: boolean
  intentToAdd?: boolean
}

export const rowId = (group: WorkspaceChangeEntry['group'], path: string) => JSON.stringify([group, path])

function parseObject(mode: string, oid: string): WorkspaceGitObject | null {
  if (!/^(?:000000|100644|100755|120000|160000)$/.test(mode) || !oidPattern.test(oid) ||
      (mode === '000000') !== /^0+$/.test(oid)) throw new Error('Invalid Git object metadata.')
  return mode === '000000' ? null : { mode, oid }
}

function splitPrefix(record: Buffer, columns: number) {
  let end = -1
  for (let i = 0; i < columns; i++) {
    end = record.indexOf(32, end + 1)
    if (end < 0) throw new Error('Incomplete Git status metadata.')
  }
  return { fields: record.subarray(0, end).toString('latin1').split(' '), path: decodeGit(record.subarray(end + 1)) }
}

export function parseStatus(bytes: Buffer) {
  const records = nulRecords(bytes, 'status')
  const entries: LiveRow[] = []
  let head: string | null | undefined
  let headRef: string | undefined
  let skipped = 0
  const add = (path: string, group: LiveRow['group'], status: string, headEntry: WorkspaceGitObject | null,
    index: readonly WorkspaceGitIndexEntry[], previousPath?: string, submodule?: boolean) => {
    entries.push({ id: rowId(group, path), path, group, status, headEntry, index,
      ...(previousPath !== undefined ? { previousPath } : {}), ...(submodule ? { submodule } : {}),
    })
  }
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!
    switch (record[0]) {
      case 35: { // # branch metadata
        const text = record.toString('latin1')
        if (text.startsWith('# branch.oid ')) {
          const oid = text.slice(13)
          if (head !== undefined || (oid !== '(initial)' && !oidPattern.test(oid)))
            throw new Error('Invalid Git HEAD metadata.')
          head = oid === '(initial)' ? null : oid
        } else if (text.startsWith('# branch.head ')) {
          // Preserve even raw non-UTF-8 branch identity without aliasing names.
          headRef = record.subarray(14).toString('base64')
        }
        continue
      }
      case 63: { // ? <path>
        const path = decodeGit(record.subarray(2))
        if (record[1] !== 32) throw new Error('Invalid Git untracked status.')
        if (!path || !safeGitPath(path)) skipped++
        else add(path, 'untracked', '?', null, [])
        continue
      }
    }
    const type = record[0]
    const columns = type === 49 ? 8 : type === 50 ? 9 : type === 117 ? 10 : 0
    if (!columns) throw new Error('Unrecognized Git status; changes are unavailable.')
    const { fields, path } = splitPrefix(record, columns)
    const xy = fields[1]!
    const submodule = fields[2]!.startsWith('S') || fields.slice(3, type === 117 ? 7 : 6).includes('160000')
    if (!/^[.MADRCUT]{2}$/.test(xy)) throw new Error('Invalid Git change status.')
    const previous = type === 50 ? records[++i] : undefined
    if (type === 50 && (!previous?.length || !/^[RC]\d+$/.test(fields[8]!)))
      throw new Error('Incomplete Git rename status.')
    const previousPath = previous && decodeGit(previous)
    if (!path || !safeGitPath(path) || (previous && (!previousPath || !safeGitPath(previousPath)))) { skipped++; continue }
    if (type === 117) {
      const index: WorkspaceGitIndexEntry[] = []
      for (const stage of [1, 2, 3] as const) {
        const object = parseObject(fields[stage + 2]!, fields[stage + 6]!)
        if (object) index.push({ stage, ...object })
      }
      // The index exposes the conflict stages. The actual HEAD commit identity
      // is bound separately; stage 2 is not necessarily the HEAD tree entry.
      add(path, 'conflict', xy, null, index, undefined, submodule)
    } else {
      const headEntry = parseObject(fields[3]!, fields[6]!)
      const object = parseObject(fields[4]!, fields[7]!)
      const index = object ? [{ stage: 0 as const, ...object }] : []
      if (xy[0] !== '.') add(path, 'staged', xy[0]!, headEntry, index, previousPath, submodule)
      // Porcelain deliberately hides intent-to-add entries from the index side.
      // Keep the flag so the row can capture the real stage-0 entry separately.
      if (xy[1] !== '.') {
        add(path, 'unstaged', xy[1]!, previousPath ? null : headEntry, index, undefined, submodule)
        if (xy === '.A' && !object) entries.at(-1)!.intentToAdd = true
      }
    }
  }
  if (head === undefined || headRef === undefined) throw new Error('Incomplete Git HEAD metadata.')
  return { entries, skipped, head, headRef }
}

export function parseIndexEntry(bytes: Buffer, path: string): WorkspaceGitIndexEntry {
  const rows = nulRecords(bytes, 'index metadata')
  const row = rows.length === 1 ? rows[0] : undefined
  const tab = row?.indexOf(9) ?? -1
  const match = tab > 0 && /^(\d{6}) ([0-9a-f]+) 0$/.exec(row!.subarray(0, tab).toString('latin1'))
  const object = match ? parseObject(match[1]!, match[2]!) : null
  if (!object || decodeGit(row!.subarray(tab + 1)) !== path) throw new Error('Incomplete Git index metadata.')
  return { stage: 0, ...object }
}

export interface RawDelta {
  path: string
  previousPath?: string
  status: string
  before: WorkspaceGitObject | null
  after: WorkspaceGitObject | null
}

/** Parses the NUL-delimited output of `diff --raw` or `diff-tree --raw`. */
export function parseRawDiff(bytes: Buffer, worktree = false) {
  const records = nulRecords(bytes, 'diff metadata')
  const rows: RawDelta[] = []
  let skipped = 0
  for (let i = 0; i < records.length;) {
    const header = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDTU]|[RC]\d+|M\d+)$/.exec(records[i++]!.toString('latin1'))
    if (!header || !records[i]?.length) throw new Error('Invalid or incomplete Git diff metadata.')
    const first = decodeGit(records[i++]!)
    const kind = header[5]![0]!
    const pair = kind === 'R' || kind === 'C'
    if (pair && !records[i]?.length) throw new Error('Incomplete Git diff rename metadata.')
    const path = pair ? decodeGit(records[i++]!) : first
    if (!path || !safeGitPath(path) || (pair && (!first || !safeGitPath(first)))) { skipped++; continue }
    rows.push({ path, ...(pair ? { previousPath: first } : {}), status: kind,
      before: parseObject(header[1]!, header[3]!),
      // Git leaves the new worktree object ID at zero in raw diff headers.
      after: worktree && /^0+$/.test(header[4]!) ? null : parseObject(header[2]!, header[4]!),
    })
  }
  return { rows, skipped }
}
