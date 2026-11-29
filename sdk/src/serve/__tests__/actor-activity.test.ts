import { expect, test } from 'bun:test'

import {
  ACTIVITY_MAX_ACTORS,
  ACTIVITY_MAX_LIVE_RETAINED_TURNS,
  servedActivitySchema,
} from '@codebuff/common/types/served-activity'

import { bindRunSteering, createRunSteering } from '../../run-steering'
import { ServedActorActivity } from '../actor-activity'

const root = { agentId: 'main-agent', runId: 'one-root', rootRunId: 'one-root' }

test('refreshes steerability and publishes short progress without exposing split values', async () => {
  const secret = 'private-fixture-secret'
  const activity = new ServedActorActivity([secret])
  const steering = createRunSteering()
  const deadline = AbortSignal.timeout(1500)
  activity.start('turn-1', steering)
  const opening = activity.snapshot()
  expect(opening.turn?.actors[0]?.steerable).toBe(false)
  const binding = bindRunSteering(steering, deadline)!
  binding.open(root)
  const ready = await activity.wait(opening.revision, deadline)
  expect(ready.turn?.actors[0]?.steerable).toBe(true)

  activity.text('turn-1', 'progress: private-fixture-')
  const prefix = await activity.wait(ready.revision, deadline)
  expect(prefix.turn?.actors[0]?.text).toBe('progress: ')
  activity.text('turn-1', 'secret · new progress; cap.v4.')
  const next = await activity.wait(prefix.revision, deadline)
  expect(next.turn?.actors[0]?.text).toBe(
    'progress: [REDACTED_SECRET] · new progress; ',
  )
  activity.text('turn-1', 'real_handle_with_scope.42 and more')
  activity.finish('turn-1', 'completed')
  const last = activity.snapshot().turn?.actors[0]
  expect(last?.text).not.toContain('real_handle_with_scope')
  expect(last?.text).toContain('and more')
  expect(last?.steerable).toBe(false)
  expect(last?.status).toBe('completed')
  binding.close()
})

test('bounded activity waits cancel and old turns cannot publish or accept steering', async () => {
  const state = new ServedActorActivity()
  state.start('old', createRunSteering())
  const abort = new AbortController()
  const waiting = state
    .wait(state.snapshot().revision, abort.signal)
    .catch((error: unknown) => error)
  abort.abort(new Error('viewer left'))
  expect(await waiting).toHaveProperty('message', 'viewer left')
  state.start('latest', createRunSteering())
  state.text('old', 'wrong-turn-data')
  expect(state.snapshot().turn?.actors[0]?.text).toBe('')
  expect(state.snapshot().retainedTurns?.[0]?.actors[0]?.text).toBe('')
  expect(await state.steer('old', undefined, 'wrong-turn')).toEqual({
    status: 'unavailable',
  })
})

const worker = (agentId: string, parentAgentId = 'root') => ({
  type: 'subagent_start' as const, agentId, parentAgentId, onlyChild: false,
  agentType: 'worker', displayName: 'Worker', prompt: `Task for ${agentId}`,
})

function call(agentId: string, toolCallId: string, input: Record<string, unknown>) {
  return { type: 'tool_call' as const, agentId, parentAgentId: 'root', toolCallId,
    toolName: 'run_terminal_command', input }
}

function result(agentId: string, toolCallId: string, stdout: string) {
  return { type: 'tool_result' as const, agentId, parentAgentId: 'root', toolCallId,
    toolName: 'run_terminal_command', output: [{ type: 'json' as const, value: { stdout, exitCode: 0 } }] }
}

