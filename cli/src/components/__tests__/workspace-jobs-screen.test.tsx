import { expect, test } from 'bun:test'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import React from 'react'

import { WorkspaceJobsScreen } from '../workspace-jobs-screen'
import { initializeThemeStore } from '../../hooks/use-theme'
import { createLocalWorkspaceFiles } from '../../workspace/workspace-files'

import type {
  ServedJobsReply,
  ServedJobsRequest,
  ServedJobsSnapshot,
  WorkspaceJobStopReceipt,
} from '@codebuff/common/types/served-jobs'
import type { LocalWorkspaceJobs, WorkspaceJobSummary } from '@openbuff/sdk'
import type { ServedWorkspaceJobsSource } from '../../hooks/use-served-workspace-jobs'
import type { WorkspaceFilesPort, WorkspaceRange } from '../../workspace/workspace-files'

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

type ScreenProps = React.ComponentProps<typeof WorkspaceJobsScreen>

async function renderJobs(props: ScreenProps, width = 96, height = 20) {
  const { testRender } = await import('@opentui/react/test-utils')
  let render!: (element: React.ReactNode) => void
  function Fixture() {
    const [element, setElement] = React.useState<React.ReactNode>(
      <WorkspaceJobsScreen {...props} />,
    )
    render = setElement
    return element
  }
  let setup!: Awaited<ReturnType<typeof testRender>>
  await React.act(async () => { setup = await testRender(<Fixture />, { width, height }) })
  async function frame() {
    await React.act(async () => {})
    await setup.renderOnce()
    return setup.captureCharFrame()
  }
  return {
    frame,
    async update(next: Partial<ScreenProps> | null) {
      if (next) props = { ...props, ...next }
      await React.act(async () =>
        render(next ? <WorkspaceJobsScreen {...props} /> : null),
      )
      return frame()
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
          else if (key === 'up') setup.mockInput.pressKey('\x1b[A')
          else if (key === 'end') setup.mockInput.pressKey('\x1b[F')
          else if (key === 'home') setup.mockInput.pressKey('\x1b[H')
          else setup.mockInput.pressKey(key)
        }
      })
      return frame()
    },
    async type(text: string) {
      await React.act(async () => setup.mockInput.typeText(text))
      return frame()
    },
    async click(text: string) {
      const lines = (await frame()).split('\n')
      const y = lines.findIndex((line) => line.includes(text))
      expect(y).toBeGreaterThanOrEqual(0)
      await React.act(async () => setup.mockMouse.click(lines[y].indexOf(text) + 1, y))
      return frame()
    },
    async unmount() {
      await React.act(async () => setup.renderer.destroy())
    },
  }
}

