import { expect, test } from 'bun:test'
import React from 'react'

import { WorkspaceJobsScreen } from '../workspace-jobs-screen'
import { initializeThemeStore } from '../../hooks/use-theme'

import type {
  ServedJobsReply,
  ServedJobsRequest,
  ServedJobsSnapshot,
  WorkspaceJobStopReceipt,
} from '@codebuff/common/types/served-jobs'
import type { LocalWorkspaceJobs, WorkspaceJobSummary } from '@openbuff/sdk'
import type { ServedWorkspaceJobsSource } from '../../hooks/use-served-workspace-jobs'

initializeThemeStore()

// OpenTUI's renderer imports React.act, which is absent in the production build.
const renderTest = process.env.NODE_ENV === 'production' ? test.skip : test

renderTest('shows a job log, then confirms stopping only the selected job', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const job: WorkspaceJobSummary = {
    jobId: 'job-1',
    label: 'dev server',
    state: 'running',
    runId: 'run-one',
    agentId: 'builder',
    createdAt: 1,
    canStop: true,
  }
  const stopped: string[] = []
  const port: LocalWorkspaceJobs = {
    snapshot: () => ({
      jobs: [job, { ...job, jobId: 'job-2', label: 'test watcher' }],
      omitted: 0,
    }),
    output: (id) =>
      id === 'job-1'
        ? { text: 'OWNED LOG MARKER', truncated: false }
        : undefined,
    subscribe: () => () => {},
    stop: (id) => {
      stopped.push(id)
      return 'requested'
    },
  }
  const setup = await testRender(
    <WorkspaceJobsScreen jobs={port} onClose={() => {}} />,
    { width: 72, height: 20 },
  )
  const press = async (key: 'enter' | 'escape' | 'x') => {
    await React.act(async () => {
      if (key === 'escape') {
        setup.mockInput.pressEscape()
        await Bun.sleep(75)
      } else if (key === 'enter') setup.mockInput.pressEnter()
      else setup.mockInput.pressKey(key)
    })
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  try {
    expect(await press('enter')).toContain('OWNED LOG MARKER')
    await press('escape')
    expect(await press('x')).toContain('Stop dev server?')
    expect(stopped).toEqual([])
    await press('escape')
    expect(stopped).toEqual([])
    await press('x')
    expect(await press('enter')).toContain('Stop requested')
    expect(stopped).toEqual(['job-1'])
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

renderTest('labels an unavailable backend rather than showing an empty local inventory', async () => {
  const { testRender } = await import('@opentui/react/test-utils')
  const setup = await testRender(
    <WorkspaceJobsScreen
      unavailable="Jobs are unavailable on attached sessions."
      onClose={() => {}}
    />,
    { width: 72, height: 20 },
  )
  try {
    await setup.renderOnce()
    expect(setup.captureCharFrame()).toContain(
      'Jobs are unavailable on attached sessions.',
    )
    expect(setup.captureCharFrame()).not.toContain('No Openbuff process jobs')
  } finally {
    await React.act(async () => setup.renderer.destroy())
  }
})

const generation = '184ae3bc-9514-4572-bb3d-c6bb51f2851a'
const replacementGeneration = 'a791955d-d56e-4c82-a743-203b3f40b610'
const remoteJob = {
  jobId: 'opaque-job',
  label: 'served watcher',
  state: 'running',
  runId: 'run-one',
  sessionId: 'stable-chat-origin',
  agentId: 'worker',
  createdAt: 1,
  canStop: true,
} satisfies ServedJobsSnapshot['jobs'][number]

function ok(overrides: Partial<ServedJobsSnapshot> = {}): ServedJobsReply {
  return {
    status: 'ok',
    snapshot: {
      generation,
      revision: 1,
      jobs: [remoteJob],
      omitted: 0,
      receipts: [],
      ...overrides,
    },
  }
}

async function renderServed(
  handle?: (
    request: ServedJobsRequest,
  ) => ServedJobsReply | Promise<ServedJobsReply>,
) {
  const { testRender } = await import('@opentui/react/test-utils')
  const calls: {
    request: ServedJobsRequest
    cwd?: string
    signal?: AbortSignal
  }[] = []
  let closed = false
  let currentScope = true
  const source: ServedWorkspaceJobsSource = {
    cwd: '/served/worktree',
    isCurrent: () => currentScope,
    getBackend: async () =>
      handle
        ? {
            async jobs(request, opts) {
              calls.push({ request, ...opts })
              return handle(request)
            },
          }
        : {},
  }
  const setup = await testRender(
    <WorkspaceJobsScreen
      served={source}
      onClose={() => {
        closed = true
      }}
    />,
    { width: 96, height: 20 },
  )
  async function frame() {
    await React.act(async () => {})
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  return {
    calls,
    requests: (op: ServedJobsRequest['op']) =>
      calls
        .map(({ request }) => request)
        .filter((request) => request.op === op),
    frame,
    closed: () => closed,
    revokeScope() {
      currentScope = false
    },
    async key(...keys: string[]) {
      await React.act(async () => {
        for (const key of keys) {
          if (key === 'enter') setup.mockInput.pressEnter()
          else if (key === 'escape') {
            setup.mockInput.pressEscape()
            await Bun.sleep(60)
          } else if (key === 'f9') setup.mockInput.pressKey('\x1b[20~')
          else if (key === 'down') setup.mockInput.pressKey('\x1b[B')
          else setup.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    async unmount() {
      await React.act(async () => setup.renderer.destroy())
    },
  }
}

renderTest('attached Jobs use revision waits, page bounded output, and update durable stop receipts', async () => {
  const push = Promise.withResolvers<ServedJobsReply>()
  const waiting = Promise.withResolvers<ServedJobsReply>()
  const cursor = { sequence: 8, offset: 11 }
  let receipt: WorkspaceJobStopReceipt | undefined
  const ui = await renderServed((request) => {
    switch (request.op) {
      case 'snapshot':
        return ok()
      case 'wait':
        return request.revision === 1 ? push.promise : waiting.promise
      case 'output':
        return {
          status: 'output',
          output: request.before
            ? { text: 'OLDER PAGE MARKER', truncated: true }
            : {
                text: 'LATEST PAGE MARKER',
                truncated: true,
                nextBefore: cursor,
              },
        }
      case 'stop':
        receipt = {
          jobId: request.jobId,
          generation: request.generation,
          requestId: request.requestId,
          status: 'requested',
          requestedAt: 10,
          updatedAt: 10,
        }
        return { status: 'receipt', receipt }
      case 'receipt':
        throw new Error('this receipt is present in the snapshot')
    }
  })
  try {
    const initial = await ui.frame()
    expect(initial).toContain('served watcher')
    expect(initial).toContain('Owning session: stable-chat-origin')
    expect(initial).toContain('Consumer sessions: not reported')
    expect(initial).toContain('Only jobs reported by the attached host')
    const initialWait = ui.requests('wait')[0]
    if (initialWait?.op !== 'wait')
      throw new Error('Expected the revision wait.')
    const firstWaitId = initialWait.waitId
    expect(typeof firstWaitId).toBe('string')
    expect(ui.calls[1]).toMatchObject({
      cwd: '/served/worktree',
      request: { op: 'wait', generation, revision: 1, waitId: firstWaitId },
    })
    expect(await ui.key('enter')).toContain('LATEST PAGE MARKER')
    expect(await ui.frame()).toContain('F9 older output')
    expect(await ui.key('f9')).toContain('OLDER PAGE MARKER')
    expect(ui.requests('output')).toEqual([
      { op: 'output', generation, jobId: remoteJob.jobId },
      { op: 'output', generation, jobId: remoteJob.jobId, before: cursor },
    ])
    await ui.key('escape')
    expect(await ui.key('x')).toContain('Stop served watcher?')
    expect(ui.requests('stop')).toEqual([])
    expect(await ui.key('enter', 'enter')).toContain('Stop requested')
    expect(ui.requests('stop')).toEqual([
      {
        op: 'stop',
        generation,
        jobId: remoteJob.jobId,
        requestId: expect.any(String),
      },
    ])
    expect(await ui.frame()).not.toContain('Stop confirmed')

    await React.act(async () =>
      push.resolve(
        ok({
          revision: 2,
          jobs: [
            {
              ...remoteJob,
              state: 'stopped',
              canStop: false,
              cleanup: 'confirmed',
            },
          ],
          receipts: [{ ...receipt!, status: 'confirmed', updatedAt: 11 }],
        }),
      ),
    )
    expect(await ui.frame()).toContain('Stop confirmed')
    const nextWait = ui.requests('wait')[1]
    if (nextWait?.op !== 'wait')
      throw new Error('Expected the next revision wait.')
    expect(nextWait).toMatchObject({ generation, revision: 2 })
    expect(nextWait.waitId).not.toBe(firstWaitId)
  } finally {
    await ui.unmount()
  }
  expect(
    ui.calls.filter(({ request }) => request.op === 'wait').at(-1)?.signal
      ?.aborted,
  ).toBe(true)
})

renderTest('an attached backend without Jobs cannot fall back to local inventory', async () => {
  const ui = await renderServed()
  try {
    expect(await ui.frame()).toContain('does not support Workspace Jobs')
    const frame = await ui.key('x', 'enter')
    expect(frame).not.toContain('No Openbuff process jobs')
    expect(ui.calls).toEqual([])
  } finally {
    await ui.unmount()
  }
})

renderTest('last-seen rows cannot dispatch a stale confirmation or late log after reconnect', async () => {
  const loss = Promise.withResolvers<ServedJobsReply>()
  const recover = Promise.withResolvers<ServedJobsReply>()
  const pending = Promise.withResolvers<ServedJobsReply>()
  const latePage = Promise.withResolvers<ServedJobsReply>()
  let snapshots = 0
  const ui = await renderServed((request) => {
    switch (request.op) {
      case 'snapshot':
        return ++snapshots === 1 ? ok() : recover.promise
      case 'wait':
        return request.generation === generation
          ? loss.promise
          : pending.promise
      case 'output':
        return request.generation === generation
          ? latePage.promise
          : {
              status: 'output',
              output: { text: 'NEW HOST LOG', truncated: false },
            }
      default:
        throw new Error('unexpected dispatch')
    }
  })
  try {
    expect(await ui.frame()).toContain('served watcher')
    expect(await ui.key('enter')).toContain('Reading captured output')
    expect(await ui.key('x')).toContain('Stop served watcher?')
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    const offline = await ui.frame()
    expect(offline).toContain('last seen')
    expect(offline).toContain('served watcher')
    expect(offline).not.toContain('Enter logs')
    expect(await ui.key('enter', 'x')).not.toContain('Enter confirm')
    expect(ui.requests('stop')).toEqual([])
    expect(ui.requests('output')).toHaveLength(1)

    await React.act(async () =>
      recover.resolve(
        ok({
          generation: replacementGeneration,
          jobs: [{ ...remoteJob, label: 'replacement watcher' }],
        }),
      ),
    )
    // R also cancels a backoff, to avoid sleeping in the functional test.
    await ui.key('r')
    await React.act(async () =>
      latePage.resolve({
        status: 'output',
        output: { text: 'STALE HOST LOG', truncated: false },
      }),
    )
    expect(await ui.frame()).toContain('replacement watcher')
    expect(await ui.frame()).not.toContain('STALE HOST LOG')
    expect(await ui.key('enter', 'x')).toContain('Select a job to use its controls')
    expect(ui.requests('output')).toHaveLength(1)
    expect(ui.requests('stop')).toEqual([])
    expect(await ui.key('down', 'enter')).toContain('NEW HOST LOG')
    expect(ui.requests('output')).toHaveLength(2)

    await ui.key('escape')
    expect(await ui.key('x')).toContain('Stop replacement watcher?')
    ui.revokeScope()
    await ui.key('enter')
    expect(ui.requests('stop')).toEqual([])
    await ui.key('escape')
    expect(ui.closed()).toBe(true)
  } finally {
    await ui.unmount()
  }
})

renderTest('reconnect looks up the exact lost stop receipt without replaying a mutation', async () => {
  const loss = Promise.withResolvers<ServedJobsReply>()
  const lostStop = Promise.withResolvers<ServedJobsReply>()
  const replacementWait = Promise.withResolvers<ServedJobsReply>()
  let saved: WorkspaceJobStopReceipt | undefined
  let snapshots = 0
  const ui = await renderServed((request) => {
    switch (request.op) {
      case 'snapshot':
        return ++snapshots === 1
          ? ok()
          : ok({ generation: replacementGeneration })
      case 'wait':
        return request.generation === generation
          ? loss.promise
          : replacementWait.promise
      case 'stop':
        saved = {
          jobId: request.jobId,
          generation: request.generation,
          requestId: request.requestId,
          status: 'unconfirmed',
          requestedAt: 10,
          updatedAt: 20,
        }
        return lostStop.promise
      case 'receipt':
        return saved && request.requestId === saved.requestId
          ? { status: 'receipt', receipt: saved }
          : { status: 'unavailable' }
      default:
        throw new Error('unexpected dispatch')
    }
  })
  try {
    await ui.frame()
    await ui.key('x')
    expect(await ui.key('enter')).toContain('Sending stop request')
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    expect(await ui.frame()).toContain('Stop outcome unknown')
    const reconnected = await ui.key('r')
    expect(reconnected).toContain('Stop cleanup unconfirmed')
    expect(reconnected).toContain('previous host generation')
    if (!saved) throw new Error('Stop request did not reach the fixture.')
    expect(ui.requests('receipt')).toEqual([
      { op: 'receipt', requestId: saved.requestId },
    ])
    await React.act(async () =>
      lostStop.resolve({
        status: 'receipt',
        receipt: { ...saved!, status: 'confirmed' },
      }),
    )
    expect(await ui.frame()).not.toContain('Stop confirmed')
    expect(ui.requests('stop')).toHaveLength(1)
  } finally {
    await ui.unmount()
  }
})
