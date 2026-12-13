import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
export type EncodedRecovery = { path: string; json: string }

export type WorkspaceViewRow = { id: string; revision: string; content: string }
const MAX_VIEW_BYTES = 8 * 1024 * 1024

type RecoveryEntry = readonly [path: string, json: string | null]

/** FULL synchronous commits acknowledge edits before the next terminal event.
 * Each process owns separate rows: another editor cannot replace its draft. */
export class EditorRecoveryQueue {
  private readonly owner = randomUUID()
  // Same schema as live rows, but normal dirty/clean tracking never touches these.
  private readonly retainedOwner = `retained:${this.owner}`
  private readonly pending = new Map<string, string | null>()
  private readonly db: Database

  constructor(location: string, private readonly prepareJournal: () => void = () => {}) {
    prepareJournal()
    this.db = new Database(location, { strict: true })
    try {
      this.db.run('PRAGMA busy_timeout = 0')
      this.db.run('PRAGMA synchronous = FULL')
      this.db.run(`CREATE TABLE IF NOT EXISTS drafts (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, path TEXT NOT NULL,
        snapshot TEXT NOT NULL, UNIQUE(owner, path))`)
    } catch (error) { this.db.close(); throw error }
  }

  // The editor has already verified the directory and database permissions.
  // Keep UI state separate from both source drafts and conversation history.
  private ensureViews() {
    this.prepareJournal()
    this.db.run(`CREATE TABLE IF NOT EXISTS workspace_views_v1 (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
      revision TEXT NOT NULL, content TEXT NOT NULL)`)
  }

  saveView(chatId: string, content: string): WorkspaceViewRow {
    if (!chatId || Buffer.byteLength(content) > MAX_VIEW_BYTES) throw new Error('Workspace view exceeds its recovery budget.')
    const id = `${this.owner}:${chatId}`, revision = randomUUID()
    this.ensureViews()
    this.prepareJournal()
    this.db.transaction(() => {
      this.db.run('INSERT OR REPLACE INTO workspace_views_v1(id,revision,content) VALUES (?,?,?)', [id, revision, content])
      const stats = this.db.query<{ n: number; bytes: number }, []>(
        'SELECT count(*) AS n, sum(length(CAST(content AS BLOB))) AS bytes FROM workspace_views_v1',
      ).get()!
      if (stats.n > 32 || stats.bytes > 32 * 1024 * 1024) throw new Error('Workspace recovery is full. Remove an old view from F7.')
    }).immediate()
    return { id, revision, content }
  }

  listViews(): WorkspaceViewRow[] {
    this.ensureViews()
    return this.db.query<WorkspaceViewRow, [number]>(`SELECT id, revision, content FROM workspace_views_v1
      WHERE length(CAST(content AS BLOB)) <= ? ORDER BY seq DESC LIMIT 32`).all(MAX_VIEW_BYTES)
  }

  /** Only used for an in-process dock return. The old editor has relinquished
   * these buffers with Keep. Never move a live row or a different writer's copy. */
  returnView(row: WorkspaceViewRow, drafts: readonly EncodedRecovery[]): WorkspaceViewRow {
    const [prior, chatId, extra] = row.id.split(':')
    if (!prior || !chatId || extra !== undefined || prior === this.owner || this.pending.size)
      throw new Error('Invalid workspace return owner.')
    const id = `${this.owner}:${chatId}`, revision = randomUUID()
    this.prepareJournal()
    this.db.transaction(() => {
      const moved = this.db.run(`UPDATE workspace_views_v1 SET id=?, revision=?
        WHERE id=? AND revision=? AND content=?`, [id, revision, row.id, row.revision, row.content])
      if (moved.changes !== 1) throw new Error('Workspace view changed during return.')
      const transfer = this.db.query('UPDATE drafts SET owner=? WHERE owner=? AND path=? AND snapshot=?')
      for (const { path, json } of drafts) {
        if (transfer.run(this.owner, `retained:${prior}`, path, json).changes !== 1)
          throw new Error('Retained draft changed during return.')
      }
    }).immediate()
    return { id, revision, content: row.content }
  }

  discardView(row: WorkspaceViewRow) {
    this.ensureViews()
    this.prepareJournal()
    const result = this.db.run('DELETE FROM workspace_views_v1 WHERE id=? AND revision=? AND content=?', [row.id, row.revision, row.content])
    if (result.changes !== 1) throw new Error('Workspace view changed. Refresh before trying again.')
  }

  enqueue(path: string, json: string | null): void {
    this.pending.set(path, json)
    this.flush()
  }

  flush(): void {
    // Delete only after COMMIT succeeds. Busy/disk-full errors retain retry state.
    for (const [path, snapshot] of this.pending) {
      this.commit(this.owner, [[path, snapshot]])
      this.pending.delete(path)
    }
  }

  /** Unlike a typing error, a refused proposal was never installed in memory
   * and must never be included in a later retry. Existing pending edits remain. */
  commitBatch(entries: readonly RecoveryEntry[]): void {
    this.commit(this.owner, new Map([...this.pending, ...entries]))
    this.pending.clear()
  }

  retain(snapshots: readonly EncodedRecovery[]): void {
    const paths = new Map(snapshots.map(snapshot => [snapshot.path, snapshot.json]))
    this.commit(this.retainedOwner, paths, () => {
      const remove = this.db.query('DELETE FROM drafts WHERE owner = ? AND path = ?')
      for (const path of paths.keys()) remove.run(this.owner, path)
    })
    for (const path of paths.keys()) this.pending.delete(path)
  }

  private commit(owner: string, entries: Iterable<RecoveryEntry>, before?: () => void): void {
    this.prepareJournal()
    this.db.transaction(() => {
      before?.()
      const remove = this.db.query('DELETE FROM drafts WHERE owner = ? AND path = ?')
      const insert = this.db.query('INSERT INTO drafts(owner, path, snapshot) VALUES (?, ?, ?)')
      for (const [path, snapshot] of entries) {
        remove.run(owner, path)
        if (snapshot !== null) insert.run(owner, path, snapshot)
      }
      if ((this.db.query('SELECT count(*) AS n FROM drafts').get() as { n: number }).n > 64)
        throw new Error('Recovery record limit reached')
    }).immediate()
  }

  list(): unknown[] {
    return (this.db.query('SELECT snapshot FROM drafts ORDER BY seq DESC').all() as { snapshot: string }[])
      .map(row => JSON.parse(row.snapshot))
  }

  /** Explicit discard of a recovered path, never called by clean tracking. */
  discard(path: string): void {
    this.prepareJournal()
    this.db.query('DELETE FROM drafts WHERE path = ?').run(path)
    this.pending.delete(path)
  }

  close(): void { this.db.close() }
}
