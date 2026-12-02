import { useCallback, useEffect, useState } from 'react'

import type { LocalWorkspaceJobs } from '@openbuff/sdk'

export function readLocalJobs(jobs?: LocalWorkspaceJobs) {
  try {
    if (!jobs || jobs.isCurrent?.() === false) return undefined
    return jobs.snapshot()
  } catch {
    return undefined
  }
}

function observe(source?: LocalWorkspaceJobs) {
  const snapshot = readLocalJobs(source)
  return { source, snapshot, observedAt: snapshot ? Date.now() : undefined, live: !!snapshot }
}

export function useLocalWorkspaceJobs(source?: LocalWorkspaceJobs) {
  const [view, setView] = useState(() => observe(source))
  const refresh = useCallback(() => {
    const next = observe(source)
    setView((old) => next.live || old.source !== source ? next : { ...old, live: false })
  }, [source])
  useEffect(() => {
    if (!source) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = source.subscribe(() => {
      timer ??= setTimeout(() => {
        timer = undefined
        refresh()
      }, 75)
    })
    refresh()
    return () => {
      stop()
      clearTimeout(timer)
    }
  }, [source, refresh])
  return { ...(view.source === source ? view : observe(source)), refresh }
}
