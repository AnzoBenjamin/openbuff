import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import { z } from 'zod'

import {
  SERVED_CONVERSATION_MAX_BYTES,
  SERVED_CONVERSATION_MAX_MESSAGES,
  servedConversationSchema,
  type ServedConversation,
  type ServedConversationStatus,
} from '@codebuff/common/types/served-conversation'

export type ConversationBinding = {
  sessionId: string
  cwd: string
  agentId: string
}

export class ServedConversationLookupError extends Error {
  constructor(readonly code: 'served_conversation_missing' | 'served_conversation_corrupt', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ServedConversationLookupError'
  }
}

export interface ServedConversationStore {
  register(binding: ConversationBinding): void
  check(binding: ConversationBinding): void
  inspect?(binding: ConversationBinding): Omit<ServedConversationStatus, 'liveTurn'>
  begin(binding: ConversationBinding): {
    previous?: ServedConversation
    interrupted: boolean
    commit(checkpoint: ServedConversation): void
  }
}

// The envelope allowance covers even fully JSON-escaped binding strings.
const MAX_RECORD_BYTES = SERVED_CONVERSATION_MAX_BYTES + 32 * 1024
const idSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((id) => !!id.trim() && !id.includes('\0'))
const bindingSchema = z.strictObject({
  sessionId: idSchema,
  // ACP supplies its already-realpathed cwd. Do not resolve aliases here or
  // depend on the workspace still existing when reading a saved binding.
  cwd: z
    .string()
    .max(4096)
    .refine(
      (cwd) => isAbsolute(cwd) && resolve(cwd) === cwd && !cwd.includes('\0'),
    ),
  agentId: idSchema,
})
const recordSchema = z.strictObject({
  version: z.literal(1),
  binding: bindingSchema,
  generation: z.uuid().nullable(),
  phase: z.enum(['empty', 'running', 'completed']),
  checkpoint: z.unknown(),
})
type ConversationRecord = Omit<z.infer<typeof recordSchema>, 'checkpoint'> & {
  checkpoint: ServedConversation | null
}

type Snapshot<Revision> = { record: ConversationRecord; revision: Revision }
interface Records<Revision> {
  read(id: string): Snapshot<Revision> | undefined
  write(record: ConversationRecord, expected: Revision | undefined): Revision
}

function parseBinding(binding: ConversationBinding): ConversationBinding {
  const parsed = bindingSchema.safeParse(binding)
  if (!parsed.success) throw new Error('Invalid served conversation binding')
  return parsed.data
}

function parseCheckpoint(value: unknown): ServedConversation {
  // Preflight the count before the schema walks an untrusted array.
  if (
    value &&
    typeof value === 'object' &&
    'messages' in value &&
    Array.isArray(value.messages) &&
    value.messages.length > SERVED_CONVERSATION_MAX_MESSAGES
  ) {
    throw new Error('Invalid served conversation checkpoint')
  }
  const parsed = servedConversationSchema.safeParse(value)
  if (!parsed.success) throw new Error('Invalid served conversation checkpoint')
  const { data } = parsed
  // Count serialized UTF-8 bytes without first allocating a potentially much
  // larger string. The schema has bounded, flat text-only messages.
  let bytes = Buffer.byteLength(JSON.stringify({ ...data, messages: [] }))
  for (const [index, message] of data.messages.entries()) {
    bytes += Buffer.byteLength(JSON.stringify(message)) + (index === 0 ? 0 : 1)
    if (bytes > SERVED_CONVERSATION_MAX_BYTES) {
      throw new Error('Served conversation checkpoint exceeds 2 MiB')
    }
  }
  return data
}

function decodeRecord(bytes: Buffer): ConversationRecord {
  let payload: unknown
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    )
    payload = JSON.parse(text)
  } catch {
    throw new Error('Invalid served conversation record encoding')
  }
  const parsed = recordSchema.safeParse(payload)
  if (!parsed.success) throw new Error('Invalid served conversation record')
  const { generation, phase, checkpoint } = parsed.data
  if (
    (phase === 'empty' && (generation !== null || checkpoint !== null)) ||
    (phase !== 'empty' && generation === null) ||
    (phase === 'completed' && checkpoint === null)
  ) {
    throw new Error('Invalid served conversation record phase')
  }
  const record = {
    ...parsed.data,
    checkpoint: checkpoint === null ? null : parseCheckpoint(checkpoint),
  }
  // This is a store-owned format. Require what the writer emits, including
  // unique keys (JSON.parse alone otherwise silently accepts duplicates).
  if (JSON.stringify(record) !== text) {
    throw new Error('Invalid served conversation record encoding')
  }
  return record
}

function changed(): never {
  throw new Error(
    'Served conversation record changed; the generation is no longer current',
  )
}

