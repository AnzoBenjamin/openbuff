import { mkdtemp, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Probe only the optional Windows file-symlink privilege. Unexpected setup errors fail. */
export const supportsWorkspaceFileSymlinks = await (async () => {
  if (process.platform !== 'win32') return true
  const probe = await mkdtemp(path.join(os.tmpdir(), 'openbuff-symlink-probe-'))
  try {
    await symlink(path.join(probe, 'missing'), path.join(probe, 'link'), 'file')
    return true
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  } finally {
    await rm(probe, { recursive: true, force: true })
  }
})()
