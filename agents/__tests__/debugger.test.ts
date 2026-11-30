import { describe, expect, test } from 'bun:test'

import debuggerAgent from '../debugger/debugger'

import type { AgentState, ToolCall } from '../types/agent-definition'

const logger = { debug() {}, info() {}, warn() {}, error() {} }
const handle = new Function(`return (${debuggerAgent.handleSteps!.toString()})`)() as NonNullable<typeof debuggerAgent.handleSteps>
const argv = ['bun', 'test', './case with spaces.test.ts']
const command = "bun test './case with spaces.test.ts'"
const cwd = 'packages/diagnostic'
const json = (value: unknown) => [{ type: 'json', value }] as never
const exit = (exitCode: number, extra: Record<string, unknown> = {}) => ({
  command, startingCwd: '/project/' + cwd, exitCode, stderr: 'original failing case',
  executionStatus: { version: 1, kind: 'exited', exitCode, source: 'host' }, ...extra,
})

function run(params: Record<string, unknown>, outputs: unknown[] = []) {
  const setup = { messageHistory: [] } as unknown as AgentState
  const gen = handle({ params, agentState: setup, logger })
  const terminal: ToolCall<'run_terminal_command'>['input'][] = []
  const reads: string[][] = []
  let inference = false
  let step = gen.next()
  for (let i = 0; !step.done && i < 16; i++) {
    let result: never | undefined
    if (step.value === 'STEP_ALL') {
      inference = true
      setup.messageHistory.push({ role: 'assistant', content: [{ type: 'text', text: 'Advisory: inspect input parsing.' }] })
    } else if (typeof step.value === 'object' && 'toolName' in step.value) {
      const call = step.value
      switch (call.toolName) {
        case 'read_files': reads.push(call.input.paths!); break
        case 'run_terminal_command': {
          expect(call.includeToolCall).toBe(false)
          const output = outputs[terminal.length]
          result = output === undefined ? undefined : json(output)
          terminal.push(call.input)
          break
        }
        case 'set_output':
          expect(gen.next({ agentState: setup, toolResult: undefined, stepsComplete: true }).done).toBe(true)
          return { data: call.input.data as Record<string, any>, terminal, reads, inference }
        default: throw new Error('Unexpected dispatch: ' + call.toolName)
      }
    }
    step = gen.next({ agentState: setup, toolResult: result, stepsComplete: inference })
  }
  throw new Error('No bounded debugger output was emitted')
}

