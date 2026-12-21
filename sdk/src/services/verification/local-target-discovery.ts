import { realpath } from 'node:fs/promises'
import path from 'node:path'

import {
  createHostReadPolicy,
  deriveProjectOnlyReadPolicy,
} from '@codebuff/common/util/project-path-containment'
import { isMandatorySensitiveReadPath } from '@codebuff/common/util/sensitive-paths'
import {
  descriptorsForTargetPath,
  type VerificationTargetOperation,
} from '@codebuff/common/util/verification-targets'

import { openGuardedProjectTarget } from '../../tools/guarded-project-read'
import {
  discoverVerificationTarget,
  VERIFICATION_LOCKFILES,
  type VerificationDiscoveryReport,
  type VerificationInventoryFile,
} from './target-discovery'

const maxDepth = 24
const maxManifestBytes = 256 * 1024
const totalManifestBudget = 1024 * 1024
const maxMetadataProbes = 512

export type LocalVerificationDiscovery =
  | { ok: true; report: VerificationDiscoveryReport }
  | { ok: false; status: 'invalid' | 'unavailable'; reason: string }

/** Bounded metadata-only discovery over the host's guarded local reader. */
export async function discoverLocalVerificationTarget(input: {
  projectRoot: string
  targetPath: string
  operation: VerificationTargetOperation
}): Promise<LocalVerificationDiscovery> {
  const { targetPath, operation } = input
  const components = targetPath.split('/')
  if (targetPath.length > 1024 || components.length > maxDepth || /[\\:\x00-\x1f\x7f-\x9f]/u.test(targetPath) || /\p{Cf}/u.test(targetPath) ||
      components.some(part => !part || part === '.' || part === '..') || isMandatorySensitiveReadPath(targetPath)) {
    return { ok: false, status: 'invalid', reason: 'Expected a non-sensitive project-relative target path without traversal.' }
  }
  try {
    const root = path.resolve(input.projectRoot)
    const canonical = await realpath(root)
    const policy = deriveProjectOnlyReadPolicy(createHostReadPolicy(root, [], () => canonical))
    const target = await openGuardedProjectTarget(policy, targetPath)
    const inventory: VerificationInventoryFile[] = [{ path: targetPath, kind: 'file' }]
    try {
      // Probe only the names needed by this target's registered descriptors.
      const owners = descriptorsForTargetPath(targetPath)
      if (owners.length > 0) {
        const names = [...new Set([...owners.flatMap(({ rootMarkers, manifestNames }) => [...rootMarkers, ...manifestNames]),
          ...VERIFICATION_LOCKFILES, 'tsconfig.json', 'jsconfig.json'])]
          .filter(name => /^[\w.-]+$/.test(name) && name !== '.' && name !== '..').sort()
        if (names.length * components.length > maxMetadataProbes) {
          return { ok: false, status: 'unavailable', reason: 'The ancestor metadata search exceeds its probe budget.' }
        }
        let remaining = totalManifestBudget
        for (let depth = 0; depth < components.length; depth++) {
          const dir = components.slice(0, depth).join('/')
          for (const name of names) {
            const relative = dir ? `${dir}/${name}` : name
            if (relative === targetPath || isMandatorySensitiveReadPath(relative)) continue
            let metadata
            try {
              metadata = await openGuardedProjectTarget(policy, relative, 'either')
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
              throw error
            }
            try {
              const stat = await metadata.handle.stat({ bigint: true })
              if (stat.isDirectory()) {
                inventory.push({ path: relative, kind: 'directory' })
                continue
              }
              // Binary lockfiles are presence markers only. Never decode them
              // as manifest text, and never read the requested source body.
              if (name === 'bun.lockb') {
                inventory.push({ path: relative, kind: 'file' })
                continue
              }
              if (stat.size > BigInt(Math.min(remaining, maxManifestBytes))) {
                return { ok: false, status: 'unavailable', reason: 'The approved metadata exceeds its byte budget.' }
              }
              const bytes = Buffer.alloc(Number(stat.size))
              for (let offset = 0; offset < bytes.length;) {
                const { bytesRead } = await metadata.handle.read(bytes, offset, bytes.length - offset, offset)
                if (!bytesRead) throw new Error('Metadata changed while being read')
                offset += bytesRead
              }
              remaining -= bytes.length
              const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
              inventory.push({ path: relative, kind: 'file', text })
            } finally { await metadata.close() }
          }
        }
      }
    } finally { await target.close() }
    // Reobserve the source and every metadata input after the bounded scan.
    // Per-file descriptor checks catch in-read races; this second pass refuses
    // an inventory assembled across files that changed during the scan.
    const sourceCheck = await openGuardedProjectTarget(policy, targetPath)
    await sourceCheck.close()
    for (const captured of inventory.slice(1)) {
      const metadata = await openGuardedProjectTarget(policy, captured.path, 'either')
      try {
        const stat = await metadata.handle.stat({ bigint: true })
        if ((captured.kind === 'directory') !== stat.isDirectory()) {
          return { ok: false, status: 'unavailable', reason: 'Project metadata changed during discovery.' }
        }
        if (captured.kind === 'file' && captured.text !== undefined) {
          if (stat.size > BigInt(maxManifestBytes)) {
            return { ok: false, status: 'unavailable', reason: 'Project metadata changed during discovery.' }
          }
          const bytes = Buffer.alloc(Number(stat.size))
          for (let offset = 0; offset < bytes.length;) {
            const { bytesRead } = await metadata.handle.read(bytes, offset, bytes.length - offset, offset)
            if (!bytesRead) return { ok: false, status: 'unavailable', reason: 'Project metadata changed during discovery.' }
            offset += bytesRead
          }
          if (new TextDecoder('utf-8', { fatal: true }).decode(bytes) !== captured.text) {
            return { ok: false, status: 'unavailable', reason: 'Project metadata changed during discovery.' }
          }
        }
      } finally { await metadata.close() }
    }
    const report = await discoverVerificationTarget({ projectRoot: canonical, targetPath, operation, inventory })
    return { ok: true, report }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EACCES' || code === 'ELOOP' || code === 'ENOTDIR') {
      return { ok: false, status: 'invalid', reason: 'The guarded reader refused an unsafe target or metadata path.' }
    }
    return { ok: false, status: 'unavailable', reason: 'Safe target metadata capture is unavailable for this project or host.' }
  }
}
