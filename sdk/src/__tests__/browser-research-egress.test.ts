import { afterEach, describe, expect, it } from 'bun:test'
import { once } from 'node:events'
import { createServer as httpServer } from 'node:http'
import { createConnection, createServer } from 'node:net'
import path from 'node:path'

import { assertProjectBun } from './fixtures/assert-project-bun'

import {
  startBrowserResearchEgress,
  startBrowserResearchEgressForTests,
} from '../tools/browser-research-egress'

const publicIp = '8.8.8.8'
assertProjectBun(path.resolve(import.meta.dir, '../..'))
const cleanup: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function listen(
  server: ReturnType<typeof createServer>,
): Promise<number> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve())))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No test port')
  return address.port
}

function openSocket(port: number, send: string) {
  const socket = createConnection({ host: '127.0.0.1', port }, () => {
    socket.write(send)
  })
  socket.setEncoding('utf8')
  socket.setTimeout(2000, () =>
    socket.destroy(new Error('Test socket stalled')),
  )
  cleanup.push(async () => {
    socket.destroy()
  })
  return socket
}

function readWire(socket: ReturnType<typeof openSocket>, until = '') {
  return new Promise<string>((resolve, reject) => {
    let wire = ''
    socket.on('data', (chunk: string) => {
      wire += chunk
      if (until && wire.includes(until)) resolve(wire)
    })
    socket.once('error', reject)
    socket.once('close', () => resolve(wire))
  })
}

