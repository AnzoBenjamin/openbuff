import { useEffect, useRef, useState } from 'react'

import { observeDockWorktree, openWorktreeDock, type WorktreeDockEntry } from '../workspace/worktree-dock'

type Observation = Awaited<ReturnType<typeof observeDockWorktree>>
type View = { profile: string; entries: readonly WorktreeDockEntry[]; observations: readonly Observation[]; loading: boolean; issue?: string }
const emptyEntries: readonly WorktreeDockEntry[] = []
const emptyObservations: readonly Observation[] = []

/** No path inventory. Only these pinned roots are read, while the dock/board is visible. */
export function useWorktreeDock(profile: string, enabled: boolean, currentRoot: string) {
  const reviewed = useRef<{ profile: string; currentRoot: string; store: ReturnType<typeof openWorktreeDock> } | undefined>(undefined)
  const [revision, refreshRevision] = useState(0)
  const [view, setView] = useState<View>()
  const read = useRef<number>(0)
  const current = useRef({ profile, enabled, currentRoot }); current.current = { profile, enabled, currentRoot }
  const refresh = () => {
    reviewed.current = undefined
    read.current++
    setView(old => old?.profile === profile ? { ...old, loading: true, observations: emptyObservations } : old)
    refreshRevision(value => value + 1)
  }
  useEffect(() => {
    if (!enabled) return
    const attempt = ++read.current
    const ours = () => read.current === attempt && current.current.enabled && current.current.profile === profile && current.current.currentRoot === currentRoot
    let entries: readonly WorktreeDockEntry[]
    try {
      const store = openWorktreeDock(profile)
      entries = store.list()
      reviewed.current = { profile, currentRoot, store }
    } catch { if (ours()) setView({ profile, entries: emptyEntries, observations: emptyObservations, loading: false, issue: 'Could not read this profile’s worktree dock.' }); return }
    setView({ profile, entries, observations: emptyObservations, loading: true })
    void (async () => {
      const observations: Observation[] = []
      // Each read uses a bounded, identity-checked source. A superseded request stops at the next root.
      for (const entry of entries) {
        if (!ours()) return
        if (entry.root === currentRoot) continue
        try { observations.push(await observeDockWorktree(entry, profile)) }
        catch { observations.push({ entry, unavailable: 'Observation refused.' }) }
      }
      if (ours()) setView({ profile, entries, observations, loading: false })
    })()
    return () => { if (read.current === attempt) read.current++; reviewed.current = undefined }
  }, [enabled, profile, currentRoot, revision])
  const mutate = (change: (store: ReturnType<typeof openWorktreeDock>) => readonly WorktreeDockEntry[]) => {
    const basis = reviewed.current
    if (!basis || !current.current.enabled || current.current.profile !== profile || basis.currentRoot !== current.current.currentRoot || basis.profile !== profile)
      throw new Error('Worktree dock scope changed. Refresh before editing.')
    const entries = change(basis.store)
    setView({ profile, entries, observations: emptyObservations, loading: true })
    refresh()
  }
  const visible = view?.profile === profile && enabled ? view : undefined
  return {
    entries: visible?.entries ?? emptyEntries, observations: visible?.observations ?? emptyObservations,
    loading: visible?.loading ?? enabled, issue: visible?.issue, refresh,
    contains: (entry: WorktreeDockEntry) => {
      if (!current.current.enabled || current.current.profile !== profile) return false
      try { return openWorktreeDock(profile).list().some(row => row.root === entry.root && row.identity === entry.identity) } catch { return false }
    },
    add: (entry: WorktreeDockEntry) => mutate(store => store.add(entry)),
    remove: (entry: WorktreeDockEntry) => mutate(store => store.remove(entry)),
    setGroup: (entry: WorktreeDockEntry, group?: string) => mutate(store => store.setGroup(entry, group)),
  }
}
