import { createHash } from 'node:crypto'
import { constants, lstatSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'

import { createEditorPrivateStorage, type EditorPrivateDirectory } from '../editor/editor-private-storage'

export type WorkboardPins = {
  list(): Promise<readonly string[]>
  toggle(key: string): Promise<readonly string[]>
}

const RECORD = 'workboard-pins.v1.json'
const LOCK = 'workboard-pins.v1.lock'
const MAX_PINS = 48
const MAX_KEY_BYTES = 1024
// ASCII control characters can take six JSON bytes per UTF-8 byte.
const MAX_RECORD_BYTES = 256 + MAX_PINS * (6 * MAX_KEY_BYTES + 3)
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code
const at = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false })
const validKey = (key: unknown): key is string => typeof key === 'string' && key.length > 0 &&
  key.length <= MAX_KEY_BYTES && Buffer.byteLength(key) <= MAX_KEY_BYTES && !/[\uD800-\uDFFF]/u.test(key)
const sameNode = (a: BigIntStats, b?: BigIntStats) => !!b?.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino
const sameFile = (a?: BigIntStats, b?: BigIntStats) => !a || !b ? a === b :
  sameNode(a, b) && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.size === b.size &&
  a.mode === b.mode && a.uid === b.uid && a.nlink === b.nlink
const recordChanged = () => new Error('Workboard pin record changed during storage access')

function parsePins(bytes: Buffer, identity: string): string[] {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const value = JSON.parse(text)
    if (!value || value.version !== 1 || value.root !== identity || !Array.isArray(value.pins) ||
      value.pins.length > MAX_PINS || !value.pins.every(validKey) || new Set(value.pins).size !== value.pins.length ||
      // Accept only the writer's representation; JSON.parse hides duplicate fields.
      JSON.stringify({ version: 1, root: identity, pins: value.pins }) !== text) throw new Error('Invalid version, workspace, or pins')
    return value.pins
  } catch (cause) { throw new Error('Invalid Workboard pin record', { cause }) }
}

// Distinct store instances may point at the same physical checkout. Keep one
// in-process write lane even when the UI reopens it using a path alias.
const queues = new Map<string, Promise<unknown>>()
function enqueue<T>(identity: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(identity) ?? Promise.resolve()).then(work)
  const tail = next.catch(() => {})
  queues.set(identity, tail)
  void tail.then(() => { if (queues.get(identity) === tail) queues.delete(identity) })
  return next
}

type Check = () => Promise<void>
type Snapshot = { pins: string[]; file?: BigIntStats }

