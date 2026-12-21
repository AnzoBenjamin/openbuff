import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { VerificationArtifactBinding } from '@codebuff/common/types/toolchain-verification'

export const DEFAULT_VERIFICATION_ARTIFACT_BYTES = 64 * 1024 * 1024
export type VerificationArtifactOutputBytes = Readonly<{
  outputKey: string
  format: string
  schemaId?: string
  content: Buffer | string
}>

export function verificationArtifactByteLength(content: Buffer | string): number {
  if (Buffer.isBuffer(content)) return content.length
  if (typeof content === 'string') return Buffer.byteLength(content)
  throw new Error('Artifact content must be a buffer or a string.')
}

export type ProducedVerificationArtifact = Readonly<{
  outputKey: string
  format: string
  sha256: string
  byteLength: number
  contentPath: string
}>

export type VerificationProducerReceipt = Readonly<{
  receiptId: string
  stepId: string
  revision: string
  outputs: readonly ProducedVerificationArtifact[]
}>

export type ConsumedVerificationArtifact = Readonly<{
  slot: string
  producerStepId: string
  outputKey: string
  format: string
  sha256: string
  byteLength: number
  producerReceiptId: string
  consumerInvocationId: string
  path: string
  /** Read the exact staged bytes. This accessor is not evidence of use. */
  read: () => Buffer
  /** Diagnostic only. An adapter can read and discard the bytes. */
  readCount: () => number
}>

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function relativePath(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) ||
    /[\u0000-\u001f\u007f]/.test(normalized) || normalized.split('/').some((part) => !part || part === '.' || part === '..')) {
    throw new Error('Unsafe verification artifact path.')
  }
  return normalized
}

/** A private, host-owned CAS. Receipts cannot be supplied or annotated by an adapter. */
export function createVerificationArtifactStore(rootDir: string, maxBytes = DEFAULT_VERIFICATION_ARTIFACT_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid verification artifact store bound.')
  const projectRoot = fs.realpathSync(rootDir)
  const receipts = new WeakMap<VerificationProducerReceipt, { attemptNamespace?: string }>()
  let heldBytes = 0

  function contained(relative: string, allowMissing: boolean): string {
    let current = projectRoot
    for (const part of relativePath(relative).split('/')) {
      current = path.join(current, part)
      try {
        const entry = fs.lstatSync(current)
        if (entry.isSymbolicLink()) throw new Error('Verification artifact paths cannot traverse symlinks.')
      } catch (error) {
        if (!allowMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    if (!path.relative(projectRoot, current) || path.relative(projectRoot, current).startsWith('..') || path.isAbsolute(path.relative(projectRoot, current))) {
      throw new Error('Verification artifact escapes its admitted root.')
    }
    return current
  }

  function readChecked(file: string, expected: { sha256: string; byteLength: number }): Buffer {
    const observed = contained(path.relative(projectRoot, file), false)
    const fd = fs.openSync(observed, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0))
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size !== expected.byteLength) throw new Error('Artifact size or digest does not match the producer receipt.')
      const bytes = Buffer.alloc(expected.byteLength)
      let offset = 0
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null)
        if (count === 0) break
        offset += count
      }
      if (offset !== bytes.length || fs.fstatSync(fd).size !== bytes.length || sha256(bytes) !== expected.sha256) {
        throw new Error('Artifact size or digest does not match the producer receipt.')
      }
      return bytes
    } finally {
      fs.closeSync(fd)
    }
  }

  function capture(input: {
    stepId: string
    revision: string
    outputs: readonly VerificationArtifactOutputBytes[]
    attemptNamespace?: string
  }): VerificationProducerReceipt {
    const totalBytes = input.outputs.reduce((total, entry) => total + verificationArtifactByteLength(entry.content), 0)
    if (totalBytes > maxBytes - heldBytes) throw new Error('Verification artifact storage budget exceeded.')
    const outputs = input.outputs.map((entry) => {
      const bytes = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content)
      const digest = sha256(bytes)
      const contentPath = contained(path.join('objects', digest), true)
      if (!fs.existsSync(contentPath)) {
        fs.mkdirSync(path.dirname(contentPath), { recursive: true, mode: 0o700 })
        fs.writeFileSync(contentPath, bytes, { mode: 0o400, flag: 'wx' })
      }
      readChecked(contentPath, { sha256: digest, byteLength: bytes.length })
      return Object.freeze({ outputKey: entry.outputKey, format: entry.format, sha256: digest, byteLength: bytes.length, contentPath })
    })
    heldBytes += totalBytes
    const receiptId = `PR-${sha256(JSON.stringify([input.attemptNamespace, input.stepId, input.revision, outputs.map(({ contentPath, ...output }) => output)]))}`
    const receipt = Object.freeze({ receiptId, stepId: input.stepId, revision: input.revision, outputs: Object.freeze(outputs) })
    receipts.set(receipt, { attemptNamespace: input.attemptNamespace })
    return receipt
  }

  function materialize(input: {
    producer: VerificationProducerReceipt
    binding: VerificationArtifactBinding
    consumerStepId: string
    destinationNamespace: string
  }): ConsumedVerificationArtifact {
    const admitted = receipts.get(input.producer)
    if (!admitted || (admitted.attemptNamespace !== undefined && admitted.attemptNamespace !== input.destinationNamespace)) {
      throw new Error('Artifact producer receipt is not owned by this store and attempt.')
    }
    if (input.binding.producerStepId !== input.producer.stepId) throw new Error('Artifact producer does not match the consumer dependency.')
    const artifact = input.producer.outputs.find((output) => output.outputKey === input.binding.outputKey)
    if (!artifact || artifact.format !== input.binding.format) throw new Error('Required artifact output is missing or has an incompatible format.')
    const destination = contained(path.join('consumer', relativePath(input.destinationNamespace), relativePath(input.consumerStepId), relativePath(input.binding.slot)), true)
    const bytes = readChecked(artifact.contentPath, artifact)
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    fs.writeFileSync(destination, bytes, { mode: 0o400, flag: 'wx' })
    let reads = 0
    const consumerInvocationId = `CI-${sha256(JSON.stringify([input.destinationNamespace, input.consumerStepId]))}`
    return Object.freeze({
      slot: input.binding.slot,
      producerStepId: input.producer.stepId,
      outputKey: artifact.outputKey,
      format: artifact.format,
      sha256: artifact.sha256,
      byteLength: artifact.byteLength,
      producerReceiptId: input.producer.receiptId,
      consumerInvocationId,
      path: destination,
      read: () => {
        const bytes = readChecked(destination, artifact)
        reads++
        return bytes
      },
      readCount: () => reads,
    })
  }

  return { capture, materialize }
}
