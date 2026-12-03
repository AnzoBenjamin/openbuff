import { createContext } from 'react'

export type AgentActivityTarget = {
  turnId: string
  agentId: string
  spawnToolCallId?: string
  spawnIndex?: number
}

export const AgentActivityLink = createContext<((target: AgentActivityTarget) => void) | null>(null)
