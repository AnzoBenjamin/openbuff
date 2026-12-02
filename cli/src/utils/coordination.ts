import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import {
  CoordinationHost,
  deriveCoordinationRelayDigest,
  openServedConversationStore,
  readLegacyLocalInbox,
  type CoordinationPort,
} from '@openbuff/sdk'

import { getCurrentChatId, getProjectRoot } from '../project-files'
import { getConfigDir } from './auth'
import {
  connectLocalCoordination,
  hasStandaloneCoordination,
  installLocalCoordinationMailboxes,
  reconnectingMailbox,
} from './local-coordination-relay'

function storagePath(
  kind: 'chat' | 'socket' | 'owner',
  identity: string,
  create = true,
): string {
  const key = createHash('sha256').update(identity).digest('hex')
  const directory = path.resolve(getConfigDir(), 'state', 'coordination', kind)
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 })
  return path.join(directory, `${key}.json`)
}

/** The authenticated socket listener is the single authority for its links. */
export function openServeCoordination(
  socket: string,
  projectRoot: string,
): CoordinationHost {
  return new CoordinationHost({
    path: storagePath(
      'socket',
      JSON.stringify([path.resolve(socket), path.resolve(projectRoot)]),
    ),
  })
}

function readPrivateServeValue(file: string): string | undefined {
  let fd: number
  try {
    fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.uid !== process.geteuid?.() ||
      stat.nlink !== 1 ||
      stat.mode & 0o077 ||
      stat.size !== 64
    )
      throw new Error('Unsafe serve mailbox metadata.')
    const bytes = Buffer.alloc(65)
    const size = readSync(fd, bytes, 0, bytes.length, null)
    const value = bytes.subarray(0, size).toString('utf8')
    if (!/^[a-f0-9]{64}$/.test(value))
      throw new Error('Invalid serve mailbox metadata.')
    return value
  } finally {
    closeSync(fd)
  }
}

function createPrivateServeValue(file: string, value: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, value, { flag: 'wx', mode: 0o600, flush: true })
    linkSync(temporary, file)
  } finally {
    try {
      unlinkSync(temporary)
    } catch {
      /* An incomplete temporary file is never read. */
    }
  }
}

/** Called under the serve socket lock; only the admitted ACP seat gets this port. */
export function openServeMailbox(
  host: CoordinationHost,
  socket: string,
  projectRoot: string,
) {
  const namespace = JSON.stringify([
    path.resolve(socket),
    path.resolve(projectRoot),
  ])
  const base = storagePath('socket', namespace).replace(/\.json$/, '')
  const directory = path.dirname(base)
  const dir = lstatSync(directory)
  if (
    !dir.isDirectory() ||
    dir.uid !== process.geteuid?.() ||
    dir.mode & 0o077 ||
    realpathSync(directory) !== directory
  )
    throw new Error('Serve mailbox state requires an owner-private directory.')
  const keyFile = `${base}.relay-proof`
  let key = readPrivateServeValue(keyFile)
  if (key === undefined) {
    key = randomBytes(32).toString('hex')
    createPrivateServeValue(keyFile, key)
  }
  const workspace =
    'served-v1:' + createHash('sha256').update(namespace).digest('hex')
  const derive = (purpose: string, id: string) =>
    createHmac('sha256', key!)
      .update(JSON.stringify([purpose, workspace, id]))
      .digest('hex')
  const source = derive('mailbox-import', '')
  const markerFile = `${base}.relay-migrated`
  const marker = readPrivateServeValue(markerFile)
  if (marker !== undefined && marker !== source)
    throw new Error('Serve mailbox identity changed.')
  const legacy = marker === undefined ? host.exportMailboxGraph() : undefined
  let initializing: Promise<void> | undefined
  let closed = false
  const ports = new Map<string, ReturnType<typeof reconnectingMailbox>>()
  const ready = () => {
    if (closed) return Promise.reject(new Error('The serve mailbox is closed.'))
    if (!legacy) return Promise.resolve()
    if (initializing) return initializing
    initializing = (async () => {
      if (legacy.sessions.length)
        await installLocalCoordinationMailboxes({
          source,
          sessions: legacy.sessions.map((session) => ({
            ...session,
            ownerDigest: deriveCoordinationRelayDigest(
              session.id,
              workspace,
              derive('session-proof', session.id),
            ),
          })),
          pairs: legacy.pairs,
        })
      createPrivateServeValue(markerFile, source)
    })()
    void initializing.catch(() => {
      initializing = undefined
    })
    return initializing
  }
  const connect = (sessionId: string, label: string, staged?: true) =>
    connectLocalCoordination({ sessionId, label, workspace, proof: derive('session-proof', sessionId), ...(staged ? { staged } : {}) })
  return {
    ready,
    async stage({ sessionId, label }: { sessionId: string; label: string; cwd: string }, signal: AbortSignal) {
      await ready()
      signal.throwIfAborted()
      if (closed || ports.has(sessionId)) throw new Error('The serve mailbox could not reserve this identity.')
      const initial = await connect(sessionId, label, true)
      const port = reconnectingMailbox(sessionId, () => connect(sessionId, label), initial)
      if (signal.aborted || closed) {
        await port.close()
        throw new Error('The staged mailbox was withdrawn.')
      }
      let retained = false
      return {
        port,
        retain() {
          retained = true
          ports.set(sessionId, port)
        },
        release: () => retained ? undefined : port.close(),
      }
    },
    async open({
      sessionId,
      label,
    }: {
      sessionId: string
      label: string
      cwd: string
    }): Promise<CoordinationPort> {
      await ready()
      if (closed) throw new Error('The serve mailbox is closed.')
      const current = ports.get(sessionId)
      const port =
        current ??
        reconnectingMailbox(sessionId, () => connect(sessionId, label))
      ports.set(sessionId, port)
      await port.ready()
      return port
    },
    async close() {
      closed = true
      await Promise.allSettled([...ports.values()].map((port) => port.close()))
      ports.clear()
    },
  }
}

