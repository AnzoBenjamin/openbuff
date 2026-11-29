import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react'

import { AGENT_MODE_TO_ID, type AgentMode } from '../utils/constants'
import {
  getGitCheckoutContextAsync,
  type GitCheckoutContext,
} from '../utils/git'
import {
  getModelRoutingRevision,
  resolveConfiguredComposerModel,
  subscribeToModelRouting,
} from '../utils/openbuff-provider'
import {
  composerUsageSnapshot,
  subscribeComposerUsage,
} from '../utils/usage-observations'

/** The selected route may differ from a request's eventual failover route. */
export function useComposerModel(
  agentMode: AgentMode,
  configurationGeneration: string,
  explicitAgentId?: string,
) {
  const revision = useSyncExternalStore(
    subscribeToModelRouting,
    getModelRoutingRevision,
  )
  return useMemo(() => {
    const agentId = explicitAgentId || AGENT_MODE_TO_ID[agentMode]
    return agentId ? resolveConfiguredComposerModel(agentId) : null
  }, [agentMode, configurationGeneration, explicitAgentId, revision])
}

/** Subscribe by session so late events from old turns can't repaint this session. */
export function useComposerUsage(sessionId: string) {
  const subscribe = useCallback(
    (listener: () => void) => subscribeComposerUsage(sessionId, listener),
    [sessionId],
  )
  const snapshot = useCallback(
    () => composerUsageSnapshot(sessionId),
    [sessionId],
  )
  return useSyncExternalStore(subscribe, snapshot)
}

export function useComposerGitContext(
  cwd: string | null,
  isStreaming: boolean,
) {
  const [observed, setObserved] = useState<{
    cwd: string
    context: GitCheckoutContext | null
  } | null>(null)
  useEffect(() => {
    if (!cwd || isStreaming) return
    let pending: AbortController | undefined
    const refresh = () => {
      pending?.abort()
      const request = new AbortController()
      pending = request
      void getGitCheckoutContextAsync({ cwd, signal: request.signal }).then(
        (context) => {
          if (request.signal.aborted) return
          setObserved((previous) => {
            const before = previous?.context
            if (
              previous?.cwd === cwd &&
              before?.worktree === context?.worktree &&
              before?.branch === context?.branch &&
              before?.remoteRepo === context?.remoteRepo
            )
              return previous
            return { cwd, context }
          })
        },
      )
    }
    refresh()
    const timer = setInterval(refresh, 10_000)
    return () => {
      clearInterval(timer)
      pending?.abort()
    }
  }, [cwd, isStreaming])
  return observed?.cwd === cwd ? observed.context : null
}