async function renderServed(
  handle?: (
    request: ServedJobsRequest,
  ) => ServedJobsReply | Promise<ServedJobsReply>,
  props?: Partial<ScreenProps>,
) {
  const calls: {
    request: ServedJobsRequest
    cwd?: string
    signal?: AbortSignal
    existingOnly?: boolean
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
  const ui = await renderJobs({
    served: source,
    onClose: () => { closed = true },
    ...props,
  })
  return {
    ...ui,
    calls,
    requests: (op: ServedJobsRequest['op']) =>
      calls
        .map(({ request }) => request)
        .filter((request) => request.op === op),
    closed: () => closed,
    revokeScope() {
      currentScope = false
    },
  }
}

function jobsForSource(output: LocalWorkspaceJobs['output'], snapshot: LocalWorkspaceJobs['snapshot'] = () => ({ jobs: [remoteJob], omitted: 0 })): LocalWorkspaceJobs {
  return { snapshot, output, subscribe: () => () => {}, stop: () => 'unavailable' }
}

function rangedSource(readRange: NonNullable<WorkspaceFilesPort['readRange']>): WorkspaceFilesPort {
  return {
    readRange,
    readFile: async () => { throw new Error('No whole-file reads') },
    listDirectory: async () => { throw new Error('No path searching') },
  }
}

renderTest('Jobs previews current source at the selected logical line and Back restores the capture anchor', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'job-source-'))
  const filename = join(root, 'source file.ts')
  let captures = 0
  const jobs = jobsForSource(() => ({
    text: `CAPTURE ${++captures}\n    at task ("${filename}":2:7)\nEND OF LOG`, truncated: false,
  }))
  const ui = await renderJobs({ jobs, sourceRoot: root, sourceFiles: createLocalWorkspaceFiles(root), onClose() {} }, 112)
  try {
    await writeFile(filename, 'old first\nold second\n')
    expect(await ui.key('enter')).toContain('CAPTURE 1')
    await ui.key('down')
    await writeFile(filename, 'current first\rcurrent second\rcurrent third')
    let source = await ui.key('enter')
    for (let i = 0; i < 50 && !source.includes('Current source · not a job-time snapshot'); i++) {
      await React.act(async () => { await Bun.sleep(10) })
      source = await ui.frame()
    }
    expect(source).toContain('Current source · not a job-time snapshot')
    expect(source).toContain('Source line 2')
    expect(source).toContain('current second')
    expect(source).toContain('3  current third')
    expect(source).not.toContain('current first')
    expect(source).not.toContain('old second')
    expect(source).not.toContain('Refresh tail')
    await ui.key('end')
    const back = await ui.key('escape')
    expect(back).toContain('Line 2/3')
    expect(back).toContain('at task')
    expect(await ui.key('r')).toContain('at task')
    expect(await ui.key('home')).toContain('CAPTURE 2')
    expect(captures).toBe(2)
  } finally {
    await ui.unmount()
    await rm(root, { recursive: true, force: true })
  }
})

renderTest('Jobs refuses attached, missing-port, truncated, relative, and out-of-worktree source', async () => {
  const root = resolve('/fixture-job')
  const absolute = join(root, 'src.ts')
  let reads = 0
  const files = rangedSource(async () => { reads++; throw new Error('Unexpected source read') })
  const jobs = jobsForSource(() => ({
    text: `${absolute}:1\nsrc.ts:1\n${join(`${root}house`, 'src.ts')}:1`, truncated: true,
  }))
  const ui = await renderJobs({ jobs, sourceRoot: root, sourceFiles: files, onClose() {} })
  const noPort = await renderJobs({ jobs, sourceRoot: root, onClose() {} })
  const attached = await renderServed((request) => request.op === 'output'
    ? { status: 'output', output: { text: `${absolute}:1`, truncated: false } }
    : request.op === 'wait' ? new Promise<ServedJobsReply>(() => {}) : ok(), { sourceRoot: root, sourceFiles: files })
  try {
    await ui.key('enter')
    expect(await ui.key('enter')).toContain('possibly incomplete first line')
    for (let i = 0; i < 2; i++) {
      await ui.key('down')
      expect(await ui.key('enter')).toContain('No unique in-worktree absolute path:line')
    }
    await noPort.key('enter')
    expect(await noPort.key('enter')).toContain('requires the local worktree files port')
    await attached.key('enter')
    expect(await attached.key('enter')).toContain('unavailable for shared or attached Jobs')
    expect(reads).toBe(0)
  } finally {
    await attached.unmount()
    await noPort.unmount()
    await ui.unmount()
  }
})

