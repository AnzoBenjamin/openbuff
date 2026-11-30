import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { AskUserBridge, type AskUserRequest } from '@codebuff/common/utils/ask-user-bridge'
import { OpenbuffClient } from '@openbuff/sdk'
import tmuxCli from '../../../agents/tmux-cli'
import { localTmuxPlaybackOptions, selectInteractiveTmuxExecutable } from '../utils/local-tmux-playback'

const supported = process.platform === 'linux' && ['/usr/bin/tmux', '/usr/bin/bwrap', '/usr/bin/printf'].every(existsSync)
const executable = supported ? realpathSync('/usr/bin/printf') : ''
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const text = 'READY $HOME α'
const argv = [basename(executable), '%s\\n', text]
const actions = [{ kind: 'waitFor', text, timeoutMs: 1_000 }]
let root: string
let project: string
let config: string
let restoreFetch: () => void
let externalCalls: number

function begin(timeoutMs = 3_000) {
  let ownsTurn = true
  let settled = false
  const controller = new AbortController()
  const signal = controller.signal
  const options = localTmuxPlaybackOptions({
    planOrReplay: false, sandboxMode: 'unrestricted', signal, ownsLocalTurn: () => ownsTurn,
  })
  expect(options?.customToolDefinitions).toHaveLength(1)
  const pending = Promise.withResolvers<AskUserRequest>()
  const unsubscribe = AskUserBridge.subscribe((request) => { if (request) pending.resolve(request) })
  const result = new OpenbuffClient({
    ...options,
    cwd: project, logger, projectContextMode: 'paths', repositoryIntelligence: false,
    harnessStateDir: join(root, 'harness'),
    hostConfiguration: {
      environment: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', OPENBUFF_PROCESS_SUPERVISION: '0' },
      platform: process.platform, invocationCwd: project, projectRoot: project,
      home: { kind: 'none' }, globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: config, required: true },
      trust: { ancestorConfig: false, projectReadableRoots: false },
    },
    approvalMode: 'allow-all', // must not bypass the independent confirmation
    requestApproval: async () => { throw new Error('Unexpected ordinary terminal approval') },
    handleEvent: () => {},
  }).run({
    agent: tmuxCli, prompt: 'Only exercise this locally owned fixture.', signal,
    params: { argv, cwd: 'package space', actions, expect: text, timeoutMs },
  })
  void result.then(() => { settled = true }, () => { settled = true })
  return {
    result,
    async prompt() {
      const request = await Promise.race([pending.promise, result.then(() => undefined)])
      expect(request).toBeDefined()
      expect(settled).toBe(false)
      return request!
    },
    disown: () => { ownsTurn = false },
    async close() { unsubscribe(); controller.abort(); await result },
  }
}

describe.skipIf(!supported)('CLI adapter to real SDK owned tmux', () => {
  beforeEach(() => {
    root = mkdtempSync('/tmp/ob-cli-tmux-')
    project = join(root, 'project')
    mkdirSync(join(project, 'package space'), { recursive: true })
    config = join(root, 'config.json')
    writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/model', indexing: { enabled: false }, providers: {
      fixture: { type: 'openai-compatible', baseURL: 'http://127.0.0.1:1/v1', models: ['model'] },
    } }))
    selectInteractiveTmuxExecutable(executable, { input: true, output: true })
    externalCalls = 0
    const noNetwork = () => { externalCalls++; throw new Error('Provider/network is not allowed in this fixture') }
    const fetch = spyOn(globalThis, 'fetch').mockImplementation(Object.assign(async () => noNetwork(), { preconnect: noNetwork }))
    restoreFetch = () => fetch.mockRestore()
  })
  afterEach(() => {
    AskUserBridge.cancelAll()
    selectInteractiveTmuxExecutable(undefined)
    restoreFetch()
    rmSync(root, { recursive: true, force: true })
    expect(externalCalls).toBe(0)
  })

  test('waits for explicit Allow once with the exact inspectable launch, then captures and joins', async () => {
    const run = begin()
    try {
      const request = await run.prompt()
      expect(request.toolCallId).toBe('harness-approval')
      expect(request.questions[0]?.options?.map((option) => option.label)).toEqual(['Allow once', 'Deny'])
      const inspection = request.questions[0]!.inspectionText!
      expect(inspection).toContain('\\u03b1')
      expect(JSON.parse(inspection)).toEqual({ executable, argv: [executable, ...argv.slice(1)],
        cwd: join(project, 'package space'), actions, timeoutMs: 3_000 })
      expect(request.approval?.target).toBe(inspection)
      AskUserBridge.submit({ answers: [{ selectedOption: 'Allow once' }] }, request.requestId)
      expect((await run.result).output).toMatchObject({ type: 'structuredOutput', value: {
        overallStatus: 'success', status: 'passed', target: { kind: 'exited', exitCode: 0 },
        cleanup: { kind: 'complete', serverExited: true, socketReleased: true, scratchReleased: true },
      } })
    } finally { await run.close() }
  }, 10_000)

  test.each(['Deny', 'skip', 'stale owner'])('%s declines despite ordinary allow-all mode', async (decision) => {
    const run = begin()
    try {
      const request = await run.prompt()
      if (decision === 'stale owner') run.disown()
      AskUserBridge.submit(decision === 'skip' ? { skipped: true } : {
        answers: [{ selectedOption: decision === 'Deny' ? 'Deny' : 'Allow once' }],
      }, request.requestId)
      expect((await run.result).output).toMatchObject({ type: 'structuredOutput', value: {
        overallStatus: 'failure', status: 'refused', captures: [], cleanup: { kind: 'not-needed' },
      } })
    } finally { await run.close() }
  }, 10_000)

  test('deadline retracts a pending prompt without launching or reusing consent', async () => {
    const run = begin(300)
    try {
      const request = await run.prompt()
      expect((await run.result).output).toMatchObject({ type: 'structuredOutput', value: {
        overallStatus: 'failure', status: 'timed_out', captures: [], cleanup: { kind: 'not-needed' },
      } })
      expect(AskUserBridge.getPendingRequest()).toBeNull()
      AskUserBridge.submit({ answers: [{ selectedOption: 'Allow once' }] }, request.requestId)
      expect(AskUserBridge.getPendingRequest()).toBeNull()
    } finally { await run.close() }
  }, 10_000)
})
