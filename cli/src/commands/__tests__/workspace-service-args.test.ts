import { expect, test } from 'bun:test'

import {
  isNonRendererCommandArgv,
  isRendererCommand,
  parseCliArgs,
} from '../../cli-args'
import { parseWorkspaceServiceCommandArgs } from '../workspace-service-args'

test('service approvals are non-renderer commands and capture exact approved options', () => {
  const argv = [
    'bun',
    'openbuff',
    'service',
    'approve',
    'dev-server',
    '--cwd',
    '/workspace',
    '--command',
    'npm run dev',
    '--ready-line',
    'Ready',
    '--port',
    '3000',
    '--port',
    '3001',
    '--json',
  ]
  const parsed = parseCliArgs(argv, { version: 'test', exitOverride: true })
  expect(isRendererCommand(parsed)).toBe(false)
  expect(isNonRendererCommandArgv(argv)).toBe(true)
  expect(parsed.service).toEqual({
    action: 'approve',
    name: 'dev-server',
    cwd: '/workspace',
    command: 'npm run dev',
    readyLine: 'Ready',
    ports: [3000, 3001],
    json: true,
  })
})

test('agent borrowing is an explicit property of the local approval, not a use flag', () => {
  expect(
    parseWorkspaceServiceCommandArgs(
      [
        'approve',
        'dev',
        '--command',
        'npm run dev',
        '--ready-line',
        'Ready',
        '--allow-agent-borrow',
      ],
      true,
    ),
  ).toMatchObject({ action: 'approve', allowAgentBorrow: true })
  expect(() =>
    parseWorkspaceServiceCommandArgs(
      ['use', 'dev', '--allow-agent-borrow'],
      true,
    ),
  ).toThrow()
})

test('use cannot carry a command override and force stop requires explicit acknowledgment', () => {
  expect(() =>
    parseWorkspaceServiceCommandArgs(
      ['use', 'dev-server', '--command', 'other'],
      true,
    ),
  ).toThrow()
  expect(() =>
    parseWorkspaceServiceCommandArgs(['stop', 'dev-server'], true),
  ).toThrow(/--force/)
  expect(
    parseWorkspaceServiceCommandArgs(['stop', 'dev-server', '--force'], true),
  ).toEqual({ action: 'stop', name: 'dev-server', json: false })
  expect(parseWorkspaceServiceCommandArgs(['use', 'dev-server'], true)).toEqual(
    { action: 'use', name: 'dev-server', json: false },
  )
})
