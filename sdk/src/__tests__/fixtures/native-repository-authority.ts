import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'

import { RepositoryAuthorityClient } from '../../services/repository-authority-client'

export const nativeBinary = process.env.OPENBUFF_TEST_AUTHORITY_BINARY

export async function startNativeRepositoryAuthority(root: string, directory: string, activate = true, endpointId = randomUUID()) {
  if (!nativeBinary) throw new Error('Native authority binary required')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  // macOS limits AF_UNIX paths to SUN_LEN bytes. GitHub-hosted checkout paths
  // can consume most of that budget before the fixture's temporary directory.
  // Keep the transport endpoint under /tmp while retaining state in `directory`.
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\openbuff-authority-test-${endpointId}` : join(tmpdir(), `ob-authority-${endpointId}.sock`)
  const child = spawn(nativeBinary, [
    'daemon', '--root', root, '--state-dir', join(directory, 'state'), '--socket', socketPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr.resume()
  const closed = once(child, 'close')
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
    if (process.platform !== 'win32') await rm(socketPath, { force: true }).catch(() => {})
  }
  try {
    // Readiness is emitted after the listener and store are opened.
    let timeout: ReturnType<typeof setTimeout> | undefined
    const ready = await new Promise<Record<string, unknown>>((resolve, reject) => {
      let buffer = ''
      const receive = (chunk: Buffer) => {
        buffer += chunk.toString()
        if (buffer.length > 64 * 1024) { finish(new Error('Authority startup output exceeded its bound')); return }
        const end = buffer.indexOf('\n')
        if (end < 0) return
        try { finish(undefined, JSON.parse(buffer.slice(0, end))) } catch (error) { finish(error) }
      }
      const finish = (error?: unknown, value?: Record<string, unknown>) => {
        clearTimeout(timeout); child.stdout.off('data', receive)
        if (error) reject(error); else resolve(value!)
      }
      child.stdout.on('data', receive)
      timeout = setTimeout(() => finish(new Error('Native authority readiness timed out')), 15_000)
      void closed.then(
        ([code]) => finish(new Error(`Native authority exited before readiness (${code})`)),
        error => finish(error),
      )
    })
    if (!ready.ready || !ready.ok) throw new Error(`Native authority refused startup: ${JSON.stringify(ready)}`)
    if (activate) {
      const { client } = await RepositoryAuthorityClient.connect({ socketPath })
      try {
        await client.quiesce()
        await client.activate(1, { unresolvedTransactions: 0, childState: 0 })
      } finally {
        client.close()
      }
    }
    return { socketPath, stop }
  } catch (error) {
    await stop().catch(() => {})
    throw error
  }
}
