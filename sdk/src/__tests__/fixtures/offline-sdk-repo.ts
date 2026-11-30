import { expect } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { OpenbuffClient } from '../../client'
import { silentLogger, startFakeLlmServer } from './fake-llm-server'

import type { CapturedRequest, OpenAiFixtureReply } from './fake-llm-server'
import type { FilesystemMutationEvent } from '../../run'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'

export const fixtureTool = (
  tool: string,
  input: Record<string, unknown>,
): OpenAiFixtureReply => ({ tool, input })

type WireMessage = { role: string; tool_call_id?: string; content: unknown }
export function wireToolValues(
  request: CapturedRequest,
  toolCallId: string,
): unknown[] {
  const messages = request.body.messages as WireMessage[]
  return messages
    .filter(
      (message) =>
        message.role === 'tool' && message.tool_call_id === toolCallId,
    )
    .map(({ content }) => {
      if (typeof content !== 'string')
        throw new Error(
          `No JSON tool result on the provider wire for ${toolCallId}`,
        )
      return JSON.parse(content)
    })
}

type Reply = (request: CapturedRequest, step: number) => OpenAiFixtureReply

// The only replacement is inference. The SDK chooses its native Node adapter,
// mutation broker, runtime, and published tool schemas against a private repo.
export async function withOfflineSdkRepo(
  options: {
    models: string[]
    contextWindowTokens?: number
    routes?: Record<string, string>
  },
  exercise: (fixture: {
    cwd: string
    harnessStateDir: string
    git: (...args: string[]) => string
    events: PrintModeEvent[]
    mutations: FilesystemMutationEvent[]
    requests: CapturedRequest[]
    run: (
      options: Parameters<OpenbuffClient['run']>[0],
      reply: Reply,
    ) => ReturnType<OpenbuffClient['run']>
  }) => Promise<void>,
): Promise<void> {
  const temp = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'openbuff-offline-sdk-')),
  )
  const cwd = path.join(temp, 'repo')
  const events: PrintModeEvent[] = []
  const mutations: FilesystemMutationEvent[] = []
  const scriptErrors: string[] = []
  const unexpectedFetches: string[] = []
  const abort = new AbortController()
  const originalFetch = globalThis.fetch
  let reply: Reply | undefined
  let stopServer: (() => void) | undefined
  try {
    const server = startFakeLlmServer({
      openAiReply(request) {
        try {
          expect(request.path).toBe('/v1/chat/completions')
          if (!reply)
            throw new Error('Provider request outside the scripted run')
          const answer = reply(request, server.requests.length - 1)
          if ('tool' in answer) {
            const tools = request.body.tools as Array<{
              function: { name: string }
            }>
            expect(tools.map(({ function: fn }) => fn.name)).toContain(
              answer.tool,
            )
          }
          return answer
        } catch (error) {
          scriptErrors.push(
            `Request ${server.requests.length} (${request.body.model}): ${String(error)}`,
          )
          abort.abort(error)
          return { text: 'Unexpected fixture request.' }
        }
      },
    })
    stopServer = server.stop
    const endpoint = `${server.baseURL}/v1/chat/completions`
    globalThis.fetch = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input)
        if (url !== endpoint) {
          unexpectedFetches.push(url)
          throw new Error('Fixture refused a non-owned inference endpoint')
        }
        return originalFetch(input, { ...init, redirect: 'error' })
      },
      {
        preconnect() {
          unexpectedFetches.push('preconnect')
          throw new Error('Fixture forbids preconnect')
        },
      },
    ) as typeof fetch
    const environment = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      OPENBUFF_PROCESS_SUPERVISION: '0',
      OPENBUFF_TELEMETRY: '0',
      DO_NOT_TRACK: '1',
    }
    mkdirSync(cwd)
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env: environment, encoding: 'utf8' })
    git('init', '--quiet', '--template=')
    const config = path.join(temp, 'provider.json')
    writeFileSync(
      config,
      JSON.stringify({
        defaultModel: 'fixture/root',
        agents: options.routes,
        indexing: { enabled: false },
        autoFileChangeHooks: false,
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: `${server.baseURL}/v1`,
            models: options.models,
            ...(options.contextWindowTokens === undefined
              ? {}
              : {
                  modelCapabilities: {
                    root: {
                      context: { windowTokens: options.contextWindowTokens },
                    },
                  },
                }),
          },
        },
      }),
    )
    const harnessStateDir = path.join(temp, 'harness')
    const client = new OpenbuffClient({
      cwd,
      inheritEnv: false,
      harnessStateDir,
      repositoryIntelligence: false,
      knowledgeFiles: {},
      userKnowledgeFiles: {},
      // Leave headroom for cold runtime initialization on loaded CI workers.
      // The behavioral assertions rendezvous on tool results, not this clock.
      runTimeoutMs: 25_000,
      logger: silentLogger,
      handleEvent: (event) => {
        events.push(event)
      },
      onFilesystemMutation: (mutation) => {
        mutations.push(mutation)
      },
      hostConfiguration: {
        environment,
        platform: process.platform,
        invocationCwd: cwd,
        projectRoot: cwd,
        home: { kind: 'none' },
        globals: { kind: 'disabled' },
        selection: { kind: 'explicit', path: config, required: true },
        trust: { ancestorConfig: false, projectReadableRoots: false },
      },
    })
    await exercise({
      cwd,
      harnessStateDir,
      git,
      events,
      mutations,
      requests: server.requests,
      async run(options, script) {
        reply = script
        try {
          const result = await client.run({ ...options, signal: abort.signal })
          expect(scriptErrors).toEqual([])
          expect(unexpectedFetches).toEqual([])
          return result
        } finally {
          reply = undefined
        }
      },
    })
  } finally {
    abort.abort()
    globalThis.fetch = originalFetch
    stopServer?.()
    rmSync(temp, { recursive: true, force: true })
  }
}
