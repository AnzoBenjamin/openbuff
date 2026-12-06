import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { EditorRecoverySnapshot } from './editor-persistence'

type RecoveryEntry = readonly [path: string, snapshot: EditorRecoverySnapshot | null]

/** FULL synchronous commits acknowledge edits before the next terminal event.
 * Each process owns separate rows: another editor cannot replace its draft. */
export class EditorRecoveryQueue {
  private readonly owner = randomUUID()
  // Same schema as live rows, but normal dirty/clean tracking never touches these.
  private readonly retainedOwner = `retained:${this.owner}`
  private readonly pending = new Map<string, EditorRecoverySnapshot | null>()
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

  enqueue(path: string, snapshot: EditorRecoverySnapshot | null): void {
    this.pending.set(path, snapshot ? { ...snapshot } : null)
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

  retain(snapshots: readonly EditorRecoverySnapshot[]): void {
    const paths = new Map(snapshots.map(snapshot => [snapshot.path, snapshot]))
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
        if (snapshot) insert.run(owner, path, JSON.stringify(snapshot))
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
