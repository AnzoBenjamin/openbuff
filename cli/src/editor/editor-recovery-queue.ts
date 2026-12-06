import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import type { EditorRecoverySnapshot } from './editor-persistence'

/** FULL synchronous commits acknowledge edits before the next terminal event.
 * Each process owns separate rows: another editor cannot replace its draft. */
export class EditorRecoveryQueue {
  private readonly owner = randomUUID()
  private readonly pending = new Map<string, EditorRecoverySnapshot | null>()
  private readonly db: Database

  constructor(location: string) {
    this.db = new Database(location, { strict: true })
    this.db.run('PRAGMA busy_timeout = 0')
    this.db.run('PRAGMA synchronous = FULL')
    this.db.run(`CREATE TABLE IF NOT EXISTS drafts (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, path TEXT NOT NULL,
      snapshot TEXT NOT NULL, UNIQUE(owner, path))`)
  }

  enqueue(path: string, snapshot: EditorRecoverySnapshot | null): void {
    this.pending.set(path, snapshot ? { ...snapshot } : null)
    this.flush()
  }

  flush(): void {
    // Delete only after COMMIT succeeds. Busy/disk-full errors retain retry state.
    for (const [path, snapshot] of this.pending) {
      this.db.transaction(() => {
        if (snapshot && !this.db.query('SELECT 1 FROM drafts WHERE owner = ? AND path = ?').get(this.owner, path) &&
          (this.db.query('SELECT count(*) AS n FROM drafts').get() as { n: number }).n >= 64)
          throw new Error('Recovery record limit reached')
        this.db.query('DELETE FROM drafts WHERE owner = ? AND path = ?').run(this.owner, path)
        if (snapshot) this.db.query('INSERT INTO drafts(owner, path, snapshot) VALUES (?, ?, ?)')
          .run(this.owner, path, JSON.stringify(snapshot))
      }).immediate()
      this.pending.delete(path)
    }
  }

  list(): unknown[] {
    return (this.db.query('SELECT snapshot FROM drafts ORDER BY seq DESC').all() as { snapshot: string }[])
      .map(row => JSON.parse(row.snapshot))
  }

  /** Explicit discard of a recovered path, never called by clean tracking. */
  discard(path: string): void {
    this.db.query('DELETE FROM drafts WHERE path = ?').run(path)
    this.pending.delete(path)
  }

  close(): void { this.db.close() }
}
