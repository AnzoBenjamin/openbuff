import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { VerificationArtifactBinding } from '@codebuff/common/types/toolchain-verification'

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
  /** Read the exact host-staged bytes. No alternate lookup or silent rebuild is allowed. */
  read: () => Buffer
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
export function createVerificationArtifactStore(rootDir: string, maxBytes = 64 * 1024 * 1024) {
  const projectRoot = fs.realpathSync(rootDir)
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

  function checkedBytes(content: Buffer | string): Buffer {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
    heldBytes += bytes.length
    if (heldBytes > maxBytes) throw new Error('Verification artifact storage budget exceeded.')
    return bytes
  }

  function capture(input: {
    stepId: string
    revision: string
    outputs: readonly { outputKey: string; format: string; content: Buffer | string }[]
  }): VerificationProducerReceipt {
    const outputs = input.outputs.map((entry) => {
      const bytes = checkedBytes(entry.content)
      const digest = sha256(bytes)
      const contentPath = contained(path.join('objects', digest), true)
      if (!fs.existsSync(contentPath)) {
        fs.mkdirSync(path.dirname(contentPath), { recursive: true })
        fs.writeFileSync(contentPath, bytes, { mode: 0o600, flag: 'wx' })
        fs.chmodSync(contentPath, 0o400)
      }
      const actual = fs.readFileSync(contentPath)
      if (actual.length !== bytes.length || sha256(actual) !== digest) throw new Error('Verification artifact changed during capture.')
      return Object.freeze({ outputKey: entry.outputKey, format: entry.format, sha256: digest, byteLength: bytes.length, contentPath })
    })
    const receiptId = `PR-${sha256(JSON.stringify([input.stepId, input.revision, outputs.map(({ contentPath, ...output }) => output)]))}`
    return Object.freeze({ receiptId, stepId: input.stepId, revision: input.revision, outputs: Object.freeze(outputs) })
  }

  function materialize(input: {
    producer: VerificationProducerReceipt
    binding: VerificationArtifactBinding
    consumerStepId: string
    destinationNamespace: string
  }): ConsumedVerificationArtifact {
    if (input.binding.producerStepId !== input.producer.stepId) throw new Error('Artifact producer revision does not match the consumer dependency.')
    const artifact = input.producer.outputs.find((output) => output.outputKey === input.binding.outputKey)
    if (!artifact || artifact.format !== input.binding.format) throw new Error('Required artifact output is missing or has an incompatible format.')
    const destination = contained(path.join('consumer', relativePath(input.destinationNamespace), input.consumerStepId, input.binding.slot), true)
    if (fs.existsSync(destination)) throw new Error('Consumer materialization must start from an unused path.')
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(artifact.contentPath, destination, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(destination, 0o400)
    const digestAtRead = sha256(fs.readFileSync(destination))
    if (digestAtRead !== artifact.sha256) throw new Error('Materialized artifact does not match its producer digest.')
    let reads = 0
    const consumerInvocationId = `CI-${sha256([input.consumerStepId, input.binding.slot, input.producer.receiptId, digestAtRead].join('\n'))}`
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
        const bytes = fs.readFileSync(destination)
        if (bytes.length !== artifact.byteLength || sha256(bytes) !== artifact.sha256) {
          throw new Error('Consumer artifact changed after staging.')
        }
        reads++
        return bytes
      },
      readCount: () => reads,
    })
  }

  return { capture, materialize }
}
