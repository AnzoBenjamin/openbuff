import { constants } from 'node:fs'
import { access, mkdir } from 'node:fs/promises'
import path from 'node:path'

import { withWriterMutationConstraint } from '@codebuff/common/types/writer-mutation-authority'

import { createNodeFileSystem } from '../tools/node-filesystem'
import { holdMutationDirectory } from './workspace-mutation-recovery'

import type { CodebuffFileSystem } from '@codebuff/common/types/filesystem'
import type { WorkspaceMutationBroker } from './workspace-mutation-broker'
import type { MutationParentIdentity } from './workspace-mutation-recovery'

export const auditSessionsDirectory = '.agents/sessions'

export async function captureWritableAuditScratch(cwd: string) {
  const absolute = path.join(cwd, auditSessionsDirectory)
  const target = await holdMutationDirectory(absolute)
  try {
    if (!target.handle || target.identity.canonicalPath !== absolute)
      throw new Error('No exact native audit scratch directory')
    await access(`/proc/self/fd/${target.handle.fd}`, constants.W_OK | constants.X_OK)
    await target.validate()
    return target.identity
  } finally {
    await target.close()
  }
}

export async function allocateAuditScratch(
  cwd: string,
  scratch: MutationParentIdentity,
  sessionSlug: string,
  signal?: AbortSignal,
) {
  if (!/^audit-[a-f0-9-]{36}$/.test(sessionSlug))
    throw new Error('Invalid host audit session identity')
  const root = await holdMutationDirectory(path.join(cwd, auditSessionsDirectory), scratch)
  try {
    signal?.throwIfAborted()
    // Single-component creations through held descriptors; no recursive mkdir,
    // caller-supplied slug, or adoption of an existing session.
    await mkdir(root.entry(sessionSlug).ioPath, { mode: 0o700 })
    await root.validate()
    const absolute = path.join(scratch.canonicalPath, sessionSlug)
    const session = await holdMutationDirectory(absolute)
    try {
      if (!session.handle || session.identity.canonicalPath !== absolute)
        throw new Error('Audit session no longer names the allocated directory')
      signal?.throwIfAborted()
      await mkdir(session.entry('findings').ioPath, { mode: 0o700 })
      await session.validate()
      const findings = await holdMutationDirectory(path.join(absolute, 'findings'))
      try {
        if (findings.identity.canonicalPath !== path.join(absolute, 'findings'))
          throw new Error('Audit findings directory is aliased')
        await session.handle.sync()
        await root.handle?.sync()
        return { report: session.identity, findings: findings.identity }
      } finally {
        await findings.close()
      }
    } finally {
      await session.close()
    }
  } finally {
    await root.close()
  }
}

export function createScopedAuditWriter(
  cwd: string,
  broker: WorkspaceMutationBroker,
  parents: ReadonlyMap<string, MutationParentIdentity>,
) {
  const native = createNodeFileSystem({ mutationBroker: broker })
  // Even if a directory is replaced between SDK authorization and the native
  // call, the broker must see the exact spelling and captured parent inode.
  native.createFileExclusive = async (absolute, bytes) => {
    const parent = typeof absolute === 'string' && parents.get(path.relative(cwd, absolute))
    if (!parent || path.dirname(String(absolute)) !== parent.canonicalPath)
      throw new Error('Audit create escaped the bound parent')
    const result = await broker.conditionalCommit(absolute, bytes, null, { parent })
    if (!result.applied)
      throw Object.assign(new Error('Audit path already exists'), { code: 'EEXIST' })
  }
  const fs = Object.freeze(native)
  return <T>(file: string, write: (fs: CodebuffFileSystem) => Promise<T>): Promise<T> => {
    if (!parents.has(file)) throw new Error('Unbound audit path')
    const absolute = path.join(cwd, file)
    return withWriterMutationConstraint(
      {
        leaseOwnerDepths: [], // Require native broker custody; disables recursive mkdir.
        allows: (target) =>
          target.projectRoot === cwd &&
          target.scope === 'project' &&
          target.portablePath === file &&
          target.operationPath === absolute &&
          target.canonicalPath === absolute,
      },
      () => write(fs),
    )
  }
}
