import { expect, test } from 'bun:test'

import { isRendererCommand, parseCliArgs } from '../../cli-args'
import { runWorkspaceJobsCommand } from '../workspace-jobs-command'

const snapshot = {
  generation: '6750324a-5f55-4489-800c-f41281376e70',
  revision: 4,
  jobs: [],
  omitted: 0,
  receipts: [],
}

test('headless Jobs selects a socket without initializing the renderer', () => {
  const options = {
    version: 'test',
    exitOverride: true,
    env: { OPENBUFF_SERVE_SOCKET: '/tmp/env.sock' },
  }
  const parsed = parseCliArgs(
    [
      'bun',
      'openbuff',
      'jobs',
      '--serve-socket',
      '/tmp/options.sock',
      '--cwd',
      '/worktree',
      '--json',
    ],
    options,
  )
  expect(parsed.jobs).toEqual({
    socketPath: '/tmp/options.sock',
    cwd: '/worktree',
    json: true,
  })
  expect(isRendererCommand(parsed)).toBe(false)
  expect(
    parseCliArgs(['bun', 'openbuff', 'jobs'], options).jobs?.socketPath,
  ).toBe('/tmp/env.sock')
})

test('headless Jobs does only the authorized snapshot read, prints JSON, and closes', async () => {
  const output: string[] = []
  let closed = false
  let reads = 0
  const code = await runWorkspaceJobsCommand(
    {
      token: 'test',
      socketPath: '/tmp/owned.sock',
      cwd: '/worktree',
      json: true,
    },
    {
      write: (text) => {
        output.push(text)
      },
      connect: ({ cwd, socketPath }) => {
        expect({ cwd, socketPath }).toEqual({
          cwd: '/worktree',
          socketPath: '/tmp/owned.sock',
        })
        return {
          jobs: async (request, opts) => {
            reads++
            expect(request).toEqual({ op: 'snapshot' })
            expect(opts?.cwd).toBe(cwd)
            return { status: 'ok', snapshot }
          },
          close: async () => {
            closed = true
          },
        }
      },
    },
  )
  expect(code).toBe(0)
  expect(reads).toBe(1)
  expect(closed).toBe(true)
  expect(output).toEqual([JSON.stringify(snapshot)])
})

test('an unsupported backend does not produce a misleading empty inventory', async () => {
  const failures: string[] = []
  const code = await runWorkspaceJobsCommand(
    { token: 'test', socketPath: '/tmp/owned.sock', json: true },
    {
      connect: () => ({ jobs: async () => ({ status: 'unsupported' }) }),
      write: () => {
        throw new Error('Should not report an empty inventory')
      },
      fail: (message) => {
        failures.push(message)
      },
    },
  )
  expect(code).toBe(1)
  expect(failures[0]).toContain('--workspace-jobs')
})

test('headless Jobs does not turn owner loss into a JSON inventory or start a wait', async () => {
  const calls: string[] = []
  const failures: string[] = []
  const code = await runWorkspaceJobsCommand(
    { token: 'test', socketPath: '/tmp/owned.sock', json: true },
    {
      connect: () => ({
        jobs: async (request) => { calls.push(request.op); return { status: 'unavailable' } },
        close: async () => { calls.push('close') },
      }),
      write: () => { throw new Error('Should not report an empty inventory') },
      fail: (message) => { failures.push(message) },
    },
  )
  expect(code).toBe(1)
  expect(calls).toEqual(['snapshot', 'close'])
  expect(failures[0]).toContain('owning host or worktree is unavailable')
})