export function openServeConversation(socket: string, projectRoot: string) {
  const identity = JSON.stringify([
    path.resolve(socket),
    path.resolve(projectRoot),
  ])
  const directory = storagePath('socket', identity).replace(
    /\.json$/,
    '.conversations',
  )
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return openServedConversationStore(directory)
}

const sessions = new Map<string, Promise<CoordinationPort>>()
const observers = new Map<string, ReturnType<typeof connectLocalCoordination>>()

type Owner = { sessionId: string; proof: string }

/** The possession proof never enters the transcript or UI. */
export function coordinationOwnerStore(
  socket: string,
  cwd: string,
  chatId = getCurrentChatId(),
) {
  const identity = JSON.stringify([
    path.resolve(socket),
    path.resolve(cwd),
    chatId,
  ])
  const filename = (create = true) => {
    const file = storagePath('owner', identity, create)
    const directory = path.dirname(file)
    const stat = lstatSync(directory)
    if (
      !process.geteuid ||
      !constants.O_NOFOLLOW ||
      realpathSync(directory) !== directory ||
      !stat.isDirectory() ||
      stat.uid !== process.geteuid() ||
      stat.mode & 0o077
    )
      throw new Error('Coordination owner storage must be private.')
    return file
  }
  return {
    key: identity,
    read(): Owner | undefined {
      let fd: number
      try {
        fd = openSync(
          filename(false),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
      }
      try {
        const stat = fstatSync(fd)
        if (
          !stat.isFile() ||
          stat.uid !== process.geteuid?.() ||
          stat.nlink !== 1 ||
          stat.mode & 0o077 ||
          stat.size > 512
        )
          throw new Error('Invalid coordination owner storage.')
        const bytes = Buffer.alloc(513)
        const size = readSync(fd, bytes, 0, bytes.length, null)
        if (size !== stat.size)
          throw new Error('Coordination owner storage changed during capture.')
        const value = JSON.parse(
          bytes.subarray(0, size).toString('utf8'),
        ) as Partial<Owner>
        if (
          typeof value.sessionId !== 'string' ||
          !/^openbuff-coordination-[a-f0-9-]{36}$/.test(value.sessionId) ||
          typeof value.proof !== 'string' ||
          !/^[0-9a-f]{64}$/.test(value.proof)
        )
          throw new Error('Invalid coordination owner record.')
        return { sessionId: value.sessionId, proof: value.proof }
      } finally {
        closeSync(fd)
      }
    },
    save(owner: Owner, exclusive = false) {
      const file = filename()
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, JSON.stringify(owner), {
          flag: 'wx',
          mode: 0o600,
          flush: true,
        })
        if (exclusive) linkSync(temp, file)
        else renameSync(temp, file)
      } finally {
        try {
          unlinkSync(temp)
        } catch {
          /* Successful rename or failed creation. */
        }
      }
    },
  }
}

