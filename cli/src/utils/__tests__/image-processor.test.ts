import { describe, expect, test, mock } from 'bun:test'

import {
  prepareUserMessage,
  PromptPreparationBlocked,
} from '../../hooks/helpers/send-message'
import { getProjectRoot, setProjectRoot } from '../../project-files'
import { processImagesForMessage } from '../image-processor'
import {
  loadFileAttachmentContent,
  retryPendingAttachment,
} from '../pending-attachments'

import type { ChatMessage } from '../../types/chat'
import type { PendingImageAttachment } from '../../types/store'

// Type for the processor function used in tests
type ProcessorResult =
  | {
      success: true
      imagePart: { type: 'image'; image: string; mediaType: string }
    }
  | { success: false; error: string }
type MockProcessor = (
  path: string,
  projectRoot: string,
) => Promise<ProcessorResult>

// Minimal logger type for tests - only need warn for these tests
interface TestLogger {
  warn: (...args: unknown[]) => void
  error: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
  info: (...args: unknown[]) => void
  fatal: (...args: unknown[]) => void
}

const createPendingImage = (
  path: string,
  processedImage?: { base64: string; mediaType: string },
): PendingImageAttachment => ({
  kind: 'image',
  path,
  filename: path.split('/').pop() ?? 'image.png',
  status: 'ready',
  ...(processedImage && { processedImage }),
})

describe('processImagesForMessage', () => {
  test('uses pre-processed image data from pendingImages without re-reading from disk', async () => {
    const pendingImages = [
      createPendingImage('/tmp/pic.png', {
        base64: 'pre-processed-base64-data',
        mediaType: 'image/png',
      }),
    ]
    const processor = mock(async () => ({
      success: true,
      imagePart: {
        type: 'image' as const,
        image: 'disk-base64-data',
        mediaType: 'image/png',
      },
    }))

    const result = await processImagesForMessage({
      content: 'Here is an image @/tmp/pic.png',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
    })

    // Should NOT call processor since we have pre-processed data
    expect(processor).not.toHaveBeenCalled()
    expect(result.attachments).toHaveLength(1)
    expect(result.messageContent?.[0]).toMatchObject({
      type: 'image',
      image: 'pre-processed-base64-data',
      mediaType: 'image/png',
    })
  })

  test('processes inline image paths that are not in pendingImages', async () => {
    const pendingImages = [
      createPendingImage('/tmp/pic.png', {
        base64: 'pre-processed-base64-data',
        mediaType: 'image/png',
      }),
    ]
    const processor = mock(async () => ({
      success: true,
      imagePart: {
        type: 'image' as const,
        image: 'inline-base64-data',
        mediaType: 'image/jpeg',
        filename: 'other.jpg',
        size: 12,
      },
    }))

    const result = await processImagesForMessage({
      content: 'Here is another image @/tmp/other.jpg',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
    })

    // Should call processor only for the inline path
    expect(processor).toHaveBeenCalledTimes(1)
    expect(processor).toHaveBeenCalledWith('/tmp/other.jpg', '/repo')
    expect(result.attachments).toEqual([
      { path: '/tmp/pic.png', filename: 'pic.png' },
      { path: '/tmp/other.jpg', filename: 'other.jpg', size: 12 },
    ])
    expect(result.messageContent).toHaveLength(2)
    expect(result.messageContent?.[0]).toMatchObject({
      type: 'image',
      image: 'pre-processed-base64-data',
    })
    expect(result.messageContent?.[1]).toMatchObject({
      type: 'image',
      image: 'inline-base64-data',
    })
  })

  test('backwards compatibility: processes from disk when processedImage is missing', async () => {
    // This tests the edge case where processedImage is missing but status is 'ready'
    const pendingImages = [createPendingImage('/tmp/pic.png')] // No processedImage
    const warn = mock(() => {})
    const processor = mock(async () => ({
      success: true,
      imagePart: {
        type: 'image' as const,
        image: 'disk-base64-data',
        mediaType: 'image/png',
      },
    }))

    const result = await processImagesForMessage({
      content: '',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
      log: {
        warn,
        error: () => {},
        debug: () => {},
        info: () => {},
        fatal: () => {},
      } as TestLogger,
    })

    // Should warn about missing processedImage and fall back to disk
    expect(warn).toHaveBeenCalled()
    expect(processor).toHaveBeenCalledTimes(1)
    expect(result.messageContent?.[0]).toMatchObject({
      type: 'image',
      image: 'disk-base64-data',
    })
  })

  test('omits retained retry bytes and does not reopen their inline aliases', async () => {
    const staleCapture = { base64: 'stale-data', mediaType: 'image/png' }
    const pendingImages: PendingImageAttachment[] = [
      {
        ...createPendingImage('/repo/processing.png', staleCapture),
        status: 'processing',
      },
      {
        ...createPendingImage('/repo/error.png', staleCapture),
        status: 'error',
        note: 'Retry failed · previous capture retained',
      },
      createPendingImage('/tmp/ready.png', {
        base64: 'ready-data',
        mediaType: 'image/png',
      }),
    ]
    const processor = mock(async () => ({
      success: true,
      imagePart: {
        type: 'image' as const,
        image: 'should-not-be-used',
        mediaType: 'image/png',
      },
    }))

    const result = await processImagesForMessage({
      content: 'Compare @/repo/processing.png with @./error.png',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
    })

    expect(processor).not.toHaveBeenCalled()
    expect(result.attachments).toEqual([
      { path: '/tmp/ready.png', filename: 'ready.png' },
    ])
    expect(result.messageContent).toHaveLength(1)
    expect(result.messageContent?.[0]).toMatchObject({
      type: 'image',
      image: 'ready-data',
    })
  })

  test('omits unavailable legacy ready rows and failed inline paths from both outputs', async () => {
    const warn = mock(() => {})
    const pendingImages = [createPendingImage('/tmp/legacy.png')]
    const processor = mock(async () => ({
      success: false,
      error: 'boom',
    }))

    const result = await processImagesForMessage({
      content: 'Here is an image @/tmp/fail.png',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
      log: {
        warn,
        error: () => {},
        debug: () => {},
        info: () => {},
        fatal: () => {},
      } as TestLogger,
    })

    expect(processor).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalled()
    expect(result.attachments).toEqual([])
    expect(result.messageContent).toBeUndefined()
  })

  test('matches retained paths even with a literal out-of-range Unicode escape', async () => {
    const path = String.raw`/tmp/\u{110000}.png`
    const image = createPendingImage(path, {
      base64: 'ready-literal-path',
      mediaType: 'image/png',
    })
    const processor = mock(async () => ({ success: false }))
    const result = await processImagesForMessage({
      content: `Inspect @${path}`,
      pendingImages: [image],
      projectRoot: '/repo',
      processor,
    })
    expect(processor).not.toHaveBeenCalled()
    expect(result.attachments.map((attachment) => attachment.path)).toEqual([
      path,
    ])
    expect(result.messageContent).toHaveLength(1)
  })

  test('deduplicates: does not process inline path that matches pending image path', async () => {
    const pendingImages = [
      createPendingImage('/tmp/pic.png', {
        base64: 'pre-processed-data',
        mediaType: 'image/png',
      }),
    ]
    const processor = mock(async () => ({
      success: true,
      imagePart: {
        type: 'image' as const,
        image: 'disk-data',
        mediaType: 'image/png',
      },
    }))

    const result = await processImagesForMessage({
      content: 'Here is the same image @/tmp/pic.png and again /tmp/pic.png',
      pendingImages,
      projectRoot: '/repo',
      processor: processor as MockProcessor,
    })

    // Should not call processor since the path is already in pendingImages
    expect(processor).not.toHaveBeenCalled()
    // Should only have one image in messageContent (no duplicates)
    expect(result.messageContent).toHaveLength(1)
    expect(result.messageContent?.[0]).toMatchObject({
      type: 'image',
      image: 'pre-processed-data',
    })
  })
})

