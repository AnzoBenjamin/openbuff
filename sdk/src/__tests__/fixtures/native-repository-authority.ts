import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { RepositoryAuthorityClient } from '../../services/repository-authority-client'

export const nativeBinary = process.env.OPENBUFF_TEST_AUTHORITY_BINARY

export async function startNativeRepositoryAuthority(root: string, directory: string, activate = true) {
  if (!nativeBinary) throw new Error('Native authority binary required')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const socketPath = join(directory, 'authority.sock')
  const child = spawn(nativeBinary, [
    'daemon', '--root', root, '--state-dir', join(directory, 'state'), '--socket', socketPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  child.stderr.resume()
  const closed = once(child, 'close')
  const stop = async () => {
    child.kill('SIGKILL')
    await closed
  }
  try {
    // Readiness is emitted after the listener and store are opened.
    const [chunk] = await Promise.race([
      once(child.stdout, 'data'),
      closed.then(([code]) => { throw new Error(`Native authority exited before readiness (${code})`) }),
    ])
    const ready = JSON.parse(String(chunk).split('\n', 1)[0]!)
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