describe('debugger scoped reproduction (serialized generator)', () => {
  test('INSPECT stays model-facing, while execution and receipt publication are hidden', () => {
    expect(debuggerAgent.terminalPermissionProfile).toBe('validation-diagnosis')
    expect(debuggerAgent.toolNames).toEqual(['read_files', 'read_outline', 'code_search', 'git_status'])
    expect(debuggerAgent.programmaticToolNames).toEqual(['run_terminal_command', 'set_output'])
  })

  test('binds identical retries to the input and retains actual receipts and a recheck', () => {
    const receipts = [exit(11, { logPersisted: true, logComplete: true, fullLogPath: '/tmp/openbuff-owned-log' }), exit(7), exit(3), exit(2)]
    const result = run({ reproduce_argv: argv, cwd, reproduce_attempts: 20, suspect_files: ['src/parse.ts'] }, receipts)
    expect(result.terminal).toEqual(Array(3).fill({ command, cwd, process_type: 'SYNC', timeout_seconds: 60, save_full_log: true }))
    expect(result.reads).toEqual([['src/parse.ts']])
    expect(result.data).toMatchObject({ reproductionStatus: 'failure_observed', recheck: { argv, cwd },
      diagnosis: 'Advisory: inspect input parsing.' })
    expect(result.data.attempts.map((attempt: any) => attempt.receipt)).toEqual(receipts.slice(0, 3))
    expect(result.data.attempts.map((attempt: any) => attempt.status)).toEqual(Array(3).fill('failure_observed'))
  })

  test('confirmed zero exits stop probing without asserting the fix worked', () => {
    const result = run({ reproduce_command: `bun test "${argv[2]}"`, cwd, reproduce_attempts: 3 }, [exit(0)])
    expect(result.terminal).toHaveLength(1)
    expect(result.inference).toBe(false)
    expect(result.data).toMatchObject({ reproductionStatus: 'could_not_reproduce', attempts: [{ receipt: exit(0) }] })
    expect(result.data.recheck).toBeUndefined()
  })

  test('a later zero is inconsistent, and does not erase the original failure', () => {
    const result = run({ reproduce_argv: argv, cwd, reproduce_attempts: 3 }, [exit(1), exit(0)])
    expect(result.terminal).toHaveLength(2)
    expect(result.data).toMatchObject({ reproductionStatus: 'inconsistent', recheck: { argv, cwd },
      attempts: [{ receipt: exit(1) }, { receipt: exit(0) }] })
  })

  test.each([
    [undefined, 'unconfirmed'],
    [{ command, executionStatus: { version: 1, kind: 'refused' }, errorCode: 'plan_mode_read_only', errorMessage: 'requires a verified sandbox', permissionDenied: true }, 'refused'],
    [{ command, timedOut: true, exitCode: 0 }, 'timed_out'],
    [{ kind: 'native_tool_result_error', error: { message: 'callback failed' } }, 'unconfirmed'],
    [exit(0, { command: 'bun test other.test.ts' }), 'unconfirmed'],
    [exit(0, { errorMessage: 'failed despite an exit code' }), 'unconfirmed'],
    [exit(0, { processCleanup: { status: 'incomplete' } }), 'unconfirmed'],
    [exit(127), 'failed_to_start'],
    [{ command, exitCode: 0, stdout: 'passing' }, 'unconfirmed'],
  ] as const)('does not retry or call nonexecution a reproduction %#', (receipt, status) => {
    const result = run({ reproduce_argv: argv, cwd, reproduce_attempts: 3, suspect_files: ['src/case.ts'] }, [receipt])
    expect(result.data).toMatchObject({ reproductionStatus: status, attempts: [{ receipt: receipt ?? null }] })
    expect(result.terminal).toHaveLength(1)
    expect(result.reads).toEqual([['src/case.ts']])
    expect(result.data.recheck).toBeUndefined()
  })

  test.each([
    { reproduce_command: 'bun test x; true' },
    { reproduce_command: 'bun test "x""y"' },
    { reproduce_argv: ['bun', 'test', '--preload', 'fixture.ts'] },
    { reproduce_argv: ['bash', '-c', 'echo'] },
    { reproduce_argv: ['bun', 'test', '../other.test.ts'] },
    { reproduce_argv: ['bun', 'test', '/tmp/foreign.test.ts'] },
    { reproduce_argv: argv, cwd: 'pkg/../root' },
    { reproduce_argv: argv, cwd: '/tmp/external' },
    { reproduce_argv: argv, cwd: 'package\n' },
    { reproduce_argv: argv, reproduce_command: command },
    { reproduce_command: 'bun test' },
  ])('invalid reproduction does not interfere with source diagnosis %#', (params) => {
    const result = run({ ...params, suspect_files: ['src/suspect.ts'] })
    expect(result.terminal).toEqual([])
    expect(result.reads).toEqual([['src/suspect.ts']])
    expect(result.inference).toBe(true)
    expect(result.data).toMatchObject({ reproductionStatus: 'invalid_request', attempts: [] })
  })

  test('source-only debugger keeps the normal read surface', () => {
    const result = run({ suspect_files: ['src/input.ts', '../foreign', '/tmp/elsewhere', 'src/input.ts'] })
    expect(result.terminal).toEqual([])
    expect(result.reads).toEqual([['src/input.ts']])
    expect(result.data).toMatchObject({ reproductionStatus: 'not_requested', attempts: [], diagnosis: 'Advisory: inspect input parsing.' })
  })
})
