import { IMAGE_EXTENSION_TO_MIME, MAX_IMAGE_BASE64_SIZE, MAX_TOTAL_IMAGE_SIZE } from '@codebuff/common/constants/images'
import { redactSecretValues } from '@codebuff/common/util/redact-secrets'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import path from 'node:path'
import z from 'zod/v4'

import { verifiedWorkspaceReviewProvenance, workspaceReviewNoteIdPattern } from './source-selection'

import type { PendingAttachment } from '../types/store'

// Never redact a capture in place. Changing its bytes invalidates the review link.
const SECRET_CREDENTIAL_PATTERN =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----|"(?:api[_-]?key|password|passwd|secret|token|authorization|credential)"\s*:\s*"[^"\r\n]+"|'(?:api[_-]?key|password|passwd|secret|token|authorization|credential)'\s*:\s*'[^'\r\n]+'|\b(?:authorization)\s*:\s*(?:basic|digest|token|apikey)\s+\S+/i

export function canPersistWorkspaceText(text: string): boolean {
  return !SECRET_CREDENTIAL_PATTERN.test(text) &&
    redactSecretValues(text) === text
}

const string = (max: number) => z.string().max(max).refine(canPersistWorkspaceText)
const id = string(256).min(1).regex(/^[^\x00-\x1f\x7f]+$/)
const location = string(4096).min(1).refine(value => !value.includes('\0'))
const count = z.number().int().nonnegative()
const source = {
  sourcePath: location.optional(), sourceRoot: location.optional(),
  path: location, filename: location, status: z.enum(['ready', 'error']), note: string(8192).optional(),
}
const types = new Set(Object.values(IMAGE_EXTENSION_TO_MIME))
const attachmentSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('text'), id, content: string(1024 * 1024), preview: string(8192), charCount: count,
    reviewProvenance: z.strictObject({
      noteId: z.string().regex(workspaceReviewNoteIdPattern), revision: string(1024).min(1),
      root: location, contentDigest: z.string().regex(/^[a-f0-9]{64}$/),
    }).optional(),
  }),
  z.strictObject({
    kind: z.literal('file'), id, ...source, isDirectory: z.boolean(), content: string(1024 * 1024),
    provenance: z.enum(['attachment', '@file selection']).optional(),
    completeness: z.enum(['full', 'truncated', 'metadata-only', 'shallow-directory']).optional(),
    bytesRead: count.optional(), totalBytes: count.optional(),
    entriesIncluded: count.optional(), totalEntries: count.optional(),
  }),
  z.strictObject({
    kind: z.literal('image'), id: id.optional(), ...source, size: count.optional(),
    width: count.optional(), height: count.optional(),
    processedImage: z.strictObject({
      base64: z.string().min(1).max(MAX_IMAGE_BASE64_SIZE).refine(value =>
        Buffer.from(value, 'base64').toString('base64') === value),
      mediaType: z.string().refine(value => types.has(value)),
    }).optional(),
  }),
])

/** Decode only settled snapshots. No source reads, retries or partial recovery. */
export function parseWorkspaceAttachments(value: unknown, root: string): PendingAttachment[] {
  const invalid = () => new Error('Invalid or unsafe workspace attachment capture')
  if (!Array.isArray(value) || value.length > 64 || !path.isAbsolute(root)) throw invalid()
  const workspace = path.resolve(root)
  const ids = new Set<string>()
  let imageBytes = 0
  const attachments: PendingAttachment[] = []
  for (const item of value) {
    const parsed = attachmentSchema.safeParse(item)
    if (!parsed.success) throw invalid()
    const attachment = parsed.data
    const key = attachment.kind === 'image' ? attachment.id ?? attachment.path : attachment.id
    if (ids.has(key)) throw invalid()
    ids.add(key)
    if (attachment.kind === 'text') {
      if (attachment.charCount !== attachment.content.length) throw invalid()
      if (attachment.reviewProvenance) {
        if (!verifiedWorkspaceReviewProvenance(attachment, workspace)) throw invalid()
        Object.freeze(attachment.reviewProvenance)
        Object.freeze(attachment)
      }
    } else {
      if (attachment.sourceRoot !== undefined && (!path.isAbsolute(attachment.sourceRoot) ||
        path.resolve(attachment.sourceRoot) !== workspace)) throw invalid()
      if (isMandatorySensitiveReadPath(attachment.path) ||
        (attachment.sourcePath && isMandatorySensitiveReadPath(attachment.sourcePath))) throw invalid()
      if (attachment.kind === 'image') {
        // A legacy ready row without cached bytes would silently reload from disk.
        if (attachment.status === 'ready' && !attachment.processedImage) throw invalid()
        imageBytes += attachment.processedImage?.base64.length ?? 0
        if (imageBytes > MAX_TOTAL_IMAGE_SIZE) throw invalid()
      }
    }
    attachments.push(attachment)
  }
  return attachments
}
