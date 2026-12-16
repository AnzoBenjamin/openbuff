//! Disposable syntax trees for durable fact misses. SQLite owns the cache for
//! exactly one connection lifetime, including when the engine moves threads.
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::{
    cell::{RefCell, RefMut},
    collections::VecDeque,
    ffi::CStr,
};
use tree_sitter::{InputEdit, Point, Tree};

const MAX_TREES: usize = 64;
const MAX_FILE_BYTES: usize = 256 * 1024;
const MAX_INPUT_BYTES: usize = 2 * 1024 * 1024;
// Tree-sitter doesn't expose allocation sizes. Also cap dense syntax trees.
const MAX_NODES: usize = 256 * 1024;

type Fingerprint = [u8; 32];

struct Entry {
    key: Fingerprint,
    source: Box<str>,
    tree: Tree,
}

#[derive(Default)]
struct Cache {
    scope: Option<Fingerprint>,
    entries: VecDeque<Entry>,
    input_bytes: usize,
    nodes: usize,
}

impl Cache {
    fn remove(&mut self, index: usize) -> Entry {
        let entry = self.entries.remove(index).unwrap();
        self.input_bytes -= entry.source.len();
        self.nodes -= entry.tree.root_node().descendant_count();
        entry
    }
}

fn cache(conn: &Connection) -> Option<&RefCell<Cache>> {
    const NAME: &CStr = c"openbuff.intelligence.symbols.trees.v1";
    // SAFETY: this private client-data slot is only ever populated with a
    // RefCell<Cache>. Install once, never replace it, and borrow no longer than
    // the connection. Connection is !Sync and SQLite drops the slot on close.
    unsafe {
        if let Some(existing) = conn.get_clientdata::<RefCell<Cache>, _>(NAME).ok()? {
            return Some(existing);
        }
        conn.set_clientdata(NAME, Some(RefCell::new(Cache::default())))
            .ok()?
            .as_ref()
    }
}

fn scope(conn: &Connection, settings: &str) -> Option<Fingerprint> {
    let mut hash = Sha256::new();
    hash.update((settings.len() as u64).to_le_bytes());
    hash.update(settings);
    // Standalone symbols databases use the connection as the workspace. The
    // engine binds roots before indexing but doesn't pass a worktree ID here.
    // If there isn't a unique binding we cannot safely reuse relative paths.
    if conn
        .table_exists(Some(rusqlite::MAIN_DB), c"worktree_roots")
        .ok()?
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT repository_id, worktree_id, root FROM main.worktree_roots LIMIT 2",
            )
            .ok()?;
        let mut rows = stmt.query([]).ok()?;
        let row = rows.next().ok()??;
        for column in 0..3 {
            let part = row.get_ref(column).ok()?.as_bytes().ok()?;
            hash.update((part.len() as u64).to_le_bytes());
            hash.update(part);
        }
        if rows.next().ok()?.is_some() {
            return None;
        }
    }
    Some(hash.finalize().into())
}

pub(super) struct FileSlot<'a> {
    cache: RefMut<'a, Cache>,
    key: Fingerprint,
}

pub(super) fn for_file<'a>(
    conn: &'a Connection,
    path: &str,
    settings: &str,
    grammar_sha: &str,
) -> Option<FileSlot<'a>> {
    let scope = scope(conn, settings);
    let mut cache = cache(conn)?.try_borrow_mut().ok()?;
    if cache.scope != scope {
        *cache = Cache {
            scope,
            ..Cache::default()
        };
    }
    scope?;
    // Fixed-size keys bound retained metadata. The grammar digest includes
    // dialect, runtime and query assets, and the producer is fixed in-process.
    let key = Sha256::new()
        .chain_update(grammar_sha)
        .chain_update(path)
        .finalize()
        .into();
    Some(FileSlot { cache, key })
}