/** Read an existing local mailbox without provisioning or taking the active seat. */
export async function observeLocalCoordination(chatId: string): Promise<{ port: CoordinationPort; readOnly: boolean } | undefined> {
  const workspace = realpathSync(getProjectRoot())
  const file = storagePath('chat', JSON.stringify([workspace, chatId]), false)
  const owned = sessions.get(file)
  if (owned) return { port: await owned, readOnly: false }
  if (!hasStandaloneCoordination()) return undefined
  const identity = coordinationOwnerStore(path.resolve(getConfigDir(), 'local-relay-identity'), workspace, chatId).read()
  if (!identity) return undefined
  const key = JSON.stringify([file, identity.sessionId])
  const cached = observers.get(key)
  if (cached) return { port: await cached, readOnly: true }
  const opening = connectLocalCoordination({ ...identity, workspace, label: (path.basename(workspace) || 'Local chat').slice(0, 128), observeOnly: true })
  observers.set(key, opening)
  if (observers.size > 16) {
    const oldest = observers.keys().next().value!
    const previous = observers.get(oldest)!
    observers.delete(oldest)
    void previous.then((port) => port.close(), () => {})
  }
  const release = () => { if (observers.get(key) === opening) observers.delete(key) }
  void opening.then((port) => port.closed.then(release), release)
  return { port: await opening, readOnly: true }
}

/** Separate private inboxes per actual chat; a fork never inherits peer mail. */
export async function getLocalCoordination(
  chatId = getCurrentChatId(),
): Promise<CoordinationPort> {
  const projectRoot = getProjectRoot()
  const workspace = realpathSync(projectRoot)
  const label = (path.basename(workspace) || 'Local chat').slice(0, 128)
  const file = storagePath('chat', JSON.stringify([workspace, chatId]))
  const cached = sessions.get(file)
  if (cached) return cached
  const opening = (async () => {
    if (!hasStandaloneCoordination())
      return new CoordinationHost(
        process.geteuid ? { path: file } : undefined,
      ).open(chatId, label)
    const store = coordinationOwnerStore(
      path.resolve(getConfigDir(), 'local-relay-identity'),
      workspace,
      chatId,
    )
    let owner = store.read()
    if (!owner) {
      const created = {
        sessionId: `openbuff-coordination-${randomUUID()}`,
        proof: randomBytes(32).toString('hex'),
      }
      try {
        store.save(created, true)
        owner = created
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        owner = store.read()
      }
    }
    if (!owner) throw new Error('Could not establish local chat ownership.')
    const identity = { ...owner, workspace, label }
    const relay = await connectLocalCoordination(identity)
    const legacy = storagePath(
      'chat',
      JSON.stringify([path.resolve(projectRoot), chatId]),
    )
    const migrated = `${legacy}.relay-v1`
    if (
      lstatSync(legacy, { throwIfNoEntry: false }) &&
      !lstatSync(migrated, { throwIfNoEntry: false })
    ) {
      try {
        const entries = readLegacyLocalInbox(legacy, chatId)
        const readIds: string[] = []
        for (const { envelope, forModel, read } of entries) {
          if (!(await relay.publish(envelope, forModel)))
            throw new Error(
              'The relay cannot retain all messages from the former inbox.',
            )
          if (read) readIds.push(envelope.id)
        }
        for (let offset = 0; offset < readIds.length; offset += 12) {
          const marked = await relay.control({
            op: 'read',
            ids: readIds.slice(offset, offset + 12),
          })
          if (marked.status !== 'ok')
            throw new Error(
              'The relay could not retain the read state of the former inbox.',
            )
        }
        try {
          writeFileSync(migrated, '1\n', {
            flag: 'wx',
            mode: 0o600,
            flush: true,
          })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      } catch (error) {
        await relay.close()
        throw error
      }
    }
    return reconnectingMailbox(
      owner.sessionId,
      () => connectLocalCoordination(identity),
      relay,
    )
  })()
  sessions.set(file, opening)
  void opening.catch(() => {
    if (sessions.get(file) === opening) sessions.delete(file)
  })
  return opening
}

export { hasStandaloneCoordination }
