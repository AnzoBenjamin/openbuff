import type { AgentContentBlock } from '../types/chat'

export interface StatusInfo {
  indicator: string
  label: string
  color: string
  text: string
}

/** Get status indicator, label, color, and formatted text based on agent status */
export function getAgentStatusInfo(
  status: AgentContentBlock['status'],
  theme: { primary: string; foreground: string; muted: string; error: string },
): StatusInfo {
  switch (status) {
    case 'running':
      return {
        indicator: '●',
        label: 'running',
        color: theme.primary,
        text: '● running',
      }
    case 'failed':
      return {
        indicator: '✗',
        label: 'failed',
        color: theme.error,
        text: '✗ failed',
      }
    case 'complete':
      return {
        indicator: '✓',
        label: 'completed',
        color: theme.foreground,
        text: 'completed ✓',
      }
    case 'partial':
      return {
        indicator: '◐',
        label: 'partial',
        color: theme.muted,
        text: '◐ partial',
      }
    case 'cancelled':
      return {
        indicator: '⊘',
        label: 'cancelled',
        color: theme.error,
        text: '⊘ cancelled',
      }
    case 'queued':
    case 'stopping':
      return { indicator: '○', label: status, color: theme.muted, text: `○ ${status}` }
    default:
      return {
        indicator: '○',
        label: 'outcome unknown',
        color: theme.muted,
        text: '○ outcome unknown',
      }
  }
}