describe('prepareUserMessage image retry barrier', () => {
  test.each(['processing', 'failed', 'cancelled'] as const)(
    'does not commit an older staged image when the same capture is retried (%s)',
    async (outcome) => {
      let previousRoot: string | undefined
      try {
        previousRoot = getProjectRoot()
      } catch {}
      setProjectRoot(process.cwd())
      const image = createPendingImage('photo.png', {
        base64: Buffer.from([0x89, 0x50, 0xff]).toString('base64'),
        mediaType: 'image/png',
      })
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<ProcessorResult>()
      const controller = new AbortController()
      let messages: ChatMessage[] = []
      const setMessages = mock<
        Parameters<typeof prepareUserMessage>[0]['deps']['setMessages']
      >((update) => {
        messages = typeof update === 'function' ? update(messages) : update
      })
      const prepare = () =>
        prepareUserMessage({
          content: 'Review this image',
          agentMode: 'DEFAULT',
          attachments: [image], // Scheduled/queued capture, not a live composer row.
          consumeComposerAttachments: false,
          deps: {
            setMessages,
            lastMessageMode: 'DEFAULT',
            setLastMessageMode: () => {},
            scrollToLatest: () => {},
            setHasReceivedPlanResponse: () => {},
          },
        })

      const staged = prepare().catch((error: unknown) => error)
      const retry = retryPendingAttachment(
        image,
        process.cwd(),
        controller.signal,
        {
          image: () => {
            entered.resolve()
            return finish.promise
          },
          file: loadFileAttachmentContent,
        },
      ).catch((error: unknown) => error)
      try {
        await entered.promise
        if (outcome === 'failed') {
          finish.resolve({ success: false, error: 'missing new capture' })
          expect(await retry).toMatchObject({ status: 'error' })
        } else if (outcome === 'cancelled') {
          controller.abort()
        }
        expect(await staged).toBeInstanceOf(PromptPreparationBlocked)
        expect(setMessages).not.toHaveBeenCalled()

        if (outcome !== 'cancelled') {
          // An admission holding the original row even before it began
          // preparation cannot bypass the retry either.
          await expect(prepare()).rejects.toBeInstanceOf(
            PromptPreparationBlocked,
          )
          expect(setMessages).not.toHaveBeenCalled()
        } else {
          // Explicit cancellation restores the previous ready capture, but
          // only a new admission may send it.
          const result = await prepare()
          expect(result.messageContent).toEqual([
            {
              type: 'image',
              image: image.processedImage!.base64,
              mediaType: 'image/png',
            },
          ])
          expect(messages.at(-1)?.attachments).toEqual([
            { path: 'photo.png', filename: 'photo.png' },
          ])
        }
      } finally {
        finish.resolve({ success: false, error: 'test cleanup' })
        await Promise.all([staged, retry])
        if (previousRoot) setProjectRoot(previousRoot)
      }
    },
  )
})
