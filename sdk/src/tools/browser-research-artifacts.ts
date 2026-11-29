import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, opendir, lstat, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PNG } from 'pngjs'

import type {
  BrowserEvidence,
  WebArtifact,
} from '@codebuff/common/types/browser-evidence'

const ROOT = tmpdir()
const PREFIX = 'ob-web-evidence-'
const RETENTION_MS = 24 * 60 * 60 * 1000
const TOTAL_BYTES = 24 * 1024 * 1024
const MAX_FILES = 120
export const MAX_BROWSER_MEDIA_BYTES = 4 * 1024 * 1024
let nextSweepAt = 0
const MAX_DECODE_PIXELS = 16_000_000

function boundedDimensions(width: number, height: number) {
  if (width <= 0 || height <= 0 || width * height > MAX_DECODE_PIXELS) {
    throw new Error('Browser image dimensions exceeded the capture limit.')
  }
  return { width, height }
}

function jpegDimensions(data: Buffer) {
  if (
    data.length < 12 ||
    data.readUInt16BE(0) !== 0xffd8 ||
    data.readUInt16BE(data.length - 2) !== 0xffd9
  )
    throw new Error('Browser did not deliver a JPEG.')
  let offset = 2
  while (offset + 3 < data.length && data[offset++] === 0xff) {
    while (data[offset] === 0xff) offset++
    const marker = data[offset++]
    if (
      marker === undefined ||
      marker === 0xda ||
      marker === 0xd9 ||
      offset + 2 > data.length
    )
      break
    const length = data.readUInt16BE(offset)
    if (length < 2 || offset + length > data.length) break
    if (
      marker >= 0xc0 &&
      marker <= 0xcf &&
      ![0xc4, 0xc8, 0xcc].includes(marker) &&
      length >= 8
    ) {
      return boundedDimensions(
        data.readUInt16BE(offset + 5),
        data.readUInt16BE(offset + 3),
      )
    }
    offset += length
  }
  throw new Error('Browser JPEG has no valid frame dimensions.')
}

function pngDimensions(data: Buffer, animated: boolean) {
  if (data.length < 33) throw new Error('Browser did not deliver PNG bytes.')
  boundedDimensions(data.readUInt32BE(16), data.readUInt32BE(20))
  const { width, height } = PNG.sync.read(data)
  if (animated) {
    let cursor = 8
    let found = false
    while (cursor + 12 <= data.length) {
      const size = data.readUInt32BE(cursor)
      if (size > data.length - cursor - 12) break
      if (
        data.toString('ascii', cursor + 4, cursor + 8) === 'acTL' &&
        size === 8
      ) {
        found = data.readUInt32BE(cursor + 8) > 0
        break
      }
      cursor += size + 12
    }
    if (!found)
      throw new Error('Browser did not deliver animated PNG evidence.')
  }
  return { width, height }
}

