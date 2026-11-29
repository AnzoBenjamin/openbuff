import { createServer, request, STATUS_CODES } from 'node:http'
import { createConnection, isIP } from 'node:net'

import {
  isBlockedWebAddress,
  resolveSafePublicWebTarget,
} from '@codebuff/agent-runtime/tools/handlers/tool/web-search-utils'
import { isBlockedHost } from '@codebuff/common/util/ip-address-policy'

import type {
  IncomingHttpHeaders,
  IncomingMessage,
  ServerResponse,
} from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

type Resolve = (url: string) => Promise<{ url: URL; address: string }>
type Dial = (address: string, port: 80 | 443) => Socket
type ResponseStatus = { status: number; retryAfterSeconds?: number }

const MAX_CONNECTIONS = 32
const SOCKET_LIFETIME_MS = 30_000
const MAX_OBSERVATIONS = 256
const MAX_EARLY_TUNNEL_BYTES = 16 * 1024
const label = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const host = String.raw`(?:\[[0-9a-f:.]+\]|${label}(?:\.${label})*\.?)`
const absoluteHttp = new RegExp(`^http://${host}(?::80)?(?:[/?]|$)`, 'i')
const connectAuthority = new RegExp(`^${host}:443$`, 'i')

function parseTarget(raw: string, tunnel = false): URL | undefined {
  // Don't let WHATWG URL repair malformed targets (including empty credentials/fragments).
  const form = tunnel ? connectAuthority : absoluteHttp
  if (/[^\x21-\x7e]|[\\#]/.test(raw) || !form.test(raw)) return
  try {
    return new URL(tunnel ? `https://${raw}/` : raw)
  } catch {
    return
  }
}

const strippedHeaders = (
  'connection proxy-connection keep-alive te trailer transfer-encoding upgrade ' +
  'authorization proxy-authorization www-authenticate proxy-authenticate ' +
  'authentication-info proxy-authentication-info cookie cookie2 set-cookie set-cookie2'
).split(' ')
function cleanHeaders(headers: IncomingHttpHeaders) {
  const clean = { ...headers }
  const nominated = `${headers.connection ?? ''},${headers['proxy-connection'] ?? ''}`
  for (const name of strippedHeaders) delete clean[name]
  for (const name of nominated.toLowerCase().split(','))
    delete clean[name.trim()]
  clean.connection = 'close'
  return clean
}

function retrySeconds(value: string | undefined): number | undefined {
  if (!value) return
  const delay = /^\d+$/.test(value) ? Number(value) : NaN
  if (Number.isSafeInteger(delay)) return delay
  if (!/^\w{3}, \d{2} \w{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) return
  const date = Date.parse(value)
  if (!Number.isNaN(date))
    return Math.max(0, Math.ceil((date - Date.now()) / 1000))
  return undefined
}

const socketClosed = (socket: Socket) =>
  new Promise<void>((done) => {
    socket.once('close', done)
    socket.destroy()
  })

/** Managed Chromium transport, not an OS sandbox. CONNECT payloads are opaque. */
export function startBrowserResearchEgress(options?: { resolve?: Resolve }) {
  return start(options?.resolve)
}

/** Test-only: substitute the TCP peer after validation without changing the authority or port policy. */
export function startBrowserResearchEgressForTests(options: {
  resolve?: Resolve
  dial: Dial
}) {
  return start(options.resolve, options.dial)
}

async function start(
  resolve: Resolve = resolveSafePublicWebTarget,
  dial: Dial = (address, port) => createConnection({ host: address, port }),
) {
  const sockets = new Set<Socket>()
  const used = new WeakSet<Socket>()
  const observations = new Map<string, ResponseStatus>()
  let closing: Promise<void> | undefined
  let stopped = false
  let resolving = 0
  const active = (socket: Socket) => !stopped && !socket.destroyed
  const track = (socket: Socket, owner?: Socket) => {
    sockets.add(socket)
    const destroy = () => socket.destroy()
    socket.on('error', destroy)
    owner?.once('close', destroy)
    socket.once('close', () => {
      owner?.off('close', destroy)
      sockets.delete(socket)
    })
    return socket
  }
  const connect = (client: Socket, address: string, port: 80 | 443) => {
    if (!active(client)) throw new Error('Proxy connection closed')
    return track(dial(address, port), client)
  }
  const route = async (
    client: Socket,
    target: URL | undefined,
    fail: (code: number) => void,
    forward: (url: URL, address: string) => void,
  ) => {
    if (!active(client)) return
    if (used.has(client)) return client.destroy()
    used.add(client)
    if (!target) return fail(400)
    if (isBlockedHost(target.hostname)) return fail(403)
    // A cancelled OS lookup may still be pending. Count it until it actually settles.
    if (resolving >= MAX_CONNECTIONS) return fail(503)
    resolving++
    let address: string
    try {
      ;({ address } = await resolve(target.href))
    } catch {
      if (active(client)) fail(403)
      return
    } finally {
      resolving--
    }
    if (!active(client)) return
    if (!isIP(address) || address.includes('%') || isBlockedWebAddress(address))
      return fail(403)
    forward(target, address)
  }

  const server = createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
    const client = req.socket
    const abort = () => client.destroy()
    req.on('error', abort)
    res.on('error', abort)
    const fail = (code: number) => {
      if (!active(client) || res.writableEnded) return
      if (res.headersSent) res.destroy()
      else
        res.writeHead(code, { connection: 'close', 'content-length': 0 }).end()
    }
    const encoding = req.headers['transfer-encoding']
    if (encoding && encoding.toLowerCase() !== 'chunked') return fail(400)
    void route(client, parseTarget(req.url ?? ''), fail, (target, address) => {
      const headers = cleanHeaders(req.headers)
      headers.host = target.host
      // The incoming HTTP parser removed chunk framing. Frame the outgoing body independently.
      if (
        encoding ||
        (req.headers['content-length'] && !headers['content-length'])
      ) {
        headers['transfer-encoding'] = 'chunked'
      }
      const outgoing = request(
        {
          hostname: address,
          port: 80,
          method: req.method,
          headers,
          path: target.href.slice(target.origin.length),
          // Do not use the global HTTP agent (which may have ambient proxy settings).
          createConnection: () => connect(client, address, 80),
        },
        (remote) => {
          remote.on('error', () => fail(502))
          if (!active(client) || res.writableEnded) return remote.destroy()
          const status = remote.statusCode ?? 0
          const coding = remote.headers['transfer-encoding']
          if (
            status < 200 ||
            status > 599 ||
            (coding && coding.toLowerCase() !== 'chunked')
          ) {
            remote.destroy()
            return fail(502)
          }
          const headers = cleanHeaders(remote.headers)
          res.sendDate = false
          try {
            res.writeHead(status, headers)
          } catch {
            remote.destroy()
            return fail(502)
          }
          const seconds = retrySeconds(headers['retry-after'])
          observations.delete(target.href)
          observations.set(
            target.href,
            seconds === undefined
              ? { status }
              : { status, retryAfterSeconds: seconds },
          )
          if (observations.size > MAX_OBSERVATIONS)
            observations.delete(observations.keys().next().value!)
          remote.pipe(res)
        },
      )
      outgoing.on('error', () => fail(502))
      outgoing.on('upgrade', (_reply, socket) => {
        socket.destroy()
        fail(502)
      })
      res.once('close', () => outgoing.destroy())
      req.pipe(outgoing)
    }).catch(() => fail(502))
  })
  server.on('connect', (req, client: Socket, head) => {
    const fail = (code: number) => {
      if (active(client) && !client.writableEnded) {
        client.end(
          `HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        )
      }
    }
    const length = req.headers['content-length']
    if (req.headers['transfer-encoding'] || (length && length !== '0'))
      return fail(400)
    // Keep reading to detect disconnects during DNS/connect, but bound early tunnel data.
    const early = [head]
    let bytes = head.length
    if (bytes > MAX_EARLY_TUNNEL_BYTES) return fail(400)
    const append = (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > MAX_EARLY_TUNNEL_BYTES) client.destroy()
      else early.push(chunk)
    }
    const abort = () => client.destroy()
    client.once('end', abort).on('data', append).resume()
    void route(
      client,
      parseTarget(req.url ?? '', true),
      fail,
      (_target, address) => {
        const peer = connect(client, address, 443)
        let established = false
        peer.once('close', () => {
          if (!established) fail(502)
          else if (!client.writableEnded) client.destroy()
        })
        peer.once('connect', () => {
          if (!active(client)) {
            peer.destroy()
            return
          }
          established = true
          client.off('end', abort).off('data', append)
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          for (const chunk of early) peer.write(chunk)
          early.length = 0
          client.pipe(peer).pipe(client)
        })
      },
    ).catch(() => fail(502))
  })
  const unexpectedBody = (_req: IncomingMessage, res: ServerResponse) =>
    res.writeHead(417, { connection: 'close' }).end()
  server
    .on('checkContinue', unexpectedBody)
    .on('checkExpectation', unexpectedBody)
  server.on('upgrade', (_req, socket) => socket.destroy())
  server.maxConnections = MAX_CONNECTIONS
  server.on('connection', (client) => {
    if (stopped) {
      client.destroy()
      return
    }
    track(client)
    const deadline = setTimeout(
      () => client.destroy(),
      SOCKET_LIFETIME_MS,
    ).unref()
    client.once('close', () => clearTimeout(deadline))
  })
  await new Promise<void>((done, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', done)
  })
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    close(): Promise<void> {
      if (closing) return closing
      stopped = true
      const listener = new Promise<void>((done) => server.close(() => done()))
      closing = Promise.all([
        listener,
        ...Array.from(sockets, socketClosed),
      ]).then(() => undefined)
      return closing
    },
    status(url: string) {
      const target = parseTarget(url)
      const entry = target && observations.get(target.href)
      return entry && { ...entry }
    },
  }
}
