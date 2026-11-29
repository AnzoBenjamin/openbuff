import { randomBytes } from 'node:crypto'
import { chmodSync, linkSync, lstatSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { TextDecoder } from 'node:util'

import { z } from 'zod'

import type { BigIntStats } from 'node:fs'
import type { Server, Socket } from 'node:net'

// This accommodates a host snapshot at capacity, even with JSON-escaped text.
const MAX_FRAME = 512 * 1024
const MAX_QUEUED_BYTES = 2 * MAX_FRAME
const MAX_QUEUED_FRAMES = 128
const MAX_REQUESTS = 24
const FRAME_TIMEOUT = 5_000
const REQUEST_TIMEOUT = 60_000
const INCOMING_TIMEOUT = 65_000
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const requestId = z.number().int().positive()

const packetSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('request'),
    id: requestId,
    data: z.unknown(),
  }),
  z.strictObject({
    type: z.literal('result'),
    id: requestId,
    data: z.unknown(),
  }),
  z.strictObject({ type: z.literal('error'), id: requestId }),
  z.strictObject({ type: z.literal('cancel'), id: requestId }),
  z.strictObject({ type: z.literal('changed') }),
  z.strictObject({ type: z.literal('superseded') }),
])

type Packet = z.infer<typeof packetSchema>
type Incoming = {
  abort: AbortController
  timer: ReturnType<typeof setTimeout>
}
type Outgoing = (ok: boolean, value: unknown) => void

export const relayDisconnected = () =>
  new Error('Coordination relay disconnected')