impl FileSlot<'_> {
    pub(super) fn take_edited(&mut self, source: &str) -> Option<Tree> {
        let index = self.cache.entries.iter().position(|e| e.key == self.key)?;
        let mut entry = self.cache.remove(index);
        if source.len() > MAX_FILE_BYTES {
            return None;
        }
        if entry.source.as_ref() != source {
            entry.tree.edit(&input_edit(&entry.source, source));
        }
        Some(entry.tree)
    }

    pub(super) fn store(mut self, source: &str, tree: Tree) {
        let nodes = tree.root_node().descendant_count();
        if source.len() > MAX_FILE_BYTES || nodes > MAX_NODES {
            return;
        }
        let cache = &mut self.cache;
        while cache.entries.len() >= MAX_TREES
            || cache.input_bytes + source.len() > MAX_INPUT_BYTES
            || cache.nodes + nodes > MAX_NODES
        {
            cache.remove(0);
        }
        cache.input_bytes += source.len();
        cache.nodes += nodes;
        cache.entries.push_back(Entry {
            key: self.key,
            source: source.into(),
            tree,
        });
    }
}

fn advance(mut point: Point, text: &str) -> Point {
    // Columns count bytes, including CR. Only LF starts a new row.
    for byte in text.bytes() {
        if byte == b'\n' {
            point.row += 1;
            point.column = 0;
        } else {
            point.column += 1;
        }
    }
    point
}

