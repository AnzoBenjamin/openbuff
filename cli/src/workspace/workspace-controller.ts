import {
  popWorkspaceRoute,
  pushWorkspaceRoute,
  workspaceRouteKey,
} from '../utils/workspace-navigation'

import type { WorkspaceRoute } from '../utils/workspace-navigation'

export interface WorkspaceScope {
  chatId: string
  cwd: string
  attachment: unknown
}

export interface WorkspaceFrameState extends WorkspaceScope {
  routes: readonly WorkspaceRoute[]
  focus: 'chat' | 'content'
}

export type WorkspaceCommand =
  | { type: 'open'; route: WorkspaceRoute }
  | { type: 'push'; route: WorkspaceRoute }
  | { type: 'back'; expected: WorkspaceRoute }
  | { type: 'chat' }
  | { type: 'focus'; pane: 'chat' | 'content' }

export type WorkspaceCommandResult =
  | { ok: true; state: WorkspaceFrameState | null }
  | { ok: false; reason: string }

/** A pure UI transition boundary; never switches sessions or their drafts. */
export function dispatchWorkspaceCommand(
  state: WorkspaceFrameState | null,
  scope: WorkspaceScope,
  command: WorkspaceCommand,
  barrier?: string,
): WorkspaceCommandResult {
  if (barrier) return { ok: false, reason: barrier }
  if (state && (state.chatId !== scope.chatId || state.cwd !== scope.cwd
    || state.attachment !== scope.attachment)) {
    return { ok: false, reason: 'Workspace scope is stale' }
  }

  switch (command.type) {
    case 'open':
      return { ok: true, state: { ...scope, routes: [command.route], focus: 'content' } }
    case 'push': {
      const routes = state?.routes ?? []
      const key = workspaceRouteKey(command.route)
      if (routes.length >= 8 && !routes.some((route) => workspaceRouteKey(route) === key)) {
        return { ok: false, reason: 'Workspace route stack is full (maximum 8)' }
      }
      const next = pushWorkspaceRoute(routes, command.route)
      if (state && next === routes) return { ok: true, state }
      return { ok: true, state: { ...scope, routes: next, focus: 'content' } }
    }
    case 'back': {
      const top = state?.routes.at(-1)
      if (!state || !top || workspaceRouteKey(top) !== workspaceRouteKey(command.expected)) {
        return { ok: false, reason: 'Expected workspace route is not on top' }
      }
      const routes = popWorkspaceRoute(state.routes)
      return { ok: true, state: routes.length ? { ...state, routes, focus: 'content' } : null }
    }
    case 'chat':
      return { ok: true, state: null }
    case 'focus': {
      const top = state?.routes.at(-1)
      if (!state) return { ok: false, reason: 'No workspace route to focus' }
      if (command.pane === 'chat' && top?.kind !== 'files' && top?.kind !== 'changes') {
        return { ok: false, reason: 'Chat focus requires a docked files or changes route' }
      }
      return { ok: true, state: state.focus === command.pane ? state : { ...state, focus: command.pane } }
    }
  }
}

/** Preemption is derived, so dismissing it restores the unchanged pane focus. */
export function resolveWorkspaceFocus(input: {
  question: boolean
  approval: boolean
  modal: boolean
  route: boolean
  pane: 'chat' | 'content'
  docked: boolean
}): 'question' | 'approval' | 'modal' | 'chat' | 'content' {
  if (input.question) return 'question'
  if (input.approval) return 'approval'
  if (input.modal) return 'modal'
  if (!input.route || (input.docked && input.pane === 'chat')) return 'chat'
  return 'content'
}
