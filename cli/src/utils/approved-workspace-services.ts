import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from 'node:fs'
import { join } from 'node:path'
import { TextDecoder } from 'node:util'

import {
  serviceFingerprintSchema,
  serviceNameSchema,
  servicePortsSchema,
  workspaceServiceLaunchTagSchema,
} from '@codebuff/common/types/worktree-services'
import { z } from 'zod/v4'

const specification = z.strictObject({
  name: serviceNameSchema,
  command: z
    .string()
    .min(1)
    .max(8_192)
    .refine((text) => !!text.trim() && !text.includes('\0')),
  readyLine: workspaceServiceLaunchTagSchema.shape.readyLine,
  allowAgentBorrow: z.literal(true).optional(),
  ports: servicePortsSchema,
})
export type WorkspaceServiceSpecification = z.infer<typeof specification>
const schema = z.strictObject({
  version: z.literal(1),
  scope: serviceFingerprintSchema,
  approvalId: z.uuid(),
  spec: specification,
})
export type ApprovedWorkspaceServiceRecord = z.infer<typeof schema>
const limit = 24 * 1024
const readStat = (file: string) =>
  lstatSync(file, { bigint: true, throwIfNoEntry: false })
const same = (a: BigIntStats, b: BigIntStats) =>
  a.ino === b.ino && a.dev === b.dev && a.uid === b.uid
const unchanged = (a: BigIntStats, b: BigIntStats) =>
  same(a, b) &&
  a.size === b.size &&
  a.ctimeNs === b.ctimeNs &&
  a.mode === b.mode &&
  a.nlink === b.nlink
const unavailable = () =>
  new Error('The private service approval store is unavailable.')

/** Approvals live outside the worktree, not in an agent-editable project file. */
export function openWorkspaceServiceApprovals(
  profileStateDirectory: string,
  worktree: string,
  create = false,
) {
  const euid = process.geteuid?.()
  if (euid === undefined) throw unavailable()
  const owner = BigInt(euid)
  const scope = serviceFingerprintSchema.parse(worktree)
  const root = join(profileStateDirectory, 'service-approvals')
  const directory = join(root, scope)
  const verifiedDirectory = (path: string) => {
    const info = readStat(path)
    if (!info) return undefined
    if (
      !info.isDirectory() ||
      info.uid !== owner ||
      info.mode & 0o077n ||
      realpathSync(path) !== path
    )
      throw unavailable()
    return info
  }
  const mkdir = (path: string) => {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
  const parent = verifiedDirectory(profileStateDirectory)
  if (!parent) throw unavailable()
  if (create) mkdir(root)
  const rootAnchor = verifiedDirectory(root)
  if (rootAnchor && create) mkdir(directory)
  const anchor = rootAnchor && verifiedDirectory(directory)
  const guard = () => {
    const p = verifiedDirectory(profileStateDirectory),
      r = verifiedDirectory(root),
      d = verifiedDirectory(directory)
    if (
      !p ||
      !same(p, parent) ||
      !r ||
      !rootAnchor ||
      !same(r, rootAnchor) ||
      !d ||
      !anchor ||
      !same(d, anchor)
    )
      throw unavailable()
  }
  const fileFor = (name: string) =>
    join(directory, `${serviceNameSchema.parse(name)}.json`)
  const lookup = (name: string) => {
    const file = fileFor(name)
    if (!anchor) return undefined
    guard()
    const before = readStat(file)
    if (!before) return undefined
    if (
      !before.isFile() ||
      before.uid !== owner ||
      before.nlink !== 1n ||
      (before.mode & 0o7777n) !== 0o600n ||
      before.size > BigInt(limit)
    )
      throw unavailable()
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      if (!unchanged(before, fstatSync(fd, { bigint: true })))
        throw unavailable()
      const buffer = Buffer.alloc(Number(before.size))
      let offset = 0
      while (offset < buffer.length) {
        const size = readSync(fd, buffer, offset, buffer.length - offset, null)
        if (!size) throw unavailable()
        offset += size
      }
      if (!unchanged(before, fstatSync(fd, { bigint: true })))
        throw unavailable()
      guard()
      const current = readStat(file)
      if (!current || !unchanged(before, current)) throw unavailable()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
      const result = schema.safeParse(JSON.parse(text))
      if (
        !result.success ||
        result.data.scope !== scope ||
        result.data.spec.name !== name ||
        JSON.stringify(result.data) !== text
      )
        throw unavailable()
      return { file, before, record: result.data }
    } catch {
      throw unavailable()
    } finally {
      closeSync(fd)
    }
  }
  const flushDirectory = () => {
    guard()
    const fd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    )
    try {
      if (!anchor || !same(anchor, fstatSync(fd, { bigint: true })))
        throw unavailable()
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  return {
    read(name: string): ApprovedWorkspaceServiceRecord | undefined {
      return lookup(name)?.record
    },
    list() {
      const rows: ApprovedWorkspaceServiceRecord[] = []
      if (!anchor) return rows
      guard()
      const stream = opendirSync(directory)
      try {
        for (let n = 0; n < 256; n++) {
          const entry = stream.readSync()
          if (!entry) break
          if (!/^[a-z][a-z0-9-]{0,47}\.json$/.test(entry.name)) continue
          const row = lookup(entry.name.slice(0, -5))
          if (row) rows.push(row.record)
        }
      } finally {
        stream.closeSync()
      }
      return rows.sort((a, b) => a.spec.name.localeCompare(b.spec.name))
    },
    approve(input: WorkspaceServiceSpecification) {
      guard()
      const spec = specification.parse(input)
      const file = fileFor(spec.name)
      if (readStat(file)) return false
      const record = schema.parse({
        version: 1,
        scope,
        approvalId: randomUUID(),
        spec,
      })
      const text = JSON.stringify(record)
      if (Buffer.byteLength(text) > limit) throw unavailable()
      const temp = join(directory, `.${randomUUID()}.approval.tmp`)
      let created = false
      try {
        const fd = openSync(
          temp,
          constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW,
          0o600,
        )
        created = true
        try {
          fchmodSync(fd, 0o600)
          writeFileSync(fd, text)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        guard()
        // Atomic no-clobber publish: a competing approval never gets overwritten.
        linkSync(temp, file)
        unlinkSync(temp)
        created = false
        flushDirectory()
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw unavailable()
      } finally {
        if (created) {
          try {
            guard()
            unlinkSync(temp)
          } catch {}
        }
      }
    },
    revoke(name: string) {
      const entry = lookup(name)
      if (!entry) return false
      guard()
      const current = readStat(entry.file)
      if (!current || !unchanged(current, entry.before)) throw unavailable()
      unlinkSync(entry.file)
      flushDirectory()
      return true
    },
  }
}
