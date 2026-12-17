import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { openRepositoryIntelligenceV2Client } from './repository-service-client'

test.skipIf(process.platform === 'win32')(
  'an expired native reader preserves concurrent callers and accepts its late reply',
  async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'native-deadlines-'))
    const root = path.join(directory, 'project')
    await mkdir(root)
    const frames: Array<{
      id: string
      method: string
      params: Record<string, unknown>
    }> = []
    const sockets = new Set<net.Socket>()
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const server = net.createServer((socket) => {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
      socket.setEncoding('utf8')
      let buffer = ''
      socket.on('data', (data) => {
        buffer += data
        while (buffer.includes('\n')) {
          const boundary = buffer.indexOf('\n')
          const frame = JSON.parse(buffer.slice(0, boundary))
          buffer = buffer.slice(boundary + 1)
          frames.push(frame)
          const send = (result: unknown) => {
            if (!socket.destroyed)
              socket.write(
                JSON.stringify({ id: frame.id, ok: true, result }) + '\n',
              )
          }
          if (frame.method === 'hello')
            send({
              accepted: true,
              protocolVersion: 2,
              backend: 'rust-intelligence-v2',
              handle: 'host-scoped-handle',
              supportedCapabilities: frame.params.mandatoryCapabilities,
            })
          else if (frame.method === 'query_current') {
            const timer = setTimeout(() => {
              timers.delete(timer)
              send({
                barrier: { state: 'completed', generation: 1, cursor: 0 },
                query: { generation: 1, results: [] },
              })
            }, 150)
            timers.add(timer)
          } else send({ pending: false, method: frame.method })
        }
      })
    })
    server.listen(path.join(directory, 'service.sock'))
    await once(server, 'listening')
    const client = await openRepositoryIntelligenceV2Client({
      directory,
      executable: path.join(directory, 'unused'),
      canonicalRoot: root,
      repositoryId: 'repo',
      worktreeId: 'tree',
    })
    try {
      const start = performance.now()
      const delayed = client.queryCurrent(
        { query: 'slow' },
        { deadlineMs: Date.now() + 15 },
      )
      const unaffected = client.getStatus()
      await expect(delayed).rejects.toThrow(/timed out|deadline/)
      expect(performance.now() - start).toBeLessThan(120)
      expect((await unaffected).method).toBe('get_status')
      // Join a subsequent frame so the server has observed the queued cancel.
      await client.getStatus()
      const cancellation = frames.find((frame) => frame.method === 'cancel')
      const original = frames.find((frame) => frame.method === 'query_current')
      expect(cancellation?.params.targetRequestId).toBe(
        original?.params.requestId,
      )
      expect(cancellation?.params.handle).toBe('host-scoped-handle')
      await Bun.sleep(190)
      expect((await client.getStatus()).method).toBe('get_status')
      expect(frames.filter((frame) => frame.method === 'hello')).toHaveLength(1)
      expect(
        frames.filter((frame) => frame.method === 'query_current'),
      ).toHaveLength(1)

      const abort = new AbortController()
      const cancelled = client.queryCurrent(
        { query: 'cancelled' },
        { signal: abort.signal },
      )
      setTimeout(
        () =>
          abort.abort(
            Object.assign(new Error('cancel this reader'), {
              name: 'AbortError',
            }),
          ),
        5,
      )
      await expect(cancelled).rejects.toThrow('cancel this reader')
      expect((await client.getStatus()).method).toBe('get_status')
    } finally {
      await client.close()
      for (const timer of timers) clearTimeout(timer)
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await rm(directory, { recursive: true, force: true })
    }
  },
)