renderTest('Jobs discards source reads after input ownership, exact job, capture, or suspension changes', async () => {
  const root = resolve('/fixture-job')
  let inputActive = true
  let row = remoteJob
  let captures = 0
  const jobs = jobsForSource(() => ({ text: `${join(root, 'src.ts')}:1\nCAPTURE ${++captures}`, truncated: false }),
    () => ({ jobs: [row], omitted: 0 }))
  const reads: { result: { promise: Promise<WorkspaceRange>; resolve(value: WorkspaceRange): void }; signal?: AbortSignal }[] = []
  const files = rangedSource((path, _, signal) => {
    expect(path).toBe('src.ts')
    const result = Promise.withResolvers<WorkspaceRange>()
    reads.push({ result, signal })
    return result.promise
  })
  const ui = await renderJobs({ jobs, sourceRoot: root, sourceFiles: files, isInputActive: () => inputActive, onClose() {} })
  const finishRead = async (index: number, text: string) => {
    await React.act(async () => reads[index].result.resolve({
      path: 'src.ts', text, kind: 'text', byteLength: text.length, offset: 0, nextOffset: text.length,
      version: 'v1', truncated: false,
    }))
    return ui.frame()
  }
  try {
    await ui.key('enter')
    inputActive = false
    await ui.key('enter')
    expect(reads).toHaveLength(0)
    inputActive = true
    await ui.key('enter')
    expect(reads).toHaveLength(1)
    inputActive = false
    expect(await finishRead(0, 'PREEMPTED SOURCE')).toContain('CAPTURE 1')
    inputActive = true

    await ui.key('r')
    await ui.key('enter')
    row = { ...remoteJob, createdAt: remoteJob.createdAt + 1 }
    expect(await finishRead(1, 'REPLACEMENT SOURCE')).toContain('CAPTURE 2')
    row = remoteJob

    await ui.key('enter')
    await ui.key('r')
    expect(reads[2].signal?.aborted).toBe(true)
    expect(await finishRead(2, 'OLD CAPTURE SOURCE')).toContain('CAPTURE 3')

    await ui.key('enter')
    await ui.update({ suspended: true })
    expect(reads[3].signal?.aborted).toBe(true)
    expect(await finishRead(3, 'SUSPENDED SOURCE')).toContain('CAPTURE 3')
    await ui.key('enter')
    expect(reads).toHaveLength(4)

    await ui.update({ suspended: false })
    await ui.key('enter')
    await ui.key('down')
    expect(reads[4].signal?.aborted).toBe(true)
    const scrolled = await finishRead(4, 'OTHER LINE SOURCE')
    expect(scrolled).toContain('Line 2/2')
    expect(scrolled).toContain('CAPTURE 3')
  } finally {
    await ui.unmount()
  }
})

renderTest('local output ignores an incidental wire-shaped cursor; refresh only captures the tail', async () => {
  const reads: string[] = []
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: [remoteJob], omitted: 0 }),
    output(id) {
      reads.push(id)
      return {
        text: `LOCAL CAPTURE ${reads.length}`,
        truncated: true,
        nextBefore: { sequence: 4, offset: 12 },
      }
    },
    subscribe: () => () => {},
    stop: () => 'unavailable',
  }
  const ui = await renderJobs({ jobs, onClose() {} }, 60, 18)
  try {
    const tail = await ui.key('enter')
    expect(tail).not.toContain('F9')
    expect(tail).toContain('This Openbuff process')
    expect(tail).toContain('LOCAL CAPTURE 1')
    expect(tail).toContain('Tail only')
    expect(tail).not.toContain('Browse')
    expect(await ui.key('f9', 'b')).toContain('LOCAL CAPTURE 1')
    await ui.key('/')
    await ui.type('never in this capture')
    expect(await ui.key('enter')).toContain('No matches in this captured output')
    expect(reads).toEqual([remoteJob.jobId])
    expect(await ui.key('r')).toContain('LOCAL CAPTURE 2')
    expect(reads).toEqual([remoteJob.jobId, remoteJob.jobId])
  } finally {
    await ui.unmount()
  }
})

renderTest('following a local job log refreshes the tail and keeps the reader at the end', async () => {
  let captures = 0
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: [remoteJob], omitted: 0 }),
    output: () => ({ text: `FOLLOW ${++captures}`, truncated: false }),
    subscribe: () => () => {},
    stop: () => 'unavailable',
  }
  const ui = await renderJobs({ jobs, onClose() {} }, 80, 18)
  try {
    expect(await ui.key('enter')).toContain('FOLLOW 1')
    expect(await ui.key('f')).toContain('Following')
    await React.act(async () => { await Bun.sleep(650) })
    const followed = await ui.frame()
    expect(followed).toContain('FOLLOW 2')
    expect(followed).toContain('Following')
    expect(captures).toBeGreaterThanOrEqual(2)
  } finally {
    await ui.unmount()
  }
})

