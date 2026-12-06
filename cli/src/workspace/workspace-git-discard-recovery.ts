import { randomUUID } from 'node:crypto'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'

import { createEditorPrivateStorage } from '../editor/editor-private-storage'
import { discardPath, DISCARD_TEXT_LIMIT, exactDiscardText, rawHash } from './workspace-git-discard-capture'
import { readGitIndexFile } from './workspace-git-index-io'
import { checkAbort } from './workspace-git-observe'

import type { EditorPrivateDirectory } from '../editor/editor-private-storage'
import type { WorkspaceMutationBasis, WorkspacePhysicalIdentity } from './workspace-files'

const SLOTS = 64
const MAX_RECORD_BYTES = 2 * (Math.ceil(DISCARD_TEXT_LIMIT / 3) * 4) + 16 * 1024
const ID = /^(0|[1-9][0-9]?)-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const SHA256 = /^[0-9a-f]{64}$/
const stamp = /^sha256:[0-9a-f]{64}$/
const generation = /^\d+:\d+:\d+:\d+:-?\d+:-?\d+:1$/
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const slotOf = (id: string) => Number(ID.exec(id)?.[1])
const preimageName = (slot: number) => `discard-${slot}.preimage.json`
const postimageName = (id: string) => `discard-${id}.postimage.json`

export interface DiscardPreimage {
  path: string
  gitVersion: string
  before: string
  after: string
  permissions: number
}

export interface DiscardPostimage {
  receiptId: string
  generation: string
  identity: WorkspaceMutationBasis
}

const encoded = (text: string) => Buffer.from(text).toString('base64')
function checkedText(value: unknown) {
  if (typeof value !== 'string' || value.length > Math.ceil(DISCARD_TEXT_LIMIT / 3) * 4)
    throw new Error('Invalid discard recovery text.')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.toString('base64') !== value) throw new Error('Invalid discard recovery encoding.')
  return exactDiscardText(bytes)
}

function checkedIdentity(value: unknown): value is WorkspacePhysicalIdentity {
  const fields = value as Partial<WorkspacePhysicalIdentity> | undefined
  return !!fields && typeof fields.dev === 'string' && /^\d{1,20}$/.test(fields.dev) &&
    typeof fields.ino === 'string' && /^[1-9]\d{0,19}$/.test(fields.ino) &&
    (fields.birthtimeNs === undefined || (typeof fields.birthtimeNs === 'string' && /^[1-9]\d{0,29}$/.test(fields.birthtimeNs)))
}

export function receiptMatches(receipt: WorkspaceMutationBasis, observed: WorkspaceMutationBasis) {
  let checked = false
  for (const authority of ['native', 'cooperative'] as const) {
    const expected = receipt[authority]
    if (!expected) continue
    const current = observed[authority]
    if (!checkedIdentity(expected) || !current || expected.dev !== current.dev || expected.ino !== current.ino ||
      (expected.birthtimeNs !== undefined && expected.birthtimeNs !== current.birthtimeNs)) return false
    checked = true
  }
  return checked
}