/** Local, user-owned presentation metadata. Construction and list never create state. */
export function createWorkboardPins(root: string, stateDir: string): WorkboardPins {
  const workspace = path.resolve(root), state = path.resolve(stateDir)
  const storage = createEditorPrivateStorage(workspace, state)
  let pinnedRoot: string | undefined
  let opened = false, seenRecord = false
  let serial: Promise<unknown> = Promise.resolve()

  async function rootIdentity() {
    const canonical = await realpath(workspace)
    const stat = await lstat(canonical, { bigint: true })
    if (!stat.isDirectory() || stat.ino === 0n) throw new Error('Unsafe Workboard workspace')
    return createHash('sha256').update(JSON.stringify([canonical, String(stat.dev), String(stat.ino)])).digest('hex')
  }

  function scoped(write: boolean, work: (dir: EditorPrivateDirectory, verify: Check) => Promise<readonly string[]>) {
    const next = serial.then(async () => {
      const identity = await rootIdentity()
      const workspaceChanged = () => new Error('Workboard workspace changed')
      if (pinnedRoot !== undefined && pinnedRoot !== identity) throw workspaceChanged()
      pinnedRoot = identity
      return enqueue(identity, async () => {
        const checkRoot = async () => { if (await rootIdentity() !== identity) throw workspaceChanged() }
        await checkRoot()
        let dir: EditorPrivateDirectory
        try { dir = await storage.openRecoveryDirectory(identity, write && !opened) }
        catch (error) {
          if (write || opened || code(error) !== 'ENOENT') throw error
          // An unavailable descriptor filesystem is not an empty pin record.
          if (storage.platform === 'linux' && !(await lstat('/proc/self/fd')).isDirectory()) throw error
          await checkRoot()
          return []
        }
        opened = true
        try {
          const verify = async () => {
            await dir.verify()
            await checkRoot()
            if (storage.platform === 'linux') {
              // The holder remains usable after rename; also require it to still
              // be the adapter's named checkout directory before acknowledging.
              const expected = path.join(await realpath(state), 'editor-recovery', identity)
              if (!(await lstat(state)).isDirectory() || await realpath(dir.location) !== expected)
                throw new Error('Workboard pin directory changed')
            }
          }
          return await work(dir, verify)
        } finally { await dir.close() }
      })
    })
    serial = next.catch(() => {})
    return next
  }

  async function readPins(dir: EditorPrivateDirectory, verify: Check): Promise<Snapshot> {
    const name = path.join(dir.location, RECORD)
    await verify()
    const before = at(name)
    if (!before) {
      if (seenRecord) throw recordChanged()
      return { pins: [] }
    }
    seenRecord = true
    if (!before.isFile() || before.nlink !== 1n || before.size > MAX_RECORD_BYTES)
      throw new Error('Unsafe or oversized Workboard pin record')
    await storage.verifyPrivateFile(name)
    const handle = await open(name, readFlags)
    try {
      if (!sameFile(before, await handle.stat({ bigint: true }))) throw recordChanged()
      const bytes = Buffer.alloc(Number(before.size) + 1)
      let count = 0
      while (count < bytes.length) {
        const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count)
        if (!bytesRead) break
        count += bytesRead
      }
      await storage.verifyPrivateFile(name)
      await verify()
      if (count !== Number(before.size) || !sameFile(before, await handle.stat({ bigint: true })) ||
        !sameFile(before, at(name))) throw recordChanged()
      return { pins: parsePins(bytes.subarray(0, count), dir.rootIdentity), file: before }
    } finally { await handle.close() }
  }

  return {
    list: () => scoped(false, async (dir, verify) => (await readPins(dir, verify)).pins),
    async toggle(key) {
      if (!validKey(key)) throw new Error('Invalid Workboard pin key')
      return scoped(true, async (dir, verify) => {
        const name = path.join(dir.location, RECORD), staging = path.join(dir.location, LOCK)
        await verify()
        // The staged record doubles as a cooperative, cross-process writer
        // lock. Never unlink somebody else's lock or reclaim a stale one.
        const handle = await storage.createPrivateFile(staging).catch(error => {
          if (code(error) === 'EEXIST') throw new Error('Workboard pins are locked by another writer')
          throw error
        })
        let owned: BigIntStats | undefined, published = false
        try {
          let previous: Snapshot, pins: string[], pending: BigIntStats
          try {
            owned = await handle.stat({ bigint: true })
            previous = await readPins(dir, verify)
            pins = previous.pins.includes(key) ? previous.pins.filter(pin => pin !== key) : [...previous.pins, key]
            if (pins.length > MAX_PINS) throw new Error('Workboard pin limit reached')
            await storage.verifyPrivateFile(staging)
            if (!sameFile(owned, at(staging))) throw recordChanged()
            await handle.writeFile(JSON.stringify({ version: 1, root: dir.rootIdentity, pins }), 'utf8')
            await handle.sync()
            pending = await handle.stat({ bigint: true })
          } finally { await handle.close() }
          if (previous.file) await storage.verifyPrivateFile(name)
          await storage.verifyPrivateFile(staging)
          await verify()
          // No yield between the last basis check and publication. The lock
          // protects against cooperating writers, not arbitrary same-user edits.
          if (!sameFile(previous.file, at(name)) || !sameFile(pending, at(staging))) throw recordChanged()
          renameSync(staging, name)
          seenRecord = published = true
          try {
            if (!sameNode(pending, at(name))) throw recordChanged()
            await dir.sync()
            await verify()
          } catch (cause) { throw new Error('Workboard pin publication could not be confirmed; reload before retrying', { cause }) }
          return pins
        } finally {
          if (!published && owned) {
            await dir.verify()
            if (sameNode(owned, at(staging))) unlinkSync(staging)
          }
        }
      })
    },
  }
}
