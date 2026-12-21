import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import {
  canonicalPrivatePath,
  assertQualifiedCredentialFreePath,
} from './qualified-inputs'

const LIMITS = Object.freeze({ files: 8192, bytes: 256 * 1024 * 1024 })
const hash = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex')

/** Shared cache preparation, separate from execution. No command is launched. */
export function captureQualifiedCacheIdentity(directory: string): string {
  const root = canonicalPrivatePath(directory, 'Read-only cache')
  const rootStat = fs.lstatSync(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error('Read-only cache must be a real directory')
  }
  const files: Readonly<{
    path: string
    mode: number
    bytes: number
    sha256: string
  }>[] = []
  let total = 0
  const visit = (relative: string): void => {
    const absolute = path.join(root, ...relative.split('/').filter(Boolean))
    const stat = fs.lstatSync(absolute)
    if (stat.isSymbolicLink() || (stat.mode & 0o222) !== 0) {
      throw new Error(
        'Shared cache entries must be immutable, non-symlink read-only filesystem objects',
      )
    }
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute).sort()) {
        if (
          name === '.' ||
          name === '..' ||
          name.includes('/') ||
          name.includes('\\')
        ) {
          throw new Error('Cache contains a non-canonical filename')
        }
        visit(relative ? `${relative}/${name}` : name)
      }
      return
    }
    if (!stat.isFile() || files.length >= LIMITS.files) {
      throw new Error('Shared cache exceeds its file/type budget')
    }
    assertQualifiedCredentialFreePath(relative)
    const fd = fs.openSync(
      absolute,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    )
    try {
      const before = fs.fstatSync(fd, { bigint: true })
      const bytes = fs.readFileSync(fd)
      const after = fs.fstatSync(fd, { bigint: true })
      if (
        before.dev !== after.dev ||
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.size !== BigInt(bytes.length)
      ) {
        throw new Error(
          'Shared cache entry drifted while its identity was captured',
        )
      }
      total += bytes.length
      if (total > LIMITS.bytes)
        throw new Error('Shared cache exceeds its byte budget')
      files.push({
        path: relative,
        mode: stat.mode & 0o777,
        bytes: bytes.length,
        sha256: hash(bytes),
      })
    } finally {
      fs.closeSync(fd)
    }
  }
  visit('')
  return hash(
    JSON.stringify({
      format: 'openbuff.qualified-cache.v1',
      platform:
        process.platform === 'linux' && process.arch === 'x64'
          ? 'linux-x64-gnu'
          : 'unqualified',
      files,
    }),
  )
}

/** False is an explicit cache-generation drift, never an alternate cache identity. */
export function verifyQualifiedCacheIdentity(
  directory: string,
  expected: string,
): boolean {
  try {
    return captureQualifiedCacheIdentity(directory) === expected
  } catch {
    return false
  }
}