function createStore<Revision>(
  records: Records<Revision>,
): ServedConversationStore {
  function readBound(binding: ConversationBinding) {
    const snapshot = records.read(binding.sessionId)
    if (snapshot) {
      const stored = snapshot.record.binding
      if (
        stored.sessionId !== binding.sessionId ||
        stored.cwd !== binding.cwd ||
        stored.agentId !== binding.agentId
      ) {
        throw new Error('Served conversation binding does not match')
      }
    }
    return snapshot
  }

  function requireKnown(binding: ConversationBinding) {
    const snapshot = readBound(parseBinding(binding))
    if (!snapshot) {
      throw new ServedConversationLookupError('served_conversation_missing', 'Unknown served conversation')
    }
    return snapshot
  }

  return {
    register(binding) {
      const validated = parseBinding(binding)
      if (!readBound(validated)) {
        records.write(
          {
            version: 1,
            binding: validated,
            generation: null,
            phase: 'empty',
            checkpoint: null,
          },
          undefined,
        )
      }
    },
    check(binding) {
      requireKnown(binding)
    },
    inspect(binding) {
      const { phase, checkpoint } = requireKnown(binding).record
      return { phase, hasCheckpoint: checkpoint !== null, omitted: checkpoint?.omitted ?? false }
    },
    begin(binding) {
      const current = requireKnown(binding)
      const reserved: ConversationRecord = {
        ...current.record,
        generation: randomUUID(),
        phase: 'running',
      }
      const revision = records.write(reserved, current.revision)
      return {
        previous:
          reserved.checkpoint === null
            ? undefined
            : structuredClone(reserved.checkpoint),
        interrupted: current.record.phase === 'running',
        commit(checkpoint) {
          // The captured revision identifies the exact running record, not
          // just the session or generation string. A second begin supersedes it.
          records.write(
            {
              ...reserved,
              phase: 'completed',
              checkpoint: parseCheckpoint(checkpoint),
            },
            revision,
          )
        },
      }
    },
  }
}

export function createMemoryConversationStore(): ServedConversationStore {
  const records = new Map<string, ConversationRecord>()
  return createStore<ConversationRecord>({
    read(id) {
      const record = records.get(id)
      return record && { record, revision: record }
    },
    write(record, expected) {
      const id = record.binding.sessionId
      if (records.get(id) !== expected) changed()
      records.set(id, record)
      return record
    },
  })
}

type FileRevision = { stat: BigIntStats; digest: string }
const statOptions = { bigint: true, throwIfNoEntry: false } as const
const sameInode = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino
const sameStamp = (a?: BigIntStats, b?: BigIntStats) =>
  a && b
    ? sameInode(a, b) &&
      a.size === b.size &&
      a.mode === b.mode &&
      a.uid === b.uid &&
      a.nlink === b.nlink &&
      a.mtimeNs === b.mtimeNs &&
      a.ctimeNs === b.ctimeNs
    : a === b
const sha256 = (input: Buffer | string) =>
  createHash('sha256').update(input).digest('hex')

/** The caller serializes cooperating servers with its socket authority lock. */
class DiskRecords implements Records<FileRevision> {
  readonly #directory: string
  readonly #paths: string[]
  readonly #uid: bigint
  readonly #identity: BigIntStats

  constructor(directory: string) {
    if (
      !isAbsolute(directory) ||
      resolve(directory) !== directory ||
      typeof process.geteuid !== 'function' ||
      !constants.O_NOFOLLOW ||
      !constants.O_DIRECTORY ||
      !constants.O_NONBLOCK
    ) {
      throw new Error(
        'Served conversations require an absolute POSIX directory path',
      )
    }
    this.#directory = directory
    this.#paths = [directory]
    for (let path = directory; dirname(path) !== path; ) {
      path = dirname(path)
      this.#paths.push(path)
    }
    this.#paths.reverse()
    this.#uid = BigInt(process.geteuid())
    this.#identity = this.#privateDirectory()
  }

  #privateDirectory() {
    for (const path of this.#paths) {
      const stat = lstatSync(path, statOptions)
      if (!stat?.isDirectory()) {
        throw new Error(
          'Served conversations require existing directories without symlinks',
        )
      }
      if (path === this.#directory) {
        if (stat.uid !== this.#uid || stat.mode & 0o7077n) {
          throw new Error(
            'Served conversations require an owner-private directory',
          )
        }
        return stat
      }
      // An owned private descendant under /tmp is protected by its sticky
      // ancestor, like the coordination store; never accept a writable
      // non-sticky ancestor or an unexpectedly owned directory.
      const trustedStickyRoot =
        stat.uid === 0n &&
        ['/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp'].includes(
          path,
        ) &&
        stat.mode & 0o1000n
      if (
        (stat.uid !== 0n && stat.uid !== this.#uid) ||
        (stat.mode & 0o022n && !trustedStickyRoot)
      ) {
        throw new Error(
          'Served conversations require trusted, non-shared-writable directory ancestors',
        )
      }
    }
    throw new Error('Missing served conversation directory')
  }