/** The two directions use independent request IDs and capacity limits. */
export class CoordinationRelayWire {
  readonly #socket: Socket
  readonly #onRequest: (
    data: unknown,
    id: number,
    signal: AbortSignal,
  ) => unknown
  readonly #onChanged?: () => void
  readonly #onClose?: () => void
  readonly #incoming = new Map<number, Incoming>()
  readonly #outgoing = new Map<number, Outgoing>()
  readonly #closed: Promise<void>
  #input?: Buffer
  #inputLength = 0
  #frameTimer?: ReturnType<typeof setTimeout>
  #nextId = 0
  #lastIncomingId = 0
  #queuedBytes = 0
  #queuedFrames = 0
  #disconnected = false
  #superseded = false

  constructor(
    socket: Socket,
    handlers: {
      request: (data: unknown, id: number, signal: AbortSignal) => unknown
      changed?: () => void
      close?: () => void
    },
  ) {
    this.#socket = socket
    this.#onRequest = handlers.request
    this.#onChanged = handlers.changed
    this.#onClose = handlers.close
    this.#closed = new Promise((resolve) => socket.once('close', resolve))
    socket.on('data', (chunk: Buffer) => this.#consume(chunk))
    // Half-closes must also invalidate the authenticated lease immediately.
    socket.once('end', () => void this.close())
    socket.on('error', () => void this.close())
    socket.once('close', () => void this.close())
  }

  get disconnected() {
    return this.#disconnected || this.#socket.destroyed
  }

  get superseded() {
    return this.#superseded
  }

  requestPending(id: number) {
    return this.#outgoing.has(id)
  }

  /** Fence the old seat immediately, while allowing its terminal frame to flush. */
  supersede(): Promise<void> {
    if (this.disconnected) return this.close()
    this.#send({ type: 'superseded' })
    if (this.disconnected) return this.close()
    const closed = this.#disconnect()
    const timeout = setTimeout(() => this.#socket.destroy(), FRAME_TIMEOUT)
    timeout.unref()
    this.#socket.once('close', () => clearTimeout(timeout))
    this.#socket.end(() => this.#socket.destroy())
    return closed
  }

  close(): Promise<void> {
    this.#socket.destroy()
    return this.#disconnect()
  }

  #disconnect(): Promise<void> {
    if (this.#disconnected) return this.#closed
    this.#disconnected = true
    this.#clearFrame()
    const error = relayDisconnected()
    for (const finish of this.#outgoing.values()) finish(false, error)
    for (const { abort, timer } of this.#incoming.values()) {
      clearTimeout(timer)
      abort.abort(error)
    }
    this.#incoming.clear()
    try {
      this.#onClose?.()
    } catch {
      // A failed authority cleanup must not prevent the transport from closing.
    }
    return this.#closed
  }

  changed() {
    this.#send({ type: 'changed' })
  }

  request(
    data: unknown,
    {
      signal,
      timeout = REQUEST_TIMEOUT,
    }: { signal?: AbortSignal; timeout?: number } = {},
  ): { id: number; response: Promise<unknown> } {
    signal?.throwIfAborted()
    if (this.disconnected) throw relayDisconnected()
    if (this.#outgoing.size >= MAX_REQUESTS)
      throw new Error('Coordination relay request capacity exceeded')
    const id = ++this.#nextId
    if (!Number.isSafeInteger(id)) {
      void this.close()
      throw relayDisconnected()
    }
    const response = new Promise<unknown>((resolve, reject) => {
      const finish: Outgoing = (ok, value) => {
        if (!this.#outgoing.delete(id)) return
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (ok) resolve(value)
        else reject(value)
      }
      const cancel = (reason: unknown) => {
        if (!this.#outgoing.has(id)) return
        finish(false, reason)
        this.#send({ type: 'cancel', id })
      }
      const onAbort = () => cancel(signal!.reason)
      const timer = setTimeout(
        () => cancel(new Error('Coordination relay request timed out')),
        timeout,
      )
      this.#outgoing.set(id, finish)
      signal?.addEventListener('abort', onAbort, { once: true })
      this.#send({ type: 'request', id, data })
    })
    return { id, response }
  }

  #clearFrame() {
    this.#input = undefined
    this.#inputLength = 0
    clearTimeout(this.#frameTimer)
    this.#frameTimer = undefined
  }

  #consume(chunk: Buffer) {
    try {
      for (let start = 0; start < chunk.length && !this.disconnected; ) {
        const newline = chunk.indexOf(10, start)
        const end = newline === -1 ? chunk.length : newline
        const length = this.#inputLength + end - start
        if (length > MAX_FRAME) throw new Error('Oversized coordination frame')
        if (this.#input || newline === -1) {
          if (!this.#input) {
            this.#input = Buffer.allocUnsafe(MAX_FRAME)
            this.#frameTimer = setTimeout(
              () => void this.close(),
              FRAME_TIMEOUT,
            )
          }
          chunk.copy(this.#input, this.#inputLength, start, end)
          this.#inputLength = length
        }
        if (newline === -1) return
        const frame =
          this.#input?.subarray(0, length) ?? chunk.subarray(start, end)
        this.#clearFrame()
        this.#receive(packetSchema.parse(JSON.parse(decoder.decode(frame))))
        start = end + 1
      }
    } catch {
      void this.close()
    }
  }

  #send(packet: Packet) {
    if (this.disconnected) return
    try {
      const frame = Buffer.from(`${JSON.stringify(packet)}\n`)
      if (
        frame.length > MAX_FRAME + 1 ||
        this.#queuedBytes + frame.length > MAX_QUEUED_BYTES ||
        this.#socket.writableLength + frame.length > MAX_QUEUED_BYTES ||
        this.#queuedFrames >= MAX_QUEUED_FRAMES
      ) {
        void this.close()
        return
      }
      this.#queuedBytes += frame.length
      this.#queuedFrames++
      this.#socket.write(frame, (error) => {
        this.#queuedBytes -= frame.length
        this.#queuedFrames--
        if (error) void this.close()
      })
    } catch {
      void this.close()
    }
  }

  #receive(packet: Packet) {
    switch (packet.type) {
      case 'superseded':
        this.#superseded = true
        void this.close()
        return
      case 'changed':
        if (!this.#onChanged)
          throw new Error('Unexpected coordination notification')
        this.#onChanged()
        return
      case 'result':
      case 'error': {
        const finish = this.#outgoing.get(packet.id)
        if (packet.id > this.#nextId)
          throw new Error('Unexpected coordination result')
        // A result may already have been in flight when we canceled.
        finish?.(
          packet.type === 'result',
          packet.type === 'result'
            ? packet.data
            : new Error('Coordination relay request failed'),
        )
        return
      }
      case 'cancel': {
        const pending = this.#incoming.get(packet.id)
        if (pending) {
          clearTimeout(pending.timer)
          pending.abort.abort()
        }
        return
      }
      case 'request':
        if (
          packet.id <= this.#lastIncomingId ||
          this.#incoming.size >= MAX_REQUESTS
        ) {
          throw new Error('Invalid or excess coordination request')
        }
        this.#lastIncomingId = packet.id
        this.#dispatch(packet.id, packet.data)
    }
  }

  #dispatch(id: number, data: unknown) {
    const abort = new AbortController()
    const timer = setTimeout(() => {
      if (abort.signal.aborted) return
      abort.abort()
      this.#send({ type: 'error', id })
    }, INCOMING_TIMEOUT)
    this.#incoming.set(id, { abort, timer })
    void (async () => {
      try {
        const value = await this.#onRequest(data, id, abort.signal)
        if (!abort.signal.aborted)
          this.#send({ type: 'result', id, data: value })
      } catch {
        if (!abort.signal.aborted) this.#send({ type: 'error', id })
      } finally {
        clearTimeout(timer)
        this.#incoming.delete(id)
      }
    })()
  }
}

const SOCKET_BYTES = process.platform === 'linux' ? 107 : 103
const sameInode = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino

function privateDirectory(socketPath: string, uid: bigint): BigIntStats {
  const parent = dirname(socketPath)
  const directory = lstatSync(parent, { bigint: true })
  if (
    !directory.isDirectory() ||
    directory.uid !== uid ||
    directory.mode & 0o7077n
  )
    throw new Error(
      'Coordination relay requires an existing owner-private directory',
    )
  for (let path = parent; dirname(path) !== path; ) {
    path = dirname(path)
    const stat = lstatSync(path, { bigint: true })
    if (
      !stat.isDirectory() ||
      (stat.uid !== uid && stat.uid !== 0n) ||
      (stat.mode & 0o022n && !(stat.mode & 0o1000n))
    ) {
      throw new Error(
        'Coordination relay requires trusted directories without symlinks',
      )
    }
  }
  return directory
}

/** Validate a filesystem socket path and track the exact inode we are entitled to remove. */
export class CoordinationRelayEndpoint {
  readonly #path: string
  readonly #directory: BigIntStats
  readonly #uid: bigint
  #published?: BigIntStats

  constructor(path: string) {
    if (
      !process.geteuid ||
      !isAbsolute(path) ||
      path !== resolve(path) ||
      path.includes('\0') ||
      Buffer.byteLength(path) > SOCKET_BYTES
    ) {
      throw new Error(
        'Coordination relay requires a bounded absolute Unix socket path',
      )
    }
    this.#path = path
    this.#uid = BigInt(process.geteuid())
    this.#directory = privateDirectory(path, this.#uid)
  }

  inspect(path = this.#path) {
    const stat = lstatSync(path, { bigint: true })
    if (
      !stat.isSocket() ||
      stat.uid !== this.#uid ||
      stat.nlink !== 1n ||
      stat.mode & 0o7177n
    )
      throw new Error(
        'Coordination relay requires an owner-private Unix socket without aliases',
      )
    return stat
  }

  #sameDirectory() {
    return sameInode(this.#directory, privateDirectory(this.#path, this.#uid))
  }

  verify(socket: BigIntStats) {
    if (!this.#sameDirectory() || !sameInode(socket, this.inspect()))
      throw new Error('Coordination relay socket changed')
  }

  stagingPath(): string {
    if (lstatSync(this.#path, { throwIfNoEntry: false }))
      throw new Error('Coordination relay socket path is already occupied')
    const parent = dirname(this.#path)
    const available =
      SOCKET_BYTES - Buffer.byteLength(parent === '/' ? '' : parent) - 1
    for (let i = 0; i < 12; i++) {
      const suffix = randomBytes(8).toString('hex')
      const stage = join(
        parent,
        (available > 1 ? `.${suffix}` : suffix).slice(0, available),
      )
      if (stage !== this.#path && !lstatSync(stage, { throwIfNoEntry: false }))
        return stage
    }
    throw new Error(
      'Unable to reserve a staging name for the coordination relay',
    )
  }

  publish(stage: string) {
    if (!this.#sameDirectory())
      throw new Error('Coordination relay directory changed')
    const bound = lstatSync(stage, { bigint: true })
    if (!bound.isSocket() || bound.uid !== this.#uid || bound.nlink !== 1n)
      throw new Error('Unsafe coordination relay socket')
    chmodSync(stage, 0o600)
    if (!sameInode(bound, this.inspect(stage)))
      throw new Error('Coordination relay socket changed')
    // Publish without replacing an existing name. The listener is bound to the
    // staging name, so node:net's automatic unlink never targets the public name.
    linkSync(stage, this.#path)
    this.#published = bound
    unlinkSync(stage)
    this.verify(bound)
    return bound
  }

  removePublished() {
    if (!this.#published) return
    try {
      if (!this.#sameDirectory()) return
      const current = lstatSync(this.#path, {
        throwIfNoEntry: false,
        bigint: true,
      })
      if (!current?.isSocket() || !sameInode(this.#published, current)) return
    } catch {
      // Retain a stale name rather than touching a different or untrusted directory.
      return
    }
    unlinkSync(this.#path)
  }
}

function stopServer(server: Server) {
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

export async function listenCoordinationSocket(
  socketPath: string,
  accept: (socket: Socket) => void,
  disconnect: () => Promise<void>[],
): Promise<{ close(): Promise<void> }> {
  const path = new CoordinationRelayEndpoint(socketPath)
  const stage = path.stagingPath()
  let endpoint: BigIntStats | undefined
  let closing: Promise<void> | undefined
  const server = createServer((socket) => {
    try {
      if (!endpoint || closing) return void socket.destroy()
      path.verify(endpoint)
      accept(socket)
    } catch {
      socket.destroy()
    }
  })
  const close = () =>
    (closing ??= Promise.resolve().then(async () => {
      const draining = disconnect()
      try {
        path.removePublished()
      } finally {
        await Promise.all([stopServer(server), ...draining])
      }
    }))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen({ path: stage, backlog: 64 }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  try {
    endpoint = path.publish(stage)
  } catch (error) {
    await close()
    throw error
  }
  server.on('error', () => void close().catch(() => {}))
  return { close }
}

export function waitForRelayConnect(socket: Socket, timeout: number) {
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer)
      socket.off('connect', ready)
      socket.off('close', closed)
      socket.off('error', failed)
      if (error) reject(error)
      else resolve()
    }
    const ready = () => finish()
    const closed = () => finish(relayDisconnected())
    // The launcher must distinguish a stale endpoint (ECONNREFUSED) from
    // authentication failure on a live daemon. Do not erase the errno.
    const failed = (error: Error) => finish(error)
    const timer = setTimeout(
      () => finish(new Error('Coordination relay connect timed out')),
      timeout,
    )
    socket.once('connect', ready)
    socket.once('close', closed)
    socket.once('error', failed)
  })
}
