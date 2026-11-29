import path from 'node:path'

import {
  extractImagePaths,
  processImageFile,
  resolveFilePath,
} from './image-handler'
import { logger } from './logger'
import { captureImageReadiness } from './pending-attachments'

import type { PendingImageAttachment } from '../types/store'
import type { MessageContent } from '@openbuff/sdk'

// Converts pending images + inline references into SDK-ready message content.
export type ProcessedImagePart = {
  type: 'image'
  image: string
  mediaType: string
  filename?: string
  size?: number
  width?: number
  height?: number
  path: string
}

export const processImagesForMessage = async (params: {
  content: string
  pendingImages: PendingImageAttachment[]
  projectRoot: string
  processor?: typeof processImageFile
  log?: typeof logger
}): Promise<{
  attachments: { path: string; filename: string; size?: number }[]
  messageContent: MessageContent[] | undefined
}> => {
  const {
    content,
    pendingImages,
    projectRoot,
    processor = processImageFile,
    log = logger,
  } = params

  const validImageParts: Array<
    ProcessedImagePart & { filename: string; isCurrent?: () => boolean }
  > = []
  const pendingPaths = new Set(pendingImages.map((img) => img.path))
  const pendingSourcePaths = new Set<string>()

  for (const img of pendingImages) {
    const source = img.sourcePath ?? img.path
    const root = img.sourceRoot ?? projectRoot
    // Even failed/processing rows own their path. An inline spelling of the
    // same file must not silently bypass the retry.
    pendingSourcePaths.add(path.normalize(resolveFilePath(source, root)))
    const isCurrent = captureImageReadiness(img)
    if (!isCurrent()) continue

    if (img.processedImage) {
      validImageParts.push({
        type: 'image',
        image: img.processedImage.base64,
        mediaType: img.processedImage.mediaType,
        filename: img.filename,
        size: img.size,
        path: img.path,
        isCurrent,
      })
    } else {
      // Legacy ready rows may not have cached data. Read only their source.
      log.warn(
        { imagePath: img.path },
        'Pending image marked ready but missing processedImage data, re-processing from disk',
      )
      const result = await processor(source, root)
      if (result.success && result.imagePart) {
        validImageParts.push({
          ...result.imagePart,
          filename: img.filename,
          path: img.path,
          isCurrent,
        })
      } else {
        log.warn(
          { imagePath: img.path, error: result.error },
          'Failed to process pending image from disk',
        )
      }
    }
  }

  for (const imagePath of extractImagePaths(content)) {
    const source = path.normalize(resolveFilePath(imagePath, projectRoot))
    if (pendingPaths.has(imagePath) || pendingSourcePaths.has(source)) continue

    const result = await processor(imagePath, projectRoot)
    if (result.success && result.imagePart) {
      validImageParts.push({
        ...result.imagePart,
        filename: result.imagePart.filename ?? path.basename(source),
        path: imagePath,
      })
    } else {
      log.warn(
        { imagePath, error: result.error },
        'Failed to process inline image path for SDK',
      )
    }
  }

  // An image retry may have started while another path was being read. Both
  // transcript labels and SDK media are projections of the same eligible list.
  const images = validImageParts.filter(
    ({ isCurrent }) => isCurrent?.() !== false,
  )
  return {
    attachments: images.map(({ path, filename, size }) => ({
      path,
      filename,
      size,
    })),
    messageContent: images.length
      ? images.map(({ image, mediaType }) => ({
          type: 'image',
          image,
          mediaType,
        }))
      : undefined,
  }
}