// One replacement enclosing every change. Compare non-overlapping prefix and
// suffix bytes, widening the replacement to whole UTF-8 characters at both ends.
fn input_edit(old: &str, new: &str) -> InputEdit {
    let mut start = old
        .bytes()
        .zip(new.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    while !old.is_char_boundary(start) || !new.is_char_boundary(start) {
        start -= 1;
    }
    let mut suffix = old[start..]
        .bytes()
        .rev()
        .zip(new[start..].bytes().rev())
        .take_while(|(a, b)| a == b)
        .count();
    while !old.is_char_boundary(old.len() - suffix) || !new.is_char_boundary(new.len() - suffix) {
        suffix -= 1;
    }
    let old_end = old.len() - suffix;
    let new_end = new.len() - suffix;
    let start_position = advance(Point::default(), &old[..start]);
    InputEdit {
        start_byte: start,
        old_end_byte: old_end,
        new_end_byte: new_end,
        start_position,
        old_end_position: advance(start_position, &old[start..old_end]),
        new_end_position: advance(start_position, &new[start..new_end]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::symbols::{ensure_symbols_schema, extract_structural_facts, parse_file_cached};

    fn connection() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        ensure_symbols_schema(&conn).unwrap();
        conn
    }

    fn parse(conn: &Connection, path: &str, source: &str, settings: &str) {
        assert!(
            !parse_file_cached(conn, path, source, settings, 0)
                .unwrap()
                .1
        );
    }

    #[test]
    fn edit_tracks_utf8_boundaries_and_byte_columns() {
        // é/ê share a leading byte and é/ĩ share a trailing byte.
        let edit = input_edit("a\r\n中éxé!", "a\r\n中ê\r\nçĩ!");
        assert_eq!(edit.start_byte, 6);
        assert_eq!(edit.old_end_byte, 11);
        assert_eq!(edit.new_end_byte, 14);
        assert_eq!(edit.start_position, Point::new(1, 3));
        assert_eq!(edit.old_end_position, Point::new(1, 8));
        assert_eq!(edit.new_end_position, Point::new(2, 4));
        let edit = input_edit("é\r\nx", "é\nx");
        assert_eq!(edit.start_position, Point::new(0, 2));
        assert_eq!(edit.old_end_position, Point::new(0, 3));
        assert_eq!(edit.new_end_position, edit.start_position);
    }

    #[test]
    fn changed_file_shares_an_unchanged_subtree_across_transactions() {
        let mut conn = connection();
        conn.execute_batch(
            "CREATE TABLE worktree_roots(repository_id, worktree_id, root);
             INSERT INTO worktree_roots VALUES ('repo', 'tree', '/root');",
        )
        .unwrap();
        let path = "src/mod.rs";
        let source = "fn unchanged() { first(); }\r\nfn middle() {}\r\nfn last() { old(); }";
        let tx = conn.transaction().unwrap();
        parse(&tx, path, source, "a");
        tx.commit().unwrap();
        // Keep the old tree alive so a cold parse cannot recycle its node IDs.
        let before = cache(&conn).unwrap().borrow().entries[0].tree.clone();
        let tx = conn.transaction().unwrap();
        parse(&tx, path, &source.replace("old", "replacement"), "a");
        tx.commit().unwrap();
        let state = cache(&conn).unwrap().borrow();
        assert_eq!(state.entries.len(), 1);
        let after = &state.entries[0].tree;
        let child_id = |tree: &Tree, i| tree.root_node().named_child(i).unwrap().id();
        assert_ne!(child_id(&before, 2), child_id(after, 2));
        assert_eq!(child_id(&before, 0), child_id(after, 0));
    }

    #[test]
    fn trees_are_connection_local_and_scope_changes_drop_prior_inputs() {
        let conn = connection();
        let other = connection();
        let path = "src/main.ts";
        let source = "function original() {}";
        parse(&conn, path, source, "a");
        let state = cache(&conn).unwrap();
        let before = state.borrow().entries[0].tree.root_node().id();
        parse(&other, path, "function other() {}", "a");
        for label in ["draft", "live-overlay"] {
            extract_structural_facts(path, "typescript", label, "function privateDraft() {}");
        }
        let count = || state.borrow().entries.len();
        assert_eq!(count(), 1);
        assert_eq!(state.borrow().entries[0].tree.root_node().id(), before);
        assert_eq!(state.borrow().entries[0].source.as_ref(), source);
        parse(&conn, "different.ts", "function two() {}", "b");
        assert_eq!(count(), 1);
        // Even a durable hit must retire the previous policy's inputs.
        assert!(parse_file_cached(&conn, path, source, "a", 2).unwrap().1);
        assert_eq!(count(), 0);
        conn.execute_batch(
            "CREATE TABLE worktree_roots(repository_id, worktree_id, root);
             INSERT INTO worktree_roots VALUES ('repo', 'one', '/one');",
        )
        .unwrap();
        parse(&conn, path, "function three() {}", "a");
        assert_eq!(count(), 1);
        conn.execute_batch("INSERT INTO worktree_roots VALUES ('repo', 'two', '/two')")
            .unwrap();
        parse(&conn, path, "function four() {}", "a");
        assert_eq!(count(), 0);
        assert_eq!(cache(&other).unwrap().borrow().entries.len(), 1);
    }

    #[test]
    fn count_and_byte_limits_evict_old_entries_and_bypass_large_inputs() {
        let conn = connection();
        for i in 0..=MAX_TREES {
            parse(&conn, &format!("{i}.rs"), &format!("fn f{i}() {{}}"), "a");
        }
        let state = cache(&conn).unwrap();
        assert_eq!(state.borrow().entries.len(), MAX_TREES);
        assert_eq!(&*state.borrow().entries[0].source, "fn f1() {}");
        let padding = format!("//{}", " ".repeat(MAX_FILE_BYTES - 3));
        for i in 0..=MAX_INPUT_BYTES / MAX_FILE_BYTES {
            parse(&conn, &format!("{i}.rs"), &format!("{padding}{i}"), "a");
        }
        assert_eq!(
            state.borrow().entries.len(),
            MAX_INPUT_BYTES / MAX_FILE_BYTES
        );
        parse(&conn, "1.rs", &format!("{padding}\r\n"), "a");
        let cache = state.borrow();
        assert!(cache.input_bytes < MAX_INPUT_BYTES);
        assert_eq!(
            cache.input_bytes,
            cache.entries.iter().map(|e| e.source.len()).sum::<usize>()
        );
    }
}