renderTest('suspension leaves the same reader anchor and does not act or reuse a confirmation', async () => {
  let attempts = 0
  let closes = 0
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: [remoteJob], omitted: 0 }),
    output: () => ({
      text: ['FIRST CAPTURE LINE', ...Array.from({ length: 49 }, (_, i) => `line ${i}`), 'FINAL CAPTURE LINE'].join('\n'),
      truncated: false,
    }),
    subscribe: () => () => {},
    stop: () => { attempts++; return 'requested' },
  }
  const ui = await renderJobs({ jobs, onClose() { closes++ } })
  try {
    expect(await ui.key('enter')).toContain('FIRST CAPTURE LINE')
    expect(await ui.key('end')).toContain('FINAL CAPTURE LINE')
    await ui.update({ suspended: true })
    expect(await ui.key('home', 'r', 'escape')).toContain('FINAL CAPTURE LINE')
    expect(await ui.click('Back (Esc)')).toContain('FINAL CAPTURE LINE')
    expect(closes).toBe(0)
    await ui.update({ suspended: false })
    expect(await ui.key('home')).toContain('FIRST CAPTURE LINE')
    await ui.key('escape')
    expect(await ui.key('x')).toContain('Stop served watcher?')
    await ui.update({ suspended: true })
    await ui.key('enter', 'escape', 'x')
    await ui.update({ suspended: false })
    await ui.key('enter')
    expect(attempts).toBe(0)
    expect(closes).toBe(0)
  } finally {
    await ui.unmount()
  }
})

renderTest('filter and exact selection survive reopen without redirecting a vanished target', async () => {
  const two = { ...remoteJob, jobId: 'other-job', label: 'other watcher' }
  const third = { ...remoteJob, jobId: 'third-job', label: 'build server' }
  let rows = [remoteJob, two, third]
  const reads: string[] = []
  const stopped: string[] = []
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: rows, omitted: 12 }),
    output: (id) => { reads.push(id); return { text: `LOG FOR ${id}`, truncated: false } },
    subscribe: () => () => {},
    stop: (id) => { stopped.push(id); return 'requested' },
  }
  const ui = await renderJobs({ jobs, navigationScope: 'filter-worktree', onClose() {} })
  try {
    expect(await ui.key('/')).toContain('Filter retained jobs')
    await ui.type('watcher')
    const filtered = await ui.key('enter')
    expect(filtered).toContain('2 shown · 3 retained · 12 omitted')
    expect(filtered).not.toContain('build server')
    expect(await ui.key('down', 'enter')).toContain('LOG FOR other-job')
    await ui.update(null)
    expect(await ui.update({})).toContain('2 shown · 3 retained · 12 omitted')
    expect(await ui.key('enter')).toContain('LOG FOR other-job')
    await ui.key('escape')
    rows = [remoteJob, third]
    await ui.key('r')
    expect(await ui.key('enter', 'x', 'enter')).toContain('Select a job to use its controls')
    expect(reads).toEqual([two.jobId, two.jobId])
    expect(stopped).toEqual([])
    expect(await ui.update({ navigationScope: 'different-worktree' })).toContain('build server')
    expect(await ui.update({ navigationScope: 'filter-worktree' })).not.toContain('build server')
  } finally {
    await ui.unmount()
  }
})

renderTest('a shared live-empty snapshot becomes dated last-seen, with explicit process scope on toggle', async () => {
  const loss = Promise.withResolvers<ServedJobsReply>()
  const reacquire = Promise.withResolvers<ServedJobsReply>()
  let snapshots = 0
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: [{ ...remoteJob, label: 'process-only row' }], omitted: 0 }),
    output: () => undefined,
    subscribe: () => () => {},
    stop: () => 'unavailable',
  }
  const ui = await renderServed((request) => {
    if (request.op === 'wait') return loss.promise
    return ++snapshots === 1 ? ok({ jobs: [] }) : reacquire.promise
  }, { shared: true, jobs, navigationScope: 'shared-empty-case' })
  try {
    const live = await ui.frame()
    expect(live).toContain('Shared worktree')
    expect(live).toContain('Live · no jobs reported')
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    const stale = await ui.frame()
    expect(stale).toContain('Last seen · owner unreachable')
    expect(stale).toContain('0 shown · 0 retained · 0 omitted')
    expect(stale).toContain('Observed ')
    expect(stale).not.toContain('process-only row')
    expect(await ui.key('l')).toContain('This Openbuff process')
    expect(await ui.frame()).toContain('process-only row')
    await ui.update(null)
    expect(await ui.update({})).toContain('This Openbuff process')
    expect(await ui.key('l')).toContain('Shared worktree')
  } finally {
    await ui.unmount()
  }
})

