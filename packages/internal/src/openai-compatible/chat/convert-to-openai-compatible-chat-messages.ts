import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { convertToBase64 } from '@ai-sdk/provider-utils'

import type {
  OpenAICompatibleChatPrompt,
  OpenAICompatibleContentPartText,
} from './openai-compatible-api-types'
import type {
  LanguageModelV2Prompt,
  SharedV2ProviderMetadata,
} from '@ai-sdk/provider'

function getOpenAIMetadata(message: {
  providerOptions?: SharedV2ProviderMetadata
}) {
  return message?.providerOptions?.openaiCompatible ?? {}
}

function moveMessageCacheMarkerToText<T extends { type: string; cache_control?: unknown }>(
  parts: T[],
  metadata: ReturnType<typeof getOpenAIMetadata>,
) {
  const { cache_control: marker, ...rest } = metadata
  const lastText = parts.findLast((part) => part.type === 'text')
  if (marker !== undefined && lastText && lastText.cache_control === undefined) {
    lastText.cache_control = marker
  }
  return rest
}

export function convertToOpenAICompatibleChatMessages(
  prompt: LanguageModelV2Prompt,
  options: {
    stringifyTextContent?: boolean
    reasoningReplay?: boolean
    anthropicContentBlocks?: boolean
  } = {},
): OpenAICompatibleChatPrompt {
  const anthropicContentBlocks = options.anthropicContentBlocks === true
  const messages: OpenAICompatibleChatPrompt = []
  for (const { role, content, ...message } of prompt) {
    const metadata = getOpenAIMetadata({ ...message })
    switch (role) {
      case 'system': {
        if (
          (typeof content === 'string' && content.trim().length === 0) ||
          (Array.isArray(content) &&
            content.every(
              (part) => part.type === 'text' && part.text.trim().length === 0,
            ))
        ) {
          break
        }
        // OpenRouter → Anthropic cache breakpoints belong on content parts.
        // Keep the block shape stable even when an opted-in route has no marker.
        const { cache_control: cacheControl, ...messageMetadata } = metadata
        if (
          typeof content === 'string' &&
          (anthropicContentBlocks || cacheControl !== undefined)
        ) {
          messages.push({
            role: 'system',
            content: [
              {
                type: 'text',
                text: content,
                ...(cacheControl === undefined
                  ? {}
                  : { cache_control: cacheControl }),
              },
            ],
            ...messageMetadata,
          })
          break
        }
        messages.push({ role: 'system', content, ...metadata })
        break
      }

      case 'user': {
        const convertedContent = content.map((part) => {
          const partMetadata = getOpenAIMetadata(part)
          switch (part.type) {
            case 'text': {
              return { type: 'text' as const, text: part.text, ...partMetadata }
            }
            case 'file': {
              if (part.mediaType.startsWith('image/')) {
                const mediaType =
                  part.mediaType === 'image/*' ? 'image/jpeg' : part.mediaType

                return {
                  type: 'image_url' as const,
                  image_url: {
                    url:
                      part.data instanceof URL
                        ? part.data.toString()
                        : `data:${mediaType};base64,${convertToBase64(part.data)}`,
                  },
                  ...partMetadata,
                }
              } else {
                throw new UnsupportedFunctionalityError({
                  functionality: `file part media type ${part.mediaType}`,
                })
              }
            }
          }
        })
        const textOnlyContent =
          !anthropicContentBlocks &&
          options.stringifyTextContent === true &&
          convertedContent.every(
            (part) =>
              part.type === 'text' &&
              Object.keys(part).every(
                (key) => key === 'type' || key === 'text',
              ),
          )

        messages.push({
          role: 'user',
          content: textOnlyContent
            ? convertedContent
                .map((part) => (part.type === 'text' ? part.text : ''))
                .join('\n')
            : convertedContent,
          ...(anthropicContentBlocks ? moveMessageCacheMarkerToText(convertedContent, metadata) : metadata),
        })

        break
      }

      case 'assistant': {
        let text = ''
        const textBlocks: OpenAICompatibleContentPartText[] | undefined =
          anthropicContentBlocks ? [] : undefined
        let reasoningContent = ''
        const toolCalls: Array<{
          id: string
          type: 'function'
          function: { name: string; arguments: string }
        }> = []

        for (const part of content) {
          const partMetadata = getOpenAIMetadata(part)
          switch (part.type) {
            case 'text': {
              if (textBlocks === undefined) {
                text += part.text
              } else if (part.text.length > 0) {
                textBlocks.push({
                  ...partMetadata,
                  type: 'text',
                  text: part.text,
                })
              }
              break
            }
            case 'reasoning': {
              reasoningContent += part.text
              break
            }
            case 'tool-call': {
              const { cache_control: _cache, ...compatibleCallMetadata } = partMetadata
              toolCalls.push({
                id: part.toolCallId,
                type: 'function',
                function: {
                  name: part.toolName,
                  arguments: JSON.stringify(part.input),
                },
                ...(anthropicContentBlocks ? compatibleCallMetadata : partMetadata),
              })
              break
            }
          }
        }

        // A tool-only turn has no text blocks; don't send an empty array/block.
        const assistantContent = textBlocks?.length
          ? textBlocks
          : anthropicContentBlocks && toolCalls.length > 0
            ? null
            : text
        messages.push({
          role: 'assistant',
          content: assistantContent,
          reasoning_content:
            reasoningContent.length > 0
              ? reasoningContent
              : toolCalls.length > 0 || options.reasoningReplay
                ? ''
                : undefined,
          tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
          ...(textBlocks ? moveMessageCacheMarkerToText(textBlocks, metadata) : metadata),
        })

        break
      }

      case 'tool': {
        for (const toolResponse of content) {
          const output = toolResponse.output

          let contentValue: string
          switch (output.type) {
            case 'text':
            case 'error-text':
              contentValue = output.value
              break
            case 'content':
            case 'json':
            case 'error-json':
              contentValue = JSON.stringify(output.value)
              break
          }

          let toolResponseMetadata = getOpenAIMetadata(toolResponse)
          if (anthropicContentBlocks && 'cache_control' in toolResponseMetadata) {
            // Do not emit a cache breakpoint on the tool-role envelope.
            const { cache_control: _cacheControl, ...otherMetadata } =
              toolResponseMetadata
            toolResponseMetadata = otherMetadata
          }
          messages.push({
            role: 'tool',
            tool_call_id: toolResponse.toolCallId,
            content: contentValue,
            ...toolResponseMetadata,
          })
        }
        break
      }

      default: {
        const _exhaustiveCheck: never = role
        throw new Error(`Unsupported role: ${_exhaustiveCheck}`)
      }
    }
  }

  return messages
}
