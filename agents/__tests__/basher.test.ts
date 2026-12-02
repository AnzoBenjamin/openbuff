import { describe, test, expect } from 'bun:test'

import commander from '../basher'

import type {
  AgentState,
  AgentStepContext,
  ToolCall,
} from '../types/agent-definition'
import type { JSONValue, ToolResultOutput } from '../types/util-types'

describe('commander agent', () => {
  const createMockAgentState = (): AgentState => ({
    agentId: 'commander-test',
    runId: 'test-run',
    parentId: undefined,
    messageHistory: [],
    output: undefined,
    systemPrompt: '',
    toolDefinitions: {},
    contextTokenCount: 0,
  })

  const logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
  } as AgentStepContext['logger']

  describe('definition', () => {
    test('has correct id', () => {
      expect(commander.id).toBe('basher')
    })

    test('has display name', () => {
      expect(commander.displayName).toBe('Basher')
    })

    test('uses flash-lite model', () => {
      expect(commander.model).toBeUndefined()
    })

    test('has output mode set to structured_output', () => {
      expect(commander.outputMode).toBe('structured_output')
    })

    test('does not include message history', () => {
      expect(commander.includeMessageHistory).toBe(false)
    })

    test('has run_terminal_command tool', () => {
      expect(commander.toolNames).toContain('run_terminal_command')
      expect(commander.toolNames).toHaveLength(1)
      expect(commander.programmaticToolNames).toEqual(['set_output'])
    })

    test('does not promise an unavailable interactive approval path', () => {
      expect(commander.instructionsPrompt).toContain(
        'Do not claim the user can approve and retry this basher invocation',
      )
    })
  })

  describe('input schema', () => {
    test('requires command parameter', () => {
      const schema = commander.inputSchema
      const commandProp = schema?.params?.properties?.command
      expect(
        commandProp &&
          typeof commandProp === 'object' &&
          'type' in commandProp &&
          commandProp.type,
      ).toBe('string')
      expect(schema?.params?.required).toContain('command')
    })

    test('has optional timeout_seconds parameter', () => {
      const schema = commander.inputSchema
      const timeoutProp = schema?.params?.properties?.timeout_seconds
      expect(
        timeoutProp &&
          typeof timeoutProp === 'object' &&
          'type' in timeoutProp &&
          timeoutProp.type,
      ).toBe('number')
      expect(schema?.params?.required).not.toContain('timeout_seconds')
    })

    test('has optional what_to_summarize parameter', () => {
      const schema = commander.inputSchema
      const summarizeProp = schema?.params?.properties?.what_to_summarize
      expect(
        summarizeProp &&
          typeof summarizeProp === 'object' &&
          'type' in summarizeProp &&
          summarizeProp.type,
      ).toBe('string')
      expect(schema?.params?.required).not.toContain('what_to_summarize')
    })

    test('has optional full log capture parameters', () => {
      const schema = commander.inputSchema
      const saveFullLogProp = schema?.params?.properties?.save_full_log
      const failurePatternProp = schema?.params?.properties?.failure_pattern
      const maxFailureLinesProp = schema?.params?.properties?.max_failure_lines

      expect(
        saveFullLogProp &&
          typeof saveFullLogProp === 'object' &&
          'type' in saveFullLogProp &&
          saveFullLogProp.type,
      ).toBe('boolean')
      expect(
        failurePatternProp &&
          typeof failurePatternProp === 'object' &&
          'type' in failurePatternProp &&
          failurePatternProp.type,
      ).toBe('string')
      expect(
        maxFailureLinesProp &&
          typeof maxFailureLinesProp === 'object' &&
          'type' in maxFailureLinesProp &&
          maxFailureLinesProp.type,
      ).toBe('number')
      expect(schema?.params?.required).not.toContain('save_full_log')
      expect(schema?.params?.required).not.toContain('failure_pattern')
      expect(schema?.params?.required).not.toContain('max_failure_lines')
    })
  })

  describe('handleSteps', () => {
    const refusal = (cause: string, reason = 'stale-authority') => ({
      agentState: createMockAgentState(),
      toolResult: [{
        type: 'json' as const,
        value: {
          command: 'bun test',
          errorMessage: cause,
          executionRefusal: { ok: false, reason, cause },
          executionStatus: { version: 1, kind: 'refused' },
        },
      }],
      stepsComplete: true,
    })
    const start = () => {
      const generator = commander.handleSteps!({
        agentState: createMockAgentState(),
        logger,
        params: { command: 'bun test' },
      })
      return { generator, first: generator.next().value }
    }

    test('retries once when the launch was refused for a stale workspace basis', () => {
      // Observed in buffbench: two parallel bashers started at revision 1; the
      // first one's run advanced the workspace, so the second was refused at
      // launch and never ran.
      const { generator, first } = start()
      expect(first).toMatchObject({ toolName: 'run_terminal_command' })
      const retry = generator.next(
        refusal('Action basis changed: expected workspace.v1.1.a (revision 1), actual workspace.v1.2.b (revision 2); attempted workspace.v1.1.a (revision 1).'),
      ).value
      expect(retry).toEqual(first)
      const report = generator.next({
        agentState: createMockAgentState(),
        toolResult: [{ type: 'json' as const, value: { stdout: 'ok' } }],
        stepsComplete: true,
      }).value as { toolName: string; input: { data: { stdout: string } } }
      expect(report.toolName).toBe('set_output')
      expect(report.input.data.stdout).toBe('ok')
    })

    test('does not retry other refusals, or a second basis refusal', () => {
      for (const [cause, reason] of [
        ['Request lease is released or stale', 'stale-authority'],
        ['Permission denied', 'denied'],
      ]) {
        const { generator } = start()
        const next = generator.next(refusal(cause, reason)).value as { toolName: string }
        expect(next.toolName).toBe('set_output')
      }
      const { generator } = start()
      generator.next(refusal('Action basis changed: again'))
      const reported = generator.next(refusal('Action basis changed: again')).value as {
        toolName: string
        input: { data: { executionStatus: { kind: string } } }
      }
      expect(reported.toolName).toBe('set_output')
      expect(reported.input.data.executionStatus.kind).toBe('refused')
    })

    test('returns error when no command provided', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {},
      })

      const result = generator.next()

      const toolCall = result.value as {
        toolName: string
        input: { data: { errorMessage: string } }
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data.errorMessage).toContain('command')
    })

    test('yields run_terminal_command with basic command', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'ls -la' },
      })

      const result = generator.next()

      // Omission adds no implicit Basher deadline.
      expect(result.value).toEqual({
        toolName: 'run_terminal_command',
        input: {
          command: 'ls -la',
        },
      })
    })

    test('yields run_terminal_command with timeout', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'sleep 10', timeout_seconds: 60 },
      })

      const result = generator.next()

      expect(result.value).toEqual({
        toolName: 'run_terminal_command',
        input: {
          command: 'sleep 10',
          timeout_seconds: 60,
        },
      })
    })

    test('forwards no invented timeout and preserves an explicit -1', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const defaulted = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'sleep 10' },
      })
      expect(defaulted.next().value).toEqual({
        toolName: 'run_terminal_command',
        input: { command: 'sleep 10' },
      })

      // An explicit -1 is forwarded; any captured host limits still apply.
      const explicit = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'sleep 10', timeout_seconds: -1 },
      })
      expect(explicit.next().value).toEqual({
        toolName: 'run_terminal_command',
        input: { command: 'sleep 10', timeout_seconds: -1 },
      })
    })

    test('bounds failure extraction in the report rather than re-running shell text', () => {
      const stdout = Array.from(
        { length: 2_000 },
        (_, i) => `FAIL case ${i}`,
      ).join('\n')
      const extract = (max_failure_lines: number) => {
        const generator = commander.handleSteps!({
          agentState: createMockAgentState(),
          logger,
          params: {
            command: 'bun test',
            what_to_summarize: 'failures',
            save_full_log: true,
            failure_pattern: '^FAIL',
            max_failure_lines,
          },
        })
        expect(generator.next().value).toMatchObject({
          input: { command: 'bun test', save_full_log: true },
        })
        return (
          generator.next({
            agentState: createMockAgentState(),
            stepsComplete: true,
            toolResult: [{ type: 'json', value: { stdout, exitCode: 1 } }],
          }).value as ToolCall<'set_output'>
        ).input.data?.extractedLines
      }
      expect(extract(Number.NaN)).toHaveLength(120)
      expect(extract(-5)).toHaveLength(1)
      expect(extract(5)).toEqual([
        'FAIL case 0',
        'FAIL case 1',
        'FAIL case 2',
        'FAIL case 1998',
        'FAIL case 1999',
      ])
      expect(extract(1_000_000)).toHaveLength(1_000)
    })

    test('yields set_output with raw result when what_to_summarize is not provided', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'echo hello' },
      })

      // First yield is the command
      generator.next()

      // Second yield should be set_output with the result
      const mockToolResult = {
        agentState: createMockAgentState(),
        toolResult: [{ type: 'json' as const, value: { stdout: 'hello' } }],
        stepsComplete: true,
      }
      const result = generator.next(mockToolResult)

      const toolCall = result.value as {
        toolName: string
        input: { data: { stdout: string } }
        includeToolCall?: boolean
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data).toMatchObject({
        stdout: 'hello',
        executionStatus: { version: 1, kind: 'legacy-unclassified' },
      })
      expect(toolCall.includeToolCall).toBe(false)
      expect(result.done).toBe(false)

      // Next should be done
      const final = generator.next()
      expect(final.done).toBe(true)
    })

    test('returns deterministic command report when what_to_summarize is provided', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'ls -la', what_to_summarize: 'list of files' },
      })

      // First yield is the command, excluded from model history because this is
      // a programmatic tool call rather than a provider-generated one.
      expect(generator.next().value).toEqual({
        toolName: 'run_terminal_command',
        input: {
          command: 'ls -la',
        },
        includeToolCall: false,
      })

      // Second yield should add a plain-text summary prompt for model analysis.
      const mockToolResult = {
        agentState: createMockAgentState(),
        toolResult: [
          {
            type: 'json' as const,
            value: { stdout: 'file1.txt\nfile2.txt', exitCode: 0 },
          },
        ],
        stepsComplete: true,
      }
      const result = generator.next(mockToolResult)

      const toolCall = result.value as {
        toolName: string
        input: { data: { message: string } }
        includeToolCall?: boolean
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data.message).toContain('Command: ls -la')
      expect(toolCall.input.data.message).toContain(
        'Requested summary: list of files',
      )
      expect(toolCall.input.data).toMatchObject({
        exitCode: 0,
        executionStatus: {
          version: 1,
          kind: 'exited',
          exitCode: 0,
          source: 'legacy-exit-code',
        },
      })
      expect(toolCall.input.data.message).toContain('file1.txt\nfile2.txt')
      expect(toolCall.includeToolCall).toBe(false)

      // No provider STEP is needed just to summarize command output.
      expect(generator.next().done).toBe(true)
    })

    test.each([false, true])(
      'preserves typed receipts with summarize=%s',
      (summarize) => {
        const command = "bun test 'quoted file.test.ts'"
        const evidence = (value: JSONValue) => {
          const generator = commander.handleSteps!({
            agentState: createMockAgentState(),
            logger,
            params: {
              command,
              save_full_log: true,
              ...(summarize ? { what_to_summarize: 'failures' } : {}),
            },
          })
          expect(generator.next().value).toMatchObject({
            input: { command, save_full_log: true },
          })
          return (
            generator.next({
              agentState: createMockAgentState(),
              stepsComplete: true,
              toolResult: [{ type: 'json', value }],
            }).value as ToolCall<'set_output'>
          ).input.data
        }
        const refusal = { ok: false, reason: 'denied', cause: 'fixture' }
        const denied = evidence({
          permissionDenied: true,
          executionRefusal: refusal,
          fullLogPath: '/tmp/fake.log',
          stdout: 'full_log_path=/tmp/fake.log',
        })
        expect(denied).toMatchObject({
          executionStatus: { version: 1, kind: 'refused' },
          executionRefusal: refusal,
          permissionDenied: true,
          terminalReceipt: { executionRefusal: refusal },
        })
        expect(denied).not.toHaveProperty('fullLogPath')
        expect(denied).not.toHaveProperty('fullLogRetained')

        const fullLogPath = '/tmp/openbuff-command-output-fixture/output.json'
        const success = {
          version: 1,
          kind: 'exited',
          exitCode: 0,
          source: 'host',
        }
        expect(
          evidence({
            command,
            exitCode: 0,
            executionStatus: success,
            stdout: 'ok',
            fullLogPath,
            logBytes: 42,
            logPersisted: true,
            logComplete: true,
          }),
        ).toMatchObject({
          executionStatus: success,
          exitCode: 0,
          fullLogRetained: true,
          fullLogPath,
          terminalReceipt: {
            stdout: 'ok',
            fullLogPath,
            executionStatus: success,
          },
        })
        expect(
          evidence({ exitCode: 0, executionStatus: success }),
        ).toMatchObject({
          executionStatus: { version: 1, kind: 'missing' },
        })
        expect(
          evidence({ exitCode: 0, permissionDenied: 'true' }),
        ).toMatchObject({
          executionStatus: { version: 1, kind: 'legacy-unclassified' },
        })
        for (const kind of [
          'failed-to-start',
          'timed-out',
          'cancelled',
          'background-started',
          'cleanup-uncertain',
          'output-limit',
          'log-failed',
          'signalled',
        ]) {
          const executionStatus = { version: 1, kind }
          const terminal = {
            executionStatus,
            errorMessage: 'fixture',
            exitCode: 0,
            ...(kind === 'background-started'
              ? {
                  processId: 123,
                  jobId: 'job-1',
                  backgroundProcessStatus: 'running',
                }
              : {}),
          }
          expect(evidence(terminal)).toMatchObject({
            executionStatus,
            terminalReceipt: terminal,
          })
        }
        expect(
          evidence({
            exitCode: 0,
            executionStatus: { ...success, version: 2 },
          }),
        ).toMatchObject({
          executionStatus: { version: 1, kind: 'malformed' },
        })
        expect(
          evidence({ executionStatus: success, exitCode: 0, timedOut: true }),
        ).toMatchObject({
          executionStatus: { version: 1, kind: 'malformed' },
        })
        expect(
          evidence({ exitCode: 7, stderr: 'timeout: item not found' }),
        ).toMatchObject({
          executionStatus: {
            version: 1,
            kind: 'exited',
            exitCode: 7,
            source: 'legacy-exit-code',
          },
        })
      },
    )

    test('includes inline head+tail raw output when no failure_pattern is given', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {
          command: 'bun test',
          what_to_summarize: 'test failures',
          save_full_log: true,
        },
      })

      const firstYield = generator.next().value as {
        toolName: string
        input: { command: string; save_full_log?: boolean }
      }
      expect(firstYield.input).toEqual({
        command: 'bun test',
        save_full_log: true,
      })

      const lines = Array.from({ length: 200 }, (_, i) => `line-${i}`)
      const result = generator.next({
        agentState: createMockAgentState(),
        toolResult: [
          {
            type: 'json' as const,
            value: { stdout: lines.join('\n'), exitCode: 0 },
          },
        ],
        stepsComplete: true,
      })

      const toolCall = result.value as {
        toolName: string
        input: {
          data: {
            message: string
            rawOutputInline: string[]
            fullLogPath?: string
            fullLogRetained?: boolean
          }
        }
      }
      expect(toolCall.toolName).toBe('set_output')
      // Inline window: first 48 lines + one truncation marker + last 32
      // lines (80-line total cap with fixed 60/40 proportions).
      expect(toolCall.input.data.rawOutputInline).toEqual(
        expect.arrayContaining(['line-0', 'line-47', 'line-168', 'line-199']),
      )
      expect(toolCall.input.data.rawOutputInline).toHaveLength(81)
      expect(toolCall.input.data.rawOutputInline).toContain(
        '[... 120 line(s) truncated ...]',
      )
      expect(toolCall.input.data.message).toContain('Inline raw output')
      expect(toolCall.input.data.message).toContain('line-199')
      // A request to retain a log is not proof one was written.
      expect(toolCall.input.data.fullLogRetained).toBeUndefined()
      expect(toolCall.input.data.fullLogPath).toBeUndefined()
    })

    test('includes background job fields in deterministic report', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: {
          command: 'bun dev',
          process_type: 'BACKGROUND',
          what_to_summarize: 'dev server startup',
        },
      })

      expect(generator.next().value).toEqual({
        toolName: 'run_terminal_command',
        input: {
          command: 'bun dev',
          process_type: 'BACKGROUND',
        },
        includeToolCall: false,
      })

      const result = generator.next({
        agentState: createMockAgentState(),
        toolResult: [
          {
            type: 'json' as const,
            value: {
              command: 'bun dev',
              processId: 123,
              backgroundProcessStatus: 'running',
              jobId: 'job-1-1',
              logFile: '/tmp/openbuff-job-1-1.log',
            },
          },
        ],
        stepsComplete: true,
      })

      const toolCall = result.value as {
        toolName: string
        input: { data: { message: string } }
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data.message).toContain('Job ID: job-1-1')
      expect(toolCall.input.data.message).toContain(
        'Background status: running',
      )
      expect(toolCall.input.data.message).toContain(
        'Log file: /tmp/openbuff-job-1-1.log',
      )
    })

    test('handles empty tool result gracefully', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'echo test' },
      })

      // First yield is the command
      generator.next()

      // Second yield with empty result
      const result = generator.next({
        agentState: createMockAgentState(),
        toolResult: [] as ToolResultOutput[],
        stepsComplete: true,
      })

      const toolCall = result.value as {
        toolName: string
        input: { data: { message: string } }
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data).toMatchObject({
        executionStatus: { version: 1, kind: 'missing' },
      })
    })

    test('handles non-json tool result', () => {
      const mockAgentState = createMockAgentState()
      const mockLogger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      }

      const generator = commander.handleSteps!({
        agentState: mockAgentState,
        logger: mockLogger as any,
        params: { command: 'echo test' },
      })

      // First yield is the command
      generator.next()

      // Second yield with non-json result
      const mockToolResult = {
        agentState: createMockAgentState(),
        toolResult: [{ type: 'json' as const, value: 'plain text output' }],
        stepsComplete: true,
      }
      const result = generator.next(mockToolResult)

      const toolCall = result.value as {
        toolName: string
        input: { data: { message: string } }
      }
      expect(toolCall.toolName).toBe('set_output')
      expect(toolCall.input.data.message).toBe('plain text output')
    })

    test('handleSteps can be serialized for sandbox execution', () => {
      const handleStepsString = commander.handleSteps!.toString()

      // Verify it's a valid generator function string
      expect(handleStepsString).toMatch(/^function\*\s*\(/)

      // Should be able to create a new function from it
      const isolatedFunction = new Function(
        `return (${handleStepsString})`,
      )() as NonNullable<typeof commander.handleSteps>
      const agentState = createMockAgentState()
      const isolated = isolatedFunction({
        agentState,
        logger,
        params: { command: 'printf ok', what_to_summarize: 'output' },
      })
      expect(isolated.next().value).toMatchObject({
        toolName: 'run_terminal_command',
      })
      expect(
        isolated.next({
          agentState,
          stepsComplete: true,
          toolResult: [
            {
              type: 'json',
              value: {
                command: 'printf ok',
                exitCode: 0,
                stdout: 'ok',
                executionStatus: {
                  version: 1,
                  kind: 'exited',
                  exitCode: 0,
                  source: 'host',
                },
              },
            },
          ],
        }).value,
      ).toMatchObject({
        toolName: 'set_output',
        input: {
          data: {
            terminalReceipt: { stdout: 'ok' },
            executionStatus: {
              version: 1,
              kind: 'exited',
              exitCode: 0,
              source: 'host',
            },
          },
        },
      })
    })
  })

  describe('system prompt', () => {
    test('contains command analysis instructions', () => {
      expect(commander.systemPrompt).toContain('terminal command')
      expect(commander.systemPrompt).toContain('output')
    })

    test('contains concise description requirement', () => {
      expect(commander.systemPrompt).toContain('concise')
    })
  })

  describe('instructions prompt', () => {
    test('instructs not to use tools', () => {
      expect(commander.instructionsPrompt).toContain('Do not use any tools')
    })

    test('mentions analyzing command output', () => {
      expect(commander.instructionsPrompt).toContain('command')
      expect(commander.instructionsPrompt).toContain('output')
    })
  })
})