  #checkDirectory() {
    if (!sameInode(this.#identity, this.#privateDirectory())) changed()
  }

  #path(id: string) {
    // JSON encoding preserves the identity even for non-ASCII UTF-16 strings.
    return join(
      this.#directory,
      `conversation-${sha256(JSON.stringify(id))}.json`,
    )
  }

  #safeFile(stat: BigIntStats) {
    if (
      !stat.isFile() ||
      stat.uid !== this.#uid ||
      stat.nlink !== 1n ||
      stat.mode & 0o7177n
    ) {
      throw new Error('Served conversation record must be regular, owner-private, and unaliased')
    }
    if (stat.size > BigInt(MAX_RECORD_BYTES)) {
      throw new ServedConversationLookupError(
        'served_conversation_corrupt',
        'Served conversation record exceeds its size limit',
      )
    }
    return stat
  }

  #current(path: string) {
    const stat = lstatSync(path, statOptions)
    return stat && this.#safeFile(stat)
  }

  #snapshot(path: string) {
    this.#checkDirectory()
    const initial = this.#current(path)
    if (!initial) return undefined
    // NONBLOCK also protects against a FIFO swapped in after lstat.
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const stat = this.#safeFile(fstatSync(fd, { bigint: true }))
      if (!sameStamp(initial, stat)) changed()
      const bytes = Buffer.alloc(Number(stat.size))
      for (let offset = 0; offset < bytes.length; ) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, null)
        if (!count) changed()
        offset += count
      }
      if (
        !sameStamp(stat, fstatSync(fd, { bigint: true })) ||
        !sameStamp(stat, this.#current(path))
      )
        changed()
      this.#checkDirectory()
      return { bytes, revision: { stat, digest: sha256(bytes) } }
    } finally {
      closeSync(fd)
    }
  }

  read(id: string): Snapshot<FileRevision> | undefined {
    const snapshot = this.#snapshot(this.#path(id))
    if (!snapshot) return undefined
    try {
      return { record: decodeRecord(snapshot.bytes), revision: snapshot.revision }
    } catch (error) {
      throw new ServedConversationLookupError(
        'served_conversation_corrupt',
        error instanceof Error ? error.message : 'Invalid served conversation record',
        { cause: error },
      )
    }
  }

  write(
    record: ConversationRecord,
    expected: FileRevision | undefined,
  ): FileRevision {
    const path = this.#path(record.binding.sessionId)
    const bytes = Buffer.from(JSON.stringify(record))
    if (bytes.length > MAX_RECORD_BYTES)
      throw new Error('Served conversation record is too large')
    const temp = join(this.#directory, `.conversation-${randomUUID()}.tmp`)
    this.#checkDirectory()
    const dir = openSync(
      this.#directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    let fd: number | undefined
    let renamed = false
    try {
      if (
        !sameInode(this.#identity, fstatSync(dir, { bigint: true })) ||
        !sameStamp(expected?.stat, this.#current(path))
      )
        changed()
      fd = openSync(
        temp,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      )
      fchmodSync(fd, 0o600)
      writeFileSync(fd, bytes)
      fsyncSync(fd)
      const staged = this.#snapshot(temp)
      if (
        !staged?.bytes.equals(bytes) ||
        !sameStamp(staged.revision.stat, fstatSync(fd, { bigint: true }))
      )
        changed()
      // Re-read the raw destination just before rename: metadata alone is
      // not sufficient evidence that these are the bytes we reserved.
      const current = this.#snapshot(path)?.revision
      if (
        !sameStamp(expected?.stat, current?.stat) ||
        expected?.digest !== current?.digest ||
        !sameStamp(staged.revision.stat, this.#current(temp))
      )
        changed()
      this.#checkDirectory()
      renameSync(temp, path)
      renamed = true
      fsyncSync(dir)
      const installed = this.#safeFile(fstatSync(fd, { bigint: true }))
      if (
        installed.mtimeNs !== staged.revision.stat.mtimeNs ||
        installed.size !== staged.revision.stat.size ||
        !sameStamp(installed, this.#current(path))
      )
        changed()
      this.#checkDirectory()
      return { stat: installed, digest: staged.revision.digest }
    } finally {
      try {
        if (fd !== undefined) {
          try {
            const leftover = !renamed && lstatSync(temp, statOptions)
            if (
              leftover &&
              sameInode(leftover, fstatSync(fd, { bigint: true }))
            )
              unlinkSync(temp)
          } finally {
            closeSync(fd)
          }
        }
      } finally {
        closeSync(dir)
      }
    }
  }
}

export function openServedConversationStore(
  directory: string,
): ServedConversationStore {
  return createStore(new DiskRecords(directory))
}