renderTest('attached reader keeps its captured page on paging failure and disconnect', async () => {
  const loss = Promise.withResolvers<ServedJobsReply>()
  const read = Promise.withResolvers<ServedJobsReply>()
  const reacquire = Promise.withResolvers<ServedJobsReply>()
  const cursor = { sequence: 8, offset: 11 }
  let snapshots = 0
  let pages = 0
  let tails = 0
  const ui = await renderServed((request) => {
    switch (request.op) {
      case 'snapshot': return ++snapshots === 1 ? ok() : reacquire.promise
      case 'wait': return loss.promise
      case 'output':
        if (!request.before)
          return { status: 'output', output: { text: `TAIL PAGE ${++tails}`, truncated: true, nextBefore: cursor } }
        return ++pages === 1
          ? read.promise
          : { status: 'output', output: { text: 'OLDER CAPTURE', truncated: true } }
      default: throw new Error('unexpected request')
    }
  })
  try {
    expect(await ui.frame()).toContain('Attached worktree')
    expect(await ui.key('enter')).toContain('TAIL PAGE 1')
    const loading = await ui.key('f9')
    expect(loading).toContain('TAIL PAGE 1')
    expect(loading).toContain('Reading older output')
    await React.act(async () => read.resolve({ status: 'unavailable' }))
    const failure = await ui.frame()
    expect(failure).toContain('TAIL PAGE 1')
    expect(failure).toContain('page unavailable')
    expect(await ui.key('f9')).toContain('OLDER CAPTURE')
    expect(await ui.frame()).toContain('Newer')
    const newer = await ui.key(']')
    expect(newer).toContain('TAIL PAGE 1')
    expect(ui.requests('output')).toHaveLength(3)
    expect(await ui.key('r')).toContain('TAIL PAGE 2')
    await React.act(async () => loss.resolve({ status: 'unavailable' }))
    const offline = await ui.frame()
    expect(offline).toContain('TAIL PAGE 2')
    expect(offline).toContain('Owner unreachable')
    expect(offline).not.toContain('Refresh tail')
    await ui.key('f9', 'r')
    expect(ui.requests('output')).toHaveLength(4)
    expect(await ui.key('escape')).toContain('served watcher')
  } finally {
    await ui.unmount()
  }
})

renderTest('shows and dispatches conversation only when the exact reported session is still openable', async () => {
  const exact = { ...remoteJob, jobId: 'exact-job', label: 'owned second' }
  const notReported = { ...remoteJob, jobId: 'missing', sessionId: undefined, label: 'no origin' }
  const foreign = { ...remoteJob, sessionId: 'foreign-chat', label: 'foreign first' }
  let jobsRows = [foreign, exact, notReported]
  const opened: (string | undefined)[] = []
  let allowed = true
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: jobsRows, omitted: 0 }),
    output: () => undefined,
    subscribe: () => () => {},
    stop: () => 'unavailable',
  }
  const ui = await renderJobs({
    jobs,
    onClose() {},
    canOpenSession: (job) => allowed && (!job.sessionId || job.sessionId === exact.sessionId),
    onOpenSession: (job) => { opened.push(job.sessionId); return true },
  }, 60, 18)
  try {
    expect(await ui.key('o')).not.toContain('Open owning conversation')
    await ui.click('owned second')
    const offered = await ui.frame()
    expect(offered).toContain('Open owning conversation')
    expect(offered).not.toContain('Show in Activity')
    allowed = false
    await ui.key('o')
    expect(opened).toEqual([])
    allowed = true
    await ui.key('o')
    expect(opened).toEqual([exact.sessionId])
    jobsRows = [foreign, { ...exact, sessionId: 'foreign-chat' }, notReported]
    await ui.key('o')
    expect(opened).toEqual([exact.sessionId])
    expect(await ui.key('down')).not.toContain('Open owning conversation')
    await ui.key('o')
    expect(opened).toEqual([exact.sessionId])
  } finally {
    await ui.unmount()
  }
})