/** Separate namespace from editor drafts. No discard path can overwrite an editor's recovery record. */
export function createDiscardRecovery(root: string, stateDir: string) {
  const storage = createEditorPrivateStorage(root, stateDir)
  const withDirectory = async <T>(checkout: string, create: boolean, signal: AbortSignal | undefined,
    action: (directory: EditorPrivateDirectory) => Promise<T>) => {
    const namespace = rawHash(`git-discard-v1\0${checkout}`)
    const directory = await storage.openRecoveryDirectory(namespace, create, signal)
    try { return await action(directory) } finally { await directory.close() }
  }
  const write = async (dir: EditorPrivateDirectory, name: string, record: object) => {
    const location = join(dir.location, name)
    const data = JSON.stringify({ schema: 1, namespace: dir.rootIdentity, ...record })
    if (Buffer.byteLength(data) > MAX_RECORD_BYTES) throw new Error('Discard recovery record exceeds the size limit.')
    await dir.verify()
    const file = await storage.createPrivateFile(location)
    try {
      await storage.verifyPrivateFile(location)
      await file.writeFile(data)
      await file.sync()
      await dir.sync()
    } finally { await file.close() }
  }
  const read = async (dir: EditorPrivateDirectory, name: string) => {
    const location = join(dir.location, name)
    await dir.verify()
    try { await storage.verifyPrivateFile(location) } catch (error) { if (missing(error)) return undefined; throw error }
    const file = await readGitIndexFile(location, MAX_RECORD_BYTES)
    if (!file) return undefined
    const record = JSON.parse(exactJson(file.bytes))
    if (!record || record.schema !== 1 || record.namespace !== dir.rootIdentity)
      throw new Error('Discard recovery record is malformed or belongs to another checkout.')
    await dir.verify()
    await storage.verifyPrivateFile(location)
    return record
  }
  const exactJson = (bytes: Buffer) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const preimage = async (dir: EditorPrivateDirectory, slot: number) => {
    const record = await read(dir, preimageName(slot))
    if (!record) return undefined
    if (typeof record.id !== 'string' || slotOf(record.id) !== slot || typeof record.path !== 'string' ||
      !stamp.test(record.gitVersion) || !Number.isSafeInteger(record.permissions) || record.permissions < 0 ||
      record.permissions > 0o777 || typeof record.checksum !== 'string' || !SHA256.test(record.checksum))
      throw new Error('Invalid discard preimage record.')
    discardPath(root, record.path)
    const before = checkedText(record.before), after = checkedText(record.after)
    const basis = { path: record.path, gitVersion: record.gitVersion, before, after, permissions: record.permissions } as DiscardPreimage
    if (rawHash(JSON.stringify(basis)) !== record.checksum) throw new Error('Discard preimage failed its checksum.')
    return { id: record.id as string, checksum: record.checksum as string, ...basis }
  }
  const postimage = async (dir: EditorPrivateDirectory, id: string, checksum: string): Promise<DiscardPostimage | undefined> => {
    const record = await read(dir, postimageName(id))
    if (!record) return undefined
    if (record.id !== id || record.preimageChecksum !== checksum || typeof record.receiptId !== 'string' ||
      !record.receiptId || record.receiptId.length > 256 || typeof record.generation !== 'string' ||
      !generation.test(record.generation) || !receiptMatches(record.identity ?? {}, record.identity ?? {}))
      throw new Error('Discard postimage receipt is invalid.')
    return { receiptId: record.receiptId, generation: record.generation, identity: record.identity }
  }
  return {
    async retain(checkout: string, signal: AbortSignal, basis: DiscardPreimage) {
      return withDirectory(checkout, true, signal, async dir => {
        const checksum = rawHash(JSON.stringify(basis))
        for (let slot = 0; slot < SLOTS; slot++) {
          checkAbort(signal)
          const id = `${slot}-${randomUUID()}`
          try {
            await write(dir, preimageName(slot), { id, ...basis, before: encoded(basis.before), after: encoded(basis.after), checksum })
            return { id, checksum }
          } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
        }
        throw new Error('Private Git discard recovery is full; no worktree bytes were changed.')
      })
    },
    async confirm(checkout: string, id: string, checksum: string, result: DiscardPostimage) {
      await withDirectory(checkout, false, undefined, async dir => {
        const record = await preimage(dir, slotOf(id))
        if (record?.id !== id || record.checksum !== checksum) throw new Error('Discard recovery preimage changed.')
        await write(dir, postimageName(id), { id, preimageChecksum: checksum, ...result })
      })
    },
    async read(checkout: string, id: string, signal: AbortSignal) {
      const slot = slotOf(id)
      if (!Number.isSafeInteger(slot) || slot >= SLOTS) throw new Error('Invalid discard recovery ID.')
      return withDirectory(checkout, false, signal, async dir => {
        const record = await preimage(dir, slot)
        if (record?.id !== id) throw new Error('Discard recovery was not found for this checkout.')
        return { ...record, postimage: await postimage(dir, id, record.checksum) }
      })
    },
    async list(checkout: string, signal: AbortSignal) {
      try {
        return await withDirectory(checkout, false, signal, async dir => {
          const records: { id: string; path: string; kind: 'confirmed' | 'unconfirmed' }[] = []
          for (let slot = 0; slot < SLOTS; slot++) {
            checkAbort(signal)
            const record = await preimage(dir, slot)
            if (record) records.push({ id: record.id, path: record.path,
              kind: await postimage(dir, record.id, record.checksum).catch(() => undefined) ? 'confirmed' : 'unconfirmed' })
          }
          return records
        })
      } catch (error) { if (missing(error)) return []; throw error }
    },
    async forget(checkout: string, id: string) {
      await withDirectory(checkout, false, undefined, async dir => {
        const record = await preimage(dir, slotOf(id))
        if (record?.id !== id) return
        await unlink(join(dir.location, postimageName(id))).catch(error => { if (!missing(error)) throw error })
        await unlink(join(dir.location, preimageName(slotOf(id))))
        await dir.sync()
      })
    },
  }
}
