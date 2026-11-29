import { describe, expect, it } from 'bun:test'

import { OpenRouterChatLanguageModel } from '../chat'

import type { FetchFunction } from '@ai-sdk/provider-utils'
import type { OpenRouterChatSettings } from '../types/openrouter-chat-settings'

function createFixtureFetch(
  onRequest?: (body: unknown) => void,
): FetchFunction {
  const handler = async (...[_url, init]: Parameters<FetchFunction>) => {
    if (onRequest) {
      if (typeof init?.body !== 'string')
        throw new Error('Expected a JSON body')
      onRequest(JSON.parse(init.body))
    }
    return Response.json({
      id: 'test-id',
      model: 'test-model',
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Hello, I am an AI assistant.',
          },
          index: 0,
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 10,
        prompt_tokens_details: { cached_tokens: 5 },
        completion_tokens: 20,
        completion_tokens_details: { reasoning_tokens: 8 },
        total_tokens: 30,
        cost: 0.0015,
        cost_details: { upstream_inference_cost: 19 },
      },
    })
  }
  return Object.assign(handler, {
    preconnect() {
      throw new Error('Unexpected network preconnect')
    },
  })
}

describe('OpenRouter Usage Accounting', () => {
  it('should include usage parameter in the request when enabled', async () => {
    const requests: unknown[] = []

    // Create model with usage accounting enabled
    const settings: OpenRouterChatSettings = {
      usage: { include: true },
    }

    const model = new OpenRouterChatLanguageModel('test-model', settings, {
      provider: 'openrouter.chat',
      url: () => 'https://api.openrouter.ai/chat/completions',
      headers: () => ({}),
      compatibility: 'strict',
      fetch: createFixtureFetch((body) => requests.push(body)),
    })

    // Call the model
    await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello' }],
        },
      ],
      maxOutputTokens: 100,
    })

    // Check request contains usage parameter
    expect(requests).toEqual([
      expect.objectContaining({ usage: { include: true } }),
    ])
  })

  it('should include provider-specific metadata in response when usage accounting is enabled', async () => {
    const settings: OpenRouterChatSettings = {
      usage: { include: true },
    }

    const model = new OpenRouterChatLanguageModel('test-model', settings, {
      provider: 'openrouter.chat',
      url: () => 'https://api.openrouter.ai/chat/completions',
      headers: () => ({}),
      compatibility: 'strict',
      fetch: createFixtureFetch(),
    })

    // Call the model
    const result = await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello' }],
        },
      ],
      maxOutputTokens: 100,
    })

    // Check result contains provider metadata
    expect(result.providerMetadata).toBeDefined()
    const providerData = result.providerMetadata

    // Check for OpenRouter usage data
    expect(providerData?.openrouter).toBeDefined()
    const openrouterData = providerData?.openrouter as Record<string, unknown>
    expect(openrouterData.usage).toBeDefined()

    const usage = openrouterData.usage
    expect(usage).toMatchObject({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cost: 0.0015,
      promptTokensDetails: {
        cachedTokens: 5,
      },
      completionTokensDetails: {
        reasoningTokens: 8,
      },
    })
  })

  it('preserves reported usage even when it was not requested', async () => {
    const requests: unknown[] = []
    const model = new OpenRouterChatLanguageModel(
      'test-model',
      {},
      {
        provider: 'openrouter.chat',
        url: () => 'https://api.openrouter.ai/chat/completions',
        headers: () => ({}),
        compatibility: 'strict',
        fetch: createFixtureFetch((body) => requests.push(body)),
      },
    )

    // Call the model
    const result = await model.doGenerate({
      prompt: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello' }],
        },
      ],
      maxOutputTokens: 100,
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]).not.toHaveProperty('usage')
    expect(result.providerMetadata?.openrouter?.usage).toStrictEqual({
      promptTokens: 10,
      completionTokens: 20,
      totalTokens: 30,
      cost: 0.0015,
      costDetails: {
        upstreamInferenceCost: 19,
      },
      promptTokensDetails: {
        cachedTokens: 5,
      },
      completionTokensDetails: {
        reasoningTokens: 8,
      },
    })
  })
})