function request(proxy: { url: string }, line: string, extra = '') {
  return readWire(
    openSocket(
      Number(new URL(proxy.url).port),
      `${line} HTTP/1.1\r\nHost: ignored.invalid\r\n${extra}\r\n`,
    ),
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('browser research egress', () => {
  it('rejects nonabsolute, ambiguous, credentialed, fragmented and wrong-port targets before resolving', async () => {
    const seen: string[] = []
    const proxy = await startBrowserResearchEgress({
      resolve: async (url) => {
        seen.push(url)
        throw new Error('Unexpected lookup')
      },
    })
    cleanup.push(proxy.close)
    for (const line of [
      'GET /relative',
      'GET http:///docs.invalid/a',
      'GET http://user:secret@docs.invalid/a',
      'GET http://@docs.invalid/a',
      'GET http://docs.invalid/#',
      'GET http://docs.invalid:/a',
      'GET http://docs.invalid:443/a',
      'GET https://docs.invalid/a',
      'CONNECT docs.invalid',
      'CONNECT docs.invalid:80',
      'CONNECT docs.invalid:8443',
      'CONNECT https://docs.invalid:443',
      'CONNECT @docs.invalid:443',
      'CONNECT docs.invalid:443/',
      'CONNECT docs.invalid:443?x=y',
      'CONNECT docs.invalid:443#',
    ]) {
      expect(await request(proxy, line)).toMatch(/^HTTP\/1\.1 400 /)
    }
    expect(seen).toEqual([])
  })

  it('blocks private destinations with the default resolver and dials nothing', async () => {
    const dials: string[] = []
    const proxy = await startBrowserResearchEgressForTests({
      dial: (address) => {
        dials.push(address)
        throw new Error('Unexpected dial')
      },
    })
    cleanup.push(proxy.close)
    for (const line of [
      'GET http://localhost./',
      'GET http://127.1/',
      'GET http://[::ffff:127.0.0.1]/',
      'GET http://169.254.169.254/',
      'CONNECT [::1]:443',
      'CONNECT 192.168.1.1:443',
    ]) {
      expect(await request(proxy, line)).toMatch(/^HTTP\/1\.1 403 /)
    }
    expect(dials).toEqual([])
    expect(proxy.status('http://localhost./')).toBeUndefined()
  })

  it('requires public IP literals as resolver results before dialing', async () => {
    let answer = ''
    const proxy = await startBrowserResearchEgressForTests({
      resolve: async (url) => ({ url: new URL(url), address: answer }),
      dial: () => {
        throw new Error('Unexpected dial')
      },
    })
    cleanup.push(proxy.close)
    for (answer of ['another.invalid', '10.0.0.1', '2606:4700:4700::1111%lo']) {
      expect(await request(proxy, 'GET http://docs.invalid/a')).toMatch(
        /^HTTP\/1\.1 403 /,
      )
      expect(await request(proxy, 'CONNECT docs.invalid:443')).toMatch(
        /^HTTP\/1\.1 403 /,
      )
    }
  })

  it('pins the DNS answer, preserves the HTTP authority and status, and strips credentials and hop headers', async () => {
    const port = await listen(
      httpServer((req, res) => {
        const body: Buffer[] = []
        req.on('data', (chunk: Buffer) => body.push(chunk))
        req.on('end', () => {
          res.writeHead(429, {
            'Retry-After': '23',
            Connection: 'x-drop',
            'X-Drop': 'hop-only',
            'Proxy-Authenticate': 'Basic',
          })
          res.end(
            JSON.stringify({
              url: req.url,
              headers: req.headers,
              body: Buffer.concat(body).toString(),
            }),
          )
        })
      }),
    )
    const lookups: string[] = []
    const dials: Array<[string, number]> = []
    const proxy = await startBrowserResearchEgressForTests({
      resolve: async (url) => {
        lookups.push(url)
        return { url: new URL(url), address: publicIp }
      },
      dial: (address, requestedPort) => {
        dials.push([address, requestedPort])
        return createConnection({ host: '127.0.0.1', port })
      },
    })
    cleanup.push(proxy.close)
    const url = 'http://docs.invalid/guide?q=one'
    const wire = await request(
      proxy,
      `POST ${url}`,
      'Authorization: Basic user-secret\r\nProxy-Authorization: Basic proxy-secret\r\nCookie: session=secret\r\n' +
        'Connection: keep-alive, x-drop\r\nX-Drop: hop-only\r\nProxy-Connection: x-also-drop\r\nX-Also-Drop: hop-only\r\n' +
        'TE: trailers\r\nX-End-To-End: retained\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ndata\r\n0\r\n',
    )
    expect(wire).toMatch(/^HTTP\/1\.1 429 /)
    expect(wire).toMatch(/\r\nretry-after: 23\r\n/i)
    expect(wire).not.toMatch(/secret|hop-only|proxy-authenticate|"te":/i)
    expect(wire).toContain('"url":"/guide?q=one"')
    expect(wire).toContain('"host":"docs.invalid"')
    expect(wire).toContain('"x-end-to-end":"retained"')
    expect(wire).toContain('"body":"data"')
    expect(lookups).toEqual([url])
    expect(dials).toEqual([[publicIp, 80]])
    expect(proxy.status(url)).toEqual({ status: 429, retryAfterSeconds: 23 })
    expect(proxy.status('https://docs.invalid/guide?q=one')).toBeUndefined()
  })

  it('does not follow redirects and denies a subsequent request to the private Location', async () => {
    const location = 'http://127.0.0.1/blocked'
    const port = await listen(
      httpServer((_req, res) => {
        res.writeHead(302, { Location: location }).end()
      }),
    )
    const dials: Array<[string, number]> = []
    const proxy = await startBrowserResearchEgressForTests({
      dial: (address, requestedPort) => {
        dials.push([address, requestedPort])
        return createConnection({ host: '127.0.0.1', port })
      },
    })
    cleanup.push(proxy.close)
    const start = `http://${publicIp}/start`
    const wire = await request(proxy, `GET ${start}`)
    expect(wire).toMatch(/^HTTP\/1\.1 302 /)
    expect(wire.toLowerCase()).toContain(`\r\nlocation: ${location}\r\n`)
    expect(await request(proxy, `GET ${location}`)).toMatch(/^HTTP\/1\.1 403 /)
    expect(dials).toEqual([[publicIp, 80]])
    expect(proxy.status(start)).toEqual({ status: 302 })
    expect(proxy.status(location)).toBeUndefined()
  })

  it('tunnels opaque bytes only to the pinned 443 peer and closes both ends', async () => {
    const peerClosed = deferred<void>()
    const peerPort = await listen(
      createServer((socket) => {
        socket.pipe(socket)
        socket.once('close', () => peerClosed.resolve())
      }),
    )
    const address = '2606:4700:4700::1111'
    const dials: Array<[string, number]> = []
    const proxy = await startBrowserResearchEgressForTests({
      resolve: async (url) => ({ url: new URL(url), address }),
      dial: (ip, requestedPort) => {
        dials.push([ip, requestedPort])
        return createConnection({ host: '127.0.0.1', port: peerPort })
      },
    })
    cleanup.push(proxy.close)
    const client = openSocket(
      Number(new URL(proxy.url).port),
      'CONNECT docs.invalid:443 HTTP/1.1\r\nHost: docs.invalid:443\r\nProxy-Authorization: Basic secret\r\n\r\nopaque',
    )
    const clientClosed = once(client, 'close')
    const wire = await readWire(client, '\r\n\r\nopaque')
    expect(wire).toBe('HTTP/1.1 200 Connection Established\r\n\r\nopaque')
    expect(dials).toEqual([[address, 443]])
    expect(proxy.status('https://docs.invalid/')).toBeUndefined()
    await proxy.close()
    await Promise.all([clientClosed, peerClosed.promise])
  })

  it('does not dial after a CONNECT client disconnects during DNS', async () => {
    const started = deferred<void>()
    const ready = deferred<void>()
    let dials = 0
    const proxy = await startBrowserResearchEgressForTests({
      resolve: async (url) => {
        started.resolve()
        await ready.promise
        return { url: new URL(url), address: publicIp }
      },
      dial: () => {
        dials++
        throw new Error('Late dial')
      },
    })
    cleanup.push(proxy.close)
    const client = openSocket(
      Number(new URL(proxy.url).port),
      'CONNECT docs.invalid:443 HTTP/1.1\r\nHost: docs.invalid:443\r\n\r\nearly',
    )
    const closed = once(client, 'close')
    client.resume()
    await started.promise
    client.end()
    await closed
    ready.resolve()
    await new Promise<void>((done) => setImmediate(done))
    expect(dials).toBe(0)
  })

  it('bounds pending lookups even after their sockets close', async () => {
    const started = deferred<void>()
    const ready = deferred<void>()
    let lookups = 0
    const proxy = await startBrowserResearchEgress({
      resolve: async () => {
        if (++lookups === 32) started.resolve()
        await ready.promise
        throw new Error('No DNS answer')
      },
    })
    cleanup.push(proxy.close)
    const port = Number(new URL(proxy.url).port)
    const clients = Array.from({ length: 32 }, () => {
      const client = openSocket(
        port,
        'CONNECT docs.invalid:443 HTTP/1.1\r\nHost: docs.invalid:443\r\n\r\n',
      )
      const closed = once(client, 'close')
      client.resume()
      return { client, closed }
    })
    try {
      await started.promise
      for (const { client } of clients) client.end()
      await Promise.all(clients.map(({ closed }) => closed))
      expect(await request(proxy, 'GET http://docs.invalid/')).toMatch(
        /^HTTP\/1\.1 503 /,
      )
      expect(lookups).toBe(32)
      ready.resolve()
      expect(await request(proxy, 'GET http://docs.invalid/')).toMatch(
        /^HTTP\/1\.1 403 /,
      )
    } finally {
      ready.resolve()
    }
  })

  it('does not reopen network when lookups settle or reject after close', async () => {
    const started = deferred<void>()
    const ready = deferred<void>()
    let lookups = 0
    const dials: string[] = []
    const proxy = await startBrowserResearchEgressForTests({
      resolve: async (url) => {
        if (++lookups === 2) started.resolve()
        await ready.promise
        if (url.startsWith('https:')) throw new Error('Late resolver error')
        return { url: new URL(url), address: publicIp }
      },
      dial: (address) => {
        dials.push(address)
        throw new Error('Late dial')
      },
    })
    cleanup.push(proxy.close)
    const pending = [
      request(proxy, 'GET http://docs.invalid/a'),
      request(proxy, 'CONNECT docs.invalid:443'),
    ]
    await started.promise
    const closing = proxy.close()
    expect(proxy.close()).toBe(closing)
    await closing
    await Promise.all(pending)
    ready.resolve()
    await new Promise<void>((done) => setImmediate(done))
    expect(dials).toEqual([])
  })
})
