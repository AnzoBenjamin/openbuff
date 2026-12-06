import type { WorkspaceFileEntry, WorkspaceFilesPort } from '../../workspace/workspace-files'

const PAGE_SIZE = 256
const MAX_PAGES = 16
const MAX_DIRECTORIES = 48 // including root; retain collapsed folders until the cache fills
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const compare = (a: WorkspaceFileEntry, b: WorkspaceFileEntry) => Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
  collator.compare(a.name, b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
export const fileTreeParent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const below = (parent: string, path: string) => parent === '' ? path !== '' : path.startsWith(`${parent}/`)
const displayPath = (path: string) => path ? `${path}/` : '/'

type Page = { entries: WorkspaceFileEntry[]; pages: number; revision?: string; nextOffset?: number; truncated: boolean }
type Directory = { page?: Page; pending?: { controller: AbortController; done: Promise<boolean> }; error?: string }
export type FileTreeRow = { key: string; path: string; label: string; file: WorkspaceFileEntry; depth: number; expanded: boolean }
type Snapshot = { rows: FileTreeRow[]; state: string; notice: string; lastSeen: boolean }
const initial: Snapshot = { rows: [], state: 'Loading…', notice: '', lastSeen: false }
const unchanged = { subscribe: () => () => {}, getSnapshot: () => initial }
export const emptyRepositoryFileTree = unchanged

/** A fresh instance per port/scope. It owns only directory observations, never editor state. */
export function createRepositoryFileTree(files: WorkspaceFilesPort) {
  const directories = new Map<string, Directory>()
  const expanded = new Set<string>()
  const listeners = new Set<() => void>()
  let snapshot = initial
  let active = false
  let revealing = 0
  let operation = 0
  let notice = ''

  const isOpen = (path: string): boolean => {
    for (let current = path; current; current = fileTreeParent(current)) if (!expanded.has(current)) return false
    return true
  }
  function publish() {
    const rows: FileTreeRow[] = []
    const shownDirectories = ['']
    const stack = [{ entries: directories.get('')?.page?.entries ?? [], index: 0 }]
    while (stack.length) {
      const frame = stack.at(-1)!
      const file = frame.entries[frame.index++]
      if (!file) { stack.pop(); continue }
      const open = file.kind === 'directory' && expanded.has(file.path)
      rows.push({ key: file.path, path: file.path, label: file.name, file, depth: stack.length - 1, expanded: open })
      if (open) {
        shownDirectories.push(file.path)
        const children = directories.get(file.path)?.page?.entries
        if (children?.length) stack.push({ entries: children, index: 0 })
      }
    }
    const root = directories.get('')
    const visible = shownDirectories.map(path => [path, directories.get(path)] as const)
    const failed = visible.find(([, state]) => state?.error)
    const pending = visible.find(([, state]) => state?.pending)
    const capped = visible.find(([, state]) => state?.page?.truncated && state.page.nextOffset === undefined)
    snapshot = {
      rows,
      state: root?.page ? rows.length ? '' : 'Empty directory.' : root?.error ? `Unable to load: ${root.error}` : 'Loading…',
      notice: failed && (failed[0] || root?.page) ? `${displayPath(failed[0])}: ${failed[1]!.error}` : notice ||
        (pending?.[0] ? `Loading ${displayPath(pending[0])}…` : capped ? 'Directory listing capped; some entries are not shown.' : ''),
      lastSeen: !!failed,
    }
    for (const listener of listeners) listener()
  }

  function forget(path: string) {
    for (const [key, state] of directories) if (key === path || below(path, key)) {
      state.pending?.controller.abort()
      directories.delete(key)
    }
    for (const key of expanded) if (key === path || below(path, key)) expanded.delete(key)
  }

  function remember(path: string) {
    const existing = directories.get(path)
    if (existing) { directories.delete(path); directories.set(path, existing); return existing }
    if (directories.size >= MAX_DIRECTORIES) {
      const victim = [...directories.keys()].find(key => !isOpen(key))
      if (victim === undefined) { notice = 'Collapse a folder to open more directories.'; publish(); return }
      forget(victim)
    }
    const state: Directory = {}
    directories.set(path, state)
    return state
  }

  async function read(path: string, kind: 'ensure' | 'more' | 'refresh'): Promise<boolean> {
    if (!active || !isOpen(path)) return false
    const state = remember(path)
    if (!state) return false
    if (state.pending && kind !== 'refresh') return state.pending.done
    const previous = state.page
    if (kind === 'ensure' && previous) return true
    if (kind === 'more' && previous?.nextOffset === undefined) return false
    state.pending?.controller.abort()
    state.error = undefined
    const controller = new AbortController()
    const current = () => active && !controller.signal.aborted && directories.get(path) === state && state.pending?.controller === controller
    // Defer the fetch one microtask so ownership is installed even for a port that throws synchronously.
    const done = Promise.resolve().then(async () => {
      if (!current()) return false
      try {
        let next = kind === 'more' ? previous : undefined
        const count = kind === 'refresh' ? previous?.pages ?? 1 : 1
        for (let i = 0; i < count; i++) {
          const offset = next?.nextOffset
          const result = await files.listDirectory(path, controller.signal, { offset, limit: PAGE_SIZE, revision: next?.revision })
          if (!current()) return false
          if (next && next.revision !== result.revision) throw new Error('Directory revision changed; press R to refresh.')
          const entries = new Map(next?.entries.map(entry => [entry.path, entry]))
          for (const entry of result.entries.slice(0, PAGE_SIZE)) {
            if (entry.path && fileTreeParent(entry.path) === path && entry.path.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')) {
              entries.set(entry.path, entry)
            }
          }
          const pages = (next?.pages ?? 0) + 1
          if (result.nextOffset !== undefined && (!Number.isSafeInteger(result.nextOffset) || result.nextOffset <= (offset ?? 0))) {
            throw new Error('Directory page cursor did not advance; press R to refresh.')
          }
          const oversized = result.entries.length > PAGE_SIZE
          next = { entries: [...entries.values()].sort(compare), pages, revision: result.revision,
            nextOffset: pages < MAX_PAGES && !oversized ? result.nextOffset : undefined,
            truncated: result.truncated || result.nextOffset !== undefined || oversized }
          if (next.nextOffset === undefined) break
        }
        state.page = next!
        const children = new Set(next!.entries.filter(entry => entry.kind === 'directory').map(entry => entry.path))
        for (const child of new Set([...directories.keys(), ...expanded])) {
          if (child && fileTreeParent(child) === path && !children.has(child)) forget(child)
        }
        return true
      } catch (error) {
        if (!current()) return false
        state.error = error instanceof Error ? error.message : String(error)
        if (kind !== 'more') state.page = undefined
        return false
      } finally {
        if (current()) { state.pending = undefined; publish() }
      }
    })
    state.pending = { controller, done }
    publish()
    return done
  }

  async function visit(path: string, refresh: boolean, current: () => boolean) {
    if (!current() || !isOpen(path)) return
    if (!(await read(path, refresh ? 'refresh' : 'ensure')) || !current() || !isOpen(path)) return
    for (const child of directories.get(path)?.page?.entries ?? []) if (child.kind === 'directory' && expanded.has(child.path)) {
      await visit(child.path, refresh, current)
    }
  }

  function expand(path: string) {
    if (!active || expanded.has(path) || !isOpen(fileTreeParent(path))) return
    notice = ''
    if (!remember(path)) return
    expanded.add(path)
    publish()
    return visit(path, false, () => active)
  }

  return {
    getSnapshot: () => active ? snapshot : initial,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    expandedPaths: () => [...expanded],
    start(paths: readonly string[]) {
      active = true
      for (const path of paths) expanded.add(path)
      publish()
      void visit('', false, () => active)
    },
    stop() {
      active = false; operation++; revealing++
      for (const state of directories.values()) { state.pending?.controller.abort(); state.pending = undefined }
    },
    expand,
    collapse(path: string) {
      if (!expanded.delete(path)) return
      notice = ''
      for (const [child, state] of directories) if (child === path || below(path, child)) {
        state.pending?.controller.abort(); state.pending = undefined
      }
      publish()
    },
    pageTarget(row?: { path: string; expanded?: boolean }) {
      let path = row?.expanded ? row.path : fileTreeParent(row?.path ?? '')
      for (;;) {
        if (directories.get(path)?.page?.nextOffset !== undefined) return path
        if (!path) return undefined
        path = fileTreeParent(path)
      }
    },
    more(path: string) { notice = ''; return read(path, 'more') },
    refresh() {
      notice = ''; revealing++
      const generation = ++operation
      // Collapsed branches must not silently resurrect pre-refresh pages.
      // Forget cached bytes, not open intent below a collapsed ancestor.
      for (const [path, state] of directories) if (!isOpen(path)) {
        state.page = undefined; state.error = undefined
      }
      return visit('', true, () => active && generation === operation)
    },
    async refreshObserved(paths: readonly string[]) {
      const generation = operation
      for (const path of paths) {
        // Let an already accepted page complete rather than canceling it on a watch tick.
        await directories.get(path)?.pending?.done
        if (!active || generation !== operation) return
        if (isOpen(path)) await read(path, 'refresh')
      }
    },
    cancelReveal() { revealing++ },
    async reveal(path: string): Promise<FileTreeRow | undefined> {
      const generation = ++revealing
      const current = () => active && generation === revealing
      let parent = ''
      for (const name of path.split('/')) {
        const child = parent ? `${parent}/${name}` : name
        if (!(await read(parent, 'ensure')) || !current()) return
        let page = directories.get(parent)?.page
        while (page?.nextOffset !== undefined && !page.entries.some(entry => entry.path === child)) {
          if (!(await read(parent, 'more')) || !current()) return
          page = directories.get(parent)?.page
        }
        const entry = page?.entries.find(file => file.path === child)
        if (entry && child === path) return snapshot.rows.find(row => row.key === path)
        if (entry?.kind !== 'directory') break
        await expand(child)
        if (!current()) return
        if (!isOpen(child)) return
        parent = child
      }
      if (current()) { notice = 'File not found in the current Files scope or page limits.'; publish() }
      return undefined
    },
  }
}