async function sweepOldEvidence() {
  const now = Date.now()
  if (nextSweepAt > now) return
  nextSweepAt = now + 60 * 60 * 1000
  try {
    for await (const entry of await opendir(ROOT)) {
      if (
        !entry.isDirectory() ||
        !/^ob-web-evidence-[A-Za-z0-9]{6}$/.test(entry.name)
      )
        continue
      const dir = path.join(ROOT, entry.name)
      const info = await lstat(dir).catch(() => undefined)
      if (
        info?.isDirectory() &&
        (process.getuid === undefined || info.uid === process.getuid()) &&
        now - info.mtimeMs > RETENTION_MS
      ) {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch {
    // Retention sweep is best-effort and cannot invalidate a new capture.
  }
}

export function createBrowserArtifacts(budget = { bytes: 0, files: 0 }) {
  let directory: Promise<string> | undefined
  return async (
    data: Buffer,
    mediaType: WebArtifact['mediaType'],
  ): Promise<WebArtifact> => {
    if (data.length === 0 || data.length > MAX_BROWSER_MEDIA_BYTES)
      throw new Error(
        'Browser evidence is empty or exceeds the per-capture byte limit.',
      )
    if (budget.bytes + data.length > TOTAL_BYTES || budget.files >= MAX_FILES)
      throw new Error('Run browser evidence quota reached.')
    budget.files++
    budget.bytes += data.length
    try {
      let dimensions: { width: number; height: number } | undefined
      if (mediaType === 'image/png' || mediaType === 'image/apng') {
        dimensions = pngDimensions(data, mediaType === 'image/apng')
      } else if (mediaType === 'image/jpeg') {
        dimensions = jpegDimensions(data)
      } else if (
        mediaType === 'application/pdf' &&
        (!data.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
          !data.subarray(-1024).includes('%%EOF'))
      ) {
        throw new Error('Browser did not deliver a valid PDF.')
      }
      if (!directory) {
        void sweepOldEvidence()
        directory = mkdtemp(path.join(ROOT, PREFIX))
      }
      const dir = await directory
      const extension = (
        {
          'text/plain': 'txt',
          'image/png': 'png',
          'image/apng': 'apng',
          'image/jpeg': 'jpg',
          'application/pdf': 'pdf',
        } as const
      )[mediaType]
      const filename = path.join(dir, `${randomUUID()}.${extension}`)
      await writeFile(filename, data, { flag: 'wx', mode: 0o400 })
      return {
        path: filename,
        bytes: data.length,
        mediaType,
        ...dimensions,
        sha256: createHash('sha256').update(data).digest('hex'),
        expiresAt: new Date(Date.now() + RETENTION_MS).toISOString(),
      }
    } catch (error) {
      budget.files--
      budget.bytes -= data.length
      throw error
    }
  }
}

export async function readCapturedBrowserMedia(filename: string) {
  const file = await open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const stat = await file.stat()
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size <= 0 ||
      stat.size > MAX_BROWSER_MEDIA_BYTES
    ) {
      throw new Error(
        'No valid browser media was retained within the size limit.',
      )
    }
    const data = Buffer.alloc(stat.size)
    const { bytesRead } = await file.read(data, 0, data.length, 0)
    if (bytesRead !== stat.size || (await file.stat()).size !== stat.size)
      throw new Error('Browser media changed during capture.')
    return data
  } finally {
    await file.close()
  }
}

/** Verify bytes at delivery time. Only pass receipts captured by this SDK call. */
export async function projectBrowserEvidence(
  receipts: readonly WebArtifact[],
  inline: boolean,
  signal: AbortSignal,
): Promise<BrowserEvidence[]> {
  let remaining = MAX_BROWSER_MEDIA_BYTES
  const evidence: BrowserEvidence[] = []
  for (const artifact of receipts) {
    signal.throwIfAborted()
    try {
      if (Date.parse(artifact.expiresAt) <= Date.now())
        throw new Error('Browser evidence expired.')
      if (inline && artifact.bytes > remaining)
        throw new Error('Browser evidence exceeds the inline delivery budget.')
      const data = await readCapturedBrowserMedia(artifact.path)
      signal.throwIfAborted()
      if (
        data.length !== artifact.bytes ||
        createHash('sha256').update(data).digest('hex') !== artifact.sha256
      ) {
        throw new Error('Browser evidence no longer matches its receipt.')
      }
      if (inline) {
        remaining -= data.length
        evidence.push({
          artifact,
          status: 'inline',
          data: data.toString('base64'),
        })
      } else {
        evidence.push({ artifact, status: 'local' })
      }
    } catch (error) {
      signal.throwIfAborted()
      evidence.push({
        artifact,
        status: 'unavailable',
        reason:
          error instanceof Error && error.message.startsWith('Browser evidence')
            ? error.message
            : 'Retained browser evidence is no longer accessible.',
      })
    }
  }
  return evidence
}
