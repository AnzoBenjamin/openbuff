import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { OpenbuffClient } from '../../src/client'
import { silentLogger, startFakeLlmServer } from '../../src/__tests__/fixtures/fake-llm-server'

import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'openbuff-error-recovery-'))
  const server = startFakeLlmServer({ openAiReply: () => ({ text: 'Owned fixture completed.' }) })
  const endpoint = `${server.baseURL}/v1/chat/completions`
  const originalFetch = globalThis.fetch
  const config = path.join(cwd, 'config.json')
  writeFileSync(config, JSON.stringify({ defaultModel: 'fixture/model', indexing: { enabled: false },
    providers: { fixture: { type: 'openai-compatible', baseURL: `${server.baseURL}/v1`, models: ['model'] } },
  }))
  const agent = 'owned-error-recovery'
  const events: PrintModeEvent[] = []
  const client = new OpenbuffClient({
    cwd, projectFiles: {}, repositoryIntelligence: false,
    agentDefinitions: [{ id: agent, displayName: 'Owned error recovery', toolNames: ['read_files'] }],
    harnessStateDir: path.join(cwd, 'harness'), logger: silentLogger,
    handleEvent: (event) => { events.push(event) }, runTimeoutMs: 5_000,
    hostConfiguration: {
      environment: { PATH: '/usr/bin:/bin', OPENBUFF_PROCESS_SUPERVISION: '0', OPENBUFF_TELEMETRY: '0', DO_NOT_TRACK: '1' },
      platform: process.platform, invocationCwd: cwd, projectRoot: cwd, home: { kind: 'none' }, globals: { kind: 'disabled' },
      selection: { kind: 'explicit', path: config, required: true }, trust: { ancestorConfig: false, projectReadableRoots: false },
    },
  })
  function boundFetch(handle: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> = originalFetch) {
    globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url !== endpoint) throw new Error('Error recovery fixture refused a non-owned endpoint')
      return handle(input, { ...init, redirect: 'error' })
    }, { preconnect: () => { throw new Error('Unexpected preconnect') } })
  }
  boundFetch()
  return { agent, client, server, events, boundFetch, close() {
    globalThis.fetch = originalFetch
    server.stop()
    rmSync(cwd, { recursive: true, force: true })
  } }
}

describe('Workflows: Error Recovery (offline)', () => {
  test('rejects an unknown agent without entering inference or dispatching tools', async () => {
    const run = fixture()
    try {
      const result = await run.client.run({ agent: 'missing-agent', prompt: 'Hello' })
      expect(result.runOutcome?.termination).toBe('failed')
      expect(result.output).toMatchObject({ type: 'error', message: expect.stringContaining('Invalid agent ID') })
      expect(run.server.requests).toEqual([])
      expect(run.events.some((event) => event.type === 'tool_call')).toBe(false)
    } finally { run.close() }
  })

  test('distinguishes failure from a genuine response, including unusual input', async () => {
    const run = fixture()
    try {
      const result = await run.client.run({ agent: run.agent, prompt: '🎉 Hello! "quotes" and `backticks` and \n newline' })
      expect(result.runOutcome?.termination).toBe('completed')
      expect(JSON.stringify(result.output)).toContain('Owned fixture completed.')
      expect(run.server.requests).toHaveLength(1)
      expect(run.events.some((event) => event.type === 'finish')).toBe(true)
    } finally { run.close() }
  })

  test('aborts a request after an explicit inference rendezvous and joins cancellation', async () => {
    const run = fixture()
    const controller = new AbortController()
    const entered = Promise.withResolvers<void>()
    let released = false
    let calls = 0
    run.boundFetch(async (input, init) => {
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
      if (!signal) throw new Error('No cancellation signal reached the provider adapter')
      calls++
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => { released = true; reject(signal.reason) }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
        entered.resolve()
      })
    })
    try {
      const instance = run.client.run({ agent: run.agent, prompt: 'Hold this request until cancellation.', signal: controller.signal })
      const first = await Promise.race([entered.promise.then(() => 'entered'), instance.then(() => 'ended')])
      expect(first).toBe('entered')
      controller.abort()
      const result = await instance
      expect(result.runOutcome?.termination).toBe('cancelled')
      expect(released).toBe(true)
      expect(calls).toBe(1)
      expect(run.events.some((event) => event.type === 'tool_call')).toBe(false)
      expect(run.server.requests).toEqual([])
    } finally { controller.abort(); run.close() }
  })
})