test('retains only exact actor call evidence and applies credential, path and size limits', () => {
  const credential = 'fixture-secret-value'
  const state = new ServedActorActivity([credential, 'escaped"secret'])
  state.start('first', createRunSteering())
  for (const agentId of ['alpha', 'beta']) state.event('first', worker(agentId))
  state.event('first', call('alpha', 'same', { command: `printf alpha ${credential}`, ['escaped"secret']: 'value' }))
  state.event('first', call('beta', 'same', { command: 'printf beta' }))
  state.event('first', result('unknown', 'same', 'unattributed-result'))
  state.event('first', { ...result('beta', 'same', 'wrong-tool-result'), toolName: 'read_files' })
  state.event('first', result('beta', 'same', 'beta-output'))
  const before = state.snapshot()
  state.event('first', result('alpha', 'same', `alpha-output ${credential} cap.v4.scope.123 ${'x'.repeat(4000)}`))
  state.event('first', { ...call('alpha', 'sensitive', { edits: [{ path: '.env', content: 'env-raw-body' }] }), toolName: 'edit_transaction' })
  state.event('first', { ...result('alpha', 'sensitive', 'sensitive-result-body'), toolName: 'edit_transaction' })
  state.event('first', { ...call('alpha', 'private', { command: 'hidden-call-body' }), includeToolCall: false })
  state.event('first', { ...call('alpha', 'mail', { text: 'cross-actor-content' }), toolName: 'agent_inbox' })
  state.finish('first', 'completed')
  state.start('second', createRunSteering())
  state.event('second', worker('alpha'))
  state.event('second', call('alpha', 'same', { command: 'second turn' }))
  state.event('first', result('alpha', 'same', 'late stale result'))
  const snapshot = servedActivitySchema.parse(state.snapshot())
  expect(before.turn?.actors.find(({ id }) => id === 'alpha')?.tools?.[0]?.state).toBe('pending')
  const first = snapshot.retainedTurns?.find(({ id }) => id === 'first')
  const alpha = first?.actors.find(({ id }) => id === 'alpha')
  const beta = first?.actors.find(({ id }) => id === 'beta')
  expect(alpha?.tools?.[0]).toMatchObject({
    id: 'same', name: 'run_terminal_command', state: 'completed',
    args: expect.stringContaining('printf alpha'), result: expect.stringContaining('alpha-output'), omitted: true,
  })
  expect(alpha?.tools?.[1]).toMatchObject({ id: 'sensitive', omitted: true })
  expect(alpha?.toolsOmitted).toBe(true)
  expect(beta?.tools).toEqual([expect.objectContaining({ id: 'same', result: expect.stringContaining('beta-output') })])
  expect(snapshot.turn?.actors.find(({ id }) => id === 'alpha')?.tools).toEqual([
    expect.objectContaining({ id: 'same', args: expect.stringContaining('second turn'), state: 'pending' }),
  ])
  const serialized = JSON.stringify(snapshot)
  for (const forbidden of [credential, 'escaped', 'cap.v4.scope.123', 'wrong-tool-result', 'unattributed-result',
    'env-raw-body', 'sensitive-result-body', 'hidden-call-body', 'cross-actor-content', 'late stale result'])
    expect(serialized).not.toContain(forbidden)
})

test('retains a full recent hierarchy but never evicts live targets to make room for history', () => {
  const state = new ServedActorActivity()
  const scope = new AbortController()
  const pending = new Promise(() => {})
  try {
    for (let index = 0; index < ACTIVITY_MAX_LIVE_RETAINED_TURNS + 1; index++) {
      const handle = createRunSteering()
      state.start(`turn-${index}`, handle)
      const steering = bindRunSteering(handle, scope.signal)!
      steering.open({ agentId: `worker-${index}`, runId: 'child', rootRunId: 'parent' })
      steering.retainDetached({ agentId: `worker-${index}`, parentAgentId: 'root',
        agentType: 'worker', label: 'Detached', jobId: `job-${index}` }, pending)
      state.event(`turn-${index}`, worker('ordinary'))
      state.event(`turn-${index}`, { ...worker('ordinary'), type: 'subagent_finish' })
      for (let i = 0; index === 0 && i < ACTIVITY_MAX_ACTORS; i++) {
        state.event('turn-0', worker(`finished-${i}`))
        state.event('turn-0', { ...worker(`finished-${i}`), type: 'subagent_finish' })
      }
      state.event(`turn-${index}`, worker('late-ordinary'))
      expect(state.snapshot().turn?.actors.some(({ id }) => id === 'late-ordinary')).toBe(true)
      state.finish(`turn-${index}`, 'completed')
      steering.finishTurn()
    }
    expect(() => state.start('over-capacity', createRunSteering())).toThrow(/activity capacity/i)
    const snapshot = servedActivitySchema.parse(state.snapshot())
    const turns = [snapshot.turn!, ...snapshot.retainedTurns!]
    expect(turns).toHaveLength(ACTIVITY_MAX_LIVE_RETAINED_TURNS + 1)
    for (const turn of turns) {
      expect(turn.actors[0]).toMatchObject({ id: 'root', status: 'completed' })
      expect(turn.actors).toContainEqual(expect.objectContaining({
        id: turn.id.replace('turn-', 'worker-'), steerable: true,
      }))
      expect(turn.actors.some(({ id }) => id === 'late-ordinary')).toBe(true)
    }
    scope.abort()
    state.start('after-join', createRunSteering())
    expect(state.snapshot().turn?.id).toBe('after-join')
    expect(state.snapshot().retainedTurns?.length).toBe(4)
  } finally {
    scope.abort()
  }
})
