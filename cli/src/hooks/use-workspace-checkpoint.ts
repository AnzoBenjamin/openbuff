import { useEffect, useMemo, useState } from 'react'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { getAttachTarget, getCodebuffClient } from '../utils/codebuff-client'

import type { WorkspaceCheckpointObservation } from '../utils/workspace-navigation'

/** Sample one live attachment, with no session negotiation or local-history fallback. */
export function useWorkspaceCheckpoint(enabled: boolean, refresh = 0) {
  const chatId = getCurrentChatId()
  const cwd = getProjectRoot()
  const target = getAttachTarget()
  const scope = useMemo(() => ({ chatId, cwd, target }), [chatId, cwd, target])
  const activation = useMemo(() => enabled ? { scope, refresh } : undefined, [enabled, scope, refresh])
  const [sample, setSample] = useState<{
    scope: typeof scope
    activation: NonNullable<typeof activation>
    observation: WorkspaceCheckpointObservation
  }>()

  useEffect(() => {
    if (!activation || !scope.target) return
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    const current = () => !signal.aborted && getCurrentChatId() === scope.chatId && getProjectRoot() === scope.cwd && getAttachTarget() === scope.target
    const probe = async () => {
      if (!current()) return
      try {
        const { backend } = await getCodebuffClient()
        if (!current()) return
        const status = await backend.conversationStatus?.({ cwd: scope.cwd, signal })
        if (!current()) return
        if (status) {
          setSample({ scope, activation, observation: { freshness: 'live', status } })
          return
        }
      } catch {
        if (!current()) return
      } finally {
        if (current()) timer = setTimeout(() => void probe(), 1_000)
      }
      setSample((old) => old?.scope === scope
        ? { ...old, observation: { ...old.observation, freshness: 'last-seen' } }
        : undefined)
    }
    void probe()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [activation, scope])

  if (!activation || sample?.scope !== scope) return undefined
  return sample.activation === activation ? sample.observation
    : { ...sample.observation, freshness: 'last-seen' as const }
}
