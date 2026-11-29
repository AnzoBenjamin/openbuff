import { expect, test } from 'bun:test'
import {
  assistantMessage,
  systemMessage,
  userMessage,
} from '@codebuff/common/util/messages'
import { printModeUsageSchema } from '@codebuff/common/types/print-mode'

import {
  createProviderHostContext,
  loadHostConfigSnapshot,
  nodeConfigReadFs,
} from '../host-config'
import { promptAiSdkStream } from '../impl/llm'
import {
  providerContextFor,
  silentLogger,
  startFakeLlmServer,
} from './fixtures/fake-llm-server'

import type { PrintModeUsage } from '@codebuff/common/types/print-mode'
import type { Message } from '@codebuff/common/types/messages/codebuff-message'

for (const diagnostics of [false, true]) {
  test(`request usage reports scope and wire protocol, cache diagnostics ${diagnostics ? 'on' : 'off'}`, async () => {
    const server = startFakeLlmServer()
    const fixture = providerContextFor({
      defaultModel: 'fixture/gpt-test',
      providers: { fixture: { baseURL: server.baseURL, models: ['gpt-test'] } },
    })
    try {
      const loaded = loadHostConfigSnapshot({
        fs: nodeConfigReadFs,
        inputs: {
          ...fixture.context.snapshot.inputs,
          environment: diagnostics ? { OPENBUFF_CACHE_DIAGNOSTICS: '1' } : {},
        },
      })
      if (loaded.status !== 'complete')
        throw new Error('Could not bind local test provider')
      const deps = {
        providerContext: createProviderHostContext(loaded.snapshot),
        promptCacheSessionId: crypto.randomUUID(),
      }
      const observed: PrintModeUsage[] = []
      const emitUsage = async (
        runId: string,
        scope: 'root' | 'subagent',
        messages: Message[],
      ) => {
        for await (const _chunk of promptAiSdkStream(
          {
            apiKey: 'fixture',
            runId,
            requestScope: scope,
            clientSessionId: 'fixture',
            fingerprintId: 'fixture',
            userId: undefined,
            userInputId: runId,
            messages,
            signal: new AbortController().signal,
            maxRetries: 0,
            logger: silentLogger,
            trackEvent() {},
            sendAction: async ({ action }) => {
              if (
                action.type !== 'response-chunk' ||
                typeof action.chunk === 'string' ||
                action.chunk.type !== 'usage'
              )
                return
              observed.push(printModeUsageSchema.parse(action.chunk))
            },
          },
          deps,
        )) {
          /* consume local fixture */
        }
      }
      const initial = [
        systemMessage('PRIVATE FIXTURE INSTRUCTIONS'),
        userMessage({ content: 'a private example' }),
      ]
      await emitUsage('root-first', 'root', initial)
      await emitUsage('child', 'subagent', [
        systemMessage('child'),
        userMessage({ content: 'different request' }),
      ])
      await emitUsage('root-next', 'root', [
        ...initial,
        assistantMessage('result'),
        userMessage({ content: 'follow-up' }),
      ])
      expect(observed).toHaveLength(3)
      expect(
        observed.map(({ providerId, apiProtocol, scope }) => [
          providerId,
          apiProtocol,
          scope,
        ]),
      ).toEqual([
        ['fixture', 'chat-completions', 'root'],
        ['fixture', 'chat-completions', 'subagent'],
        ['fixture', 'chat-completions', 'root'],
      ])
      expect(observed.map((event) => event.cachePrefix?.change)).toEqual(
        diagnostics
          ? ['baseline', 'baseline', 'appended']
          : [undefined, undefined, undefined],
      )
      expect(JSON.stringify(observed)).not.toContain(
        'PRIVATE FIXTURE INSTRUCTIONS',
      )
    } finally {
      server.stop()
      fixture.cleanup()
    }
  })
}