renderTest('narrow dense Jobs keep exact confirmation and action rows on screen', async () => {
  const rows = Array.from({ length: 40 }, (_, i) => ({
    ...remoteJob,
    jobId: `job-${i}`,
    label: `作業 ${i} · ${'🚧 service '.repeat(14)}`,
  }))
  const attempts: string[] = []
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: rows, omitted: 7 }),
    output: () => ({ text: 'DENSE LOG', truncated: true }),
    subscribe: () => () => {},
    stop(id) { attempts.push(id); return 'requested' },
  }
  const ui = await renderJobs({ jobs, canOpenSession: () => true, onOpenSession: () => true, onClose() {} }, 60, 18)
  try {
    const prompt = await ui.key('down', 'x')
    expect(prompt).toContain('Stop 作業 1')
    expect(prompt).toContain('Confirm stop (Enter)')
    expect(prompt).toContain('Cancel (Esc)')
    expect(attempts).toEqual([])
    const settled = await ui.key('enter')
    expect(attempts).toEqual(['job-1'])
    expect(settled).toContain('Stop requested')
    expect(settled).toContain('Open owning conversation')
    expect(settled).toContain('V Receipts')
    expect(settled).toContain('PgUp/PgDn Page')
  } finally {
    await ui.unmount()
  }
})

renderTest('the local receipt remains requested until exact observed cleanup after reopen', async () => {
  const other = { ...remoteJob, jobId: 'other', label: 'other process', cleanup: 'confirmed' as const }
  let rows: WorkspaceJobSummary[] = [remoteJob, other]
  let calls = 0
  const jobs: LocalWorkspaceJobs = {
    snapshot: () => ({ jobs: rows, omitted: 0 }),
    output: () => undefined,
    subscribe: () => () => {},
    stop() { calls++; return 'requested' },
  }
  const ui = await renderJobs({ jobs, navigationScope: 'verify-local-job', onClose() {} })
  try {
    await ui.key('x')
    const pending = await ui.key('enter')
    expect(pending).toContain('Stop requested')
    expect(pending).not.toContain('Stop confirmed')
    await ui.update(null)
    rows = [{ ...remoteJob, cleanup: 'confirmed', state: 'stopped', canStop: false }, other]
    const reopened = await ui.update({})
    expect(reopened).toContain('Stop confirmed')
    expect(reopened).toContain('served watcher')
    expect(calls).toBe(1)
  } finally {
    await ui.unmount()
  }
})

