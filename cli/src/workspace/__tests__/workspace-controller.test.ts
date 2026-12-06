import { describe, expect, test } from 'bun:test'

import { dispatchWorkspaceCommand, resolveWorkspaceFocus } from '../workspace-controller'

import type { WorkspaceRoute } from '../../utils/workspace-navigation'
import type { WorkspaceCommand, WorkspaceFrameState, WorkspaceScope } from '../workspace-controller'

const scope: WorkspaceScope = { chatId: 'live-chat', cwd: '/worktree', attachment: {} }
const files: WorkspaceRoute = { kind: 'files' }
const changes: WorkspaceRoute = { kind: 'changes' }

function dispatch(state: WorkspaceFrameState | null, command: WorkspaceCommand) {
  const result = dispatchWorkspaceCommand(state, scope, command)
  if (!result.ok) throw new Error(result.reason)
  return result.state
}

function frame(routes: readonly WorkspaceRoute[] = [files]): WorkspaceFrameState {
  return { ...scope, routes, focus: 'content' }
}

describe('dispatchWorkspaceCommand', () => {
  test('browses during a live turn without requiring a busy barrier or effects', () => {
    const opened = dispatch(null, { type: 'open', route: files })!
    const pushed = dispatch(opened, { type: 'push', route: changes })!
    expect(opened).toEqual({ ...scope, routes: [files], focus: 'content' })
    expect(pushed.routes).toEqual([files, changes])
    expect(dispatch(pushed, { type: 'open', route: { kind: 'jobs' } })?.routes).toEqual([{ kind: 'jobs' }])
    expect(dispatch(pushed, { type: 'chat' })).toBeNull()
    expect(dispatch(null, { type: 'push', route: files })).toEqual(opened)
    expect(dispatchWorkspaceCommand(null, scope, { type: 'open', route: files }, '').ok).toBe(true)
  })

  test('barriers refuse every command before accessing state or scope', () => {
    const inaccessible = new Proxy({} as WorkspaceFrameState, {
      get() { throw new Error('must not inspect state') },
    })
    const commands: WorkspaceCommand[] = [
      { type: 'open', route: files }, { type: 'push', route: files },
      { type: 'back', expected: files }, { type: 'chat' }, { type: 'focus', pane: 'chat' },
    ]
    for (const command of commands) {
      for (const state of [null, inaccessible]) {
        expect(dispatchWorkspaceCommand(state, scope, command, 'approval pending'))
          .toEqual({ ok: false, reason: 'approval pending' })
      }
    }
  })

  test('rejects stale session, worktree and strict attachment identity without substituting a target', () => {
    const attachment = Object.freeze({ token: 'same-value' })
    const current = Object.freeze({ ...frame(), attachment })
    const commands: WorkspaceCommand[] = [
      { type: 'open', route: { kind: 'history', chatId: 'other' } },
      { type: 'push', route: files }, { type: 'back', expected: files },
      { type: 'chat' }, { type: 'focus', pane: 'content' },
    ]
    for (const changed of [{ chatId: 'other' }, { cwd: '/other-worktree' }, { attachment: { token: 'same-value' } }]) {
      for (const command of commands) {
        expect(dispatchWorkspaceCommand(current, { ...current, ...changed }, command))
          .toEqual({ ok: false, reason: 'Workspace scope is stale' })
      }
    }
    const opaque = { toJSON() { throw new Error('do not serialize authority') } }
    expect(dispatchWorkspaceCommand({ ...current, attachment: opaque }, { ...scope, attachment: opaque }, { type: 'chat' }))
      .toEqual({ ok: true, state: null })
    expect(current.routes).toEqual([files])
  })

  test('back requires the exact top route including identifiers', () => {
    const history: WorkspaceRoute = { kind: 'history', chatId: 'saved' }
    const state = frame([files, history])
    for (const expected of [files, { kind: 'history', chatId: 'other' } as WorkspaceRoute]) {
      expect(dispatchWorkspaceCommand(state, scope, { type: 'back', expected }).ok).toBe(false)
    }
    const previous = dispatch(state, { type: 'back', expected: { ...history } })!
    expect(previous.routes).toEqual([files])
    expect(dispatch(previous, { type: 'back', expected: files })).toBeNull()
    expect(dispatchWorkspaceCommand(null, scope, { type: 'back', expected: files }).ok).toBe(false)
    expect(state.routes).toEqual([files, history])
  })

  test('refuses overflow at eight but allows deduplication and replacing the stack', () => {
    const routes: WorkspaceRoute[] = Array.from({ length: 8 }, (_, i) => ({ kind: 'history', chatId: String(i) }))
    const state = frame(Object.freeze(routes))
    expect(dispatchWorkspaceCommand(state, scope, { type: 'push', route: files }))
      .toEqual({ ok: false, reason: 'Workspace route stack is full (maximum 8)' })
    expect(dispatch(state, { type: 'push', route: { kind: 'history', chatId: '3' } })?.routes).toEqual(routes.slice(0, 4))
    expect(dispatch(state, { type: 'push', route: { kind: 'history', chatId: '7' } })).toBe(state)
    expect(dispatch(state, { type: 'open', route: files })?.routes).toEqual([files])
    expect(state.routes).toHaveLength(8)
  })

  test('same-route push is an identity no-op, including docked chat focus', () => {
    const state: WorkspaceFrameState = { ...frame(), focus: 'chat' }
    expect(dispatch(state, { type: 'push', route: { kind: 'files' } })).toBe(state)
    const managed = frame([{ kind: 'managed', workerId: 'worker', runId: 'one' }])
    expect(dispatch(managed, { type: 'push', route: { kind: 'managed', workerId: 'worker', runId: 'two' } })?.routes).toHaveLength(2)
  })

  test('focus requires an existing route and chat focus requires files or changes', () => {
    for (const pane of ['chat', 'content'] as const) {
      expect(dispatchWorkspaceCommand(null, scope, { type: 'focus', pane }).ok).toBe(false)
    }
    expect(dispatch(frame([]), { type: 'focus', pane: 'content' })).toEqual(frame([]))
    expect(dispatchWorkspaceCommand(frame([]), scope, { type: 'focus', pane: 'chat' }).ok).toBe(false)
    for (const route of [files, changes]) {
      const state = Object.freeze(frame([route]))
      const focused = dispatch(state, { type: 'focus', pane: 'chat' })!
      expect(focused.focus).toBe('chat')
      expect(dispatch(focused, { type: 'focus', pane: 'content' })?.focus).toBe('content')
      expect(state.focus).toBe('content')
    }
    const state = frame([{ kind: 'jobs' }])
    expect(dispatchWorkspaceCommand(state, scope, { type: 'focus', pane: 'chat' }).ok).toBe(false)
    expect(dispatch(state, { type: 'focus', pane: 'content' })).toBe(state)
  })
})

describe('resolveWorkspaceFocus', () => {
  test('all preemption combinations follow priority and restore retained focus deterministically', () => {
    for (const route of [false, true]) for (const docked of [false, true]) {
      for (const pane of ['chat', 'content'] as const) {
        const retained = Object.freeze({ question: false, approval: false, modal: false, route, docked, pane })
        const baseline = !route || (docked && pane === 'chat') ? 'chat' : 'content'
        for (const question of [false, true]) for (const approval of [false, true]) for (const modal of [false, true]) {
          expect(resolveWorkspaceFocus({ ...retained, question, approval, modal }))
            .toBe(question ? 'question' : approval ? 'approval' : modal ? 'modal' : baseline)
          expect(resolveWorkspaceFocus(retained)).toBe(baseline)
          expect(retained.pane).toBe(pane)
        }
      }
    }
  })
})