renderTest('retains two exact stop receipts across reopen while a third row is selected', async () => {
  const wait = Promise.withResolvers<ServedJobsReply>()
  const inert = Promise.withResolvers<ServedJobsReply>()
  const one = { ...remoteJob, label: 'first service' }
  const two = { ...remoteJob, jobId: 'second-job', label: 'second service' }
  const three = { ...remoteJob, jobId: 'third-job', label: 'third service' }
  const rows = [one, two, three]
  const late = Promise.withResolvers<ServedJobsReply>()
  const stored = new Map<string, WorkspaceJobStopReceipt>()
  const ui = await renderServed((request) => {
    switch (request.op) {
      case 'snapshot': return ok({ jobs: rows, revision: 1 })
      case 'wait': return request.revision === 1 ? wait.promise : inert.promise
      case 'output': return { status: 'output', output: { text: `LOG FOR ${request.jobId}`, truncated: false } }
      case 'stop': {
        const receipt: WorkspaceJobStopReceipt = { jobId: request.jobId, requestId: request.requestId, generation, status: 'requested', requestedAt: 10, updatedAt: 10 }
        stored.set(receipt.requestId, receipt)
        return request.jobId === two.jobId ? late.promise : { status: 'receipt', receipt }
      }
      case 'receipt': {
        const receipt = stored.get(request.requestId)
        return receipt ? { status: 'receipt', receipt } : { status: 'unavailable' }
      }
    }
  }, { navigationScope: 'multi-receipt-worktree' })
  try {
    await ui.frame()
    expect(await ui.key('x')).toContain('Stop first service?')
    expect((await ui.key('enter'))).toContain('Stop requested')
    expect(await ui.key('down', 'x')).toContain('Stop second service?')
    await ui.key('enter')
    await ui.key('down')
    expect(ui.requests('stop')).toHaveLength(2)
    for (const [id, receipt] of stored)
      stored.set(id, { ...receipt, status: receipt.jobId === one.jobId ? 'confirmed' : 'unconfirmed', updatedAt: 12 })
    await React.act(async () => wait.resolve(ok({ jobs: rows, receipts: [...stored.values()], revision: 2 })))
    const second = [...stored.values()].find((receipt) => receipt.jobId === two.jobId)!
    await React.act(async () => late.resolve({ status: 'receipt', receipt: { ...second, status: 'requested', updatedAt: 10 } }))
    let history = await ui.key('v')
    expect(history).toMatch(/first service[^\n]*cleanup confirmed/i)
    expect(history).toMatch(/second service[^\n]*cleanup unconfirmed/i)
    expect(history).not.toMatch(/third service[^\n]*(confirmed|requested)/i)
    await ui.update(null)
    await ui.update({})
    expect(await ui.key('enter')).toContain('LOG FOR third-job')
    await ui.key('escape')
    history = await ui.key('v')
    expect(history).toMatch(/first service[^\n]*cleanup confirmed/i)
    expect(history).toMatch(/second service[^\n]*cleanup unconfirmed/i)
    expect(ui.requests('stop')).toHaveLength(2)
  } finally {
    await ui.unmount()
  }
})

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
    expect(initial).toContain('Capabilities · not reported')
    expect(initial).toContain('Enter logs')
    expect(initial).toContain('X Stop')
    expect(initial).toContain('Owning session: stable-chat-origin')
    expect(initial).toContain('Activity origin: not reported')
    expect(initial).toContain('Consumer sessions: not reported')
    expect(initial).toContain('Only jobs reported by the attached host')
    const initialWait = ui.requests('wait')[0]
    if (initialWait?.op !== 'wait')
      throw new Error('Expected the revision wait.')
    const firstWaitId = initialWait.waitId
    expect(typeof firstWaitId).toBe('string')
    expect(ui.calls[1]).toMatchObject({
      cwd: '/served/worktree',
      existingOnly: true,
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

renderTest('reported host controls never grant stop on a row or enable explicitly unavailable actions', async () => {
  const capabilities = {
    output: 'available', stop: 'available', interactive: 'unavailable', resize: 'unavailable', reattach: 'unavailable',
  } as const
  const next = Promise.withResolvers<ServedJobsReply>()
  const ui = await renderServed((request) => {
    if (request.op === 'snapshot') return ok({ capabilities, jobs: [{ ...remoteJob, canStop: false }] })
    if (request.op === 'wait') return request.revision === 1 ? next.promise : new Promise<ServedJobsReply>(() => {})
    return { status: 'unavailable' }
  })
  try {
    const list = await ui.key('x')
    expect(list).toContain('Capabilities · output available · stop available')
    expect(list).toContain('Enter logs')
    expect(list).not.toContain('X Stop')
    await React.act(async () => next.resolve(ok({ revision: 2, capabilities: { ...capabilities, output: 'unavailable', stop: 'unavailable' } })))
    const denied = await ui.frame()
    expect(denied).toContain('Capabilities · output unavailable · stop unavailable')
    expect(denied).not.toContain('Enter logs')
    expect(denied).not.toContain('X Stop')
    expect(await ui.key('x')).not.toContain('Confirm stop')
    await ui.key('enter')
    expect(ui.requests('stop')).toHaveLength(0)
    expect(ui.requests('output')).toHaveLength(0)
  } finally {
    await ui.unmount()
  }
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
    expect(offline).toContain('Last seen')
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
    await ui.key('r')
    expect(await ui.frame()).not.toContain('Stop cleanup unconfirmed')
    const history = await ui.key('v')
    expect(history).toContain('Stop cleanup unconfirmed')
    expect(history).toContain('previous host generation')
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
